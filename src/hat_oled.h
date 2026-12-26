#ifndef HAT_OLED_H
#define HAT_OLED_H

#include <stdbool.h>

// Minimal zero-dependency SSD1306 128x64 I2C OLED helper on Wire1 (I2C1).
// Uses GPIO1/GPIO2 so it never conflicts with Wire (I2C0) used by 24xx EEPROMs.
#if defined(ARDUINO) && defined(BOARD_S3_SUPERMINI)

bool hat_oled_init(void);
bool hat_oled_present(void);
void hat_oled_show(const char *l0, const char *l1, const char *l2, const char *l3);

#else

static inline bool hat_oled_init(void) { return false; }
static inline bool hat_oled_present(void) { return false; }
static inline void hat_oled_show(const char *, const char *, const char *, const char *) {}

#endif

#endif // HAT_OLED_H
