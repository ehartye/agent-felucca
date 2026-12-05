/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 agent-felucca contributors
 *
 * Clean-room freestanding C99 WASM synthesizer host for Felucca-Engines (MIT).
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
/* Freestanding memset/memcpy (compiled with -fno-builtin). */
void *memset(void *s, int c, size_t n)
{
    volatile uint8_t *p = (volatile uint8_t *)s;
    uint8_t v = (uint8_t)c;
    size_t i;
    for (i = 0; i < n; i++) {
        p[i] = v;
    }
    return s;
}

void *memcpy(void *d, const void *s, size_t n)
{
    volatile uint8_t *dst = (volatile uint8_t *)d;
    const uint8_t *src = (const uint8_t *)s;
    size_t i;
    for (i = 0; i < n; i++) {
        dst[i] = src[i];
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

#include "../vendor/felucca-engines/src/dsp.c"
#include "../vendor/felucca-engines/src/eng_analog.c"
#include "../vendor/felucca-engines/src/eng_phase.c"
#include "../vendor/felucca-engines/src/eng_lofi.c"
#include "../vendor/felucca-engines/src/eng_trio.c"
#include "../vendor/felucca-engines/src/eng_wheel.c"
#include "../vendor/felucca-engines/src/eng_noise.c"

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
};
#define NENGINE ((uint32_t)(sizeof(ENGINES) / sizeof(ENGINES[0])))

static uint32_t vage = 0;
static float out_l[MAX_RENDER_FRAMES];
static float out_r[MAX_RENDER_FRAMES];
static float fifo_l[CTL];
static float fifo_r[CTL];
static uint32_t fifo_pos = 0;
static uint32_t fifo_avail = 0;

static char engine_meta_buf[65536];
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

    for (p = 0; p < NPART; p++) {
        track_t *t = &trk[p];
        const engine_t *e = ENGINES[t->engine_idx].e;
        uint32_t k;
        uint32_t has_signal = 0;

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
            } else {
                env_q15 = env_tick_48k(t, v);
                a = env_q15;
                if (e->amp) {
                    a = e->amp(t, v, a);
                }
                if (e->ownenv && e->done && e->done(t, v)) {
                    v->active = 0;
                    v->stage = 0;
                }
                if (!v->active) {
                    t->last_amp[k] = 0;
                    continue;
                }
                a = (a * (int32_t)v->vel) / 127;
                a = clamp(a, 0, 32767);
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

        if (has_signal && t->gain_q15 > 0) {
            float gain = ((float)t->gain_q15 / 32767.0f) * (0.25f / 32768.0f);
            float pan = (float)t->pan_q15 / 32767.0f;
            float gl = gain * (pan <= 0.0f ? 1.0f : (1.0f - pan));
            float gr = gain * (pan >= 0.0f ? 1.0f : (1.0f + pan));
            for (i = 0; i < CTL; i++) {
                float s = (float)part_buf[i];
                mix_l[i] += s * gl;
                mix_r[i] += s * gr;
            }
        }
    }

    for (i = 0; i < CTL; i++) {
        fifo_l[i] = soft_clip_f32(mix_l[i]);
        fifo_r[i] = soft_clip_f32(mix_r[i]);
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
    memset(out_l, 0, sizeof(out_l));
    memset(out_r, 0, sizeof(out_r));
    memset(fifo_l, 0, sizeof(fifo_l));
    memset(fifo_r, 0, sizeof(fifo_r));
    fifo_pos = 0;
    fifo_avail = 0;
    vage = 0;
    for (p = 0; p < NPART; p++) {
        trk[p].gain_q15 = 32767;
        trk[p].pan_q15 = 0;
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
    /* preset_t.fx[4] and preset_t.pat are intentionally ignored in v0.1. */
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

FL_EXPORT(fl_set_part_mix) void fl_set_part_mix(uint32_t part, int32_t gain_q15, int32_t pan_q15)
{
    if (part >= NPART) {
        return;
    }
    trk[part].gain_q15 = clamp(gain_q15, 0, 131072);
    trk[part].pan_q15 = clamp(pan_q15, -32767, 32767);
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
        for (i = 0; i < take; i++) {
            out_l[pos + i] = fifo_l[fifo_pos + i];
            out_r[pos + i] = fifo_r[fifo_pos + i];
        }
        pos += take;
        fifo_pos += take;
        fifo_avail -= take;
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
