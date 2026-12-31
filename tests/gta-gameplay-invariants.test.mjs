import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createGtaCollision } from '../src/gta/gta-collision.js';

function makeMockCtx() {
  // Build a real Three.js InstancedMesh with 1 avenue streetlight pole at (10, 0.2, 20)
  const poleGeo = new THREE.CylinderGeometry(0.1, 0.14, 7.5, 5);
  const poleMat = new THREE.MeshBasicMaterial();
  const lampChunk = new THREE.InstancedMesh(poleGeo, poleMat, 1);
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(10, 0.2, 20),
    new THREE.Quaternion(),
    new THREE.Vector3(1, 1, 1),
  );
  lampChunk.setMatrixAt(0, m);

  const knockedCalls = [];
  const sparksCalls = [];
  const brakedVeh = {
    v: 8.5,
    wait: 0,
    lane: 0,
    s: 5,
    e: {
      midX: 0,
      midZ: 12,
      pl: { L: 30 },
      lanes: [{ atInto: (_s, out) => { out[0] = 0; out[1] = 12; out[2] = 0; out[3] = 1; } }],
    },
  };
  const ped = { x: 0.4, y: 0.35, z: 8.0, yaw: 0, st: 'walk_surface' };

  const ctx = {
    SX0: -2000, SX1: 2000, SZ0: -2000, SZ1: 2000,
    getGroundY: () => 0.0,
    roadIntel: {
      queryGroundRoad: (x, z) => {
        // Road asphalt at x in [-5, 5], raised sidewalk at x in [5, 7], grass beyond
        if (Math.abs(x) <= 5) return { cls: 'primary', edgeClearance: 0.0 };
        if (Math.abs(x) <= 7.2) return { cls: 'primary', edgeClearance: 1.5 };
        return null;
      },
    },
    obstacleIndex: {
      inBld: (x, z, pad) => (x + pad > 40 && x - pad < 60 && z + pad > 40 && z - pad < 60),
    },
    TREES: [[20, 20]],
    LAMP_CHUNKS: [lampChunk],
    LAMP_CONES: [],
    WORLD_ANCHORS: {
      streetPoleSpots: new Float32Array([30, 20, 0.26]),
      _streetPoleVer: 1,
      _dynObsCaps: [-15, 0, -15, 10, 0.22, -0.2, 2.0, 1], // solid fence along x = -15
      halteDecks: [{ kind: 'obb', cx: 80, cz: 0, tx: 1, tz: 0, nx: 0, nz: 1, hl: 6, hw: 1.5, y: 1.15 }],
      walkSurfaces: [{ x0: -50, x1: -40, z0: -10, z1: 10, y: 1.4 }],
    },
    VEH: [brakedVeh],
    PEDS: [ped],
    disaster: {
      props: {
        knockPropAt: (x, z, vx, vz, r) => {
          knockedCalls.push({ x, z, vx, vz, r });
          return { knocked: true, count: 1, kind: 'pole', x, z };
        },
      },
      effects: {
        emitSparks: (...args) => sparksCalls.push(args),
      },
    },
  };
  return { ctx, lampChunk, knockedCalls, sparksCalls, brakedVeh, ped };
}

test('anti-mendem grounding: road, sidewalk, Halte deck, walkSurface & curb-straddle lift', () => {
  const { ctx } = makeMockCtx();
  const col = createGtaCollision(ctx);

  const roadY = col.getSurfaceY(0, 0, false, 0.5);
  const sideY = col.getSurfaceY(6.0, 0, false, 0.6);
  const plazaY = col.getSurfaceY(-45, 0, true, 0.6);
  const halteY = col.getSurfaceY(80, 0, true, 0.8);

  assert.ok(roadY > 0.50, `road surface should sit above asphalt (${roadY})`);
  assert.ok(sideY > roadY + 0.14, `sidewalk (${sideY}) should sit higher than road (${roadY})`);
  assert.ok(plazaY >= 1.4, `elevated walkSurface (${plazaY}) should prevent sinking`);
  assert.ok(halteY >= 1.18, `Halte deck (${halteY}) should be climbable for pedestrians`);

  // Straddling tall sidewalk curb edge onto grass: vehicle must never dip rear/front below curb lip
  const gnd = { y: 0, slopePitch: 0 };
  col.sampleVehicleGround(7.2, 0, Math.PI / 2, 2.3, 0.5, gnd);
  assert.ok(gnd.y >= sideY - 0.15, `straddling curb should prevent bumper sink (${gnd.y} vs ${sideY})`);
});

