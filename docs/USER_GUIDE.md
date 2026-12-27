# User Guide

Everything you need to install and operate the dumper: wiring, flashing, the
serial config menu, OpenFlash Studio (`web/`), ECC and read modes, Session v5
CLI options, post-processing, and troubleshooting. For the fastest first dump,
start with the [Quick Start](QUICKSTART.md). To modify firmware or add a chip,
see the [Developer Guide](DEVELOPER_GUIDE.md).

## Contents

- [What this tool does](#what-this-tool-does)
- [Installation](#installation)
- [Hardware](#hardware)
- [Building and flashing](#building-and-flashing)
- [The config menu](#the-config-menu)
- [OpenFlash Studio (`web/`)](#openflash-studio-web)
- [ECC: raw vs corrected](#ecc-raw-vs-corrected)
- [Read modes: single and quad](#read-modes-single-and-quad)
- [SPI NOR chips](#spi-nor-chips)
- [Serial EEPROMs (24xx, 25xx)](#serial-eeproms-24xx-25xx)
- [Running a dump](#running-a-dump)
- [The metadata sidecar](#the-metadata-sidecar)
- [Post-processing & triage](#post-processing--triage)
- [Repairing dumps by majority vote](#repairing-dumps-by-majority-vote)
- [Understanding the raw layout](#understanding-the-raw-layout)
- [Troubleshooting](#troubleshooting)

## What this tool does

It reads **SPI NAND**, **SPI NOR**, and **I2C/SPI serial EEPROMs** page by page
and streams CRC32-framed dumps over **USB-CDC (`NBIN`)** or **WiFi/TCP** to
either the `dump.py` CLI or the zero-install **OpenFlash Studio** browser UI. It
also exposes a read-only `flashrom` **`serprog`** interface (`SERP`).

The chip is **auto-detected** from its JEDEC ID (with **SFDP** for NOR and
**ONFI 1.0** for NAND), so geometry is pre-filled for you. The tool is
strictly read-only — it never programs or erases the chip.

## Installation

### 1. Clone & install Python dependencies

```bash
git clone https://github.com/udaravima/ESP32_SPI_Nand_Dumper.git
cd ESP32_SPI_Nand_Dumper

python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt pyserial
```

- `requirements-dev.txt` installs `pyyaml` and `pytest`.
- `pyserial` is optional and only required for `dump.py --serial`.

### 2. Install PlatformIO

```bash
pip install platformio
```

*(Or use the PlatformIO IDE extension in VS Code.)*

### 3. Linux USB serial permissions & `cdc_acm` check

Add your user to the serial group (log out and back in once):

```bash
sudo usermod -aG dialout "$USER"   # Debian/Ubuntu (use 'uucp' on Arch/Manjaro)
```

For **ESP32-S3** boards using native USB-CDC (`303a:1001`, *USB JTAG/serial
debug unit*), the Linux kernel requires the `cdc_acm` driver to create
`/dev/ttyACM0`. If the device shows up in `dmesg` without `/dev/ttyACM0`:

```bash
grep -rn cdc_acm /etc/modprobe.d/
sudo modprobe cdc_acm
```

If an `/etc/modprobe.d/*.conf` file contains `blacklist cdc_acm`, comment that
line out and rebuild initramfs (`sudo update-initramfs -u` on Debian/Ubuntu).

### 4. Browser / Node.js

- **OpenFlash Studio (`web/`):** Desktop **Chrome or Edge** for live WebSerial;
  any modern browser works for offline `.bin` inspection. No build step needed.
- **Node.js 22+ (optional):** Only required to run `node --test web/*.test.mjs`.

## Hardware

ESP32 I/O is **3.3 V**. A 3.3 V chip wires directly. A **1.8 V** part (e.g.
`MT29F2G01ABBGD`, `W25Q128JW`) must go through a level shifter on every signal
line — do not connect it directly.

Ready-made KiCad 10 carrier PCBs in this repo handle level shifting, rail
isolation, ESD clamping, and power cycling:

- **[ESP32-S3 Super Mini Carrier v2.1](../hardware/esp32-s3-supermini-carrier/README.md)** — `82 × 48 mm`, bidirectional Quad-SPI & I2C, battery OR-ing, `VBAT`/`V_TGT` telemetry, optional `SSD1306` OLED, piezo buzzer, ESD-protected Target UART bridge.
- **[ESP32-S3 Chip Hat v1.0](../hardware/esp32-chip-hat/README.md)** — `56 × 38 mm` reference carrier for DevKitC (`SN74AXC4T774`).

### Wiring

| Chip pin | Function | ESP32-classic | ESP32-S3 DevKitC | ESP32-S3 Super Mini |
|---|---|---|---|---|
| CLK | SPI clock | GPIO 18 | GPIO 12 | GPIO 12 |
| DI / SIO0 | MOSI / data 0 | GPIO 23 | GPIO 11 | GPIO 11 |
| DO / SIO1 | MISO / data 1 | GPIO 19 | GPIO 13 | GPIO 13 |
| WP# / SIO2 | data 2 (quad only) | GPIO 22 | GPIO 14 | **GPIO 8** |
| HOLD# / SIO3 | data 3 (quad only) | GPIO 21 | GPIO 9 | GPIO 9 |
| CS# | chip select | GPIO 5 | GPIO 10 | GPIO 10 |
| VCC | power | 3V3 | 3V3 | 3V3 (or Carrier `V_TGT`) |
| GND | ground | GND | GND | GND |

Pins live in [../src/board_pins.h](../src/board_pins.h). Classic uses VSPI
(`SPI3_HOST`); both S3 targets use FSPI (`SPI2_HOST`).

### Signal integrity

Long breadboard wires are the #1 cause of read errors at higher clocks. Keep
them short, place a 100 nF decoupling capacitor across VCC/GND near the chip,
and run **`[K]`** auto-clock calibration (or drop to 1 MHz) if you see retries.

### Write protection (belt and suspenders)

The firmware is **provably read-only** — it issues only read/reset/feature
opcodes and never sends WRITE ENABLE (`06h`), PROGRAM, or ERASE — and chips
power up locked (`WEL = 0`). Optional hardware backups:

- **10 kΩ pull-up on CS# to 3V3** keeps the chip deselected while ESP32 GPIOs float during reset.
- **Tie WP# low (single mode only)** freezes block-lock bits. In quad mode WP#/HOLD# act as SIO2/SIO3, so rely on the read-only firmware and power-on lock.

## Building and flashing

```bash
pio run -e esp32dev -t upload                                        # ESP32-classic
pio run -e esp32-s3-devkitc-1 -t upload                              # ESP32-S3 DevKitC
pio run -e esp32-s3-supermini -t upload --upload-port /dev/ttyACM0   # ESP32-S3 Super Mini
```

Each build automatically regenerates `src/nand_profiles_generated.h` from `db/`.

## The config menu

Open the serial monitor after flashing:

```bash
pio device monitor -b 115200
```

At boot, `setup()` prints the runtime capability report and opens the menu
(on `esp32-s3-supermini`, an extra Carrier v2.1 status banner displays `V_TGT`,
`RO/RW` interlock, battery voltage/`%`, OLED status, and buzzer state):

```
  ESP32 SPI Flash Dumper v4.0.0-rc.4 — Config
  Target rail: 3300 mV (3.3V) | Interlock: RO  ([V] power-cycle)
  Battery:     USB only | OLED: none | [Q] Buzzer: ON | [U] UART bridge
  Detected: spi-nand MT29F2G01ABAGD (0x2C 0x24 0x2C)
  -- Network --
  [1] WiFi SSID / [2] Password / [3] TCP Port
  -- SPI --
  [4] SPI Clock / [K] Auto-calibrate SPI clock (1..40 MHz ladder)
  [5] Read Mode / [6] Verify / [7] Max Retries
  [B] Batch pages/write: 1 (per-page)
  [E] ECC on read:  OFF (raw)
  -- NAND Geometry --
  [8] Page Size / [9] Pages/Block / [0] Total Blocks
  [S] START dump with above settings
```

Press **S** to save settings to NVS and enter the serve loop. Once in the serve
loop, press **`M`** anytime over serial to reopen the menu live (and remember
to close `pio device monitor` before opening `--serial` or WebSerial).

| Option | What it controls |
|---|---|
| `1` `2` `3` | WiFi SSID, password, TCP port (default `3333`) |
| `4` | SPI clock (`1/5/10/20/40 MHz` or custom Hz); in I2C mode toggles `100/400 kHz` |
| `K` | Auto-calibrate SPI clock ladder (`1..40 MHz`, verified twice against `1 MHz` baseline) |
| `5` | Read mode — Single x1 (reliable) or Quad x4 (self-tested with fallback) |
| `6` | Verify — read each page twice and compare |
| `7` | Max retries on a verify mismatch |
| `B` | Batch pages/write — coalesce N page-frames per TCP/USB write (auto-clamped to free heap) |
| `E` | ECC on read — OFF (raw) or ON (corrected); NAND only |
| `8` `9` `0` | Manual geometry override (NAND page/ppb/blocks or NOR size in KiB) |
| `F` | Cycle family (`NAND / NOR / I2C EEPROM / SPI EEPROM`) when no ID is detected |
| `C` | Choose chip when multiple resident parts share the same JEDEC ID |
| `P` / `R` | Pick serial EEPROM part / rescan I2C or re-read SPI status |
| `V` | *(Super Mini Carrier v2.1)* Runtime `700 ms` target power-cycle (also via onboard `GPIO0` `BOOT` button) |
| `Q` | *(Super Mini Carrier v2.1)* Toggle piezo buzzer mute |
| `U` | *(Super Mini Carrier v2.1)* Enter `3.3 V` Target UART console bridge on `J5` (`115200` baud; exit with **`Ctrl+]`**) |
| `S` | Save config to NVS and start serving dumps |

## OpenFlash Studio (`web/`)

**OpenFlash Studio** is a zero-install, zero-CDN static 6-tab workbench that
talks **Session v5** directly over USB WebSerial (`NBIN`) in Chrome/Edge and
also works **100% offline** on saved `.bin` files in any modern browser:

```bash
python3 -m http.server --directory web 8000
# Open http://localhost:8000 in Chrome or Edge
```

| Tab | What it does |
|---|---|
| **1. Identify & Chip DB** | Connects over WebSerial, runs `'I'`, searches all 453 chips in `web/chips_catalog.json` and shows how well each one is known (see [below](#how-far-to-trust-a-chip-entry)), stages/arms non-resident profiles (`'P'`/`'A'`), and shows interactive Carrier v2.1 / clip pinout SVGs. |
| **2. Dump & Heal** | Configures clock/ECC/mode/verify (`'C'`), runs full (`'G'`) or range (`'R'`) dumps with MB/s sparkline and live O(1) hover page-health heatmap, and heals bad pages (`'X'`). |
| **3. Hex & OOB Inspector** | Virtualized Hex + ASCII + Main/OOB/BBM viewer scaling to 256 MiB, byte decoder, pattern search, and browser-side ECC/OOB stripper. |
| **4. Verify, Diff & Repair** | Per-page CRC audit, 2-plane aliasing gauge, multi-dump diff, and majority-vote repair. |
| **5. Firmware Triage & Carve** | SHA-256, Shannon entropy map, 11 firmware signatures (`UBI#`, SquashFS, uImage, FDT/DTB, JFFS2, gzip, XZ, cpio, ELF, etc.), and `<dialog>` slice carver. |
| **6. Target UART Console** | Drives the Carrier v2.1 `[U]` UART bridge on `J5` with smooth `rAF`-coalesced output. |

### How far to trust a chip entry

A wrong page size or block count gives a bad dump **without any error message**, so the
chip list says where each entry comes from:

| Evidence | What it means |
|---|---|
| **Confirmed by a dump** | Someone read a real chip with this entry and the result was right. |
| **Listed by N projects** | N open projects describe the chip this way. They may have copied from each other, so check your first dump: does the Firmware Triage tab find what you expect? |
| **From its datasheet** | Typed in by hand from the maker's document. |
| **My chip** | You added it in this browser. See the next section. |
| **Held back** | Known, but not usable yet. The reason is next to it. The board never receives these. |

For a **1.8 V chip**, *Stage & arm* stays off until you tick that it is wired through a
level shifter. If it is wired straight to the ESP32, disconnect it at once: reading its ID
has already powered it with 3.3 V.

For a chip marked **raw dumps only**, the *On-die ECC* box is switched off and locked.

### Adding a chip that is not in the list

This works for SPI NAND chips. Have the datasheet open, then use one of these:

- **Add this chip** next to *Match in catalog*, when the board reads an ID that nobody
  knows. The ID is filled in. If the chip describes itself (ONFI), **Read layout from
  chip** fills in the sizes too.
- **Inspect**, then **Complete this entry**, on a held-back chip. The values that every
  source agrees on are filled in. Chips that need new firmware don't have this button.
- **Add chip** above the list, to type everything in.

What to look for in the datasheet:

| Field | Where to look |
|---|---|
| ID bytes | The "Read ID" table: maker, then device. Add the third byte only if the table has one. |
| Data and spare bytes | Printed as "2048 + 64 bytes per page". Enter 2048 and 64, **not** 2112. |
| Pages per block, blocks | The "memory organization" section. The form shows the total size as you type; it must match the size on the first page. |
| Dies | Search for "die select", "stacked" or "LUN". Chips with more than one die are **not supported**: the board can only read the first one. |
| Planes | Search for "plane". With two planes the wrong number gives a dump that looks fine but has wrong data in every second block. |
| Supply voltage | "VCC". If you choose *Not sure*, the chip is saved but can't be armed. |
| ECC status | Leave it at *Not sure* unless you find the same bits in the status register table. Then the chip can only be dumped raw, which is always safe. |

**Save & arm** sends the chip to the board, which refuses it if the ID doesn't match the
chip in the socket. A 1.8 V chip asks about the wiring first. To change or remove a chip,
open **Inspect** and choose **Edit** or **Delete**. The board keeps the copy it was given:
after changing an armed chip, arm it again. Until then the Studio refuses to read.

Your chips are kept **in this browser only, at this address**: another browser, or another
port, has its own list. **Download my chips** saves them as `my-chips.yml`, and **Load
chip file** reads such a file back. To use them with `dump.py`, copy the file into
`db/chips/`; every chip then needs a datasheet link and a known voltage.

To offer a chip to everyone, open **Inspect** and choose **Share on GitHub**. It opens a
public GitHub issue with the chip filled in; nothing is sent until you submit it there, and
you need a GitHub account. The chip must have a datasheet link and a known voltage. Your own
copy stays. Other people get the chip after a maintainer has checked and added it.

### What the Studio keeps after a reload

A reload or a browser restart brings back the loaded dump with its bad pages and bookmarks,
the repair slots, the picked chip, the UART log, the open tab, filters and page ranges, the
bridge address, and a new chip you typed but did not save. The line under the tabs says
**Saved in this browser** once the dump is stored.

- **Not kept:** the connection, what the board reported, the device console log, the position in the
  hex view, dump settings (they come from the
  board), a capture that is still running (the browser asks before you leave), a repair
  result (press *Compare & repair* again), and changes to a saved chip you did not save. WiFi names and
  passwords are never stored.
- **It belongs to one address.** `127.0.0.1:8765`, `localhost:8765` and `localhost:8000` each
  have their own dump and their own chips. If everything seems to be gone, check the address.
- **With two tabs open,** the last one that changes something is the one that comes back.
- **Dumps stay on this computer's disk** and can hold passwords and keys. On a shared computer,
  use **Clear saved work** when you are done, and close other Studio tabs first: an open tab
  stores its copy again at its next change. It does not remove your own chips.
- **Healing a restored dump** asks first whether the very same chip is connected. The board only
  reports the chip model, so pages of another device would be accepted too.
- If a dump doesn't fit, the line says **Not saved**, and nothing comes back after a reload.
  Download it before you close the page.

## ECC: raw vs corrected

SPI NAND chips have an on-die ECC engine that powers up **enabled**. This tool
defaults it **OFF** for dumping:

- **OFF (raw)** — literal stored bits including ECC parity bytes. Lossless for
  forensics and multi-dump majority voting. Because vendors rarely publish the
  on-die ECC layout, re-read with ECC ON when you want a corrected image.
- **ON (corrected)** — the chip corrects bit errors on read and the firmware
  reports uncorrectable / refresh-recommended counts plus the first 20 bad page
  indices.

## Read modes: single and quad

**Single x1** (`0Bh`) is the reliable default. **Quad x4** (`6Bh`) is faster
when SIO2/SIO3 are wired cleanly. When Quad is selected, the firmware runs a
self-test comparing quad vs single and **automatically falls back to single x1**
on mismatch. With verify on, repeated per-page quad disagreements also fall
back to single for the rest of the dump.

## SPI NOR chips

The same wiring reads 25-series SPI NOR flash (`W25Q`, `MX25L`, `GD25Q`, ...):

- No spare area or on-die ECC; raw dump is already the clean flash image (`nor_raw_dump_<time>.bin`).
- Sent in 4 KiB units (header flag bit 4 marks NOR).
- Chips > 16 MiB use 4-byte addressing (`B7h` mode restored on exit).
- Chips absent from the 366-chip table are auto-configured from **JESD216 SFDP**.
- Firmware never writes status registers, so quad mode runs only if QE is already set.

## Serial EEPROMs (24xx, 25xx)

Reads I2C **24xx** (`24C01..24CM02`) and SPI **25xx**/FRAM parts in the same
SOIC-8 clip (`python3 tools/chipdb.py --list --family i2c-eeprom` /
`spi-eeprom`). For 24xx, SDA lands on D0 (MOSI) and SCL on CLK; the firmware
releases SPI, runs I2C on those pins, and biases A0/A2/WP high and A1 low (add
4.7 kΩ external pull-ups for 400 kHz or long leads).

Because EEPROMs have no JEDEC ID, pick the part with **`[P]`** in the menu or
`python3 dump.py --chip AT24C256` (any alias works). The device verifies
presence (I2C ACK mask or SPI status register) before reading. Output is saved
as `eeprom_raw_dump_<time>.bin`.

## Running a dump

### WiFi TCP (default)

```bash
python3 dump.py --ip esp-dumper.local   # mDNS (or --ip 192.0.2.42 from serial log)
python3 dump.py                         # remembered in dump.config.json
```

### Direct USB-CDC binary mode (`NBIN`)

No WiFi required (requires `pyserial` and `pio device monitor` closed):

```bash
python3 dump.py --serial /dev/ttyACM0
python3 dump.py --serial /dev/ttyACM0 --baud 921600   # baud ignored on native USB-CDC
```

### Session v5 headless flags & surgical reads

```bash
# Override runtime config for this run without entering the menu ('C')
python3 dump.py --clock 10000000 --ecc off --single --retries 3 --batch 8

# Read only a slice of pages ('R')
python3 dump.py --start-page 0 --pages 64

# Re-read only pages listed in <dump>.badpages.json and patch in place ('X')
python3 dump.py --fix-badpages target/nand_raw_dump_*.bin

# Push a specific non-resident profile from db/ (ID is still cross-checked)
python3 dump.py --chip W25Q128JV
```

`dump.py` also recognises chips by itself and pushes the matching profile. It stops first in two cases:

- **The chip runs below 3 V.** It asks whether the chip is wired through a level
  shifter. In a script, where nobody can answer, it stops unless you add
  `--allow-low-voltage`. If the chip is wired straight to the ESP32, disconnect it at
  once: reading its ID has already powered it. **Not covered:** a SPI NOR chip that the
  board recognises by itself (shown as `sfdp`). No profile is sent then, so nothing asks.
  Check the voltage printed in its datasheet before you connect any chip.
- **The chip can only be dumped raw, and you asked for `--ecc on`.** We don't know how
  these chips report read errors, so ECC always stays off for them.

### Read-only `flashrom` `serprog` mode (`SERP`)

After the board is in the serve loop, `SERP` exposes a strictly read-only
`serprog` bridge (write/erase/status-mutation opcodes return `S_NAK`).

```bash
flashrom -p serprog:dev=/dev/ttyACM0:921600 -r bios.bin
```

*(For full MT29F2G01 NAND dumps, expected size is **286,261,248 bytes**: 2048 blocks × 64 pages × 2176 bytes.)*

## The metadata sidecar

Alongside each dump, `dump.py` writes `<dump>.bin.meta.json`:

```json
{
  "geometry": { "page_size": 2176, "spare_size": 128, "pages_per_block": 64,
                "total_blocks": 2048, "total_pages": 131072, "mfr_id": 44,
                "dev_id": 36, "page_addr_bits": 6, "flags": 0,
                "total_bytes": 286261248 },
  "start_page": 0,
  "ecc_on": false, "quad": false, "verify": true,
  "bytes_received": 286261248,
  "profile": { "name": "MT29F2G01ABAGD", "source": "resident" },
  "timestamp": "..."
}
```

`start_page` is the chip page the file starts at: `0` for a full dump, the
`--start-page` value for a range dump. Healing needs it to re-read the right pages. If an
older range dump doesn't have it, add it by hand before using `--fix-badpages` or
**Heal bad pages**.

## Post-processing & triage

```bash
# Fast triage: SHA-256, Shannon entropy, erased/zero %, plane check, signatures
python3 tools/triage_dump.py target/nand_raw_dump_*.bin

# CRC health report + triage in one command
python3 verify_dump.py target/nand_raw_dump_*.bin --triage

# Strip spare/OOB using geometry and bad-block marker from sidecar (or --profile)
python3 ecc_stripper.py target/nand_raw_dump_*.bin target/clean.bin \
        --meta target/nand_raw_dump_*.bin.meta.json
```

Without a sidecar, pass `--profile DS35Q1GA` or explicit `--page-size`,
`--spare-size`, `--pages-per-block`. Bad blocks use the vendor profile's
marker offset, width, good value, and page position, padded with `0xFF` to keep
filesystem offsets aligned.

## Repairing dumps by majority vote

**CRC-aware repair (preferred for proto-v2 dumps):**

```bash
python3 verify_dump.py d1.bin d2.bin d3.bin -o fixed.bin
```

Uses each page's CRC verdict from `<dump>.badpages.json` first and only
majority-votes where every dump flagged the page bad.

**Byte-level majority vote (no CRC verdicts):**

```bash
python3 tools/binary_compare_fix.py dump1.bin dump2.bin dump3.bin \
        -o target/corrected.bin -r target/report.txt
```

**Plane-select bug check (older MT29F2G01 dumps):**

```bash
python3 tools/check_planes.py target/dump.bin   # exit 1 = affected, re-dump
```

## Understanding the raw layout

Each raw page for the MT29F2G01 is **2176 bytes = 2048 main + 128 spare**:

- bytes `0..2047` — main data (4 × 512-byte ECC sectors)
- byte `2048` — bad-block marker (`0x00` = bad, `0xFF` = good)
- bytes `2049..2175` — spare: user metadata and on-die ECC parity

## Troubleshooting

| Symptom | Fix |
|---|---|
| `/dev/ttyACM0` missing on ESP32-S3 (`303a:1001`) | Run `sudo modprobe cdc_acm`; check `grep -rn cdc_acm /etc/modprobe.d/` for `blacklist cdc_acm`. Verify `dialout`/`uucp` group membership. |
| `--serial` or WebSerial port busy / no reply | Close `pio device monitor` first, and any browser tab connected to the board. Only one program can use the port. The board answers USB tools straight from its start menu, so you don't need to press **`S`**. |
| Verify retries > 0, mismatches | Run **`[K]`** auto-clock calibration, drop to 1 MHz, shorten wires, add a 100 nF cap, or repair across dumps with `verify_dump.py` / `binary_compare_fix.py`. |
| Quad self-test failed | Already fell back to single x1; dump is valid. Check SIO2/SIO3 wiring (`GPIO 8` on Super Mini, `GPIO 14` on DevKitC). |
| Dump shorter than expected | Check serial log for errors or power dips; heal missing/bad pages with `--fix-badpages` or OpenFlash Studio. |
| Carrier v2.1 `3.3 V` drops on battery only | `D4` Schottky drop + `U1` LDO dropout require `VBAT ≳ 3.8 V` for regulated `3.3 V`; plug in USB-C on a low cell. |
| Odd blocks repeat previous block's last page | Pre-fix MT29F2G01 dump; confirm with `tools/check_planes.py` and re-dump. |
| Chip is listed as **Held back** | The entry can't be used yet; the reason is in the table and under **Inspect**. If you have the datasheet, choose **Complete this entry** there. The button is missing when the chip needs new firmware (for example a start-up step, or more than one die). |
| `Detected: UNKNOWN` | In the Studio, press **Match in catalog**, then **Add this chip**. Without the Studio: set geometry via menu `8`/`9`/`0`, push via `--chip`, or add to `db/chips/`. |
| WiFi won't connect | Re-check SSID/password (menu `1`/`2`), or use USB-CDC (`--serial` / OpenFlash Studio). |
| `dump.py` can't connect over WiFi | Press **`S`** in the serial menu first: the board remembers your WiFi settings but waits at the menu after every power-up or reset. Then confirm `--ip esp-dumper.local` (or serial-log IP) and same LAN/subnet. |
| Board not in the router's device list, or no IP address | No WiFi name is set, or **`S`** has not been pressed since power-up. Set menu `1` and `2`, then press **`S`**. |
| `V_TGT` FAULT and a red LED on a bare Super Mini | Expected without the carrier: nothing is connected to the voltage-sense pin, so the reading is meaningless. On a real carrier, unplug and check `SW1`, fuse `F1` and the chip's orientation. |
