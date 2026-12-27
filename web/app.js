import {
  DEFAULT_BBM,
  FLAG_PAGECRC,
  REREAD_MAX,
  fromHex,
  toHex,
} from "./protocol.js";
import {
  carveMain,
  carveSlice,
  computeTriage,
  extractStrings,
  findPattern,
  generateDemoDump,
  inspectPartitions,
  mainBytesAfter,
  markerPages,
  parseSearchBytes,
  repairDumps,
  stripEccOob,
} from "./analysis.js";
import { createChipForm, forgetDraft } from "./chip_form.js";
import {
  catalogEntry, checkChip, isSameChip, parseYaml, shareProblem, shareUrl, toYaml,
} from "./custom_chip.js";
import { createHexView, formatOffset } from "./hexview.js";
import { renderPinoutDiagram } from "./pinout.js";
import { clearWork, loadWork, saveWork } from "./saved_work.js";
import { SerialClient } from "./serial_client.js";

const $ = (id) => document.getElementById(id);

const UART_MAX_CHARS = 500_000;
const MAX_REPAIR_SLOTS = 5;
const DEVICE_LOG_MAX = 200;
const RAIL_HISTORY_MAX = 40;

const deviceLogLines = [];

function appendDeviceLog({ ts, level, text }) {
  const tag = (level || "info").toUpperCase();
  deviceLogLines.push(`[${ts}] [${tag}] ${text}`);
  if (deviceLogLines.length > DEVICE_LOG_MAX) {
    deviceLogLines.splice(0, deviceLogLines.length - DEVICE_LOG_MAX);
  }
  const code = $("device-log-code");
  if (code) {
    code.textContent = deviceLogLines.join("\n");
    const pre = code.parentElement;
    if (pre) pre.scrollTop = pre.scrollHeight;
  }
  const badge = $("device-log-badge");
  if (badge) badge.textContent = String(deviceLogLines.length);
}

const state = {
  official: [], // the chips that come with the Studio
  myChips: [], // the ones added in this browser, as in custom_chip.js
  catalog: [], // both, as catalog entries
  heldBack: [],
  nandTemplates: {},
  blobFields: {},
  info: null,
  cfg: null,
  telemetry: {},
  railHistory: [], // [{ vtgtMv, vbatMv }]
  pinDiag: null,
  deviceProfile: null, // catalog entry of the chip the connected board reports
  armed: null, // { name, blob_hex } last armed, only when the browser would not store it
  activeProfile: null, // catalog entry used to read the loaded dump (its own chip, or picked offline)
  explicitProfileOverride: false,
  // { name, data, geom, startPage, startPageKnown, captured, crcVerified, badPages, badPageSet,
  //   healedPages, healedPageSet, meta, repair, sha256 } - badPages count from the start of the file
  dump: null,
  dumpLoadToken: 0,
  sameChipConfirmed: null, // the restored dump that may be healed from the board connected now
  stringsDirty: true,
  triage: null,
  enrichedSigs: [],
  repairSlots: [],
  repairResult: null,
  speedSamples: [],
  searchCursor: 0,
  selectedOffset: 0,
  bookmarks: [],
  dlgChip: null,
  heatmapGrid: null,
  hwBusy: false,
  bridgeInfo: null, // from GET /api/status when served via tools/studio_server.py
  uartText: "",
  uartLineStart: true,
  uartRaf: 0,
  uartDec: new TextDecoder(),
};

const enc = new TextEncoder();

function resetHardwareState() {
  state.info = null;
  state.cfg = null;
  state.deviceProfile = null;
  state.sameChipConfirmed = null;
  updateCfgDirty();
  state.telemetry = {};
  state.pinDiag = null;
  state.hwBusy = false;
  const cal = $("cal-results");
  if (cal) { cal.textContent = ""; cal.hidden = true; }
  const pdr = $("pin-diag-results");
  if (pdr) { pdr.textContent = ""; pdr.hidden = true; }
  $("btn-mute").textContent = "Mute";
  updateTelemetryUi({}, true);
  updateChipSummaryUi();
  updateConnectionUi();
}

const serial = new SerialClient({
  onLog: appendDeviceLog,
  onDisconnect: () => {
    resetHardwareState();
    setStatus("Hardware link disconnected.");
  },
});

// ---- Utility helpers ----
function setStatus(msg) {
  $("status").textContent = msg;
}

function setDialogError(id, msg = "") {
  const el = $(id);
  if (!el) return;
  if (msg) {
    el.textContent = msg;
    el.hidden = false;
  } else {
    el.textContent = "";
    el.hidden = true;
  }
}

