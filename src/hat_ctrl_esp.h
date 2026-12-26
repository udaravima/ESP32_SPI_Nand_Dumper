#ifndef HAT_CTRL_ESP_H
#define HAT_CTRL_ESP_H

#include <stdint.h>
#include <stdbool.h>
#include "hat_ctrl.h"

// Hardware control helpers for the ESP32-S3 Super Mini Carrier (v2.0).
// On other board targets these compile to safe inline no-ops.
#if defined(ARDUINO) && defined(BOARD_S3_SUPERMINI)

void       hat_init(void);
uint32_t   hat_read_vtgt_mv(void);
hat_rail_t hat_get_rail(void);
bool       hat_is_rw_enabled(void);
uint32_t   hat_power_cycle(uint32_t off_ms);
void       hat_set_power(bool on);
void       hat_led_set(uint8_t r, uint8_t g, uint8_t b);

#else

static inline void       hat_init(void) {}
static inline uint32_t   hat_read_vtgt_mv(void) { return 0; }
static inline hat_rail_t hat_get_rail(void) { return HAT_RAIL_OFF; }
static inline bool       hat_is_rw_enabled(void) { return false; }
static inline uint32_t   hat_power_cycle(uint32_t) { return 0; }
static inline void       hat_set_power(bool) {}
static inline void       hat_led_set(uint8_t, uint8_t, uint8_t) {}

#endif

#endif // HAT_CTRL_ESP_H
