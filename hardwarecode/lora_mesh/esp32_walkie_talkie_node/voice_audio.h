/*
 * =================================================================================
 * FLAPMAIN ESP32 WALKIE-TALKIE VOICE AUDIO & CODEC (voice_audio.h)
 *   - INMP441 I2S MEMS Microphone (I2S_NUM_0 RX, 32-bit stereo -> 8 kHz mono)
 *   - MAX98357A I2S Class-D Amplifier (I2S_NUM_1 TX, 16-bit stereo 16 kHz)
 *   - 4-bit IMA-ADPCM codec with per-packet predictor/step state (loss-resilient)
 * =================================================================================
 */

#ifndef VOICE_AUDIO_H
#define VOICE_AUDIO_H

#include <Arduino.h>
#include <driver/i2s.h>
#include <math.h>
#include "config.h"

#ifndef VOICE_ENABLED
  #define VOICE_ENABLED 0
#endif

#ifndef VOICE_SAMPLE_RATE
  #define VOICE_SAMPLE_RATE 8000
#endif
#ifndef VOICE_MAX_SECONDS
  #define VOICE_MAX_SECONDS 5
#endif
#ifndef VOICE_SPEAKER_VOL_PCT
  #define VOICE_SPEAKER_VOL_PCT 70
#endif
#ifndef VOICE_MIC_GAIN
  #define VOICE_MIC_GAIN 6
#endif

#define VOICE_CHUNK_BYTES   192  // 192 bytes ADPCM = 384 samples = 48 ms @ 8 kHz
#define VOICE_CHUNK_SAMPLES (VOICE_CHUNK_BYTES * 2)
#define VOICE_MAX_CHUNKS    (((VOICE_SAMPLE_RATE * VOICE_MAX_SECONDS) / 2 + VOICE_CHUNK_BYTES - 1) / VOICE_CHUNK_BYTES)
#define VOICE_MAX_BYTES     (VOICE_MAX_CHUNKS * VOICE_CHUNK_BYTES)

// ---- LoRa Voice Packet Formats ----
// Sent on mesh mode (SF10 / 125 kHz) to announce an incoming voice burst.
// 16 bytes: distinct from 58-byte LoRaMeshPacket so gateways/Nanos ignore it cleanly.
struct __attribute__((packed)) VoiceInitPacket {
  char     magic[4];    // {'F', 'V', 'I', 1}
  uint8_t  originNode;
  uint8_t  targetNode;  // 0 = broadcast, 1..255 = direct
  uint16_t sessionId;
  uint16_t totalChunks;
  uint16_t sampleRate;  // 8000
  uint16_t bwKhz;       // 500
  uint8_t  sf;          // 7
  uint8_t  cr;          // 5
};
static_assert(sizeof(VoiceInitPacket) == 16, "VoiceInitPacket size mismatch");

// Sent on fast voice mode (SF7 / 500 kHz). Carries per-chunk ADPCM state so
// any dropped packet does not corrupt subsequent chunks.
struct __attribute__((packed)) VoiceDataPacket {
  char     magic[4];    // {'F', 'V', 'D', 1}
  uint8_t  originNode;
  uint8_t  targetNode;
  uint16_t sessionId;
  uint16_t chunkIdx;
  uint8_t  payloadLen;
  int16_t  adpcmPredictor;
  uint8_t  adpcmStepIndex;
  uint8_t  reserved;
  uint8_t  data[VOICE_CHUNK_BYTES];
};
static_assert(sizeof(VoiceDataPacket) == 15 + VOICE_CHUNK_BYTES, "VoiceDataPacket size mismatch");

// Sent at the end of a voice burst so receivers exit fast mode immediately.
struct __attribute__((packed)) VoiceEndPacket {
  char     magic[4];    // {'F', 'V', 'E', 1}
  uint8_t  originNode;
  uint8_t  targetNode;
  uint16_t sessionId;
};
static_assert(sizeof(VoiceEndPacket) == 8, "VoiceEndPacket size mismatch");

#if VOICE_ENABLED

// ---- 4-bit IMA-ADPCM Codec ----
struct ImaAdpcmState {
  int16_t valprev;
  uint8_t index;
};

static const int8_t IMA_INDEX_TABLE[16] = {
  -1, -1, -1, -1, 2, 4, 6, 8,
  -1, -1, -1, -1, 2, 4, 6, 8
};

static const int16_t IMA_STEP_TABLE[89] = {
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
  19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
};

