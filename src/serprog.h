#ifndef SERPROG_H
#define SERPROG_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Pure (hardware-free) read-only flashrom `serprog` protocol engine.
// Lets flashrom talk directly to the ESP32 over USB/Serial:
//   flashrom -p serprog:dev=/dev/ttyACM0:921600 -r bios.bin
//
// Strictly read-only by default (`allow_writes = false`): write, erase, and
// status-register mutation opcodes are rejected with S_NAK before touching SPI.

#define SERPROG_ACK 0x06
#define SERPROG_NAK 0x15

#define SERPROG_CMD_NOP        0x00
#define SERPROG_CMD_Q_IFACE    0x01
#define SERPROG_CMD_Q_CMDMAP   0x02
#define SERPROG_CMD_Q_PGMNAME  0x03
#define SERPROG_CMD_Q_SERBUF   0x04
#define SERPROG_CMD_Q_BUSTYPE  0x05
#define SERPROG_CMD_SYNCNOP    0x10
#define SERPROG_CMD_S_BUSTYPE  0x12
#define SERPROG_CMD_O_SPIOP    0x13
#define SERPROG_CMD_S_SPI_FREQ 0x14
#define SERPROG_CMD_S_PIN_STATE 0x15

#define SERPROG_BUS_SPI 0x08
#define SERPROG_MAX_BUF 4096

typedef struct {
  size_t (*read)(void *ctx, uint8_t *buf, size_t n, uint32_t timeout_ms);
  size_t (*write)(void *ctx, const uint8_t *buf, size_t n);
  void *ctx;
} serprog_link_t;

typedef bool (*serprog_spi_op_fn)(void *ctx, const uint8_t *tx, size_t tx_len,
                                  uint8_t *rx, size_t rx_len);
typedef uint32_t (*serprog_set_freq_fn)(void *ctx, uint32_t hz);

typedef struct {
  serprog_spi_op_fn   spi_op;
  serprog_set_freq_fn set_freq;      // optional; returns actual frequency in Hz
  void               *spi_ctx;
  uint32_t            spi_freq_hz;
  uint32_t            timeout_ms;
  bool                allow_writes;  // default false (read-only safety guard)
  uint8_t             tx_buf[SERPROG_MAX_BUF];
  uint8_t             rx_buf[SERPROG_MAX_BUF];
} serprog_t;

// Returns true for SPI opcodes that enable writes, program, erase, or mutate
// status/configuration registers.
bool serprog_is_write_opcode(uint8_t op);

// Handle one already-read command byte. Returns false if the link timed out or
// broke mid-command (caller should exit serprog mode).
bool serprog_handle(serprog_t *s, const serprog_link_t *l, uint8_t cmd);

#endif // SERPROG_H
