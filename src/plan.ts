export type ExportPlanErrorCode = "invalid-identity" | "invalid-profile" | "invalid-segments";

export class ExportPlanError extends Error {
  constructor(readonly code: ExportPlanErrorCode, message: string) {
    super(message);
    this.name = "ExportPlanError";
  }
}

export interface FrameRate {
  readonly numerator: number;
  readonly denominator: number;
}

export interface ExportProfile {
  /** Versioned host renderer fingerprint, including global color/effect semantics. */
  readonly renderer: string;
  /** Fingerprint of the exact encoder and settings not represented below. */
  readonly encoder: string;
  readonly width: number;
  readonly height: number;
  readonly fps: FrameRate;
  readonly sampleRate: number;
  readonly channels: number;
  readonly container: "mp4";
  readonly videoCodec: "avc";
  readonly audioCodec: "aac";
  readonly bitrate: number;
  readonly audioBitrate: number;
}

export interface ExportSegment {
  readonly id: string;
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  /** Opaque version for all content, fonts, assets and effect overlap in this segment. */
  readonly dependencyKey: string;
}

export interface ExportPlanInput {
  readonly projectId: string;
  readonly exportId: string;
  readonly profile: ExportProfile;
  readonly segments: readonly ExportSegment[];
}

export type FixedExportPlanInput = Omit<ExportPlanInput, "segments"> & {
  readonly frameCount: number;
  readonly framesPerSegment: number;
  /** Defaults to "s". Changing IDs prevents reuse of matching old checkpoints. */
  readonly segmentIdPrefix?: string;
  /** A complete content fingerprint or a synchronous function over each immutable range. */
  readonly dependencyKey: string | ((range: Readonly<Omit<ExportSegment, "dependencyKey">>) => string);
};

export interface PlannedSegment extends ExportSegment {
  readonly startUs: number;
  readonly endUs: number;
  readonly audioStartSample: number;
  readonly audioEndSample: number;
  /** Canonical identity, not a content digest or a storage path. */
  readonly reuseIdentity: string;
}

export interface ExportPlan {
  readonly schema: 1;
  readonly projectId: string;
  readonly exportId: string;
  readonly profile: Readonly<ExportProfile>;
  readonly frameCount: number;
  readonly segments: readonly PlannedSegment[];
}

const SCHEMA = 1;
const MAX_SEGMENTS = 10_000;
const MAX_DURATION_US = 24 * 60 * 60 * 1_000_000;

function fail(code: ExportPlanErrorCode, message: string): never {
  throw new ExportPlanError(code, message);
}

function dictionary(value: unknown, code: ExportPlanErrorCode, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(code, name + " must be an object");
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail(code, name + " must be a plain object");
  }
  return value as Record<string, unknown>;
}

function id(value: unknown, code: ExportPlanErrorCode, name: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value)) {
    fail(code, name + " is not a valid identifier");
  }
  return value;
}

function token(value: unknown, code: ExportPlanErrorCode, name: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 512 || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    fail(code, name + " must be a bounded nonempty fingerprint");
  }
  return value;
}

function integer(value: unknown, min: number, max: number, code: ExportPlanErrorCode, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    fail(code, name + " is outside the supported integer range");
  }
  return value;
}

function gcd(n: number, d: number): number {
  while (d !== 0) [n, d] = [d, n % d];
  return n;
}

function parseProfile(input: unknown): ExportProfile {
  const code = "invalid-profile";
  const p = dictionary(input, code, "profile");
  const r = dictionary(p.fps, code, "fps");
  const n = integer(r.numerator, 1, 1_000_000, code, "fps numerator");
  const d = integer(r.denominator, 1, 1_000_000, code, "fps denominator");
  if (n / d < 1 || n / d > 240) fail(code, "Unsupported frame rate");
  const divisor = gcd(n, d);
  const w = integer(p.width, 16, 4096, code, "width");
  const h = integer(p.height, 16, 4096, code, "height");
  if (w % 2 !== 0 || h % 2 !== 0) fail(code, "AVC dimensions must be even");
  if (p.container !== "mp4" || p.videoCodec !== "avc" || p.audioCodec !== "aac") {
    fail(code, "Only MP4 with AVC and AAC is supported by this contract");
  }
  if (p.sampleRate !== 48_000 || p.channels !== 2) fail(code, "Expected stereo at 48 kHz");
  return Object.freeze({
    renderer: token(p.renderer, code, "renderer"),
    encoder: token(p.encoder, code, "encoder"),
    width: w, height: h,
    fps: Object.freeze({ numerator: n / divisor, denominator: d / divisor }),
    sampleRate: p.sampleRate, channels: p.channels,
    container: p.container, videoCodec: p.videoCodec, audioCodec: p.audioCodec,
    bitrate: integer(p.bitrate, 1, 150_000_000, code, "video bitrate"),
    audioBitrate: integer(p.audioBitrate, 1, 512_000, code, "audio bitrate"),
  });
}