inline uint8_t imaAdpcmEncodeSample(int16_t sample, ImaAdpcmState &st) {
  int32_t valpred = st.valprev;
  int8_t  index   = (int8_t)constrain((int)st.index, 0, 88);
  int32_t step    = IMA_STEP_TABLE[index];

  int32_t diff = (int32_t)sample - valpred;
  uint8_t delta = 0;
  if (diff < 0) {
    delta = 8;
    diff = -diff;
  }

  int32_t vpdiff = step >> 3;
  if (diff >= step) { delta |= 4; diff -= step; vpdiff += step; }
  step >>= 1;
  if (diff >= step) { delta |= 2; diff -= step; vpdiff += step; }
  step >>= 1;
  if (diff >= step) { delta |= 1; vpdiff += step; }

  if (delta & 8) valpred -= vpdiff;
  else           valpred += vpdiff;

  if (valpred > 32767)       valpred = 32767;
  else if (valpred < -32768) valpred = -32768;

  index += IMA_INDEX_TABLE[delta];
  if (index < 0)  index = 0;
  if (index > 88) index = 88;

  st.valprev = (int16_t)valpred;
  st.index   = (uint8_t)index;
  return delta & 0x0F;
}

inline int16_t imaAdpcmDecodeNibble(uint8_t nibble, ImaAdpcmState &st) {
  uint8_t delta   = nibble & 0x0F;
  int32_t valpred = st.valprev;
  int8_t  index   = (int8_t)constrain((int)st.index, 0, 88);
  int32_t step    = IMA_STEP_TABLE[index];

  int32_t vpdiff = step >> 3;
  if (delta & 4) vpdiff += step;
  if (delta & 2) vpdiff += step >> 1;
  if (delta & 1) vpdiff += step >> 2;

  if (delta & 8) valpred -= vpdiff;
  else           valpred += vpdiff;

  if (valpred > 32767)       valpred = 32767;
  else if (valpred < -32768) valpred = -32768;

  index += IMA_INDEX_TABLE[delta];
  if (index < 0)  index = 0;
  if (index > 88) index = 88;

  st.valprev = (int16_t)valpred;
  st.index   = (uint8_t)index;
  return st.valprev;
}

// ---- Stored / Active Voice Clip ----
struct VoiceChunkMeta {
  int16_t predictor;
  uint8_t stepIndex;
  uint8_t len;
  uint8_t received;
};

struct VoiceClip {
  uint8_t  originNode = 0;
  uint8_t  targetNode = 0;
  uint16_t sessionId  = 0;
  uint16_t totalChunks = 0;
  uint16_t receivedChunks = 0;
  uint16_t sampleRate = VOICE_SAMPLE_RATE;
  int16_t  rssi = 0;
  bool     valid = false;
  VoiceChunkMeta meta[VOICE_MAX_CHUNKS];
  uint8_t  data[VOICE_MAX_BYTES];

  void clear() {
    originNode = 0;
    targetNode = 0;
    sessionId = 0;
    totalChunks = 0;
    receivedChunks = 0;
    sampleRate = VOICE_SAMPLE_RATE;
    rssi = 0;
    valid = false;
    memset(meta, 0, sizeof(meta));
  }

  uint32_t totalBytes() const {
    uint32_t b = 0;
    for (uint16_t i = 0; i < totalChunks && i < VOICE_MAX_CHUNKS; i++) {
      b += meta[i].received ? meta[i].len : VOICE_CHUNK_BYTES;
    }
    return b;
  }

  uint32_t durationMs() const {
    if (!sampleRate || !totalChunks) return 0;
    uint32_t samples = totalBytes() * 2UL;
    return (samples * 1000UL) / sampleRate;
  }
};

// ---- I2S Audio Hardware Controller ----
class VoiceAudio {
  bool micReady = false;
  bool spkReady = false;
  uint8_t micSlot = 0; // 0 = left slot, 1 = right slot (auto-detected)
  uint8_t volumePct = VOICE_SPEAKER_VOL_PCT;
  uint8_t micGain = VOICE_MIC_GAIN;

  // DC-blocking high-pass filter state
  int32_t dcPrevX = 0;
  int32_t dcPrevY = 0;

  static constexpr i2s_port_t MIC_PORT = I2S_NUM_0;
  static constexpr i2s_port_t SPK_PORT = I2S_NUM_1;
  static constexpr uint32_t   HW_RATE  = VOICE_SAMPLE_RATE * 2; // 16 kHz I2S clock

