// Soft-body physics engine: node–beam (mass–spring) model solved with XPBD
// using "small steps" (many substeps, one constraint iteration each).
//
// Physical model
//  - Nodes are point masses. All bodies are made of nodes + beams.
//  - Beams are XPBD distance constraints with compliance α = L0 / E
//    (E = axial stiffness in N per unit strain). The XPBD Lagrange multiplier
//    gives the real beam force F = λ / dt², which drives plasticity:
//    elastic strain = F / E; past the yield strain the rest length flows
//    (permanent deformation); past the break strain (tension) the beam snaps.
//  - Contacts are position-level, mass-weighted (momentum conserving) with
//    Coulomb friction whose budget is μ · (normal correction).
//  - Inter-body collisions are node-vs-surface-triangle with barycentric
//    weighting, so the triangle's three nodes receive the reaction.
//  - Broad phase: spatial hash rebuilt once per frame with a motion margin;
//    narrow phase runs on the cached candidate pairs every substep.
//
// Everything is stored in flat typed arrays – no allocations in the hot loop.

const GRAVITY = -9.81;
const MAX_SPEED = 90; // m/s safety clamp
const SLEEP_SPEED = 0.08; // m/s: a body slower than this for SLEEP_TIME falls asleep
const SLEEP_TIME = 0.8;
const WAKE_SPEED = 0.15; // a body must move faster than this to wake a sleeper
const MAX_DEPEN_SPEED = 2;
const SMALL_R = 0.05; // triangles are padded for nodes up to this radius; bigger nodes (wheels) search wider // m/s: resolving pre-existing overlap never injects more than this

function grow(arr, n) {
  const a = new arr.constructor(n);
  a.set(arr.subarray(0, Math.min(arr.length, n)));
  return a;
}

const NODE_F64 = ['x', 'y', 'z', 'px', 'py', 'pz', 'vx', 'vy', 'vz', 'w', 'fx', 'fy', 'fz'];
const BEAM_F64 = ['rest', 'rest0', 'comp'];

export class World {
  constructor() {
    this.nodeCap = 0;
    this.beamCap = 0;
    this.triCap = 0;
    this.nNodes = 0;
    this.nBeams = 0;
    this.nTris = 0;
    this._allocNodes(2048);
    this._allocBeams(16384);
    this._allocTris(4096);

    this.bodies = [];
    this.bodyById = new Map();
    this.nextBodyId = 1;
    this.wheels = []; // tire contact data, see addWheel
    this.boxes = []; // static oriented boxes (ramps, platforms)

    this.substeps = 16;
    this.gravity = GRAVITY;
    this.groundFriction = 0.9;
    this.airDensity = 1.2;
    this.time = 0;

    // broad phase
    this.pairs = new Int32Array(16384); // (node, tri) pairs
    this.nPairs = 0;
    this.hashSize = 0;
    this.cellStart = null;
    this.cellEntries = new Int32Array(1024);
    this.cellSize = 0.4;
    this.sweepBudget = 0.12; // m a node may travel between broad-phase rebuilds
    this.maxRebuilds = 8; // per frame
    this.triStamp = new Int32Array(4096);

    // sleeping, indexed by body id
    this.bSleep = new Uint8Array(256);
    this.bIdle = new Float32Array(256);
    this.bMotion = new Float32Array(256);
    this.nodeRanges = new Int32Array(64);
    this.beamRanges = new Int32Array(64);
    this.nRanges = 0;
    this.sleepEnabled = true;

    this.structVersion = 0; // bumped on any topology change (GPU re-uploads static data)
    this.gpu = null; // optional GpuSolver (WebGPU); see stepAsync
    this.onBeamBreak = null; // (bodyId, beamIndexInBody) => void
    this.stats = { pairs: 0, broken: 0 };
  }

  // ---------------------------------------------------------------- storage
  _allocNodes(cap) {
    for (const k of NODE_F64) this[k] = this[k] ? grow(this[k], cap) : new Float64Array(cap);
    this.r = this.r ? grow(this.r, cap) : new Float32Array(cap);
    this.mu = this.mu ? grow(this.mu, cap) : new Float32Array(cap);
    this.nBody = this.nBody ? grow(this.nBody, cap) : new Int32Array(cap);
    this.act = this.act ? grow(this.act, cap) : new Uint8Array(cap);
    this.nBeamCount = this.nBeamCount ? grow(this.nBeamCount, cap) : new Int32Array(cap);
    this.nWheel = this.nWheel ? grow(this.nWheel, cap) : new Int32Array(cap).fill(-1);
    if (this.nodeCap) this.nWheel.fill(-1, this.nodeCap);
    this.nodeCap = cap;
  }
  _allocBeams(cap) {
    for (const k of BEAM_F64) this[k] = this[k] ? grow(this[k], cap) : new Float64Array(cap);
    this.ba = this.ba ? grow(this.ba, cap) : new Int32Array(cap);
    this.bb = this.bb ? grow(this.bb, cap) : new Int32Array(cap);
    this.yieldS = this.yieldS ? grow(this.yieldS, cap) : new Float32Array(cap);
    this.breakS = this.breakS ? grow(this.breakS, cap) : new Float32Array(cap);
    this.damp = this.damp ? grow(this.damp, cap) : new Float32Array(cap);
    this.alive = this.alive ? grow(this.alive, cap) : new Uint8Array(cap);
    this.beamCap = cap;
  }
  _allocTris(cap) {
    this.ta = this.ta ? grow(this.ta, cap) : new Int32Array(cap);
    this.tb = this.tb ? grow(this.tb, cap) : new Int32Array(cap);
    this.tc = this.tc ? grow(this.tc, cap) : new Int32Array(cap);
    this.tBody = this.tBody ? grow(this.tBody, cap) : new Int32Array(cap);
    this.tAlive = this.tAlive ? grow(this.tAlive, cap) : new Uint8Array(cap);
    this.tDepth = this.tDepth ? grow(this.tDepth, cap) : new Float32Array(cap);
    this.triCap = cap;
  }

