/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 agent-felucca contributors
 *
 * Clean-room 8-voice MIDI-mapped synthesized drum kit engine (DRUM) at 48 kHz:
 *   0 KICK  (35, 36)     4 OHH  (46, choked by CHH)
 *   1 SNARE (38, 40)     5 LTOM (41, 43, 45)
 *   2 CLAP  (39)         6 HTOM (47, 48, 50)
 *   3 CHH   (42, 44)     7 PERC (37, 56)
 *   Fallback for all other MIDI notes: ((note - 36) & 7)
 */

static const char *const N_DRUM_KIT[] = {"808", "909", "ELECTRO", "CHIP"};
enum {
    DK_808 = 0,
    DK_909 = 1,
    DK_ELECTRO = 2,
    DK_CHIP = 3
};

enum {
    DL_KICK = 0,
    DL_SNARE = 1,
    DL_CLAP = 2,
    DL_CHH = 3,
    DL_OHH = 4,
    DL_LTOM = 5,
    DL_HTOM = 6,
    DL_PERC = 7
};

/* Classic 6-oscillator inharmonic metallic cymbal base frequencies (Hz). */
static const float DRUM_METAL_HZ[6] = {
    205.3f, 304.4f, 369.6f, 522.7f, 540.0f, 800.0f
};

static uint8_t drum_map_note(uint8_t note, int8_t *semi_off_out)
{
    int8_t off = 0;
    uint8_t lane;
    switch (note) {
    case 35: lane = DL_KICK;  off = -1; break;
    case 36: lane = DL_KICK;  off =  0; break;
    case 38: lane = DL_SNARE; off =  0; break;
    case 40: lane = DL_SNARE; off =  2; break;
    case 39: lane = DL_CLAP;  off =  0; break;
    case 42: lane = DL_CHH;   off =  0; break;
    case 44: lane = DL_CHH;   off = -2; break;
    case 46: lane = DL_OHH;   off =  0; break;
    case 41: lane = DL_LTOM;  off = -3; break;
    case 43: lane = DL_LTOM;  off =  0; break;
    case 45: lane = DL_LTOM;  off =  3; break;
    case 47: lane = DL_HTOM;  off = -3; break;
    case 48: lane = DL_HTOM;  off =  0; break;
    case 50: lane = DL_HTOM;  off =  3; break;
    case 37: lane = DL_PERC;  off = -5; break; /* rimshot */
    case 56: lane = DL_PERC;  off =  0; break; /* cowbell */
    default:
        lane = (uint8_t)(((int32_t)note - 36) & 7);
        off = 0;
        break;
    }
    if (semi_off_out) {
        *semi_off_out = off;
    }
    return lane;
}

static inline uint32_t drum_xorshift(uint32_t *st)
{
    uint32_t x = *st;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    *st = x;
    return x;
}

static inline float drum_noise_bi(drum_voice_ext_t *dv, int32_t kit)
{
    if (kit == DK_CHIP) {
        /* Clocked 15-bit LFSR chip noise for retro percussion. */
        dv->hold_phase += 0.35f;
        if (dv->hold_phase >= 1.0f) {
            uint32_t bit;
            dv->hold_phase -= 1.0f;
            bit = ((dv->lfsr >> 0) ^ (dv->lfsr >> 1)) & 1u;
            dv->lfsr = (dv->lfsr >> 1) | (bit << 14);
            dv->hold_val = (dv->lfsr & 1u) ? 0.85f : -0.85f;
        }
        return dv->hold_val;
    }
    return ((float)(drum_xorshift(&dv->rng) >> 9) * (1.0f / 4194304.0f)) - 1.0f;
}

static void drum_choke_voice(track_t *t, uint32_t ovi)
{
    voice_t *ov = &t->v[ovi];
    if (ov->active && ov->stage != 4u) {
        ov->stage = 4u;
        ov->gate = 0u;
        t->fade_rem[ovi] = STEAL_FADE_BLOCKS; /* 3 * 32 = 96 samples = 2.0 ms */
        t->fade_start[ovi] = t->last_amp[ovi];
        t->has_pending[ovi] = 0u;
    }
}

