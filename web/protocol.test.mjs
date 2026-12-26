import test from "node:test";
import assert from "node:assert/strict";
import {
  FLAG_PAGECRC,
  classifyOddBlocks,
  crc32,
  decodeFramedPages,
  decodeNrsp,
  encodeNrsp,
  packCfgRequest,
  packHeader,
  packRangeRequest,
  packRereadRequest,
  parseCfgReply,
  parseHeader,
  parseInfo,
  scanSignatures,
  shannonEntropy,
  toHex,
} from "./protocol.js";

const GOLDEN_MICRON_HEX =
  "4e414e444d5002008008800040000008000002002c2406000000001103ace564";

test("NANDMP v2 header matches exact C/Python Micron golden vector", () => {
  const g = {
    protoVersion: 2,
    flags: 0,
    pageSize: 2176,
    spareSize: 128,
    pagesPerBlock: 64,
    totalBlocks: 2048,
    totalPages: 2048 * 64,
    totalBytes: 2048 * 64 * 2176,
    mfrId: 0x2c,
    devId: 0x24,
    pageAddrBits: 6,
  };
  const packed = packHeader(g);
  assert.equal(toHex(packed), GOLDEN_MICRON_HEX);
  assert.deepEqual(parseHeader(packed), g);

  const bad = new Uint8Array(packed);
  bad[8] ^= 0xff;
  assert.throws(() => parseHeader(bad), /CRC32/);
});

test("NRSP roundtrip and parseInfo v5", () => {
  const infoPayload = new Uint8Array(40);
  const v = new DataView(infoPayload.buffer);
  v.setUint8(0, 5);
  v.setUint8(1, 2);
  v.setUint32(2, 8192, true);
  v.setUint8(6, 0x2c);
  v.setUint8(7, 0x24);
  v.setUint8(9, 0); // resident
  infoPayload.set(new TextEncoder().encode("MT29F2G01ABAGD"), 10);
  v.setUint8(37, 0); // spi-nand

  const frame = encodeNrsp("I", 0, infoPayload);
  const dec = decodeNrsp(frame);
  assert.equal(dec.cmd, "I");
  assert.equal(dec.status, 0);
  const info = parseInfo(dec.payload);
  assert.equal(info.sessionVer, 5);
  assert.equal(info.name, "MT29F2G01ABAGD");
  assert.deepEqual(info.id, [0x2c, 0x24, 0]);
  assert.equal(info.state, "resident");
});

test("packCfgRequest, packRangeRequest, packRereadRequest", () => {
  const cfgReq = packCfgRequest({ clockHz: 10000000, eccOn: false, quad: true, verify: true, maxRetries: 3, batchPages: 16 });
  assert.equal(cfgReq[0], 0x43);
  assert.equal(cfgReq.length, 13);
  const parsed = parseCfgReply(cfgReq.slice(1));
  assert.equal(parsed.clockHz, 10000000);
  assert.equal(parsed.eccOn, false);
  assert.equal(parsed.quad, true);
  assert.equal(parsed.verify, true);
  assert.equal(parsed.maxRetries, 3);
  assert.equal(parsed.batchPages, 16);

  const rangeReq = packRangeRequest(64, 16);
  assert.equal(rangeReq[0], 0x52);
  assert.equal(rangeReq.length, 9);

  const rrReq = packRereadRequest([2, 19]);
  assert.equal(rrReq[0], 0x58);
  assert.equal(rrReq.length, 11);
  assert.throws(() => packRereadRequest([]), /1\.\.64/);
});

test("decodeFramedPages preserves bad pages and flags index", () => {
  const ps = 8;
  const p0 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const p1 = new Uint8Array([9, 10, 11, 12, 13, 14, 15, 16]);
  const stream = new Uint8Array((ps + 4) * 2);
  const view = new DataView(stream.buffer);
  stream.set(p0, 0);
  view.setUint32(ps, crc32(p0), true);
  stream.set(p1, ps + 4);
  view.setUint32(ps + 4 + ps, crc32(p1), true);
  stream[ps + 4 + 2] ^= 0xff; // corrupt page 1

  const res = decodeFramedPages(stream, ps, 2);
  assert.deepEqual(res.badPages, [1]);
  assert.equal(res.data.length, 16);
  assert.deepEqual(Array.from(res.data.slice(0, 8)), Array.from(p0));
  assert.equal(res.data[10], 11 ^ 0xff);
  assert.ok(FLAG_PAGECRC === 0x08);
});

test("entropy, plane-aliasing check, and firmware signatures", () => {
  assert.equal(shannonEntropy(new Uint8Array(256).fill(0xff)), 0);
  const varied = new Uint8Array(256);
  for (let i = 0; i < 256; i++) varied[i] = i;
  assert.equal(shannonEntropy(varied), 8);

  const ps = 16;
  const ppb = 4;
  const dump = new Uint8Array(ps * ppb * 4).fill(0x11);
  // Block 0: distinct pages; Block 1: mirror of Block 0's last page (affected!)
  for (let p = 0; p < ppb; p++) dump.fill(0x20 + p, p * ps, (p + 1) * ps);
  for (let p = 0; p < ppb; p++) dump.fill(0x23, (ppb + p) * ps, (ppb + p + 1) * ps);
  // Block 2 & 3: distinct clean data
  for (let p = 0; p < ppb; p++) dump.fill(0x40 + p, (3 * ppb + p) * ps, (3 * ppb + p + 1) * ps);
  const planes = classifyOddBlocks(dump, ps, ppb);
  assert.deepEqual(planes.affected, [1]);
  assert.deepEqual(planes.clean, [3]);

  const fw = new Uint8Array(8192).fill(0xff);
  fw.set([0x55, 0x42, 0x49, 0x23], 0);
  fw.set([0x68, 0x73, 0x71, 0x73], 4096);
  const sigs = scanSignatures(fw);
  assert.deepEqual(sigs.map((s) => s.name), ["UBI#", "SquashFS (LE)"]);
});
