/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 agent-felucca contributors
 *
 * Clean-room freestanding C99 WASM synthesizer host for Felucca-Engines (MIT)
 * plus clean-room MIT FM6, PHYS, and DRUM engines, per-part LFO modulation,
 * and unified stereo Chorus / 2.0s Delay / Schroeder-Moorer Reverb send bus.
 * Zero libc / libm / WASI imports.
 */
#include <stddef.h>
#include <stdint.h>

#define NVOICE 8
#define NPART 4
#define MAX_RENDER_FRAMES 4096u
#define STEAL_FADE_BLOCKS 3u /* 3 * 32 = 96 samples = 2.0 ms at 48 kHz */

#if defined(__wasm__)
#define FL_EXPORT(name) __attribute__((export_name(#name), used, visibility("default")))
#else
#define FL_EXPORT(name)
#endif

#if !defined(__EMSCRIPTEN__)
/* Fast word-unrolled freestanding memset/memcpy (compiled with -fno-builtin).
 * Empty inline asm barriers prevent LLVM LoopIdiomRecognize from lowering
 * memset/memcpy bodies into recursive self-calls while emitting 0 instructions. */
void *memset(void *s, int c, size_t n)
{
    uint8_t *p = (uint8_t *)s;
    uint8_t b = (uint8_t)c;
    uint64_t w = (uint64_t)b * 0x0101010101010101ULL;
    while (n > 0u && ((uintptr_t)p & 7u)) {
        *p++ = b;
        n--;
    }
    {
        uint64_t *pw = (uint64_t *)p;
        while (n >= 32u) {
            __asm__ __volatile__("" : "+r"(pw));
            pw[0] = w;
            pw[1] = w;
            pw[2] = w;
            pw[3] = w;
            pw += 4;
            n -= 32u;
        }
        while (n >= 8u) {
            __asm__ __volatile__("" : "+r"(pw));
            *pw++ = w;
            n -= 8u;
        }
        p = (uint8_t *)pw;
    }
    while (n > 0u) {
        __asm__ __volatile__("" : "+r"(p));
        *p++ = b;
        n--;
    }
    return s;
}

void *memcpy(void *d, const void *s, size_t n)
{
    uint8_t *dst = (uint8_t *)d;
    const uint8_t *src = (const uint8_t *)s;
    if ((((uintptr_t)dst | (uintptr_t)src) & 3u) == 0u) {
        uint32_t *dw = (uint32_t *)dst;
        const uint32_t *sw = (const uint32_t *)src;
        while (n >= 16u) {
            __asm__ __volatile__("" : "+r"(dw));
            dw[0] = sw[0];
            dw[1] = sw[1];
            dw[2] = sw[2];
            dw[3] = sw[3];
            dw += 4;
            sw += 4;
            n -= 16u;
        }
        while (n >= 4u) {
            __asm__ __volatile__("" : "+r"(dw));
            *dw++ = *sw++;
            n -= 4u;
        }
        dst = (uint8_t *)dw;
        src = (const uint8_t *)sw;
    }
    while (n > 0u) {
        __asm__ __volatile__("" : "+r"(dst));
        *dst++ = *src++;
        n--;
    }
    return d;
}
#else
#include <string.h>
#endif

/* Fixed parameter indices shared across WASM ABI and TypeScript host. */
enum {
    P_ATK = 0,
    P_DEC = 1,
    P_SUS = 2,
    P_REL = 3,
    P_FTYPE = 4,
    P_FENV = 5,
    P_MONO = 6,
    P_E0 = 7,
    P_E1 = 8,
    P_E2 = 9,
    P_E3 = 10,
    P_E4 = 11,
    P_E5 = 12,
    P_E6 = 13,
    P_E7 = 14,
    P_COUNT = 15
};

#include "fe_tables_48k.h"
#include "../vendor/felucca-engines/src/felucca_engine.h"

typedef struct track {
    int16_t p[P_COUNT];
    voice_t v[NVOICE];
    uint32_t engine_idx;
    int32_t gain_q15;
    int32_t pan_q15;
    int32_t last_amp[NVOICE];
    uint32_t fade_rem[NVOICE];
    int32_t fade_start[NVOICE];
    uint8_t pending_note[NVOICE];
    uint8_t pending_vel[NVOICE];
    uint8_t has_pending[NVOICE];
} track_t;

static track_t trk[NPART];

/* ------------------------------------ Freestanding Float Math Helpers --- */
static inline float fl_fabsf(float x)
{
    return x < 0.0f ? -x : x;
}

static inline float fl_clampf(float x, float lo, float hi)
{
    return x < lo ? lo : (x > hi ? hi : x);
}

static inline float fl_wrap01(float p)
{
    int32_t ip = (int32_t)p;
    float f = p - (float)ip;
    if (f < 0.0f) {
        f += 1.0f;
    } else if (f >= 1.0f) {
        f -= 1.0f;
    }
    return f;
}

/* Quadrant-folded 9th-degree minimax sine: sin(2 * pi * phase). Zero imports. */
static inline float fl_sin2pi(float phase)
{
    float u = fl_wrap01(phase);
    float z, z2;
    if (u >= 0.5f) {
        u -= 1.0f;
    }
    if (u > 0.25f) {
        u = 0.5f - u;
    } else if (u < -0.25f) {
        u = -0.5f - u;
    }
    z = 4.0f * u; /* [-1, 1] -> sin((pi / 2) * z) */
    z2 = z * z;
    return z * (1.57079633f + z2 * (-0.64596410f + z2 * (0.07969263f + z2 * (-0.00468175f + z2 * 0.00015689f))));
}

static inline float fl_cos2pi(float phase)
{
    return fl_sin2pi(phase + 0.25f);
}

/* 2^x over float32 range via integer exponent construction + 5th-order polynomial. */
static inline float fl_exp2f(float x)
{
    int32_t xi, n;
    float f, p;
    union {
        uint32_t u;
        float f;
    } scale;
    x = fl_clampf(x, -126.0f, 126.0f);
    xi = (int32_t)x;
    n = (x < (float)xi) ? (xi - 1) : xi;
    f = x - (float)n;
    p = 1.0f + f * (0.69314718f + f * (0.24022651f + f * (0.05550411f + f * (0.00961813f + f * 0.00150407f))));
    scale.u = (uint32_t)(n + 127) << 23;
    return p * scale.f;
}

/* C1-continuous Pade [3/2] hyperbolic tangent saturator clamped cleanly at +-1.0f. */
static inline float fl_tanhf(float x)
{
    float ax, x2;
    if (!(x == x)) {
        return 0.0f;
    }
    ax = x < 0.0f ? -x : x;
    if (ax >= 3.0f) {
        return x < 0.0f ? -1.0f : 1.0f;
    }
    x2 = x * x;
    return (x * (27.0f + x2)) / (27.0f + 9.0f * x2);
}

/* Maps Q8 cutoff (0 .. 127<<8) exponentially to 30 Hz .. ~18.5 kHz. */
static inline float fl_cutoff_hz(int32_t cut_q8)
{
    float norm = fl_clampf((float)cut_q8 * (1.0f / 32512.0f), 0.0f, 1.0f);
    return 30.0f * fl_exp2f(norm * 9.268f);
}

static inline uint32_t fl_part_idx(const track_t *t)
{
    return (uint32_t)(t - trk) % NPART;
}

static inline uint32_t fl_voice_idx(const track_t *t, const voice_t *v)
{
    return (uint32_t)(v - t->v) % NVOICE;
}

/* ---------------------------- Extended MIT Engine Per-Part State Union --- */
typedef struct {
    float ph[6];
    float fb0;
    float fb1;
    float mod_env;
    float lp1;
    float lp2;
} fm6_voice_ext_t;

typedef struct {
    fm6_voice_ext_t v[NVOICE];
} fm6_part_t;

#define PHYS_DELAY_LEN 2560u
#define PHYS_SYMP_LEN 1024u
#define PHYS_NMODES 6u
#define PHYS_NSYMP 3u
#define PHYS_SPACE_LEN 1536u

