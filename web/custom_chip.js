// Chips a person adds in the Studio: checking them, building their profile, and
// reading and writing them in the db/chips/ file format. No DOM and no storage here.
//
// A chip is a plain object:
//   { name, id: [mfr, dev, dev2?], page_size, spare_size, pages_per_block,
//     total_blocks, planes, vcc_mv: 3300 | 1800 | null, profile, datasheet }
// page_size includes the spare bytes, as everywhere in db/. vcc_mv null means "not sure".
import { crc32, fromHex, toHex } from "./protocol.js";

const NAME_MAX = 23;
const MAX_PAGE_SIZE = 8192; // the firmware's page buffer
const LOW_VCC_MV = 3000;
const WINBOND = 0xef;
const ID_HAS_THIRD_BYTE = 1;

const isPowerOfTwo = (n) => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
const isCount = (n) => Number.isInteger(n) && n > 0;

// Same rules as check_flat() in tools/chipdb.py, plus checks for typing mistakes.
// Returns [{ field, message }], empty when the chip is fine.
export function checkChip(chip, templates) {
  const problems = [];
  const bad = (field, message) => problems.push({ field, message });
  const { name, id, page_size: page, spare_size: spare, pages_per_block: ppb,
    total_blocks: blocks, planes, vcc_mv: vcc } = chip;

  if (!name) bad("name", "Enter the part name.");
  else if (!/^[\x20-\x7e]+$/.test(name)) bad("name", "Use plain letters, digits and signs only.");
  else if (name.length > NAME_MAX) bad("name", `Use at most ${NAME_MAX} characters.`);

  if (id.length < 2 || id.length > 3 || !id.every((b) => Number.isInteger(b) && b >= 0 && b <= 0xff)) {
    bad("id", "Enter two or three bytes in hex, for example C8 99.");
  } else if (id.every((b) => b === 0xff) || id.every((b) => b === 0)) {
    bad("id", "All FF or all 00 is what the board reads when no chip answers.");
  }

  const main = page - spare;
  if (!isPowerOfTwo(main)) {
    bad("main_size", "Enter the data bytes without the spare bytes. It is normally 2048 or 4096.");
  } else if (page > MAX_PAGE_SIZE) {
    bad("main_size", `The board reads at most ${MAX_PAGE_SIZE} bytes per page, spare included.`);
  }
  if (!isCount(spare)) bad("spare_size", "Enter the spare (OOB) bytes per page, for example 64.");
  else if (spare >= main) bad("spare_size", "The spare area must be smaller than the data area.");

  if (!isPowerOfTwo(ppb)) bad("pages_per_block", "This must be 64, 128 or another power of two.");
  const planesOk = [1, 2, 4].includes(planes);
  if (!planesOk) bad("planes", "Choose 1, 2 or 4.");
  if (!isCount(blocks)) bad("total_blocks", "Enter the number of blocks, for example 1024.");
  else if (planesOk && blocks % planes) bad("total_blocks", `This must divide evenly into ${planes} planes.`);
  else if (page * ppb * blocks >= 2 ** 32) bad("total_blocks", "The whole chip must be smaller than 4 GiB.");

  if (vcc !== null && vcc !== 3300 && vcc !== 1800) bad("vcc_mv", "Choose the supply voltage, or Not sure.");

  const template = Object.hasOwn(templates, chip.profile) ? templates[chip.profile] : null;
  if (!template) bad("profile", "Choose the vendor rules, or Not sure.");
  else if (isCount(spare)) {
    const regions = [...template.oob_free, ...template.oob_ecc, [template.bbm.offset, template.bbm.length]];
    const needed = Math.max(...regions.map(([offset, length]) => offset + length));
    if (needed > spare) {
      bad("profile", `These rules describe a spare area of ${needed} bytes; this chip has ${spare}.`);
    }
  }
  return problems;
}

// Reads an ID the way people type or paste it: "C8 99", "0xC8, 0x99", "c8997f". [] if it isn't one.
export function parseId(text) {
  const parts = text.replace(/0x/gi, " ").split(/[\s,:;-]+/).filter(Boolean);
  const bytes = parts.flatMap((p) => (p.length > 2 && p.length % 2 === 0 ? p.match(/../g) : [p]));
  return bytes.every((b) => /^[0-9a-f]{1,2}$/i.test(b)) ? bytes.map((b) => parseInt(b, 16)) : [];
}

const dataMbit = (chip) =>
  ((chip.page_size - chip.spare_size) * chip.pages_per_block * chip.total_blocks * 8) / 2 ** 20;

// The capacity as a datasheet prints it, so a wrong number is easy to notice.
export function describeSize(chip) {
  const mbit = dataMbit(chip);
  if (!(mbit > 0)) return "";
  const dumpMib = (chip.page_size * chip.pages_per_block * chip.total_blocks) / 2 ** 20;
  const size = mbit >= 1024 ? `${mbit / 1024} Gbit` : `${mbit} Mbit`;
  return `That makes a ${size} chip. A full dump is ${Math.round(dumpMib * 10) / 10} MiB.`;
}

