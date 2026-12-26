// Host Unity tests for the read-only flashrom serprog protocol engine.
#include <unity.h>
#include <string.h>
#include "serprog.h"

typedef struct {
  uint8_t in[256];
  size_t  in_len, in_pos;
  uint8_t out[256];
  size_t  out_len;
  int     spi_calls;
  uint8_t last_tx[64];
  size_t  last_tx_len;
  uint32_t last_freq;
} sp_ctx_t;

static sp_ctx_t C;

static size_t sp_rd(void *ctx, uint8_t *buf, size_t n, uint32_t) {
  sp_ctx_t *c = (sp_ctx_t *)ctx;
  size_t k = c->in_len - c->in_pos < n ? c->in_len - c->in_pos : n;
  memcpy(buf, c->in + c->in_pos, k);
  c->in_pos += k;
  return k;
}

static size_t sp_wr(void *ctx, const uint8_t *buf, size_t n) {
  sp_ctx_t *c = (sp_ctx_t *)ctx;
  memcpy(c->out + c->out_len, buf, n);
  c->out_len += n;
  return n;
}

static bool fake_spi(void *ctx, const uint8_t *tx, size_t tx_len,
                     uint8_t *rx, size_t rx_len) {
  sp_ctx_t *c = (sp_ctx_t *)ctx;
  c->spi_calls++;
  c->last_tx_len = tx_len;
  if (tx_len <= sizeof(c->last_tx)) memcpy(c->last_tx, tx, tx_len);
  for (size_t i = 0; i < rx_len; i++) rx[i] = (uint8_t)(0xEFu - i);
  return true;
}

static uint32_t fake_freq(void *ctx, uint32_t hz) {
  sp_ctx_t *c = (sp_ctx_t *)ctx;
  c->last_freq = hz;
  return hz;
}

static serprog_t S;
static serprog_link_t L = {sp_rd, sp_wr, &C};

void setUp(void) {
  memset(&C, 0, sizeof(C));
  memset(&S, 0, sizeof(S));
  S.spi_op = fake_spi;
  S.set_freq = fake_freq;
  S.spi_ctx = &C;
  S.timeout_ms = 100;
  S.allow_writes = false;
}
void tearDown(void) {}

static void feed(const void *p, size_t n) {
  memcpy(C.in + C.in_len, p, n);
  C.in_len += n;
}

void test_basic_queries_and_syncnop(void) {
  TEST_ASSERT_TRUE(serprog_handle(&S, &L, SERPROG_CMD_NOP));
  TEST_ASSERT_TRUE(serprog_handle(&S, &L, SERPROG_CMD_SYNCNOP));
  TEST_ASSERT_TRUE(serprog_handle(&S, &L, SERPROG_CMD_Q_IFACE));
  TEST_ASSERT_TRUE(serprog_handle(&S, &L, SERPROG_CMD_Q_BUSTYPE));
  TEST_ASSERT_TRUE(serprog_handle(&S, &L, SERPROG_CMD_Q_PGMNAME));

  TEST_ASSERT_EQUAL_HEX8(SERPROG_ACK, C.out[0]);
  TEST_ASSERT_EQUAL_HEX8(SERPROG_NAK, C.out[1]);
  TEST_ASSERT_EQUAL_HEX8(SERPROG_ACK, C.out[2]);
  TEST_ASSERT_EQUAL_HEX8(SERPROG_ACK, C.out[3]);
  TEST_ASSERT_EQUAL_HEX8(0x01, C.out[4]);
  TEST_ASSERT_EQUAL_HEX8(0x00, C.out[5]);
  TEST_ASSERT_EQUAL_HEX8(SERPROG_ACK, C.out[6]);
  TEST_ASSERT_EQUAL_HEX8(SERPROG_BUS_SPI, C.out[7]);
  TEST_ASSERT_EQUAL_HEX8(SERPROG_ACK, C.out[8]);
  TEST_ASSERT_EQUAL_MEMORY("ESP32-FlashTool", C.out + 9, 15);
}

