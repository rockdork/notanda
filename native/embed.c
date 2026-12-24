// Speaker-embedding helper for the diarization pipeline.
// Reads "<startSec> <endSec>" lines from stdin, slices those ranges out of the
// given 16 kHz mono PCM16 WAV, and prints one JSON vector per line (or "null"
// when the slice is too short for an embedding).
//
// Usage: notanda-embed <campplus.onnx> <wav>
// Needs DYLD_LIBRARY_PATH to point at the sherpa-onnx runtime lib directory.

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "sherpa-onnx/c-api/c-api.h"

static int16_t *g_pcm = NULL;
static long g_frames = 0;

static uint32_t rd32(const unsigned char *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
static uint16_t rd16(const unsigned char *p) { return (uint16_t)p[0] | ((uint16_t)p[1] << 8); }

static int load_wav(const char *path) {
  FILE *f = fopen(path, "rb");
  if (!f) {
    fprintf(stderr, "cannot open %s\n", path);
    return -1;
  }
  fseek(f, 0, SEEK_END);
  long size = ftell(f);
  fseek(f, 0, SEEK_SET);
  unsigned char *buf = (unsigned char *)malloc((size_t)size);
  if (!buf) {
    fclose(f);
    return -1;
  }
  if (fread(buf, 1, (size_t)size, f) != (size_t)size) {
    fclose(f);
    free(buf);
    return -1;
  }
  fclose(f);
  if (size < 12 || memcmp(buf, "RIFF", 4) != 0 || memcmp(buf + 8, "WAVE", 4) != 0) {
    fprintf(stderr, "not a WAV file: %s\n", path);
    free(buf);
    return -1;
  }
  long pos = 12;
  long dataOff = -1;
  long dataLen = 0;
  int channels = 0;
  int bits = 0;
  int rate = 0;
  while (pos + 8 <= size) {
    uint32_t len = rd32(buf + pos + 4);
    if (memcmp(buf + pos, "fmt ", 4) == 0 && pos + 24 <= size) {
      channels = rd16(buf + pos + 10);
      rate = (int)rd32(buf + pos + 12);
      bits = rd16(buf + pos + 22);
    } else if (memcmp(buf + pos, "data", 4) == 0) {
      dataOff = pos + 8;
      dataLen = (long)len;
      if (dataOff + dataLen > size) dataLen = size - dataOff;
      break;
    }
    pos += 8 + (long)len + (long)(len & 1);
  }
  if (dataOff < 0 || channels != 1 || rate != 16000 || bits != 16) {
    fprintf(stderr, "need 16 kHz mono PCM16 WAV (got %d ch, %d Hz, %d bit)\n", channels, rate, bits);
    free(buf);
    return -1;
  }
  g_frames = dataLen / 2;
  g_pcm = (int16_t *)malloc(sizeof(int16_t) * (size_t)g_frames);
  if (!g_pcm) {
    free(buf);
    return -1;
  }
  memcpy(g_pcm, buf + dataOff, sizeof(int16_t) * (size_t)g_frames);
  free(buf);
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: notanda-embed <model.onnx> <wav>\n");
    return 2;
  }
  if (load_wav(argv[2]) != 0) return 3;

  SherpaOnnxSpeakerEmbeddingExtractorConfig cfg;
  memset(&cfg, 0, sizeof(cfg));
  cfg.model = argv[1];
  cfg.num_threads = 4;
  cfg.debug = 0;
  cfg.provider = "cpu";
  const SherpaOnnxSpeakerEmbeddingExtractor *ex = SherpaOnnxCreateSpeakerEmbeddingExtractor(&cfg);
  if (!ex) {
    fprintf(stderr, "cannot load speaker embedding model: %s\n", argv[1]);
    return 4;
  }
  const int dim = SherpaOnnxSpeakerEmbeddingExtractorDim(ex);
  float *slice = NULL;
  long sliceCap = 0;

  char line[256];
  while (fgets(line, sizeof(line), stdin)) {
    double start = 0, end = 0;
    if (sscanf(line, "%lf %lf", &start, &end) != 2) continue;
    long a = (long)(start * 16000.0);
    long b = (long)(end * 16000.0);
    if (a < 0) a = 0;
    if (b > g_frames) b = g_frames;
    if (b - a < 1600) {  // under 0.1 s: nothing useful for a voiceprint
      printf("null\n");
      continue;
    }
    if (b - a > sliceCap) {
      sliceCap = b - a;
      slice = (float *)realloc(slice, sizeof(float) * (size_t)sliceCap);
    }
    for (long i = a; i < b; i++) slice[i - a] = (float)g_pcm[i] / 32768.0f;
    const SherpaOnnxOnlineStream *s = SherpaOnnxSpeakerEmbeddingExtractorCreateStream(ex);
    SherpaOnnxOnlineStreamAcceptWaveform(s, 16000, slice, (int32_t)(b - a));
    if (!SherpaOnnxSpeakerEmbeddingExtractorIsReady(ex, s)) {
      SherpaOnnxDestroyOnlineStream(s);
      printf("null\n");
      continue;
    }
    const float *v = SherpaOnnxSpeakerEmbeddingExtractorComputeEmbedding(ex, s);
    putchar('[');
    for (int i = 0; i < dim; i++) printf("%s%.5f", i ? "," : "", v[i]);
    printf("]\n");
    SherpaOnnxSpeakerEmbeddingExtractorDestroyEmbedding(v);
    SherpaOnnxDestroyOnlineStream(s);
  }
  free(slice);
  free(g_pcm);
  SherpaOnnxDestroySpeakerEmbeddingExtractor(ex);
  return 0;
}