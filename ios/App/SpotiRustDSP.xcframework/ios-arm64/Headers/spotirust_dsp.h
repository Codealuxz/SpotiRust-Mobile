#ifndef SPOTIRUST_DSP_H
#define SPOTIRUST_DSP_H

#include <stdint.h>

#define SR_MAX_BANDS 12

typedef struct SrDsp SrDsp;

typedef struct {
    float bass_db;
    float reverb;
    float reverb_size;
    float echo;
    float echo_time;
    float pan8d;
    float pan8d_period;
    float lowpass;
    float punch;
    float karaoke;
    float lofi;
    float width;
    float vinyl;
    float vinyl_speed;
    float normalize;
    float mono;
    float balance;
    float enhance;
    uint32_t band_count;
    float band_frequency[SR_MAX_BANDS];
    float band_gain_db[SR_MAX_BANDS];
} SrParams;

SrDsp *sr_dsp_new(float sample_rate);
void sr_dsp_free(SrDsp *dsp);
void sr_dsp_set(SrDsp *dsp, const SrParams *params);
void sr_dsp_process(SrDsp *dsp, float *left, float *right, uint32_t frames);

void sr_dsp_spin(SrDsp *dsp, uint32_t action, float seconds);

typedef struct SrDeck SrDeck;

SrDeck *sr_deck_new(float sample_rate);
void sr_deck_free(SrDeck *deck);
void sr_deck_cross(SrDeck *deck, uint32_t leaving, uint32_t kind, float seconds, float beat_seconds);
void sr_deck_clear(SrDeck *deck);
void sr_deck_process(SrDeck *deck, float *left, float *right, uint32_t frames);
float sr_tempo(const float *samples, uint32_t count, float sample_rate);

char *sr_plugins_load(const char *id, const uint8_t *bytes, uint32_t length);
void sr_plugins_activate(const char *ids);
void sr_plugins_unload(const char *id);
void sr_plugins_set(const char *id, uint32_t index, float value);
void sr_plugins_clear(const char *id);
uint32_t sr_plugins_outputs(const char *id, float *into, uint32_t capacity);
char *sr_plugins_failures(void);
void sr_string_free(char *text);

#endif
