// High-performance virtualized Hex + ASCII + OOB/BBM Inspector.
// Caps DOM scroll height (default 8M px) so 256 MB+ dumps scroll smoothly at 60 FPS.

import { DEFAULT_BBM } from "./protocol.js";
import { markerPages } from "./analysis.js";

const HEX_LUT = Array.from({ length: 256 }, (_, i) => i.toString(16).toUpperCase().padStart(2, "0"));
const ASCII_LUT = Array.from({ length: 256 }, (_, i) => (i >= 0x20 && i <= 0x7e ? String.fromCharCode(i) : "."));

export const DEFAULT_MAX_VIRTUAL_HEIGHT = 8_000_000;

export function computeVirtualWindow({
  totalBytes,
  bytesPerRow = 16,
  rowHeight = 22,
  viewportHeight = 400,
  scrollTop = 0,
  maxVirtualHeight = DEFAULT_MAX_VIRTUAL_HEIGHT,
}) {
  if (!totalBytes || totalBytes <= 0) {
    return { totalRows: 0, virtualHeight: 0, firstRow: 0, visibleRows: 0, offsetY: 0, scaled: false };
  }
  const totalRows = Math.ceil(totalBytes / bytesPerRow);
  const rawHeight = totalRows * rowHeight;
  const visibleRows = Math.max(1, Math.ceil(Math.max(rowHeight, viewportHeight) / rowHeight));
  const maxFirstRow = Math.max(0, totalRows - visibleRows);

  if (rawHeight <= maxVirtualHeight) {
    const clampedScroll = Math.max(0, Math.min(Math.max(0, rawHeight - viewportHeight), scrollTop));
    const firstRow = Math.max(0, Math.min(maxFirstRow, Math.floor(clampedScroll / rowHeight)));
    return {
      totalRows,
      virtualHeight: rawHeight,
      firstRow,
      visibleRows,
      offsetY: firstRow * rowHeight,
      scaled: false,
    };
  }

  const maxScrollTop = Math.max(1, maxVirtualHeight - viewportHeight);
  const clampedScroll = Math.max(0, Math.min(maxScrollTop, scrollTop));
  const ratio = clampedScroll / maxScrollTop;
  const firstRow = Math.round(ratio * maxFirstRow);
  return {
    totalRows,
    virtualHeight: maxVirtualHeight,
    firstRow,
    visibleRows,
    offsetY: clampedScroll,
    scaled: true,
  };
}

export function rowToScrollTop(row, {
  totalBytes,
  bytesPerRow = 16,
  rowHeight = 22,
  viewportHeight = 400,
  maxVirtualHeight = DEFAULT_MAX_VIRTUAL_HEIGHT,
}) {
  if (!totalBytes || totalBytes <= 0) return 0;
  const totalRows = Math.ceil(totalBytes / bytesPerRow);
  const rawHeight = totalRows * rowHeight;
  const visibleRows = Math.max(1, Math.ceil(Math.max(rowHeight, viewportHeight) / rowHeight));
  const maxFirstRow = Math.max(0, totalRows - visibleRows);
  const clampedRow = Math.max(0, Math.min(maxFirstRow, row));
  if (rawHeight <= maxVirtualHeight) {
    return clampedRow * rowHeight;
  }
  if (maxFirstRow === 0) return 0;
  const maxScrollTop = Math.max(1, maxVirtualHeight - viewportHeight);
  return Math.round((clampedRow / maxFirstRow) * maxScrollTop);
}

