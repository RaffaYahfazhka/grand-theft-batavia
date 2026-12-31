/**
 * src/gta/gta-collision.js
 * Solid Multi-Layer Spatial Collision, Anti-Mendem Grounding, Destructible Utility Poles,
 * Fences/Walls Capsule Grid, 3D Raycasting & Reactive NPC/AI Alerts for JakSim GTA Mode.
 * - Zero Math.random(), zero per-frame heap allocations.
 * - Exact road asphalt / busway / sidewalk / walkSurfaces / elevated deck / Halte ramp & deck / JPO stair grounding.
 * - Multi-material solid collision against:
 *   1. All 108,368 JakSim buildings (7-point OBB via ctx.obstacleIndex.inBld / ctx.inBld)
 *   2. All Halte TransJakarta structures (solid barriers for vehicles; climbable ramps & decks for pedestrians!)
 *   3. All fences, pagar, walls & guardrails (WORLD_ANCHORS._dynObsCaps & _dynObsCircles)
 *   4. All tree trunks (ctx.TREES), street furniture (WORLD_ANCHORS.streetObstacles) & parked vehicles
 *   5. Destructible utility & streetlight poles (ctx.LAMP_CHUNKS & WORLD_ANCHORS.streetPoleSpots + ctx.disaster.props)
 *   6. All visible live AI traffic vehicles (exact world transforms from ctx.VMESH + AI brake reaction in ctx.VEH)
 *   7. All live NPCs / pedestrians (ctx.PEDS) + horn/fast-car dodge reactions
 *   8. Safe horizontal & vertical 3D raycasting against nearby CPU-resident landmark meshes (strictly skips cold-stored meshes)
 */
import * as THREE from 'three';

const ROAD_SURFACE_Y = {
  busway: 0.592,
  motorway: 0.572,
  motorway_link: 0.552,
  trunk: 0.532,
  trunk_link: 0.510,
  primary: 0.488,
  primary_link: 0.466,
  secondary: 0.444,
  secondary_link: 0.422,
  tertiary: 0.400,
  tertiary_link: 0.380,
  residential: 0.360,
  unclassified: 0.340,
  living_street: 0.320,
  service: 0.302,
  pedestrian: 0.286,
  cycleway: 0.278,
  steps: 0.270,
  footway: 0.262,
  path: 0.252,
};

const SIDEWALK_CLS = new Set([
  'trunk', 'primary', 'secondary', 'tertiary',
  'residential', 'unclassified', 'primary_link', 'secondary_link',
]);

// Material codes stored in flat grids (zero string allocs in storage)
const MAT_WALL = 1;
const MAT_TREE = 2;
const MAT_FENCE = 3;
const MAT_POLE = 4;
const MAT_VEHICLE = 5;

const MAT_NAMES = ['wall', 'wall', 'tree', 'fence', 'pole', 'vehicle'];

const CELL_SZ = 16;
const POLE_BREAK_SPEED = 3.0; // m/s (~11 km/h) minimum vehicle speed to snap/topple a utility pole

const _qRoadOpts = { driveOnly: false, maxDist: 16.0 };
const _vehAt = [0, 0, 0, 1];
const _ray = new THREE.Raycaster();
const _rayOrig = new THREE.Vector3();
const _rayDir = new THREE.Vector3();
const _rayHits = [];
const _tmpBox = new THREE.Box3();
const _localWallEntries = []; // { mesh, minX, maxX, minZ, maxZ }
let _vmeshCacheRef = null;
const _vmeshList = []; // { im, r, halfLen, spheres }

// Pre-allocated scratch math for falling InstancedMesh poles (zero per-frame allocs)
const _poleM4 = new THREE.Matrix4();
const _polePos = new THREE.Vector3();
const _poleScl = new THREE.Vector3();
const _poleQBase = new THREE.Quaternion();
const _poleQTilt = new THREE.Quaternion();
const _poleQFinal = new THREE.Quaternion();
const _poleAxis = new THREE.Vector3();
const _poleUp = new THREE.Vector3(0, 1, 0);
const _coneM4 = new THREE.Matrix4();
const _coneZeroScl = new THREE.Vector3(0, 0, 0);
const _coneQ = new THREE.Quaternion();
const _conePos = new THREE.Vector3();

function hashKey(gx, gz) {
  return gx * 65536 + gz;
}