typedef struct {
    float wg[PHYS_DELAY_LEN];
    uint32_t wg_pos;
    uint32_t exc_rem;
    uint32_t exc_total;
    uint32_t rng;
    float lp_state;
    float ap_x1;
    float ap_y1;
    float dc_x1;
    float dc_y1;
    float bow_vel;
    float mode_u[PHYS_NMODES];
    float mode_v[PHYS_NMODES];
    float symp_buf[PHYS_NSYMP][PHYS_SYMP_LEN];
    uint32_t symp_pos[PHYS_NSYMP];
    float symp_lp[PHYS_NSYMP];
    float body_u[2];
    float body_v[2];
} phys_voice_ext_t;

typedef struct {
    phys_voice_ext_t v[NVOICE];
    float space_l[PHYS_SPACE_LEN];
    uint32_t space_pos;
    float space_lp;
} phys_part_t;

typedef struct {
    uint8_t lane;
    int8_t note_semi_off;
    float ph[6];
    float env_amp;
    float env_pitch;
    float env_fast;
    float env_noise;
    uint32_t sample_age;
    uint32_t rng;
    uint32_t lfsr;
    float hold_val;
    float hold_phase;
    float bp_ic1;
    float bp_ic2;
    float hp_x1;
    float hp_y1;
    float lp_state;
} drum_voice_ext_t;

typedef struct {
    drum_voice_ext_t v[NVOICE];
} drum_part_t;

typedef union {
    fm6_part_t fm6;
    phys_part_t phys;
    drum_part_t drum;
} part_ext_t;

static part_ext_t ext_mem[NPART];

#include "../vendor/felucca-engines/src/dsp.c"
#include "../vendor/felucca-engines/src/eng_analog.c"
#include "../vendor/felucca-engines/src/eng_phase.c"
#include "../vendor/felucca-engines/src/eng_lofi.c"
#include "../vendor/felucca-engines/src/eng_trio.c"
#include "../vendor/felucca-engines/src/eng_wheel.c"
#include "../vendor/felucca-engines/src/eng_noise.c"
#include "eng_fm6.c"
#include "eng_phys.c"
#include "eng_drum.c"

typedef struct {
    const char *id;
    const engine_t *e;
} engine_entry_t;

static const engine_entry_t ENGINES[] = {
    {"analog", &ENG_ANALOG},
    {"phase",  &ENG_PHASE},
    {"lofi",   &ENG_LOFI},
    {"trio",   &ENG_TRIO},
    {"wheel",  &ENG_WHEEL},
    {"noise",  &ENG_NOISE},
    {"fm6",    &ENG_FM6},
    {"phys",   &ENG_PHYS},
    {"drum",   &ENG_DRUM},
};
#define NENGINE ((uint32_t)(sizeof(ENGINES) / sizeof(ENGINES[0])))

/* ------------------------------------------- Per-Part LFO & Send State --- */
enum {
    LFO_WAVE_SIN = 0,
    LFO_WAVE_TRI = 1,
    LFO_WAVE_SAW = 2,
    LFO_WAVE_SQR = 3,
    LFO_WAVE_SH  = 4
};

enum {
    LFO_DEST_NONE   = 0,
    LFO_DEST_PITCH  = 1,
    LFO_DEST_CUTOFF = 2,
    LFO_DEST_AMP    = 3,
    LFO_DEST_PAN    = 4,
    LFO_DEST_E0     = 5,
    LFO_DEST_E7     = 12
};

typedef struct {
    uint8_t wave;
    uint8_t dest;
    uint8_t sh_ready;
    int32_t rate_milli_hz;
    int32_t depth_q8;
    float phase;
    float inc_block;
    float sh_val;
    uint32_t rng;
} part_lfo_t;

typedef struct {
    int32_t chorus_q15;
    int32_t delay_q15;
    int32_t reverb_q15;
} part_fx_send_t;

static part_lfo_t part_lfo[NPART];
static part_fx_send_t part_fx[NPART];
static uint8_t fx_active = 0;

/* ------------------------------- Stereo Chorus / Delay / Reverb State --- */
#define FX_CHORUS_CAP 2048u
#define FX_DELAY_MAX  96000u
#define FX_DELAY_CAP  96004u
#define FX_NCOMB      4u
#define FX_NALLPASS   2u
#define FX_COMB_CAP   1536u
#define FX_AP_CAP     640u

static const uint32_t REV_COMB_LEN_L[FX_NCOMB] = {1217u, 1297u, 1399u, 1483u};
static const uint32_t REV_COMB_LEN_R[FX_NCOMB] = {1249u, 1321u, 1427u, 1511u};
static const uint32_t REV_AP_LEN_L[FX_NALLPASS] = {607u, 479u};
static const uint32_t REV_AP_LEN_R[FX_NALLPASS] = {631u, 503u};

typedef struct {
    /* Chorus */
    float cho_l[FX_CHORUS_CAP];
    float cho_r[FX_CHORUS_CAP];
    uint32_t cho_pos;
    float cho_ph1;
    float cho_ph2;
    float cho_hp_xl;
    float cho_hp_yl;
    float cho_hp_xr;
    float cho_hp_yr;

    /* 2.0s Stereo Cross-Feedback Delay */
    float dly_l[FX_DELAY_CAP];
    float dly_r[FX_DELAY_CAP];
    uint32_t dly_pos;
    float dly_lp_l;
    float dly_lp_r;
    float dly_dc_xl;
    float dly_dc_yl;
    float dly_dc_xr;
    float dly_dc_yr;

    /* Stereo Schroeder/Moorer Reverb */
    float comb_l[FX_NCOMB][FX_COMB_CAP];
    float comb_r[FX_NCOMB][FX_COMB_CAP];
    uint32_t comb_pos_l[FX_NCOMB];
    uint32_t comb_pos_r[FX_NCOMB];
    float comb_lp_l[FX_NCOMB];
    float comb_lp_r[FX_NCOMB];

    float ap_l[FX_NALLPASS][FX_AP_CAP];
    float ap_r[FX_NALLPASS][FX_AP_CAP];
    uint32_t ap_pos_l[FX_NALLPASS];
    uint32_t ap_pos_r[FX_NALLPASS];
} fx_state_t;

static fx_state_t fx_st;
static uint32_t fx_delay_samples = 18000u; /* 375 ms default */
static int32_t fx_delay_fb_q15 = 14745;    /* ~45% */
static int32_t fx_rev_size_q15 = 19660;    /* ~60% */
static int32_t fx_rev_damp_q15 = 13107;    /* ~40% */

static uint32_t vage = 0;
static float out_l[MAX_RENDER_FRAMES];
static float out_r[MAX_RENDER_FRAMES];

/* External mix buses (0=dryL, 1=dryR, 2=choL, 3=choR, 4=dlyL, 5=dlyR, 6=revL, 7=revR). */
#define NEXT_BUS 8u
static float ext_mix_buf[NEXT_BUS][MAX_RENDER_FRAMES];

static float fifo_dry_l[CTL];
static float fifo_dry_r[CTL];
static float fifo_cho_l[CTL];
static float fifo_cho_r[CTL];
static float fifo_dly_l[CTL];
static float fifo_dly_r[CTL];
static float fifo_rev_l[CTL];
static float fifo_rev_r[CTL];
static uint32_t fifo_pos = 0;
static uint32_t fifo_avail = 0;

static char engine_meta_buf[98304];
static uint32_t engine_meta_len = 0;
static uint8_t engine_meta_ready = 0;

static char part_meta_buf[16384];
static uint32_t part_meta_len = 0;

/* ----------------------------------------------------- JSON serializer --- */
typedef struct {
    char *buf;
    uint32_t cap;
    uint32_t pos;
} jbuf_t;

static void jb_ch(jbuf_t *b, char c)
{
    if (b->pos + 1u < b->cap) {
        b->buf[b->pos++] = c;
    }
}

static void jb_raw(jbuf_t *b, const char *s)
{
    if (!s) {
        return;
    }
    while (*s) {
        jb_ch(b, *s++);
    }
}

