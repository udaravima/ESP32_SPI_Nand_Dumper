#include "serprog.h"
#include <string.h>

static void put_u16(uint8_t *p, uint16_t v) {
  p[0] = (uint8_t)v;
  p[1] = (uint8_t)(v >> 8);
}

static void put_u32(uint8_t *p, uint32_t v) {
  p[0] = (uint8_t)v;
  p[1] = (uint8_t)(v >> 8);
  p[2] = (uint8_t)(v >> 16);
  p[3] = (uint8_t)(v >> 24);
}

static uint32_t get_u24(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16);
}

static uint32_t get_u32(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
         ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static bool wr_byte(const serprog_link_t *l, uint8_t b) {
  return l->write(l->ctx, &b, 1) == 1;
}

static void set_cmd_bit(uint8_t map[32], uint8_t cmd) {
  map[cmd >> 3] |= (uint8_t)(1u << (cmd & 7));
}

bool serprog_is_write_opcode(uint8_t op) {
  switch (op) {
    case 0x01:  // WRSR
    case 0x02:  // Page Program
    case 0x06:  // WREN
    case 0x11:  // WRSR3 / SR write
    case 0x12:  // 4-byte Page Program
    case 0x1F:  // SPI NAND SET FEATURE
    case 0x20:  // Sector Erase 4K
    case 0x21:  // 4-byte Sector Erase 4K
    case 0x31:  // WRSR2
    case 0x32:  // Quad Page Program
    case 0x34:  // 4-byte Quad Page Program
    case 0x3E:  // Octal/Quad Program
    case 0x42:  // Security Register Program
    case 0x44:  // Security Register Erase
    case 0x50:  // Volatile WREN
    case 0x52:  // Block Erase 32K
    case 0x5C:  // Block Erase 32K (4B)
    case 0x60:  // Chip Erase
    case 0xC7:  // Chip Erase (alt)
    case 0xD8:  // Block Erase 64K / NAND Block Erase
    case 0xDC:  // 4-byte Block Erase 64K
      return true;
    default:
      return false;
  }
}

bool serprog_handle(serprog_t *s, const serprog_link_t *l, uint8_t cmd) {
  if (!s || !l || !l->read || !l->write) return false;

  switch (cmd) {
    case SERPROG_CMD_NOP:
      return wr_byte(l, SERPROG_ACK);

    case SERPROG_CMD_Q_IFACE: {
      uint8_t out[3] = {SERPROG_ACK, 0x01, 0x00};
      return l->write(l->ctx, out, sizeof(out)) == sizeof(out);
    }

    case SERPROG_CMD_Q_CMDMAP: {
      uint8_t out[33];
      memset(out, 0, sizeof(out));
      out[0] = SERPROG_ACK;
      uint8_t *m = out + 1;
      set_cmd_bit(m, SERPROG_CMD_NOP);
      set_cmd_bit(m, SERPROG_CMD_Q_IFACE);
      set_cmd_bit(m, SERPROG_CMD_Q_CMDMAP);
      set_cmd_bit(m, SERPROG_CMD_Q_PGMNAME);
      set_cmd_bit(m, SERPROG_CMD_Q_SERBUF);
      set_cmd_bit(m, SERPROG_CMD_Q_BUSTYPE);
      set_cmd_bit(m, SERPROG_CMD_SYNCNOP);
      set_cmd_bit(m, SERPROG_CMD_S_BUSTYPE);
      set_cmd_bit(m, SERPROG_CMD_O_SPIOP);
      set_cmd_bit(m, SERPROG_CMD_S_SPI_FREQ);
      set_cmd_bit(m, SERPROG_CMD_S_PIN_STATE);
      return l->write(l->ctx, out, sizeof(out)) == sizeof(out);
    }

    case SERPROG_CMD_Q_PGMNAME: {
      uint8_t out[17];
      memset(out, 0, sizeof(out));
      out[0] = SERPROG_ACK;
      memcpy(out + 1, "ESP32-FlashTool", 15);
      return l->write(l->ctx, out, sizeof(out)) == sizeof(out);
    }

    case SERPROG_CMD_Q_SERBUF: {
      uint8_t out[3];
      out[0] = SERPROG_ACK;
      put_u16(out + 1, SERPROG_MAX_BUF);
      return l->write(l->ctx, out, sizeof(out)) == sizeof(out);
    }

    case SERPROG_CMD_Q_BUSTYPE: {
      uint8_t out[2] = {SERPROG_ACK, SERPROG_BUS_SPI};
      return l->write(l->ctx, out, sizeof(out)) == sizeof(out);
    }

    case SERPROG_CMD_SYNCNOP: {
      uint8_t out[2] = {SERPROG_NAK, SERPROG_ACK};
      return l->write(l->ctx, out, sizeof(out)) == sizeof(out);
    }

    case SERPROG_CMD_S_BUSTYPE: {
      uint8_t bus;
      if (l->read(l->ctx, &bus, 1, s->timeout_ms) != 1) return false;
      return wr_byte(l, (bus == SERPROG_BUS_SPI) ? SERPROG_ACK : SERPROG_NAK);
    }

    case SERPROG_CMD_O_SPIOP: {
      uint8_t hdr[6];
      if (l->read(l->ctx, hdr, sizeof(hdr), s->timeout_ms) != sizeof(hdr)) return false;
      uint32_t slen = get_u24(hdr);
      uint32_t rlen = get_u24(hdr + 3);
      if (slen > SERPROG_MAX_BUF || rlen > SERPROG_MAX_BUF) {
        return wr_byte(l, SERPROG_NAK);
      }
      if (slen > 0 && l->read(l->ctx, s->tx_buf, slen, s->timeout_ms) != slen) {
        return false;
      }
      if (!s->allow_writes && slen > 0 && serprog_is_write_opcode(s->tx_buf[0])) {
        return wr_byte(l, SERPROG_NAK);
      }
      if (!s->spi_op || !s->spi_op(s->spi_ctx, s->tx_buf, slen, s->rx_buf, rlen)) {
        return wr_byte(l, SERPROG_NAK);
      }
      if (!wr_byte(l, SERPROG_ACK)) return false;
      if (rlen > 0 && l->write(l->ctx, s->rx_buf, rlen) != rlen) return false;
      return true;
    }

    case SERPROG_CMD_S_SPI_FREQ: {
      uint8_t raw[4];
      if (l->read(l->ctx, raw, sizeof(raw), s->timeout_ms) != sizeof(raw)) return false;
      uint32_t hz = get_u32(raw);
      if (hz < 100000u) hz = 100000u;
      if (hz > 40000000u) hz = 40000000u;
      uint32_t actual = s->set_freq ? s->set_freq(s->spi_ctx, hz) : hz;
      s->spi_freq_hz = actual;
      uint8_t out[5];
      out[0] = SERPROG_ACK;
      put_u32(out + 1, actual);
      return l->write(l->ctx, out, sizeof(out)) == sizeof(out);
    }

    case SERPROG_CMD_S_PIN_STATE: {
      uint8_t st;
      if (l->read(l->ctx, &st, 1, s->timeout_ms) != 1) return false;
      return wr_byte(l, SERPROG_ACK);
    }

    default:
      return wr_byte(l, SERPROG_NAK);
  }
}
