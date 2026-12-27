# SPI NAND Import Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Import the SPI NAND chips that open projects agree on, and show in the Studio and
`dump.py` how far each one can be trusted.

**Architecture:** `tools/import_spinand.py` parses local checkouts into one record type,
applies the rules from the design, and writes chip YAML plus a held-back list. The existing
generators carry the result into the web catalog. No firmware change.

**Tech stack:** Python 3 + PyYAML, plain JavaScript, pytest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-27-chip-import-and-add-chip-design.md`, step 1 only.

## Global constraints

- Facts only from other projects, each with a source link and pinned commit.
- minipro is never named as a project that lists a chip; it may veto a layout or give a voltage.
- Imported chips are `resident: false`, so `src/nand_profiles_generated.h` must not change.
- On-screen wording is "Listed by N projects", never "verified".
- An ECC status function that is not in the mapping table makes the chip raw only.
- Tests use small made-up sources and never download anything.
- No commit or push without the owner's permission.

## Review focus

1. A chip with a 2-byte ID that another chip shares with a different layout: must be held
   back, or the board would arm the wrong layout by itself. (Task 2)
2. ECC already switched on in the board's saved settings when a raw-only chip is armed: the
   dump must still run with ECC off. (Tasks 4 and 5)
3. `dump.py` with no terminal and a 1.8 V match: must stop, not arm. (Task 5)
4. A source checkout that is missing or has a changed format: must fail with a clear
   message, not write a shrunken database. (Task 2)
5. Searching for a held-back chip by ID or name: must appear with its reason, and must not
   be armable. (Task 4)

### Task 1: Trust fields and shared NAND profiles

**Files:** modify `tools/chipdb.py`; create `db/profiles/nand-{generic2,generic2-max,micron3,gd-uc,xtx4,xtx-g0xa,raw}.yml`; test `tests/test_chipdb_trust.py`.

**Produces:** `SCHEMES["generic2_max"]` = shift 4, mask 3, `{0: OK, 1: CORR, 2: UNCOR, 3: CORR_REFRESH}`;
`SCHEMES["raw"]` = shift 4, mask 3, `{}` (everything uncorrectable). Every flat dict gains
`listed_by: list[str]`, `confirmed: str`, `raw_only: bool` (`ecc_scheme == "raw"`).
`LOW_VCC_MV = 3000`; `is_low_voltage(flat) -> bool`.

- [x] Failing tests: both new schemes expand as above; a flat for DS35Q1GA has `listed_by == []`,
  `confirmed == ""`, `raw_only is False`; a chip on `nand-raw` has `raw_only is True` and its blob
  passes `unpack_blob`; packing is unchanged for MT29F2G01ABAGD (compare with the golden header).
- [x] Implement, add `confirmed:` to `MT29F2G01ABAGD.yml`, run, pass.

### Task 2: The importer

**Files:** create `tools/import_spinand.py`; test `tests/test_import_spinand.py` with sources built in `tmp_path`.

**Produces:**
- `Rec(src, name, mfr, dev, dev2, page, spare, ppb, blocks, planes, dies, direct_id, ecc, flags, file)`
- `parse_linux(dir)`, `parse_ufprog(dir)`, `parse_xfel(dir)` `-> list[Rec]`;
  `parse_minipro(dir)`, `parse_imsprog(dir)` `-> list[Check]` (`Check(src, mfr, dev, dev2, layout, vcc_mv)`)
- `sort_chips(recs, checks, hand_ids) -> (accepted: list[dict], held: list[dict])`
- `main(["SOURCES_DIR", "--dry-run"])`

- [x] Failing tests, one per rule: accepted chip has the right YAML fields; one project only; layout
  disagreement; stacked; two planes; direct ID; `NO_RAW_ACCESS`; Winbond; `HAS_CR_FEAT_BIT`; minipro
  veto; voltage missing; voltage disagreement; shared 2-byte ID; unmapped ECC becomes `nand-raw`;
  hand-written ID wins; a parser that finds nothing raises `ImportError_`; running twice gives
  identical files.
- [x] Implement, run, pass.

### Task 3: Import the real data

**Files:** create `db/chips/spi-nand/imported-*.yml`, `db/review/spi-nand.yml`; regenerate `web/chips_catalog.json`.

- [x] Run the importer on pinned checkouts; compare its counts with `lab/chipdb-research/`.
- [x] `python3 tools/chipdb.py`, all three generators; `git diff --exit-code src/ test/` is clean.

### Task 4: Catalog and Studio

**Files:** modify `tools/gen_web_catalog.py`, `web/app.js`, `web/index.html`, `web/styles.css`, `tests/fake_chip.py`; test `tests/test_web_catalog.py`, `tests/test_web_ui.py`.

**Produces:** catalog chips gain `listed_by`, `confirmed`, `raw_only`; top level gains `held_back`
(`name`, `id`, `reason`). `nand_templates` belongs to step 2 (the form) and is left out here.

- [x] Failing browser tests: an unknown imported chip is matched and armed; the evidence column reads
  "Listed by N projects" / "Confirmed by a dump"; a held-back chip is found by name and by ID, shows its
  reason and has no arm control; a 1.8 V chip needs a second, explicit confirmation; a raw-only chip
  disables the ECC box and dumps with ECC off although the board had it on.
- [x] Implement, run, pass. Look at a screenshot.

### Task 5: `dump.py` guards

**Files:** modify `dump.py`; test `tests/test_dump_session.py`.

- [x] Failing tests: 1.8 V match asks, and "no" pushes nothing; no terminal stops without
  `--allow-low-voltage`; raw-only with `--ecc on` stops before pushing; raw-only always sends ECC off.
- [x] Implement, run, pass.

### Task 6: Docs and full check

- [x] Update `db/README.md`, `CONTRIBUTING.md`, `README.md`, `HANDOVER.md`, `CHANGELOG.md`, user guide, and
  the counts in the design.
- [x] pytest, node, native tests and the generated-file check all pass.