static void jb_str(jbuf_t *b, const char *s)
{
    jb_ch(b, '"');
    if (s) {
        while (*s) {
            unsigned char c = (unsigned char)*s++;
            if (c == '"' || c == '\\') {
                jb_ch(b, '\\');
                jb_ch(b, (char)c);
            } else if (c == '\n') {
                jb_raw(b, "\\n");
            } else if (c == '\r') {
                jb_raw(b, "\\r");
            } else if (c == '\t') {
                jb_raw(b, "\\t");
            } else if (c >= 0x20u) {
                jb_ch(b, (char)c);
            }
        }
    }
    jb_ch(b, '"');
}

static void jb_int(jbuf_t *b, int32_t v)
{
    char tmp[16];
    uint32_t u;
    uint32_t n = 0;
    if (v < 0) {
        jb_ch(b, '-');
        u = (uint32_t)(-(v + 1)) + 1u;
    } else {
        u = (uint32_t)v;
    }
    if (u == 0u) {
        jb_ch(b, '0');
        return;
    }
    while (u > 0u && n < sizeof(tmp)) {
        tmp[n++] = (char)('0' + (u % 10u));
        u /= 10u;
    }
    while (n > 0u) {
        jb_ch(b, tmp[--n]);
    }
}

static const char *fmt_name(uint8_t fmt)
{
    switch (fmt) {
    case F_INT:    return "int";
    case F_PCT:    return "pct";
    case F_BIPCT:  return "bipct";
    case F_TIME:   return "time";
    case F_LFOHZ:  return "lfohz";
    case F_CUTOFF: return "cutoff";
    case F_DB:     return "db";
    case F_SEMI:   return "semi";
    case F_ENUM:   return "enum";
    case F_BPM:    return "bpm";
    case F_NOTE:   return "note";
    case F_ONOFF:  return "onoff";
    case F_OCT:    return "oct";
    case F_STEPS:  return "steps";
    default:       return "int";
    }
}

static void jb_param_desc(jbuf_t *b, uint32_t edit_idx, const param_desc_t *d)
{
    jb_raw(b, "{\"index\":");
    jb_int(b, (int32_t)(P_E0 + edit_idx));
    jb_raw(b, ",\"label\":");
    jb_str(b, d->label ? d->label : "");
    jb_raw(b, ",\"fmt\":");
    jb_str(b, fmt_name(d->fmt));
    jb_raw(b, ",\"min\":");
    jb_int(b, d->min);
    jb_raw(b, ",\"max\":");
    jb_int(b, d->max);
    jb_raw(b, ",\"def\":");
    jb_int(b, d->def);
    if (d->names) {
        jb_raw(b, ",\"names\":[");
        if (d->fmt == F_ENUM) {
            int32_t count = (int32_t)d->max - (int32_t)d->min + 1;
            int32_t i;
            for (i = 0; i < count; i++) {
                if (!d->names[i]) {
                    break;
                }
                if (i > 0) {
                    jb_ch(b, ',');
                }
                jb_str(b, d->names[i]);
            }
        } else {
            uint32_t i;
            for (i = 0; i < 64u && d->names[i]; i++) {
                if (i > 0u) {
                    jb_ch(b, ',');
                }
                jb_str(b, d->names[i]);
            }
        }
        jb_ch(b, ']');
    }
    if (d->unit) {
        jb_raw(b, ",\"unit\":");
        jb_str(b, d->unit);
    }
    jb_ch(b, '}');
}

static void build_engine_meta_json(void)
{
    jbuf_t b;
    uint32_t ei;
    b.buf = engine_meta_buf;
    b.cap = (uint32_t)sizeof(engine_meta_buf);
    b.pos = 0;

    jb_ch(&b, '[');
    for (ei = 0; ei < NENGINE; ei++) {
        const engine_t *e = ENGINES[ei].e;
        uint32_t k, pi;
        if (ei > 0u) {
            jb_ch(&b, ',');
        }
        jb_raw(&b, "{\"id\":");
        jb_str(&b, ENGINES[ei].id);
        jb_raw(&b, ",\"name\":");
        jb_str(&b, e->name);
        jb_raw(&b, ",\"kind\":\"wasm\",\"engineIndex\":");
        jb_int(&b, (int32_t)ei);
        jb_raw(&b, ",\"poly\":");
        jb_int(&b, e->poly ? (int32_t)e->poly : (int32_t)NVOICE);
        jb_raw(&b, ",\"pageTitles\":[");
        jb_str(&b, e->page_title[0] ? e->page_title[0] : "");
        jb_ch(&b, ',');
        jb_str(&b, e->page_title[1] ? e->page_title[1] : "");
        jb_raw(&b, "],\"params\":[");
        for (k = 0; k < 8u; k++) {
            if (k > 0u) {
                jb_ch(&b, ',');
            }
            jb_param_desc(&b, k, &e->edit[k]);
        }
        jb_raw(&b, "],\"presets\":[");
        for (pi = 0; pi < e->npresets; pi++) {
            const preset_t *pr = &e->presets[pi];
            if (pi > 0u) {
                jb_ch(&b, ',');
            }
            jb_raw(&b, "{\"index\":");
            jb_int(&b, (int32_t)pi);
            jb_raw(&b, ",\"name\":");
            jb_str(&b, pr->name);
            jb_raw(&b, ",\"params\":[");
            for (k = 0; k < 8u; k++) {
                if (k > 0u) {
                    jb_ch(&b, ',');
                }
                jb_int(&b, pr->e[k]);
            }
            jb_raw(&b, "],\"env\":[");
            for (k = 0; k < 4u; k++) {
                if (k > 0u) {
                    jb_ch(&b, ',');
                }
                jb_int(&b, pr->env[k]);
            }
            jb_raw(&b, "],\"fenv\":");
            jb_int(&b, pr->fenv);
            jb_raw(&b, ",\"mono\":");
            jb_raw(&b, pr->mono ? "true" : "false");
            jb_ch(&b, '}');
        }
        jb_raw(&b, "]}");
    }
    jb_ch(&b, ']');
    b.buf[b.pos] = '\0';
    engine_meta_len = b.pos;
    engine_meta_ready = 1;
}

/* ------------------------------------------- envelope & voice helpers --- */
static uint32_t atk_step_q24(int32_t atk)
{
    uint32_t v, ticks, step;
    if (atk <= 0) {
        return 1u << 24;
    }
    v = (uint32_t)clamp(atk, 1, 127);
    ticks = 1u + ((v * v * v) >> 8);
    step = (1u << 24) / ticks;
    return step > 0u ? step : 1u;
}

static uint32_t exp_coeff_q16(int32_t val, uint32_t shift)
{
    uint32_t v, ticks, c;
    if (val <= 0) {
        return 65536u;
    }
    v = (uint32_t)clamp(val, 1, 127);
    ticks = 1u + ((v * v * v) >> shift);
    /* ~4.6 time constants to reach 1% in `ticks` control ticks. */
    c = (4600u * 65536u) / (1000u * ticks);
    if (c < 1u) {
        c = 1u;
    }
    if (c > 65536u) {
        c = 65536u;
    }
    return c;
}

static int32_t env_tick_48k(const track_t *t, voice_t *v)
{
    if (!v->active) {
        return 0;
    }
    switch (v->stage) {
    case 1: { /* attack */
        uint32_t step = atk_step_q24(t->p[P_ATK]);
        int32_t next = v->env + (int32_t)step;
        if (next >= (1 << 24) || next < v->env) {
            v->env = 1 << 24;
            v->stage = 2;
        } else {
            v->env = next;
        }
        break;
    }
    case 2: { /* decay -> sustain */
        int32_t sus = (clamp(t->p[P_SUS], 0, 127) * (1 << 24)) / 127;
        if (v->env > sus) {
            uint32_t coeff = exp_coeff_q16(t->p[P_DEC], 9u);
            int32_t diff = v->env - sus;
            int32_t delta = mulq16(diff, coeff);
            if (delta < 1) {
                delta = 1;
            }
            v->env -= delta;
            if (v->env < sus) {
                v->env = sus;
            }
        } else if (v->env < sus) {
            v->env = sus;
        }
        break;
    }
    case 3: { /* release */
        uint32_t coeff = exp_coeff_q16(t->p[P_REL], 10u);
        int32_t delta = mulq16(v->env, coeff);
        if (delta < 1) {
            delta = 1;
        }
        v->env -= delta;
        if (v->env < ((1 << 24) / 1000)) {
            v->env = 0;
            v->stage = 0;
            v->active = 0;
        }
        break;
    }
    default:
        break;
    }
    v->env_out = v->env >> 9; /* Q15 */
    return v->env_out;
}

