#ifndef DUMP_PIPE_H
#define DUMP_PIPE_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Pure (hardware-free) 2-slot ping-pong ring state for overlapping SPI reads
// with network/USB writes. Tested natively; wrapped by FreeRTOS semaphores in
// dump_pipe_esp.cpp on ESP32 targets.

typedef struct {
  uint8_t *slots[2];
  size_t   slot_cap;
  size_t   slot_len[2];
  uint8_t  prod_idx;
  uint8_t  cons_idx;
  bool     slot_full[2];
  bool     closed;
  bool     failed;
} dump_pipe_ring_t;

void dump_pipe_ring_init(dump_pipe_ring_t *r, uint8_t *slot0, uint8_t *slot1,
                         size_t slot_cap);

// Non-blocking producer/consumer operations (returns false if slot unavailable
// or ring is closed/failed).
bool dump_pipe_try_push(dump_pipe_ring_t *r, size_t len);
bool dump_pipe_try_pop(dump_pipe_ring_t *r, const uint8_t **data, size_t *len);
void dump_pipe_release_consumed(dump_pipe_ring_t *r);
void dump_pipe_ring_close(dump_pipe_ring_t *r);
void dump_pipe_ring_fail(dump_pipe_ring_t *r);

#endif // DUMP_PIPE_H
