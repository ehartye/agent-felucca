/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 agent-felucca contributors
 *
 * Clean-room physical modeling synthesizer engine (PHYS) at 48 kHz:
 *   0 PLUCK : fractional-delay waveguide string with pick-position comb & stiffness allpass
 *   1 BOW   : bowed waveguide string with stick-slip hyperbolic friction curve
 *   2 MODAL : 6-mode coupled-form resonator bank morphing woody marimba to metallic bell
 *   3 SYMP  : plucked waveguide string coupled into 3 sympathetic resonant comb strings
 */

static const char *const N_PHYS_MODEL[] = {"PLUCK", "BOW", "MODAL", "SYMP"};
enum { PHYS_M_PLUCK = 0, PHYS_M_BOW = 1, PHYS_M_MODAL = 2, PHYS_M_SYMP = 3 };

static const param_desc_t PHYS_DESC_STIFF  = {"STIFF",  F_PCT, 0, 127, 32, 0, 0};
static const param_desc_t PHYS_DESC_PRESS  = {"PRESS",  F_PCT, 0, 127, 32, 0, 0};
static const param_desc_t PHYS_DESC_INHRM  = {"INHRM",  F_PCT, 0, 127, 32, 0, 0};
static const param_desc_t PHYS_DESC_COUPLE = {"COUPLE", F_PCT, 0, 127, 32, 0, 0};

/* Woody marimba bar ratios vs metallic temple bell ratios for MODAL mode morphing. */
static const float PHYS_MODES_WOOD[PHYS_NMODES] = {
    1.000f, 3.990f, 9.180f, 15.50f, 22.80f, 31.00f
};
static const float PHYS_MODES_BELL[PHYS_NMODES] = {
    1.000f, 2.000f, 2.756f, 4.073f, 5.404f, 8.933f
};
static const float PHYS_SYMP_RATIOS[PHYS_NSYMP] = {
    1.003f, 1.498f, 2.000f
};

static const param_desc_t *phys_desc(const track_t *t, uint32_t k)
{
    if (k == 1u) {
        switch (clamp(t->p[P_E0], 0, 3)) {
        case PHYS_M_BOW:   return &PHYS_DESC_PRESS;
        case PHYS_M_MODAL: return &PHYS_DESC_INHRM;
        case PHYS_M_SYMP:  return &PHYS_DESC_COUPLE;
        default:           return &PHYS_DESC_STIFF;
        }
    }
    return 0;
}

static inline uint32_t phys_xorshift(uint32_t *st)
{
    uint32_t x = *st;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    *st = x;
    return x;
}

static inline float phys_rand_bi(uint32_t *st)
{
    return ((float)(phys_xorshift(st) >> 9) * (1.0f / 4194304.0f)) - 1.0f;
}

