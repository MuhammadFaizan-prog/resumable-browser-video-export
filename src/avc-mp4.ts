import {
  AudioBufferSource, BlobSource, canEncodeAudio, EncodedPacket, EncodedPacketSink, EncodedVideoPacketSource,
  Input, MP4, Mp4OutputFormat, Output, Quality, StreamTarget, UnsupportedInputFormatError, type StreamTargetChunk,
} from "mediabunny";
import { registerAacEncoder } from "@mediabunny/aac-encoder";

import { applyStreamedAacPresentation } from "./aac-presentation.js";
import { hasCheckpointStorage, inspectCheckpoints, namespaceFor, storageRoot, tryCheckpointLock, type CheckpointInspection, type CheckpointScope } from "./checkpoints.js";
import { exportVideo, type VideoExportOptions, type VideoExportResult } from "./product.js";
import { prepareExportPlan, type ExportPlanInput, type ExportProfile, type PlannedSegment } from "./plan.js";

const FPS = 30;
const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const SAMPLES_PER_FRAME = SAMPLE_RATE / FPS;
/** The pinned MP4 pass uses 32-bit offsets and a bounded movie index. */
export const MAX_AVC_MP4_BYTES = 0xffff_ffff - 4 * 1024 * 1024;
export const MAX_AVC_MP4_FRAMES = 18_000;
export class AvcMp4LimitError extends Error {
  override readonly name = "AvcMp4LimitError";
  constructor(
    public readonly limit: "duration" | "estimated-bytes" | "written-bytes",
    public readonly max: number,
    public readonly actual: number,
  ) { super(`MP4 exceeded ${limit}: ${actual} > ${max}`); }
}

const TIME_EPSILON = 1e-5;
const RETAIN_STAGE_MS = 24 * 60 * 60 * 1000;
const STAGE_BUCKET = "rve-product-mp4-v1";
const STAGE_NAME = /^(\d+)-[a-f0-9-]{36}\.mp4$/;

export interface AvcMp4Options extends Pick<VideoExportOptions, "renderSegment" | "signal" | "onCheckpoint"> {
  /** Optional stricter per-export byte budget; never raises the supported container ceiling. */
  readonly maxOutputBytes?: number;
  /** Sequential, backpressured chunks of the host's continuous stereo mix. */
  mixAudio(emit: (chunk: AudioBuffer) => Promise<void>, signal: AbortSignal): Promise<void>;
}

type Completed = Extract<VideoExportResult, { kind: "completed" }>;
export type AvcMp4Result =
  | Exclude<VideoExportResult, Completed>
  | (Completed & { /** Use only after the caller has finished consuming the artifact. */ release(): Promise<void> });

function signature(config: VideoDecoderConfig): string | null {
  const source = config.description;
  if (!source) return null;
  const bytes = ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source);
  if (!bytes.length || bytes.length > 256 * 1024) return null;
  return JSON.stringify([config.codec, config.codedWidth, config.codedHeight, Array.from(bytes)]);
}

function packetAt(packet: EncodedPacket, frame: number): boolean {
  return Math.abs(packet.timestamp - frame / FPS) <= TIME_EPSILON &&
    Math.abs(packet.duration - 1 / FPS) <= TIME_EPSILON;
}

async function validateAvcSegment(
  profile: ExportProfile, state: { signature?: string }, segment: PlannedSegment, chunk: Blob,
  signal?: AbortSignal,
): Promise<boolean> {
  const source = new Input({ formats: [MP4], source: new BlobSource(chunk) });
  try {
    const track = await source.getPrimaryVideoTrack();
    if (!track || track.codec !== "avc" || track.displayWidth !== profile.width ||
        track.displayHeight !== profile.height || await source.getPrimaryAudioTrack()) return false;
    const config = await track.getDecoderConfig();
    const id = config && signature(config);
    if (!id || (state.signature !== undefined && id !== state.signature)) return false;
    let frame = 0;
    for await (const packet of new EncodedPacketSink(track).packets(undefined, undefined, { verifyKeyPackets: true })) {
      signal?.throwIfAborted();
      if ((frame === 0 && packet.type !== "key") || !packetAt(packet, frame++)) return false;
    }
    if (frame !== segment.endFrameExclusive - segment.startFrame) return false;
    state.signature = id;
    return true;
  } catch (error) {
    signal?.throwIfAborted();
    // Only a known format rejection is a verdict. Reader, codec and runtime
    // faults leave the checkpoint alone so a later attempt can revalidate it.
    if (error instanceof UnsupportedInputFormatError) return false;
    throw error;
  } finally { source.dispose(); }
}

