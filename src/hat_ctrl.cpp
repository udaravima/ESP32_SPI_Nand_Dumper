#include "hat_ctrl.h"

uint32_t hat_vtgt_from_adc_mv(uint32_t adc_mv) {
  return adc_mv * 2u;
}

hat_rail_t hat_classify_rail(uint32_t vtgt_mv) {
  if (vtgt_mv < 400u) return HAT_RAIL_OFF;
  if (vtgt_mv >= 1500u && vtgt_mv <= 2100u) return HAT_RAIL_1V8;
  if (vtgt_mv >= 2900u && vtgt_mv <= 3650u) return HAT_RAIL_3V3;
  return HAT_RAIL_FAULT;
}

const char *hat_rail_name(hat_rail_t rail) {
  switch (rail) {
    case HAT_RAIL_OFF:   return "OFF";
    case HAT_RAIL_1V8:   return "1.8V";
    case HAT_RAIL_3V3:   return "3.3V";
    case HAT_RAIL_FAULT: return "FAULT";
    default:             return "UNKNOWN";
  }
}

uint32_t hat_vbat_from_adc_mv(uint32_t adc_mv) {
  return adc_mv * 2u;
}

bool hat_vbat_present(uint32_t vbat_mv) {
  return vbat_mv >= 2500u && vbat_mv <= 4500u;
}

uint8_t hat_vbat_percent(uint32_t vbat_mv) {
  if (vbat_mv <= 3300u) return 0u;
  if (vbat_mv >= 4180u) return 100u;
  if (vbat_mv <= 3700u) {
    return (uint8_t)(((vbat_mv - 3300u) * 50u) / 400u);
  }
  return (uint8_t)(50u + ((vbat_mv - 3700u) * 50u) / 480u);
}
