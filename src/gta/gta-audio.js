/**
 * src/gta/gta-audio.js
 * Modular GTA Vehicle Audio Engine, Responsive SFX Bank & Indonesian FM Radio Player.
 * - Zero Math.random(): deterministic mulberry32 PRNG for procedural noise/crackle buffers.
 * - Multi-profile continuous EngineSynth (Bugatti W16, Sport, Sedan, SUV, Motor, TransJakarta Diesel, EV).
 * - Distinct Horn SFX (motor / car / bus), Normal Brake pad friction, Emergency Hard-Brake / Drift Tire Screech,
 *   TransJakarta pneumatic Air Brake, Door open/close, and Crash impacts with WAV preload + procedural fallback.
 * - Prambors 102.2 FM Jakarta & Indonesian FM radio player with live station list.
 */

function makeMulberry(seed = 0x6d2b79f5) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const GTA_RADIO_STATIONS = [
  {
    name: 'Prambors 102.2 FM Jakarta',
    freq: '102.2 FM',
    url: 'https://masima.rastream.com/masima-pramborsjakarta',
    fallbackUrl: 'http://masima.rastream.com/masima-pramborsjakarta',
    tags: 'Jakarta Hits · Default',
  },
  {
    name: 'Hard Rock 87.6 FM Jakarta',
    freq: '87.6 FM',
    url: 'https://n09.radiojar.com/7csmg90fuqruv',
    fallbackUrl: 'https://stream.radiojar.com/7csmg90fuqruv',
    tags: 'Lifestyle & Hits',
  },
  {
    name: 'Delta 99.1 FM Jakarta',
    freq: '99.1 FM',
    url: 'https://s1.cloudmu.id/listen/delta_fm/radio.mp3',
    fallbackUrl: 'https://masima.rastream.com/masima-deltajakarta',
    tags: 'Lagu Terenak',
  },
  {
    name: 'Gen 98.7 FM Jakarta',
    freq: '98.7 FM',
    url: 'https://stream-ssl.arenastreaming.com:8000/jakarta',
    fallbackUrl: 'https://stream.radiojar.com/4ywdgup3bnzuv',
    tags: 'Pop Indonesia',
  },
  {
    name: 'I-Radio 89.6 FM Jakarta',
    freq: '89.6 FM',
    url: 'https://n07.radiojar.com/4ywdgup3bnzuv',
    fallbackUrl: 'https://stream.radiojar.com/4ywdgup3bnzuv',
    tags: '100% Musik Indonesia',
  },
  {
    name: 'Trax 101.4 FM Jakarta',
    freq: '101.4 FM',
    url: 'https://stream.radiojar.com/rrqf78p3bnzuv',
    fallbackUrl: 'https://n0b.radiojar.com/rrqf78p3bnzuv',
    tags: 'Hits Yang Kamu Suka',
  },
];

const ENGINE_PROFILES = {
  bugatti: { baseHz: 44, maxHz: 215, typeA: 'sawtooth', typeB: 'triangle', subMul: 0.5, lpMin: 260, lpMax: 2400, gain: 0.16, turbo: 0.05 },
  sport: { baseHz: 52, maxHz: 240, typeA: 'sawtooth', typeB: 'square', subMul: 0.5, lpMin: 300, lpMax: 2200, gain: 0.14, turbo: 0.03 },
  sedan: { baseHz: 46, maxHz: 165, typeA: 'triangle', typeB: 'sawtooth', subMul: 0.5, lpMin: 220, lpMax: 1250, gain: 0.11, turbo: 0.0 },
  suv: { baseHz: 38, maxHz: 135, typeA: 'sawtooth', typeB: 'triangle', subMul: 0.5, lpMin: 180, lpMax: 980, gain: 0.14, turbo: 0.015 },
  motor: { baseHz: 58, maxHz: 230, typeA: 'sawtooth', typeB: 'square', subMul: 0.5, lpMin: 340, lpMax: 1900, gain: 0.13, turbo: 0.0 },
  transjakarta: { baseHz: 32, maxHz: 98, typeA: 'sawtooth', typeB: 'triangle', subMul: 0.5, lpMin: 150, lpMax: 720, gain: 0.15, turbo: 0.01 },
  ev: { baseHz: 190, maxHz: 820, typeA: 'sine', typeB: 'triangle', subMul: 1.5, lpMin: 600, lpMax: 2800, gain: 0.065, turbo: 0.02 },
};