/** Snapshot of storage and AVC segment validity. This never renders, assembles or clears data. */
export async function inspectAvcMp4Checkpoints(
  input: ExportPlanInput, signal?: AbortSignal,
): Promise<CheckpointInspection> {
  const plan = prepareExportPlan(input);
  const { profile, frameCount } = plan;
  const estimate = Math.ceil(frameCount * (profile.bitrate + profile.audioBitrate) / (FPS * 8)) + 32_768;
  if (!hasCheckpointStorage() || typeof AbortSignal.any !== "function" ||
      typeof AudioBuffer !== "function" || typeof VideoDecoder !== "function" ||
      profile.fps.numerator !== FPS || profile.fps.denominator !== 1 ||
      frameCount > MAX_AVC_MP4_FRAMES || estimate > MAX_AVC_MP4_BYTES) return { kind: "unsupported" };
  if (signal?.aborted) return { kind: "cancelled" };
  registerAacEncoder();
  if (!await canEncodeAudio("aac", { sampleRate: SAMPLE_RATE, numberOfChannels: CHANNELS, bitrate: profile.audioBitrate })) {
    return { kind: "unsupported" };
  }
  const state: { signature?: string } = {};
  return inspectCheckpoints(plan, {
    ...(signal ? { signal } : {}),
    validateSegment: (segment, chunk) => validateAvcSegment(profile, state, segment, chunk, signal),
  });
}

function scopedStream(
  raw: FileSystemWritableFileStream, max: number, fault: (error: unknown) => void,
) {
  const writer = raw.getWriter();
  const abort = (reason?: unknown) => writer.abort(reason);
  async function guard(run: () => Promise<void>) {
    try { await run(); }
    catch (error) {
      fault(error);
      // An errored wrapper stream does not automatically abort its underlying OPFS writer.
      await abort(error).catch(() => {});
      throw error;
    }
  }
  return {
    abort,
    stream: new WritableStream<StreamTargetChunk>({
      write: value => guard(async () => {
        const end = value.position + value.data.byteLength;
        if (!Number.isSafeInteger(end) || value.position < 0 || end > max) {
          throw new AvcMp4LimitError("written-bytes", max, end);
        }
        await writer.write(value);
      }),
      close: () => guard(() => writer.close()),
      abort,
    }, new CountQueuingStrategy({ highWaterMark: 1 })),
  };
}

