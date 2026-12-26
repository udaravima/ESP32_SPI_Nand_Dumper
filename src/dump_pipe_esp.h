#ifndef DUMP_PIPE_ESP_H
#define DUMP_PIPE_ESP_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "link_transport.h"

// Dual-core FreeRTOS ping-pong sender wrapping a 2-slot buffer pair.
// Producer core fills slot `cur`, submits it to the opposite core's sender
// task via semaphores, and immediately starts filling the next slot.

typedef struct {
  uint8_t               *slots[2];
  size_t                 slot_cap;
  volatile size_t        slot_len[2];
  uint8_t                prod_idx;
  const link_transport_t *link;
  void                  *sem_empty[2];
  void                  *sem_full[2];
  void                  *sem_done;
  void                  *task_handle;
  volatile bool          failed;
  bool                   active;
} dump_pipe_esp_t;

// Allocates 2 slots and spawns the sender task on (current_core ^ 1).
// Returns false if allocation or task creation fails (safe to fall back to
// single-threaded sending).
bool dump_pipe_esp_start(dump_pipe_esp_t *p, const link_transport_t *link,
                         size_t slot_cap);

// Returns pointer to the writable buffer for the current producer slot, or
// NULL if the sender task failed.
uint8_t *dump_pipe_esp_acquire(dump_pipe_esp_t *p);

// Hands off `len` bytes (> 0) in the acquired slot to the sender task.
// Returns false if the sender task has failed.
bool dump_pipe_esp_submit(dump_pipe_esp_t *p, size_t len);

// Sends EOF sentinel (if not failed), waits for sender task exit, frees all
// semaphores and buffers. Returns true iff every submitted byte succeeded.
bool dump_pipe_esp_finish(dump_pipe_esp_t *p);

#endif // DUMP_PIPE_ESP_H
