// Host Unity tests for pure clock calibration (clock_cal) and ONFI 1.0 parser (onfi).
#include <unity.h>
#include <string.h>
#include "clock_cal.h"
#include "onfi.h"
#include "dump_pipe.h"

void setUp(void) {}
void tearDown(void) {}

// ---- clock_cal tests ----------------------------------------------------------
typedef struct {
  int max_clean_hz;
  int ref_calls;
  bool unstable_ref;
} cal_ctx_t;

static bool fake_cal_read(void *ctx, int clock_hz, uint8_t *buf, size_t len) {
  cal_ctx_t *c = (cal_ctx_t *)ctx;
  for (size_t i = 0; i < len; i++) buf[i] = (uint8_t)(0xA5u ^ (i * 13u));
  if (c->unstable_ref && clock_hz == 1000000) {
    c->ref_calls++;
    if (c->ref_calls == 2) buf[0] ^= 0x01;
  } else if (clock_hz > c->max_clean_hz) {
    buf[len / 2] ^= 0x80;
  }
  return true;
}

void test_clock_cal_picks_fastest_stable(void) {
  const int ladder[] = {1000000, 2000000, 4000000, 10000000, 20000000, 40000000};
  cal_ctx_t ctx = {10000000, 0, false};
  uint8_t ref[64], a[64], b[64];
  clock_cal_result_t res;
  TEST_ASSERT_TRUE(clock_cal_run(fake_cal_read, &ctx, ladder, 6, ref, a, b, 64, &res));
  TEST_ASSERT_TRUE(res.ref_stable);
  TEST_ASSERT_EQUAL_INT(10000000, res.best_hz);
  TEST_ASSERT_EQUAL_HEX8(0x0F, res.passed_mask);  // bits 0..3 passed
  TEST_ASSERT_EQUAL_UINT8(5, res.steps_tested);   // stopped after 20 MHz failed
}

void test_clock_cal_all_pass_returns_top(void) {
  const int ladder[] = {1000000, 5000000, 20000000};
  cal_ctx_t ctx = {40000000, 0, false};
  uint8_t ref[32], a[32], b[32];
  clock_cal_result_t res;
  TEST_ASSERT_TRUE(clock_cal_run(fake_cal_read, &ctx, ladder, 3, ref, a, b, 32, &res));
  TEST_ASSERT_EQUAL_INT(20000000, res.best_hz);
  TEST_ASSERT_EQUAL_HEX8(0x07, res.passed_mask);
  TEST_ASSERT_EQUAL_UINT8(3, res.steps_tested);
}

void test_clock_cal_unstable_ref_fails(void) {
  const int ladder[] = {1000000, 2000000};
  cal_ctx_t ctx = {40000000, 0, true};
  uint8_t ref[32], a[32], b[32];
  clock_cal_result_t res;
  TEST_ASSERT_FALSE(clock_cal_run(fake_cal_read, &ctx, ladder, 2, ref, a, b, 32, &res));
  TEST_ASSERT_FALSE(res.ref_stable);
  TEST_ASSERT_EQUAL_INT(1000000, res.best_hz);
}

// ---- onfi tests ---------------------------------------------------------------
static void put_u16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void put_u32(uint8_t *p, uint32_t v) {
  p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8);
  p[2] = (uint8_t)(v >> 16); p[3] = (uint8_t)(v >> 24);
}

static void build_fake_onfi(uint8_t page[ONFI_PAGE_SIZE]) {
  memset(page, 0, ONFI_PAGE_SIZE);
  memcpy(page, "ONFI", 4);
  const char *model = "MT29F2G01ABAGD      ";
  memcpy(page + 44, model, 20);
  put_u32(page + 80, 2048);   // main_size
  put_u16(page + 84, 128);    // spare_size
  put_u32(page + 92, 64);     // pages_per_block
  put_u32(page + 96, 2048);   // blocks_per_lun
  page[100] = 1;              // LUNs
  page[101] = 0x23;           // addr cycles
  page[110] = 1;              // 1 interleaved bit => 2 planes
  page[112] = 8;              // 8-bit ECC
  put_u16(page + 254, onfi_crc16(page, 254));
}

