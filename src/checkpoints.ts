import { prepareExportPlan, ExportPlanError, type ExportPlan, type ExportPlanInput, type PlannedSegment } from "./plan.js";

export interface CheckpointProgress {
  readonly source: "rendered" | "reused";
  readonly segment: PlannedSegment;
  readonly renderedFrames: number;
  readonly reusedFrames: number;
}

export interface CheckpointOptions {
  readonly renderSegment: (segment: PlannedSegment, signal?: AbortSignal) => Promise<Blob>;
  /** Consumes verified bytes in plan order. Does not imply container finalization. */
  /** Return false for known-invalid media; throw when validation cannot complete. */
  readonly validateSegment?: (segment: PlannedSegment, chunk: Blob) => Promise<boolean>;
  readonly consumeSegment: (segment: PlannedSegment, chunk: Blob) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: CheckpointProgress) => void;
}

export interface CheckpointCounts {
  readonly renderedFrames: number;
  readonly reusedFrames: number;
}

export type CheckpointUnavailable = { readonly kind: "busy" | "unsupported" | "cancelled" | "storage-full" };
export type CheckpointResult =
  | (CheckpointCounts & { readonly kind: "ready-to-finalize" })
  | CheckpointUnavailable;

export type CheckpointScope = Pick<ExportPlanInput, "projectId" | "exportId">;

export type CheckpointMaintenanceResult =
  | { readonly kind: "cleaned"; readonly removedFiles: number }
  | { readonly kind: "busy" | "unsupported" };

const CACHE = "rve-checkpoints-v1";
const TABLE = "segments";
const CHUNK_NAME = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.chunk$/;
const MAX_CHUNK_BYTES = 24 * 1024 * 1024;

interface RecordV1 {
  readonly schema: 1;
  readonly identity: string;
  readonly object: string;
  readonly length: number;
  readonly sha256: string;
  /** Independent bytes stored atomically with the journal entry. Absent on older checkpoints. */
  readonly recovery?: Blob;
}

async function digest(data: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<string> {
  const raw = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(raw), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function digestBlob(blob: Blob, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const bytes = await blob.arrayBuffer();
  signal?.throwIfAborted();
  return digest(bytes);
}

const NO_JOURNAL = Symbol('no checkpoint journal');

function journal(signal?: AbortSignal, existingOnly = false): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const r = indexedDB.open(CACHE, 1);
    let abandoned = false;
    const detach = () => signal?.removeEventListener("abort", abort);
    const giveUp = (error: unknown) => {
      abandoned = true;
      detach();
      reject(error);
    };
    const abort = () => giveUp(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    r.onupgradeneeded = () => {
      // A blocked request can wake after the caller already stopped waiting.
      if (!abandoned && existingOnly) giveUp(NO_JOURNAL);
      if (abandoned) r.transaction?.abort();
      else r.result.createObjectStore(TABLE);
    };
    r.onsuccess = () => {
      const db = r.result;
      if (abandoned) {
        db.close();
        return;
      }
      db.onversionchange = () => db.close();
      detach();
      resolve(db);
    };
    r.onerror = () => giveUp(r.error);
    r.onblocked = () => giveUp(new DOMException("Checkpoint journal is blocked", "InvalidStateError"));
  });
}

function read(db: IDBDatabase, slot: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TABLE, "readonly");
    const r = tx.objectStore(TABLE).get(slot);
    r.onsuccess = () => resolve(r.result as unknown);
    r.onerror = () => reject(r.error);
    tx.onabort = () => reject(tx.error);
  });
}

function publish(db: IDBDatabase, slot: string, value: RecordV1): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TABLE, "readwrite", { durability: "strict" });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    // Request errors bubble before the transaction has its final error (including quota).
    // Let the default abort complete before reporting the failure to the caller.
    tx.objectStore(TABLE).put(value, slot);
  });
}

function invalidate(db: IDBDatabase, slot: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TABLE, "readwrite", { durability: "strict" });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
    tx.objectStore(TABLE).delete(slot);
  });
}

