// Builders for vehicles and obstacles. Each returns a definition that can be
// added to the World, plus render data (faces) and metadata.

import { buildVoxelBody } from './voxel.js';
import { MATERIALS, scaled } from './materials.js';

const NODE_R = 0.04; // collision skin radius of ordinary nodes

function finalize(world, vb, opts) {
  const n = vb.positions.length / 3;
  const radius = opts.radius || new Array(n).fill(NODE_R);
  // never spawn a free body overlapping the ground: the instant push-out
  // would compress stiff beams and release that energy as a launch.
  if (!vb.pinned || !vb.pinned.some(Boolean)) {
    let lift = 0;
    for (let i = 0; i < n; i++) lift = Math.max(lift, radius[i] + 0.002 - vb.positions[i * 3 + 1]);
    if (lift > 0) for (let i = 0; i < n; i++) vb.positions[i * 3 + 1] += lift;
  }
  const body = world.addBody({
    positions: vb.positions,
    masses: vb.masses,
    pinned: vb.pinned,
    radius,
    friction: opts.friction ?? 0.6,
    beams: vb.beams,
    tris: vb.tris,
    depth: opts.depth,
    velocity: opts.velocity,
    kind: opts.kind,
    meta: opts.meta,
  });
  body.render = { faces: vb.faces, beamFaces: vb.beamFaces, extraNodes: opts.extraNodes || 0 };
  return body;
}

// ------------------------------------------------------------------ vehicles
export const VEHICLE_PRESETS = {
  轿车: { length: 4.5, width: 1.8, height: 1.45, clearance: 0.3, lowerLayers: 2, cabinLayers: 1, cabinStart: 0.28, cabinEnd: 0.7, mass: 1400, strength: 1, color: '#c0392b', wheelRadius: 0.33, power: 260, drive: 'AWD', grip: 1.3, slope: true },
  SUV: { length: 4.7, width: 1.95, height: 1.8, clearance: 0.42, lowerLayers: 2, cabinLayers: 1, cabinStart: 0.2, cabinEnd: 0.72, mass: 2100, strength: 1.3, color: '#2c3e50', wheelRadius: 0.4, power: 340, drive: 'AWD', grip: 1.3, slope: true },
  跑车: { length: 4.4, width: 1.95, height: 1.15, clearance: 0.2, lowerLayers: 2, cabinLayers: 1, cabinStart: 0.32, cabinEnd: 0.66, mass: 1300, strength: 1.1, color: '#f1c40f', wheelRadius: 0.34, power: 650, drive: 'AWD', grip: 1.6, slope: true },
  微型车: { length: 3.3, width: 1.5, height: 1.55, clearance: 0.25, lowerLayers: 2, cabinLayers: 1, cabinStart: 0.18, cabinEnd: 0.8, mass: 850, strength: 0.8, color: '#27ae60', wheelRadius: 0.28, power: 140, drive: 'AWD', grip: 1.3, slope: true },
  巴士: { length: 10.5, width: 2.5, height: 3.1, clearance: 0.4, lowerLayers: 2, cabinLayers: 2, cabinStart: 0.0, cabinEnd: 1.0, mass: 12000, strength: 2.0, color: '#e67e22', wheelRadius: 0.5, power: 650, drive: 'RWD', grip: 1.2, slope: false },
  卡车: { length: 7.5, width: 2.4, height: 3.0, clearance: 0.45, lowerLayers: 3, cabinLayers: 2, cabinStart: 0.72, cabinEnd: 1.0, mass: 8000, strength: 2.0, color: '#2980b9', wheelRadius: 0.5, power: 550, drive: 'AWD', grip: 1.1, slope: false },
};

/**
 * params: see VEHICLE_PRESETS. place: {position:[x,y,z], yaw, velocity:[..]}
 */
