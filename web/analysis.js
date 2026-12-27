// Pure, DOM-free post-dump analysis engine for OpenFlash Studio.
// Mirrors ecc_stripper.py, verify_dump.py, tools/binary_compare_fix.py,
// tools/check_planes.py, and tools/triage_dump.py byte-for-byte.

import {
  DEFAULT_BBM,
  classifyOddBlocks,
  scanSignatures,
} from "./protocol.js";

const MAX_DIFF_SAMPLES = 5000;
const MAX_ENTROPY_BUCKETS = 1024;

export function markerPages(bbm, pagesPerBlock) {
  const spec = bbm || DEFAULT_BBM;
  const idxMap = { first: 0, second: 1, last: pagesPerBlock - 1 };
  const set = new Set();
  for (const name of spec.pages || ["first"]) {
    const idx = idxMap[name];
    if (idx !== undefined && idx >= 0 && idx < pagesPerBlock) set.add(idx);
  }
  return [...set].sort((a, b) => a - b);
}

export function scanBadBlocks(data, { pageSize, spareSize, pagesPerBlock, bbm = DEFAULT_BBM }) {
  if (!pageSize || !pagesPerBlock) {
    throw new Error("pageSize and pagesPerBlock are required");
  }
  if (spareSize < 0 || spareSize >= pageSize) {
    throw new Error(`Invalid spareSize (${spareSize}) for pageSize (${pageSize})`);
  }
  const totalPages = Math.floor(data.length / pageSize);
  const totalBlocks = Math.ceil(totalPages / pagesPerBlock);
  if (!spareSize) {
    return { badBlocks: [], badBlockSet: new Set(), totalBlocks };
  }
  const spec = bbm || DEFAULT_BBM;
  if (spec.offset + spec.length > spareSize) {
    throw new Error("bad-block marker lies outside the spare area");
  }
  const mainSize = pageSize - spareSize;
  const lo = mainSize + spec.offset;
  const hi = lo + spec.length;
  const good = spec.good & 0xff;
  const checkPages = markerPages(spec, pagesPerBlock);
  const badBlocks = [];
  const badBlockSet = new Set();

  for (let blk = 0; blk * pagesPerBlock < totalPages; blk++) {
    const basePage = blk * pagesPerBlock;
    const n = Math.min(pagesPerBlock, totalPages - basePage);
    let isBad = false;
    for (let i = 0; i < checkPages.length && !isBad; i++) {
      const p = checkPages[i];
      if (p >= n) continue;
      const pOff = (basePage + p) * pageSize;
      for (let k = lo; k < hi; k++) {
        if (data[pOff + k] !== good) {
          isBad = true;
          break;
        }
      }
    }
    if (isBad) {
      badBlocks.push(blk);
      badBlockSet.add(blk);
    }
  }
  return { badBlocks, badBlockSet, totalBlocks };
}

export function stripEccOob(data, { pageSize, spareSize, pagesPerBlock, bbm = DEFAULT_BBM }) {
  if (!pageSize || !pagesPerBlock) {
    throw new Error("pageSize and pagesPerBlock are required");
  }
  if (!spareSize) {
    const totalPages = Math.floor(data.length / pageSize);
    const totalBlocks = Math.ceil(totalPages / pagesPerBlock);
    return {
      cleanData: new Uint8Array(data),
      badBlocks: [],
      mainSize: pageSize,
      totalBlocks,
      skipped: true,
    };
  }
  const { badBlocks, badBlockSet, totalBlocks } = scanBadBlocks(data, {
    pageSize,
    spareSize,
    pagesPerBlock,
    bbm,
  });
  const mainSize = pageSize - spareSize;
  const totalPages = Math.floor(data.length / pageSize);
  const cleanData = new Uint8Array(totalPages * mainSize);

  for (let blk = 0; blk * pagesPerBlock < totalPages; blk++) {
    const basePage = blk * pagesPerBlock;
    const n = Math.min(pagesPerBlock, totalPages - basePage);
    const dstBase = basePage * mainSize;
    if (badBlockSet.has(blk)) {
      cleanData.fill(0xff, dstBase, dstBase + n * mainSize);
    } else {
      for (let p = 0; p < n; p++) {
        const srcOff = (basePage + p) * pageSize;
        cleanData.set(data.subarray(srcOff, srcOff + mainSize), dstBase + p * mainSize);
      }
    }
  }
  return { cleanData, badBlocks, mainSize, totalBlocks, skipped: false };
}

