"""Cross-checks web/chips_catalog.json and web/analysis.js against Python tools."""
import json
import os
import shutil
import subprocess
import tempfile
import unittest

import ecc_stripper
import verify_dump
from tools import check_planes, chipdb, gen_web_catalog, import_spinand, triage_dump

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CATALOG_PATH = os.path.join(REPO, "web", "chips_catalog.json")


class TestWebCatalogParity(unittest.TestCase):
    def test_catalog_is_fresh_and_blobs_match_chipdb(self):
        db = chipdb.load_db()
        expected_text = gen_web_catalog.render_catalog(db)
        with open(CATALOG_PATH, encoding="utf-8") as fh:
            actual_text = fh.read()
        self.assertEqual(actual_text, expected_text, "Run python3 tools/gen_web_catalog.py")

        data = json.loads(actual_text)
        flats, _ = chipdb.validate_db(db)
        self.assertEqual(data["count"], len(flats))
        for entry in data["chips"]:
            flat = flats[entry["name"]]
            self.assertEqual(entry["blob_hex"], chipdb.pack_blob(flat).hex())
            for field in ("listed_by", "confirmed", "raw_only"):
                self.assertEqual(entry[field], flat[field])
            self.assertEqual(entry["low_voltage"], chipdb.is_low_voltage(flat))

    def test_held_back_chips_are_in_the_catalog_but_never_as_usable_chips(self):
        with open(CATALOG_PATH, encoding="utf-8") as fh:
            data = json.load(fh)
        held = {c["name"]: c for c in data["held_back"]}
        self.assertEqual(sorted(held), sorted(c["name"] for c in chipdb.load_held_back()))
        self.assertIn("start-up step", held["W25N01GV"]["reason"])
        self.assertEqual(held["W25N01GV"]["id"][:2], [0xEF, 0xAA])
        for entry in held.values():
            self.assertNotIn("blob_hex", entry)
        self.assertFalse(set(held) & {c["name"] for c in data["chips"]})

    def test_held_back_chips_say_what_a_person_may_complete(self):
        with open(CATALOG_PATH, encoding="utf-8") as fh:
            held = {c["name"]: c for c in json.load(fh)["held_back"]}
        # New firmware is needed for these: typing in a layout would not help.
        self.assertFalse(held["W25N01GV"]["completable"])
        reasons = {c["reason"] for c in held.values() if not c["completable"]}
        self.assertEqual(reasons, {import_spinand.REASONS[k] for k in
                                   ("STARTUP", "STACKED", "DIRECT_ID", "NO_RAW")})
        # Only values every project agrees on are offered.
        disagree = held["W25N01KV"]
        self.assertTrue(disagree["completable"])
        for field, value in disagree["agreed"].items():
            self.assertEqual({c[field] for c in disagree["claims"].values()}, {value})
        self.assertLess(len(disagree["agreed"]), 5)
        # A cross-check contradicted these, so agreement between projects is not enough.
        for chip in held.values():
            if chip["reason"] == import_spinand.REASONS["VETO"]:
                self.assertEqual(chip["agreed"], {})

    def test_there_is_a_template_for_every_nand_vendor_rule(self):
        with open(CATALOG_PATH, encoding="utf-8") as fh:
            data = json.load(fh)
        used = {c["profile"] for c in data["chips"] if c["family"] == "spi-nand"}
        self.assertLessEqual(used, set(data["nand_templates"]))
        self.assertEqual(data["nand_templates"]["nand-raw"]["rule"], "Not sure (raw dumps only)")
        self.assertEqual(data["nand_templates"]["nand-gd-uc"]["rule"],
                         "status bits 4-6: 0 clean, 1-6 fixed, 7 lost")
        self.assertEqual(data["blob_fields"]["page_size"], [6 + 28, 4])