export function buildVehicle(world, params, place) {
  const P = params;
  const nx = Math.max(5, Math.round(P.length / 0.45));
  const nz = Math.max(3, Math.round(P.width / 0.45));
  const ny = P.lowerLayers + P.cabinLayers;
  const sx = P.length / nx, sz = P.width / nz, sy = (P.height - P.clearance) / ny;
  const iFront = Math.min(nx - 1, Math.max(1, Math.round(nx * 0.82)));
  const iRear = Math.max(1, Math.round(nx * 0.18));
  const cs = Math.floor(P.cabinStart * nx), ce = Math.ceil(P.cabinEnd * nx);
  const s = P.strength;
  const mFrame = scaled(MATERIALS.frame, s), mBody = scaled(MATERIALS.body, s);

  const voxels = [];
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) for (let k = 0; k < nz; k++) {
    if (j >= P.lowerLayers && (i < cs || i >= ce)) continue;
    // wheel wells: outer column, bottom layer, around each axle
    const outer = k === 0 || k === nz - 1;
    if (j === 0 && outer && (i === iFront || i === iFront - 1 || i === iRear || i === iRear - 1)) continue;
    voxels.push({ i, j, k, mat: j === 0 ? mFrame : mBody, cabin: j >= P.lowerLayers });
  }
  const glass = '#5d8aa8', light = '#fff6cc', tail = '#e03030';
  const vb = buildVoxelBody({
    size: [sx, sy, sz],
    voxels,
    offset: [-P.length / 2, P.clearance, -P.width / 2],
    position: place.position,
    yaw: place.yaw || 0,
    mass: P.mass - 4 * 25,
    faceColor: (v, di) => {
      if (v.j === ny - 1 && v.cabin && di !== 2 && di !== 3 && ny > 1) return glass;
      if (v.j === P.lowerLayers - 1 && (v.k === 0 || v.k === nz - 1)) {
        if (di === 0 && v.i === nx - 1) return light;
        if (di === 1 && v.i === 0) return tail;
      }
      if (di === 3) return '#222';
      return P.color;
    },
    shape: (p, [i, j]) => {
      if (P.slope && j === ny && i === ce && ce < nx) p[0] -= 0.55 * sx;
      if (P.slope && j === ny && i === cs && cs > 0) p[0] += 0.35 * sx;
      if (P.slope && j === P.lowerLayers && i === nx && ce < nx) p[1] -= 0.25 * sy;
    },
  });

  // --- wheels: extra nodes appended after the voxel nodes
  const cyaw = Math.cos(place.yaw || 0), syaw = Math.sin(place.yaw || 0);
  const toWorld = (lx, ly, lz) => [
    place.position[0] + lx * cyaw + lz * syaw,
    place.position[1] + ly,
    place.position[2] - lx * syaw + lz * cyaw,
  ];
  const nBodyNodes = vb.positions.length / 3;
  const radius = new Array(nBodyNodes).fill(NODE_R);
  const wheelDefs = [];
  const susp = MATERIALS.suspension;
  const suspMat = { ...susp, E: susp.E * (P.mass / 1400) };
  const axles = [
    { i: iFront, front: true },
    { i: iRear, front: false },
  ];
  for (const ax of axles) {
    for (const side of [-1, 1]) {
      const lx = -P.length / 2 + ax.i * sx;
      const lz = side * (P.width / 2 - sz * 0.5);
      const ly = P.wheelRadius;
      const wpos = toWorld(lx, ly, lz);
      const idx = nBodyNodes + wheelDefs.length;
      // nearest body nodes for the suspension
      const cand = [];
      vb.local.forEach((p, n) => {
        const [, j] = vb.nodeIJK[n];
        if (j > P.lowerLayers) return;
        const d = Math.hypot(p[0] - lx, p[1] - ly, p[2] - lz);
        if (d < Math.max(sx, sz) * 1.6 && d > 0.05) cand.push([d, n]);
      });
      cand.sort((a, b) => a[0] - b[0]);
      for (const [, n] of cand.slice(0, 14)) vb.beams.push({ a: idx, b: n, mat: suspMat });
      vb.positions.push(...wpos);
      vb.masses.push(25);
      radius.push(P.wheelRadius);
      wheelDefs.push({
        idx,
        front: ax.front,
        side,
        driven: P.drive === 'AWD' || (P.drive === 'FWD') === ax.front,
      });
    }
  }
  if (vb.pinned) vb.pinned.push(false, false, false, false);

  const body = finalize(world, vb, {
    radius,
    friction: 0.6,
    depth: Math.min(sx, sy, sz) * 0.5,
    velocity: place.velocity,
    kind: 'vehicle',
    meta: { params: { ...P } },
    extraNodes: 4,
  });

  // body-relative node indices (absolute ones change when other bodies are removed)
  const ref = (i, j, k) => vb.getNodeIndex(i, j, k);
  const iRf = Math.round(nx * 0.62), iRr = Math.round(nx * 0.38);
  body.meta.refs = {
    fl: ref(iRf, 1, 0), fr: ref(iRf, 1, nz), rl: ref(iRr, 1, 0), rr: ref(iRr, 1, nz),
  };
  body.meta.wheels = wheelDefs.map((wd) => ({
    ...wd,
    phys: world.addWheel(body.n0 + wd.idx, { grip: P.grip }), // phys.node is kept up to date by World
    spin: 0,
    steer: 0,
  }));
  body.meta.sizes = { sx, sy, sz };
  return body;
}