  /**
   * Add a soft body.
   * def = {
   *   positions: number[] (xyz world), masses: number[] (kg per node),
   *   pinned?: boolean[] , radius: number | number[], friction: number,
   *   beams: [{a, b, mat:{E, yieldS, breakS, damp}}],
   *   tris: [[a,b,c]] (outward CCW), depth: penetration depth accepted for its tris,
   *   velocity?: [vx,vy,vz], kind, meta
   * }
   * returns body record.
   */
  addBody(def) {
    const nn = def.positions.length / 3;
    const nb = def.beams.length;
    const nt = def.tris.length;
    if (this.nNodes + nn > this.nodeCap) this._allocNodes(Math.max(this.nodeCap * 2, this.nNodes + nn));
    if (this.nBeams + nb > this.beamCap) this._allocBeams(Math.max(this.beamCap * 2, this.nBeams + nb));
    if (this.nTris + nt > this.triCap) this._allocTris(Math.max(this.triCap * 2, this.nTris + nt));

    const id = this.nextBodyId++;
    this._ensureBodyIds(id);
    this.bSleep[id] = 0; this.bIdle[id] = 0; this.bMotion[id] = 1e9;
    const n0 = this.nNodes, b0 = this.nBeams, t0 = this.nTris;
    const v = def.velocity || [0, 0, 0];
    let mass = 0;
    for (let i = 0; i < nn; i++) {
      const k = n0 + i;
      this.x[k] = this.px[k] = def.positions[i * 3];
      this.y[k] = this.py[k] = def.positions[i * 3 + 1];
      this.z[k] = this.pz[k] = def.positions[i * 3 + 2];
      const pinned = def.pinned && def.pinned[i];
      this.vx[k] = pinned ? 0 : v[0];
      this.vy[k] = pinned ? 0 : v[1];
      this.vz[k] = pinned ? 0 : v[2];
      const m = def.masses[i];
      mass += m;
      this.w[k] = pinned ? 0 : 1 / m;
      this.fx[k] = this.fy[k] = this.fz[k] = 0;
      this.r[k] = Array.isArray(def.radius) ? def.radius[i] : def.radius;
      this.mu[k] = def.friction ?? 0.7;
      this.nBody[k] = id;
      this.nWheel[k] = -1;
      this.nBeamCount[k] = 0;
    }
    for (let j = 0; j < nb; j++) {
      const bm = def.beams[j];
      const k = b0 + j;
      const a = n0 + bm.a, b = n0 + bm.b;
      this.ba[k] = a;
      this.bb[k] = b;
      const L = Math.hypot(this.x[a] - this.x[b], this.y[a] - this.y[b], this.z[a] - this.z[b]);
      this.rest[k] = this.rest0[k] = L;
      this.comp[k] = L / bm.mat.E;
      this.yieldS[k] = bm.mat.yieldS;
      this.breakS[k] = bm.mat.breakS;
      this.damp[k] = bm.mat.damp ?? 0.02;
      this.alive[k] = 1;
      this.nBeamCount[a]++; this.nBeamCount[b]++;
    }
    for (let j = 0; j < nt; j++) {
      const t = def.tris[j];
      const k = t0 + j;
      this.ta[k] = n0 + t[0];
      this.tb[k] = n0 + t[1];
      this.tc[k] = n0 + t[2];
      this.tBody[k] = id;
      this.tAlive[k] = 1;
      this.tDepth[k] = def.depth ?? 0.2;
    }
    this.nNodes += nn;
    this.nBeams += nb;
    this.nTris += nt;
    const body = {
      id, n0, nn, b0, nb, t0, nt, mass,
      kind: def.kind || 'object',
      meta: def.meta || {},
      broken: 0,
    };
    this._colorBeams(body);
    this.bodies.push(body);
    this.bodyById.set(id, body);
    this.structVersion++;
    return body;
  }

  // Greedy edge colouring: beams of one colour share no node, so the GPU can
  // solve a whole colour in parallel (Gauss–Seidel across colours).
  _colorBeams(body) {
    const { n0, nn, b0, nb } = body;
    const WORDS = 4; // up to 128 colours
    const mask = new Uint32Array(nn * WORDS);
    const color = new Uint8Array(nb);
    let nColors = 0;
    for (let j = 0; j < nb; j++) {
      const a = (this.ba[b0 + j] - n0) * WORDS, b = (this.bb[b0 + j] - n0) * WORDS;
      let c = 0;
      for (let q = 0; q < WORDS; q++) {
        const free = ~(mask[a + q] | mask[b + q]);
        if (free !== 0) { c = q * 32 + (31 - Math.clz32(free & -free)); break; }
        c = WORDS * 32 - 1;
      }
      color[j] = c;
      mask[a + (c >> 5)] |= 1 << (c & 31);
      mask[b + (c >> 5)] |= 1 << (c & 31);
      if (c + 1 > nColors) nColors = c + 1;
    }
    const counts = new Int32Array(nColors);
    for (let j = 0; j < nb; j++) counts[color[j]]++;
    const start = new Int32Array(nColors + 1);
    for (let c = 0; c < nColors; c++) start[c + 1] = start[c] + counts[c];
    const order = new Int32Array(nb), fill = start.slice(0, nColors);
    for (let j = 0; j < nb; j++) order[fill[color[j]]++] = j;
    body.colorOrder = order; // local beam indices sorted by colour
    body.colorStart = start; // nColors + 1 offsets into colorOrder
  }

  /** Registers a wheel node for the tire model. Returns wheel record. */
  addWheel(node, opts = {}) {
    const wh = {
      node,
      dir: [1, 0, 0], // rolling direction (world), set every frame by vehicle
      drive: 0, // N, + forward
      brake: 0, // 0..1
      grip: opts.grip ?? 1.0,
      contact: 0,
      load: 0, // summed normal correction of last substep (m)
      nx: 0, ny: 1, nz: 0,
      normalForce: 0,
    };
    this.nWheel[node] = this.wheels.length;
    this.wheels.push(wh);
    this.structVersion++;
    return wh;
  }

  addBox(box) {
    // box = {center:[x,y,z], half:[hx,hy,hz], yaw, pitch, roll, friction}
    const cy = Math.cos(box.yaw || 0), sy = Math.sin(box.yaw || 0);
    const cp = Math.cos(box.pitch || 0), sp = Math.sin(box.pitch || 0);
    const cr = Math.cos(box.roll || 0), sr = Math.sin(box.roll || 0);
    // R = Ry * Rz(pitch) * Rx(roll) ; columns = local axes in world
    // Rz(pitch) tilts the local +x axis up (ramp along x).
    const Rz = [cp, -sp, 0, sp, cp, 0, 0, 0, 1];
    const Rx = [1, 0, 0, 0, cr, -sr, 0, sr, cr];
    const Ry = [cy, 0, sy, 0, 1, 0, -sy, 0, cy];
    const mul = (A, B) => {
      const C = new Array(9).fill(0);
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[i * 3 + j] += A[i * 3 + k] * B[k * 3 + j];
      return C;
    };
    const R = mul(Ry, mul(Rz, Rx));
    this._ensureBodyIds(this.nextBodyId);
    const rec = {
      ...box,
      R,
      friction: box.friction ?? 0.9,
      bound: Math.hypot(box.half[0], box.half[1], box.half[2]),
      id: this.nextBodyId++,
    };
    this.boxes.push(rec);
    return rec;
  }