function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return "—";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(n % (1024 * 1024) === 0 ? 0 : 2)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(n % 1024 === 0 ? 0 : 1)} KiB`;
  return `${n} B`;
}

function fmtMhz(hz) {
  const mhz = hz / 1e6;
  return `${Number.isInteger(mhz) ? mhz : mhz.toFixed(2).replace(/\.?0+$/, "")} MHz`;
}

function fmtId(arr) {
  if (!arr) return "—";
  return arr.map((b) => "0x" + b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}

function fmtHexOff(off) {
  return "0x" + formatOffset(off);
}

function parseFlexInt(str) {
  const s = String(str || "").trim();
  if (!s) return NaN;
  if (/^0x[0-9a-fA-F]+$/.test(s)) return parseInt(s, 16);
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  return NaN;
}

function downloadBlob(filename, content, mime = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const NO_GEOM = { pageSize: 0, spareSize: 0, pagesPerBlock: 0, totalBlocks: 0, bbm: DEFAULT_BBM, oobFree: [], oobEcc: [] };

function profileGeom(p) {
  return {
    pageSize: p.page_size,
    spareSize: p.spare_size,
    pagesPerBlock: p.pages_per_block,
    totalBlocks: p.total_blocks,
    bbm: p.bbm || DEFAULT_BBM,
    oobFree: p.oob_free || [],
    oobEcc: p.oob_ecc || [],
  };
}

// Geometry used to read the loaded dump.
function activeGeom() {
  if (state.explicitProfileOverride && state.activeProfile) return profileGeom(state.activeProfile);
  if (state.dump && state.dump.geom && state.dump.geom.pageSize) {
    return {
      pageSize: state.dump.geom.pageSize,
      spareSize: state.dump.geom.spareSize || 0,
      pagesPerBlock: state.dump.geom.pagesPerBlock || 0,
      totalBlocks: state.dump.geom.totalBlocks || 0,
      bbm: state.dump.geom.bbm || (state.activeProfile ? state.activeProfile.bbm : DEFAULT_BBM),
      oobFree: (state.activeProfile && state.activeProfile.oob_free) || [],
      oobEcc: (state.activeProfile && state.activeProfile.oob_ecc) || [],
    };
  }
  return state.activeProfile ? profileGeom(state.activeProfile) : NO_GEOM;
}

// Geometry of the chip on the connected board.
function deviceGeom() {
  if (state.deviceProfile) return profileGeom(state.deviceProfile);
  // Not in the catalog: a capture tells us its geometry, but only if it came from this chip.
  const { family, id, norId } = state.info;
  const boardId = (family === "spi-nor" && norId) || id;
  const dumpId = state.dump && state.dump.captured && metaChipId(state.dump.meta);
  return dumpId && dumpId[0] === boardId[0] && dumpId[1] === boardId[1] ? activeGeom() : NO_GEOM;
}

function makeEl(tag, className = null, text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null) node.textContent = text;
  return node;
}

// ---- Theme toggle & Canvas-safe CSS variable resolver ----
const themeMeta = document.querySelector('meta[name="color-scheme"]');
function getResolvedScheme() {
  const content = themeMeta.content;
  if (content === "dark" || content === "light") return content;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

// Resolves `--name` to a concrete hex color (via `--name-d` / `--name-l`) so
// Canvas 2D never receives an unresolved `light-dark(...)` string.
function cssVar(name, fallback) {
  const cs = getComputedStyle(document.documentElement);
  const suffix = getResolvedScheme() === "dark" ? "-d" : "-l";
  const concrete = cs.getPropertyValue(`${name}${suffix}`).trim();
  if (concrete && !concrete.startsWith("light-dark(")) return concrete;
  const raw = cs.getPropertyValue(name).trim();
  if (raw && !raw.startsWith("light-dark(")) return raw;
  return fallback;
}

function toggleTheme() {
  const osDark = matchMedia("(prefers-color-scheme: dark)").matches;
  const osScheme = osDark ? "dark" : "light";
  const target = getResolvedScheme() === "dark" ? "light" : "dark";
  try {
    if (target === osScheme) {
      localStorage.removeItem("color-scheme");
      themeMeta.content = "light dark";
    } else {
      localStorage.setItem("color-scheme", target);
      themeMeta.content = target;
    }
  } catch {
    themeMeta.content = target;
  }
  redrawCanvases();
}

window.addEventListener("storage", (e) => {
  if (e.key === "color-scheme") {
    themeMeta.content = (e.newValue === "light" || e.newValue === "dark") ? e.newValue : "light dark";
    redrawCanvases();
  }
});
$("btn-theme").addEventListener("click", toggleTheme);

// ---- HiDPI Canvas helper ----
function prepareCanvas(canvas, defaultW, defaultH) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  const cssW = rect.width > 0 ? rect.width : defaultW;
  const cssH = rect.height > 0 ? rect.height : defaultH;
  const targetW = Math.max(1, Math.round(cssW * dpr));
  const targetH = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: cssW, h: cssH };
}

// ---- Accessible Tablist ----
const tablist = $("tablist");
const tabs = [...tablist.querySelectorAll('[role="tab"]')];
const panels = tabs.map((t) => $(t.dataset.panel));

function activeTabId() {
  const active = tabs.find((t) => t.getAttribute("aria-selected") === "true");
  return active ? active.id : "tab-identify";
}

function selectTab(targetTab, focusTab = false) {
  for (let i = 0; i < tabs.length; i++) {
    const active = tabs[i] === targetTab;
    tabs[i].setAttribute("aria-selected", String(active));
    tabs[i].tabIndex = active ? 0 : -1;
    const panel = panels[i];
    if (active) {
      panel.hidden = false;
      panel.tabIndex = 0;
    } else {
      panel.hidden = "until-found";
      panel.removeAttribute("tabindex");
    }
  }
  targetTab.scrollIntoView({ block: "nearest", inline: "nearest" });
  saveChoices();
  if (focusTab) targetTab.focus();
  if (targetTab.id === "tab-hex") {
    hexView.refresh();
    renderOobLayoutMap();
  }
  if (targetTab.id === "tab-dump") {
    drawSpeedGraph();
    drawRailHistory();
    drawHeatmap();
  }
  if (targetTab.id === "tab-triage") {
    drawEntropyMap();
    if (state.stringsDirty && state.dump) {
      state.stringsDirty = false;
      renderStringsTable();
    }
  }
}

tabs.forEach((tab, idx) => {
  tab.addEventListener("click", () => selectTab(tab, false));
  tab.addEventListener("keydown", (e) => {
    let nextIdx = -1;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabs.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      selectTab(tabs[nextIdx], true);
    }
  });
});

panels.forEach((panel, idx) => {
  panel.addEventListener("beforematch", () => selectTab(tabs[idx], false));
});

if (typeof CSS !== "undefined" && !CSS.supports("animation-timeline", "scroll()")) {
  const first = tabs[0];
  const last = tabs[tabs.length - 1];
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.target === first) tablist.classList.toggle("more-start", entry.intersectionRatio < 1);
      if (entry.target === last) tablist.classList.toggle("more-end", entry.intersectionRatio < 1);
    }
  }, { root: tablist, threshold: 1, rootMargin: "1px" });
  io.observe(first);
  io.observe(last);
}

// ---- Native Dialog setup & fallback ----
function setupDialog(dlg, errId) {
  dlg.addEventListener("close", () => {
    dlg.returnValue = "";
    if (errId) setDialogError(errId, "");
  });
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dlg.addEventListener("pointerdown", (e) => { pressedOutside = outside(e); });
    dlg.addEventListener("pointerup", (e) => {
      if (pressedOutside && outside(e)) dlg.close();
    });
  }
}
const chipDialog = $("chip-dialog");
const carveDialog = $("carve-dialog");
const wifiDialog = $("wifi-dialog");
const bridgeDialog = $("bridge-dialog");
setupDialog(chipDialog, "chip-dlg-error");
setupDialog(carveDialog, "carve-dlg-error");
setupDialog(wifiDialog, "wifi-dlg-error");
setupDialog(bridgeDialog, "bridge-dlg-error");

// ---- Hex Viewer & OOB Layout Visualizer ----
const hexView = createHexView($("hex-container"), {
  onSelectByte: updateByteDecode,
});

function clearByteDecode() {
  for (const id of ["dec-off", "dec-page", "dec-blk", "dec-reg", "dec-u8", "dec-u16", "dec-u32", "dec-bin"]) {
    $(id).textContent = "—";
  }
}

function updateByteDecode(off, val) {
  const d = state.dump ? state.dump.data : null;
  if (!d || off < 0 || off >= d.length) {
    clearByteDecode();
    return;
  }
  state.selectedOffset = off;
  const g = activeGeom();
  $("dec-off").textContent = `${fmtHexOff(off)} (${off.toLocaleString()})`;
  if (g.pageSize > 0) {
    const pg = Math.floor(off / g.pageSize);
    const inPage = off % g.pageSize;
    $("dec-page").textContent = `${pg} (+0x${inPage.toString(16).toUpperCase()})`;
    $("dec-blk").textContent = g.pagesPerBlock > 0 ? String(Math.floor(pg / g.pagesPerBlock)) : "—";
    if (g.spareSize > 0) {
      const mainSize = g.pageSize - g.spareSize;
      if (inPage >= mainSize) {
        const spareOff = inPage - mainSize;
        const bbm = g.bbm || DEFAULT_BBM;
        const bbmPages = g.pagesPerBlock > 0 ? markerPages(bbm, g.pagesPerBlock) : [];
        const isBbm = bbmPages.includes(pg % (g.pagesPerBlock || 1)) &&
          spareOff >= bbm.offset && spareOff < bbm.offset + bbm.length;
        $("dec-reg").textContent = isBbm ? "BBM" : `Spare+${spareOff}`;
      } else {
        $("dec-reg").textContent = "Main";
      }
    } else {
      $("dec-reg").textContent = "Data";
    }
  } else {
    $("dec-page").textContent = "—";
    $("dec-blk").textContent = "—";
    $("dec-reg").textContent = "Raw";
  }

  $("dec-u8").textContent = `0x${val.toString(16).toUpperCase().padStart(2, "0")} (${val})`;
  if (off + 2 <= d.length) {
    const v = new DataView(d.buffer, d.byteOffset + off, 2);
    $("dec-u16").textContent = `${v.getUint16(0, true)} / ${v.getUint16(0, false)}`;
  } else {
    $("dec-u16").textContent = "—";
  }
  if (off + 4 <= d.length) {
    const v = new DataView(d.buffer, d.byteOffset + off, 4);
    $("dec-u32").textContent = `${v.getUint32(0, true)} / ${v.getUint32(0, false)}`;
  } else {
    $("dec-u32").textContent = "—";
  }
  $("dec-bin").textContent = val.toString(2).padStart(8, "0");
}

function renderOobLayoutMap() {
  const wrap = $("oob-map-wrap");
  const bar = $("oob-map");
  const detail = $("oob-map-detail");
  if (!wrap || !bar) return;
  const g = activeGeom();
  if (!g.pageSize || !g.spareSize || g.spareSize >= g.pageSize) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  bar.textContent = "";
  const mainSize = g.pageSize - g.spareSize;
  const bbm = g.bbm || DEFAULT_BBM;

  // Build visual segments across the page (main capped visually at 55% so spare stays clickable)
  const segs = [{ label: `Main 0..${mainSize - 1} (${mainSize} B)`, start: 0, len: mainSize, cls: "oob-seg-main", flex: 55 }];

  // Partition spare bytes into BBM / ECC / User OOB
  const spareKinds = new Array(g.spareSize).fill("free");
  for (const [o, l] of g.oobEcc || []) {
    for (let k = o; k < Math.min(g.spareSize, o + l); k++) spareKinds[k] = "ecc";
  }
  for (let k = bbm.offset; k < Math.min(g.spareSize, bbm.offset + bbm.length); k++) {
    spareKinds[k] = "bbm";
  }

  let runStart = 0;
  for (let i = 1; i <= g.spareSize; i++) {
    if (i < g.spareSize && spareKinds[i] === spareKinds[runStart]) continue;
    const kind = spareKinds[runStart];
    const len = i - runStart;
    const kindLabel = kind === "bbm" ? "BBM" : kind === "ecc" ? "ECC parity" : "OOB free";
    segs.push({
      label: `${kindLabel} spare+${runStart}..+${i - 1} (${len} B)`,
      start: mainSize + runStart,
      len,
      cls: kind === "bbm" ? "oob-seg-bbm" : kind === "ecc" ? "oob-seg-ecc" : "oob-seg-free",
      flex: Math.max(2, (45 * len) / g.spareSize),
    });
    runStart = i;
  }

  detail.textContent = `${mainSize} B main + ${g.spareSize} B spare (BBM @ +${bbm.offset})`;
  for (const seg of segs) {
    const btn = makeEl("button", `oob-seg ${seg.cls}`);
    btn.type = "button";
    btn.style.flex = `${seg.flex} 1 0`;
    btn.title = seg.label;
    btn.setAttribute("aria-label", `Jump to ${seg.label}`);
    btn.addEventListener("mouseenter", () => { detail.textContent = seg.label; });
    btn.addEventListener("click", () => {
      if (!state.dump) return;
      const curPage = Math.floor((state.selectedOffset || 0) / g.pageSize);
      const target = curPage * g.pageSize + seg.start;
      if (target < state.dump.data.length) hexView.jumpToOffset(target);
    });
    bar.appendChild(btn);
  }
}

function jumpToHexOffset(off) {
  if (!state.dump) {
    setStatus("Load or capture a dump before inspecting offsets.");
    return;
  }
  selectTab($("tab-hex"), false);
  hexView.jumpToOffset(off);
}

// ---- Connection, Capabilities & Busy-Lock UI ----
async function withHwBusy(fn) {
  state.hwBusy = true;
  updateConnectionUi();
  try {
    return await fn();
  } finally {
    state.hwBusy = false;
    updateConnectionUi();
  }
}

function updateConnectionUi() {
  const connected = serial.connected;
  const caps = serial.capabilities;
  const uart = serial.inUartBridge;
  const busy = state.hwBusy;
  const hasDump = Boolean(state.dump);
  const hasBad = hasDump && state.dump.badPages.length > 0;

  const pill = $("conn-pill");
  if (uart) {
    pill.textContent = "UART Bridge";
    pill.className = "pill pill-uart";
  } else if (connected && serial.transportKind === "bridge-tcp") {
    pill.textContent = serial.transportLabel;
    pill.className = "pill pill-wifi";
  } else if (connected) {
    pill.textContent = serial.transportLabel;
    pill.className = "pill pill-online";
  } else {
    pill.textContent = "Offline Workbench";
    pill.className = "pill pill-offline";
  }

  const binDis = !caps.binarySession || uart || busy;
  const menuDis = !caps.serialMenu || uart || busy;

  $("btn-connect").textContent = connected ? "Disconnect" : "Connect USB-Serial";
  $("btn-connect").disabled = (!("serial" in navigator) && !connected) || busy;
  $("btn-bridge").disabled = busy;
  $("btn-wifi-setup").disabled = menuDis;
  $("btn-log-refresh-menu").disabled = menuDis;
  $("btn-pin-diag").disabled = menuDis;
  $("btn-power-cycle").disabled = menuDis;
  $("btn-mute").disabled = menuDis;
  $("btn-refresh-tel").disabled = menuDis;
  $("btn-ident-refresh").disabled = binDis;
  $("btn-apply-cfg").disabled = binDis;
  $("btn-calibrate").disabled = menuDis;
  $("btn-dump").disabled = binDis;
  $("btn-range").disabled = binDis;
  $("btn-heal").disabled = binDis || !hasBad;
  $("btn-dlg-stage-arm").disabled = binDis || !dialogChipIsReady();
  if (chipForm) chipForm.setBoardReady(!binDis);
  $("btn-uart-enter").disabled = menuDis;
  $("btn-uart-exit").disabled = !connected || !uart;
  $("uart-input").disabled = !uart;
  $("uart-eol").disabled = !uart;
  $("btn-uart-send").disabled = !uart;
  $("btn-uart-ctrlc").disabled = !uart;

  $("btn-dl-bin").disabled = !hasDump;
  $("btn-dl-meta").disabled = !hasDump;
  $("btn-dl-bad").disabled = !hasBad;
  $("btn-run-triage").disabled = !hasDump;
  $("btn-custom-carve").disabled = !hasDump;
  $("btn-bm-add").disabled = !hasDump;
  $("btn-bm-export").disabled = state.bookmarks.length === 0;
  $("btn-extract-strings").disabled = !hasDump;
  $("btn-clear-work").disabled = busy;
}

function updateTelemetryUi(tel = {}, replace = false) {
  state.telemetry = replace ? { ...tel } : { ...state.telemetry, ...tel };
  const t = state.telemetry;

  if (!replace && (t.vtgtMv != null || t.vbatMv != null)) {
    state.railHistory.push({ vtgtMv: t.vtgtMv ?? null, vbatMv: t.vbatMv ?? null });
    if (state.railHistory.length > RAIL_HISTORY_MAX) state.railHistory.shift();
    drawRailHistory();
  }

  const vtgtEl = $("tel-vtgt");
  if (t.vtgtMv != null) {
    vtgtEl.textContent = `V_TGT ${t.vtgtMv} mV${t.railName ? ` (${t.railName})` : ""}`;
    vtgtEl.className = t.railName && /FAULT|OFF/i.test(t.railName)
      ? "tel-badge tel-bad"
      : "tel-badge tel-ok";
  } else {
    vtgtEl.textContent = "V_TGT —";
    vtgtEl.className = "tel-badge";
  }

  const vbatEl = $("tel-vbat");
  if (t.usbOnly) {
    vbatEl.textContent = "VBAT USB";
    vbatEl.className = "tel-badge";
  } else if (t.vbatMv != null) {
    vbatEl.textContent = `VBAT ${t.vbatPct}% (${t.vbatMv} mV)`;
    vbatEl.className = t.vbatPct <= 20 ? "tel-badge tel-warn" : "tel-badge";
  } else {
    vbatEl.textContent = "VBAT —";
    vbatEl.className = "tel-badge";
  }

  const rwEl = $("tel-rw");
  if (t.rwEnabled !== undefined) {
    rwEl.textContent = t.rwEnabled ? "RW unlocked" : "RO locked";
    rwEl.className = t.rwEnabled ? "tel-badge tel-warn" : "tel-badge tel-ok";
  } else {
    rwEl.textContent = "RO/RW —";
    rwEl.className = "tel-badge";
  }

  if (t.muted !== undefined) {
    $("btn-mute").textContent = t.muted ? "Unmute" : "Mute";
  }
}

function renderBusDiagnostics() {
  const grid = $("diag-i2c-grid");
  if (!grid) return;
  grid.textContent = "";
  const info = state.info;
  const tel = state.telemetry;
  const mask = info && info.i2cAckMask != null ? info.i2cAckMask : 0;

  for (let i = 0; i < 8; i++) {
    const addr = 0x50 + i;
    const ack = Boolean(info) && Boolean((mask >> i) & 1);
    const cell = makeEl("div", ack ? "i2c-cell ack" : "i2c-cell", `0x${addr.toString(16).toUpperCase()}`);
    cell.title = ack ? `Device ACK at 0x${addr.toString(16).toUpperCase()}` : "No ACK";
    grid.appendChild(cell);
  }

  if (!info) {
    $("diag-spi-sr").textContent = "—";
    $("diag-max-page").textContent = "—";
    $("diag-status-tag").textContent = "Idle";
    $("diag-status-tag").className = "tag";
    $("diag-sanity").textContent = "Connect a board to run live bus diagnostics.";
    return;
  }

  const sr = info.spiEeStatus != null ? info.spiEeStatus : 0xff;
  $("diag-spi-sr").textContent = `0x${sr.toString(16).toUpperCase().padStart(2, "0")}${sr === 0xff ? " (idle/empty)" : ""}`;
  $("diag-max-page").textContent = info.maxPageSize ? `${info.maxPageSize.toLocaleString()} B` : "—";

  const idFlatFF = info.id && info.id.every((b) => b === 0xff);
  const idFlat00 = info.id && info.id.every((b) => b === 0x00);
  const notes = [];
  let level = "tag-ok";
  let label = "Ready";

  if (idFlat00) {
    notes.push("SPI reads all 0x00 — MISO may be shorted low or target chip unpowered.");
    level = "tag-warn";
    label = "Check MISO";
  } else if (idFlatFF && mask === 0 && sr === 0xff) {
    notes.push("Clean empty bus (0xFF) — ready to attach a chip or clip.");
  } else if (idFlatFF && mask === 0 && sr === 0x00) {
    notes.push("SPI RDSR returned 0x00 with no chip ID — check MISO pull-up or flash latest firmware.");
    level = "tag-warn";
    label = "RDSR 0x00";
  } else if (mask !== 0) {
    notes.push(`I2C EEPROM answered (mask 0x${mask.toString(16).toUpperCase().padStart(2, "0")}). Pick the matching 24xx part.`);
  } else {
    notes.push(`Detected ${info.family} (${info.name || info.state}).`);
  }

  if (tel.railName && /FAULT|OFF/i.test(tel.railName)) {
    notes.push(`Carrier rail reports ${tel.vtgtMv ?? "?"} mV (${tel.railName}) — expected on a bare Super Mini with no Carrier v2.1 PCB.`);
  }

  $("diag-status-tag").textContent = label;
  $("diag-status-tag").className = `tag ${level}`;
  $("diag-sanity").textContent = notes.join(" ");
}

function renderPinDiagResults(diag) {
  const box = $("pin-diag-results");
  if (!box) return;
  box.textContent = "";
  if (!diag || !diag.pins.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  for (const p of diag.pins) {
    const isOk = p.state.startsWith("OK_");
    const isWarn = p.state === "EXT_PULLUP";
    const card = makeEl("div", `pin-diag-card ${isOk ? "st-ok" : isWarn ? "st-warn" : "st-fault"}`);
    const head = makeEl("div", "mono", `${p.name} (GPIO${p.gpio}) · ${p.state}`);
    const sub = makeEl("div", "hint", `PU=${p.pu} PD=${p.pd}${p.detail ? ` · ${p.detail}` : ""}`);
    card.appendChild(head);
    card.appendChild(sub);
    box.appendChild(card);
  }
}

function updateChipSummaryUi() {
  const info = state.info;
  // Connected: show what the board reports. Offline: show the profile picked for the dump.
  const prof = info ? state.deviceProfile : state.activeProfile;
  const g = info ? deviceGeom() : activeGeom();

  $("chip-name").textContent = (info ? info.name : prof && prof.name) || "—";
  $("chip-family").textContent = (info ? info.family : prof && prof.family) || "—";
  if (info) {
    $("chip-state").textContent = boardHasOldCopy() ? `${info.state} (changed since: arm it again)`
      : prof ? `${info.state} (catalog: ${prof.name})` : info.state;
    $("chip-id").textContent = `${fmtId(info.id)}${info.norId ? ` / ${fmtId(info.norId)}` : ""}`;
    $("chip-ver").textContent = `Session v${info.sessionVer} / schema v${info.schemaVer}`;
  } else if (prof) {
    $("chip-state").textContent = "Offline catalog profile";
    $("chip-id").textContent = prof.id ? fmtId(prof.id) : "No ID (EEPROM)";
    $("chip-ver").textContent = "Offline";
  } else {
    $("chip-state").textContent = "—";
    $("chip-id").textContent = "—";
    $("chip-ver").textContent = "—";
  }

  if (g.pageSize > 0) {
    $("chip-geom").textContent =
      `page ${g.pageSize} B, spare ${g.spareSize} B, ${g.pagesPerBlock} pg/blk, ${g.totalBlocks} blk`;
    const bbm = g.bbm || DEFAULT_BBM;
    $("chip-bbm").textContent =
      g.spareSize > 0
        ? `spare+${bbm.offset} (${bbm.length} B), good=0x${bbm.good.toString(16).toUpperCase()}, pages=${bbm.pages.join("/")}`
        : "none (linear array)";
  } else {
    $("chip-geom").textContent = "—";
    $("chip-bbm").textContent = "—";
  }

  $("btn-auto-match").disabled = !info || !state.catalog.length;
  $("btn-add-detected").hidden = !detectedChipCanBeAdded();
  updateHexGeomBar();
  renderOobLayoutMap();
  renderBusDiagnostics();
}

function updateHexGeomBar() {
  const g = activeGeom();
  if (g.pageSize > 0) {
    $("hex-geom-info").textContent =
      `Page ${g.pageSize} B (main ${g.pageSize - g.spareSize} + spare ${g.spareSize}) · ${g.pagesPerBlock} pg/blk · BBM spare+${(g.bbm || DEFAULT_BBM).offset}`;
  } else {
    $("hex-geom-info").textContent = "Geometry: unknown (load a profile or .meta.json for OOB/BBM shading)";
  }
  $("btn-strip-oob").disabled = !state.dump || !(g.pageSize > 0 && g.pagesPerBlock > 0 && g.spareSize < g.pageSize);
}

// ---- Pinout selector ----
const pinoutHost = $("pinout-host");
const segButtons = [...document.querySelectorAll(".seg-btn")];
renderPinoutDiagram(pinoutHost, "j2");
segButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    segButtons.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
    renderPinoutDiagram(pinoutHost, btn.dataset.pinout);
  });
});

// ---- Chip Database Catalog ----
async function loadCatalog() {
  try {
    const resp = await fetch("./chips_catalog.json");
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const json = await resp.json();
    state.official = json.chips || [];
    state.heldBack = json.held_back || [];
    state.nandTemplates = json.nand_templates || {};
    state.blobFields = json.blob_fields || {};
    chipForm = createChipForm({
      templates: state.nandTemplates,
      nameProblem: ownNameProblem,
      findHeldBack: heldBackById,
      readLayout: readLayoutFromChip,
      save: saveOwnChip,
    });
    loadMyChips();
    $("btn-add-chip").disabled = false;
    $("btn-chips-load").disabled = false;
    updateConnectionUi();
  } catch (err) {
    $("chipdb-count").textContent = `Catalog unavailable (${err.message}).`;
  }
}

function matchesChipSearch(chip, rawQuery) {
  if (!rawQuery) return true;
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (chip.name.toLowerCase().includes(q)) return true;
  if (chip.profile && chip.profile.toLowerCase().includes(q)) return true;
  if (chip.aliases && chip.aliases.some((a) => a.toLowerCase().includes(q))) return true;
  if (chip.id) {
    const hexSpaced = chip.id.map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const hexTight = hexSpaced.replace(/\s+/g, "");
    const qClean = q.replace(/0x/g, "").replace(/\s+/g, "");
    if (hexSpaced.includes(q.replace(/0x/g, "")) || hexTight.includes(qClean)) return true;
  }
  return false;
}

const fmtVcc = (mv) => (mv === null ? "not known" : `${(mv / 1000).toFixed(1)} V`);

// How well a chip is known, from strongest to weakest.
function evidenceText(chip) {
  if (chip.mine) return "My chip";
  if (chip.confirmed) return "Confirmed by a dump";
  const n = chip.listed_by.length;
  return n ? `Listed by ${n} project${n === 1 ? "" : "s"}` : "From its datasheet";
}

function evidenceDetail(chip) {
  if (chip.mine) return `Added by you in this browser${chip.datasheet ? ` from ${chip.datasheet}` : ""}`;
  if (chip.confirmed) return `${evidenceText(chip)}: ${chip.confirmed}`;
  const from = chip.listed_by.length ? `: ${chip.listed_by.join(", ")}` : "";
  return `${evidenceText(chip)}${from}; not confirmed by a real dump`;
}

function inspectCell(open) {
  const td = document.createElement("td");
  const btn = makeEl("button", "btn-sm", "Inspect");
  btn.type = "button";
  btn.addEventListener("click", open);
  td.appendChild(btn);
  return td;
}

function heldBackRow(chip) {
  const tr = document.createElement("tr");
  tr.appendChild(makeEl("td", "mono", chip.name));
  tr.appendChild(makeEl("td", null, "spi-nand"));
  tr.appendChild(makeEl("td", "mono", fmtId(chip.id)));
  for (let i = 0; i < 3; i++) tr.appendChild(makeEl("td", "mono", "—"));
  const status = document.createElement("td");
  status.appendChild(makeEl("span", "tag tag-warn", "Held back"));
  tr.appendChild(status);
  tr.appendChild(makeEl("td", null, chip.reason));
  tr.appendChild(inspectCell(() => openHeldBackDialog(chip)));
  return tr;
}

function renderCatalogTable() {
  const query = $("db-search").value;
  const fam = $("db-family").value;
  const resOnly = $("db-resident").checked;
  const tbody = $("db-tbody");
  tbody.textContent = "";

  const matches = state.catalog.filter((c) => {
    if (fam && c.family !== fam) return false;
    if (resOnly && !c.resident) return false;
    return matchesChipSearch(c, query);
  }).sort((a, b) => Boolean(b.mine) - Boolean(a.mine)); // your own chips first

  const held = resOnly || (fam && fam !== "spi-nand")
    ? [] : state.heldBack.filter((c) => matchesChipSearch(c, query));

  $("chipdb-count").textContent = (matches.length === state.catalog.length
    ? `${state.catalog.length} chips in catalog`
    : `${matches.length} of ${state.catalog.length} chips match`)
    + (held.length ? `, plus ${held.length} held back (known, but not usable yet)` : "");

  const shown = matches.slice(0, 200);
  const shownHeld = held.slice(0, 200 - shown.length);
  const frag = document.createDocumentFragment();
  for (const chip of shown) {
    const tr = document.createElement("tr");
    tr.appendChild(makeEl("td", "mono", chip.name));
    tr.appendChild(makeEl("td", null, chip.family));
    tr.appendChild(makeEl("td", "mono", chip.id ? fmtId(chip.id.slice(0, chip.id_flags & 1 ? 3 : 2)) : "—"));
    tr.appendChild(makeEl("td", "mono", fmtBytes(chip.size_bytes)));
    tr.appendChild(makeEl("td", "mono", `${chip.page_size} / ${chip.spare_size}`));
    tr.appendChild(makeEl("td", "mono", fmtVcc(chip.vcc_mv)));

    const stTd = document.createElement("td");
    if (chip.blocked) stTd.appendChild(makeEl("span", "tag tag-warn", "Not armable"));
    else stTd.appendChild(makeEl("span", chip.resident ? "tag tag-ok" : "tag", chip.resident ? "Resident" : "Pushable"));
    tr.appendChild(stTd);
    tr.appendChild(makeEl("td", null, evidenceText(chip)));
    tr.appendChild(inspectCell(() => openChipDialog(chip)));
    frag.appendChild(tr);
  }
  shownHeld.forEach((chip) => frag.appendChild(heldBackRow(chip)));

  const total = matches.length + held.length;
  const totalShown = shown.length + shownHeld.length;
  if (total > totalShown) {
    const tr = document.createElement("tr");
    const td = makeEl("td", "muted", `Showing first ${totalShown} of ${total} matches. Narrow your search to see more.`);
    td.colSpan = 9;
    tr.appendChild(td);
    frag.appendChild(tr);
  } else if (total === 0) {
    const tr = document.createElement("tr");
    const td = makeEl("td", "muted", "No matching chips in catalog.");
    td.colSpan = 9;
    tr.appendChild(td);
    frag.appendChild(tr);
  }
  tbody.appendChild(frag);
}

$("db-search").addEventListener("input", renderCatalogTable);
$("db-family").addEventListener("change", renderCatalogTable);
$("db-resident").addEventListener("change", renderCatalogTable);

// A low-voltage part also needs the person to confirm how it is wired.
function dialogChipIsReady() {
  const chip = state.dlgChip;
  return Boolean(chip) && !chip.blocked && (!chip.low_voltage || $("chip-dlg-volt-ok").checked);
}

$("chip-dlg-volt-ok").addEventListener("change", updateConnectionUi);

function offerSharing(entry) {
  const chip = entry && entry.mine && state.myChips.find((c) => c.name === entry.name);
  const wanted = Boolean(chip) && !state.official.some((c) => sameName(c.name, chip.name));
  const problem = wanted ? shareProblem(chip) : "";
  const link = $("btn-dlg-share");
  link.hidden = !wanted || Boolean(problem);
  if (link.hidden) link.removeAttribute("href");
  else link.href = shareUrl(chip);
  $("chip-dlg-share-note").hidden = !wanted;
  $("chip-dlg-share-note").textContent = problem
    || "Share opens a public GitHub issue with this chip filled in. Nothing is sent until you submit it there.";
}

// `chip` is null for a held-back part, which has nothing to apply or arm.
function showChipDialog(title, rows, chip, held = null) {
  state.dlgChip = chip;
  state.dlgHeld = held;
  setDialogError("chip-dlg-error", "");
  $("chip-dlg-title").textContent = title;
  const dl = $("chip-dlg-dl");
  dl.textContent = "";
  for (const [k, v] of rows) {
    dl.appendChild(makeEl("dt", null, k));
    dl.appendChild(makeEl("dd", "mono", v));
  }
  $("chip-dlg-actions").hidden = !chip;
  $("chip-dlg-volt").hidden = !(chip && chip.low_voltage);
  $("chip-dlg-volt-ok").checked = false;
  $("chip-dlg-blocked").textContent = (chip && chip.blocked) || "";
  $("chip-dlg-blocked").hidden = !(chip && chip.blocked);
  $("btn-dlg-edit").hidden = !(chip && chip.mine);
  $("btn-dlg-delete").hidden = !(chip && chip.mine);
  $("btn-dlg-delete").textContent = "Delete";
  offerSharing(chip);
  $("chip-dlg-held-actions").hidden = !(held && held.completable);
  updateConnectionUi();
  chipDialog.showModal();
}

function openHeldBackDialog(chip) {
  showChipDialog(chip.name, [
    ["Status", "Held back: it cannot be sent to the board"],
    ["Why", chip.reason],
    ["JEDEC ID", fmtId(chip.id)],
    ["Aliases", chip.aliases.length ? chip.aliases.join(", ") : "—"],
    ...Object.entries(chip.claims).map(([project, g]) => [
      `${project} says`,
      `page ${g.page_size} B, spare ${g.spare_size} B, ${g.pages_per_block} pg/blk, ${g.total_blocks} blocks, ${g.planes} plane(s)`,
    ]),
  ], null, chip);
}

function openChipDialog(chip) {
  showChipDialog(chip.name, [
    ["Family", chip.family],
    ["Vendor profile", chip.profile],
    ["Status", chip.blocked ? "Saved, but cannot be armed yet" : chip.resident ? "Resident in firmware" : "Host-pushable PRF blob"],
    ["Evidence", evidenceDetail(chip)],
    ["JEDEC ID", chip.id ? fmtId(chip.id) : "None (serial EEPROM)"],
    ["Aliases", chip.aliases && chip.aliases.length ? chip.aliases.join(", ") : "—"],
    ["Capacity", `${fmtBytes(chip.size_bytes)} (${chip.size_bytes.toLocaleString()} B)`],
    ["Geometry", `page ${chip.page_size} B, spare ${chip.spare_size} B, ${chip.pages_per_block} pg/blk, ${chip.total_blocks} blocks`],
    ["Planes / Read mode", `${chip.planes} plane(s) / ${chip.read_mode}`],
    ["ECC scheme", chip.raw_only ? "unknown, so raw dumps only (ECC off)" : chip.ecc_scheme],
    ["Supply (VCC)", chip.vcc_mv === null ? "not known" : `${chip.vcc_mv} mV`],
    ["BBM rule", chip.spare_size > 0 ? `spare+${chip.bbm.offset}, ${chip.bbm.length} B, good 0x${chip.bbm.good.toString(16).toUpperCase()}, pages: ${chip.bbm.pages.join(", ")}` : "n/a"],
    ["OOB free regions", chip.oob_free && chip.oob_free.length ? chip.oob_free.map(([o, l]) => `${o}+${l}`).join(", ") : "—"],
    ["OOB ECC regions", chip.oob_ecc && chip.oob_ecc.length ? chip.oob_ecc.map(([o, l]) => `${o}+${l}`).join(", ") : "—"],
  ], chip);
}

$("btn-dlg-use-offline").addEventListener("click", async () => {
  if (!state.dlgChip) return;
  try {
    state.activeProfile = state.dlgChip;
    state.explicitProfileOverride = true;
    const g = activeGeom();
    if (state.dump) {
      state.dump.geom = {
        pageSize: g.pageSize,
        spareSize: g.spareSize,
        pagesPerBlock: g.pagesPerBlock,
        totalBlocks: g.totalBlocks,
        bbm: g.bbm,
      };
    }
    hexView.setGeometry(g);
    updateChipSummaryUi();
    saveOpenWork();
    if (state.dump) await refreshAllViewsForDump();
    chipDialog.close();
    setStatus(`Applied ${state.dlgChip.name} geometry and BBM rules for offline inspection.`);
  } catch (err) {
    setDialogError("chip-dlg-error", err.message);
  }
});

function rememberArmed({ name, blob_hex }) {
  try {
    localStorage.setItem(ARMED_KEY, JSON.stringify({ name, blob_hex }));
    state.armed = null;
  } catch {
    state.armed = { name, blob_hex }; // lost on reload, and then the page asks to arm it again
  }
}

function lastArmed() {
  if (state.armed) return state.armed;
  try {
    return JSON.parse(localStorage.getItem(ARMED_KEY));
  } catch {
    return null;
  }
}

// The board keeps its own copy of an armed chip and reports only the name, so an
// edit made since then (here or in another tab) does not reach it.
function boardHasOldCopy() {
  const { info, deviceProfile: chip } = state;
  if (!info || info.state !== "pushed") return false;
  const armed = lastArmed();
  if (armed && armed.name === info.name) return !chip || chip.blob_hex !== armed.blob_hex;
  return Boolean(chip && chip.mine); // armed from somewhere else: the sizes may differ
}

async function armChip(chip) {
  await withHwBusy(async () => {
    setStatus(`Staging & arming ${chip.name} ('P' → 'A')...`);
    let echo;
    try {
      echo = await serial.stageAndArmProfile(fromHex(chip.blob_hex));
    } catch (err) {
      if (!/E_ID_MISMATCH/.test(err.message)) throw err;
      const { id, norId } = state.info;
      const read = fmtId((chip.family === "spi-nor" && norId) || id);
      throw new Error(`the board read ID ${read}, which is not the ID of ${chip.name}`);
    }
    rememberArmed(chip);
    adoptDevice(await serial.identify());
    updateChipSummaryUi();
    setStatus(`Armed ${echo.name} (${echo.pageSize} B page, ${echo.totalBlocks} blocks).`);
  });
}

$("btn-dlg-stage-arm").addEventListener("click", async () => {
  const chip = state.dlgChip;
  if (!chip || !serial.capabilities.binarySession) return;
  setDialogError("chip-dlg-error", "");
  try {
    await armChip(chip);
    chipDialog.close();
  } catch (err) {
    setDialogError("chip-dlg-error", `Stage/arm failed: ${err.message}`);
    setStatus(`Stage/arm failed: ${err.message}`);
  }
});

const heldBackById = (id) => state.heldBack.find((c) => c.id.every((byte, i) => byte === id[i]));

function findHeldBack(info) {
  if (info.state !== "unknown" && info.family !== "spi-nand") return undefined;
  return heldBackById(info.id);
}

function catalogMatches(info) {
  const matchChip = (c, fam, id) => {
    if (!c.id || c.family !== fam) return false;
    if (c.id[0] !== id[0] || c.id[1] !== id[1]) return false;
    if ((c.id_flags & 1) && c.id[2] !== id[2]) return false;
    return true;
  };
  if (info.state === "unknown") {
    const nandMatches = state.catalog.filter((c) => matchChip(c, "spi-nand", info.id));
    const norMatches = info.norId ? state.catalog.filter((c) => matchChip(c, "spi-nor", info.norId)) : [];
    return [...nandMatches, ...norMatches];
  }
  const id = info.family === "spi-nor" ? (info.norId || info.id) : info.id;
  return state.catalog.filter((c) => matchChip(c, info.family, id));
}

$("btn-auto-match").addEventListener("click", () => {
  if (!state.info || !state.catalog.length) return;
  const info = state.info;
  const matches = catalogMatches(info);
  if (matches.length === 1) {
    openChipDialog(matches[0]);
  } else if (matches.length > 1) {
    const sample = matches[0];
    const idStr = sample.id.slice(0, sample.id_flags & 1 ? 3 : 2).map((b) => b.toString(16).padStart(2, "0")).join(" ");
    $("db-family").value = sample.family;
    $("db-search").value = idStr;
    renderCatalogTable();
    setStatus(`${matches.length} catalog chips share ID ${idStr.toUpperCase()} — pick your exact part below.`);
  } else if (findHeldBack(info)) {
    const held = findHeldBack(info);
    $("db-family").value = "";
    $("db-resident").checked = false;
    $("db-search").value = held.name;
    renderCatalogTable();
    setStatus(`This looks like ${held.name}, which is held back: ${held.reason}.`);
  } else {
    const next = detectedChipCanBeAdded() ? ' Press "Add this chip" to enter it from its datasheet.' : "";
    setStatus(`No exact catalog match for NAND ${fmtId(info.id)} / NOR ${fmtId(info.norId)}.${next}`);
  }
});

// ---- My chips: added in this browser ----
const MY_CHIPS_KEY = "my-chips";
const ARMED_KEY = "armed-chip";
let chipForm = null; // created once the catalog is loaded

function readStoredChips() {
  try {
    const list = JSON.parse(localStorage.getItem(MY_CHIPS_KEY) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return []; // storage blocked, or not ours
  }
}

const sameName = (a, b) => a.toUpperCase() === b.toUpperCase();

function isUsableChip(chip) {
  try {
    return !checkChip(chip, state.nandTemplates).length;
  } catch {
    return false; // not even shaped like a chip
  }
}

function setMyChips(chips) {
  state.myChips = chips;
  const clash = (chip) => {
    const official = state.official.find((c) => sameName(c.name, chip.name));
    if (!official) return "";
    return isSameChip(chip, official)
      ? "This chip is in the catalog now. Use that entry; you can delete your copy."
      : "The catalog now has its own chip with this name. Edit yours and give it another name.";
  };
  state.catalog = [...state.official, ...chips.map(
    (chip) => catalogEntry(chip, state.nandTemplates, state.blobFields, clash(chip)),
  )];
  $("btn-chips-download").disabled = !chips.length;
  if (state.info) adoptDevice({ info: state.info });
  renderCatalogTable();
  updateChipSummaryUi();
}

function loadMyChips() {
  const stored = readStoredChips();
  const usable = stored.filter(isUsableChip);
  setMyChips(usable);
  if (usable.length < stored.length) {
    setStatus(`${stored.length - usable.length} of your saved chips could not be read and are not shown.`);
  }
}

// Returns a warning when the browser would not keep the chips, or "".
function storeMyChips(chips) {
  const unreadable = readStoredChips().filter((chip) => !isUsableChip(chip)); // not ours to delete
  let warning = "";
  askToKeepStorage();
  try {
    localStorage.setItem(MY_CHIPS_KEY, JSON.stringify([...unreadable, ...chips]));
  } catch {
    warning = " This browser would not store it, so it is gone when you close this page. Download your chips to keep them.";
  }
  setMyChips(chips);
  return warning;
}

// Another tab changed the list: follow it, so neither tab overwrites the other.
window.addEventListener("storage", (e) => {
  if (e.key === MY_CHIPS_KEY || e.key === null) loadMyChips();
});

function ownNameProblem(name, editing = "") {
  const official = state.official.find((c) => [c.name, ...c.aliases].some((n) => sameName(n, name)));
  if (official) return `The catalog already has this name (${official.name}). Choose another one.`;
  const mine = state.myChips.some((c) => sameName(c.name, name) && !sameName(c.name, editing));
  return mine ? "You already have a chip with this name." : "";
}

async function saveOwnChip(chip, { editing, arm }) {
  const at = editing ? state.myChips.findIndex((c) => sameName(c.name, editing)) : -1;
  const warning = storeMyChips(at < 0 ? [...state.myChips, chip] : state.myChips.with(at, chip));
  const old = boardHasOldCopy() ? " The board still has the old version: arm it again before you read." : "";
  setStatus(`Saved ${chip.name} as your own chip.${old}${warning}`);
  if (!arm) return "";
  const entry = state.catalog.find((c) => c.mine && c.name === chip.name);
  if (entry.low_voltage) {
    openChipDialog(entry); // asks how it is wired before it can be armed
    return "";
  }
  try {
    await armChip(entry);
    return "";
  } catch (err) {
    setStatus(`Saved ${chip.name}, but it is not armed: ${err.message}`);
    return `Saved, but not armed: ${err.message}.`;
  }
}

// An unknown SPI NAND chip that really answered. A plausible NOR ID means the NAND
// view of the same bytes is noise (same rule as dump.py).
function detectedChipCanBeAdded() {
  const { info } = state;
  if (!chipForm || !info || info.state !== "unknown") return false;
  const flat = info.id.every((b) => b === 0xff) || info.id.every((b) => b === 0);
  const nor = info.norId && info.norId[0] !== 0 && info.norId[0] !== 0xff;
  const held = heldBackById(info.id);
  return !flat && !nor && !catalogMatches(info).length && (!held || held.completable);
}

function heldBackStart(held) {
  const filled = Object.keys(held.agreed).length
    ? "Only the values that every project agrees on are filled in."
    : "The sizes are left empty, because the sources contradict each other.";
  return {
    chip: { name: held.name, id: held.id, ...held.agreed },
    note: `We held this chip back: ${held.reason}. ${filled} Check everything against the datasheet.`,
  };
}

async function readLayoutFromChip() {
  return withHwBusy(async () => {
    const { geom } = await serial.streamPages({ mode: "range", startPage: 0, count: 1 });
    return {
      main_size: geom.pageSize - geom.spareSize,
      spare_size: geom.spareSize,
      pages_per_block: geom.pagesPerBlock,
      total_blocks: geom.totalBlocks,
    };
  });
}

$("btn-add-chip").addEventListener("click", () => chipForm.open());

$("btn-add-detected").addEventListener("click", () => {
  const { info } = state;
  const held = heldBackById(info.id);
  // The firmware calls a chip MANUAL when it knows nothing about it. Any other name
  // comes from the chip's own ONFI page, and then the board has its layout too.
  const describesItself = info.name !== "MANUAL";
  const read = info.id.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
  const start = held ? heldBackStart(held) : {
    chip: { id: info.id.slice(0, 2), name: describesItself ? info.name : "" },
    note: `The board read ${read}. Add the third byte only if the datasheet lists it as part of the ID.`,
  };
  chipForm.open({ ...start, canReadLayout: describesItself });
});

$("btn-dlg-complete").addEventListener("click", () => {
  chipDialog.close();
  chipForm.open(heldBackStart(state.dlgHeld));
});

$("btn-dlg-edit").addEventListener("click", () => {
  const chip = state.myChips.find((c) => c.name === state.dlgChip.name);
  chipDialog.close();
  if (chip) chipForm.open({ chip, edit: true });
});

$("btn-dlg-delete").addEventListener("click", (e) => {
  if (e.target.textContent === "Delete") {
    e.target.textContent = "Click again to delete";
    return;
  }
  const { name } = state.dlgChip;
  chipDialog.close();
  const warning = storeMyChips(state.myChips.filter((c) => c.name !== name));
  setStatus(`Deleted ${name}.${warning && " This browser would not store the change."}`);
});

$("btn-chips-download").addEventListener("click", () => {
  downloadBlob("my-chips.yml", toYaml(state.myChips), "text/yaml");
  const incomplete = state.myChips.filter((c) => !c.datasheet || c.vcc_mv === null).map((c) => c.name);
  setStatus(incomplete.length
    ? `Downloaded my-chips.yml. The Studio can load it, but dump.py needs a datasheet link and a voltage first for: ${incomplete.join(", ")}.`
    : "Downloaded my-chips.yml.");
});

$("btn-chips-load").addEventListener("click", () => $("chips-file-input").click());
$("chips-file-input").addEventListener("change", async (e) => {
  const [file] = e.target.files;
  e.target.value = "";
  if (!file) return;
  try {
    const added = [];
    const skipped = [];
    for (const chip of parseYaml(await file.text())) {
      const have = state.myChips.find((c) => sameName(c.name, chip.name));
      if (have && JSON.stringify(have) === JSON.stringify(chip)) continue; // nothing new
      const [problem] = checkChip(chip, state.nandTemplates);
      const why = problem ? problem.message : ownNameProblem(chip.name);
      if (why) skipped.push(`${chip.name} (${why})`);
      else added.push(chip);
    }
    const warning = added.length ? storeMyChips([...state.myChips, ...added]) : "";
    setStatus(`Loaded ${added.length} chip${added.length === 1 ? "" : "s"} from ${file.name}.`
      + `${skipped.length ? ` Skipped: ${skipped.join("; ")}` : ""}${warning}`);
  } catch (err) {
    setStatus(`Nothing loaded from ${file.name}: ${err.message}`);
  }
});

// ---- Saved work: a reload brings back what was open ----
const openWork = { saving: false, again: false, quietly: true, off: false, timer: 0 };

const hasOpenWork = () =>
  Boolean(state.dump || state.repairSlots.length || state.uartText || state.activeProfile);

function showWorkNote(text, isProblem = false) {
  const note = $("work-note");
  if (isProblem) note.setAttribute("role", "alert");
  else note.removeAttribute("role");
  note.textContent = text;
  $("btn-clear-work").hidden = !hasOpenWork() && !isProblem;
}

// Asks the browser not to throw our data away when the disk gets full.
let askedToKeepStorage = false; // some browsers show the person a question
function askToKeepStorage() {
  if (askedToKeepStorage) return;
  askedToKeepStorage = true;
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}

// Call this after every change to the work. Saves run one after another, never side by side.
async function saveOpenWork({ quietly = false } = {}) {
  clearTimeout(openWork.timer);
  openWork.timer = 0;
  if (openWork.off) return;
  if (!quietly) {
    openWork.quietly = false;
    showWorkNote("Saving in this browser…");
  }
  openWork.again = true;
  if (openWork.saving) return;
  openWork.saving = true;
  askToKeepStorage();
  let note = "";
  let failed = false;
  while (openWork.again && !openWork.off) {
    openWork.again = false;
    failed = false;
    try {
      await saveWork(() => ({
        dump: state.dump,
        slots: state.repairSlots,
        bookmarks: state.bookmarks,
        profile: state.activeProfile && state.activeProfile.name,
        profilePicked: state.explicitProfileOverride,
        uartText: state.uartText,
      }));
      note = hasOpenWork() ? "Saved in this browser" : "";
    } catch (err) {
      failed = true;
      // An older dump coming back after a reload would be worse than none.
      await clearWork().catch(() => {});
      const why = err.name === "QuotaExceededError" ? "there is not enough space" : err.message;
      note = `Not saved in this browser (${why}). Download it before you close this page.`;
    }
  }
  openWork.saving = false;
  openWork.quietly = true;
  showWorkNote(note, failed);
}

async function restoreWork() {
  let saved;
  try {
    saved = await loadWork();
  } catch (err) {
    showWorkNote(`Your saved work could not be read (${err.message}).`, true);
    return;
  }
  if (!saved || hasOpenWork()) return; // what was opened in the meantime wins
  let shown;
  openWork.off = true; // showing it is not a change
  try {
    state.activeProfile = state.catalog.find((c) => c.name === saved.profile) || null;
    state.explicitProfileOverride = saved.profilePicked && Boolean(state.activeProfile);
    state.bookmarks = saved.bookmarks;
    state.repairSlots = saved.slots;
    state.uartText = saved.uartText;
    renderBookmarks();
    renderRepairSlots();
    showUartText();
    if (saved.dump) shown = setActiveDump(saved.dump, { keepBookmarks: true });
  } finally {
    openWork.off = false;
  }
  if (!hasOpenWork()) return;
  const when = new Date(saved.savedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  showWorkNote(`Restored, saved ${when}`);
  updateChipSummaryUi();
  await shown;
}

$("btn-clear-work").addEventListener("click", async (e) => {
  const button = e.currentTarget;
  if (!button.dataset.sure) {
    button.dataset.sure = "yes";
    button.textContent = serial.connected ? "Click again to clear and disconnect" : "Click again to clear";
    return;
  }
  openWork.off = true;
  try {
    await clearWork();
    forgetDraft();
    localStorage.removeItem(CHOICES_KEY);
    location.reload(); // the simplest way to be sure nothing is left on screen
  } catch (err) {
    openWork.off = false;
    setStatus(`Could not clear the saved work: ${err.message}`);
  }
});
$("btn-clear-work").addEventListener("blur", (e) => {
  delete e.currentTarget.dataset.sure;
  e.currentTarget.textContent = "Clear saved work";
});

window.addEventListener("beforeunload", (e) => {
  if (!openWork.off && (state.hwBusy || (openWork.saving && !openWork.quietly))) e.preventDefault();
});

// Small choices on screen. Only what is listed here is stored: never a WiFi name or
// password, the 1.8 V confirmation, or the dump settings, which come from the board.
const CHOICES_KEY = "on-screen";
const CHOICES = ["db-search", "db-family", "db-resident", "dump-copies", "range-start", "range-count",
  "hex-search-mode", "repair-strategy", "strings-filter", "strings-minlen", "uart-ts", "uart-scroll",
  "uart-eol", "bridge-tcp-host", "bridge-tcp-port"];

function saveChoices() {
  const fields = CHOICES.map((id) => [id, $(id).type === "checkbox" ? $(id).checked : $(id).value]);
  try {
    localStorage.setItem(CHOICES_KEY, JSON.stringify({ tab: activeTabId(), fields: Object.fromEntries(fields) }));
  } catch {
    // Not stored: the page starts with its defaults next time.
  }
}

function restoreChoices() {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(CHOICES_KEY));
  } catch {
    // Not ours, or storage is blocked.
  }
  if (!saved || !saved.fields) return;
  for (const id of CHOICES) {
    const value = saved.fields[id];
    if (typeof value === "boolean") $(id).checked = value;
    else if (typeof value === "string") $(id).value = value;
  }
  selectTab(tabs.find((t) => t.id === saved.tab) || tabs[0]);
}

document.addEventListener("input", (e) => {
  if (CHOICES.includes(e.target.id)) saveChoices();
});

// ---- Active Dump Management ----
async function setActiveDump(dumpObj, { keepBookmarks = false } = {}) {
  dumpObj.startPage = dumpObj.startPage || 0;
  dumpObj.badPages = dumpObj.badPages || [];
  dumpObj.badPageSet = new Set(dumpObj.badPages);
  dumpObj.healedPages = dumpObj.healedPages || [];
  dumpObj.healedPageSet = new Set(dumpObj.healedPages);
  state.dump = dumpObj;
  state.searchCursor = 0;
  state.selectedOffset = 0;
  state.stringsDirty = true;
  if (!keepBookmarks) {
    state.bookmarks = [];
    renderBookmarks();
  }
  $("active-file-badge").textContent = `${dumpObj.name} (${fmtBytes(dumpObj.data.length)})`;
  updateConnectionUi();
  await refreshAllViewsForDump();
}

function isIncomplete(dump) {
  return Boolean(dump.meta && dump.meta.truncated);
}

function badPagesText(dump) {
  const n = dump.badPages.length;
  if (n) {
    const list = `(${dump.badPages.slice(0, 12).join(", ")}${n > 12 ? "…" : ""})`;
    return `${n} ${dump.repair ? "unresolved after repair " : ""}${list}${isIncomplete(dump) ? " (incomplete dump)" : ""}`;
  }
  if (dump.crcVerified && isIncomplete(dump)) return "0 in the pages received (incomplete dump)";
  if (dump.crcVerified) return "0 (all pages CRC OK)";
  if (!dump.repair) return "0 (offline / no sidecar)";
  // Without a page size the unresolved bytes can't be tied to pages, so count bytes.
  return dump.repair.unresolvable && !(dump.geom && dump.geom.pageSize)
    ? `${dump.repair.unresolvable.toLocaleString()} unresolved byte(s) after repair`
    : "0 unresolved (merged by vote, not CRC-verified)";
}

async function refreshAllViewsForDump() {
  const dump = state.dump;
  if (!dump) return;
  saveOpenWork();
  const token = ++state.dumpLoadToken;
  const g = activeGeom();
  hexView.setData(dump.data, g);
  updateHexGeomBar();
  renderOobLayoutMap();
  drawHeatmap();

  let shaHex = "—";
  try {
    const digest = await crypto.subtle.digest("SHA-256", dump.data);
    shaHex = toHex(new Uint8Array(digest));
  } catch {
    shaHex = "(WebCrypto unavailable)";
  }
  if (token !== state.dumpLoadToken || state.dump !== dump) return;
  dump.sha256 = shaHex;

  const triage = computeTriage(dump.data, {
    pageSize: g.pageSize,
    pagesPerBlock: g.pagesPerBlock,
  });
  state.triage = triage;
  state.enrichedSigs = inspectPartitions(dump.data, triage.signatures, g);

  $("ver-size").textContent = `${dump.data.length.toLocaleString()} bytes (${fmtBytes(dump.data.length)})`;
  $("ver-sha").textContent = shaHex;
  $("ver-bad").textContent = badPagesText(dump);

  if (triage.planesCheck) {
    const pc = triage.planesCheck;
    const total = pc.clean + pc.inconclusive + pc.affected || 1;
    $("pg-clean").style.width = `${(100 * pc.clean) / total}%`;
    $("pg-inc").style.width = `${(100 * pc.inconclusive) / total}%`;
    $("pg-aff").style.width = `${(100 * pc.affected) / total}%`;
    $("ver-planes").textContent = pc.affected > 0
      ? `AFFECTED (${pc.affected} odd block(s) mirror previous block)`
      : `Clean (${pc.clean} clean, ${pc.inconclusive} erased)`;
    $("plane-detail").textContent = pc.affected > 0
      ? `First affected odd blocks: ${pc.firstAffected.join(", ")}. Re-dump with plane-select firmware.`
      : `Checked ${pc.clean + pc.inconclusive + pc.affected} odd block(s); no 2-plane aliasing detected.`;
  } else {
    $("pg-clean").style.width = "0%";
    $("pg-inc").style.width = "0%";
    $("pg-aff").style.width = "0%";
    $("ver-planes").textContent = "n/a (need geometry >= 2 blocks)";
    $("plane-detail").textContent = "Select a matching chip profile in Tab 1 or load a .meta.json sidecar.";
  }

  $("tri-size").textContent = fmtBytes(triage.size);
  $("tri-entropy").textContent = `${triage.overallEntropy.toFixed(3)} b/B`;
  $("tri-range").textContent = `${triage.minEntropy.toFixed(2)}..${triage.maxEntropy.toFixed(2)}`;
  $("tri-erased").textContent = `${triage.erasedPct.toFixed(2)}%`;
  $("tri-zero").textContent = `${triage.zeroPct.toFixed(2)}%`;
  $("tri-sig-count").textContent = String(triage.signatures.length);
  $("tri-sha").textContent = shaHex;
  $("btn-dl-triage").disabled = false;

  renderSignaturesTable(state.enrichedSigs);
  drawEntropyMap();
  if (activeTabId() === "tab-triage") {
    state.stringsDirty = false;
    renderStringsTable();
  } else {
    state.stringsDirty = true;
    $("strings-count").textContent = "Open Triage or click Extract to scan printable ASCII strings.";
    $("strings-tbody").textContent = "";
  }
}

function renderSignaturesTable(sigs) {
  const tbody = $("sigs-tbody");
  tbody.textContent = "";
  if (!sigs.length) {
    const tr = document.createElement("tr");
    const td = makeEl("td", "muted", "No embedded firmware signatures detected at aligned offsets.");
    td.colSpan = 4;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const s of sigs) {
    const tr = document.createElement("tr");
    tr.appendChild(makeEl("td", "mono", fmtHexOff(s.offset)));
    tr.appendChild(makeEl("td", "mono", s.name));
    tr.appendChild(makeEl("td", null, s.summary || s.description || ""));
    const act = document.createElement("td");
    const wrap = makeEl("div", "actions");
    const jumpBtn = makeEl("button", "btn-sm", "Hex");
    jumpBtn.type = "button";
    jumpBtn.addEventListener("click", () => jumpToHexOffset(s.offset));
    wrap.appendChild(jumpBtn);

    if (s.exactSize && s.exactSize > 0) {
      const fullBtn = makeEl("button", "btn-sm", `Carve full (${fmtBytes(s.exactSize)})`);
      fullBtn.type = "button";
      fullBtn.addEventListener("click", () => {
        if (!state.dump) return;
        const slice = carveMain(state.dump.data, s.offset, s.exactSize, activeGeom());
        const safe = s.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "part";
        const fname = `${safe}_0x${s.offset.toString(16)}.bin`;
        downloadBlob(fname, slice);
        setStatus(`Carved ${slice.length.toLocaleString()} B (${s.name}) -> ${fname}. ${carveNote(true)}`);
      });
      wrap.appendChild(fullBtn);
    }

    const carveBtn = makeEl("button", "btn-sm", "Carve…");
    carveBtn.type = "button";
    carveBtn.addEventListener("click", () => openCarveDialog(s.offset, s.name, s.exactSize, true));
    wrap.appendChild(carveBtn);
    act.appendChild(wrap);
    tr.appendChild(act);
    frag.appendChild(tr);
  }
  tbody.appendChild(frag);
}

function renderStringsTable() {
  const tbody = $("strings-tbody");
  const countEl = $("strings-count");
  if (!tbody || !countEl) return;
  tbody.textContent = "";
  if (!state.dump) {
    countEl.textContent = "Load a dump to scan printable ASCII strings.";
    return;
  }
  const minLen = Number($("strings-minlen").value) || 6;
  const filter = $("strings-filter").value || "";
  const { totalMatches, items } = extractStrings(state.dump.data, { minLen, maxResults: 250, filter });
  countEl.textContent = totalMatches > items.length
    ? `Showing first ${items.length} of ${totalMatches.toLocaleString()} strings (min len ${minLen}).`
    : `${totalMatches.toLocaleString()} string(s) found (min len ${minLen}).`;
  if (!items.length) {
    const tr = document.createElement("tr");
    const td = makeEl("td", "muted", "No matching strings found.");
    td.colSpan = 3;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const item of items) {
    const tr = document.createElement("tr");
    tr.appendChild(makeEl("td", "mono", fmtHexOff(item.offset)));
    tr.appendChild(makeEl("td", "mono break-all", item.text.length > 140 ? item.text.slice(0, 140) + "…" : item.text));
    const act = document.createElement("td");
    const btn = makeEl("button", "btn-sm", "Hex");
    btn.type = "button";
    btn.addEventListener("click", () => jumpToHexOffset(item.offset));
    act.appendChild(btn);
    tr.appendChild(act);
    frag.appendChild(tr);
  }
  tbody.appendChild(frag);
}

function renderBookmarks() {
  const list = $("bm-list");
  if (!list) return;
  list.textContent = "";
  for (let i = 0; i < state.bookmarks.length; i++) {
    const bm = state.bookmarks[i];
    const chip = makeEl("span", "bm-chip");
    const jump = makeEl("button", "mono", `${fmtHexOff(bm.offset)} ${bm.label}`);
    jump.type = "button";
    jump.addEventListener("click", () => jumpToHexOffset(bm.offset));
    const del = makeEl("button", "bm-del", "×");
    del.type = "button";
    del.setAttribute("aria-label", `Remove bookmark ${bm.label}`);
    del.addEventListener("click", () => {
      state.bookmarks.splice(i, 1);
      renderBookmarks();
      updateConnectionUi();
      saveOpenWork();
    });
    chip.appendChild(jump);
    chip.appendChild(del);
    list.appendChild(chip);
  }
  $("btn-bm-export").disabled = state.bookmarks.length === 0;
}

// ---- File Loading (Quick Load + Repair Dropzone) ----
function parseMetaGeom(meta) {
  if (!meta || !meta.geometry) return null;
  const g = meta.geometry;
  const pageSize = g.page_size || g.pageSize || 0;
  if (!pageSize) return null;
  return {
    pageSize,
    spareSize: g.spare_size || g.spareSize || 0,
    pagesPerBlock: g.pages_per_block || g.pagesPerBlock || 0,
    totalBlocks: g.total_blocks || g.totalBlocks || 0,
    totalPages: g.total_pages || g.totalPages || 0,
    bbm: DEFAULT_BBM,
  };
}

// Whether every page not listed as bad is known to have passed its CRC.
function sidecarsProveCrc(meta, badJson) {
  if (meta && meta.page_crc === false) return false;
  if (badJson) return true;
  // dump.py only writes .badpages.json when a page failed.
  return Boolean(meta && meta.page_crc === true && meta.bad_page_count === 0);
}

function metaStartPage(meta) {
  const start = meta ? meta.start_page ?? meta.startPage : null;
  return { startPage: Number(start ?? 0) || 0, startPageKnown: start != null };
}

async function parseUploadedBatch(fileList) {
  const files = [...fileList];
  const bins = files.filter((f) => !f.name.toLowerCase().endsWith(".json"));
  const jsons = files.filter((f) => f.name.toLowerCase().endsWith(".json"));
  const jsonMap = new Map();
  for (const jf of jsons) {
    try {
      jsonMap.set(jf.name.toLowerCase(), { origName: jf.name, obj: JSON.parse(await jf.text()) });
    } catch {
      setStatus(`Skipped malformed JSON file: ${jf.name}`);
    }
  }

  const findSidecar = (binName, suffix) => {
    const lower = binName.toLowerCase();
    const stem = lower.replace(/\.bin$/i, "");
    const exact = jsonMap.get(`${lower}${suffix}`) || jsonMap.get(`${stem}${suffix}`);
    return exact ? exact.obj : null;
  };

  const parsedBins = [];
  for (const bf of bins) {
    const buf = new Uint8Array(await bf.arrayBuffer());
    const meta = findSidecar(bf.name, ".meta.json");
    const badJson = findSidecar(bf.name, ".badpages.json");
    const geom = parseMetaGeom(meta);
    parsedBins.push({
      name: bf.name,
      data: buf,
      meta,
      geom,
      ...metaStartPage(meta),
      crcVerified: sidecarsProveCrc(meta, badJson),
      badPages: badJson && Array.isArray(badJson.bad_pages) ? badJson.bad_pages : [],
      healedPages: [],
    });
  }
  return { parsedBins, jsonMap };
}

async function loadFilesBatch(files) {
  if (!files || !files.length) return;
  try {
    const { parsedBins, jsonMap } = await parseUploadedBatch(files);
    if (parsedBins.length) {
      const primary = parsedBins[0];
      const profName = primary.meta && primary.meta.profile && primary.meta.profile.name;
      state.explicitProfileOverride = false;
      if (profName) {
        const hit = state.catalog.find((c) => c.name === profName);
        state.activeProfile = hit || null;
        if (hit && primary.geom) primary.geom.bbm = hit.bbm;
      } else {
        state.activeProfile = null;
      }
      await setActiveDump(primary);
      updateChipSummaryUi();
      // Only populate Repair Slots when loading a multi-dump batch (avoid pinning single dumps in RAM).
      if (parsedBins.length > 1) {
        for (const b of parsedBins) addRepairSlot(b);
      }
      setStatus(`Loaded ${primary.name} (${fmtBytes(primary.data.length)}, ${primary.badPages.length} bad CRC page(s)).`);
    } else if (state.dump && jsonMap.size) {
      for (const [lowerName, { obj }] of jsonMap) {
        if (lowerName.endsWith(".meta.json") && obj.geometry) {
          state.dump.meta = obj;
          const parsedGeom = parseMetaGeom(obj);
          if (parsedGeom) state.dump.geom = parsedGeom;
          if (metaStartPage(obj).startPageKnown) Object.assign(state.dump, metaStartPage(obj));
          state.dump.crcVerified = sidecarsProveCrc(obj, state.dump.crcVerified);
          const profName = obj.profile && obj.profile.name;
          if (profName) {
            const hit = state.catalog.find((c) => c.name === profName);
            state.activeProfile = hit || null;
            if (hit && state.dump.geom) state.dump.geom.bbm = hit.bbm;
          }
        } else if (lowerName.endsWith(".badpages.json") && Array.isArray(obj.bad_pages)) {
          state.dump.badPages = obj.bad_pages;
          state.dump.badPageSet = new Set(obj.bad_pages);
          state.dump.crcVerified = sidecarsProveCrc(state.dump.meta, obj);
        }
      }
      updateChipSummaryUi();
      updateConnectionUi();
      await refreshAllViewsForDump();
      setStatus("Applied sidecar metadata to active dump.");
    }
  } catch (err) {
    setStatus(`File load failed: ${err.message}`);
  }
}

$("btn-load-file").addEventListener("click", () => $("file-quick-input").click());
$("file-quick-input").addEventListener("change", async (e) => {
  const files = [...e.target.files]; // copy first: clearing the input empties its live FileList
  e.target.value = "";
  await loadFilesBatch(files);
});

$("btn-load-demo").addEventListener("click", async () => {
  try {
    const demo = generateDemoDump();
    demo.crcVerified = true;
    state.activeProfile = null;
    state.explicitProfileOverride = false;
    state.bookmarks = [
      { offset: 0, label: "uImage" },
      { offset: 16 * 2176, label: "SquashFS" },
      { offset: 64 * 2176, label: "UBI# (BBM)" },
    ];
    await setActiveDump(demo, { keepBookmarks: true });
    renderBookmarks();
    updateChipSummaryUi();
    setStatus(`Loaded synthetic demo dump (${fmtBytes(demo.data.length)}, 2 bad CRC pages, 4 signatures, 1 factory BBM).`);
  } catch (err) {
    setStatus(`Demo dump failed: ${err.message}`);
  }
});

// ---- Hardware Actions (USB WebSerial + Companion Bridge) ----
function ensureClockOption(hz) {
  const sel = $("cfg-clock");
  const val = String(hz);
  if (![...sel.options].some((o) => o.value === val)) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = fmtMhz(hz);
    sel.appendChild(opt);
  }
  sel.value = val;
}

function fillCfgForm(cfg) {
  ensureClockOption(cfg.clockHz);
  $("cfg-batch").value = String(cfg.batchPages);
  $("cfg-retries").value = String(cfg.maxRetries);
  $("cfg-quad").checked = cfg.quad;
  $("cfg-ecc").checked = cfg.eccOn;
  $("cfg-verify").checked = cfg.verify;
  updateCfgDirty();
}

// Records what the board says it is using, and shows it in the form.
function applyDeviceCfg(cfg) {
  state.cfg = cfg;
  fillCfgForm(cfg);
}

function cfgFromForm() {
  return {
    clockHz: Number($("cfg-clock").value),
    batchPages: Number($("cfg-batch").value),
    maxRetries: Number($("cfg-retries").value),
    quad: $("cfg-quad").checked,
    eccOn: $("cfg-ecc").checked,
    verify: $("cfg-verify").checked,
  };
}

function cfgIsDirty() {
  if (!state.cfg) return false;
  return Object.entries(cfgFromForm()).some(([key, value]) => state.cfg[key] !== value);
}

// Without a known ECC status rule, an ECC-on dump cannot tell good pages from bad ones.
function enforceRawOnly() {
  const rawOnly = Boolean(state.deviceProfile && state.deviceProfile.raw_only);
  $("cfg-ecc").disabled = rawOnly;
  if (rawOnly) $("cfg-ecc").checked = false;
  $("cfg-raw-only").hidden = !rawOnly;
}

function updateCfgDirty() {
  enforceRawOnly();
  $("cfg-dirty").hidden = !cfgIsDirty();
}

// A dump must run with the chip and settings on screen, even if Apply was not clicked.
async function prepareToRead() {
  if (boardHasOldCopy()) {
    throw new Error(`${state.info.name} was changed or deleted after it was armed, so the board still uses the old sizes. ` +
      "Open the chip in the catalog and arm it again");
  }
  if (!cfgIsDirty()) return;
  if (!$("cfg-form").reportValidity()) throw new Error("fix the highlighted setting first");
  setStatus("Applying your changed settings...");
  applyDeviceCfg(await serial.applyConfig(cfgFromForm()));
}

function adoptDevice({ info, cfg }) {
  const recognised = info.state !== "unknown" && info.state !== "ambiguous";
  state.info = info;
  state.deviceProfile = (recognised &&
    state.catalog.find((c) => c.name === info.name && c.family === info.family)) || null;
  if (cfg) applyDeviceCfg(cfg);
}

async function refreshDeviceInfoAndTelemetry() {
  adoptDevice(await serial.identify());
  if (serial.lastTelemetry && Object.keys(serial.lastTelemetry).length) {
    updateTelemetryUi(serial.lastTelemetry);
  }
  updateChipSummaryUi();
  if (serial.capabilities.serialMenu) {
    try {
      const { telemetry } = await serial.runMenuCommand(null, 4000);
      updateTelemetryUi(telemetry);
      renderBusDiagnostics();
    } catch {
      // Non-carrier boards or older firmware still work cleanly without menu telemetry.
    }
  }
}

$("btn-connect").addEventListener("click", async () => {
  if (serial.connected) {
    await serial.disconnect();
    resetHardwareState();
    setStatus("Disconnected from hardware link.");
    return;
  }
  try {
    await withHwBusy(async () => {
      setStatus("Opening USB-Serial port at 921600 baud...");
      await serial.connect(921600);
      updateConnectionUi();
      await refreshDeviceInfoAndTelemetry();
      setStatus(`Connected to ${(state.info && state.info.name) || "ESP32"} (session v${state.info.sessionVer}).`);
    });
  } catch (err) {
    await serial.disconnect();
    resetHardwareState();
    if (err && err.name === "NotFoundError") {
      setStatus("USB-Serial port selection cancelled.");
      return;
    }
    $("device-console-drawer").open = true;
    appendDeviceLog({ ts: new Date().toISOString().slice(11, 23), level: "error", text: err.message });
    setStatus(`Connection failed: ${err.message} (see Device console log below)`);
  }
});

// ---- Companion Bridge (Option 2: WiFi TCP + Bridge Serial) ----
function bridgeWsBase() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}`;
}