// ----------------------------------------------------------------- obstacles
function boxVoxels(nx, ny, nz, mat, color, filter) {
  const v = [];
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) for (let k = 0; k < nz; k++) {
    if (filter && !filter(i, j, k)) continue;
    v.push({ i, j, k, mat, color });
  }
  return v;
}

const pinBase = (p) => p[1] < 1e-3;

export function buildConcreteWall(world, place, o = {}) {
  const w = o.width ?? 6, h = o.height ?? 2.4, t = o.thickness ?? 0.5;
  const s = 0.5;
  const nx = Math.max(1, Math.round(w / s)), ny = Math.max(1, Math.round(h / s)), nz = Math.max(1, Math.round(t / s));
  const vb = buildVoxelBody({
    size: [w / nx, h / ny, t / nz],
    voxels: boxVoxels(nx, ny, nz, scaled(MATERIALS.concrete, o.strength ?? 1), o.color || '#9a9a96'),
    offset: [-w / 2, 0, -t / 2],
    position: place.position, yaw: place.yaw,
    mass: w * h * t * 2400,
    pin: pinBase,
    faceColor: (v, di) => (di === 2 ? '#b5b5b0' : (v.i + v.j) % 2 ? '#9a9a96' : '#a3a39e'),
  });
  return finalize(world, vb, { friction: 0.8, depth: Math.min(t / nz, 0.25) * 0.5, kind: 'wall' });
}

export function buildPillar(world, place, o = {}) {
  const w = o.width ?? 0.6, h = o.height ?? 3;
  // voxels stay ~0.3–0.4 m whatever the size, so stiffness and mass per beam stay sane
  const n = Math.max(2, Math.round(w / 0.3)), ny = Math.max(1, Math.round(h / 0.4));
  const vb = buildVoxelBody({
    size: [w / n, h / ny, w / n],
    voxels: boxVoxels(n, ny, n, scaled(MATERIALS.concrete, (o.strength ?? 1) * 1.5), '#8e8e8a'),
    offset: [-w / 2, 0, -w / 2],
    position: place.position, yaw: place.yaw,
    mass: w * w * h * 2400,
    pin: pinBase,
    faceColor: (v) => (v.j % 2 ? '#8e8e8a' : '#a0a09b'),
  });
  return finalize(world, vb, { friction: 0.8, depth: w / n * 0.5, kind: 'pillar' });
}

