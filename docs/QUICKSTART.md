# Quick Start

Install the toolchain, flash your ESP32, and complete your first dump in about
ten minutes. For the full picture see the [User Guide](USER_GUIDE.md).

## 0. Prerequisites & Installation

You need an ESP32 board (**ESP32-classic**, **ESP32-S3 DevKitC**, or **ESP32-S3
Super Mini**), a 3.3 V flash/EEPROM chip (1.8 V parts need a level shifter or a
carrier board), short jumper wires (≤ 10 cm), and Python 3.10+.

```bash
git clone https://github.com/udaravima/ESP32_SPI_Nand_Dumper.git
cd ESP32_SPI_Nand_Dumper

# Python tools, tests, and optional USB-CDC support (pyserial)
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt pyserial

# PlatformIO CLI (for building, flashing, and C tests)
pip install platformio
```

On **Linux**, add yourself to the serial group (then log out/in once):

```bash
sudo usermod -aG dialout "$USER"   # Debian/Ubuntu (use 'uucp' on Arch)
```

> **ESP32-S3 Super Mini — no `/dev/ttyACM0`?** Native USB-CDC (`303a:1001`)
> needs the `cdc_acm` kernel module. Check `grep -rn cdc_acm /etc/modprobe.d/`
> and test with `sudo modprobe cdc_acm`. If blacklisted, comment out
> `blacklist cdc_acm` and regenerate your initramfs.

## 1. Wire it

| Chip pin | Function | ESP32-classic | ESP32-S3 DevKitC | ESP32-S3 Super Mini |
|---|---|---|---|---|
| CLK | SPI clock | GPIO 18 | GPIO 12 | GPIO 12 |
| DI / SIO0 | MOSI / data 0 | GPIO 23 | GPIO 11 | GPIO 11 |
| DO / SIO1 | MISO / data 1 | GPIO 19 | GPIO 13 | GPIO 13 |
| WP# / SIO2 | data 2 (quad) | GPIO 22 | GPIO 14 | **GPIO 8** |
| HOLD# / SIO3 | data 3 (quad) | GPIO 21 | GPIO 9 | GPIO 9 |
| CS# | chip select | GPIO 5 | GPIO 10 | GPIO 10 |
| VCC / GND | 3.3 V / GND | 3V3 / GND | 3V3 / GND | 3V3 / GND |

Using the **Carrier v2.1 PCB**? See
[hardware/esp32-s3-supermini-carrier/README.md](../hardware/esp32-s3-supermini-carrier/README.md).
For single-line mode only CLK, MOSI, MISO, CS#, VCC, and GND are required;
I2C `24xx` EEPROMs use the exact same SOIC-8 clip (SDA on MOSI, SCL on CLK).

## 2. Build & flash

```bash
pio run -e esp32dev -t upload                                       # ESP32-classic
# pio run -e esp32-s3-devkitc-1 -t upload                           # ESP32-S3 DevKitC
# pio run -e esp32-s3-supermini -t upload --upload-port /dev/ttyACM0 # ESP32-S3 Super Mini
```

## 3. First boot & serial menu

```bash
pio device monitor -b 115200
```

The menu prints the detected chip and settings. On a fresh board:

- If you plan to use **WiFi**, set options `1` (SSID) and `2` (password).
- Press **S** to save the settings and start. The board remembers your WiFi name
  and password, but it waits at this menu **after every power-up or reset**, so
  WiFi only comes up once you press **S** again. USB dumps don't need this step.
- Note the **IP address** (or use `esp-dumper.local`) if dumping over WiFi. If no
  WiFi name is set, the board has no IP address and your router won't list it.
- **Close the serial monitor** (`Ctrl+]`) before using USB-CDC CLI or
  OpenFlash Studio WebSerial — only one app can open the serial port at a time.

## 4. Dump the chip (pick one)

### Option A — OpenFlash Studio Browser UI (USB WebSerial)

No npm install required — just serve `web/` locally and open in **Chrome or
Edge**:

```bash
python3 -m http.server --directory web 8000
```

Visit `http://localhost:8000`, click **Connect USB**, select your ESP32 port
(e.g. `/dev/ttyACM0`), and use the **Identify**, **Dump & Heal**, **Hex & OOB**,
**Verify/Diff**, **Triage & Carve**, and **UART Console** tabs. (Works 100%
offline on saved `.bin` files in any modern browser.)

### Option B — Direct USB-CDC CLI (`pyserial`)

```bash
python3 dump.py --serial /dev/ttyACM0
```

### Option C — WiFi TCP CLI (`esp-dumper.local` or IP)

```bash
python3 dump.py --ip esp-dumper.local   # or e.g. --ip 192.0.2.42
# subsequent runs remember the target in dump.config.json:
python3 dump.py
```

`dump.py` reads the geometry header from the ESP32 and writes into `target/`:

- `<family>_raw_dump_<timestamp>.bin` — raw dump
- `<family>_raw_dump_<timestamp>.bin.meta.json` — geometry + settings sidecar
- `<family>_raw_dump_<timestamp>.bin.badpages.json` — created only if any page CRC fails

## 5. Verify, triage & strip

```bash
python3 verify_dump.py target/*_raw_dump_*.bin --triage
python3 ecc_stripper.py target/*_raw_dump_*.bin target/clean.bin \
        --meta target/*_raw_dump_*.bin.meta.json
```

*(For SPI NOR and EEPROMs, the raw dump is already the clean image;
`ecc_stripper.py` just copies it.)*

## That's it

- Missing `/dev/ttyACM0`, retries, or WiFi issues? → [User Guide → Troubleshooting](USER_GUIDE.md#troubleshooting)
- Raw-vs-corrected ECC, quad mode, Session v5 flags, or OpenFlash Studio? → [User Guide](USER_GUIDE.md)
- Adding a chip, building hardware, or hacking on firmware? → [Developer Guide](DEVELOPER_GUIDE.md)
