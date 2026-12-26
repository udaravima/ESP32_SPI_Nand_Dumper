#ifndef MW_SEQ_H
#define MW_SEQ_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Pure (hardware-free) read-only Microwire (93Cxx) EEPROM sequencer.
//
// Supports 93C46, 93C56, 93C66, 93C76, and 93C86 in both 8-bit (ORG=0) and
// 16-bit (ORG=1) word organizations. Strictly read-only: only the READ opcode
// (start bit 1, opcode 10) is ever issued.
//
// Note: unlike SPI flash, Microwire Chip Select (CS) is ACTIVE HIGH.

typedef struct {
  void (*set_cs)(void *ctx, bool high);   // active HIGH
  void (*set_sk)(void *ctx, bool high);   // clock line
  void (*set_di)(void *ctx, bool high);   // data in (MOSI -> chip DI)
  bool (*get_do)(void *ctx);              // data out (chip DO -> MISO)
  void (*delay_us)(void *ctx, uint32_t us); // optional; may be NULL
  void *ctx;
} mw_bus_t;

typedef struct {
  mw_bus_t bus;
  uint8_t  addr_bits;    // 6..11 depending on part & org
  bool     org16;        // true = 16-bit words, false = 8-bit words
  uint32_t half_period_us;
} mw_seq_t;

// Typical address widths for 93Cxx parts:
//   93C46: 6 (x16) / 7 (x8)
//   93C56: 8 (x16) / 9 (x8)
//   93C66: 8 (x16) / 9 (x8)
//   93C76: 10 (x16) / 11 (x8)
//   93C86: 10 (x16) / 11 (x8)
void mw_seq_init(mw_seq_t *s, mw_bus_t bus, uint8_t addr_bits, bool org16);

// Read one 8-bit or 16-bit word at `word_addr`. Returns false if the expected
// dummy '0' bit is missing (empty socket / wrong ORG pin / disconnected wire).
bool mw_read_word(mw_seq_t *s, uint32_t word_addr, uint16_t *out);

// Read one word twice and require agreement (up to max_retries extra attempts).
bool mw_read_word_verified(mw_seq_t *s, uint32_t word_addr, uint16_t *out,
                           int max_retries, uint32_t *retry_count);

// Dump `word_count` words starting at `start_word` into `out` (length must be
// word_count * (org16 ? 2 : 1)). In 16-bit mode, words are stored little-endian
// unless `big_endian` is true.
bool mw_dump_range(mw_seq_t *s, uint32_t start_word, uint32_t word_count,
                   uint8_t *out, bool big_endian, int max_retries,
                   uint32_t *retry_count);

#endif // MW_SEQ_H