void test_spiop_read_succeeds_and_writes_blocked(void) {
  // Read JEDEC ID (9Fh): slen=1, rlen=3
  const uint8_t rd_id[] = {0x01, 0x00, 0x00, 0x03, 0x00, 0x00, 0x9F};
  feed(rd_id, sizeof(rd_id));
  TEST_ASSERT_TRUE(serprog_handle(&S, &L, SERPROG_CMD_O_SPIOP));
  TEST_ASSERT_EQUAL_INT(1, C.spi_calls);
  TEST_ASSERT_EQUAL_HEX8(SERPROG_ACK, C.out[0]);
  TEST_ASSERT_EQUAL_HEX8(0xEF, C.out[1]);
  TEST_ASSERT_EQUAL_HEX8(0xEE, C.out[2]);
  TEST_ASSERT_EQUAL_HEX8(0xED, C.out[3]);

  // Write/erase opcodes MUST be rejected without calling spi_op!
  const uint8_t blocked[] = {0x01, 0x02, 0x06, 0x1F, 0x20, 0x60, 0xC7, 0xD8};
  for (size_t i = 0; i < sizeof(blocked); i++) {
    setUp();
    uint8_t cmd[] = {0x01, 0x00, 0x00, 0x00, 0x00, 0x00, blocked[i]};
    feed(cmd, sizeof(cmd));
    TEST_ASSERT_TRUE(serprog_handle(&S, &L, SERPROG_CMD_O_SPIOP));
    TEST_ASSERT_EQUAL_INT(0, C.spi_calls);
    TEST_ASSERT_EQUAL_HEX8(SERPROG_NAK, C.out[0]);
  }
}

void test_set_freq_clamps_and_s_bustype(void) {
  uint8_t high[] = {0x00, 0xC2, 0xEB, 0x0B};  // 200 MHz -> clamped to 40 MHz
  feed(high, sizeof(high));
  TEST_ASSERT_TRUE(serprog_handle(&S, &L, SERPROG_CMD_S_SPI_FREQ));
  TEST_ASSERT_EQUAL_HEX8(SERPROG_ACK, C.out[0]);
  TEST_ASSERT_EQUAL_UINT32(40000000u, C.last_freq);

  setUp();
  uint8_t bus = 0x01;  // Parallel (unsupported)
  feed(&bus, 1);
  TEST_ASSERT_TRUE(serprog_handle(&S, &L, SERPROG_CMD_S_BUSTYPE));
  TEST_ASSERT_EQUAL_HEX8(SERPROG_NAK, C.out[0]);

  setUp();
  bus = SERPROG_BUS_SPI;
  feed(&bus, 1);
  TEST_ASSERT_TRUE(serprog_handle(&S, &L, SERPROG_CMD_S_BUSTYPE));
  TEST_ASSERT_EQUAL_HEX8(SERPROG_ACK, C.out[0]);
}

void test_cmdmap_and_unknown_cmd(void) {
  TEST_ASSERT_TRUE(serprog_handle(&S, &L, SERPROG_CMD_Q_CMDMAP));
  TEST_ASSERT_EQUAL_UINT(33, C.out_len);
  TEST_ASSERT_EQUAL_HEX8(SERPROG_ACK, C.out[0]);
  // O_SPIOP is bit 0x13 => byte index 2, bit 3
  TEST_ASSERT_TRUE((C.out[1 + (SERPROG_CMD_O_SPIOP >> 3)] >> (SERPROG_CMD_O_SPIOP & 7)) & 1);

  setUp();
  TEST_ASSERT_TRUE(serprog_handle(&S, &L, 0xFE));
  TEST_ASSERT_EQUAL_HEX8(SERPROG_NAK, C.out[0]);
}

int main(void) {
  UNITY_BEGIN();
  RUN_TEST(test_basic_queries_and_syncnop);
  RUN_TEST(test_spiop_read_succeeds_and_writes_blocked);
  RUN_TEST(test_set_freq_clamps_and_s_bustype);
  RUN_TEST(test_cmdmap_and_unknown_cmd);
  return UNITY_END();
}