// Byte-wise majority across equal-length Uint8Arrays; first variant wins ties.
export function majorityBytes(variants) {
  if (!variants || !variants.length) throw new Error("At least one variant is required");
  const len = variants[0].length;
  const out = new Uint8Array(len);
  const counts = new Uint16Array(256);
  const touched = [];

  for (let i = 0; i < len; i++) {
    const first = variants[0][i];
    let allSame = true;
    for (let v = 1; v < variants.length; v++) {
      if (variants[v][i] !== first) {
        allSame = false;
        break;
      }
    }
    if (allSame) {
      out[i] = first;
      continue;
    }
    touched.length = 0;
    let top = 0;
    for (let v = 0; v < variants.length; v++) {
      const b = variants[v][i];
      if (counts[b] === 0) touched.push(b);
      counts[b]++;
      if (counts[b] > top) top = counts[b];
    }
    let winner = first;
    for (let v = 0; v < variants.length; v++) {
      const b = variants[v][i];
      if (counts[b] === top) {
        winner = b;
        break;
      }
    }
    out[i] = winner;
    for (let k = 0; k < touched.length; k++) counts[touched[k]] = 0;
  }
  return out;
}

function resolveConsensusByte(values, counts, touched) {
  const numFiles = values.length;
  const first = values[0];
  let allSame = true;
  for (let f = 1; f < numFiles; f++) {
    if (values[f] !== first) {
      allSame = false;
      break;
    }
  }
  if (allSame) {
    return { agreed: true, value: first, resolved: true };
  }
  if (numFiles === 2) {
    return { agreed: false, value: first, resolved: false };
  }
  touched.length = 0;
  let bestVal = first;
  let bestCount = 0;
  let secondCount = 0;
  for (let f = 0; f < numFiles; f++) {
    const b = values[f];
    if (counts[b] === 0) touched.push(b);
    counts[b]++;
  }
  for (let k = 0; k < touched.length; k++) {
    const b = touched[k];
    const c = counts[b];
    if (c > bestCount) {
      secondCount = bestCount;
      bestCount = c;
      bestVal = b;
    } else if (c > secondCount) {
      secondCount = c;
    }
    counts[b] = 0;
  }
  if (bestCount === 1 || bestCount === secondCount) {
    return { agreed: false, value: first, resolved: false };
  }
  return { agreed: false, value: bestVal, resolved: true };
}