static void phys_note_on(track_t *t, voice_t *v)
{
    const int16_t *p = t->p;
    uint32_t pi = fl_part_idx(t);
    uint32_t vi = fl_voice_idx(t, v);
    phys_voice_ext_t *pv = &ext_mem[pi].phys.v[vi];
    int32_t model = clamp(p[P_E0], 0, 3);
    float pos_norm = 0.06f + 0.44f * ((float)clamp(p[P_E4], 0, 127) * (1.0f / 127.0f));
    float excit_norm = (float)clamp(p[P_E5], 0, 127) * (1.0f / 127.0f);
    float brite_norm = (float)clamp(p[P_E3], 0, 127) * (1.0f / 127.0f);

    uint32_t base_inc = pitch_inc((uint32_t)clamp(v->pitch16, 0, 2047));
    float freq_hz = (float)base_inc * ((float)FS / 4294967296.0f);
    float period_f = (float)FS / fl_clampf(freq_hz, 20.0f, 6000.0f);
    uint32_t period_n = (uint32_t)fl_clampf(period_f, 8.0f, (float)(PHYS_DELAY_LEN - 8u));
    uint32_t comb_off = (uint32_t)fl_clampf((float)period_n * pos_norm, 1.0f, (float)(period_n - 1u));
    uint32_t i;

    memset(pv, 0, sizeof(*pv));
    pv->rng = 0x6D2B79F5u ^ ((uint32_t)(v->note + 1u) * 0x9E3779B9u) ^ ((uint32_t)vi * 0x85EBCA6Bu);
    if (pv->rng == 0u) {
        pv->rng = 1u;
    }

    if (model == PHYS_M_PLUCK || model == PHYS_M_SYMP) {
        /* Pre-load waveguide with zero-mean pick-combed pluck profile (half-sine body + filtered noise). */
        float raw[PHYS_DELAY_LEN];
        float lp = 0.0f;
        float lp_a = 0.08f + 0.86f * (0.5f * brite_norm + 0.5f * excit_norm);
        float mean = 0.0f;
        for (i = 0; i < period_n; i++) {
            float u = (float)i / (float)period_n;
            float tri = u < pos_norm
                ? (u / pos_norm)
                : ((1.0f - u) / (1.0f - pos_norm));
            float nz = phys_rand_bi(&pv->rng);
            float src = (tri * 2.0f - 1.0f) * (0.75f - 0.35f * excit_norm) + nz * (0.35f + 0.65f * excit_norm);
            lp += lp_a * (src - lp);
            raw[i] = lp;
        }
        for (i = 0; i < period_n; i++) {
            uint32_t prev = (i + period_n - comb_off) % period_n;
            pv->wg[i] = (raw[i] - raw[prev] * 0.65f) * 0.85f;
            mean += pv->wg[i];
        }
        mean /= (float)period_n;
        {
            float max_abs = 0.001f;
            float norm_scale;
            for (i = 0; i < period_n; i++) {
                float a;
                pv->wg[i] -= mean;
                a = fl_fabsf(pv->wg[i]);
                if (a > max_abs) {
                    max_abs = a;
                }
            }
            norm_scale = (0.72f + 0.18f * excit_norm) / max_abs;
            for (i = 0; i < period_n; i++) {
                pv->wg[i] *= norm_scale;
            }
        }
        pv->wg_pos = period_n % PHYS_DELAY_LEN;
        pv->exc_total = (uint32_t)(48u + (uint32_t)(excit_norm * 96.0f));
        pv->exc_rem = pv->exc_total;
    } else if (model == PHYS_M_MODAL) {
        /* Short mallet strike impulse duration (2..8 ms depending on hardness EXCIT). */
        pv->exc_total = (uint32_t)(96u + (uint32_t)((1.0f - excit_norm) * 260.0f));
        pv->exc_rem = pv->exc_total;
    } else {
        /* BOW: subtle rosin initial scratch transient to help string speak promptly. */
        pv->exc_total = 160u;
        pv->exc_rem = 160u;
    }
}

static inline float phys_read_delay(const float *buf, uint32_t buf_len, uint32_t wpos, float delay_samples)
{
    float rpos = (float)wpos - delay_samples;
    int32_t i0;
    uint32_t idx0, idx1;
    float frac;
    while (rpos < 0.0f) {
        rpos += (float)buf_len;
    }
    i0 = (int32_t)rpos;
    frac = rpos - (float)i0;
    idx0 = (uint32_t)i0 % buf_len;
    idx1 = (idx0 + 1u) % buf_len;
    return buf[idx0] + (buf[idx1] - buf[idx0]) * frac;
}