function boundedBlob(blob: Blob): boolean {
  return blob.size > 0 && blob.size <= MAX_CHUNK_BYTES;
}

function matching(value: unknown, identity: string): value is RecordV1 {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Partial<RecordV1>;
  return r.schema === 1 && r.identity === identity &&
    typeof r.object === "string" && CHUNK_NAME.test(r.object) &&
    typeof r.length === "number" && Number.isInteger(r.length) &&
    r.length > 0 && r.length <= MAX_CHUNK_BYTES &&
    typeof r.sha256 === "string" && /^[a-f0-9]{64}$/.test(r.sha256);
}

async function reusable(
  dir: FileSystemDirectoryHandle, db: IDBDatabase, slot: string, segment: PlannedSegment, signal?: AbortSignal,
): Promise<Blob | null> {
  const rec = await read(db, slot);
  signal?.throwIfAborted();
  if (!matching(rec, segment.reuseIdentity)) return null;
  return savedChunk(dir, rec, signal);
}

async function savedChunk(dir: FileSystemDirectoryHandle | undefined, rec: RecordV1, signal?: AbortSignal): Promise<Blob | null> {
  async function verified(blob: Blob): Promise<boolean> {
    return blob.size === rec.length && await digestBlob(blob, signal) === rec.sha256;
  }
  let readFailure: DOMException | undefined;
  if (dir) {
    try {
      const handle = await dir.getFileHandle(rec.object);
      signal?.throwIfAborted();
      const file = await handle.getFile();
      if (await verified(file)) return file;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof DOMException)) throw error;
      if (error.name === "NotReadableError") readFailure = error;
      else if (error.name !== "NotFoundError") throw error;
    }
  }
  // A restart may lose the whole OPFS directory while the journal survives.
  signal?.throwIfAborted();
  if (rec.recovery instanceof Blob) {
    try {
      if (await verified(rec.recovery)) return rec.recovery;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
  }
  // A temporary read error on the only remaining copy must not invalidate it.
  if (readFailure) throw readFailure;
  return null;
}

async function validationVerdict(
  validate: NonNullable<CheckpointOptions["validateSegment"]>,
  segment: PlannedSegment,
  chunk: Blob,
  signal?: AbortSignal,
): Promise<boolean> {
  const verdict = await validate(segment, chunk);
  signal?.throwIfAborted();
  if (typeof verdict !== "boolean") {
    throw new TypeError("Segment validator must return a boolean verdict");
  }
  return verdict;
}

async function commit(
  dir: FileSystemDirectoryHandle,
  db: IDBDatabase,
  slot: string,
  segment: PlannedSegment,
  chunk: Blob,
  validate: CheckpointOptions["validateSegment"],
  signal?: AbortSignal,
): Promise<Blob> {
  signal?.throwIfAborted();
  if (!(chunk instanceof Blob) || !boundedBlob(chunk)) {
    throw new RangeError("Invalid checkpoint bytes: expected a nonempty Blob up to 24 MiB");
  }
  // Snapshot the renderer's bytes. A File, slice or other file-backed Blob could
  // otherwise depend on the very storage entry that we need to recover from.
  const bytes = await chunk.arrayBuffer();
  signal?.throwIfAborted();
  const sha256 = await digest(bytes);
  signal?.throwIfAborted();
  const object = crypto.randomUUID() + ".chunk";
  let writer: FileSystemWritableFileStream | undefined;
  let published = false;
  try {
    const handle = await dir.getFileHandle(object, { create: true });
    signal?.throwIfAborted();
    writer = await handle.createWritable();
    signal?.throwIfAborted();
    await writer.write(chunk);
    signal?.throwIfAborted();
    await writer.close();
    writer = undefined;
    signal?.throwIfAborted();
    const saved = await handle.getFile();
    signal?.throwIfAborted();
    if (saved.size !== chunk.size || await digestBlob(saved, signal) !== sha256) {
      throw new Error("Checkpoint write did not match the rendered bytes");
    }
    signal?.throwIfAborted();
    if (validate && !await validationVerdict(validate, segment, saved, signal)) {
      throw new Error("Rendered segment failed host validation; not published");
    }
    signal?.throwIfAborted();
    // Publish both in one strict transaction. Replacing, pruning or clearing a
    // record also retires its recovery bytes without a separate cleanup pass.
    const recovery = new Blob([bytes], { type: saved.type });
    await publish(db, slot, { schema: 1, identity: segment.reuseIdentity, object, length: saved.size, sha256, recovery });
    published = true;
    return saved;
  } finally {
    if (writer) await writer.abort().catch(() => undefined);
    // Only our own new uncommitted object may be removed here; old committed work stays.
    if (!published) await dir.removeEntry(object).catch(() => undefined);
  }
}

