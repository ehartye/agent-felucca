/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 agent-felucca contributors
 *
 * Clean-room 6-operator phase-modulation synthesizer engine (FM6) at 48 kHz.
 */

static const char *const N_FM6_ALGO[] = {
    "STACK", "BRNCH", "DUAL3", "TRPL2", "Y-2C", "BELLS", "ORGAN", "CARR6"
};

/* 16 musical 6-operator harmonic & inharmonic ratio banks (Op1 .. Op6).
 * Op1 is always a carrier; Op4 is carrier2 in DUAL3/Y-2C/BELLS; Op3 & Op5 in TRPL2. */
static const float FM6_RATIOS[16][6] = {
    {1.000f, 1.000f, 1.000f, 1.000f, 2.000f, 1.000f}, /*  0: Unison / Warm */
    {1.000f, 2.000f, 1.000f, 1.000f, 2.000f, 3.000f}, /*  1: Classic 1:2 */
    {1.000f, 1.000f, 3.000f, 1.000f, 7.000f, 14.00f}, /*  2: EP Body + Tine */
    {1.000f, 1.000f, 2.000f, 0.500f, 1.000f, 2.000f}, /*  3: Solid FM Bass */
    {1.000f, 3.000f, 5.000f, 1.000f, 2.000f, 4.000f}, /*  4: Hollow Odd 1:3:5 */
    {1.000f, 1.000f, 2.000f, 1.000f, 1.000f, 3.000f}, /*  5: Brass Harmonics */
    {1.000f, 1.500f, 2.000f, 3.000f, 4.000f, 6.000f}, /*  6: Fifth / Harmonic */
    {0.500f, 1.000f, 1.500f, 2.000f, 3.000f, 4.000f}, /*  7: Drawbar Stack */
    {1.000f, 2.000f, 4.000f, 1.000f, 4.000f, 8.000f}, /*  8: Octave Cascade */
    {1.000f, 3.000f, 6.000f, 2.000f, 5.000f, 9.000f}, /*  9: Bright Clav */
    {1.000f, 2.000f, 3.000f, 0.500f, 1.000f, 1.500f}, /* 10: Warm Pad */
    {1.000f, 3.500f, 7.000f, 1.000f, 5.400f, 11.20f}, /* 11: Glass Bell */
    {1.000f, 2.756f, 5.404f, 1.500f, 4.140f, 8.933f}, /* 12: Tubular Chime */
    {1.000f, 1.414f, 2.828f, 1.000f, 3.142f, 6.283f}, /* 13: Metallic Irrational */
    {0.500f, 1.000f, 1.500f, 0.500f, 2.500f, 3.500f}, /* 14: Sub Growl */
    {1.000f, 2.000f, 4.000f, 2.000f, 6.000f, 12.00f}, /* 15: Shimmer Air */
};

/* Symmetric per-operator detune spread multipliers (cents at DETUN=127: ~+-18 ct). */
static const float FM6_DETUNE_SPREAD[6] = {
    -0.35f, 0.45f, -0.75f, 0.35f, -0.55f, 0.80f
};

static void fm6_note_on(track_t *t, voice_t *v)
{
    uint32_t pi = fl_part_idx(t);
    uint32_t vi = fl_voice_idx(t, v);
    fm6_voice_ext_t *fv = &ext_mem[pi].fm6.v[vi];
    uint32_t op;
    for (op = 0; op < 6u; op++) {
        fv->ph[op] = 0.0f;
    }
    fv->fb0 = 0.0f;
    fv->fb1 = 0.0f;
    fv->mod_env = 1.0f;
    fv->lp1 = 0.0f;
    fv->lp2 = 0.0f;
}

