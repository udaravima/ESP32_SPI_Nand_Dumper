import {
  DEFAULT_BBM,
  REREAD_MAX,
  fromHex,
  toHex,
} from "./protocol.js";
import {
  carveSlice,
  computeTriage,
  extractStrings,
  findPattern,
  generateDemoDump,
  markerPages,
  parseSearchBytes,
  repairDumps,
  stripEccOob,
} from "./analysis.js";
import { createHexView, formatOffset } from "./hexview.js";
import { renderPinoutDiagram } from "./pinout.js";
import { SerialClient } from "./serial_client.js";

const $ = (id) => document.getElementById(id);

const UART_MAX_CHARS = 500_000;
const MAX_REPAIR_SLOTS = 5;

const DEVICE_LOG_MAX = 200;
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

const serial = new SerialClient({ onLog: appendDeviceLog });
const state = {
  catalog: [],
  info: null,
  cfg: null,
  telemetry: {},
  activeProfile: null, // chip object from catalog when selected/matched
  dump: null,          // { name, data, geom, badPages, healedPages, meta, sha256 }
  triage: null,
  repairSlots: [],     // [{ name, data, badPages, geom }]
  repairResult: null,  // output of repairDumps
  speedSamples: [],
  searchCursor: 0,
  selectedOffset: 0,
  bookmarks: [],       // [{ offset, label }]
  dlgChip: null,
  heatmapGrid: null,
  uartText: "",
  uartLineStart: true,
  uartRaf: 0,
};

const dec = new TextDecoder();
const enc = new TextEncoder();

// ---- Utility helpers ----
function setStatus(msg) {
  $("status").textContent = msg;
}