// Things that are allowed but can give a wrong dump.
export function chipWarnings(chip) {
  const out = [];
  if (chip.id[0] === WINBOND) {
    out.push("Winbond chips can power up in a mode that leaves the spare bytes out, and the board "
      + "cannot switch it off yet. The dump may be shifted.");
  }
  if (chip.planes > 1) {
    out.push("Some chips with two planes need the plane number in every read. If the dump repeats "
      + "data in odd blocks, this entry is wrong. Check the datasheet.");
  }
  const mbit = dataMbit(chip);
  if (mbit > 0 && (mbit < 512 || mbit > 8192)) {
    out.push(`A size of ${mbit} Mbit is unusual for SPI NAND (512 Mbit to 8 Gbit). Check the numbers.`);
  }
  return out;
}

// The vendor logic stays in Python: this only fills the chip's own values into a
// ready-made profile. `fields` maps each value to [offset, size] in the blob.
export function buildBlob(chip, templates, fields) {
  const blob = fromHex(templates[chip.profile].blob_hex);
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const [nameAt, nameSize] = fields.name;
  blob.fill(0, nameAt, nameAt + nameSize);
  blob.set(new TextEncoder().encode(chip.name), nameAt);
  const values = {
    id_mfr: chip.id[0], id_dev: chip.id[1], id_dev2: chip.id[2] ?? 0,
    id_flags: chip.id.length === 3 ? ID_HAS_THIRD_BYTE : 0,
    page_size: chip.page_size, spare_size: chip.spare_size, pages_per_block: chip.pages_per_block,
    total_blocks: chip.total_blocks, planes: chip.planes, vcc_mv: chip.vcc_mv,
  };
  for (const [name, value] of Object.entries(values)) {
    const [at, size] = fields[name];
    if (size === 1) view.setUint8(at, value);
    else if (size === 2) view.setUint16(at, value, true);
    else view.setUint32(at, value, true);
  }
  view.setUint32(blob.length - 4, crc32(blob, 0, blob.length - 4), true);
  return blob;
}

// The same shape as an entry of chips_catalog.json. `blocked` says why it can't be armed.
export function catalogEntry(chip, templates, fields, blocked = "") {
  const why = blocked || (chip.vcc_mv === null
    ? "Its supply voltage is not known. Edit the chip and choose 3.3 V or 1.8 V first." : "");
  const { rule, ...template } = templates[chip.profile];
  return {
    ...template,
    name: chip.name,
    id: [chip.id[0], chip.id[1], chip.id[2] ?? 0],
    id_flags: chip.id.length === 3 ? ID_HAS_THIRD_BYTE : 0,
    vcc_mv: chip.vcc_mv,
    low_voltage: chip.vcc_mv !== null && chip.vcc_mv < LOW_VCC_MV,
    page_size: chip.page_size,
    spare_size: chip.spare_size,
    pages_per_block: chip.pages_per_block,
    total_blocks: chip.total_blocks,
    size_bytes: chip.page_size * chip.pages_per_block * chip.total_blocks,
    planes: chip.planes,
    blob_hex: why ? null : toHex(buildBlob(chip, templates, fields)),
    listed_by: [],
    datasheet: chip.datasheet,
    mine: true,
    blocked: why,
  };
}

// ---- The db/chips/ file format ----
const hexByte = (b) => `0x${b.toString(16).toUpperCase().padStart(2, "0")}`;

export function toYaml(chips) {
  const lines = [
    "# Chips added in OpenFlash Studio. Load this file there, or copy it into db/chips/.",
    "# tools/chipdb.py needs a datasheet (or source) and a known vcc_mv for every chip.",
  ];
  for (const c of chips) {
    const dev2 = c.id.length === 3 ? `, dev2: ${hexByte(c.id[2])}` : "";
    lines.push(
      `${JSON.stringify(c.name)}:`,
      `  id: {mfr: ${hexByte(c.id[0])}, dev: ${hexByte(c.id[1])}${dev2}}`,
      "  family: spi-nand",
      `  profile: ${c.profile}`,
      `  geometry: {page_size: ${c.page_size}, spare_size: ${c.spare_size}, `
        + `pages_per_block: ${c.pages_per_block}, total_blocks: ${c.total_blocks}, planes: ${c.planes}}`,
      `  vcc_mv: ${c.vcc_mv === null ? "null   # not known" : c.vcc_mv}`,
      "  resident: false",
    );
    if (c.datasheet) lines.push(`  datasheet: ${JSON.stringify(c.datasheet)}`);
  }
  return `${lines.join("\n")}\n`;
}

// ---- Sharing ----
const NEW_ISSUE = "https://github.com/udaravima/ESP32_SPI_Nand_Dumper/issues/new";

// What others would need before they could check and use this chip, or "".
export function shareProblem(chip) {
  const missing = [];
  if (!/^https?:\/\/\S+$/i.test(chip.datasheet)) missing.push("a datasheet link");
  if (chip.vcc_mv === null) missing.push("a known supply voltage");
  return missing.length ? `Choose Edit and add ${missing.join(" and ")} to share this chip.` : "";
}

