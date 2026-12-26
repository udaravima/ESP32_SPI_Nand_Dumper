#ifndef HAT_CTRL_ESP_H
#define HAT_CTRL_ESP_H

#include <stdint.h>
#include <stdbool.h>
#include "hat_ctrl.h"
#include "hat_oled.h"

// Hardware control helpers for the ESP32-S3 Super Mini Carrier (v2.1).
// On other board targets these compile to safe inline no-ops.
#if defined(ARDUINO) && defined(BOARD_S3_SUPERMINI)

void       hat_init(void);
uint32_t   hat_read_vtgt_mv(void);
hat_rail_t hat_get_rail(void);
uint32_t   hat_read_vbat_mv(void);
uint8_t    hat_get_vbat_pct(void);
bool       hat_is_rw_enabled(void);
uint32_t   hat_power_cycle(uint32_t off_ms);
void       hat_set_power(bool on);
void       hat_led_set(uint8_t r, uint8_t g, uint8_t b);
void       hat_beep(uint32_t freq_hz, uint32_t ms);
void       hat_beep_detect(void);
void       hat_beep_done(void);
void       hat_beep_fault(void);
void       hat_set_mute(bool muted);
bool       hat_is_muted(void);
bool       hat_btn_poll_pressed(void);
void       hat_uart_bridge(uint32_t baud);
void       hat_oled_status(const char *status, const char *chip_line);

#else

static inline void       hat_init(void) {}
static inline uint32_t   hat_read_vtgt_mv(void) { return 0; }
static inline hat_rail_t hat_get_rail(void) { return HAT_RAIL_OFF; }
static inline uint32_t   hat_read_vbat_mv(void) { return 0; }
static inline uint8_t    hat_get_vbat_pct(void) { return 0; }
static inline bool       hat_is_rw_enabled(void) { return false; }
static inline uint32_t   hat_power_cycle(uint32_t) { return 0; }
static inline void       hat_set_power(bool) {}
static inline void       hat_led_set(uint8_t, uint8_t, uint8_t) {}
static inline void       hat_beep(uint32_t, uint32_t) {}
static inline void       hat_beep_detect(void) {}
static inline void       hat_beep_done(void) {}
static inline void       hat_beep_fault(void) {}
static inline void       hat_set_mute(bool) {}
static inline bool       hat_is_muted(void) { return true; }
static inline bool       hat_btn_poll_pressed(void) { return false; }
static inline void       hat_uart_bridge(uint32_t) {}
static inline void       hat_oled_status(const char *, const char *) {}

#endif

#endif // HAT_CTRL_ESP_H
