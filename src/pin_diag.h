#ifndef PIN_DIAG_H
#define PIN_DIAG_H

#include <stdbool.h>
#include <stdint.h>

// Pure (hardware-free) weak-pull pin-continuity & clip-contact self-test.
//
// Strictly non-destructive: NEVER drives any pin as a push-pull OUTPUT.
// Uses only weak internal pull-up / pull-down / float input modes (~45 kOhm,
// <= 110 uA fault current) while keeping CS# deselected (pulled HIGH) during
// all data/clock probes, and holding CLK pulled LOW (Mode 0 idle) while
// probing CS# so no rising SCLK edge can clock a command into a target chip.

#define PIN_DIAG_COUNT 6

typedef enum {
  PIN_IDX_CS  = 0,
  PIN_IDX_CLK = 1,
  PIN_IDX_D0  = 2,
  PIN_IDX_D1  = 3,
  PIN_IDX_D2  = 4,
  PIN_IDX_D3  = 5,
} pin_diag_idx_t;

typedef enum {
  PIN_BIAS_FLOAT    = 0,
  PIN_BIAS_PULLUP   = 1,
  PIN_BIAS_PULLDOWN = 2,
} pin_diag_bias_t;

typedef enum {
  PIN_ST_OK_FLOAT   = 0,  // Follows PU=1, PD=0 cleanly (bare board / V_TGT OFF)
  PIN_ST_OK_UNIDIR  = 1,  // Carrier v2.1 U3 unidirectional (ESP32 -> U3 only)
  PIN_ST_OK_TXS_PU  = 2,  // Carrier v2.1 U4 TXS0104E 10k pull-up active (PU=1, PD=1)
  PIN_ST_EXT_PULLUP = 3,  // External pull-up or VCC tie (PU=1, PD=1) — warning
  PIN_ST_STUCK_LOW  = 4,  // Short to GND / held low (PU=0, PD=0) — fault
  PIN_ST_ACTIVE     = 5,  // Oscillating / live target bus (PU!=stable or PU=0,PD=1) — fault
  PIN_ST_NO_TXS_PU  = 6,  // Carrier v2.1 V_TGT ON, but D0..D3 missed U4 10k pull-up — fault
  PIN_ST_SHORTED    = 7,  // Coupled/bridged to another SPI pin — fault
} pin_diag_state_t;

#define PIN_DIAG_FLAG_CARRIER_V21 (1u << 0)
#define PIN_DIAG_FLAG_VTGT_ON     (1u << 1)

typedef struct {
  void (*set_bias)(void *ctx, uint8_t pin_idx, pin_diag_bias_t bias);
  bool (*read_level)(void *ctx, uint8_t pin_idx);
  void (*delay_us)(void *ctx, uint32_t us);  // optional; may be NULL in tests
  void *ctx;
} pin_diag_ops_t;

typedef struct {
  uint8_t          gpio_num[PIN_DIAG_COUNT];
  uint8_t          flags;
  uint8_t          pu_level[PIN_DIAG_COUNT];
  uint8_t          pd_level[PIN_DIAG_COUNT];
  uint8_t          short_mask[PIN_DIAG_COUNT];
  pin_diag_state_t state[PIN_DIAG_COUNT];
  uint8_t          fault_count;
  uint8_t          warn_count;
  bool             all_ok;
} pin_diag_result_t;

bool pin_diag_run(const pin_diag_ops_t *ops,
                  const uint8_t gpio_num[PIN_DIAG_COUNT],
                  uint8_t flags,
                  pin_diag_result_t *out);

const char *pin_diag_pin_name(uint8_t pin_idx);
const char *pin_diag_state_name(pin_diag_state_t state);
bool        pin_diag_state_is_fault(pin_diag_state_t state);
bool        pin_diag_state_is_warn(pin_diag_state_t state);

#endif // PIN_DIAG_H