static void phys_render(track_t *t, voice_t *v, int32_t *out, uint32_t n, const vmod_t *m)
{
    const int16_t *p = t->p;
    uint32_t pi = fl_part_idx(t);
    uint32_t vi = fl_voice_idx(t, v);
    phys_part_t *pp = &ext_mem[pi].phys;
    phys_voice_ext_t *pv = &pp->v[vi];

    int32_t model = clamp(p[P_E0], 0, 3);
    float e1_norm = (float)clamp(p[P_E1], 0, 127) * (1.0f / 127.0f);
    float damp_norm = (float)clamp(p[P_E2], 0, 127) * (1.0f / 127.0f);
    int32_t brite_q8 = ((int32_t)clamp(p[P_E3], 0, 127) << 8) + m->cutoff;
    float brite_norm = fl_clampf((float)brite_q8 * (1.0f / 32512.0f), 0.0f, 1.0f);
    float pos_norm = 0.06f + 0.44f * ((float)clamp(p[P_E4], 0, 127) * (1.0f / 127.0f));
    float excit_norm = (float)clamp(p[P_E5], 0, 127) * (1.0f / 127.0f);
    float body_norm = (float)clamp(p[P_E6], 0, 127) * (1.0f / 127.0f);

    float freq_hz = fl_clampf((float)m->inc * ((float)FS / 4294967296.0f), 20.0f, 7500.0f);
    float period = fl_clampf((float)FS / freq_hz, 6.4f, (float)(PHYS_DELAY_LEN - 4u));

    /* Loop 1-pole brightness coefficient & phase delay compensation. */
    float lp_cut_hz = 280.0f * fl_exp2f(brite_norm * 6.0f);
    if (lp_cut_hz > 20000.0f) {
        lp_cut_hz = 20000.0f;
    }
    float lp_g = fl_clampf(1.0f - fl_exp2f(-1.442695f * (6.2831853f * lp_cut_hz / (float)FS)), 0.04f, 0.99f);

    /* Frequency-normalized decay gain per period so low & high notes ring evenly. */
    float rt_sec = 0.18f * fl_exp2f((1.0f - damp_norm) * 5.2f);
    float fb_gain = fl_exp2f(-1.442695f / (rt_sec * freq_hz));
    if (fb_gain > 0.9994f) {
        fb_gain = 0.9994f;
    }

    /* Dispersion allpass coefficient for STIFF in PLUCK/SYMP. */
    float ap_c = -0.68f * e1_norm;

    /* Precompute 6 coupled-form modal resonator coefficients when in MODAL mode. */
    float mc[PHYS_NMODES], ms[PHYS_NMODES], mr[PHYS_NMODES], mg[PHYS_NMODES];
    if (model == PHYS_M_MODAL) {
        uint32_t mk;
        for (mk = 0; mk < PHYS_NMODES; mk++) {
            float ratio = PHYS_MODES_WOOD[mk] + (PHYS_MODES_BELL[mk] - PHYS_MODES_WOOD[mk]) * e1_norm;
            float mf = freq_hz * ratio;
            if (mf < (float)FS * 0.44f) {
                float w_cyc = mf * (1.0f / (float)FS);
                /* Higher partials decay faster unless BRITE & INHRM are high. */
                float mode_tau = rt_sec / (1.0f + (float)mk * (1.4f - 0.95f * brite_norm));
                mr[mk] = fl_exp2f(-1.442695f / (mode_tau * (float)FS));
                if (mr[mk] > 0.99985f) {
                    mr[mk] = 0.99985f;
                }
                mc[mk] = fl_cos2pi(w_cyc);
                ms[mk] = fl_sin2pi(w_cyc);
                /* Strike-position harmonic weighting + brightness tilt. */
                float pos_w = fl_sin2pi(0.5f * pos_norm * (float)(mk + 1u));
                if (pos_w < 0.0f) {
                    pos_w = -pos_w;
                }
                mg[mk] = (0.35f + 0.65f * pos_w) / (1.0f + (float)mk * (1.15f - 0.75f * brite_norm));
            } else {
                mr[mk] = 0.0f;
                mc[mk] = 1.0f;
                ms[mk] = 0.0f;
                mg[mk] = 0.0f;
            }
        }
    }

    /* Acoustic body 2-formant coupled resonators (~235 Hz wood cavity + ~590 Hz top plate). */
    const float body_c0 = fl_cos2pi(235.0f / (float)FS);
    const float body_s0 = fl_sin2pi(235.0f / (float)FS);
    const float body_r0 = 0.9945f;
    const float body_c1 = fl_cos2pi(590.0f / (float)FS);
    const float body_s1 = fl_sin2pi(590.0f / (float)FS);
    const float body_r1 = 0.9915f;

    uint32_t i;
    for (i = 0; i < n; i++) {
        float sig = 0.0f;

        if (model == PHYS_M_MODAL) {
            float exc = 0.0f;
            uint32_t mk;
            if (pv->exc_rem > 0u) {
                float u = 1.0f - ((float)pv->exc_rem / (float)pv->exc_total);
                float half_sin = fl_sin2pi(0.5f * u);
                float click = phys_rand_bi(&pv->rng) * excit_norm * (1.0f - u);
                exc = (half_sin * 0.045f + click * 0.025f);
                pv->exc_rem--;
            }
            for (mk = 0; mk < PHYS_NMODES; mk++) {
                if (mg[mk] > 0.0f) {
                    float u0 = pv->mode_u[mk];
                    float v0 = pv->mode_v[mk];
                    float r = mr[mk];
                    float un = r * (mc[mk] * u0 - ms[mk] * v0) + exc * mg[mk];
                    float vn = r * (ms[mk] * u0 + mc[mk] * v0);
                    pv->mode_u[mk] = un;
                    pv->mode_v[mk] = vn;
                    sig += vn;
                }
            }
            sig *= 1.15f;
        } else if (model == PHYS_M_BOW) {
            /* Bowed string: two delay segments around bow position POS, driven by stick-slip friction. */
            float d_bridge = fl_clampf(period * pos_norm, 2.0f, period - 2.0f);
            float d_nut = fl_clampf(period - d_bridge, 2.0f, period - 2.0f);
            float v_bridge = phys_read_delay(pv->wg, PHYS_DELAY_LEN, pv->wg_pos, d_bridge);
            float v_nut = phys_read_delay(pv->wg, PHYS_DELAY_LEN, pv->wg_pos, period);

            float target_bow = (0.18f + 0.52f * excit_norm) * (v->gate ? 1.0f : 0.0f);
            pv->bow_vel += 0.015f * (target_bow - pv->bow_vel);

            float str_vel = 0.5f * (v_bridge + v_nut);
            float v_diff = pv->bow_vel - str_vel;
            /* Hyperbolic / Gaussian stick-slip friction controlled by PRESS (E1). */
            float slope = 3.5f + 16.0f * (1.0f - e1_norm);
            float fric_gain = (0.28f + 0.62f * e1_norm) * fl_exp2f(-slope * v_diff * v_diff);
            float force = v_diff * fric_gain;
            if (pv->exc_rem > 0u) {
                force += phys_rand_bi(&pv->rng) * 0.03f;
                pv->exc_rem--;
            }

            pv->lp_state += lp_g * ((v_nut * fb_gain + force) - pv->lp_state);
            /* DC blocker inside bowed loop prevents static offset latch-up. */
            {
                float x = fl_tanhf(pv->lp_state);
                float y = x - pv->dc_x1 + 0.996f * pv->dc_y1;
                pv->dc_x1 = x;
                pv->dc_y1 = y;
                pv->wg[pv->wg_pos] = y;
                pv->wg_pos = (pv->wg_pos + 1u) % PHYS_DELAY_LEN;
                sig = y * 1.1f;
            }
        } else {
            /* PLUCK & SYMP: waveguide string with dispersion allpass + hammer attack transient. */
            float delayed = phys_read_delay(pv->wg, PHYS_DELAY_LEN, pv->wg_pos, period);
            float hammer = 0.0f;
            if (pv->exc_rem > 0u) {
                float env_h = (float)pv->exc_rem / (float)pv->exc_total;
                hammer = phys_rand_bi(&pv->rng) * env_h * env_h * (0.08f + 0.18f * excit_norm);
                pv->exc_rem--;
            }
            pv->lp_state += lp_g * (delayed - pv->lp_state);
            /* First-order dispersion allpass (STIFF). */
            {
                float x = pv->lp_state * fb_gain + hammer;
                float ap_y = ap_c * x + pv->ap_x1 - ap_c * pv->ap_y1;
                pv->ap_x1 = x;
                pv->ap_y1 = ap_y;

                float dc_y = ap_y - pv->dc_x1 + 0.9975f * pv->dc_y1;
                pv->dc_x1 = ap_y;
                pv->dc_y1 = dc_y;

                pv->wg[pv->wg_pos] = dc_y;
                pv->wg_pos = (pv->wg_pos + 1u) % PHYS_DELAY_LEN;
                sig = dc_y * 1.45f;
            }

            if (model == PHYS_M_SYMP) {
                /* Sympathetic tuned comb strings excited by main bridge energy. */
                float symp_sum = 0.0f;
                float couple_in = sig * (0.018f + 0.055f * e1_norm);
                uint32_t sk;
                for (sk = 0; sk < PHYS_NSYMP; sk++) {
                    float sp = fl_clampf(period / PHYS_SYMP_RATIOS[sk], 4.0f, (float)(PHYS_SYMP_LEN - 4u));
                    uint32_t spos = pv->symp_pos[sk];
                    float sd = phys_read_delay(pv->symp_buf[sk], PHYS_SYMP_LEN, spos, sp);
                    pv->symp_lp[sk] += 0.45f * (sd - pv->symp_lp[sk]);
                    float snext = fl_tanhf(pv->symp_lp[sk] * (0.985f + 0.012f * (1.0f - damp_norm)) + couple_in);
                    pv->symp_buf[sk][spos] = snext;
                    pv->symp_pos[sk] = (spos + 1u) % PHYS_SYMP_LEN;
                    symp_sum += snext;
                }
                sig = sig * 0.85f + symp_sum * (0.24f + 0.36f * e1_norm);
            }
        }

        /* Acoustic body formant blend (BODY E6). */
        if (body_norm > 0.001f) {
            float bu0 = pv->body_u[0], bv0 = pv->body_v[0];
            float bu1 = pv->body_u[1], bv1 = pv->body_v[1];
            pv->body_u[0] = body_r0 * (body_c0 * bu0 - body_s0 * bv0) + sig * 0.055f;
            pv->body_v[0] = body_r0 * (body_s0 * bu0 + body_c0 * bv0);
            pv->body_u[1] = body_r1 * (body_c1 * bu1 - body_s1 * bv1) + sig * 0.065f;
            pv->body_v[1] = body_r1 * (body_s1 * bu1 + body_c1 * bv1);
            sig = sig * (1.0f - 0.25f * body_norm) + (pv->body_v[0] + pv->body_v[1]) * (0.90f * body_norm);
        }

        {
            float sat = fl_tanhf(sig * 1.25f);
            int32_t s_q15 = (int32_t)(sat * 32767.0f);
            out[i] += voice_amp(s_q15, m, i) * 2;
        }
    }
}