function formatRepairReport(stats, dumps, strategy) {
  const lines = [
    "=".repeat(72),
    "  OPENFLASH STUDIO — DUMP COMPARISON & REPAIR REPORT",
    "=".repeat(72),
    `  Strategy:       ${strategy}`,
    `  File size:      ${stats.totalSize.toLocaleString()} bytes`,
    `  Files compared: ${dumps.length}`,
  ];
  for (let i = 0; i < dumps.length; i++) {
    lines.push(`    [${i + 1}] ${dumps[i].name}`);
  }
  lines.push("");
  if (strategy === "crc-guided") {
    lines.push(`  Pages taken from CRC-good copy: ${stats.takenGoodPages.toLocaleString()}`);
    lines.push(`  Pages needing majority vote:    ${stats.majorityPages.toLocaleString()}`);
  }
  lines.push(`  Byte positions with disagreement: ${stats.totalDifferences.toLocaleString()}`);
  lines.push(`  Resolved by majority vote:        ${stats.majorityFixes.toLocaleString()}`);
  lines.push(`  Unresolvable (tie / 2-file diff): ${stats.unresolvable.toLocaleString()}`);
  const errPct = stats.totalSize ? (stats.totalDifferences / stats.totalSize) * 100 : 0;
  lines.push(`  Disagreement rate:                ${errPct.toFixed(6)}%`);
  lines.push("");
  lines.push("  Per-file disagreement counts:");
  for (let i = 0; i < dumps.length; i++) {
    const ec = stats.perFileErrors[i];
    const pct = stats.totalSize ? (ec / stats.totalSize) * 100 : 0;
    lines.push(`    [${i + 1}] ${dumps[i].name}: ${ec.toLocaleString()} bytes (${pct.toFixed(6)}%)`);
  }
  if (stats.diffSamples.length) {
    lines.push("");
    const hdr = dumps.map((_, i) => `[${i + 1}]`).join("  ");
    lines.push(`  ${"Offset".padStart(10)}  ${hdr}  Result  Status`);
    for (const s of stats.diffSamples.slice(0, 200)) {
      const vals = s.values.map((v) => v.toString(16).toUpperCase().padStart(2, "0")).join("   ");
      const res = s.result.toString(16).toUpperCase().padStart(2, "0");
      const st = s.resolved ? "FIXED" : "UNRESOLVED";
      lines.push(`  0x${s.offset.toString(16).toUpperCase().padStart(8, "0")}  ${vals}  ${res}      ${st}`);
    }
    if (stats.totalDifferences > Math.min(200, stats.diffSamples.length)) {
      lines.push(`  ... (${stats.totalDifferences - Math.min(200, stats.diffSamples.length)} more differences)`);
    }
  }
  lines.push("=".repeat(72));
  return lines.join("\n");
}