/** A synchronous capability check, not a quota or permission guarantee. */
export function hasCheckpointStorage(): boolean {
  return typeof navigator !== "undefined" && globalThis.isSecureContext === true &&
    typeof navigator.locks?.request === "function" &&
    typeof navigator.storage?.getDirectory === "function" &&
    typeof globalThis.FileSystemFileHandle?.prototype.createWritable === "function" &&
    typeof globalThis.indexedDB?.open === "function" && typeof globalThis.IDBKeyRange?.bound === "function" &&
    typeof globalThis.crypto?.subtle?.digest === "function" && typeof globalThis.crypto?.randomUUID === "function";
}

export async function storageRoot(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await navigator.storage.getDirectory();
  } catch (error) {
    if (error instanceof DOMException && ["SecurityError", "NotAllowedError"].includes(error.name)) return null;
    throw error;
  }
}

export function namespaceFor({ projectId, exportId }: CheckpointScope): Promise<string> {
  return digest(new TextEncoder().encode(JSON.stringify([projectId, exportId])));
}

export function tryCheckpointLock<T>(namespace: string, callback: LockGrantedCallback<T>): Promise<T> {
  return navigator.locks.request(CACHE + ":" + namespace, { ifAvailable: true }, callback);
}

function namespaceRange(namespace: string): IDBKeyRange {
  // A colon immediately precedes every segment ID, so the prefix ends before semicolon.
  return IDBKeyRange.bound(namespace + ":", namespace + ";", false, true);
}

async function liveObjects(db: IDBDatabase, namespace: string): Promise<Set<string>> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TABLE, "readonly");
    const request = tx.objectStore(TABLE).getAll(namespaceRange(namespace));
    tx.oncomplete = () => {
      const live = new Set<string>();
      for (const value of request.result as unknown[]) {
        if (typeof value !== "object" || value === null) continue;
        const name = (value as Partial<RecordV1>).object;
        if (typeof name === "string" && CHUNK_NAME.test(name)) live.add(name);
      }
      resolve(live);
    };
    tx.onabort = () => reject(tx.error);
  });
}

async function clearJournal(db: IDBDatabase, namespace: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TABLE, "readwrite", { durability: "strict" });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.objectStore(TABLE).delete(namespaceRange(namespace));
  });
}

async function removeOrphans(dir: FileSystemDirectoryHandle, live: ReadonlySet<string>): Promise<number> {
  // Snapshot names before deleting, so removals cannot perturb directory iteration.
  const unused: string[] = [];
  for await (const [name, entry] of dir.entries()) {
    if (entry.kind === "file" && CHUNK_NAME.test(name) && !live.has(name)) unused.push(name);
  }
  for (const name of unused) await dir.removeEntry(name);
  return unused.length;
}

/** On-device, aggregate-only diagnostics; no checkpoint paths, identities, or media. */
export interface CheckpointInspectionDetails {
  /** A caller validator may check container/codec properties; this is not final-output verification. */
  readonly basis: "stored-bytes" | "caller-validator";
  readonly invalidRecords: number;
  readonly missingOrDamagedFiles: number;
  readonly rejectedByValidator: number;
}

export type CheckpointInspection =
  | { readonly kind: "inspected"; readonly totalFrames: number; readonly matchingFrames: number;
      readonly changedEntries: number; readonly unavailableEntries: number;
      /** Returned by this SDK; optional so existing host-synthesized empty results still type-check. */
      readonly details?: CheckpointInspectionDetails }
  | { readonly kind: "busy" | "unsupported" | "cancelled" };

