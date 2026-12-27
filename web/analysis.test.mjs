import test from "node:test";
import assert from "node:assert/strict";
import {
  carveMain,
  carveSlice,
  computeTriage,
  extractStrings,
  findPattern,
  generateDemoDump,
  inspectPartitions,
  mainBytesAfter,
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

test("repairDumps CRC-guided votes across multiple CRC-good copies and flags 2-file ties", () => {
  const pageSize = 8;
  const p0 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  // Copy 0 has a transport-valid on-chip flip at byte 2 (page 0), while copies 1 & 2 agree.
  // Copy 2 has a bad transport CRC on page 1.
  const d0 = new Uint8Array(p0); d0[2] = 0xee;
  const d1 = new Uint8Array(p0);
  const d2 = new Uint8Array(p0); d2[10] = 0xdd;

  const res3 = repairDumps([
    { name: "d0", data: d0, badPages: [] },
    { name: "d1", data: d1, badPages: [] },
    { name: "d2", data: d2, badPages: [1] },
  ], { pageSize, strategy: "auto" });
  assert.equal(res3.strategy, "crc-guided");
  assert.equal(res3.repairedData[2], 3); // 2-of-3 CRC-good majority beats d0's corrupted byte!
  assert.equal(res3.repairedData[10], 11);

  // 2-file disagreement where both are CRC-good on page 0 must be marked unresolved
  const res2 = repairDumps([
    { name: "a", data: d0, badPages: [] },
    { name: "b", data: d2, badPages: [1] },
  ], { pageSize, strategy: "auto" });
  assert.equal(res2.unresolvable, 1);
  assert.equal(res2.diffSamples.find((s) => s.offset === 2).resolved, false);
});

test("scanBadBlocks rejects spareSize >= pageSize and extractStrings caps huge runs", () => {
  assert.throws(() => scanBadBlocks(new Uint8Array(32), { pageSize: 16, spareSize: 16, pagesPerBlock: 2 }), /Invalid spareSize/);

  const huge = new Uint8Array(2048).fill(0x41); // 2 KiB of 'A'
  const out = extractStrings(huge, { minLen: 6, maxRunLen: 64 });
  assert.equal(out.totalMatches, 1);
  assert.equal(out.items[0].text.length, 65); // 64 chars + ellipsis
});

test("inspectPartitions decodes uImage, SquashFS, FDT, ELF, and UBI# headers", () => {
  const buf = new Uint8Array(4096).fill(0xff);
  const dv = new DataView(buf.buffer);
  const enc = new TextEncoder();

  // 0x000: uImage (dataSize = 1024 -> exactSize = 1088)
  buf.set([0x27, 0x05, 0x19, 0x56], 0);
  dv.setUint32(12, 1024, false);
  dv.setUint32(16, 0x80008000, false);
  dv.setUint32(20, 0x80008000, false);
  buf[29] = 2; // ARM
  buf[31] = 1; // gzip
  buf.set(enc.encode("Linux-5.15\0"), 32);

  // 0x600: SquashFS LE (bytes_used = 512)
  buf.set([0x68, 0x73, 0x71, 0x73], 0x600);
  dv.setUint32(0x604, 42, true);
  dv.setUint32(0x60c, 131072, true);
  dv.setUint16(0x614, 4, true); // xz
  dv.setUint16(0x61c, 4, true);
  dv.setUint16(0x61e, 0, true);
  dv.setUint32(0x628, 512, true);
  dv.setUint32(0x62c, 0, true);

  // 0xA00: FDT / DTB (totalsize = 256, ver = 17)
  buf.set([0xd0, 0x0d, 0xfe, 0xed], 0xa00);
  dv.setUint32(0xa04, 256, false);
  dv.setUint32(0xa14, 17, false);

  // 0xC00: ELF 32-bit LE ARM
  buf.set([0x7f, 0x45, 0x4c, 0x46, 1, 1], 0xc00);
  dv.setUint16(0xc12, 40, true);

  // 0xE00: UBI# EC v1, ec=7
  buf.set([0x55, 0x42, 0x49, 0x23, 1], 0xe00);
  dv.setUint32(0xe08, 0, false);
  dv.setUint32(0xe0c, 7, false);
  dv.setUint32(0xe10, 2048, false);
  dv.setUint32(0xe14, 4096, false);

  const enriched = inspectPartitions(buf, [
    { offset: 0, name: "U-Boot uImage", description: "" },
    { offset: 0x600, name: "SquashFS (LE)", description: "" },
    { offset: 0xa00, name: "FDT / DTB", description: "" },
    { offset: 0xc00, name: "ELF", description: "" },
    { offset: 0xe00, name: "UBI#", description: "" },
  ]);
  assert.equal(enriched[0].exactSize, 1088);
  assert.match(enriched[0].summary, /Linux-5\.15.*ARM\/gzip/);
  assert.equal(enriched[1].exactSize, 512);
  assert.match(enriched[1].summary, /v4\.0.*xz.*42 inodes/);
  assert.equal(enriched[2].exactSize, 256);
  assert.match(enriched[2].summary, /Device Tree v17/);
  assert.match(enriched[3].summary, /32-bit LE.*ARM/);
  assert.match(enriched[4].summary, /erase_cnt=7/);
});

test("carveMain steps over spare bytes; mainBytesAfter counts firmware bytes only", () => {
  const geom = { pageSize: 10, spareSize: 2 };
  // Three pages of 8 main bytes (1..24) followed by 2 spare bytes (0xee).
  const raw = Uint8Array.from({ length: 30 }, (_, i) =>
    (i % 10 < 8 ? Math.floor(i / 10) * 8 + (i % 10) + 1 : 0xee));

  assert.deepEqual([...carveMain(raw, 0, 24, geom)], Array.from({ length: 24 }, (_, i) => i + 1));
  assert.deepEqual([...carveMain(raw, 6, 4, geom)], [7, 8, 9, 10]);
  assert.deepEqual([...carveMain(raw, 9, 2, geom)], [9, 10], "a start inside the spare area moves to the next page");
  assert.deepEqual([...carveMain(raw, 20, 999, geom)], [17, 18, 19, 20, 21, 22, 23, 24]);
  assert.deepEqual([...carveMain(raw, 7, 3, { pageSize: 10, spareSize: 0 })], [8, 0xee, 0xee]);

  assert.equal(mainBytesAfter(30, 0, geom), 24);
  assert.equal(mainBytesAfter(30, 9, geom), 16);
  assert.equal(mainBytesAfter(30, 4), 26);
});

test("inspectPartitions offers no exact size when only spare bytes make the image seem to fit", () => {
  const raw = new Uint8Array(4 * 2176);
  raw.set([0x68, 0x73, 0x71, 0x73], 0);
  new DataView(raw.buffer).setUint32(40, 4 * 2048 + 1, true); // one byte more than the main area holds
  const sig = [{ offset: 0, name: "SquashFS (LE)", description: "" }];
  assert.equal(inspectPartitions(raw, sig, { pageSize: 2176, spareSize: 128 })[0].exactSize, null);
  assert.equal(inspectPartitions(raw, sig)[0].exactSize, 4 * 2048 + 1);
});
