/**
 * src/gta/gta-mode.js
 * Grand Theft Batavia — Permanent GTA Third-Person Walk & Drive Gameplay Layer on JakSim's Jakarta Map.
 * - Zero Math.random(), zero hot-loop allocations.
 * - Millimeter-exact road/sidewalk/ground elevation (ROADCLS + roadIntel).
 * - Solid multi-layer collision: buildings, tree trunks, parked cars, live AI traffic (VEH), and NPCs (PEDS).
 * - GTA V Minimap Radar + Fullscreen Interactive Map (M) + Real Road-Graph GPS Navigation.
 * - Web performance presets (Ringan / Seimbang / Ultra) disabling diorama-only overhead at street level.
 */
import * as THREE from 'three';
import './gta-hud.css';
import { createGtaAudio, GTA_RADIO_STATIONS } from './gta-audio.js';
import { GTA_VEHICLES, createVehicleInstance, createPlayerCharacter } from './gta-vehicles.js';
import { createGtaCollision } from './gta-collision.js';
import { createGtaMap, JAKARTA_POIS } from './gta-map.js';

const CAMERA_MODES = [
  { id: 'chase', label: 'Biasa (GTA V)', distMul: 1.0, heightAdd: 0.0, fov: 56 },
  { id: 'hood', label: 'Kap / Dekat', distMul: 0.0, heightAdd: 0.0, fov: 64 },
  { id: 'wide', label: 'Sinematik', distMul: 1.48, heightAdd: 1.25, fov: 52 },
];

const TIME_PRESETS = [
  { label: 'Pagi', hour: 8.2 },
  { label: 'Siang', hour: 12.6 },
  { label: 'Golden Hour', hour: 16.85 },
  { label: 'Malam', hour: 21.25 },
];

const SAVE_KEY = 'gtb.save.v1';

const PERF_PRESETS = [
  { level: 0, label: 'Ringan', dprCap: 0.80, dprMin: 0.58, far: 540, cullMax: 220, detailMaxR: 130, treeMaxR: 300, treeNearR: 70, turfMaxR: 55, vehMaxR: 200, pedMaxR: 110, pedNearR: 50, streetMaxR: 160, shadowSpan: 220, zoom: 2.1, trafficScale: 0.38, useLotProxy: true, noMsaa: true, noVolClouds: true, noPostAO: true, noTaa: true, noBloom: true, noGrass: true, noDynShadow: true, dynEvery: 8, targetFps: 60 },
  { level: 1, label: 'Medium', dprCap: 1.00, dprMin: 0.70, far: 760, cullMax: 300, detailMaxR: 190, treeMaxR: 460, treeNearR: 120, turfMaxR: 95, vehMaxR: 300, pedMaxR: 165, pedNearR: 75, streetMaxR: 220, shadowSpan: 300, zoom: 2.65, trafficScale: 0.50, useLotProxy: true, noMsaa: true, noVolClouds: true, noPostAO: true, noTaa: true, noBloom: true, noGrass: true, noDynShadow: true, dynEvery: 6, targetFps: 60 },
  // Ultra 60 FPS: full facade/post quality, but bounded streaming like Medium.
  // Detail radius 420 m = 2x210 m place-streamer cells; shadow span 400 m = 200 m radius.
  // DRS (below) now also runs on Ultra, stepping DPR 1.25 -> 0.85 to hold 60.
  { level: 2, label: 'Ultra', streaming: true, streamCell: 420, postHalf: true, motionBlurSpeed: 18, dprCap: 1.25, dprMin: 0.85, far: 1450, cullMax: 700, detailMaxR: 420, treeMaxR: 700, treeNearR: 180, turfMaxR: 160, vehMaxR: 520, pedMaxR: 300, pedNearR: 120, streetMaxR: 420, shadowSpan: 400, zoom: 3.5, trafficScale: 0.85, useLotProxy: true, noMsaa: false, noVolClouds: false, noPostAO: false, noTaa: false, noBloom: false, noGrass: false, noDynShadow: false, dynEvery: 3, targetFps: 60 },
];

// Pre-allocated scratch buffers (zero per-frame heap allocations)
const _atOut = [0, 0, 0, 1];
const _colOut = { x: 0, z: 0, hit: false, poleBroken: false, material: 'wall' };
const _gndOut = { y: 0, slopePitch: 0 };
const _propOpts = { isVehicle: true, speed: 0, vx: 0, vz: 0 };
const _hornOut = { pedCount: 0, vehBlocked: false };
const _lookTarget = new THREE.Vector3();
const _camGoal = new THREE.Vector3();
const _camCur = new THREE.Vector3();
const _camLookCur = new THREE.Vector3();
const _camDir = new THREE.Vector3();

function wrapAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function lerpAngle(a, b, k) {
  return a + wrapAngle(b - a) * k;
}