export function repairDumps(dumps, { pageSize = 0, strategy = "auto" } = {}) {
  if (!Array.isArray(dumps) || dumps.length < 2) {
    throw new Error("Need at least 2 dumps to compare or repair");
  }
  const numFiles = dumps.length;
  const totalSize = dumps[0].data.length;
  for (let i = 1; i < numFiles; i++) {
    if (dumps[i].data.length !== totalSize) {
      throw new Error(`Dump sizes differ: ${dumps[0].name} (${totalSize} B) vs ${dumps[i].name} (${dumps[i].data.length} B)`);
    }
  }
  const badSets = dumps.map((d) => new Set(d.badPages || []));
  const anyBad = badSets.some((s) => s.size > 0);
  const chosen = strategy === "auto"
    ? (anyBad && pageSize > 0 ? "crc-guided" : "majority")
    : strategy;
  if (chosen !== "crc-guided" && chosen !== "majority") {
    throw new Error(`Unknown repair strategy: ${chosen}`);
  }
  if (chosen === "crc-guided") {
    if (!pageSize || pageSize <= 0) {
      throw new Error("CRC-guided repair requires a positive pageSize");
    }
    if (totalSize % pageSize !== 0) {
      throw new Error(`File size ${totalSize} is not a multiple of page size ${pageSize}`);
    }
  }

  const repairedData = new Uint8Array(totalSize);
  const perFileErrors = new Array(numFiles).fill(0);
  const diffSamples = [];
  const counts = new Uint16Array(256);
  const touched = [];
  const byteVals = new Array(numFiles);

  let takenGoodPages = 0;
  let majorityPages = 0;
  let totalDifferences = 0;
  let majorityFixes = 0;
  let unresolvable = 0;
  const unresolvedPages = new Set();
  const markUnresolved = (absOff) => {
    unresolvable++;
    if (pageSize > 0) unresolvedPages.add(Math.floor(absOff / pageSize));
  };

  if (chosen === "crc-guided") {
    const totalPages = totalSize / pageSize;
    for (let p = 0; p < totalPages; p++) {
      const pOff = p * pageSize;
      const goodIdx = [];
      for (let f = 0; f < numFiles; f++) {
        if (!badSets[f].has(p)) goodIdx.push(f);
      }
      if (goodIdx.length === 1) {
        takenGoodPages++;
        const src = goodIdx[0];
        repairedData.set(dumps[src].data.subarray(pOff, pOff + pageSize), pOff);
        for (let i = 0; i < pageSize; i++) {
          const absOff = pOff + i;
          const outVal = repairedData[absOff];
          let diff = false;
          for (let f = 0; f < numFiles; f++) {
            const bv = dumps[f].data[absOff];
            byteVals[f] = bv;
            if (bv !== outVal) {
              perFileErrors[f]++;
              diff = true;
            }
          }
          if (diff) {
            totalDifferences++;
            if (diffSamples.length < MAX_DIFF_SAMPLES) {
              diffSamples.push({ offset: absOff, values: byteVals.slice(), result: outVal, resolved: true });
            }
          }
        }
      } else if (goodIdx.length > 1) {
        // Multiple CRC-good copies: vote across ONLY the CRC-good copies so a
        // single on-chip read flip in copy 0 cannot beat a majority in copies 1..N.
        takenGoodPages++;
        const goodVals = new Array(goodIdx.length);
        for (let i = 0; i < pageSize; i++) {
          const absOff = pOff + i;
          for (let g = 0; g < goodIdx.length; g++) {
            goodVals[g] = dumps[goodIdx[g]].data[absOff];
          }
          const res = resolveConsensusByte(goodVals, counts, touched);
          repairedData[absOff] = res.value;
          let anyDiff = false;
          for (let f = 0; f < numFiles; f++) {
            const bv = dumps[f].data[absOff];
            byteVals[f] = bv;
            if (bv !== res.value) {
              perFileErrors[f]++;
              anyDiff = true;
            }
          }
          if (anyDiff) {
            totalDifferences++;
            if (!res.agreed) {
              if (res.resolved) majorityFixes++;
              else markUnresolved(absOff);
            }
            if (diffSamples.length < MAX_DIFF_SAMPLES) {
              diffSamples.push({
                offset: absOff,
                values: byteVals.slice(),
                result: res.value,
                resolved: res.agreed ? true : res.resolved,
              });
            }
          }
        }
      } else {
        majorityPages++;
        const variants = dumps.map((d) => d.data.subarray(pOff, pOff + pageSize));
        const majPage = majorityBytes(variants);
        repairedData.set(majPage, pOff);
        for (let i = 0; i < pageSize; i++) {
          const absOff = pOff + i;
          for (let f = 0; f < numFiles; f++) byteVals[f] = dumps[f].data[absOff];
          const res = resolveConsensusByte(byteVals, counts, touched);
          if (!res.agreed) {
            totalDifferences++;
            if (res.resolved) majorityFixes++;
            else markUnresolved(absOff);
            const outVal = majPage[i];
            for (let f = 0; f < numFiles; f++) {
              if (byteVals[f] !== outVal) perFileErrors[f]++;
            }
            if (diffSamples.length < MAX_DIFF_SAMPLES) {
              diffSamples.push({ offset: absOff, values: byteVals.slice(), result: outVal, resolved: res.resolved });
            }
          }
        }
      }
    }
  } else {
    for (let i = 0; i < totalSize; i++) {
      const first = dumps[0].data[i];
      let allSame = true;
      for (let f = 1; f < numFiles; f++) {
        if (dumps[f].data[i] !== first) {
          allSame = false;
          break;
        }
      }
      if (allSame) {
        repairedData[i] = first;
        continue;
      }
      for (let f = 0; f < numFiles; f++) byteVals[f] = dumps[f].data[i];
      const res = resolveConsensusByte(byteVals, counts, touched);
      repairedData[i] = res.value;
      totalDifferences++;
      if (res.resolved) majorityFixes++;
      else markUnresolved(i);
      for (let f = 0; f < numFiles; f++) {
        if (byteVals[f] !== res.value) perFileErrors[f]++;
      }
      if (diffSamples.length < MAX_DIFF_SAMPLES) {
        diffSamples.push({ offset: i, values: byteVals.slice(), result: res.value, resolved: res.resolved });
      }
    }
  }

  const stats = {
    strategy: chosen,
    totalSize,
    takenGoodPages,
    majorityPages,
    totalDifferences,
    majorityFixes,
    unresolvable,
    unresolvedPages: [...unresolvedPages].sort((a, b) => a - b),
    perFileErrors,
    diffSamples,
  };
  return {
    repairedData,
    ...stats,
    reportText: formatRepairReport(stats, dumps, chosen),
  };
}