static void fm6_render(track_t *t, voice_t *v, int32_t *out, uint32_t n, const vmod_t *m)
{
    const int16_t *p = t->p;
    uint32_t pi = fl_part_idx(t);
    uint32_t vi = fl_voice_idx(t, v);
    fm6_voice_ext_t *fv = &ext_mem[pi].fm6.v[vi];

    uint32_t algo = (uint32_t)clamp(p[P_E0], 0, 7);
    uint32_t rset = (uint32_t)clamp(p[P_E1], 0, 15);
    float index_norm = (float)clamp(p[P_E2], 0, 127) * (1.0f / 127.0f);
    int32_t mdec = clamp(p[P_E3], 0, 127);
    float fbk_amt = (float)clamp(p[P_E4], 0, 127) * (1.0f / 127.0f);
    float vel_sens = (float)clamp(p[P_E5], 0, 127) * (1.0f / 127.0f);
    int32_t warm_q8 = ((int32_t)clamp(p[P_E6], 0, 127) << 8) + m->cutoff;
    float detune_norm = (float)clamp(p[P_E7], 0, 127) * (1.0f / 127.0f);

    /* Base frequency in cycles/sample from host 32-bit phase increment. */
    float base_cps = (float)m->inc * (1.0f / 4294967296.0f);
    float vel_norm = (float)v->mvel * (1.0f / 127.0f);
    float vel_scale = (1.0f - vel_sens) + vel_sens * vel_norm;

    /* Peak phase modulation depth in cycles (up to ~1.45 cycles = ~9.1 rad). */
    float mod_depth = index_norm * (0.18f + 1.27f * index_norm) * vel_scale;
    /* Op6 feedback in cycles with stability ceiling. */
    float fb_gain = fbk_amt * fbk_amt * 0.42f;

    /* Per-sample modulator envelope multiplier: MDEC=127 holds full sustain,
     * MDEC=0 decays in ~35 ms for percussive tines/plucks. */
    float mod_decay_step = 1.0f;
    float mod_floor = 0.0f;
    if (mdec < 127) {
        float tau_sec = 0.025f * fl_exp2f((float)mdec * (6.2f / 126.0f));
        mod_decay_step = fl_exp2f(-1.442695f / (tau_sec * (float)FS));
        mod_floor = (float)mdec * (0.18f / 127.0f);
    } else {
        mod_floor = 1.0f;
    }

    /* Compute per-operator phase increments and Nyquist anti-aliasing rolloff. */
    float dph[6];
    float op_aa[6];
    uint32_t op;
    for (op = 0; op < 6u; op++) {
        float ratio = FM6_RATIOS[rset][op];
        float det_semi = FM6_DETUNE_SPREAD[op] * detune_norm * 0.22f;
        float det_mul = det_semi != 0.0f ? fl_exp2f(det_semi * (1.0f / 12.0f)) : 1.0f;
        float cps = base_cps * ratio * det_mul;
        if (cps > 0.44f) {
            cps = 0.44f;
        }
        dph[op] = cps;
        /* Smoothly roll off high-frequency operator outputs near Nyquist. */
        if (cps > 0.18f) {
            float t_aa = (0.44f - cps) * (1.0f / 0.26f);
            op_aa[op] = fl_clampf(t_aa, 0.05f, 1.0f);
        } else {
            op_aa[op] = 1.0f;
        }
    }

    /* Post-carrier 2-pole cascaded warmth low-pass coefficient. */
    float cut_hz = fl_cutoff_hz(warm_q8);
    float lp_g = 1.0f - fl_exp2f(-1.442695f * (6.2831853f * cut_hz / (float)FS));
    lp_g = fl_clampf(lp_g, 0.005f, 0.995f);

    float ph0 = fv->ph[0], ph1 = fv->ph[1], ph2 = fv->ph[2];
    float ph3 = fv->ph[3], ph4 = fv->ph[4], ph5 = fv->ph[5];
    float fb0 = fv->fb0, fb1 = fv->fb1;
    float menv = fv->mod_env;
    float lp1 = fv->lp1, lp2 = fv->lp2;

    uint32_t i;
    for (i = 0; i < n; i++) {
        float cur_mod = mod_depth * (mod_floor + (1.0f - mod_floor) * menv);
        float fb_sig = (fb0 + fb1) * 0.5f * fb_gain;
        float o6 = fl_sin2pi(ph5 + fb_sig) * op_aa[5];
        float o5, o4, o3, o2, o1, mix;

        fb1 = fb0;
        fb0 = o6;

        switch (algo) {
        case 0: /* STACK: 6 -> 5 -> 4 -> 3 -> 2 -> 1 */
            o5 = fl_sin2pi(ph4 + o6 * cur_mod * 0.65f) * op_aa[4];
            o4 = fl_sin2pi(ph3 + o5 * cur_mod * 0.75f) * op_aa[3];
            o3 = fl_sin2pi(ph2 + o4 * cur_mod * 0.85f) * op_aa[2];
            o2 = fl_sin2pi(ph1 + o3 * cur_mod * 0.95f) * op_aa[1];
            o1 = fl_sin2pi(ph0 + o2 * cur_mod);
            mix = o1;
            break;

        case 1: /* BRNCH: ((6 -> 5) + (4 -> 3)) -> 2 -> 1 */
            o5 = fl_sin2pi(ph4 + o6 * cur_mod * 0.85f) * op_aa[4];
            o4 = fl_sin2pi(ph3) * op_aa[3];
            o3 = fl_sin2pi(ph2 + o4 * cur_mod * 0.85f) * op_aa[2];
            o2 = fl_sin2pi(ph1 + (o5 + o3) * (0.55f * cur_mod)) * op_aa[1];
            o1 = fl_sin2pi(ph0 + o2 * cur_mod);
            mix = o1;
            break;

        case 2: /* DUAL3: (6 -> 5 -> 4) + (3 -> 2 -> 1), carriers 1 & 4 */
            o5 = fl_sin2pi(ph4 + o6 * cur_mod * 0.85f) * op_aa[4];
            o4 = fl_sin2pi(ph3 + o5 * cur_mod * 0.90f) * op_aa[3];
            o3 = fl_sin2pi(ph2) * op_aa[2];
            o2 = fl_sin2pi(ph1 + o3 * cur_mod * 0.85f) * op_aa[1];
            o1 = fl_sin2pi(ph0 + o2 * cur_mod);
            mix = (o1 * 0.62f + o4 * 0.48f);
            break;

        case 3: /* TRPL2: (6 -> 5) + (4 -> 3) + (2 -> 1), carriers 1, 3, 5 */
            o5 = fl_sin2pi(ph4 + o6 * cur_mod);
            o4 = fl_sin2pi(ph3) * op_aa[3];
            o3 = fl_sin2pi(ph2 + o4 * cur_mod);
            o2 = fl_sin2pi(ph1) * op_aa[1];
            o1 = fl_sin2pi(ph0 + o2 * cur_mod);
            mix = (o1 * 0.46f + o3 * 0.36f + o5 * 0.32f);
            break;

        case 4: /* Y-2C: 6 -> (5 -> 4) and 6 -> (3 -> 2 -> 1), carriers 1 & 4 */
            o5 = fl_sin2pi(ph4 + o6 * cur_mod * 0.85f) * op_aa[4];
            o4 = fl_sin2pi(ph3 + o5 * cur_mod);
            o3 = fl_sin2pi(ph2 + o6 * cur_mod * 0.75f) * op_aa[2];
            o2 = fl_sin2pi(ph1 + o3 * cur_mod * 0.90f) * op_aa[1];
            o1 = fl_sin2pi(ph0 + o2 * cur_mod);
            mix = (o1 * 0.58f + o4 * 0.50f);
            break;

        case 5: /* BELLS: (6 -> 5) + (6 -> 4) + (3 -> 2 -> 1), carriers 1, 4, 5 */
            o5 = fl_sin2pi(ph4 + o6 * cur_mod * 1.05f) * op_aa[4];
            o4 = fl_sin2pi(ph3 + o6 * cur_mod * 0.80f) * op_aa[3];
            o3 = fl_sin2pi(ph2) * op_aa[2];
            o2 = fl_sin2pi(ph1 + o3 * cur_mod * 0.85f) * op_aa[1];
            o1 = fl_sin2pi(ph0 + o2 * cur_mod);
            mix = (o1 * 0.46f + o4 * 0.34f + o5 * 0.32f);
            break;

        case 6: /* ORGAN: (6 -> 5) + 4 + 3 + 2 + 1, carriers 1..5 */
            o5 = fl_sin2pi(ph4 + o6 * cur_mod) * op_aa[4];
            o4 = fl_sin2pi(ph3) * op_aa[3];
            o3 = fl_sin2pi(ph2) * op_aa[2];
            o2 = fl_sin2pi(ph1) * op_aa[1];
            o1 = fl_sin2pi(ph0);
            mix = (o1 * 0.34f + o2 * 0.24f + o3 * 0.20f + o4 * 0.16f + o5 * 0.18f);
            break;

        default: /* CARR6: all 6 additive carriers (Op6 self-feedback) */
            o5 = fl_sin2pi(ph4) * op_aa[4];
            o4 = fl_sin2pi(ph3) * op_aa[3];
            o3 = fl_sin2pi(ph2) * op_aa[2];
            o2 = fl_sin2pi(ph1) * op_aa[1];
            o1 = fl_sin2pi(ph0);
            mix = (o1 * 0.30f + o2 * 0.22f + o3 * 0.18f + o4 * 0.15f + o5 * 0.13f + o6 * 0.14f);
            break;
        }

        ph0 = fl_wrap01(ph0 + dph[0]);
        ph1 = fl_wrap01(ph1 + dph[1]);
        ph2 = fl_wrap01(ph2 + dph[2]);
        ph3 = fl_wrap01(ph3 + dph[3]);
        ph4 = fl_wrap01(ph4 + dph[4]);
        ph5 = fl_wrap01(ph5 + dph[5]);
        menv *= mod_decay_step;

        lp1 += lp_g * (mix - lp1);
        lp2 += lp_g * (lp1 - lp2);

        {
            float sat = fl_tanhf(lp2 * 1.15f);
            int32_t s_q15 = (int32_t)(sat * 32767.0f);
            out[i] += voice_amp(s_q15, m, i) * 2;
        }
    }

    fv->ph[0] = ph0;
    fv->ph[1] = ph1;
    fv->ph[2] = ph2;
    fv->ph[3] = ph3;
    fv->ph[4] = ph4;
    fv->ph[5] = ph5;
    fv->fb0 = fb0;
    fv->fb1 = fb1;
    fv->mod_env = menv;
    fv->lp1 = lp1;
    fv->lp2 = lp2;
}

