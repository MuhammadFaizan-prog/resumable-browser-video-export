import { runCheckpointedWork, type CheckpointCounts, type CheckpointOptions, type CheckpointProgress,
  type CheckpointUnavailable } from "./checkpoints.js";
import { prepareExportPlan, type ExportPlanInput, type PlannedSegment } from "./plan.js";

/** An instance must own any temporary bytes it discards. The returned Blob must remain readable on success. */
export interface VideoAssembler {
  acceptSegment(segment: PlannedSegment, chunk: Blob, signal?: AbortSignal): void | Promise<void>;
  finish(signal?: AbortSignal): Blob | Promise<Blob>;
  discard(): void | Promise<void>;
}

export interface VideoExportOptions {
  readonly renderSegment: CheckpointOptions["renderSegment"];
  readonly validateSegment: NonNullable<CheckpointOptions["validateSegment"]>;
  readonly openAssembler: (signal?: AbortSignal) => VideoAssembler | Promise<VideoAssembler>;
  /** Validate actual media properties without uploading or changing the destination. */
  readonly verifyOutput: (artifact: Blob, counts: CheckpointCounts, signal?: AbortSignal) => boolean | Promise<boolean>;
  readonly signal?: AbortSignal;
  readonly onCheckpoint?: (progress: CheckpointProgress) => void;
}

export type VideoExportStage = "checkpoint" | "assemble" | "finalize" | "verify";
type Cleanup = { readonly cleanupError?: unknown };
export type VideoExportResult =
  | (CheckpointCounts & { readonly kind: "completed"; readonly artifact: Blob })
  | (Cleanup & CheckpointUnavailable)
  | (Cleanup & { readonly kind: "failed"; readonly stage: VideoExportStage; readonly error: unknown });

/**
 * Feed verified segments in order, finish privately, and return only an accepted artifact.
 * The host controls media decoding, codec-specific verification, and destination writes.
 */
export async function exportVideo(input: ExportPlanInput, options: VideoExportOptions): Promise<VideoExportResult> {
  const { renderSegment, validateSegment, openAssembler, verifyOutput, onCheckpoint, signal } = options;
  if ([renderSegment, validateSegment, openAssembler, verifyOutput].some(callback => typeof callback !== "function")) {
    throw new TypeError("Export requires renderSegment, validateSegment, openAssembler and verifyOutput functions");
  }

  const plan = prepareExportPlan(input);
  let assembler: VideoAssembler | undefined;
  let stage: VideoExportStage = "checkpoint";
  let cleanup: Cleanup = {};
  try {
    const result = await runCheckpointedWork(plan, {
      renderSegment, validateSegment,
      ...(signal ? { signal } : {}),
      ...(onCheckpoint ? { onProgress: onCheckpoint } : {}),
      async consumeSegment(segment, chunk) {
        stage = "assemble";
        assembler ??= await openAssembler(signal);
        signal?.throwIfAborted();
        await assembler.acceptSegment(segment, chunk, signal);
        stage = "checkpoint";
      },
    }, async counts => {
      stage = "finalize";
      if (!assembler) throw new Error("No assembler was initialized");
      const artifact = await assembler.finish(signal);
      signal?.throwIfAborted();
      stage = "verify";
      if (!(artifact instanceof Blob) || artifact.size === 0 || await verifyOutput(artifact, counts, signal) !== true) {
        throw new Error("The staged output did not pass media verification");
      }
      signal?.throwIfAborted();
      return { kind: "completed" as const, artifact, ...counts };
    }, async () => {
      if (!assembler) return;
      try {
        await assembler.discard();
      } catch (error) {
        cleanup = { cleanupError: error };
      }
    });
    return result.kind === "completed" ? result : { ...result, ...cleanup };
  } catch (error) {
    return { kind: "failed", stage, error, ...cleanup };
  }
}
