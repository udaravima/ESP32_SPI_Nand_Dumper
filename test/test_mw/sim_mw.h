// Behavioral simulator of a Microwire (93Cxx) EEPROM for native tests.
// Enforces active-HIGH CS, start bit '1', opcode '10' (READ), exact address
// width, dummy '0' bit, and MSB-first data output. Flags any non-READ opcode!
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include "mw_seq.h"

#define SIM_MW_MAX_WORDS 256

typedef enum {
  MW_ST_IDLE = 0,
  MW_ST_WAIT_START,
  MW_ST_OP1,
  MW_ST_OP0,
  MW_ST_ADDR,
  MW_ST_DUMMY,
  MW_ST_DATA
} sim_mw_state_t;

typedef struct {
  uint16_t       mem[SIM_MW_MAX_WORDS];
  uint8_t        addr_bits;
  bool           org16;
  bool           cs, sk, di, do_out;
  bool           disconnected;      // DO floats HIGH -> dummy bit fails
  bool           saw_non_read_op;   // safety oracle: must stay false
  int            noisy_word;        // >= 0: flip LSB on first read of this word
  int            noisy_hits;
  sim_mw_state_t state;
  uint8_t        op_hi, op_lo;
  uint32_t       addr;
  int            bits_left;
  uint16_t       shift_out;
} sim_mw_t;

static inline void sim_mw_init(sim_mw_t *m, uint8_t addr_bits, bool org16) {
  memset(m, 0, sizeof(*m));
  m->addr_bits = addr_bits;
  m->org16 = org16;
  m->do_out = true;
  m->noisy_word = -1;
  for (int i = 0; i < SIM_MW_MAX_WORDS; i++) {
    m->mem[i] = org16 ? (uint16_t)(0xA000u + (uint16_t)i * 0x0103u)
                      : (uint16_t)((i * 37u + 11u) & 0xFFu);
  }
}

static void sim_mw_cs(void *ctx, bool high) {
  sim_mw_t *m = (sim_mw_t *)ctx;
  m->cs = high;
  if (!high) {
    m->state = MW_ST_IDLE;
    m->do_out = true;
  } else {
    m->state = MW_ST_WAIT_START;
    m->do_out = true;
  }
}

static void sim_mw_di(void *ctx, bool high) {
  ((sim_mw_t *)ctx)->di = high;
}

static bool sim_mw_do(void *ctx) {
  sim_mw_t *m = (sim_mw_t *)ctx;
  return m->disconnected ? true : m->do_out;
}

static void sim_mw_sk(void *ctx, bool high) {
  sim_mw_t *m = (sim_mw_t *)ctx;
  bool rising = high && !m->sk;
  m->sk = high;
  if (!rising || !m->cs) return;

  switch (m->state) {
    case MW_ST_WAIT_START:
      if (m->di) m->state = MW_ST_OP1;
      break;
    case MW_ST_OP1:
      m->op_hi = m->di ? 1 : 0;
      m->state = MW_ST_OP0;
      break;
    case MW_ST_OP0:
      m->op_lo = m->di ? 1 : 0;
      if (!(m->op_hi == 1 && m->op_lo == 0)) {
        m->saw_non_read_op = true;
      }
      m->addr = 0;
      m->bits_left = m->addr_bits;
      m->state = MW_ST_ADDR;
      break;
    case MW_ST_ADDR:
      m->addr = (m->addr << 1) | (m->di ? 1u : 0u);
      if (--m->bits_left == 0) {
        m->state = MW_ST_DUMMY;
      }
      break;
    case MW_ST_DUMMY: {
      m->do_out = false;  // drive dummy '0'
      uint16_t val = (m->addr < SIM_MW_MAX_WORDS) ? m->mem[m->addr] : 0xFFFFu;
      if ((int)m->addr == m->noisy_word && m->noisy_hits == 0) {
        m->noisy_hits++;
        val ^= 0x0001u;
      }
      m->shift_out = val;
      m->bits_left = m->org16 ? 16 : 8;
      m->state = MW_ST_DATA;
      break;
    }
    case MW_ST_DATA: {
      int top = (m->org16 ? 15 : 7);
      m->do_out = ((m->shift_out >> top) & 1u) != 0;
      m->shift_out = (uint16_t)(m->shift_out << 1);
      if (--m->bits_left == 0) {
        m->state = MW_ST_IDLE;
      }
      break;
    }
    default:
      break;
  }
}

static inline mw_bus_t sim_mw_bus(sim_mw_t *m) {
  mw_bus_t b = {sim_mw_cs, sim_mw_sk, sim_mw_di, sim_mw_do, NULL, m};
  return b;
}