function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return "—";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(n % (1024 * 1024) === 0 ? 0 : 2)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(n % 1024 === 0 ? 0 : 1)} KiB`;
  return `${n} B`;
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
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function activeGeom() {
  if (state.dump && state.dump.geom && state.dump.geom.pageSize) {
    return {
      pageSize: state.dump.geom.pageSize,
      spareSize: state.dump.geom.spareSize || 0,
      pagesPerBlock: state.dump.geom.pagesPerBlock || 0,
      totalBlocks: state.dump.geom.totalBlocks || 0,
      bbm: state.dump.geom.bbm || (state.activeProfile ? state.activeProfile.bbm : DEFAULT_BBM),
    };
  }
  if (state.activeProfile) {
    return {
      pageSize: state.activeProfile.page_size,
      spareSize: state.activeProfile.spare_size,
      pagesPerBlock: state.activeProfile.pages_per_block,
      totalBlocks: state.activeProfile.total_blocks,
      bbm: state.activeProfile.bbm || DEFAULT_BBM,
    };
  }
  return { pageSize: 0, spareSize: 0, pagesPerBlock: 0, totalBlocks: 0, bbm: DEFAULT_BBM };
}

function makeEl(tag, className = null, text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null) node.textContent = text;
  return node;
}

function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

// ---- Theme toggle (dark-mode-toggle pattern) ----
const themeMeta = document.querySelector('meta[name="color-scheme"]');
function getResolvedScheme() {
  const content = themeMeta.content;
  if (content === "dark" || content === "light") return content;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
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

// ---- Accessible Tablist ----
const tablist = $("tablist");
const tabs = [...tablist.querySelectorAll('[role="tab"]')];
const panels = tabs.map((t) => $(t.dataset.panel));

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
  if (focusTab) targetTab.focus();
  if (targetTab.id === "tab-hex") hexView.refresh();
  if (targetTab.id === "tab-dump") {
    drawSpeedGraph();
    drawHeatmap();
  }
  if (targetTab.id === "tab-triage") drawEntropyMap();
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

// Fallback horizontal scroll fades when scroll-driven animations aren't supported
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
function setupDialog(dlg) {
  dlg.addEventListener("close", () => {
    dlg.returnValue = "";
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
setupDialog(chipDialog);
setupDialog(carveDialog);
setupDialog(wifiDialog);

// ---- Hex Viewer ----
const hexView = createHexView($("hex-container"), {
  onSelectByte: updateByteDecode,
});

function updateByteDecode(off, val) {
  const d = state.dump ? state.dump.data : null;
  if (!d || off < 0 || off >= d.length) return;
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

function jumpToHexOffset(off) {
  if (!state.dump) {
    setStatus("Load or capture a dump before inspecting offsets.");
    return;
  }
  selectTab($("tab-hex"), false);
  hexView.jumpToOffset(off);
}

// ---- Connection & Telemetry UI ----
function updateConnectionUi() {
  const connected = serial.connected;
  const uart = serial.inUartBridge;
  const hasDump = Boolean(state.dump);
  const hasBad = hasDump && state.dump.badPages.length > 0;

  const pill = $("conn-pill");
  if (uart) {
    pill.textContent = "UART Bridge";
    pill.className = "pill pill-uart";
  } else if (connected) {
    pill.textContent = "USB WebSerial";
    pill.className = "pill pill-online";
  } else {
    pill.textContent = "Offline Workbench";
    pill.className = "pill pill-offline";
  }

  $("btn-connect").textContent = connected ? "Disconnect" : "Connect USB-Serial";
  $("btn-wifi-setup").disabled = !connected || uart;
  $("btn-log-refresh-menu").disabled = !connected || uart;
  $("btn-power-cycle").disabled = !connected || uart;
  $("btn-mute").disabled = !connected || uart;
  $("btn-refresh-tel").disabled = !connected || uart;
  $("btn-ident-refresh").disabled = !connected || uart;
  $("btn-apply-cfg").disabled = !connected || uart;
  $("btn-calibrate").disabled = !connected || uart;
  $("btn-dump").disabled = !connected || uart;
  $("btn-range").disabled = !connected || uart;
  $("btn-heal").disabled = !connected || uart || !hasBad;
  $("btn-dlg-stage-arm").disabled = !connected || uart || !state.dlgChip;
  $("btn-uart-enter").disabled = !connected || uart;
  $("btn-uart-exit").disabled = !connected || !uart;
  $("uart-input").disabled = !uart;
  $("uart-eol").disabled = !uart;
  $("btn-uart-send").disabled = !uart;
  $("btn-uart-ctrlc").disabled = !uart;
  $("btn-bm-add").disabled = !hasDump;
  $("btn-bm-export").disabled = state.bookmarks.length === 0;
  $("btn-extract-strings").disabled = !hasDump;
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
  $("diag-max-page").textContent = info.maxPage ? `${info.maxPage} B` : "—";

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
    notes.push("SPI RDSR returned 0x00 with no chip ID — check MISO pull-up / flash latest firmware.");
    level = "tag-warn";
    label = "RDSR 0x00";
  } else if (mask !== 0) {
    notes.push(`I2C EEPROM answered (mask 0x${mask.toString(16).toUpperCase().padStart(2, "0")}). Pick the matching 24xx part.`);
  } else {
    notes.push(`Detected ${info.family} (${info.name || info.state}).`);
  }

  if (tel.railName && /FAULT|OFF/i.test(tel.railName)) {
    notes.push(`Carrier rail reports ${tel.vtgtMv ?? "?"} mV (${tel.railName}) — normal on a bare Super Mini with no Carrier v2.1 PCB attached.`);
  }

  $("diag-status-tag").textContent = label;
  $("diag-status-tag").className = `tag ${level}`;
  $("diag-sanity").textContent = notes.join(" ");
}

function updateTelemetryUi(tel = {}) {
  state.telemetry = { ...state.telemetry, ...tel };
  const t = state.telemetry;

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

function updateChipSummaryUi() {
  const info = state.info;
  const prof = state.activeProfile;
  const g = activeGeom();

  $("chip-name").textContent = (prof && prof.name) || (info && info.name) || "—";
  $("chip-family").textContent = (prof && prof.family) || (info && info.family) || "—";
  if (info) {
    $("chip-state").textContent = prof ? `${info.state} (catalog: ${prof.name})` : info.state;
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
  updateHexGeomBar();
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
  $("btn-strip-oob").disabled = !state.dump || !(g.pageSize > 0 && g.pagesPerBlock > 0);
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
    state.catalog = json.chips || [];
    $("chipdb-count").textContent = `${state.catalog.length} validated chips (schema v${json.schema_ver}, ${json.profile_size}-byte flat profile)`;
    renderCatalogTable();
    updateChipSummaryUi();
  } catch (err) {
    $("chipdb-count").textContent = `Catalog unavailable (${err.message}).`;
  }
}

function matchesChipSearch(chip, rawQuery) {
  if (!rawQuery) return true;
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (chip.name.toLowerCase().includes(q)) return true;
  if (chip.profile.toLowerCase().includes(q)) return true;
  if (chip.aliases && chip.aliases.some((a) => a.toLowerCase().includes(q))) return true;
  if (chip.id) {
    const hexSpaced = chip.id.map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const hexTight = hexSpaced.replace(/\s+/g, "");
    const qClean = q.replace(/0x/g, "").replace(/\s+/g, "");
    if (hexSpaced.includes(q.replace(/0x/g, "")) || hexTight.includes(qClean)) return true;
  }
  return false;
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
  });

  $("chipdb-count").textContent = matches.length === state.catalog.length
    ? `${state.catalog.length} chips in catalog`
    : `${matches.length} of ${state.catalog.length} chips match`;

  const shown = matches.slice(0, 200);
  const frag = document.createDocumentFragment();
  for (const chip of shown) {
    const tr = document.createElement("tr");
    tr.appendChild(makeEl("td", "mono", chip.name));
    tr.appendChild(makeEl("td", null, chip.family));
    tr.appendChild(makeEl("td", "mono", chip.id ? fmtId(chip.id.slice(0, chip.id_flags & 1 ? 3 : 2)) : "—"));
    tr.appendChild(makeEl("td", "mono", fmtBytes(chip.size_bytes)));
    tr.appendChild(makeEl("td", "mono", `${chip.page_size} / ${chip.spare_size}`));
    tr.appendChild(makeEl("td", "mono", `${(chip.vcc_mv / 1000).toFixed(1)} V`));

    const stTd = document.createElement("td");
    const tag = makeEl("span", chip.resident ? "tag tag-ok" : "tag", chip.resident ? "Resident" : "Pushable");
    stTd.appendChild(tag);
    tr.appendChild(stTd);

    const actTd = document.createElement("td");
    const btn = makeEl("button", "btn-sm", "Inspect");
    btn.type = "button";
    btn.addEventListener("click", () => openChipDialog(chip));
    actTd.appendChild(btn);
    tr.appendChild(actTd);
    frag.appendChild(tr);
  }
  if (matches.length > shown.length) {
    const tr = document.createElement("tr");
    const td = makeEl("td", "muted", `Showing first ${shown.length} of ${matches.length} matches. Narrow your search to see more.`);
    td.colSpan = 8;
    tr.appendChild(td);
    frag.appendChild(tr);
  } else if (matches.length === 0) {
    const tr = document.createElement("tr");
    const td = makeEl("td", "muted", "No matching chips in catalog.");
    td.colSpan = 8;
    tr.appendChild(td);
    frag.appendChild(tr);
  }
  tbody.appendChild(frag);
}

$("db-search").addEventListener("input", renderCatalogTable);
$("db-family").addEventListener("change", renderCatalogTable);
$("db-resident").addEventListener("change", renderCatalogTable);

function openChipDialog(chip) {
  state.dlgChip = chip;
  $("chip-dlg-title").textContent = chip.name;
  const dl = $("chip-dlg-dl");
  dl.textContent = "";
  const rows = [
    ["Family", chip.family],
    ["Vendor profile", chip.profile],
    ["Status", chip.resident ? "Resident in firmware" : "Host-pushable PRF blob"],
    ["JEDEC ID", chip.id ? fmtId(chip.id) : "None (serial EEPROM)"],
    ["Aliases", chip.aliases && chip.aliases.length ? chip.aliases.join(", ") : "—"],
    ["Capacity", `${fmtBytes(chip.size_bytes)} (${chip.size_bytes.toLocaleString()} B)`],
    ["Geometry", `page ${chip.page_size} B, spare ${chip.spare_size} B, ${chip.pages_per_block} pg/blk, ${chip.total_blocks} blocks`],
    ["Planes / Read mode", `${chip.planes} plane(s) / ${chip.read_mode}`],
    ["ECC scheme", chip.ecc_scheme],
    ["Supply (VCC)", `${chip.vcc_mv} mV`],
    ["BBM rule", chip.spare_size > 0 ? `spare+${chip.bbm.offset}, ${chip.bbm.length} B, good 0x${chip.bbm.good.toString(16).toUpperCase()}, pages: ${chip.bbm.pages.join(", ")}` : "n/a"],
    ["OOB free regions", chip.oob_free && chip.oob_free.length ? chip.oob_free.map(([o, l]) => `${o}+${l}`).join(", ") : "—"],
    ["OOB ECC regions", chip.oob_ecc && chip.oob_ecc.length ? chip.oob_ecc.map(([o, l]) => `${o}+${l}`).join(", ") : "—"],
  ];
  for (const [k, v] of rows) {
    dl.appendChild(makeEl("dt", null, k));
    dl.appendChild(makeEl("dd", "mono", v));
  }
  $("btn-dlg-stage-arm").disabled = !serial.connected || serial.inUartBridge;
  chipDialog.showModal();
}

$("btn-dlg-use-offline").addEventListener("click", () => {
  if (!state.dlgChip) return;
  state.activeProfile = state.dlgChip;
  const g = activeGeom();
  hexView.setGeometry(g);
  updateChipSummaryUi();
  if (state.dump) {
    refreshAllViewsForDump();
  }
  chipDialog.close();
  setStatus(`Applied ${state.dlgChip.name} geometry and BBM rules for offline inspection.`);
});

$("btn-dlg-stage-arm").addEventListener("click", async () => {
  const chip = state.dlgChip;
  if (!chip || !serial.connected) return;
  try {
    setStatus(`Staging & arming ${chip.name} ('P' → 'A')...`);
    const blob = fromHex(chip.blob_hex);
    const echo = await serial.stageAndArmProfile(blob);
    state.activeProfile = chip;
    const { info, cfg } = await serial.identify();
    state.info = info;
    if (cfg) applyCfgToForm(cfg);
    updateChipSummaryUi();
    chipDialog.close();
    setStatus(`Armed ${echo.name} (${echo.pageSize} B page, ${echo.totalBlocks} blocks).`);
  } catch (err) {
    setStatus(`Stage/arm failed: ${err.message}`);
  }
});

$("btn-auto-match").addEventListener("click", () => {
  if (!state.info || !state.catalog.length) return;
  const info = state.info;
  const match = state.catalog.find((c) => {
    if (!c.id) return false;
    const id = c.family === "spi-nor" ? (info.norId || info.id) : info.id;
    return c.family === info.family && c.id[0] === id[0] && c.id[1] === id[1];
  });
  if (match) {
    openChipDialog(match);
  } else {
    setStatus(`No exact catalog match for ${info.family} ${fmtId(info.id)}.`);
  }
});

// ---- Active Dump Management ----
async function setActiveDump(dumpObj) {
  dumpObj.badPageSet = new Set(dumpObj.badPages || []);
  state.dump = dumpObj;
  state.searchCursor = 0;
  $("active-file-badge").textContent = `${dumpObj.name} (${fmtBytes(dumpObj.data.length)})`;
  $("btn-dl-bin").disabled = false;
  $("btn-dl-meta").disabled = false;
  $("btn-dl-bad").disabled = !dumpObj.badPages.length;
  $("btn-run-triage").disabled = false;
  $("btn-custom-carve").disabled = false;
  updateConnectionUi();
  await refreshAllViewsForDump();
}

async function refreshAllViewsForDump() {
  const dump = state.dump;
  if (!dump) return;
  const g = activeGeom();
  hexView.setData(dump.data, g);
  updateHexGeomBar();
  drawHeatmap();

  // Compute SHA-256 asynchronously via WebCrypto
  let shaHex = "—";
  try {
    const digest = await crypto.subtle.digest("SHA-256", dump.data);
    shaHex = toHex(new Uint8Array(digest));
  } catch {
    shaHex = "(WebCrypto unavailable)";
  }
  dump.sha256 = shaHex;

  // Run triage + 2-plane analysis
  const triage = computeTriage(dump.data, {
    pageSize: g.pageSize,
    pagesPerBlock: g.pagesPerBlock,
  });
  state.triage = triage;

  // Tab 4 integrity card
  $("ver-size").textContent = `${dump.data.length.toLocaleString()} bytes (${fmtBytes(dump.data.length)})`;
  $("ver-sha").textContent = shaHex;
  $("ver-bad").textContent = dump.badPages.length
    ? `${dump.badPages.length} (${dump.badPages.slice(0, 12).join(", ")}${dump.badPages.length > 12 ? "…" : ""})`
    : "0 (clean / no sidecar)";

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

  // Tab 5 triage summary + signatures
  $("tri-size").textContent = fmtBytes(triage.size);
  $("tri-entropy").textContent = `${triage.overallEntropy.toFixed(3)} b/B`;
  $("tri-range").textContent = `${triage.minEntropy.toFixed(2)}..${triage.maxEntropy.toFixed(2)}`;
  $("tri-erased").textContent = `${triage.erasedPct.toFixed(2)}%`;
  $("tri-zero").textContent = `${triage.zeroPct.toFixed(2)}%`;
  $("tri-sig-count").textContent = String(triage.signatures.length);
  $("tri-sha").textContent = shaHex;
  $("btn-dl-triage").disabled = false;

  renderSignaturesTable(triage.signatures);
  renderStringsTable();
  drawEntropyMap();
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
    });
    chip.appendChild(jump);
    chip.appendChild(del);
    list.appendChild(chip);
  }
  $("btn-bm-export").disabled = state.bookmarks.length === 0;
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
    tr.appendChild(makeEl("td", null, s.description || ""));
    const act = document.createElement("td");
    const wrap = makeEl("div", "actions");
    const jumpBtn = makeEl("button", "btn-sm", "Hex");
    jumpBtn.type = "button";
    jumpBtn.addEventListener("click", () => jumpToHexOffset(s.offset));
    const carveBtn = makeEl("button", "btn-sm", "Carve");
    carveBtn.type = "button";
    carveBtn.addEventListener("click", () => openCarveDialog(s.offset, s.name));
    wrap.appendChild(jumpBtn);
    wrap.appendChild(carveBtn);
    act.appendChild(wrap);
    tr.appendChild(act);
    frag.appendChild(tr);
  }
  tbody.appendChild(frag);
}

// ---- File Loading (Quick Load + Repair Dropzone) ----
async function parseUploadedBatch(fileList) {
  const files = [...fileList];
  const bins = files.filter((f) => !f.name.endsWith(".json"));
  const jsons = files.filter((f) => f.name.endsWith(".json"));
  const jsonMap = new Map();
  for (const jf of jsons) {
    try {
      jsonMap.set(jf.name, JSON.parse(await jf.text()));
    } catch {
      setStatus(`Skipped malformed JSON file: ${jf.name}`);
    }
  }

  const parsedBins = [];
  for (const bf of bins) {
    const buf = new Uint8Array(await bf.arrayBuffer());
    const meta = jsonMap.get(`${bf.name}.meta.json`) || null;
    const badJson = jsonMap.get(`${bf.name}.badpages.json`) || null;
    const geom = meta && meta.geometry
      ? {
          pageSize: meta.geometry.page_size || meta.geometry.pageSize || 0,
          spareSize: meta.geometry.spare_size || meta.geometry.spareSize || 0,
          pagesPerBlock: meta.geometry.pages_per_block || meta.geometry.pagesPerBlock || 0,
          totalBlocks: meta.geometry.total_blocks || meta.geometry.totalBlocks || 0,
          totalPages: meta.geometry.total_pages || meta.geometry.totalPages || 0,
          bbm: DEFAULT_BBM,
        }
      : null;
    parsedBins.push({
      name: bf.name,
      data: buf,
      meta,
      geom,
      badPages: badJson && Array.isArray(badJson.bad_pages) ? badJson.bad_pages : [],
      healedPages: [],
    });
  }
  return { parsedBins, jsonMap };
}

async function loadFilesBatch(files) {
  if (!files || !files.length) return;
  const { parsedBins, jsonMap } = await parseUploadedBatch(files);
  if (parsedBins.length) {
    const primary = parsedBins[0];
    // If sidecar names a catalog profile, adopt its BBM metadata automatically
    const profName = primary.meta && primary.meta.profile && primary.meta.profile.name;
    if (profName) {
      const hit = state.catalog.find((c) => c.name === profName);
      state.activeProfile = hit || null;
      if (hit && primary.geom) primary.geom.bbm = hit.bbm;
    } else if (!primary.geom) {
      // Avoid leaking a previously selected profile's OOB/BBM rules onto an unrelated dump.
      state.activeProfile = null;
    }
    await setActiveDump(primary);
    updateChipSummaryUi();
    for (const b of parsedBins) addRepairSlot(b);
    setStatus(`Loaded ${primary.name} (${fmtBytes(primary.data.length)}, ${primary.badPages.length} bad CRC page(s)).`);
  } else if (state.dump && jsonMap.size) {
    for (const [name, obj] of jsonMap) {
      if (name.endsWith(".meta.json") && obj.geometry) {
        state.dump.meta = obj;
        state.dump.geom = {
          pageSize: obj.geometry.page_size || 0,
          spareSize: obj.geometry.spare_size || 0,
          pagesPerBlock: obj.geometry.pages_per_block || 0,
          totalBlocks: obj.geometry.total_blocks || 0,
          bbm: state.activeProfile ? state.activeProfile.bbm : DEFAULT_BBM,
        };
      } else if (name.endsWith(".badpages.json") && Array.isArray(obj.bad_pages)) {
        state.dump.badPages = obj.bad_pages;
        state.dump.badPageSet = new Set(obj.bad_pages);
      }
    }
    await refreshAllViewsForDump();
    setStatus("Applied sidecar metadata to active dump.");
  }
}

$("btn-load-file").addEventListener("click", () => $("file-quick-input").click());
$("file-quick-input").addEventListener("change", async (e) => {
  const files = e.target.files;
  e.target.value = "";
  await loadFilesBatch(files);
});

$("btn-load-demo").addEventListener("click", async () => {
  const demo = generateDemoDump();
  state.activeProfile = null;
  state.bookmarks = [
    { offset: 0, label: "uImage" },
    { offset: 16 * 2176, label: "SquashFS" },
    { offset: 64 * 2176, label: "UBI# (BBM)" },
  ];
  await setActiveDump(demo);
  renderBookmarks();
  updateChipSummaryUi();
  setStatus(`Loaded synthetic demo dump (${fmtBytes(demo.data.length)}, 2 bad CRC pages, 4 signatures, 1 factory BBM).`);
});

// ---- WebSerial Actions ----
function ensureClockOption(hz) {
  const sel = $("cfg-clock");
  const val = String(hz);
  if (![...sel.options].some((o) => o.value === val)) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = hz >= 1e6 && hz % 1e6 === 0 ? `${hz / 1e6} MHz` : `${hz.toLocaleString()} Hz`;
    sel.appendChild(opt);
  }
  sel.value = val;
}

function applyCfgToForm(cfg) {
  state.cfg = cfg;
  ensureClockOption(cfg.clockHz);
  $("cfg-batch").value = String(cfg.batchPages);
  $("cfg-retries").value = String(cfg.maxRetries);
  $("cfg-quad").checked = cfg.quad;
  $("cfg-ecc").checked = cfg.eccOn;
  $("cfg-verify").checked = cfg.verify;
}

async function refreshDeviceInfoAndTelemetry() {
  const { info, cfg } = await serial.identify();
  state.info = info;
  if (cfg) applyCfgToForm(cfg);
  if (serial.lastTelemetry && Object.keys(serial.lastTelemetry).length) {
    updateTelemetryUi(serial.lastTelemetry);
  }
  updateChipSummaryUi();
  try {
    const { telemetry } = await serial.runMenuCommand(null, 2500);
    updateTelemetryUi(telemetry);
    renderBusDiagnostics();
  } catch {
    // Non-carrier boards or older firmware still work cleanly without menu telemetry.
  }
}

$("btn-connect").addEventListener("click", async () => {
  if (serial.connected) {
    await serial.disconnect();
    state.info = null;
    updateChipSummaryUi();
    updateConnectionUi();
    setStatus("Disconnected from USB-Serial.");
    return;
  }
  try {
    setStatus("Opening USB-Serial port at 921600 baud (auto-recovering menu/session if needed)...");
    await serial.connect(921600);
    updateConnectionUi();
    await refreshDeviceInfoAndTelemetry();
    setStatus(`Connected to ${(state.info && state.info.name) || "ESP32"} (session v${state.info.sessionVer}).`);
  } catch (err) {
    await serial.disconnect();
    updateConnectionUi();
    $("device-console-drawer").open = true;
    appendDeviceLog({ ts: new Date().toISOString().slice(11, 23), level: "error", text: err.message });
    setStatus(`Connection failed: ${err.message} (see Device console log below)`);
  }
});

$("btn-wifi-setup").addEventListener("click", () => {
  wifiDialog.showModal();
});
$("wifi-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!serial.connected) return;
  const ssid = $("wifi-ssid").value;
  const pass = $("wifi-pass").value;
  const port = $("wifi-port").value;
  try {
    setStatus("Saving WiFi settings to ESP32 NVS...");
    const res = await serial.configureWifi({
      ssid,
      password: pass || undefined,
      port,
    });
    if (res.telemetry) updateTelemetryUi(res.telemetry);
    wifiDialog.close();
    setStatus(res.ip ? `WiFi connected! IP: ${res.ip} (or esp-dumper.local).` : "WiFi settings saved (USB-only or check SSID/password in log).");
  } catch (err) {
    $("device-console-drawer").open = true;
    setStatus(`WiFi setup failed: ${err.message}`);
  }
});

$("btn-log-refresh-menu").addEventListener("click", async () => {
  try {
    const { telemetry } = await serial.runMenuCommand(null, 4000);
    updateTelemetryUi(telemetry);
    renderBusDiagnostics();
    setStatus("Menu telemetry refreshed.");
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

$("btn-bm-add").addEventListener("click", () => {
  if (!state.dump) return;
  const label = $("bm-label").value.trim() || `Offset`;
  state.bookmarks.push({ offset: state.selectedOffset || 0, label });
  $("bm-label").value = "";
  renderBookmarks();
  setStatus(`Bookmarked ${fmtHexOff(state.selectedOffset || 0)} (${label}).`);
});
$("btn-bm-export").addEventListener("click", () => {
  downloadBlob(
    `${state.dump ? state.dump.name : "dump"}.bookmarks.json`,
    JSON.stringify(state.bookmarks, null, 2),
    "application/json",
  );
});

$("strings-form").addEventListener("submit", (e) => {
  e.preventDefault();
  renderStringsTable();
});
$("strings-minlen").addEventListener("change", renderStringsTable);

$("btn-ident-refresh").addEventListener("click", async () => {
  try {
    setStatus("Querying device identity...");
    await refreshDeviceInfoAndTelemetry();
    setStatus(`Identified ${(state.info && state.info.name) || "device"}.`);
  } catch (err) {
    setStatus(`Identify failed: ${err.message}`);
  }
});

$("btn-refresh-tel").addEventListener("click", async () => {
  try {
    setStatus("Refreshing Carrier telemetry...");
    const { telemetry } = await serial.runMenuCommand(null, 3000);
    updateTelemetryUi(telemetry);
    setStatus("Telemetry updated.");
  } catch (err) {
    setStatus(`Telemetry refresh failed: ${err.message}`);
  }
});

$("btn-power-cycle").addEventListener("click", async () => {
  try {
    setStatus("Power-cycling target rail (700 ms)...");
    const { telemetry } = await serial.runMenuCommand("V", 5000);
    updateTelemetryUi(telemetry);
    setStatus(`Power-cycle complete${telemetry.vtgtMv != null ? `: V_TGT ${telemetry.vtgtMv} mV (${telemetry.railName})` : "."}`);
  } catch (err) {
    setStatus(`Power-cycle failed: ${err.message}`);
  }
});

$("btn-mute").addEventListener("click", async () => {
  try {
    const { telemetry } = await serial.runMenuCommand("Q", 3000);
    updateTelemetryUi(telemetry);
    setStatus(`Carrier buzzer: ${telemetry.muted ? "muted" : "on"}.`);
  } catch (err) {
    setStatus(`Buzzer toggle failed: ${err.message}`);
  }
});

$("cfg-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const cfg = await serial.applyConfig({
      clockHz: Number($("cfg-clock").value),
      batchPages: Number($("cfg-batch").value),
      maxRetries: Number($("cfg-retries").value),
      quad: $("cfg-quad").checked,
      eccOn: $("cfg-ecc").checked,
      verify: $("cfg-verify").checked,
    });
    applyCfgToForm(cfg);
    setStatus(`Config applied: ${(cfg.clockHz / 1e6).toFixed(0)} MHz, ${cfg.quad ? "quad" : "single"}, ECC ${cfg.eccOn ? "on" : "off"}.`);
  } catch (err) {
    setStatus(`Config error: ${err.message}`);
  }
});

$("btn-calibrate").addEventListener("click", async () => {
  try {
    setStatus("Running auto-clock calibration ladder (1..40 MHz)...");
    const { telemetry } = await serial.runMenuCommand("K", 15000);
    const box = $("cal-results");
    box.textContent = "";
    if (telemetry.calSteps && telemetry.calSteps.length) {
      box.hidden = false;
      for (const s of telemetry.calSteps) {
        box.appendChild(makeEl("span", `cal-chip ${s.pass ? "cal-pass" : "cal-fail"}`, `${s.mhz} MHz ${s.pass ? "PASS" : "FAIL"}`));
      }
    }
    if (telemetry.calBestHz) {
      ensureClockOption(telemetry.calBestHz);
      setStatus(`Auto-calibration selected ${(telemetry.calBestHz / 1e6).toFixed(0)} MHz.`);
    } else {
      setStatus("Calibration finished (check wiring if no step passed).");
    }
  } catch (err) {
    setStatus(`Calibration failed: ${err.message}`);
  }
});

async function runCapture(mode) {
  const copies = mode === "full" ? Number($("dump-copies").value) : 1;
  const startPage = Number($("range-start").value) || 0;
  const count = Number($("range-count").value) || 64;
  const prog = $("dump-progress");
  state.speedSamples = [];
  drawSpeedGraph();

  let lastRes = null;
  for (let c = 0; c < copies; c++) {
    const label = mode === "range" ? `Range peek (${count} pages)` : `Full dump ${c + 1}/${copies}`;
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
    const geom = {
      pageSize: res.geom.pageSize,
      spareSize: res.geom.spareSize,
      pagesPerBlock: res.geom.pagesPerBlock,
      totalBlocks: res.geom.totalBlocks,
      totalPages: res.geom.totalPages,
      bbm: state.activeProfile ? state.activeProfile.bbm : DEFAULT_BBM,
    };
    const name = mode === "range"
      ? `range_${startPage}_${count}.bin`
      : `dump_pass${c + 1}.bin`;
    const dumpObj = { name, data: res.data, geom, badPages: res.badPages, healedPages: [], meta: { geometry: res.geom } };
    lastRes = dumpObj;
    if (copies > 1) addRepairSlot(dumpObj);
  }
  if (lastRes) {
    await setActiveDump(lastRes);
    setStatus(`Capture complete: ${lastRes.name} (${lastRes.badPages.length} bad CRC page(s)).`);
  }
}

$("btn-dump").addEventListener("click", async () => {
  try {
    await runCapture("full");
  } catch (err) {
    setStatus(`Dump failed: ${err.message}`);
  }
});

$("btn-range").addEventListener("click", async () => {
  try {
    await runCapture("range");
  } catch (err) {
    setStatus(`Range peek failed: ${err.message}`);
  }
});

$("btn-heal").addEventListener("click", async () => {
  if (!state.dump || !state.dump.badPages.length) return;
  try {
    const pending = [...new Set(state.dump.badPages)].sort((a, b) => a - b);
    setStatus(`Healing ${pending.length} bad page(s) via batched 'X' (max ${REREAD_MAX}/batch)...`);
    const res = await serial.streamPages({
      mode: "reread",
      pageIndices: pending,
      onPage: (pageIdx, pageBytes, ok) => {
        if (ok) {
          state.dump.data.set(pageBytes, pageIdx * state.dump.geom.pageSize);
          state.dump.healedPages.push(pageIdx);
        }
      },
      onProgress: ({ done, total, mbps }) => {
        $("dump-progress").max = total || 1;
        $("dump-progress").value = done;
        $("dump-progress-text").textContent = `${done} / ${total} healed`;
        $("dump-speed-text").textContent = `${mbps.toFixed(2)} MB/s`;
      },
    });
    state.dump.badPages = res.stillBad;
    state.dump.badPageSet = new Set(res.stillBad);
    await refreshAllViewsForDump();
    updateConnectionUi();
    setStatus(`Heal complete: ${res.recovered.length}/${pending.length} recovered (${res.stillBad.length} still bad).`);
  } catch (err) {
    setStatus(`Heal failed: ${err.message}`);
  }
});

$("btn-dl-bin").addEventListener("click", () => {
  if (state.dump) downloadBlob(state.dump.name || "flash_dump.bin", state.dump.data);
});
$("btn-dl-meta").addEventListener("click", () => {
  if (!state.dump) return;
  const g = activeGeom();
  const payload = {
    geometry: {
      page_size: g.pageSize,
      spare_size: g.spareSize,
      pages_per_block: g.pagesPerBlock,
      total_blocks: g.totalBlocks,
      total_pages: g.pageSize ? Math.floor(state.dump.data.length / g.pageSize) : 0,
    },
    profile: state.activeProfile ? { name: state.activeProfile.name } : undefined,
    bad_page_count: state.dump.badPages.length,
    sha256: state.dump.sha256,
  };
  downloadBlob(`${state.dump.name}.meta.json`, JSON.stringify(payload, null, 2), "application/json");
});
$("btn-dl-bad").addEventListener("click", () => {
  if (!state.dump) return;
  downloadBlob(`${state.dump.name}.badpages.json`, JSON.stringify({ bad_pages: state.dump.badPages }, null, 2), "application/json");
});

// ---- Canvases: Speed Graph, Page Heatmap, Shannon Entropy Map ----
function drawSpeedGraph() {
  const canvas = $("speed-canvas");
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = cssVar("--elev", "#1c2430");
  ctx.fillRect(0, 0, w, h);
  if (!state.speedSamples.length) return;

  const maxVal = Math.max(0.5, ...state.speedSamples) * 1.15;
  ctx.strokeStyle = cssVar("--accent", "#2d9cdb");
  ctx.lineWidth = 2;
  ctx.beginPath();
  state.speedSamples.forEach((v, i) => {
    const x = state.speedSamples.length === 1 ? w : (i / (state.speedSamples.length - 1)) * (w - 8) + 4;
    const y = h - 6 - (v / maxVal) * (h - 14);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

function drawHeatmap() {
  const canvas = $("heatmap-canvas");
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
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
  state.heatmapGrid = { totalPages, cols, rows, cw, ch, pageSize: g.pageSize, pagesPerBlock: g.pagesPerBlock };

  const badSet = new Set(dump.badPages || []);
  const healedSet = new Set(dump.healedPages || []);
  const cOk = cssVar("--ok", "#27ae60");
  const cWarn = cssVar("--warn", "#e2a03f");
  const cBad = cssVar("--bad", "#e05252");

  // Paint baseline healthy field, then overlay healed/bad pages for O(bad) speed on 131k-page chips
  ctx.fillStyle = cOk;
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
    `${totalPages.toLocaleString()} pages · ${healedSet.size} healed · ${badSet.size} CRC bad. Click any cell to inspect that page in Hex.`;
  $("badpages-preview").textContent = badSet.size
    ? `Bad pages: ${[...badSet].sort((a, b) => a - b).slice(0, 24).join(", ")}${badSet.size > 24 ? "…" : ""}`
    : "";
}

$("heatmap-canvas").addEventListener("mousemove", (e) => {
  const grid = state.heatmapGrid;
  const tip = $("heatmap-tooltip");
  if (!grid || !state.dump) { tip.hidden = true; return; }
  const r = e.currentTarget.getBoundingClientRect();
  const x = (e.clientX - r.left) * (e.currentTarget.width / r.width);
  const y = (e.clientY - r.top) * (e.currentTarget.height / r.height);
  const col = Math.floor(x / grid.cw);
  const row = Math.floor(y / grid.ch);
  const p = row * grid.cols + col;
  if (p < 0 || p >= grid.totalPages) { tip.hidden = true; return; }
  const blk = grid.pagesPerBlock > 0 ? Math.floor(p / grid.pagesPerBlock) : 0;
  const badSet = state.dump.badPageSet || new Set(state.dump.badPages || []);
  const status = badSet.has(p) ? "CRC BAD"
    : state.dump.healedPages.includes(p) ? "HEALED" : "CRC OK";
  tip.textContent = `Page ${p} · Block ${blk} · ${fmtHexOff(p * grid.pageSize)} · ${status}`;
  tip.hidden = false;
});
$("heatmap-canvas").addEventListener("mouseleave", () => { $("heatmap-tooltip").hidden = true; });
$("heatmap-canvas").addEventListener("click", (e) => {
  const grid = state.heatmapGrid;
  if (!grid) return;
  const r = e.currentTarget.getBoundingClientRect();
  const x = (e.clientX - r.left) * (e.currentTarget.width / r.width);
  const y = (e.clientY - r.top) * (e.currentTarget.height / r.height);
  const p = Math.floor(y / grid.ch) * grid.cols + Math.floor(x / grid.cw);
  if (p >= 0 && p < grid.totalPages) jumpToHexOffset(p * grid.pageSize);
});

function drawEntropyMap() {
  const canvas = $("entropy-canvas");
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = cssVar("--elev", "#1c2430");
  ctx.fillRect(0, 0, w, h);

  const triage = state.triage;
  if (!triage || !triage.entropySeries.length) return;
  const padL = 32;
  const padB = 18;
  const padT = 10;
  const plotW = w - padL - 10;
  const plotH = h - padT - padB;
  const yFor = (ent) => padT + plotH * (1 - ent / 8);

  // Horizontal threshold guides
  ctx.font = "11px monospace";
  ctx.fillStyle = cssVar("--muted", "#8f9baa");
  ctx.strokeStyle = cssVar("--border", "#283342");
  ctx.setLineDash([4, 4]);
  for (const thr of [0.5, 5.5, 7.2]) {
    const y = yFor(thr);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - 10, y);
    ctx.stroke();
    ctx.fillText(thr.toFixed(1), 4, y + 4);
  }
  ctx.setLineDash([]);

  // Signature vertical markers
  ctx.strokeStyle = cssVar("--warn", "#e2a03f");
  ctx.lineWidth = 1;
  for (const s of triage.signatures) {
    const x = padL + (s.offset / triage.size) * plotW;
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
  }

  // Entropy waveform
  const series = triage.entropySeries;
  ctx.strokeStyle = cssVar("--accent", "#2d9cdb");
  ctx.lineWidth = 2;
  ctx.beginPath();
  series.forEach((b, i) => {
    const x = series.length === 1 ? padL + plotW / 2 : padL + (i / (series.length - 1)) * plotW;
    const y = yFor(b.entropy);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

$("entropy-canvas").addEventListener("mousemove", (e) => {
  const triage = state.triage;
  const tip = $("entropy-tooltip");
  if (!triage || !triage.entropySeries.length) { tip.hidden = true; return; }
  const r = e.currentTarget.getBoundingClientRect();
  const x = (e.clientX - r.left) * (e.currentTarget.width / r.width);
  const ratio = Math.max(0, Math.min(1, (x - 32) / (e.currentTarget.width - 42)));
  const idx = Math.min(triage.entropySeries.length - 1, Math.floor(ratio * triage.entropySeries.length));
  const b = triage.entropySeries[idx];
  tip.textContent = `${fmtHexOff(b.offset)} · ${b.entropy.toFixed(2)} b/B · ${b.erasedPct.toFixed(0)}% 0xFF`;
  tip.hidden = false;
});
$("entropy-canvas").addEventListener("mouseleave", () => { $("entropy-tooltip").hidden = true; });
$("entropy-canvas").addEventListener("click", (e) => {
  const triage = state.triage;
  if (!triage || !triage.size) return;
  const r = e.currentTarget.getBoundingClientRect();
  const x = (e.clientX - r.left) * (e.currentTarget.width / r.width);
  const ratio = Math.max(0, Math.min(1, (x - 32) / (e.currentTarget.width - 42)));
  jumpToHexOffset(Math.floor(ratio * triage.size));
});

function redrawCanvases() {
  drawSpeedGraph();
  drawHeatmap();
  drawEntropyMap();
}

// ---- Hex Toolbar Actions ----
$("btn-jump-off").addEventListener("click", () => {
  const off = parseFlexInt($("hex-jump-off").value);
  if (!Number.isFinite(off) || off < 0) {
    setStatus("Enter a valid hex (0x1000) or decimal byte offset.");
    return;
  }
  hexView.jumpToOffset(off);
});
$("btn-jump-page").addEventListener("click", () => {
  const p = Number($("hex-jump-page").value);
  if (!activeGeom().pageSize) { setStatus("Load a chip profile or .meta.json to jump by page."); return; }
  hexView.jumpToPage(p);
});
$("btn-jump-blk").addEventListener("click", () => {
  const b = Number($("hex-jump-blk").value);
  if (!activeGeom().pagesPerBlock) { setStatus("Load a chip profile or .meta.json to jump by block."); return; }
  hexView.jumpToBlock(b);
});
$("btn-hex-find").addEventListener("click", () => {
  if (!state.dump) return;
  try {
    const needle = parseSearchBytes($("hex-search").value, $("hex-search-mode").value);
    if (!needle.length) return;
    let idx = findPattern(state.dump.data, needle, state.searchCursor);
    if (idx < 0 && state.searchCursor > 0) idx = findPattern(state.dump.data, needle, 0);
    if (idx >= 0) {
      state.searchCursor = idx + 1;
      hexView.jumpToOffset(idx);
      setStatus(`Found match at ${fmtHexOff(idx)}.`);
    } else {
      setStatus("Pattern not found in dump.");
    }
  } catch (err) {
    setStatus(err.message);
  }
});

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
function addRepairSlot(slot) {
  if (state.repairSlots.length >= MAX_REPAIR_SLOTS) {
    setStatus(`Maximum ${MAX_REPAIR_SLOTS} repair slots reached.`);
    return;
  }
  state.repairSlots.push(slot);
  renderRepairSlots();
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
      renderRepairSlots();
    });
    li.appendChild(info);
    li.appendChild(rm);
    ul.appendChild(li);
  });
  $("btn-clear-repair").disabled = state.repairSlots.length === 0;
  $("btn-run-repair").disabled = state.repairSlots.length < 2;
}

$("btn-add-repair").addEventListener("click", () => $("repair-files-input").click());
$("repair-files-input").addEventListener("change", async (e) => {
  if (!e.target.files || !e.target.files.length) return;
  const { parsedBins } = await parseUploadedBatch(e.target.files);
  e.target.value = "";
  for (const b of parsedBins) addRepairSlot(b);
});
$("btn-clear-repair").addEventListener("click", () => {
  state.repairSlots = [];
  state.repairResult = null;
  renderRepairSlots();
  $("diff-tbody").textContent = "";
  $("repair-summary").textContent = "Add at least two equal-sized dumps and click Compare & repair.";
  $("btn-load-repaired").disabled = true;
  $("btn-dl-repaired").disabled = true;
  $("btn-dl-report").disabled = true;
});

const dropzone = $("repair-dropzone");
dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("drag-over"); });
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag-over"));
dropzone.addEventListener("drop", async (e) => {
  e.preventDefault();
  dropzone.classList.remove("drag-over");
  if (!e.dataTransfer.files.length) return;
  const { parsedBins } = await parseUploadedBatch(e.dataTransfer.files);
  for (const b of parsedBins) addRepairSlot(b);
});

$("btn-run-repair").addEventListener("click", () => {
  try {
    const g = activeGeom();
    const strategy = $("repair-strategy").value;
    const ps = g.pageSize || (state.repairSlots[0].geom ? state.repairSlots[0].geom.pageSize : 0);
    const res = repairDumps(state.repairSlots, { pageSize: ps, strategy });
    state.repairResult = res;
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
      btn.addEventListener("click", () => jumpToHexOffset(s.offset));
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
  const g = activeGeom();
  const fallbackGeom = state.repairSlots[0] && state.repairSlots[0].geom ? state.repairSlots[0].geom : g;
  await setActiveDump({
    name: "repaired.bin",
    data: state.repairResult.repairedData,
    geom: g.pageSize ? g : fallbackGeom,
    badPages: [],
    healedPages: [],
  });
  setStatus("Loaded repaired binary as active dump.");
});
$("btn-dl-repaired").addEventListener("click", () => {
  if (state.repairResult) downloadBlob("repaired.bin", state.repairResult.repairedData);
});
$("btn-dl-report").addEventListener("click", () => {
  if (state.repairResult) downloadBlob("comparison_report.txt", state.repairResult.reportText, "text/plain");
});

// ---- Triage & Carve ----
$("btn-run-triage").addEventListener("click", () => refreshAllViewsForDump());
$("btn-dl-triage").addEventListener("click", () => {
  if (!state.triage || !state.dump) return;
  downloadBlob(`${state.dump.name}.triage.json`, JSON.stringify({
    name: state.dump.name,
    sha256: state.dump.sha256,
    ...state.triage,
  }, null, 2), "application/json");
});

function openCarveDialog(offset = 0, label = "slice") {
  $("carve-start").value = fmtHexOff(offset);
  const avail = state.dump ? Math.max(0, state.dump.data.length - offset) : 0;
  $("carve-length").value = String(Math.min(avail, 65536));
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
  if (!Number.isFinite(off) || !Number.isFinite(len) || off < 0 || len <= 0) {
    setStatus("Enter valid start offset and positive length.");
    return;
  }
  const slice = carveSlice(state.dump.data, off, len);
  const name = $("carve-name").value.trim() || "carved_slice.bin";
  downloadBlob(name, slice);
  carveDialog.close();
  setStatus(`Carved ${slice.length.toLocaleString()} bytes from ${fmtHexOff(off)} -> ${name}.`);
});

// ---- Target UART Console ----
function appendUartText(chunk) {
  let str = typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true });
  if ($("uart-ts").checked && str.length) {
    const stamp = new Date().toISOString().slice(11, 23);
    str = str.replace(/\n/g, `\n[${stamp}] `);
    if (state.uartLineStart) str = `[${stamp}] ` + str;
    state.uartLineStart = str.endsWith("\n");
  }
  state.uartText += str;
  if (state.uartText.length > UART_MAX_CHARS) {
    state.uartText = state.uartText.slice(state.uartText.length - UART_MAX_CHARS);
  }
  if (!state.uartRaf) {
    state.uartRaf = requestAnimationFrame(() => {
      state.uartRaf = 0;
      const log = $("uart-log");
      log.textContent = state.uartText;
      if ($("uart-scroll").checked) log.scrollTop = log.scrollHeight;
    });
  }
}

$("btn-uart-enter").addEventListener("click", async () => {
  try {
    setStatus("Entering Target UART bridge ('U')...");
    await serial.enterUartBridge(
      (chunk) => appendUartText(chunk),
      (err) => setStatus(`UART stream error: ${err.message}`),
    );
    updateConnectionUi();
    setStatus("Target UART bridge active (115200 8N1). Click Exit (Ctrl+]) to return.");
  } catch (err) {
    updateConnectionUi();
    setStatus(`Failed to enter UART bridge: ${err.message}`);
  }
});

$("btn-uart-exit").addEventListener("click", async () => {
  try {
    await serial.exitUartBridge();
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
  const text = $("uart-input").value;
  const eolRaw = $("uart-eol").value;
  const eol = eolRaw === "\\r\\n" ? "\r\n" : eolRaw === "\\n" ? "\n" : eolRaw === "\\r" ? "\r" : "";
  await serial.writeUart(enc.encode(text + eol));
  $("uart-input").value = "";
});

$("btn-uart-ctrlc").addEventListener("click", async () => {
  if (serial.inUartBridge) await serial.writeUart(new Uint8Array([0x03]));
});
$("btn-uart-clear").addEventListener("click", () => {
  state.uartText = "";
  state.uartLineStart = true;
  $("uart-log").textContent = "";
});
$("btn-uart-export").addEventListener("click", () => {
  downloadBlob("uart_console_log.txt", state.uartText, "text/plain");
});

// ---- Global drag-and-drop & keyboard shortcuts ----
let dragDepth = 0;
const dropOverlay = $("global-drop-overlay");
window.addEventListener("dragenter", (e) => {
  if (!e.dataTransfer || !e.dataTransfer.types.includes("Files")) return;
  dragDepth++;
  dropOverlay.hidden = false;
});
window.addEventListener("dragover", (e) => {
  if (!e.dataTransfer || !e.dataTransfer.types.includes("Files")) return;
  e.preventDefault();
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlay.hidden = true;
});
window.addEventListener("drop", async (e) => {
  if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
  if (e.target.closest && e.target.closest("#repair-dropzone")) {
    dragDepth = 0;
    dropOverlay.hidden = true;
    return;
  }
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  await loadFilesBatch(e.dataTransfer.files);
});

window.addEventListener("keydown", (e) => {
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
    const active = tabs.find((t) => t.getAttribute("aria-selected") === "true");
    const map = {
      "tab-identify": "db-search",
      "tab-hex": "hex-search",
      "tab-triage": "strings-filter",
    };
    const targetId = active && map[active.id];
    if (targetId) {
      e.preventDefault();
      $(targetId).focus();
    }
  }
});

// ---- Init ----
if (!("serial" in navigator)) {
  $("browser-warning").hidden = false;
  $("btn-connect").disabled = true;
}
renderBusDiagnostics();
renderBookmarks();
updateConnectionUi();
loadCatalog();
