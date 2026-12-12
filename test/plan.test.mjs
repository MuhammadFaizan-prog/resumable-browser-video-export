import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareExportPlan, ExportPlanError, hasCheckpointStorage, maintainCheckpoints, runCheckpointedExport } from "../dist/index.js";

const sample = () => ({
  projectId: "demo", exportId: "main",
  profile: {
    renderer: "braincut-trial.1", encoder: "chromium-158",
    width: 1920, height: 1080, fps: { numerator: 30_000, denominator: 1_001 },
    sampleRate: 48_000, channels: 2, container: "mp4", videoCodec: "avc",
    audioCodec: "aac", bitrate: 6_000_000, audioBitrate: 192_000,
  },
  segments: [
    { id: "a", startFrame: 0, endFrameExclusive: 60, dependencyKey: "a-v1" },
    { id: "b", startFrame: 60, endFrameExclusive: 120, dependencyKey: "b-v1" },
  ],
});

test("uses a rational clock and joins adjacent segments without leaving a gap", () => {
  const p = prepareExportPlan(sample());
  assert.equal(p.frameCount, 120);
  assert.equal(p.segments[0].endUs, 2_002_000);
  assert.equal(p.segments[1].startUs, p.segments[0].endUs);
  assert.equal(p.segments[1].endUs, 4_004_000);
  assert.equal(p.segments[0].audioEndSample, 96_096);
});

test("time and audio rounding derive from the origin (not previous segment length)", () => {
  const v = sample();
  v.profile.fps = { numerator: 24_000, denominator: 1001 };
  v.segments = Array.from({ length: 10 }, (_, i) => ({
    id: String(i), startFrame: i, endFrameExclusive: i + 1, dependencyKey: "v1",
  }));
  const p = prepareExportPlan(v);
  assert.equal(p.segments[9].endUs, 417_083);
  assert.equal(p.segments[9].audioEndSample, 20_020);
});

test("rejects malformed ranges, duplicate segment IDs, and gap/overlap", () => {
  for (const mutate of [
    (v) => { v.segments = []; },
    (v) => { v.segments[0].startFrame = 1; },
    (v) => { v.segments[1].startFrame = 59; },
    (v) => { v.segments[1].startFrame = 61; },
    (v) => { v.segments[1].endFrameExclusive = 60; },
    (v) => { v.segments[1].id = "a"; },
    (v) => { v.segments[1].endFrameExclusive = 60.5; },
  ]) {
    const v = sample(); mutate(v);
    assert.throws(() => prepareExportPlan(v), e => e instanceof ExportPlanError && e.code === "invalid-segments");
  }
});

test("rejects unsafe IDs, oversized plans, unsupported profiles and non-finite time", () => {
  const tests = [
    ["invalid-identity", v => { v.projectId = "../outside"; }],
    ["invalid-identity", v => { v.exportId = ""; }],
    ["invalid-profile", v => { v.profile.sampleRate = Infinity; }],
    ["invalid-profile", v => { v.profile.fps.denominator = 0; }],
    ["invalid-profile", v => { v.profile.videoCodec = "vp8"; }],
    ["invalid-profile", v => { v.profile.audioBitrate = 0; }],
    ["invalid-profile", v => { v.profile.width = 9_999_999_999; }],
    ["invalid-segments", v => { v.segments[1].endFrameExclusive = Number.MAX_SAFE_INTEGER; }],
    ["invalid-segments", v => { v.segments.length = 100_001; }],
  ];
  for (const [code, mutate] of tests) {
    const v = sample(); mutate(v);
    assert.throws(() => prepareExportPlan(v), e => e instanceof ExportPlanError && e.code === code);
  }
});

test("local edits invalidate only the affected declared dependency", () => {
  const x = sample();
  const before = prepareExportPlan(x);
  x.segments[1].dependencyKey = "caption changed";
  const after = prepareExportPlan(x);
  assert.equal(before.segments[0].reuseIdentity, after.segments[0].reuseIdentity);
  assert.notEqual(before.segments[1].reuseIdentity, after.segments[1].reuseIdentity);
});

test("host renderer, codec profile, range and job identity cannot share stale chunks", () => {
  const before = prepareExportPlan(sample());
  for (const mutate of [
    v => { v.profile.renderer = "braincut-trial.2"; },
    v => { v.profile.encoder = "chromium-159"; },
    v => { v.profile.audioBitrate = 128_000; },
    v => { v.profile.width = 1280; },
    v => { v.segments[0].endFrameExclusive = v.segments[1].startFrame = 61; },
    v => { v.exportId = "different"; },
  ]) {
    const v = sample(); mutate(v);
    assert.notEqual(prepareExportPlan(v).segments[0].reuseIdentity, before.segments[0].reuseIdentity);
  }
});

test("reduced equal frame rates use the same identity; canonical object order does not matter", () => {
  const x = sample();
  const before = prepareExportPlan(x);
  x.profile = { ...x.profile, fps: { denominator: 2002, numerator: 60_000 } };
  assert.equal(prepareExportPlan(x).segments[0].reuseIdentity, before.segments[0].reuseIdentity);
});

