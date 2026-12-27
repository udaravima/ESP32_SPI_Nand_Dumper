// Pure, zero-dependency protocol + triage module for OpenFlash Studio.
// Matches src/nand_session.h, src/nand_profile.h, src/dump_header.h, and
// tools/triage_dump.py byte-for-byte.

export const RESP_MAGIC = new Uint8Array([0x4e, 0x52, 0x53, 0x50]); // "NRSP"
export const HEADER_MAGIC = new Uint8Array([0x4e, 0x41, 0x4e, 0x44, 0x4d, 0x50]); // "NANDMP"
export const PROFILE_MAGIC = new Uint8Array([0x50, 0x52, 0x46]); // "PRF"
export const HEADER_SIZE = 32;

export const PROFILE_SCHEMA_VER = 2;
export const PROFILE_SIZE = 128;
export const PROFILE_BLOB_SIZE = 3 + 1 + 2 + PROFILE_SIZE + 4; // 138
export const ECHO_SIZE = 53;
export const DEFAULT_BBM = Object.freeze({ offset: 0, length: 1, good: 0xff, pages: ["first"] });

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

export function fromHex(hex) {
  if (typeof hex !== "string") throw new Error("Hex input must be a string");
  if (hex.length % 2 !== 0) throw new Error("Hex string must have even length");
  if (hex.length && !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error("Hex string contains invalid characters");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function decodeCString(bytes) {
  const nul = bytes.indexOf(0);
  return new TextDecoder().decode(nul >= 0 ? bytes.subarray(0, nul) : bytes);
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
  const name = decodeCString(payload.subarray(10, 34));
  const stateIdx = view.getUint8(9);
  return {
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
}

export function validateProfileBlob(blob) {
  if (!(blob instanceof Uint8Array)) throw new Error("Profile blob must be a Uint8Array");
  if (blob.length !== PROFILE_BLOB_SIZE) {
    throw new Error(`E_BAD_LEN: expected ${PROFILE_BLOB_SIZE} bytes, got ${blob.length}`);
  }
  for (let i = 0; i < 3; i++) {
    if (blob[i] !== PROFILE_MAGIC[i]) throw new Error("E_BAD_MAGIC: missing PRF header");
  }
  if (blob[3] !== PROFILE_SCHEMA_VER) {
    throw new Error(`E_SCHEMA_VER: expected v${PROFILE_SCHEMA_VER}, got v${blob[3]}`);
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const bodyLen = view.getUint16(4, true);
  if (bodyLen !== PROFILE_SIZE) {
    throw new Error(`E_BAD_LEN: body length ${bodyLen} !== ${PROFILE_SIZE}`);
  }
  const expectedCrc = view.getUint32(6 + PROFILE_SIZE, true);
  const gotCrc = crc32(blob, 0, 6 + PROFILE_SIZE);
  if (expectedCrc !== gotCrc) {
    throw new Error("E_BAD_CRC: profile blob CRC32 mismatch");
  }
  return {
    crc32: gotCrc,
    name: decodeCString(blob.subarray(6, 30)),
  };
}

export function packPushRequest(blob) {
  validateProfileBlob(blob);
  const out = new Uint8Array(1 + PROFILE_BLOB_SIZE);
  out[0] = 0x50; // 'P'
  out.set(blob, 1);
  return out;
}

export function parsePushEcho(payload) {
  if (payload.length < ECHO_SIZE) {
    throw new Error(`Echo payload too short (expected ${ECHO_SIZE}, got ${payload.length})`);
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    name: decodeCString(payload.subarray(0, 24)),
    pageSize: view.getUint32(24, true),
    spareSize: view.getUint32(28, true),
    pagesPerBlock: view.getUint32(32, true),
    totalBlocks: view.getUint32(36, true),
    planes: view.getUint8(40),
    profileId: [view.getUint8(41), view.getUint8(42), view.getUint8(43), view.getUint8(44)],
    detectedId: [view.getUint8(45), view.getUint8(46), view.getUint8(47)],
    crc32: view.getUint32(48, true),
    family: FAMILIES[view.getUint8(52)] || "spi-nand",
  };
}

export function packArmRequest(blobCrc32) {
  const buf = new Uint8Array(5);
  buf[0] = 0x41; // 'A'
  new DataView(buf.buffer).setUint32(1, blobCrc32 >>> 0, true);
  return buf;
}

// Sends 'P' with an intentionally invalid magic ("EXIT00") so serve_session()
// replies with E_BAD_MAGIC and returns cleanly to loop() without side effects.
export function packSessionClose() {
  return new Uint8Array([0x50, 0x45, 0x58, 0x49, 0x54, 0x30, 0x30]);
}

export function parseTelemetryText(text) {
  const out = {};
  if (!text) return out;

  const railMatch = text.match(/Target rail:\s*(\d+)\s*mV\s*\(([^)]+)\)\s*\|\s*Interlock:\s*(RO|RW)/);
  if (railMatch) {
    out.vtgtMv = Number(railMatch[1]);
    out.railName = railMatch[2].trim();
    out.rwEnabled = railMatch[3] === "RW";
  }

  const cycleMatch = text.match(/Target power-cycled:\s*V_TGT\s*=\s*(\d+)\s*mV\s*\(([^)]+)\)/);
  if (cycleMatch) {
    out.vtgtMv = Number(cycleMatch[1]);
    out.railName = cycleMatch[2].trim();
  }

  const batMatch = text.match(/Battery:\s*(\d+)\s*mV\s*\((\d+)%\)/);
  if (batMatch) {
    out.vbatMv = Number(batMatch[1]);
    out.vbatPct = Number(batMatch[2]);
    out.usbOnly = false;
  } else if (/Battery:\s*USB only/.test(text)) {
    out.vbatMv = null;
    out.vbatPct = null;
    out.usbOnly = true;
  }

  const oledMatch = text.match(/OLED:\s*(OK|none)/);
  if (oledMatch) {
    out.oledOk = oledMatch[1] === "OK";
  }

  const buzzMatch = text.match(/Buzzer:\s*(MUTE|MUTED|ON)/);
  if (buzzMatch) {
    out.muted = buzzMatch[1] !== "ON";
  }

  const calSteps = [];
  const stepRe = /^\s*(\d+)\s*MHz:\s*(PASS|FAIL)\s*$/gm;
  let m;
  while ((m = stepRe.exec(text)) !== null) {
    calSteps.push({ mhz: Number(m[1]), pass: m[2] === "PASS" });
  }
  if (calSteps.length) out.calSteps = calSteps;

  const bestMatch = text.match(/Selected fastest stable SPI clock:\s*(\d+)\s*Hz/);
  if (bestMatch) {
    out.calBestHz = Number(bestMatch[1]);
  }

  return out;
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

export function shannonEntropy(bytes, start = 0, end = bytes.length) {
  const len = end - start;
  if (len <= 0) return 0;
  const counts = new Uint32Array(256);
  for (let i = start; i < end; i++) counts[bytes[i]]++;
  let h = 0;
  for (let i = 0; i < 256; i++) {
    if (!counts[i]) continue;
    const p = counts[i] / len;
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

export const SIGNATURES = [
  { name: "UBI#", magic: [0x55, 0x42, 0x49, 0x23], align4k: false, description: "UBI erase counter header" },
  { name: "UBI!", magic: [0x55, 0x42, 0x49, 0x21], align4k: false, description: "UBI volume identifier header" },
  { name: "SquashFS (LE)", magic: [0x68, 0x73, 0x71, 0x73], align4k: false, description: "SquashFS filesystem (little-endian)" },
  { name: "SquashFS (BE)", magic: [0x73, 0x71, 0x73, 0x68], align4k: false, description: "SquashFS filesystem (big-endian)" },
  { name: "U-Boot uImage", magic: [0x27, 0x05, 0x19, 0x56], align4k: false, description: "U-Boot legacy uImage header" },
  { name: "FDT / DTB", magic: [0xd0, 0x0d, 0xfe, 0xed], align4k: false, description: "Flattened Device Tree blob" },
  { name: "JFFS2 (LE)", magic: [0x85, 0x19], align4k: true, description: "JFFS2 node marker (little-endian)" },
  { name: "gzip", magic: [0x1f, 0x8b, 0x08], align4k: true, description: "gzip compressed stream" },
  { name: "XZ", magic: [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], align4k: false, description: "XZ compressed stream" },
  { name: "cpio newc", magic: [0x30, 0x37, 0x30, 0x37, 0x30, 0x31], align4k: false, description: "cpio newc archive" },
  { name: "ELF", magic: [0x7f, 0x45, 0x4c, 0x46], align4k: false, description: "ELF executable/library" },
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
        hits.push({ offset: off, name: sig.name, description: sig.description });
        if (hits.length >= maxHits) break;
      }
    }
  }
  return hits;
}

export function parsePinDiagText(text) {
  const pins = [];
  const rowRe = /^\s*PIN\s+(CS#|CLK|D0|D1|D2|D3)\s+GPIO(\d+)\s*:\s*PU=([01])\s+PD=([01])\s*->\s*([A-Z0-9_]+)(?:\s*\(([^)]*)\))?/gm;
  let m;
  while ((m = rowRe.exec(text)) !== null) {
    pins.push({
      name: m[1],
      gpio: Number(m[2]),
      pu: Number(m[3]),
      pd: Number(m[4]),
      state: m[5],
      detail: m[6] ? m[6].trim() : "",
    });
  }
  const boardMatch = text.match(/^\s*Board:\s*(.+)$/m);
  const sumMatch = text.match(/Pin diag:\s*(PASS|FAIL)\s*\((\d+)\s*fault,\s*(\d+)\s*warn\)/);
  return {
    board: boardMatch ? boardMatch[1].trim() : "",
    pins,
    pass: sumMatch ? sumMatch[1] === "PASS" : pins.length > 0 && pins.every((p) => p.state.startsWith("OK_")),
    faults: sumMatch ? Number(sumMatch[2]) : 0,
    warnings: sumMatch ? Number(sumMatch[3]) : 0,
  };
}