  int16_t scaleSample(int32_t s) const {
    int32_t v = (s * (int32_t)volumePct) / 100;
    if (v > 32767)  v = 32767;
    if (v < -32767) v = -32767;
    return (int16_t)v;
  }

  void writeSilence(size_t frames16k) {
    if (!spkReady) return;
    int16_t zeros[128] = {0}; // 64 stereo frames
    while (frames16k > 0) {
      size_t n = frames16k > 64 ? 64 : frames16k;
      size_t written = 0;
      i2s_write(SPK_PORT, zeros, n * 2 * sizeof(int16_t), &written, portMAX_DELAY);
      frames16k -= n;
    }
  }

public:
  bool isMicReady() const { return micReady; }
  bool isSpkReady() const { return spkReady; }
  uint8_t getVolume() const { return volumePct; }
  uint8_t getMicGain() const { return micGain; }

  void setVolume(uint8_t pct) { volumePct = (uint8_t)constrain((int)pct, 0, 100); }
  void setMicGain(uint8_t g)  { micGain = (uint8_t)constrain((int)g, 1, 16); }

  bool begin() {
    // 1. INMP441 Microphone on I2S_NUM_0 (32-bit stereo RX @ 16 kHz)
    i2s_config_t micCfg = {};
    micCfg.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_RX);
    micCfg.sample_rate = HW_RATE;
    micCfg.bits_per_sample = I2S_BITS_PER_SAMPLE_32BIT;
    micCfg.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT;
    micCfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
    micCfg.intr_alloc_flags = 0;
    micCfg.dma_buf_count = 6;
    micCfg.dma_buf_len = 256;
    micCfg.use_apll = false;
    micCfg.tx_desc_auto_clear = false;
    micCfg.fixed_mclk = 0;

    i2s_pin_config_t micPins = {};
    micPins.mck_io_num = I2S_PIN_NO_CHANGE;
    micPins.bck_io_num = MIC_I2S_SCK_PIN;
    micPins.ws_io_num = MIC_I2S_WS_PIN;
    micPins.data_out_num = I2S_PIN_NO_CHANGE;
    micPins.data_in_num = MIC_I2S_SD_PIN;

    if (i2s_driver_install(MIC_PORT, &micCfg, 0, nullptr) == ESP_OK &&
        i2s_set_pin(MIC_PORT, &micPins) == ESP_OK) {
      micReady = true;
    }

