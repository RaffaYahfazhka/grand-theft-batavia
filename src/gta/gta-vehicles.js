/**
 * src/gta/gta-vehicles.js
 * 8 Drivable Indonesian Vehicles + Mixamo Player Character (Standing & Seated Driver) for JakSim GTA Mode.
 * - Zero Math.random(), zero hot-loop allocations.
 * - Bulletproof root-local wheel extraction around true geometric axle centers (fixes missing wheels!).
 * - Visible SkeletonUtils-cloned seated driver character inside every vehicle with analytical steering-wheel/handlebar IK.
 * - Guaranteed local y = 0.000 tire grounding + translucent windshields so driver is clearly visible from outside.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';

export const GTA_VEHICLES = [
  {
    id: 'bugatti',
    label: 'Batavi Brouillard W16',
    shortLabel: 'Bugatti W16',
    category: 'Hypercar',
    url: '/gta/bugatti-brouillard.glb',
    audioProfile: 'bugatti',
    plateCode: 'B 9839 TNN',
    plateStyle: 'private',
    hw: 1.02, hl: 2.32, enterRadius: 5.2,
    wheelRadius: 0.36, maxSpeed: 68, accel: 19.5, brakeForce: 28, turnRate: 2.35,
    grip: 1.18, driftBoost: 1.48, suspStiff: 42, suspDamp: 8.2, bodyRollMul: 0.68, bodyPitchMul: 0.72,
    exitSide: 1.65,
    seatPos: { x: 0.388, y: -0.49, z: 0.02 },
    wheelIk: { x: 0.388, y: 0.725, z: 0.515, r: 0.145 },
    driverScale: 1.56,
    chaseDistance: 6.4, chaseHeight: 2.05, camTargetY: 0.95,
    hoodOffset: [0, 1.18, 0.45],
    headlightX: 0.78, headlightY: 0.60, headlightZ: 2.05,
    tailY: 0.74, tailZ: -2.18,
  },
  {
    id: 'transjakarta',
    label: 'Bus TransJakarta 1:1',
    shortLabel: 'TransJakarta',
    category: 'BRT Bus',
    url: '/gta/vehicles/bus-transjakarta.glb',
    audioProfile: 'transjakarta',
    isBus: true,
    plateCode: 'B 7201 TJ',
    plateStyle: 'public',
    hw: 1.30, hl: 5.65, enterRadius: 7.2,
    wheelRadius: 0.50, maxSpeed: 29, accel: 7.4, brakeForce: 16, turnRate: 1.45,
    grip: 0.90, driftBoost: 1.12, suspStiff: 22, suspDamp: 5.2, bodyRollMul: 1.42, bodyPitchMul: 1.32,
    exitSide: -2.25,
    seatPos: { x: -0.68, y: 0.95, z: 4.25 },
    wheelIk: { x: -0.68, y: 1.98, z: 4.62, r: 0.22 },
    driverScale: 1.72,
    chaseDistance: 13.4, chaseHeight: 4.55, camTargetY: 1.85,
    hoodOffset: [-0.55, 2.35, 4.35],
    headlightX: 0.94, headlightY: 0.92, headlightZ: 5.58,
    tailY: 1.05, tailZ: -5.65,
  },
  {
    id: 'byd_seal',
    label: 'BYD Seal 2024',
    shortLabel: 'BYD Seal EV',
    category: 'EV Sedan',
    url: '/gta/vehicles/byd-seal.glb',
    audioProfile: 'ev',
    plateCode: 'B 2024 EVJ',
    plateStyle: 'ev',
    hw: 1.00, hl: 2.38, enterRadius: 5.0,
    wheelRadius: 0.32, maxSpeed: 54, accel: 16.0, brakeForce: 25, turnRate: 2.25,
    grip: 1.08, driftBoost: 1.38, suspStiff: 34, suspDamp: 7.4, bodyRollMul: 0.82, bodyPitchMul: 0.86,
    exitSide: 1.60,
    seatPos: { x: 0.38, y: -0.52, z: 0.02 },
    wheelIk: { x: 0.385, y: 0.82, z: 0.43, r: 0.155 },
    driverScale: 1.64,
    chaseDistance: 6.3, chaseHeight: 2.05, camTargetY: 0.95,
    hoodOffset: [0, 1.18, 0.35],
    headlightX: 0.72, headlightY: 0.65, headlightZ: 2.15,
    tailY: 0.78, tailZ: -2.15,
  },
  {
    id: 'bmw_m5',
    label: 'BMW M5 Sedan G90',
    shortLabel: 'BMW M5 G90',
    category: 'Sport Sedan',
    url: '/gta/vehicles/bmw-m5-g90.glb',
    audioProfile: 'sport',
    plateCode: 'B 5 MGO',
    plateStyle: 'private',
    hw: 1.02, hl: 2.52, enterRadius: 5.2,
    wheelRadius: 0.37, maxSpeed: 62, accel: 17.5, brakeForce: 26, turnRate: 2.30,
    grip: 1.12, driftBoost: 1.54, suspStiff: 38, suspDamp: 7.8, bodyRollMul: 0.76, bodyPitchMul: 0.80,
    exitSide: 1.62,
    seatPos: { x: 0.39, y: -0.48, z: -0.06 },
    wheelIk: { x: 0.395, y: 0.97, z: 0.29, r: 0.165 },
    driverScale: 1.66,
    chaseDistance: 6.6, chaseHeight: 2.08, camTargetY: 0.98,
    hoodOffset: [0, 1.22, 0.32],
    headlightX: 0.76, headlightY: 0.68, headlightZ: 2.28,
    tailY: 0.80, tailZ: -2.42,
  },
  {
    id: 'lancer_polisi',
    label: 'Lancer Polisi RI',
    shortLabel: 'Polisi RI',
    category: 'Patroli',
    url: '/gta/vehicles/lancer-polisi.glb',
    audioProfile: 'sport',
    isPolice: true,
    plateCode: 'VII 1404-00',
    plateStyle: 'police',
    hw: 0.96, hl: 2.34, enterRadius: 5.0,
    wheelRadius: 0.33, maxSpeed: 58, accel: 16.0, brakeForce: 25, turnRate: 2.35,
    grip: 1.10, driftBoost: 1.50, suspStiff: 36, suspDamp: 7.4, bodyRollMul: 0.82, bodyPitchMul: 0.84,
    exitSide: 1.55,
    seatPos: { x: 0.36, y: -0.45, z: -0.06 },
    wheelIk: { x: 0.355, y: 0.92, z: 0.28, r: 0.16 },
    driverScale: 1.66,
    chaseDistance: 6.3, chaseHeight: 2.05, camTargetY: 0.96,
    hoodOffset: [0, 1.24, 0.25],
    headlightX: 0.70, headlightY: 0.68, headlightZ: 2.08,
    tailY: 0.78, tailZ: -2.28,
  },
  {
    id: 'avanza',
    label: 'Toyota Avanza',
    shortLabel: 'Avanza',
    category: 'MPV',
    url: '/gta/vehicles/toyota-avanza.glb',
    audioProfile: 'sedan',
    plateCode: 'B 1842 KZR',
    plateStyle: 'private',
    hw: 0.92, hl: 2.24, enterRadius: 5.0,
    wheelRadius: 0.31, maxSpeed: 42, accel: 10.6, brakeForce: 21, turnRate: 2.15,
    grip: 0.96, driftBoost: 1.28, suspStiff: 26, suspDamp: 6.0, bodyRollMul: 1.18, bodyPitchMul: 1.12,
    exitSide: -1.52,
    seatPos: { x: -0.35, y: -0.34, z: 0.14 },
    wheelIk: { x: -0.355, y: 0.93, z: 0.52, r: 0.17 },
    driverScale: 1.66,
    chaseDistance: 6.3, chaseHeight: 2.20, camTargetY: 1.05,
    hoodOffset: [0, 1.32, 0.35],
    headlightX: 0.68, headlightY: 0.76, headlightZ: 2.05,
    tailY: 0.84, tailZ: -2.14,
  },
  {
    id: 'land_cruiser',
    label: 'Land Cruiser 200',
    shortLabel: 'Land Cruiser',
    category: 'SUV',
    url: '/gta/vehicles/land-cruiser.glb',
    audioProfile: 'suv',
    plateCode: 'B 1 RFS',
    plateStyle: 'private',
    hw: 1.06, hl: 2.52, enterRadius: 5.4,
    wheelRadius: 0.40, maxSpeed: 47, accel: 12.2, brakeForce: 22, turnRate: 1.98,
    grip: 0.98, driftBoost: 1.26, suspStiff: 24, suspDamp: 5.6, bodyRollMul: 1.28, bodyPitchMul: 1.20,
    exitSide: 1.72,
    seatPos: { x: 0.45, y: -0.08, z: -0.10 },
    wheelIk: { x: 0.446, y: 1.18, z: 0.39, r: 0.175 },
    driverScale: 1.70,
    chaseDistance: 7.1, chaseHeight: 2.52, camTargetY: 1.24,
    hoodOffset: [0, 1.60, 0.35],
    headlightX: 0.78, headlightY: 0.95, headlightZ: 2.25,
    tailY: 1.02, tailZ: -2.48,
  },
  {
    id: 'dragstar',
    label: 'Harley Dragstar',
    shortLabel: 'Harley Motor',
    category: 'Cruiser',
    url: '/gta/vehicles/dragstar-harley.glb',
    audioProfile: 'motor',
    isMoto: true,
    plateCode: 'B 6190 VEX',
    plateStyle: 'private',
    hw: 0.56, hl: 1.25, enterRadius: 4.5,
    wheelRadius: 0.36, maxSpeed: 56, accel: 16.5, brakeForce: 24, turnRate: 2.65,
    grip: 1.06, driftBoost: 1.32, suspStiff: 32, suspDamp: 6.8, bodyRollMul: 1.05, bodyPitchMul: 0.96,
    exitSide: 1.25,
    seatPos: { x: 0.0, y: -0.14, z: -0.34 },
    driverScale: 1.70,
    chaseDistance: 4.9, chaseHeight: 1.72, camTargetY: 0.96,
    hoodOffset: [0, 1.44, -0.05],
    headlightX: 0.0, headlightY: 0.86, headlightZ: 1.05,
    tailY: 0.64, tailZ: -1.16,
  },
];

let _sharedLoader = null;
let _charTemplatePromise = null;

// Pre-allocated scratch math objects (zero hot-loop allocations)
const _tmpBox = new THREE.Box3();
const _wheelBox = new THREE.Box3();
const _wPos = new THREE.Vector3();
const _wCenter = new THREE.Vector3();
const _wScale = new THREE.Vector3();
const _wQuat = new THREE.Quaternion();

const _ikTarget = new THREE.Vector3();
const _ikBonePos = new THREE.Vector3();
const _ikDesired = new THREE.Vector3();
const _ikCurDir = new THREE.Vector3();
const _ikWorldQ = new THREE.Quaternion();
const _ikDeltaQ = new THREE.Quaternion();
const _ikParentQ = new THREE.Quaternion();

function getLoader() {
  if (!_sharedLoader) {
    _sharedLoader = new GLTFLoader();
    _sharedLoader.setMeshoptDecoder(MeshoptDecoder);
  }
  return _sharedLoader;
}

function getCharacterTemplate() {
  if (!_charTemplatePromise) {
    _charTemplatePromise = new Promise((resolve) => {
      getLoader().load(
        '/gta/karakter-base-anim.glb',
        (gltf) => resolve(gltf),
        undefined,
        (err) => {
          console.warn('[GTA] karakter-base-anim.glb failed to load:', err);
          resolve(null);
        },
      );
    });
  }
  return _charTemplatePromise;
}

function markDynamicTree(obj) {
  if (!obj) return;
  obj.traverse((o) => {
    (o.userData ||= {}).dyn = true;
    o.matrixAutoUpdate = true;
    o.matrixWorldAutoUpdate = true;
  });
}

function aimMixamoBone(bone, targetWorld) {
  if (!bone || !bone.parent) return;
  bone.updateWorldMatrix(true, false);
  bone.getWorldPosition(_ikBonePos);
  _ikDesired.subVectors(targetWorld, _ikBonePos);
  if (_ikDesired.lengthSq() < 1e-6) return;
  _ikDesired.normalize();

  bone.getWorldQuaternion(_ikWorldQ);
  _ikCurDir.set(0, 1, 0).applyQuaternion(_ikWorldQ).normalize();

  _ikDeltaQ.setFromUnitVectors(_ikCurDir, _ikDesired);
  _ikWorldQ.premultiply(_ikDeltaQ);
  bone.parent.getWorldQuaternion(_ikParentQ);
  bone.quaternion.copy(_ikParentQ.invert().multiply(_ikWorldQ));
  bone.updateMatrixWorld(true);
}

function poseSeatedDriver(driverRig, chassisPivot, spec, steerAngle, yLift = 0) {
  if (!driverRig || !driverRig.ready) return;
  const b = driverRig.bones;
  if (!b) return;
  chassisPivot.updateMatrixWorld(true);

  const toWorld = (lx, ly, lz) => _ikTarget.set(lx, ly + yLift, lz).applyMatrix4(chassisPivot.matrixWorld);

  if (spec.isMoto) {
    if (b.Spine) b.Spine.rotation.set(-0.04, 0, 0);
    if (b.Spine1) b.Spine1.rotation.set(-0.02, 0, 0);
    const sAng = (steerAngle || 0) * 0.72;
    const pivotZ = 0.56;
    const gripX = 0.41;
    const gripY = 1.23;
    const gripZ = 0.35;
    const cosH = Math.cos(sAng);
    const sinH = Math.sin(sAng);
    const lGX = gripX * cosH + (gripZ - pivotZ) * sinH;
    const lGZ = pivotZ + (gripZ - pivotZ) * cosH - gripX * sinH;
    const rGX = -gripX * cosH + (gripZ - pivotZ) * sinH;
    const rGZ = pivotZ + (gripZ - pivotZ) * cosH + gripX * sinH;

    aimMixamoBone(b.LeftUpLeg, toWorld(0.24, 0.68, 0.06));
    aimMixamoBone(b.LeftLeg, toWorld(0.26, 0.30, 0.24));
    aimMixamoBone(b.RightUpLeg, toWorld(-0.24, 0.68, 0.06));
    aimMixamoBone(b.RightLeg, toWorld(-0.26, 0.30, 0.24));

    aimMixamoBone(b.LeftArm, toWorld(0.32, 1.07, -0.02));
    aimMixamoBone(b.LeftForeArm, toWorld(lGX, gripY, lGZ));
    aimMixamoBone(b.RightArm, toWorld(-0.32, 1.07, -0.02));
    aimMixamoBone(b.RightForeArm, toWorld(rGX, gripY, rGZ));

    if (b.Head) b.Head.rotation.set(0.0, sAng * 0.45, 0);
    return;
  }

  if (b.Spine) b.Spine.rotation.set(-0.12, 0, 0);
  if (b.Spine1) b.Spine1.rotation.set(-0.06, 0, 0);

  const sp = spec.seatPos || { x: 0.38, y: -0.46, z: 0.0 };
  const dx = sp.x;
  const syOff = sp.y + 0.45;
  const szOff = sp.z - 0.05;
  const wik = spec.wheelIk;
  const swX = wik ? wik.x : dx;
  const swY = wik ? wik.y : 0.84 + syOff;
  const swZ = wik ? wik.z : 0.44 + szOff;
  const swR = wik ? wik.r : 0.155;
  const swAng = (steerAngle || 0) * 1.65;
  const cosS = Math.cos(swAng);
  const sinS = Math.sin(swAng);

  aimMixamoBone(b.LeftUpLeg, toWorld(dx + 0.11, 0.36 + syOff, 0.46 + szOff));
  aimMixamoBone(b.LeftLeg, toWorld(dx + 0.11, 0.14 + syOff, 0.76 + szOff));
  aimMixamoBone(b.RightUpLeg, toWorld(dx - 0.11, 0.36 + syOff, 0.46 + szOff));
  aimMixamoBone(b.RightLeg, toWorld(dx - 0.11, 0.14 + syOff, 0.78 + szOff));

  aimMixamoBone(b.LeftArm, toWorld(dx + 0.21, swY - 0.08, (szOff + swZ) * 0.46));
  aimMixamoBone(b.LeftForeArm, toWorld(swX + cosS * swR, swY + sinS * swR, swZ));
  aimMixamoBone(b.RightArm, toWorld(dx - 0.21, swY - 0.08, (szOff + swZ) * 0.46));
  aimMixamoBone(b.RightForeArm, toWorld(swX - cosS * swR, swY - sinS * swR, swZ));

  if (b.Head) b.Head.rotation.set(0.06, (steerAngle || 0) * 0.35, 0);
}

function makePlateTexture(code, style = 'private') {
  const cv = document.createElement('canvas');
  cv.width = 256;
  cv.height = 80;
  const g = cv.getContext('2d');
  if (g) {
    const bg = style === 'public' ? '#f5c518' : style === 'police' ? '#1c2430' : '#f4f6f8';
    const fg = style === 'police' ? '#f6d55c' : '#111418';
    g.fillStyle = bg;
    g.fillRect(0, 0, 256, 80);
    g.strokeStyle = fg;
    g.lineWidth = 4;
    g.strokeRect(4, 4, 248, 72);
    if (style === 'ev') {
      g.fillStyle = '#0ea5e9';
      g.fillRect(6, 60, 244, 14);
    }
    g.fillStyle = fg;
    g.font = '700 38px "JetBrains Mono", ui-monospace, monospace';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(code, 128, 36);
    g.font = '600 13px "JetBrains Mono", ui-monospace, monospace';
    g.fillText('08 · 29', 128, style === 'ev' ? 67 : 63);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function createPlaceholderMesh(spec) {
  const grp = new THREE.Group();
  const h = spec.isBus ? 2.85 : spec.isMoto ? 0.95 : 1.15;
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(spec.hw * 1.85, h * 0.72, spec.hl * 1.85),
    new THREE.MeshStandardMaterial({ color: spec.isBus ? 0x1d70b8 : 0x26323f, roughness: 0.35, metalness: 0.55 }),
  );
  body.position.y = spec.wheelRadius + h * 0.36;
  body.castShadow = true;
  body.receiveShadow = true;
  grp.add(body);
  return grp;
}

export function createVehicleInstance(spec) {
  const root = new THREE.Group();
  root.name = `GTA_Vehicle_${spec.id}`;
  root.userData.dyn = true;

  const chassisPivot = new THREE.Group();
  chassisPivot.userData.dyn = true;
  root.add(chassisPivot);

  const placeholder = createPlaceholderMesh(spec);
  chassisPivot.add(placeholder);

  // Visible seated driver mounted inside the cabin at vehicle-specific seat coordinates
  const seatedDriver = new THREE.Group();
  seatedDriver.name = `SeatedDriver_${spec.id}`;
  const sp = spec.seatPos || { x: 0.38, y: -0.46, z: 0.02 };
  seatedDriver.position.set(sp.x, sp.y, sp.z);
  seatedDriver.visible = false;
  chassisPivot.add(seatedDriver);

  const driverRig = { ready: false, model: null, bones: {}, mixer: null };
  getCharacterTemplate().then((gltf) => {
    if (!gltf) return;
    const m = SkeletonUtils.clone(gltf.scene);
    m.updateMatrixWorld(true);
    _tmpBox.setFromObject(m);
    const mh = _tmpBox.max.y - _tmpBox.min.y;
    if (mh > 0.01) {
      const sc = (spec.driverScale || 1.62) / mh;
      m.scale.setScalar(sc);
      m.position.y = -_tmpBox.min.y * sc;
    }
    m.traverse((o) => {
      if (o.isMesh) {
        o.castShadow = false;
        o.receiveShadow = true;
        o.frustumCulled = false;
        const ms = Array.isArray(o.material) ? o.material : [o.material];
        for (let i = 0; i < ms.length; i++) {
          const mat = ms[i];
          if (!mat) continue;
          mat.side = THREE.DoubleSide;
          if (typeof mat.envMapIntensity === 'number') mat.envMapIntensity = 0.85;
        }
      }
      if (o.isBone) {
        const short = o.name.replace(/^mixamorig:?/i, '');
        driverRig.bones[short] = o;
      }
    });
    if (gltf.animations && gltf.animations.length) {
      driverRig.mixer = new THREE.AnimationMixer(m);
      const idleClip = gltf.animations.find((c) => c.name.toLowerCase().includes('idle')) || gltf.animations[0];
      if (idleClip) {
        driverRig.mixer.clipAction(idleClip).play();
        driverRig.mixer.update(0.1);
      }
    }
    driverRig.model = m;
    driverRig.ready = true;
    seatedDriver.add(m);
    markDynamicTree(seatedDriver);
  });

  // Controllable Headlight SpotLights
  const headLights = [];
  const headLightOffsets = spec.isMoto ? [0] : [-spec.headlightX, spec.headlightX];
  for (let i = 0; i < headLightOffsets.length; i++) {
    const sx = headLightOffsets[i];
    const spot = new THREE.SpotLight(0xfff4dd, 0, 58, 0.56, 0.48, 1.4);
    spot.castShadow = false;
    spot.position.set(sx, spec.headlightY, spec.headlightZ);
    const tgt = new THREE.Object3D();
    tgt.position.set(sx * 0.7, 0.0, spec.headlightZ + 26.0);
    spot.target = tgt;
    chassisPivot.add(spot);
    chassisPivot.add(tgt);
    headLights.push(spot);
  }

  let policeBar = null;
  if (spec.isPolice) {
    const redMat = new THREE.MeshStandardMaterial({ color: 0xff2233, emissive: 0xff1122, emissiveIntensity: 2.2, roughness: 0.2 });
    const blueMat = new THREE.MeshStandardMaterial({ color: 0x2277ff, emissive: 0x1166ff, emissiveIntensity: 2.2, roughness: 0.2 });
    const redLamp = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.09, 0.16), redMat);
    const blueLamp = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.09, 0.16), blueMat);
    redLamp.position.set(-0.24, 1.56, 0.05);
    blueLamp.position.set(0.24, 1.56, 0.05);
    chassisPivot.add(redLamp);
    chassisPivot.add(blueLamp);
    policeBar = { redMat, blueMat };
  }

  const instance = {
    spec,
    root,
    chassisPivot,
    seatedDriver,
    driverRig,
    model: null,
    ready: false,
    wheels: [],
    doors: { left: null, right: null, leftBaseY: 0, rightBaseY: 0 },
    doorOpenTarget: 0,
    doorOpenCur: 0,
    steeringWheel: null,
    rearSpoiler: null,
    rearSpoilerBaseY: 0,
    headLights,
    ledMats: [],
    brakeMats: [],
    policeBar,
    plateTex: null,
    yLift: 0,
    _driverPosed: false,
    _lastDriverSteer: 999,
    updateSeatedDriver(visible, steerAngle) {
      seatedDriver.visible = !!visible;
      if (visible && driverRig.ready) {
        const s = steerAngle || 0;
        if (!this._driverPosed || Math.abs(s - this._lastDriverSteer) > 0.005) {
          this._driverPosed = true;
          this._lastDriverSteer = s;
          poseSeatedDriver(driverRig, chassisPivot, spec, s, this.yLift);
        }
      }
    },
    dispose() {
      driverRig.mixer?.stopAllAction?.();
      if (this.plateTex) {
        this.plateTex.dispose();
        this.plateTex = null;
      }
      root.traverse((o) => {
        if (o.isMesh) {
          o.geometry?.dispose?.();
          const ms = Array.isArray(o.material) ? o.material : [o.material];
          for (let i = 0; i < ms.length; i++) ms[i]?.dispose?.();
        }
      });
    },
  };

  getLoader().load(
    spec.url,
    (gltf) => {
      const model = gltf.scene;
      model.name = `GLB_${spec.id}`;
      const plateTex = makePlateTexture(spec.plateCode, spec.plateStyle);
      instance.plateTex = plateTex;

      model.traverse((o) => {
        if (!o.isMesh) return;
        // Cast shadows only from primary exterior/wheel geometry (skips 60+ tiny interior screws/emblems/vents -> 5x fewer hero shadow calls, identical car shadow!)
        if (o.geometry && !o.geometry.boundingBox) o.geometry.computeBoundingBox();
        const bb = o.geometry?.boundingBox;
        const diag = bb ? Math.hypot(bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z) : 1.0;
        const on = (o.name || '').toLowerCase();
        const isTinyOrInner = diag < 0.48 || on.includes('interior') || on.includes('cockpit') || on.includes('dash') || on.includes('seat') || on.includes('emblem') || on.includes('logo') || on.includes('caliper');
        o.castShadow = !isTinyOrInner;
        o.receiveShadow = true;
        o.frustumCulled = false;
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (let i = 0; i < mats.length; i++) {
          const m = mats[i];
          if (!m) continue;
          const mn = (m.name || '').toLowerCase();
          if (mn.includes('glass') || mn.includes('window') || mn.includes('windshield')) {
            m.transparent = true;
            m.depthWrite = false;
            m.side = THREE.DoubleSide;
            m.roughness = Math.min(m.roughness ?? 0.08, 0.10);
            m.metalness = Math.max(m.metalness ?? 0.12, 0.12);
            // Keep cabin windows clearly see-through so the seated driver is visible from outside!
            m.opacity = (mn.includes('br_glass') || mn.includes('br_frontin')) ? 0.22 : Math.min(m.opacity ?? 0.34, 0.34);
            o.castShadow = false;
          } else if (mn.includes('br_led') || mn.includes('headlight') || mn.includes('lamp_f')) {
            if (m.emissive) instance.ledMats.push(m);
          } else if (mn.includes('br_ruby') || mn.includes('taillight') || mn.includes('brake')) {
            if (m.emissive) instance.brakeMats.push(m);
          } else if (mn.includes('licenseplate')) {
            m.map = plateTex;
            m.color?.setHex(0xffffff);
            m.roughness = 0.28;
            m.metalness = 0.12;
            m.needsUpdate = true;
          } else if (mn.includes('vehicle_paint1')) {
            m.roughness = 0.16;
            m.metalness = 0.82;
          }
          if (typeof m.envMapIntensity === 'number') {
            m.envMapIntensity = Math.max(m.envMapIntensity, 0.95);
          }
        }
      });

      // Model is still detached at world identity (0,0,0):
      // lift it so lowest tire vertex sits cleanly at local y = 0.000!
      model.position.set(0, 0, 0);
      model.rotation.set(0, 0, 0);
      model.scale.set(1, 1, 1);
      model.updateMatrixWorld(true);
      _tmpBox.setFromObject(model);
      const yLift = Number.isFinite(_tmpBox.min.y) ? -_tmpBox.min.y : 0;
      model.position.y = yLift;
      instance.yLift = yLift;
      seatedDriver.position.y = sp.y + yLift;
      model.updateMatrixWorld(true);

      // Extract wheel nodes cleanly in model's identity space (= exact root-local space!)
      // NOTE: Never call root.worldToLocal here because model is detached from root!
      const wheelSpecs = spec.isMoto
        ? [['Wheel_F', true], ['Wheel_R', false]]
        : [['Wheel_FL', true], ['Wheel_FR', true], ['Wheel_RL', false], ['Wheel_RR', false]];

      for (let i = 0; i < wheelSpecs.length; i++) {
        const [wName, isFront] = wheelSpecs[i];
        const node = model.getObjectByName(wName);
        if (!node) continue;

        node.getWorldPosition(_wPos);
        node.getWorldQuaternion(_wQuat);
        node.getWorldScale(_wScale);
        _wheelBox.setFromObject(node);
        if (!_wheelBox.isEmpty()) _wheelBox.getCenter(_wCenter);
        else _wCenter.copy(_wPos);

        node.removeFromParent();

        const steerPivot = new THREE.Group();
        steerPivot.name = `Pivot_${wName}`;
        steerPivot.position.copy(_wCenter);

        const spinPivot = new THREE.Group();
        spinPivot.name = `Spin_${wName}`;
        steerPivot.add(spinPivot);

        node.position.subVectors(_wPos, _wCenter);
        node.quaternion.copy(_wQuat);
        node.scale.copy(_wScale);
        spinPivot.add(node);

        root.add(steerPivot);
        instance.wheels.push({ steerPivot, spinPivot, tire: spinPivot, isFront });
      }

      const steerObj = model.getObjectByName('SteeringWheel') || model.getObjectByName('Handlebars');
      if (steerObj) instance.steeringWheel = steerObj;

      const spoilerObj = model.getObjectByName('RearSpoiler');
      if (spoilerObj) {
        instance.rearSpoiler = spoilerObj;
        instance.rearSpoilerBaseY = spoilerObj.position.y;
      }

      const doorL = model.getObjectByName('Door_L');
      const doorR = model.getObjectByName('Door_R');
      if (doorL) {
        instance.doors.left = doorL;
        instance.doors.leftBaseY = doorL.rotation.y;
      }
      if (doorR) {
        instance.doors.right = doorR;
        instance.doors.rightBaseY = doorR.rotation.y;
      }

      placeholder.visible = false;
      chassisPivot.add(model);
      instance.model = model;
      instance.ready = true;
      markDynamicTree(root);
    },
    undefined,
    (err) => {
      console.warn(`[GTA] Failed to load ${spec.url}:`, err);
    },
  );

  markDynamicTree(root);
  return instance;
}

export function createPlayerCharacter() {
  const root = new THREE.Group();
  root.name = 'GTA_PlayerCharacter';
  root.userData.dyn = true;

  const fallback = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: 0x2563eb, roughness: 0.72, metalness: 0.0 });
  const skinMat = new THREE.MeshStandardMaterial({ color: 0xd9a074, roughness: 0.75, metalness: 0.0 });
  const pantMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.82, metalness: 0.0 });
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.62, 0.24), bodyMat);
  torso.position.y = 1.12;
  torso.castShadow = true;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.14, 14, 12), skinMat);
  head.position.y = 1.58;
  head.castShadow = true;
  const legL = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.78, 0.16), pantMat);
  legL.position.set(-0.11, 0.40, 0);
  const legR = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.78, 0.16), pantMat);
  legR.position.set(0.11, 0.40, 0);
  fallback.add(torso, head, legL, legR);
  root.add(fallback);

  const glbWrap = new THREE.Group();
  glbWrap.visible = false;
  root.add(glbWrap);

  const state = {
    root,
    fallback,
    glbWrap,
    ready: false,
    mixer: null,
    actions: { idle: null, walk: null, run: null, jump: null },
    currentAnim: 'idle',
    gaitPhase: 0,
    legL,
    legR,
    playAnim(name) {
      if (!this.mixer) return;
      const act = this.actions[name] || this.actions.idle;
      if (!act || this.currentAnim === name) return;
      const prev = this.actions[this.currentAnim];
      if (prev && prev !== act) prev.fadeOut(0.16);
      act.reset().fadeIn(0.16).play();
      this.currentAnim = name;
    },
    step(dt, speed, isRunning, isAirborne) {
      if (this.mixer) {
        this.mixer.update(dt);
        if (isAirborne && this.actions.jump) this.playAnim('jump');
        else if (speed > 5.2 && isRunning) this.playAnim('run');
        else if (speed > 0.35) this.playAnim('walk');
        else this.playAnim('idle');
      } else {
        this.gaitPhase += dt * (speed > 0.25 ? (isRunning ? 13 : 8.5) : 0);
        const swing = speed > 0.25 ? Math.sin(this.gaitPhase) * (isRunning ? 0.65 : 0.42) : 0;
        legL.rotation.x = swing;
        legR.rotation.x = -swing;
      }
    },
    dispose() {
      this.mixer?.stopAllAction?.();
      root.traverse((o) => {
        if (o.isMesh) {
          o.geometry?.dispose?.();
          const ms = Array.isArray(o.material) ? o.material : [o.material];
          for (let i = 0; i < ms.length; i++) ms[i]?.dispose?.();
        }
      });
    },
  };

  getCharacterTemplate().then((gltf) => {
    if (!gltf) return;
    const model = SkeletonUtils.clone(gltf.scene);
    model.updateMatrixWorld(true);
    _tmpBox.setFromObject(model);
    const h = _tmpBox.max.y - _tmpBox.min.y;
    if (h > 0.01) {
      const sc = 1.72 / h;
      model.scale.setScalar(sc);
      model.position.y = -_tmpBox.min.y * sc;
    }
    model.traverse((o) => {
      if (!o.isMesh) return;
      o.castShadow = true;
      o.receiveShadow = true;
      o.frustumCulled = false;
      const ms = Array.isArray(o.material) ? o.material : [o.material];
      for (let i = 0; i < ms.length; i++) {
        const m = ms[i];
        if (!m) continue;
        m.side = THREE.DoubleSide;
        if (typeof m.envMapIntensity === 'number') m.envMapIntensity = 0.9;
      }
    });
    glbWrap.add(model);
    glbWrap.visible = true;
    fallback.visible = false;
    state.ready = true;

    if (gltf.animations && gltf.animations.length) {
      state.mixer = new THREE.AnimationMixer(model);
      for (let i = 0; i < gltf.animations.length; i++) {
        const clip = gltf.animations[i];
        const n = clip.name.toLowerCase();
        const act = state.mixer.clipAction(clip);
        if (n.includes('idle')) state.actions.idle = act;
        else if (n.includes('walk')) state.actions.walk = act;
        else if (n.includes('run')) state.actions.run = act;
        else if (n.includes('jump')) {
          act.setLoop(THREE.LoopOnce);
          state.actions.jump = act;
        }
      }
      const first = state.actions.idle || state.mixer.clipAction(gltf.animations[0]);
      if (first) {
        first.play();
        state.currentAnim = 'idle';
      }
    }
    markDynamicTree(root);
  });

  markDynamicTree(root);
  return state;
}
