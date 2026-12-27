#include "pin_diag.h"
#include <string.h>

static void diag_delay(const pin_diag_ops_t *ops, uint32_t us) {
  if (ops->delay_us) ops->delay_us(ops->ctx, us);
}

// Sample a pin 4 times spaced 50 us apart; sets *toggled if reads disagree.
static uint8_t sample_pin(const pin_diag_ops_t *ops, uint8_t idx, bool *toggled) {
  bool first = ops->read_level(ops->ctx, idx);
  for (int k = 1; k < 4; k++) {
    diag_delay(ops, 50);
    if (ops->read_level(ops->ctx, idx) != first) {
      if (toggled) *toggled = true;
    }
  }
  return first ? 1u : 0u;
}

bool pin_diag_run(const pin_diag_ops_t *ops,
                  const uint8_t gpio_num[PIN_DIAG_COUNT],
                  uint8_t flags,
                  pin_diag_result_t *out) {
  if (!ops || !ops->set_bias || !ops->read_level || !out) return false;
  memset(out, 0, sizeof(*out));
  if (gpio_num) memcpy(out->gpio_num, gpio_num, PIN_DIAG_COUNT);
  out->flags = flags;

  bool active[PIN_DIAG_COUNT] = {false};

  // Initial safe state: CS# pulled HIGH, all others floating.
  ops->set_bias(ops->ctx, PIN_IDX_CS, PIN_BIAS_PULLUP);
  for (uint8_t i = 1; i < PIN_DIAG_COUNT; i++) {
    ops->set_bias(ops->ctx, i, PIN_BIAS_FLOAT);
  }
  diag_delay(ops, 300);

  // Phase 1: Probe CLK and D0..D3 while CS# remains safely pulled HIGH.
  for (uint8_t i = 1; i < PIN_DIAG_COUNT; i++) {
    ops->set_bias(ops->ctx, i, PIN_BIAS_PULLUP);
    diag_delay(ops, 300);
    out->pu_level[i] = sample_pin(ops, i, &active[i]);

    ops->set_bias(ops->ctx, i, PIN_BIAS_PULLDOWN);
    diag_delay(ops, 300);
    out->pd_level[i] = sample_pin(ops, i, &active[i]);

    ops->set_bias(ops->ctx, i, PIN_BIAS_FLOAT);
  }

  // Phase 2: Safely probe CS# + check for shorts between CS# and other pins.
  // Hold CLK pulled LOW (Mode 0 idle) while pulling CS# down so no rising SCLK
  // edge can clock commands into an attached flash chip.
  bool cand_cs[PIN_DIAG_COUNT] = {false};
  for (uint8_t j = 1; j < PIN_DIAG_COUNT; j++) {
    if (!active[j] && out->pu_level[j] == 1) {
      // Both (PU=1,PD=0) floating and (PU=1,PD=1) could have been pulled HIGH
      // by CS#'s internal pull-up during Phase 1 if shorted to CS#.
      cand_cs[j] = true;
    }
  }

  // Precharge ALL candidates (including CLK) HIGH while CS# is still safely HIGH,
  // then float them BEFORE pulling CS# LOW so zero rising SCLK edges can occur
  // while CS# is asserted LOW.
  for (uint8_t j = 1; j < PIN_DIAG_COUNT; j++) {
    if (cand_cs[j]) ops->set_bias(ops->ctx, j, PIN_BIAS_PULLUP);
  }
  if (!cand_cs[PIN_IDX_CLK]) ops->set_bias(ops->ctx, PIN_IDX_CLK, PIN_BIAS_PULLDOWN);
  diag_delay(ops, 100);
  for (uint8_t j = 1; j < PIN_DIAG_COUNT; j++) {
    if (cand_cs[j]) ops->set_bias(ops->ctx, j, PIN_BIAS_FLOAT);
  }

  // Pull CS# LOW and read CS# + victims (unshorted CLK stays floating HIGH;
  // shorted CLK falls; pulling CLK LOW afterward is a falling edge only).
  ops->set_bias(ops->ctx, PIN_IDX_CS, PIN_BIAS_PULLDOWN);
  diag_delay(ops, 300);
  out->pd_level[PIN_IDX_CS] = sample_pin(ops, PIN_IDX_CS, &active[PIN_IDX_CS]);
  uint8_t v_dn[PIN_DIAG_COUNT] = {0};
  for (uint8_t j = 1; j < PIN_DIAG_COUNT; j++) {
    if (cand_cs[j]) {
      v_dn[j] = ops->read_level(ops->ctx, j) ? 1u : 0u;
    }
  }

  // Precharge candidates LOW, float them, then immediately pull CS# HIGH.
  for (uint8_t j = 1; j < PIN_DIAG_COUNT; j++) {
    if (cand_cs[j]) ops->set_bias(ops->ctx, j, PIN_BIAS_PULLDOWN);
  }
  diag_delay(ops, 100);
  for (uint8_t j = 1; j < PIN_DIAG_COUNT; j++) {
    if (cand_cs[j]) ops->set_bias(ops->ctx, j, PIN_BIAS_FLOAT);
  }
  ops->set_bias(ops->ctx, PIN_IDX_CS, PIN_BIAS_PULLUP);
  diag_delay(ops, 300);
  out->pu_level[PIN_IDX_CS] = sample_pin(ops, PIN_IDX_CS, &active[PIN_IDX_CS]);
  for (uint8_t j = 1; j < PIN_DIAG_COUNT; j++) {
    if (cand_cs[j]) {
      uint8_t v_up = ops->read_level(ops->ctx, j) ? 1u : 0u;
      if (v_dn[j] == 0 && v_up == 1) {
        out->short_mask[PIN_IDX_CS] |= (uint8_t)(1u << j);
        out->short_mask[j]          |= (uint8_t)(1u << PIN_IDX_CS);
      }
    }
  }
  ops->set_bias(ops->ctx, PIN_IDX_CLK, PIN_BIAS_FLOAT);

  // Phase 3: Passive pin-to-pin short scan among floating {CLK, D0..D3} with CS# HIGH.
  for (uint8_t i = 1; i < PIN_DIAG_COUNT; i++) {
    if (active[i] || out->pu_level[i] != 1 || out->pd_level[i] != 0) continue;
    for (uint8_t j = i + 1; j < PIN_DIAG_COUNT; j++) {
      if (active[j] || out->pu_level[j] != 1 || out->pd_level[j] != 0) continue;

      // Test pull-down coupling: precharge j HIGH, float j, pull i LOW.
      ops->set_bias(ops->ctx, j, PIN_BIAS_PULLUP);
      diag_delay(ops, 100);
      ops->set_bias(ops->ctx, j, PIN_BIAS_FLOAT);
      ops->set_bias(ops->ctx, i, PIN_BIAS_PULLDOWN);
      diag_delay(ops, 300);
      uint8_t dn = ops->read_level(ops->ctx, j) ? 1u : 0u;

      // Test pull-up coupling: precharge j LOW, float j, pull i HIGH.
      ops->set_bias(ops->ctx, j, PIN_BIAS_PULLDOWN);
      diag_delay(ops, 100);
      ops->set_bias(ops->ctx, j, PIN_BIAS_FLOAT);
      ops->set_bias(ops->ctx, i, PIN_BIAS_PULLUP);
      diag_delay(ops, 300);
      uint8_t up = ops->read_level(ops->ctx, j) ? 1u : 0u;

      ops->set_bias(ops->ctx, i, PIN_BIAS_FLOAT);
      ops->set_bias(ops->ctx, j, PIN_BIAS_FLOAT);

      if (dn == 0 && up == 1) {
        out->short_mask[i] |= (uint8_t)(1u << j);
        out->short_mask[j] |= (uint8_t)(1u << i);
      }
    }
  }

  // Classify every pin.
  bool carrier = (flags & PIN_DIAG_FLAG_CARRIER_V21) != 0;
  bool vtgt_on = (flags & PIN_DIAG_FLAG_VTGT_ON) != 0;

  for (uint8_t i = 0; i < PIN_DIAG_COUNT; i++) {
    pin_diag_state_t st;
    if (out->short_mask[i] != 0) {
      st = PIN_ST_SHORTED;
    } else if (active[i] || (out->pu_level[i] == 0 && out->pd_level[i] == 1)) {
      st = PIN_ST_ACTIVE;
    } else if (out->pu_level[i] == 0 && out->pd_level[i] == 0) {
      st = PIN_ST_STUCK_LOW;
    } else if (out->pu_level[i] == 1 && out->pd_level[i] == 1) {
      if (carrier && vtgt_on && i >= PIN_IDX_D0) st = PIN_ST_OK_TXS_PU;
      else st = PIN_ST_EXT_PULLUP;
    } else {
      // pu == 1 && pd == 0
      if (carrier && i <= PIN_IDX_CLK) st = PIN_ST_OK_UNIDIR;
      else if (carrier && vtgt_on && i >= PIN_IDX_D0) st = PIN_ST_NO_TXS_PU;
      else st = PIN_ST_OK_FLOAT;
    }

    out->state[i] = st;
    if (pin_diag_state_is_fault(st)) out->fault_count++;
    else if (pin_diag_state_is_warn(st)) out->warn_count++;
  }

  out->all_ok = (out->fault_count == 0);
  return true;
}