async function probeBridgeServer() {
  try {
    const resp = await fetch("./api/status", { cache: "no-store" });
    if (!resp.ok) return null;
    const json = await resp.json();
    if (json && json.ok && json.server === "openflash-studio-bridge") {
      state.bridgeInfo = json;
      return json;
    }
  } catch {
    // Plain static server (http.server / GitHub Pages)
  }
  state.bridgeInfo = null;
  return null;
}

async function refreshBridgePorts() {
  const sel = $("bridge-serial-port");
  sel.textContent = "";
  try {
    const resp = await fetch("./api/ports", { cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const json = await resp.json();
    if (!json.serial_available) {
      sel.appendChild(makeEl("option", null, "pyserial not installed (pip install pyserial)"));
      $("btn-bridge-serial").disabled = true;
      return;
    }
    if (!json.ports.length) {
      sel.appendChild(makeEl("option", null, "No serial ports detected"));
      $("btn-bridge-serial").disabled = true;
      return;
    }
    for (const p of json.ports) {
      const opt = makeEl("option", null, `${p.device} — ${p.description || "Serial port"}`);
      opt.value = p.device;
      sel.appendChild(opt);
    }
    $("btn-bridge-serial").disabled = false;
  } catch {
    sel.appendChild(makeEl("option", null, "Bridge server not running"));
    $("btn-bridge-serial").disabled = true;
  }
}

$("btn-bridge").addEventListener("click", async () => {
  setDialogError("bridge-dlg-error", "");
  const info = await probeBridgeServer();
  const statusEl = $("bridge-server-status");
  if (info) {
    statusEl.textContent = `Companion Bridge v${info.version} active at ${info.bind}. Connect over WiFi TCP or local serial.`;
    $("btn-bridge-tcp").disabled = false;
    await refreshBridgePorts();
  } else {
    statusEl.textContent = "Companion Bridge not detected. Start it with: python3 tools/studio_server.py (then open http://127.0.0.1:8765/).";
    $("btn-bridge-tcp").disabled = true;
    $("btn-bridge-serial").disabled = true;
  }
  bridgeDialog.showModal();
});

$("btn-bridge-refresh-ports").addEventListener("click", refreshBridgePorts);

$("bridge-tcp-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  setDialogError("bridge-dlg-error", "");
  const host = $("bridge-tcp-host").value.trim();
  const port = Number($("bridge-tcp-port").value);
  try {
    await withHwBusy(async () => {
      setStatus(`Connecting via Companion Bridge to WiFi TCP ${host}:${port}...`);
      await serial.connectBridgeTcp({ wsBase: bridgeWsBase(), host, port });
      await refreshDeviceInfoAndTelemetry();
      bridgeDialog.close();
      setStatus(`Connected over WiFi TCP to ${host}:${port} (${(state.info && state.info.name) || "ESP32"}).`);
    });
  } catch (err) {
    await serial.disconnect();
    resetHardwareState();
    setDialogError("bridge-dlg-error", err.message);
    setStatus(`WiFi TCP connect failed: ${err.message}`);
  }
});

$("bridge-serial-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  setDialogError("bridge-dlg-error", "");
  const port = $("bridge-serial-port").value;
  try {
    await withHwBusy(async () => {
      setStatus(`Opening Bridge Serial ${port}...`);
      await serial.connectBridgeSerial({ wsBase: bridgeWsBase(), port, baud: 921600 });
      await refreshDeviceInfoAndTelemetry();
      bridgeDialog.close();
      setStatus(`Connected via Bridge Serial ${port} (${(state.info && state.info.name) || "ESP32"}).`);
    });
  } catch (err) {
    await serial.disconnect();
    resetHardwareState();
    setDialogError("bridge-dlg-error", err.message);
    setStatus(`Bridge Serial connect failed: ${err.message}`);
  }
});

