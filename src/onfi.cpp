#include "onfi.h"
#include <string.h>

static uint16_t get_u16(const uint8_t *p) {
  return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}

static uint32_t get_u32(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
         ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

uint16_t onfi_crc16(const uint8_t *buf, size_t len) {
  uint16_t crc = 0x4F4Eu;
  for (size_t i = 0; i < len; i++) {
    crc ^= (uint16_t)buf[i] << 8;
    for (int b = 0; b < 8; b++) {
      if (crc & 0x8000u) crc = (uint16_t)((crc << 1) ^ 0x8005u);
      else crc = (uint16_t)(crc << 1);
    }
  }
  return crc;
}

bool onfi_parse_page(const uint8_t page[ONFI_PAGE_SIZE], onfi_info_t *out) {
  if (!page || !out) return false;
  if (memcmp(page, "ONFI", 4) != 0) return false;
  if (onfi_crc16(page, ONFI_PAGE_SIZE - 2) != get_u16(page + ONFI_PAGE_SIZE - 2))
    return false;

  onfi_info_t info;
  memset(&info, 0, sizeof(info));

  memcpy(info.model, page + 44, 20);
  info.model[20] = '\0';
  for (int i = 19; i >= 0; i--) {
    if (info.model[i] == ' ' || info.model[i] == '\0') info.model[i] = '\0';
    else break;
  }

  info.main_size = get_u32(page + 80);
  info.spare_size = get_u16(page + 84);
  info.pages_per_block = get_u32(page + 92);
  info.blocks_per_lun = get_u32(page + 96);
  info.luns = page[100] ? page[100] : 1;
  info.addr_cycles = page[101];
  uint8_t il_bits = page[110];
  info.planes = (il_bits <= 2) ? (uint8_t)(1u << il_bits) : 1;
  info.ecc_bits = page[112];

  *out = info;
  return true;
}

bool onfi_parse_copies(const uint8_t *buf, size_t len, onfi_info_t *out) {
  if (!buf || !out || len < ONFI_PAGE_SIZE) return false;
  size_t copies = len / ONFI_PAGE_SIZE;
  for (size_t i = 0; i < copies; i++) {
    if (onfi_parse_page(buf + i * ONFI_PAGE_SIZE, out)) return true;
  }
  return false;
}

bool onfi_build_profile(const onfi_info_t *info, const uint8_t id[3],
                        active_profile_t *out) {
  if (!info || !id || !out) return false;
  uint64_t page_size = (uint64_t)info->main_size + info->spare_size;
  uint64_t total_blocks = (uint64_t)info->blocks_per_lun * info->luns;
  if (page_size == 0 || page_size > 0xFFFFFFFFu ||
      info->pages_per_block == 0 || total_blocks == 0 || total_blocks > 0xFFFFFFFFu) {
    return false;
  }

  active_profile_t p;
  nand_profile_manual(&p, (uint32_t)page_size, info->spare_size,
                      info->pages_per_block, (uint32_t)total_blocks, info->planes);
  p.id_mfr = id[0];
  p.id_dev = id[1];
  p.id_dev2 = id[2];
  if (info->model[0] != '\0') {
    strncpy(p.name, info->model, sizeof(p.name) - 1);
    p.name[sizeof(p.name) - 1] = '\0';
  } else {
    strncpy(p.name, "ONFI-NAND", sizeof(p.name) - 1);
  }

  if (nand_profile_check(&p, 8192) != NAND_PRF_OK) return false;
  *out = p;
  return true;
}
