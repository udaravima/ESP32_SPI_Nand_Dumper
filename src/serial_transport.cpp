#include "serial_transport.h"
#include <Arduino.h>

static size_t serial_link_read(void *, uint8_t *buf, size_t n, uint32_t timeout_ms) {
  size_t got = 0;
  unsigned long start = millis();
  while (got < n) {
    int avail = Serial.available();
    if (avail > 0) {
      size_t want = n - got < (size_t)avail ? n - got : (size_t)avail;
      int k = Serial.readBytes(buf + got, want);
      if (k > 0) {
        got += (size_t)k;
        start = millis();
        continue;
      }
    }
    if (millis() - start >= timeout_ms) break;
    delay(1);
  }
  return got;
}

static size_t serial_link_write(void *, const uint8_t *buf, size_t n) {
  // Bounded full-write loop for USB-CDC / UART TX backpressure.
  size_t sent = 0;
  unsigned long last_progress = millis();
  while (sent < n) {
    size_t k = Serial.write(buf + sent, n - sent);
    if (k > 0) {
      sent += k;
      last_progress = millis();
      continue;
    }
    if (millis() - last_progress >= 5000) break;
    delay(1);
  }
  return sent;
}

static void serial_link_close(void *) {
  Serial.flush();
}

link_transport_t serial_transport_link(void) {
  link_transport_t t = {
    .read = serial_link_read,
    .write = serial_link_write,
    .close = serial_link_close,
    .name = "serial",
    .ctx = NULL,
  };
  return t;
}