export function buildPole(world, place, o = {}) {
  const h = o.height ?? 5, w = 0.18;
  const ny = Math.round(h / 0.5);
  const mat = o.wood ? MATERIALS.woodPole : MATERIALS.steelPole;
  const vb = buildVoxelBody({
    size: [w, h / ny, w],
    voxels: boxVoxels(1, ny, 1, scaled(mat, o.strength ?? 1), o.wood ? '#7a5230' : '#6c7a89'),
    offset: [-w / 2, 0, -w / 2],
    position: place.position, yaw: place.yaw,
    mass: o.wood ? 150 : 250,
    pin: pinBase,
    faceColor: (v) => (o.wood ? '#7a5230' : v.j === ny - 1 ? '#f5e663' : '#6c7a89'),
  });
  return finalize(world, vb, { friction: 0.7, depth: w * 0.5, kind: 'pole' });
}

export function buildCrate(world, place, o = {}) {
  const s = o.size ?? 0.8;
  const vb = buildVoxelBody({
    size: [s / 2, s / 2, s / 2],
    voxels: boxVoxels(2, 2, 2, scaled(MATERIALS.wood, o.strength ?? 1), '#b07a43'),
    offset: [-s / 2, 0, -s / 2],
    position: place.position, yaw: place.yaw,
    mass: o.mass ?? 40,
    faceColor: (v, di) => ((v.i + v.j + v.k + di) % 2 ? '#b07a43' : '#c18a52'),
  });
  return finalize(world, vb, { friction: 0.6, depth: s * 0.25, kind: 'crate', velocity: place.velocity });
}

export function buildCrateStack(world, place, o = {}) {
  const s = o.size ?? 0.8, gap = NODE_R + 0.005; // contact distance is one node radius
  const rows = o.rows ?? 3;
  const bodies = [];
  const c = Math.cos(place.yaw || 0), sn = Math.sin(place.yaw || 0);
  for (let r = 0; r < rows; r++) {
    const count = rows - r;
    for (let i = 0; i < count; i++) {
      const lx = (i - (count - 1) / 2) * (s + gap);
      const y = place.position[1] + NODE_R + 0.003 + r * (s + gap);
      bodies.push(buildCrate(world, {
        position: [place.position[0] + lx * c, y, place.position[2] - lx * sn],
        yaw: place.yaw,
      }, o));
    }
  }
  return bodies;
}

export function buildBrickWall(world, place, o = {}) {
  const bl = 0.6, bh = 0.3, bt = 0.3, gap = NODE_R + 0.005;
  const cols = o.cols ?? 9, rows = o.rows ?? 7;
  const c = Math.cos(place.yaw || 0), sn = Math.sin(place.yaw || 0);
  const mat = scaled(MATERIALS.brick, o.strength ?? 1);
  const bodies = [];
  const total = cols * (bl + gap);
  for (let r = 0; r < rows; r++) {
    // running bond: odd rows start and end with half bricks so the wall ends are flush
    const lens = r % 2 ? [0.5, ...new Array(cols - 1).fill(1), 0.5] : new Array(cols).fill(1);
    let cursor = -total / 2;
    for (let i = 0; i < lens.length; i++) {
      const len = bl * lens[i] + (lens[i] < 1 ? -gap / 2 : 0);
      const lx = cursor + len / 2;
      cursor += len + gap;
      const nv = lens[i] < 1 ? 1 : 2;
      const color = (r * 7 + i * 3) % 5 === 0 ? '#9c4a32' : (r + i) % 2 ? '#b5583b' : '#a8502f';
      const vox = [{ i: 0, j: 0, k: 0, mat, color }];
      if (nv === 2) vox.push({ i: 1, j: 0, k: 0, mat, color });
      const vb = buildVoxelBody({
        size: [len / nv, bh, bt],
        voxels: vox,
        offset: [-len / 2, 0, -bt / 2],
        position: [place.position[0] + lx * c, place.position[1] + NODE_R + 0.003 + r * (bh + gap), place.position[2] - lx * sn],
        yaw: place.yaw,
        mass: len * bh * bt * 1900,
      });
      bodies.push(finalize(world, vb, { friction: 0.75, depth: bh * 0.5, kind: 'brick' }));
    }
  }
  return bodies;
}