async function sweepStages(dir: FileSystemDirectoryHandle, cutoff: number): Promise<number> {
  const files: string[] = [];
  for await (const [prior, entry] of dir.entries()) {
    const stamp = STAGE_NAME.exec(prior)?.[1];
    if (entry.kind === "file" && stamp && Number(stamp) < cutoff) files.push(prior);
  }
  let removed = 0;
  for (const prior of files) {
    try {
      await dir.removeEntry(prior);
      removed++;
    } catch (error) {
      // The owner of the finished Blob can release concurrently with expiry.
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
  }
  return removed;
}

export type AvcMp4StageCleanup =
  | { readonly kind: "cleaned"; readonly removedFiles: number }
  | { readonly kind: "busy" | "unsupported" };

/**
 * Release privately staged files for this job, not checkpoints or the caller's destination.
 * With discardUndelivered, any staged Blob for this scope may become unreadable.
 */
export async function sweepAvcMp4Stages(
  scope: CheckpointScope,
  options: { readonly discardUndelivered?: true } = {},
): Promise<AvcMp4StageCleanup> {
  const valid = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(value);
  if (!valid(scope.projectId) || !valid(scope.exportId)) throw new TypeError("Invalid AVC MP4 stage scope");
  if (!hasCheckpointStorage()) return { kind: "unsupported" };
  const namespace = await namespaceFor(scope);
  return tryCheckpointLock<Promise<AvcMp4StageCleanup>>(namespace, async lock => {
    if (!lock) return { kind: "busy" };
    const root = await storageRoot();
    if (!root) return { kind: "unsupported" };
    let dir: FileSystemDirectoryHandle;
    try {
      const bucket = await root.getDirectoryHandle(STAGE_BUCKET);
      dir = await bucket.getDirectoryHandle(namespace);
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotFoundError") return { kind: "cleaned", removedFiles: 0 };
      throw error;
    }
    if (typeof dir.entries !== "function") return { kind: "unsupported" };
    const cutoff = options.discardUndelivered === true ? Infinity : Date.now() - RETAIN_STAGE_MS;
    return { kind: "cleaned", removedFiles: await sweepStages(dir, cutoff) };
  });
}

async function openStage(scope: CheckpointScope) {
  const root = await navigator.storage.getDirectory();
  const bucket = await root.getDirectoryHandle(STAGE_BUCKET, { create: true });
  const dir = await bucket.getDirectoryHandle(await namespaceFor(scope), { create: true });
  await sweepStages(dir, Date.now() - RETAIN_STAGE_MS);
  const name = Date.now() + "-" + crypto.randomUUID() + ".mp4";
  const handle = await dir.getFileHandle(name, { create: true });
  let present = true;
  return {
    handle,
    async release() {
      if (!present) return;
      try { await dir.removeEntry(name); }
      catch (error) {
        if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
      }
      present = false;
    },
  };
}

/** Strict 30 fps H.264 / AAC-LC export using the declared, exactly pinned codec extensions. */
export async function exportAvcMp4(input: ExportPlanInput, options: AvcMp4Options): Promise<AvcMp4Result> {
  const plan = prepareExportPlan(input);
  const { profile, frameCount } = plan;
  if (typeof options.mixAudio !== "function" || typeof options.renderSegment !== "function") {
    throw new TypeError("AVC MP4 export requires a renderer and a continuous audio mix");
  }
  if (!hasCheckpointStorage() || typeof AbortSignal.any !== "function" ||
      typeof AudioBuffer !== "function" || typeof VideoDecoder !== "function" ||
      profile.fps.numerator !== FPS || profile.fps.denominator !== 1) return { kind: "unsupported" };
  const maxOutputBytes = options.maxOutputBytes ?? MAX_AVC_MP4_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 65_536 || maxOutputBytes > MAX_AVC_MP4_BYTES) {
    throw new RangeError("Invalid AVC MP4 output byte budget");
  }
  const estimated = Math.ceil(frameCount * (profile.bitrate + profile.audioBitrate) / (FPS * 8)) + 32_768;
  const maxError =
    frameCount > MAX_AVC_MP4_FRAMES ? new AvcMp4LimitError("duration", MAX_AVC_MP4_FRAMES, frameCount) :
    estimated > maxOutputBytes ? new AvcMp4LimitError("estimated-bytes", maxOutputBytes, estimated) : undefined;
  if (maxError) return { kind: "failed", stage: "assemble", error: maxError };
  registerAacEncoder();
  if (!await canEncodeAudio("aac", { sampleRate: SAMPLE_RATE, numberOfChannels: CHANNELS, bitrate: profile.audioBitrate })) {
    return { kind: "unsupported" };
  }

  const hostSignal = options.signal;
  const control = new AbortController();
  const signal = hostSignal ? AbortSignal.any([hostSignal, control.signal]) : control.signal;
  const expectedSamples = frameCount * SAMPLES_PER_FRAME;
  const validation: { signature?: string } = {};
  let audioFault: { error: unknown } | undefined;
  let limitFault: AvcMp4LimitError | undefined;
  let stageQuota = false;
  let startupCleanup: { cleanupError?: unknown } = {};
  let stage: Awaited<ReturnType<typeof openStage>> | undefined;

  const result = await exportVideo(plan, {
    signal,
    renderSegment: options.renderSegment,
    ...(options.onCheckpoint ? { onCheckpoint: options.onCheckpoint } : {}),
    validateSegment: (segment, chunk) => validateAvcSegment(profile, validation, segment, chunk, signal),
    async openAssembler() {
      const owned = await openStage(plan);
      stage = owned;
      const video = new EncodedVideoPacketSource("avc");
      const audio = new AudioBufferSource({ codec: "aac", quality: new Quality({ bitrate: profile.audioBitrate }) });
      let output: Output | undefined;
      let sink: ReturnType<typeof scopedStream> | undefined;
      try {
        signal.throwIfAborted();
        sink = scopedStream(await owned.handle.createWritable(), maxOutputBytes, error => {
          if (error instanceof AvcMp4LimitError) limitFault = error;
          if (error instanceof DOMException && error.name === "QuotaExceededError") stageQuota = true;
        });
        // Retain the writer so startup cleanup can abort it before starting the muxer.
        signal.throwIfAborted();
        const target = new StreamTarget(sink.stream, { chunked: true });
        output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target });
        output.addVideoTrack(video, { frameRate: FPS });
        output.addAudioTrack(audio);
        await output.start();
        signal.throwIfAborted();
      } catch (error) {
        if (error instanceof DOMException && error.name === "QuotaExceededError") stageQuota = true;
        const secondary: unknown[] = [];
        for (const close of [() => output?.cancel(), () => sink?.abort(), () => owned.release()]) {
          try { await close(); } catch (cleanupError) { secondary.push(cleanupError); }
        }
        if (secondary.length) {
          startupCleanup = { cleanupError: secondary.length === 1 ? secondary[0] :
            new AggregateError(secondary, "Failed to close or remove private MP4 stage") };
        }
        throw error;
      }
      const muxer = output;

      let samples = 0;
      let emitting = false;
      const mixed = Promise.resolve().then(async () => {
        signal.throwIfAborted();
        await options.mixAudio(async chunk => {
          signal.throwIfAborted();
          if (emitting || !(chunk instanceof AudioBuffer) || chunk.numberOfChannels !== CHANNELS ||
              chunk.sampleRate !== SAMPLE_RATE || chunk.length < 1 || samples + chunk.length > expectedSamples) {
            throw new Error("Expected sequential, bounded 48 kHz stereo audio chunks");
          }
          emitting = true;
          samples += chunk.length;
          try { await audio.add(chunk); } finally { emitting = false; }
        }, signal);
        signal.throwIfAborted();
        if (emitting || samples !== expectedSamples) throw new Error("Continuous audio mix did not cover the video timeline");
        audio.close();
      });
      void mixed.catch(error => {
        if (!signal.aborted) {
          audioFault = { error };
          control.abort(error);
        }
        void muxer.cancel().catch(() => {});
      });

      return {
        async acceptSegment(segment, chunk) {
          const source = new Input({ formats: [MP4], source: new BlobSource(chunk) });
          try {
            const track = await source.getPrimaryVideoTrack();
            const config = await track?.getDecoderConfig();
            if (!track || !config || signature(config) !== validation.signature) throw new Error("Video checkpoint configuration changed");
            let index = segment.startFrame;
            for await (const packet of new EncodedPacketSink(track).packets()) {
              signal.throwIfAborted();
              await video.add(new EncodedPacket(packet.data, packet.type, index / FPS, 1 / FPS, index),
                index === 0 ? { decoderConfig: config } : undefined);
              index++;
            }
            if (index !== segment.endFrameExclusive) throw new Error("Video checkpoint frame count changed");
          } finally { source.dispose(); }
        },
        async finish() {
          video.close();
          await mixed;
          signal.throwIfAborted();
          await muxer.finalize();
          signal.throwIfAborted();
          const file = await owned.handle.getFile();
          signal.throwIfAborted();
          const artifact = await applyStreamedAacPresentation(file, expectedSamples, frameCount);
          if (artifact.size > maxOutputBytes) throw new AvcMp4LimitError("written-bytes", maxOutputBytes, artifact.size);
          return artifact;
        },
        async discard() {
          control.abort();
          await muxer.cancel().catch(() => {});
          await sink?.abort().catch(() => {});
          await owned.release();
        },
      };
    },
    async verifyOutput(artifact) {
      const reader = new Input({ formats: [MP4], source: new BlobSource(artifact) });
      try {
        const [video, audio] = await Promise.all([reader.getPrimaryVideoTrack(), reader.getPrimaryAudioTrack()]);
        if (!video || !audio || video.codec !== "avc" || audio.codec !== "aac" ||
            video.displayWidth !== profile.width || video.displayHeight !== profile.height ||
            audio.sampleRate !== SAMPLE_RATE || audio.numberOfChannels !== CHANNELS) return false;
        const end = await audio.getDurationFromMetadata();
        if (end === null || Math.abs(end - frameCount / FPS) > 1 / SAMPLE_RATE) return false;
        let frame = 0;
        for await (const packet of new EncodedPacketSink(video).packets(undefined, undefined, { metadataOnly: true })) {
          signal.throwIfAborted();
          if (frame >= frameCount || (frame === 0 && packet.type !== "key") || !packetAt(packet, frame++)) return false;
        }
        return frame === frameCount;
      } finally { reader.dispose(); }
    },
  });
  const cleanup = {
    ...startupCleanup,
    ...("cleanupError" in result ? { cleanupError: result.cleanupError } : {}),
  };
  if (stageQuota && !hostSignal?.aborted) {
    return { kind: "storage-full", ...cleanup };
  }
  if (limitFault && !hostSignal?.aborted) {
    return { kind: "failed", stage: "assemble", error: limitFault,
      ...cleanup };
  }
  if (audioFault && !hostSignal?.aborted) {
    if (audioFault.error instanceof DOMException && audioFault.error.name === "QuotaExceededError") {
      return { kind: "storage-full", ...cleanup };
    }
    return { kind: "failed", stage: "assemble", error: audioFault.error,
      ...cleanup };
  }
  if (result.kind !== "completed") return { ...result, ...cleanup };
  if (!stage) throw new Error("Complete export has no owned output file");
  return { ...result, release: stage.release };
}
