import { BufferTarget, CanvasSource, Mp4OutputFormat, Output } from "mediabunny";

/** Codec-specific host boundary. The app owns global frames and feeds
 * each independent MP4 a zero-based segment-local clock. */
export async function encodeAvcSegment({ canvas, fps, bitrate, startFrame, endFrameExclusive, paint, signal }) {
  const target = new BufferTarget();
  const output = new Output({format: new Mp4OutputFormat({fastStart: "in-memory"}), target});
  const source = new CanvasSource(canvas, {codec: "avc", bitrate, hardwareAcceleration: "prefer-software"});
  output.addVideoTrack(source, {frameRate: fps});
  await output.start();
  try {
    for (let frame = startFrame; frame < endFrameExclusive; frame++) {
      signal?.throwIfAborted();
      paint(frame);
      await source.add((frame - startFrame) / fps, 1 / fps, {keyFrame: frame === startFrame});
    }
    source.close();
    await output.finalize();
  } catch (error) {
    await output.cancel().catch(() => {});
    throw error;
  }
  if (!target.buffer) throw new Error("Renderer produced no segment");
  return new Blob([target.buffer], {type: "video/mp4"});
}