static void reset_part_lfo_seed(uint32_t part)
{
    uint32_t seed = 0x51F00D01u + part * 0x9E3779B9u;
    part_lfo[part].phase = 0.0f;
    part_lfo[part].sh_ready = 0u;
    part_lfo[part].sh_val = 0.0f;
    part_lfo[part].rng = seed ? seed : 1u;
}

static inline float lfo_next_sh(uint32_t *st)
{
    uint32_t x = *st;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    *st = x;
    return ((float)(x >> 9) * (1.0f / 4194304.0f)) - 1.0f;
}

static float eval_part_lfo(part_lfo_t *lfo)
{
    float ph = lfo->phase;
    float val = 0.0f;
    switch (lfo->wave) {
    case LFO_WAVE_SIN:
        val = fl_sin2pi(ph);
        break;
    case LFO_WAVE_TRI:
        if (ph < 0.25f) {
            val = 4.0f * ph;
        } else if (ph < 0.75f) {
            val = 2.0f - 4.0f * ph;
        } else {
            val = 4.0f * ph - 4.0f;
        }
        break;
    case LFO_WAVE_SAW:
        val = 1.0f - 2.0f * ph;
        break;
    case LFO_WAVE_SQR:
        val = ph < 0.5f ? 1.0f : -1.0f;
        break;
    default: /* LFO_WAVE_SH */
        if (!lfo->sh_ready) {
            lfo->sh_val = lfo_next_sh(&lfo->rng);
            lfo->sh_ready = 1u;
        }
        val = lfo->sh_val;
        break;
    }

    ph += lfo->inc_block;
    while (ph >= 1.0f) {
        ph -= 1.0f;
        if (lfo->wave == LFO_WAVE_SH) {
            lfo->sh_val = lfo_next_sh(&lfo->rng);
            lfo->sh_ready = 1u;
        }
    }
    lfo->phase = ph;
    return val;
}

static void apply_engine_defaults(track_t *t, uint32_t engine_idx)
{
    const engine_t *e = ENGINES[engine_idx].e;
    uint32_t k;
    t->engine_idx = engine_idx;
    t->p[P_ATK] = 0;
    t->p[P_DEC] = 64;
    t->p[P_SUS] = 100;
    t->p[P_REL] = 40;
    t->p[P_FTYPE] = 0;
    t->p[P_FENV] = 0;
    t->p[P_MONO] = 0;
    for (k = 0; k < 8u; k++) {
        t->p[P_E0 + k] = e->edit[k].def;
    }
}

static void clear_part_voices(uint32_t part)
{
    track_t *t = &trk[part];
    memset(t->v, 0, sizeof(t->v));
    memset(t->last_amp, 0, sizeof(t->last_amp));
    memset(t->fade_rem, 0, sizeof(t->fade_rem));
    memset(t->fade_start, 0, sizeof(t->fade_start));
    memset(t->pending_note, 0, sizeof(t->pending_note));
    memset(t->pending_vel, 0, sizeof(t->pending_vel));
    memset(t->has_pending, 0, sizeof(t->has_pending));
    memset(&drw_t[part], 0, sizeof(drw_t[part]));
    memset(drw_v[part], 0, sizeof(drw_v[part]));
    memset(&ext_mem[part], 0, sizeof(ext_mem[part]));
}

static void voice_start(track_t *t, const engine_t *e, uint32_t vi, uint32_t note, uint32_t vel, int retrigger)
{
    voice_t *v = &t->v[vi];
    int sounding = retrigger && v->active && v->stage != 0u && v->stage != 4u;
    uint32_t ph0 = v->ph[0], ph1 = v->ph[1], ph2 = v->ph[2];
    int32_t s[8];
    memcpy(s, v->s, sizeof(s));

    if (!sounding) {
        memset(v, 0, sizeof(*v));
        t->last_amp[vi] = 0;
    }
    v->note = (uint8_t)note;
    v->vel = (uint8_t)vel;
    v->mvel = (uint8_t)vel;
    v->gate = 1;
    v->active = 1;
    v->stage = 1;
    v->age = ++vage;
    v->pitch16 = v->pitch_cur = (int32_t)note * 16;
    v->fine = 0;
    t->fade_rem[vi] = 0;
    t->has_pending[vi] = 0;

    e->note_on(t, v);

    if (sounding && !e->sampled) {
        uint32_t k;
        v->ph[0] = ph0;
        v->ph[1] = ph1;
        v->ph[2] = ph2;
        for (k = 0; k < 8u; k++) {
            if (k != 2u && k != 3u && ((e->keep >> k) & 1u)) {
                v->s[k] = s[k];
            }
        }
    }
}

static void voice_begin_steal(track_t *t, const engine_t *e, uint32_t vi, uint32_t note, uint32_t vel)
{
    voice_t *v = &t->v[vi];
    if (!v->active || t->last_amp[vi] <= 0) {
        voice_start(t, e, vi, note, vel, 0);
        return;
    }
    if (v->stage != 4u) {
        v->stage = 4u;
        v->gate = 0;
        t->fade_rem[vi] = STEAL_FADE_BLOCKS;
        t->fade_start[vi] = t->last_amp[vi];
    }
    t->pending_note[vi] = (uint8_t)note;
    t->pending_vel[vi] = (uint8_t)vel;
    t->has_pending[vi] = 1;
}

/* Pure-float stateless soft-clipper: identity below -1.5 dBFS, C2 Padé [3/2]
 * tanh curve clamped at u=3 to -1.0 dBFS ceiling. Zero <math.h> imports. */
static inline float soft_clip_f32(float x)
{
    const float knee = 0.84139514f;
    const float ceiling = 0.8912509f;
    const float headroom = ceiling - knee;
    float ax, u, y;
    if (!(x == x)) {
        return 0.0f;
    }
    ax = x < 0.0f ? -x : x;
    if (ax <= knee) {
        return x;
    }
    u = (ax - knee) / headroom;
    if (u >= 3.0f) {
        y = ceiling;
    } else {
        float u2 = u * u;
        float t = (u * (27.0f + u2)) / (27.0f + 9.0f * u2);
        y = knee + headroom * t;
        if (y > ceiling) {
            y = ceiling;
        }
    }
    return x < 0.0f ? -y : y;
}

static inline float fx_read_chorus(const float *buf, uint32_t wpos, float delay_samples)
{
    float rpos = (float)wpos - delay_samples;
    int32_t i0;
    uint32_t idx0, idx1;
    float frac;
    while (rpos < 0.0f) {
        rpos += (float)FX_CHORUS_CAP;
    }
    i0 = (int32_t)rpos;
    frac = rpos - (float)i0;
    idx0 = (uint32_t)i0 & (FX_CHORUS_CAP - 1u);
    idx1 = (idx0 + 1u) & (FX_CHORUS_CAP - 1u);
    return buf[idx0] + (buf[idx1] - buf[idx0]) * frac;
}

