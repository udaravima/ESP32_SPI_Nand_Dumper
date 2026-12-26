// Pure, zero-dependency protocol + triage module for the ESP32 Flash Tool WebSerial UI.
// Matches src/nand_session.h, src/dump_header.h, and tools/triage_dump.py byte-for-byte.

export const RESP_MAGIC = new Uint8Array([0x4e, 0x52, 0x53, 0x50]); // "NRSP"
export const HEADER_MAGIC = new Uint8Array([0x4e, 0x41, 0x4e, 0x44, 0x4d, 0x50]); // "NANDMP"
export const HEADER_SIZE = 32;

export const FLAG_ECC_ON = 0x01;
export const FLAG_QUAD = 0x02;
export const FLAG_VERIFY = 0x04;
export const FLAG_PAGECRC = 0x08;
export const FLAG_NOR = 0x10;
export const FLAG_EEPROM = 0x20;
export const FLAG_I2C = 0x40;

export const CFG_FLAG_ECC = 1 << 0;
export const CFG_FLAG_QUAD = 1 << 1;
export const CFG_FLAG_VERIFY = 1 << 2;
export const CFG_MASK_CLOCK = 1 << 0;
export const CFG_MASK_ECC = 1 << 1;
export const CFG_MASK_QUAD = 1 << 2;
export const CFG_MASK_VERIFY = 1 << 3;
export const CFG_MASK_RETRIES = 1 << 4;
export const CFG_MASK_BATCH = 1 << 5;

export const REREAD_MAX = 64;

export const PRF_ERRORS = [
  "OK", "E_BAD_MAGIC", "E_SCHEMA_VER", "E_BAD_LEN", "E_BAD_CRC",
  "E_STRUCTURE", "E_GEOMETRY", "E_PAGE_TOO_BIG", "E_ID_MISMATCH",
  "E_AMBIGUOUS_ID", "E_UNKNOWN_ID", "E_NOT_STAGED", "E_ARM_CRC",
  "E_NOT_ARMED", "E_BAD_CMD", "E_TIMEOUT", "E_BAD_RANGE",
];

export const CHIP_STATES = ["resident", "unknown", "ambiguous", "pushed", "sfdp", "picked"];
export const FAMILIES = ["spi-nand", "spi-nor", "i2c-eeprom", "spi-eeprom"];

