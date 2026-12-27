import test from "node:test";
import assert from "node:assert/strict";
import {
  carveSlice,
  computeTriage,
  extractStrings,
  findPattern,
  generateDemoDump,
  majorityBytes,
  markerPages,
  parseSearchBytes,
  repairDumps,
  scanBadBlocks,
  stripEccOob,
} from "./analysis.js";
import { computeVirtualWindow, rowToScrollTop } from "./hexview.js";

test("stripEccOob handles clean blocks, first/second/last BBM, multi-byte BBM, and partial block", () => {
  const pageSize = 12; // 8 main + 4 spare
  const spareSize = 4;
  const pagesPerBlock = 4;
  const totalPages = 10; // 2 full blocks + 1 partial block of 2 pages
  const raw = new Uint8Array(totalPages * pageSize).fill(0xff);
  for (let p = 0; p < totalPages; p++) {
    raw.fill(0x10 + p, p * pageSize, p * pageSize + 8);
  }
  // Mark block 1 bad on its LAST page (page 7) at spare+1 (2 bytes)
  raw[7 * pageSize + 8 + 1] = 0x00;

  const bbm = { offset: 1, length: 2, good: 0xff, pages: ["first", "last"] };
  assert.deepEqual(markerPages(bbm, pagesPerBlock), [0, 3]);

  const scan = scanBadBlocks(raw, { pageSize, spareSize, pagesPerBlock, bbm });
  assert.deepEqual(scan.badBlocks, [1]);

  const res = stripEccOob(raw, { pageSize, spareSize, pagesPerBlock, bbm });
  assert.equal(res.skipped, false);
  assert.equal(res.mainSize, 8);
  assert.deepEqual(res.badBlocks, [1]);
  assert.equal(res.cleanData.length, totalPages * 8);
  // Block 0 preserved
  assert.equal(res.cleanData[0], 0x10);
  // Block 1 padded with 0xFF
  assert.ok(res.cleanData.subarray(4 * 8, 8 * 8).every((b) => b === 0xff));
  // Partial block 2 preserved
  assert.equal(res.cleanData[8 * 8], 0x18);
  assert.equal(res.cleanData[9 * 8], 0x19);

  // NOR passthrough (spareSize = 0)
  const nor = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const norRes = stripEccOob(nor, { pageSize: 4, spareSize: 0, pagesPerBlock: 2 });
  assert.equal(norRes.skipped, true);
  assert.deepEqual(Array.from(norRes.cleanData), Array.from(nor));

  // Out-of-bounds BBM throws
  assert.throws(
    () => stripEccOob(raw, { pageSize, spareSize, pagesPerBlock, bbm: { offset: 3, length: 2, good: 0xff, pages: ["first"] } }),
    /outside the spare area/,
  );
});

test("majorityBytes resolves strict majority and breaks ties with first variant", () => {
  const a = new Uint8Array([0x01, 0xaa, 0x10]);
  const b = new Uint8Array([0x02, 0xbb, 0x20]);
  const c = new Uint8Array([0x02, 0xaa, 0x30]);
  assert.deepEqual(Array.from(majorityBytes([a, b, c])), [0x02, 0xaa, 0x10]);
});

test("repairDumps supports CRC-guided, 3-file majority, 2-file unresolved, and rejects mismatched sizes", () => {
  const a = new Uint8Array(16).fill(0x41);
  const b = new Uint8Array(16).fill(0x41);
  const c = new Uint8Array(16).fill(0x41);

  // Page 0 (0..7) bad in dump a only (corrupted to 0xFF) -> take b verbatim
  a[2] = 0xff;
  // Page 1 (8..15) bad in ALL dumps -> majority vote fixes byte 10 (0x41 wins over 0x99)
  b[10] = 0x99;

  const crcRes = repairDumps(
    [
      { name: "a.bin", data: a, badPages: [0, 1] },
      { name: "b.bin", data: b, badPages: [1] },
      { name: "c.bin", data: c, badPages: [1] },
    ],
    { pageSize: 8, strategy: "auto" },
  );
  assert.equal(crcRes.strategy, "crc-guided");
  assert.equal(crcRes.takenGoodPages, 1);
  assert.equal(crcRes.majorityPages, 1);
  assert.ok(crcRes.repairedData.every((v) => v === 0x41));
  assert.equal(crcRes.majorityFixes, 1);

  // 2-file majority keeps dump 0 and marks diffs unresolved
  const d1 = new Uint8Array([1, 2, 3, 4]);
  const d2 = new Uint8Array([1, 9, 3, 4]);
  const twoRes = repairDumps([
    { name: "1.bin", data: d1 },
    { name: "2.bin", data: d2 },
  ], { strategy: "majority" });
  assert.equal(twoRes.totalDifferences, 1);
  assert.equal(twoRes.majorityFixes, 0);
  assert.equal(twoRes.unresolvable, 1);
  assert.equal(twoRes.repairedData[1], 2);

  // 3-file all-different byte is unresolved
  const mRes = repairDumps([
    { name: "1.bin", data: new Uint8Array([0x10, 0x20]) },
    { name: "2.bin", data: new Uint8Array([0x11, 0x20]) },
    { name: "3.bin", data: new Uint8Array([0x12, 0x20]) },
  ], { strategy: "majority" });
  assert.equal(mRes.unresolvable, 1);
  assert.equal(mRes.repairedData[0], 0x10);

  // Mismatched sizes throw
  assert.throws(
    () => repairDumps([{ name: "a", data: new Uint8Array(4) }, { name: "b", data: new Uint8Array(5) }]),
    /differ/,
  );
});