static void fx_process_sample(
    float cho_in_l, float cho_in_r,
    float dly_in_l, float dly_in_r,
    float rev_in_l, float rev_in_r,
    float *wet_out_l, float *wet_out_r)
{
    float cho_wet_l = 0.0f, cho_wet_r = 0.0f;
    float dly_wet_l = 0.0f, dly_wet_r = 0.0f;
    float rev_wet_l = 0.0f, rev_wet_r = 0.0f;

    /* 1. Quadrature Stereo Chorus (~17.5 ms +- 4.5 ms) */
    {
        uint32_t cpos = fx_st.cho_pos;
        float mod1_s = fl_sin2pi(fx_st.cho_ph1);
        float mod1_c = fl_cos2pi(fx_st.cho_ph1);
        float mod2_s = fl_sin2pi(fx_st.cho_ph2);
        float mod2_c = fl_cos2pi(fx_st.cho_ph2);
        float dl = 820.0f + 175.0f * mod1_s + 42.0f * mod2_s;
        float dr = 860.0f + 175.0f * mod1_c - 42.0f * mod2_c;
        float tl = fx_read_chorus(fx_st.cho_l, cpos, dl);
        float tr = fx_read_chorus(fx_st.cho_r, cpos, dr);

        fx_st.cho_l[cpos] = cho_in_l + tl * 0.14f;
        fx_st.cho_r[cpos] = cho_in_r + tr * 0.14f;
        fx_st.cho_pos = (cpos + 1u) & (FX_CHORUS_CAP - 1u);
        fx_st.cho_ph1 = fl_wrap01(fx_st.cho_ph1 + (0.68f / (float)FS));
        fx_st.cho_ph2 = fl_wrap01(fx_st.cho_ph2 + (1.93f / (float)FS));

        /* 1-pole highpass (~90 Hz) keeps low-end tight */
        fx_st.cho_hp_yl = tl - fx_st.cho_hp_xl + 0.988f * fx_st.cho_hp_yl;
        fx_st.cho_hp_xl = tl;
        fx_st.cho_hp_yr = tr - fx_st.cho_hp_xr + 0.988f * fx_st.cho_hp_yr;
        fx_st.cho_hp_xr = tr;

        cho_wet_l = fx_st.cho_hp_yl * 0.72f;
        cho_wet_r = fx_st.cho_hp_yr * 0.72f;
    }

    /* 2. Stereo Cross-Feedback Delay (up to 96,000 samples = 2.0s at 48 kHz) */
    {
        uint32_t wpos = fx_st.dly_pos;
        uint32_t d_samp = fx_delay_samples;
        uint32_t rpos = (wpos + FX_DELAY_CAP - d_samp) % FX_DELAY_CAP;
        float tap_l = fx_st.dly_l[rpos];
        float tap_r = fx_st.dly_r[rpos];
        float fb = (float)fx_delay_fb_q15 * (1.0f / 32768.0f);

        /* Warm 1-pole tape HF roll-off (~6.5 kHz) + DC blocker */
        fx_st.dly_lp_l += 0.58f * (tap_l - fx_st.dly_lp_l);
        fx_st.dly_lp_r += 0.58f * (tap_r - fx_st.dly_lp_r);

        {
            float nl = dly_in_l + fx_st.dly_lp_r * fb;
            float nr = dly_in_r * 0.82f + dly_in_l * 0.18f + fx_st.dly_lp_l * fb;
            float yl = nl - fx_st.dly_dc_xl + 0.999f * fx_st.dly_dc_yl;
            float yr = nr - fx_st.dly_dc_xr + 0.999f * fx_st.dly_dc_yr;
            fx_st.dly_dc_xl = nl;
            fx_st.dly_dc_yl = yl;
            fx_st.dly_dc_xr = nr;
            fx_st.dly_dc_yr = yr;
            fx_st.dly_l[wpos] = fl_tanhf(yl);
            fx_st.dly_r[wpos] = fl_tanhf(yr);
        }
        fx_st.dly_pos = (wpos + 1u) % FX_DELAY_CAP;
        dly_wet_l = fx_st.dly_lp_l * 0.78f;
        dly_wet_r = fx_st.dly_lp_r * 0.78f;
    }

    /* 3. Stereo Schroeder/Moorer Reverb (4 damped combs + 2 series allpasses/ch) */
    {
        float room_fb = 0.72f + 0.22f * ((float)fx_rev_size_q15 * (1.0f / 32767.0f));
        float damp = 0.12f + 0.60f * ((float)fx_rev_damp_q15 * (1.0f / 32767.0f));
        float damp_inv = 1.0f - damp;
        float in_l = (rev_in_l * 0.75f + rev_in_r * 0.25f) * 0.20f;
        float in_r = (rev_in_r * 0.75f + rev_in_l * 0.25f) * 0.20f;
        float sum_l = 0.0f, sum_r = 0.0f;
        uint32_t c;

        for (c = 0; c < FX_NCOMB; c++) {
            uint32_t pl = fx_st.comb_pos_l[c];
            uint32_t pr = fx_st.comb_pos_r[c];
            float ol = fx_st.comb_l[c][pl];
            float or_ = fx_st.comb_r[c][pr];

            fx_st.comb_lp_l[c] = ol * damp_inv + fx_st.comb_lp_l[c] * damp;
            fx_st.comb_lp_r[c] = or_ * damp_inv + fx_st.comb_lp_r[c] * damp;

            fx_st.comb_l[c][pl] = in_l + fx_st.comb_lp_l[c] * room_fb;
            fx_st.comb_r[c][pr] = in_r + fx_st.comb_lp_r[c] * room_fb;

            pl++;
            if (pl >= REV_COMB_LEN_L[c]) {
                pl = 0u;
            }
            pr++;
            if (pr >= REV_COMB_LEN_R[c]) {
                pr = 0u;
            }
            fx_st.comb_pos_l[c] = pl;
            fx_st.comb_pos_r[c] = pr;

            sum_l += ol;
            sum_r += or_;
        }

        for (c = 0; c < FX_NALLPASS; c++) {
            uint32_t pl = fx_st.ap_pos_l[c];
            uint32_t pr = fx_st.ap_pos_r[c];
            float bl = fx_st.ap_l[c][pl];
            float br = fx_st.ap_r[c][pr];

            fx_st.ap_l[c][pl] = sum_l + bl * 0.5f;
            fx_st.ap_r[c][pr] = sum_r + br * 0.5f;
            sum_l = bl - sum_l * 0.5f;
            sum_r = br - sum_r * 0.5f;

            pl++;
            if (pl >= REV_AP_LEN_L[c]) {
                pl = 0u;
            }
            pr++;
            if (pr >= REV_AP_LEN_R[c]) {
                pr = 0u;
            }
            fx_st.ap_pos_l[c] = pl;
            fx_st.ap_pos_r[c] = pr;
        }

        rev_wet_l = sum_l * 0.48f;
        rev_wet_r = sum_r * 0.48f;
    }

    *wet_out_l = cho_wet_l + dly_wet_l + rev_wet_l;
    *wet_out_r = cho_wet_r + dly_wet_r + rev_wet_r;
}

