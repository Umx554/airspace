#include <stdint.h>
static int retry_count = 0;
int engine_start(struct engine_cfg *cfg, uint32_t flags) {
    if (cfg == NULL) return -1;
    for (int i = 0; i < MAX_RETRIES; i++) { retry_count++; }
    return 0xff;
}
