#include "dump_pipe.h"
#include <string.h>

void dump_pipe_ring_init(dump_pipe_ring_t *r, uint8_t *slot0, uint8_t *slot1,
                         size_t slot_cap) {
  memset(r, 0, sizeof(*r));
  r->slots[0] = slot0;
  r->slots[1] = slot1;
  r->slot_cap = slot_cap;
}

bool dump_pipe_try_push(dump_pipe_ring_t *r, size_t len) {
  if (!r || r->closed || r->failed || len > r->slot_cap) return false;
  uint8_t idx = r->prod_idx;
  if (r->slot_full[idx]) return false;
  r->slot_len[idx] = len;
  r->slot_full[idx] = true;
  r->prod_idx = (uint8_t)(idx ^ 1u);
  return true;
}

bool dump_pipe_try_pop(dump_pipe_ring_t *r, const uint8_t **data, size_t *len) {
  if (!r || r->failed) return false;
  uint8_t idx = r->cons_idx;
  if (!r->slot_full[idx]) return false;
  if (data) *data = r->slots[idx];
  if (len) *len = r->slot_len[idx];
  return true;
}

void dump_pipe_release_consumed(dump_pipe_ring_t *r) {
  if (!r) return;
  uint8_t idx = r->cons_idx;
  r->slot_full[idx] = false;
  r->slot_len[idx] = 0;
  r->cons_idx = (uint8_t)(idx ^ 1u);
}

void dump_pipe_ring_close(dump_pipe_ring_t *r) {
  if (r) r->closed = true;
}

void dump_pipe_ring_fail(dump_pipe_ring_t *r) {
  if (r) r->failed = true;
}
