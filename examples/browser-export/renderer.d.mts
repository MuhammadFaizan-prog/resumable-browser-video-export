/** Narrow host-owned boundary around the example's pinned JS media renderer. */
export interface AvcSegmentRequest {
  canvas: HTMLCanvasElement;
  fps: number;
  bitrate: number;
  startFrame: number;
  endFrameExclusive: number;
  paint(frame: number): void;
  signal?: AbortSignal;
}
export function encodeAvcSegment(request: AvcSegmentRequest): Promise<Blob>;
