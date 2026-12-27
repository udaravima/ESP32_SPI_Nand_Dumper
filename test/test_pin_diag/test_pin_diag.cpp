#include <unity.h>
#include <string.h>
#include "pin_diag.h"

typedef struct {
  pin_diag_bias_t bias[PIN_DIAG_COUNT];
  uint8_t         latched[PIN_DIAG_COUNT];   // simulates floating pin capacitance
  int8_t          force[PIN_DIAG_COUNT];     // -1=none, 0=GND short, 1=VCC/10k pull-up
  uint8_t         short_mask[PIN_DIAG_COUNT];
  bool            oscillate[PIN_DIAG_COUNT];
  uint32_t        read_ticks[PIN_DIAG_COUNT];
} sim_pins_t;

static void sim_init(sim_pins_t *s) {
  memset(s, 0, sizeof(*s));
  for (int i = 0; i < PIN_DIAG_COUNT; i++) {
    s->force[i] = -1;
    s->latched[i] = 1;
  }
}

static void sim_short(sim_pins_t *s, uint8_t a, uint8_t b) {
  s->short_mask[a] |= (uint8_t)(1u << b);
  s->short_mask[b] |= (uint8_t)(1u << a);
}

static void sim_set_bias(void *ctx, uint8_t idx, pin_diag_bias_t bias) {
  sim_pins_t *s = (sim_pins_t *)ctx;
  s->bias[idx] = bias;
  if (bias == PIN_BIAS_PULLUP) s->latched[idx] = 1;
  else if (bias == PIN_BIAS_PULLDOWN) s->latched[idx] = 0;
}

static bool sim_read_level(void *ctx, uint8_t idx) {
  sim_pins_t *s = (sim_pins_t *)ctx;
  if (s->oscillate[idx]) {
    s->read_ticks[idx]++;
    return (s->read_ticks[idx] & 1u) != 0;
  }
  uint8_t group = (uint8_t)((1u << idx) | s->short_mask[idx]);
  // Strong external forces win over weak pulls.
  for (uint8_t k = 0; k < PIN_DIAG_COUNT; k++) {
    if (!(group & (1u << k))) continue;
    if (s->force[k] == 0) return false;
  }
  for (uint8_t k = 0; k < PIN_DIAG_COUNT; k++) {
    if (!(group & (1u << k))) continue;
    if (s->force[k] == 1) return true;
  }
  // Weak pull resolution across coupled group.
  int pu = 0, pd = 0;
  for (uint8_t k = 0; k < PIN_DIAG_COUNT; k++) {
    if (!(group & (1u << k))) continue;
    if (s->bias[k] == PIN_BIAS_PULLUP) pu++;
    if (s->bias[k] == PIN_BIAS_PULLDOWN) pd++;
  }
  if (pu > pd) return true;
  if (pd > pu) return false;
  if (pu > 0 && pd > 0) return true; // equal pull fight -> mid/high
  return s->latched[idx] != 0;
}

static const uint8_t k_gpios[PIN_DIAG_COUNT] = {10, 12, 11, 13, 8, 9};

void test_bare_board_all_ok(void) {
  sim_pins_t sim;
  sim_init(&sim);
  pin_diag_ops_t ops = { sim_set_bias, sim_read_level, NULL, &sim };
  pin_diag_result_t r;
  TEST_ASSERT_TRUE(pin_diag_run(&ops, k_gpios, 0, &r));
  TEST_ASSERT_TRUE(r.all_ok);
  TEST_ASSERT_EQUAL_UINT8(0, r.fault_count);
  TEST_ASSERT_EQUAL_UINT8(0, r.warn_count);
  for (int i = 0; i < PIN_DIAG_COUNT; i++) {
    TEST_ASSERT_EQUAL(PIN_ST_OK_FLOAT, r.state[i]);
  }
}

void test_stuck_low_and_ext_pullup_and_active(void) {
  sim_pins_t sim;
  sim_init(&sim);
  sim.force[PIN_IDX_D1] = 0;      // MISO shorted to GND
  sim.force[PIN_IDX_CS] = 1;      // External CS# pull-up
  sim.oscillate[PIN_IDX_CLK] = true;
  pin_diag_ops_t ops = { sim_set_bias, sim_read_level, NULL, &sim };
  pin_diag_result_t r;
  TEST_ASSERT_TRUE(pin_diag_run(&ops, k_gpios, 0, &r));
  TEST_ASSERT_FALSE(r.all_ok);
  TEST_ASSERT_EQUAL(PIN_ST_EXT_PULLUP, r.state[PIN_IDX_CS]);
  TEST_ASSERT_EQUAL(PIN_ST_ACTIVE, r.state[PIN_IDX_CLK]);
  TEST_ASSERT_EQUAL(PIN_ST_STUCK_LOW, r.state[PIN_IDX_D1]);
  TEST_ASSERT_EQUAL_UINT8(2, r.fault_count);
  TEST_ASSERT_EQUAL_UINT8(1, r.warn_count);
}

