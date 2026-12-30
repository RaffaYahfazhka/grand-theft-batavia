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

const PERF_PRESETS = [
  { level: 0, label: 'Ringan', dprCap: 0.85, far: 1400, cullMax: 360, noVolClouds: true, noPostAO: true, noTaa: true, noBloom: true, noGrass: true, dynEvery: 6 },
  { level: 1, label: 'Seimbang', dprCap: 1.0, far: 2100, cullMax: 520, noVolClouds: true, noPostAO: true, noTaa: true, noBloom: false, noGrass: true, dynEvery: 4 },
  { level: 2, label: 'Ultra', dprCap: 1.5, far: 3600, cullMax: 1050, noVolClouds: false, noPostAO: false, noTaa: false, noBloom: false, noGrass: false, dynEvery: 2 },
];

// Pre-allocated scratch buffers (zero per-frame heap allocations)
const _atOut = [0, 0, 0, 1];
const _colOut = { x: 0, z: 0, hit: false };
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

  let playerChar = null;
  let activeVehicle = null;
  const vehicleCache = new Map();
  let selectedVehIdx = 0;

  let active = false;
  let mode = 'drive'; // 'drive' | 'walk'
  let camModeIdx = 0;
  let headlightsMode = 'auto';
  let hornFlashTimer = 0;
  let timePresetIdx = 2; // Golden Hour
  let perfIdx = 1; // Seimbang default (smooth web FPS + crisp realism)

  const player = { x: 0, y: 0, z: 0, vy: 0, yaw: 0, speed: 0, grounded: true };
  const veh = { x: 0, y: 0, z: 0, yaw: 0, speed: 0, steer: 0, wheelSpin: 0, pitch: 0, roll: 0 };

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
  let currentStreetName = 'Jl. Medan Merdeka Selatan';
  let hudTimer = 0;
  let mapTimer = 0;
  let autoActivated = false;
  let fpsCount = 0;
  let fpsAccum = 0;
  let fpsVal = 60;
  let lowFpsStreak = 0;
  let dprScaleAdj = 1.0;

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
    }
    if (ctx.CFG) {
      ctx.CFG.dynEvery = p.dynEvery;
    }
    if (renderer && typeof renderer.setPixelRatio === 'function') {
      const nativeDpr = Math.min(2, window.devicePixelRatio || 1);
      renderer.setPixelRatio(Math.max(0.72, Math.min(nativeDpr, p.dprCap * dprScaleAdj)));
      ctx.scheduleResize?.(20);
    }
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
          if (d2 < bestD2 && !collision.isBuildingBlocked(px, pz, 1.8)) {
            bestD2 = d2;
            bestX = px;
            bestZ = pz;
            bestYaw = Math.atan2(dx, dz);
            bestY = collision.getSurfaceY(px, pz);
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
      if (collision.isBuildingBlocked(ex, ez, 0.55)) {
        ex = veh.x - lx * side;
        ez = veh.z - lz * side;
      }
      if (collision.isBuildingBlocked(ex, ez, 0.55)) {
        ex = veh.x;
        ez = veh.z;
      }
      player.x = ex;
      player.z = ez;
      player.y = collision.getSurfaceY(ex, ez);
      player.yaw = veh.yaw;
      player.vy = 0;
      player.speed = 0;
      player.grounded = true;
      mode = 'walk';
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
    ensureActors();
    active = true;
    gtaRoot.visible = true;
    document.body.classList.add('gta-mode');

    // Disable miniature diorama tilt-shift permanently in GTA mode
    if (ctx.focus) ctx.focus.tiltEnabled = false;

    // Default iconic spawn on Jl. Medan Merdeka Selatan beside Monas
    placeAtLandmark(106.8271, -6.1812);
    applyPerfPreset(perfIdx);

    // Pre-set an initial scenic GPS route to Bundaran HI so navigation works immediately!
    gtaMap.drawMinimap(veh.x, veh.z, veh.yaw);
    gtaMap.setDestinationByPoi('hi');

    if (playerChar) playerChar.root.visible = mode === 'walk';
    if (activeVehicle) activeVehicle.root.visible = true;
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
    syncHudPanels();
  }

  function triggerHorn() {
    const spec = activeVehicle?.spec || GTA_VEHICLES[selectedVehIdx];
    audio.unlock();
    if (audio.playHorn(spec.audioProfile)) {
      hornFlashTimer = 0.28;
      collision.emitHornAlert(veh.x, veh.z, veh.yaw);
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
      <span class="gta-sep"></span>
      <button type="button" class="gta-btn accent" data-act="perf" id="gta-perf-btn" title="Mode Grafik & Performa Web">⚡ Seimbang</button>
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
    btn.addEventListener('click', () => audio.playRadio(i));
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
    streetLbl.textContent = currentStreetName;

    const cards = garageGrid.children;
    for (let i = 0; i < cards.length; i++) {
      cards[i].classList.toggle('active', i === selectedVehIdx);
    }
  }

  audio.onRadioChange((snap) => {
    radioStatusEl.textContent = snap.status;
    radioPlayBtn.textContent = snap.playing ? 'Stop Radio' : 'Putar Radio';
    radioTopBtn.classList.toggle('active', snap.playing);
    radioTopBtn.innerHTML = `📻 ${snap.playing ? snap.station.freq : 'Prambors FM'} <kbd>Y</kbd>`;
    const rows = radioList.children;
    for (let i = 0; i < rows.length; i++) {
      rows[i].classList.toggle('active', i === snap.index && snap.playing);
    }
  });

  scope.trackListener(hudEl, 'click', (e) => {
    const btn = e.target?.closest?.('[data-act]');
    if (!btn) return;
    audio.unlock();
    const act = btn.dataset.act;
    if (act === 'time') cycleTimePreset();
    else if (act === 'perf') applyPerfPreset(perfIdx + 1);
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
    else if (act === 'radio-toggle') audio.toggleRadio();
    else if (act === 'radio-prev') audio.prevRadio();
    else if (act === 'radio-next') audio.nextRadio();
    else if (act === 'mode-walk') setPlayMode('walk');
    else if (act === 'mode-drive') setPlayMode('drive');
    else if (act === 'cam-prev') cycleCameraMode(-1);
    else if (act === 'cam-next') cycleCameraMode(1);
  });

  const isTextInput = (el) => !!(el && ((el.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes(el.type)) || el.tagName === 'TEXTAREA' || el.isContentEditable));

  scope.trackListener(window, 'keydown', (e) => {
    if (!active || isTextInput(e.target)) return;
    audio.unlock();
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
    else if (k === 'y') audio.toggleRadio();
    else if (k === 'r') placeAtWorldXZ(mode === 'drive' ? veh.x : player.x, mode === 'drive' ? veh.z : player.z);
  });

  scope.trackListener(window, 'keyup', (e) => {
    const k = e.key.toLowerCase();
    keys[k] = false;
    if (k === ' ' || e.code === 'Space') keys.space = false;
  });

  scope.trackListener(window, 'blur', () => {
    for (const k in keys) keys[k] = false;
    orbitDragActive = false;
  });

  function onPointerDown(e) {
    if (!active) return false;
    audio.unlock();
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

    // Track live FPS & auto-governor keeping frame rate >= 40 FPS smoothly
    fpsCount++;
    fpsAccum += sdt;
    if (fpsAccum >= 0.5) {
      fpsVal = Math.round(fpsCount / fpsAccum);
      fpsCount = 0;
      fpsAccum = 0;
      if (fpsVal < 38) {
        lowFpsStreak++;
        if (lowFpsStreak >= 3) {
          lowFpsStreak = 0;
          if (perfIdx > 0) {
            applyPerfPreset(perfIdx - 1, true);
          } else if (dprScaleAdj > 0.78) {
            dprScaleAdj = Math.max(0.75, dprScaleAdj - 0.1);
            applyPerfPreset(0, false);
          }
        }
      } else {
        lowFpsStreak = 0;
      }
    }

    orbitIdleSec += sdt;
    if (!orbitDragActive && mode === 'drive' && Math.abs(veh.speed) > 2.5 && orbitIdleSec > 1.8) {
      orbitYawOffset *= Math.exp(-sdt * 2.6);
      if (Math.abs(orbitYawOffset) < 0.002) orbitYawOffset = 0;
    }

    if (mode === 'drive' && !gtaMap.isFullOpen()) {
      const fwdIn = (keys.w || keys.arrowup) ? 1 : 0;
      const revIn = (keys.s || keys.arrowdown) ? 1 : 0;
      const leftIn = (keys.a || keys.arrowleft) ? 1 : 0;
      const rightIn = (keys.d || keys.arrowright) ? 1 : 0;
      const handbrake = Boolean(keys.space);

      const steerInput = leftIn - rightIn;
      const speedAbs = Math.abs(veh.speed);
      const steerSens = THREE.MathUtils.lerp(1.0, 0.42, Math.min(1, speedAbs / Math.max(12, spec.maxSpeed)));
      const targetSteer = steerInput * 0.56 * steerSens;
      veh.steer += (targetSteer - veh.steer) * Math.min(1, sdt * 10.5);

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
        const driftBoost = handbrake && Math.abs(veh.speed) > 6 ? 1.42 : 1.0;
        veh.yaw = wrapAngle(veh.yaw + veh.steer * spec.turnRate * lowSpeedFactor * driftBoost * moveSign * sdt);
      }

      const fx = Math.sin(veh.yaw);
      const fz = Math.cos(veh.yaw);
      let nx = veh.x + fx * veh.speed * sdt;
      let nz = veh.z + fz * veh.speed * sdt;
      const preImpactSpeed = Math.abs(veh.speed);
      let anyCrash = false;

      // 1) Solid Building OBB Collision (7-point sampling + axis slide)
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
      }

      // 2) Solid 3D Wall/Fence Raycast (bespoke fences/pagar/walls outside OSM footprints)
      const carRad = Math.max(0.80, spec.hw * 0.96);
      collision.resolveWallRaycast(veh.x, veh.y, veh.z, veh.yaw, carRad, _colOut);
      if (_colOut.hit) {
        veh.x = _colOut.x;
        veh.z = _colOut.z;
        veh.speed *= 0.42;
        anyCrash = true;
      }

      // 3) Solid Tree Trunks, Lamp Poles, Bollards, Fences & Parked Vehicles Collision
      collision.resolveStaticProps(veh.x, veh.z, carRad, _colOut);
      if (_colOut.hit) {
        if (!collision.isBuildingBlocked(_colOut.x, _colOut.z, carRad * 0.7)) {
          veh.x = _colOut.x;
          veh.z = _colOut.z;
        }
        veh.speed *= 0.45;
        anyCrash = true;
      }

      // 4) Solid Live AI Traffic Collision (exact VMESH world transforms + AI braking)
      collision.resolveAiTraffic(veh.x, veh.y, veh.z, carRad + 0.18, true, _colOut);
      if (_colOut.hit) {
        if (!collision.isBuildingBlocked(_colOut.x, _colOut.z, carRad * 0.7)) {
          veh.x = _colOut.x;
          veh.z = _colOut.z;
        }
        veh.speed *= 0.35;
        anyCrash = true;
      }

      // 5) Solid Pedestrian / NPC Interaction (ctx.PEDS — never drives through NPCs!)
      collision.resolvePedestrians(veh.x, veh.y, veh.z, carRad + 0.12, true, preImpactSpeed, _colOut);
      if (_colOut.hit) {
        veh.x = _colOut.x;
        veh.z = _colOut.z;
        veh.speed *= 0.78;
      }

      if (anyCrash && preImpactSpeed > 3.6) {
        audio.playCrash(Math.min(1, preImpactSpeed / 20));
      }

      // Smooth suspension-tracked road/sidewalk surface elevation (fixes sinking!)
      const targetY = collision.getSurfaceY(veh.x, veh.z);
      if (!Number.isFinite(veh.y) || Math.abs(targetY - veh.y) > 1.5) veh.y = targetY;
      else veh.y += (targetY - veh.y) * Math.min(1, sdt * 18);

      const pitchGoal = THREE.MathUtils.clamp(-accelDelta * 0.0022, -0.045, 0.045);
      const rollGoal = spec.isMoto
        ? THREE.MathUtils.clamp(-veh.steer * Math.min(1, Math.abs(veh.speed) / 14) * 0.55, -0.34, 0.34)
        : THREE.MathUtils.clamp(veh.steer * Math.min(1, Math.abs(veh.speed) / 18) * 0.095, -0.07, 0.07);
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

      const fwdIn = ((keys.w || keys.arrowup) ? 1 : 0) - ((keys.s || keys.arrowdown) ? 1 : 0);
      const sideIn = ((keys.d || keys.arrowright) ? 1 : 0) - ((keys.a || keys.arrowleft) ? 1 : 0);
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
      // 2) Bespoke walls & fences (skip raycast while climbing Halte ramp/deck so railings/canopy frames don't trap stairs)
      if (!curOnTransit) {
        collision.resolveWallRaycast(player.x, player.y, player.z, player.yaw, pRad, _colOut);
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

      if (keys.space && player.grounded) {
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
        player.y += (surfY - player.y) * Math.min(1, sdt * 20);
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
    CAM.cur.zoom = CAM.goal.zoom = perfIdx === 0 ? 2.8 : 3.5;
    CAM.cur.proj = CAM.goal.proj = CAM.projLin = 1.0;

    // Redraw GTA V Minimap Radar at ~20 Hz (super light 0.1ms blit!)
    mapTimer += sdt;
    if (mapTimer >= 0.05) {
      mapTimer = 0;
      gtaMap.drawMinimap(focusX, focusZ, focusYaw);
    }

    streetTimer += sdt;
    if (streetTimer >= 0.4) {
      streetTimer = 0;
      const nextSt = lookupStreetName(focusX, focusZ);
      if (nextSt !== currentStreetName) {
        currentStreetName = nextSt;
        streetLbl.textContent = currentStreetName;
      }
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

    const speedBoostFov = mode === 'drive' ? Math.min(9.5, (Math.abs(veh.speed) / Math.max(15, spec.maxSpeed)) * 9.5) : 0;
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
    root: gtaRoot,
    enter: enterGtaMode,
    setMode: setPlayMode,
    selectVehicle,
    teleport: placeAtLandmark,
    setMapOpen,
    setDestinationByPoi: (id) => gtaMap.setDestinationByPoi(id),
    setPerfPreset: applyPerfPreset,
    cycleCamera: cycleCameraMode,
    triggerHorn,
    toggleRadio: () => audio.toggleRadio(),
    step,
    applyCamera,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onWheel,
    getState: () => ({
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
      fps: fpsVal,
    }),
  };

  ctx.gta = api;
  window.__gta = api;
  return api;
}