// Opens .github/ISSUE_TEMPLATE/share-chip.yml with this chip filled in. No labels here:
// GitHub answers 404 when someone without rights on the project asks for one.
export function shareUrl(chip) {
  return `${NEW_ISSUE}?${new URLSearchParams({
    template: "share-chip.yml", title: `Add chip: ${chip.name}`, chip: toYaml([chip]),
  })}`;
}

// Does this catalog entry describe the same chip? Its vendor rules may be better than ours.
export function isSameChip(chip, entry) {
  const id = entry.id_flags & ID_HAS_THIRD_BYTE ? entry.id : entry.id.slice(0, 2);
  return String(id) === String(chip.id)
    && ["page_size", "spare_size", "pages_per_block", "total_blocks", "planes", "vcc_mv"]
      .every((key) => chip[key] === entry[key]);
}

// One value of a `key: value` line: {a: 1}, [a, b], "text", 0x2C, 64, null or a bare word.
function parseValue(text) {
  let at = 0;
  const skip = () => { while (text[at] === " ") at++; };
  const expect = (ch) => {
    skip();
    if (text[at] !== ch) throw new Error(`expected "${ch}"`);
    at++;
  };
  const scalar = () => {
    const quoted = /^"(?:[^"\\]|\\.)*"/.exec(text.slice(at));
    if (quoted) {
      at += quoted[0].length;
      return JSON.parse(quoted[0]);
    }
    const bare = /^[^\s,:{}[\]"#][^,{}[\]"#]*/.exec(text.slice(at));
    if (!bare) throw new Error("a value is missing");
    at += bare[0].length;
    const word = bare[0].trim();
    if (/^(0x[0-9a-f]+|\d+)$/i.test(word)) return Number(word);
    if (word === "null" || word === "~") return null;
    return word === "true" ? true : word === "false" ? false : word;
  };
  const list = (close, item) => {
    at++;
    skip();
    while (text[at] !== close) {
      item();
      skip();
      if (text[at] !== close) expect(",");
      skip();
    }
    at++;
  };
  const value = () => {
    skip();
    if (text[at] === "[") {
      const out = [];
      list("]", () => out.push(value()));
      return out;
    }
    if (text[at] === "{") {
      const out = {};
      list("}", () => {
        const key = /^\w+/.exec(text.slice(at));
        if (!key) throw new Error("a name is missing");
        at += key[0].length;
        expect(":");
        out[key[0]] = value();
      });
      return out;
    }
    return scalar();
  };
  const result = value();
  skip();
  if (at < text.length && text[at] !== "#") throw new Error(`unexpected "${text.slice(at, at + 10)}"`);
  return result;
}

const KNOWN_KEYS = new Set(["id", "family", "profile", "geometry", "vcc_mv", "resident", "datasheet",
  "source", "notes", "aliases", "listed_by", "confirmed", "read_mode"]);

function chipFromFile(name, raw) {
  const unknown = Object.keys(raw).find((k) => !KNOWN_KEYS.has(k));
  if (unknown) throw new Error(`${name}: the form cannot hold "${unknown}".`);
  if (raw.family !== "spi-nand") throw new Error(`${name}: only SPI NAND chips can be loaded.`);
  if ((raw.read_mode ?? "single") !== "single") throw new Error(`${name}: only read_mode single can be loaded.`);
  const { id, geometry: g } = raw;
  if (!id || !g) throw new Error(`${name}: "${id ? "geometry" : "id"}" is missing.`);
  return {
    name,
    id: [id.mfr, id.dev, ...(id.dev2 == null ? [] : [id.dev2])],
    page_size: g.page_size,
    spare_size: g.spare_size,
    pages_per_block: g.pages_per_block,
    total_blocks: g.total_blocks,
    planes: g.planes ?? 1,
    vcc_mv: raw.vcc_mv ?? null, // left out means unknown here, never 3.3 V
    profile: raw.profile,
    datasheet: String(raw.datasheet || raw.source || ""),
  };
}

// Reads files written by toYaml(), and the one-line-per-field files in db/chips/.
// Throws with the line number or chip name; the values still need checkChip().
export function parseYaml(text) {
  const raw = new Map();
  let current = null;
  text.replace(/^\ufeff/, "").split(/\r?\n/).forEach((line, i) => {
    if (/^\s*(#.*)?$/.test(line)) return;
    try {
      const top = /^("(?:[^"\\]|\\.)*"|[^\s"#:][^:]*):\s*(#.*)?$/.exec(line);
      const field = /^ {2}(\w+):(.*)$/.exec(line);
      if (top) {
        const name = String(top[1].startsWith('"') ? JSON.parse(top[1]) : top[1].trim());
        if (raw.has(name)) throw new Error(`"${name}" is in the file twice`);
        raw.set(name, current = {});
      } else if (field && current) {
        current[field[1]] = parseValue(field[2]);
      } else {
        throw new Error("this is not a chip file the Studio can read");
      }
    } catch (err) {
      throw new Error(`Line ${i + 1}: ${err.message}.`.replace("..", "."));
    }
  });
  if (!raw.size) throw new Error("There are no chips in this file.");
  return [...raw].map(([name, chip]) => chipFromFile(name, chip));
}
