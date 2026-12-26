#ifndef CLOCK_CAL_H
#define CLOCK_CAL_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Pure (hardware-free) SPI clock calibration ladder.
//
// Reads a sample page twice at the lowest (reference) clock to establish a
// stable baseline, then steps up through `clocks[]` reading twice at each
// speed and checking both reads match the baseline byte-for-byte. Stops at the
// first failing step and reports the fastest clean clock.

#define CLOCK_CAL_MAX_STEPS 8

typedef bool (*clock_cal_read_fn)(void *ctx, int clock_hz, uint8_t *buf, size_t len);

typedef struct {
  int     best_hz;
  uint8_t passed_mask;    // bit i = clocks[i] passed both comparison reads
  uint8_t steps_tested;   // number of steps attempted (including failing step)
  bool    ref_stable;     // false if clocks[0] failed to read consistently
} clock_cal_result_t;

// Returns true if the reference clock was stable (best_hz is usable), false
// if even the lowest clock was unstable or arguments were invalid.
bool clock_cal_run(clock_cal_read_fn rd, void *ctx,
                   const int *clocks, uint8_t n_clocks,
                   uint8_t *ref_buf, uint8_t *a_buf, uint8_t *b_buf,
                   size_t len, clock_cal_result_t *out);

#endif // CLOCK_CAL_H
