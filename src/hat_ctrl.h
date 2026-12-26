#ifndef HAT_CTRL_H
#define HAT_CTRL_H

#include <stdint.h>
#include <stdbool.h>

// Target rail & battery helpers for the ESP32-S3 Super Mini Carrier (v2.1).
// Pure C helpers (no Arduino/ESP-IDF dependencies) so they compile in native tests.
typedef enum {
  HAT_RAIL_OFF   = 0,  // < 400 mV (switched off or shorted hard to GND)
  HAT_RAIL_1V8   = 1,  // 1500..2100 mV
  HAT_RAIL_3V3   = 2,  // 2900..3650 mV
  HAT_RAIL_FAULT = 3,  // Brown-out, partial short, or over-voltage
} hat_rail_t;

// V_TGT is fed through a symmetric 10k / 10k divider (0.5x) into GPIO4 ADC.
uint32_t hat_vtgt_from_adc_mv(uint32_t adc_mv);

// Classify measured target supply voltage in millivolts.
hat_rail_t hat_classify_rail(uint32_t vtgt_mv);

// Human-readable rail label for serial menu and logs.
const char *hat_rail_name(hat_rail_t rail);

// VBAT is fed through a symmetric 100k / 100k divider (0.5x) into GPIO7 ADC.
uint32_t hat_vbat_from_adc_mv(uint32_t adc_mv);

// True when a 1S LiPo appears connected (2.5 V .. 4.5 V).
bool hat_vbat_present(uint32_t vbat_mv);

// Approximate 1S LiPo state of charge (0..100%) using piecewise-linear mapping:
//   <2500 mV (absent) or <=3300 mV -> 0%
//   3700 mV                        -> 50%
//   >=4180 mV                      -> 100%
uint8_t hat_vbat_percent(uint32_t vbat_mv);

#endif // HAT_CTRL_H