// ---- WiFi Setup Dialog ----
$("btn-wifi-setup").addEventListener("click", () => {
  setDialogError("wifi-dlg-error", "");
  wifiDialog.showModal();
});
$("wifi-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!serial.capabilities.serialMenu) return;
  setDialogError("wifi-dlg-error", "");
  const ssid = $("wifi-ssid").value;
  const pass = $("wifi-pass").value;
  const port = $("wifi-port").value;
  const clearSsid = $("wifi-clear-ssid").checked;
  const clearPassword = $("wifi-clear-pass").checked;
  try {
    await withHwBusy(async () => {
      setStatus("Saving WiFi settings to ESP32 NVS...");
      const res = await serial.configureWifi({ ssid, password: pass, port, clearSsid, clearPassword });
      if (res.telemetry) updateTelemetryUi(res.telemetry);
      wifiDialog.close();
      if (res.ip) {
        setStatus(`WiFi connected! IP: ${res.ip} (or esp-dumper.local).`);
      } else if (res.needsReset) {
        setStatus("WiFi settings saved to NVS — reset the ESP32 to apply the new SSID/port.");
      } else if (res.skipped) {
        setStatus("WiFi cleared — board is in USB-Serial-only mode.");
      } else {
        setStatus("WiFi settings saved, but connection did not succeed — check Device console log.");
      }
    });
  } catch (err) {
    $("device-console-drawer").open = true;
    setDialogError("wifi-dlg-error", err.message);
    setStatus(`WiFi setup failed: ${err.message}`);
  }
});