const MAX_ACTIVE_VOICES = 10;

export function createGtaAudio() {
  const rand = makeMulberry(0x1a7b39f1);
  let ac = null;
  let masterGain = null;
  let noiseBuf = null;
  let initialized = false;
  let disposed = false;
  let muted = false;

  // Continuous engine + brake + screech graph nodes
  let oscA = null;
  let oscB = null;
  let oscTurbo = null;
  let engFilter = null;
  let engGain = null;
  let turboGain = null;

  let softBrakeGain = null;
  let screechMasterGain = null;
  let screechProcGain = null;
  let screechLoopGain = null;
  let screechBufSrc = null;

  const buffers = new Map();
  const lastPlayed = new Map();
  let activeVoices = 0;
  let currentProfile = 'bugatti';
  let smoothedRpm = 0.12;
  let prevThrottle = 0;
  let prevSpeed = 0;
  let lastAirBrakeAt = -10;
  let lastCrackleAt = -10;

  // Radio player state
  const radioEl = typeof Audio !== 'undefined' ? new Audio() : null;
  if (radioEl) {
    radioEl.crossOrigin = 'anonymous';
    radioEl.volume = 0.58;
  }
  let radioIdx = 0;
  let radioPlaying = false;
  let radioStatus = 'Siap · Prambors 102.2 FM';
  const radioListeners = new Set();

  function notifyRadio() {
    const st = GTA_RADIO_STATIONS[radioIdx] || GTA_RADIO_STATIONS[0];
    const snap = { playing: radioPlaying, index: radioIdx, station: st, status: radioStatus };
    for (const fn of radioListeners) {
      try { fn(snap); } catch (_) {}
    }
  }

  function decodeWav(key, url) {
    if (!ac || disposed) return;
    fetch(url)
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((arr) => (arr && ac && !disposed ? ac.decodeAudioData(arr) : null))
      .then((decoded) => {
        if (!decoded || disposed || !ac) return;
        buffers.set(key, decoded);
        if (key === 'tire_screech' && !screechBufSrc && screechLoopGain && screechMasterGain && screechProcGain) {
          screechBufSrc = ac.createBufferSource();
          screechBufSrc.buffer = decoded;
          screechBufSrc.loop = true;
          screechBufSrc.connect(screechLoopGain).connect(screechMasterGain);
          screechLoopGain.gain.value = 0.82;
          screechProcGain.gain.value = 0.0;
          screechBufSrc.start();
        }
      })
      .catch(() => { /* procedural fallback remains active */ });
  }

  function ensureContext() {
    if (disposed) return false;
    if (!initialized) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return false;
      try {
        ac = new Ctor();
      } catch (_) {
        return false;
      }
      initialized = true;

      masterGain = ac.createGain();
      masterGain.gain.value = muted ? 0.0 : 0.72;
      masterGain.connect(ac.destination);

      // Deterministic noise buffer (1.4s)
      const nLen = Math.floor(ac.sampleRate * 1.4);
      noiseBuf = ac.createBuffer(1, nLen, ac.sampleRate);
      const nd = noiseBuf.getChannelData(0);
      for (let i = 0; i < nLen; i++) nd[i] = rand() * 2 - 1;

      // Engine synth voice (2 oscillators + subtle turbo/inverter harmonic)
      oscA = ac.createOscillator();
      oscB = ac.createOscillator();
      oscTurbo = ac.createOscillator();
      oscTurbo.type = 'sine';
      oscTurbo.frequency.value = 950;

      engFilter = ac.createBiquadFilter();
      engFilter.type = 'lowpass';
      engFilter.frequency.value = 320;
      engFilter.Q.value = 1.4;

      engGain = ac.createGain();
      engGain.gain.value = 0.0001;

      turboGain = ac.createGain();
      turboGain.gain.value = 0.0001;

      const oscBGain = ac.createGain();
      oscBGain.gain.value = 0.55;

      oscA.connect(engFilter);
      oscB.connect(oscBGain).connect(engFilter);
      engFilter.connect(engGain).connect(masterGain);
      oscTurbo.connect(turboGain).connect(masterGain);

      applyEngineProfile(currentProfile);
      oscA.start();
      oscB.start();
      oscTurbo.start();

      // Continuous pooled normal brake pad friction
      const softSrc = ac.createBufferSource();
      softSrc.buffer = noiseBuf;
      softSrc.loop = true;
      const softBp = ac.createBiquadFilter();
      softBp.type = 'bandpass';
      softBp.frequency.value = 1750;
      softBp.Q.value = 1.6;
      softBrakeGain = ac.createGain();
      softBrakeGain.gain.value = 0.0001;
      softSrc.connect(softBp).connect(softBrakeGain).connect(masterGain);
      softSrc.start();

      // Continuous pooled emergency hard-brake / drift tire screech
      screechMasterGain = ac.createGain();
      screechMasterGain.gain.value = 0.0001;
      screechMasterGain.connect(masterGain);

      screechLoopGain = ac.createGain();
      screechLoopGain.gain.value = 0.0001;

      const procSrc = ac.createBufferSource();
      procSrc.buffer = noiseBuf;
      procSrc.loop = true;
      const bpA = ac.createBiquadFilter();
      bpA.type = 'bandpass';
      bpA.frequency.value = 1920;
      bpA.Q.value = 9.5;
      const bpB = ac.createBiquadFilter();
      bpB.type = 'bandpass';
      bpB.frequency.value = 2680;
      bpB.Q.value = 11.0;
      screechProcGain = ac.createGain();
      screechProcGain.gain.value = 0.52;
      procSrc.connect(bpA).connect(screechProcGain);
      procSrc.connect(bpB).connect(screechProcGain);
      screechProcGain.connect(screechMasterGain);
      procSrc.start();

      // Preload custom WAVs from /gta/audio/
      decodeWav('horn', '/gta/audio/car_horn.wav');
      decodeWav('tire_screech', '/gta/audio/tire_screech.wav');
      decodeWav('crash', '/gta/audio/car_crash.wav');
      decodeWav('door_open', '/gta/audio/door_open.wav');
      decodeWav('door_close', '/gta/audio/door_close.wav');
      decodeWav('exhaust_pop', '/gta/audio/exhaust_pop.wav');
    }

    if (ac && ac.state === 'suspended') {
      ac.resume().catch(() => {});
    }
    return !!ac;
  }

  function applyEngineProfile(profileName) {
    currentProfile = ENGINE_PROFILES[profileName] ? profileName : 'bugatti';
    if (!oscA || !oscB) return;
    const p = ENGINE_PROFILES[currentProfile];
    oscA.type = p.typeA;
    oscB.type = p.typeB;
  }

  function canSpawn(kind, cooldownSec) {
    if (!ac || activeVoices >= MAX_ACTIVE_VOICES) return false;
    const now = ac.currentTime;
    const prev = lastPlayed.get(kind) ?? -Infinity;
    if (now - prev < cooldownSec) return false;
    lastPlayed.set(kind, now);
    return true;
  }

  function trackVoice(node) {
    activeVoices++;
    node.onended = () => {
      activeVoices = Math.max(0, activeVoices - 1);
    };
  }

  function playBufferOrFallback(bufKey, intensity, fallbackFn) {
    if (!ac || !masterGain) return;
    const now = ac.currentTime;
    const buf = buffers.get(bufKey);
    if (buf) {
      const src = ac.createBufferSource();
      src.buffer = buf;
      const g = ac.createGain();
      g.gain.value = Math.max(0.05, Math.min(1.0, intensity));
      src.connect(g).connect(masterGain);
      trackVoice(src);
      src.start(now);
      return;
    }
    fallbackFn(now);
  }

  function playHorn(profile = 'bugatti') {
    if (!ensureContext() || !ac || !masterGain) return false;
    const kind = profile === 'motor' ? 'hornMotor' : profile === 'transjakarta' ? 'hornBus' : 'horn';
    if (!canSpawn(kind, 0.26)) return false;

    const now = ac.currentTime;
    if (kind === 'hornMotor') {
      const osc = ac.createOscillator();
      osc.type = 'square';
      osc.frequency.value = 515;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 2100;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.linearRampToValueAtTime(0.16, now + 0.015);
      g.gain.setValueAtTime(0.16, now + 0.16);
      g.gain.exponentialRampToValueAtTime(0.0008, now + 0.23);
      osc.connect(lp).connect(g).connect(masterGain);
      trackVoice(osc);
      osc.start(now);
      osc.stop(now + 0.25);
      return true;
    }

    if (kind === 'hornBus') {
      const freqs = [185, 235];
      for (let i = 0; i < freqs.length; i++) {
        const osc = ac.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = freqs[i];
        const lp = ac.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 980;
        const g = ac.createGain();
        g.gain.setValueAtTime(0.001, now);
        g.gain.linearRampToValueAtTime(0.18, now + 0.03);
        g.gain.setValueAtTime(0.18, now + 0.42);
        g.gain.exponentialRampToValueAtTime(0.0008, now + 0.54);
        osc.connect(lp).connect(g).connect(masterGain);
        trackVoice(osc);
        osc.start(now);
        osc.stop(now + 0.56);
      }
      return true;
    }

    playBufferOrFallback('horn', 0.65, (t0) => {
      const freqs = [415, 510];
      for (let i = 0; i < freqs.length; i++) {
        const osc = ac.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = freqs[i];
        const lp = ac.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 1650;
        const g = ac.createGain();
        g.gain.setValueAtTime(0.001, t0);
        g.gain.linearRampToValueAtTime(0.15, t0 + 0.02);
        g.gain.setValueAtTime(0.15, t0 + 0.26);
        g.gain.exponentialRampToValueAtTime(0.0008, t0 + 0.34);
        osc.connect(lp).connect(g).connect(masterGain);
        trackVoice(osc);
        osc.start(t0);
        osc.stop(t0 + 0.36);
      }
    });
    return true;
  }

  function playAirBrake(intensity = 0.85) {
    if (!ac || !masterGain || !noiseBuf || !canSpawn('airBrake', 0.9)) return;
    const now = ac.currentTime;
    const src = ac.createBufferSource();
    src.buffer = noiseBuf;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(3400, now);
    bp.frequency.exponentialRampToValueAtTime(1100, now + 0.48);
    bp.Q.value = 1.8;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.24 * intensity, now + 0.025);
    g.gain.exponentialRampToValueAtTime(0.0008, now + 0.52);
    src.connect(bp).connect(g).connect(masterGain);
    trackVoice(src);
    src.start(now);
    src.stop(now + 0.55);
  }

  function playDoor(open = true) {
    if (!ensureContext() || !ac || !masterGain) return;
    const key = open ? 'door_open' : 'door_close';
    if (!canSpawn(key, 0.22)) return;
    playBufferOrFallback(key, 0.55, (t0) => {
      if (!noiseBuf) return;
      const src = ac.createBufferSource();
      src.buffer = noiseBuf;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = open ? 620 : 340;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.001, t0);
      g.gain.linearRampToValueAtTime(0.18, t0 + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0008, t0 + 0.14);
      src.connect(lp).connect(g).connect(masterGain);
      trackVoice(src);
      src.start(t0);
      src.stop(t0 + 0.16);
    });
  }

  let lastCrashMaterial = null;
  let lastCrashCount = 0;

  function playNpcHorn(distance = 12) {
    if (!ensureContext() || !ac || !masterGain) return false;
    if (!canSpawn('npcHorn', 1.15)) return false;
    const now = ac.currentTime;
    const atten = Math.max(0.12, Math.min(0.65, 1 - distance / 36));
    const freqs = [375, 470];
    for (let i = 0; i < freqs.length; i++) {
      const osc = ac.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = freqs[i];
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 1400;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0008, now);
      g.gain.linearRampToValueAtTime(0.11 * atten, now + 0.015);
      g.gain.setValueAtTime(0.11 * atten, now + 0.14);
      g.gain.exponentialRampToValueAtTime(0.0008, now + 0.21);
      osc.connect(lp).connect(g).connect(masterGain);
      trackVoice(osc);
      osc.start(now);
      osc.stop(now + 0.23);
    }
    return true;
  }

  function playCrash(intensity = 0.7, material = 'vehicle') {
    const mat = material || 'vehicle';
    lastCrashMaterial = mat;
    lastCrashCount++;
    if (!ensureContext() || !ac || !masterGain) return false;
    if (!canSpawn(`crash_${mat}`, mat === 'pole' ? 0.18 : 0.26)) return false;
    const lvl = Math.max(0.18, Math.min(1.0, intensity));
    const now = ac.currentTime;

    if (mat === 'pole') {
      // Metallic clang + resonant pole ring + electric spark crackle + delayed ground impact thud!
      const freqs = [740, 1185];
      for (let i = 0; i < freqs.length; i++) {
        const osc = ac.createOscillator();
        osc.type = i === 0 ? 'triangle' : 'sawtooth';
        osc.frequency.setValueAtTime(freqs[i], now);
        osc.frequency.exponentialRampToValueAtTime(freqs[i] * 0.56, now + 0.42);
        const bp = ac.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = freqs[i];
        bp.Q.value = 3.2;
        const g = ac.createGain();
        g.gain.setValueAtTime(0.001, now);
        g.gain.linearRampToValueAtTime((i === 0 ? 0.30 : 0.16) * lvl, now + 0.008);
        g.gain.exponentialRampToValueAtTime(0.0008, now + 0.46);
        osc.connect(bp).connect(g).connect(masterGain);
        trackVoice(osc);
        osc.start(now);
        osc.stop(now + 0.48);
      }
      if (noiseBuf) {
        // Electric spark burst
        const spk = ac.createBufferSource();
        spk.buffer = noiseBuf;
        const hp = ac.createBiquadFilter();
        hp.type = 'bandpass';
        hp.frequency.setValueAtTime(4600, now);
        hp.Q.value = 2.4;
        const sg = ac.createGain();
        sg.gain.setValueAtTime(0.001, now + 0.02);
        sg.gain.linearRampToValueAtTime(0.22 * lvl, now + 0.04);
        sg.gain.exponentialRampToValueAtTime(0.0008, now + 0.19);
        spk.connect(hp).connect(sg).connect(masterGain);
        trackVoice(spk);
        spk.start(now + 0.02);
        spk.stop(now + 0.21);

        // Pole hitting asphalt thud (+0.34s)
        const fall = ac.createBufferSource();
        fall.buffer = noiseBuf;
        const flp = ac.createBiquadFilter();
        flp.type = 'lowpass';
        flp.frequency.setValueAtTime(360, now + 0.34);
        flp.frequency.exponentialRampToValueAtTime(95, now + 0.62);
        const fg = ac.createGain();
        fg.gain.setValueAtTime(0.0008, now + 0.34);
        fg.gain.linearRampToValueAtTime(0.26 * lvl, now + 0.36);
        fg.gain.exponentialRampToValueAtTime(0.0008, now + 0.64);
        fall.connect(flp).connect(fg).connect(masterGain);
        trackVoice(fall);
        fall.start(now + 0.34);
        fall.stop(now + 0.66);
      }
      return true;
    }

    if (mat === 'fence') {
      // Metallic railing/pagar clang + rattle
      const osc = ac.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(610, now);
      osc.frequency.exponentialRampToValueAtTime(330, now + 0.24);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.linearRampToValueAtTime(0.22 * lvl, now + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0008, now + 0.26);
      osc.connect(g).connect(masterGain);
      trackVoice(osc);
      osc.start(now);
      osc.stop(now + 0.28);
      if (noiseBuf) {
        const src = ac.createBufferSource();
        src.buffer = noiseBuf;
        const bp = ac.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.setValueAtTime(1850, now);
        bp.frequency.exponentialRampToValueAtTime(520, now + 0.22);
        bp.Q.value = 1.6;
        const ng = ac.createGain();
        ng.gain.setValueAtTime(0.001, now);
        ng.gain.linearRampToValueAtTime(0.26 * lvl, now + 0.01);
        ng.gain.exponentialRampToValueAtTime(0.0008, now + 0.25);
        src.connect(bp).connect(ng).connect(masterGain);
        trackVoice(src);
        src.start(now);
        src.stop(now + 0.27);
      }
      return true;
    }

    if (mat === 'tree' || mat === 'wall') {
      // Deep dull timber/concrete thud (plus light foliage rustle for trees)
      const thud = ac.createOscillator();
      thud.type = 'sine';
      thud.frequency.setValueAtTime(mat === 'tree' ? 145 : 185, now);
      thud.frequency.exponentialRampToValueAtTime(44, now + 0.20);
      const tg = ac.createGain();
      tg.gain.setValueAtTime(0.001, now);
      tg.gain.linearRampToValueAtTime(0.32 * lvl, now + 0.008);
      tg.gain.exponentialRampToValueAtTime(0.0008, now + 0.22);
      thud.connect(tg).connect(masterGain);
      trackVoice(thud);
      thud.start(now);
      thud.stop(now + 0.24);
      if (noiseBuf) {
        const src = ac.createBufferSource();
        src.buffer = noiseBuf;
        const filt = ac.createBiquadFilter();
        filt.type = mat === 'tree' ? 'bandpass' : 'lowpass';
        filt.frequency.setValueAtTime(mat === 'tree' ? 1450 : 540, now);
        filt.frequency.exponentialRampToValueAtTime(mat === 'tree' ? 420 : 140, now + 0.24);
        const ng = ac.createGain();
        ng.gain.setValueAtTime(0.001, now);
        ng.gain.linearRampToValueAtTime((mat === 'tree' ? 0.18 : 0.28) * lvl, now + 0.01);
        ng.gain.exponentialRampToValueAtTime(0.0008, now + 0.25);
        src.connect(filt).connect(ng).connect(masterGain);
        trackVoice(src);
        src.start(now);
        src.stop(now + 0.27);
      }
      return true;
    }

    // Default: vehicle body metallic crunch
    playBufferOrFallback('crash', Math.min(0.85, 0.25 + lvl * 0.6), (t0) => {
      if (!noiseBuf) return;
      const src = ac.createBufferSource();
      src.buffer = noiseBuf;
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1080, t0);
      bp.frequency.exponentialRampToValueAtTime(220, t0 + 0.28);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.001, t0);
      g.gain.linearRampToValueAtTime(0.35 * lvl, t0 + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0008, t0 + 0.30);
      src.connect(bp).connect(g).connect(masterGain);
      trackVoice(src);
      src.start(t0);
      src.stop(t0 + 0.32);
    });
    return true;
  }

  function playExhaustPop() {
    if (!ac || !masterGain || !canSpawn('exhaust_pop', 0.55)) return;
    playBufferOrFallback('exhaust_pop', 0.42, (t0) => {
      if (!noiseBuf) return;
      const src = ac.createBufferSource();
      src.buffer = noiseBuf;
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 340 + rand() * 320;
      bp.Q.value = 1.5;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.001, t0);
      g.gain.linearRampToValueAtTime(0.18, t0 + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0008, t0 + 0.09);
      src.connect(bp).connect(g).connect(masterGain);
      trackVoice(src);
      src.start(t0);
      src.stop(t0 + 0.11);
    });
  }

  function updateDriving({ active, profile, speedAbs, maxSpeed, throttle, braking, handbrake, steerAbs, dt }) {
    if (!initialized || !ac || !engGain || !softBrakeGain || !screechMasterGain) return;
    const now = ac.currentTime;

    if (!active) {
      engGain.gain.setTargetAtTime(0.0001, now, 0.08);
      turboGain.gain.setTargetAtTime(0.0001, now, 0.08);
      softBrakeGain.gain.setTargetAtTime(0.0001, now, 0.06);
      screechMasterGain.gain.setTargetAtTime(0.0001, now, 0.06);
      prevSpeed = 0;
      prevThrottle = 0;
      return;
    }

    if (profile && profile !== currentProfile) applyEngineProfile(profile);
    const p = ENGINE_PROFILES[currentProfile] || ENGINE_PROFILES.bugatti;

    // Simulate multi-gear RPM curve
    const speedRatio = Math.min(1, speedAbs / Math.max(8, maxSpeed || 50));
    const gear = currentProfile === 'ev' ? 1 : Math.min(6, 1 + Math.floor(speedRatio * 5.2));
    const gearFrac = currentProfile === 'ev' ? speedRatio : ((speedRatio * 5.2) % 1);
    const targetRpm = Math.min(1, 0.12 + gearFrac * 0.65 + throttle * 0.24 + (gear > 1 ? 0.08 : 0));
    smoothedRpm += (targetRpm - smoothedRpm) * Math.min(1, dt * 8.5);

    const freqA = p.baseHz + (p.maxHz - p.baseHz) * smoothedRpm;
    oscA.frequency.setTargetAtTime(freqA, now, 0.035);
    oscB.frequency.setTargetAtTime(freqA * p.subMul, now, 0.035);
    engFilter.frequency.setTargetAtTime(p.lpMin + (p.lpMax - p.lpMin) * (0.25 + smoothedRpm * 0.75), now, 0.05);

    const targetGain = p.gain * (0.45 + 0.55 * smoothedRpm + throttle * 0.22);
    engGain.gain.setTargetAtTime(targetGain, now, 0.05);

    if (p.turbo > 0) {
      oscTurbo.frequency.setTargetAtTime(750 + smoothedRpm * 2400, now, 0.04);
      turboGain.gain.setTargetAtTime(p.turbo * Math.max(0, smoothedRpm - 0.35) * (0.4 + throttle * 0.8), now, 0.06);
    } else {
      turboGain.gain.setTargetAtTime(0.0001, now, 0.06);
    }

    // Deceleration & exhaust crackle on lift-off (Bugatti / Sport)
    const decel = dt > 0.0005 ? Math.max(0, (prevSpeed - speedAbs) / dt) : 0;
    if ((currentProfile === 'bugatti' || currentProfile === 'sport') && prevThrottle > 0.6 && throttle < 0.1 && speedAbs > 14 && (now - lastCrackleAt) > 1.1) {
      lastCrackleAt = now;
      playExhaustPop();
    }

    // TransJakarta pneumatic air-brake hiss when coming to a stop
    if (currentProfile === 'transjakarta' && prevSpeed > 4.2 && speedAbs < 1.8 && braking && (now - lastAirBrakeAt) > 2.2) {
      lastAirBrakeAt = now;
      playAirBrake(0.9);
    }

    // Normal brake pad friction vs emergency hard-brake / drift tire screech
    const hardBrake = (braking && decel > 10.5 && speedAbs > 5.0) || (handbrake && speedAbs > 4.5);
    const driftSlip = speedAbs > 10.5 && steerAbs > 0.65 && (handbrake || speedAbs > 18.0);
    const screechLvl = hardBrake || driftSlip ? Math.min(0.42, 0.14 + Math.min(1, speedAbs / 24) * 0.26) : 0.0001;
    const softLvl = (braking && !hardBrake && speedAbs > 1.2) ? Math.min(0.14, 0.04 + Math.min(1, decel / 12) * 0.09) : 0.0001;

    softBrakeGain.gain.setTargetAtTime(softLvl, now, 0.045);
    screechMasterGain.gain.setTargetAtTime(screechLvl, now, hardBrake || driftSlip ? 0.03 : 0.09);

    prevThrottle = throttle;
    prevSpeed = speedAbs;
  }

  function playRadio(index = radioIdx) {
    if (!radioEl) return;
    radioIdx = (index + GTA_RADIO_STATIONS.length) % GTA_RADIO_STATIONS.length;
    const st = GTA_RADIO_STATIONS[radioIdx];
    radioPlaying = true;
    radioStatus = `Menghubungkan ${st.freq}...`;
    notifyRadio();
    radioEl.src = st.url;
    radioEl.play()
      .then(() => {
        radioStatus = `ON AIR · ${st.name}`;
        notifyRadio();
      })
      .catch(() => {
        if (st.fallbackUrl && radioEl.src !== st.fallbackUrl) {
          radioEl.src = st.fallbackUrl;
          radioEl.play()
            .then(() => {
              radioStatus = `ON AIR · ${st.name}`;
              notifyRadio();
            })
            .catch(() => {
              radioPlaying = false;
              radioStatus = 'Stream sibuk — pilih FM lain';
              notifyRadio();
            });
        } else {
          radioPlaying = false;
          radioStatus = 'Stream diblokir/sibuk';
          notifyRadio();
        }
      });
  }

  function stopRadio() {
    radioPlaying = false;
    if (radioEl) {
      try { radioEl.pause(); } catch (_) {}
    }
    const st = GTA_RADIO_STATIONS[radioIdx] || GTA_RADIO_STATIONS[0];
    radioStatus = `Siap · ${st.freq}`;
    notifyRadio();
  }

  function toggleRadio() {
    if (radioPlaying) stopRadio();
    else playRadio(radioIdx);
    return radioPlaying;
  }

  function setMuted(m) {
    muted = !!m;
    if (masterGain && ac) masterGain.gain.setTargetAtTime(muted ? 0 : 0.72, ac.currentTime, 0.04);
    if (radioEl) radioEl.muted = muted;
  }

  function dispose() {
    disposed = true;
    stopRadio();
    if (radioEl) {
      try { radioEl.src = ''; } catch (_) {}
    }
    if (ac) {
      try { ac.close(); } catch (_) {}
      ac = null;
    }
    radioListeners.clear();
  }

  return {
    unlock: ensureContext,
    setProfile: applyEngineProfile,
    updateDriving,
    playHorn,
    playNpcHorn,
    playAirBrake,
    playDoor,
    playCrash,
    playRadio,
    stopRadio,
    toggleRadio,
    nextRadio: () => playRadio(radioIdx + 1),
    prevRadio: () => playRadio(radioIdx - 1),
    onRadioChange: (fn) => { radioListeners.add(fn); notifyRadio(); return () => radioListeners.delete(fn); },
    getRadioState: () => ({ playing: radioPlaying, index: radioIdx, station: GTA_RADIO_STATIONS[radioIdx], status: radioStatus }),
    getSfxStats: () => ({ lastCrashMaterial, lastCrashCount }),
    setMuted,
    isMuted: () => muted,
    dispose,
  };
}