function pointInRing(x, z, ring) {
  if (!ring || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], zi = ring[i][1];
    const xj = ring[j][0], zj = ring[j][1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function distToSeg2D(x, z, ax, az, bx, bz, outT) {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz;
  let t = l2 > 1e-6 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0;
  t = t < 0 ? 0 : (t > 1 ? 1 : t);
  if (outT) outT[0] = t;
  const px = ax + dx * t;
  const pz = az + dz * t;
  return Math.hypot(x - px, z - pz);
}

const _segT = [0];

function vmeshDims(key) {
  const k = key.toLowerCase();
  if (k.includes('artic') || k.includes('bus') || k.includes('coach')) return { r: 1.38, halfLen: 5.2, spheres: 3 };
  if (k.includes('truck') || k.includes('cont') || k.includes('trailer')) return { r: 1.32, halfLen: 4.1, spheres: 3 };
  if (k.includes('moto') || k.includes('ojol') || k.includes('bike')) return { r: 0.52, halfLen: 0.75, spheres: 1 };
  if (k.includes('bajaj')) return { r: 0.78, halfLen: 1.15, spheres: 1 };
  return { r: 1.05, halfLen: 2.15, spheres: 2 };
}

export function createGtaCollision(ctx) {
  const { SX0, SX1, SZ0, SZ1 } = ctx;

  // Static circle obstacles: packed flat 4-tuples [x, z, r, matCode] per 16m spatial hash cell
  const staticGrid = new Map();
  // Static fence/wall capsules: packed flat 6-tuples [ax, az, bx, bz, r, matCode] per 16m spatial hash cell
  const capsuleGrid = new Map();
  // Destructible utility & lamp poles: Array<poleRec> per 16m spatial hash cell
  const poleGrid = new Map();
  const fallingPoles = [];
  let destroyedPoleCount = 0;

  let indexedTreeCount = 0;
  let indexedParkedCount = 0;
  let indexedStreetObsVer = -1;
  let indexedStreetPoleVer = -1;
  let indexedLampChunkCount = 0;
  let indexedDynCircCount = 0;
  let indexedDynCapCount = 0;

  // Cached nearby CPU-resident landmark/fence meshes for safe 3D wall & deck raycasting
  let wallCacheX = 1e9;
  let wallCacheZ = 1e9;
  let wallCacheCount = -1;

  function addStaticCircle(x, z, r, matCode = MAT_WALL) {
    if (!Number.isFinite(x) || !Number.isFinite(z) || !(r > 0.05)) return;
    const gx = Math.floor(x / CELL_SZ);
    const gz = Math.floor(z / CELL_SZ);
    const k = hashKey(gx, gz);
    let arr = staticGrid.get(k);
    if (!arr) {
      arr = [];
      staticGrid.set(k, arr);
    }
    arr.push(x, z, r, matCode);
  }

  function addStaticCapsule(ax, az, bx, bz, r, matCode = MAT_FENCE) {
    if (!Number.isFinite(ax) || !Number.isFinite(az) || !Number.isFinite(bx) || !Number.isFinite(bz) || !(r > 0.04)) return;
    const minX = Math.min(ax, bx) - r;
    const maxX = Math.max(ax, bx) + r;
    const minZ = Math.min(az, bz) - r;
    const maxZ = Math.max(az, bz) + r;
    const gx0 = Math.floor(minX / CELL_SZ);
    const gx1 = Math.floor(maxX / CELL_SZ);
    const gz0 = Math.floor(minZ / CELL_SZ);
    const gz1 = Math.floor(maxZ / CELL_SZ);
    // Guard against degenerate giant spans
    if ((gx1 - gx0 + 1) * (gz1 - gz0 + 1) > 64) return;
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const k = hashKey(gx, gz);
        let arr = capsuleGrid.get(k);
        if (!arr) {
          arr = [];
          capsuleGrid.set(k, arr);
        }
        arr.push(ax, az, bx, bz, r, matCode);
      }
    }
  }

  function hasPoleNear(x, z, dist = 0.45) {
    const gx = Math.floor(x / CELL_SZ);
    const gz = Math.floor(z / CELL_SZ);
    const d2Max = dist * dist;
    for (let ox = -1; ox <= 1; ox++) {
      for (let oz = -1; oz <= 1; oz++) {
        const arr = poleGrid.get(hashKey(gx + ox, gz + oz));
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
          const p = arr[i];
          const dx = p.x - x;
          const dz = p.z - z;
          if (dx * dx + dz * dz <= d2Max) return true;
        }
      }
    }
    return false;
  }

  function addPoleRecord(rec) {
    if (!Number.isFinite(rec.x) || !Number.isFinite(rec.z)) return;
    const gx = Math.floor(rec.x / CELL_SZ);
    const gz = Math.floor(rec.z / CELL_SZ);
    const k = hashKey(gx, gz);
    let arr = poleGrid.get(k);
    if (!arr) {
      arr = [];
      poleGrid.set(k, arr);
    }
    arr.push(rec);
  }

  function hideMatchingLampCone(px, pz) {
    const cones = ctx.LAMP_CONES;
    if (!Array.isArray(cones)) return;
    for (let ci = 0; ci < cones.length; ci++) {
      const c = cones[ci];
      if (!c || !c.instanceMatrix?.array) continue;
      const bs = c.boundingSphere;
      if (bs) {
        const ddx = bs.center.x - px;
        const ddz = bs.center.z - pz;
        const lim = bs.radius + 4;
        if (ddx * ddx + ddz * ddz > lim * lim) continue;
      }
      const arr = c.instanceMatrix.array;
      const cnt = c.count || 0;
      for (let i = 0; i < cnt; i++) {
        const b = i * 16;
        const dx = arr[b + 12] - px;
        const dz = arr[b + 14] - pz;
        if (dx * dx + dz * dz < 0.36) {
          _conePos.set(arr[b + 12], -500, arr[b + 14]);
          _coneQ.identity();
          _coneM4.compose(_conePos, _coneQ, _coneZeroScl);
          c.setMatrixAt(i, _coneM4);
          c.instanceMatrix.needsUpdate = true;
          return;
        }
      }
    }
  }

  function syncStaticProps() {
    // 1) All avenue streetlight poles (ctx.LAMP_CHUNKS -> destructible!)
    const lampChunks = ctx.LAMP_CHUNKS;
    if (Array.isArray(lampChunks) && lampChunks.length > indexedLampChunkCount) {
      for (let ci = indexedLampChunkCount; ci < lampChunks.length; ci++) {
        const ch = lampChunks[ci];
        if (!ch || !ch.instanceMatrix?.array) continue;
        const arr = ch.instanceMatrix.array;
        const cnt = ch.count || 0;
        for (let i = 0; i < cnt; i++) {
          const b = i * 16;
          const px = arr[b + 12];
          const py = arr[b + 13];
          const pz = arr[b + 14];
          if (!Number.isFinite(px) || !Number.isFinite(pz) || py > 2.2) continue;
          const hSc = Math.hypot(arr[b + 4], arr[b + 5], arr[b + 6]) || 1.0;
          const yaw = Math.atan2(-arr[b + 2], arr[b + 0]);
          addPoleRecord({
            type: 'lamp',
            chunk: ch,
            idx: i,
            x: px,
            y: py,
            z: pz,
            yaw,
            hSc,
            r: 0.28,
            broken: false,
            tilt: 0,
            tiltVel: 0,
            fallDx: 0,
            fallDz: 1,
            bounced: false,
          });
        }
      }
      indexedLampChunkCount = lampChunks.length;
    }

    // 2) All PLN utility poles / clusterLamps / trafos (streetPoleSpots -> destructible via ctx.disaster.props!)
    const poleVer = ctx.WORLD_ANCHORS?._streetPoleVer || 0;
    const poleSpots = ctx.WORLD_ANCHORS?.streetPoleSpots;
    if (poleSpots && poleVer !== indexedStreetPoleVer) {
      indexedStreetPoleVer = poleVer;
      for (let i = 0; i + 2 < poleSpots.length; i += 3) {
        const px = poleSpots[i];
        const pz = poleSpots[i + 1];
        const pr = Math.max(0.24, Math.min(0.65, poleSpots[i + 2] || 0.26));
        if (!hasPoleNear(px, pz, 0.35)) {
          addPoleRecord({
            type: 'street',
            x: px,
            y: 0,
            z: pz,
            r: pr,
            broken: false,
          });
        }
      }
    }

    // 3) All Jakarta tree trunks
    const trees = ctx.TREES;
    if (Array.isArray(trees) && trees.length > indexedTreeCount) {
      for (let i = indexedTreeCount; i < trees.length; i++) {
        const t = trees[i];
        if (!t) continue;
        addStaticCircle(t[0], t[1], 0.48, MAT_TREE);
      }
      indexedTreeCount = trees.length;
    }

    // 4) All parked vehicles (multi-sphere for long cars/buses)
    const parked = ctx.WORLD_ANCHORS?.parkedVehicles;
    if (Array.isArray(parked) && parked.length > indexedParkedCount) {
      for (let i = indexedParkedCount; i < parked.length; i++) {
        const p = parked[i];
        if (!p || (p.y ?? 0) > 1.8) continue;
        const yaw = p.yaw || 0;
        const nx = Math.cos(yaw);
        const nz = -Math.sin(yaw);
        if (p.kind?.startsWith('bus') || p.kind === 'coach') {
          addStaticCircle(p.x, p.z, 1.35, MAT_VEHICLE);
          addStaticCircle(p.x + nx * 3.2, p.z + nz * 3.2, 1.32, MAT_VEHICLE);
          addStaticCircle(p.x - nx * 3.2, p.z - nz * 3.2, 1.32, MAT_VEHICLE);
        } else if (p.kind?.startsWith('truck')) {
          addStaticCircle(p.x + nx * 1.8, p.z + nz * 1.8, 1.25, MAT_VEHICLE);
          addStaticCircle(p.x - nx * 1.8, p.z - nz * 1.8, 1.25, MAT_VEHICLE);
        } else if (p.kind?.startsWith('moto')) {
          addStaticCircle(p.x, p.z, 0.58, MAT_VEHICLE);
        } else {
          addStaticCircle(p.x + nx * 1.05, p.z + nz * 1.05, 1.02, MAT_VEHICLE);
          addStaticCircle(p.x - nx * 1.05, p.z - nz * 1.05, 1.02, MAT_VEHICLE);
        }
      }
      indexedParkedCount = parked.length;
    }

    // 5) All packed street furniture obstacles (skip spots already registered in destructible poleGrid!)
    const strVer = ctx.WORLD_ANCHORS?._streetObsVer || 0;
    const strObs = ctx.WORLD_ANCHORS?.streetObstacles;
    if (strObs && strObs.circles && strVer !== indexedStreetObsVer) {
      indexedStreetObsVer = strVer;
      const c = strObs.circles;
      const n = strObs.circleCount || ((c.length / 6) | 0);
      for (let i = 0; i < n; i++) {
        const base = i * 6;
        const ox = c[base];
        const oz = c[base + 1];
        const orad = c[base + 2];
        const yMin = c[base + 3];
        const yMax = c[base + 4];
        if (yMin > 1.8 || yMax < 0.25) continue;
        if (hasPoleNear(ox, oz, 0.35)) continue;
        addStaticCircle(ox, oz, Math.max(0.28, Math.min(2.4, orad)), MAT_WALL);
      }
    }

    // 6) Dynamic world obstacle circles (APILL traffic poles, heritage lamps, landmark pillars, bollards)
    const dynCirc = ctx.WORLD_ANCHORS?._dynObsCircles;
    if (Array.isArray(dynCirc) && dynCirc.length > indexedDynCircCount) {
      for (let i = indexedDynCircCount; i + 5 < dynCirc.length; i += 6) {
        const ox = dynCirc[i];
        const oz = dynCirc[i + 1];
        const orad = dynCirc[i + 2];
        const yMin = dynCirc[i + 3];
        const yMax = dynCirc[i + 4];
        const kind = dynCirc[i + 5];
        if (yMin > 1.8 || yMax < 0.25) continue;
        if (hasPoleNear(ox, oz, 0.35)) continue;
        addStaticCircle(ox, oz, Math.max(0.20, Math.min(2.6, orad)), kind === 1 ? MAT_WALL : MAT_FENCE);
      }
      indexedDynCircCount = dynCirc.length;
    }

    // 7) Dynamic world obstacle capsules (fences / pagar / guardrails / retaining walls from all landmarks!)
    const dynCaps = ctx.WORLD_ANCHORS?._dynObsCaps;
    if (Array.isArray(dynCaps) && dynCaps.length > indexedDynCapCount) {
      for (let i = indexedDynCapCount; i + 7 < dynCaps.length; i += 8) {
        const ax = dynCaps[i];
        const az = dynCaps[i + 1];
        const bx = dynCaps[i + 2];
        const bz = dynCaps[i + 3];
        const orad = dynCaps[i + 4];
        const yMin = dynCaps[i + 5];
        const yMax = dynCaps[i + 6];
        if (yMin > 1.8 || yMax < 0.22) continue;
        const matCode = orad <= 0.36 ? MAT_FENCE : MAT_WALL;
        addStaticCapsule(ax, az, bx, bz, Math.max(0.14, Math.min(2.2, orad)), matCode);
      }
      indexedDynCapCount = dynCaps.length;
    }
  }

  // Trigger physical pole knock-down (avenue lamp InstancedMesh OR streamed PLN utility pole)
  function breakPole(pole, vx, vz) {
    if (pole.broken) return false;
    pole.broken = true;
    destroyedPoleCount++;

    const vLen = Math.hypot(vx, vz);
    const fx = vLen > 0.05 ? vx / vLen : 0;
    const fz = vLen > 0.05 ? vz / vLen : 1;

    if (pole.type === 'lamp') {
      pole.fallDx = fx;
      pole.fallDz = fz;
      pole.tilt = 0.08;
      pole.tiltVel = Math.max(2.8, Math.min(6.2, vLen * 0.24));
      pole.bounced = false;
      fallingPoles.push(pole);
      hideMatchingLampCone(pole.x, pole.z);
      ctx.disaster?.effects?.emitSparks?.(pole.x, pole.y + 4.8, pole.z, 6, 9, ((pole.idx * 2654435761) >>> 0) / 4294967296);
    } else if (pole.type === 'street') {
      ctx.disaster?.props?.knockPropAt?.(pole.x, pole.z, fx * Math.max(10, vLen), fz * Math.max(10, vLen), 2.3);
    }
    return true;
  }

  // Advance physical gravity fall of knocked avenue lamp poles (zero per-frame allocations!)
  function stepDestructibles(dt) {
    if (fallingPoles.length === 0) return;
    const sdt = Math.min(0.05, Math.max(0.001, dt));
    for (let i = fallingPoles.length - 1; i >= 0; i--) {
      const p = fallingPoles[i];
      p.tiltVel += 13.5 * Math.sin(Math.max(0.18, p.tilt)) * sdt;
      p.tilt += p.tiltVel * sdt;
      let done = false;
      if (p.tilt >= 1.50) {
        p.tilt = 1.50;
        if (!p.bounced && p.tiltVel > 1.4) {
          p.bounced = true;
          p.tiltVel = -p.tiltVel * 0.22;
        } else {
          p.tiltVel = 0;
          done = true;
        }
      }

      // Rotate around horizontal axis perpendicular to fall direction (fallDx, 0, fallDz)
      // cross(up(0,1,0), fallDir(fx,0,fz)) = (fz, 0, -fx)
      _poleAxis.set(p.fallDz, 0, -p.fallDx);
      if (_poleAxis.lengthSq() < 1e-6) _poleAxis.set(1, 0, 0);
      else _poleAxis.normalize();

      _poleQTilt.setFromAxisAngle(_poleAxis, p.tilt);
      _poleQBase.setFromAxisAngle(_poleUp, p.yaw);
      _poleQFinal.copy(_poleQTilt).multiply(_poleQBase);

      // Keep pole base slightly lifted above ground as it lies flat so shaft never sinks under asphalt
      const groundLift = Math.sin(p.tilt) * 0.16;
      _polePos.set(p.x, p.y + groundLift, p.z);
      _poleScl.set(1, p.hSc, 1);
      _poleM4.compose(_polePos, _poleQFinal, _poleScl);
      p.chunk.setMatrixAt(p.idx, _poleM4);
      p.chunk.instanceMatrix.needsUpdate = true;

      if (done) {
        fallingPoles.splice(i, 1);
      }
    }
  }

  // Query climbable TransJakarta Halte decks, Halte entry ramps, and JPO stairs for pedestrians!
  // Writes { onTransit, y } into `out`. Zero heap allocations.
  function queryTransitDeck(x, z, curY, out) {
    out.onTransit = false;
    out.y = 0;

    const decks = ctx.WORLD_ANCHORS?.halteDecks;
    if (Array.isArray(decks)) {
      for (let i = 0; i < decks.length; i++) {
        const d = decks[i];
        if (!d) continue;

        // 1) Check explicit sloped entry ramp waypoints first
        const wps = d.access?.waypoints;
        if (Array.isArray(wps) && wps.length >= 2) {
          for (let k = 0; k < wps.length - 1; k++) {
            const a = wps[k];
            const b = wps[k + 1];
            const dist = distToSeg2D(x, z, a[0], a[2], b[0], b[2], _segT);
            if (dist <= 2.35) {
              const wy = a[1] + (b[1] - a[1]) * _segT[0];
              if (wy <= curY + 1.45) {
                out.onTransit = true;
                out.y = Math.max(out.y, wy + 0.05);
              }
            }
          }
        }

        // 2) Check Halte platform deck footprint
        if (d.kind === 'obb') {
          const dx = x - d.cx;
          const dz = z - d.cz;
          const u = dx * d.tx + dz * d.tz;
          const v = dx * d.nx + dz * d.nz;
          const hl = (d.hl || 8) + 1.8;
          const hw = (d.hw || 1.3) + 1.05;
          if (Math.abs(u) <= hl && Math.abs(v) <= hw) {
            out.onTransit = true;
            out.y = Math.max(out.y, (d.y || 1.15) + 0.05);
          } else if (Math.abs(u) <= hl + 4.8 && Math.abs(v) <= hw + 0.45) {
            const tRamp = 1 - Math.max(0, Math.min(1, (Math.abs(u) - hl) / 4.8));
            const baseRoadY = getRoadOrGroundY(x, z, curY);
            const rampY = baseRoadY + ((d.y || 1.15) + 0.05 - baseRoadY) * tRamp;
            out.onTransit = true;
            out.y = Math.max(out.y, rampY);
          }
        } else if (d.kind === 'poly' && Array.isArray(d.ring) && d.ring.length >= 3) {
          const r0 = d.ring[0];
          if (Math.abs(x - r0[0]) < 85 && Math.abs(z - r0[1]) < 85) {
            if (pointInRing(x, z, d.ring)) {
              out.onTransit = true;
              out.y = Math.max(out.y, (d.y || 1.15) + 0.05);
            } else {
              let minEdge = 999;
              const ring = d.ring;
              for (let k = 0; k < ring.length; k++) {
                const a = ring[k];
                const b = ring[(k + 1) % ring.length];
                const ed = distToSeg2D(x, z, a[0], a[1], b[0], b[1], null);
                if (ed < minEdge) minEdge = ed;
              }
              if (minEdge <= 3.6) {
                const tRamp = 1 - minEdge / 3.6;
                const baseRoadY = getRoadOrGroundY(x, z, curY);
                out.onTransit = true;
                out.y = Math.max(out.y, baseRoadY + ((d.y || 1.15) + 0.05 - baseRoadY) * tRamp);
              }
            }
          }
        } else if (d.kind === 'disc') {
          const dist = Math.hypot(x - d.cx, z - d.cz);
          if (dist <= (d.r || 4) + 1.2) {
            out.onTransit = true;
            out.y = Math.max(out.y, (d.y || 1.15) + 0.05);
          }
        }
      }
    }

    // 3) Check JPO pedestrian bridge stairs
    const jpos = ctx.WORLD_ANCHORS?.jpoStairs;
    if (Array.isArray(jpos)) {
      for (let i = 0; i < jpos.length; i++) {
        const j = jpos[i];
        if (!j) continue;
        if (Math.abs(x - j.gx) > 45 && Math.abs(x - j.tx) > 45) continue;
        const d1 = distToSeg2D(x, z, j.gx, j.gz, j.midX, j.midZ, _segT);
        if (d1 <= 2.1) {
          const wy = j.gy + (j.midY - j.gy) * _segT[0];
          if (wy <= curY + 1.6) {
            out.onTransit = true;
            out.y = Math.max(out.y, wy + 0.05);
          }
        }
        const d2 = distToSeg2D(x, z, j.midX, j.midZ, j.tx, j.tz, _segT);
        if (d2 <= 2.1) {
          const wy = j.midY + (j.ty - j.midY) * _segT[0];
          if (wy <= curY + 1.6) {
            out.onTransit = true;
            out.y = Math.max(out.y, wy + 0.05);
          }
        }
      }
    }

    return out;
  }

  function isVehicleHalteBlocked(x, z, hw) {
    const decks = ctx.WORLD_ANCHORS?.halteDecks;
    if (!Array.isArray(decks)) return false;
    for (let i = 0; i < decks.length; i++) {
      const d = decks[i];
      if (!d) continue;
      if (d.kind === 'obb') {
        const dx = x - d.cx;
        const dz = z - d.cz;
        const u = dx * d.tx + dz * d.tz;
        const v = dx * d.nx + dz * d.nz;
        if (Math.abs(u) <= (d.hl || 8) + hw + 1.2 && Math.abs(v) <= (d.hw || 1.3) + hw + 0.5) return true;
      } else if (d.kind === 'poly' && Array.isArray(d.ring) && d.ring.length >= 3) {
        const r0 = d.ring[0];
        if (Math.abs(x - r0[0]) < 80 && Math.abs(z - r0[1]) < 80 && pointInRing(x, z, d.ring)) return true;
      } else if (d.kind === 'disc') {
        if (Math.hypot(x - d.cx, z - d.cz) <= (d.r || 4) + hw) return true;
      }
    }
    return false;
  }

  // Query registered landmark elevated plazas, terraces, steps & ramps (WORLD_ANCHORS.walkSurfaces)
  function queryWalkSurfaceY(x, z, curY) {
    const wsList = ctx.WORLD_ANCHORS?.walkSurfaces;
    if (!Array.isArray(wsList) || wsList.length === 0) return -1e9;
    let bestY = -1e9;
    for (let i = 0; i < wsList.length; i++) {
      const ws = wsList[i];
      if (!ws) continue;
      if (x < ws.x0 || x > ws.x1 || z < ws.z0 || z > ws.z1) continue;
      let wy = -1e9;
      if (typeof ws.yAt === 'function') {
        wy = ws.yAt(x, z);
      } else if (Number.isFinite(ws.y0) && Number.isFinite(ws.y1)) {
        const spanX = ws.x1 - ws.x0;
        const spanZ = ws.z1 - ws.z0;
        const t = spanX >= spanZ ? ((x - ws.x0) / Math.max(0.01, spanX)) : ((z - ws.z0) / Math.max(0.01, spanZ));
        wy = ws.y0 + (ws.y1 - ws.y0) * Math.max(0, Math.min(1, t));
      } else if (Number.isFinite(ws.y)) {
        wy = ws.y;
      }
      if (Number.isFinite(wy) && wy <= curY + 1.25 && wy > bestY) {
        bestY = wy;
      }
    }
    return bestY;
  }

  let _lastRoadQX = 1e9, _lastRoadQZ = 1e9, _lastRoadQCurY = 1e9, _lastRoadQY = 0;
  function getRoadOrGroundY(x, z, curY = 0.6) {
    if (((x - _lastRoadQX) ** 2 + (z - _lastRoadQZ) ** 2) < 0.0020 && Math.abs(curY - _lastRoadQCurY) < 0.08) {
      return _lastRoadQY;
    }
    const gy = typeof ctx.getGroundY === 'function' ? ctx.getGroundY(x, z) : 0;
    const baseY = Number.isFinite(gy) ? gy : 0;
    let res = baseY + 0.08;

    const ri = ctx.roadIntel || ctx.roadIntelligence;
    if (ri && typeof ri.queryGroundRoad === 'function') {
      const hit = ri.queryGroundRoad(x, z, _qRoadOpts);
      if (hit) {
        const roadY = ROAD_SURFACE_Y[hit.cls] ?? 0.36;
        if (hit.edgeClearance <= 0.14) {
          res = baseY + roadY + 0.025;
        } else if (hit.edgeClearance <= 2.45 && SIDEWALK_CLS.has(hit.cls)) {
          res = baseY + roadY + 0.195;
        } else if (hit.edgeClearance <= 3.75) {
          const t = (hit.edgeClearance - 2.45) / 1.30;
          const curbY = SIDEWALK_CLS.has(hit.cls) ? (roadY + 0.195) : (roadY + 0.03);
          res = baseY + curbY * (1 - t) + 0.14 * t;
        }
      }
    }

    // Respect registered elevated plazas, terraces & ramps (Monas, Istiqlal, Bundaran HI, stations)
    const wsY = queryWalkSurfaceY(x, z, curY);
    if (wsY > res) res = wsY + 0.025;

    // Respect elevated road decks/ramps only when actor is already at matching deck altitude
    if (curY > 0.95 && Array.isArray(ctx.EDGES)) {
      const edges = ctx.EDGES;
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        if (!e || !e.pl || ((e.yA || 0) < 0.7 && (e.yB || 0) < 0.7)) continue;
        const halfSpan = e.pl.L * 0.55 + 12;
        if (Math.abs(e.midX - x) > halfSpan || Math.abs(e.midZ - z) > halfSpan) continue;
        const pts = e.pl.p;
        if (!pts || pts.length < 2) continue;
        const dSeg = distToSeg2D(x, z, pts[0][0], pts[0][1], pts[pts.length - 1][0], pts[pts.length - 1][1], _segT);
        if (dSeg <= (e.w ? e.w * 0.55 : 4.5)) {
          const deckY = (e.yA || 0) + ((e.yB || 0) - (e.yA || 0)) * _segT[0] + 0.04;
          if (deckY <= curY + 1.15 && deckY >= curY - 1.65 && deckY > res) {
            res = deckY;
          }
        }
      }
    }

    _lastRoadQX = x;
    _lastRoadQZ = z;
    _lastRoadQCurY = curY;
    _lastRoadQY = res;
    return res;
  }

  const _transitOut = { onTransit: false, y: 0 };

  function getSurfaceY(x, z, forPedestrian = false, curY = 0.6) {
    let base = getRoadOrGroundY(x, z, curY);
    if (forPedestrian) {
      queryTransitDeck(x, z, curY, _transitOut);
      if (_transitOut.onTransit && _transitOut.y > base) base = _transitOut.y;
    }
    return base;
  }

  // Sample front/center/rear axle ground height for vehicles so bumpers/tires NEVER dip into curbs or ramps!
  function sampleVehicleGround(x, z, yaw, hl, curY, out) {
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const span = Math.max(0.75, (hl || 2.2) * 0.68);
    const cY = getSurfaceY(x, z, false, curY);
    const fY = getRoadOrGroundY(x + fx * span, z + fz * span, curY);
    const rY = getRoadOrGroundY(x - fx * span, z - fz * span, curY);
    const avgAxleY = (fY + rY) * 0.5;
    // Prevent rear/front tires or diffuser from dipping when straddling a tall sidewalk curb edge!
    out.y = Math.max(cY, avgAxleY + 0.012, Math.max(fY, rY) - 0.14);
    const rawPitch = Math.atan2(rY - fY, span * 2);
    out.slopePitch = Math.max(-0.22, Math.min(0.22, rawPitch));
    return out;
  }

  function isOnWalkableTransit(x, z, curY = 0.5) {
    queryTransitDeck(x, z, curY, _transitOut);
    return _transitOut.onTransit;
  }

  function isBuildingBlocked(x, z, pad = 0.75) {
    if (x < SX0 + 18 || x > SX1 - 18 || z < SZ0 + 18 || z > SZ1 - 18) return true;
    const fn = ctx.obstacleIndex?.inBld || ctx.inBld;
    return typeof fn === 'function' ? Boolean(fn(x, z, pad)) : false;
  }

  function isVehicleBuildingBlocked(x, z, yaw, hw, hl) {
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const rx = Math.cos(yaw);
    const rz = -Math.sin(yaw);
    const rCenter = Math.max(0.55, hw * 0.88);
    if (isBuildingBlocked(x, z, rCenter) || isVehicleHalteBlocked(x, z, hw)) return true;

    const fSpan = hl * 0.86;
    const sSpan = hw * 0.84;
    const rCorner = 0.38;
    if (isBuildingBlocked(x + fx * fSpan, z + fz * fSpan, rCorner)) return true;
    if (isBuildingBlocked(x - fx * fSpan, z - fz * fSpan, rCorner)) return true;
    if (isBuildingBlocked(x + fx * fSpan + rx * sSpan, z + fz * fSpan + rz * sSpan, rCorner)) return true;
    if (isBuildingBlocked(x + fx * fSpan - rx * sSpan, z + fz * fSpan - rz * sSpan, rCorner)) return true;
    if (isBuildingBlocked(x - fx * fSpan + rx * sSpan, z - fz * fSpan + rz * sSpan, rCorner)) return true;
    if (isBuildingBlocked(x - fx * fSpan - rx * sSpan, z - fz * fSpan - rz * sSpan, rCorner)) return true;
    return false;
  }

  // Clearance check used at spawn / exit / auto-save restore so nothing overlaps buildings, fences, trees, or poles
  function isClearOfObstacles(x, z, rad = 1.2) {
    if (isBuildingBlocked(x, z, rad) || isVehicleHalteBlocked(x, z, rad)) return false;
    syncStaticProps();
    const gx0 = Math.floor((x - rad - 2.5) / CELL_SZ);
    const gx1 = Math.floor((x + rad + 2.5) / CELL_SZ);
    const gz0 = Math.floor((z - rad - 2.5) / CELL_SZ);
    const gz1 = Math.floor((z + rad + 2.5) / CELL_SZ);
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const key = hashKey(gx, gz);
        const arr = staticGrid.get(key);
        if (arr) {
          for (let i = 0; i < arr.length; i += 4) {
            const minD = rad + arr[i + 2];
            const dx = x - arr[i];
            const dz = z - arr[i + 1];
            if (dx * dx + dz * dz < minD * minD) return false;
          }
        }
        const caps = capsuleGrid.get(key);
        if (caps) {
          for (let i = 0; i < caps.length; i += 6) {
            if (distToSeg2D(x, z, caps[i], caps[i + 1], caps[i + 2], caps[i + 3], null) < rad + caps[i + 4]) return false;
          }
        }
        const poles = poleGrid.get(key);
        if (poles) {
          for (let i = 0; i < poles.length; i++) {
            const p = poles[i];
            if (p.broken) continue;
            const minD = rad + p.r;
            const dx = x - p.x;
            const dz = z - p.z;
            if (dx * dx + dz * dz < minD * minD) return false;
          }
        }
      }
    }
    return true;
  }

  // Refresh nearby CPU-resident landmark/fence meshes safely (STRICTLY skips cold-stored meshes!)
  function refreshLocalWallMeshes(px, pz) {
    const pickLen = Array.isArray(ctx.PICK) ? ctx.PICK.length : 0;
    if (Math.hypot(px - wallCacheX, pz - wallCacheZ) < 22 && pickLen === wallCacheCount) return;
    wallCacheX = px;
    wallCacheZ = pz;
    wallCacheCount = pickLen;
    _localWallEntries.length = 0;

    const pick = ctx.PICK;
    if (!Array.isArray(pick)) return;
    const range = 46;
    for (let i = 0; i < pick.length; i++) {
      const m = pick[i];
      if (!m || !m.visible || !m.isMesh || m.isInstancedMesh) continue;
      const g = m.geometry;
      // HARD RULE: Never touch cold-stored geometry whose CPU position array was dropped!
      // Also skip giant merged meshes (> 2400 verts) to prevent 100ms+ un-indexed CPU raycast stalls;
      // large buildings/fences/walls are already covered O(1) by obstacleIndex + capsuleGrid!
      const posAttr = g?.attributes?.position;
      if (!posAttr?.array || posAttr.count > 2400) continue;
      if (!g.boundingBox) continue;
      _tmpBox.copy(g.boundingBox);
      if (m.matrixWorld) _tmpBox.applyMatrix4(m.matrixWorld);
      if (_tmpBox.max.x < px - range || _tmpBox.min.x > px + range) continue;
      if (_tmpBox.max.z < pz - range || _tmpBox.min.z > pz + range) continue;
      if (_tmpBox.max.y < 0.25 || _tmpBox.min.y > 4.5) continue;
      _localWallEntries.push({
        mesh: m,
        minX: _tmpBox.min.x,
        maxX: _tmpBox.max.x,
        minZ: _tmpBox.min.z,
        maxZ: _tmpBox.max.z,
      });
      if (_localWallEntries.length >= 20) break;
    }
  }

  // Safe horizontal 3D wall/fence raycast for bespoke fences/pagar/walls outside raw OSM footprints
  function resolveWallRaycast(x, y, z, yaw, radius, out, moveDirSign = 1) {
    out.x = x;
    out.z = z;
    out.hit = false;
    out.material = 'wall';
    refreshLocalWallMeshes(x, z);
    if (_localWallEntries.length === 0) return out;

    const probeY = y + 0.95;
    const maxDist = radius + 0.35;
    const pad = maxDist + 0.25;
    _ray.near = 0.05;
    _ray.far = maxDist;
    _rayOrig.set(x, probeY, z);

    const fx = Math.sin(yaw) * (moveDirSign >= 0 ? 1 : -1);
    const fz = Math.cos(yaw) * (moveDirSign >= 0 ? 1 : -1);
    const rx = Math.cos(yaw);
    const rz = -Math.sin(yaw);

    let cx = x;
    let cz = z;
    let hit = false;

    for (let d = 0; d < 3; d++) {
      const dx = d === 0 ? fx : (d === 1 ? rx : -rx);
      const dz = d === 0 ? fz : (d === 1 ? rz : -rz);
      _rayDir.set(dx, 0, dz);
      _ray.set(_rayOrig, _rayDir);
      _rayHits.length = 0;
      for (let i = 0; i < _localWallEntries.length; i++) {
        const ent = _localWallEntries[i];
        if (cx + pad < ent.minX || cx - pad > ent.maxX || cz + pad < ent.minZ || cz - pad > ent.maxZ) continue;
        const m = ent.mesh;
        if (!m.geometry?.attributes?.position?.array) continue;
        _ray.intersectObject(m, false, _rayHits);
      }
      if (_rayHits.length > 0) {
        let best = _rayHits[0];
        for (let k = 1; k < _rayHits.length; k++) {
          if (_rayHits[k].distance < best.distance) best = _rayHits[k];
        }
        const ny = best.face?.normal ? Math.abs(best.face.normal.y) : 0;
        if (ny < 0.62 && best.distance < radius + 0.18) {
          const push = (radius + 0.20) - best.distance;
          cx -= dx * push;
          cz -= dz * push;
          _rayOrig.x = cx;
          _rayOrig.z = cz;
          hit = true;
        }
      }
    }

    out.x = cx;
    out.z = cz;
    out.hit = hit;
    return out;
  }

  // Solid collision against trees, parked cars, fences/pagar capsules, street props & destructible utility poles!
  function resolveStaticProps(x, z, rad, out, opts = null) {
    syncStaticProps();
    let cx = x;
    let cz = z;
    let hit = false;
    let poleBroken = false;
    let hitMatCode = 0;

    const isVehicle = Boolean(opts?.isVehicle);
    const speedAbs = opts?.speed || 0;
    const vx = opts?.vx || 0;
    const vz = opts?.vz || 1;

    const gx0 = Math.floor((cx - rad - 3.0) / CELL_SZ);
    const gx1 = Math.floor((cx + rad + 3.0) / CELL_SZ);
    const gz0 = Math.floor((cz - rad - 3.0) / CELL_SZ);
    const gz1 = Math.floor((cz + rad + 3.0) / CELL_SZ);

    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const key = hashKey(gx, gz);

        // A) Solid circles: trees, parked cars, bollards, hydrants, planters
        const arr = staticGrid.get(key);
        if (arr) {
          for (let i = 0; i < arr.length; i += 4) {
            const ox = arr[i];
            const oz = arr[i + 1];
            const orad = arr[i + 2];
            const minD = rad + orad;
            const dx = cx - ox;
            const dz = cz - oz;
            const d2 = dx * dx + dz * dz;
            if (d2 < minD * minD) {
              const d = Math.sqrt(d2);
              const nx = d > 1e-4 ? dx / d : 1;
              const nz = d > 1e-4 ? dz / d : 0;
              const push = minD - d + 0.025;
              cx += nx * push;
              cz += nz * push;
              hit = true;
              if (!hitMatCode) hitMatCode = arr[i + 3];
            }
          }
        }

        // B) Solid fences, pagar, guardrails & landmark wall capsules
        const caps = capsuleGrid.get(key);
        if (caps) {
          for (let i = 0; i < caps.length; i += 6) {
            const ax = caps[i];
            const az = caps[i + 1];
            const bx = caps[i + 2];
            const bz = caps[i + 3];
            const orad = caps[i + 4];
            const minD = rad + orad;
            const d = distToSeg2D(cx, cz, ax, az, bx, bz, _segT);
            if (d < minD) {
              const px = ax + (bx - ax) * _segT[0];
              const pz = az + (bz - az) * _segT[0];
              const dx = cx - px;
              const dz = cz - pz;
              const nx = d > 1e-4 ? dx / d : 1;
              const nz = d > 1e-4 ? dz / d : 0;
              const push = minD - d + 0.025;
              cx += nx * push;
              cz += nz * push;
              hit = true;
              if (!hitMatCode) hitMatCode = caps[i + 5];
            }
          }
        }

        // C) Destructible utility & streetlight poles (solid on walk/slow bump; snap & topple on fast vehicle hit!)
        const poles = poleGrid.get(key);
        if (poles) {
          for (let i = 0; i < poles.length; i++) {
            const p = poles[i];
            if (p.broken) continue;
            const minD = rad + p.r;
            const dx = cx - p.x;
            const dz = cz - p.z;
            const d2 = dx * dx + dz * dz;
            if (d2 < minD * minD) {
              if (isVehicle && speedAbs >= POLE_BREAK_SPEED) {
                breakPole(p, vx, vz);
                poleBroken = true;
                hitMatCode = MAT_POLE;
              } else {
                const d = Math.sqrt(d2);
                const nx = d > 1e-4 ? dx / d : 1;
                const nz = d > 1e-4 ? dz / d : 0;
                const push = minD - d + 0.025;
                cx += nx * push;
                cz += nz * push;
                hit = true;
                if (!hitMatCode) hitMatCode = MAT_POLE;
              }
            }
          }
        }
      }
    }

    out.x = cx;
    out.z = cz;
    out.hit = hit;
    out.poleBroken = poleBroken;
    out.material = MAT_NAMES[hitMatCode] || 'wall';
    return out;
  }

  // Brake the actual live AI traffic vehicle in ctx.VEH nearest to (hx, hz) so it doesn't drive through us!
  function brakeNearbyAiVehicle(hx, hz) {
    const vehs = ctx.VEH;
    if (!Array.isArray(vehs)) return false;
    let braked = false;
    for (let i = 0; i < vehs.length; i++) {
      const v = vehs[i];
      if (!v || !v.e || !v.e.lanes) continue;
      if (Math.abs(v.e.midX - hx) > v.e.pl.L * 0.6 + 15 || Math.abs(v.e.midZ - hz) > v.e.pl.L * 0.6 + 15) continue;
      const lanePl = v.e.lanes[v.lane];
      if (!lanePl) continue;
      lanePl.atInto(v.s, _vehAt);
      const d2 = (_vehAt[0] - hx) ** 2 + (_vehAt[1] - hz) ** 2;
      if (d2 < 34) {
        if (typeof v.v === 'number') v.v = 0;
        if (typeof v.wait === 'number') v.wait = Math.max(v.wait, 2.2);
        braked = true;
      }
    }
    return braked;
  }

  // Solid collision against EVERY visible live AI traffic vehicle via cached ctx.VMESH InstancedMeshes (zero per-frame allocs!)
  function resolveAiTraffic(x, y, z, rad, isPlayerCar, out) {
    let cx = x;
    let cz = z;
    let hit = false;
    let hitX = x;
    let hitZ = z;

    const vmesh = ctx.VMESH;
    if (vmesh) {
      if (vmesh !== _vmeshCacheRef) {
        _vmeshCacheRef = vmesh;
        _vmeshList.length = 0;
        for (const key in vmesh) {
          const im = vmesh[key];
          if (!im) continue;
          const dims = vmeshDims(key);
          _vmeshList.push({ im, r: dims.r, halfLen: dims.halfLen, spheres: dims.spheres });
        }
      }
      for (let ki = 0; ki < _vmeshList.length; ki++) {
        const entry = _vmeshList[ki];
        const im = entry.im;
        if (!im.visible || !im.count || !im.instanceMatrix?.array) continue;
        const arr = im.instanceMatrix.array;
        const count = im.count;
        const broadR = rad + entry.halfLen + entry.r + 1.5;

        for (let i = 0; i < count; i++) {
          const base = i * 16;
          const vx = arr[base + 12];
          const vy = arr[base + 13];
          const vz = arr[base + 14];
          if (Math.abs(vx - cx) > broadR || Math.abs(vz - cz) > broadR) continue;
          if (Math.abs(vy - y) > 2.4) continue;

          let fx = arr[base];
          let fz = arr[base + 2];
          const fl = Math.hypot(fx, fz);
          if (fl > 1e-4) { fx /= fl; fz /= fl; } else { fx = 1; fz = 0; }

          const nSpheres = entry.spheres;
          const span = entry.halfLen - entry.r * 0.5;
          const minD = rad + entry.r;
          const minD2 = minD * minD;

          for (let s = 0; s < nSpheres; s++) {
            const frac = nSpheres === 1 ? 0 : (s / (nSpheres - 1)) * 2 - 1;
            const sx = vx + fx * span * frac;
            const sz = vz + fz * span * frac;
            const dx = cx - sx;
            const dz = cz - sz;
            const d2 = dx * dx + dz * dz;
            if (d2 < minD2) {
              const d = Math.sqrt(d2);
              const nx = d > 1e-4 ? dx / d : 1;
              const nz = d > 1e-4 ? dz / d : 0;
              const push = minD - d + 0.05;
              cx += nx * push;
              cz += nz * push;
              hit = true;
              hitX = vx;
              hitZ = vz;
            }
          }
        }
      }
    }

    if (hit && isPlayerCar) {
      brakeNearbyAiVehicle(hitX, hitZ);
    }

    out.x = cx;
    out.z = cz;
    out.hit = hit;
    out.material = 'vehicle';
    return out;
  }

  // Solid collision against live JakSim NPCs (ctx.PEDS) using exact string state constants
  function resolvePedestrians(x, y, z, rad, isPlayerCar, carSpeedAbs, out) {
    let cx = x;
    let cz = z;
    let hit = false;
    const peds = ctx.PEDS;
    if (Array.isArray(peds)) {
      const pedR = 0.44;
      const minD = rad + pedR;
      const minD2 = minD * minD;
      for (let i = 0; i < peds.length; i++) {
        const p = peds[i];
        if (!p || p.st === 'indoor' || p.st === 'in_vehicle') continue;
        const dx = cx - p.x;
        if (dx > minD || dx < -minD) continue;
        const dz = cz - p.z;
        if (dz > minD || dz < -minD) continue;
        if (Math.abs((p.y || 0.35) - y) > 1.8) continue;
        const d2 = dx * dx + dz * dz;
        if (d2 < minD2) {
          const d = Math.sqrt(d2);
          const nx = d > 1e-4 ? dx / d : 1;
          const nz = d > 1e-4 ? dz / d : 0;
          const overlap = minD - d + 0.04;
          if (isPlayerCar) {
            const px = p.x - nx * (overlap * 0.95);
            const pz = p.z - nz * (overlap * 0.95);
            if (!isBuildingBlocked(px, pz, 0.35)) {
              p.x = px;
              p.z = pz;
            }
            cx += nx * (overlap * 0.25);
            cz += nz * (overlap * 0.25);
            if (carSpeedAbs > 0.8) hit = true;
          } else {
            cx += nx * (overlap * 0.72);
            cz += nz * (overlap * 0.72);
            const px = p.x - nx * (overlap * 0.28);
            const pz = p.z - nz * (overlap * 0.28);
            if (!isBuildingBlocked(px, pz, 0.35)) {
              p.x = px;
              p.z = pz;
            }
            hit = true;
          }
        }
      }
    }
    out.x = cx;
    out.z = cz;
    out.hit = hit;
    out.material = 'wall';
    return out;
  }

  // Reactive horn cone: NPCs turn & step aside safely; blocked AI vehicles brake & trigger honk-back!
  function emitHornAlert(x, z, yaw, out = null) {
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    let pedCount = 0;
    let vehBlocked = false;

    const peds = ctx.PEDS;
    if (Array.isArray(peds)) {
      for (let i = 0; i < peds.length; i++) {
        const p = peds[i];
        if (!p || p.st === 'indoor' || p.st === 'in_vehicle') continue;
        const dx = p.x - x;
        const dz = p.z - z;
        const d2 = dx * dx + dz * dz;
        if (d2 > 324 || d2 < 0.25) continue; // 18m forward cone
        const d = Math.sqrt(d2);
        const dot = (dx * fx + dz * fz) / d;
        if (dot > 0.28) {
          const sideSign = (dx * fz - dz * fx) >= 0 ? 1 : -1;
          const stepDist = d < 7 ? 1.55 : 1.05;
          const sx = p.x + fz * sideSign * stepDist;
          const sz = p.z - fx * sideSign * stepDist;
          if (!isBuildingBlocked(sx, sz, 0.42)) {
            p.x = sx;
            p.z = sz;
          }
          // Turn pedestrian toward the honking vehicle briefly
          if (typeof p.yaw === 'number') p.yaw = Math.atan2(-dx, -dz);
          pedCount++;
        }
      }
    }

    // Check nearby AI vehicles ahead in cone: brake/yield & signal honk-back!
    const vehs = ctx.VEH;
    if (Array.isArray(vehs)) {
      for (let i = 0; i < vehs.length; i++) {
        const v = vehs[i];
        if (!v || !v.e || !v.e.lanes) continue;
        if (Math.abs(v.e.midX - x) > v.e.pl.L * 0.6 + 24 || Math.abs(v.e.midZ - z) > v.e.pl.L * 0.6 + 24) continue;
        const lanePl = v.e.lanes[v.lane];
        if (!lanePl) continue;
        lanePl.atInto(v.s, _vehAt);
        const dx = _vehAt[0] - x;
        const dz = _vehAt[1] - z;
        const d2 = dx * dx + dz * dz;
        if (d2 > 484 || d2 < 1.0) continue; // 22m
        const d = Math.sqrt(d2);
        const dot = (dx * fx + dz * fz) / d;
        if (dot > 0.35) {
          if (typeof v.v === 'number') v.v *= 0.45;
          if (typeof v.wait === 'number') v.wait = Math.max(v.wait, 1.4);
          vehBlocked = true;
        }
      }
    }

    if (out) {
      out.pedCount = pedCount;
      out.vehBlocked = vehBlocked;
      return out;
    }
    return { pedCount, vehBlocked };
  }

  // Smooth proactive NPC sidestep when player vehicle drives fast near pedestrians
  function warnApproachingPeds(x, z, yaw, speedAbs) {
    if (speedAbs < 8.5) return 0;
    const peds = ctx.PEDS;
    if (!Array.isArray(peds)) return 0;
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const reach = Math.min(14, 7.5 + speedAbs * 0.25);
    const reach2 = reach * reach;
    let dodged = 0;
    for (let i = 0; i < peds.length; i++) {
      const p = peds[i];
      if (!p || p.st === 'indoor' || p.st === 'in_vehicle') continue;
      const dx = p.x - x;
      if (dx > reach || dx < -reach) continue;
      const dz = p.z - z;
      if (dz > reach || dz < -reach) continue;
      const d2 = dx * dx + dz * dz;
      if (d2 > reach2 || d2 < 1.2) continue;
      const fwd = dx * fx + dz * fz;
      if (fwd <= 0.5) continue;
      const lat = dx * fz - dz * fx;
      if (Math.abs(lat) > 3.2) continue;
      const sideSign = lat >= 0 ? 1 : -1;
      const sx = p.x + fz * sideSign * 0.42;
      const sz = p.z - fx * sideSign * 0.42;
      if (!isBuildingBlocked(sx, sz, 0.40)) {
        p.x = sx;
        p.z = sz;
        dodged++;
      }
    }
    return dodged;
  }

  // Find nearest unbroken pole within searchR (optionally requiring clear line-of-sight & forward heading!)
  function findNearestPole(x, z, searchR = 120, requireClearPath = false, fwdX = 0, fwdZ = 0, minDot = -2) {
    syncStaticProps();
    let best = null;
    let bestD2 = searchR * searchR;
    const gx0 = Math.floor((x - searchR) / CELL_SZ);
    const gx1 = Math.floor((x + searchR) / CELL_SZ);
    const gz0 = Math.floor((z - searchR) / CELL_SZ);
    const gz1 = Math.floor((z + searchR) / CELL_SZ);
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const arr = poleGrid.get(hashKey(gx, gz));
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
          const p = arr[i];
          if (p.broken) continue;
          const dx = p.x - x;
          const dz = p.z - z;
          const d2 = dx * dx + dz * dz;
          if (d2 >= bestD2 || d2 < 64) continue; // at least 8m away so car builds breaking speed
          if (minDot > -1.5) {
            const d = Math.sqrt(d2);
            if (((dx * fwdX + dz * fwdZ) / d) < minDot) continue;
          }
          if (requireClearPath) {
            let blocked = false;
            for (let s = 1; s <= 6; s++) {
              const frac = s / 7;
              const mx = x + dx * frac;
              const mz = z + dz * frac;
              if (!isClearOfObstacles(mx, mz, 1.25)) {
                blocked = true;
                break;
              }
            }
            if (blocked) continue;
          }
          bestD2 = d2;
          best = p;
        }
      }
    }
    return best ? { x: best.x, z: best.z, type: best.type, dist: Math.sqrt(bestD2) } : null;
  }

  return {
    getSurfaceY,
    sampleVehicleGround,
    isOnWalkableTransit,
    isBuildingBlocked,
    isVehicleBuildingBlocked,
    isClearOfObstacles,
    resolveWallRaycast,
    resolveStaticProps,
    resolveAiTraffic,
    resolvePedestrians,
    stepDestructibles,
    emitHornAlert,
    warnApproachingPeds,
    findNearestPole,
    getDestroyedPoleCount: () => destroyedPoleCount,
  };
}