// ---- Pin Self-Test ('[D]') & Telemetry ----
$("btn-pin-diag").addEventListener("click", async () => {
  try {
    await withHwBusy(async () => {
      setStatus("Running weak-pull pin-continuity self-test ('[D]', CS# safe)...");
      const { pinDiag, telemetry } = await serial.runPinDiag();
      state.pinDiag = pinDiag;
      if (telemetry) updateTelemetryUi(telemetry);
      renderPinDiagResults(pinDiag);
      if (!pinDiag.pins.length) {
        setStatus("Pin self-test did not return pin rows — flash latest firmware with '[D]' support.");
      } else {
        setStatus(`Pin self-test ${pinDiag.pass ? "PASS" : "FAIL"} (${pinDiag.faults} fault, ${pinDiag.warnings} warn).`);
      }
    });
  } catch (err) {
    $("device-console-drawer").open = true;
    setStatus(`Pin self-test failed: ${err.message}`);
  }
});

$("btn-ident-refresh").addEventListener("click", async () => {
  try {
    await withHwBusy(async () => {
      setStatus("Querying device identity...");
      await refreshDeviceInfoAndTelemetry();
      setStatus(`Identified ${(state.info && state.info.name) || "device"}.`);
    });
  } catch (err) {
    setStatus(`Identify failed: ${err.message}`);
  }
});

