#ifndef LINK_TRANSPORT_H
#define LINK_TRANSPORT_H
#include <stddef.h>
#include <stdint.h>

// Transport-agnostic byte stream interface shared by WiFi TCP and USB/Serial
// binary mode (NBIN / SERP). Structurally compatible with nand_link_t via
// {t->read, t->write, t->ctx}.
typedef struct {
  size_t (*read)(void *ctx, uint8_t *buf, size_t n, uint32_t timeout_ms);
  size_t (*write)(void *ctx, const uint8_t *buf, size_t n);
  void   (*close)(void *ctx);
  const char *name;
  void *ctx;
} link_transport_t;

#endif // LINK_TRANSPORT_H