test("computeTriage, carveSlice, findPattern, parseSearchBytes", () => {
  const buf = new Uint8Array(8192).fill(0xff);
  buf.set([0x55, 0x42, 0x49, 0x23], 0);
  buf.set([0x00, 0x00, 0x00, 0x00], 512);
  buf.set([0x68, 0x73, 0x71, 0x73], 4096);

  const tri = computeTriage(buf, { pageSize: 16, pagesPerBlock: 4, chunkSize: 2048 });
  assert.equal(tri.size, 8192);
  assert.ok(tri.erasedPct > 99);
  assert.ok(tri.entropySeries.length > 0);
  assert.deepEqual(tri.signatures.map((s) => s.name), ["UBI#", "SquashFS (LE)"]);
  assert.ok(tri.planesCheck !== null);

  assert.deepEqual(Array.from(carveSlice(buf, 4096, 4)), [0x68, 0x73, 0x71, 0x73]);
  assert.equal(carveSlice(buf, 8190, 100).length, 2);

  assert.equal(findPattern(buf, parseSearchBytes("68 73 71 73", "hex")), 4096);
  assert.equal(findPattern(buf, parseSearchBytes("UBI#", "ascii")), 0);
  assert.equal(findPattern(buf, parseSearchBytes("deadbeef", "hex")), -1);
});

test("computeVirtualWindow and rowToScrollTop scale cleanly to 256 MiB", () => {
  const small = computeVirtualWindow({
    totalBytes: 256,
    bytesPerRow: 16,
    rowHeight: 22,
    viewportHeight: 220,
    scrollTop: 44,
  });
  assert.equal(small.scaled, false);
  assert.equal(small.totalRows, 16);
  assert.equal(small.firstRow, 2);
  assert.equal(small.offsetY, 44);

  const bigBytes = 256 * 1024 * 1024;
  const maxVh = 8_000_000;
  const bigEnd = computeVirtualWindow({
    totalBytes: bigBytes,
    bytesPerRow: 16,
    rowHeight: 22,
    viewportHeight: 440,
    scrollTop: maxVh - 440,
    maxVirtualHeight: maxVh,
  });
  assert.equal(bigEnd.scaled, true);
  assert.equal(bigEnd.virtualHeight, maxVh);
  assert.equal(bigEnd.firstRow + bigEnd.visibleRows, bigEnd.totalRows);

  const targetRow = 8_000_000;
  const st = rowToScrollTop(targetRow, {
    totalBytes: bigBytes,
    bytesPerRow: 16,
    rowHeight: 22,
    viewportHeight: 440,
    maxVirtualHeight: maxVh,
  });
  const jumped = computeVirtualWindow({
    totalBytes: bigBytes,
    bytesPerRow: 16,
    rowHeight: 22,
    viewportHeight: 440,
    scrollTop: st,
    maxVirtualHeight: maxVh,
  });
  assert.ok(Math.abs(jumped.firstRow - targetRow) <= 3);
});

test("extractStrings respects minLen, filter, maxResults, and byte offsets", () => {
  const buf = new Uint8Array(64).fill(0xff);
  const enc = new TextEncoder();
  buf.set(enc.encode("ab"), 2); // too short for minLen=4
  buf.set(enc.encode("OpenFlash_Boot"), 10);
  buf.set(enc.encode("console=ttyS0,115200"), 32);

  const all = extractStrings(buf, { minLen: 4 });
  assert.equal(all.totalMatches, 2);
  assert.equal(all.items[0].offset, 10);
  assert.equal(all.items[0].text, "OpenFlash_Boot");
  assert.equal(all.items[1].offset, 32);

  const filtered = extractStrings(buf, { minLen: 4, filter: "TTYS0" });
  assert.equal(filtered.totalMatches, 1);
  assert.equal(filtered.items[0].offset, 32);

  const capped = extractStrings(buf, { minLen: 4, maxResults: 1 });
  assert.equal(capped.totalMatches, 2);
  assert.equal(capped.items.length, 1);
});

test("generateDemoDump produces valid 2-plane NAND image with signatures, BBM, and strings", () => {
  const demo = generateDemoDump();
  assert.equal(demo.data.length, 2 * 64 * 2176);
  assert.equal(demo.geom.pageSize, 2176);
  assert.equal(demo.geom.spareSize, 128);
  assert.deepEqual(demo.badPages, [17, 83]);

  const bbm = scanBadBlocks(demo.data, {
    pageSize: demo.geom.pageSize,
    spareSize: demo.geom.spareSize,
    pagesPerBlock: demo.geom.pagesPerBlock,
    bbm: demo.geom.bbm,
  });
  assert.deepEqual(bbm.badBlocks, [1]);

  const triage = computeTriage(demo.data, {
    pageSize: demo.geom.pageSize,
    pagesPerBlock: demo.geom.pagesPerBlock,
  });
  assert.equal(triage.planesCheck.affected, 0);
  const sigNames = triage.signatures.map((s) => s.name);
  assert.ok(sigNames.includes("U-Boot uImage"));
  assert.ok(sigNames.includes("SquashFS (LE)"));
  assert.ok(sigNames.includes("UBI#"));
  assert.ok(sigNames.includes("ELF"));

  const strs = extractStrings(demo.data, { minLen: 8, filter: "OpenFlash" });
  assert.ok(strs.totalMatches >= 2);
});