async function scopedRecords(db: IDBDatabase, namespace: string): Promise<Map<IDBValidKey, unknown>> {
  return new Promise((resolve, reject) => {
    const rows = new Map<IDBValidKey, unknown>();
    const tx = db.transaction(TABLE, "readonly");
    const req = tx.objectStore(TABLE).openCursor(namespaceRange(namespace));
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) { rows.set(cursor.key, cursor.value); cursor.continue(); }
    };
    tx.oncomplete = () => resolve(rows);
    tx.onabort = () => reject(tx.error);
  });
}

/** Cheap read-only presence check. A true result does not prove compatibility or valid media. */
export async function checkpointPresence(
  scope: CheckpointScope, signal?: AbortSignal,
): Promise<"present" | "empty" | "busy" | "unsupported" | "cancelled"> {
  if (!hasCheckpointStorage()) return "unsupported";
  try {
    signal?.throwIfAborted();
    const namespace = await namespaceFor(scope);
    return await tryCheckpointLock(namespace, async lock => {
      if (!lock) return "busy";
      signal?.throwIfAborted();
      let db: IDBDatabase;
      try { db = await journal(signal, true); }
      catch (error) { if (error === NO_JOURNAL) return "empty"; throw error; }
      try {
        const key = await new Promise<IDBValidKey | undefined>((resolve, reject) => {
          const tx = db.transaction(TABLE, "readonly");
          const req = tx.objectStore(TABLE).getKey(namespaceRange(namespace));
          tx.oncomplete = () => resolve(req.result);
          tx.onabort = () => reject(tx.error);
        });
        signal?.throwIfAborted();
        return key === undefined ? "empty" : "present";
      } finally { db.close(); }
    });
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) return "cancelled";
    throw error;
  }
}

/** Read-only snapshot of current plan matches. The exporter rechecks before consuming any bytes. */
export async function inspectCheckpoints(
  input: ExportPlanInput,
  options: Pick<CheckpointOptions, "signal" | "validateSegment"> = {},
): Promise<CheckpointInspection> {
  const plan = prepareExportPlan(input);
  const { signal, validateSegment } = options;
  const basis = validateSegment ? "caller-validator" : "stored-bytes";
  const none = { kind: "inspected", totalFrames: plan.frameCount, matchingFrames: 0,
    changedEntries: 0, unavailableEntries: 0,
    details: { basis, invalidRecords: 0, missingOrDamagedFiles: 0, rejectedByValidator: 0 } } as const;
  if (!hasCheckpointStorage()) return { kind: "unsupported" };
  try {
    signal?.throwIfAborted();
    const namespace = await namespaceFor(plan);
    return await tryCheckpointLock<Promise<CheckpointInspection>>(namespace, async lock => {
      if (!lock) return { kind: "busy" };
      signal?.throwIfAborted();
      const root = await storageRoot();
      if (!root) return { kind: "unsupported" };
      // Open an existing journal only. A nonexistent journal must never be created by a UI preview.
      let db: IDBDatabase;
      try { db = await journal(signal, true); }
      catch (error) { if (error === NO_JOURNAL) return none; throw error; }
      try {
        const rows = await scopedRecords(db, namespace);
        signal?.throwIfAborted();
        if (!rows.size) return none;
        let dir: FileSystemDirectoryHandle | undefined;
        try {
          const cache = await root.getDirectoryHandle(CACHE);
          dir = await cache.getDirectoryHandle(namespace);
        } catch (error) {
          if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
        }
        let matchingFrames = 0, changedEntries = 0;
        let invalidRecords = 0, missingOrDamagedFiles = 0, rejectedByValidator = 0;
        for (const segment of plan.segments) {
          signal?.throwIfAborted();
          const slot = namespace + ":" + segment.id;
          if (!rows.has(slot)) continue;
          const record = rows.get(slot);
          rows.delete(slot);
          const identity = typeof record === "object" && record !== null ? (record as Partial<RecordV1>).identity : null;
          if (typeof identity !== "string" || !matching(record, identity)) { invalidRecords++; continue; }
          if (identity !== segment.reuseIdentity) { changedEntries++; continue; }
          const chunk = await savedChunk(dir, record, signal);
          signal?.throwIfAborted();
          if (!chunk) { missingOrDamagedFiles++; continue; }
          if (validateSegment && !await validationVerdict(validateSegment, segment, chunk, signal)) { rejectedByValidator++; continue; }
          matchingFrames += segment.endFrameExclusive - segment.startFrame;
        }
        signal?.throwIfAborted();
        return { ...none, matchingFrames, changedEntries: changedEntries + rows.size,
          unavailableEntries: invalidRecords + missingOrDamagedFiles + rejectedByValidator,
          details: { basis, invalidRecords, missingOrDamagedFiles, rejectedByValidator } };
      } finally { db.close(); }
    });
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) return { kind: "cancelled" };
    throw error;
  }
}

