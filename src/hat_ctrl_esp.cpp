#if defined(ARDUINO) && defined(BOARD_S3_SUPERMINI)

#include <Arduino.h>
#include <stdio.h>
#include "board_pins.h"
#include "hat_ctrl_esp.h"

static uint32_t   s_last_vtgt_mv = 0;
static hat_rail_t s_last_rail    = HAT_RAIL_OFF;
static uint32_t   s_last_vbat_mv = 0;
static uint8_t    s_last_vbat_pct = 0;
static bool       s_muted        = false;
static bool       s_btn_prev     = true;
static uint32_t   s_btn_last_ms  = 0;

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

static uint32_t adc_avg_mv(uint8_t pin) {
  uint32_t sum = 0;
  const int samples = 8;
  for (int i = 0; i < samples; i++) {
    sum += (uint32_t)analogReadMilliVolts(pin);
  }
  return sum / samples;
}

uint32_t hat_read_vtgt_mv(void) {
  uint32_t vtgt_mv = hat_vtgt_from_adc_mv(adc_avg_mv(HAT_PIN_VTGT_ADC));
  s_last_vtgt_mv = vtgt_mv;
  s_last_rail = hat_classify_rail(vtgt_mv);
  return vtgt_mv;
}

hat_rail_t hat_get_rail(void) {
  return s_last_rail;
}

uint32_t hat_read_vbat_mv(void) {
  s_last_vbat_mv = hat_vbat_from_adc_mv(adc_avg_mv(HAT_PIN_VBAT_ADC));
  s_last_vbat_pct = hat_vbat_percent(s_last_vbat_mv);
  return s_last_vbat_mv;
}

uint8_t hat_get_vbat_pct(void) {
  return s_last_vbat_pct;
}

bool hat_is_rw_enabled(void) {
  return digitalRead(HAT_PIN_RW_SENSE) == HIGH;
}

void hat_set_mute(bool muted) {
  s_muted = muted;
}

bool hat_is_muted(void) {
  return s_muted;
}

static void hat_update_idle_led(void);

void hat_beep(uint32_t freq_hz, uint32_t ms) {
  if (s_muted || freq_hz == 0 || ms == 0) return;
  tone(HAT_PIN_BUZZER, freq_hz, ms);
  delay(ms + 10);
  noTone(HAT_PIN_BUZZER);
  pinMode(HAT_PIN_BUZZER, OUTPUT);
  digitalWrite(HAT_PIN_BUZZER, LOW);
}

void hat_beep_detect(void) {
  hat_beep(3200, 45);
}

void hat_beep_done(void) {
  hat_beep(2800, 60);
  delay(35);
  hat_beep(4000, 90);
}

void hat_beep_fault(void) {
  hat_beep(1200, 120);
  delay(50);
  hat_beep(900, 180);
}

bool hat_btn_poll_pressed(void) {
  bool cur = (digitalRead(HAT_PIN_BTN_ACT) == HIGH);
  uint32_t now = millis();
  bool fired = false;
  if (cur != s_btn_prev && (now - s_btn_last_ms) > 250u) {
    if (s_btn_prev && !cur) fired = true;
    s_btn_prev = cur;
    s_btn_last_ms = now;
  }
  return fired;
}

void hat_uart_bridge(uint32_t baud) {
  Serial.printf("\n[*] Target UART bridge @ %u bps (GPIO43 TX / GPIO44 RX). Ctrl+] to exit.\n",
                (unsigned)baud);
  pinMode(HAT_PIN_UART_RX, INPUT_PULLUP);
  Serial1.begin(baud, SERIAL_8N1, HAT_PIN_UART_RX, HAT_PIN_UART_TX);
  hat_led_set(16, 0, 24);
  hat_oled_status("UART BRIDGE", "CTRL+] TO EXIT");
  while (true) {
    while (Serial.available()) {
      int ch = Serial.read();
      if (ch == 0x1D) {   // Ctrl+]
        Serial1.end();
        hat_update_idle_led();
        hat_oled_status("CARRIER V2.1", hat_rail_name(s_last_rail));
        Serial.println("\n[*] Exited UART bridge.");
        return;
      }
      Serial1.write((uint8_t)ch);
    }
    for (int n = 0; n < 64 && Serial1.available(); n++) {
      Serial.write((uint8_t)Serial1.read());
    }
    delay(1);
  }
}

