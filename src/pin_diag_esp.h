#ifndef PIN_DIAG_ESP_H
#define PIN_DIAG_ESP_H

#include "pin_diag.h"

// Run weak-pull pin-continuity self-test on the active ESP32 board, safely
// releasing/restoring SPI (and I2C EEPROM mode if active), and print the
// machine-parseable report to Serial.
bool pin_diag_esp_run(uint32_t i2c_clock_hz, pin_diag_result_t *out);

#endif // PIN_DIAG_ESP_H