static void render_block_ctl(void)
{
    int32_t part_buf[CTL];
    float mix_l[CTL];
    float mix_r[CTL];
    uint32_t p, i;

    for (i = 0; i < CTL; i++) {
        mix_l[i] = 0.0f;
        mix_r[i] = 0.0f;
    }
    if (fx_active) {
        for (i = 0; i < CTL; i++) {
            fifo_cho_l[i] = 0.0f;
            fifo_cho_r[i] = 0.0f;
            fifo_dly_l[i] = 0.0f;
            fifo_dly_r[i] = 0.0f;
            fifo_rev_l[i] = 0.0f;
            fifo_rev_r[i] = 0.0f;
        }
    }

    for (p = 0; p < NPART; p++) {
        track_t *t = &trk[p];
        const engine_t *e = ENGINES[t->engine_idx].e;
        part_lfo_t *lfo = &part_lfo[p];
        int lfo_on = (lfo->depth_q8 != 0 && lfo->dest > LFO_DEST_NONE && lfo->dest <= LFO_DEST_E7);
        float lfo_val = 0.0f;
        float lfo_depth_f = 0.0f;
        float lfo_mod_units = 0.0f;
        int has_saved_e = 0;
        uint32_t saved_e_idx = 0u;
        int16_t saved_e_val = 0;
        uint32_t k;
        uint32_t has_signal = 0;

        if (lfo_on) {
            lfo_val = eval_part_lfo(lfo);
            lfo_depth_f = (float)lfo->depth_q8 * (1.0f / 256.0f);
            lfo_mod_units = lfo_val * lfo_depth_f;
            if (lfo->dest >= LFO_DEST_E0 && lfo->dest <= LFO_DEST_E7) {
                uint32_t ek = (uint32_t)(lfo->dest - LFO_DEST_E0);
                int32_t delta = (int32_t)(lfo_mod_units >= 0.0f ? (lfo_mod_units + 0.5f) : (lfo_mod_units - 0.5f));
                saved_e_idx = (uint32_t)P_E0 + ek;
                saved_e_val = t->p[saved_e_idx];
                has_saved_e = 1;
                t->p[saved_e_idx] = (int16_t)clamp((int32_t)saved_e_val + delta, e->edit[ek].min, e->edit[ek].max);
            }
        }

        if (e->block) {
            e->block(t);
        }

        for (i = 0; i < CTL; i++) {
            part_buf[i] = 0;
        }

        for (k = 0; k < NVOICE; k++) {
            voice_t *v = &t->v[k];
            vmod_t m;
            int32_t env_q15 = 0;
            int32_t a = 0;
            uint32_t base;

            if (!v->active) {
                continue;
            }

            if (v->stage == 4u) {
                if (t->fade_rem[k] > 0u) {
                    t->fade_rem[k]--;
                    a = (t->fade_start[k] * (int32_t)t->fade_rem[k]) / (int32_t)STEAL_FADE_BLOCKS;
                    env_q15 = a;
                } else {
                    a = 0;
                    env_q15 = 0;
                }
            } else if (e->ownenv) {
                env_q15 = 32767;
                v->env_out = 32767;
                a = 32767;
                if (e->amp) {
                    a = e->amp(t, v, a);
                }
                if (e->done && e->done(t, v)) {
                    v->active = 0;
                    v->stage = 0;
                }
                if (!v->active) {
                    t->last_amp[k] = 0;
                    continue;
                }
                a = (a * (int32_t)v->vel) / 127;
                a = clamp(a, 0, 32767);
            } else {
                env_q15 = env_tick_48k(t, v);
                a = env_q15;
                if (e->amp) {
                    a = e->amp(t, v, a);
                }
                if (!v->active) {
                    t->last_amp[k] = 0;
                    continue;
                }
                a = (a * (int32_t)v->vel) / 127;
                a = clamp(a, 0, 32767);
            }

            if (lfo_on && lfo->dest == LFO_DEST_AMP && v->stage != 4u) {
                float depth_abs = fl_clampf(fl_fabsf(lfo_depth_f) * (1.0f / 127.0f), 0.0f, 1.0f);
                float pol = lfo_depth_f >= 0.0f ? lfo_val : -lfo_val;
                float trem = 1.0f - depth_abs * (0.5f - 0.5f * pol);
                a = clamp((int32_t)((float)a * trem + 0.5f), 0, 32767);
            }

            base = pitch_inc((uint32_t)clamp(v->pitch16, 0, 2047));
            memset(&m, 0, sizeof(m));
            m.pitch16 = v->pitch16;
            m.inc = base + (uint32_t)((int32_t)(base >> 12) * v->fine);
            m.fine = v->fine;
            m.amp0 = t->last_amp[k];
            m.amp1 = a;
            m.envq15 = env_q15;
            m.cutoff = mulq15(env_q15, (int32_t)t->p[P_FENV] * 512);
            m.shape = 64 << 8;

            if (lfo_on) {
                if (lfo->dest == LFO_DEST_PITCH) {
                    int32_t ct = (int32_t)(lfo_mod_units * 100.0f);
                    int32_t d16 = (ct * 16) / 100;
                    int32_t rem = ct * 16 - d16 * 100;
                    m.pitch16 = clamp(v->pitch16 + d16, 0, 2047);
                    m.fine = v->fine + (rem * 2367) / 16000;
                    m.inc = cents_inc(v->pitch16, ct, v->fine);
                } else if (lfo->dest == LFO_DEST_CUTOFF) {
                    m.cutoff = clamp(m.cutoff + (int32_t)(lfo_val * (float)lfo->depth_q8), -(127 << 8), 127 << 8);
                }
            }

            t->last_amp[k] = a;

            e->render(t, v, part_buf, CTL, &m);
            has_signal = 1;

            if (v->stage == 4u && t->fade_rem[k] == 0u) {
                if (t->has_pending[k]) {
                    uint8_t pn = t->pending_note[k];
                    uint8_t pv = t->pending_vel[k];
                    t->has_pending[k] = 0;
                    voice_start(t, e, k, pn, pv, 0);
                } else {
                    v->active = 0;
                    v->stage = 0;
                    v->env = 0;
                    v->env_out = 0;
                    t->last_amp[k] = 0;
                }
            }
        }

        if (e->post) {
            if (e->post(t, part_buf, CTL)) {
                has_signal = 1;
            }
        }

        if (has_saved_e) {
            t->p[saved_e_idx] = saved_e_val;
        }

        if (has_signal && t->gain_q15 > 0) {
            int32_t eff_pan_q15 = t->pan_q15;
            if (lfo_on && lfo->dest == LFO_DEST_PAN) {
                eff_pan_q15 = clamp(t->pan_q15 + (int32_t)(lfo_mod_units * (32767.0f / 127.0f)), -32767, 32767);
            }
            float gain = ((float)t->gain_q15 / 32767.0f) * (0.25f / 32768.0f);
            float pan = (float)eff_pan_q15 / 32767.0f;
            float gl = gain * (pan <= 0.0f ? 1.0f : (1.0f - pan));
            float gr = gain * (pan >= 0.0f ? 1.0f : (1.0f + pan));
            if (!fx_active) {
                for (i = 0; i < CTL; i++) {
                    float s = (float)part_buf[i];
                    mix_l[i] += s * gl;
                    mix_r[i] += s * gr;
                }
            } else {
                const part_fx_send_t *fx = &part_fx[p];
                float cg = (float)fx->chorus_q15 * (1.0f / 32767.0f);
                float dg = (float)fx->delay_q15 * (1.0f / 32767.0f);
                float rg = (float)fx->reverb_q15 * (1.0f / 32767.0f);
                for (i = 0; i < CTL; i++) {
                    float s = (float)part_buf[i];
                    float sl = s * gl;
                    float sr = s * gr;
                    mix_l[i] += sl;
                    mix_r[i] += sr;
                    if (fx->chorus_q15 > 0) {
                        fifo_cho_l[i] += sl * cg;
                        fifo_cho_r[i] += sr * cg;
                    }
                    if (fx->delay_q15 > 0) {
                        fifo_dly_l[i] += sl * dg;
                        fifo_dly_r[i] += sr * dg;
                    }
                    if (fx->reverb_q15 > 0) {
                        fifo_rev_l[i] += sl * rg;
                        fifo_rev_r[i] += sr * rg;
                    }
                }
            }
        }
    }

    for (i = 0; i < CTL; i++) {
        fifo_dry_l[i] = mix_l[i];
        fifo_dry_r[i] = mix_r[i];
    }
    fifo_pos = 0;
    fifo_avail = CTL;
}

/* --------------------------------------------------- Exported WASM ABI --- */
FL_EXPORT(fl_reset) void fl_reset(void)
{
    uint32_t p;
    memset(trk, 0, sizeof(trk));
    memset(drw_t, 0, sizeof(drw_t));
    memset(drw_v, 0, sizeof(drw_v));
    memset(pd_xa, 0, sizeof(pd_xa));
    memset(pd_xb, 0, sizeof(pd_xb));
    memset(ext_mem, 0, sizeof(ext_mem));
    memset(part_lfo, 0, sizeof(part_lfo));
    memset(part_fx, 0, sizeof(part_fx));
    memset(&fx_st, 0, sizeof(fx_st));
    memset(ext_mix_buf, 0, sizeof(ext_mix_buf));
    memset(out_l, 0, sizeof(out_l));
    memset(out_r, 0, sizeof(out_r));
    memset(fifo_dry_l, 0, sizeof(fifo_dry_l));
    memset(fifo_dry_r, 0, sizeof(fifo_dry_r));
    memset(fifo_cho_l, 0, sizeof(fifo_cho_l));
    memset(fifo_cho_r, 0, sizeof(fifo_cho_r));
    memset(fifo_dly_l, 0, sizeof(fifo_dly_l));
    memset(fifo_dly_r, 0, sizeof(fifo_dly_r));
    memset(fifo_rev_l, 0, sizeof(fifo_rev_l));
    memset(fifo_rev_r, 0, sizeof(fifo_rev_r));
    fx_active = 0;
    fx_delay_samples = 18000u;
    fx_delay_fb_q15 = 14745;
    fx_rev_size_q15 = 19660;
    fx_rev_damp_q15 = 13107;
    fifo_pos = 0;
    fifo_avail = 0;
    vage = 0;
    for (p = 0; p < NPART; p++) {
        trk[p].gain_q15 = 32767;
        trk[p].pan_q15 = 0;
        reset_part_lfo_seed(p);
        apply_engine_defaults(&trk[p], 0u);
    }
}

