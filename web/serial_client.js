// Multi-transport session controller for OpenFlash Studio.
// Supports:
//   - Direct USB WebSerial (`webserial`): persistent port, NBIN/NOK! + ASCII menu + UART
//   - Companion Bridge Serial (`bridge-serial`): /ws/serial WebSocket, NBIN/NOK! + menu + UART
//   - Companion Bridge WiFi TCP (`bridge-tcp`): per-operation /ws/tcp WebSocket, direct Session v5 (no NBIN)
// Also keeps `attachStreams(readable, writable)` for deterministic Node unit tests.

import {
  FLAG_PAGECRC,
  HEADER_SIZE,
  REREAD_MAX,
  RESP_MAGIC,
  crc32,
  decodeNrsp,
  packArmRequest,
  packCfgRequest,
  packPushRequest,
  packRangeRequest,
  packRereadRequest,
  packSessionClose,
  parseCfgReply,
  parseHeader,
  parseInfo,
  parsePinDiagText,
  parsePushEcho,
  parseTelemetryText,
  validateProfileBlob,
} from "./protocol.js";

const ENC = new TextEncoder();
const DEC = new TextDecoder();

class WebSocketChannel {
  constructor(url, { wsFactory, onClose } = {}) {
    this.url = url;
    this._wsFactory = wsFactory || ((u) => new WebSocket(u));
    this._onClose = onClose || null;
    this.ws = null;
    this.queue = [];
    this.waiter = null;
    this.closed = false;
    this.closeCode = 0;
    this.closeReason = "";
  }

  open(timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = this._wsFactory(this.url);
      ws.binaryType = "arraybuffer";
      this.ws = ws;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch {}
          reject(new Error(`Bridge WebSocket timed out (${timeoutMs} ms)`));
        }
      }, timeoutMs);

      ws.onopen = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };

      ws.onmessage = (ev) => {
        let u8;
        if (ev.data instanceof Uint8Array) u8 = ev.data;
        else if (ev.data instanceof ArrayBuffer) u8 = new Uint8Array(ev.data);
        else if (typeof ev.data === "string") u8 = ENC.encode(ev.data);
        else return;
        if (!u8.length) return;
        if (this.waiter) {
          const w = this.waiter;
          this.waiter = null;
          w.resolve(u8);
        } else {
          this.queue.push(u8);
        }
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("Bridge WebSocket connection error"));
        }
      };

      ws.onclose = (ev) => {
        this.closed = true;
        this.closeCode = ev ? ev.code : 1006;
        this.closeReason = (ev && ev.reason) || "";
        const errMsg = this.closeReason
          ? `Bridge link closed (${this.closeCode}: ${this.closeReason})`
          : `Bridge link closed (${this.closeCode})`;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(errMsg));
          return;
        }
        if (this.waiter) {
          const w = this.waiter;
          this.waiter = null;
          w.reject(new Error(errMsg));
        }
        if (this._onClose) this._onClose(this.closeCode, this.closeReason);
      };
    });
  }

  readChunk(timeoutMs = 5000) {
    if (this.queue.length > 0) {
      return Promise.resolve(this.queue.shift());
    }
    if (this.closed) {
      const msg = this.closeReason
        ? `Bridge link closed (${this.closeCode}: ${this.closeReason})`
        : "Serial link closed";
      return Promise.reject(new Error(msg));
    }
    return new Promise((resolve, reject) => {
      let timer = null;
      const entry = {
        resolve: (val) => {
          if (timer !== null) clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          if (timer !== null) clearTimeout(timer);
          reject(err);
        },
      };
      this.waiter = entry;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.waiter === entry) {
            this.waiter = null;
            reject(new Error(`Serial timeout after ${timeoutMs} ms`));
          }
        }, timeoutMs);
      }
    });
  }

  write(bytes) {
    if (!this.ws || this.closed) {
      return Promise.reject(new Error("Serial link closed"));
    }
    this.ws.send(bytes);
    return Promise.resolve();
  }

  cancelRead() {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(new Error("Read aborted"));
    }
  }

  close() {
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(new Error("Serial link closed"));
    }
    if (this.ws) {
      try { this.ws.close(1000, "client close"); } catch {}
      this.ws = null;
    }
  }
}