// Standard IEEE reflected CRC-32 (poly 0xEDB88320), matching zlib.crc32 and dump_crc32().
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let b = 0; b < 8; b++) {
    c = (c & 1) ? ((c >>> 1) ^ 0xedb88320) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function toHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function encodeNrsp(cmdChar, status = 0, payload = new Uint8Array(0)) {
  const buf = new Uint8Array(8 + payload.length + 4);
  buf.set(RESP_MAGIC, 0);
  const view = new DataView(buf.buffer);
  view.setUint8(4, cmdChar.charCodeAt(0));
  view.setUint8(5, status);
  view.setUint16(6, payload.length, true);
  buf.set(payload, 8);
  view.setUint32(8 + payload.length, crc32(buf, 0, 8 + payload.length), true);
  return buf;
}

export function decodeNrsp(frame) {
  if (frame.length < 12) throw new Error("NRSP frame too short");
  for (let i = 0; i < 4; i++) {
    if (frame[i] !== RESP_MAGIC[i]) throw new Error("Bad NRSP magic");
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const cmd = String.fromCharCode(view.getUint8(4));
  const status = view.getUint8(5);
  const len = view.getUint16(6, true);
  if (frame.length !== 12 + len) throw new Error(`NRSP length mismatch (expected ${12 + len}, got ${frame.length})`);
  const expected = view.getUint32(8 + len, true);
  const got = crc32(frame, 0, 8 + len);
  if (expected !== got) throw new Error("NRSP CRC32 mismatch");
  return {
    cmd,
    status,
    errorName: PRF_ERRORS[status] || `E_${status}`,
    payload: frame.slice(8, 8 + len),
  };
}

export function parseInfo(payload) {
  if (payload.length < 34) throw new Error("INFO payload too short");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const dec = new TextDecoder();
  const nameBytes = payload.slice(10, 34);
  const nul = nameBytes.indexOf(0);
  const name = dec.decode(nul >= 0 ? nameBytes.slice(0, nul) : nameBytes);
  const stateIdx = view.getUint8(9);
  const info = {
    sessionVer: view.getUint8(0),
    schemaVer: view.getUint8(1),
    maxPageSize: view.getUint32(2, true),
    id: [view.getUint8(6), view.getUint8(7), view.getUint8(8)],
    state: CHIP_STATES[stateIdx] || `state${stateIdx}`,
    name,
    norId: payload.length >= 38 ? [view.getUint8(34), view.getUint8(35), view.getUint8(36)] : null,
    family: payload.length >= 38 ? (FAMILIES[view.getUint8(37)] || "spi-nand") : "spi-nand",
    i2cAckMask: payload.length >= 40 ? view.getUint8(38) : null,
    spiEeStatus: payload.length >= 40 ? view.getUint8(39) : null,
  };
  return info;
}

export function packHeader(g) {
  const buf = new Uint8Array(HEADER_SIZE);
  buf.set(HEADER_MAGIC, 0);
  const view = new DataView(buf.buffer);
  view.setUint8(6, g.protoVersion ?? 2);
  view.setUint8(7, g.flags ?? 0);
  view.setUint16(8, g.pageSize, true);
  view.setUint16(10, g.spareSize, true);
  view.setUint16(12, g.pagesPerBlock, true);
  view.setUint16(14, g.totalBlocks, true);
  view.setUint32(16, g.totalPages, true);
  view.setUint8(20, g.mfrId);
  view.setUint8(21, g.devId);
  view.setUint8(22, g.pageAddrBits);
  view.setUint8(23, 0);
  view.setUint32(24, g.totalBytes, true);
  view.setUint32(28, crc32(buf, 0, 28), true);
  return buf;
}

export function parseHeader(buf) {
  if (buf.length !== HEADER_SIZE) throw new Error(`Expected ${HEADER_SIZE}-byte header`);
  for (let i = 0; i < 6; i++) {
    if (buf[i] !== HEADER_MAGIC[i]) throw new Error("Bad NANDMP header magic");
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const protoVersion = view.getUint8(6);
  if (protoVersion !== 1 && protoVersion !== 2) {
    throw new Error(`Unsupported proto version ${protoVersion}`);
  }
  const expected = view.getUint32(28, true);
  if (crc32(buf, 0, 28) !== expected) throw new Error("NANDMP header CRC32 mismatch");
  return {
    protoVersion,
    flags: view.getUint8(7),
    pageSize: view.getUint16(8, true),
    spareSize: view.getUint16(10, true),
    pagesPerBlock: view.getUint16(12, true),
    totalBlocks: view.getUint16(14, true),
    totalPages: view.getUint32(16, true),
    mfrId: view.getUint8(20),
    devId: view.getUint8(21),
    pageAddrBits: view.getUint8(22),
    totalBytes: view.getUint32(24, true),
  };
}

export function packCfgRequest(opts = {}) {
  const buf = new Uint8Array(13);
  buf[0] = 0x43; // 'C'
  const view = new DataView(buf.buffer);
  let flags = 0;
  let mask = 0;
  if (opts.clockHz != null) { mask |= CFG_MASK_CLOCK; view.setUint32(1, opts.clockHz >>> 0, true); }
  if (opts.eccOn != null) { mask |= CFG_MASK_ECC; if (opts.eccOn) flags |= CFG_FLAG_ECC; }
  if (opts.quad != null) { mask |= CFG_MASK_QUAD; if (opts.quad) flags |= CFG_FLAG_QUAD; }
  if (opts.verify != null) { mask |= CFG_MASK_VERIFY; if (opts.verify) flags |= CFG_FLAG_VERIFY; }
  if (opts.maxRetries != null) { mask |= CFG_MASK_RETRIES; view.setUint8(6, opts.maxRetries & 0xff); }
  if (opts.batchPages != null) { mask |= CFG_MASK_BATCH; view.setUint8(7, opts.batchPages & 0xff); }
  view.setUint8(5, flags);
  view.setUint32(9, mask >>> 0, true);
  return buf;
}

export function parseCfgReply(payload) {
  if (payload.length < 12) throw new Error("CFG payload too short");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const flags = view.getUint8(4);
  return {
    clockHz: view.getUint32(0, true),
    eccOn: Boolean(flags & CFG_FLAG_ECC),
    quad: Boolean(flags & CFG_FLAG_QUAD),
    verify: Boolean(flags & CFG_FLAG_VERIFY),
    maxRetries: view.getUint8(5),
    batchPages: view.getUint8(6),
  };
}

export function packRangeRequest(startPage, count) {
  const buf = new Uint8Array(9);
  buf[0] = 0x52; // 'R'
  const view = new DataView(buf.buffer);
  view.setUint32(1, startPage >>> 0, true);
  view.setUint32(5, count >>> 0, true);
  return buf;
}

export function packRereadRequest(pageIndices) {
  if (!pageIndices.length || pageIndices.length > REREAD_MAX) {
    throw new Error(`reread batch must be 1..${REREAD_MAX} pages`);
  }
  const buf = new Uint8Array(3 + pageIndices.length * 4);
  buf[0] = 0x58; // 'X'
  const view = new DataView(buf.buffer);
  view.setUint16(1, pageIndices.length, true);
  for (let i = 0; i < pageIndices.length; i++) {
    view.setUint32(3 + i * 4, pageIndices[i] >>> 0, true);
  }
  return buf;
}

export function decodeFramedPages(stream, pageSize, totalPages) {
  const frameSize = pageSize + 4;
  if (stream.length < totalPages * frameSize) {
    throw new Error(`Truncated framed stream: need ${totalPages * frameSize} B, got ${stream.length} B`);
  }
  const data = new Uint8Array(totalPages * pageSize);
  const badPages = [];
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  for (let p = 0; p < totalPages; p++) {
    const base = p * frameSize;
    const page = stream.subarray(base, base + pageSize);
    const gotCrc = view.getUint32(base + pageSize, true);
    if (crc32(page) !== gotCrc) badPages.push(p);
    // Keep bad pages in place to preserve offsets and assist repair.
    data.set(page, p * pageSize);
  }
  return { data, badPages };
}

export function shannonEntropy(bytes) {
  if (!bytes.length) return 0;
  const counts = new Uint32Array(256);
  for (let i = 0; i < bytes.length; i++) counts[bytes[i]]++;
  let h = 0;
  for (let i = 0; i < 256; i++) {
    if (!counts[i]) continue;
    const p = counts[i] / bytes.length;
    h -= p * Math.log2(p);
  }
  return h;
}

export function classifyOddBlocks(bytes, pageSize, pagesPerBlock) {
  const blockBytes = pageSize * pagesPerBlock;
  const totalBlocks = Math.floor(bytes.length / blockBytes);
  const affected = [];
  const clean = [];
  const inconclusive = [];
  for (let blk = 1; blk < totalBlocks; blk += 2) {
    const refOff = blk * blockBytes - pageSize;
    let allMirror = true;
    let refErased = true;
    for (let i = 0; i < pageSize; i++) {
      if (bytes[refOff + i] !== 0xff) { refErased = false; break; }
    }
    for (let p = 0; p < pagesPerBlock && allMirror; p++) {
      const off = blk * blockBytes + p * pageSize;
      for (let i = 0; i < pageSize; i++) {
        if (bytes[off + i] !== bytes[refOff + i]) { allMirror = false; break; }
      }
    }
    if (!allMirror) clean.push(blk);
    else if (refErased) inconclusive.push(blk);
    else affected.push(blk);
  }
  return { affected, clean, inconclusive };
}

const SIGNATURES = [
  { name: "UBI#", magic: [0x55, 0x42, 0x49, 0x23], align4k: false },
  { name: "UBI!", magic: [0x55, 0x42, 0x49, 0x21], align4k: false },
  { name: "SquashFS (LE)", magic: [0x68, 0x73, 0x71, 0x73], align4k: false },
  { name: "SquashFS (BE)", magic: [0x73, 0x71, 0x73, 0x68], align4k: false },
  { name: "U-Boot uImage", magic: [0x27, 0x05, 0x19, 0x56], align4k: false },
  { name: "FDT / DTB", magic: [0xd0, 0x0d, 0xfe, 0xed], align4k: false },
  { name: "JFFS2 (LE)", magic: [0x85, 0x19], align4k: true },
  { name: "gzip", magic: [0x1f, 0x8b, 0x08], align4k: true },
  { name: "ELF", magic: [0x7f, 0x45, 0x4c, 0x46], align4k: false },
];

export function scanSignatures(bytes, maxHits = 64, step = 512) {
  const hits = [];
  for (let off = 0; off < bytes.length && hits.length < maxHits; off += step) {
    for (const sig of SIGNATURES) {
      if (sig.align4k && off % 4096 !== 0) continue;
      if (off + sig.magic.length > bytes.length) continue;
      let match = true;
      for (let j = 0; j < sig.magic.length; j++) {
        if (bytes[off + j] !== sig.magic[j]) { match = false; break; }
      }
      if (match) {
        hits.push({ offset: off, name: sig.name });
        if (hits.length >= maxHits) break;
      }
    }
  }
  return hits;
}