static uint32_t phys_post(track_t *t, int32_t *out, uint32_t n)
{
    int32_t space = clamp(t->p[P_E7], 0, 127);
    uint32_t pi = fl_part_idx(t);
    phys_part_t *pp = &ext_mem[pi].phys;
    float wet_amt = (float)space * (0.42f / 127.0f);
    float fb = 0.25f + (float)space * (0.42f / 127.0f);
    uint32_t i;
    int32_t peak = 0;

    if (space <= 0) {
        return 0u;
    }

    for (i = 0; i < n; i++) {
        uint32_t pos = pp->space_pos;
        uint32_t tap1 = (pos + PHYS_SPACE_LEN - 613u) % PHYS_SPACE_LEN;
        uint32_t tap2 = (pos + PHYS_SPACE_LEN - 1399u) % PHYS_SPACE_LEN;
        float in_f = (float)out[i] * (1.0f / 48000.0f);
        float delayed = 0.55f * pp->space_l[tap1] + 0.45f * pp->space_l[tap2];
        pp->space_lp += 0.38f * (delayed - pp->space_lp);
        pp->space_l[pos] = fl_tanhf(in_f + pp->space_lp * fb);
        pp->space_pos = (pos + 1u) % PHYS_SPACE_LEN;

        out[i] += (int32_t)(pp->space_lp * wet_amt * 48000.0f);
        {
            int32_t a = out[i] < 0 ? -out[i] : out[i];
            if (a > peak) {
                peak = a;
            }
        }
    }
    return peak > 4 ? 1u : 0u;
}