FL_EXPORT(fl_init) uint32_t fl_init(uint32_t sample_rate)
{
    (void)sample_rate;
    fl_reset();
    if (!engine_meta_ready) {
        build_engine_meta_json();
    }
    return FS;
}

FL_EXPORT(fl_sample_rate) uint32_t fl_sample_rate(void)
{
    return FS;
}

FL_EXPORT(fl_engine_count) uint32_t fl_engine_count(void)
{
    return NENGINE;
}

FL_EXPORT(fl_engine_meta_json) const char *fl_engine_meta_json(void)
{
    if (!engine_meta_ready) {
        build_engine_meta_json();
    }
    return engine_meta_buf;
}

FL_EXPORT(fl_engine_meta_len) uint32_t fl_engine_meta_len(void)
{
    if (!engine_meta_ready) {
        build_engine_meta_json();
    }
    return engine_meta_len;
}

FL_EXPORT(fl_part_param_meta_json) const char *fl_part_param_meta_json(uint32_t part)
{
    jbuf_t b;
    uint32_t k;
    const track_t *t;
    const engine_t *e;

    b.buf = part_meta_buf;
    b.cap = (uint32_t)sizeof(part_meta_buf);
    b.pos = 0;

    if (part >= NPART) {
        jb_raw(&b, "[]");
        b.buf[b.pos] = '\0';
        part_meta_len = b.pos;
        return part_meta_buf;
    }

    t = &trk[part];
    e = ENGINES[t->engine_idx].e;

    jb_ch(&b, '[');
    for (k = 0; k < 8u; k++) {
        const param_desc_t *d = e->desc ? e->desc(t, k) : 0;
        if (!d) {
            d = &e->edit[k];
        }
        if (k > 0u) {
            jb_ch(&b, ',');
        }
        jb_param_desc(&b, k, d);
    }
    jb_ch(&b, ']');
    b.buf[b.pos] = '\0';
    part_meta_len = b.pos;
    return part_meta_buf;
}

FL_EXPORT(fl_part_param_meta_len) uint32_t fl_part_param_meta_len(void)
{
    return part_meta_len;
}

FL_EXPORT(fl_set_engine) void fl_set_engine(uint32_t part, uint32_t engine_idx)
{
    if (part >= NPART || engine_idx >= NENGINE) {
        return;
    }
    clear_part_voices(part);
    apply_engine_defaults(&trk[part], engine_idx);
}

FL_EXPORT(fl_load_preset) void fl_load_preset(uint32_t part, uint32_t preset_idx)
{
    track_t *t;
    const engine_t *e;
    const preset_t *pr;
    uint32_t k;
    if (part >= NPART) {
        return;
    }
    t = &trk[part];
    e = ENGINES[t->engine_idx].e;
    if (preset_idx >= e->npresets) {
        return;
    }
    pr = &e->presets[preset_idx];
    for (k = 0; k < 8u; k++) {
        t->p[P_E0 + k] = (int16_t)clamp(pr->e[k], e->edit[k].min, e->edit[k].max);
    }
    t->p[P_ATK] = (int16_t)clamp(pr->env[0], 0, 127);
    t->p[P_DEC] = (int16_t)clamp(pr->env[1], 0, 127);
    t->p[P_SUS] = (int16_t)clamp(pr->env[2], 0, 127);
    t->p[P_REL] = (int16_t)clamp(pr->env[3], 0, 127);
    t->p[P_FTYPE] = 0;
    t->p[P_FENV] = (int16_t)clamp(pr->fenv, -64, 63);
    t->p[P_MONO] = pr->mono ? 1 : 0;
    /* preset_t.fx[4] and preset_t.pat remain intentionally ignored. */
}

FL_EXPORT(fl_set_param) void fl_set_param(uint32_t part, uint32_t param_idx, int32_t value)
{
    track_t *t;
    const engine_t *e;
    if (part >= NPART || param_idx >= (uint32_t)P_COUNT) {
        return;
    }
    t = &trk[part];
    e = ENGINES[t->engine_idx].e;
    if (param_idx >= (uint32_t)P_E0 && param_idx <= (uint32_t)P_E7) {
        uint32_t k = param_idx - (uint32_t)P_E0;
        t->p[param_idx] = (int16_t)clamp(value, e->edit[k].min, e->edit[k].max);
    } else if (param_idx == (uint32_t)P_FTYPE) {
        t->p[param_idx] = (int16_t)clamp(value, 0, 2);
    } else if (param_idx == (uint32_t)P_FENV) {
        t->p[param_idx] = (int16_t)clamp(value, -64, 63);
    } else if (param_idx == (uint32_t)P_MONO) {
        t->p[param_idx] = value ? 1 : 0;
    } else {
        t->p[param_idx] = (int16_t)clamp(value, 0, 127);
    }
}

FL_EXPORT(fl_get_param) int32_t fl_get_param(uint32_t part, uint32_t param_idx)
{
    if (part >= NPART || param_idx >= (uint32_t)P_COUNT) {
        return 0;
    }
    return (int32_t)trk[part].p[param_idx];
}

FL_EXPORT(fl_set_part_mix) void fl_set_part_mix(uint32_t part, int32_t gain_q15, int32_t pan_q15)
{
    if (part >= NPART) {
        return;
    }
    trk[part].gain_q15 = clamp(gain_q15, 0, 131072);
    trk[part].pan_q15 = clamp(pan_q15, -32767, 32767);
}

FL_EXPORT(fl_set_part_lfo)
void fl_set_part_lfo(uint32_t part, int32_t wave, int32_t rate_milli_hz,
                     int32_t depth_q8, int32_t dest, int32_t reset_phase)
{
    part_lfo_t *lfo;
    if (part >= NPART) {
        return;
    }
    lfo = &part_lfo[part];
    lfo->wave = (uint8_t)clamp(wave, 0, 4);
    lfo->dest = (uint8_t)clamp(dest, 0, 12);
    lfo->depth_q8 = clamp(depth_q8, -32512, 32512);
    if (rate_milli_hz <= 0) {
        lfo->rate_milli_hz = 0;
        lfo->inc_block = 0.0f;
    } else {
        lfo->rate_milli_hz = clamp(rate_milli_hz, 50, 40000);
        lfo->inc_block = ((float)lfo->rate_milli_hz * 0.001f) * ((float)CTL / (float)FS);
    }
    if (reset_phase) {
        reset_part_lfo_seed(part);
    }
}

FL_EXPORT(fl_set_part_fx)
void fl_set_part_fx(uint32_t part, int32_t chorus_q15, int32_t delay_q15, int32_t reverb_q15)
{
    if (part >= NPART) {
        return;
    }
    part_fx[part].chorus_q15 = clamp(chorus_q15, 0, 32767);
    part_fx[part].delay_q15 = clamp(delay_q15, 0, 32767);
    part_fx[part].reverb_q15 = clamp(reverb_q15, 0, 32767);
    if (part_fx[part].chorus_q15 > 0 || part_fx[part].delay_q15 > 0 || part_fx[part].reverb_q15 > 0) {
        fx_active = 1u;
    }
}

FL_EXPORT(fl_set_fx_params)
void fl_set_fx_params(int32_t delay_samples, int32_t delay_fb_q15,
                      int32_t reverb_size_q15, int32_t reverb_damp_q15)
{
    fx_delay_samples = (uint32_t)clamp(delay_samples, 480, (int32_t)FX_DELAY_MAX);
    fx_delay_fb_q15 = clamp(delay_fb_q15, 0, 29491); /* up to 90% */
    fx_rev_size_q15 = clamp(reverb_size_q15, 0, 32767);
    fx_rev_damp_q15 = clamp(reverb_damp_q15, 0, 32767);
}