test('solid collision: buildings, Halte vehicle block, trees & fences return material tags', () => {
  const { ctx } = makeMockCtx();
  const col = createGtaCollision(ctx);

  assert.equal(col.isVehicleBuildingBlocked(50, 50, 0, 1.0, 2.2), true, 'building must block vehicle');
  assert.equal(col.isVehicleBuildingBlocked(80, 0, 0, 1.0, 2.2), true, 'Halte must block vehicle');

  const out = { x: 0, z: 0, hit: false, poleBroken: false, material: '' };
  col.resolveStaticProps(20.6, 20, 1.0, out, { isVehicle: true, speed: 12, vx: 0, vz: 12 });
  assert.equal(out.hit, true, 'tree trunk must block vehicle');
  assert.equal(out.material, 'tree', 'tree hit must report tree material');

  col.resolveStaticProps(-14.6, 5, 0.9, out, { isVehicle: true, speed: 10, vx: -10, vz: 0 });
  assert.equal(out.hit, true, 'fence capsule must block vehicle');
  assert.equal(out.material, 'fence', 'fence hit must report fence material');
});

test('destructible utility poles: solid when walking/slow, snap & topple + sparks when rammed at speed', () => {
  const { ctx, lampChunk, knockedCalls, sparksCalls } = makeMockCtx();
  const col = createGtaCollision(ctx);
  const out = { x: 0, z: 0, hit: false, poleBroken: false, material: '' };

  // 1) Walking into avenue lamp pole at (10, 20) -> SOLID
  col.resolveStaticProps(10.3, 20, 0.45, out, null);
  assert.equal(out.hit, true, 'walking into pole must be solid');
  assert.equal(out.poleBroken, false, 'walking must not break pole');
  assert.equal(col.getDestroyedPoleCount(), 0);

  // 2) Vehicle hitting avenue lamp pole at >= 3.0 m/s -> BREAKS + TOPPLES + SPARKS
  col.resolveStaticProps(10.3, 20, 1.0, out, { isVehicle: true, speed: 14, vx: 0, vz: 14 });
  assert.equal(out.poleBroken, true, 'fast vehicle hit must break avenue lamp pole');
  assert.equal(out.material, 'pole');
  assert.equal(col.getDestroyedPoleCount(), 1);
  assert.equal(sparksCalls.length, 1, 'breaking lamp pole should emit sparks');

  // Step physics fall until settled horizontally (~1.5s) and verify InstancedMesh tilted!
  const beforeMat = new THREE.Matrix4();
  lampChunk.getMatrixAt(0, beforeMat);
  for (let i = 0; i < 60; i++) col.stepDestructibles(1 / 30);
  const afterMat = new THREE.Matrix4();
  lampChunk.getMatrixAt(0, afterMat);
  // Up-axis Y component of column 1 (elements[5]) drops from ~1.0 (upright) to ~0.07 (lying flat!)
  assert.ok(afterMat.elements[5] < 0.20, `fallen pole up.y should be nearly horizontal (${afterMat.elements[5]})`);

  // 3) Vehicle hitting PLN utility pole at (30, 20) -> delegates to ctx.disaster.props.knockPropAt!
  col.resolveStaticProps(30.2, 20, 1.0, out, { isVehicle: true, speed: 12, vx: 12, vz: 0 });
  assert.equal(out.poleBroken, true, 'fast vehicle hit must break PLN utility pole');
  assert.equal(knockedCalls.length, 1, 'PLN pole must call disaster.props.knockPropAt');
  assert.equal(col.getDestroyedPoleCount(), 2);
});

test('reactive horn alert: NPCs sidestep & blocked AI vehicles brake/honk-back', () => {
  const { ctx, brakedVeh, ped } = makeMockCtx();
  const col = createGtaCollision(ctx);
  const prevPedX = ped.x;
  const hornOut = { pedCount: 0, vehBlocked: false };
  col.emitHornAlert(0, 0, 0, hornOut);

  assert.equal(hornOut.pedCount, 1, 'pedestrian in forward horn cone should react');
  assert.notEqual(ped.x, prevPedX, 'pedestrian should sidestep away from lane');
  assert.equal(hornOut.vehBlocked, true, 'AI vehicle in horn cone should register blocked');
  assert.ok(brakedVeh.v < 5.0 && brakedVeh.wait >= 1.4, 'AI vehicle should slow/wait on horn');
});