static const preset_t PHYS_PRESETS[] = {
    {"NYLON GTR",   {0,  18, 40,  78, 34, 52, 66, 22}, { 0,  88,  16, 56},  8, 0},
    {"KOTO",        {0,  66, 34, 108, 16, 88, 46, 36}, { 0,  84,  12, 52}, 14, 0},
    {"CELLO BOW",   {1,  72, 26,  74, 24, 76, 80, 30}, {26,  70, 114, 48}, 10, 0},
    {"MARIMBA",     {2,   0, 52,  76, 46, 58, 70, 26}, { 0,  74,   0, 48},  6, 0},
    {"TEMPLE BELL", {2, 118, 12, 110, 28, 86, 28, 56}, { 0, 118,  92, 92},  4, 0},
    {"SYMP HARP",   {3,  88, 22,  96, 38, 64, 54, 60}, { 0, 104,  68, 80}, 10, 0},
};

static const engine_t ENG_PHYS = {
    .name = "PHYS",
    .page_title = {"MODEL", "BODY"},
    .edit = {
        {"MODEL", F_ENUM,   0,   3,  0, N_PHYS_MODEL},
        {"STIFF", F_PCT,    0, 127, 32},
        {"DAMP",  F_PCT,    0, 127, 42},
        {"BRITE", F_CUTOFF, 0, 127, 84},
        {"POS",   F_PCT,    0, 127, 34},
        {"EXCIT", F_PCT,    0, 127, 60},
        {"BODY",  F_PCT,    0, 127, 54},
        {"SPACE", F_PCT,    0, 127, 24},
    },
    .presets = PHYS_PRESETS,
    .npresets = NELEM(PHYS_PRESETS),
    .knob = {P_E1, P_E2, P_E3, P_E6},
    .poly = 8,
    .note_on = phys_note_on,
    .render = phys_render,
    .desc = phys_desc,
    .post = phys_post,
};