function entropyFromCounts(counts, len) {
  if (len <= 0) return 0;
  let h = 0;
  for (let i = 0; i < 256; i++) {
    const c = counts[i];
    if (!c) continue;
    const p = c / len;
    h -= p * Math.log2(p);
  }
  return h;
}

export function computeTriage(data, { pageSize = 0, pagesPerBlock = 0, chunkSize = 65536, maxHits = 256 } = {}) {
  const size = data.length;
  if (size === 0) {
    return {
      size: 0,
      overallEntropy: 0,
      minEntropy: 0,
      maxEntropy: 0,
      erasedPct: 0,
      zeroPct: 0,
      entropySeries: [],
      planesCheck: null,
      signatures: [],
    };
  }

  const totalCounts = new Float64Array(256);
  const chunkCounts = new Uint32Array(256);
  const totalChunks = Math.ceil(size / chunkSize);
  const bucketStride = Math.max(1, Math.ceil(totalChunks / MAX_ENTROPY_BUCKETS));
  const entropySeries = [];

  let minEntropy = Infinity;
  let maxEntropy = -Infinity;
  let bucketOffset = 0;
  let bucketBytes = 0;
  let bucketErased = 0;
  let bucketEntSum = 0;
  let bucketChunkCount = 0;

  for (let off = 0, ci = 0; off < size; off += chunkSize, ci++) {
    const end = Math.min(size, off + chunkSize);
    const len = end - off;
    chunkCounts.fill(0);
    for (let i = off; i < end; i++) chunkCounts[data[i]]++;
    for (let b = 0; b < 256; b++) totalCounts[b] += chunkCounts[b];

    const h = entropyFromCounts(chunkCounts, len);
    if (h < minEntropy) minEntropy = h;
    if (h > maxEntropy) maxEntropy = h;

    if (bucketChunkCount === 0) bucketOffset = off;
    bucketBytes += len;
    bucketErased += chunkCounts[0xff];
    bucketEntSum += h * len;
    bucketChunkCount++;

    if (bucketChunkCount === bucketStride || end === size) {
      entropySeries.push({
        offset: bucketOffset,
        length: bucketBytes,
        entropy: bucketEntSum / bucketBytes,
        erasedPct: (100 * bucketErased) / bucketBytes,
      });
      bucketBytes = 0;
      bucketErased = 0;
      bucketEntSum = 0;
      bucketChunkCount = 0;
    }
  }

  let overallEntropy = 0;
  for (let i = 0; i < 256; i++) {
    const c = totalCounts[i];
    if (!c) continue;
    const p = c / size;
    overallEntropy -= p * Math.log2(p);
  }
  const erasedPct = (100 * totalCounts[0xff]) / size;
  const zeroPct = (100 * totalCounts[0x00]) / size;

  let planesCheck = null;
  if (pageSize > 0 && pagesPerBlock > 0 && size >= pageSize * pagesPerBlock * 2) {
    const res = classifyOddBlocks(data, pageSize, pagesPerBlock);
    planesCheck = {
      affected: res.affected.length,
      clean: res.clean.length,
      inconclusive: res.inconclusive.length,
      firstAffected: res.affected.slice(0, 10),
    };
  }

  const signatures = scanSignatures(data, maxHits, 512);
  return {
    size,
    overallEntropy,
    minEntropy,
    maxEntropy,
    erasedPct,
    zeroPct,
    entropySeries,
    planesCheck,
    signatures,
  };
}

export function carveSlice(data, offset, length) {
  const start = Math.max(0, Math.min(data.length, Math.floor(offset)));
  const len = Math.max(0, Math.floor(length));
  const end = Math.min(data.length, start + len);
  return data.slice(start, end);
}

