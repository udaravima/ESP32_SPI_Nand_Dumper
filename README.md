# ESP32 SPI NAND / NOR / EEPROM Dumper

A chip-agnostic, **read-only** ESP32 flash extraction suite for **SPI NAND**, **SPI NOR**, and **I2C/SPI serial EEPROMs** (plus a host-tested Microwire `93Cxx` reader). It **auto-detects the chip** by JEDEC ID (with SFDP / ONFI 1.0 auto-discovery), loads geometry and vendor quirks from a community-editable chip database (`db/`), and streams CRC32-framed dumps over **USB-CDC (`--serial`)**, **WiFi TCP (`esp-dumper.local`)**, or the zero-install **OpenFlash Studio (`web/`)** WebSerial workbench.

Builds for **ESP32-classic**, **ESP32-S3 DevKitC**, and **ESP32-S3 Super Mini** (Carrier v2.1) from a single source tree. Verified on the **Micron MT29F2G01** (2 Gbit, JEDEC `0x2C 0x24`) plus host/native simulators; adding another chip is a few lines of YAML — see [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- **[Quick Start](docs/QUICKSTART.md)** — install and complete your first dump in ~10 minutes.
- **[User Guide](docs/USER_GUIDE.md)** — full operation: installation, wiring, config menu, OpenFlash Studio, ECC modes, Session v5 CLI, troubleshooting.
- **[Developer Guide](docs/DEVELOPER_GUIDE.md)** — architecture, Session v5 wire protocol, chip database codegen, OpenFlash Studio internals, tests, adding a chip or board.
- **[Handover](HANDOVER.md)** — current project state, verification matrix, active hardware/software milestones, and key gotchas.
- **[Hardware Test Plan](docs/hardware-test-plan.md)** — step-by-step silicon bring-up across all chip families and boards.
- **[Carrier Board v2.1 (ESP32-S3 Super Mini)](hardware/esp32-s3-supermini-carrier/README.md)** — KiCad 10 PCB, SI-polished routing, JLCPCB fab & Economic PCBA exports.
- **[Chip Hat v1.0 (ESP32-S3 DevKitC)](hardware/esp32-chip-hat/README.md)** — reference carrier PCB (`SN74AXC4T774` fixed-direction SPI/Microwire).
- **[v3.0 OpenLab Pro Roadmap](docs/ROADMAP_V3_OPENLAB_PRO.md)** — planned next-gen modular hardware & firmware spec after `v4.0.0` stable.
- **[Changelog](CHANGELOG.md)** · **[Contributing](CONTRIBUTING.md)**

## Features

- **Multi-family read-only extraction** — **SPI NAND**, **SPI NOR** (366 chips from flashrom's tables + SFDP fallback), **I2C 24xx EEPROMs** (13 parts, shared-pin I2C inside the SOIC-8 clip), **SPI 25xx EEPROMs/FRAM** (16 parts), and host-tested **Microwire `93Cxx`** sequencer (`src/mw_seq.*`).
- **Auto-detect + 453-chip database (`db/`)** — 453 validated chips (217 compiled resident into firmware; `dump.py` and `web/` push any non-resident profile via fail-closed `PRF` schema v2 blobs with echo verification). 56 of the 58 SPI NAND chips are imported from other open projects and **not yet confirmed by a real dump**; the Studio shows the evidence for each chip. A SPI NAND chip that is missing can be added in the Studio with a form. Includes **ONFI 1.0** parameter page discovery for SPI NAND and **JESD216 SFDP** for SPI NOR.
- **Session v5 binary protocol over USB-CDC or WiFi TCP** — supports `'I'` info, `'P'`/`'A'` two-phase profile push, `'G'` full dump, `'R'` surgical range read, `'X'` selective bad-page healing, `'C'` headless runtime config overrides, and mDNS advertisement (`esp-dumper.local`).
- **Per-page CRC32 integrity + dual-core ping-pong pipe** — every page frame carries a CRC32 checked by the host (failures pinned in `<dump>.badpages.json` while preserving raw bytes). `dump_pipe_esp` overlaps SPI reads with transport writes across both ESP32 cores.
- **Read-only `flashrom` `serprog` bridge** — `SERP` binary knock exposes a strictly read-only `serprog` SPI interface (write/erase/status-mutation opcodes return `S_NAK`).
- **Auto-clock calibration (`[K]`)** — steps `1..40 MHz` verifying two reads per speed against a `1 MHz` baseline.
- **ECC selectable per dump, default OFF/raw** — raw preserves literal stored bits + parity; ON runs on-die correction and reports uncorrectable pages. Quad (x4) self-tests against single (x1) with automatic fallback.
- **OpenFlash Studio (`web/`)** — zero-install, zero-CDN 6-tab hardware workbench for Chrome/Edge (`NBIN` Session v5 over `navigator.serial`) and 100% offline `.bin` inspection:
  1. Identify & 453-chip DB (`'P'`/`'A'` staging)
  2. Dump & Heal (MB/s sparkline, O(1) hover page-health heatmap, `'X'` healing)
  3. Virtualized 256 MiB Hex/OOB/BBM Inspector & ECC stripper
  4. Verify, Diff & Majority-Vote Repair (2-plane aliasing gauge)
  5. Firmware Triage & Carve (Shannon entropy map, 11 signatures, `<dialog>` carver)
  6. Target UART Console (`[U]` bridge, `Ctrl+]` exit)
- **Three firmware targets & two KiCad 10 carrier PCBs** — `esp32dev`, `esp32-s3-devkitc-1`, and `esp32-s3-supermini` (4 MB flash / 2 MB PSRAM, `VBAT` telemetry, `SSD1306` `I2C1` OLED, piezo buzzer `[Q]`, `GPIO0` runtime power-cycle `[V]`, Target UART bridge `[U]`). Includes `tools/export_jlcpcb_cpl.py` for exact JLCPCB CPL and SMD Economic PCBA exports.

## Installation

### 1. Clone the repository

```bash
git clone https://github.com/udaravima/ESP32_SPI_Nand_Dumper.git
cd ESP32_SPI_Nand_Dumper
```

### 2. Set up Python (CLI tools, tests & optional USB-CDC)

Python 3.10+ recommended. Creating a virtual environment keeps dependencies isolated:

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt pyserial
```

- `requirements-dev.txt` installs `pyyaml`, `pytest`, and `playwright` (needed for `tools/chipdb.py`, codegen scripts, and tests; the browser tests also need Google Chrome).
- `pyserial` is optional and only required for `dump.py --serial <port>` (direct USB-CDC binary mode).

### 3. Install PlatformIO (to build, flash & run C tests)

```bash
pip install platformio
```

*(Alternatively, install the PlatformIO IDE extension in VS Code.)* On the first build, PlatformIO automatically downloads the ESP32 toolchain and runs `tools/gen_profiles.py` to regenerate `src/nand_profiles_generated.h` from `db/`.

### 4. Configure Linux USB serial permissions (ESP32-S3 native USB note)

On Linux, add your user to the serial group (log out and back in once):

```bash
# Debian / Ubuntu
sudo usermod -aG dialout "$USER"

# Arch / Manjaro
sudo usermod -aG uucp "$USER"
```

> **ESP32-S3 Super Mini (`/dev/ttyACM0` missing?):** The ESP32-S3 uses native USB-CDC (`303a:1001`, *USB JTAG/serial debug unit*). If `dmesg` shows the device attaching but `/dev/ttyACM0` does not appear, check whether `cdc_acm` is blacklisted:
>
> ```bash
> grep -rn cdc_acm /etc/modprobe.d/
> sudo modprobe cdc_acm          # load immediately to verify /dev/ttyACM0 appears
> ```
>
> If a file under `/etc/modprobe.d/` contains `blacklist cdc_acm`, comment out that line and run `sudo update-initramfs -u` (Debian/Ubuntu) so `/dev/ttyACM0` appears automatically after reboot.

### 5. Browser & optional Node.js (for OpenFlash Studio)

- **Running `web/`:** No npm install or build step is required. Any modern browser handles offline `.bin` analysis; **Chrome or Edge** (desktop) is required for live USB WebSerial.
- **Running `web/` unit tests:** Install **Node.js 22+** (or 20+) to run `node --test web/*.test.mjs`.

## Hardware Setup

ESP32 GPIO is **3.3 V**. A 3.3 V chip (e.g. `MT29F2G01ABAGD`, `W25Q64JV`) wires directly; a **1.8 V** part (e.g. `MT29F2G01ABBGD`, `W25Q128JW`) **must** use a level shifter (built into both carrier PCBs). Keep wires short — long jumpers cause bit flips at higher clocks.

### Wiring

| Chip pin | Function | ESP32-classic (`esp32dev`) | ESP32-S3 DevKitC (`esp32-s3-devkitc-1`) | ESP32-S3 Super Mini (`esp32-s3-supermini`) |
|---|---|---|---|---|
| CLK | SPI Clock | GPIO 18 | GPIO 12 | GPIO 12 |
| DI / SIO0 | MOSI / IO0 | GPIO 23 | GPIO 11 | GPIO 11 |
| DO / SIO1 | MISO / IO1 | GPIO 19 | GPIO 13 | GPIO 13 |
| WP# / SIO2 | IO2 (quad) | GPIO 22 | GPIO 14 | **GPIO 8** |
| HOLD# / SIO3 | IO3 (quad) | GPIO 21 | GPIO 9 | GPIO 9 |
| CS# | Chip Select | GPIO 5 | GPIO 10 | GPIO 10 |
| VCC | 3.3 V (or level-shifted) | 3V3 | 3V3 | 3V3 (via Carrier v2.1 `V_TGT`) |
| GND | Ground | GND | GND | GND |

Note the **`WP#/SIO2`** difference: **GPIO 14** on DevKitC vs **GPIO 8** on the Super Mini (all signals sit on its 2×9 castellated edges). Carrier v2.1 adds rail control (`GPIO5`), `RO/RW` interlock (`GPIO6`), `VTGT_ADC` (`GPIO4`), `VBAT_ADC` (`GPIO7`), `I2C1` OLED (`GPIO1`/`2`), piezo buzzer (`GPIO3`), runtime `BOOT` button (`GPIO0`), Target UART (`GPIO43`/`44`), and WS2812 LED (`GPIO48`). See [src/board_pins.h](src/board_pins.h) and [hardware/esp32-s3-supermini-carrier/README.md](hardware/esp32-s3-supermini-carrier/README.md).

## Quick Start

### 1. Build & flash

```bash
pio run -e esp32dev -t upload                                    # ESP32-classic
pio run -e esp32-s3-devkitc-1 -t upload                          # ESP32-S3 DevKitC
pio run -e esp32-s3-supermini -t upload --upload-port /dev/ttyACM0  # ESP32-S3 Super Mini
```

*(Omit `--upload-port` if PlatformIO auto-detects the single attached board.)*

### 2. First boot & serial menu

```bash
pio device monitor -b 115200
```

At boot, the menu shows the detected chip and lets you configure WiFi, clock, read mode, ECC, and Carrier v2.1 options:

```
  ESP32 SPI Flash Dumper v4.0.0-rc.4 — Config
  Detected: spi-nand MT29F2G01ABAGD (0x2C 0x24 0x2C)
  [1] WiFi SSID / [2] Password / [3] TCP Port
  [4] SPI Clock / [K] Auto-calibrate / [5] Read Mode / [6] Verify / [7] Max Retries
  [B] Batch pages/write / [E] ECC on read: OFF (raw)
  [8] Page Size / [9] Pages/Block / [0] Total Blocks
  [S] START dump with above settings
```

Press **S** once to leave the menu and enter the serve loop (settings persist in NVS). **Close `pio device monitor`** before connecting via `--serial` or OpenFlash Studio WebSerial — only one program can hold the port at a time.

### 3. Extract a dump (choose one path)

**Option A — OpenFlash Studio Browser UI (USB WebSerial, WiFi TCP, or offline `.bin`):**

```bash
# Recommended: Companion Bridge (enables WiFi TCP esp-dumper.local + Bridge Serial in ANY browser)
python3 tools/studio_server.py

# Or plain static server (Chrome/Edge WebSerial + offline .bin only):
python3 -m http.server --directory web 8000
```

Open `http://127.0.0.1:8765/` (or `http://localhost:8000/`; each address keeps its own chips and saved work), click **Connect USB-Serial** or **Bridge / WiFi**, and run Identify / Pin Self-Test (`[D]`) / Dump / Heal / Hex / Triage directly in the browser.

**Option B — Direct USB-CDC CLI (no WiFi required):**

```bash
python3 dump.py --serial /dev/ttyACM0
python3 dump.py --serial /dev/ttyACM0 --start-page 0 --pages 64   # range read ('R')
python3 dump.py --serial /dev/ttyACM0 --fix-badpages target/nand_raw_dump_*.bin  # heal ('X')
```

**Option C — WiFi TCP CLI (`esp-dumper.local` or IP printed in serial monitor):**

```bash
python3 dump.py --ip esp-dumper.local        # remembered in dump.config.json
python3 dump.py                              # subsequent runs need no flag
python3 dump.py --clock 10000000 --ecc off   # Session v5 runtime override ('C')
```

### 4. Triage, verify & strip

```bash
python3 verify_dump.py target/nand_raw_dump_*.bin --triage
python3 tools/triage_dump.py target/nand_raw_dump_*.bin
python3 ecc_stripper.py target/nand_raw_dump_*.bin target/clean.bin \
        --meta target/nand_raw_dump_*.bin.meta.json
```

### 5. (Optional) Compare & repair multiple dumps

```bash
python3 tools/binary_compare_fix.py dump1.bin dump2.bin dump3.bin
```

## Adding a Chip

Add `db/chips/<part>.yml`, validate with `python3 tools/chipdb.py`, regenerate artifacts (`tools/gen_profiles.py`, `tools/gen_profiles.py --golden`, `tools/gen_web_catalog.py`), build with `pio run`, and open a PR. See [CONTRIBUTING.md](CONTRIBUTING.md).

## NAND Details (MT29F2G01)

| Parameter | Value |
|---|---|
| JEDEC ID | Mfr `0x2C` (Micron), Dev `0x24` |
| Capacity | 2 Gbit (256 MB) |
| Page size | **2176 bytes = 2048 main + 128 spare** |
| Block size | 64 pages (128 KB) |
| Total blocks | 2048 (2 planes × 1024) |
| Row address | 17-bit: Block[10:0] + Page[5:0] |
| Internal ECC | user-selectable, 8-bit / 512 bytes |

> **Why boot logs say "OOB size: 64" but the spare is 128:** the physical spare is 128 bytes; a Linux MTD driver exposes only 64 as free OOB because the on-die ECC layout reserves the rest. The dump captures all 2176 bytes/page.

### Key SPI commands & feature registers

| Command | Opcode | Notes |
|---|---|---|
| RESET / READ ID | `FFh` / `9Fh` | Manufacturer + device ID |
| PAGE READ | `13h` | Array → cache, 24-bit row |
| READ FROM CACHE / x4 | `0Bh` / `6Bh` | Single-line / 1-1-4 quad read |
| GET / SET FEATURE | `0Fh` / `1Fh` | `A0h` Block Lock, `B0h` Config (`ECC_EN` bit 4), `C0h` Status (`ECCS0–2`) |

> Micron parts have no QE bit. Winbond/GigaDevice/Dosilicon parts that require QE declare it in `db/profiles/` (`qe: {has: true, feature_addr: 0xB0, bit: 0x01}`). With verify enabled, quad mismatches automatically fall back to single x1.

## Troubleshooting

- **`/dev/ttyACM0` missing on ESP32-S3 (`303a:1001`)** — ensure `cdc_acm` is loaded (`sudo modprobe cdc_acm`) and not blacklisted in `/etc/modprobe.d/`. Also verify `dialout`/`uucp` group membership.
- **Port busy / WebSerial or `--serial` hangs** — close `pio device monitor` first, and make sure you pressed **S** once at boot to leave `Select> ` (`config_menu()`).
- **Read mismatches / retries > 0** — run **`[K]`** auto-clock calibration, lower the SPI clock to 1 MHz, shorten wires, add a 100 nF cap across VCC/GND, or repair across dumps with `verify_dump.py` / `binary_compare_fix.py`.
- **Quad self-test failed** — the tool already fell back to single x1; the dump is valid.
- **Unknown chip** — pick manually in the menu, use `dump.py --chip`, or add it to `db/chips/`.
- **WiFi fails** — check SSID/password in the menu (option `1`/`2`), or switch to USB-CDC (`--serial` / OpenFlash Studio).

## Development / Tests

```bash
pip install -r requirements-dev.txt
python3 tools/chipdb.py                 # validate all 453 chips in db/
python3 -m pytest -q                    # host tools, chip DB, parity checks (182 tests)
node --test web/*.test.mjs              # OpenFlash Studio protocol & analysis tests (13 tests)
pio test -e native                      # pure C logic, simulators & golden blobs (9 suites)
pio run -e esp32dev -e esp32-s3-devkitc-1 -e esp32-s3-supermini
```

If you edit `db/`, regenerate and commit all three derived artifacts (checked by CI):

```bash
python3 tools/gen_profiles.py
python3 tools/gen_profiles.py --golden
python3 tools/gen_web_catalog.py
```

## Roadmap

After **`v4.0.0` stable** and Carrier v2.1 silicon bring-up, see the planned next-generation modular hardware & firmware spec in [docs/ROADMAP_V3_OPENLAB_PRO.md](docs/ROADMAP_V3_OPENLAB_PRO.md) (4-layer baseboard, `1.2–3.6 V` programmable rail + `INA226`, voltage-margining recovery, snap-on `eMMC` / `TSOP-48` / Serial / SWD pods, standalone microSD, and backup-first guarded writes).

## License

MIT