/** Checkpoint data only. "clear" forgets this export's saved work; it never deletes media or final files. */
export async function maintainCheckpoints(
  scope: CheckpointScope, mode: "compact" | "clear",
): Promise<CheckpointMaintenanceResult> {
  const { projectId, exportId } = scope;
  const validId = (id: unknown) => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(id);
  if (!validId(projectId) || !validId(exportId)) {
    throw new ExportPlanError("invalid-identity", "Invalid checkpoint scope");
  }
  if (mode !== "compact" && mode !== "clear") throw new TypeError("Invalid checkpoint maintenance mode");
  if (!hasCheckpointStorage()) return { kind: "unsupported" };
  const namespace = await namespaceFor({ projectId, exportId });
  return tryCheckpointLock<Promise<CheckpointMaintenanceResult>>(namespace, async lock => {
    if (!lock) return { kind: "busy" };
    const root = await storageRoot();
    if (!root) return { kind: "unsupported" };
    let dir: FileSystemDirectoryHandle | undefined;
    try {
      const cache = await root.getDirectoryHandle(CACHE);
      dir = await cache.getDirectoryHandle(namespace);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
    const db = await journal();
    try {
      if (dir && typeof dir.entries !== "function") return { kind: "unsupported" };
      // Forget references first. A crash after this point leaves only unreferenced bytes.
      if (mode === "clear") await clearJournal(db, namespace);
      if (!dir) return { kind: "cleaned", removedFiles: 0 };
      const live = mode === "compact" ? await liveObjects(db, namespace) : new Set<string>();
      return { kind: "cleaned", removedFiles: await removeOrphans(dir, live) };
    } finally {
      db.close();
    }
  });
}

export type CheckpointPruneResult =
  | { readonly kind: "cleaned"; readonly removedEntries: number; readonly removedFiles: number }
  | { readonly kind: "busy" | "unsupported" };

/** Reclaim only work outside this exact plan, preserving unchanged segments. */
export async function discardOutdatedCheckpoints(input: ExportPlanInput): Promise<CheckpointPruneResult> {
  const plan = prepareExportPlan(input);
  if (!hasCheckpointStorage()) return { kind: "unsupported" };
  const namespace = await namespaceFor(plan);
  const identities = new Map(plan.segments.map(segment => [namespace + ":" + segment.id, segment.reuseIdentity]));
  return tryCheckpointLock<Promise<CheckpointPruneResult>>(namespace, async lock => {
    if (!lock) return { kind: "busy" };
    const root = await storageRoot();
    if (!root) return { kind: "unsupported" };
    let dir: FileSystemDirectoryHandle | undefined;
    try {
      const cache = await root.getDirectoryHandle(CACHE);
      dir = await cache.getDirectoryHandle(namespace);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
    if (dir && typeof dir.entries !== "function") return { kind: "unsupported" };
    const db = await journal();
    try {
      const result = await new Promise<{ live: Set<string>; removedEntries: number }>((resolve, reject) => {
        const live = new Set<string>();
        let removedEntries = 0;
        const tx = db.transaction(TABLE, "readwrite", { durability: "strict" });
        const cursor = tx.objectStore(TABLE).openCursor(namespaceRange(namespace));
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row) return;
          const identity = typeof row.key === "string" ? identities.get(row.key) : undefined;
          const value: unknown = row.value;
          if (identity !== undefined && matching(value, identity)) live.add(value.object);
          else {
            row.delete();
            removedEntries++;
          }
          row.continue();
        };
        tx.oncomplete = () => resolve({ live, removedEntries });
        tx.onabort = () => reject(tx.error);
      });
      // Journal first: a kill here leaves an orphan, not a dangling commit.
      return {
        kind: "cleaned", removedEntries: result.removedEntries,
        removedFiles: dir ? await removeOrphans(dir, result.live) : 0,
      };
    } finally { db.close(); }
  });
}

