import { hasCheckpointStorage, prepareFixedExportPlan, type ExportPlan } from "resumable-browser-video-export";

function element<T extends HTMLElement>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error("Missing demo control: " + selector);
  return node;
}

const byId = {
  check: element<HTMLButtonElement>("#check"), start: element<HTMLButtonElement>("#export"),
  pause: element<HTMLInputElement>("#hold"), next: element<HTMLButtonElement>("#continue"),
  stop: element<HTMLButtonElement>("#stop"), status: element<HTMLParagraphElement>("#status"),
  download: element<HTMLAnchorElement>("#download"), note: element<HTMLParagraphElement>("#delivery-note"),
  release: element<HTMLButtonElement>("#release"),
};
const report = (message: string) => { byId.status.textContent = message; };
const width = 640, height = 360, fps = 30, sampleRate = 48_000, frameCount = 120;
const scene = { title: "Field Notes", accent: "#3BE4B0", seed: 27, tones: [330, 440] };
const id = { projectId: "example-field-notes", exportId: "storyboard" };
const supported = () => globalThis.isSecureContext && hasCheckpointStorage();
let attempt: AbortController | undefined;
let finishing = false;
let waiting: (() => void) | undefined;
let staged: { url: string; release: () => Promise<void> } | undefined;
let canStart = false;

function controls() {
  byId.check.disabled = !supported() || !!attempt || !!staged || finishing;
  byId.start.disabled = !canStart || !!attempt || !!staged || finishing;
  byId.stop.disabled = !attempt;
  byId.next.hidden = !waiting;
  byId.download.hidden = !staged;
  byId.note.hidden = !staged;
  byId.release.hidden = !staged;
  byId.release.disabled = finishing;
}

async function plan(): Promise<ExportPlan> {
  // This example has procedural visuals, no uploaded bytes or fonts to fingerprint.
  // If adding assets, include their content identity and any timeline effects in affected keys.
  const data = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(scene)));
  const sceneKey = Array.from(new Uint8Array(data), byte => byte.toString(16).padStart(2, "0")).join("");
  return prepareFixedExportPlan({
    ...id,
    frameCount, framesPerSegment: 60, segmentIdPrefix: "scene-", dependencyKey: sceneKey,
    profile: {
      renderer: "storyboard-canvas-v1", encoder: "mb-1.55.3-avc-soft-v1",
      width, height, fps: {numerator: fps, denominator: 1}, sampleRate, channels: 2,
      container: "mp4", videoCodec: "avc", audioCodec: "aac", bitrate: 2_000_000, audioBitrate: 128_000,
    },
  });
}

async function inspect() {
  if (!supported()) {
    canStart = false;
    report("Resume isn't available here. Use localhost or HTTPS and a browser profile with writable storage.");
    controls();
    return;
  }
  finishing = true;
  controls();
  try {
    // The optional media code stays out of the initial UI entry.
    const { inspectAvcMp4Checkpoints } = await import("resumable-browser-video-export/avc-mp4");
    const result = await inspectAvcMp4Checkpoints(await plan());
    if (result.kind !== "inspected") {
      canStart = false;
      report(result.kind === "busy" ? "Another tab is using this job. Check again when it stops." :
        "Could not check this job: " + result.kind + ". Keep your editor's normal export available.");
      return;
    }
    canStart = true;
    byId.status.dataset.verified = String(result.matchingFrames);
    byId.start.textContent = result.matchingFrames ? "Resume export" : "Export MP4";
    const suffix = result.changedEntries || result.unavailableEntries ?
      " Some work no longer matches or could not be verified." : "";
    report(result.matchingFrames + " frames verified for this export." + suffix);
  } catch (error) {
    canStart = false; console.error(error); report("Could not check saved progress.");
  } finally {
    finishing = false; controls();
  }
}

function paint(ctx: CanvasRenderingContext2D, n: number) {
  ctx.fillStyle = "#13233D"; ctx.fillRect(0, 0, width, height);
  // Draw lines and blocks rather than depending on a remotely loaded font.
  ctx.fillStyle = "#F5F4EF"; ctx.fillRect(40, 38, 124, 12); ctx.fillRect(40, 58, 81, 7);
  ctx.fillStyle = scene.accent;
  const x = 55 + (n * 13 + scene.seed) % 510;
  ctx.beginPath(); ctx.arc(x, 184 + Math.sin(n / 7) * 51, 25, 0, 2 * Math.PI); ctx.fill();
  ctx.fillRect(40, 330, Math.trunc((n + 1) / frameCount * 560), 5);
}

