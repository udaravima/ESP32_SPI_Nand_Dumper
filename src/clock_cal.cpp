#include "clock_cal.h"
#include <string.h>

bool clock_cal_run(clock_cal_read_fn rd, void *ctx,
                   const int *clocks, uint8_t n_clocks,
                   uint8_t *ref_buf, uint8_t *a_buf, uint8_t *b_buf,
                   size_t len, clock_cal_result_t *out) {
  if (!out) return false;
  memset(out, 0, sizeof(*out));
  if (!rd || !clocks || n_clocks == 0 || n_clocks > CLOCK_CAL_MAX_STEPS ||
      !ref_buf || !a_buf || !b_buf || len == 0) {
    return false;
  }

  out->best_hz = clocks[0];
  out->steps_tested = 1;
  if (!rd(ctx, clocks[0], ref_buf, len) || !rd(ctx, clocks[0], a_buf, len) ||
      memcmp(ref_buf, a_buf, len) != 0) {
    out->ref_stable = false;
    return false;
  }

  out->ref_stable = true;
  out->passed_mask = 0x01;
  for (uint8_t i = 1; i < n_clocks; i++) {
    out->steps_tested++;
    bool ok = rd(ctx, clocks[i], a_buf, len) &&
              rd(ctx, clocks[i], b_buf, len) &&
              memcmp(ref_buf, a_buf, len) == 0 &&
              memcmp(ref_buf, b_buf, len) == 0;
    if (!ok) break;
    out->passed_mask |= (uint8_t)(1u << i);
    out->best_hz = clocks[i];
  }
  return true;
}