static void drum_note_on(track_t *t, voice_t *v)
{
    uint32_t pi = fl_part_idx(t);
    uint32_t vi = fl_voice_idx(t, v);
    drum_part_t *dp = &ext_mem[pi].drum;
    drum_voice_ext_t *dv = &dp->v[vi];
    int8_t semi_off = 0;
    uint8_t lane = drum_map_note(v->note, &semi_off);
    uint32_t k;

    /* Choke any other active voice on the exact same percussion lane,
     * AND choke active Open Hi-Hat (lane 4) whenever Closed Hi-Hat (lane 3) fires. */
    for (k = 0; k < NVOICE; k++) {
        if (k == vi || !t->v[k].active) {
            continue;
        }
        if (dp->v[k].lane == lane || (lane == DL_CHH && dp->v[k].lane == DL_OHH)) {
            drum_choke_voice(t, k);
        }
    }

    {
        int was_sounding = v->env_out > 0;
        float prev_ph0 = dv->ph[0];
        float prev_ph1 = dv->ph[1];
        float prev_lp = dv->lp_state;
        memset(dv, 0, sizeof(*dv));
        if (was_sounding) {
            dv->ph[0] = prev_ph0;
            dv->ph[1] = prev_ph1;
            dv->lp_state = prev_lp;
        }
    }
    dv->lane = lane;
    dv->note_semi_off = semi_off;
    dv->env_amp = 1.0f;
    dv->env_pitch = 1.0f;
    dv->env_fast = 1.0f;
    dv->env_noise = 1.0f;
    dv->sample_age = 0u;
    dv->rng = 0xD1B54A35u ^ ((uint32_t)(v->note + 1u) * 0x9E3779B9u) ^ (v->age * 0x85EBCA6Bu);
    if (dv->rng == 0u) {
        dv->rng = 1u;
    }
    dv->lfsr = 0x7FFFu;
}

static int drum_done(track_t *t, voice_t *v)
{
    uint32_t pi = fl_part_idx(t);
    uint32_t vi = fl_voice_idx(t, v);
    const drum_voice_ext_t *dv = &ext_mem[pi].drum.v[vi];
    float max_e = dv->env_amp > dv->env_noise ? dv->env_amp : dv->env_noise;
    /* Keep voice rank accurate for host voice-steal selection. */
    v->env = (int32_t)(fl_clampf(max_e, 0.0f, 1.0f) * (float)(1 << 24));
    if (dv->lane == DL_CLAP && dv->sample_age < 2400u) {
        return 0;
    }
    return max_e < 0.00025f ? 1 : 0;
}