test("result owns an immutable snapshot; host edits cannot mutate prepared data", () => {
  const x = sample(); const p = prepareExportPlan(x);
  x.profile.fps.numerator = 24;
  x.segments[0].endFrameExclusive = 50;
  assert.equal(p.profile.fps.numerator, 30_000);
  assert.equal(p.segments[0].endFrameExclusive, 60);
  assert.throws(() => { p.segments[0].endFrameExclusive = 400; }, TypeError);
});

test("handles non-TypeScript callers without accepting unknown input", () => {
  for (const x of [null, undefined, 1, []]) {
    assert.throws(() => prepareExportPlan(x), e => e instanceof ExportPlanError && e.code === "invalid-identity");
  }
});

function browserCapabilities(t, { writable = true, denied = false, quota = false } = {}) {
  class Handle {}
  if (writable) Handle.prototype.createWritable = () => {};
  const values = {
    isSecureContext: true,
    FileSystemFileHandle: Handle,
    indexedDB: { open() { assert.fail("Journal must not be opened"); } },
    IDBKeyRange: { bound() {} },
    navigator: {
      locks: { request(_name, _options, callback) { return callback({}); } },
      storage: { async getDirectory() {
        if (denied) throw new DOMException("Denied by browser", "SecurityError");
        if (quota) throw new DOMException("No space", "QuotaExceededError");
        assert.fail("OPFS must not be accessed");
      } },
    },
  };
  const descriptors = Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
}

const mustNotRender = {
  async renderSegment() { assert.fail("No frame may be rendered"); },
  async consumeSegment() { assert.fail("No packet may be consumed"); },
};

test("detects read-only OPFS before touching the cache or rendering", async t => {
  browserCapabilities(t, { writable: false });
  assert.equal(hasCheckpointStorage(), false);
  assert.deepEqual(await runCheckpointedExport(sample(), mustNotRender), { kind: "unsupported" });
  assert.deepEqual(await maintainCheckpoints(sample(), "clear"), { kind: "unsupported" });
});

test("reports a blocked OPFS origin as unsupported before rendering", async t => {
  browserCapabilities(t, { denied: true });
  assert.equal(hasCheckpointStorage(), true);
  assert.deepEqual(await runCheckpointedExport(sample(), mustNotRender), { kind: "unsupported" });
  assert.deepEqual(await maintainCheckpoints(sample(), "compact"), { kind: "unsupported" });
});

test("distinguishes exhausted storage from missing write support", async t => {
  browserCapabilities(t, { quota: true });
  assert.deepEqual(await runCheckpointedExport(sample(), mustNotRender), { kind: "storage-full" });
});

function interceptedOpen(t) {
  browserCapabilities(t);
  navigator.storage.getDirectory = async () => ({
    async getDirectoryHandle() { throw new DOMException("Absent", "NotFoundError"); },
  });
  let closeCount = 0, upgradeCount = 0, abortCount = 0;
  const request = {
    result: { close() { closeCount++; }, createObjectStore() { upgradeCount++; } },
    transaction: { abort() { abortCount++; } },
  };
  indexedDB.open = () => {
    queueMicrotask(() => request.onblocked());
    return request;
  };
  return { request, counts: () => ({ closeCount, upgradeCount, abortCount }) };
}

test("closes a journal handle delivered after the blocked request was rejected", async t => {
  const { request, counts } = interceptedOpen(t);
  await assert.rejects(maintainCheckpoints(sample(), "compact"), { name: "InvalidStateError" });
  request.onsuccess();
  assert.deepEqual(counts(), { closeCount: 1, upgradeCount: 0, abortCount: 0 });
});

test("does not create a schema for an upgrade that arrives after the export gave up", async t => {
  const { request, counts } = interceptedOpen(t);
  await assert.rejects(maintainCheckpoints(sample(), "compact"), { name: "InvalidStateError" });
  request.onupgradeneeded();
  assert.deepEqual(counts(), { closeCount: 0, upgradeCount: 0, abortCount: 1 });
});

test("abort releases the lock while the IndexedDB open request is still pending", async t => {
  browserCapabilities(t);
  let closeCount = 0;
  const request = { result: { close() { closeCount++; } } };
  let opened;
  const requested = new Promise(resolve => { opened = resolve; });
  navigator.storage.getDirectory = async () => ({
    async getDirectoryHandle() { return this; },
  });
  indexedDB.open = () => { opened(); return request; };
  const abort = new AbortController();
  const run = runCheckpointedExport(sample(), {...mustNotRender, signal: abort.signal});
  await requested;
  abort.abort();
  const timeout = new Promise((_,reject) => { const timer=setTimeout(() => reject(Error("ABORT_HELD_LOCK")),500); timer.unref(); });
  assert.deepEqual(await Promise.race([run, timeout]), { kind: "cancelled" });
  request.onsuccess();
  assert.equal(closeCount, 1);
});