  _ensureBodyIds(id) {
    if (id < this.bSleep.length) return;
    const cap = Math.max(id + 1, this.bSleep.length * 2);
    this.bSleep = grow(this.bSleep, cap);
    this.bIdle = grow(this.bIdle, cap);
    this.bMotion = grow(this.bMotion, cap);
  }

  wake(body) {
    if (!body) return;
    this.bSleep[body.id] = 0;
    this.bIdle[body.id] = 0;
  }

  wakeAll() { for (const b of this.bodies) this.wake(b); }

  isSleeping(body) { return this.bSleep[body.id] === 1; }

  putToSleep(body) {
    this.bSleep[body.id] = 1;
    this.bMotion[body.id] = 0;
    for (let i = body.n0; i < body.n0 + body.nn; i++) this.vx[i] = this.vy[i] = this.vz[i] = 0;
  }

  bodyBounds(body) {
    const out = new Float64Array(6);
    this._bodyAABB(body, out, 0);
    return out;
  }

  /** Wake every body whose bounds overlap `bb` (expanded by pad). */
  wakeInBounds(bb, pad) {
    const tmp = new Float64Array(6);
    for (const b of this.bodies) {
      if (!this.bSleep[b.id]) continue;
      this._bodyAABB(b, tmp, 0);
      if (tmp[0] > bb[3] + pad || tmp[3] < bb[0] - pad || tmp[1] > bb[4] + pad || tmp[4] < bb[1] - pad || tmp[2] > bb[5] + pad || tmp[5] < bb[2] - pad) continue;
      this.wake(b);
    }
  }

  removeBox(rec) {
    const i = this.boxes.indexOf(rec);
    if (i >= 0) this.boxes.splice(i, 1);
  }

  /** Remove a body and compact all arrays. */
  removeBody(body) {
    const idx = this.bodies.indexOf(body);
    if (idx < 0) return;
    const { n0, nn, b0, nb, t0, nt } = body;
    const nEnd = n0 + nn, bEnd = b0 + nb, tEnd = t0 + nt;
    const shiftNodes = (arr) => arr.copyWithin(n0, nEnd, this.nNodes);
    for (const k of NODE_F64) shiftNodes(this[k]);
    shiftNodes(this.r); shiftNodes(this.mu); shiftNodes(this.nBody); shiftNodes(this.nWheel); shiftNodes(this.nBeamCount);
    const shiftBeams = (arr) => arr.copyWithin(b0, bEnd, this.nBeams);
    for (const k of BEAM_F64) shiftBeams(this[k]);
    shiftBeams(this.ba); shiftBeams(this.bb); shiftBeams(this.yieldS); shiftBeams(this.breakS);
    shiftBeams(this.damp); shiftBeams(this.alive);
    const shiftTris = (arr) => arr.copyWithin(t0, tEnd, this.nTris);
    shiftTris(this.ta); shiftTris(this.tb); shiftTris(this.tc); shiftTris(this.tBody);
    shiftTris(this.tAlive); shiftTris(this.tDepth);
    this.nNodes -= nn; this.nBeams -= nb; this.nTris -= nt;
    for (let k = b0; k < this.nBeams; k++) { this.ba[k] -= nn; this.bb[k] -= nn; }
    for (let k = t0; k < this.nTris; k++) { this.ta[k] -= nn; this.tb[k] -= nn; this.tc[k] -= nn; }
    for (let i = idx + 1; i < this.bodies.length; i++) {
      const o = this.bodies[i];
      o.n0 -= nn; o.b0 -= nb; o.t0 -= nt;
    }
    this.bodies.splice(idx, 1);
    this.bodyById.delete(body.id);
    // wheels
    const keep = [];
    for (const wh of this.wheels) {
      if (wh.node >= n0 && wh.node < nEnd) continue;
      if (wh.node >= nEnd) wh.node -= nn;
      keep.push(wh);
    }
    this.wheels = keep;
    this.nWheel.fill(-1, 0, this.nNodes);
    keep.forEach((wh, i) => { this.nWheel[wh.node] = i; });
    this.nPairs = 0;
    this.structVersion++;
  }

  clear() {
    this.nNodes = this.nBeams = this.nTris = 0;
    this.bodies = [];
    this.bodyById.clear();
    this.wheels = [];
    this.boxes = [];
    this.nPairs = 0;
    this.nWheel.fill(-1);
    this.structVersion++;
  }

  /** Frame step on the GPU when available, else the CPU solver. */
  async stepAsync(frameDt) {
    if (this.gpu) return this.gpu.step(this, frameDt);
    this.step(frameDt);
  }

  // ------------------------------------------------------------ simulation
  // Substep length is fixed (1 / (60·substeps)) so material behaviour does not
  // depend on frame rate or slow motion; the count per frame varies instead.
  step(frameDt) {
    if (frameDt <= 0 || this.nNodes === 0) return;
    const h = 1 / (60 * this.substeps);
    const n = Math.max(1, Math.min(this.substeps * 3, Math.round(frameDt / h)));
    const dt = frameDt / n;
    // broad phase every few substeps keeps swept margins (and pair counts) small
    // rebuild so that the fastest node sweeps at most ~0.12 m between rebuilds
    // (each node's search radius uses its own speed, so this is purely a cost
    // trade-off: use a typical body speed and at most 5 rebuilds per frame)
    const vmax = Math.max(this.maxSpeed || 0, 1);
    const chunk = Math.max(Math.ceil(n / this.maxRebuilds), Math.min(n, Math.round(this.sweepBudget / (1.5 * vmax * dt))));
    for (let s = 0; s < n; s++) {
      if (s % chunk === 0) {
        this._broadPhase(dt * Math.min(chunk, n - s));
        this._buildActive();
      }
      if (this.nRanges > 0) this._substep(dt);
    }
    this._updateSleep(frameDt);
    this.time += frameDt;
  }

  // Contiguous node / beam ranges of awake bodies + per-node awake flags.
  _buildActive() {
    const act = this.act;
    act.fill(0, 0, this.nNodes);
    let nr = 0, nAwake = 0;
    if (this.nodeRanges.length < this.bodies.length * 2) {
      this.nodeRanges = new Int32Array(this.bodies.length * 4);
      this.beamRanges = new Int32Array(this.bodies.length * 4);
    }
    const NR = this.nodeRanges, BR = this.beamRanges;
    for (const b of this.bodies) {
      if (this.bSleep[b.id]) continue;
      nAwake++;
      act.fill(1, b.n0, b.n0 + b.nn);
      // bodies are stored contiguously, so merge neighbours into one range
      if (nr > 0 && NR[nr * 2 - 1] === b.n0 && BR[nr * 2 - 1] === b.b0) {
        NR[nr * 2 - 1] = b.n0 + b.nn; BR[nr * 2 - 1] = b.b0 + b.nb;
      } else {
        NR[nr * 2] = b.n0; NR[nr * 2 + 1] = b.n0 + b.nn;
        BR[nr * 2] = b.b0; BR[nr * 2 + 1] = b.b0 + b.nb;
        nr++;
      }
    }
    this.nRanges = nr;
    this.stats.awake = nAwake;
  }

