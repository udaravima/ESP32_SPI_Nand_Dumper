#include "mw_seq.h"

static void mw_delay(const mw_seq_t *s) {
  if (s->bus.delay_us && s->half_period_us > 0) {
    s->bus.delay_us(s->bus.ctx, s->half_period_us);
  }
}

static void mw_clock_out_bit(const mw_seq_t *s, bool bit) {
  s->bus.set_di(s->bus.ctx, bit);
  mw_delay(s);
  s->bus.set_sk(s->bus.ctx, true);
  mw_delay(s);
  s->bus.set_sk(s->bus.ctx, false);
}

static bool mw_clock_in_bit(const mw_seq_t *s) {
  mw_delay(s);
  s->bus.set_sk(s->bus.ctx, true);
  mw_delay(s);
  bool bit = s->bus.get_do(s->bus.ctx);
  s->bus.set_sk(s->bus.ctx, false);
  return bit;
}

void mw_seq_init(mw_seq_t *s, mw_bus_t bus, uint8_t addr_bits, bool org16) {
  s->bus = bus;
  s->addr_bits = addr_bits;
  s->org16 = org16;
  s->half_period_us = 1;
  s->bus.set_cs(s->bus.ctx, false);
  s->bus.set_sk(s->bus.ctx, false);
  s->bus.set_di(s->bus.ctx, false);
}

bool mw_read_word(mw_seq_t *s, uint32_t word_addr, uint16_t *out) {
  if (!s || !out || !s->bus.set_cs || !s->bus.set_sk ||
      !s->bus.set_di || !s->bus.get_do) {
    return false;
  }
  if (s->addr_bits == 0 || s->addr_bits > 16) return false;

  // Idle low, then assert active-HIGH CS.
  s->bus.set_sk(s->bus.ctx, false);
  s->bus.set_di(s->bus.ctx, false);
  s->bus.set_cs(s->bus.ctx, true);
  mw_delay(s);

  // Start bit (1) + READ opcode (1, 0).
  mw_clock_out_bit(s, true);
  mw_clock_out_bit(s, true);
  mw_clock_out_bit(s, false);

  // Address MSB-first.
  for (int i = (int)s->addr_bits - 1; i >= 0; i--) {
    mw_clock_out_bit(s, ((word_addr >> i) & 1u) != 0);
  }

  // Microwire parts drive a dummy '0' bit immediately before D(msb).
  // A floating/pulled-up DO line reads '1' here and fails fast.
  bool dummy = mw_clock_in_bit(s);
  if (dummy) {
    s->bus.set_cs(s->bus.ctx, false);
    mw_delay(s);
    return false;
  }

  int width = s->org16 ? 16 : 8;
  uint16_t val = 0;
  for (int i = 0; i < width; i++) {
    val = (uint16_t)((val << 1) | (mw_clock_in_bit(s) ? 1u : 0u));
  }

  s->bus.set_cs(s->bus.ctx, false);
  s->bus.set_di(s->bus.ctx, false);
  mw_delay(s);
  *out = val;
  return true;
}

bool mw_read_word_verified(mw_seq_t *s, uint32_t word_addr, uint16_t *out,
                           int max_retries, uint32_t *retry_count) {
  uint16_t a = 0, b = 0;
  if (!mw_read_word(s, word_addr, &a)) return false;
  for (int attempt = 0; attempt <= max_retries; attempt++) {
    if (!mw_read_word(s, word_addr, &b)) return false;
    if (a == b) {
      *out = a;
      return true;
    }
    if (retry_count) (*retry_count)++;
    a = b;
  }
  *out = a;
  return false;
}

bool mw_dump_range(mw_seq_t *s, uint32_t start_word, uint32_t word_count,
                   uint8_t *out, bool big_endian, int max_retries,
                   uint32_t *retry_count) {
  if (!s || !out) return false;
  size_t pos = 0;
  for (uint32_t i = 0; i < word_count; i++) {
    uint16_t w = 0;
    if (!mw_read_word_verified(s, start_word + i, &w, max_retries, retry_count)) {
      return false;
    }
    if (s->org16) {
      if (big_endian) {
        out[pos++] = (uint8_t)(w >> 8);
        out[pos++] = (uint8_t)(w & 0xFF);
      } else {
        out[pos++] = (uint8_t)(w & 0xFF);
        out[pos++] = (uint8_t)(w >> 8);
      }
    } else {
      out[pos++] = (uint8_t)(w & 0xFF);
    }
  }
  return true;
}