// How many main-area (firmware) bytes lie at or after raw `offset` in a dump of
// `size` bytes. Raw NAND dumps have spare/OOB bytes after every page; those don't count.
export function mainBytesAfter(size, offset, { pageSize = 0, spareSize = 0 } = {}) {
  const hasSpare = pageSize > 0 && spareSize > 0 && spareSize < pageSize;
  const mainSize = pageSize - spareSize;
  const mainUpTo = (n) => (hasSpare
    ? Math.floor(n / pageSize) * mainSize + Math.min(n % pageSize, mainSize)
    : n);
  return Math.max(0, mainUpTo(size) - mainUpTo(offset));
}

// Cuts `length` firmware bytes starting at raw `offset`, stepping over the
// spare/OOB bytes between pages. Without a spare area this is a plain slice.
export function carveMain(data, offset, length, geom = {}) {
  const { pageSize = 0, spareSize = 0 } = geom;
  if (!(pageSize > 0 && spareSize > 0 && spareSize < pageSize)) return carveSlice(data, offset, length);
  const mainSize = pageSize - spareSize;
  const out = new Uint8Array(Math.min(Math.floor(length), mainBytesAfter(data.length, offset, geom)));
  let src = offset;
  let done = 0;
  while (done < out.length) {
    const inPage = src % pageSize;
    const n = Math.min(Math.max(0, mainSize - inPage), out.length - done);
    out.set(data.subarray(src, src + n), done);
    done += n;
    src += pageSize - inPage;
  }
  return out;
}