export class SerialClient {
  constructor({ onLog, onDisconnect } = {}) {
    this.port = null;
    this.reader = null;
    this.writer = null;
    this._wsChan = null;
    this._tcpTarget = null; // { wsBase, host, port, wsFactory }
    this.transportKind = "none"; // "none" | "webserial" | "bridge-serial" | "bridge-tcp"
    this.transportLabel = "Offline Workbench";
    this.rxBuf = new Uint8Array(0);
    this.inUartBridge = false;
    this.lastTelemetry = {};
    this._uartStop = false;
    this._uartLoop = null;
    this._busy = false;
    this._onLog = typeof onLog === "function" ? onLog : null;
    this._onDisconnect = typeof onDisconnect === "function" ? onDisconnect : null;

    this._handleSerialDisconnect = (ev) => {
      if (this.port && ev && ev.target === this.port) {
        this._log("warn", "USB-Serial device unplugged.");
        this.disconnect({ notify: true });
      }
    };
  }

  _log(level, text) {
    if (this._onLog) {
      this._onLog({
        ts: new Date().toISOString().slice(11, 23),
        level,
        text: String(text),
      });
    }
  }

  get connected() {
    if (this.transportKind === "bridge-tcp") return this._tcpTarget !== null;
    return this.port !== null || this._wsChan !== null || (this.reader !== null && this.writer !== null);
  }

  get capabilities() {
    const conn = this.connected;
    const isSerial = this.transportKind === "webserial" ||
      this.transportKind === "bridge-serial" ||
      (this.transportKind === "none" && this.reader !== null && this.writer !== null);
    return {
      binarySession: conn,
      serialMenu: conn && isSerial,
      uartBridge: conn && isSerial,
    };
  }

  attachStreams(readable, writable) {
    this.port = null;
    this._wsChan = null;
    this._tcpTarget = null;
    this.transportKind = "webserial";
    this.transportLabel = "USB WebSerial";
    this.reader = readable.getReader();
    this.writer = writable.getWriter();
    this.rxBuf = new Uint8Array(0);
    this.inUartBridge = false;
    this._busy = false;
  }

