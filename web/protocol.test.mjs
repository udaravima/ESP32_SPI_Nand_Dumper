import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SerialClient } from "./serial_client.js";
import {
  ECHO_SIZE,
  FLAG_PAGECRC,
  PROFILE_BLOB_SIZE,
  classifyOddBlocks,
  crc32,
  decodeFramedPages,
  decodeNrsp,
  encodeNrsp,
  fromHex,
  packArmRequest,
  packCfgRequest,
  packHeader,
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
  scanSignatures,
  shannonEntropy,
  toHex,
  validateProfileBlob,
} from "./protocol.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

test("entropy, plane-aliasing check, and firmware signatures incl. XZ and cpio", () => {
  assert.equal(shannonEntropy(new Uint8Array(256).fill(0xff)), 0);
  const varied = new Uint8Array(256);
  for (let i = 0; i < 256; i++) varied[i] = i;
  assert.equal(shannonEntropy(varied), 8);

  const ps = 16;
  const ppb = 4;
  const dump = new Uint8Array(ps * ppb * 4).fill(0x11);
  for (let p = 0; p < ppb; p++) dump.fill(0x20 + p, p * ps, (p + 1) * ps);
  for (let p = 0; p < ppb; p++) dump.fill(0x23, (ppb + p) * ps, (ppb + p + 1) * ps);
  for (let p = 0; p < ppb; p++) dump.fill(0x40 + p, (3 * ppb + p) * ps, (3 * ppb + p + 1) * ps);
  const planes = classifyOddBlocks(dump, ps, ppb);
  assert.deepEqual(planes.affected, [1]);
  assert.deepEqual(planes.clean, [3]);

  const fw = new Uint8Array(12288).fill(0xff);
  fw.set([0x55, 0x42, 0x49, 0x23], 0);
  fw.set([0x68, 0x73, 0x71, 0x73], 4096);
  fw.set([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], 5120);
  fw.set([0x30, 0x37, 0x30, 0x37, 0x30, 0x31], 6144);
  const sigs = scanSignatures(fw);
  assert.deepEqual(sigs.map((s) => s.name), ["UBI#", "SquashFS (LE)", "XZ", "cpio newc"]);
  assert.ok(sigs.every((s) => typeof s.description === "string" && s.description.length > 0));
});

test("fromHex, packPushRequest, parsePushEcho, packArmRequest, packSessionClose", () => {
  assert.deepEqual(Array.from(fromHex("deadBEEF")), [0xde, 0xad, 0xbe, 0xef]);
  assert.throws(() => fromHex("abc"), /even length/);
  assert.throws(() => fromHex("zz"), /invalid/);

  const echo = new Uint8Array(ECHO_SIZE);
  const v = new DataView(echo.buffer);
  echo.set(new TextEncoder().encode("DS35Q1GA"), 0);
  v.setUint32(24, 2112, true);
  v.setUint32(28, 64, true);
  v.setUint32(32, 64, true);
  v.setUint32(36, 1024, true);
  v.setUint8(40, 1);
  echo.set([0xe5, 0x71, 0x00, 0x00], 41);
  echo.set([0xe5, 0x71, 0x00], 45);
  v.setUint32(48, 0x12345678, true);
  v.setUint8(52, 0);
  const parsed = parsePushEcho(echo);
  assert.equal(parsed.name, "DS35Q1GA");
  assert.equal(parsed.pageSize, 2112);
  assert.equal(parsed.spareSize, 64);
  assert.equal(parsed.pagesPerBlock, 64);
  assert.equal(parsed.totalBlocks, 1024);
  assert.equal(parsed.planes, 1);
  assert.deepEqual(parsed.profileId, [0xe5, 0x71, 0, 0]);
  assert.deepEqual(parsed.detectedId, [0xe5, 0x71, 0]);
  assert.equal(parsed.crc32, 0x12345678);
  assert.equal(parsed.family, "spi-nand");

  const arm = packArmRequest(0x12345678);
  assert.equal(arm[0], 0x41);
  assert.equal(new DataView(arm.buffer).getUint32(1, true), 0x12345678);

  const close = packSessionClose();
  assert.equal(new TextDecoder().decode(close), "PEXIT00");
});

