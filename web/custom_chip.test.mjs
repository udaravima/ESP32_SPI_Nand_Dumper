import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  buildBlob, catalogEntry, checkChip, chipWarnings, describeSize, parseId, parseYaml, toYaml,
} from "./custom_chip.js";
import { fromHex, toHex, validateProfileBlob } from "./protocol.js";

const catalog = JSON.parse(readFileSync(new URL("./chips_catalog.json", import.meta.url), "utf8"));
const { nand_templates: templates, blob_fields: fields } = catalog;
const nand = catalog.chips.filter((c) => c.family === "spi-nand");

const fromCatalog = (c) => ({
  name: c.name, id: c.id_flags & 1 ? c.id : c.id.slice(0, 2),
  page_size: c.page_size, spare_size: c.spare_size, pages_per_block: c.pages_per_block,
  total_blocks: c.total_blocks, planes: c.planes, vcc_mv: c.vcc_mv, profile: c.profile, datasheet: "",
});
const good = {
  name: "MY-CHIP", id: [0xc8, 0x99], page_size: 2112, spare_size: 64, pages_per_block: 64,
  total_blocks: 1024, planes: 1, vcc_mv: 3300, profile: "nand-raw", datasheet: "",
};
const fieldsWithProblems = (change) =>
  checkChip({ ...good, ...change }, templates).map((p) => p.field);

test("every SPI NAND chip in the database is rebuilt byte for byte from its template", () => {
  assert.ok(nand.length > 50);
  for (const chip of nand) {
    const mine = fromCatalog(chip);
    assert.deepEqual(checkChip(mine, templates), [], chip.name);
    assert.equal(toHex(buildBlob(mine, templates, fields)), chip.blob_hex, chip.name);
  }
});

test("the catalog entry of an own chip has the same shape as an official one", () => {
  const chip = nand.find((c) => c.name === "MX35LF1GE4AB");
  const mine = catalogEntry(fromCatalog(chip), templates, fields);
  const { listed_by, ...rest } = chip;
  assert.deepEqual({ ...rest, listed_by: [], mine: true, blocked: "", datasheet: "" }, mine);
  validateProfileBlob(fromHex(mine.blob_hex));
});

test("a chip whose voltage is not known gets no profile, so nothing can arm it", () => {
  const entry = catalogEntry({ ...good, vcc_mv: null }, templates, fields);
  assert.equal(entry.blob_hex, null);
  assert.match(entry.blocked, /voltage/);
  assert.equal(entry.low_voltage, false);
  assert.equal(catalogEntry({ ...good, vcc_mv: 1800 }, templates, fields).low_voltage, true);
});

test("each mistake is reported on the field it belongs to", () => {
  assert.deepEqual(fieldsWithProblems({}), []);
  assert.deepEqual(fieldsWithProblems({ name: "" }), ["name"]);
  assert.deepEqual(fieldsWithProblems({ name: "A".repeat(23) }), []);
  assert.deepEqual(fieldsWithProblems({ name: "A".repeat(24) }), ["name"]);
  assert.deepEqual(fieldsWithProblems({ name: "caf\u00e9" }), ["name"]);
  assert.deepEqual(fieldsWithProblems({ id: [0xc8] }), ["id"]);
  assert.deepEqual(fieldsWithProblems({ id: [0xff, 0xff] }), ["id"]);
  assert.deepEqual(fieldsWithProblems({ id: [0, 0, 0] }), ["id"]);
  // The number printed as "2112" in some datasheets typed in as the data part.
  assert.deepEqual(fieldsWithProblems({ page_size: 2112 + 64 }), ["main_size"]);
  assert.deepEqual(fieldsWithProblems({ page_size: 8192 + 256, spare_size: 256 }), ["main_size"]);
  assert.deepEqual(fieldsWithProblems({ page_size: NaN }), ["main_size"]);
  assert.deepEqual(fieldsWithProblems({ page_size: 2048, spare_size: 0 }), ["spare_size"]);
  assert.deepEqual(fieldsWithProblems({ pages_per_block: 60 }), ["pages_per_block"]);
  assert.deepEqual(fieldsWithProblems({ total_blocks: 0 }), ["total_blocks"]);
  assert.deepEqual(fieldsWithProblems({ total_blocks: 1025, planes: 2 }), ["total_blocks"]);
  assert.deepEqual(fieldsWithProblems({ total_blocks: 1 << 20 }), ["total_blocks"]);
  assert.deepEqual(fieldsWithProblems({ planes: 3 }), ["planes"]);
  assert.deepEqual(fieldsWithProblems({ vcc_mv: undefined }), ["vcc_mv"]);
  assert.deepEqual(fieldsWithProblems({ vcc_mv: null }), []);
  assert.deepEqual(fieldsWithProblems({ profile: "nope" }), ["profile"]);
  // Micron's rules describe a 128-byte spare area, this chip has 64.
  assert.deepEqual(fieldsWithProblems({ profile: "micron" }), ["profile"]);
});