async function run() {
  if (!supported() || !canStart || attempt || staged) return;
  attempt = new AbortController();
  const signal = attempt.signal;
  const hold = byId.pause.checked;
  controls();
  try {
    const [{ exportAvcMp4 }, { encodeAvcSegment }] =
      await Promise.all([import("resumable-browser-video-export/avc-mp4"), import("./renderer.mjs")]);
    const input = await plan();
    const trace: string[] = [];
    const result = await exportAvcMp4(input, {
      signal,
      async renderSegment(segment, segmentSignal) {
        segmentSignal?.throwIfAborted();
        if (hold && segment.startFrame === 60) {
          await new Promise<void>((resolve, reject) => {
            if (signal.aborted) { reject(signal.reason); return; }
            const stop = () => { waiting = undefined; controls(); reject(signal.reason); };
            waiting = () => { signal.removeEventListener("abort", stop); waiting = undefined; controls(); resolve(); };
            signal.addEventListener("abort", stop, {once: true});
            report("First segment saved. Close this tab/browser now, or continue without interruption.");
            controls();
          });
        }
        segmentSignal?.throwIfAborted();
        trace.push(segment.id);
        const canvas = document.createElement("canvas");
        Object.assign(canvas, {width, height});
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("No 2D canvas available");
        return encodeAvcSegment({
          canvas, fps, bitrate: input.profile.bitrate, startFrame: segment.startFrame,
          endFrameExclusive: segment.endFrameExclusive,
          paint: frame => paint(ctx, frame),
          signal: segmentSignal,
        });
      },
      async mixAudio(emit, mixSignal) {
        const totalSamples = input.segments.at(-1)!.audioEndSample; // Validated, non-empty plan.
        for (let offset = 0; offset < totalSamples; offset += sampleRate) {
          mixSignal.throwIfAborted();
          const block = new AudioBuffer({length: Math.min(sampleRate, totalSamples - offset),
            numberOfChannels: 2, sampleRate});
          for (let ch = 0; ch < 2; ch++) {
            const lane = block.getChannelData(ch);
            for (let i = 0; i < lane.length; i++) {
              const absoluteTime = (offset + i) / sampleRate;
              lane[i] = 0.1 * Math.sin(2 * Math.PI * scene.tones[ch]! * absoluteTime);
            }
          }
          await emit(block); // One continuous mix for the full timeline.
        }
      },
      onCheckpoint(event) {
        byId.status.dataset.saved = String(event.renderedFrames);
        byId.status.dataset.reused = String(event.reusedFrames);
        report(event.reusedFrames + " reused, " + event.renderedFrames + " newly saved.");
      },
    });
    byId.status.dataset.trace = trace.join(",");
    if (result.kind !== "completed") {
      if (result.kind === "failed") console.error(result.stage, result.error);
      report("No verified MP4 was delivered: " + result.kind + ". Normal export remains your editor's fallback.");
      return;
    }
    let url: string;
    try { url = URL.createObjectURL(result.artifact); }
    catch (error) { await result.release(); throw error; }
    staged = {url, release: result.release};
    byId.download.href = url;
    report("MP4 ready for you to download: " + result.reusedFrames + " reused, " + result.renderedFrames + " newly saved.");
  } catch (error) {
    console.error(error); report("Export didn't produce a downloadable file.");
  } finally {
    attempt = undefined; waiting = undefined; controls();
  }
}

byId.check.onclick = () => void inspect();
byId.start.onclick = () => void run();
byId.stop.onclick = () => attempt?.abort();
byId.next.onclick = () => waiting?.();
byId.release.onclick = async () => {
  if (!staged || finishing) return;
  finishing = true; controls();
  try {
    await staged.release(); URL.revokeObjectURL(staged.url);
    staged = undefined; byId.download.removeAttribute("href");
    report("Result dismissed. This didn't delete checkpoints or downloaded files.");
  } catch (error) {
    console.error(error); report("Could not release the staged file.");
  } finally { finishing = false; controls(); }
};

report(supported() ? "Check this project's saved work before exporting." :
  "Recovery is unavailable: use a secure origin and a profile with writable browser storage.");
controls();
