// WebSerial session controller for OpenFlash Studio.
// Keeps the USB-CDC port open across operations, handles NBIN Session v5
// (I/C/P/A/G/R/X) plus Carrier v2.1 serial menu shortcuts (M/V/Q/K/U/S).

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
  parsePushEcho,
  parseTelemetryText,
  validateProfileBlob,
} from "./protocol.js";

const ENC = new TextEncoder();
const DEC = new TextDecoder();

export class SerialClient {
  constructor() {
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.rxBuf = new Uint8Array(0);
    this.inUartBridge = false;
    this._uartStop = false;
    this._uartLoop = null;
    this._busy = false;
  }

  get connected() {
    return this.port !== null;
  }

  async connect(baudRate = 921600) {
    if (!("serial" in navigator)) {
      throw new Error("WebSerial is unavailable in this browser");
    }
    if (this.port) await this.disconnect();
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate });
    this.port = port;
    this.reader = port.readable.getReader();
    this.writer = port.writable.getWriter();
    this.rxBuf = new Uint8Array(0);
    this.inUartBridge = false;
  }

  async disconnect() {
    this._uartStop = true;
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
    this.rxBuf = new Uint8Array(0);
    this.inUartBridge = false;
    this._busy = false;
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
    if (!this.reader) throw new Error("Serial link closed");
    if (timeoutMs <= 0) {
      const { value, done } = await this.reader.read();
      if (done) throw new Error("Serial link closed");
      this._appendRx(value);
      return;
    }
    let timer = null;
    const readPromise = this.reader.read();
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("SERIAL_TIMEOUT")), timeoutMs);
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
      const left = Math.max(50, deadline - Date.now());
      if (Date.now() > deadline) throw new Error(`Serial timeout waiting for ${n} byte(s)`);
      await this._pull(left);
    }
    const out = this.rxBuf.slice(0, n);
    this.rxBuf = this.rxBuf.subarray(n);
    return out;
  }

  async readUntilSentinel(sentinel, maxDiscard = 4096, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const idx = findSubseq(this.rxBuf, sentinel);
      if (idx >= 0) {
        if (idx > maxDiscard) throw new Error("Exceeded sentinel discard limit");
        this.rxBuf = this.rxBuf.subarray(idx + sentinel.length);
        return;
      }
      if (this.rxBuf.length > maxDiscard + sentinel.length) {
        this.rxBuf = this.rxBuf.subarray(this.rxBuf.length - sentinel.length);
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting for ${DEC.decode(sentinel)}`);
      await this._pull(left);
    }
  }

  async readTextUntil(pattern, timeoutMs = 4000) {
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
      if (left <= 0) return collected + td.decode();
      try {
        await this._pull(left);
      } catch {
        return collected + td.decode();
      }
      if (this.rxBuf.length) {
        collected += td.decode(this.rxBuf, { stream: true });
        this.rxBuf = new Uint8Array(0);
      }
    }
  }

  async writeBytes(bytes) {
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
      // 'R' / 'X' E_BAD_RANGE keeps serve_session() open (NAND_SESS_MORE),
      // so explicitly exit back to loop() before throwing.
      if (resp.errorName === "E_BAD_RANGE") {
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

  async knockNbin(timeoutMs = 4000) {
    this.rxBuf = new Uint8Array(0);
    await this.writeBytes(ENC.encode("NBIN"));
    await this.readUntilSentinel(ENC.encode("NOK!"), 4096, timeoutMs);
  }

  async closeBinarySession() {
    try {
      await this.writeBytes(packSessionClose());
      await this._readNrsp(new Uint8Array(0), 1500);
    } catch {
      // Best effort: session already closed or timed out back to loop().
    }
  }

  async _withLock(fn) {
    if (this._busy) throw new Error("Serial operation already in progress");
    if (this.inUartBridge) throw new Error("Exit UART console before running flash commands");
    this._busy = true;
    try {
      return await fn();
    } finally {
      this._busy = false;
    }
  }

  async identify() {
    return this._withLock(async () => {
      await this.knockNbin();
      try {
        await this.writeBytes(new Uint8Array([0x49])); // 'I'
        const infoResp = await this._readNrsp();
        if (infoResp.status !== 0) throw new Error(`INFO failed: ${infoResp.errorName}`);
        const info = parseInfo(infoResp.payload);
        let cfg = null;
        if (info.sessionVer >= 5) {
          await this.writeBytes(packCfgRequest());
          const cfgResp = await this._readNrsp();
          if (cfgResp.status === 0) cfg = parseCfgReply(cfgResp.payload);
        }
        return { info, cfg };
      } finally {
        await this.closeBinarySession();
      }
    });
  }

  async applyConfig(opts) {
    return this._withLock(async () => {
      await this.knockNbin();
      try {
        await this.writeBytes(packCfgRequest(opts));
        const resp = await this._readNrsp();
        if (resp.status !== 0) throw new Error(`Config refused: ${resp.errorName}`);
        return parseCfgReply(resp.payload);
      } finally {
        await this.closeBinarySession();
      }
    });
  }

  async stageAndArmProfile(blobBytes) {
    const meta = validateProfileBlob(blobBytes);
    return this._withLock(async () => {
      await this.knockNbin();
      try {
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
        return echo;
      } finally {
        await this.closeBinarySession();
      }
    });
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

        for (let i = 0; i < pending.length; i += REREAD_MAX) {
          const batch = pending.slice(i, i + REREAD_MAX);
          await this.knockNbin();
          await this.writeBytes(packRereadRequest(batch));
          const geom = await this._readHeaderOrRefusal();
          lastGeom = geom;
          if (onHeader && i === 0) onHeader(geom, pending.length);
          const framed = Boolean(geom.flags & FLAG_PAGECRC);
          const t0 = performance.now();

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
        }
        return { geom: lastGeom, recovered, stillBad };
      }

      await this.knockNbin();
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

      for (let p = 0; p < totalPages; p++) {
        const rec = await this.readExact(geom.pageSize + (framed ? 4 : 0), 15000);
        const page = rec.subarray(0, geom.pageSize);
        let ok = true;
        if (framed) {
          const rxCrc = new DataView(rec.buffer, rec.byteOffset + geom.pageSize, 4).getUint32(0, true);
          ok = crc32(page) === rxCrc;
          if (!ok) badPages.push(p);
        }
        data.set(page, p * geom.pageSize);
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
    });
  }

  async runMenuCommand(cmdChar = null, timeoutMs = 4000) {
    return this._withLock(async () => {
      this.rxBuf = new Uint8Array(0);
      await this.writeBytes(ENC.encode("M\n"));
      const menuText = await this.readTextUntil("Select> ", 4000);
      let telemetry = parseTelemetryText(menuText);
      let cmdText = "";
      if (cmdChar) {
        await this.writeBytes(ENC.encode(`${cmdChar}\n`));
        cmdText = await this.readTextUntil("Select> ", timeoutMs);
        telemetry = { ...telemetry, ...parseTelemetryText(cmdText) };
      }
      await this.writeBytes(ENC.encode("S\n"));
      await this.readTextUntil("Waiting for client", 4000);
      this.rxBuf = new Uint8Array(0);
      return { menuText, cmdText, telemetry };
    });
  }

  async enterUartBridge(onChunk, onError) {
    if (this._busy) throw new Error("Serial operation already in progress");
    if (this.inUartBridge) return;
    this._busy = true;
    try {
      this.rxBuf = new Uint8Array(0);
      await this.writeBytes(ENC.encode("M\n"));
      await this.readTextUntil("Select> ", 4000);
      await this.writeBytes(ENC.encode("U\n"));
      const banner = await this.readTextUntil(/UART bridge|Unknown option|Select> /, 4000);
      if (!banner.includes("UART bridge")) {
        // Non-carrier firmware does not expose [U]; exit menu cleanly back to loop().
        if (banner.includes("Select> ")) {
          await this.writeBytes(ENC.encode("S\n"));
          await this.readTextUntil("Waiting for client", 4000);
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
          while (!this._uartStop && this.reader) {
            const { value, done } = await this.reader.read();
            if (done) break;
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
        } catch (err) {
          if (!this._uartStop && onError) onError(err);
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
    if (this._busy) throw new Error("Serial operation already in progress");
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
        await this.readTextUntil("Waiting for client", 4000);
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