void test_onfi_parse_and_build_profile(void) {
  uint8_t page[ONFI_PAGE_SIZE];
  build_fake_onfi(page);

  onfi_info_t info;
  TEST_ASSERT_TRUE(onfi_parse_page(page, &info));
  TEST_ASSERT_EQUAL_STRING("MT29F2G01ABAGD", info.model);
  TEST_ASSERT_EQUAL_UINT32(2048, info.main_size);
  TEST_ASSERT_EQUAL_UINT32(128, info.spare_size);
  TEST_ASSERT_EQUAL_UINT32(64, info.pages_per_block);
  TEST_ASSERT_EQUAL_UINT32(2048, info.blocks_per_lun);
  TEST_ASSERT_EQUAL_UINT8(2, info.planes);
  TEST_ASSERT_EQUAL_UINT8(8, info.ecc_bits);

  uint8_t id[3] = {0x2C, 0x24, 0x00};
  active_profile_t prof;
  TEST_ASSERT_TRUE(onfi_build_profile(&info, id, &prof));
  TEST_ASSERT_EQUAL_STRING("MT29F2G01ABAGD", prof.name);
  TEST_ASSERT_EQUAL_UINT32(2176, prof.page_size);
  TEST_ASSERT_EQUAL_UINT32(128, prof.spare_size);
  TEST_ASSERT_EQUAL_UINT8(2, prof.planes);
  TEST_ASSERT_EQUAL_HEX8(0x2C, prof.id_mfr);
  TEST_ASSERT_EQUAL_INT(NAND_PRF_OK, nand_profile_check(&prof, 8192));
}

void test_onfi_recovers_from_corrupt_first_copy(void) {
  uint8_t buf[ONFI_PAGE_SIZE * ONFI_COPIES];
  uint8_t page[ONFI_PAGE_SIZE];
  build_fake_onfi(page);
  memcpy(buf, page, ONFI_PAGE_SIZE);
  memcpy(buf + ONFI_PAGE_SIZE, page, ONFI_PAGE_SIZE);
  memcpy(buf + 2 * ONFI_PAGE_SIZE, page, ONFI_PAGE_SIZE);
  buf[80] ^= 0xFF;  // corrupt copy 0

  onfi_info_t info;
  TEST_ASSERT_TRUE(onfi_parse_copies(buf, sizeof(buf), &info));
  TEST_ASSERT_EQUAL_UINT32(2048, info.main_size);
  TEST_ASSERT_EQUAL_UINT8(2, info.planes);
}

void test_onfi_rejects_bad_magic_and_crc(void) {
  uint8_t page[ONFI_PAGE_SIZE];
  build_fake_onfi(page);
  onfi_info_t info;

  page[0] = 'X';
  TEST_ASSERT_FALSE(onfi_parse_page(page, &info));

  build_fake_onfi(page);
  page[254] ^= 0x01;
  TEST_ASSERT_FALSE(onfi_parse_page(page, &info));
}

void test_dump_pipe_ring_ping_pong(void) {
  uint8_t s0[16], s1[16];
  dump_pipe_ring_t r;
  dump_pipe_ring_init(&r, s0, s1, 16);

  const uint8_t *out = NULL;
  size_t len = 0;
  TEST_ASSERT_FALSE(dump_pipe_try_pop(&r, &out, &len));

  memcpy(s0, "AAAA", 4);
  TEST_ASSERT_TRUE(dump_pipe_try_push(&r, 4));
  memcpy(s1, "BBBB", 4);
  TEST_ASSERT_TRUE(dump_pipe_try_push(&r, 4));
  TEST_ASSERT_FALSE(dump_pipe_try_push(&r, 4));  // both slots full

  TEST_ASSERT_TRUE(dump_pipe_try_pop(&r, &out, &len));
  TEST_ASSERT_EQUAL_UINT(4, len);
  TEST_ASSERT_EQUAL_MEMORY("AAAA", out, 4);
  dump_pipe_release_consumed(&r);

  TEST_ASSERT_TRUE(dump_pipe_try_pop(&r, &out, &len));
  TEST_ASSERT_EQUAL_MEMORY("BBBB", out, 4);
  dump_pipe_release_consumed(&r);
  TEST_ASSERT_FALSE(dump_pipe_try_pop(&r, &out, &len));

  dump_pipe_ring_close(&r);
  TEST_ASSERT_FALSE(dump_pipe_try_push(&r, 4));
}

int main(void) {
  UNITY_BEGIN();
  RUN_TEST(test_clock_cal_picks_fastest_stable);
  RUN_TEST(test_clock_cal_all_pass_returns_top);
  RUN_TEST(test_clock_cal_unstable_ref_fails);
  RUN_TEST(test_onfi_parse_and_build_profile);
  RUN_TEST(test_onfi_recovers_from_corrupt_first_copy);
  RUN_TEST(test_onfi_rejects_bad_magic_and_crc);
  RUN_TEST(test_dump_pipe_ring_ping_pong);
  return UNITY_END();
}
