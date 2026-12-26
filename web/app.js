import {
  FLAG_PAGECRC,
  HEADER_SIZE,
  REREAD_MAX,
  RESP_MAGIC,
  classifyOddBlocks,
  crc32,
  decodeNrsp,
  packCfgRequest,
  packRangeRequest,
  packRereadRequest,
  parseCfgReply,
  parseHeader,
  parseInfo,
  scanSignatures,
  shannonEntropy,
  toHex,
} from "./protocol.js";

const $ = (id) => document.getElementById(id);

let port = null;
let reader = null;
let writer = null;
let rxBuf = new Uint8Array(0);
let lastDump = null; // { data, geom, badPages, info }

function setStatus(msg) {
  $("status").textContent = msg;
}

function appendRx(chunk) {
  const next = new Uint8Array(rxBuf.length + chunk.length);
  next.set(rxBuf, 0);
  next.set(chunk, rxBuf.length);
  rxBuf = next;
}

async function readExact(n) {
  while (rxBuf.length < n) {
    const { value, done } = await reader.read();
    if (done) throw new Error("Serial link closed");
    if (value && value.length) appendRx(value);
  }
  const out = rxBuf.slice(0, n);
  rxBuf = rxBuf.slice(n);
  return out;
}

async function writeBytes(bytes) {
  await writer.write(bytes);
}

async function readNrsp(prefix = new Uint8Array(0)) {
  const hdr = new Uint8Array(8);
  hdr.set(prefix, 0);
  if (prefix.length < 8) hdr.set(await readExact(8 - prefix.length), prefix.length);
  const len = new DataView(hdr.buffer).getUint16(6, true);
  const rest = await readExact(len + 4);
  const full = new Uint8Array(8 + rest.length);
  full.set(hdr, 0);
  full.set(rest, 8);
  return decodeNrsp(full);
}

async function readHeaderOrRefusal() {
  const first = await readExact(4);
  const isNrsp = first.every((b, i) => b === RESP_MAGIC[i]);
  if (isNrsp) {
    const resp = await readNrsp(first);
    throw new Error(`Device refused '${resp.cmd}': ${resp.errorName}`);
  }
  const rest = await readExact(HEADER_SIZE - 4);
  const hdr = new Uint8Array(HEADER_SIZE);
  hdr.set(first, 0);
  hdr.set(rest, 4);
  return parseHeader(hdr);
}

function setConnected(connected) {
  $("btn-apply-cfg").disabled = !connected;
  $("btn-dump").disabled = !connected;
  $("btn-range").disabled = !connected;
  $("btn-heal").disabled = !connected || !lastDump || !lastDump.badPages.length;
  $("btn-connect").textContent = connected ? "Disconnect" : "Connect USB-Serial";
}

function updateChipUi(info) {
  $("chip-name").textContent = info.name || "—";
  $("chip-family").textContent = info.family;
  $("chip-state").textContent = info.state;
  const fmtId = (a) => a.map((b) => "0x" + b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
  $("chip-id").textContent = fmtId(info.id) + (info.norId ? ` / ${fmtId(info.norId)}` : "");
  $("chip-ver").textContent = `v${info.sessionVer} / schema v${info.schemaVer}`;
}

async function runStream(requestBytes, label) {
  await writeBytes(requestBytes);
  const geom = await readHeaderOrRefusal();
  const data = new Uint8Array(geom.totalPages * geom.pageSize);
  const badPages = [];
  const prog = $("dump-progress");
  prog.max = geom.totalPages || 1;
  prog.value = 0;

  const framed = Boolean(geom.flags & FLAG_PAGECRC);
  for (let p = 0; p < geom.totalPages; p++) {
    const rec = await readExact(geom.pageSize + (framed ? 4 : 0));
    const page = rec.subarray(0, geom.pageSize);
    if (framed) {
      const rxCrc = new DataView(rec.buffer, rec.byteOffset + geom.pageSize, 4).getUint32(0, true);
      if (crc32(page) !== rxCrc) badPages.push(p);
    }
    data.set(page, p * geom.pageSize);
    if ((p & 31) === 0 || p + 1 === geom.totalPages) {
      prog.value = p + 1;
      $("dump-progress-text").textContent = `${p + 1} / ${geom.totalPages} pages`;
    }
  }
  setStatus(`${label} complete: ${geom.totalPages} pages (${badPages.length} bad CRC).`);
  return { data, geom, badPages };
}

async function updateTriage(dump) {
  $("tri-size").textContent = `${dump.data.length.toLocaleString()} bytes`;
  const digest = await crypto.subtle.digest("SHA-256", dump.data);
  $("tri-sha").textContent = toHex(new Uint8Array(digest));
  $("tri-entropy").textContent = `${shannonEntropy(dump.data).toFixed(3)} bits/byte`;
  $("tri-bad").textContent = dump.badPages.length
    ? `${dump.badPages.length} (${dump.badPages.slice(0, 12).join(", ")})`
    : "0 (clean)";
  if (dump.geom.pagesPerBlock > 0 && dump.data.length >= dump.geom.pageSize * dump.geom.pagesPerBlock * 2) {
    const pc = classifyOddBlocks(dump.data, dump.geom.pageSize, dump.geom.pagesPerBlock);
    $("tri-planes").textContent = pc.affected.length
      ? `AFFECTED (${pc.affected.length} odd blocks mirror previous block)`
      : `clean (${pc.clean.length} clean, ${pc.inconclusive.length} erased)`;
  } else {
    $("tri-planes").textContent = "n/a (slice too small)";
  }
  const sigs = scanSignatures(dump.data);
  $("tri-sigs").textContent = sigs.length
    ? sigs.slice(0, 10).map((s) => `${s.name}@0x${s.offset.toString(16)}`).join(", ")
    : "none at aligned offsets";

  $("btn-dl-bin").disabled = false;
  $("btn-dl-meta").disabled = false;
  $("btn-dl-bad").disabled = !dump.badPages.length;
  $("btn-heal").disabled = !port || !dump.badPages.length;
}

function downloadBlob(filename, content, mime = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

async function disconnect() {
  try { if (reader) await reader.cancel(); } catch {}
  try { if (writer) writer.releaseLock(); } catch {}
  try { if (reader) reader.releaseLock(); } catch {}
  try { if (port) await port.close(); } catch {}
  port = null; reader = null; writer = null; rxBuf = new Uint8Array(0);
  setConnected(false);
}

async function connect() {
  if (port) {
    await disconnect();
    setStatus("Disconnected.");
    return;
  }
  try {
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: 921600 });
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
    rxBuf = new Uint8Array(0);

    setStatus("Sending NBIN binary knock...");
    await writeBytes(new TextEncoder().encode("NBIN"));
    const ack = new TextDecoder().decode(await readExact(4));
    if (ack !== "NOK!") throw new Error(`Unexpected knock reply: ${ack}`);

    await writeBytes(new Uint8Array([0x49])); // 'I'
    const resp = await readNrsp();
    if (resp.status !== 0) throw new Error(`INFO failed: ${resp.errorName}`);
    const info = parseInfo(resp.payload);
    updateChipUi(info);

    if (info.sessionVer >= 5) {
      await writeBytes(packCfgRequest());
      const cfgResp = await readNrsp();
      if (cfgResp.status === 0) {
        const cfg = parseCfgReply(cfgResp.payload);
        $("cfg-clock").value = String(cfg.clockHz);
        $("cfg-batch").value = String(cfg.batchPages);
        $("cfg-quad").checked = cfg.quad;
        $("cfg-ecc").checked = cfg.eccOn;
        $("cfg-verify").checked = cfg.verify;
      }
    }
    setConnected(true);
    setStatus(`Connected to ${info.name || "ESP32"} (session v${info.sessionVer}).`);
  } catch (err) {
    await disconnect();
    setStatus(`Connection failed: ${err.message}`);
  }
}

