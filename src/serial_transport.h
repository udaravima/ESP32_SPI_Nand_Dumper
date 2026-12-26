#ifndef SERIAL_TRANSPORT_H
#define SERIAL_TRANSPORT_H
#include "link_transport.h"

// Binary transport over Arduino `Serial` (UART0 on ESP32-classic, native
// USB-CDC/HWCDC on ESP32-S3). While active, callers must suppress ASCII log
// output so diagnostics never corrupt binary frames on the wire.
link_transport_t serial_transport_link(void);

#endif // SERIAL_TRANSPORT_H