  _updateSleep(frameDt) {
    const { vx, vy, vz, w } = this;
    let maxSpeed = 0;
    for (const b of this.bodies) {
      const id = b.id;
      if (this.bSleep[id]) { this.bMotion[id] = 0; continue; }
      let m2 = 0;
      for (let i = b.n0; i < b.n0 + b.nn; i++) {
        if (w[i] === 0) continue;
        const v2 = vx[i] * vx[i] + vy[i] * vy[i] + vz[i] * vz[i];
        if (v2 > m2) m2 = v2;
      }
      const m = Math.sqrt(m2);
      this.bMotion[id] = m;
      if (m > maxSpeed) maxSpeed = m;
      if (!this.sleepEnabled || m > SLEEP_SPEED) { this.bIdle[id] = 0; continue; }
      this.bIdle[id] += frameDt;
      if (this.bIdle[id] > SLEEP_TIME) {
        this.bSleep[id] = 1;
        for (let i = b.n0; i < b.n0 + b.nn; i++) { vx[i] = vy[i] = vz[i] = 0; }
      }
    }
    this.maxSpeed = maxSpeed;
    // 75th percentile of awake bodies' peak node speed
    const sp = [];
    for (const b of this.bodies) if (!this.bSleep[b.id]) sp.push(this.bMotion[b.id]);
    sp.sort((a, b) => a - b);
    this.typicalSpeed = sp.length ? sp[Math.floor(sp.length * 0.75)] : 0;
  }