    // 2. MAX98357A Speaker Amp on I2S_NUM_1 (16-bit stereo TX @ 16 kHz)
    i2s_config_t spkCfg = {};
    spkCfg.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX);
    spkCfg.sample_rate = HW_RATE;
    spkCfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
    spkCfg.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT;
    spkCfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
    spkCfg.intr_alloc_flags = 0;
    spkCfg.dma_buf_count = 6;
    spkCfg.dma_buf_len = 256;
    spkCfg.use_apll = false;
    spkCfg.tx_desc_auto_clear = true;
    spkCfg.fixed_mclk = 0;

    i2s_pin_config_t spkPins = {};
    spkPins.mck_io_num = I2S_PIN_NO_CHANGE;
    spkPins.bck_io_num = SPK_I2S_BCLK_PIN;
    spkPins.ws_io_num = SPK_I2S_LRC_PIN;
    spkPins.data_out_num = SPK_I2S_DIN_PIN;
    spkPins.data_in_num = I2S_PIN_NO_CHANGE;

    if (i2s_driver_install(SPK_PORT, &spkCfg, 0, nullptr) == ESP_OK &&
        i2s_set_pin(SPK_PORT, &spkPins) == ESP_OK) {
      i2s_zero_dma_buffer(SPK_PORT);
      spkReady = true;
    }

    return micReady && spkReady;
  }

  // Discards stale DMA bytes and picks whichever stereo slot carries the INMP441 signal.
  void prepareMicCapture() {
    if (!micReady) return;
    dcPrevX = 0;
    dcPrevY = 0;

    int32_t raw[128 * 2]; // 128 stereo frames = 8 ms @ 16 kHz
    // Drain ~64 ms of old buffered audio
    for (uint8_t k = 0; k < 8; k++) {
      size_t bytesRead = 0;
      i2s_read(MIC_PORT, raw, sizeof(raw), &bytesRead, 50 / portTICK_PERIOD_MS);
    }

    // Measure peak-to-peak AC swing on slot 0 vs slot 1 over 16 ms to defeat ESP32 IDF L/R swap
    int32_t min0 = INT32_MAX, max0 = INT32_MIN;
    int32_t min1 = INT32_MAX, max1 = INT32_MIN;
    for (uint8_t k = 0; k < 2; k++) {
      size_t bytesRead = 0;
      if (i2s_read(MIC_PORT, raw, sizeof(raw), &bytesRead, 50 / portTICK_PERIOD_MS) == ESP_OK) {
        size_t frames = bytesRead / (2 * sizeof(int32_t));
        for (size_t i = 0; i < frames; i++) {
          int32_t s0 = raw[i * 2] >> 14;
          int32_t s1 = raw[i * 2 + 1] >> 14;
          if (s0 < min0) min0 = s0;
          if (s0 > max0) max0 = s0;
          if (s1 < min1) min1 = s1;
          if (s1 > max1) max1 = s1;
        }
      }
    }
    int64_t span0 = (max0 > min0) ? (int64_t)max0 - min0 : 0;
    int64_t span1 = (max1 > min1) ? (int64_t)max1 - min1 : 0;
    if (span0 > 0 || span1 > 0) {
      micSlot = (span1 > span0) ? 1 : 0;
    }
  }

  // Reads `count8k` 8-kHz mono samples (2:1 box-filtered from 16 kHz I2S) and returns VU 0..100.
  size_t readMic8k(int16_t *out8k, size_t count8k, uint8_t &vuPct) {
    if (!micReady || !out8k || !count8k) { vuPct = 0; return 0; }

    static constexpr size_t BLOCK_8K = 64; // 64 @ 8kHz = 128 @ 16kHz stereo frames = 1024 bytes
    int32_t raw[BLOCK_8K * 2 * 2];
    size_t produced = 0;
    int32_t peak = 0;

    while (produced < count8k) {
      size_t want8k = count8k - produced;
      if (want8k > BLOCK_8K) want8k = BLOCK_8K;
      size_t wantBytes = want8k * 2 * 2 * sizeof(int32_t);
      size_t bytesRead = 0;
      if (i2s_read(MIC_PORT, raw, wantBytes, &bytesRead, 100 / portTICK_PERIOD_MS) != ESP_OK || bytesRead == 0) {
        break;
      }
      size_t frames16k = bytesRead / (2 * sizeof(int32_t));
      size_t pairs = frames16k / 2;
      for (size_t i = 0; i < pairs; i++) {
        int32_t a = raw[(i * 2) * 2 + micSlot] >> 14;
        int32_t b = raw[(i * 2 + 1) * 2 + micSlot] >> 14;
        int32_t x = (a + b) >> 1;

        // 1st-order DC blocker: y[n] = x[n] - x[n-1] + 0.988 * y[n-1]
        int32_t y = x - dcPrevX + ((dcPrevY * 253) >> 8);
        dcPrevX = x;
        dcPrevY = y;

        int32_t g = (y * (int32_t)micGain) >> 2;
        if (g > 32767)  g = 32767;
        if (g < -32767) g = -32767;

        int16_t s = (int16_t)g;
        out8k[produced++] = s;
        int32_t absS = s < 0 ? -s : s;
        if (absS > peak) peak = absS;
      }
    }

    uint32_t vu = (uint32_t)((peak * 100L) / 18000L);
    vuPct = (uint8_t)(vu > 100 ? 100 : vu);
    return produced;
  }

  // Plays a clean sine tone through the MAX98357A speaker.
  void playTone(uint16_t freqHz, uint16_t durationMs) {
    if (!spkReady || volumePct == 0 || freqHz == 0 || durationMs == 0) return;
    uint32_t totalFrames = (HW_RATE * (uint32_t)durationMs) / 1000UL;
    uint32_t fadeFrames = HW_RATE / 200; // 5 ms ramp
    int16_t stereo[128]; // 64 stereo frames

    float phase = 0.0f;
    float step = (2.0f * 3.14159265f * (float)freqHz) / (float)HW_RATE;
    uint32_t idx = 0;

    while (idx < totalFrames) {
      size_t n = totalFrames - idx;
      if (n > 64) n = 64;
      for (size_t i = 0; i < n; i++) {
        float env = 1.0f;
        uint32_t pos = idx + i;
        if (pos < fadeFrames) env = (float)pos / (float)fadeFrames;
        else if (totalFrames - pos < fadeFrames) env = (float)(totalFrames - pos) / (float)fadeFrames;

        int16_t s = scaleSample((int32_t)(sinf(phase) * 11000.0f * env));
        stereo[i * 2] = s;
        stereo[i * 2 + 1] = s;
        phase += step;
        if (phase >= 6.2831853f) phase -= 6.2831853f;
      }
      size_t written = 0;
      i2s_write(SPK_PORT, stereo, n * 2 * sizeof(int16_t), &written, portMAX_DELAY);
      idx += n;
    }
    writeSilence(160); // 10 ms tail silence
    i2s_zero_dma_buffer(SPK_PORT);
  }

  // Decodes an ADPCM VoiceClip and plays it via 2x linear interpolation (16 kHz) on MAX98357A.
  void playClip(const VoiceClip &clip) {
    if (!spkReady || !clip.valid || clip.totalChunks == 0) return;

    static constexpr size_t SUB_SAMPLES = 64; // 32 ADPCM bytes -> 64 @ 8kHz -> 128 stereo frames (512B stack)
    int16_t pcm8k[SUB_SAMPLES];
    int16_t stereo16k[SUB_SAMPLES * 2 * 2];
    int16_t prev8k = 0;
    uint32_t sampleIdx = 0;
    uint32_t totalExpectedSamples = clip.totalBytes() * 2UL;

    for (uint16_t c = 0; c < clip.totalChunks && c < VOICE_MAX_CHUNKS; c++) {
      const VoiceChunkMeta &m = clip.meta[c];
      bool validChunk = (m.received && m.len > 0);
      ImaAdpcmState st = { m.predictor, m.stepIndex };
      const uint8_t *src = &clip.data[c * VOICE_CHUNK_BYTES];
      uint8_t totalBytes = validChunk ? (m.len <= VOICE_CHUNK_BYTES ? m.len : VOICE_CHUNK_BYTES) : VOICE_CHUNK_BYTES;
      int32_t plcTail = prev8k;

      for (uint8_t byteOff = 0; byteOff < totalBytes; byteOff += (SUB_SAMPLES / 2)) {
        size_t nBytes = totalBytes - byteOff;
        if (nBytes > (SUB_SAMPLES / 2)) nBytes = (SUB_SAMPLES / 2);
        size_t nSamples = nBytes * 2;

        if (validChunk) {
          for (size_t i = 0; i < nBytes; i++) {
            uint8_t b = src[byteOff + i];
            pcm8k[i * 2]     = imaAdpcmDecodeNibble(b & 0x0F, st);
            pcm8k[i * 2 + 1] = imaAdpcmDecodeNibble((b >> 4) & 0x0F, st);
          }
        } else {
          // Packet loss concealment: smoothly decay to 0 so missing chunks don't click
          for (size_t i = 0; i < nSamples; i++) {
            plcTail = (plcTail * 220) >> 8;
            pcm8k[i] = (int16_t)plcTail;
          }
        }

        // 2x linear interpolation (8 kHz -> 16 kHz) + fade-in/out + volume scaling
        for (size_t i = 0; i < nSamples; i++) {
          int32_t cur = pcm8k[i];
          int32_t mid = (prev8k + cur) >> 1;

          // Soft 5 ms fade-in at start and 10 ms fade-out at end
          int32_t envNum = 256;
          if (sampleIdx < 40) {
            envNum = (int32_t)((sampleIdx * 256UL) / 40UL);
          } else if (totalExpectedSamples > 80 && sampleIdx > totalExpectedSamples - 80) {
            uint32_t rem = totalExpectedSamples - sampleIdx;
            envNum = (int32_t)((rem * 256UL) / 80UL);
          }

          int16_t sMid = scaleSample((mid * envNum) >> 8);
          int16_t sCur = scaleSample((cur * envNum) >> 8);
          size_t o = i * 4;
          stereo16k[o + 0] = sMid;
          stereo16k[o + 1] = sMid;
          stereo16k[o + 2] = sCur;
          stereo16k[o + 3] = sCur;

          prev8k = (int16_t)cur;
          sampleIdx++;
        }

        size_t bytesToWrite = nSamples * 2 * 2 * sizeof(int16_t);
        size_t written = 0;
        i2s_write(SPK_PORT, stereo16k, bytesToWrite, &written, portMAX_DELAY);
      }
    }

    writeSilence(320); // 20 ms silence tail before zeroing DMA
    i2s_zero_dma_buffer(SPK_PORT);
  }
};

#endif // VOICE_ENABLED
#endif // VOICE_AUDIO_H