test("parseTelemetryText parses Carrier v2.1 menu, power-cycle, USB-only, mute, and clock-cal", () => {
  const menu = [
    "  Target rail: 3308 mV (3V3 OK) | Interlock: RO  ([V] power-cycle)",
    "  Battery:     4012 mV (82%) | OLED: OK | [Q] Buzzer: ON",
  ].join("\n");
  const t1 = parseTelemetryText(menu);
  assert.equal(t1.vtgtMv, 3308);
  assert.equal(t1.railName, "3V3 OK");
  assert.equal(t1.rwEnabled, false);
  assert.equal(t1.vbatMv, 4012);
  assert.equal(t1.vbatPct, 82);
  assert.equal(t1.usbOnly, false);
  assert.equal(t1.oledOk, true);
  assert.equal(t1.muted, false);

  const usb = parseTelemetryText("  Battery:     USB only | OLED: none | [Q] Buzzer: MUTE\n  Target power-cycled: V_TGT = 1805 mV (1V8 OK)");
  assert.equal(usb.usbOnly, true);
  assert.equal(usb.oledOk, false);
  assert.equal(usb.muted, true);
  assert.equal(usb.vtgtMv, 1805);
  assert.equal(usb.railName, "1V8 OK");

  const cal = parseTelemetryText([
    "     1 MHz: PASS",
    "    10 MHz: PASS",
    "    20 MHz: FAIL",
    "  [+] Selected fastest stable SPI clock: 10000000 Hz",
  ].join("\n"));
  assert.deepEqual(cal.calSteps, [
    { mhz: 1, pass: true },
    { mhz: 10, pass: true },
    { mhz: 20, pass: false },
  ]);
  assert.equal(cal.calBestHz, 10000000);
});

test("chips_catalog.json blobs validate byte-for-byte for golden parts", () => {
  const catalogPath = path.join(__dirname, "chips_catalog.json");
  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  assert.equal(catalog.schema_ver, 2);
  assert.ok(catalog.count >= 300);

  const golden = ["DS35Q1GA", "MT29F2G01ABAGD", "W25Q128.V", "MX25L25635F", "24CM02", "25xx040"];
  for (const name of golden) {
    const entry = catalog.chips.find((c) => c.name === name);
    assert.ok(entry, `Missing ${name} in chips_catalog.json`);
    const blob = fromHex(entry.blob_hex);
    assert.equal(blob.length, PROFILE_BLOB_SIZE);
    const meta = validateProfileBlob(blob);
    assert.equal(meta.name, name);
    const req = packPushRequest(blob);
    assert.equal(req[0], 0x50);
    assert.equal(req.length, 1 + PROFILE_BLOB_SIZE);
  }
});

function createMockSerial(onWrite) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let rxCtrl = null;
  const readable = new ReadableStream({
    start(controller) { rxCtrl = controller; },
  });
  const written = [];
  const push = (bytes) => {
    const u8 = typeof bytes === "string" ? enc.encode(bytes) : bytes;
    rxCtrl.enqueue(u8);
  };
  const writable = new WritableStream({
    write(chunk) {
      written.push(dec.decode(chunk));
      onWrite(chunk, push, dec.decode(chunk));
    },
  });
  const client = new SerialClient();
  client.attachStreams(readable, writable);
  return { client, written, push };
}

test("SerialClient.knockNbin handles instant NOK!, NRSP recovery, and Select> menu recovery", async () => {
  // 1) Fast path: instant NOK!
  {
    const { client, written } = createMockSerial((_raw, push, text) => {
      if (text === "NBIN") push("NOK!");
    });
    await client.knockNbin(1000);
    assert.deepEqual(written, ["NBIN"]);
    await client.disconnect();
  }

  // 2) Already inside serve_session() replying NRSP
  {
    let step = 0;
    const { client, written } = createMockSerial((raw, push, text) => {
      if (text === "NBIN" && step === 0) {
        step = 1;
        push(encodeNrsp("N", 14, new Uint8Array(0)));
      } else if (raw[0] === 0x50 && step === 1) { // PEXIT00
        step = 2;
        push(encodeNrsp("P", 1, new Uint8Array(0)));
      } else if (text === "NBIN" && step === 2) {
        push("NOK!");
      }
    });
    await client.knockNbin(1000);
    assert.equal(written.length, 3);
    assert.equal(written[0], "NBIN");
    assert.equal(written[1], "PEXIT00");
    assert.equal(written[2], "NBIN");
    await client.disconnect();
  }

  // 3) Parked in v4.0.0-rc.3 config_menu() echoing NBIN
  {
    let exitedMenu = false;
    const { client, written } = createMockSerial((_raw, push, text) => {
      if (text === "NBIN" && !exitedMenu) {
        push("NBIN");
      } else if (text === "\r\n") {
        push("  Target rail: 964 mV (FAULT) | Interlock: RO  ([V] power-cycle)\n  Select> ");
      } else if (text === "S\n") {
        exitedMenu = true;
        push("[*] Waiting for client (run dump.py)...\r\n");
      } else if (text === "NBIN" && exitedMenu) {
        push("NOK!");
      }
    });
    await client.knockNbin(1000);
    assert.equal(client.lastTelemetry.vtgtMv, 964);
    assert.equal(client.lastTelemetry.railName, "FAULT");
    assert.equal(written.includes("S\n"), true);
    await client.disconnect();
  }
});

