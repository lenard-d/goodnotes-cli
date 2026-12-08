#include <compression.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
int main(void) {
  uint32_t frame_len, plain_len;
  while (fread(&frame_len, sizeof(frame_len), 1, stdin) == 1) {
    if (fread(&plain_len, sizeof(plain_len), 1, stdin) != 1 ||
        frame_len > 16 * 1024 * 1024 || plain_len > 16 * 1024 * 1024) return 2;
    uint8_t *frame = malloc(frame_len), *plain = malloc(plain_len + 1);
    if (!frame || !plain || fread(frame, 1, frame_len, stdin) != frame_len) return 2;
    uint32_t size = (uint32_t)compression_decode_buffer(
      plain, plain_len + 1, frame, frame_len, NULL, COMPRESSION_LZ4
    );
    if (fwrite(&size, sizeof(size), 1, stdout) != 1 ||
        fwrite(plain, 1, size, stdout) != size) return 1;
    free(frame);
    free(plain);
  }
}