$("btn-connect").addEventListener("click", connect);

$("cfg-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const req = packCfgRequest({
      clockHz: Number($("cfg-clock").value),
      batchPages: Number($("cfg-batch").value),
      quad: $("cfg-quad").checked,
      eccOn: $("cfg-ecc").checked,
      verify: $("cfg-verify").checked,
    });
    await writeBytes(req);
    const resp = await readNrsp();
    if (resp.status !== 0) throw new Error(resp.errorName);
    const cfg = parseCfgReply(resp.payload);
    setStatus(`Config applied: ${cfg.clockHz} Hz, ${cfg.quad ? "quad" : "single"}, ECC ${cfg.eccOn ? "on" : "off"}.`);
  } catch (err) {
    setStatus(`Config error: ${err.message}`);
  }
});

$("btn-dump").addEventListener("click", async () => {
  try {
    setConnected(false);
    setStatus("Streaming full dump ('G')...");
    lastDump = await runStream(new Uint8Array([0x47]), "Full dump");
    await updateTriage(lastDump);
  } catch (err) {
    setStatus(`Dump failed: ${err.message}`);
  } finally {
    await disconnect();
  }
});

$("btn-range").addEventListener("click", async () => {
  try {
    const start = Number($("range-start").value);
    const count = Number($("range-count").value);
    setConnected(false);
    setStatus(`Reading ${count} page(s) starting at ${start}...`);
    lastDump = await runStream(packRangeRequest(start, count), "Range peek");
    await updateTriage(lastDump);
  } catch (err) {
    setStatus(`Range peek failed: ${err.message}`);
  } finally {
    await disconnect();
  }
});

$("btn-heal").addEventListener("click", async () => {
  if (!lastDump || !lastDump.badPages.length) return;
  try {
    setConnected(false);
    const pending = [...new Set(lastDump.badPages)].sort((a, b) => a - b);
    const stillBad = [];
    for (let i = 0; i < pending.length; i += REREAD_MAX) {
      const batch = pending.slice(i, i + REREAD_MAX);
      await writeBytes(packRereadRequest(batch));
      const geom = await readHeaderOrRefusal();
      for (const idx of batch) {
        const rec = await readExact(geom.pageSize + 4);
        const page = rec.subarray(0, geom.pageSize);
        const rxCrc = new DataView(rec.buffer, rec.byteOffset + geom.pageSize, 4).getUint32(0, true);
        if (crc32(page) === rxCrc) lastDump.data.set(page, idx * geom.pageSize);
        else stillBad.push(idx);
      }
    }
    lastDump.badPages = stillBad;
    setStatus(`Heal complete: ${pending.length - stillBad.length}/${pending.length} recovered.`);
    await updateTriage(lastDump);
  } catch (err) {
    setStatus(`Heal failed: ${err.message}`);
  } finally {
    await disconnect();
  }
});

$("btn-dl-bin").addEventListener("click", () => {
  if (lastDump) downloadBlob("flash_dump.bin", lastDump.data);
});
$("btn-dl-meta").addEventListener("click", () => {
  if (lastDump) downloadBlob("flash_dump.bin.meta.json", JSON.stringify({ geometry: lastDump.geom, bad_page_count: lastDump.badPages.length }, null, 2), "application/json");
});
$("btn-dl-bad").addEventListener("click", () => {
  if (lastDump) downloadBlob("flash_dump.bin.badpages.json", JSON.stringify({ bad_pages: lastDump.badPages }, null, 2), "application/json");
});

if (!("serial" in navigator)) {
  $("browser-warning").hidden = false;
  $("btn-connect").disabled = true;
}