function maxPlanFrame(profile: ExportProfile): number {
  const { numerator, denominator } = profile.fps;
  return Number(BigInt(MAX_DURATION_US) * BigInt(numerator) / (BigInt(denominator) * 1_000_000n));
}

/**
 * Build contiguous fixed-frame segments (including a short tail) using the same
 * IDs, clock rounding and reuse rules as an explicit plan with equivalent input.
 * The caller must identify all rendering dependencies covered by each key.
 */
export function prepareFixedExportPlan(input: FixedExportPlanInput): ExportPlan {
  const value = dictionary(input, "invalid-identity", "fixed export plan");
  const projectId = id(value.projectId, "invalid-identity", "projectId");
  const exportId = id(value.exportId, "invalid-identity", "exportId");
  const profile = parseProfile(value.profile);
  const code = "invalid-segments";
  const maxFrame = maxPlanFrame(profile);
  const frameCount = integer(value.frameCount, 1, maxFrame, code, "frameCount");
  const framesPerSegment = integer(value.framesPerSegment, 1, maxFrame, code, "framesPerSegment");
  const count = Math.ceil(frameCount / framesPerSegment);
  if (count > MAX_SEGMENTS) fail(code, "Fixed plan exceeds " + MAX_SEGMENTS + " segments");
  const prefix = value.segmentIdPrefix === undefined ? "s" : value.segmentIdPrefix;
  if (typeof prefix !== "string") fail(code, "segmentIdPrefix must be a string");
  // Validate the longest generated ID before calling any host code.
  id(prefix + (count - 1), code, "generated segment id");

  const keyFor = typeof value.dependencyKey === "function"
    ? value.dependencyKey as (range: Readonly<Omit<ExportSegment, "dependencyKey">>) => unknown
    : undefined;
  const commonKey = keyFor ? undefined : token(value.dependencyKey, code, "segment dependencyKey");
  const segments: ExportSegment[] = [];
  for (let index = 0; index < count; index++) {
    const startFrame = index * framesPerSegment;
    const range = Object.freeze({ id: prefix + index, startFrame, endFrameExclusive: Math.min(startFrame + framesPerSegment, frameCount) });
    const dependencyKey = commonKey ?? token(keyFor?.(range), code, "segment dependencyKey");
    segments.push({ ...range, dependencyKey });
  }
  return prepareExportPlan({ projectId, exportId, profile, segments });
}

export function prepareExportPlan(input: unknown): ExportPlan {
  const value = dictionary(input, "invalid-identity", "export plan");
  const projectId = id(value.projectId, "invalid-identity", "projectId");
  const exportId = id(value.exportId, "invalid-identity", "exportId");
  const profile = parseProfile(value.profile);
  const code = "invalid-segments";
  const raw: unknown = value.segments;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_SEGMENTS) {
    fail(code, "Expected 1 to " + MAX_SEGMENTS + " segments");
  }

  const n = BigInt(profile.fps.numerator);
  const d = BigInt(profile.fps.denominator);
  const maxFrame = maxPlanFrame(profile);
  // Round each boundary once from the absolute frame, never add rounded durations.
  const clock = (frame: number, scale: bigint) => Number((2n * BigInt(frame) * d * scale + n) / (2n * n));
  const profileIdentity = JSON.stringify([SCHEMA, projectId, exportId, profile]);
  const seen = new Set<string>();
  const segments: PlannedSegment[] = [];
  let boundary = 0;
  for (const entry of raw as readonly unknown[]) {
    const s = dictionary(entry, code, "segment");
    const key = id(s.id, code, "segment id");
    const dependencyKey = token(s.dependencyKey, code, "segment dependencyKey");
    const startFrame = integer(s.startFrame, 0, maxFrame, code, "startFrame");
    const endFrameExclusive = integer(s.endFrameExclusive, 1, maxFrame, code, "endFrameExclusive");
    if (seen.has(key)) fail(code, "Duplicate segment id");
    if (startFrame !== boundary || endFrameExclusive <= startFrame) {
      fail(code, "Segments must start at frame zero and cover a contiguous positive range");
    }
    seen.add(key);
    boundary = endFrameExclusive;
    segments.push(Object.freeze({
      id: key, startFrame, endFrameExclusive, dependencyKey,
      startUs: clock(startFrame, 1_000_000n),
      endUs: clock(endFrameExclusive, 1_000_000n),
      audioStartSample: clock(startFrame, BigInt(profile.sampleRate)),
      audioEndSample: clock(endFrameExclusive, BigInt(profile.sampleRate)),
      reuseIdentity: JSON.stringify([profileIdentity, key, startFrame, endFrameExclusive, dependencyKey]),
    }));
  }
  return Object.freeze({
    schema: SCHEMA, projectId, exportId, profile, frameCount: boundary, segments: Object.freeze(segments),
  });
}