const char *pin_diag_pin_name(uint8_t pin_idx) {
  switch (pin_idx) {
    case PIN_IDX_CS:  return "CS#";
    case PIN_IDX_CLK: return "CLK";
    case PIN_IDX_D0:  return "D0";
    case PIN_IDX_D1:  return "D1";
    case PIN_IDX_D2:  return "D2";
    case PIN_IDX_D3:  return "D3";
    default:          return "?";
  }
}

const char *pin_diag_state_name(pin_diag_state_t state) {
  switch (state) {
    case PIN_ST_OK_FLOAT:   return "OK_FLOAT";
    case PIN_ST_OK_UNIDIR:  return "OK_UNIDIR";
    case PIN_ST_OK_TXS_PU:  return "OK_TXS_PU";
    case PIN_ST_EXT_PULLUP: return "EXT_PULLUP";
    case PIN_ST_STUCK_LOW:  return "STUCK_LOW";
    case PIN_ST_ACTIVE:     return "ACTIVE";
    case PIN_ST_NO_TXS_PU:  return "NO_TXS_PU";
    case PIN_ST_SHORTED:    return "SHORTED";
    default:                return "UNKNOWN";
  }
}

bool pin_diag_state_is_fault(pin_diag_state_t state) {
  return state == PIN_ST_STUCK_LOW ||
         state == PIN_ST_ACTIVE ||
         state == PIN_ST_NO_TXS_PU ||
         state == PIN_ST_SHORTED;
}

bool pin_diag_state_is_warn(pin_diag_state_t state) {
  return state == PIN_ST_EXT_PULLUP;
}