  _bodyAABB(b, out, o) {
    const { x, y, z } = this;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = b.n0, e = b.n0 + b.nn; i < e; i++) {
      const xi = x[i], yi = y[i], zi = z[i];
      if (xi < x0) x0 = xi; if (xi > x1) x1 = xi;
      if (yi < y0) y0 = yi; if (yi > y1) y1 = yi;
      if (zi < z0) z0 = zi; if (zi > z1) z1 = zi;
    }
    const r = b.maxR || 0.5;
    out[o] = x0 - r; out[o + 1] = y0 - r; out[o + 2] = z0 - r;
    out[o + 3] = x1 + r; out[o + 4] = y1 + r; out[o + 5] = z1 + r;
  }

  // Broad phase, once per frame: spatial hash of surface triangles of the
  // "relevant" bodies (awake ones + sleepers whose bounds touch an awake one),
  // queried by those bodies' nodes. Produces (node, triangle) candidate pairs.
  _broadPhase(frameDt) {
    const { x, y, z, vx, vy, vz, r, bSleep } = this;
    const bodies = this.bodies;
    // per-body bounds; sleepers keep the bounds cached when they fell asleep
    if (!this.bBox || this.bBox.length < this.bSleep.length * 6) this.bBox = new Float64Array(this.bSleep.length * 6);
    const box = this.bBox;
    let maxV2 = 0, maxR = 0;
    const awake = [], sleepers = [];
    // per-node swept distance this frame (×1.5 for in-frame acceleration)
    if (!this.sweep || this.sweep.length < this.nodeCap) this.sweep = new Float32Array(this.nodeCap);
    const sweep = this.sweep;
    for (const b of bodies) {
      if (b.maxR === undefined) { let m = 0; for (let i = b.n0; i < b.n0 + b.nn; i++) m = Math.max(m, r[i]); b.maxR = m; }
      if (bSleep[b.id]) { if (!b.boxValid) { this._bodyAABB(b, box, b.id * 6); b.boxValid = true; } sleepers.push(b); continue; }
      b.boxValid = false;
      this._bodyAABB(b, box, b.id * 6);
      awake.push(b);
      for (let i = b.n0, e = b.n0 + b.nn; i < e; i++) {
        const v2 = vx[i] * vx[i] + vy[i] * vy[i] + vz[i] * vz[i];
        if (v2 > maxV2) maxV2 = v2;
        sweep[i] = Math.sqrt(v2) * frameDt * 1.5 + 0.01;
      }
      if (b.maxR > maxR) maxR = b.maxR;
    }
    const margin = 2 * Math.sqrt(maxV2) * frameDt + 0.02;
    const relevant = awake.slice();
    for (const s of sleepers) {
      const so = s.id * 6;
      for (const a of awake) {
        const ao = a.id * 6;
        if (box[so] - margin > box[ao + 3] || box[so + 3] + margin < box[ao] ||
            box[so + 1] - margin > box[ao + 4] || box[so + 4] + margin < box[ao + 1] ||
            box[so + 2] - margin > box[ao + 5] || box[so + 5] + margin < box[ao + 2]) continue;
        relevant.push(s);
        if (s.maxR > maxR) maxR = s.maxR;
        sweep.fill(0.01, s.n0, s.n0 + s.nn);
        break;
      }
    }
    this.nPairs = 0;
    this.stats.pairs = 0;
    if (awake.length === 0 || relevant.length < 2) return;

    // cells grow with the largest sweep so fast triangles stay within a few cells
    let maxSweep = 0;
    for (const b of awake) for (let i = b.n0, e = b.n0 + b.nn; i < e; i++) if (sweep[i] > maxSweep) maxSweep = sweep[i];
    const invH = 1 / Math.max(this.cellSize, maxSweep * 1.2);
    let T = 0;
    for (const b of relevant) T += b.nt;
    let size = 1024;
    while (size < T * 4) size <<= 1; // power of two -> mask instead of modulo
    const mask = size - 1;
    if (this.hashSize !== size) {
      this.hashSize = size;
      this.cellStart = new Int32Array(size + 1);
    }
    const cellStart = this.cellStart;
    cellStart.fill(0);
    const hash = (ix, iy, iz) => (Math.imul(ix, 92837111) ^ Math.imul(iy, 689287499) ^ Math.imul(iz, 283923481)) & mask;
    const { ta, tb, tc, tAlive } = this;
    if (!this.triBox || this.triBox.length < this.triCap * 7) this.triBox = new Float32Array(this.triCap * 7);
    const TB = this.triBox; // per tri: minx,miny,minz,maxx,maxy,maxz,sweep

    // two passes: count entries per cell, then fill
    let total = 0;
    for (let pass = 0; pass < 2; pass++) {
      if (pass === 1) {
        let acc = 0;
        for (let i = 0; i < size; i++) { acc += cellStart[i]; cellStart[i] = acc; }
        cellStart[size] = acc;
        if (this.cellEntries.length < total) this.cellEntries = new Int32Array(total * 2);
      }
      const entries = this.cellEntries;
      for (const bd of relevant) {
        for (let t = bd.t0, te = bd.t0 + bd.nt; t < te; t++) {
          if (!tAlive[t]) continue;
          const o = t * 7;
          if (pass === 0) {
            const a = ta[t], b = tb[t], c = tc[t];
            TB[o] = Math.min(x[a], x[b], x[c]); TB[o + 3] = Math.max(x[a], x[b], x[c]);
            TB[o + 1] = Math.min(y[a], y[b], y[c]); TB[o + 4] = Math.max(y[a], y[b], y[c]);
            TB[o + 2] = Math.min(z[a], z[b], z[c]); TB[o + 5] = Math.max(z[a], z[b], z[c]);
            TB[o + 6] = Math.max(sweep[a], sweep[b], sweep[c]);
          }
          // triangle pad: its own swept distance + small node radius (big nodes search wider)
          const pad = TB[o + 6] + SMALL_R;
          const x0 = Math.floor((TB[o] - pad) * invH), x1 = Math.floor((TB[o + 3] + pad) * invH);
          const y0 = Math.floor((TB[o + 1] - pad) * invH), y1 = Math.floor((TB[o + 4] + pad) * invH);
          const z0 = Math.floor((TB[o + 2] - pad) * invH), z1 = Math.floor((TB[o + 5] + pad) * invH);
          if ((x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1) > 512) continue; // degenerate (stretched) tri
          for (let ix = x0; ix <= x1; ix++) for (let iy = y0; iy <= y1; iy++) for (let iz = z0; iz <= z1; iz++) {
            if (pass === 0) { cellStart[hash(ix, iy, iz)]++; total++; }
            else entries[--cellStart[hash(ix, iy, iz)]] = t;
          }
        }
      }
    }
    const entries = this.cellEntries;
    this.stats.bpTris = T; this.stats.bpEntries = total; this.stats.bpRelevant = relevant.length;

    // query nodes of relevant bodies
    const { tBody, w, bIdle, bMotion, tDepth } = this;
    if (this.triStamp.length < this.nTris) this.triStamp = new Int32Array(this.triCap);
    const stamp = this.triStamp;
    stamp.fill(-1, 0, this.nTris);
    let np = 0;
    let pairs = this.pairs;
    for (const bd of relevant) {
      const bi = bd.id;
      const si = bSleep[bi];
      for (let i = bd.n0, ie = bd.n0 + bd.nn; i < ie; i++) {
        const xi = x[i], yi = y[i], zi = z[i];
        const ri = r[i] + sweep[i];
        // cells to visit: own cell for small nodes, sphere bounds for big ones
        const ext = ri > SMALL_R ? ri - SMALL_R : 0;
        const cx0 = Math.floor((xi - ext) * invH), cx1 = Math.floor((xi + ext) * invH);
        const cy0 = Math.floor((yi - ext) * invH), cy1 = Math.floor((yi + ext) * invH);
        const cz0 = Math.floor((zi - ext) * invH), cz1 = Math.floor((zi + ext) * invH);
        const multi = cx0 !== cx1 || cy0 !== cy1 || cz0 !== cz1;
        for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) for (let cz = cz0; cz <= cz1; cz++) {
          const hcell = hash(cx, cy, cz);
          const s = cellStart[hcell], e = cellStart[hcell + 1];
          for (let k = s; k < e; k++) {
            const t = entries[k];
            const bt = tBody[t];
            if (bt === bi) continue;
            if (multi) { if (stamp[t] === i) continue; stamp[t] = i; }
            const st = bSleep[bt];
            if (si && st) continue;
            const o = t * 7;
            const rp = ri + TB[o + 6];
            if (xi < TB[o] - rp || xi > TB[o + 3] + rp) continue;
            if (yi < TB[o + 1] - rp || yi > TB[o + 4] + rp) continue;
            if (zi < TB[o + 2] - rp || zi > TB[o + 5] + rp) continue;
            const a = ta[t], b = tb[t], c = tc[t];
            if (w[i] === 0 && w[a] === 0 && w[b] === 0 && w[c] === 0) continue;
            // plane test: the node must be able to reach the triangle's plane
            // within this chunk (front side) or be at most `depth` behind it
            const e1x = x[b] - x[a], e1y = y[b] - y[a], e1z = z[b] - z[a];
            const e2x = x[c] - x[a], e2y = y[c] - y[a], e2z = z[c] - z[a];
            let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
            const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
            if (nl > 1e-12) {
              const sd = ((xi - x[a]) * nx + (yi - y[a]) * ny + (zi - z[a]) * nz) / nl;
              if (sd > rp || sd < -(tDepth[t] + rp)) continue;
            }
            // a moving body wakes the sleeper it is about to touch
            if (si && bMotion[bt] > WAKE_SPEED) { bSleep[bi] = 0; bIdle[bi] = 0; }
            else if (st && bMotion[bi] > WAKE_SPEED) { bSleep[bt] = 0; bIdle[bt] = 0; }
            if (np * 2 + 2 > pairs.length) pairs = this.pairs = grow(pairs, pairs.length * 2);
            pairs[np * 2] = i;
            pairs[np * 2 + 1] = t;
            np++;
          }
        }
      }
    }
    this.nPairs = np;
    this.stats.pairs = np;
  }

  _substep(dt) {
    const { x, y, z, px, py, pz, vx, vy, vz, w, fx, fy, fz } = this;
    const g = this.gravity;

    // --- tire drive forces (use contact state of previous substep)
    for (let k = 0; k < this.wheels.length; k++) {
      const wh = this.wheels[k];
      const i = wh.node;
      wh.normalForce = wh.contact ? wh.load / (w[i] * dt * dt) : 0;
      if (!this.act[i] || !wh.contact || wh.drive === 0 || w[i] === 0) continue;
      // rolling direction projected on contact plane
      let dx = wh.dir[0], dy = wh.dir[1], dz = wh.dir[2];
      const dn = dx * wh.nx + dy * wh.ny + dz * wh.nz;
      dx -= dn * wh.nx; dy -= dn * wh.ny; dz -= dn * wh.nz;
      const dl = Math.hypot(dx, dy, dz);
      if (dl < 1e-6) continue;
      const fmax = this._wheelMu(wh) * wh.normalForce;
      const F = Math.max(-fmax, Math.min(fmax, wh.drive));
      fx[i] += F * dx / dl; fy[i] += F * dy / dl; fz[i] += F * dz / dl;
    }

    const NR = this.nodeRanges, nr = this.nRanges;
    // --- integrate
    for (let q = 0; q < nr; q++) for (let i = NR[q * 2], e = NR[q * 2 + 1]; i < e; i++) {
      px[i] = x[i]; py[i] = y[i]; pz[i] = z[i];
      const wi = w[i];
      if (wi === 0) continue;
      vx[i] += fx[i] * wi * dt;
      vy[i] += (g + fy[i] * wi) * dt;
      vz[i] += fz[i] * wi * dt;
      fx[i] = fy[i] = fz[i] = 0;
      x[i] += vx[i] * dt; y[i] += vy[i] * dt; z[i] += vz[i] * dt;
    }

    this._solveBeams(dt);
    this._solveContacts(dt);

    // --- velocities
    const inv = 1 / dt;
    const max2 = MAX_SPEED * MAX_SPEED;
    for (let q = 0; q < nr; q++) for (let i = NR[q * 2], e = NR[q * 2 + 1]; i < e; i++) {
      if (w[i] === 0) { vx[i] = vy[i] = vz[i] = 0; continue; }
      let ux = (x[i] - px[i]) * inv, uy = (y[i] - py[i]) * inv, uz = (z[i] - pz[i]) * inv;
      const s2 = ux * ux + uy * uy + uz * uz;
      if (s2 > max2) { const f = MAX_SPEED / Math.sqrt(s2); ux *= f; uy *= f; uz *= f; }
      vx[i] = ux; vy[i] = uy; vz[i] = uz;
    }
  }

  _solveBeams(dt) {
    const { x, y, z, px, py, pz, w, ba, bb, rest, rest0, comp, yieldS, breakS, damp, alive } = this;
    const invDt2 = 1 / (dt * dt);
    const BR = this.beamRanges, nr = this.nRanges;
    for (let q = 0; q < nr; q++) for (let k = BR[q * 2], ke = BR[q * 2 + 1]; k < ke; k++) {
      if (!alive[k]) continue;
      const a = ba[k], b = bb[k];
      const wa = w[a], wb = w[b];
      const ws = wa + wb;
      if (ws === 0) continue;
      let dx = x[a] - x[b], dy = y[a] - y[b], dz = z[a] - z[b];
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (len < 1e-9) continue;
      const il = 1 / len;
      dx *= il; dy *= il; dz *= il;
      const at = comp[k] * invDt2;
      const L0 = rest0[k];
      let C = len - rest[k];
      let dl = -C / (ws + at); // XPBD Δλ (λ reset each substep)
      // Plasticity first: elastic strain = F/E = Δλ·α̃/L0 (+ = tension).
      // Beyond the yield strain the rest length flows so the beam force is
      // capped at the yield force; a beam that fractures applies no snap-back.
      const strain = -dl * at / L0;
      const ys = yieldS[k];
      if (strain > ys || strain < -ys) {
        if (strain > breakS[k]) { alive[k] = 0; this._onBreak(k); continue; }
        let r = rest[k] + (strain > 0 ? strain - ys : strain + ys) * L0;
        if (r - L0 > breakS[k] * L0) { alive[k] = 0; this._onBreak(k); continue; }
        if (r < 0.15 * L0) r = 0.15 * L0;
        rest[k] = r;
        C = len - r;
        dl = -C / (ws + at);
      }
      // relative velocity along beam -> damping
      const rv = ((x[a] - px[a]) - (x[b] - px[b])) * dx + ((y[a] - py[a]) - (y[b] - py[b])) * dy + ((z[a] - pz[a]) - (z[b] - pz[b])) * dz;
      const s = dl - damp[k] * rv / ws;
      x[a] += wa * s * dx; y[a] += wa * s * dy; z[a] += wa * s * dz;
      x[b] -= wb * s * dx; y[b] -= wb * s * dy; z[b] -= wb * s * dz;
    }
  }

  _onBreak(k) {
    this.stats.broken++;
    // a node left with no beams is invisible debris: retire it
    for (const n of [this.ba[k], this.bb[k]]) {
      if (--this.nBeamCount[n] <= 0 && this.nWheel[n] < 0) {
        this.w[n] = 0;
        this.vx[n] = this.vy[n] = this.vz[n] = 0;
        this.x[n] = this.px[n] = this.x[n];
        this.y[n] = this.py[n] = -1000;
        this.z[n] = this.pz[n] = this.z[n];
      }
    }
    if (this.onBeamBreak) {
      const bodyId = this.nBody[this.ba[k]];
      const body = this.bodyById.get(bodyId);
      if (body) {
        body.broken++;
        this.onBeamBreak(body, k - body.b0);
      }
    }
  }

  _wheelMu(wh) { return this.groundFriction * wh.grip; }

  _solveContacts(dt) {
    const NR = this.nodeRanges, nr = this.nRanges;
    const { x, y, z, px, py, pz, w, r, mu, nWheel } = this;
    for (let k = 0; k < this.wheels.length; k++) { const wh = this.wheels[k]; wh.contact = 0; wh.load = 0; }

    // ground plane y = 0
    const gmu = this.groundFriction;
    const depen = MAX_DEPEN_SPEED * dt;
    for (let q = 0; q < nr; q++) for (let i = NR[q * 2], e = NR[q * 2 + 1]; i < e; i++) {
      if (w[i] === 0) continue;
      const pen = r[i] - y[i];
      if (pen > 0) {
        y[i] += pen;
        // velocity injection limited to approach speed + MAX_DEPEN_SPEED
        const allowed = Math.max(0, py[i] - (y[i] - pen)) + depen;
        if (pen > allowed) py[i] += pen - allowed;
        this._staticFriction(i, 0, 1, 0, pen, Math.min(gmu, mu[i] * 1.2));
      }
    }

    // static boxes
    for (let bi = 0; bi < this.boxes.length; bi++) {
      const bx = this.boxes[bi];
      const R = bx.R, cx = bx.center[0], cy = bx.center[1], cz = bx.center[2];
      const hx = bx.half[0], hy = bx.half[1], hz = bx.half[2];
      const bound = bx.bound;
      for (let q = 0; q < nr; q++) for (let i = NR[q * 2], e = NR[q * 2 + 1]; i < e; i++) {
        if (w[i] === 0) continue;
        const ri = r[i];
        const dx = x[i] - cx, dy = y[i] - cy, dz = z[i] - cz;
        const lim = bound + ri;
        if (dx * dx + dy * dy + dz * dz > lim * lim) continue;
        // local coords (R columns are axes)
        const lx = R[0] * dx + R[3] * dy + R[6] * dz;
        const ly = R[1] * dx + R[4] * dy + R[7] * dz;
        const lz = R[2] * dx + R[5] * dy + R[8] * dz;
        const qx = Math.max(-hx, Math.min(hx, lx));
        const qy = Math.max(-hy, Math.min(hy, ly));
        const qz = Math.max(-hz, Math.min(hz, lz));
        let nlx = lx - qx, nly = ly - qy, nlz = lz - qz;
        let d = Math.sqrt(nlx * nlx + nly * nly + nlz * nlz);
        let pen;
        if (d > 1e-9) {
          if (d >= ri) continue;
          pen = ri - d;
          nlx /= d; nly /= d; nlz /= d;
        } else {
          // inside: push out through nearest face
          const ex = hx - Math.abs(lx), ey = hy - Math.abs(ly), ez = hz - Math.abs(lz);
          nlx = nly = nlz = 0;
          if (ex <= ey && ex <= ez) { nlx = Math.sign(lx) || 1; pen = ex + ri; }
          else if (ey <= ez) { nly = Math.sign(ly) || 1; pen = ey + ri; }
          else { nlz = Math.sign(lz) || 1; pen = ez + ri; }
        }
        const nx = R[0] * nlx + R[1] * nly + R[2] * nlz;
        const ny = R[3] * nlx + R[4] * nly + R[5] * nlz;
        const nz = R[6] * nlx + R[7] * nly + R[8] * nlz;
        x[i] += nx * pen; y[i] += ny * pen; z[i] += nz * pen;
        const approach = -((x[i] - px[i]) * nx + (y[i] - py[i]) * ny + (z[i] - pz[i]) * nz) + pen;
        const excess = pen - Math.max(0, approach) - depen;
        if (excess > 0) { px[i] += nx * excess; py[i] += ny * excess; pz[i] += nz * excess; }
        this._staticFriction(i, nx, ny, nz, pen, Math.min(bx.friction, mu[i] * 1.2));
      }
    }

    this._solvePairs(dt);
  }

  // Coulomb friction against a static surface (or tire model for wheels).
  _staticFriction(i, nx, ny, nz, pen, muS) {
    const { x, y, z, px, py, pz } = this;
    const dx = x[i] - px[i], dy = y[i] - py[i], dz = z[i] - pz[i];
    const dn = dx * nx + dy * ny + dz * nz;
    const tx = dx - dn * nx, ty = dy - dn * ny, tz = dz - dn * nz;
    const wi = this.nWheel[i];
    if (wi >= 0) {
      const wh = this.wheels[wi];
      wh.contact = 1;
      wh.load += pen;
      wh.nx = nx; wh.ny = ny; wh.nz = nz;
      // rolling frame
      let fx = wh.dir[0], fy = wh.dir[1], fz = wh.dir[2];
      const fn = fx * nx + fy * ny + fz * nz;
      fx -= fn * nx; fy -= fn * ny; fz -= fn * nz;
      const fl = Math.hypot(fx, fy, fz);
      if (fl < 1e-6) return;
      fx /= fl; fy /= fl; fz /= fl;
      const lx = ny * fz - nz * fy, ly = nz * fx - nx * fz, lz = nx * fy - ny * fx;
      const lon = tx * fx + ty * fy + tz * fz;
      const lat = tx * lx + ty * ly + tz * lz;
      let cl = -lat;
      let co = -lon * Math.min(1, wh.brake + 0.0008); // rolling resistance
      const lim = muS * wh.grip * pen;
      const mag = Math.hypot(cl, co);
      if (mag > lim) { const f = lim / mag; cl *= f; co *= f; }
      x[i] += cl * lx + co * fx; y[i] += cl * ly + co * fy; z[i] += cl * lz + co * fz;
      return;
    }
    const tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
    if (tl < 1e-12) return;
    const lim = muS * pen;
    const f = tl > lim ? lim / tl : 1;
    x[i] -= tx * f; y[i] -= ty * f; z[i] -= tz * f;
  }

  // Node vs triangle (other bodies). Barycentric mass-weighted XPBD contact
  // with Coulomb friction – conserves linear momentum.
  _solvePairs(dt) {
    const { x, y, z, px, py, pz, w, r, mu, ta, tb, tc, tAlive, tDepth, pairs, act } = this;
    const np = this.nPairs;
    const depen = MAX_DEPEN_SPEED * dt;
    for (let p = 0; p < np; p++) {
      const i = pairs[p * 2], t = pairs[p * 2 + 1];
      if (!tAlive[t]) continue;
      const a = ta[t], b = tb[t], c = tc[t];
      const ax = x[a], ay = y[a], az = z[a];
      const abx = x[b] - ax, aby = y[b] - ay, abz = z[b] - az;
      const acx = x[c] - ax, acy = y[c] - ay, acz = z[c] - az;
      const apx = x[i] - ax, apy = y[i] - ay, apz = z[i] - az;
      // face normal
      let nx = aby * acz - abz * acy, ny = abz * acx - abx * acz, nz = abx * acy - aby * acx;
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (nl < 1e-12) continue;
      nx /= nl; ny /= nl; nz /= nl;
      const sd = apx * nx + apy * ny + apz * nz; // signed distance to plane
      const ri = r[i];
      if (sd > ri + 0.0) {
        // quick reject: in front of plane farther than radius
        continue;
      }
      // closest point on triangle (Ericson, RTCD 5.1.5)
      const d1 = abx * apx + aby * apy + abz * apz;
      const d2 = acx * apx + acy * apy + acz * apz;
      let u, v, ww, interior = false;
      if (d1 <= 0 && d2 <= 0) { u = 1; v = 0; ww = 0; }
      else {
        const bpx = x[i] - x[b], bpy = y[i] - y[b], bpz = z[i] - z[b];
        const d3 = abx * bpx + aby * bpy + abz * bpz;
        const d4 = acx * bpx + acy * bpy + acz * bpz;
        if (d3 >= 0 && d4 <= d3) { u = 0; v = 1; ww = 0; }
        else {
          const vc = d1 * d4 - d3 * d2;
          if (vc <= 0 && d1 >= 0 && d3 <= 0) { const s = d1 / (d1 - d3); u = 1 - s; v = s; ww = 0; }
          else {
            const cpx = x[i] - x[c], cpy = y[i] - y[c], cpz = z[i] - z[c];
            const d5 = abx * cpx + aby * cpy + abz * cpz;
            const d6 = acx * cpx + acy * cpy + acz * cpz;
            if (d6 >= 0 && d5 <= d6) { u = 0; v = 0; ww = 1; }
            else {
              const vb = d5 * d2 - d1 * d6;
              if (vb <= 0 && d2 >= 0 && d6 <= 0) { const s = d2 / (d2 - d6); u = 1 - s; v = 0; ww = s; }
              else {
                const va = d3 * d6 - d5 * d4;
                if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
                  const s = (d4 - d3) / ((d4 - d3) + (d5 - d6)); u = 0; v = 1 - s; ww = s;
                } else {
                  const den = 1 / (va + vb + vc);
                  v = vb * den; ww = vc * den; u = 1 - v - ww; interior = true;
                }
              }
            }
          }
        }
      }
      let cnx, cny, cnz, dist;
      if (interior) {
        if (sd < -tDepth[t]) continue; // deep behind: belongs to another face
        cnx = nx; cny = ny; cnz = nz; dist = sd;
      } else {
        if (sd < 0) continue; // behind plane and outside face -> neighbor face handles it
        const qx = ax + abx * v + acx * ww, qy = ay + aby * v + acy * ww, qz = az + abz * v + acz * ww;
        let ex = x[i] - qx, ey = y[i] - qy, ez = z[i] - qz;
        dist = Math.sqrt(ex * ex + ey * ey + ez * ez);
        if (dist >= ri || dist < 1e-9) continue;
        cnx = ex / dist; cny = ey / dist; cnz = ez / dist;
      }
      const C = dist - ri;
      if (C >= 0) continue;
      const wi = w[i] * act[i], wa = w[a] * act[a], wb = w[b] * act[b], wc = w[c] * act[c]; // sleepers act static
      const wsum = wi + u * u * wa + v * v * wb + ww * ww * wc;
      if (wsum === 0) continue;
      const dl = -C / wsum;
      // relative approach along normal during this substep (before correction)
      const appr = -(((x[i] - px[i]) - (u * (x[a] - px[a]) + v * (x[b] - px[b]) + ww * (x[c] - px[c]))) * cnx
        + ((y[i] - py[i]) - (u * (y[a] - py[a]) + v * (y[b] - py[b]) + ww * (y[c] - py[c]))) * cny
        + ((z[i] - pz[i]) - (u * (z[a] - pz[a]) + v * (z[b] - pz[b]) + ww * (z[c] - pz[c]))) * cnz);
      x[i] += wi * dl * cnx; y[i] += wi * dl * cny; z[i] += wi * dl * cnz;
      let k = u * wa * dl; x[a] -= k * cnx; y[a] -= k * cny; z[a] -= k * cnz;
      k = v * wb * dl; x[b] -= k * cnx; y[b] -= k * cny; z[b] -= k * cnz;
      k = ww * wc * dl; x[c] -= k * cnx; y[c] -= k * cny; z[c] -= k * cnz;
      // remove velocity from resolving pre-existing overlap (beyond approach + MAX_DEPEN)
      const ex = (-C - Math.max(0, appr) - depen) / wsum;
      if (ex > 0) {
        px[i] += wi * ex * cnx; py[i] += wi * ex * cny; pz[i] += wi * ex * cnz;
        k = u * wa * ex; px[a] -= k * cnx; py[a] -= k * cny; pz[a] -= k * cnz;
        k = v * wb * ex; px[b] -= k * cnx; py[b] -= k * cny; pz[b] -= k * cnz;
        k = ww * wc * ex; px[c] -= k * cnx; py[c] -= k * cny; pz[c] -= k * cnz;
      }

      // friction: relative tangential displacement this substep
      const rdx = (x[i] - px[i]) - (u * (x[a] - px[a]) + v * (x[b] - px[b]) + ww * (x[c] - px[c]));
      const rdy = (y[i] - py[i]) - (u * (y[a] - py[a]) + v * (y[b] - py[b]) + ww * (y[c] - py[c]));
      const rdz = (z[i] - pz[i]) - (u * (z[a] - pz[a]) + v * (z[b] - pz[b]) + ww * (z[c] - pz[c]));
      const rn = rdx * cnx + rdy * cny + rdz * cnz;
      let tx = rdx - rn * cnx, ty = rdy - rn * cny, tz = rdz - rn * cnz;
      const tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
      if (tl < 1e-12) continue;
      const muC = mu[i] < mu[a] ? mu[i] : mu[a];
      let dlt = tl / wsum;
      const lim = muC * dl;
      if (dlt > lim) dlt = lim;
      tx /= tl; ty /= tl; tz /= tl;
      x[i] -= wi * dlt * tx; y[i] -= wi * dlt * ty; z[i] -= wi * dlt * tz;
      k = u * wa * dlt; x[a] += k * tx; y[a] += k * ty; z[a] += k * tz;
      k = v * wb * dlt; x[b] += k * tx; y[b] += k * ty; z[b] += k * tz;
      k = ww * wc * dlt; x[c] += k * tx; y[c] += k * ty; z[c] += k * tz;
    }
  }

  // ------------------------------------------------------------- queries
  bodyCenter(body, out = [0, 0, 0]) {
    let sx = 0, sy = 0, sz = 0;
    for (let i = body.n0; i < body.n0 + body.nn; i++) { sx += this.x[i]; sy += this.y[i]; sz += this.z[i]; }
    out[0] = sx / body.nn; out[1] = sy / body.nn; out[2] = sz / body.nn;
    return out;
  }

  bodyVelocity(body, out = [0, 0, 0]) {
    let sx = 0, sy = 0, sz = 0, m = 0;
    for (let i = body.n0; i < body.n0 + body.nn; i++) {
      if (this.w[i] === 0) continue;
      const mi = 1 / this.w[i];
      sx += this.vx[i] * mi; sy += this.vy[i] * mi; sz += this.vz[i] * mi; m += mi;
    }
    if (m > 0) { out[0] = sx / m; out[1] = sy / m; out[2] = sz / m; } else out[0] = out[1] = out[2] = 0;
    return out;
  }

  /** Total linear momentum / kinetic energy (diagnostics & tests). */
  momentum() {
    let mx = 0, my = 0, mz = 0, ke = 0;
    for (let i = 0; i < this.nNodes; i++) {
      if (this.w[i] === 0) continue;
      const m = 1 / this.w[i];
      mx += m * this.vx[i]; my += m * this.vy[i]; mz += m * this.vz[i];
      ke += 0.5 * m * (this.vx[i] ** 2 + this.vy[i] ** 2 + this.vz[i] ** 2);
    }
    return { mx, my, mz, ke };
  }

  /** Apply an impulse-like velocity change to nodes within radius (for "poke"/explosions). */
  blast(cx, cy, cz, radius, strength) {
    for (let i = 0; i < this.nNodes; i++) {
      if (this.w[i] === 0) continue;
      const dx = this.x[i] - cx, dy = this.y[i] - cy, dz = this.z[i] - cz;
      const d = Math.hypot(dx, dy, dz);
      if (d > radius || d < 1e-6) continue;
      const k = strength * (1 - d / radius) / d;
      this.bSleep[this.nBody[i]] = 0; this.bIdle[this.nBody[i]] = 0;
      this.vx[i] += dx * k; this.vy[i] += dy * k + strength * 0.3 * (1 - d / radius); this.vz[i] += dz * k;
    }
  }
}