export function buildBarrier(world, place, o = {}) {
  // Jersey barrier: 3 m long, tapered profile
  const L = o.length ?? 3;
  const vb = buildVoxelBody({
    size: [L / 6, 0.4, 0.3],
    voxels: boxVoxels(6, 2, 2, scaled(MATERIALS.concrete, (o.strength ?? 1) * 2), '#d9d4c7'),
    offset: [-L / 2, 0, -0.3],
    position: place.position, yaw: place.yaw,
    mass: 1800,
    shape: (p, [, j]) => { if (j === 2) p[2] *= 0.45; },
    faceColor: (v, di) => (di === 2 ? '#e8e3d6' : v.j === 1 && (v.i % 2) ? '#c9302c' : '#d9d4c7'),
  });
  return finalize(world, vb, { friction: 0.8, depth: 0.15, kind: 'barrier' });
}

export function buildBuilding(world, place, o = {}) {
  const s = 0.6;
  const nx = o.nx ?? 8, ny = o.ny ?? 6, nz = o.nz ?? 7;
  const mat = scaled(MATERIALS.rc, o.strength ?? 1);
  const voxels = boxVoxels(nx, ny, nz, mat, '#d8cbb0', (i, j, k) => {
    const shell = i === 0 || i === nx - 1 || k === 0 || k === nz - 1 || j === ny - 1;
    if (!shell) return false;
    // door & windows
    if (k === 0 && j <= 1 && (i === 3 || i === 4)) return false;
    return true;
  });
  const vb = buildVoxelBody({
    size: [s, s, s],
    voxels,
    offset: [-nx * s / 2, 0, -nz * s / 2],
    position: place.position, yaw: place.yaw,
    mass: voxels.length * s * s * s * 2000,
    pin: pinBase,
    faceColor: (v, di) => {
      if (di === 2) return '#8d6e63';
      if (v.j >= 2 && v.j < ny - 1 && (v.i % 3 === 1 || v.k % 3 === 1) && v.j % 2 === 0) return '#6fa0c8';
      return (v.j % 2) ? '#d8cbb0' : '#cfc1a4';
    },
  });
  return finalize(world, vb, { friction: 0.8, depth: s * 0.5, kind: 'building' });
}

export function buildDummy(world, place, o = {}) {
  // 1.8 m / 75 kg crash-test dummy; soft voxels act as joints (knee, hip,
  // shoulder, elbow, neck) that bend and stay bent on impact
  const s = 0.2, sx = 0.16, sy = 0.18;
  const mD = scaled(MATERIALS.dummy, o.strength ?? 1);
  const mJ = scaled(MATERIALS.dummyJoint, o.strength ?? 1);
  const Y = '#f2c230', K = '#2b2b2b', O = '#e8e2d0';
  const v = [];
  const add = (i, j, k, joint, color) => v.push({ i, j, k, mat: joint ? mJ : mD, color: color || (joint ? K : Y) });
  for (const li of [0, 2]) {
    add(li, 0, -1, false, K); // toes
    for (let j = 0; j <= 3; j++) for (let k = 0; k <= 1; k++) add(li, j, k, j === 1 || j === 3, j === 0 ? K : undefined);
  }
  for (let i = 0; i <= 2; i++) for (let k = 0; k <= 1; k++) add(i, 4, k, false, O); // pelvis
  for (let i = 0; i <= 2; i++) for (let j = 5; j <= 6; j++) for (let k = 0; k <= 1; k++) add(i, j, k, false);
  add(-1, 6, 0, true); add(3, 6, 0, true); // shoulders
  for (const ai of [-2, 4]) for (let j = 3; j <= 6; j++) add(ai, j, 0, j === 4, j === 3 ? K : undefined);
  add(1, 7, 0, true); add(1, 7, 1, true); // neck
  for (let j = 8; j <= 9; j++) for (let k = 0; k <= 1; k++) add(1, j, k, false, j === 9 && k === 0 ? K : O); // head
  const vb = buildVoxelBody({
    size: [sx, sy, s],
    voxels: v,
    offset: [-1.5 * sx, 0, -s],
    position: place.position, yaw: place.yaw,
    mass: o.mass ?? 75,
    // pull arms in: shoulder voxels become thin links, arms hang beside the torso
    shape: (p, [i]) => { if (i <= -1) p[0] += 0.07; else if (i >= 4) p[0] -= 0.07; },
  });
  return finalize(world, vb, { friction: 0.8, depth: sx * 0.5, kind: 'dummy', velocity: place.velocity });
}