void test_pin_to_pin_shorts_including_cs(void) {
  sim_pins_t sim;
  sim_init(&sim);
  sim_short(&sim, PIN_IDX_D0, PIN_IDX_D1);
  sim_short(&sim, PIN_IDX_CS, PIN_IDX_D2);
  pin_diag_ops_t ops = { sim_set_bias, sim_read_level, NULL, &sim };
  pin_diag_result_t r;
  TEST_ASSERT_TRUE(pin_diag_run(&ops, k_gpios, 0, &r));
  TEST_ASSERT_FALSE(r.all_ok);
  TEST_ASSERT_EQUAL(PIN_ST_SHORTED, r.state[PIN_IDX_D0]);
  TEST_ASSERT_EQUAL(PIN_ST_SHORTED, r.state[PIN_IDX_D1]);
  TEST_ASSERT_TRUE((r.short_mask[PIN_IDX_D0] & (1u << PIN_IDX_D1)) != 0);
  TEST_ASSERT_EQUAL(PIN_ST_SHORTED, r.state[PIN_IDX_CS]);
  TEST_ASSERT_EQUAL(PIN_ST_SHORTED, r.state[PIN_IDX_D2]);
  TEST_ASSERT_TRUE((r.short_mask[PIN_IDX_CS] & (1u << PIN_IDX_D2)) != 0);
  TEST_ASSERT_EQUAL(PIN_ST_OK_FLOAT, r.state[PIN_IDX_CLK]);
  TEST_ASSERT_EQUAL(PIN_ST_OK_FLOAT, r.state[PIN_IDX_D3]);
}

void test_carrier_v21_vtgt_on_healthy_and_faults(void) {
  sim_pins_t sim;
  sim_init(&sim);
  // Healthy Carrier v2.1 with V_TGT ON: TXS0104E pulls D0..D3 HIGH via 10k.
  for (int i = PIN_IDX_D0; i < PIN_DIAG_COUNT; i++) sim.force[i] = 1;
  pin_diag_ops_t ops = { sim_set_bias, sim_read_level, NULL, &sim };
  pin_diag_result_t r;
  uint8_t flags = PIN_DIAG_FLAG_CARRIER_V21 | PIN_DIAG_FLAG_VTGT_ON;
  TEST_ASSERT_TRUE(pin_diag_run(&ops, k_gpios, flags, &r));
  TEST_ASSERT_TRUE(r.all_ok);
  TEST_ASSERT_EQUAL(PIN_ST_OK_UNIDIR, r.state[PIN_IDX_CS]);
  TEST_ASSERT_EQUAL(PIN_ST_OK_UNIDIR, r.state[PIN_IDX_CLK]);
  for (int i = PIN_IDX_D0; i < PIN_DIAG_COUNT; i++) {
    TEST_ASSERT_EQUAL(PIN_ST_OK_TXS_PU, r.state[i]);
  }

  // Simulate open U4 joint on D2 (missing 10k pull-up) and GND short on D3.
  sim.force[PIN_IDX_D2] = -1;
  sim.force[PIN_IDX_D3] = 0;
  TEST_ASSERT_TRUE(pin_diag_run(&ops, k_gpios, flags, &r));
  TEST_ASSERT_FALSE(r.all_ok);
  TEST_ASSERT_EQUAL(PIN_ST_NO_TXS_PU, r.state[PIN_IDX_D2]);
  TEST_ASSERT_EQUAL(PIN_ST_STUCK_LOW, r.state[PIN_IDX_D3]);
  TEST_ASSERT_EQUAL_UINT8(2, r.fault_count);
}

void test_carrier_v21_vtgt_off_hiz(void) {
  sim_pins_t sim;
  sim_init(&sim);
  pin_diag_ops_t ops = { sim_set_bias, sim_read_level, NULL, &sim };
  pin_diag_result_t r;
  TEST_ASSERT_TRUE(pin_diag_run(&ops, k_gpios, PIN_DIAG_FLAG_CARRIER_V21, &r));
  TEST_ASSERT_TRUE(r.all_ok);
  TEST_ASSERT_EQUAL(PIN_ST_OK_UNIDIR, r.state[PIN_IDX_CS]);
  TEST_ASSERT_EQUAL(PIN_ST_OK_UNIDIR, r.state[PIN_IDX_CLK]);
  for (int i = PIN_IDX_D0; i < PIN_DIAG_COUNT; i++) {
    TEST_ASSERT_EQUAL(PIN_ST_OK_FLOAT, r.state[i]);
  }
}

int main(void) {
  UNITY_BEGIN();
  RUN_TEST(test_bare_board_all_ok);
  RUN_TEST(test_stuck_low_and_ext_pullup_and_active);
  RUN_TEST(test_pin_to_pin_shorts_including_cs);
  RUN_TEST(test_carrier_v21_vtgt_on_healthy_and_faults);
  RUN_TEST(test_carrier_v21_vtgt_off_hiz);
  return UNITY_END();
}
