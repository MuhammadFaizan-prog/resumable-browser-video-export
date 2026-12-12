// Exact presentation correction for the explicitly pinned AAC-LC encoder and muxer.
// Reject any other atom layout or priming contract instead of guessing.
const RATE = 48_000;
const AAC_FRAME = 1024;
const PRIMING = 1024; // Raw first PTS measured at -1024 for the pinned custom encoder.
type Bytes = Uint8Array<ArrayBuffer>;
type Box = { kind: string; start: number; end: number; data: Bytes };

function requireLayout(ok: unknown): asserts ok {
  if (!ok) throw new Error('Cannot apply exact AAC timing: unexpected MP4 layout');
}

function u32(bytes: Bytes, at: number, set?: number): number {
  requireLayout(at >= 0 && at + 4 <= bytes.length);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (set !== undefined) {
    requireLayout(Number.isSafeInteger(set) && set >= 0 && set <= 0xffff_ffff);
    view.setUint32(at, set);
  }
  return view.getUint32(at);
}

function fields(...values: number[]): Bytes {
  const bytes = new Uint8Array(values.length * 4);
  values.forEach((value, i) => u32(bytes, i * 4, value));
  return bytes;
}

function label(kind: string): Bytes {
  return new TextEncoder().encode(kind);
}

function concat(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let start = 0;
  for (const part of parts) {
    out.set(part, start);
    start += part.length;
  }
  return out;
}

function box(kind: string, body: Bytes): Bytes {
  return concat(fields(body.length + 8), label(kind), body);
}

function parse(bytes: Bytes): Box[] {
  const out: Box[] = [];
  for (let start = 0; start < bytes.length;) {
    requireLayout(out.length < 1024 && start + 8 <= bytes.length);
    const end = start + u32(bytes, start);
    requireLayout(end >= start + 8 && end <= bytes.length);
    const kind = String.fromCharCode(...bytes.subarray(start + 4, start + 8));
    out.push({ kind, start, end, data: bytes.subarray(start + 8, end) });
    start = end;
  }
  return out;
}

function one(atoms: Box[], kind: string): Box {
  const found = atoms.filter(atom => atom.kind === kind);
  requireLayout(found.length === 1);
  return found[0]!;
}

function pack(atoms: Box[]): Bytes {
  return concat(...atoms.map(atom => box(atom.kind, atom.data)));
}

function added(kind: string, data: Bytes): Box {
  return { kind, data, start: 0, end: 0 };
}

