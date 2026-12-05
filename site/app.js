// SPDX-License-Identifier: MIT
// Interactive browser controller for the agent-felucca GitHub Pages showcase

import { encodeFloat32WavBlob, loadBrowserWasmHost, SAMPLE_RATE } from './wasm-browser.js';

const FILTER_TYPES = ['lp', 'bp', 'hp'];
const KEYBOARD_NOTES = [
  { midi: 60, name: 'C4', key: 'a', sharp: false },
  { midi: 61, name: 'C#4', key: 'w', sharp: true },
  { midi: 62, name: 'D4', key: 's', sharp: false },
  { midi: 63, name: 'D#4', key: 'e', sharp: true },
  { midi: 64, name: 'E4', key: 'd', sharp: false },
  { midi: 65, name: 'F4', key: 'f', sharp: false },
  { midi: 66, name: 'F#4', key: 't', sharp: true },
  { midi: 67, name: 'G4', key: 'g', sharp: false },
  { midi: 68, name: 'G#4', key: 'y', sharp: true },
  { midi: 69, name: 'A4', key: 'h', sharp: false },
  { midi: 70, name: 'A#4', key: 'u', sharp: true },
  { midi: 71, name: 'B4', key: 'j', sharp: false },
  { midi: 72, name: 'C5', key: 'k', sharp: false },
];

const reducedMotion =
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// DOM refs
const statusBanner = document.getElementById('global-status');
const masterLed = document.getElementById('master-led');
const masterStateEl = document.getElementById('master-state');
const masterTitleEl = document.getElementById('master-title');
const masterClockEl = document.getElementById('master-clock');
const masterScopeCanvas = document.getElementById('master-scope');
const btnStop = document.getElementById('btn-stop');
const btnScopeMode = document.getElementById('btn-scope-mode');
const scopeModeLabel = document.getElementById('scope-mode-label');
const masterVolumeEl = document.getElementById('master-volume');

const labEngineTabs = document.getElementById('lab-engine-tabs');
const labPresetSelect = document.getElementById('lab-preset-select');
const labKeyboard = document.getElementById('lab-keyboard');
const labParamGrid = document.getElementById('lab-param-grid');
const labAmpGrid = document.getElementById('lab-amp-grid');
const labVoiceGrid = document.getElementById('lab-voice-grid');
const labPatchJson = document.getElementById('lab-patch-json');
const labEngineSummary = document.getElementById('lab-engine-summary');
const labRenderMsEl = document.getElementById('lab-render-ms');
const labPeakDbEl = document.getElementById('lab-peak-db');
const btnCopyPatch = document.getElementById('btn-copy-patch');
const btnDownloadPatch = document.getElementById('btn-download-patch');
const btnDownloadWav = document.getElementById('btn-download-wav');

const patternGrid = document.getElementById('pattern-grid');
const spotlightGrid = document.getElementById('spotlight-grid');

// Audio state
let audioCtx = null;
let masterGain = null;
let analyser = null;
let activeBufferSource = null;
let activeAudioEl = null;
let activeTrackCard = null;
let activeBufferStartTime = 0;
let activeBufferDuration = 0;
let scopeMode = 'both'; // 'both' | 'scope' | 'fft'
let rafId = 0;

/** @type {WeakMap<HTMLAudioElement, MediaElementAudioSourceNode>} */
const mediaSourceMap = new WeakMap();

/** @type {Map<HTMLAudioElement, { card: HTMLElement, playBtn: HTMLButtonElement, canvas: HTMLCanvasElement, peaks: number[], title: string }>} */
const trackControllers = new Map();

// WASM & Patch Lab state
let wasmHost = null;
let labState = null;
let labDynamicParams = [];
let lastLabRender = null;

function showError(msg) {
  if (!statusBanner) return;
  statusBanner.textContent = msg;
  statusBanner.hidden = false;
}