// ------------------------------------------------------- more obstacles
export function buildCone(world, place, o = {}) {
  const s = 0.13;
  const mat = scaled(MATERIALS.plastic, o.strength ?? 1);
  const v = [];
  for (let i = 0; i < 3; i++) for (let k = 0; k < 3; k++) v.push({ i, j: 0, k, mat, color: '#222' }); // base
  for (let j = 1; j <= 4; j++) v.push({ i: 1, j, k: 1, mat, color: j % 2 ? '#ff6a13' : '#f4f4f4' });
  const vb = buildVoxelBody({
    size: [s, 0.13, s], voxels: v, offset: [-1.5 * s, 0, -1.5 * s],
    position: place.position, yaw: place.yaw, mass: 4,
    shape: (p, [i, j, k]) => { if (j === 1) { p[0] = (p[0]) * 1.4; p[2] = p[2] * 1.4; } },
  });
  return finalize(world, vb, { friction: 0.9, depth: 0.06, kind: 'cone', velocity: place.velocity });
}

export function buildBarrel(world, place, o = {}) {
  // 200 l drum ≈ Ø0.58 × 0.88 m; 3×3 voxels with chamfered corners
  const s = 0.2, h = 0.22;
  const mat = scaled(MATERIALS.steelSheet, o.strength ?? 1);
  const colors = ['#1f5fa8', '#c0392b', '#2e8b57', '#d4a017'];
  const col = colors[Math.floor(Math.abs(place.position[0] * 7 + place.position[2] * 3)) % colors.length];
  const v = [];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 4; j++) for (let k = 0; k < 3; k++) v.push({ i, j, k, mat, color: j === 1 || j === 3 ? '#ddd' : col });
  const vb = buildVoxelBody({
    size: [s, h, s], voxels: v, offset: [-0.3, 0, -0.3],
    position: place.position, yaw: place.yaw, mass: o.mass ?? 60,
    shape: (p, [i, , k]) => { if ((i === 0 || i === 3) && (k === 0 || k === 3)) { p[0] *= 0.72; p[2] *= 0.72; } },
    faceColor: (vx, di) => (di === 2 ? '#555' : vx.color),
  });
  return finalize(world, vb, { friction: 0.5, depth: 0.1, kind: 'barrel', velocity: place.velocity });
}