void hat_oled_status(const char *status, const char *chip_line) {
  if (!hat_oled_present()) return;
  char l1[24], l2[24];
  snprintf(l1, sizeof(l1), "TGT %uMV %s", (unsigned)s_last_vtgt_mv,
           hat_is_rw_enabled() ? "RW" : "RO");
  if (hat_vbat_present(s_last_vbat_mv)) {
    snprintf(l2, sizeof(l2), "BAT %uMV %u%%", (unsigned)s_last_vbat_mv, (unsigned)s_last_vbat_pct);
  } else {
    snprintf(l2, sizeof(l2), "PWR USB ONLY");
  }
  hat_oled_show(status ? status : "S3 FLASH TOOL", l1, l2, chip_line ? chip_line : "");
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
  hat_read_vbat_mv();
  if (s_last_rail == HAT_RAIL_FAULT || s_last_rail == HAT_RAIL_OFF) {
    hat_set_power(false);   // Safe OFF on detected rail fault / brown-out / over-voltage
    hat_update_idle_led();
    hat_oled_status("FAULT - PWR OFF", hat_rail_name(s_last_rail));
  } else {
    hat_update_idle_led();
    hat_oled_status("POWER CYCLED", hat_rail_name(s_last_rail));
  }
  return mv;
}

void hat_init(void) {
  pinMode(HAT_PIN_VCC_EN, OUTPUT);
  hat_set_power(false);   // Safe OFF before configuring ADC & sensing
  pinMode(HAT_PIN_RW_SENSE, INPUT);
  pinMode(HAT_PIN_BUZZER, OUTPUT);
  digitalWrite(HAT_PIN_BUZZER, LOW);
  pinMode(HAT_PIN_BTN_ACT, INPUT_PULLUP);
  s_btn_prev = (digitalRead(HAT_PIN_BTN_ACT) == HIGH);
  analogSetPinAttenuation(HAT_PIN_VTGT_ADC, ADC_11db);
  analogSetPinAttenuation(HAT_PIN_VBAT_ADC, ADC_11db);

  hat_led_set(0, 0, 20);  // dim blue during power-up
  bool oled = hat_oled_init();
  hat_set_power(true);
  delay(30);

  uint32_t mv = hat_read_vtgt_mv();
  uint32_t vb = hat_read_vbat_mv();
  bool rw = hat_is_rw_enabled();
  Serial.printf("[*] Carrier v2.1: V_TGT = %u mV (%s) | Interlock: %s | OLED: %s\n",
                (unsigned)mv, hat_rail_name(s_last_rail),
                rw ? "RW (unlocked)" : "RO (locked)",
                oled ? "SSD1306 OK" : "none");
  if (hat_vbat_present(vb)) {
    Serial.printf("[*] Battery: %u mV (%u%%)%s\n",
                  (unsigned)vb, (unsigned)s_last_vbat_pct,
                  s_last_vbat_pct < 15 ? " — LOW BATTERY!" : "");
  } else {
    Serial.println("[*] Battery: none (USB powered)");
  }
  if (s_last_rail == HAT_RAIL_FAULT || s_last_rail == HAT_RAIL_OFF) {
    hat_set_power(false);   // Safe OFF on detected rail fault / brown-out / over-voltage
    Serial.println("[!] Target rail fault! Disabled V_TGT. Check SW1, PTC fuse F1, and chip orientation.");
    hat_beep_fault();
    hat_update_idle_led();
    hat_oled_status("FAULT - PWR OFF", hat_rail_name(s_last_rail));
  } else {
    hat_beep_detect();
    hat_update_idle_led();
    hat_oled_status("CARRIER V2.1", hat_rail_name(s_last_rail));
  }
}

#endif // defined(ARDUINO) && defined(BOARD_S3_SUPERMINI)
