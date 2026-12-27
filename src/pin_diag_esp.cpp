#include "pin_diag_esp.h"
#include "board_pins.h"
#include "nand_driver.h"
#include "eeprom_driver.h"
#include "hat_ctrl.h"
#include "hat_ctrl_esp.h"
#include <Arduino.h>
#include "driver/gpio.h"

static const uint8_t s_pins[PIN_DIAG_COUNT] = {
  NAND_PIN_CS,
  NAND_PIN_CLK,
  NAND_PIN_D0,
  NAND_PIN_D1,
  NAND_PIN_D2,
  NAND_PIN_D3,
};

static void esp_set_bias(void *, uint8_t idx, pin_diag_bias_t bias) {
  if (idx >= PIN_DIAG_COUNT) return;
  gpio_num_t g = (gpio_num_t)s_pins[idx];
  gpio_set_direction(g, GPIO_MODE_INPUT);
  if (bias == PIN_BIAS_PULLUP) {
    gpio_set_pull_mode(g, GPIO_PULLUP_ONLY);
  } else if (bias == PIN_BIAS_PULLDOWN) {
    gpio_set_pull_mode(g, GPIO_PULLDOWN_ONLY);
  } else {
    gpio_set_pull_mode(g, GPIO_FLOATING);
  }
}

static bool esp_read_level(void *, uint8_t idx) {
  if (idx >= PIN_DIAG_COUNT) return false;
  return gpio_get_level((gpio_num_t)s_pins[idx]) != 0;
}

static void esp_delay_us(void *, uint32_t us) {
  delayMicroseconds(us);
}

static const char *state_detail(const pin_diag_result_t *r, uint8_t idx, char *buf, size_t cap) {
  switch (r->state[idx]) {
    case PIN_ST_OK_FLOAT:   return "follows weak PU/PD";
    case PIN_ST_OK_UNIDIR:  return "ESP32->U3 only";
    case PIN_ST_OK_TXS_PU:  return "U4 10k pull-up";
    case PIN_ST_EXT_PULLUP: return "external pull-up or VCC";
    case PIN_ST_STUCK_LOW:  return "short to GND";
    case PIN_ST_ACTIVE:     return "live target/clock activity";
    case PIN_ST_NO_TXS_PU:  return "U4 open or Hi-Z";
    case PIN_ST_SHORTED: {
      size_t pos = (size_t)snprintf(buf, cap, "coupled: ");
      bool first = true;
      for (uint8_t j = 0; j < PIN_DIAG_COUNT; j++) {
        if (r->short_mask[idx] & (1u << j)) {
          if (!first && pos < cap) pos += (size_t)snprintf(buf + pos, cap - pos, ",");
          if (pos < cap) pos += (size_t)snprintf(buf + pos, cap - pos, "%s", pin_diag_pin_name(j));
          first = false;
        }
      }
      return buf;
    }
    default: return "";
  }
}

bool pin_diag_esp_run(uint32_t i2c_clock_hz, pin_diag_result_t *out) {
  pin_diag_result_t local;
  pin_diag_result_t *res = out ? out : &local;

  bool was_i2c = eeprom_i2c_active();
  if (was_i2c) eeprom_use_spi();
  nand_bus_release();

  // Detach SPI IOMUX to plain GPIO inputs; keep CS# pulled HIGH first.
  for (uint8_t i = 0; i < PIN_DIAG_COUNT; i++) {
    gpio_num_t g = (gpio_num_t)s_pins[i];
    gpio_reset_pin(g);
    gpio_set_direction(g, GPIO_MODE_INPUT);
    gpio_set_pull_mode(g, i == PIN_IDX_CS ? GPIO_PULLUP_ONLY : GPIO_FLOATING);
  }

  uint8_t flags = 0;
#ifdef BOARD_S3_SUPERMINI
  uint32_t vtgt_mv = hat_read_vtgt_mv();
  hat_rail_t rail = hat_get_rail();
  bool vtgt_on = (rail == HAT_RAIL_1V8 || rail == HAT_RAIL_3V3);
  if (vtgt_on) {
    flags |= PIN_DIAG_FLAG_CARRIER_V21 | PIN_DIAG_FLAG_VTGT_ON;
  }
#endif

  pin_diag_ops_t ops = { esp_set_bias, esp_read_level, esp_delay_us, NULL };
  bool ok = pin_diag_run(&ops, s_pins, flags, res);

  // Cleanly restore pulls before handing back to SPI/I2C (no leftover pulldowns!).
  for (uint8_t i = 0; i < PIN_DIAG_COUNT; i++) {
    gpio_num_t g = (gpio_num_t)s_pins[i];
    bool keep_pu = (i == PIN_IDX_CS || i == PIN_IDX_D1);
    gpio_set_pull_mode(g, keep_pu ? GPIO_PULLUP_ONLY : GPIO_FLOATING);
  }
  nand_bus_restore();
  if (was_i2c) eeprom_use_i2c(i2c_clock_hz);

  Serial.println("  [*] Pin-continuity self-test (weak-pull only, CS# safe):");
#ifdef BOARD_S3_SUPERMINI
  if (vtgt_on) {
    Serial.printf("    Board: Carrier v2.1 (V_TGT ON: %u mV)\n", (unsigned)vtgt_mv);
  } else {
    Serial.printf("    Board: ESP32-S3 Super Mini (V_TGT %s: %u mV — bare board or rail OFF)\n",
                  hat_rail_name(rail), (unsigned)vtgt_mv);
  }
#elif defined(CONFIG_IDF_TARGET_ESP32S3)
  Serial.println("    Board: ESP32-S3 DevKitC");
#else
  Serial.println("    Board: ESP32-classic");
#endif

  for (uint8_t i = 0; i < PIN_DIAG_COUNT; i++) {
    char detail_buf[48];
    const char *det = state_detail(res, i, detail_buf, sizeof(detail_buf));
    Serial.printf("    PIN  %-4s GPIO%-2u : PU=%u PD=%u -> %s (%s)\n",
                  pin_diag_pin_name(i), (unsigned)res->gpio_num[i],
                  (unsigned)res->pu_level[i], (unsigned)res->pd_level[i],
                  pin_diag_state_name(res->state[i]), det);
  }
  Serial.printf("  [%c] Pin diag: %s (%u fault, %u warn)\n",
                res->all_ok ? '+' : '!',
                res->all_ok ? "PASS" : "FAIL",
                (unsigned)res->fault_count, (unsigned)res->warn_count);
  return ok && res->all_ok;
}