$("btn-refresh-tel").addEventListener("click", async () => {
  try {
    await withHwBusy(async () => {
      setStatus("Refreshing Carrier telemetry...");
      const { telemetry } = await serial.runMenuCommand(null, 4000);
      updateTelemetryUi(telemetry);
      renderBusDiagnostics();
      setStatus("Telemetry updated.");
    });
  } catch (err) {
    setStatus(`Telemetry refresh failed: ${err.message}`);
  }
});

$("btn-power-cycle").addEventListener("click", async () => {
  try {
    await withHwBusy(async () => {
      setStatus("Power-cycling target rail (700 ms)...");
      const { telemetry } = await serial.runMenuCommand("V", 6000);
      updateTelemetryUi(telemetry);
      renderBusDiagnostics();
      setStatus(`Power-cycle complete${telemetry.vtgtMv != null ? `: V_TGT ${telemetry.vtgtMv} mV (${telemetry.railName})` : "."}`);
    });
  } catch (err) {
    setStatus(`Power-cycle failed: ${err.message}`);
  }
});

$("btn-mute").addEventListener("click", async () => {
  try {
    await withHwBusy(async () => {
      const { telemetry } = await serial.runMenuCommand("Q", 4000);
      updateTelemetryUi(telemetry);
      setStatus(
        telemetry.muted === undefined
          ? "Buzzer toggle not reported (Carrier v2.1 feature)."
          : `Carrier buzzer: ${telemetry.muted ? "muted" : "on"}.`,
      );
    });
  } catch (err) {
    setStatus(`Buzzer toggle failed: ${err.message}`);
  }
});

$("btn-log-refresh-menu").addEventListener("click", async () => {
  try {
    await withHwBusy(async () => {
      const { telemetry } = await serial.runMenuCommand(null, 4000);
      updateTelemetryUi(telemetry);
      renderBusDiagnostics();
      setStatus("Menu telemetry refreshed.");
    });
  } catch (err) {
    setStatus(`Menu refresh failed: ${err.message}`);
  }
});
$("btn-log-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(deviceLogLines.join("\n"));
    setStatus("Copied device activity log to clipboard.");
  } catch {
    setStatus("Clipboard copy blocked by browser permissions.");
  }
});
$("btn-log-clear").addEventListener("click", () => {
  deviceLogLines.length = 0;
  $("device-log-code").textContent = "";
  $("device-log-badge").textContent = "0";
});

// ---- Dump Presets & Runtime Config ----
const DUMP_PRESETS = {
  safe: { clockHz: 1_000_000, batchPages: 4, maxRetries: 5, quad: false, eccOn: false, verify: true },
  fast: { clockHz: 10_000_000, batchPages: 16, maxRetries: 3, quad: false, eccOn: false, verify: true },
  ecc:  { clockHz: 10_000_000, batchPages: 16, maxRetries: 3, quad: false, eccOn: true,  verify: true },
  quad: { clockHz: 20_000_000, batchPages: 16, maxRetries: 3, quad: true,  eccOn: false, verify: true },
};

document.querySelectorAll(".preset-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const p = DUMP_PRESETS[btn.dataset.preset];
    if (!p) return;
    fillCfgForm(p);
    setStatus(`Preset loaded (${btn.textContent}). Your next dump will use it, or click Apply config to send it now.`);
  });
});

$("cfg-form").addEventListener("input", updateCfgDirty);
$("cfg-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await withHwBusy(async () => {
      const cfg = await serial.applyConfig(cfgFromForm());
      applyDeviceCfg(cfg);
      setStatus(`Config applied: ${fmtMhz(cfg.clockHz)}, ${cfg.quad ? "quad" : "single"}, ECC ${cfg.eccOn ? "on" : "off"}.`);
    });
  } catch (err) {
    setStatus(`Config error: ${err.message}`);
  }
});

$("btn-calibrate").addEventListener("click", async () => {
  try {
    await withHwBusy(async () => {
      setStatus("Running auto-clock calibration ladder (1..40 MHz)...");
      const { telemetry } = await serial.runMenuCommand("K", 15000);
      const box = $("cal-results");
      box.textContent = "";
      if (telemetry.calSteps && telemetry.calSteps.length) {
        box.hidden = false;
        for (const s of telemetry.calSteps) {
          box.appendChild(makeEl("span", `cal-chip ${s.pass ? "cal-pass" : "cal-fail"}`, `${s.mhz} MHz ${s.pass ? "PASS" : "FAIL"}`));
        }
      } else {
        box.hidden = true;
      }
      if (telemetry.calBestHz) {
        ensureClockOption(telemetry.calBestHz);
        if (state.cfg) state.cfg.clockHz = telemetry.calBestHz;
        updateCfgDirty();
        setStatus(`Auto-calibration selected ${fmtMhz(telemetry.calBestHz)}.`);
      } else {
        setStatus("Calibration finished (check wiring if no step passed).");
      }
    });
  } catch (err) {
    setStatus(`Calibration failed: ${err.message}`);
  }
});

async function runCapture(mode) {
  const copies = mode === "full" ? Number($("dump-copies").value) : 1;
  const startRaw = Number($("range-start").value);
  const countRaw = Number($("range-count").value);
  if (mode === "range" && (!Number.isInteger(startRaw) || startRaw < 0 || !Number.isInteger(countRaw) || countRaw < 1)) {
    throw new Error("Enter a non-negative start page and a positive page count.");
  }
  const startPage = mode === "range" ? startRaw : 0;
  const count = mode === "range" ? countRaw : 0;
  const prog = $("dump-progress");
  state.speedSamples = [];
  drawSpeedGraph();

  if (copies > 1) {
    state.repairSlots = [];
    invalidateRepairResult();
    renderRepairSlots();
  }

  await prepareToRead();
  const chipProfile = state.deviceProfile;
  const chipName = (state.info && state.info.name) || null;

  const toDump = (res, name, truncated) => {
    const framed = Boolean(res.geom.flags & FLAG_PAGECRC);
    return {
      name,
      data: res.data,
      geom: {
        pageSize: res.geom.pageSize,
        spareSize: res.geom.spareSize,
        pagesPerBlock: res.geom.pagesPerBlock,
        totalBlocks: mode === "range" ? Math.ceil(res.geom.totalPages / Math.max(1, res.geom.pagesPerBlock)) : res.geom.totalBlocks,
        totalPages: res.geom.totalPages,
        bbm: chipProfile ? chipProfile.bbm : DEFAULT_BBM,
      },
      startPage,
      startPageKnown: true,
      captured: true,
      crcVerified: framed,
      badPages: res.badPages,
      healedPages: [],
      meta: {
        geometry: res.geom,
        ecc_on: Boolean(res.geom.flags & 0x01),
        quad: Boolean(res.geom.flags & 0x02),
        verify: Boolean(res.geom.flags & 0x04),
        truncated,
        profile: chipName ? { name: chipName } : undefined,
      },
    };
  };
  const show = async (dump) => {
    state.explicitProfileOverride = false;
    state.activeProfile = chipProfile;
    await setActiveDump(dump);
    updateChipSummaryUi();
  };

  let lastRes = null;
  try {
    for (let c = 0; c < copies; c++) {
      const label = mode === "range" ? `Range peek (${count} pages from #${startPage})` : `Full dump ${c + 1}/${copies}`;
      setStatus(`Streaming ${label}...`);
      const res = await serial.streamPages({
        mode,
        startPage,
        count,
        onHeader: (_geom, total) => {
          prog.max = total || 1;
          prog.value = 0;
        },
        onProgress: ({ done, total, mbps }) => {
          prog.value = done;
          $("dump-progress-text").textContent = `${done} / ${total} pages`;
          $("dump-speed-text").textContent = `${mbps.toFixed(2)} MB/s`;
          state.speedSamples.push(mbps);
          if (state.speedSamples.length > 160) state.speedSamples.shift();
          drawSpeedGraph();
        },
      });
      lastRes = toDump(res, mode === "range" ? `range_${startPage}_${count}.bin` : `dump_pass${c + 1}.bin`, false);
      if (copies > 1) addRepairSlot(lastRes);
    }
  } catch (err) {
    throw new Error(`${err.message}. ${await keepWhatArrived(err.partial)}`);
  }
  await show(lastRes);
  setStatus(`Capture complete: ${lastRes.name} (${lastRes.badPages.length} bad CRC page(s)).`);

  // The link broke. Keep the most complete data we have, and say what it is.
  async function keepWhatArrived(partial) {
    if (lastRes) {
      await show(lastRes);
      return `Kept the last complete pass, ${lastRes.name}.`;
    }
    if (!partial) return "No pages arrived.";
    const sameChip = String(metaChipId(state.dump && state.dump.meta)) === String([partial.geom.mfrId, partial.geom.devId]);
    if (state.dump && state.dump.captured && sameChip && state.dump.data.length >= partial.data.length) {
      return `Your earlier capture ${state.dump.name} is still loaded.`;
    }
    const name = mode === "range" ? `range_${startPage}_${count}.partial.bin` : "dump.partial.bin";
    await show(toDump(partial, name, true));
    const total = partial.geom.totalPages;
    return `The dump is incomplete: kept ${partial.pagesReceived} of ${total} pages. ` +
      `Pages ${startPage + partial.pagesReceived} to ${startPage + total - 1} are missing.`;
  }
}

$("btn-dump").addEventListener("click", async () => {
  try {
    await withHwBusy(() => runCapture("full"));
  } catch (err) {
    setStatus(`Dump failed: ${err.message}`);
  }
});

$("btn-range").addEventListener("click", async () => {
  try {
    await withHwBusy(() => runCapture("range"));
  } catch (err) {
    setStatus(`Range peek failed: ${err.message}`);
  }
});

function metaChipId(meta) {
  const g = (meta && meta.geometry) || {};
  const id = [g.mfr_id ?? g.mfrId, g.dev_id ?? g.devId];
  return id.every(Number.isInteger) && id.some((b) => b !== 0) ? id : null;
}

$("btn-heal").addEventListener("click", async () => {
  if (!state.dump || !state.dump.badPages.length) return;
  const dump = state.dump;
  const g = activeGeom();
  if (!g.pageSize) {
    setStatus("Cannot heal: unknown page size. Assign a chip profile or load .meta.json first.");
    return;
  }
  // A range dump that doesn't say where it starts can't be healed: page 3 of the
  // file could be any page of the chip, and a wrong page would still pass its CRC.
  const askedPages = (dump.geom && dump.geom.totalPages) || Math.floor(dump.data.length / g.pageSize);
  if (!dump.startPageKnown && askedPages < g.pagesPerBlock * g.totalBlocks) {
    setStatus("Cannot heal: this is only part of a chip, and its .meta.json does not say which page it starts at. " +
      'Add "start_page" to the .meta.json (the --start-page value used for the dump) and load it again.');
    return;
  }
  // The board reports the chip model only, so pages of another device would fit just as well.
  if (dump.restored && state.sameChipConfirmed !== dump) {
    state.sameChipConfirmed = dump;
    setStatus("This dump is from an earlier visit. Is the very same chip connected? Pages of another chip " +
      "would spoil it. If it is the same one, click Heal again.");
    return;
  }
  const basePage = dump.startPage || 0;
  const relPending = [...new Set(dump.badPages)].sort((a, b) => a - b);
  const chipIndices = relPending.map((rel) => basePage + rel);
  const recoveredRel = new Set();

  try {
    await withHwBusy(async () => {
      await prepareToRead();
      setStatus(`Healing ${relPending.length} bad page(s) via batched 'X' (max ${REREAD_MAX}/batch)...`);
      await serial.streamPages({
        mode: "reread",
        pageIndices: chipIndices,
        onHeader: (hdrGeom) => {
          if (hdrGeom.pageSize !== g.pageSize) {
            throw new Error(`Page size mismatch: device=${hdrGeom.pageSize} B vs loaded dump=${g.pageSize} B`);
          }
          const dumpId = metaChipId(dump.meta);
          if (dumpId && (dumpId[0] !== hdrGeom.mfrId || dumpId[1] !== hdrGeom.devId)) {
            throw new Error(`this dump is from a different chip (${fmtId(dumpId)}) than the one connected (${fmtId([hdrGeom.mfrId, hdrGeom.devId])})`);
          }
        },
        onPage: (chipPageIdx, pageBytes, ok) => {
          const relIdx = chipPageIdx - basePage;
          const byteOff = relIdx * g.pageSize;
          if (!ok || relIdx < 0 || byteOff + pageBytes.length > dump.data.length) return;
          dump.data.set(pageBytes, byteOff);
          dump.savedId = null; // the saved bytes are out of date
          recoveredRel.add(relIdx);
          if (!dump.healedPageSet.has(relIdx)) {
            dump.healedPageSet.add(relIdx);
            dump.healedPages.push(relIdx);
          }
        },
        onProgress: ({ done, total, mbps }) => {
          $("dump-progress").max = total || 1;
          $("dump-progress").value = done;
          $("dump-progress-text").textContent = `${done} / ${total} healed`;
          $("dump-speed-text").textContent = `${mbps.toFixed(2)} MB/s`;
        },
      });
    });
    const stillBad = relPending.filter((p) => !recoveredRel.has(p));
    setStatus(`Heal complete: ${recoveredRel.size}/${relPending.length} recovered (${stillBad.length} still bad).`);
  } catch (err) {
    setStatus(`Heal interrupted: ${err.message} (${recoveredRel.size} page(s) saved).`);
  } finally {
    if (recoveredRel.size > 0) {
      dump.badPages = dump.badPages.filter((p) => !recoveredRel.has(p));
      dump.badPageSet = new Set(dump.badPages);
      await refreshAllViewsForDump();
    }
    updateConnectionUi();
  }
});

$("btn-dl-bin").addEventListener("click", () => {
  if (state.dump) downloadBlob(state.dump.name || "flash_dump.bin", state.dump.data);
});
$("btn-dl-meta").addEventListener("click", () => {
  if (!state.dump) return;
  const g = activeGeom();
  const prev = state.dump.meta || {};
  const payload = {
    ...prev,
    geometry: {
      ...(prev.geometry || {}),
      page_size: g.pageSize,
      spare_size: g.spareSize,
      pages_per_block: g.pagesPerBlock,
      total_blocks: g.totalBlocks,
      total_pages: g.pageSize ? Math.floor(state.dump.data.length / g.pageSize) : 0,
    },
    profile: state.activeProfile ? { name: state.activeProfile.name } : prev.profile,
    // Left out when unknown: a made-up 0 would let Heal fetch the wrong pages later.
    start_page: state.dump.startPageKnown ? state.dump.startPage : undefined,
    page_crc: Boolean(state.dump.crcVerified),
    bad_page_count: state.dump.badPages.length,
    sha256: state.dump.sha256,
  };
  downloadBlob(`${state.dump.name}.meta.json`, JSON.stringify(payload, null, 2), "application/json");
});
$("btn-dl-bad").addEventListener("click", () => {
  if (!state.dump) return;
  downloadBlob(`${state.dump.name}.badpages.json`, JSON.stringify({ bad_pages: state.dump.badPages }, null, 2), "application/json");
});