test("an ID is understood however it is typed or pasted", () => {
  for (const text of ["C8 99 7F", "c8997f", "0xC8 0x99 0x7F", "0xc8,0x99,0x7f", " C8-99-7F "]) {
    assert.deepEqual(parseId(text), [0xc8, 0x99, 0x7f], text);
  }
  for (const text of ["", "hello", "C8 9G", "C8 999"]) assert.deepEqual(parseId(text), [], text);
});

test("the size is shown as the datasheet prints it, and as the dump file will be", () => {
  assert.equal(describeSize(good), "That makes a 1 Gbit chip. A full dump is 132 MiB.");
  assert.match(describeSize({ ...good, total_blocks: 512 }), /512 Mbit/);
  assert.equal(describeSize({ ...good, total_blocks: 0 }), "");
});

test("Winbond and two-plane chips get the warning that goes with them", () => {
  assert.deepEqual(chipWarnings(good), []);
  assert.match(chipWarnings({ ...good, id: [0xef, 0xaa] })[0], /Winbond/);
  assert.match(chipWarnings({ ...good, planes: 2 })[0], /two planes/);
  assert.match(chipWarnings({ ...good, total_blocks: 4 })[0], /size/);
});

test("chips survive being written to a file and read back", () => {
  const chips = [
    good,
    { ...good, name: 'on # "odd" name', id: [0xc8, 0x99, 0x7f], vcc_mv: null, planes: 2,
      datasheet: 'https://example.com/a?b="c": {d}, # e' },
  ];
  assert.deepEqual(parseYaml(toYaml(chips)), chips);
});

test("a file with Windows line ends, or saved with a byte order mark, still loads", () => {
  assert.deepEqual(parseYaml(`\ufeff${toYaml([good]).replaceAll("\n", "\r\n")}`), [good]);
});

test("the files in db/chips/spi-nand/ can be loaded too", () => {
  const dir = new URL("../db/chips/spi-nand/", import.meta.url);
  let seen = 0;
  for (const file of readdirSync(dir)) {
    for (const chip of parseYaml(readFileSync(new URL(file, dir), "utf8"))) {
      const official = nand.find((c) => c.name === chip.name);
      assert.equal(toHex(buildBlob(chip, templates, fields)), official.blob_hex, chip.name);
      seen++;
    }
  }
  assert.ok(seen > 50);
});

test("a file that cannot be read says where and why, and loads nothing", () => {
  const text = toYaml([good]);
  assert.throws(() => parseYaml(text.replace("family: spi-nand", "family: spi-nor")), /MY-CHIP.*SPI NAND/);
  assert.throws(() => parseYaml(text.replace("{mfr", "{mfr: [")), /Line 4/);
  assert.throws(() => parseYaml(`${text}  overrides: {config_ecc_en_bit: 1}\n`), /overrides/);
  assert.throws(() => parseYaml(text + text), /twice/);
  assert.throws(() => parseYaml("hello"), /Line 1/);
  assert.throws(() => parseYaml("# only a comment"), /no chips/i);
  assert.throws(() => parseYaml(text.replace("geometry:", "geometri:")), /geometri/);
});

test("a file that leaves out the voltage means unknown, never 3.3 V", () => {
  const text = toYaml([good]).replace(/ {2}vcc_mv:.*\n/, "");
  assert.equal(parseYaml(text)[0].vcc_mv, null);
});
