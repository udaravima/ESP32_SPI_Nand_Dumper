// Host Unity tests for the read-only Microwire (93Cxx) sequencer.
#include <unity.h>
#include "mw_seq.h"
#include "sim_mw.h"

void setUp(void) {}
void tearDown(void) {}

void test_mw_93c46_x16_dump_exact(void) {
  sim_mw_t sim;
  sim_mw_init(&sim, 6, true);  // 93C46 in 16-bit mode (64 words)
  mw_seq_t seq;
  mw_seq_init(&seq, sim_mw_bus(&sim), 6, true);

  uint8_t buf[16];
  uint32_t retries = 0;
  TEST_ASSERT_TRUE(mw_dump_range(&seq, 2, 8, buf, false, 2, &retries));
  TEST_ASSERT_EQUAL_UINT32(0, retries);
  TEST_ASSERT_FALSE(sim.saw_non_read_op);
  for (int i = 0; i < 8; i++) {
    uint16_t got = (uint16_t)buf[2 * i] | ((uint16_t)buf[2 * i + 1] << 8);
    TEST_ASSERT_EQUAL_HEX16(sim.mem[2 + i], got);
  }
}

void test_mw_93c56_x8_big_endian_and_noise_retry(void) {
  sim_mw_t sim;
  sim_mw_init(&sim, 9, false);  // 93C56 in 8-bit mode
  sim.noisy_word = 5;           // flip one bit on first read of word 5
  mw_seq_t seq;
  mw_seq_init(&seq, sim_mw_bus(&sim), 9, false);

  uint8_t buf[8];
  uint32_t retries = 0;
  TEST_ASSERT_TRUE(mw_dump_range(&seq, 0, 8, buf, true, 3, &retries));
  TEST_ASSERT_EQUAL_UINT32(1, retries);
  TEST_ASSERT_FALSE(sim.saw_non_read_op);
  for (int i = 0; i < 8; i++) {
    TEST_ASSERT_EQUAL_HEX8((uint8_t)sim.mem[i], buf[i]);
  }
}

void test_mw_disconnected_chip_fails_dummy_check(void) {
  sim_mw_t sim;
  sim_mw_init(&sim, 6, true);
  sim.disconnected = true;
  mw_seq_t seq;
  mw_seq_init(&seq, sim_mw_bus(&sim), 6, true);

  uint16_t w = 0;
  TEST_ASSERT_FALSE(mw_read_word(&seq, 0, &w));
}

void test_mw_93c46_x16_big_endian(void) {
  sim_mw_t sim;
  sim_mw_init(&sim, 6, true);
  mw_seq_t seq;
  mw_seq_init(&seq, sim_mw_bus(&sim), 6, true);

  uint8_t buf[4];
  TEST_ASSERT_TRUE(mw_dump_range(&seq, 10, 2, buf, true, 1, NULL));
  uint16_t got0 = (uint16_t)((buf[0] << 8) | buf[1]);
  uint16_t got1 = (uint16_t)((buf[2] << 8) | buf[3]);
  TEST_ASSERT_EQUAL_HEX16(sim.mem[10], got0);
  TEST_ASSERT_EQUAL_HEX16(sim.mem[11], got1);
  TEST_ASSERT_FALSE(sim.saw_non_read_op);
}

int main(void) {
  UNITY_BEGIN();
  RUN_TEST(test_mw_93c46_x16_dump_exact);
  RUN_TEST(test_mw_93c56_x8_big_endian_and_noise_retry);
  RUN_TEST(test_mw_disconnected_chip_fails_dummy_check);
  RUN_TEST(test_mw_93c46_x16_big_endian);
  return UNITY_END();
}
