#if defined(ARDUINO) && defined(BOARD_S3_SUPERMINI)

#include <Arduino.h>
#include "board_pins.h"
#include "hat_ctrl_esp.h"

static uint32_t   s_last_vtgt_mv = 0;
static hat_rail_t s_last_rail    = HAT_RAIL_OFF;

void hat_led_set(uint8_t r, uint8_t g, uint8_t b) {
  neopixelWrite(HAT_PIN_RGB_LED, r, g, b);
}

void hat_set_power(bool on) {
#if HAT_VCC_EN_ACTIVE_HIGH
  digitalWrite(HAT_PIN_VCC_EN, on ? HIGH : LOW);
#else
  digitalWrite(HAT_PIN_VCC_EN, on ? LOW : HIGH);
#endif
}

uint32_t hat_read_vtgt_mv(void) {
  uint32_t sum = 0;
  const int samples = 8;
  for (int i = 0; i < samples; i++) {
    sum += (uint32_t)analogReadMilliVolts(HAT_PIN_VTGT_ADC);
  }
  uint32_t vtgt_mv = hat_vtgt_from_adc_mv(sum / samples);
  s_last_vtgt_mv = vtgt_mv;
  s_last_rail = hat_classify_rail(vtgt_mv);
  return vtgt_mv;
}

hat_rail_t hat_get_rail(void) {
  return s_last_rail;
}

bool hat_is_rw_enabled(void) {
  return digitalRead(HAT_PIN_RW_SENSE) == HIGH;
}

static void hat_update_idle_led(void) {
  if (s_last_rail == HAT_RAIL_FAULT || s_last_rail == HAT_RAIL_OFF) {
    hat_led_set(32, 0, 0);     // red: rail fault / shorted / off
  } else if (hat_is_rw_enabled()) {
    hat_led_set(28, 16, 0);    // amber: RW interlock unlocked
  } else {
    hat_led_set(0, 24, 0);     // green: healthy read-only idle
  }
}

uint32_t hat_power_cycle(uint32_t off_ms) {
  hat_set_power(false);
  delay(off_ms);
  hat_set_power(true);
  delay(30);
  uint32_t mv = hat_read_vtgt_mv();
  hat_update_idle_led();
  return mv;
}

void hat_init(void) {
  pinMode(HAT_PIN_VCC_EN, OUTPUT);
  hat_set_power(false);   // Safe OFF before configuring ADC & sensing
  pinMode(HAT_PIN_RW_SENSE, INPUT);
  analogSetPinAttenuation(HAT_PIN_VTGT_ADC, ADC_11db);

  hat_led_set(0, 0, 20);  // dim blue during power-up
  hat_set_power(true);
  delay(30);

  uint32_t mv = hat_read_vtgt_mv();
  bool rw = hat_is_rw_enabled();
  Serial.printf("[*] Carrier v2.0: V_TGT = %u mV (%s) | Interlock: %s\n",
                (unsigned)mv, hat_rail_name(s_last_rail),
                rw ? "RW (unlocked)" : "RO (locked)");
  if (s_last_rail == HAT_RAIL_FAULT || s_last_rail == HAT_RAIL_OFF) {
    hat_set_power(false);   // Safe OFF on detected rail fault / brown-out / over-voltage
    Serial.println("[!] Target rail fault! Disabled V_TGT. Check SW1, PTC fuse F1, and chip orientation.");
  }
  hat_update_idle_led();
}

#endif // defined(ARDUINO) && defined(BOARD_S3_SUPERMINI)