function clearError() {
  if (!statusBanner) return;
  statusBanner.textContent = '';
  statusBanner.hidden = true;
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function ensureAudioGraph() {
  if (!audioCtx) {
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextCtor) {
      throw new Error('Web Audio API is unavailable in this browser.');
    }
    audioCtx = new AudioContextCtor();
    masterGain = audioCtx.createGain();
    masterGain.gain.value = Number(masterVolumeEl?.value ?? 85) / 100;
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.78;
    masterGain.connect(analyser);
    analyser.connect(audioCtx.destination);
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return { audioCtx, masterGain, analyser };
}

function setMasterStatus(playing, stateLabel, title, currentSec = 0, durationSec = 0) {
  if (masterLed) masterLed.classList.toggle('is-playing', playing);
  if (masterStateEl) masterStateEl.textContent = stateLabel;
  if (masterTitleEl) masterTitleEl.textContent = title;
  if (masterClockEl) masterClockEl.textContent = `${formatTime(currentSec)} / ${formatTime(durationSec)}`;
}

function stopAllPlayback() {
  if (activeBufferSource) {
    try {
      activeBufferSource.onended = null;
      activeBufferSource.stop();
      activeBufferSource.disconnect();
    } catch {
      // ignore already stopped source
    }
    activeBufferSource = null;
    activeBufferDuration = 0;
  }

  if (activeAudioEl) {
    activeAudioEl.pause();
    const ctrl = trackControllers.get(activeAudioEl);
    if (ctrl) {
      ctrl.playBtn.textContent = 'Play';
      ctrl.playBtn.classList.remove('is-active');
      ctrl.card.classList.remove('is-playing');
      drawTrackWaveform(ctrl.canvas, ctrl.peaks, activeAudioEl.duration ? activeAudioEl.currentTime / activeAudioEl.duration : 0);
    }
    activeAudioEl = null;
    activeTrackCard = null;
  }

  setMasterStatus(false, 'STANDBY', 'Select a pattern or trigger the Patch Lab', 0, 0);
  drawScopeFrame();
}

// ---------- Oscilloscope & FFT Canvas ----------

function drawScopeFrame() {
  if (!masterScopeCanvas) return;
  const ctx = masterScopeCanvas.getContext('2d');
  if (!ctx) return;

  const w = masterScopeCanvas.width;
  const h = masterScopeCanvas.height;

  ctx.fillStyle = '#090d11';
  ctx.fillRect(0, 0, w, h);

  // Subtle oscilloscope graticule
  ctx.strokeStyle = 'rgba(84, 202, 214, 0.13)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  for (let gx = 1; gx < 8; gx++) {
    const x = Math.round((w / 8) * gx) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
  }
  ctx.stroke();

  const isPlaying = Boolean(activeBufferSource || (activeAudioEl && !activeAudioEl.paused));

  if (!analyser || !isPlaying) {
    // If we have a recent Patch Lab render, plot its static silhouette in dim amber
    if (lastLabRender && lastLabRender.left.length > 0) {
      const data = lastLabRender.left;
      const step = Math.max(1, Math.floor(data.length / w));
      ctx.strokeStyle = 'rgba(243, 184, 67, 0.48)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      for (let x = 0; x < w; x++) {
        const sample = data[Math.min(data.length - 1, x * step)];
        const y = h * 0.5 - sample * (h * 0.42);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    return;
  }

  if (scopeMode === 'both' || scopeMode === 'fft') {
    const bins = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(bins);
    const barCount = 48;
    const barGap = 2;
    const barW = Math.max(2, (w - barGap * (barCount - 1)) / barCount);
    ctx.fillStyle = scopeMode === 'fft' ? 'rgba(84, 202, 214, 0.78)' : 'rgba(84, 202, 214, 0.28)';
    for (let i = 0; i < barCount; i++) {
      // Logarithmic-ish bin spacing for musical readability
      const binIndex = Math.min(bins.length - 1, Math.floor(Math.pow(i / barCount, 1.6) * (bins.length * 0.65)));
      const amp = bins[binIndex] / 255;
      const barH = Math.max(2, amp * (h - 8));
      const x = i * (barW + barGap);
      ctx.fillRect(x, h - barH, barW, barH);
    }
  }

  if (scopeMode === 'both' || scopeMode === 'scope') {
    const wave = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(wave);
    ctx.strokeStyle = '#f3b843';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < wave.length; i++) {
      const v = (wave[i] - 128) / 128;
      const x = (i / (wave.length - 1)) * w;
      const y = h * 0.5 - v * (h * 0.43);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

function tickVisualizer() {
  if (activeAudioEl && !activeAudioEl.paused) {
    const ctrl = trackControllers.get(activeAudioEl);
    const dur = Number.isFinite(activeAudioEl.duration) ? activeAudioEl.duration : 0;
    const cur = activeAudioEl.currentTime || 0;
    if (ctrl) {
      drawTrackWaveform(ctrl.canvas, ctrl.peaks, dur > 0 ? cur / dur : 0);
      setMasterStatus(true, 'PLAYING', ctrl.title, cur, dur);
    }
  } else if (activeBufferSource && audioCtx && activeBufferDuration > 0) {
    const elapsed = Math.min(activeBufferDuration, Math.max(0, audioCtx.currentTime - activeBufferStartTime));
    if (masterClockEl) {
      masterClockEl.textContent = `${formatTime(elapsed)} / ${formatTime(activeBufferDuration)}`;
    }
  }

  drawScopeFrame();

  const stillPlaying = Boolean(activeBufferSource || (activeAudioEl && !activeAudioEl.paused));
  if (stillPlaying && !reducedMotion) {
    rafId = window.requestAnimationFrame(tickVisualizer);
  } else {
    rafId = 0;
  }
}

function kickVisualizer() {
  if (!rafId) {
    if (reducedMotion) {
      drawScopeFrame();
    } else {
      rafId = window.requestAnimationFrame(tickVisualizer);
    }
  }
}

function drawTrackWaveform(canvas, peaks, progress = 0) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.fillStyle = '#0e1318';
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  ctx.stroke();

  const count = Array.isArray(peaks) && peaks.length > 0 ? peaks.length : 1;
  const barW = Math.max(2, w / count - 1);
  const clamped = Math.max(0, Math.min(1, progress));
  const playX = clamped * w;

  for (let i = 0; i < count; i++) {
    const amp = Math.max(0.05, Math.min(1, Number(peaks[i] ?? 0.08)));
    const barH = amp * (h - 8);
    const x = (i / count) * w;
    const y = (h - barH) / 2;
    ctx.fillStyle = x <= playX && clamped > 0 ? '#f3b843' : '#4a5c6d';
    ctx.fillRect(x, y, barW, barH);
  }

  if (clamped > 0 && clamped < 1) {
    ctx.fillStyle = '#54cad6';
    ctx.fillRect(Math.round(playX), 0, 2, h);
  }
}

// ---------- Patch Lab Helpers ----------

function createDefaultLabState(engineIndex, presetIndex = 0) {
  const eng = wasmHost.engines[engineIndex];
  const preset = eng.presets[presetIndex] ?? eng.presets[0];
  return {
    engineIndex: eng.index,
    engineId: eng.id,
    engineName: eng.name,
    presetIndex: preset ? preset.index : -1,
    presetName: preset ? preset.name : null,
    params: preset ? [...preset.params] : eng.params.map((p) => p.def),
    amp: {
      attack: preset ? preset.env[0] : 2,
      decay: preset ? preset.env[1] : 48,
      sustain: preset ? preset.env[2] : 64,
      release: preset ? preset.env[3] : 32,
    },
    filterTypeIndex: 0,
    fenv: preset ? preset.fenv : 0,
    mono: preset ? Boolean(preset.mono) : false,
    gainDb: 2,
  };
}

function formatParamValue(desc, rawVal) {
  if (desc.fmt === 'enum' && Array.isArray(desc.names)) {
    const idx = Math.round(rawVal) - desc.min;
    if (idx >= 0 && idx < desc.names.length) return desc.names[idx];
  }
  if (desc.unit) return `${rawVal} ${desc.unit}`;
  if (desc.fmt === 'semi') return rawVal > 0 ? `+${rawVal} st` : `${rawVal} st`;
  return String(rawVal);
}

function buildPatchDocument() {
  const paramsObj = {};
  for (let i = 0; i < labDynamicParams.length && i < 8; i++) {
    const desc = labDynamicParams[i];
    const val = labState.params[i];
    if (desc.fmt === 'enum' && Array.isArray(desc.names)) {
      const idx = Math.round(val) - desc.min;
      paramsObj[desc.label] = idx >= 0 && idx < desc.names.length ? desc.names[idx] : val;
    } else {
      paramsObj[desc.label] = val;
    }
  }

  const doc = {
    schema: 'felucca/patch@1',
    name: `${labState.engineName} — ${labState.presetName || 'Custom Lab'}`,
    engine: labState.engineName,
  };
  if (labState.presetName) {
    doc.preset = labState.presetName;
  }
  doc.params = paramsObj;
  doc.amp = { ...labState.amp };
  doc.filterType = FILTER_TYPES[labState.filterTypeIndex] ?? 'lp';
  doc.fenv = labState.fenv;
  doc.mono = labState.mono;
  doc.gainDb = labState.gainDb;
  doc.preview = {
    notes: ['C4', 'E4', 'G4', 'B4'],
    bpm: 120,
  };
  return doc;
}

function updateLabJson() {
  if (!labPatchJson || !labState) return;
  labPatchJson.textContent = JSON.stringify(buildPatchDocument(), null, 2);
}

function renderLabControls() {
  if (!wasmHost || !labState) return;
  labDynamicParams = wasmHost.getDynamicParams(labState);

  // Clamp params into dynamic ranges cleanly
  for (let i = 0; i < labDynamicParams.length && i < 8; i++) {
    const d = labDynamicParams[i];
    if (labState.params[i] < d.min) labState.params[i] = d.min;
    if (labState.params[i] > d.max) labState.params[i] = d.max;
  }

  if (labEngineSummary) {
    const eng = wasmHost.engines[labState.engineIndex];
    labEngineSummary.textContent = `${eng.name} · ${eng.presets.length} presets · max ${eng.poly} voices`;
  }

  // Render 8 dynamic knobs
  if (labParamGrid) {
    labParamGrid.innerHTML = '';
    labDynamicParams.forEach((desc, slot) => {
      const cell = document.createElement('div');
      cell.className = 'param-cell';

      const top = document.createElement('div');
      top.className = 'param-top';

      const lbl = document.createElement('label');
      lbl.className = 'param-label';
      lbl.htmlFor = `lab-param-${slot}`;
      lbl.textContent = `E${slot} · ${desc.label}`;

      const valBadge = document.createElement('span');
      valBadge.className = 'param-val';
      valBadge.textContent = formatParamValue(desc, labState.params[slot]);

      top.append(lbl, valBadge);

      const input = document.createElement('input');
      input.type = 'range';
      input.id = `lab-param-${slot}`;
      input.min = String(desc.min);
      input.max = String(desc.max);
      input.step = '1';
      input.value = String(labState.params[slot]);

      input.addEventListener('input', () => {
        const nextVal = Number(input.value);
        labState.params[slot] = nextVal;
        valBadge.textContent = formatParamValue(desc, nextVal);
        // Mode parameters (E0 on ANALOG/LOFI/NOISE, E1 on NOISE) can dynamically rename other slots
        if (slot === 0 || (labState.engineId === 'noise' && slot === 1)) {
          renderLabControls();
        } else {
          updateLabJson();
        }
      });

      const hints = document.createElement('div');
      hints.className = 'param-range-hint';
      const minText = desc.fmt === 'enum' && desc.names?.[0] ? desc.names[0] : String(desc.min);
      const maxText =
        desc.fmt === 'enum' && desc.names?.length ? desc.names[desc.names.length - 1] : String(desc.max);
      hints.innerHTML = `<span>${minText}</span><span>${maxText}</span>`;

      cell.append(top, input, hints);
      labParamGrid.append(cell);
    });
  }

  // Amp ADSR sliders
  if (labAmpGrid) {
    labAmpGrid.innerHTML = '';
    const ampDefs = [
      { key: 'attack', label: 'ATK' },
      { key: 'decay', label: 'DEC' },
      { key: 'sustain', label: 'SUS' },
      { key: 'release', label: 'REL' },
    ];
    for (const def of ampDefs) {
      const wrap = document.createElement('label');
      wrap.className = 'mini-slider';
      const head = document.createElement('span');
      head.className = 'mini-slider-head';
      const valSpan = document.createElement('span');
      valSpan.textContent = String(labState.amp[def.key]);
      head.append(document.createTextNode(def.label), valSpan);

      const range = document.createElement('input');
      range.type = 'range';
      range.min = '0';
      range.max = '127';
      range.value = String(labState.amp[def.key]);
      range.addEventListener('input', () => {
        labState.amp[def.key] = Number(range.value);
        valSpan.textContent = range.value;
        updateLabJson();
      });

      wrap.append(head, range);
      labAmpGrid.append(wrap);
    }
  }

  // Voice & Filter controls
  if (labVoiceGrid) {
    labVoiceGrid.innerHTML = '';

    // Filter Env
    const fenvWrap = document.createElement('label');
    fenvWrap.className = 'mini-slider';
    const fenvHead = document.createElement('span');
    fenvHead.className = 'mini-slider-head';
    const fenvVal = document.createElement('span');
    fenvVal.textContent = String(labState.fenv);
    fenvHead.append(document.createTextNode('FENV'), fenvVal);
    const fenvRange = document.createElement('input');
    fenvRange.type = 'range';
    fenvRange.min = '-64';
    fenvRange.max = '63';
    fenvRange.value = String(labState.fenv);
    fenvRange.addEventListener('input', () => {
      labState.fenv = Number(fenvRange.value);
      fenvVal.textContent = fenvRange.value;
      updateLabJson();
    });
    fenvWrap.append(fenvHead, fenvRange);

    // Filter Type
    const ftWrap = document.createElement('label');
    ftWrap.className = 'mini-slider';
    const ftHead = document.createElement('span');
    ftHead.className = 'mini-slider-head';
    const ftVal = document.createElement('span');
    ftVal.textContent = FILTER_TYPES[labState.filterTypeIndex].toUpperCase();
    ftHead.append(document.createTextNode('FILT'), ftVal);
    const ftRange = document.createElement('input');
    ftRange.type = 'range';
    ftRange.min = '0';
    ftRange.max = '2';
    ftRange.step = '1';
    ftRange.value = String(labState.filterTypeIndex);
    ftRange.addEventListener('input', () => {
      labState.filterTypeIndex = Number(ftRange.value);
      ftVal.textContent = FILTER_TYPES[labState.filterTypeIndex].toUpperCase();
      updateLabJson();
    });
    ftWrap.append(ftHead, ftRange);

    // Gain dB
    const gainWrap = document.createElement('label');
    gainWrap.className = 'mini-slider';
    const gainHead = document.createElement('span');
    gainHead.className = 'mini-slider-head';
    const gainVal = document.createElement('span');
    gainVal.textContent = `${labState.gainDb}dB`;
    gainHead.append(document.createTextNode('GAIN'), gainVal);
    const gainRange = document.createElement('input');
    gainRange.type = 'range';
    gainRange.min = '-18';
    gainRange.max = '12';
    gainRange.step = '1';
    gainRange.value = String(labState.gainDb);
    gainRange.addEventListener('input', () => {
      labState.gainDb = Number(gainRange.value);
      gainVal.textContent = `${labState.gainDb}dB`;
      updateLabJson();
    });
    gainWrap.append(gainHead, gainRange);

    // Mono switch
    const monoBtn = document.createElement('button');
    monoBtn.type = 'button';
    monoBtn.className = 'hw-btn hw-switch mini-toggle-btn';
    monoBtn.setAttribute('aria-pressed', String(labState.mono));
    monoBtn.innerHTML = `<span class="hw-led" aria-hidden="true"></span><span>${labState.mono ? 'Mono' : 'Poly'}</span>`;
    monoBtn.addEventListener('click', () => {
      labState.mono = !labState.mono;
      monoBtn.setAttribute('aria-pressed', String(labState.mono));
      monoBtn.querySelector('span:last-child').textContent = labState.mono ? 'Mono' : 'Poly';
      updateLabJson();
    });

    labVoiceGrid.append(fenvWrap, ftWrap, gainWrap, monoBtn);
  }

  updateLabJson();
}

function selectLabEngine(engineIndex, presetIndex = 0) {
  if (!wasmHost) return;
  labState = createDefaultLabState(engineIndex, presetIndex);

  if (labEngineTabs) {
    for (const tab of labEngineTabs.querySelectorAll('.engine-tab')) {
      const idx = Number(tab.dataset.engineIndex);
      tab.setAttribute('aria-selected', String(idx === engineIndex));
    }
  }

  if (labPresetSelect) {
    const eng = wasmHost.engines[engineIndex];
    labPresetSelect.innerHTML = '';
    for (const preset of eng.presets) {
      const opt = document.createElement('option');
      opt.value = String(preset.index);
      opt.textContent = `${String(preset.index + 1).padStart(2, '0')} · ${preset.name}`;
      labPresetSelect.append(opt);
    }
    labPresetSelect.value = String(labState.presetIndex);
  }

  renderLabControls();
}

function buildMotifEvents(motif, singleMidi = 60) {
  const stepFrames = Math.round(SAMPLE_RATE * 0.145);
  const events = [];
  if (motif === 'note') {
    const gate = Math.round(SAMPLE_RATE * 0.55);
    events.push({ frame: 0, type: 'on', note: singleMidi, vel: 112 });
    events.push({ frame: gate, type: 'off', note: singleMidi });
    return { events, totalFrames: Math.round(SAMPLE_RATE * 1.4), label: `Note ${singleMidi}` };
  }
  if (motif === 'chord') {
    const chord = [60, 64, 67, 71];
    const gate = Math.round(SAMPLE_RATE * 1.15);
    for (const n of chord) {
      events.push({ frame: 0, type: 'on', note: n, vel: 94 });
      events.push({ frame: gate, type: 'off', note: n });
    }
    return { events, totalFrames: Math.round(SAMPLE_RATE * 2.2), label: 'Cmaj7 Chord' };
  }
  if (motif === 'arp') {
    const notes = [60, 64, 67, 71, 72, 71, 67, 64];
    notes.forEach((n, idx) => {
      const start = idx * stepFrames;
      events.push({ frame: start, type: 'on', note: n, vel: idx % 4 === 0 ? 114 : 96 });
      events.push({ frame: start + Math.round(stepFrames * 0.8), type: 'off', note: n });
    });
    return { events, totalFrames: notes.length * stepFrames + Math.round(SAMPLE_RATE * 0.75), label: 'Arp Run' };
  }
  // default: acid bassline motif
  const notes = [48, 48, 55, 51, 53, 55, 46, 43];
  notes.forEach((n, idx) => {
    const start = idx * stepFrames;
    events.push({ frame: start, type: 'on', note: n, vel: idx % 3 === 0 ? 118 : 94 });
    events.push({ frame: start + Math.round(stepFrames * 0.72), type: 'off', note: n });
  });
  return { events, totalFrames: notes.length * stepFrames + Math.round(SAMPLE_RATE * 0.7), label: 'Acid Line' };
}

function playLabSynthesis(motif, singleMidi = 60) {
  if (!wasmHost || !labState) return;
  try {
    clearError();
    stopAllPlayback();

    const t0 = performance.now();
    const { events, totalFrames, label } = buildMotifEvents(motif, singleMidi);
    const rendered = wasmHost.renderEvents(labState, events, totalFrames);
    const elapsedMs = performance.now() - t0;
    lastLabRender = rendered;

    if (labRenderMsEl) labRenderMsEl.textContent = `${elapsedMs.toFixed(1)} ms`;
    if (labPeakDbEl) labPeakDbEl.textContent = `PK ${rendered.peakDb.toFixed(1)} dB`;

    const { audioCtx: ctx, masterGain: gain } = ensureAudioGraph();
    const audioBuf = ctx.createBuffer(2, rendered.frames, rendered.sampleRate);
    audioBuf.copyToChannel(rendered.left, 0);
    audioBuf.copyToChannel(rendered.right, 1);

    const src = ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(gain);

    activeBufferSource = src;
    activeBufferStartTime = ctx.currentTime;
    activeBufferDuration = rendered.frames / rendered.sampleRate;

    const title = `${labState.engineName} · ${labState.presetName || 'Custom'} (${label})`;
    setMasterStatus(true, 'WASM LIVE', title, 0, activeBufferDuration);

    src.onended = () => {
      if (activeBufferSource === src) {
        activeBufferSource = null;
        activeBufferDuration = 0;
        setMasterStatus(false, 'STANDBY', title, 0, rendered.frames / rendered.sampleRate);
        drawScopeFrame();
      }
    };

    src.start();
    kickVisualizer();
  } catch (err) {
    showError(`Patch Lab render failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function loadRecipeIntoLab(recipe) {
  if (!wasmHost || !recipe || recipe.schema !== 'felucca/patch@1') return;
  const engIdx = wasmHost.engines.findIndex(
    (e) => e.id === String(recipe.engine).toLowerCase() || e.name.toLowerCase() === String(recipe.engine).toLowerCase(),
  );
  if (engIdx < 0) return;

  const eng = wasmHost.engines[engIdx];
  let presetIdx = 0;
  if (recipe.preset) {
    const found = eng.presets.findIndex((p) => p.name.toLowerCase() === String(recipe.preset).toLowerCase());
    if (found >= 0) presetIdx = found;
  }

  selectLabEngine(engIdx, presetIdx);

  if (recipe.amp) {
    if (typeof recipe.amp.attack === 'number') labState.amp.attack = recipe.amp.attack;
    if (typeof recipe.amp.decay === 'number') labState.amp.decay = recipe.amp.decay;
    if (typeof recipe.amp.sustain === 'number') labState.amp.sustain = recipe.amp.sustain;
    if (typeof recipe.amp.release === 'number') labState.amp.release = recipe.amp.release;
  }
  if (typeof recipe.fenv === 'number') labState.fenv = recipe.fenv;
  if (typeof recipe.mono === 'boolean') labState.mono = recipe.mono;
  if (typeof recipe.gainDb === 'number') labState.gainDb = Math.max(-18, Math.min(12, Math.round(recipe.gainDb)));
  if (typeof recipe.filterType === 'string') {
    const fIdx = FILTER_TYPES.indexOf(recipe.filterType.toLowerCase());
    if (fIdx >= 0) labState.filterTypeIndex = fIdx;
  }

  if (recipe.params && typeof recipe.params === 'object') {
    // Pass 1: apply E0 first so dynamic descriptors refresh for E1..E7
    for (let pass = 0; pass < 2; pass++) {
      const dyn = wasmHost.getDynamicParams(labState);
      for (const [k, raw] of Object.entries(recipe.params)) {
        const slot = dyn.findIndex(
          (d, i) => d.label.toLowerCase() === k.toLowerCase() || `e${i}` === k.toLowerCase(),
        );
        if (slot < 0) continue;
        if (pass === 0 && slot !== 0) continue;
        const desc = dyn[slot];
        if (typeof raw === 'string' && Array.isArray(desc.names)) {
          const enumIdx = desc.names.findIndex((n) => n.toLowerCase() === raw.toLowerCase());
          if (enumIdx >= 0) labState.params[slot] = desc.min + enumIdx;
        } else if (typeof raw === 'number' && Number.isFinite(raw)) {
          labState.params[slot] = Math.round(raw);
        }
      }
    }
  }

  renderLabControls();
  document.getElementById('patch-lab')?.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth' });
  playLabSynthesis('arp');
}

async function initPatchLab() {
  try {
    wasmHost = await loadBrowserWasmHost('./wasm/felucca.wasm');
  } catch (err) {
    showError(`Could not load ./wasm/felucca.wasm: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  // Build engine tabs
  if (labEngineTabs) {
    labEngineTabs.innerHTML = '';
    for (const eng of wasmHost.engines) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'engine-tab';
      btn.role = 'tab';
      btn.dataset.engineIndex = String(eng.index);
      btn.textContent = eng.name;
      btn.addEventListener('click', () => {
        selectLabEngine(eng.index, 0);
        playLabSynthesis('arp');
      });
      labEngineTabs.append(btn);
    }
  }

  if (labPresetSelect) {
    labPresetSelect.addEventListener('change', () => {
      selectLabEngine(labState.engineIndex, Number(labPresetSelect.value));
      playLabSynthesis('arp');
    });
  }

  // Build 1-octave keyboard
  if (labKeyboard) {
    labKeyboard.innerHTML = '';
    for (const item of KEYBOARD_NOTES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = item.sharp ? 'key-btn is-sharp' : 'key-btn';
      btn.dataset.midi = String(item.midi);
      btn.dataset.key = item.key;
      btn.innerHTML = `<span>${item.name}</span>`;
      btn.addEventListener('click', () => playLabSynthesis('note', item.midi));
      labKeyboard.append(btn);
    }
  }

  // Audition motif buttons
  for (const btn of document.querySelectorAll('[data-motif]')) {
    btn.addEventListener('click', () => {
      playLabSynthesis(btn.getAttribute('data-motif') || 'acid', 60);
    });
  }

  // Computer keyboard shortcuts for Patch Lab keys
  window.addEventListener('keydown', (ev) => {
    if (ev.repeat || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const tag = (ev.target && ev.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (ev.key === 'Escape') {
      stopAllPlayback();
      return;
    }
    const found = KEYBOARD_NOTES.find((n) => n.key === ev.key.toLowerCase());
    if (found) {
      const btn = labKeyboard?.querySelector(`[data-midi="${found.midi}"]`);
      if (btn) {
        btn.classList.add('is-pressed');
        window.setTimeout(() => btn.classList.remove('is-pressed'), 180);
      }
      playLabSynthesis('note', found.midi);
    }
  });

  // Copy & download actions
  btnCopyPatch?.addEventListener('click', async () => {
    const text = JSON.stringify(buildPatchDocument(), null, 2);
    try {
      await navigator.clipboard.writeText(text);
      btnCopyPatch.textContent = 'Copied';
      window.setTimeout(() => {
        btnCopyPatch.textContent = 'Copy JSON';
      }, 1400);
    } catch {
      btnCopyPatch.textContent = 'Select JSON below';
      window.setTimeout(() => {
        btnCopyPatch.textContent = 'Copy JSON';
      }, 1600);
    }
  });

  btnDownloadPatch?.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(buildPatchDocument(), null, 2) + '\n'], {
      type: 'application/json',
    });
    triggerDownload(blob, `${labState.engineId}-lab.patch.json`);
  });

  btnDownloadWav?.addEventListener('click', () => {
    if (!lastLabRender) {
      const { events, totalFrames } = buildMotifEvents('arp', 60);
      lastLabRender = wasmHost.renderEvents(labState, events, totalFrames);
    }
    const blob = encodeFloat32WavBlob(lastLabRender.left, lastLabRender.right, lastLabRender.sampleRate);
    triggerDownload(blob, `${labState.engineId}-lab-48k.wav`);
  });

  // Initialize on ANALOG -> ACID preset
  const acidIdx = wasmHost.engines[0].presets.findIndex((p) => p.name === 'ACID');
  selectLabEngine(0, acidIdx >= 0 ? acidIdx : 0);
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------- Pre-Rendered Showcase Catalog ----------

function createTrackCard(item, allowLoadInLab) {
  const card = document.createElement('article');
  card.className = item.customEngine ? 'track-card is-featured' : 'track-card';

  const top = document.createElement('div');
  top.className = 'track-card-top';

  const titleWrap = document.createElement('div');
  const h3 = document.createElement('h3');
  h3.className = 'track-title';
  h3.textContent = item.title;

  const desc = document.createElement('p');
  desc.className = 'track-desc';
  desc.textContent = item.description;

  titleWrap.append(h3, desc);
  top.append(titleWrap);
  card.append(top);

  // Pills
  const pills = document.createElement('div');
  pills.className = 'track-pills';
  for (const eng of item.engines ?? []) {
    const pill = document.createElement('span');
    pill.className = item.customEngine && eng === item.customEngine ? 'pill pill-custom' : 'pill pill-engine';
    pill.textContent = eng;
    pills.append(pill);
  }
  for (const pr of item.presets ?? []) {
    const pill = document.createElement('span');
    pill.className = 'pill';
    pill.textContent = pr;
    pills.append(pill);
  }
  if (typeof item.bpm === 'number') {
    const pill = document.createElement('span');
    pill.className = 'pill';
    pill.textContent = `${item.bpm} BPM`;
    pills.append(pill);
  }
  card.append(pills);

  // Interactive waveform scrubber
  const waveWrap = document.createElement('div');
  waveWrap.className = 'wave-wrap';
  const canvas = document.createElement('canvas');
  canvas.className = 'wave-canvas';
  canvas.width = 480;
  canvas.height = 50;
  canvas.tabIndex = 0;
  canvas.setAttribute('role', 'slider');
  canvas.setAttribute('aria-label', `Seek ${item.title}`);
  canvas.setAttribute('aria-valuemin', '0');
  canvas.setAttribute('aria-valuemax', '100');
  canvas.setAttribute('aria-valuenow', '0');
  drawTrackWaveform(canvas, item.peaks, 0);
  waveWrap.append(canvas);
  card.append(waveWrap);

  // Telemetry line
  const telem = document.createElement('div');
  telem.className = 'track-telemetry';
  telem.innerHTML = `<span>${item.durationSec.toFixed(2)}s · 48 kHz PCM16</span><span>PEAK ${item.samplePeakDb.toFixed(1)} dBFS · RMS ${item.rmsDb.toFixed(1)} dB</span>`;
  card.append(telem);

  // Audio element (connected to shared AnalyserNode on play)
  const audio = new Audio(item.audioUrl);
  audio.preload = 'metadata';

  // Controls
  const actions = document.createElement('div');
  actions.className = 'track-actions';

  const playBtn = document.createElement('button');
  playBtn.type = 'button';
  playBtn.className = 'hw-btn hw-btn-primary hw-btn-sm';
  playBtn.textContent = 'Play';

  const loopBtn = document.createElement('button');
  loopBtn.type = 'button';
  loopBtn.className = 'hw-btn hw-switch hw-btn-sm';
  loopBtn.setAttribute('aria-pressed', 'false');
  loopBtn.innerHTML = `<span class="hw-led" aria-hidden="true"></span><span>Loop</span>`;

  loopBtn.addEventListener('click', () => {
    audio.loop = !audio.loop;
    loopBtn.setAttribute('aria-pressed', String(audio.loop));
  });

  actions.append(playBtn, loopBtn);

  if (allowLoadInLab) {
    const loadBtn = document.createElement('button');
    loadBtn.type = 'button';
    loadBtn.className = 'hw-btn hw-btn-sm';
    loadBtn.textContent = 'Load in Patch Lab';
    loadBtn.addEventListener('click', async () => {
      try {
        const res = await fetch(item.recipeUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const recipe = await res.json();
        loadRecipeIntoLab(recipe);
      } catch (err) {
        showError(`Failed to load recipe into Patch Lab: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    actions.append(loadBtn);
  }

  const wavLink = document.createElement('a');
  wavLink.className = 'hw-btn hw-btn-subtle hw-btn-sm';
  wavLink.href = item.audioUrl;
  wavLink.download = '';
  wavLink.textContent = 'WAV';
  actions.append(wavLink);

  card.append(actions);

  // Recipe & CLI drawer
  const drawer = document.createElement('details');
  drawer.className = 'code-drawer';
  const summary = document.createElement('summary');
  summary.className = 'code-drawer-summary';
  summary.innerHTML = `<span>Inspect JSON &amp; CLI</span>`;

  const pre = document.createElement('pre');
  pre.className = 'json-code';
  pre.textContent = `# CLI command\n${item.cliCommand}\n\n# Loading recipe…`;

  let recipeLoaded = false;
  drawer.addEventListener('toggle', async () => {
    if (!drawer.open || recipeLoaded) return;
    recipeLoaded = true;
    try {
      const res = await fetch(item.recipeUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const jsonText = await res.text();
      pre.textContent = `# CLI command\n${item.cliCommand}\n\n${jsonText.trim()}`;
    } catch {
      pre.textContent = `# CLI command\n${item.cliCommand}\n\n(Could not load ${item.recipeUrl})`;
    }
  });

  drawer.append(summary, pre);
  if (item.engineModuleUrl) {
    const modLink = document.createElement('a');
    modLink.className = 'hw-btn hw-btn-subtle hw-btn-sm';
    modLink.href = item.engineModuleUrl;
    modLink.download = '';
    modLink.textContent = 'Download .engine.mjs';
    summary.append(modLink);
  }
  card.append(drawer);

  trackControllers.set(audio, { card, playBtn, canvas, peaks: item.peaks, title: item.title });

  function startTrack(seekFraction = null) {
    try {
      clearError();
      const { audioCtx: ctx, masterGain: gain } = ensureAudioGraph();
      if (!mediaSourceMap.has(audio)) {
        const srcNode = ctx.createMediaElementSource(audio);
        srcNode.connect(gain);
        mediaSourceMap.set(audio, srcNode);
      }
      if (activeAudioEl && activeAudioEl !== audio) {
        stopAllPlayback();
      } else if (activeBufferSource) {
        stopAllPlayback();
      }

      if (seekFraction !== null && Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = Math.max(0, Math.min(audio.duration, seekFraction * audio.duration));
      }

      activeAudioEl = audio;
      activeTrackCard = card;
      card.classList.add('is-playing');
      playBtn.textContent = 'Pause';
      playBtn.classList.add('is-active');

      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch((err) => {
          showError(`Audio playback blocked: ${err instanceof Error ? err.message : String(err)}`);
          stopAllPlayback();
        });
      }
      setMasterStatus(true, 'PLAYING', item.title, audio.currentTime, Number.isFinite(audio.duration) ? audio.duration : item.durationSec);
      kickVisualizer();
    } catch (err) {
      showError(`Playback error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  playBtn.addEventListener('click', () => {
    if (activeAudioEl === audio && !audio.paused) {
      audio.pause();
      playBtn.textContent = 'Play';
      playBtn.classList.remove('is-active');
      card.classList.remove('is-playing');
      setMasterStatus(false, 'PAUSED', item.title, audio.currentTime, Number.isFinite(audio.duration) ? audio.duration : item.durationSec);
      drawScopeFrame();
      return;
    }
    startTrack();
  });

  canvas.addEventListener('click', (ev) => {
    const rect = canvas.getBoundingClientRect();
    const frac = rect.width > 0 ? Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)) : 0;
    drawTrackWaveform(canvas, item.peaks, frac);
    canvas.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
    startTrack(frac);
  });

  audio.addEventListener('ended', () => {
    if (audio.loop) return;
    playBtn.textContent = 'Play';
    playBtn.classList.remove('is-active');
    card.classList.remove('is-playing');
    drawTrackWaveform(canvas, item.peaks, 0);
    if (activeAudioEl === audio) {
      activeAudioEl = null;
      activeTrackCard = null;
      setMasterStatus(false, 'STANDBY', item.title, 0, Number.isFinite(audio.duration) ? audio.duration : item.durationSec);
      drawScopeFrame();
    }
  });

  return card;
}

async function initShowcaseCatalog() {
  try {
    const res = await fetch('./catalog.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const catalog = await res.json();

    if (patternGrid) {
      patternGrid.innerHTML = '';
      for (const item of catalog.patterns ?? []) {
        patternGrid.append(createTrackCard(item, false));
      }
    }

    if (spotlightGrid) {
      spotlightGrid.innerHTML = '';
      for (const item of catalog.spotlights ?? []) {
        spotlightGrid.append(createTrackCard(item, true));
      }
    }
  } catch (err) {
    showError(`Failed to load showcase catalog: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------- Global Controls & Boot ----------

btnStop?.addEventListener('click', stopAllPlayback);

btnScopeMode?.addEventListener('click', () => {
  if (scopeMode === 'both') {
    scopeMode = 'scope';
    if (scopeModeLabel) scopeModeLabel.textContent = 'Scope only';
    btnScopeMode.setAttribute('aria-pressed', 'true');
  } else if (scopeMode === 'scope') {
    scopeMode = 'fft';
    if (scopeModeLabel) scopeModeLabel.textContent = 'FFT only';
    btnScopeMode.setAttribute('aria-pressed', 'true');
  } else {
    scopeMode = 'both';
    if (scopeModeLabel) scopeModeLabel.textContent = 'Scope + FFT';
    btnScopeMode.setAttribute('aria-pressed', 'false');
  }
  drawScopeFrame();
});

masterVolumeEl?.addEventListener('input', () => {
  if (masterGain && audioCtx) {
    masterGain.gain.setTargetAtTime(Number(masterVolumeEl.value) / 100, audioCtx.currentTime, 0.015);
  }
});

drawScopeFrame();
void Promise.all([initPatchLab(), initShowcaseCatalog()]);