export async function runCheckpointedExport(input: ExportPlanInput, options: CheckpointOptions): Promise<CheckpointResult> {
  return runCheckpointedWork(prepareExportPlan(input), options, counts => ({ ...counts, kind: "ready-to-finalize" as const }));
}

// The terminal callback and incomplete staging cleanup share the writer's lock.
export async function runCheckpointedWork<T>(
  plan: ExportPlan,
  options: CheckpointOptions,
  complete: (counts: CheckpointCounts) => T | Promise<T>,
  discard?: () => Promise<void>,
): Promise<CheckpointUnavailable | T> {
  if (!hasCheckpointStorage()) return { kind: "unsupported" };
  const { renderSegment, consumeSegment, validateSegment, onProgress, signal } = options;
  let cancelledDuringWork: boolean | undefined;
  const isCancellation = (error: unknown): boolean =>
    signal?.aborted === true || (error instanceof DOMException && error.name === "AbortError");

  try {
    signal?.throwIfAborted();
    const namespace = await namespaceFor(plan);
    return await tryCheckpointLock<Promise<CheckpointUnavailable | T>>(namespace, async (lock): Promise<CheckpointUnavailable | T> => {
      if (!lock) return { kind: "busy" };
      signal?.throwIfAborted();
      const root = await storageRoot();
      if (!root) return { kind: "unsupported" };
      const cache = await root.getDirectoryHandle(CACHE, { create: true });
      const dir = await cache.getDirectoryHandle(namespace, { create: true });
      const db = await journal(signal);
      let renderedFrames = 0;
      let reusedFrames = 0;
      let completed = false;
      try {
        if (typeof dir.entries === "function") {
          await removeOrphans(dir, await liveObjects(db, namespace)).catch(() => undefined);
        }
        for (const segment of plan.segments) {
          signal?.throwIfAborted();
          const slot = namespace + ":" + segment.id;
          let hit = await reusable(dir, db, slot, segment, signal);
          signal?.throwIfAborted();
          if (hit && validateSegment) {
            // An incomplete recheck is not evidence that committed bytes became invalid.
            const valid = await validationVerdict(validateSegment, segment, hit, signal);
            if (!valid) {
              await invalidate(db, slot);
              hit = null;
            }
          }
          signal?.throwIfAborted();
          const chunk = hit ?? await commit(dir, db, slot, segment, await renderSegment(segment, signal), validateSegment, signal);
          const frames = segment.endFrameExclusive - segment.startFrame;
          if (hit) reusedFrames += frames;
          else renderedFrames += frames;
          signal?.throwIfAborted();
          onProgress?.({ source: hit ? "reused" : "rendered", segment, renderedFrames, reusedFrames });
          signal?.throwIfAborted();
          await consumeSegment(segment, chunk);
        }
        signal?.throwIfAborted();
        const result = await complete(Object.freeze({ renderedFrames, reusedFrames }));
        completed = true;
        return result;
      } catch (error) {
        // Cleanup may abort its own worker signal. Do not let that change the original outcome.
        cancelledDuringWork = isCancellation(error);
        throw error;
      } finally {
        db.close();
        if (!completed) await discard?.();
      }
    });
  } catch (error) {
    if (cancelledDuringWork ?? isCancellation(error)) return { kind: "cancelled" };
    if (error instanceof DOMException && error.name === "QuotaExceededError") return { kind: "storage-full" };
    throw error;
  }
}