test("parsePinDiagText parses Carrier v2.1 and fault reports", () => {
  const sample = [
    "  [*] Pin-continuity self-test (weak-pull only, CS# safe):",
    "    Board: Carrier v2.1 (V_TGT ON: 3308 mV)",
    "    PIN  CS#  GPIO10 : PU=1 PD=0 -> OK_UNIDIR (ESP32->U3 only)",
    "    PIN  CLK  GPIO12 : PU=1 PD=0 -> OK_UNIDIR (ESP32->U3 only)",
    "    PIN  D0   GPIO11 : PU=1 PD=1 -> OK_TXS_PU (U4 10k pull-up)",
    "    PIN  D1   GPIO13 : PU=1 PD=1 -> OK_TXS_PU (U4 10k pull-up)",
    "    PIN  D2   GPIO8  : PU=0 PD=0 -> STUCK_LOW (short to GND)",
    "    PIN  D3   GPIO9  : PU=1 PD=1 -> OK_TXS_PU (U4 10k pull-up)",
    "  [!] Pin diag: FAIL (1 fault, 0 warn)",
  ].join("\n");
  const d = parsePinDiagText(sample);
  assert.equal(d.board, "Carrier v2.1 (V_TGT ON: 3308 mV)");
  assert.equal(d.pins.length, 6);
  assert.equal(d.pass, false);
  assert.equal(d.faults, 1);
  assert.equal(d.warnings, 0);
  assert.equal(d.pins[4].name, "D2");
  assert.equal(d.pins[4].gpio, 8);
  assert.equal(d.pins[4].state, "STUCK_LOW");
});

test("SerialClient Bridge TCP (no NBIN, per-op WS, menu guard) and Bridge Serial", async () => {
  const openedUrls = [];
  const sentFrames = [];
  const makeFakeWs = (handler) => (url) => {
    openedUrls.push(url);
    const ws = {
      binaryType: "arraybuffer",
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(data) {
        const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
        sentFrames.push(u8);
        handler(url, u8, (reply) => {
          queueMicrotask(() => ws.onmessage && ws.onmessage({ data: reply.buffer.slice(reply.byteOffset, reply.byteOffset + reply.byteLength) }));
        });
      },
      close(code = 1000, reason = "") {
        queueMicrotask(() => ws.onclose && ws.onclose({ code, reason }));
      },
    };
    queueMicrotask(() => ws.onopen && ws.onopen());
    return ws;
  };

  const infoPayload = new Uint8Array(40);
  infoPayload[0] = 5; infoPayload[1] = 2;
  new DataView(infoPayload.buffer).setUint32(2, 4096, true);
  infoPayload.set(new TextEncoder().encode("TCP_TEST"), 10);
  const cfgPayload = new Uint8Array(12);
  new DataView(cfgPayload.buffer).setUint32(0, 10000000, true);

  const client = new SerialClient();
  await client.connectBridgeTcp({
    wsBase: "ws://127.0.0.1:8765",
    host: "esp-dumper.local",
    port: 3333,
    wsFactory: makeFakeWs((_url, bytes, reply) => {
      if (bytes[0] === 0x49) reply(encodeNrsp("I", 0, infoPayload));
      else if (bytes[0] === 0x43) reply(encodeNrsp("C", 0, cfgPayload));
    }),
  });
  assert.equal(client.capabilities.binarySession, true);
  assert.equal(client.capabilities.serialMenu, false);
  const { info, cfg } = await client.identify();
  assert.equal(info.name, "TCP_TEST");
  assert.equal(cfg.clockHz, 10000000);
  // First frame over TCP must be 'I' directly (NO 'NBIN'!)
  assert.equal(sentFrames[0][0], 0x49);
  assert.equal(openedUrls[0], "ws://127.0.0.1:8765/ws/tcp?host=esp-dumper.local&port=3333");
  await assert.rejects(() => client.runMenuCommand("D"), /requires USB-Serial/);
  await client.disconnect();

  // readUntilSentinel enforces cumulative discard cap across chunks
  const { client: c2, push } = createMockSerial(() => {});
  const p = c2.readUntilSentinel(new TextEncoder().encode("NOK!"), 10, 500);
  push("1234567");
  push("8901234");
  await assert.rejects(() => p, /discard limit/);
  await c2.disconnect();

  // Bridge Serial UART disconnect() must not deadlock when _uartLoop is awaiting readChunk(0)
  const enc = new TextEncoder();
  const c3 = new SerialClient();
  await c3.connectBridgeSerial({
    wsBase: "ws://127.0.0.1:8765",
    port: "/dev/ttyACM0",
    wsFactory: makeFakeWs((_url, bytes, reply) => {
      const txt = new TextDecoder().decode(bytes);
      if (txt === "M\n") reply(enc.encode("  Select> "));
      else if (txt === "U\n") reply(enc.encode("[*] Target UART bridge active\r\n"));
    }),
  });
  await c3.enterUartBridge(() => {});
  assert.equal(c3.inUartBridge, true);
  await c3.disconnect(); // would hang forever before P0 #2 fix
  assert.equal(c3.connected, false);
  assert.equal(c3.inUartBridge, false);
});