// ---- Canvases: Speed Graph, Rail History, Page Heatmap, Shannon Entropy Map ----
function drawSpeedGraph() {
  const { ctx, w, h } = prepareCanvas($("speed-canvas"), 520, 68);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = cssVar("--elev", "#1c2430");
  ctx.fillRect(0, 0, w, h);
  if (!state.speedSamples.length) return;

  const maxVal = Math.max(0.5, ...state.speedSamples) * 1.15;
  const col = cssVar("--accent", "#4db4f0");
  ctx.strokeStyle = col;
  ctx.fillStyle = col;
  ctx.lineWidth = 2;
  if (state.speedSamples.length === 1) {
    const y = h - 6 - (state.speedSamples[0] / maxVal) * (h - 14);
    ctx.beginPath();
    ctx.arc(w / 2, y, 3.5, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  state.speedSamples.forEach((v, i) => {
    const x = (i / (state.speedSamples.length - 1)) * (w - 8) + 4;
    const y = h - 6 - (v / maxVal) * (h - 14);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

function drawRailHistory() {
  const canvas = $("rail-canvas");
  if (!canvas) return;
  const { ctx, w, h } = prepareCanvas(canvas, 520, 48);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = cssVar("--elev", "#1c2430");
  ctx.fillRect(0, 0, w, h);
  const hist = state.railHistory;
  if (!hist.length) return;

  const maxMv = 4500;
  const plotSeries = (key, color) => {
    const pts = hist.map((s, i) => ({ i, v: s[key] })).filter((p) => p.v != null);
    if (!pts.length) return;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.75;
    if (pts.length === 1) {
      const y = h - 4 - (Math.min(maxMv, pts[0].v) / maxMv) * (h - 8);
      ctx.beginPath();
      ctx.arc(w / 2, y, 3, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    ctx.beginPath();
    pts.forEach((p, idx) => {
      const x = (p.i / Math.max(1, hist.length - 1)) * (w - 8) + 4;
      const y = h - 4 - (Math.min(maxMv, p.v) / maxMv) * (h - 8);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  };
  plotSeries("vtgtMv", cssVar("--ok", "#3ad178"));
  plotSeries("vbatMv", cssVar("--warn", "#f0b048"));
  const last = hist[hist.length - 1];
  $("rail-history-label").textContent =
    `Carrier rail history (${hist.length} samples) · latest V_TGT ${last.vtgtMv ?? "—"} mV · VBAT ${last.vbatMv ?? "USB"} mV`;
}

function drawHeatmap() {
  const { ctx, w, h } = prepareCanvas($("heatmap-canvas"), 960, 192);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = cssVar("--elev", "#1c2430");
  ctx.fillRect(0, 0, w, h);

  const dump = state.dump;
  const g = activeGeom();
  if (!dump || !g.pageSize) {
    state.heatmapGrid = null;
    $("heatmap-caption").textContent = dump
      ? "Assign a chip profile or load .meta.json to map pages."
      : "Load a dump or start a capture to populate the page map. Click any cell to inspect that page in the Hex & OOB Inspector.";
    $("badpages-preview").textContent = "";
    return;
  }

  const totalPages = Math.max(1, Math.floor(dump.data.length / g.pageSize));
  const cols = Math.min(totalPages, Math.max(16, Math.round(Math.sqrt(totalPages * (w / h)))));
  const rows = Math.ceil(totalPages / cols);
  const cw = w / cols;
  const ch = h / rows;
  state.heatmapGrid = { totalPages, cols, rows, cw, ch, w, h, pageSize: g.pageSize, pagesPerBlock: g.pagesPerBlock };

  const badSet = dump.badPageSet || new Set(dump.badPages || []);
  const healedSet = dump.healedPageSet || new Set(dump.healedPages || []);
  const baseColor = dump.crcVerified ? cssVar("--ok", "#3ad178") : cssVar("--border", "#283342");
  const cWarn = cssVar("--warn", "#f0b048");
  const cBad = cssVar("--bad", "#f26c6c");

  ctx.fillStyle = baseColor;
  ctx.fillRect(0, 0, w, h);

  const pad = Math.min(1, cw > 4 ? 0.5 : 0);
  if (totalPages < cols * rows) {
    ctx.fillStyle = cssVar("--elev", "#1c2430");
    const lastRow = rows - 1;
    const rem = totalPages - lastRow * cols;
    ctx.fillRect(rem * cw, lastRow * ch, w - rem * cw, ch + 1);
  }
  ctx.fillStyle = cWarn;
  for (const p of healedSet) {
    if (p >= totalPages) continue;
    ctx.fillRect((p % cols) * cw + pad, Math.floor(p / cols) * ch + pad, Math.max(2, cw - pad * 2), Math.max(2, ch - pad * 2));
  }
  ctx.fillStyle = cBad;
  for (const p of badSet) {
    if (p >= totalPages) continue;
    ctx.fillRect((p % cols) * cw + pad, Math.floor(p / cols) * ch + pad, Math.max(3, cw - pad * 2), Math.max(3, ch - pad * 2));
  }

  $("heatmap-caption").textContent =
    `${totalPages.toLocaleString()} pages (${dump.crcVerified ? "CRC-verified" : dump.repair ? "repaired, not CRC-verified" : "unverified offline"}${isIncomplete(dump) ? ", incomplete dump" : ""}) · ${healedSet.size} healed · ${badSet.size} ${dump.repair ? "unresolved" : "CRC bad"}. Click any cell to inspect in Hex.`;
  $("badpages-preview").textContent = badSet.size
    ? `Bad pages: ${[...badSet].sort((a, b) => a - b).slice(0, 24).join(", ")}${badSet.size > 24 ? "…" : ""}`
    : "";
}

$("heatmap-canvas").addEventListener("mousemove", (e) => {
  const grid = state.heatmapGrid;
  const tip = $("heatmap-tooltip");
  if (!grid || !state.dump) { tip.hidden = true; return; }
  const r = e.currentTarget.getBoundingClientRect();
  if (!r.width || !r.height) { tip.hidden = true; return; }
  const x = (e.clientX - r.left) * (grid.w / r.width);
  const y = (e.clientY - r.top) * (grid.h / r.height);
  const col = Math.floor(x / grid.cw);
  const row = Math.floor(y / grid.ch);
  const p = row * grid.cols + col;
  if (p < 0 || p >= grid.totalPages) { tip.hidden = true; return; }
  const blkText = grid.pagesPerBlock > 0 ? `Block ${Math.floor(p / grid.pagesPerBlock)}` : "Linear";
  const status = state.dump.badPageSet.has(p) ? (state.dump.repair ? "UNRESOLVED" : "CRC BAD")
    : state.dump.healedPageSet.has(p) ? "HEALED"
    : state.dump.crcVerified ? "CRC OK" : "OFFLINE";
  tip.textContent = `Page ${p + (state.dump.startPage || 0)} · ${blkText} · ${fmtHexOff(p * grid.pageSize)} · ${status}`;
  tip.hidden = false;
});
$("heatmap-canvas").addEventListener("mouseleave", () => { $("heatmap-tooltip").hidden = true; });
$("heatmap-canvas").addEventListener("click", (e) => {
  const grid = state.heatmapGrid;
  if (!grid) return;
  const r = e.currentTarget.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const x = (e.clientX - r.left) * (grid.w / r.width);
  const y = (e.clientY - r.top) * (grid.h / r.height);
  const p = Math.floor(y / grid.ch) * grid.cols + Math.floor(x / grid.cw);
  if (p >= 0 && p < grid.totalPages) jumpToHexOffset(p * grid.pageSize);
});

function drawEntropyMap() {
  const { ctx, w, h } = prepareCanvas($("entropy-canvas"), 960, 220);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = cssVar("--elev", "#1c2430");
  ctx.fillRect(0, 0, w, h);

  const triage = state.triage;
  if (!triage || !triage.entropySeries.length || !triage.size) return;
  const padL = 34;
  const padR = 10;
  const padB = 18;
  const padT = 10;
  const plotW = Math.max(1, w - padL - padR);
  const plotH = Math.max(1, h - padT - padB);
  const yFor = (ent) => padT + plotH * (1 - ent / 8);

  ctx.font = "11px monospace";
  ctx.fillStyle = cssVar("--muted", "#8f9baa");
  ctx.strokeStyle = cssVar("--border", "#283342");
  ctx.setLineDash([4, 4]);
  for (const thr of [0.5, 5.5, 7.2]) {
    const y = yFor(thr);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
    ctx.fillText(thr.toFixed(1), 4, y + 4);
  }
  ctx.setLineDash([]);

  ctx.strokeStyle = cssVar("--warn", "#f0b048");
  ctx.lineWidth = 1;
  for (const s of triage.signatures) {
    const x = padL + (s.offset / triage.size) * plotW;
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
  }

  // Plot entropy buckets aligned strictly to byte-offset midpoints (matching signature markers & click-to-jump)
  const series = triage.entropySeries;
  ctx.strokeStyle = cssVar("--accent", "#4db4f0");
  ctx.lineWidth = 2;
  ctx.beginPath();
  series.forEach((b, i) => {
    const midOff = b.offset + (b.length || 0) / 2;
    const x = padL + (midOff / triage.size) * plotW;
    const y = yFor(b.entropy);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

function bucketForByteOffset(series, byteOff) {
  let lo = 0;
  let hi = series.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const b = series[mid];
    if (byteOff < b.offset) hi = mid - 1;
    else if (byteOff >= b.offset + (b.length || 1)) lo = mid + 1;
    else return b;
  }
  return series[Math.max(0, Math.min(series.length - 1, lo))];
}

$("entropy-canvas").addEventListener("mousemove", (e) => {
  const triage = state.triage;
  const tip = $("entropy-tooltip");
  if (!triage || !triage.entropySeries.length || !triage.size) { tip.hidden = true; return; }
  const r = e.currentTarget.getBoundingClientRect();
  if (!r.width || !r.height) { tip.hidden = true; return; }
  const x = e.clientX - r.left;
  const ratio = Math.max(0, Math.min(1, (x - 34) / Math.max(1, r.width - 44)));
  const byteOff = Math.floor(ratio * triage.size);
  const b = bucketForByteOffset(triage.entropySeries, byteOff);
  tip.textContent = `${fmtHexOff(byteOff)} (chunk ${fmtHexOff(b.offset)}) · ${b.entropy.toFixed(2)} b/B · ${b.erasedPct.toFixed(0)}% 0xFF`;
  tip.hidden = false;
});
$("entropy-canvas").addEventListener("mouseleave", () => { $("entropy-tooltip").hidden = true; });
$("entropy-canvas").addEventListener("click", (e) => {
  const triage = state.triage;
  if (!triage || !triage.size) return;
  const r = e.currentTarget.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const x = e.clientX - r.left;
  const ratio = Math.max(0, Math.min(1, (x - 34) / Math.max(1, r.width - 44)));
  jumpToHexOffset(Math.floor(ratio * triage.size));
});

function redrawCanvases() {
  drawSpeedGraph();
  drawRailHistory();
  drawHeatmap();
  drawEntropyMap();
}

if (typeof ResizeObserver !== "undefined") {
  const canvasRO = new ResizeObserver(() => redrawCanvases());
  for (const id of ["speed-canvas", "rail-canvas", "heatmap-canvas", "entropy-canvas"]) {
    const el = $(id);
    if (el) canvasRO.observe(el);
  }
}

// ---- Hex Toolbar Actions & Bookmarks ----
function bindEnter(inputId, btnId) {
  const el = $(inputId);
  if (!el) return;
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $(btnId).click();
    }
  });
}

$("btn-jump-off").addEventListener("click", () => {
  if (!state.dump) { setStatus("Load a dump first."); return; }
  const off = parseFlexInt($("hex-jump-off").value);
  if (!Number.isFinite(off) || off < 0 || off >= state.dump.data.length) {
    setStatus(`Enter a valid byte offset (0 .. ${fmtHexOff(Math.max(0, state.dump.data.length - 1))}).`);
    return;
  }
  hexView.jumpToOffset(off);
});
$("btn-jump-page").addEventListener("click", () => {
  if (!state.dump) { setStatus("Load a dump first."); return; }
  const g = activeGeom();
  if (!g.pageSize) { setStatus("Load a chip profile or .meta.json to jump by page."); return; }
  const p = Number($("hex-jump-page").value);
  if (!Number.isInteger(p) || p < 0) { setStatus("Enter a non-negative integer page index."); return; }
  hexView.jumpToPage(p);
});
$("btn-jump-blk").addEventListener("click", () => {
  if (!state.dump) { setStatus("Load a dump first."); return; }
  const g = activeGeom();
  if (!g.pageSize || !g.pagesPerBlock) { setStatus("Load a chip profile or .meta.json to jump by block."); return; }
  const b = Number($("hex-jump-blk").value);
  if (!Number.isInteger(b) || b < 0) { setStatus("Enter a non-negative integer block index."); return; }
  hexView.jumpToBlock(b);
});

$("hex-search").addEventListener("input", () => { state.searchCursor = 0; });
$("hex-search-mode").addEventListener("change", () => { state.searchCursor = 0; });

$("btn-hex-find").addEventListener("click", () => {
  if (!state.dump) { setStatus("Load a dump first."); return; }
  try {
    const needle = parseSearchBytes($("hex-search").value, $("hex-search-mode").value);
    if (!needle.length) return;
    let idx = findPattern(state.dump.data, needle, state.searchCursor);
    let wrapped = false;
    if (idx < 0 && state.searchCursor > 0) {
      idx = findPattern(state.dump.data, needle, 0);
      wrapped = true;
    }
    if (idx >= 0) {
      state.searchCursor = idx + 1;
      hexView.jumpToOffset(idx);
      setStatus(`Found match at ${fmtHexOff(idx)}${wrapped ? " (wrapped to start)" : ""}.`);
    } else {
      setStatus("Pattern not found in dump.");
    }
  } catch (err) {
    setStatus(err.message);
  }
});

$("btn-bm-add").addEventListener("click", () => {
  if (!state.dump) return;
  const label = $("bm-label").value.trim() || "Offset";
  state.bookmarks.push({ offset: state.selectedOffset || 0, label });
  $("bm-label").value = "";
  renderBookmarks();
  updateConnectionUi();
  saveOpenWork();
  setStatus(`Bookmarked ${fmtHexOff(state.selectedOffset || 0)} (${label}).`);
});
$("btn-bm-export").addEventListener("click", () => {
  downloadBlob(
    `${state.dump ? state.dump.name : "dump"}.bookmarks.json`,
    JSON.stringify(state.bookmarks, null, 2),
    "application/json",
  );
});

bindEnter("hex-jump-off", "btn-jump-off");
bindEnter("hex-jump-page", "btn-jump-page");
bindEnter("hex-jump-blk", "btn-jump-blk");
bindEnter("hex-search", "btn-hex-find");
bindEnter("bm-label", "btn-bm-add");

$("btn-strip-oob").addEventListener("click", () => {
  if (!state.dump) return;
  try {
    const g = activeGeom();
    const res = stripEccOob(state.dump.data, g);
    const outName = `${state.dump.name.replace(/\.bin$/i, "")}.clean.bin`;
    downloadBlob(outName, res.cleanData);
    setStatus(
      res.skipped
        ? "No spare area (SPI NOR/EEPROM); downloaded copy as-is."
        : `Stripped OOB/ECC -> ${outName} (${res.badBlocks.length} bad block(s) padded with 0xFF).`,
    );
  } catch (err) {
    setStatus(`ECC strip failed: ${err.message}`);
  }
});

// ---- Verify / Repair Slots ----
function invalidateRepairResult() {
  state.repairResult = null;
  $("diff-tbody").textContent = "";
  $("repair-summary").textContent = "Add at least two equal-sized dumps and click Compare & repair.";
  $("btn-load-repaired").disabled = true;
  $("btn-dl-repaired").disabled = true;
  $("btn-dl-report").disabled = true;
}

function addRepairSlot(slot) {
  if (state.repairSlots.length >= MAX_REPAIR_SLOTS) {
    setStatus(`Maximum ${MAX_REPAIR_SLOTS} repair slots reached.`);
    return;
  }
  state.repairSlots.push(slot);
  invalidateRepairResult();
  renderRepairSlots();
}

function applySidecarsToRepairSlots(jsonMap) {
  let matched = 0;
  for (const [lowerName, { obj }] of jsonMap) {
    for (const slot of state.repairSlots) {
      const sLower = slot.name.toLowerCase();
      const sStem = sLower.replace(/\.bin$/i, "");
      if (lowerName === `${sLower}.badpages.json` || lowerName === `${sStem}.badpages.json`) {
        if (Array.isArray(obj.bad_pages)) {
          slot.badPages = obj.bad_pages;
          slot.crcVerified = sidecarsProveCrc(slot.meta, obj);
          matched++;
        }
      } else if (lowerName === `${sLower}.meta.json` || lowerName === `${sStem}.meta.json`) {
        const g = parseMetaGeom(obj);
        if (g) {
          Object.assign(slot, metaStartPage(obj), {
            geom: g, meta: obj, crcVerified: sidecarsProveCrc(obj, slot.crcVerified),
          });
          matched++;
        }
      }
    }
  }
  if (matched) {
    invalidateRepairResult();
    renderRepairSlots();
    setStatus(`Attached ${matched} sidecar(s) to repair slots.`);
  }
}

function renderRepairSlots() {
  const ul = $("repair-list");
  ul.textContent = "";
  state.repairSlots.forEach((s, i) => {
    const li = makeEl("li", "slot-item");
    const info = makeEl("span", "mono", `[${i + 1}] ${s.name} · ${fmtBytes(s.data.length)} · ${s.badPages.length} bad CRC`);
    const rm = makeEl("button", "btn-sm", "Remove");
    rm.type = "button";
    rm.addEventListener("click", () => {
      state.repairSlots.splice(i, 1);
      invalidateRepairResult();
      renderRepairSlots();
    });
    li.appendChild(info);
    li.appendChild(rm);
    ul.appendChild(li);
  });
  saveOpenWork();
  $("btn-clear-repair").disabled = state.repairSlots.length === 0;
  $("btn-run-repair").disabled = state.repairSlots.length < 2;
}

async function handleRepairFiles(fileList) {
  try {
    const { parsedBins, jsonMap } = await parseUploadedBatch(fileList);
    for (const b of parsedBins) addRepairSlot(b);
    if (!parsedBins.length && jsonMap.size) applySidecarsToRepairSlots(jsonMap);
  } catch (err) {
    setStatus(`Repair file load failed: ${err.message}`);
  }
}

$("btn-add-repair").addEventListener("click", () => $("repair-files-input").click());
$("repair-files-input").addEventListener("change", async (e) => {
  const files = [...e.target.files]; // copy first: clearing the input empties its live FileList
  e.target.value = "";
  await handleRepairFiles(files);
});
$("btn-clear-repair").addEventListener("click", () => {
  state.repairSlots = [];
  invalidateRepairResult();
  renderRepairSlots();
});

const dropzone = $("repair-dropzone");
dropzone.addEventListener("click", () => $("repair-files-input").click());
dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    $("repair-files-input").click();
  }
});
dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("drag-over"); });
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag-over"));
dropzone.addEventListener("drop", async (e) => {
  e.preventDefault();
  dropzone.classList.remove("drag-over");
  if (!e.dataTransfer.files.length) return;
  await handleRepairFiles(e.dataTransfer.files);
});

// The merged dump, with honest health: only bytes copied from CRC-good pages that
// agree count as verified. A vote is a best guess, and a tie is a bad page.
function repairedDump(res, slots, geom) {
  const source = slots.find((s) => s.startPageKnown) || slots[0];
  const described = slots.find((s) => s.meta);
  const noGuesses = res.majorityPages === 0 && res.majorityFixes === 0 && res.unresolvable === 0;
  // A page no copy read cleanly is still suspect, even where the vote was decisive.
  const neverRead = slots[0].badPages.filter((p) => slots.every((s) => s.badPages.includes(p)));
  const badPagesAvoided = res.strategy === "crc-guided" || slots.every((s) => !s.badPages.length);
  return {
    name: "repaired.bin",
    data: res.repairedData,
    geom,
    startPage: source.startPage || 0,
    startPageKnown: Boolean(source.startPageKnown),
    crcVerified: noGuesses && badPagesAvoided && slots.every((s) => s.crcVerified),
    badPages: [...new Set([...res.unresolvedPages, ...neverRead])].sort((a, b) => a - b),
    healedPages: [],
    repair: { unresolvable: res.unresolvable },
    meta: described ? {
      geometry: described.meta.geometry,
      profile: described.meta.profile,
      truncated: slots.some(isIncomplete),
    } : null,
  };
}

$("btn-run-repair").addEventListener("click", () => {
  try {
    const strategy = $("repair-strategy").value;
    const slotWithGeom = state.repairSlots.find((s) => s.geom && s.geom.pageSize);
    const ps = (slotWithGeom && slotWithGeom.geom.pageSize) || activeGeom().pageSize || 0;
    const slots = [...state.repairSlots];
    const res = repairDumps(slots, { pageSize: ps, strategy });
    state.repairResult = res;
    const repairedGeom = (slotWithGeom && slotWithGeom.geom) || activeGeom();
    res.toDump = () => repairedDump(res, slots, repairedGeom.pageSize ? repairedGeom : null);
    $("repair-summary").textContent =
      `Strategy: ${res.strategy} · ${res.totalDifferences.toLocaleString()} diff byte(s) · ` +
      `${res.majorityFixes.toLocaleString()} majority fixed · ${res.unresolvable.toLocaleString()} unresolved` +
      (res.strategy === "crc-guided" ? ` · ${res.takenGoodPages} CRC-good page(s)` : "");

    const tbody = $("diff-tbody");
    tbody.textContent = "";
    const samples = res.diffSamples.slice(0, 100);
    const frag = document.createDocumentFragment();
    for (const s of samples) {
      const tr = document.createElement("tr");
      tr.appendChild(makeEl("td", "mono", fmtHexOff(s.offset)));
      tr.appendChild(makeEl("td", "mono", s.values.map((v) => v.toString(16).toUpperCase().padStart(2, "0")).join(" / ")));
      tr.appendChild(makeEl("td", "mono", s.result.toString(16).toUpperCase().padStart(2, "0")));
      const stTd = document.createElement("td");
      stTd.appendChild(makeEl("span", s.resolved ? "tag tag-ok" : "tag tag-warn", s.resolved ? "Fixed" : "Unresolved"));
      tr.appendChild(stTd);
      const actTd = document.createElement("td");
      const btn = makeEl("button", "btn-sm", "Hex");
      btn.type = "button";
      btn.addEventListener("click", async () => {
        if (!state.dump || state.dump.data.length !== res.repairedData.length) {
          await setActiveDump(res.toDump());
        }
        jumpToHexOffset(s.offset);
      });
      actTd.appendChild(btn);
      tr.appendChild(actTd);
      frag.appendChild(tr);
    }
    if (!samples.length) {
      const tr = document.createElement("tr");
      const td = makeEl("td", "muted", "All dumps are byte-identical.");
      td.colSpan = 5;
      tr.appendChild(td);
      frag.appendChild(tr);
    } else if (res.totalDifferences > samples.length) {
      const tr = document.createElement("tr");
      const td = makeEl("td", "muted", `Showing first ${samples.length} of ${res.totalDifferences.toLocaleString()} differing bytes. Download the report .txt for full details.`);
      td.colSpan = 5;
      tr.appendChild(td);
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
    $("btn-load-repaired").disabled = false;
    $("btn-dl-repaired").disabled = false;
    $("btn-dl-report").disabled = false;
    setStatus(`Repair complete (${res.strategy}): ${res.totalDifferences.toLocaleString()} differing byte(s).`);
  } catch (err) {
    setStatus(`Repair failed: ${err.message}`);
  }
});

$("btn-load-repaired").addEventListener("click", async () => {
  if (!state.repairResult) return;
  try {
    await setActiveDump(state.repairResult.toDump());
    setStatus("Loaded repaired binary as active dump.");
  } catch (err) {
    setStatus(`Load repaired failed: ${err.message}`);
  }
});
$("btn-dl-repaired").addEventListener("click", () => {
  if (state.repairResult) downloadBlob("repaired.bin", state.repairResult.repairedData);
});
$("btn-dl-report").addEventListener("click", () => {
  if (state.repairResult) downloadBlob("comparison_report.txt", state.repairResult.reportText, "text/plain");
});

// ---- Triage, Strings & Carve ----
$("btn-run-triage").addEventListener("click", async () => {
  try {
    await refreshAllViewsForDump();
    state.stringsDirty = false;
    renderStringsTable();
  } catch (err) {
    setStatus(`Triage failed: ${err.message}`);
  }
});
$("btn-dl-triage").addEventListener("click", () => {
  if (!state.triage || !state.dump) return;
  downloadBlob(`${state.dump.name}.triage.json`, JSON.stringify({
    name: state.dump.name,
    sha256: state.dump.sha256,
    ...state.triage,
    partitions: state.enrichedSigs,
  }, null, 2), "application/json");
});

$("strings-form").addEventListener("submit", (e) => {
  e.preventDefault();
  state.stringsDirty = false;
  renderStringsTable();
});
$("strings-minlen").addEventListener("change", () => {
  state.stringsDirty = false;
  renderStringsTable();
});

function hasSpareArea() {
  const g = activeGeom();
  return g.pageSize > 0 && g.spareSize > 0;
}

// Says what a carved file holds, so raw NAND bytes are never mistaken for clean firmware.
function carveNote(firmwareOnly) {
  if (!activeGeom().pageSize) return "Page layout unknown: if this is a raw NAND dump, pick its chip profile and carve again.";
  if (!hasSpareArea()) return "";
  return firmwareOnly ? "Spare/OOB bytes left out." : "Raw bytes, spare/OOB included.";
}

function openCarveDialog(offset = 0, label = "slice", suggestedLen = null, firmwareOnly = false) {
  setDialogError("carve-dlg-error", "");
  $("carve-start").value = fmtHexOff(offset);
  $("carve-skip-row").hidden = !hasSpareArea();
  $("carve-skip-oob").checked = firmwareOnly && hasSpareArea();
  const avail = state.dump ? mainBytesAfter(state.dump.data.length, offset, firmwareOnly ? activeGeom() : {}) : 0;
  const defLen = suggestedLen && suggestedLen > 0 ? Math.min(avail, suggestedLen) : Math.min(avail, 65536);
  $("carve-length").value = String(defLen);
  const safe = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "slice";
  $("carve-name").value = `${safe}_0x${offset.toString(16)}.bin`;
  carveDialog.showModal();
}

$("btn-custom-carve").addEventListener("click", () => openCarveDialog(0, "custom"));
$("carve-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!state.dump) return;
  const off = parseFlexInt($("carve-start").value);
  const len = parseFlexInt($("carve-length").value);
  if (!Number.isFinite(off) || !Number.isFinite(len) || off < 0 || off >= state.dump.data.length || len <= 0) {
    setDialogError("carve-dlg-error", "Enter a valid start offset within the dump and a positive byte length.");
    return;
  }
  const firmwareOnly = $("carve-skip-oob").checked;
  const slice = firmwareOnly
    ? carveMain(state.dump.data, off, len, activeGeom())
    : carveSlice(state.dump.data, off, len);
  const name = $("carve-name").value.trim() || "carved_slice.bin";
  downloadBlob(name, slice);
  carveDialog.close();
  setStatus(`Carved ${slice.length.toLocaleString()} bytes from ${fmtHexOff(off)} -> ${name}. ${carveNote(firmwareOnly)}`);
});

// ---- Target UART Console ----
function appendUartText(chunk) {
  const raw = typeof chunk === "string" ? chunk : state.uartDec.decode(chunk, { stream: true });
  if (!raw.length) return;
  const showTs = $("uart-ts").checked;
  const stamp = showTs ? `[${new Date().toISOString().slice(11, 23)}] ` : "";
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (state.uartLineStart) {
      if (showTs) out += stamp;
      state.uartLineStart = false;
    }
    out += ch;
    if (ch === "\n") state.uartLineStart = true;
  }
  state.uartText += out;
  if (state.uartText.length > UART_MAX_CHARS) {
    state.uartText = state.uartText.slice(state.uartText.length - UART_MAX_CHARS);
  }
  showUartText();
  openWork.timer ||= setTimeout(() => saveOpenWork({ quietly: true }), 1000);
}

function showUartText() {
  if (state.uartRaf) return;
  state.uartRaf = requestAnimationFrame(() => {
    state.uartRaf = 0;
    const log = $("uart-log");
    log.textContent = state.uartText;
    if ($("uart-scroll").checked) log.scrollTop = log.scrollHeight;
  });
}

$("btn-uart-enter").addEventListener("click", async () => {
  try {
    state.uartDec = new TextDecoder();
    setStatus("Entering Target UART bridge ('U')...");
    await serial.enterUartBridge(
      (chunk) => appendUartText(chunk),
      (err) => {
        updateConnectionUi();
        setStatus(`UART stream ended: ${err.message}`);
      },
    );
    updateConnectionUi();
    setStatus("Target UART bridge active (115200 8N1). Press Ctrl+] or click Exit to return.");
  } catch (err) {
    updateConnectionUi();
    setStatus(`Failed to enter UART bridge: ${err.message}`);
  }
});

$("btn-uart-exit").addEventListener("click", async () => {
  try {
    await serial.exitUartBridge();
    state.uartDec = new TextDecoder();
    updateConnectionUi();
    setStatus("Exited UART bridge cleanly.");
  } catch (err) {
    updateConnectionUi();
    setStatus(`UART exit error: ${err.message}`);
  }
});

$("uart-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!serial.inUartBridge) return;
  try {
    const text = $("uart-input").value;
    const eolRaw = $("uart-eol").value;
    const eol = eolRaw === "\\r\\n" ? "\r\n" : eolRaw === "\\n" ? "\n" : eolRaw === "\\r" ? "\r" : "";
    await serial.writeUart(enc.encode(text + eol));
    $("uart-input").value = "";
  } catch (err) {
    updateConnectionUi();
    setStatus(`UART write failed: ${err.message}`);
  }
});

$("btn-uart-ctrlc").addEventListener("click", async () => {
  if (!serial.inUartBridge) return;
  try {
    await serial.writeUart(new Uint8Array([0x03]));
  } catch (err) {
    updateConnectionUi();
    setStatus(`UART Ctrl+C failed: ${err.message}`);
  }
});
$("btn-uart-clear").addEventListener("click", () => {
  state.uartText = "";
  state.uartLineStart = true;
  state.uartDec = new TextDecoder();
  $("uart-log").textContent = "";
  saveOpenWork();
});
$("btn-uart-export").addEventListener("click", () => {
  downloadBlob("uart_console_log.txt", state.uartText, "text/plain");
});

// ---- Global drag-and-drop & keyboard shortcuts ----
let dragDepth = 0;
const dropOverlay = $("global-drop-overlay");
const clearDropOverlay = () => {
  dragDepth = 0;
  dropOverlay.hidden = true;
};

window.addEventListener("dragenter", (e) => {
  if (!e.dataTransfer || !e.dataTransfer.types.includes("Files")) return;
  if (e.target.closest && e.target.closest("#repair-dropzone")) return;
  dragDepth++;
  dropOverlay.hidden = false;
});
window.addEventListener("dragover", (e) => {
  if (!e.dataTransfer || !e.dataTransfer.types.includes("Files")) return;
  if (e.target.closest && e.target.closest("#repair-dropzone")) {
    dropOverlay.hidden = true;
    return;
  }
  e.preventDefault();
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlay.hidden = true;
});
window.addEventListener("dragend", clearDropOverlay);
window.addEventListener("blur", clearDropOverlay);
window.addEventListener("drop", async (e) => {
  if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
  if (e.target.closest && e.target.closest("#repair-dropzone")) {
    clearDropOverlay();
    return;
  }
  e.preventDefault();
  clearDropOverlay();
  await loadFilesBatch(e.dataTransfer.files);
});

window.addEventListener("keydown", (e) => {
  if (serial.inUartBridge && e.ctrlKey && e.key === "]") {
    e.preventDefault();
    $("btn-uart-exit").click();
    return;
  }
  const tag = (e.target && e.target.tagName) || "";
  const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  if (e.altKey && !e.ctrlKey && !e.metaKey && /^[1-6]$/.test(e.key)) {
    const idx = Number(e.key) - 1;
    if (tabs[idx]) {
      e.preventDefault();
      selectTab(tabs[idx], true);
    }
    return;
  }
  if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const map = {
      "tab-identify": "db-search",
      "tab-hex": "hex-search",
      "tab-triage": "strings-filter",
    };
    const targetId = map[activeTabId()];
    if (targetId) {
      e.preventDefault();
      $(targetId).focus();
    }
  }
});

// ---- Init ----
if (!("serial" in navigator)) {
  $("browser-warning").hidden = false;
}
renderBusDiagnostics();
renderBookmarks();
updateConnectionUi();
restoreChoices();
loadCatalog().then(restoreWork);
probeBridgeServer().then((info) => {
  if (info) {
    $("browser-warning").hidden = true;
    setStatus(`Ready (Companion Bridge v${info.version} active — connect via USB WebSerial, Bridge Serial, or WiFi TCP).`);
  }
});