function fmtWib(hour) {
  const hNorm = ((hour % 24) + 24) % 24;
  const hh = Math.floor(hNorm);
  const mm = Math.floor((hNorm - hh) * 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} WIB`;
}

export function initGtaMode(ctx) {
  const scope = ctx.resources.createScope('gta-mode');
  const { scene, CAM, ENV, CITY_SCHED, renderer } = ctx;

  const gtaRoot = new THREE.Group();
  gtaRoot.name = 'GTA_WorldRoot';
  gtaRoot.userData.dyn = true;
  gtaRoot.visible = false;
  scene.add(gtaRoot);

  const audio = createGtaAudio();
  const collision = createGtaCollision(ctx);
  const keys = Object.create(null);
  const touchKeys = Object.create(null);

  let playerChar = null;
  let activeVehicle = null;
  const vehicleCache = new Map();
  let selectedVehIdx = 0;

  let active = false;
  let mode = 'drive'; // 'drive' | 'walk'
  let camModeIdx = 0;
  let headlightsMode = 'auto';
  let hornFlashTimer = 0;
  let timePresetIdx = 0; // Synced to initial JakSim clock (08:00 Pagi unless restored from save)
  let perfIdx = ctx.CFG?.mobileLite ? 0 : 1; // Ringan on mobile/Capacitor, Medium on desktop
  let savedRadioIdx = 0;
  let userMutedRadio = false;
  let pendingAutoRadio = false;
  let npcHonkTimer = 0;
  let warnPedTimer = 0;
  let saveTimer = 0;
  let touchHudEnabled = Boolean(ctx.CFG?.mobileLite || (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches));

  const player = { x: 0, y: 0, z: 0, vy: 0, yaw: 0, speed: 0, grounded: true };
  const veh = { x: 0, y: 0, z: 0, yaw: 0, speed: 0, steer: 0, wheelSpin: 0, pitch: 0, roll: 0, suspY: 0, suspVy: 0, slopePitch: 0 };

  function loadSavedState() {
    if (typeof localStorage === 'undefined') return null;
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) return null;
      const d = JSON.parse(raw);
      return d && typeof d === 'object' ? d : null;
    } catch (_) {
      return null;
    }
  }

  function saveStateNow() {
    if (!active || typeof localStorage === 'undefined') return;
    try {
      const snap = {
        v: 1,
        perfIdx,
        selectedVehIdx,
        radioIdx: audio.getRadioState().index,
        timePresetIdx,
        x: Math.round(veh.x * 10) / 10,
        z: Math.round(veh.z * 10) / 10,
        yaw: Math.round(veh.yaw * 1000) / 1000,
      };
      localStorage.setItem(SAVE_KEY, JSON.stringify(snap));
    } catch (_) {}
  }

  function ensureAutoRadioOnGesture() {
    if (!active || mode !== 'drive' || userMutedRadio || !pendingAutoRadio) return;
    pendingAutoRadio = false;
    audio.playRadio(audio.getRadioState().index ?? savedRadioIdx);
  }

  let orbitYawOffset = 0;
  let orbitPitch = 0.22;
  let orbitZoomMul = 1.0;
  let orbitDragActive = false;
  let orbitPointerId = -1;
  let orbitLastX = 0;
  let orbitLastY = 0;
  let orbitIdleSec = 5;
  let camInitialized = false;

  let streetTimer = 0;
  let lastStreetX = 1e9;
  let lastStreetZ = 1e9;
  let currentStreetName = 'Jl. Medan Merdeka Selatan';
  let hudTimer = 0;
  let mapTimer = 0;
  let lastMapX = 1e9;
  let lastMapZ = 1e9;
  let lastMapYaw = 999;
  let autoActivated = false;
  let fpsCount = 0;
  let fpsLastMs = 0;
  let fpsVal = 60;
  let lowFpsStreak = 0;
  let highFpsStreak = 0;
  let dprScaleAdj = 1.0;

  function getTargetDpr() {
    const p = PERF_PRESETS[perfIdx];
    const nativeDpr = Math.min(2, window.devicePixelRatio || 1);
    return Math.round(Math.max(p.dprMin || 0.70, Math.min(nativeDpr, p.dprCap * dprScaleAdj)) * 100) / 100;
  }

  const qs = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
  const blockedAuto = Boolean(
    qs.has('e2e') || qs.has('bench') || qs.has('citywide') || qs.has('envBench') ||
    qs.has('envCond') || qs.has('envSlice') || qs.get('gta') === '0'
  );

  function applyPerfPreset(idx, resetAdj = true) {
    perfIdx = (idx + PERF_PRESETS.length) % PERF_PRESETS.length;
    if (resetAdj) dprScaleAdj = 1.0;
    const p = PERF_PRESETS[perfIdx];
    ctx.state._archBypassVol = !!p.noVolClouds;
    ctx.state.AO_ON = !p.noPostAO;
    if (ctx.gtao && p.noPostAO) {
      ctx.gtao.enabled = false;
      ctx.gtao.blendIntensity = 0;
    }
    if (ctx.sscsPass && p.noPostAO) {
      ctx.sscsPass.enabled = false;
      if (ctx.sscsPass.uniforms?.uSscsOn) ctx.sscsPass.uniforms.uSscsOn.value = 0;
    }
    if (ctx.bloom && ctx.bloom.supported !== false) {
      ctx.bloom.enabled = !p.noBloom;
      if (p.noBloom && ctx.GRADE?.uniforms?.uBloomStr) ctx.GRADE.uniforms.uBloomStr.value = 0;
    }
    if (ctx.CFG) {
      ctx.CFG.dynEvery = p.dynEvery;
    }
    if (typeof ctx.setSceneMsaa === 'function') {
      ctx.setSceneMsaa(p.noMsaa ? 0 : (ctx.CFG?.msaa || 2));
    }
    if (ctx.lotTileProxy?.setActive) {
      ctx.lotTileProxy.setActive(!!p.useLotProxy);
      ctx.state._staticVisDirty = true;
    }
    if (typeof ctx.resize === 'function') {
      ctx.resize();
    } else if (renderer && typeof renderer.setPixelRatio === 'function') {
      const nextDpr = getTargetDpr();
      if (ctx.CFG) ctx.CFG.dpr = nextDpr;
      renderer.setPixelRatio(nextDpr);
      ctx.scheduleResize?.(20);
    }
    // Trigger immediate MODS/LMK_DETAIL/TreeLOD distance culling sync on preset switch
    window.__modKey = '';
    ctx.updateTreeLOD?.(true);
    if (resetAdj) saveStateNow();
    syncHudPanels();
  }

  function findNearestRoadPose(targetX, targetZ) {
    const edges = ctx.EDGES;
    let bestD2 = Infinity;
    let bestX = targetX;
    let bestZ = targetZ;
    let bestYaw = 0;
    let bestY = collision.getSurfaceY(targetX, targetZ);
    let bestName = 'Jakarta Pusat';

    if (Array.isArray(edges) && edges.length > 0) {
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        if (!e || !e.pl || e.pl.L < 12 || e.isTinyAlley || e.isAlley || e.isToll) continue;
        if ((e.yA || 0) > 1.2 || (e.yB || 0) > 1.2) continue;
        const dm2 = (e.midX - targetX) ** 2 + (e.midZ - targetZ) ** 2;
        if (dm2 > Math.min(bestD2 + 6400, 90000)) continue;

        const samples = Math.min(7, Math.max(3, Math.ceil(e.pl.L / 24)));
        for (let k = 0; k < samples; k++) {
          const s = (e.pl.L * (k + 0.5)) / samples;
          e.pl.atInto(s, _atOut);
          const dx = _atOut[2];
          const dz = _atOut[3];
          const laneOff = Array.isArray(e.laneOffs) && e.laneOffs.length ? e.laneOffs[0] : 0;
          const px = _atOut[0] - dz * laneOff;
          const pz = _atOut[1] + dx * laneOff;
          const d2 = (px - targetX) ** 2 + (pz - targetZ) ** 2;
          if (d2 < bestD2 && collision.isClearOfObstacles(px, pz, 1.55)) {
            bestD2 = d2;
            bestX = px;
            bestZ = pz;
            bestYaw = Math.atan2(dx, dz);
            bestY = collision.getSurfaceY(px, pz, false, 0.6);
            bestName = e.r?.n || e.r?.ref || 'Jalan Jakarta';
          }
        }
      }
    }

    return { x: bestX, z: bestZ, y: bestY, yaw: bestYaw, roadName: bestName };
  }

  function lookupStreetName(x, z) {
    const edges = ctx.EDGES;
    if (!Array.isArray(edges) || !edges.length) return currentStreetName;
    let bestD2 = 2200;
    let name = null;
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      if (!e || !e.r?.n) continue;
      const d2 = (e.midX - x) ** 2 + (e.midZ - z) ** 2;
      if (d2 < bestD2) {
        bestD2 = d2;
        name = e.r.n;
      }
    }
    return name || currentStreetName;
  }

  function ensureActors() {
    if (!playerChar) {
      playerChar = createPlayerCharacter();
      gtaRoot.add(playerChar.root);
    }
    if (!activeVehicle) {
      selectVehicle(selectedVehIdx, false);
    }
  }

  function selectVehicle(index, playSfx = true) {
    selectedVehIdx = (index + GTA_VEHICLES.length) % GTA_VEHICLES.length;
    const spec = GTA_VEHICLES[selectedVehIdx];
    if (activeVehicle) activeVehicle.root.visible = false;

    let inst = vehicleCache.get(spec.id);
    if (!inst) {
      inst = createVehicleInstance(spec);
      vehicleCache.set(spec.id, inst);
      gtaRoot.add(inst.root);
    }
    activeVehicle = inst;
    activeVehicle.root.visible = true;
    veh.y = collision.getSurfaceY(veh.x, veh.z);
    activeVehicle.root.position.set(veh.x, veh.y, veh.z);
    activeVehicle.root.rotation.set(0, veh.yaw, 0);
    audio.setProfile(spec.audioProfile);
    if (playSfx) audio.playDoor(false);
    saveStateNow();
    syncHudPanels();
  }

  function placeAtWorldXZ(wx, wz) {
    const pose = findNearestRoadPose(wx, wz);
    veh.x = pose.x;
    veh.z = pose.z;
    veh.y = pose.y;
    veh.yaw = pose.yaw;
    veh.speed = 0;
    veh.steer = 0;
    veh.pitch = 0;
    veh.roll = 0;
    veh.suspY = 0;
    veh.suspVy = 0;
    veh.slopePitch = 0;

    const spec = activeVehicle?.spec || GTA_VEHICLES[selectedVehIdx];
    const side = spec.exitSide || 1.6;
    const lx = Math.cos(veh.yaw);
    const lz = -Math.sin(veh.yaw);
    player.x = veh.x + lx * side;
    player.z = veh.z + lz * side;
    player.y = collision.getSurfaceY(player.x, player.z);
    player.yaw = veh.yaw;
    player.speed = 0;
    player.vy = 0;
    player.grounded = true;

    currentStreetName = pose.roadName;
    camInitialized = false;
    orbitYawOffset = 0;

    if (activeVehicle) {
      activeVehicle.root.position.set(veh.x, veh.y, veh.z);
      activeVehicle.root.rotation.set(0, veh.yaw, 0);
    }
    if (playerChar) {
      playerChar.root.position.set(player.x, player.y, player.z);
      playerChar.root.rotation.set(0, player.yaw, 0);
    }
    syncHudPanels();
  }

  function placeAtLandmark(lon, lat) {
    const xz = typeof ctx.toXZ === 'function' ? ctx.toXZ(lon, lat) : [0, 0];
    placeAtWorldXZ(xz[0], xz[1]);
  }

  function setPlayMode(nextMode) {
    if (nextMode !== 'drive' && nextMode !== 'walk') return;
    if (mode === nextMode) return;
    const spec = activeVehicle?.spec || GTA_VEHICLES[selectedVehIdx];

    if (nextMode === 'walk') {
      const lx = Math.cos(veh.yaw);
      const lz = -Math.sin(veh.yaw);
      const side = spec.exitSide || 1.55;
      let ex = veh.x + lx * side;
      let ez = veh.z + lz * side;
      if (!collision.isClearOfObstacles(ex, ez, 0.55)) {
        ex = veh.x - lx * side;
        ez = veh.z - lz * side;
      }
      if (!collision.isClearOfObstacles(ex, ez, 0.55)) {
        ex = veh.x;
        ez = veh.z;
      }
      player.x = ex;
      player.z = ez;
      player.y = collision.getSurfaceY(ex, ez, true, veh.y);
      player.yaw = veh.yaw;
      player.vy = 0;
      player.speed = 0;
      player.grounded = true;
      mode = 'walk';
      // Auto-Radio OFF whenever stepping out of the vehicle!
      pendingAutoRadio = false;
      audio.stopRadio();
      if (playerChar) {
        playerChar.root.visible = true;
        playerChar.root.position.set(player.x, player.y, player.z);
        playerChar.root.rotation.set(0, player.yaw, 0);
      }
      if (activeVehicle) activeVehicle.doorOpenTarget = 1.0;
      audio.playDoor(true);
      setTimeout(() => { if (activeVehicle) activeVehicle.doorOpenTarget = 0.0; }, 900);
    } else {
      mode = 'drive';
      if (playerChar) playerChar.root.visible = false;
      if (activeVehicle) activeVehicle.doorOpenTarget = 0.85;
      audio.playDoor(false);
      // Auto-Radio ON whenever entering the vehicle!
      userMutedRadio = false;
      audio.playRadio(savedRadioIdx);
      pendingAutoRadio = true;
      setTimeout(() => { if (activeVehicle) activeVehicle.doorOpenTarget = 0.0; }, 650);
    }
    orbitYawOffset = 0;
    syncHudPanels();
  }

  function toggleEnterExit() {
    if (mode === 'drive') {
      setPlayMode('walk');
      return;
    }
    const spec = activeVehicle?.spec || GTA_VEHICLES[selectedVehIdx];
    const dist = Math.hypot(player.x - veh.x, player.z - veh.z);
    if (dist <= (spec.enterRadius || 5.5) + 1.5) {
      setPlayMode('drive');
    } else {
      const pose = findNearestRoadPose(player.x, player.z);
      veh.x = pose.x; veh.z = pose.z; veh.y = pose.y; veh.yaw = pose.yaw; veh.speed = 0;
      if (activeVehicle) {
        activeVehicle.root.position.set(veh.x, veh.y, veh.z);
        activeVehicle.root.rotation.set(0, veh.yaw, 0);
      }
      setPlayMode('drive');
    }
  }

  function enterGtaMode() {
    if (active) return;

    // Restore persisted graphics preset, vehicle, radio station, time & position from localStorage!
    const saved = qs.has('resetSave') ? null : loadSavedState();
    if (saved) {
      if (Number.isInteger(saved.perfIdx) && saved.perfIdx >= 0 && saved.perfIdx < PERF_PRESETS.length) {
        perfIdx = saved.perfIdx;
      }
      if (Number.isInteger(saved.selectedVehIdx) && saved.selectedVehIdx >= 0 && saved.selectedVehIdx < GTA_VEHICLES.length) {
        selectedVehIdx = saved.selectedVehIdx;
      }
      if (Number.isInteger(saved.radioIdx) && saved.radioIdx >= 0 && saved.radioIdx < GTA_RADIO_STATIONS.length) {
        savedRadioIdx = saved.radioIdx;
      }
      if (Number.isInteger(saved.timePresetIdx) && saved.timePresetIdx >= 0 && saved.timePresetIdx < TIME_PRESETS.length) {
        timePresetIdx = saved.timePresetIdx;
        ENV.realtime = false;
        ENV.hour = TIME_PRESETS[timePresetIdx].hour;
        CITY_SCHED?.update?.(ENV.hour);
      }
    }

    ensureActors();
    active = true;
    gtaRoot.visible = true;
    document.body.classList.add('gta-mode');
    hudEl.classList.toggle('touch-on', touchHudEnabled);

    // Disable miniature diorama tilt-shift permanently in GTA mode
    if (ctx.focus) ctx.focus.tiltEnabled = false;

    const hasValidSavedPos = saved && Number.isFinite(saved.x) && Number.isFinite(saved.z)
      && saved.x > ctx.SX0 + 35 && saved.x < ctx.SX1 - 35
      && saved.z > ctx.SZ0 + 35 && saved.z < ctx.SZ1 - 35;

    if (hasValidSavedPos) {
      if (collision.isClearOfObstacles(saved.x, saved.z, 1.35)) {
        veh.x = saved.x;
        veh.z = saved.z;
        veh.y = collision.getSurfaceY(saved.x, saved.z, false, 0.6);
        veh.yaw = Number.isFinite(saved.yaw) ? saved.yaw : 0;
        veh.speed = 0;
        currentStreetName = lookupStreetName(veh.x, veh.z);
        if (activeVehicle) {
          activeVehicle.root.position.set(veh.x, veh.y, veh.z);
          activeVehicle.root.rotation.set(0, veh.yaw, 0);
        }
      } else {
        placeAtWorldXZ(saved.x, saved.z);
      }
    } else {
      // Default iconic spawn on Jl. Medan Merdeka Selatan beside Monas
      placeAtLandmark(106.8271, -6.1812);
    }

    applyPerfPreset(perfIdx);

    // Auto-Radio ON on entering drive mode (retries seamlessly on first user gesture if browser autoplay blocked)
    if (mode === 'drive' && !userMutedRadio) {
      audio.playRadio(savedRadioIdx);
      pendingAutoRadio = true;
    }

    // Pre-set an initial scenic GPS route to Bundaran HI so navigation works immediately!
    gtaMap.drawMinimap(veh.x, veh.z, veh.yaw);
    gtaMap.setDestinationByPoi('hi');

    if (playerChar) playerChar.root.visible = mode === 'walk';
    if (activeVehicle) activeVehicle.root.visible = true;
    saveStateNow();
    syncHudPanels();
  }

  function cycleCameraMode(dir = 1) {
    camModeIdx = (camModeIdx + dir + CAMERA_MODES.length) % CAMERA_MODES.length;
    orbitYawOffset = 0;
    syncHudPanels();
  }

  function cycleHeadlights() {
    headlightsMode = headlightsMode === 'auto' ? 'on' : headlightsMode === 'on' ? 'off' : 'auto';
    syncHudPanels();
  }

  function cycleTimePreset() {
    timePresetIdx = (timePresetIdx + 1) % TIME_PRESETS.length;
    const preset = TIME_PRESETS[timePresetIdx];
    ENV.realtime = false;
    ENV.hour = preset.hour;
    const tEl = document.getElementById('time');
    if (tEl) tEl.value = String(preset.hour);
    CITY_SCHED?.update?.(ENV.hour);
    saveStateNow();
    syncHudPanels();
  }

  function triggerHorn() {
    const spec = activeVehicle?.spec || GTA_VEHICLES[selectedVehIdx];
    audio.unlock();
    if (audio.playHorn(spec.audioProfile)) {
      hornFlashTimer = 0.28;
      collision.emitHornAlert(veh.x, veh.z, veh.yaw, _hornOut);
      if (_hornOut.vehBlocked) npcHonkTimer = 0.34;
    }
  }

  // =========================================================================
  // HUD & MAP MODAL CONSTRUCTION
  // =========================================================================
  const hudEl = document.createElement('div');
  hudEl.id = 'gta-hud';
  hudEl.innerHTML = `
    <div class="gta-topbar">
      <button type="button" class="gta-btn" data-act="time" id="gta-time-btn">☀ Golden Hour</button>
      <button type="button" class="gta-btn" data-act="radio-pop" id="gta-radio-btn">📻 Prambors FM <kbd>Y</kbd></button>
      <button type="button" class="gta-btn" data-act="enter-exit" id="gta-car-btn">🚗 Mobil <kbd>E</kbd></button>
      <button type="button" class="gta-btn" data-act="garage-pop" id="gta-garage-btn">🏁 Garasi</button>
      <button type="button" class="gta-btn" data-act="lights" id="gta-led-btn">💡 Auto <kbd>L</kbd></button>
      <button type="button" class="gta-btn" data-act="map-toggle" id="gta-map-btn">🗺 Map <kbd>M</kbd></button>
      <button type="button" class="gta-btn" data-act="horn">📯 Klakson <kbd>B</kbd></button>
      <button type="button" class="gta-btn" data-act="reset" title="Kembalikan ke aspal terdekat">↺ Jalan <kbd>R</kbd></button>
      <button type="button" class="gta-btn" data-act="touch-toggle" id="gta-touch-btn" title="Tampilkan / sembunyikan kontrol sentuh HP">🎮</button>
      <span class="gta-sep"></span>
      <button type="button" class="gta-btn accent" data-act="perf" id="gta-perf-btn" title="Mode Grafik & Target 60 FPS">⚡ Medium</button>
    </div>

    <div class="gta-touch-layer" id="gta-touch-layer" aria-label="Kontrol Sentuh Mobile">
      <div class="gta-touch-left">
        <button type="button" class="gta-tbtn" data-tkey="a" aria-label="Belok Kiri">◀</button>
        <button type="button" class="gta-tbtn" data-tkey="d" aria-label="Belok Kanan">▶</button>
      </div>
      <div class="gta-touch-right">
        <div class="gta-touch-row">
          <button type="button" class="gta-tbtn mini" data-act="horn" aria-label="Klakson">📯</button>
          <button type="button" class="gta-tbtn mini" data-act="enter-exit" aria-label="Masuk / Turun">🚗</button>
          <button type="button" class="gta-tbtn mini" data-act="cam-next" aria-label="Kamera">📷</button>
          <button type="button" class="gta-tbtn mini" data-tkey="space" aria-label="Drift / Lompat">⚡</button>
        </div>
        <div class="gta-touch-row">
          <button type="button" class="gta-tbtn brake" data-tkey="s" aria-label="Rem / Mundur">REM</button>
          <button type="button" class="gta-tbtn gas" data-tkey="w" aria-label="Gas / Maju">GAS</button>
        </div>
      </div>
    </div>

    <div class="gta-popover" id="gta-garage-pop">
      <div class="gta-pop-head">
        <h3>Garasi Batavia (8 Kendaraan)</h3>
        <button type="button" class="gta-pop-close" data-act="close-pop">✕</button>
      </div>
      <div class="gta-garage-grid" id="gta-garage-grid"></div>
      <div class="gta-section-lbl">Teleport Cepat Jakarta</div>
      <div class="gta-tp-row" id="gta-tp-row"></div>
    </div>

    <div class="gta-popover" id="gta-radio-pop">
      <div class="gta-pop-head">
        <h3>Radio FM Jakarta</h3>
        <button type="button" class="gta-pop-close" data-act="close-pop">✕</button>
      </div>
      <div class="gta-radio-status" id="gta-radio-status">Siap · Prambors 102.2 FM</div>
      <div style="display:flex;gap:8px;margin-bottom:10px;">
        <button type="button" class="gta-btn active" data-act="radio-toggle" id="gta-radio-play-btn">Putar Radio</button>
        <button type="button" class="gta-btn" data-act="radio-prev">◀ Prev</button>
        <button type="button" class="gta-btn" data-act="radio-next">Next ▶</button>
      </div>
      <div class="gta-radio-list" id="gta-radio-list"></div>
    </div>

    <div class="gta-map-modal" id="gta-map-modal">
      <div class="gta-map-header">
        <h2>Peta & Navigasi GPS Jakarta</h2>
        <div class="gta-map-actions">
          <div class="gta-tp-row" id="gta-map-pois"></div>
          <button type="button" class="gta-btn accent" data-act="map-tp" id="gta-map-tp-btn">⚡ Teleport ke Pin</button>
          <button type="button" class="gta-btn" data-act="map-clear">Hapus Rute</button>
          <button type="button" class="gta-btn active" data-act="map-close">Tutup <kbd>M</kbd></button>
        </div>
      </div>
      <div class="gta-map-stage">
        <canvas id="gta-full-map-cv" width="1200" height="720"></canvas>
        <div class="gta-map-tip">Klik titik mana saja di peta untuk set rute GPS · Drag geser · Scroll zoom</div>
      </div>
    </div>

    <div class="gta-loc-card">
      <div class="gta-nav-pill" id="gta-nav-pill" hidden>
        <span id="gta-nav-text">🧭 GPS Aktif</span>
        <button type="button" class="gta-nav-cancel" data-act="map-clear" title="Batalkan GPS">✕</button>
      </div>
      <div class="gta-minimap-wrap" data-act="map-toggle" title="Buka Peta Besar & Navigasi (M)">
        <canvas id="gta-minimap-cv" width="244" height="146"></canvas>
        <span class="gta-minimap-key">M</span>
      </div>
      <div class="gta-street-sign" id="gta-street-lbl">Jl. Medan Merdeka Selatan</div>
      <div class="gta-meta-pill">
        <span class="wib" id="gta-clock-lbl">16:50 WIB</span>
        <span>·</span>
        <span id="gta-fps-lbl">60 fps</span>
      </div>
    </div>

    <div class="gta-mode-dock">
      <div class="gta-hint-line" id="gta-hint-lbl">WASD Kemudi · Space Drift · E Turun · B Klakson · M Peta · Drag Orbit</div>
      <div class="gta-mode-pills">
        <button type="button" class="gta-mode-btn" data-act="mode-walk" id="gta-walk-btn">🚶 Walk <kbd>1</kbd></button>
        <button type="button" class="gta-mode-btn active" data-act="mode-drive" id="gta-drive-btn">🚗 Drive <kbd>2</kbd></button>
      </div>
    </div>

    <div class="gta-speedo-card" id="gta-speedo-card">
      <div class="gta-speedo-name" id="gta-veh-name">BATAVI BROUILLARD W16</div>
      <div class="gta-speedo-val-row">
        <span class="gta-speedo-num" id="gta-speed-num">0</span>
        <span class="gta-speedo-unit" id="gta-speed-unit">KM/H</span>
      </div>
      <div class="gta-rpm-track"><div class="gta-rpm-fill" id="gta-rpm-fill"></div></div>
      <div class="gta-cam-row">
        <button type="button" class="gta-cam-btn" data-act="cam-prev">‹</button>
        <span class="gta-cam-lbl" id="gta-cam-lbl">Biasa (GTA V) [V]</span>
        <button type="button" class="gta-cam-btn" data-act="cam-next">›</button>
      </div>
    </div>
  `;
  document.body.appendChild(hudEl);

  const garagePop = hudEl.querySelector('#gta-garage-pop');
  const radioPop = hudEl.querySelector('#gta-radio-pop');
  const mapModal = hudEl.querySelector('#gta-map-modal');
  const mapPoisRow = hudEl.querySelector('#gta-map-pois');
  const miniCanvas = hudEl.querySelector('#gta-minimap-cv');
  const fullCanvas = hudEl.querySelector('#gta-full-map-cv');
  const navPillEl = hudEl.querySelector('#gta-nav-pill');
  const navTextEl = hudEl.querySelector('#gta-nav-text');
  const garageGrid = hudEl.querySelector('#gta-garage-grid');
  const tpRow = hudEl.querySelector('#gta-tp-row');
  const radioList = hudEl.querySelector('#gta-radio-list');
  const radioStatusEl = hudEl.querySelector('#gta-radio-status');
  const radioPlayBtn = hudEl.querySelector('#gta-radio-play-btn');
  const radioTopBtn = hudEl.querySelector('#gta-radio-btn');
  const ledBtn = hudEl.querySelector('#gta-led-btn');
  const timeBtn = hudEl.querySelector('#gta-time-btn');
  const perfBtn = hudEl.querySelector('#gta-perf-btn');
  const touchBtn = hudEl.querySelector('#gta-touch-btn');
  const touchLayer = hudEl.querySelector('#gta-touch-layer');
  const walkBtn = hudEl.querySelector('#gta-walk-btn');
  const driveBtn = hudEl.querySelector('#gta-drive-btn');
  const hintLbl = hudEl.querySelector('#gta-hint-lbl');
  const streetLbl = hudEl.querySelector('#gta-street-lbl');
  const clockLbl = hudEl.querySelector('#gta-clock-lbl');
  const fpsLbl = hudEl.querySelector('#gta-fps-lbl');
  const vehNameEl = hudEl.querySelector('#gta-veh-name');
  const speedNumEl = hudEl.querySelector('#gta-speed-num');
  const speedUnitEl = hudEl.querySelector('#gta-speed-unit');
  const rpmFillEl = hudEl.querySelector('#gta-rpm-fill');
  const camLblEl = hudEl.querySelector('#gta-cam-lbl');

  const gtaMap = createGtaMap(ctx, {
    miniCanvas,
    fullCanvas,
    navPillEl,
    navTextEl,
    onTeleport: (wx, wz) => {
      placeAtWorldXZ(wx, wz);
      setMapOpen(false);
    },
  });

  function setMapOpen(open) {
    closePopovers();
    mapModal.classList.toggle('open', open);
    if (open && fullCanvas) {
      const rect = fullCanvas.parentElement.getBoundingClientRect();
      fullCanvas.width = Math.max(640, Math.round(rect.width));
      fullCanvas.height = Math.max(400, Math.round(rect.height));
    }
    gtaMap.setFullOpen(open);
  }

  // Populate Garage vehicle buttons
  for (let i = 0; i < GTA_VEHICLES.length; i++) {
    const v = GTA_VEHICLES[i];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gta-veh-card';
    btn.dataset.vehIdx = String(i);
    btn.innerHTML = `<span class="v-name">${v.label}</span><span class="v-meta">${v.category} · ${v.plateCode} · ${Math.round(v.maxSpeed * 3.6)} km/h</span>`;
    btn.addEventListener('click', () => {
      audio.unlock();
      selectVehicle(i, true);
      if (mode !== 'drive') setPlayMode('drive');
      closePopovers();
    });
    garageGrid.appendChild(btn);
  }

  // Populate Landmark Teleports & Map POI GPS buttons
  for (let i = 0; i < JAKARTA_POIS.length; i++) {
    const lm = JAKARTA_POIS[i];
    const tpBtn = document.createElement('button');
    tpBtn.type = 'button';
    tpBtn.className = 'gta-tp-btn';
    tpBtn.textContent = lm.short;
    tpBtn.addEventListener('click', () => {
      placeAtLandmark(lm.lon, lm.lat);
      closePopovers();
    });
    tpRow.appendChild(tpBtn);

    const navBtn = document.createElement('button');
    navBtn.type = 'button';
    navBtn.className = 'gta-tp-btn';
    navBtn.textContent = `📍 ${lm.short}`;
    navBtn.addEventListener('click', () => {
      gtaMap.setDestinationByPoi(lm.id);
    });
    mapPoisRow.appendChild(navBtn);
  }

  // Populate Radio Station Rows
  for (let i = 0; i < GTA_RADIO_STATIONS.length; i++) {
    const st = GTA_RADIO_STATIONS[i];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gta-radio-row';
    btn.dataset.stIdx = String(i);
    btn.innerHTML = `<span><b>${st.name}</b></span><span style="font-size:11px;color:#94a3b8">${st.freq}</span>`;
    btn.addEventListener('click', () => {
      userMutedRadio = false;
      savedRadioIdx = i;
      audio.playRadio(i);
      saveStateNow();
    });
    radioList.appendChild(btn);
  }

  function closePopovers() {
    garagePop.classList.remove('open');
    radioPop.classList.remove('open');
  }

  function isDarkTime() {
    const h = ((ENV.hour % 24) + 24) % 24;
    return h >= 17.5 || h <= 5.8 || (ENV.rainT || 0) > 0.5;
  }

  function syncHudPanels() {
    const spec = activeVehicle?.spec || GTA_VEHICLES[selectedVehIdx];
    walkBtn.classList.toggle('active', mode === 'walk');
    driveBtn.classList.toggle('active', mode === 'drive');
    vehNameEl.textContent = mode === 'drive' ? spec.label.toUpperCase() : 'PEJALAN KAKI · JAKARTA';
    speedUnitEl.textContent = mode === 'drive' ? 'KM/H' : 'M/S';
    hintLbl.textContent = mode === 'drive'
      ? 'WASD Kemudi · Space Drift · E Turun · B Klakson · M Peta · Drag Orbit'
      : 'WASD Jalan · Shift Lari · Space Lompat · E Masuk Mobil · M Peta';
    camLblEl.textContent = `${CAMERA_MODES[camModeIdx].label} [V]`;
    ledBtn.classList.toggle('active', headlightsMode === 'on' || (headlightsMode === 'auto' && isDarkTime()));
    ledBtn.innerHTML = `💡 ${headlightsMode === 'auto' ? 'Auto' : headlightsMode === 'on' ? 'ON' : 'OFF'} <kbd>L</kbd>`;
    timeBtn.textContent = `☀ ${TIME_PRESETS[timePresetIdx]?.label || 'Waktu'}`;
    perfBtn.textContent = `⚡ ${PERF_PRESETS[perfIdx].label}`;
    if (touchBtn) touchBtn.classList.toggle('active', touchHudEnabled);
    streetLbl.textContent = currentStreetName;

    const cards = garageGrid.children;
    for (let i = 0; i < cards.length; i++) {
      cards[i].classList.toggle('active', i === selectedVehIdx);
    }
  }

  audio.onRadioChange((snap) => {
    if (Number.isInteger(snap.index)) savedRadioIdx = snap.index;
    if (snap.playing) pendingAutoRadio = false;
    radioStatusEl.textContent = snap.status;
    radioPlayBtn.textContent = snap.playing ? 'Stop Radio' : 'Putar Radio';
    radioTopBtn.classList.toggle('active', snap.playing);
    radioTopBtn.innerHTML = `📻 ${snap.playing ? snap.station.freq : 'Prambors FM'} <kbd>Y</kbd>`;
    const rows = radioList.children;
    for (let i = 0; i < rows.length; i++) {
      rows[i].classList.toggle('active', i === snap.index && snap.playing);
    }
  });

  // Multi-touch virtual buttons for Mobile / Capacitor (zero interference with desktop keyboard!)
  if (touchLayer) {
    const activeTouchPtrs = new Map();
    const bindTouchStart = (e) => {
      const btn = e.target?.closest?.('[data-tkey]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      audio.unlock();
      ensureAutoRadioOnGesture();
      const tk = btn.dataset.tkey;
      touchKeys[tk] = true;
      btn.classList.add('pressed');
      activeTouchPtrs.set(e.pointerId, { tk, btn });
      try { btn.setPointerCapture(e.pointerId); } catch (_) {}
    };
    const bindTouchEnd = (e) => {
      const rec = activeTouchPtrs.get(e.pointerId);
      if (!rec) return;
      activeTouchPtrs.delete(e.pointerId);
      rec.btn.classList.remove('pressed');
      let stillHeld = false;
      for (const other of activeTouchPtrs.values()) {
        if (other.tk === rec.tk) { stillHeld = true; break; }
      }
      if (!stillHeld) touchKeys[rec.tk] = false;
    };
    scope.trackListener(touchLayer, 'pointerdown', bindTouchStart);
    scope.trackListener(touchLayer, 'pointerup', bindTouchEnd);
    scope.trackListener(touchLayer, 'pointercancel', bindTouchEnd);
  }

  scope.trackListener(hudEl, 'click', (e) => {
    const btn = e.target?.closest?.('[data-act]');
    if (!btn) return;
    audio.unlock();
    ensureAutoRadioOnGesture();
    const act = btn.dataset.act;
    if (act === 'time') cycleTimePreset();
    else if (act === 'perf') applyPerfPreset(perfIdx + 1);
    else if (act === 'touch-toggle') {
      touchHudEnabled = !touchHudEnabled;
      hudEl.classList.toggle('touch-on', touchHudEnabled);
      syncHudPanels();
    }
    else if (act === 'enter-exit') toggleEnterExit();
    else if (act === 'lights') cycleHeadlights();
    else if (act === 'horn') triggerHorn();
    else if (act === 'map-toggle') setMapOpen(!gtaMap.isFullOpen());
    else if (act === 'map-close') setMapOpen(false);
    else if (act === 'map-clear') gtaMap.clearDestination();
    else if (act === 'map-tp') gtaMap.teleportToDestination();
    else if (act === 'reset') {
      const fx = mode === 'drive' ? veh.x : player.x;
      const fz = mode === 'drive' ? veh.z : player.z;
      placeAtWorldXZ(fx, fz);
    } else if (act === 'garage-pop') {
      const open = !garagePop.classList.contains('open');
      setMapOpen(false);
      closePopovers();
      if (open) garagePop.classList.add('open');
    } else if (act === 'radio-pop') {
      const open = !radioPop.classList.contains('open');
      setMapOpen(false);
      closePopovers();
      if (open) radioPop.classList.add('open');
    } else if (act === 'close-pop') closePopovers();
    else if (act === 'radio-toggle') {
      const playing = audio.toggleRadio();
      userMutedRadio = !playing;
      pendingAutoRadio = false;
      saveStateNow();
    }
    else if (act === 'radio-prev') { userMutedRadio = false; audio.prevRadio(); saveStateNow(); }
    else if (act === 'radio-next') { userMutedRadio = false; audio.nextRadio(); saveStateNow(); }
    else if (act === 'mode-walk') setPlayMode('walk');
    else if (act === 'mode-drive') setPlayMode('drive');
    else if (act === 'cam-prev') cycleCameraMode(-1);
    else if (act === 'cam-next') cycleCameraMode(1);
  });

  const isTextInput = (el) => !!(el && ((el.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes(el.type)) || el.tagName === 'TEXTAREA' || el.isContentEditable));

  scope.trackListener(window, 'keydown', (e) => {
    if (!active || isTextInput(e.target)) return;
    audio.unlock();
    ensureAutoRadioOnGesture();
    const k = e.key.toLowerCase();
    keys[k] = true;
    if (k === ' ' || e.code === 'Space') {
      keys.space = true;
      e.preventDefault();
    }
    if (k.startsWith('arrow')) e.preventDefault();
    if (e.repeat) return;

    if (k === 'm') setMapOpen(!gtaMap.isFullOpen());
    else if (k === 'escape') {
      setMapOpen(false);
      closePopovers();
    } else if (gtaMap.isFullOpen()) {
      return;
    } else if (k === 'e') toggleEnterExit();
    else if (k === '1') setPlayMode('walk');
    else if (k === '2') setPlayMode('drive');
    else if (k === 'v') cycleCameraMode(1);
    else if (k === 'l') cycleHeadlights();
    else if (k === 'b') triggerHorn();
    else if (k === 'y') {
      const playing = audio.toggleRadio();
      userMutedRadio = !playing;
      pendingAutoRadio = false;
      saveStateNow();
    }
    else if (k === 'r') placeAtWorldXZ(mode === 'drive' ? veh.x : player.x, mode === 'drive' ? veh.z : player.z);
  });

  scope.trackListener(window, 'keyup', (e) => {
    const k = e.key.toLowerCase();
    keys[k] = false;
    if (k === ' ' || e.code === 'Space') keys.space = false;
  });

  scope.trackListener(window, 'blur', () => {
    for (const k in keys) keys[k] = false;
    for (const k in touchKeys) touchKeys[k] = false;
    orbitDragActive = false;
    saveStateNow();
  });

  scope.trackListener(window, 'pagehide', () => saveStateNow());
  scope.trackListener(document, 'visibilitychange', () => {
    if (document.hidden) {
      saveStateNow();
      audio.setMuted(true);
    } else if (active) {
      audio.setMuted(false);
    }
  });

  function onPointerDown(e) {
    if (!active) return false;
    audio.unlock();
    ensureAutoRadioOnGesture();
    orbitDragActive = true;
    orbitPointerId = e.pointerId;
    orbitLastX = e.clientX;
    orbitLastY = e.clientY;
    return true;
  }

  function onPointerMove(e) {
    if (!active) return false;
    if (!orbitDragActive || e.pointerId !== orbitPointerId) return true;
    const dx = e.clientX - orbitLastX;
    const dy = e.clientY - orbitLastY;
    orbitLastX = e.clientX;
    orbitLastY = e.clientY;
    orbitYawOffset = wrapAngle(orbitYawOffset - dx * 0.0052);
    orbitPitch = THREE.MathUtils.clamp(orbitPitch + dy * 0.0038, 0.04, 0.72);
    orbitIdleSec = 0;
    return true;
  }

  function onPointerUp(e) {
    if (!active) return false;
    if (e.pointerId === orbitPointerId) {
      orbitDragActive = false;
      orbitPointerId = -1;
    }
    return true;
  }

  function onWheel(e) {
    if (!active) return false;
    e.preventDefault();
    orbitZoomMul = THREE.MathUtils.clamp(orbitZoomMul * Math.exp(e.deltaY * 0.0011), 0.72, 1.65);
    return true;
  }

  // =========================================================================
  // PER-FRAME SIMULATION STEP (ZERO ALLOCATIONS)
  // =========================================================================
  function step(dt, t) {
    if (!autoActivated && !blockedAuto && ctx.state.presentationReady && !ctx.state.__warming) {
      autoActivated = true;
      enterGtaMode();
    }
    if (!active || !activeVehicle) return;

    const sdt = Math.min(0.05, Math.max(0.001, dt));
    const spec = activeVehicle.spec;
    hornFlashTimer = Math.max(0, hornFlashTimer - sdt);
    collision.stepDestructibles(sdt);

    if (npcHonkTimer > 0) {
      npcHonkTimer -= sdt;
      if (npcHonkTimer <= 0) {
        npcHonkTimer = 0;
        audio.playNpcHorn(11);
      }
    }

    // Track REAL wall-clock FPS + smooth Dynamic Resolution Scaling (DRS) targeting >= 60 FPS on Medium without changing any object/shape!
    const nowWallMs = performance.now();
    if (!fpsLastMs) fpsLastMs = nowWallMs;
    fpsCount++;
    const wallElapsedMs = nowWallMs - fpsLastMs;
    if (wallElapsedMs >= 650) {
      fpsVal = Math.round((fpsCount * 1000) / Math.max(1, wallElapsedMs));
      fpsCount = 0;
      fpsLastMs = nowWallMs;
      const p = PERF_PRESETS[perfIdx];
      if (p.targetFps) { // DRS on every preset incl. Ultra: hold 60 by stepping DPR, never by dropping objects
        if (fpsVal < 54) {
          lowFpsStreak++;
          highFpsStreak = 0;
          if (lowFpsStreak >= 2 && p.dprCap * dprScaleAdj > p.dprMin + 0.01) {
            lowFpsStreak = 0;
            dprScaleAdj = Math.max(p.dprMin / p.dprCap, dprScaleAdj - 0.10);
            applyPerfPreset(perfIdx, false);
          }
        } else if (fpsVal >= 59 && dprScaleAdj < 0.99) {
          highFpsStreak++;
          lowFpsStreak = 0;
          if (highFpsStreak >= 6) {
            highFpsStreak = 0;
            dprScaleAdj = Math.min(1.0, dprScaleAdj + 0.06);
            applyPerfPreset(perfIdx, false);
          }
        } else {
          lowFpsStreak = 0;
          highFpsStreak = 0;
        }
      }
    }

    orbitIdleSec += sdt;
    if (!orbitDragActive && mode === 'drive' && Math.abs(veh.speed) > 2.5 && orbitIdleSec > 1.8) {
      orbitYawOffset *= Math.exp(-sdt * 2.6);
      if (Math.abs(orbitYawOffset) < 0.002) orbitYawOffset = 0;
    }

    if (mode === 'drive' && !gtaMap.isFullOpen()) {
      const fwdIn = (keys.w || keys.arrowup || touchKeys.w) ? 1 : 0;
      const revIn = (keys.s || keys.arrowdown || touchKeys.s) ? 1 : 0;
      const leftIn = (keys.a || keys.arrowleft || touchKeys.a) ? 1 : 0;
      const rightIn = (keys.d || keys.arrowright || touchKeys.d) ? 1 : 0;
      const handbrake = Boolean(keys.space || touchKeys.space);

      const steerInput = leftIn - rightIn;
      const speedAbs = Math.abs(veh.speed);
      const grip = spec.grip || 1.0;
      const steerSens = THREE.MathUtils.lerp(1.0, 0.40 / Math.max(0.85, grip * 0.92), Math.min(1, speedAbs / Math.max(12, spec.maxSpeed)));
      const targetSteer = steerInput * 0.56 * steerSens;
      veh.steer += (targetSteer - veh.steer) * Math.min(1, sdt * (9.5 * grip));

      let braking = false;
      let accelDelta = 0;

      if (fwdIn > 0) {
        if (veh.speed < -0.5) {
          braking = true;
          accelDelta = spec.brakeForce;
        } else {
          const topRatio = Math.max(0, 1 - (veh.speed / spec.maxSpeed) * 0.72);
          accelDelta = spec.accel * (0.45 + 0.55 * topRatio);
        }
      } else if (revIn > 0) {
        if (veh.speed > 0.6) {
          braking = true;
          accelDelta = -spec.brakeForce;
        } else {
          accelDelta = -spec.accel * 0.55;
        }
      } else {
        const drag = (1.8 + speedAbs * 0.045) * sdt;
        if (speedAbs <= drag) veh.speed = 0;
        else veh.speed -= Math.sign(veh.speed) * drag;
      }

      if (handbrake) {
        braking = true;
        const hb = spec.brakeForce * 1.35 * sdt;
        if (Math.abs(veh.speed) <= hb) veh.speed = 0;
        else veh.speed -= Math.sign(veh.speed) * hb;
      } else if (accelDelta !== 0) {
        veh.speed += accelDelta * sdt;
      }

      veh.speed = THREE.MathUtils.clamp(veh.speed, -Math.min(14, spec.maxSpeed * 0.35), spec.maxSpeed);

      if (Math.abs(veh.speed) > 0.12) {
        const moveSign = veh.speed >= 0 ? 1 : -1;
        const lowSpeedFactor = Math.min(1, Math.abs(veh.speed) / 4.2);
        const driftBoost = handbrake && Math.abs(veh.speed) > 6 ? (spec.driftBoost || 1.40) : 1.0;
        veh.yaw = wrapAngle(veh.yaw + veh.steer * spec.turnRate * lowSpeedFactor * driftBoost * moveSign * sdt);
      }

      const fx = Math.sin(veh.yaw);
      const fz = Math.cos(veh.yaw);
      let nx = veh.x + fx * veh.speed * sdt;
      let nz = veh.z + fz * veh.speed * sdt;
      const preImpactSpeed = Math.abs(veh.speed);
      const isMovingVeh = preImpactSpeed > 0.02 || fwdIn !== 0 || revIn !== 0;
      let anyCrash = false;
      let crashMaterial = 'vehicle';

      // 1) Solid Building OBB Collision (7-point sampling + axis slide; skip redundant check when fully parked!)
      if (isMovingVeh) {
        if (!collision.isVehicleBuildingBlocked(nx, nz, veh.yaw, spec.hw, spec.hl)) {
          veh.x = nx;
          veh.z = nz;
        } else {
          const okX = !collision.isVehicleBuildingBlocked(nx, veh.z, veh.yaw, spec.hw, spec.hl);
          const okZ = !collision.isVehicleBuildingBlocked(veh.x, nz, veh.yaw, spec.hw, spec.hl);
          if (okX) {
            veh.x = nx;
            veh.speed *= 0.52;
          } else if (okZ) {
            veh.z = nz;
            veh.speed *= 0.52;
          } else {
            veh.x -= fx * Math.sign(veh.speed || 1) * 0.22;
            veh.z -= fz * Math.sign(veh.speed || 1) * 0.22;
            veh.speed = -veh.speed * 0.25;
          }
          anyCrash = true;
          crashMaterial = 'wall';
        }
      }

      // 2) Solid 3D Wall/Fence Raycast (only when moving to save CPU!)
      const carRad = Math.max(0.80, spec.hw * 0.96);
      if (preImpactSpeed > 0.08) {
        collision.resolveWallRaycast(veh.x, veh.y, veh.z, veh.yaw, carRad, _colOut, veh.speed >= 0 ? 1 : -1);
        if (_colOut.hit) {
          veh.x = _colOut.x;
          veh.z = _colOut.z;
          veh.speed *= 0.42;
          anyCrash = true;
          crashMaterial = 'wall';
        }
      }

      // 3) Solid Trees, Fences/Pagar, Bollards, Parked Cars & DESTRUCTIBLE Utility/Lamp Poles (front bumper + center!)
      if (isMovingVeh) {
        _propOpts.isVehicle = true;
        _propOpts.speed = preImpactSpeed;
        _propOpts.vx = fx * veh.speed;
        _propOpts.vz = fz * veh.speed;
        const bumperOff = Math.max(0.6, (spec.hl || 2.2) * 0.56) * (veh.speed >= 0 ? 1 : -1);
        const bx = veh.x + fx * bumperOff;
        const bz = veh.z + fz * bumperOff;
        collision.resolveStaticProps(bx, bz, carRad * 0.92, _colOut, _propOpts);
        if (_colOut.poleBroken) {
          veh.speed *= 0.80;
          veh.suspVy -= 0.75;
          audio.playCrash(Math.min(1, Math.max(0.62, preImpactSpeed / 15)), 'pole');
        }
        if (_colOut.hit) {
          const pushX = _colOut.x - bx;
          const pushZ = _colOut.z - bz;
          if (!collision.isBuildingBlocked(veh.x + pushX, veh.z + pushZ, carRad * 0.7)) {
            veh.x += pushX;
            veh.z += pushZ;
          }
          veh.speed *= 0.45;
          anyCrash = true;
          crashMaterial = _colOut.material || 'wall';
        }
        collision.resolveStaticProps(veh.x, veh.z, carRad, _colOut, _propOpts);
        if (_colOut.poleBroken) {
          veh.speed *= 0.80;
          veh.suspVy -= 0.75;
          audio.playCrash(Math.min(1, Math.max(0.62, preImpactSpeed / 15)), 'pole');
        }
        if (_colOut.hit) {
          if (!collision.isBuildingBlocked(_colOut.x, _colOut.z, carRad * 0.7)) {
            veh.x = _colOut.x;
            veh.z = _colOut.z;
          }
          veh.speed *= 0.45;
          anyCrash = true;
          crashMaterial = _colOut.material || 'wall';
        }
      }

      // 4) Solid Live AI Traffic Collision (every frame when driving, 30Hz when parked)
      if (isMovingVeh || ((ctx.state.frame || 0) & 1) === 0) {
        collision.resolveAiTraffic(veh.x, veh.y, veh.z, carRad + 0.18, true, _colOut);
        if (_colOut.hit) {
          if (!collision.isBuildingBlocked(_colOut.x, _colOut.z, carRad * 0.7)) {
            veh.x = _colOut.x;
            veh.z = _colOut.z;
          }
          veh.speed *= 0.35;
          anyCrash = true;
          crashMaterial = 'vehicle';
        }
      }

      // 5) Solid Pedestrian / NPC Interaction + Fast-Approach Dodge Awareness
      if (isMovingVeh || ((ctx.state.frame || 0) & 1) === 1) {
        collision.resolvePedestrians(veh.x, veh.y, veh.z, carRad + 0.12, true, preImpactSpeed, _colOut);
        if (_colOut.hit) {
          veh.x = _colOut.x;
          veh.z = _colOut.z;
          veh.speed *= 0.78;
        }
      }
      warnPedTimer += sdt;
      if (warnPedTimer >= 0.10) {
        warnPedTimer = 0;
        if (preImpactSpeed > 8.5) collision.warnApproachingPeds(veh.x, veh.z, veh.yaw, preImpactSpeed);
      }

      if (anyCrash && preImpactSpeed > 3.2) {
        audio.playCrash(Math.min(1, preImpactSpeed / 19), crashMaterial);
      }

      // Anti-mendem 2-axle road/curb/ramp grounding + spring-damper suspension response!
      collision.sampleVehicleGround(veh.x, veh.z, veh.yaw, spec.hl, veh.y, _gndOut);
      const targetY = _gndOut.y;
      if (!Number.isFinite(veh.y) || Math.abs(targetY - veh.y) > 1.5) {
        veh.y = targetY;
        veh.suspY = 0;
        veh.suspVy = 0;
      } else {
        const deltaY = targetY - veh.y;
        // Climb curbs/ramps crisply so tires never clip underground; inject gentle vertical suspension impulse
        const followRate = deltaY > 0 ? 28 : 16;
        const prevY = veh.y;
        veh.y += deltaY * Math.min(1, sdt * followRate);
        if (veh.y < targetY - 0.015) veh.y = targetY - 0.015;
        const stepBump = veh.y - prevY;
        if (Math.abs(stepBump) > 0.004) {
          veh.suspVy -= stepBump * 16;
        }
        const kStiff = spec.suspStiff || 32;
        const kDamp = spec.suspDamp || 6.8;
        const suspAcc = -kStiff * veh.suspY - kDamp * veh.suspVy;
        veh.suspVy += suspAcc * sdt;
        veh.suspY = THREE.MathUtils.clamp(veh.suspY + veh.suspVy * sdt, -0.045, 0.085);
      }
      veh.slopePitch += (_gndOut.slopePitch - veh.slopePitch) * Math.min(1, sdt * 10);

      const pitchMul = spec.bodyPitchMul || 1.0;
      const rollMul = spec.bodyRollMul || 1.0;
      const pitchGoal = THREE.MathUtils.clamp(-accelDelta * 0.0022 * pitchMul, -0.055, 0.055) + veh.slopePitch;
      const rollGoal = spec.isMoto
        ? THREE.MathUtils.clamp(-veh.steer * Math.min(1, Math.abs(veh.speed) / 14) * 0.55, -0.34, 0.34)
        : THREE.MathUtils.clamp(veh.steer * Math.min(1, Math.abs(veh.speed) / 18) * 0.095 * rollMul, -0.09, 0.09);
      veh.pitch += (pitchGoal - veh.pitch) * Math.min(1, sdt * 8);
      veh.roll += (rollGoal - veh.roll) * Math.min(1, sdt * 9);

      veh.wheelSpin += (veh.speed * sdt) / Math.max(0.22, spec.wheelRadius || 0.35);
      for (let i = 0; i < activeVehicle.wheels.length; i++) {
        const w = activeVehicle.wheels[i];
        w.tire.rotation.x = veh.wheelSpin;
        if (w.isFront) w.steerPivot.rotation.y = veh.steer;
      }
      if (activeVehicle.steeringWheel) activeVehicle.steeringWheel.rotation.z = -veh.steer * 2.2;
      if (activeVehicle.rearSpoiler) {
        const lift = Math.abs(veh.speed) > 22 ? 0.14 : 0.0;
        activeVehicle.rearSpoiler.position.y += (activeVehicle.rearSpoilerBaseY + lift - activeVehicle.rearSpoiler.position.y) * Math.min(1, sdt * 5);
      }

      activeVehicle.root.position.set(veh.x, veh.y, veh.z);
      activeVehicle.root.rotation.set(0, veh.yaw, 0);
      activeVehicle.chassisPivot.position.y = Math.max(0, veh.suspY);
      activeVehicle.chassisPivot.rotation.set(veh.pitch, 0, veh.roll);
      // Keep main character visibly seated inside cabin gripping steering wheel / handlebars!
      activeVehicle.updateSeatedDriver(CAMERA_MODES[camModeIdx]?.id !== 'hood', veh.steer);

      audio.updateDriving({
        active: true,
        profile: spec.audioProfile,
        speedAbs: Math.abs(veh.speed),
        maxSpeed: spec.maxSpeed,
        throttle: fwdIn,
        braking,
        handbrake,
        steerAbs: Math.abs(steerInput),
        dt: sdt,
      });

      const lightsOn = headlightsMode === 'on' || (headlightsMode === 'auto' && isDarkTime()) || hornFlashTimer > 0;
      const spotIntensity = lightsOn ? (hornFlashTimer > 0 ? 115 : 72) : 0;
      for (let i = 0; i < activeVehicle.headLights.length; i++) activeVehicle.headLights[i].intensity = spotIntensity;
      for (let i = 0; i < activeVehicle.ledMats.length; i++) activeVehicle.ledMats[i].emissiveIntensity = lightsOn ? 2.8 : 0.45;
      for (let i = 0; i < activeVehicle.brakeMats.length; i++) activeVehicle.brakeMats[i].emissiveIntensity = braking ? 3.2 : (lightsOn ? 1.2 : 0.25);
      if (activeVehicle.policeBar) {
        const flashA = Math.sin(t * 16) > 0;
        activeVehicle.policeBar.redMat.emissiveIntensity = flashA ? 4.2 : 0.2;
        activeVehicle.policeBar.blueMat.emissiveIntensity = flashA ? 0.2 : 4.2;
      }
    } else if (mode === 'walk' && !gtaMap.isFullOpen()) {
      audio.updateDriving({ active: false, dt: sdt });
      if (Math.abs(veh.speed) > 0.05) {
        veh.speed *= Math.exp(-sdt * 3.5);
        const nx = veh.x + Math.sin(veh.yaw) * veh.speed * sdt;
        const nz = veh.z + Math.cos(veh.yaw) * veh.speed * sdt;
        if (!collision.isVehicleBuildingBlocked(nx, nz, veh.yaw, spec.hw, spec.hl)) {
          veh.x = nx; veh.z = nz; veh.y = collision.getSurfaceY(veh.x, veh.z);
          activeVehicle.root.position.set(veh.x, veh.y, veh.z);
        } else {
          veh.speed = 0;
        }
      }

      const fwdIn = ((keys.w || keys.arrowup || touchKeys.w) ? 1 : 0) - ((keys.s || keys.arrowdown || touchKeys.s) ? 1 : 0);
      const sideIn = ((keys.d || keys.arrowright || touchKeys.d) ? 1 : 0) - ((keys.a || keys.arrowleft || touchKeys.a) ? 1 : 0);
      const sprint = Boolean(keys.shift);

      const camYaw = player.yaw + orbitYawOffset;
      const cfx = Math.sin(camYaw);
      const cfz = Math.cos(camYaw);
      const crx = -cfz;
      const crz = cfx;

      let mx = cfx * fwdIn + crx * sideIn;
      let mz = cfz * fwdIn + crz * sideIn;
      const mLen = Math.hypot(mx, mz);

      // Hide seated driver while player walks on foot
      activeVehicle.updateSeatedDriver(false, 0);
      if (mLen > 0.01) {
        mx /= mLen;
        mz /= mLen;
        const targetSpeed = sprint ? 8.2 : 4.2;
        player.speed += (targetSpeed - player.speed) * Math.min(1, sdt * 11);
        const nx = player.x + mx * player.speed * sdt;
        const nz = player.z + mz * player.speed * sdt;
        // Allow walking onto TransJakarta Halte ramps/decks & JPO stairs (exempt from raw OSM building block!)
        const xOnTransit = collision.isOnWalkableTransit(nx, player.z, player.y);
        if (xOnTransit || !collision.isBuildingBlocked(nx, player.z, 0.45)) player.x = nx;
        const zOnTransit = collision.isOnWalkableTransit(player.x, nz, player.y);
        if (zOnTransit || !collision.isBuildingBlocked(player.x, nz, 0.45)) player.z = nz;
        const moveYaw = Math.atan2(mx, mz);
        const prevYaw = player.yaw;
        player.yaw = lerpAngle(player.yaw, moveYaw, Math.min(1, sdt * 12));
        orbitYawOffset = wrapAngle(orbitYawOffset - wrapAngle(player.yaw - prevYaw));
      } else {
        player.speed *= Math.exp(-sdt * 12);
        if (player.speed < 0.04) player.speed = 0;
      }

      // Solid Walk Collisions: own parked car, bespoke walls/fences, street props, AI traffic, and NPCs!
      const pRad = 0.42;
      const curOnTransit = collision.isOnWalkableTransit(player.x, player.z, player.y);
      // 1) Own vehicle body (multi-sphere along vehicle length so player can't walk through hood/trunk)
      const vfx = Math.sin(veh.yaw);
      const vfz = Math.cos(veh.yaw);
      const vSpan = Math.max(0.4, spec.hl - spec.hw * 0.6);
      const vMinR = Math.max(spec.hw, 0.78) + pRad;
      const vMinR2 = vMinR * vMinR;
      for (let si = -1; si <= 1; si++) {
        const vx = veh.x + vfx * vSpan * si * 0.85;
        const vz = veh.z + vfz * vSpan * si * 0.85;
        const vdx = player.x - vx;
        const vdz = player.z - vz;
        const vd2 = vdx * vdx + vdz * vdz;
        if (vd2 > 1e-4 && vd2 < vMinR2) {
          const vd = Math.sqrt(vd2);
          player.x = vx + (vdx / vd) * vMinR;
          player.z = vz + (vdz / vd) * vMinR;
        }
      }
      // 2) Bespoke walls & fences (only when moving & not climbing Halte ramp/deck)
      if (!curOnTransit && player.speed > 0.08) {
        collision.resolveWallRaycast(player.x, player.y, player.z, player.yaw, pRad, _colOut, 1);
        if (_colOut.hit) {
          player.x = _colOut.x;
          player.z = _colOut.z;
        }
      }
      // 3) Trees, lamp poles, bollards, fences & parked cars
      collision.resolveStaticProps(player.x, player.z, pRad, _colOut);
      if (_colOut.hit && (curOnTransit || !collision.isBuildingBlocked(_colOut.x, _colOut.z, 0.35))) {
        player.x = _colOut.x;
        player.z = _colOut.z;
      }
      // 4) AI traffic (exact VMESH transforms)
      collision.resolveAiTraffic(player.x, player.y, player.z, pRad, false, _colOut);
      if (_colOut.hit && (curOnTransit || !collision.isBuildingBlocked(_colOut.x, _colOut.z, 0.35))) {
        player.x = _colOut.x;
        player.z = _colOut.z;
      }
      // 5) NPCs / Pedestrians
      collision.resolvePedestrians(player.x, player.y, player.z, pRad, false, 0, _colOut);
      if (_colOut.hit && (curOnTransit || !collision.isBuildingBlocked(_colOut.x, _colOut.z, 0.35))) {
        player.x = _colOut.x;
        player.z = _colOut.z;
      }

      if ((keys.space || touchKeys.space) && player.grounded) {
        player.vy = 6.2;
        player.grounded = false;
      }
      const surfY = collision.getSurfaceY(player.x, player.z, true, player.y);
      if (!player.grounded || player.y > surfY + 0.04) {
        player.vy -= 18.0 * sdt;
        player.y += player.vy * sdt;
        if (player.y <= surfY) {
          player.y = surfY;
          player.vy = 0;
          player.grounded = true;
        }
      } else {
        player.y += (surfY - player.y) * Math.min(1, sdt * 24);
        if (player.y < surfY - 0.01) player.y = surfY;
      }

      if (playerChar) {
        playerChar.root.position.set(player.x, player.y, player.z);
        playerChar.root.rotation.set(0, player.yaw, 0);
        playerChar.step(sdt, player.speed, sprint, !player.grounded);
      }
    }

    if (activeVehicle.doors.left || activeVehicle.doors.right) {
      activeVehicle.doorOpenCur += (activeVehicle.doorOpenTarget - activeVehicle.doorOpenCur) * Math.min(1, sdt * 7.5);
      if (activeVehicle.doors.left) activeVehicle.doors.left.rotation.y = activeVehicle.doors.leftBaseY - activeVehicle.doorOpenCur * 0.92;
      if (activeVehicle.doors.right) activeVehicle.doors.right.rotation.y = activeVehicle.doors.rightBaseY + activeVehicle.doorOpenCur * 0.92;
    }

    const focusX = mode === 'drive' ? veh.x : player.x;
    const focusZ = mode === 'drive' ? veh.z : player.z;
    const focusYaw = mode === 'drive' ? veh.yaw : player.yaw;
    CAM.cur.x = CAM.goal.x = focusX;
    CAM.cur.z = CAM.goal.z = focusZ;
    CAM.cur.zoom = CAM.goal.zoom = PERF_PRESETS[perfIdx].zoom || 2.65;
    CAM.cur.proj = CAM.goal.proj = CAM.projLin = 1.0;

    // Redraw GTA V Minimap Radar at ~10 Hz when moving/turning (zero wasted 2D canvas blits when stationary!)
    mapTimer += sdt;
    if (mapTimer >= 0.10) {
      mapTimer = 0;
      if (Math.abs(focusX - lastMapX) > 0.25 || Math.abs(focusZ - lastMapZ) > 0.25 || Math.abs(focusYaw - lastMapYaw) > 0.015) {
        lastMapX = focusX;
        lastMapZ = focusZ;
        lastMapYaw = focusYaw;
        gtaMap.drawMinimap(focusX, focusZ, focusYaw);
      }
    }

    streetTimer += sdt;
    if (streetTimer >= 0.5) {
      streetTimer = 0;
      if (Math.hypot(focusX - lastStreetX, focusZ - lastStreetZ) > 8) {
        lastStreetX = focusX;
        lastStreetZ = focusZ;
        const nextSt = lookupStreetName(focusX, focusZ);
        if (nextSt !== currentStreetName) {
          currentStreetName = nextSt;
          streetLbl.textContent = currentStreetName;
        }
      }
    }

    // Periodic throttled auto-save of position & settings (every 3.5s)
    saveTimer += sdt;
    if (saveTimer >= 3.5) {
      saveTimer = 0;
      saveStateNow();
    }

    hudTimer += sdt;
    if (hudTimer >= 0.06) {
      hudTimer = 0;
      if (mode === 'drive') {
        speedNumEl.textContent = String(Math.round(Math.abs(veh.speed) * 3.6));
        rpmFillEl.style.width = `${Math.min(100, Math.max(8, Math.round((Math.abs(veh.speed) / Math.max(10, spec.maxSpeed)) * 100)))}%`;
      } else {
        speedNumEl.textContent = player.speed.toFixed(1);
        rpmFillEl.style.width = `${Math.min(100, Math.round((player.speed / 8.5) * 100))}%`;
      }
      clockLbl.textContent = fmtWib(ENV.hour);
      fpsLbl.textContent = `${fpsVal} fps`;
      const dcNow = ctx.renderPass?.lastCalls ?? renderer?.info?.render?.calls ?? 0;
      const triK = Math.round((ctx.renderPass?.lastTris ?? renderer?.info?.render?.triangles ?? 0) / 1000);
      fpsLbl.title = `${PERF_PRESETS[perfIdx].label} · ${dcNow} DC · ${triK}K tris · DPR ${(ctx.CFG?.dpr || 1).toFixed(2)}`;
    }
  }

  function applyCamera(persp, renderPass, gtao, gtaoMatP, U, REV_Z) {
    if (!active || !persp) return false;
    const spec = activeVehicle?.spec || GTA_VEHICLES[selectedVehIdx];
    const cm = CAMERA_MODES[camModeIdx] || CAMERA_MODES[0];
    const perf = PERF_PRESETS[perfIdx];

    const vpW = Math.max(1, innerWidth);
    const vpH = Math.max(1, innerHeight);
    const asp = vpW / vpH;

    const focusX = mode === 'drive' ? veh.x : player.x;
    const focusY = mode === 'drive' ? veh.y : player.y;
    const focusZ = mode === 'drive' ? veh.z : player.z;
    const baseYaw = mode === 'drive' ? veh.yaw : player.yaw;
    const camYaw = wrapAngle(baseYaw + orbitYawOffset);

    if (cm.id === 'hood' && mode === 'drive') {
      const [ox, oy, oz] = spec.hoodOffset || [0, 1.25, 0.35];
      const sinY = Math.sin(veh.yaw);
      const cosY = Math.cos(veh.yaw);
      _camGoal.set(focusX + cosY * ox + sinY * oz, focusY + oy, focusZ - sinY * ox + cosY * oz);
      _lookTarget.set(_camGoal.x + Math.sin(camYaw) * 28, _camGoal.y - 0.35, _camGoal.z + Math.cos(camYaw) * 28);
      _camCur.copy(_camGoal);
      _camLookCur.copy(_lookTarget);
      camInitialized = true;
    } else {
      const baseDist = mode === 'drive' ? (spec.chaseDistance || 6.4) : 3.9;
      const baseH = mode === 'drive' ? (spec.chaseHeight || 2.05) : 1.72;
      const tgtY = mode === 'drive' ? (spec.camTargetY || 0.95) : 1.38;

      const dist = Math.max(2.6, baseDist * (cm.distMul || 1.0) * orbitZoomMul);
      const pitchOff = (orbitPitch - 0.22) * dist * 0.85;
      const camH = Math.max(0.95, baseH + (cm.heightAdd || 0) + pitchOff);

      const cx = focusX - Math.sin(camYaw) * dist;
      const cz = focusZ - Math.cos(camYaw) * dist;
      const surfAtCam = collision.getSurfaceY(cx, cz);
      const cy = Math.max(surfAtCam + 0.85, focusY + camH);

      _camGoal.set(cx, cy, cz);
      _lookTarget.set(
        focusX + Math.sin(camYaw) * (mode === 'drive' ? 3.2 : 1.2),
        focusY + tgtY,
        focusZ + Math.cos(camYaw) * (mode === 'drive' ? 3.2 : 1.2),
      );

      if (!camInitialized) {
        _camCur.copy(_camGoal);
        _camLookCur.copy(_lookTarget);
        camInitialized = true;
      } else {
        const posFollow = orbitDragActive ? 0.35 : 0.16;
        const lookFollow = orbitDragActive ? 0.42 : 0.24;
        _camCur.lerp(_camGoal, posFollow);
        _camLookCur.lerp(_lookTarget, lookFollow);
      }
    }

    // Speed feel only above motionBlurSpeed (Ultra 18 m/s): extra FOV kick, no extra post pass.
    const _mb = perf.motionBlurSpeed || 999;
    const speedBoostFov = mode === 'drive' ? Math.min(9.5, (Math.abs(veh.speed) / Math.max(15, spec.maxSpeed)) * 9.5) + (Math.abs(veh.speed) > _mb ? Math.min(4, (Math.abs(veh.speed) - _mb) * 0.18) : 0) : 0;
    persp.fov = cm.fov + speedBoostFov;
    persp.aspect = asp;
    persp.near = 0.25;
    persp.far = perf.far;
    persp.position.copy(_camCur);
    persp.lookAt(_camLookCur);
    persp._reversedDepth = REV_Z;
    persp.updateProjectionMatrix();
    persp.updateMatrixWorld(true);

    ctx.state.cam = persp;
    renderPass.camera = persp;
    if (gtao) {
      gtao.camera = persp;
      gtao.gtaoMaterial = gtaoMatP;
    }

    _camDir.subVectors(persp.position, _camLookCur);
    if (_camDir.lengthSq() > 1e-6) _camDir.normalize();
    else _camDir.set(0, 0.3, -1).normalize();
    U.uCamBack.value.copy(_camDir);
    CAM.cur.yaw = CAM.goal.yaw = -camYaw;
    return true;
  }

  scope.trackCleanup(() => {
    saveStateNow();
    gtaMap.dispose();
    audio.dispose();
    if (playerChar) playerChar.dispose();
    for (const v of vehicleCache.values()) v.dispose();
    vehicleCache.clear();
    gtaRoot.removeFromParent();
    hudEl.remove();
    document.body.classList.remove('gta-mode');
  });

  const api = {
    get active() { return active; },
    get mode() { return mode; },
    get perfPreset() { return PERF_PRESETS[perfIdx]; },
    getTargetDpr,
    root: gtaRoot,
    enter: enterGtaMode,
    setMode: setPlayMode,
    selectVehicle,
    teleport: placeAtLandmark,
    placeAtWorldXZ,
    setMapOpen,
    setDestinationByPoi: (id) => gtaMap.setDestinationByPoi(id),
    setPerfPreset: applyPerfPreset,
    cycleCamera: cycleCameraMode,
    triggerHorn,
    toggleRadio: () => {
      const playing = audio.toggleRadio();
      userMutedRadio = !playing;
      pendingAutoRadio = false;
      saveStateNow();
      return playing;
    },
    setTouchHud: (on) => {
      touchHudEnabled = !!on;
      hudEl.classList.toggle('touch-on', touchHudEnabled);
      syncHudPanels();
    },
    findNearestPole: (clearOnly = true, forwardOnly = false) => {
      const yaw = mode === 'drive' ? veh.yaw : player.yaw;
      return collision.findNearestPole(
        mode === 'drive' ? veh.x : player.x,
        mode === 'drive' ? veh.z : player.z,
        150,
        clearOnly,
        Math.sin(yaw),
        Math.cos(yaw),
        forwardOnly ? 0.55 : -2,
      );
    },
    getSurfaceY: (x, z, ped = false) => collision.getSurfaceY(x, z, ped, mode === 'drive' ? veh.y : player.y),
    step,
    applyCamera,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onWheel,
    getState: () => {
      const rState = audio.getRadioState();
      const sfx = audio.getSfxStats();
      return {
        active,
        mode,
        perf: PERF_PRESETS[perfIdx].label,
        vehicleId: GTA_VEHICLES[selectedVehIdx].id,
        vehicleReady: !!activeVehicle?.ready,
        wheelCount: activeVehicle?.wheels?.length || 0,
        driverReady: !!activeVehicle?.driverRig?.ready,
        driverVisible: !!activeVehicle?.seatedDriver?.visible,
        playerReady: !!playerChar?.ready,
        pos: mode === 'drive' ? [veh.x, veh.y, veh.z] : [player.x, player.y, player.z],
        speedKmh: Math.round(Math.abs(veh.speed) * 3.6),
        street: currentStreetName,
        cameraMode: CAMERA_MODES[camModeIdx].id,
        gpsDest: gtaMap.getDestination()?.label || null,
        gpsWorkerReady: gtaMap.isWorkerReady(),
        radioPlaying: rState.playing,
        radioStation: rState.station?.name || null,
        radioIndex: rState.index,
        destroyedPoles: collision.getDestroyedPoleCount(),
        lastCrashMaterial: sfx.lastCrashMaterial,
        lastCrashCount: sfx.lastCrashCount,
        trafficCount: ctx.VEH?.length || 0,
        pedCount: ctx.PEDS?.length || 0,
        touchHudActive: touchHudEnabled,
        renderBackend: ctx.renderBackend?.status?.scene || 'webgl2',
        webgpuAvailable: typeof navigator !== 'undefined' && Boolean(navigator.gpu),
        fps: fpsVal,
        calls: ctx.renderPass?.lastCalls ?? renderer?.info?.render?.calls ?? 0,
        tris: ctx.renderPass?.lastTris ?? renderer?.info?.render?.triangles ?? 0,
        dpr: ctx.CFG?.dpr ?? 1,
      };
    },
  };

  ctx.gta = api;
  window.__gta = api;
  return api;
}