static const preset_t FM6_PRESETS[] = {
    {"E.PIANO",    {2,  2, 56,  54, 22, 82,  96, 14}, { 0,  84,  58, 52},  12, 0},
    {"DX BASS",    {1,  3, 76,  38, 48, 76,  90,  6}, { 0,  62,  42, 26},  24, 1},
    {"BRASS",      {0,  5, 68, 118, 54, 70,  92, 18}, {18,  64, 106, 38},  28, 0},
    {"GLASS BELL", {5, 11, 62,  52, 18, 84, 118, 22}, { 0,  92,   0, 76},   8, 0},
    {"WARM PAD",   {3, 10, 44, 127, 32, 48,  74, 36}, {44,  82, 112, 68},  18, 0},
    {"TUBULAR",    {3, 12, 72,  68, 30, 86, 110, 16}, { 0,  98,   0, 84},  10, 0},
};

static const engine_t ENG_FM6 = {
    .name = "FM6",
    .page_title = {"FM OPS", "TONE"},
    .edit = {
        {"ALGO",  F_ENUM,   0,   7,  2, N_FM6_ALGO},
        {"RATIO", F_INT,    0,  15,  2},
        {"INDEX", F_PCT,    0, 127, 56},
        {"MDEC",  F_PCT,    0, 127, 64},
        {"FBK",   F_PCT,    0, 127, 24},
        {"VEL",   F_PCT,    0, 127, 72},
        {"WARM",  F_CUTOFF, 0, 127, 96},
        {"DETUN", F_INT,    0, 127, 14},
    },
    .presets = FM6_PRESETS,
    .npresets = NELEM(FM6_PRESETS),
    .knob = {P_E2, P_E3, P_E6, P_REL},
    .poly = 8,
    .note_on = fm6_note_on,
    .render = fm6_render,
};
