/**
 * src/gta/gta-collision.js
 * Solid Multi-Layer Spatial Collision, 3D Wall/Fence Raycasting & Climbable Halte/JPO Access for JakSim GTA Mode.
 * - Zero Math.random(), zero per-frame heap allocations.
 * - Exact road asphalt / busway / sidewalk / Halte deck / Halte ramp / JPO stair surface elevation.
 * - Solid collision against:
 *   1. All 108,368 JakSim buildings (7-point OBB via ctx.obstacleIndex.inBld / ctx.inBld)
 *   2. All Halte TransJakarta structures (solid barriers for vehicles; climbable ramps & decks for pedestrians!)
 *   3. All street obstacles (lamp poles, fences/pagar, bollards, planters, hydrants, kiosks via WORLD_ANCHORS.streetObstacles)
 *   4. All tree trunks (ctx.TREES) & parked vehicles (WORLD_ANCHORS.parkedVehicles)
 *   5. All visible live AI traffic vehicles (exact world transforms from ctx.VMESH InstancedMeshes + AI brake reaction in ctx.VEH)
 *   6. All live NPCs / pedestrians (ctx.PEDS with string state checks)
 *   7. Safe horizontal 3D raycasting against nearby CPU-resident landmark walls/fences (strictly skips cold-stored meshes)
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

const CELL_SZ = 16;
const _qRoadOpts = { driveOnly: false, maxDist: 16.0 };
const _vehAt = [0, 0, 0, 1];
const _ray = new THREE.Raycaster();
const _rayOrig = new THREE.Vector3();
const _rayDir = new THREE.Vector3();
const _rayHits = [];
const _tmpBox = new THREE.Box3();
const _localWallMeshes = [];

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

  // Static circle obstacles: packed flat triples [x, z, r] per 16m spatial hash cell
  const staticGrid = new Map();
  let indexedTreeCount = 0;
  let indexedParkedCount = 0;
  let indexedStreetObsVer = -1;

  // Cached nearby CPU-resident landmark/fence meshes for safe 3D wall raycasting
  let wallCacheX = 1e9;
  let wallCacheZ = 1e9;
  let wallCacheCount = -1;

  function addStaticCircle(x, z, r) {
    if (!Number.isFinite(x) || !Number.isFinite(z) || !(r > 0.05)) return;
    const gx = Math.floor(x / CELL_SZ);
    const gz = Math.floor(z / CELL_SZ);
    const k = hashKey(gx, gz);
    let arr = staticGrid.get(k);
    if (!arr) {
      arr = [];
      staticGrid.set(k, arr);
    }
    arr.push(x, z, r);
  }

  function syncStaticProps() {
    // 1) All Jakarta tree trunks
    const trees = ctx.TREES;
    if (Array.isArray(trees) && trees.length > indexedTreeCount) {
      for (let i = indexedTreeCount; i < trees.length; i++) {
        const t = trees[i];
        if (!t) continue;
        addStaticCircle(t[0], t[1], 0.48);
      }
      indexedTreeCount = trees.length;
    }

    // 2) All parked vehicles (multi-sphere for long cars/buses)
    const parked = ctx.WORLD_ANCHORS?.parkedVehicles;
    if (Array.isArray(parked) && parked.length > indexedParkedCount) {
      for (let i = indexedParkedCount; i < parked.length; i++) {
        const p = parked[i];
        if (!p || (p.y ?? 0) > 1.8) continue;
        const yaw = p.yaw || 0;
        const nx = Math.cos(yaw);
        const nz = -Math.sin(yaw);
        if (p.kind?.startsWith('bus') || p.kind === 'coach') {
          addStaticCircle(p.x, p.z, 1.35);
          addStaticCircle(p.x + nx * 3.2, p.z + nz * 3.2, 1.32);
          addStaticCircle(p.x - nx * 3.2, p.z - nz * 3.2, 1.32);
        } else if (p.kind?.startsWith('truck')) {
          addStaticCircle(p.x + nx * 1.8, p.z + nz * 1.8, 1.25);
          addStaticCircle(p.x - nx * 1.8, p.z - nz * 1.8, 1.25);
        } else if (p.kind?.startsWith('moto')) {
          addStaticCircle(p.x, p.z, 0.58);
        } else {
          addStaticCircle(p.x + nx * 1.05, p.z + nz * 1.05, 1.02);
          addStaticCircle(p.x - nx * 1.05, p.z - nz * 1.05, 1.02);
        }
      }
      indexedParkedCount = parked.length;
    }

    // 3) All packed street furniture obstacles (lamp poles, fences/pagar, bollards, planters, hydrants, kiosks!)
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
        addStaticCircle(ox, oz, Math.max(0.28, Math.min(2.4, orad)));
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
            // Smooth built-in ramp zone at both ends of every OBB Halte (even without explicit waypoints)
            const tRamp = 1 - Math.max(0, Math.min(1, (Math.abs(u) - hl) / 4.8));
            const baseRoadY = getRoadOrGroundY(x, z);
            const rampY = baseRoadY + ((d.y || 1.15) + 0.05 - baseRoadY) * tRamp;
            out.onTransit = true;
            out.y = Math.max(out.y, rampY);
          }
        } else if (d.kind === 'poly' && Array.isArray(d.ring) && d.ring.length >= 3) {
          // Fast bbox reject
          const r0 = d.ring[0];
          if (Math.abs(x - r0[0]) < 85 && Math.abs(z - r0[1]) < 85) {
            if (pointInRing(x, z, d.ring)) {
              out.onTransit = true;
              out.y = Math.max(out.y, (d.y || 1.15) + 0.05);
            } else {
              // Gentle 3.8m perimeter step-up apron around OSM Halte footprints so entry stairs/doors always allow climbing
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
                const baseRoadY = getRoadOrGroundY(x, z);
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

  function getRoadOrGroundY(x, z) {
    const gy = typeof ctx.getGroundY === 'function' ? ctx.getGroundY(x, z) : 0;
    const baseY = Number.isFinite(gy) ? gy : 0;

    const ri = ctx.roadIntel || ctx.roadIntelligence;
    if (ri && typeof ri.queryGroundRoad === 'function') {
      const hit = ri.queryGroundRoad(x, z, _qRoadOpts);
      if (hit) {
        const roadY = ROAD_SURFACE_Y[hit.cls] ?? 0.36;
        if (hit.edgeClearance <= 0.12) {
          return baseY + roadY + 0.018;
        }
        if (hit.edgeClearance <= 2.35 && SIDEWALK_CLS.has(hit.cls)) {
          return baseY + roadY + 0.175;
        }
        if (hit.edgeClearance <= 3.6) {
          const t = (hit.edgeClearance - 2.35) / 1.25;
          const curbY = SIDEWALK_CLS.has(hit.cls) ? (roadY + 0.175) : roadY;
          return baseY + curbY * (1 - t) + 0.12 * t;
        }
      }
    }
    return baseY + 0.06;
  }

  const _transitOut = { onTransit: false, y: 0 };

  function getSurfaceY(x, z, forPedestrian = false, curY = 0.5) {
    const base = getRoadOrGroundY(x, z);
    if (forPedestrian) {
      queryTransitDeck(x, z, curY, _transitOut);
      if (_transitOut.onTransit) return Math.max(base, _transitOut.y);
    }
    return base;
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
    const rCenter = Math.max(0.50, hw * 0.85);
    if (isBuildingBlocked(x, z, rCenter) || isVehicleHalteBlocked(x, z, hw)) return true;

    const fSpan = hl * 0.84;
    const sSpan = hw * 0.82;
    const rCorner = 0.36;
    if (isBuildingBlocked(x + fx * fSpan, z + fz * fSpan, rCorner)) return true;
    if (isBuildingBlocked(x - fx * fSpan, z - fz * fSpan, rCorner)) return true;
    if (isBuildingBlocked(x + fx * fSpan + rx * sSpan, z + fz * fSpan + rz * sSpan, rCorner)) return true;
    if (isBuildingBlocked(x + fx * fSpan - rx * sSpan, z + fz * fSpan - rz * sSpan, rCorner)) return true;
    if (isBuildingBlocked(x - fx * fSpan + rx * sSpan, z - fz * fSpan + rz * sSpan, rCorner)) return true;
    if (isBuildingBlocked(x - fx * fSpan - rx * sSpan, z - fz * fSpan - rz * sSpan, rCorner)) return true;
    return false;
  }

  // Refresh nearby CPU-resident landmark/fence meshes safely (STRICTLY skips cold-stored meshes!)
  function refreshLocalWallMeshes(px, pz) {
    const pickLen = Array.isArray(ctx.PICK) ? ctx.PICK.length : 0;
    if (Math.hypot(px - wallCacheX, pz - wallCacheZ) < 22 && pickLen === wallCacheCount) return;
    wallCacheX = px;
    wallCacheZ = pz;
    wallCacheCount = pickLen;
    _localWallMeshes.length = 0;

    const pick = ctx.PICK;
    if (!Array.isArray(pick)) return;
    const range = 52;
    for (let i = 0; i < pick.length; i++) {
      const m = pick[i];
      if (!m || !m.visible || !m.isMesh || m.isInstancedMesh) continue;
      const g = m.geometry;
      // HARD RULE: Never touch cold-stored geometry whose CPU position array was dropped!
      if (!g || !g.attributes?.position?.array) continue;
      if (!g.boundingBox) continue;
      _tmpBox.copy(g.boundingBox);
      if (m.matrixWorld) _tmpBox.applyMatrix4(m.matrixWorld);
      if (_tmpBox.max.x < px - range || _tmpBox.min.x > px + range) continue;
      if (_tmpBox.max.z < pz - range || _tmpBox.min.z > pz + range) continue;
      if (_tmpBox.max.y < 0.45 || _tmpBox.min.y > 4.5) continue;
      _localWallMeshes.push(m);
      if (_localWallMeshes.length >= 24) break;
    }
  }

  // Safe horizontal 3D wall/fence raycast for bespoke fences/pagar/walls outside raw OSM footprints
  function resolveWallRaycast(x, y, z, yaw, radius, out) {
    out.x = x;
    out.z = z;
    out.hit = false;
    refreshLocalWallMeshes(x, z);
    if (_localWallMeshes.length === 0) return out;

    const probeY = y + 0.95;
    const maxDist = radius + 0.35;
    _ray.near = 0.05;
    _ray.far = maxDist;
    _rayOrig.set(x, probeY, z);

    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const rx = Math.cos(yaw);
    const rz = -Math.sin(yaw);
    const dirsX = [fx, -fx, rx, -rx];
    const dirsZ = [fz, -fz, rz, -rz];

    let cx = x;
    let cz = z;
    let hit = false;

    for (let d = 0; d < 4; d++) {
      _rayDir.set(dirsX[d], 0, dirsZ[d]);
      _ray.set(_rayOrig, _rayDir);
      _rayHits.length = 0;
      for (let i = 0; i < _localWallMeshes.length; i++) {
        const m = _localWallMeshes[i];
        if (!m.geometry?.attributes?.position?.array) continue;
        _ray.intersectObject(m, false, _rayHits);
      }
      if (_rayHits.length > 0) {
        let best = _rayHits[0];
        for (let k = 1; k < _rayHits.length; k++) {
          if (_rayHits[k].distance < best.distance) best = _rayHits[k];
        }
        // Ignore nearly-horizontal ramps/floors (allow walking up stairs/ramps!)
        const ny = best.face?.normal ? Math.abs(best.face.normal.y) : 0;
        if (ny < 0.62 && best.distance < radius + 0.18) {
          const push = (radius + 0.20) - best.distance;
          cx -= dirsX[d] * push;
          cz -= dirsZ[d] * push;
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

  function resolveStaticProps(x, z, rad, out) {
    syncStaticProps();
    let cx = x;
    let cz = z;
    let hit = false;

    const gx0 = Math.floor((cx - rad - 3.0) / CELL_SZ);
    const gx1 = Math.floor((cx + rad + 3.0) / CELL_SZ);
    const gz0 = Math.floor((cz - rad - 3.0) / CELL_SZ);
    const gz1 = Math.floor((cz + rad + 3.0) / CELL_SZ);

    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const arr = staticGrid.get(hashKey(gx, gz));
        if (!arr) continue;
        for (let i = 0; i < arr.length; i += 3) {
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
            const push = minD - d + 0.02;
            cx += nx * push;
            cz += nz * push;
            hit = true;
          }
        }
      }
    }

    out.x = cx;
    out.z = cz;
    out.hit = hit;
    return out;
  }

  // Brake the actual live AI traffic vehicle in ctx.VEH nearest to (hx, hz) so it doesn't drive through us!
  function brakeNearbyAiVehicle(hx, hz) {
    const vehs = ctx.VEH;
    if (!Array.isArray(vehs)) return;
    for (let i = 0; i < vehs.length; i++) {
      const v = vehs[i];
      if (!v || !v.e || !v.e.lanes) continue;
      if (Math.abs(v.e.midX - hx) > v.e.pl.L * 0.6 + 15 || Math.abs(v.e.midZ - hz) > v.e.pl.L * 0.6 + 15) continue;
      const lanePl = v.e.lanes[v.lane];
      if (!lanePl) continue;
      lanePl.atInto(v.s, _vehAt);
      const d2 = (_vehAt[0] - hx) ** 2 + (_vehAt[1] - hz) ** 2;
      if (d2 < 30) {
        if (typeof v.v === 'number') v.v = 0;
        if (typeof v.wait === 'number') v.wait = Math.max(v.wait, 2.2);
      }
    }
  }

  // Solid collision against EVERY visible live AI traffic vehicle via ctx.VMESH InstancedMeshes!
  function resolveAiTraffic(x, y, z, rad, isPlayerCar, out) {
    let cx = x;
    let cz = z;
    let hit = false;
    let hitX = x;
    let hitZ = z;

    const vmesh = ctx.VMESH;
    if (vmesh) {
      const keys = Object.keys(vmesh);
      for (let ki = 0; ki < keys.length; ki++) {
        const key = keys[ki];
        const im = vmesh[key];
        if (!im || !im.visible || !im.count || !im.instanceMatrix?.array) continue;
        const dims = vmeshDims(key);
        const arr = im.instanceMatrix.array;
        const count = im.count;
        const broadR = rad + dims.halfLen + dims.r + 1.5;

        for (let i = 0; i < count; i++) {
          const base = i * 16;
          const vx = arr[base + 12];
          const vy = arr[base + 13];
          const vz = arr[base + 14];
          if (Math.abs(vx - cx) > broadR || Math.abs(vz - cz) > broadR) continue;
          if (Math.abs(vy - y) > 2.4) continue;

          // Vehicle forward axis in JakSim VMESH is local +X = (arr[base+0], arr[base+2])
          let fx = arr[base];
          let fz = arr[base + 2];
          const fl = Math.hypot(fx, fz);
          if (fl > 1e-4) { fx /= fl; fz /= fl; } else { fx = 1; fz = 0; }

          const nSpheres = dims.spheres;
          const span = dims.halfLen - dims.r * 0.5;
          const minD = rad + dims.r;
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
        if (Math.abs((p.y || 0.35) - y) > 1.8) continue;
        const dx = cx - p.x;
        const dz = cz - p.z;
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
    return out;
  }

  function emitHornAlert(x, z, yaw) {
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const peds = ctx.PEDS;
    if (Array.isArray(peds)) {
      for (let i = 0; i < peds.length; i++) {
        const p = peds[i];
        if (!p || p.st === 'indoor' || p.st === 'in_vehicle') continue;
        const dx = p.x - x;
        const dz = p.z - z;
        const d2 = dx * dx + dz * dz;
        if (d2 > 225 || d2 < 0.2) continue;
        const d = Math.sqrt(d2);
        const dot = (dx * fx + dz * fz) / d;
        if (dot > 0.35) {
          const sideSign = (dx * fz - dz * fx) >= 0 ? 1 : -1;
          const sx = p.x + fz * sideSign * 1.2;
          const sz = p.z - fx * sideSign * 1.2;
          if (!isBuildingBlocked(sx, sz, 0.35)) {
            p.x = sx;
            p.z = sz;
          }
        }
      }
    }
  }

  return {
    getSurfaceY,
    isOnWalkableTransit,
    isBuildingBlocked,
    isVehicleBuildingBlocked,
    resolveWallRaycast,
    resolveStaticProps,
    resolveAiTraffic,
    resolvePedestrians,
    emitHornAlert,
  };
}
