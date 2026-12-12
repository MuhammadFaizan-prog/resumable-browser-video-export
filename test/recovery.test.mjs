import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareFixedExportPlan, inspectCheckpoints, runCheckpointedExport } from "../dist/index.js";

// Exercise the real checkpoint code with a deliberately small in-memory browser model.
// The journal and the media can be lost separately. This models the result of a crash,
// not the browser's filesystem durability or actual video codecs.
function storage(t) {
  const files = new Map();
  const records = new Map();
  const missing = () => new DOMException("Missing in fixture", "NotFoundError");
  const dir = {
    async getDirectoryHandle() { return dir; },
    async getFileHandle(name, { create = false } = {}) {
      if (!create && !files.has(name)) throw missing();
      return {
        async getFile() {
          if (!files.has(name)) throw missing();
          return files.get(name);
        },
        async createWritable() {
          let data;
          return {
            async write(chunk) { data = chunk; },
            async close() { files.set(name, data); },
            async abort() {},
          };
        },
      };
    },
    async removeEntry(name) { files.delete(name); },
    async *entries() { for (const key of files.keys()) yield [key, { kind: "file" }]; },
  };
  const db = {
    close() {},
    transaction(_name, mode, options) {
      if (mode === "readwrite") assert.equal(options.durability, "strict");
      const finish = () => queueMicrotask(() => tx.oncomplete?.());
      const tx = { objectStore: () => ({
        get(key) {
          const req = { result: records.get(key) };
          queueMicrotask(() => req.onsuccess());
          return req;
        },
        put(value, key) { records.set(key, value); finish(); },
        delete(key) { records.delete(key); finish(); },
        getAll() { finish(); return { result: [...records.values()] }; },
        openCursor() {
          const rows = records.entries();
          const req = {};
          function next() {
            const row = rows.next();
            req.result = row.done ? null : {
              key: row.value[0], value: row.value[1], continue: () => queueMicrotask(next),
            };
            req.onsuccess();
            if (row.done) finish();
          }
          queueMicrotask(next);
          return req;
        },
      }) };
      return tx;
    },
  };
  const globals = {
    isSecureContext: true,
    FileSystemFileHandle: class { createWritable() {} },
    IDBKeyRange: { bound() {} },
    indexedDB: { open() {
      const req = { result: db };
      queueMicrotask(() => req.onsuccess());
      return req;
    } },
    navigator: {
      storage: { getDirectory: async () => dir },
      locks: { request: (_key, _options, fn) => fn({}) },
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  return { files, records };
}

const plan = prepareFixedExportPlan({
  projectId: "fixture", exportId: "main", frameCount: 1800, framesPerSegment: 150,
  dependencyKey: "synthetic-v1",
  profile: {
    renderer: "canvas-v1", encoder: "avc-v1", width: 640, height: 360,
    fps: { numerator: 30, denominator: 1 }, sampleRate: 48000, channels: 2,
    container: "mp4", videoCodec: "avc", audioCodec: "aac",
    bitrate: 1000000, audioBitrate: 128000,
  },
});

function attempt({ stopAt, validateSegment } = {}) {
  const ctl = new AbortController();
  const rendered = [], delivered = [];
  const result = runCheckpointedExport(plan, {
    signal: ctl.signal,
    async renderSegment(s) { rendered.push(s.id); return new Blob([s.id]); },
    validateSegment: validateSegment ?? (async (s, b) => await b.text() === s.id),
    async consumeSegment(s, b) {
      assert.equal(await b.text(), s.id);
      delivered.push(s.id);
    },
    onProgress({ renderedFrames }) { if (renderedFrames === stopAt) ctl.abort(); },
  });
  return { result, rendered, delivered };
}

for (const loss of ["none", "one", "all", "corrupt"]) {
  test("legacy records with primary file loss = " + loss, async t => {
    const { files, records } = storage(t);
    assert.deepEqual(await attempt({ stopAt: 600 }).result, { kind: "cancelled" });
    assert.equal(records.size, 4);
    assert.equal(files.size, 4);
    for (const [id, { recovery, ...legacy }] of records) records.set(id, legacy);
    const second = [...records.values()][1].object;
    if (loss === "one") files.delete(second);
    if (loss === "all") files.clear();
    if (loss === "corrupt") files.set(second, new Blob(["xx"])); // same length as s1
    const unavailable = loss === "all" ? 4 : loss === "none" ? 0 : 1;
    const reusable = 600 - unavailable * 150;
    const inspection = await inspectCheckpoints(plan);
    assert.equal(inspection.kind, "inspected");
    assert.equal(inspection.unavailableEntries, unavailable);
    assert.equal(inspection.details.missingOrDamagedFiles, unavailable);
    assert.equal(inspection.matchingFrames, reusable);
    assert.equal(records.size, 4);
    const { result, rendered, delivered } = attempt();
    assert.deepEqual(await result, {
      kind: "ready-to-finalize", reusedFrames: reusable, renderedFrames: 1800 - reusable,
    });
    assert.deepEqual(delivered, plan.segments.map(s => s.id));
    assert.deepEqual(rendered, delivered.filter((_, i) =>
      loss === "all" || i >= 4 || (i === 1 && unavailable === 1)));
    assert.equal((await inspectCheckpoints(plan)).matchingFrames, 1800);
    assert.equal((await attempt().result).reusedFrames, 1800);
  });
}

for (const loss of ["one", "all", "corrupt", "unreadable"]) {
  test("recover 600 frames from the journal after primary file loss = " + loss, async t => {
    const { files, records } = storage(t);
    assert.equal((await attempt({ stopAt: 600 }).result).kind, "cancelled");
    const second = [...records.values()][1].object;
    if (loss === "one") files.delete(second);
    if (loss === "all") files.clear();
    if (loss === "corrupt") files.set(second, new Blob(["xx"]));
    if (loss === "unreadable") files.set(second, {
      size: 2, arrayBuffer() { throw new DOMException("File disappeared", "NotReadableError"); },
    });
    const inspection = await inspectCheckpoints(plan);
    assert.equal(inspection.matchingFrames, 600);
    assert.equal(inspection.unavailableEntries, 0);
    const { result, rendered, delivered } = attempt();
    assert.deepEqual(await result, {
      kind: "ready-to-finalize", reusedFrames: 600, renderedFrames: 1200,
    });
    assert.deepEqual(delivered, plan.segments.map(s => s.id));
    assert.deepEqual(rendered, delivered.slice(4));
  });
}

test("a damaged recovery copy never supplies bytes after all files are lost", async t => {
  const { files, records } = storage(t);
  await attempt({ stopAt: 600 }).result;
  files.clear();
  const row = [...records.values()][1];
  records.set([...records.keys()][1], { ...row, recovery: new Blob(["xx"]) });
  assert.equal((await inspectCheckpoints(plan)).matchingFrames, 450);
  const { result, rendered } = attempt({ validateSegment: async () => true });
  assert.equal((await result).reusedFrames, 450);
  assert.deepEqual(rendered, [plan.segments[1].id, ...plan.segments.slice(4).map(s => s.id)]);
});

test("a host validator can reject recovered bytes and request a fresh render", async t => {
  const { files } = storage(t);
  await attempt({ stopAt: 600 }).result;
  files.clear();
  let first = true;
  const { result, rendered } = attempt({ validateSegment: async () => {
    if (!first) return true;
    first = false;
    return false;
  } });
  assert.equal((await result).reusedFrames, 450);
  assert.equal(rendered[0], plan.segments[0].id);
});

test("a temporary validation error leaves all four saved segments available on retry", async t => {
  const { records, files } = storage(t);
  assert.equal((await attempt({ stopAt: 600 }).result).kind, "cancelled");
  const interrupted = attempt({ validateSegment: async () => { throw new Error("Reader offline"); } });
  await assert.rejects(interrupted.result, /Reader offline/);
  assert.deepEqual(interrupted.rendered, []);
  assert.equal(records.size, 4);
  assert.equal(files.size, 4);
  assert.equal((await attempt().result).reusedFrames, 600);
});
