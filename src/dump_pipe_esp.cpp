#include "dump_pipe_esp.h"
#include <Arduino.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

static void sender_task(void *arg) {
  dump_pipe_esp_t *p = (dump_pipe_esp_t *)arg;
  uint8_t cons = 0;
  for (;;) {
    xSemaphoreTake((SemaphoreHandle_t)p->sem_full[cons], portMAX_DELAY);
    size_t len = p->slot_len[cons];
    if (len == 0) {
      // EOF sentinel from producer.
      xSemaphoreGive((SemaphoreHandle_t)p->sem_empty[cons]);
      break;
    }
    if (!p->failed) {
      if (p->link->write(p->link->ctx, p->slots[cons], len) != len) {
        p->failed = true;
      }
    }
    xSemaphoreGive((SemaphoreHandle_t)p->sem_empty[cons]);
    cons = (uint8_t)(cons ^ 1u);
    if (p->failed) break;
  }
  xSemaphoreGive((SemaphoreHandle_t)p->sem_done);
  vTaskDelete(NULL);
}

static void cleanup(dump_pipe_esp_t *p) {
  for (int i = 0; i < 2; i++) {
    if (p->sem_empty[i]) vSemaphoreDelete((SemaphoreHandle_t)p->sem_empty[i]);
    if (p->sem_full[i])  vSemaphoreDelete((SemaphoreHandle_t)p->sem_full[i]);
    free(p->slots[i]);
    p->slots[i] = NULL;
    p->sem_empty[i] = NULL;
    p->sem_full[i] = NULL;
  }
  if (p->sem_done) {
    vSemaphoreDelete((SemaphoreHandle_t)p->sem_done);
    p->sem_done = NULL;
  }
  p->task_handle = NULL;
  p->active = false;
}

bool dump_pipe_esp_start(dump_pipe_esp_t *p, const link_transport_t *link,
                         size_t slot_cap) {
  memset(p, 0, sizeof(*p));
  if (!link || !link->write || slot_cap == 0) return false;
  p->link = link;
  p->slot_cap = slot_cap;

  p->slots[0] = (uint8_t *)malloc(slot_cap);
  p->slots[1] = (uint8_t *)malloc(slot_cap);
  p->sem_done = xSemaphoreCreateBinary();
  for (int i = 0; i < 2; i++) {
    p->sem_empty[i] = xSemaphoreCreateBinary();
    p->sem_full[i]  = xSemaphoreCreateBinary();
    if (p->sem_empty[i]) xSemaphoreGive((SemaphoreHandle_t)p->sem_empty[i]);
  }
  if (!p->slots[0] || !p->slots[1] || !p->sem_done ||
      !p->sem_empty[0] || !p->sem_empty[1] ||
      !p->sem_full[0]  || !p->sem_full[1]) {
    cleanup(p);
    return false;
  }

  BaseType_t target_core = xPortGetCoreID() ^ 1;
  TaskHandle_t th = NULL;
  BaseType_t ok = xTaskCreatePinnedToCore(
      sender_task, "dump_tx", 4096, p, 2, &th, target_core);
  if (ok != pdPASS) {
    cleanup(p);
    return false;
  }
  p->task_handle = th;
  p->active = true;
  return true;
}

uint8_t *dump_pipe_esp_acquire(dump_pipe_esp_t *p) {
  if (!p || !p->active || p->failed) return NULL;
  xSemaphoreTake((SemaphoreHandle_t)p->sem_empty[p->prod_idx], portMAX_DELAY);
  if (p->failed) return NULL;
  return p->slots[p->prod_idx];
}

bool dump_pipe_esp_submit(dump_pipe_esp_t *p, size_t len) {
  if (!p || !p->active || p->failed || len == 0 || len > p->slot_cap) return false;
  uint8_t idx = p->prod_idx;
  p->slot_len[idx] = len;
  xSemaphoreGive((SemaphoreHandle_t)p->sem_full[idx]);
  p->prod_idx = (uint8_t)(idx ^ 1u);
  return !p->failed;
}

bool dump_pipe_esp_finish(dump_pipe_esp_t *p) {
  if (!p || !p->active) return false;
  if (!p->failed) {
    xSemaphoreTake((SemaphoreHandle_t)p->sem_empty[p->prod_idx], portMAX_DELAY);
    if (!p->failed) {
      p->slot_len[p->prod_idx] = 0;  // EOF sentinel
      xSemaphoreGive((SemaphoreHandle_t)p->sem_full[p->prod_idx]);
    }
  }
  // Never free slot buffers until sender_task signals completion.
  xSemaphoreTake((SemaphoreHandle_t)p->sem_done, portMAX_DELAY);
  bool ok = !p->failed;
  cleanup(p);
  return ok;
}