/** Build only the replacement movie metadata, never a copy of the media payload. */
function rewriteMovie(oldBody: Bytes, mediaStart: number, mediaEnd: number, movieBeforeMedia: boolean,
    audioSamples: number, videoFrames: number): Bytes {
  requireLayout(Number.isSafeInteger(audioSamples) && audioSamples > 0 &&
    Number.isSafeInteger(videoFrames) && videoFrames > 0 && oldBody.length < 4 * 1024 * 1024);
  const movie = parse(oldBody.slice());
  const movieHeader = one(movie, 'mvhd');
  requireLayout(movieHeader.data[0] === 0);
  const videoSamples = videoFrames * (RATE / 30);
  u32(movieHeader.data, 12, RATE);
  u32(movieHeader.data, 16, Math.max(videoSamples, audioSamples));

  const tracks = movie.filter(atom => atom.kind === 'trak').map(track => {
    const children = parse(track.data);
    const trackHeader = one(children, 'tkhd');
    const media = one(children, 'mdia');
    const mediaChildren = parse(media.data);
    const mediaHeader = one(mediaChildren, 'mdhd');
    const handler = String.fromCharCode(...one(mediaChildren, 'hdlr').data.subarray(8, 12));
    requireLayout(!children.some(x => x.kind === 'edts') && trackHeader.data[0] === 0 && mediaHeader.data[0] === 0);
    const audio = handler === 'soun';
    requireLayout(audio || handler === 'vide');
    const mediaDuration = u32(mediaHeader.data, 16);
    const mediaRate = u32(mediaHeader.data, 12);
    const info = one(mediaChildren, 'minf');
    const infoChildren = parse(info.data);
    const table = one(infoChildren, 'stbl');
    const tableChildren = parse(table.data);
    const offsets = one(tableChildren, 'stco').data;
    const count = u32(offsets, 4);
    requireLayout(u32(offsets, 0) === 0 && offsets.length === 8 + count * 4);
    if (audio) {
      requireLayout(String.fromCharCode(...one(tableChildren, 'stsd').data.subarray(12, 16)) === 'mp4a');
      const packetCount = u32(one(tableChildren, 'stsz').data, 8);
      const timing = one(tableChildren, 'stts');
      const timeTable = timing.data;
      requireLayout(mediaRate === RATE && mediaDuration === packetCount * AAC_FRAME &&
        packetCount === 1 + Math.ceil(audioSamples / AAC_FRAME) &&
        timeTable.length === 16 && u32(timeTable, 4) === 1 &&
        u32(timeTable, 8) === packetCount && u32(timeTable, 12) === AAC_FRAME &&
        !tableChildren.some(x => x.kind === 'sgpd' || x.kind === 'sbgp'));
      const remainder = mediaDuration - (audioSamples + PRIMING);
      requireLayout(remainder >= 0 && remainder < AAC_FRAME);
      // Some players derive duration from the sample table even when the edit list
      // excludes the padded tail. Declare the last packet's presentation samples
      // without changing its compressed bytes or any sample offsets.
      if (remainder > 0) {
        timing.data = fields(0, 2, packetCount - 1, AAC_FRAME, 1, AAC_FRAME - remainder);
        u32(mediaHeader.data, 16, audioSamples + PRIMING);
      }
      // The edit starts at the first real sample. Roll information retains the required AAC preroll.
      children.splice(1, 0, added('edts', box('elst', fields(0, 1, audioSamples, PRIMING, 0x10000))));
      tableChildren.push(
        added('sgpd', concat(fields(0x01000000), label('roll'), fields(2, 1), new Uint8Array([255, 255]))),
        added('sbgp', concat(fields(0), label('roll'), fields(1, packetCount, 1))),
      );
    } else {
      requireLayout(mediaRate === 30 && mediaDuration === videoFrames);
    }
    u32(trackHeader.data, 20, audio ? audioSamples : videoSamples);
    return { audio, offsets, pack: () => {
      table.data = pack(tableChildren);
      info.data = pack(infoChildren);
      media.data = pack(mediaChildren);
      track.data = pack(children);
    } };
  });
  requireLayout(tracks.length === 2 && tracks.filter(t => t.audio).length === 1);
  for (const track of tracks) track.pack();
  const newHeaderSize = pack(movie).length;
  const delta = newHeaderSize - oldBody.length;
  requireLayout(delta > 0);
  for (const track of tracks) {
    for (let at = 8; at < track.offsets.length; at += 4) {
      const offset = u32(track.offsets, at);
      requireLayout(offset >= mediaStart && offset < mediaEnd);
      u32(track.offsets, at, offset + (movieBeforeMedia ? delta : 0));
    }
    track.pack();
  }
  return box('moov', pack(movie));
}

export function applyAacPresentation(input: ArrayBuffer, audioSamples: number, videoFrames: number): Blob {
  const original = new Uint8Array(input);
  const top = parse(original);
  requireLayout(top.map(atom => atom.kind).join(',') === 'ftyp,moov,mdat');
  const [file, movie, media] = top as [Box, Box, Box];
  return new Blob([
    original.subarray(file.start, file.end),
    rewriteMovie(movie.data, media.start + 8, media.end, true, audioSamples, videoFrames),
    original.subarray(media.start, media.end),
  ], { type: 'video/mp4' });
}

/** Disk-backed movie has its index after media. Chunk offsets then remain unchanged. */
export async function applyStreamedAacPresentation(input: Blob, audioSamples: number, videoFrames: number): Promise<Blob> {
  const atoms: Array<{ kind: string; start: number; body: number; end: number }> = [];
  for (let start = 0; start < input.size;) {
    requireLayout(atoms.length < 8 && start + 8 <= input.size);
    const head = new Uint8Array(await input.slice(start, start + 16).arrayBuffer());
    const kind = String.fromCharCode(...head.subarray(4, 8));
    let width = 8;
    let size = u32(head, 0);
    if (size === 1) {
      requireLayout(head.length === 16);
      const wide = new DataView(head.buffer).getBigUint64(8);
      requireLayout(wide <= BigInt(Number.MAX_SAFE_INTEGER));
      size = Number(wide);
      width = 16;
    }
    const end = start + size;
    requireLayout(size >= width && Number.isSafeInteger(end) && end <= input.size);
    atoms.push({ kind, start, body: start + width, end });
    start = end;
  }
  const kinds = atoms.map(x => x.kind).join(',');
  requireLayout(kinds === 'ftyp,mdat,moov' || kinds === 'ftyp,free,mdat,moov' || kinds === 'ftyp,wide,mdat,moov');
  const media = atoms.at(-2)!;
  const movie = atoms.at(-1)!;
  requireLayout(movie.end - movie.body < 4 * 1024 * 1024);
  const body = new Uint8Array(await input.slice(movie.body, movie.end).arrayBuffer());
  return new Blob([
    input.slice(0, movie.start),
    rewriteMovie(body, media.body, media.end, false, audioSamples, videoFrames),
  ], { type: 'video/mp4' });
}