static void drum_render(track_t *t, voice_t *v, int32_t *out, uint32_t n, const vmod_t *m)
{
    const int16_t *p = t->p;
    uint32_t pi = fl_part_idx(t);
    uint32_t vi = fl_voice_idx(t, v);
    drum_voice_ext_t *dv = &ext_mem[pi].drum.v[vi];

    int32_t kit = clamp(p[P_E0], 0, 3);
    float lfo_pitch_semi = (float)(m->pitch16 - v->pitch16) * (1.0f / 16.0f);
    float tune_semi = (float)clamp(p[P_E1], -24, 24) + (float)dv->note_semi_off + lfo_pitch_semi;
    float tune_mul = fl_exp2f(tune_semi * (1.0f / 12.0f));
    float decay_norm = (float)clamp(p[P_E2], 0, 127) * (1.0f / 127.0f);
    float snap_norm = (float)clamp(p[P_E3], 0, 127) * (1.0f / 127.0f);
    float punch_norm = (float)clamp(p[P_E4], 0, 127) * (1.0f / 127.0f);
    int32_t tone_q8 = ((int32_t)clamp(p[P_E5], 0, 127) << 8) + m->cutoff;
    float tone_norm = fl_clampf((float)tone_q8 * (1.0f / 32512.0f), 0.0f, 1.0f);
    float hatdc_norm = (float)clamp(p[P_E6], 0, 127) * (1.0f / 127.0f);
    float drive_norm = (float)clamp(p[P_E7], 0, 127) * (1.0f / 127.0f);

    float drive_gain = 1.0f + punch_norm * 0.85f + drive_norm * 2.4f;
    float lp_cut_hz = 450.0f * fl_exp2f(tone_norm * 5.2f);
    if (lp_cut_hz > 20000.0f) {
        lp_cut_hz = 20000.0f;
    }
    float lp_g = fl_clampf(1.0f - fl_exp2f(-1.442695f * (6.2831853f * lp_cut_hz / (float)FS)), 0.04f, 0.99f);

    /* Per-voice decay multipliers per sample at 48 kHz. */
    float amp_mul = 0.999f;
    float pitch_mul = 0.996f;
    float fast_mul = 0.990f;
    float noise_mul = 0.998f;

    switch (dv->lane) {
    case DL_KICK: {
        float body_sec = (kit == DK_808 ? 0.16f : 0.09f) * fl_exp2f(decay_norm * 2.4f);
        amp_mul = fl_exp2f(-1.442695f / (body_sec * (float)FS));
        pitch_mul = fl_exp2f(-1.442695f / ((0.016f + 0.024f * punch_norm) * (float)FS));
        fast_mul = fl_exp2f(-1.442695f / (0.0038f * (float)FS));
        noise_mul = fast_mul;
        break;
    }
    case DL_SNARE: {
        float body_sec = 0.045f + 0.085f * decay_norm;
        float wire_sec = (kit == DK_909 ? 0.11f : 0.075f) * fl_exp2f(decay_norm * 1.9f);
        amp_mul = fl_exp2f(-1.442695f / (body_sec * (float)FS));
        pitch_mul = fl_exp2f(-1.442695f / (0.012f * (float)FS));
        fast_mul = fl_exp2f(-1.442695f / (0.005f * (float)FS));
        noise_mul = fl_exp2f(-1.442695f / (wire_sec * (float)FS));
        break;
    }
    case DL_CLAP: {
        float tail_sec = 0.08f * fl_exp2f(decay_norm * 2.1f);
        amp_mul = fl_exp2f(-1.442695f / (0.0095f * (float)FS)); /* 11 ms micro-burst decay */
        noise_mul = fl_exp2f(-1.442695f / (tail_sec * (float)FS));
        break;
    }
    case DL_CHH: {
        float chh_sec = 0.018f + 0.075f * hatdc_norm * hatdc_norm;
        amp_mul = fl_exp2f(-1.442695f / (chh_sec * (float)FS));
        noise_mul = amp_mul;
        break;
    }
    case DL_OHH: {
        float ohh_sec = 0.11f * fl_exp2f(hatdc_norm * 2.8f);
        amp_mul = fl_exp2f(-1.442695f / (ohh_sec * (float)FS));
        noise_mul = amp_mul;
        break;
    }
    case DL_LTOM:
    case DL_HTOM: {
        float tom_sec = 0.085f * fl_exp2f(decay_norm * 2.0f);
        amp_mul = fl_exp2f(-1.442695f / (tom_sec * (float)FS));
        pitch_mul = fl_exp2f(-1.442695f / (0.028f * (float)FS));
        fast_mul = fl_exp2f(-1.442695f / (0.004f * (float)FS));
        noise_mul = fast_mul;
        break;
    }
    default: { /* DL_PERC */
        float perc_sec = (dv->note_semi_off < 0 ? 0.032f : 0.065f) * fl_exp2f(decay_norm * 1.7f);
        amp_mul = fl_exp2f(-1.442695f / (perc_sec * (float)FS));
        fast_mul = fl_exp2f(-1.442695f / (0.006f * (float)FS));
        noise_mul = amp_mul;
        break;
    }
    }

    uint32_t i;
    for (i = 0; i < n; i++) {
        float s = 0.0f;

        switch (dv->lane) {
        case DL_KICK: {
            float base_hz = (kit == DK_909 ? 54.0f : (kit == DK_ELECTRO ? 50.0f : 46.5f)) * tune_mul;
            float sweep_hz = base_hz * (1.0f
                + dv->env_pitch * (1.6f + 3.2f * punch_norm)
                + dv->env_fast * (3.0f + 7.0f * snap_norm));
            float body = fl_sin2pi(dv->ph[0]);
            if (kit == DK_CHIP) {
                /* 4-bit quantized triangle/sine bass kick */
                body = (float)((int32_t)(body * 8.0f)) * (1.0f / 8.0f);
            }
            float click = drum_noise_bi(dv, kit) * dv->env_fast * (0.18f + 0.55f * snap_norm);
            dv->ph[0] = fl_wrap01(dv->ph[0] + sweep_hz * (1.0f / (float)FS));
            s = body * dv->env_amp * 1.15f + click;
            break;
        }

        case DL_SNARE: {
            float f1 = (kit == DK_909 ? 188.0f : 172.0f) * tune_mul * (1.0f + 0.75f * dv->env_pitch);
            float f2 = f1 * 1.78f;
            float m1 = fl_sin2pi(dv->ph[0]);
            float m2 = fl_sin2pi(dv->ph[1]);
            float nz = drum_noise_bi(dv, kit);
            /* Crisp snare-wire high-passed/band-passed noise */
            float hp = nz - dv->hp_x1 + 0.84f * dv->hp_y1;
            dv->hp_x1 = nz;
            dv->hp_y1 = hp;

            dv->ph[0] = fl_wrap01(dv->ph[0] + f1 * (1.0f / (float)FS));
            dv->ph[1] = fl_wrap01(dv->ph[1] + f2 * (1.0f / (float)FS));
            s = (m1 * 0.68f + m2 * 0.36f) * dv->env_amp * (0.65f + 0.45f * punch_norm)
              + hp * dv->env_noise * (0.35f + 0.85f * snap_norm);
            break;
        }

        case DL_CLAP: {
            /* 3 staggered 11 ms micro-bursts (0, 528, 1056 samples) + diffuse tail. */
            if (dv->sample_age == 528u || dv->sample_age == 1056u || dv->sample_age == 1584u) {
                dv->env_amp = 0.88f;
            }
            float nz = drum_noise_bi(dv, kit);
            /* Resonant ~1.25 kHz bandpass SVF for classic handclap body */
            float g = 0.16f + 0.14f * tone_norm;
            float k_damp = 0.55f;
            float v3 = nz - dv->bp_ic2;
            float v1 = (dv->bp_ic1 + g * v3) / (1.0f + g * (g + k_damp));
            float v2 = dv->bp_ic2 + g * v1;
            dv->bp_ic1 = 2.0f * v1 - dv->bp_ic1;
            dv->bp_ic2 = 2.0f * v2 - dv->bp_ic2;

            float env_c = (dv->sample_age < 1700u ? dv->env_amp * (0.55f + 0.65f * snap_norm) : 0.0f)
                        + dv->env_noise * 0.48f;
            s = v1 * env_c * 1.55f;
            break;
        }

        case DL_CHH:
        case DL_OHH: {
            float metal = 0.0f;
            uint32_t mo;
            float ratio_scale = (kit == DK_909 ? 1.12f : 1.0f) * tune_mul;
            for (mo = 0; mo < 6u; mo++) {
                float cps = (DRUM_METAL_HZ[mo] * ratio_scale) * (1.0f / (float)FS);
                if (cps > 0.45f) {
                    cps = 0.45f;
                }
                dv->ph[mo] = fl_wrap01(dv->ph[mo] + cps);
                metal += (dv->ph[mo] < 0.5f ? 0.18f : -0.18f);
            }
            if (kit != DK_808) {
                metal = metal * 0.72f + drum_noise_bi(dv, kit) * 0.42f;
            }
            /* Steep metallic high-pass filter (~6.5 kHz) */
            float hp1 = metal - dv->hp_x1 + 0.25f * dv->hp_y1;
            dv->hp_x1 = metal;
            dv->hp_y1 = hp1;
            s = hp1 * dv->env_amp * 0.95f;
            break;
        }

        case DL_LTOM:
        case DL_HTOM: {
            float base_hz = (dv->lane == DL_LTOM ? 104.0f : 182.0f) * tune_mul;
            float f_hz = base_hz * (1.0f + dv->env_pitch * (0.55f + 1.35f * snap_norm));
            float body = fl_sin2pi(dv->ph[0]) + 0.22f * fl_sin2pi(dv->ph[1]) * dv->env_fast;
            float stick = drum_noise_bi(dv, kit) * dv->env_fast * (0.12f + 0.35f * snap_norm);
            dv->ph[0] = fl_wrap01(dv->ph[0] + f_hz * (1.0f / (float)FS));
            dv->ph[1] = fl_wrap01(dv->ph[1] + (f_hz * 1.58f) * (1.0f / (float)FS));
            s = body * dv->env_amp * 1.05f + stick;
            break;
        }

        default: { /* DL_PERC: rimshot (note 37 / semi_off < 0) or 808/FM cowbell */
            if (dv->note_semi_off < 0 || kit == DK_ELECTRO) {
                /* Resonant woody/metallic rimshot */
                float f1 = 460.0f * tune_mul;
                float f2 = 1680.0f * tune_mul;
                float rim = fl_sin2pi(dv->ph[0]) * 0.65f
                          + fl_sin2pi(dv->ph[1] + fl_sin2pi(dv->ph[0]) * 0.45f) * 0.55f * dv->env_fast;
                dv->ph[0] = fl_wrap01(dv->ph[0] + f1 * (1.0f / (float)FS));
                dv->ph[1] = fl_wrap01(dv->ph[1] + f2 * (1.0f / (float)FS));
                s = rim * dv->env_amp * 1.1f;
            } else {
                /* Dual square 540 Hz + 800 Hz bandpass cowbell */
                float f1 = 540.0f * tune_mul * (1.0f / (float)FS);
                float f2 = 800.0f * tune_mul * (1.0f / (float)FS);
                dv->ph[0] = fl_wrap01(dv->ph[0] + f1);
                dv->ph[1] = fl_wrap01(dv->ph[1] + f2);
                float sq = (dv->ph[0] < 0.5f ? 0.5f : -0.5f) + (dv->ph[1] < 0.5f ? 0.5f : -0.5f);
                float g = 0.11f;
                float v3 = sq - dv->bp_ic2;
                float v1 = (dv->bp_ic1 + g * v3) / (1.0f + g * (g + 0.42f));
                float v2 = dv->bp_ic2 + g * v1;
                dv->bp_ic1 = 2.0f * v1 - dv->bp_ic1;
                dv->bp_ic2 = 2.0f * v2 - dv->bp_ic2;
                s = v1 * (dv->env_amp * 0.85f + dv->env_fast * 0.45f) * 1.2f;
            }
            break;
        }
        }

        dv->sample_age++;
        dv->env_amp *= amp_mul;
        dv->env_pitch *= pitch_mul;
        dv->env_fast *= fast_mul;
        dv->env_noise *= noise_mul;

        if (dv->lane != DL_CHH && dv->lane != DL_OHH) {
            dv->lp_state += lp_g * (s - dv->lp_state);
            s = dv->lp_state;
        } else if (tone_norm < 0.85f) {
            /* Gentle high-end taming on hats when TONE is turned down. */
            dv->lp_state += lp_g * (s - dv->lp_state);
            s = s * tone_norm + dv->lp_state * (1.0f - tone_norm);
        }

        {
            float sat = fl_tanhf(s * drive_gain);
            int32_t s_q15 = (int32_t)(sat * 32767.0f);
            out[i] += voice_amp(s_q15, m, i) * 2;
        }
    }
}