  async connect(baudRate = 921600) {
    if (!("serial" in navigator)) {
      throw new Error("WebSerial is unavailable in this browser");
    }
    if (this.connected) await this.disconnect();
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate });
    this.port = port;
    this.reader = port.readable.getReader();
    this.writer = port.writable.getWriter();
    this.transportKind = "webserial";
    this.transportLabel = "USB WebSerial";
    this.rxBuf = new Uint8Array(0);
    this.inUartBridge = false;
    this.lastTelemetry = {};
    if (navigator.serial && navigator.serial.addEventListener) {
      navigator.serial.addEventListener("disconnect", this._handleSerialDisconnect);
    }
    this._log("info", `Opened USB-Serial port @ ${baudRate} baud.`);
  }

  async connectBridgeSerial({ wsBase, port, baud = 921600, wsFactory } = {}) {
    if (!port) throw new Error("Select a serial port to open via bridge");
    if (this.connected) await this.disconnect();
    const url = `${wsBase.replace(/\/$/, "")}/ws/serial?port=${encodeURIComponent(port)}&baud=${encodeURIComponent(String(baud))}`;
    const chan = new WebSocketChannel(url, {
      wsFactory,
      onClose: () => {
        if (this._wsChan === chan) {
          this._log("warn", "Bridge serial link closed.");
          this.disconnect({ notify: true });
        }
      },
    });
    await chan.open(6000);
    this._wsChan = chan;
    this.transportKind = "bridge-serial";
    this.transportLabel = `Bridge Serial (${port})`;
    this.rxBuf = new Uint8Array(0);
    this.inUartBridge = false;
    this.lastTelemetry = {};
    this._log("info", `Opened Bridge Serial ${port} @ ${baud} baud.`);
  }

  async connectBridgeTcp({ wsBase, host, port = 3333, wsFactory } = {}) {
    const cleanHost = (host || "").trim();
    const numPort = Number(port);
    if (!cleanHost || !Number.isInteger(numPort) || numPort < 1 || numPort > 65535) {
      throw new Error("Enter a valid ESP32 host/IP and TCP port (1–65535)");
    }
    if (this.connected) await this.disconnect();
    this._tcpTarget = { wsBase: wsBase.replace(/\/$/, ""), host: cleanHost, port: numPort, wsFactory };
    this.transportKind = "bridge-tcp";
    this.transportLabel = `WiFi TCP (${cleanHost}:${numPort})`;
    this.rxBuf = new Uint8Array(0);
    this.inUartBridge = false;
    this.lastTelemetry = {};
    this._log("info", `Configured WiFi TCP bridge target ${cleanHost}:${numPort}.`);
  }

  async disconnect({ notify = false } = {}) {
    const wasConnected = this.connected;
    this._uartStop = true;
    if (typeof navigator !== "undefined" && navigator.serial && navigator.serial.removeEventListener) {
      try { navigator.serial.removeEventListener("disconnect", this._handleSerialDisconnect); } catch {}
    }
    if (this._wsChan) {
      const ch = this._wsChan;
      this._wsChan = null;
      ch.close();
    }
    try { if (this.reader) await this.reader.cancel(); } catch {}
    if (this._uartLoop) {
      try { await this._uartLoop; } catch {}
      this._uartLoop = null;
    }
    try { if (this.writer) this.writer.releaseLock(); } catch {}
    try { if (this.reader) this.reader.releaseLock(); } catch {}
    try { if (this.port) await this.port.close(); } catch {}
    this.port = null;
    this.reader = null;
    this.writer = null;
    this._tcpTarget = null;
    this.transportKind = "none";
    this.transportLabel = "Offline Workbench";
    this.rxBuf = new Uint8Array(0);
    this.inUartBridge = false;
    this.lastTelemetry = {};
    this._busy = false;
    if (wasConnected) {
      this._log("info", "Disconnected hardware link.");
      if (notify && this._onDisconnect) this._onDisconnect();
    }
  }

  _appendRx(chunk) {
    if (!chunk || !chunk.length) return;
    if (this.rxBuf.length === 0) {
      this.rxBuf = new Uint8Array(chunk);
      return;
    }
    const next = new Uint8Array(this.rxBuf.length + chunk.length);
    next.set(this.rxBuf, 0);
    next.set(chunk, this.rxBuf.length);
    this.rxBuf = next;
  }

  async _abortPendingRead() {
    if (this._wsChan) {
      this._wsChan.cancelRead();
      return;
    }
    if (!this.reader || !this.port || !this.port.readable) return;
    try { await this.reader.cancel(); } catch {}
    try { this.reader.releaseLock(); } catch {}
    try {
      this.reader = this.port.readable.getReader();
    } catch {
      this.reader = null;
    }
  }

  async _pull(timeoutMs) {
    if (this._wsChan) {
      const chunk = await this._wsChan.readChunk(timeoutMs);
      this._appendRx(chunk);
      return;
    }
    if (!this.reader) throw new Error("Serial link closed");
    if (timeoutMs <= 0) {
      const { value, done } = await this.reader.read();
      if (done) throw new Error("Serial link closed");
      this._appendRx(value);
      return;
    }
    let timer = null;
    let timedOut = false;
    const readPromise = this.reader.read().then((res) => {
      if (timedOut && res && !res.done && res.value && res.value.length) {
        // Avoid dropping a chunk that arrived on the exact timeout tick.
        this._appendRx(res.value);
      }
      return res;
    });
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("SERIAL_TIMEOUT"));
      }, timeoutMs);
    });
    try {
      const { value, done } = await Promise.race([readPromise, timeoutPromise]);
      if (done) throw new Error("Serial link closed");
      this._appendRx(value);
    } catch (err) {
      if (err.message === "SERIAL_TIMEOUT") {
        readPromise.catch(() => {});
        await this._abortPendingRead();
        throw new Error(`Serial timeout after ${timeoutMs} ms`);
      }
      throw err;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async readExact(n, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (this.rxBuf.length < n) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Serial timeout waiting for ${n} byte(s)`);
      await this._pull(Math.max(50, left));
    }
    const out = this.rxBuf.slice(0, n);
    this.rxBuf = this.rxBuf.subarray(n);
    return out;
  }

  async readUntilSentinel(sentinel, maxDiscard = 4096, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    let discarded = 0;
    while (true) {
      const idx = findSubseq(this.rxBuf, sentinel);
      if (idx >= 0) {
        if (discarded + idx > maxDiscard) {
          throw new Error("Exceeded sentinel discard limit");
        }
        this.rxBuf = this.rxBuf.subarray(idx + sentinel.length);
        return;
      }
      const keep = Math.max(0, sentinel.length - 1);
      if (this.rxBuf.length > keep) {
        const drop = this.rxBuf.length - keep;
        discarded += drop;
        this.rxBuf = this.rxBuf.subarray(drop);
        if (discarded > maxDiscard) {
          throw new Error("Exceeded sentinel discard limit");
        }
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting for ${DEC.decode(sentinel)}`);
      await this._pull(left);
    }
  }

  async readTextUntil(pattern, timeoutMs = 4000, { throwOnTimeout = false } = {}) {
    const deadline = Date.now() + timeoutMs;
    const td = new TextDecoder();
    let collected = "";
    if (this.rxBuf.length) {
      collected += td.decode(this.rxBuf, { stream: true });
      this.rxBuf = new Uint8Array(0);
    }
    while (true) {
      if (typeof pattern === "string" ? collected.includes(pattern) : pattern.test(collected)) {
        return collected + td.decode();
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        if (throwOnTimeout) {
          throw new Error(`Timed out waiting for expected device prompt (${timeoutMs} ms)`);
        }
        return collected + td.decode();
      }
      try {
        await this._pull(left);
      } catch (err) {
        if (!/timeout/i.test(err.message)) {
          throw err; // Propagate disconnects / bridge close errors instead of swallowing them!
        }
        if (throwOnTimeout) throw err;
        return collected + td.decode();
      }
      if (this.rxBuf.length) {
        collected += td.decode(this.rxBuf, { stream: true });
        this.rxBuf = new Uint8Array(0);
      }
    }
  }

  async writeBytes(bytes) {
    if (this._wsChan) {
      await this._wsChan.write(bytes);
      return;
    }
    if (!this.writer) throw new Error("Serial link closed");
    await this.writer.write(bytes);
  }

  async _readNrsp(prefix = new Uint8Array(0), timeoutMs = 5000) {
    const hdr = new Uint8Array(8);
    hdr.set(prefix, 0);
    if (prefix.length < 8) {
      hdr.set(await this.readExact(8 - prefix.length, timeoutMs), prefix.length);
    }
    const len = new DataView(hdr.buffer).getUint16(6, true);
    const rest = await this.readExact(len + 4, timeoutMs);
    const full = new Uint8Array(8 + rest.length);
    full.set(hdr, 0);
    full.set(rest, 8);
    return decodeNrsp(full);
  }

  async _readHeaderOrRefusal(timeoutMs = 10000) {
    const first = await this.readExact(4, timeoutMs);
    if (first.every((b, i) => b === RESP_MAGIC[i])) {
      const resp = await this._readNrsp(first, timeoutMs);
      if (resp.errorName === "E_BAD_RANGE" && this.transportKind !== "bridge-tcp") {
        await this.closeBinarySession();
      }
      throw new Error(`Device refused '${resp.cmd}': ${resp.errorName}`);
    }
    const rest = await this.readExact(HEADER_SIZE - 4, timeoutMs);
    const hdr = new Uint8Array(HEADER_SIZE);
    hdr.set(first, 0);
    hdr.set(rest, 4);
    return parseHeader(hdr);
  }

  // Self-healing knock for USB-Serial / Bridge-Serial links.
  async knockNbin(timeoutMs = 4000) {
    const nok = ENC.encode("NOK!");
    const nbin = ENC.encode("NBIN");
    const nrsp = RESP_MAGIC;
    const selectTok = ENC.encode("Select> ");

    this.rxBuf = new Uint8Array(0);
    this._log("tx", "NBIN");
    await this.writeBytes(nbin);

    const probeDeadline = Date.now() + 1500;
    let outcome = "timeout";
    while (true) {
      if (findSubseq(this.rxBuf, nok) >= 0) {
        const idx = findSubseq(this.rxBuf, nok);
        this.rxBuf = this.rxBuf.subarray(idx + nok.length);
        this._log("rx", "NOK!");
        return;
      }
      if (findSubseq(this.rxBuf, nrsp) >= 0) {
        outcome = "nrsp";
        break;
      }
      if (findSubseq(this.rxBuf, selectTok) >= 0 || findSubseq(this.rxBuf, nbin) >= 0) {
        outcome = "menu";
        break;
      }
      const left = probeDeadline - Date.now();
      if (left <= 0) break;
      try {
        await this._pull(Math.min(left, 400));
      } catch (err) {
        if (!/timeout/i.test(err.message)) throw err;
        break;
      }
    }

    if (outcome === "nrsp") {
      this._log("warn", "Detected open binary session (NRSP); sending PEXIT00 to reset.");
      await this.closeBinarySession();
      this.rxBuf = new Uint8Array(0);
      await this.writeBytes(nbin);
      await this.readUntilSentinel(nok, 4096, timeoutMs);
      this._log("rx", "NOK! (recovered from open session)");
      return;
    }

    this._log("warn", outcome === "menu"
      ? "Board is parked in config_menu(); sending 'S' to enter serve loop."
      : "No immediate NOK!; waking menu / waiting for serve loop.");
    this.rxBuf = new Uint8Array(0);
    await this.writeBytes(ENC.encode("\r\n"));
    const menuText = await this.readTextUntil("Select> ", 1800);
    if (menuText) {
      this._log("rx", menuText.trim().slice(-600));
      const parsed = parseTelemetryText(menuText);
      if (Object.keys(parsed).length) {
        this.lastTelemetry = { ...this.lastTelemetry, ...parsed };
      }
    }
    if (menuText.includes("Select> ")) {
      await this.writeBytes(ENC.encode("S\n"));
      this._log("info", "Waiting for board to finish startup / WiFi check (up to 35 s)...");
      const readyText = await this.readTextUntil("Waiting for client", 35000);
      if (readyText) this._log("rx", readyText.trim().slice(-600));
    }

    this.rxBuf = new Uint8Array(0);
    this._log("tx", "NBIN (retry)");
    await this.writeBytes(nbin);
    await this.readUntilSentinel(nok, 4096, timeoutMs);
    this._log("rx", "NOK! (recovered from menu)");
  }

  async closeBinarySession() {
    if (this.transportKind === "bridge-tcp") return;
    try {
      await this.writeBytes(packSessionClose());
      await this._readNrsp(new Uint8Array(0), 1500);
    } catch {
      // Best effort: session already closed or timed out back to loop().
    }
  }

  async _withLock(fn) {
    if (this._busy) throw new Error("Hardware operation already in progress");
    if (this.inUartBridge) throw new Error("Exit UART console before running flash commands");
    this._busy = true;
    try {
      return await fn();
    } finally {
      this._busy = false;
    }
  }

  // Unified Session v5 wrapper:
  //   - Serial transports: knockNbin() -> fn() -> closeBinarySession() (if !expectStreamEnd)
  //   - Bridge WiFi TCP:   open fresh /ws/tcp -> fn() (no NBIN!) -> close WS in finally
  async _withBinarySession(fn, { expectStreamEnd = false } = {}) {
    if (this.transportKind === "bridge-tcp") {
      if (!this._tcpTarget) throw new Error("WiFi TCP target not configured");
      const { wsBase, host, port, wsFactory } = this._tcpTarget;
      const url = `${wsBase}/ws/tcp?host=${encodeURIComponent(host)}&port=${encodeURIComponent(String(port))}`;
      const chan = new WebSocketChannel(url, { wsFactory });
      this.rxBuf = new Uint8Array(0);
      await chan.open(6000);
      this._wsChan = chan;
      try {
        return await fn();
      } finally {
        this._wsChan = null;
        this.rxBuf = new Uint8Array(0);
        chan.close();
      }
    }

    await this.knockNbin();
    try {
      return await fn();
    } finally {
      if (!expectStreamEnd) {
        await this.closeBinarySession();
      }
    }
  }

  _requireSerialMenu(featureName) {
    if (!this.capabilities.serialMenu) {
      throw new Error(`${featureName} requires USB-Serial (unavailable over WiFi TCP)`);
    }
  }

  async identify() {
    return this._withLock(async () => this._withBinarySession(async () => {
      await this.writeBytes(new Uint8Array([0x49])); // 'I'
      const infoResp = await this._readNrsp();
      if (infoResp.status !== 0) throw new Error(`INFO failed: ${infoResp.errorName}`);
      const info = parseInfo(infoResp.payload);
      this._log("info", `INFO: ${info.family} "${info.name || "unknown"}" (session v${info.sessionVer}, state=${info.state})`);
      let cfg = null;
      if (info.sessionVer >= 5) {
        await this.writeBytes(packCfgRequest());
        const cfgResp = await this._readNrsp();
        if (cfgResp.status === 0) cfg = parseCfgReply(cfgResp.payload);
      }
      return { info, cfg };
    }));
  }

  async applyConfig(opts) {
    return this._withLock(async () => this._withBinarySession(async () => {
      await this.writeBytes(packCfgRequest(opts));
      const resp = await this._readNrsp();
      if (resp.status !== 0) throw new Error(`Config refused: ${resp.errorName}`);
      const cfg = parseCfgReply(resp.payload);
      this._log("info", `CFG: ${(cfg.clockHz / 1e6).toFixed(2).replace(/\.?0+$/, "")} MHz, ${cfg.quad ? "quad" : "single"}, ECC=${cfg.eccOn ? "on" : "off"}, verify=${cfg.verify ? "on" : "off"}`);
      return cfg;
    }));
  }

  async stageAndArmProfile(blobBytes) {
    const meta = validateProfileBlob(blobBytes);
    return this._withLock(async () => this._withBinarySession(async () => {
      await this.writeBytes(packPushRequest(blobBytes));
      const pushResp = await this._readNrsp(new Uint8Array(0), 6000);
      if (pushResp.status !== 0) {
        throw new Error(`Push rejected: ${pushResp.errorName}`);
      }
      const echo = parsePushEcho(pushResp.payload);
      if (echo.crc32 !== meta.crc32) {
        throw new Error("Echo CRC32 mismatch — aborting ARM");
      }
      await this.writeBytes(packArmRequest(meta.crc32));
      const armResp = await this._readNrsp(new Uint8Array(0), 6000);
      if (armResp.status !== 0) {
        throw new Error(`ARM rejected: ${armResp.errorName}`);
      }
      this._log("info", `Armed profile "${echo.name}" (${echo.pageSize} B page, ${echo.totalBlocks} blocks).`);
      return echo;
    }));
  }

  async streamPages({ mode = "full", startPage = 0, count = 0, pageIndices = [], onHeader, onProgress, onPage }) {
    return this._withLock(async () => {
      if (mode === "reread") {
        const pending = [...new Set(pageIndices)].sort((a, b) => a - b);
        if (!pending.length) throw new Error("No pages specified for re-read");
        const recovered = [];
        const stillBad = [];
        let lastGeom = null;
        let doneCount = 0;
        const t0 = performance.now();

        for (let i = 0; i < pending.length; i += REREAD_MAX) {
          const batch = pending.slice(i, i + REREAD_MAX);
          await this._withBinarySession(async () => {
            await this.writeBytes(packRereadRequest(batch));
            const geom = await this._readHeaderOrRefusal();
            lastGeom = geom;
            if (onHeader && i === 0) onHeader(geom, pending.length);
            const framed = Boolean(geom.flags & FLAG_PAGECRC);

            for (const pageIdx of batch) {
              const rec = await this.readExact(geom.pageSize + (framed ? 4 : 0), 10000);
              const page = rec.subarray(0, geom.pageSize);
              let ok = true;
              if (framed) {
                const rxCrc = new DataView(rec.buffer, rec.byteOffset + geom.pageSize, 4).getUint32(0, true);
                ok = crc32(page) === rxCrc;
              }
              if (ok) recovered.push(pageIdx);
              else stillBad.push(pageIdx);
              if (onPage) onPage(pageIdx, page, ok);
              doneCount++;
              if (onProgress) {
                const elapsedSec = Math.max(0.001, (performance.now() - t0) / 1000);
                const mbps = (doneCount * geom.pageSize) / (1024 * 1024) / elapsedSec;
                onProgress({ done: doneCount, total: pending.length, mbps, badCount: stillBad.length });
              }
            }
          }, { expectStreamEnd: true });
        }
        return { geom: lastGeom, recovered, stillBad };
      }

      return this._withBinarySession(async () => {
        const req = mode === "range" ? packRangeRequest(startPage, count) : new Uint8Array([0x47]);
        await this.writeBytes(req);
        const geom = await this._readHeaderOrRefusal();
        if (onHeader) onHeader(geom, geom.totalPages);

        const totalPages = geom.totalPages;
        const data = new Uint8Array(totalPages * geom.pageSize);
        const badPages = [];
        const framed = Boolean(geom.flags & FLAG_PAGECRC);
        const tStart = performance.now();
        let winBytes = 0;
        let winStart = tStart;
        let mbps = 0;
        let received = 0;

        for (let p = 0; p < totalPages; p++) {
          let rec;
          try {
            rec = await this.readExact(geom.pageSize + (framed ? 4 : 0), 15000);
          } catch (err) {
            // Hand over what did arrive, so a dropped link doesn't cost the whole dump.
            if (received > 0) {
              err.partial = { data: data.subarray(0, received * geom.pageSize), geom, badPages, pagesReceived: received };
            }
            throw err;
          }
          const page = rec.subarray(0, geom.pageSize);
          let ok = true;
          if (framed) {
            const rxCrc = new DataView(rec.buffer, rec.byteOffset + geom.pageSize, 4).getUint32(0, true);
            ok = crc32(page) === rxCrc;
            if (!ok) badPages.push(p);
          }
          data.set(page, p * geom.pageSize);
          received = p + 1;
          if (onPage) onPage(p, page, ok);

          winBytes += geom.pageSize;
          const now = performance.now();
          if (now - winStart >= 150 || p + 1 === totalPages) {
            mbps = (winBytes / (1024 * 1024)) / Math.max(0.001, (now - winStart) / 1000);
            winBytes = 0;
            winStart = now;
            if (onProgress) onProgress({ done: p + 1, total: totalPages, mbps, badCount: badPages.length });
          }
        }
        return { data, geom, badPages };
      }, { expectStreamEnd: true });
    });
  }

  async runMenuCommand(cmdChar = null, timeoutMs = 5000) {
    this._requireSerialMenu("Serial menu control");
    return this._withLock(async () => {
      this.rxBuf = new Uint8Array(0);
      await this.writeBytes(ENC.encode("M\n"));
      const menuText = await this.readTextUntil("Select> ", 4500, { throwOnTimeout: true });
      if (menuText) this._log("rx", menuText.trim().slice(-800));
      let telemetry = parseTelemetryText(menuText);
      let cmdText = "";
      if (cmdChar) {
        this._log("tx", cmdChar);
        await this.writeBytes(ENC.encode(`${cmdChar}\n`));
        cmdText = await this.readTextUntil("Select> ", timeoutMs, { throwOnTimeout: true });
        if (cmdText) this._log("rx", cmdText.trim().slice(-1200));
        telemetry = { ...telemetry, ...parseTelemetryText(cmdText) };
      }
      this.lastTelemetry = { ...this.lastTelemetry, ...telemetry };
      await this.writeBytes(ENC.encode("S\n"));
      await this.readTextUntil("Waiting for client", 35000, { throwOnTimeout: true });
      this.rxBuf = new Uint8Array(0);
      return { menuText, cmdText, telemetry };
    });
  }

  async runPinDiag() {
    const res = await this.runMenuCommand("D", 6000);
    return {
      ...res,
      pinDiag: parsePinDiagText(res.cmdText),
    };
  }

  async configureWifi({ ssid, password, port, clearSsid = false, clearPassword = false } = {}) {
    this._requireSerialMenu("WiFi configuration");
    return this._withLock(async () => {
      this.rxBuf = new Uint8Array(0);
      await this.writeBytes(ENC.encode("M\n"));
      await this.readTextUntil("Select> ", 4500, { throwOnTimeout: true });

      const ssidVal = clearSsid ? "-" : (ssid !== undefined ? ssid.trim() : "");
      if (clearSsid || ssidVal.length > 0) {
        this._log("tx", `[1] SSID = ${clearSsid ? "(cleared)" : ssidVal}`);
        await this.writeBytes(ENC.encode("1\n"));
        await this.readTextUntil(/SSID|:/, 2500, { throwOnTimeout: true });
        await this.writeBytes(ENC.encode(`${ssidVal}\n`));
        await this.readTextUntil("Select> ", 4000, { throwOnTimeout: true });
      }
      const passVal = clearPassword ? "-" : (password !== undefined ? password : "");
      if (clearPassword || passVal.length > 0) {
        this._log("tx", clearPassword ? "[2] Password cleared" : "[2] Password updated");
        await this.writeBytes(ENC.encode("2\n"));
        await this.readTextUntil(/Password|:/, 2500, { throwOnTimeout: true });
        await this.writeBytes(ENC.encode(`${passVal}\n`));
        await this.readTextUntil("Select> ", 4000, { throwOnTimeout: true });
      }
      if (port !== undefined && String(port).trim() !== "") {
        this._log("tx", `[3] TCP Port = ${port}`);
        await this.writeBytes(ENC.encode("3\n"));
        await this.readTextUntil(/Port|:/, 2500, { throwOnTimeout: true });
        await this.writeBytes(ENC.encode(`${port}\n`));
        await this.readTextUntil("Select> ", 4000, { throwOnTimeout: true });
      }
      await this.writeBytes(ENC.encode("S\n"));
      const text = await this.readTextUntil("Waiting for client", 35000, { throwOnTimeout: true });
      if (text) this._log("rx", text.trim().slice(-1000));
      const ipMatch = text.match(/Connected!\s+IP:\s*([\d.]+)/);
      const needsReset = /still need a reset/i.test(text);
      const skipped = /WiFi SSID not set/i.test(text);
      const telemetry = parseTelemetryText(text);
      if (Object.keys(telemetry).length) {
        this.lastTelemetry = { ...this.lastTelemetry, ...telemetry };
      }
      this.rxBuf = new Uint8Array(0);
      return { text, ip: ipMatch ? ipMatch[1] : null, needsReset, skipped, telemetry };
    });
  }

  async enterUartBridge(onChunk, onError) {
    this._requireSerialMenu("Target UART console");
    if (this._busy) throw new Error("Hardware operation already in progress");
    if (this.inUartBridge) return;
    this._busy = true;
    try {
      this.rxBuf = new Uint8Array(0);
      await this.writeBytes(ENC.encode("M\n"));
      await this.readTextUntil("Select> ", 4500, { throwOnTimeout: true });
      await this.writeBytes(ENC.encode("U\n"));
      const banner = await this.readTextUntil(/UART bridge|Unknown option|Select> /, 4500, { throwOnTimeout: true });
      if (!banner.includes("UART bridge")) {
        if (banner.includes("Select> ")) {
          await this.writeBytes(ENC.encode("S\n"));
          await this.readTextUntil("Waiting for client", 35000);
        }
        throw new Error("Target UART bridge ('[U]') is not supported on this board/firmware");
      }
      this.inUartBridge = true;
      this._uartStop = false;
      this._uartExitWaiter = null;
      this._uartExitBuf = "";
      if (banner && onChunk) onChunk(ENC.encode(banner));
      const streamDec = new TextDecoder();
      this._uartLoop = (async () => {
        try {
          while (!this._uartStop) {
            let value;
            if (this._wsChan) {
              value = await this._wsChan.readChunk(0);
            } else if (this.reader) {
              const res = await this.reader.read();
              if (res.done) break;
              value = res.value;
            } else {
              break;
            }
            if (value && value.length) {
              if (this._uartExitWaiter) {
                this._uartExitBuf += streamDec.decode(value, { stream: true });
                if (this._uartExitBuf.includes("Select> ")) {
                  const resolve = this._uartExitWaiter;
                  this._uartExitWaiter = null;
                  resolve(this._uartExitBuf);
                  break;
                }
              } else if (onChunk) {
                onChunk(value);
              }
            }
          }
          if (!this._uartStop) {
            this.inUartBridge = false;
            if (onError) onError(new Error("UART stream closed unexpectedly"));
          }
        } catch (err) {
          if (!this._uartStop) {
            this.inUartBridge = false;
            if (onError) onError(err);
          }
        }
      })();
    } finally {
      this._busy = false;
    }
  }

  async writeUart(bytes) {
    if (!this.inUartBridge) throw new Error("Not in UART bridge mode");
    await this.writeBytes(bytes);
  }

  async exitUartBridge() {
    if (!this.inUartBridge) return;
    if (this._busy) throw new Error("Hardware operation already in progress");
    this._busy = true;
    try {
      this._uartExitBuf = "";
      const exitedPromise = new Promise((resolve) => {
        this._uartExitWaiter = resolve;
      });
      await this.writeBytes(new Uint8Array([0x1d])); // Ctrl+]
      const timerPromise = new Promise((resolve) => setTimeout(() => resolve(""), 2500));
      const exitText = await Promise.race([exitedPromise, timerPromise]);
      this._uartExitWaiter = null;
      this._uartStop = true;
      if (!exitText) {
        await this._abortPendingRead();
      }
      if (this._uartLoop) {
        try { await this._uartLoop; } catch {}
        this._uartLoop = null;
      }
      if (exitText.includes("Select> ")) {
        await this.writeBytes(ENC.encode("S\n"));
        await this.readTextUntil("Waiting for client", 35000);
      }
    } finally {
      this._uartExitWaiter = null;
      this._uartStop = true;
      this._uartLoop = null;
      this.rxBuf = new Uint8Array(0);
      this.inUartBridge = false;
      this._busy = false;
    }
  }
}

function findSubseq(haystack, needle) {
  if (needle.length === 0) return 0;
  const max = haystack.length - needle.length;
  outer: for (let i = 0; i <= max; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}
