#ifndef ONFI_H
#define ONFI_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "nand_profile.h"

// Pure (hardware-free) ONFI 1.0 parameter page parser for SPI NAND chips.
//
// Many SPI NAND devices (Micron, Winbond, GigaDevice, Foresee/Dosilicon)
// expose a 256-byte ONFI parameter page (repeated 3x) when the configuration
// register's OTP/parameter bit is set and row 0x01 is read. Mirrors sfdp.h.

#define ONFI_PAGE_SIZE 256
#define ONFI_COPIES    3

typedef struct {
  char     model[21];         // bytes 44..63, trailing spaces trimmed, NUL-terminated
  uint32_t main_size;         // bytes 80..83: data bytes per page
  uint32_t spare_size;        // bytes 84..85: spare bytes per page
  uint32_t pages_per_block;   // bytes 92..95
  uint32_t blocks_per_lun;    // bytes 96..99
  uint8_t  luns;              // byte 100
  uint8_t  addr_cycles;       // byte 101
  uint8_t  planes;            // derived from byte 110 (1, 2, or 4)
  uint8_t  ecc_bits;          // byte 112: bits of ECC required
} onfi_info_t;

// Standard ONFI 1.0 CRC-16 (non-reflected, init 0x4F4E, poly 0x8005).
uint16_t onfi_crc16(const uint8_t *buf, size_t len);

// Parse one 256-byte parameter page. Returns false if magic or CRC-16 fails.
bool onfi_parse_page(const uint8_t page[ONFI_PAGE_SIZE], onfi_info_t *out);

// Scan consecutive 256-byte copies in `buf` and return the first valid page.
bool onfi_parse_copies(const uint8_t *buf, size_t len, onfi_info_t *out);

// Build a validated SPI NAND active_profile_t from parsed ONFI info and the
// detected 3-byte JEDEC ID. Returns false if geometry fails sanity checks.
bool onfi_build_profile(const onfi_info_t *info, const uint8_t id[3],
                        active_profile_t *out);

#endif // ONFI_H