export function buildTree(world, place, o = {}) {
  const tr = scaled(MATERIALS.trunk, o.strength ?? 1);
  const lv = MATERIALS.leaves;
  const v = [];
  for (let j = 0; j < 7; j++) v.push({ i: 1, j, k: 1, mat: tr, color: '#6b4a2b' });
  const greens = ['#2f7d32', '#3a8f3d', '#276b2a'];
  for (let i = 0; i < 3; i++) for (let j = 7; j < 10; j++) for (let k = 0; k < 3; k++) {
    if (j === 9 && (i !== 1 && k !== 1)) continue;
    v.push({ i, j, k, mat: i === 1 && k === 1 ? tr : lv, color: greens[(i + j + k) % 3] });
  }
  const vb = buildVoxelBody({
    size: [0.7, 0.55, 0.7], voxels: v, offset: [-1.05, 0, -1.05],
    position: place.position, yaw: place.yaw, mass: 400,
    pin: pinBase,
    shape: (p, [i, j, k]) => { if (j <= 7 && !(j === 7 && (i === 0 || i === 3 || k === 0 || k === 3))) { p[0] = Math.sign(p[0]) * Math.min(Math.abs(p[0]), 0.16); p[2] = Math.sign(p[2]) * Math.min(Math.abs(p[2]), 0.16); } },
  });
  return finalize(world, vb, { friction: 0.8, depth: 0.12, kind: 'tree' });
}

export function buildGuardrail(world, place, o = {}) {
  const L = o.length ?? 8;
  const n = Math.max(2, Math.round(L / 0.5));
  const mat = scaled(MATERIALS.guardrail, o.strength ?? 1);
  const v = [];
  for (let i = 0; i < n; i++) v.push({ i, j: 2, k: 0, mat, color: '#c9ccd1' }); // rail
  for (let i = 0; i < n; i += 4) for (let j = 0; j < 2; j++) v.push({ i, j, k: 0, mat, color: '#7f8389' }); // posts
  const vb = buildVoxelBody({
    size: [L / n, 0.3, 0.12], voxels: v, offset: [-L / 2, 0, -0.06],
    position: place.position, yaw: place.yaw, mass: L * 15,
    pin: pinBase,
  });
  return finalize(world, vb, { friction: 0.4, depth: 0.05, kind: 'guardrail' });
}

export function buildFence(world, place, o = {}) {
  const L = o.length ?? 6;
  const n = Math.max(2, Math.round(L / 0.3));
  const mat = scaled(MATERIALS.wood, (o.strength ?? 1) * 0.7);
  const v = [];
  for (let i = 0; i < n; i++) {
    const post = i % 2 === 0;
    for (let j = 0; j < 4; j++) if (post || j === 1 || j === 3) v.push({ i, j, k: 0, mat, color: post ? '#e8dcc0' : '#d6c7a3' });
  }
  const vb = buildVoxelBody({
    size: [L / n, 0.3, 0.06], voxels: v, offset: [-L / 2, 0, -0.03],
    position: place.position, yaw: place.yaw, mass: L * 8,
    pin: pinBase,
  });
  return finalize(world, vb, { friction: 0.7, depth: 0.03, kind: 'fence' });
}

export function buildContainer(world, place, o = {}) {
  // 20 ft container, hollow steel shell
  const nx = 10, ny = 4, nz = 4;
  const mat = scaled(MATERIALS.steelSheet, (o.strength ?? 1) * 2);
  const palette = ['#b03a2e', '#1f618d', '#239b56', '#ca6f1e', '#7d3c98'];
  const col = palette[Math.floor(Math.abs(place.position[0] * 3 + place.position[2] * 5)) % palette.length];
  const vb = buildVoxelBody({
    size: [0.6, 0.65, 0.6],
    voxels: boxVoxels(nx, ny, nz, mat, col, (i, j, k) => i === 0 || i === nx - 1 || j === 0 || j === ny - 1 || k === 0 || k === nz - 1),
    offset: [-3, 0, -1.2],
    position: place.position, yaw: place.yaw, mass: o.mass ?? 3800,
    faceColor: (v, di) => (di === 2 ? '#999' : (v.i % 2 ? col : shade(col))),
  });
  return finalize(world, vb, { friction: 0.6, depth: 0.25, kind: 'container', velocity: place.velocity });
}

function shade(hex) {
  const n = parseInt(hex.slice(1), 16);
  const f = (c) => Math.max(0, Math.floor(c * 0.85)).toString(16).padStart(2, '0');
  return '#' + f(n >> 16) + f((n >> 8) & 255) + f(n & 255);
}