@unittest.skipUnless(shutil.which("node"), "node required for Python/JS parity tests")
class TestWebAnalysisParity(unittest.TestCase):
    def _run_node(self, script, payload):
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", script],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            cwd=REPO,
            check=True,
        )
        return json.loads(proc.stdout)

    def test_ecc_stripper_parity(self):
        ps, ss, ppb = 24, 8, 4
        raw = bytearray(b"\xFF" * (ps * ppb * 3))
        for p in range(ppb * 3):
            raw[p * ps:p * ps + (ps - ss)] = bytes([(p * 17 + i) & 0xFF for i in range(ps - ss)])
        # Bad block 1 marked on last page at spare+2
        raw[7 * ps + (ps - ss) + 2] = 0x00
        bbm = {"offset": 2, "length": 1, "good": 0xFF, "pages": ("first", "last")}

        with tempfile.TemporaryDirectory() as td:
            inp = os.path.join(td, "raw.bin")
            out = os.path.join(td, "clean.bin")
            with open(inp, "wb") as f:
                f.write(raw)
            py_bad = ecc_stripper.strip(inp, out, ps, ss, ppb, bbm)
            with open(out, "rb") as f:
                py_clean = f.read()

        js_res = self._run_node(
            """
            import fs from "node:fs";
            import { stripEccOob } from "./web/analysis.js";
            const input = JSON.parse(fs.readFileSync(0, "utf8"));
            const raw = Uint8Array.from(input.raw);
            const r = stripEccOob(raw, input.opts);
            console.log(JSON.stringify({ badBlocks: r.badBlocks, clean: Array.from(r.cleanData) }));
            """,
            {"raw": list(raw), "opts": {"pageSize": ps, "spareSize": ss, "pagesPerBlock": ppb, "bbm": bbm}},
        )
        self.assertEqual(js_res["badBlocks"], py_bad)
        self.assertEqual(bytes(js_res["clean"]), py_clean)

    def test_verify_repair_and_planes_and_triage_parity(self):
        ps, ppb = 16, 4
        d0 = bytearray(8192)
        for i in range(len(d0)):
            d0[i] = (i * 37 + 11) & 0xFF
        # Force block 1 to mirror last page of block 0 (plane-select aliasing bug)
        ref = d0[ppb * ps - ps:ppb * ps]
        for p in range(ppb):
            d0[ppb * ps + p * ps:ppb * ps + (p + 1) * ps] = ref
        # Embed UBI# at 0 and SquashFS at 4096
        d0[0:4] = b"UBI#"
        d0[4096:4100] = b"hsqs"
        d1 = bytearray(d0)
        d2 = bytearray(d0)
        d0[20] ^= 0xFF  # bad in d0 only (page 1)
        d1[40] ^= 0xAA  # page 2 bad in all dumps -> majority picks d0/d2

        py_aff, py_clean, py_inc = check_planes.classify_odd_blocks(bytes(d0), ps, ppb)
        self.assertEqual(py_aff, [1])
        py_sigs = [(h["offset"], h["name"]) for h in triage_dump.scan_signatures(bytes(d0))]
        with tempfile.TemporaryDirectory() as td:
            paths = []
            for idx, data, bad in ((0, d0, [1, 2]), (1, d1, [2]), (2, d2, [2])):
                p = os.path.join(td, f"d{idx}.bin")
                with open(p, "wb") as f:
                    f.write(data)
                with open(p + ".badpages.json", "w") as f:
                    json.dump({"bad_pages": bad}, f)
                paths.append(p)
            out = os.path.join(td, "rep.bin")
            py_good, py_maj = verify_dump.repair(paths, out, ps, len(d0) // ps)
            with open(out, "rb") as f:
                py_rep = f.read()

        js_res = self._run_node(
            """
            import fs from "node:fs";
            import { classifyOddBlocks, scanSignatures } from "./web/protocol.js";
            import { repairDumps } from "./web/analysis.js";
            const input = JSON.parse(fs.readFileSync(0, "utf8"));
            const dumps = input.dumps.map((d) => ({
              name: d.name,
              data: Uint8Array.from(d.data),
              badPages: d.badPages,
            }));
            const rep = repairDumps(dumps, { pageSize: input.ps, strategy: "crc-guided" });
            const planes = classifyOddBlocks(dumps[0].data, input.ps, input.ppb);
            const sigs = scanSignatures(dumps[0].data).map((h) => [h.offset, h.name]);
            console.log(JSON.stringify({
              takenGoodPages: rep.takenGoodPages,
              majorityPages: rep.majorityPages,
              repaired: Array.from(rep.repairedData),
              planes,
              sigs,
            }));
            """,
            {
                "ps": ps,
                "ppb": ppb,
                "dumps": [
                    {"name": "d0.bin", "data": list(d0), "badPages": [1, 2]},
                    {"name": "d1.bin", "data": list(d1), "badPages": [2]},
                    {"name": "d2.bin", "data": list(d2), "badPages": [2]},
                ],
            },
        )
        self.assertEqual(js_res["takenGoodPages"], py_good)
        self.assertEqual(js_res["majorityPages"], py_maj)
        self.assertEqual(bytes(js_res["repaired"]), py_rep)
        self.assertEqual(js_res["planes"]["affected"], py_aff)
        self.assertEqual(js_res["planes"]["clean"], py_clean)
        self.assertEqual(js_res["planes"]["inconclusive"], py_inc)
        self.assertEqual([tuple(s) for s in js_res["sigs"]], py_sigs)


if __name__ == "__main__":
    unittest.main()
