(() => {
  'use strict';

  function resolveAuthToken() {
    const pageToken = new URLSearchParams(window.location.search).get('t');
    if (pageToken) {
      return pageToken;
    }
    const scriptEl = document.currentScript || document.querySelector('script[src*="/app.js"]');
    if (scriptEl && typeof scriptEl.src === 'string' && scriptEl.src.length > 0) {
      try {
        const scriptToken = new URL(scriptEl.src, window.location.href).searchParams.get('t');
        if (scriptToken) {
          return scriptToken;
        }
      } catch {
        // Ignore malformed script src URL.
      }
    }
    return null;
  }

  const authToken = resolveAuthToken();

  function withToken(url) {
    if (!authToken) {
      return url;
    }
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}t=${encodeURIComponent(authToken)}`;
  }

  const trackListEl = document.getElementById('track-list');
  const statusBannerEl = document.getElementById('status-banner');
  const masterOledEl = document.querySelector('.master-oled');
  const masterStatusEl = document.getElementById('master-status');
  const masterCountEl = document.getElementById('master-count');
  const masterNowEl = document.getElementById('master-now');
  const masterTimeEl = document.getElementById('master-time');
  const masterProgressEl = document.getElementById('master-progress');
  const stopAllBtn = document.getElementById('btn-stop-all');
  const loopAllBtn = document.getElementById('btn-loop-all');
  const reloadBtn = document.getElementById('btn-reload');

  let loopAllEnabled = false;
  let activeAudio = null;
  let activeCard = null;
  const audioElements = [];
  const loopButtons = [];

  function formatTime(sec) {
    if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) {
      return '00:00';
    }
    const mins = Math.floor(sec / 60);
    const rem = Math.floor(sec % 60);
    return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  function formatDurationBadge(sec) {
    if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) {
      return '--';
    }
    if (sec < 60) {
      return `${sec.toFixed(sec < 10 ? 2 : 1)}s`;
    }
    const mins = Math.floor(sec / 60);
    const rem = (sec % 60).toFixed(1).padStart(4, '0');
    return `${mins}:${rem}`;
  }

  function formatSampleRate(rate) {
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
      return '--';
    }
    const khz = rate / 1000;
    return `${Number.isInteger(khz) ? khz : khz.toFixed(1)} kHz`;
  }

  function formatSize(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes)) {
      return '';
    }
    if (bytes < 1024) {
      return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function peakPercent(peakDb) {
    if (typeof peakDb !== 'number' || !Number.isFinite(peakDb)) {
      return null;
    }
    const clamped = Math.max(-48, Math.min(0, peakDb));
    return Math.round(((clamped + 48) / 48) * 100);
  }

  function showError(message) {
    if (!statusBannerEl) return;
    statusBannerEl.textContent = message;
    statusBannerEl.hidden = false;
  }

  function clearError() {
    if (!statusBannerEl) return;
    statusBannerEl.textContent = '';
    statusBannerEl.hidden = true;
  }

  function setMasterIdle() {
    if (masterOledEl) masterOledEl.classList.remove('is-playing');
    if (masterStatusEl) masterStatusEl.textContent = 'STANDBY';
    if (masterNowEl) masterNowEl.textContent = 'Select a render to audition';
    if (masterTimeEl) masterTimeEl.textContent = '00:00 / 00:00';
    if (masterProgressEl) masterProgressEl.style.width = '0%';
  }

  function updateMasterFromAudio(audio, title) {
    if (!audio) {
      setMasterIdle();
      return;
    }
    const playing = !audio.paused && !audio.ended;
    if (masterOledEl) {
      masterOledEl.classList.toggle('is-playing', playing);
    }
    if (masterStatusEl) {
      masterStatusEl.textContent = playing ? (audio.loop ? 'PLAY · LOOP' : 'PLAYING') : 'PAUSED';
    }
    if (masterNowEl) {
      masterNowEl.textContent = title;
    }
    const cur = audio.currentTime || 0;
    const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
    if (masterTimeEl) {
      masterTimeEl.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
    }
    if (masterProgressEl) {
      const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
      masterProgressEl.style.width = `${pct.toFixed(1)}%`;
    }
  }

  function createMetricCell(label, value, extraClass) {
    const cell = document.createElement('div');
    cell.className = 'oled-metric';

    const k = document.createElement('span');
    k.className = 'oled-metric-k';
    k.textContent = label;

    const v = document.createElement('span');
    v.className = extraClass ? `oled-metric-v ${extraClass}` : 'oled-metric-v';
    v.textContent = value;

    cell.append(k, v);
    return { cell, valueEl: v };
  }

  function setLoopButtonState(btn, audio, enabled) {
    audio.loop = enabled;
    btn.setAttribute('aria-pressed', String(enabled));
    const textEl = btn.querySelector('.hw-switch-text');
    if (textEl) {
      textEl.textContent = enabled ? 'Loop on' : 'Loop off';
    }
  }

  function renderTrackCard(track, index) {
    const meta = track.meta || {};
    const card = document.createElement('article');
    card.className = 'track-card';
    card.dataset.trackId = String(track.id);
    card.style.animationDelay = `${Math.min(index * 45, 270)}ms`;

    // Header
    const header = document.createElement('header');
    header.className = 'track-header';

    const idxBadge = document.createElement('span');
    idxBadge.className = 'track-index';
    idxBadge.textContent = String(track.id + 1).padStart(2, '0');

    const titleWrap = document.createElement('div');
    titleWrap.className = 'track-titles';

    const titleEl = document.createElement('h2');
    titleEl.className = 'track-title';
    titleEl.textContent = track.title || track.basename;

    const baseEl = document.createElement('p');
    baseEl.className = 'track-basename';
    const sizeLabel = formatSize(track.sizeBytes);
    baseEl.textContent = sizeLabel ? `${track.basename} · ${sizeLabel}` : track.basename;

    titleWrap.append(titleEl, baseEl);
    header.append(idxBadge, titleWrap);
    card.append(header);

    // Tags (engine(s), preset, bpm)
    const tags = document.createElement('div');
    tags.className = 'track-tags';
    const engineList =
      Array.isArray(meta.engines) && meta.engines.length > 0
        ? meta.engines
        : meta.engine
          ? [meta.engine]
          : [];
    for (const eng of engineList) {
      const pill = document.createElement('span');
      pill.className = 'tag tag-engine';
      pill.textContent = eng;
      tags.append(pill);
    }
    const presetList =
      Array.isArray(meta.presets) && meta.presets.length > 0
        ? meta.presets
        : meta.preset
          ? [meta.preset]
          : [];
    for (const preset of presetList) {
      const pill = document.createElement('span');
      pill.className = 'tag tag-preset';
      pill.textContent = preset;
      tags.append(pill);
    }
    if (typeof meta.bpm === 'number' && Number.isFinite(meta.bpm)) {
      const pill = document.createElement('span');
      pill.className = 'tag';
      pill.textContent = `${meta.bpm} BPM`;
      tags.append(pill);
    }
    if (tags.childNodes.length > 0) {
      card.append(tags);
    }

    // Recessed OLED readout
    const oled = document.createElement('div');
    oled.className = 'oled-readout';

    const durMetric = createMetricCell('Duration', formatDurationBadge(meta.durationSec));
    const peakStr =
      typeof meta.peakDb === 'number' && Number.isFinite(meta.peakDb)
        ? `${meta.peakDb.toFixed(1)} dB`
        : '--';
    const peakHot = typeof meta.peakDb === 'number' && meta.peakDb > -1.0;
    const peakMetric = createMetricCell('Peak', peakStr, peakHot ? 'is-hot' : '');

    const fmtParts = [];
    if (meta.sampleRate) fmtParts.push(formatSampleRate(meta.sampleRate));
    if (meta.channels) fmtParts.push(`${meta.channels}ch`);
    if (meta.format) fmtParts.push(meta.format === 'float32' ? 'F32' : meta.format.toUpperCase());
    const fmtMetric = createMetricCell(
      'Signal',
      fmtParts.length > 0 ? fmtParts.join(' · ') : 'WAV',
      'is-cyan',
    );

    oled.append(durMetric.cell, peakMetric.cell, fmtMetric.cell);

    const pct = peakPercent(meta.peakDb);
    if (pct !== null) {
      const meter = document.createElement('div');
      meter.className = 'peak-meter';
      const trackBar = document.createElement('div');
      trackBar.className = 'peak-meter-track';
      const fill = document.createElement('div');
      fill.className = 'peak-meter-fill';
      fill.style.width = `${pct}%`;
      trackBar.append(fill);

      const meterLbl = document.createElement('span');
      meterLbl.className = 'peak-meter-label';
      meterLbl.textContent = 'PK';

      meter.append(meterLbl, trackBar);
      oled.append(meter);
    }

    card.append(oled);

    // Native audio element with Range support
    const audio = document.createElement('audio');
    audio.className = 'track-audio';
    audio.controls = true;
    audio.preload = 'metadata';
    audio.loop = loopAllEnabled;
    audio.src = withToken(track.url);
    audio.setAttribute('aria-label', `Play ${track.title || track.basename}`);
    card.append(audio);
    audioElements.push(audio);

    audio.addEventListener('loadedmetadata', () => {
      if (meta.durationSec === undefined && Number.isFinite(audio.duration)) {
        durMetric.valueEl.textContent = formatDurationBadge(audio.duration);
      }
      if (activeAudio === audio) {
        updateMasterFromAudio(audio, track.title || track.basename);
      }
    });

    audio.addEventListener('play', () => {
      for (const other of audioElements) {
        if (other !== audio && !other.paused) {
          other.pause();
        }
      }
      if (activeCard && activeCard !== card) {
        activeCard.classList.remove('is-playing');
      }
      activeAudio = audio;
      activeCard = card;
      card.classList.add('is-playing');
      updateMasterFromAudio(audio, track.title || track.basename);
    });

    audio.addEventListener('pause', () => {
      if (activeAudio === audio) {
        card.classList.remove('is-playing');
        updateMasterFromAudio(audio, track.title || track.basename);
      }
    });

    audio.addEventListener('ended', () => {
      if (activeAudio === audio) {
        card.classList.remove('is-playing');
        setMasterIdle();
      }
    });

    audio.addEventListener('timeupdate', () => {
      if (activeAudio === audio) {
        updateMasterFromAudio(audio, track.title || track.basename);
      }
    });

    // Actions row: Loop switch + Metadata inspector toggle
    const actions = document.createElement('div');
    actions.className = 'track-actions';

    const loopBtn = document.createElement('button');
    loopBtn.type = 'button';
    loopBtn.className = 'hw-btn hw-switch';
    loopBtn.setAttribute('aria-pressed', String(loopAllEnabled));

    const loopLed = document.createElement('span');
    loopLed.className = 'hw-led';
    loopLed.setAttribute('aria-hidden', 'true');

    const loopText = document.createElement('span');
    loopText.className = 'hw-switch-text';
    loopText.textContent = loopAllEnabled ? 'Loop on' : 'Loop off';

    loopBtn.append(loopLed, loopText);
    loopBtn.addEventListener('click', () => {
      const next = !audio.loop;
      setLoopButtonState(loopBtn, audio, next);
      if (activeAudio === audio) {
        updateMasterFromAudio(audio, track.title || track.basename);
      }
    });
    loopButtons.push({ btn: loopBtn, audio });

    const inspectBtn = document.createElement('button');
    inspectBtn.type = 'button';
    inspectBtn.className = 'hw-btn hw-btn-subtle';
    inspectBtn.setAttribute('aria-expanded', 'false');
    const inspectorId = `meta-inspector-${track.id}`;
    inspectBtn.setAttribute('aria-controls', inspectorId);
    inspectBtn.textContent = 'Inspect metadata';

    actions.append(loopBtn, inspectBtn);
    card.append(actions);

    // Collapsible JSON metadata inspector
    const inspector = document.createElement('div');
    inspector.className = 'meta-inspector';
    inspector.id = inspectorId;
    inspector.hidden = true;

    const pre = document.createElement('pre');
    const inspectPayload = track.sidecar
      ? track.sidecar
      : {
          basename: track.basename,
          title: track.title,
          sizeBytes: track.sizeBytes,
          meta,
        };
    pre.textContent = JSON.stringify(inspectPayload, null, 2);
    inspector.append(pre);
    card.append(inspector);

    inspectBtn.addEventListener('click', () => {
      const expanded = inspectBtn.getAttribute('aria-expanded') === 'true';
      const next = !expanded;
      inspectBtn.setAttribute('aria-expanded', String(next));
      inspectBtn.textContent = next ? 'Hide metadata' : 'Inspect metadata';
      inspector.hidden = !next;
    });

    return card;
  }

  async function loadTracks() {
    clearError();
    try {
      const res = await fetch(withToken('/api/tracks'), { cache: 'no-store' });
      if (res.status === 403) {
        showError(
          'Access denied (403). Open the full preview URL with ?t=<token> printed by felucca preview.',
        );
        return;
      }
      if (!res.ok) {
        showError(`Could not load tracks (HTTP ${res.status}). Reload the page or check the preview server.`);
        return;
      }

      const data = await res.json();
      const tracks = Array.isArray(data.tracks) ? data.tracks : [];

      audioElements.length = 0;
      loopButtons.length = 0;
      activeAudio = null;
      activeCard = null;
      setMasterIdle();

      if (masterCountEl) {
        masterCountEl.textContent = `${String(tracks.length).padStart(2, '0')} TRK`;
      }

      if (!trackListEl) return;
      trackListEl.replaceChildren();

      if (tracks.length === 0) {
        showError('No WAV tracks are currently indexed. Render a WAV file into the target directory and click Reload tracks.');
        return;
      }

      const frag = document.createDocumentFragment();
      tracks.forEach((track, idx) => {
        frag.append(renderTrackCard(track, idx));
      });
      trackListEl.append(frag);
    } catch {
      showError('Connection lost to the preview server. Verify the server is running on this LAN and click Reload tracks.');
    }
  }

  if (stopAllBtn) {
    stopAllBtn.addEventListener('click', () => {
      for (const audio of audioElements) {
        audio.pause();
        audio.currentTime = 0;
      }
      if (activeCard) {
        activeCard.classList.remove('is-playing');
      }
      activeAudio = null;
      activeCard = null;
      setMasterIdle();
    });
  }

  if (loopAllBtn) {
    loopAllBtn.addEventListener('click', () => {
      loopAllEnabled = !loopAllEnabled;
      loopAllBtn.setAttribute('aria-pressed', String(loopAllEnabled));
      const label = loopAllBtn.querySelector('.hw-switch-text');
      if (label) {
        label.textContent = loopAllEnabled ? 'Loop all on' : 'Loop all off';
      }
      for (const pair of loopButtons) {
        setLoopButtonState(pair.btn, pair.audio, loopAllEnabled);
      }
      if (activeAudio && activeCard) {
        const titleEl = activeCard.querySelector('.track-title');
        updateMasterFromAudio(activeAudio, titleEl ? titleEl.textContent || '' : '');
      }
    });
  }

  if (reloadBtn) {
    reloadBtn.addEventListener('click', () => {
      void loadTracks();
    });
  }

  void loadTracks();
})();