export function formatOffset(off) {
  return (off >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

export function createHexView(containerEl, { onSelectByte = null, bytesPerRow = 16, rowHeight = 22 } = {}) {
  containerEl.textContent = "";
  containerEl.tabIndex = 0;
  containerEl.setAttribute("role", "region");
  containerEl.setAttribute("aria-label", "Virtualized hex and ASCII inspector");
  containerEl.classList.add("hex-viewport");

  const spacer = document.createElement("div");
  spacer.className = "hex-spacer";
  const layer = document.createElement("div");
  layer.className = "hex-layer";
  spacer.appendChild(layer);
  containerEl.appendChild(spacer);

  let data = null;
  let geom = { pageSize: 0, spareSize: 0, pagesPerBlock: 0, bbm: DEFAULT_BBM };
  let bbmPageSet = new Set();
  let selectedOffset = -1;
  let pool = [];
  let currentFirstRow = 0;
  let rafId = 0;
  let lastScaled = false;
  let virtualTopRow = 0;

  function rebuildBbmSet() {
    if (geom.pagesPerBlock > 0 && geom.spareSize > 0) {
      bbmPageSet = new Set(markerPages(geom.bbm || DEFAULT_BBM, geom.pagesPerBlock));
    } else {
      bbmPageSet = new Set();
    }
  }

  function makeRowElement() {
    const rowEl = document.createElement("div");
    rowEl.className = "hex-row";
    rowEl.style.height = `${rowHeight}px`;

    const offSpan = document.createElement("span");
    offSpan.className = "hex-off";
    rowEl.appendChild(offSpan);

    const bytesWrap = document.createElement("span");
    bytesWrap.className = "hex-bytes";
    const hexSpans = [];
    for (let i = 0; i < bytesPerRow; i++) {
      const s = document.createElement("span");
      s.className = i === 7 ? "hb hb-mid" : "hb";
      s.dataset.col = String(i);
      bytesWrap.appendChild(s);
      hexSpans.push(s);
    }
    rowEl.appendChild(bytesWrap);

    const asciiWrap = document.createElement("span");
    asciiWrap.className = "hex-ascii";
    const asciiSpans = [];
    for (let i = 0; i < bytesPerRow; i++) {
      const s = document.createElement("span");
      s.className = "ha";
      s.dataset.col = String(i);
      asciiWrap.appendChild(s);
      asciiSpans.push(s);
    }
    rowEl.appendChild(asciiWrap);

    layer.appendChild(rowEl);
    return { rowEl, offSpan, hexSpans, asciiSpans, rowIndex: -1 };
  }

  function ensurePool(needed) {
    while (pool.length < needed) {
      pool.push(makeRowElement());
    }
    for (let i = 0; i < pool.length; i++) {
      pool[i].rowEl.hidden = i >= needed;
    }
  }

  function byteClass(off, val) {
    let cls = "";
    const ps = geom.pageSize;
    const ss = geom.spareSize;
    const ppb = geom.pagesPerBlock;
    if (ps > 0 && ss > 0) {
      const mainSize = ps - ss;
      const inPage = off % ps;
      if (inPage >= mainSize) {
        cls = " byte-oob";
        const bbm = geom.bbm || DEFAULT_BBM;
        if (ppb > 0) {
          const pageIdx = Math.floor(off / ps);
          const pageInBlock = pageIdx % ppb;
          if (bbmPageSet.has(pageInBlock)) {
            const spareOff = inPage - mainSize;
            if (spareOff >= bbm.offset && spareOff < bbm.offset + bbm.length) {
              cls = val === (bbm.good & 0xff) ? " byte-bbm-ok" : " byte-bbm-bad";
            }
          }
        }
      }
    }
    if (!cls) {
      if (val === 0xff) cls = " byte-erased";
      else if (val === 0x00) cls = " byte-zero";
    }
    if (off === selectedOffset) cls += " byte-sel";
    return cls;
  }

  function render() {
    rafId = 0;
    if (!data || !data.length) {
      spacer.style.height = "0px";
      ensurePool(0);
      return;
    }
    const vh = containerEl.clientHeight || 400;
    const win = computeVirtualWindow({
      totalBytes: data.length,
      bytesPerRow,
      rowHeight,
      viewportHeight: vh,
      scrollTop: containerEl.scrollTop,
    });
    lastScaled = win.scaled;
    currentFirstRow = win.firstRow;
    virtualTopRow = win.firstRow;
    spacer.style.height = `${win.virtualHeight}px`;
    layer.style.transform = `translateY(${win.offsetY}px)`;

    const renderCount = Math.min(win.totalRows - win.firstRow, win.visibleRows + 4);
    ensurePool(renderCount);

    for (let r = 0; r < renderCount; r++) {
      const rowObj = pool[r];
      const rowIdx = win.firstRow + r;
      rowObj.rowIndex = rowIdx;
      const baseOff = rowIdx * bytesPerRow;
      rowObj.offSpan.textContent = formatOffset(baseOff);

      for (let c = 0; c < bytesPerRow; c++) {
        const off = baseOff + c;
        const hSpan = rowObj.hexSpans[c];
        const aSpan = rowObj.asciiSpans[c];
        const midCls = c === 7 ? " hb-mid" : "";
        if (off < data.length) {
          const v = data[off];
          const bCls = byteClass(off, v);
          hSpan.textContent = HEX_LUT[v];
          hSpan.className = "hb" + midCls + bCls;
          hSpan.dataset.off = String(off);
          aSpan.textContent = ASCII_LUT[v];
          aSpan.className = "ha" + bCls;
          aSpan.dataset.off = String(off);
        } else {
          hSpan.textContent = "  ";
          hSpan.className = "hb" + midCls + " byte-empty";
          delete hSpan.dataset.off;
          aSpan.textContent = " ";
          aSpan.className = "ha byte-empty";
          delete aSpan.dataset.off;
        }
      }
    }
  }

  function scheduleRender() {
    if (!rafId) rafId = requestAnimationFrame(render);
  }

  function selectOffset(off, ensureVisible = false) {
    if (!data || !data.length) return;
    const clamped = Math.max(0, Math.min(data.length - 1, Math.floor(off)));
    selectedOffset = clamped;
    if (ensureVisible) {
      const targetRow = Math.floor(clamped / bytesPerRow);
      const vh = containerEl.clientHeight || 400;
      const visible = Math.max(1, Math.floor(vh / rowHeight));
      if (targetRow < currentFirstRow || targetRow >= currentFirstRow + visible - 1) {
        const centeredRow = Math.max(0, targetRow - Math.floor(visible / 3));
        containerEl.scrollTop = rowToScrollTop(centeredRow, {
          totalBytes: data.length,
          bytesPerRow,
          rowHeight,
          viewportHeight: vh,
        });
      }
    }
    scheduleRender();
    if (onSelectByte) onSelectByte(clamped, data[clamped]);
  }

  containerEl.addEventListener("scroll", scheduleRender, { passive: true });
  containerEl.addEventListener("click", (e) => {
    const target = e.target;
    if (target instanceof HTMLElement && target.dataset.off !== undefined) {
      selectOffset(Number(target.dataset.off), false);
    }
  });
  containerEl.addEventListener("keydown", (e) => {
    if (!data || !data.length) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const vh = containerEl.clientHeight || 400;
    const pageRows = Math.max(1, Math.floor(vh / rowHeight) - 1);
    const cur = selectedOffset >= 0 ? selectedOffset : currentFirstRow * bytesPerRow;
    let next = -1;
    if (e.key === "ArrowDown") next = cur + bytesPerRow;
    else if (e.key === "ArrowUp") next = cur - bytesPerRow;
    else if (e.key === "ArrowRight") next = cur + 1;
    else if (e.key === "ArrowLeft") next = cur - 1;
    else if (e.key === "PageDown") next = cur + pageRows * bytesPerRow;
    else if (e.key === "PageUp") next = cur - pageRows * bytesPerRow;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = data.length - 1;
    if (next >= 0 || e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "PageUp") {
      e.preventDefault();
      selectOffset(next, true);
    }
  });

  let resizeObserver = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(scheduleRender);
    resizeObserver.observe(containerEl);
  }

  function syncSpacerHeight() {
    if (!data || !data.length) {
      spacer.style.height = "0px";
      return;
    }
    const vh = containerEl.clientHeight || 400;
    const win = computeVirtualWindow({
      totalBytes: data.length,
      bytesPerRow,
      rowHeight,
      viewportHeight: vh,
      scrollTop: containerEl.scrollTop,
    });
    spacer.style.height = `${win.virtualHeight}px`;
  }

  return {
    setData(bytes, nextGeom = null) {
      data = bytes;
      if (nextGeom) {
        geom = {
          pageSize: nextGeom.pageSize || 0,
          spareSize: nextGeom.spareSize || 0,
          pagesPerBlock: nextGeom.pagesPerBlock || 0,
          bbm: nextGeom.bbm || DEFAULT_BBM,
        };
        rebuildBbmSet();
      }
      syncSpacerHeight();
      containerEl.scrollTop = 0;
      selectedOffset = data && data.length ? 0 : -1;
      scheduleRender();
      if (onSelectByte) {
        if (data && data.length) onSelectByte(0, data[0]);
        else onSelectByte(-1, 0);
      }
    },
    setGeometry(nextGeom) {
      geom = {
        pageSize: nextGeom.pageSize || 0,
        spareSize: nextGeom.spareSize || 0,
        pagesPerBlock: nextGeom.pagesPerBlock || 0,
        bbm: nextGeom.bbm || DEFAULT_BBM,
      };
      rebuildBbmSet();
      scheduleRender();
    },
    jumpToOffset(offset) {
      if (!data || !data.length) return;
      syncSpacerHeight();
      const clamped = Math.max(0, Math.min(data.length - 1, Math.floor(offset)));
      const row = Math.floor(clamped / bytesPerRow);
      const vh = containerEl.clientHeight || 400;
      containerEl.scrollTop = rowToScrollTop(Math.max(0, row - 2), {
        totalBytes: data.length,
        bytesPerRow,
        rowHeight,
        viewportHeight: vh,
      });
      selectedOffset = clamped;
      scheduleRender();
      if (onSelectByte) onSelectByte(clamped, data[clamped]);
    },
    jumpToPage(pageIdx) {
      if (!geom.pageSize) return;
      this.jumpToOffset(pageIdx * geom.pageSize);
    },
    jumpToBlock(blockIdx) {
      if (!geom.pageSize || !geom.pagesPerBlock) return;
      this.jumpToOffset(blockIdx * geom.pageSize * geom.pagesPerBlock);
    },
    setSelection(offset) {
      selectOffset(offset, true);
    },
    getState() {
      return { selectedOffset, firstRow: virtualTopRow, scaled: lastScaled };
    },
    refresh() {
      scheduleRender();
    },
    destroy() {
      if (rafId) cancelAnimationFrame(rafId);
      if (resizeObserver) resizeObserver.disconnect();
    },
  };
}