export function findPattern(data, needleBytes, startOffset = 0) {
  if (!needleBytes || needleBytes.length === 0) return -1;
  const nLen = needleBytes.length;
  const limit = data.length - nLen;
  const start = Math.max(0, Math.floor(startOffset));
  const first = needleBytes[0];
  for (let i = start; i <= limit; i++) {
    if (data[i] !== first) continue;
    let ok = true;
    for (let j = 1; j < nLen; j++) {
      if (data[i + j] !== needleBytes[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

export function parseSearchBytes(query, mode = "hex") {
  const trimmed = (query || "").trim();
  if (!trimmed) return new Uint8Array(0);
  if (mode === "ascii") {
    return new TextEncoder().encode(trimmed);
  }
  const clean = trimmed.replace(/0x/gi, "").replace(/[\s,_-]+/g, "");
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new Error("Enter an even number of hex digits (e.g. 55 42 49 23)");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function extractStrings(data, { minLen = 6, maxResults = 500, filter = "", maxRunLen = 512 } = {}) {
  const min = Math.max(2, Math.floor(minLen));
  const cap = Math.max(1, Math.floor(maxResults));
  const runCap = Math.max(min, Math.floor(maxRunLen));
  const q = (filter || "").trim().toLowerCase();
  const td = new TextDecoder("ascii");
  const items = [];
  let totalMatches = 0;
  let runStart = -1;

  for (let i = 0; i <= data.length; i++) {
    const b = i < data.length ? data[i] : 0;
    const ok = i < data.length && ((b >= 0x20 && b <= 0x7e) || b === 0x09);
    if (ok) {
      if (runStart < 0) runStart = i;
      continue;
    }
    if (runStart >= 0 && i - runStart >= min) {
      if (!q && items.length >= cap) {
        totalMatches++;
      } else {
        const end = Math.min(i, runStart + runCap);
        const s = td.decode(data.subarray(runStart, end));
        if (!q || s.toLowerCase().includes(q)) {
          totalMatches++;
          if (items.length < cap) {
            items.push({ offset: runStart, text: i > end ? `${s}…` : s });
          }
        }
      }
    }
    runStart = -1;
  }

  return { totalMatches, items };
}

const SQUASHFS_COMP = { 1: "gzip", 2: "lzma", 3: "lzo", 4: "xz", 5: "lz4", 6: "zstd" };
const UIMAGE_ARCH = { 2: "ARM", 3: "x86", 5: "MIPS", 7: "PowerPC", 22: "ARM64", 26: "RISC-V" };
const UIMAGE_COMP = { 0: "none", 1: "gzip", 2: "bzip2", 3: "lzma", 4: "lzo", 5: "lz4" };
const ELF_MACHINE = { 3: "x86", 8: "MIPS", 20: "PowerPC", 40: "ARM", 62: "x86-64", 183: "AArch64", 243: "RISC-V" };

export function inspectPartitions(data, signatures = [], geom = {}) {
  const td = new TextDecoder("ascii");
  const availAt = (off) => Math.max(0, data.length - off);

  return signatures.map((sig) => {
    const off = sig.offset;
    const rem = availAt(off);
    const mainRem = mainBytesAfter(data.length, off, geom); // header sizes count firmware bytes only
    const dv = rem >= 4 ? new DataView(data.buffer, data.byteOffset + off, rem) : null;
    let summary = sig.description || "";
    let exactSize = null;

    if (sig.name === "U-Boot uImage" && dv && rem >= 64) {
      const dataSize = dv.getUint32(12, false);
      const loadAddr = dv.getUint32(16, false);
      const entryAddr = dv.getUint32(20, false);
      const arch = UIMAGE_ARCH[data[off + 29]] || `arch#${data[off + 29]}`;
      const comp = UIMAGE_COMP[data[off + 31]] || `comp#${data[off + 31]}`;
      const rawName = data.subarray(off + 32, off + 64);
      const nul = rawName.indexOf(0);
      const nameStr = td.decode(nul >= 0 ? rawName.subarray(0, nul) : rawName).replace(/[^\x20-\x7e]/g, "").trim();
      const total = 64 + dataSize;
      if (dataSize > 0 && total <= mainRem) exactSize = total;
      summary = `${nameStr || "uImage"} · ${arch}/${comp} · data ${dataSize.toLocaleString()} B · load 0x${loadAddr.toString(16)} entry 0x${entryAddr.toString(16)}`;
    } else if ((sig.name === "SquashFS (LE)" || sig.name === "SquashFS (BE)") && dv && rem >= 48) {
      const le = sig.name === "SquashFS (LE)";
      const inodes = dv.getUint32(4, le);
      const blkSize = dv.getUint32(12, le);
      const compId = dv.getUint16(20, le);
      const major = dv.getUint16(28, le);
      const minor = dv.getUint16(30, le);
      const lo = dv.getUint32(le ? 40 : 44, le);
      const hi = dv.getUint32(le ? 44 : 40, le);
      const bytesUsed = hi * 4294967296 + lo;
      if (bytesUsed >= 96 && bytesUsed <= mainRem) exactSize = bytesUsed;
      const comp = SQUASHFS_COMP[compId] || `comp#${compId}`;
      summary = `v${major}.${minor} · ${comp} · ${inodes.toLocaleString()} inodes · blk ${blkSize.toLocaleString()} B${bytesUsed ? ` · ${bytesUsed.toLocaleString()} B` : ""}`;
    } else if (sig.name === "FDT / DTB" && dv && rem >= 24) {
      const totalSize = dv.getUint32(4, false);
      const ver = dv.getUint32(20, false);
      if (totalSize >= 40 && totalSize <= mainRem) exactSize = totalSize;
      summary = `Device Tree v${ver} · ${totalSize.toLocaleString()} B`;
    } else if (sig.name === "ELF" && dv && rem >= 20) {
      const bits = data[off + 4] === 2 ? "64-bit" : data[off + 4] === 1 ? "32-bit" : "?";
      const le = data[off + 5] === 1;
      const mach = ELF_MACHINE[dv.getUint16(18, le)] || `e_machine#${dv.getUint16(18, le)}`;
      summary = `ELF ${bits} ${le ? "LE" : "BE"} · ${mach}`;
    } else if (sig.name === "UBI#" && dv && rem >= 24) {
      const ver = data[off + 4];
      const ecHi = dv.getUint32(8, false);
      const ecLo = dv.getUint32(12, false);
      const ec = ecHi * 4294967296 + ecLo;
      const vidOff = dv.getUint32(16, false);
      const dataOff = dv.getUint32(20, false);
      summary = `UBI EC v${ver} · erase_cnt=${ec} · vid=+0x${vidOff.toString(16)} data=+0x${dataOff.toString(16)}`;
    }

    return {
      ...sig,
      summary,
      exactSize,
    };
  });
}

export function generateDemoDump() {
  const pageSize = 2176;
  const spareSize = 128;
  const mainSize = pageSize - spareSize;
  const pagesPerBlock = 64;
  const totalBlocks = 2;
  const totalPages = pagesPerBlock * totalBlocks;
  const data = new Uint8Array(totalPages * pageSize);
  data.fill(0xff);

  const writeAscii = (off, str) => {
    for (let i = 0; i < str.length && off + i < data.length; i++) {
      data[off + i] = str.charCodeAt(i);
    }
  };
  const writeBytes = (off, bytes) => {
    data.set(bytes, off);
  };

  // Block 0, Page 0: boot header (uImage magic) + realistic boot strings
  writeBytes(0, [0x27, 0x05, 0x19, 0x56, 0xde, 0xad, 0xbe, 0xef]);
  writeAscii(0x40, "OpenFlash Demo Bootloader v1.0\0");
  writeAscii(0x80, "console=ttyS0,115200 root=/dev/mtdblock2 rootfstype=squashfs\0");
  writeAscii(0x100, "model=OpenLab-Router-Sim board=DEMO-S3-NAND\0");

  // Block 0, Page 16: SquashFS magic + config strings
  const sqfsOff = 16 * pageSize;
  writeBytes(sqfsOff, [0x68, 0x73, 0x71, 0x73, 0x01, 0x00, 0x00, 0x00]);
  writeAscii(sqfsOff + 0x40, "OpenFlash Demo RootFS SquashFS image\0");

  // Block 0, Pages 20..35: high-entropy pseudo-random compressed payload (LCG)
  let seed = 0x13579bdf;
  for (let p = 20; p <= 35; p++) {
    const base = p * pageSize;
    for (let i = 0; i < mainSize; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      data[base + i] = (seed >>> 24) & 0xff;
    }
  }

  // Block 0, Page 48: ELF magic
  writeBytes(48 * pageSize, [0x7f, 0x45, 0x4c, 0x46, 0x01, 0x01, 0x01, 0x00]);
  writeAscii(48 * pageSize + 0x20, "/lib/ld-musl-mips.so.1 demo_daemon\0");

  // Block 1, Page 0: UBI# magic + factory bad-block marker 0x00 at spare+0
  const blk1Off = pagesPerBlock * pageSize;
  writeBytes(blk1Off, [0x55, 0x42, 0x49, 0x23, 0x01, 0x00, 0x00, 0x00]);
  writeAscii(blk1Off + 0x40, "UBI volume demo metadata table\0");
  data[blk1Off + mainSize] = 0x00; // simulated factory BBM on block 1 page 0

  // Deterministic pseudo-parity pattern in spare region of active pages
  for (let p = 0; p < totalPages; p++) {
    const spareBase = p * pageSize + mainSize;
    if (p === 0 || p === 16 || (p >= 20 && p <= 35) || p === 48 || p === pagesPerBlock) {
      for (let s = 2; s < 18; s++) {
        data[spareBase + s] = (p * 13 + s * 7) & 0xff;
      }
    }
  }

  const geom = {
    pageSize,
    spareSize,
    pagesPerBlock,
    totalBlocks,
    totalPages,
    bbm: { offset: 0, length: 1, good: 0xff, pages: ["first"] },
  };
  const meta = {
    geometry: {
      page_size: pageSize,
      spare_size: spareSize,
      pages_per_block: pagesPerBlock,
      total_blocks: totalBlocks,
      total_pages: totalPages,
      mfr_id: 0x2c,
      dev_id: 0x24,
      page_addr_bits: 6,
      flags: 0x08,
      total_bytes: data.length,
    },
    profile: { name: "DEMO_2PLANE_NAND", source: "synthetic" },
    ecc_on: false,
    quad: false,
    verify: true,
    bytes_received: data.length,
  };

  return {
    name: "demo_nand_2plane.bin",
    data,
    geom,
    meta,
    badPages: [17, 83],
    healedPages: [],
  };
}