FL_EXPORT(fl_ext_buf) float *fl_ext_buf(uint32_t bus)
{
    if (bus >= NEXT_BUS) {
        return 0;
    }
    return ext_mix_buf[bus];
}

FL_EXPORT(fl_note_off) void fl_note_off(uint32_t part, uint32_t note)
{
    track_t *t;
    uint32_t k;
    if (part >= NPART) {
        return;
    }
    t = &trk[part];
    note = (uint32_t)clamp((int32_t)note, 0, 127);
    for (k = 0; k < NVOICE; k++) {
        voice_t *v = &t->v[k];
        if (v->active && v->note == (uint8_t)note && v->stage != 4u) {
            v->gate = 0;
            v->stage = 3u;
        }
        if (t->has_pending[k] && t->pending_note[k] == (uint8_t)note) {
            t->has_pending[k] = 0;
        }
    }
}

FL_EXPORT(fl_note_on) void fl_note_on(uint32_t part, uint32_t note, uint32_t vel)
{
    track_t *t;
    const engine_t *e;
    uint32_t cap, k, victim;

    if (part >= NPART) {
        return;
    }
    note = (uint32_t)clamp((int32_t)note, 0, 127);
    vel = (uint32_t)clamp((int32_t)vel, 0, 127);
    if (vel == 0u) {
        fl_note_off(part, note);
        return;
    }

    t = &trk[part];
    e = ENGINES[t->engine_idx].e;

    if (t->p[P_MONO] && !e->oneshot) {
        for (k = 1u; k < NVOICE; k++) {
            if (t->v[k].active && t->v[k].stage != 4u) {
                t->v[k].stage = 4u;
                t->v[k].gate = 0;
                t->fade_rem[k] = STEAL_FADE_BLOCKS;
                t->fade_start[k] = t->last_amp[k];
                t->has_pending[k] = 0;
            }
        }
        voice_start(t, e, 0u, note, vel, 1);
        return;
    }

    cap = (e->poly > 0u && e->poly < NVOICE) ? (uint32_t)e->poly : (uint32_t)NVOICE;

    /* Retrigger if the same note is already sounding (and not fading out). */
    for (k = 0; k < cap; k++) {
        if (t->v[k].active && t->v[k].stage != 4u && t->v[k].note == (uint8_t)note) {
            voice_start(t, e, k, note, vel, 1);
            return;
        }
    }

    /* First inactive voice. */
    for (k = 0; k < cap; k++) {
        if (!t->v[k].active) {
            voice_start(t, e, k, note, vel, 0);
            return;
        }
    }

    /* Voice steal: prefer stage 4, then quietest releasing voice, then oldest active voice. */
    victim = 0u;
    for (k = 0; k < cap; k++) {
        if (t->v[k].stage == 4u) {
            voice_begin_steal(t, e, k, note, vel);
            return;
        }
    }
    {
        int found_rel = 0;
        int32_t min_env = 0x7FFFFFFF;
        uint32_t min_age = 0xFFFFFFFFu;
        for (k = 0; k < cap; k++) {
            if (t->v[k].stage == 3u) {
                if (!found_rel || t->v[k].env < min_env) {
                    found_rel = 1;
                    min_env = t->v[k].env;
                    victim = k;
                }
            } else if (!found_rel && t->v[k].age < min_age) {
                min_age = t->v[k].age;
                victim = k;
            }
        }
    }
    voice_begin_steal(t, e, victim, note, vel);
}

FL_EXPORT(fl_all_notes_off) void fl_all_notes_off(uint32_t part)
{
    track_t *t;
    uint32_t k;
    if (part >= NPART) {
        return;
    }
    t = &trk[part];
    for (k = 0; k < NVOICE; k++) {
        if (t->v[k].active && t->v[k].stage != 4u) {
            t->v[k].gate = 0;
            t->v[k].stage = 3u;
        }
        t->has_pending[k] = 0;
    }
}

FL_EXPORT(fl_render) uint32_t fl_render(uint32_t n_frames)
{
    uint32_t pos = 0;
    if (n_frames > MAX_RENDER_FRAMES) {
        n_frames = MAX_RENDER_FRAMES;
    }
    while (pos < n_frames) {
        uint32_t take, i;
        if (fifo_avail == 0u) {
            render_block_ctl();
        }
        take = n_frames - pos;
        if (take > fifo_avail) {
            take = fifo_avail;
        }
        if (!fx_active) {
            for (i = 0; i < take; i++) {
                out_l[pos + i] = soft_clip_f32(fifo_dry_l[fifo_pos + i]);
                out_r[pos + i] = soft_clip_f32(fifo_dry_r[fifo_pos + i]);
            }
        } else {
            for (i = 0; i < take; i++) {
                uint32_t fp = fifo_pos + i;
                float wet_l = 0.0f, wet_r = 0.0f;
                fx_process_sample(
                    fifo_cho_l[fp], fifo_cho_r[fp],
                    fifo_dly_l[fp], fifo_dly_r[fp],
                    fifo_rev_l[fp], fifo_rev_r[fp],
                    &wet_l, &wet_r);
                out_l[pos + i] = soft_clip_f32(fifo_dry_l[fp] + wet_l);
                out_r[pos + i] = soft_clip_f32(fifo_dry_r[fp] + wet_r);
            }
        }
        pos += take;
        fifo_pos += take;
        fifo_avail -= take;
    }
    return n_frames;
}

FL_EXPORT(fl_render_mix) uint32_t fl_render_mix(uint32_t n_frames)
{
    uint32_t pos = 0;
    uint32_t b, f;
    if (n_frames > MAX_RENDER_FRAMES) {
        n_frames = MAX_RENDER_FRAMES;
    }
    if (!fx_active) {
        for (b = 2u; b < NEXT_BUS && !fx_active; b++) {
            for (f = 0u; f < n_frames; f++) {
                if (ext_mix_buf[b][f] != 0.0f) {
                    fx_active = 1u;
                    break;
                }
            }
        }
    }
    while (pos < n_frames) {
        uint32_t take, i;
        if (fifo_avail == 0u) {
            render_block_ctl();
        }
        take = n_frames - pos;
        if (take > fifo_avail) {
            take = fifo_avail;
        }
        if (!fx_active) {
            for (i = 0; i < take; i++) {
                uint32_t idx = pos + i;
                uint32_t fp = fifo_pos + i;
                out_l[idx] = soft_clip_f32(fifo_dry_l[fp] + ext_mix_buf[0][idx]);
                out_r[idx] = soft_clip_f32(fifo_dry_r[fp] + ext_mix_buf[1][idx]);
            }
        } else {
            for (i = 0; i < take; i++) {
                uint32_t idx = pos + i;
                uint32_t fp = fifo_pos + i;
                float wet_l = 0.0f, wet_r = 0.0f;
                fx_process_sample(
                    fifo_cho_l[fp] + ext_mix_buf[2][idx],
                    fifo_cho_r[fp] + ext_mix_buf[3][idx],
                    fifo_dly_l[fp] + ext_mix_buf[4][idx],
                    fifo_dly_r[fp] + ext_mix_buf[5][idx],
                    fifo_rev_l[fp] + ext_mix_buf[6][idx],
                    fifo_rev_r[fp] + ext_mix_buf[7][idx],
                    &wet_l, &wet_r);
                out_l[idx] = soft_clip_f32(fifo_dry_l[fp] + ext_mix_buf[0][idx] + wet_l);
                out_r[idx] = soft_clip_f32(fifo_dry_r[fp] + ext_mix_buf[1][idx] + wet_r);
            }
        }
        pos += take;
        fifo_pos += take;
        fifo_avail -= take;
    }
    for (b = 0u; b < NEXT_BUS; b++) {
        memset(ext_mix_buf[b], 0, (size_t)n_frames * sizeof(float));
    }
    return n_frames;
}

FL_EXPORT(fl_out_l) const float *fl_out_l(void)
{
    return out_l;
}

FL_EXPORT(fl_out_r) const float *fl_out_r(void)
{
    return out_r;
}