static const preset_t DRUM_PRESETS[] = {
    {"ANALOG 808", {0,  0, 74, 58, 66,  86, 62, 22}, {0, 64, 127, 40}, 0, 0},
    {"CLUB 909",   {1,  2, 60, 78, 78,  98, 68, 36}, {0, 64, 127, 40}, 0, 0},
    {"ELECTRO",    {2, -2, 66, 88, 72,  92, 54, 42}, {0, 64, 127, 40}, 0, 0},
    {"CHIP KIT",   {3,  0, 52, 74, 52, 106, 48, 18}, {0, 64, 127, 40}, 0, 0},
    {"CRUNCH KIT", {1, -4, 68, 84, 94,  78, 60, 96}, {0, 64, 127, 40}, 0, 0},
};

static const engine_t ENG_DRUM = {
    .name = "DRUM",
    .page_title = {"KIT", "SHAPE"},
    .edit = {
        {"KIT",   F_ENUM,    0,   3,  0, N_DRUM_KIT},
        {"TUNE",  F_SEMI,  -24,  24,  0, 0, "st"},
        {"DECAY", F_PCT,     0, 127, 64},
        {"SNAP",  F_PCT,     0, 127, 64},
        {"PUNCH", F_PCT,     0, 127, 60},
        {"TONE",  F_CUTOFF,  0, 127, 88},
        {"HATDC", F_PCT,     0, 127, 62},
        {"DRIVE", F_PCT,     0, 127, 24},
    },
    .presets = DRUM_PRESETS,
    .npresets = NELEM(DRUM_PRESETS),
    .knob = {P_E1, P_E2, P_E3, P_E7},
    .poly = 8,
    .oneshot = 1,
    .ownenv = 1,
    .note_on = drum_note_on,
    .render = drum_render,
    .done = drum_done,
};
