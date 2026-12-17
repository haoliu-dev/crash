// WebGPU backend for World: runs the substep loop on the GPU (see shaders.js).
//
// The CPU stays authoritative between GPU segments: before each segment it
// runs the broad phase, uploads node state (positions relative to an integer
// per-body origin, so f32 is precise anywhere), then the GPU runs `m`
// substeps and the awake nodes, beam rest lengths / fractures and tyre state
// are read back. Vehicles, sleeping, spawning, breaking events etc. keep
// using the CPU arrays unchanged.

import { SHADERS, MAX_BOXES, WG, K, SHARED_NODES } from './shaders.js';

const NODE_F = 16; // floats per node (64 B)
const WHEEL_F = 16;
const FIX = 16777216; // 2^24 fixed-point scale for atomic accumulation
const MAX_SPEED = 90;
const MAX_DEPEN_SPEED = 2;
const WAKE_SPEED = 0.15;
const PARAM_BYTES = 64 + MAX_BOXES * 80;

const SU = 0x80; // GPUBufferUsage.STORAGE
const CD = 0x08, CS = 0x04; // COPY_DST, COPY_SRC

export class GpuSolver {
  /** Returns a solver, or null when WebGPU is unavailable. */
  static async create() {
    try {
      const gpu = globalThis.navigator?.gpu;
      if (!gpu) return null;
      const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) return null;
      // shared-memory beam solver needs 32 KB of workgroup storage
      const shared = adapter.limits.maxComputeWorkgroupStorageSize >= 32768;
      const device = await adapter.requestDevice(shared ? { requiredLimits: { maxComputeWorkgroupStorageSize: 32768 } } : {});
      const s = new GpuSolver(device);
      await s._init();
      return s;
    } catch (e) {
      console.warn('WebGPU unavailable, using CPU physics:', e);
      return null;
    }
  }

  constructor(device) {
    this.device = device;
    this.buffers = {};
    this.bindGroups = null;
    this.structVersion = -1;
    this.sweepBudget = 0.12; // m a node may travel between GPU broad-phase rebuilds
    this.lost = false;
    this.skip = {}; // debug: {body, contacts, finish} skip kernels (benchmarking only)
    this.stats = { gpuMs: 0, segments: 0 };
    this.prof = { prep: 0, wait: 0, post: 0, n: 0 };
    device.lost?.then?.((info) => { this.lost = true; console.warn('GPU device lost', info?.message); });
  }

  async _init() {
    const d = this.device;
    this.pipelines = {};
    for (const [name, code] of Object.entries(SHADERS)) {
      const module = d.createShaderModule({ code, label: name });
      const info = await module.getCompilationInfo?.();
      const errs = info?.messages?.filter((m) => m.type === 'error') ?? [];
      if (errs.length) throw new Error(`${name}: ${errs.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n')}`);
      this.pipelines[name] = await d.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' }, label: name });
      if (name === 'body' && d.limits.maxComputeWorkgroupStorageSize >= 32768) {
        this.pipelines.bodyShared = await d.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'shared_main' }, label: 'bodyShared' });
      }
    }
    this.paramBuf = d.createBuffer({ size: PARAM_BYTES, usage: 0x40 | CD }); // UNIFORM
    this.paramData = new ArrayBuffer(PARAM_BYTES);
    this.paramF = new Float32Array(this.paramData);
    this.paramU = new Uint32Array(this.paramData);
  }

  /** (Re)allocates a storage buffer if it is smaller than `bytes`. */
  _buf(name, bytes, usage = SU | CD) {
    const b = this.buffers[name];
    const need = Math.max(256, Math.ceil(bytes / 4) * 4);
    if (b && b.size >= need) return b;
    b?.destroy();
    const size = Math.max(need, b ? Math.min(b.size * 2, need * 2) : need);
    this.buffers[name] = this.device.createBuffer({ size, usage, label: name });
    this.bindGroups = null;
    return this.buffers[name];
  }

  _bind() {
    if (this.bindGroups) return this.bindGroups;
    const d = this.device, B = this.buffers, P = this.pipelines;
    const g = (pipe, list) => d.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: list.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
    });
    this.bindGroups = {
      body: g(P.body, [[0, this.paramBuf], [1, B.nodes], [2, B.beams], [3, B.bstate], [4, B.topo], [5, B.bodyList], [6, B.wheels], [7, B.origins]]),
      bodyShared: P.bodyShared && g(P.bodyShared, [[0, this.paramBuf], [1, B.nodes], [2, B.beams], [3, B.bstate], [4, B.topo], [5, B.bodyList], [6, B.wheels], [7, B.origins]]),
      triBox: g(P.triBox, [[0, this.paramBuf], [1, B.nodes], [2, B.tris], [3, B.tbox]]),
      collect: g(P.collect, [[0, this.paramBuf], [1, B.nodes], [3, B.queries], [4, B.origins], [5, B.tbox], [6, B.cand]]),
      detect: g(P.detect, [[0, this.paramBuf], [1, B.nodes], [2, B.tris], [3, B.queries], [4, B.origins], [5, B.contacts], [6, B.acc], [7, B.cand]]),
      solve: g(P.solve, [[0, this.paramBuf], [1, B.nodes], [2, B.tris], [3, B.queries], [5, B.contacts], [6, B.acc]]),
      finish: g(P.finish, [[0, this.paramBuf], [1, B.nodes], [2, B.acc], [3, B.bodyList]]),
    };
    return this.bindGroups;
  }

  // --------------------------------------------------------------- static data
  _uploadStatic(W) {
    const d = this.device, q = d.queue;
    const nb = W.nBeams, nt = W.nTris, nn = W.nNodes;
    // beams: a, b, rest0, comp, yieldS, breakS, damp, pad
    const beam = new ArrayBuffer(Math.max(nb, 1) * 32);
    const bu = new Uint32Array(beam), bf = new Float32Array(beam);
    const st = new Float32Array(Math.max(nb, 1) * 2);
    for (let k = 0; k < nb; k++) {
      const o = k * 8;
      bu[o] = W.ba[k]; bu[o + 1] = W.bb[k];
      bf[o + 2] = W.rest0[k]; bf[o + 3] = W.comp[k]; bf[o + 4] = W.yieldS[k];
      bf[o + 5] = W.breakS[k]; bf[o + 6] = W.damp[k];
      st[k * 2] = W.rest[k]; st[k * 2 + 1] = W.alive[k];
    }
    q.writeBuffer(this._buf('beams', beam.byteLength), 0, beam);
    q.writeBuffer(this._buf('bstate', st.byteLength, SU | CD | CS), 0, st);
    this._uploadTris(W);
    this._buf('tbox', Math.max(nt, 1) * 48);
    // topology: [colour tables of all bodies][beam order, at the beams' own indices]
    let tab = 0;
    for (const b of W.bodies) tab += b.colorStart.length;
    const topo = new Uint32Array(tab + nb);
    let o = 0;
    for (const b of W.bodies) {
      b.gpuColorTab = o;
      const cs = b.colorStart, base = tab + b.b0;
      for (let c = 0; c < cs.length; c++) topo[o++] = base + cs[c];
      for (let j = 0; j < b.nb; j++) topo[base + j] = b.b0 + b.colorOrder[j];
    }
    q.writeBuffer(this._buf('topo', topo.byteLength), 0, topo);
    // per-node and per-body buffers (contents uploaded each segment)
    this._buf('nodes', nn * NODE_F * 4, SU | CD | CS);
    const acc = this._buf('acc', nn * 32);
    d.queue.writeBuffer(acc, 0, new Int32Array(acc.size / 4)); // zero accumulators
    this._buf('wheels', Math.max(W.wheels.length, 1) * WHEEL_F * 4, SU | CD | CS);
    this._buf('origins', Math.max(W.bodies.length, 1) * 16);
    this._buf('bodyList', Math.max(W.bodies.length, 1) * 16);
    this.nodeData = new ArrayBuffer(Math.max(nn, 1) * NODE_F * 4);
    this.nodeF = new Float32Array(this.nodeData);
    this.nodeI = new Int32Array(this.nodeData);
    this.structVersion = W.structVersion;
    this.world = W;
    this.fullUpload = true;
  }

  // triangles: a, b, c, depth bits (negative depth = hidden / torn off)
  _uploadTris(W) {
    const nt = W.nTris;
    const tri = new ArrayBuffer(Math.max(nt, 1) * 16);
    const tu = new Uint32Array(tri), tf = new Float32Array(tri);
    for (let t = 0; t < nt; t++) {
      tu[t * 4] = W.ta[t]; tu[t * 4 + 1] = W.tb[t]; tu[t * 4 + 2] = W.tc[t];
      tf[t * 4 + 3] = W.tAlive[t] ? W.tDepth[t] : -1;
    }
    this.device.queue.writeBuffer(this._buf('tris', tri.byteLength), 0, tri);
    W.triDirty = false;
  }

  // Body-level broad phase on the CPU: swept body bounds decide which bodies
  // may touch this frame (and wake sleepers about to be hit). Each directed
  // pair (A's nodes vs B's triangles) becomes one GPU query per node of A.
  _bodyPhase(W, frameDt) {
    const bodies = W.bodies, nb = bodies.length;
    if (!W.bBox || W.bBox.length < W.bSleep.length * 6) W.bBox = new Float64Array(W.bSleep.length * 6);
    const box = W.bBox, { vx, vy, vz, r, y } = W;
    if (!this.spd || this.spd.length < nb) { this.spd = new Float64Array(nb * 2); this.awake0 = new Uint8Array(nb * 2); }
    const spd = this.spd, awake0 = this.awake0;
    for (let s = 0; s < nb; s++) {
      const b = bodies[s];
      if (b.maxR === undefined) { let m = 0; for (let i = b.n0; i < b.n0 + b.nn; i++) m = Math.max(m, r[i]); b.maxR = m; }
      awake0[s] = W.bSleep[b.id] ? 0 : 1;
      if (!awake0[s]) { if (!b.boxValid) { W._bodyAABB(b, box, b.id * 6); b.boxValid = true; } spd[s] = 0; continue; }
      b.boxValid = false;
      W._bodyAABB(b, box, b.id * 6);
      let m2 = 0;
      for (let i = b.n0, e = b.n0 + b.nn; i < e; i++) { const v2 = vx[i] * vx[i] + vy[i] * vy[i] + vz[i] * vz[i]; if (v2 > m2) m2 = v2; }
      spd[s] = Math.sqrt(m2);
    }
    let qs = this.qList || (this.qList = new Uint32Array(4096));
    let nq = 0;
    const addQueries = (A, B, slotB) => {
      if (B.nt === 0) return;
      if ((nq + A.nn) * 4 > qs.length) { const g = new Uint32Array(Math.max(qs.length * 2, (nq + A.nn) * 4)); g.set(qs); qs = this.qList = g; }
      for (let i = A.n0, e = A.n0 + A.nn; i < e; i++) {
        if (y[i] < -100) continue; // retired debris
        qs[nq * 4] = i; qs[nq * 4 + 1] = B.t0; qs[nq * 4 + 2] = B.t0 + B.nt; qs[nq * 4 + 3] = slotB;
        nq++;
      }
    };
    let pairsN = 0;
    for (let s = 0; s < nb; s++) {
      if (!awake0[s]) continue;
      const a = bodies[s], ao = a.id * 6, ma = spd[s] * frameDt * 1.5 + 0.05;
      for (let t = 0; t < nb; t++) {
        if (t === s || (awake0[t] && t < s)) continue;
        const b = bodies[t], bo = b.id * 6, m = ma + spd[t] * frameDt * 1.5 + 0.05;
        if (box[bo] - m > box[ao + 3] || box[bo + 3] + m < box[ao] ||
            box[bo + 1] - m > box[ao + 4] || box[bo + 4] + m < box[ao + 1] ||
            box[bo + 2] - m > box[ao + 5] || box[bo + 5] + m < box[ao + 2]) continue;
        // a moving body wakes the sleeper it is about to touch
        if (!awake0[t] && spd[s] > WAKE_SPEED) W.wake(b);
        addQueries(a, b, t);
        addQueries(b, a, s);
        pairsN++;
      }
    }
    this.nQueries = nq;
    W.nPairs = 0;
    W.stats.pairs = nq;
    W.stats.bodyPairs = pairsN;
  }

  // ------------------------------------------------------------------ stepping
  async step(W, frameDt) {
    if (frameDt <= 0 || W.nNodes === 0) return;
    const h = 1 / (60 * W.substeps);
    const n = Math.max(1, Math.min(W.substeps * 3, Math.round(frameDt / h)));
    const dt = frameDt / n;
    const t0 = performance.now();
    this._bodyPhase(W, frameDt);
    W._buildActive();
    if (W.nRanges > 0) {
      // rebuild GPU candidate lists so the fastest node sweeps ≤ sweepBudget in between
      const vmax = Math.max(W.maxSpeed || 0, 1);
      const every = Math.max(1, Math.min(n, Math.round(this.sweepBudget / (1.5 * vmax * dt))));
      await this._segment(W, n, dt, every);
    }
    W._updateSleep(frameDt);
    W.time += frameDt;
    this.stats.gpuMs = this.stats.gpuMs * 0.9 + (performance.now() - t0) * 0.1;
  }

  async _segment(W, m, dt, every) {
    if (this.lost) throw new Error('GPU device lost');
    const tA = performance.now();
    const d = this.device, q = d.queue;
    if (this.structVersion !== W.structVersion || this.world !== W) this._uploadStatic(W);
    else if (W.triDirty) this._uploadTris(W);
    const nn = W.nNodes, bodies = W.bodies, nBodies = bodies.length;

    // per-body integer origins (y = 0) and the awake body list
    const origins = new Float32Array(nBodies * 4);
    const list = new Uint32Array(nBodies * 4);
    const box = W.bBox;
    // awake bodies: the ones that fit workgroup memory first, then big ones
    const cap = this.pipelines.bodyShared ? SHARED_NODES : 0;
    let nAwake = 0, nSmall = 0;
    for (let pass = 0; pass < 2; pass++) {
      for (let s = 0; s < nBodies; s++) {
        const b = bodies[s];
        if (pass === 0) {
          // sleepers keep the origin their GPU data was written with
          if (this.fullUpload || !W.bSleep[b.id] || !b.gpuOrigin) {
            const o = b.id * 6;
            b.gpuOrigin = [Math.round((box[o] + box[o + 3]) / 2), Math.round((box[o + 2] + box[o + 5]) / 2)];
          }
          origins[s * 4] = b.gpuOrigin[0];
          origins[s * 4 + 2] = b.gpuOrigin[1];
        }
        if (W.bSleep[b.id] || (b.nn <= cap) !== (pass === 0)) continue;
        list[nAwake * 4] = b.n0; list[nAwake * 4 + 1] = b.nn;
        list[nAwake * 4 + 2] = b.gpuColorTab; list[nAwake * 4 + 3] = b.colorStart.length - 1;
        nAwake++;
      }
      if (pass === 0) nSmall = nAwake;
    }
    // nodes: awake bodies every segment; sleepers only when their state changed
    const F = this.nodeF, I = this.nodeI;
    const { x, y, z, vx, vy, vz, w, act, r, mu, nWheel } = W;
    let runStart = -1, runEnd = -1;
    const flush = () => { if (runStart >= 0) q.writeBuffer(this.buffers.nodes, runStart * NODE_F * 4, this.nodeData, runStart * NODE_F * 4, (runEnd - runStart) * NODE_F * 4); runStart = -1; };
    for (let s = 0; s < nBodies; s++) {
      const b = bodies[s], awake = !W.bSleep[b.id];
      if (!this.fullUpload && !awake && b.gpuAwake === false) { flush(); continue; }
      b.gpuAwake = awake;
      const ox = origins[s * 4], oz = origins[s * 4 + 2];
      for (let i = b.n0, e = b.n0 + b.nn; i < e; i++) {
        const o = i * NODE_F;
        const lx = x[i] - ox, ly = y[i], lz = z[i] - oz;
        F[o] = lx; F[o + 1] = ly; F[o + 2] = lz; F[o + 3] = w[i] * act[i];
        F[o + 4] = lx; F[o + 5] = ly; F[o + 6] = lz; F[o + 7] = r[i];
        F[o + 8] = vx[i]; F[o + 9] = vy[i]; F[o + 10] = vz[i]; F[o + 11] = mu[i];
        I[o + 12] = s; I[o + 13] = nWheel[i]; I[o + 14] = 0; I[o + 15] = 0;
      }
      if (runStart < 0) runStart = b.n0;
      runEnd = b.n0 + b.nn;
    }
    flush();
    this.fullUpload = false;
    q.writeBuffer(this.buffers.origins, 0, origins);
    q.writeBuffer(this.buffers.bodyList, 0, list, 0, nAwake * 4);
    // wheels
    const nw = W.wheels.length;
    const wf = new Float32Array(Math.max(nw, 1) * WHEEL_F);
    W.wheels.forEach((wh, k) => {
      const o = k * WHEEL_F;
      wf[o] = wh.dir[0]; wf[o + 1] = wh.dir[1]; wf[o + 2] = wh.dir[2]; wf[o + 3] = wh.drive;
      wf[o + 4] = wh.brake; wf[o + 5] = wh.grip;
      wf[o + 8] = wh.nx; wf[o + 9] = wh.ny; wf[o + 10] = wh.nz; wf[o + 11] = wh.load;
      wf[o + 12] = wh.contact; wf[o + 13] = wh.normalForce;
    });
    q.writeBuffer(this.buffers.wheels, 0, wf);
    // contact queries (from _bodyPhase) and their candidate lists
    const nQ = this.nQueries;
    q.writeBuffer(this._buf('queries', Math.max(nQ, 1) * 16), 0, this.qList, 0, nQ * 4);
    this._buf('cand', Math.max(nQ, 1) * (K + 1) * 4);
    this._buf('contacts', Math.max(nQ, 1) * 32);
    // params
    const pf = this.paramF, pu = this.paramU;
    pf[0] = dt; pf[1] = 1 / dt; pf[2] = 1 / (dt * dt); pf[3] = W.gravity;
    pf[4] = MAX_DEPEN_SPEED * dt; pf[5] = W.groundFriction; pf[6] = MAX_SPEED; pf[7] = FIX;
    const nBoxes = Math.min(W.boxes.length, MAX_BOXES);
    pu[8] = nQ; pu[9] = nn; pu[10] = nBoxes; pu[11] = nAwake;
    pu[12] = W.nTris; pu[13] = K; pf[14] = every * dt * 1.5; pu[15] = nSmall;
    for (let k = 0; k < nBoxes; k++) {
      const bx = W.boxes[k], R = bx.R, o = 16 + k * 20;
      pf[o] = bx.center[0]; pf[o + 1] = bx.center[1]; pf[o + 2] = bx.center[2]; pf[o + 3] = bx.friction;
      pf[o + 4] = bx.half[0]; pf[o + 5] = bx.half[1]; pf[o + 6] = bx.half[2]; pf[o + 7] = bx.bound;
      pf[o + 8] = R[0]; pf[o + 9] = R[3]; pf[o + 10] = R[6];
      pf[o + 12] = R[1]; pf[o + 13] = R[4]; pf[o + 14] = R[7];
      pf[o + 16] = R[2]; pf[o + 17] = R[5]; pf[o + 18] = R[8];
    }
    q.writeBuffer(this.paramBuf, 0, this.paramData, 0, 64 + nBoxes * 80);

    // readback layout: awake node ranges, awake beam-state ranges, wheels
    const NR = W.nodeRanges, BR = W.beamRanges, nr = W.nRanges;
    let rb = 0;
    const copies = [];
    for (let k = 0; k < nr; k++) {
      const bytes = (NR[k * 2 + 1] - NR[k * 2]) * NODE_F * 4;
      copies.push(['nodes', NR[k * 2] * NODE_F * 4, rb, bytes]); rb += bytes;
    }
    const beamOff = rb;
    for (let k = 0; k < nr; k++) {
      const bytes = (BR[k * 2 + 1] - BR[k * 2]) * 8;
      if (bytes) { copies.push(['bstate', BR[k * 2] * 8, rb, bytes]); rb += bytes; }
    }
    const wheelOff = rb;
    if (nw) { copies.push(['wheels', 0, rb, nw * WHEEL_F * 4]); rb += nw * WHEEL_F * 4; }
    const read = this._buf('read', rb, 0x01 | CD); // MAP_READ

    const G = this._bind(), P = this.pipelines;
    const enc = d.createCommandEncoder();
    const pass = enc.beginComputePass();
    const gQ = Math.ceil(nQ / WG), gT = Math.ceil(W.nTris / WG);
    for (let s = 0; s < m; s++) {
      if (nQ > 0 && s % every === 0) {
        pass.setPipeline(P.triBox); pass.setBindGroup(0, G.triBox); pass.dispatchWorkgroups(gT);
        pass.setPipeline(P.collect); pass.setBindGroup(0, G.collect); pass.dispatchWorkgroups(gQ);
      }
      if (!this.skip.body) {
        if (nSmall > 0) { pass.setPipeline(P.bodyShared); pass.setBindGroup(0, G.bodyShared); pass.dispatchWorkgroups(nSmall); }
        if (nAwake > nSmall) { pass.setPipeline(P.body); pass.setBindGroup(0, G.body); pass.dispatchWorkgroups(nAwake - nSmall); }
      }
      if (nQ > 0 && !this.skip.contacts) {
        pass.setPipeline(P.detect); pass.setBindGroup(0, G.detect); pass.dispatchWorkgroups(gQ);
        pass.setPipeline(P.solve); pass.setBindGroup(0, G.solve); pass.dispatchWorkgroups(gQ);
      }
      if (!this.skip.finish) { pass.setPipeline(P.finish); pass.setBindGroup(0, G.finish); pass.dispatchWorkgroups(nAwake); }
    }
    pass.end();
    for (const [src, so, dst, bytes] of copies) enc.copyBufferToBuffer(this.buffers[src], so, read, dst, bytes);
    q.submit([enc.finish()]);
    const tB = performance.now();
    await read.mapAsync(1, 0, rb); // GPUMapMode.READ
    const tC = performance.now();
    const out = read.getMappedRange(0, rb);
    const rf = new Float32Array(out);

    // nodes back to world coordinates
    let p = 0;
    for (let k = 0; k < nr; k++) {
      for (let i = NR[k * 2], e = NR[k * 2 + 1]; i < e; i++, p += NODE_F) {
        const s = I[i * NODE_F + 12];
        const xx = rf[p] + origins[s * 4], yy = rf[p + 1], zz = rf[p + 2] + origins[s * 4 + 2];
        x[i] = W.px[i] = xx; y[i] = W.py[i] = yy; z[i] = W.pz[i] = zz;
        vx[i] = rf[p + 8]; vy[i] = rf[p + 9]; vz[i] = rf[p + 10];
      }
    }
    // beam plasticity and fractures
    p = beamOff / 4;
    const { rest, alive } = W;
    for (let k = 0; k < nr; k++) {
      for (let j = BR[k * 2], e = BR[k * 2 + 1]; j < e; j++, p += 2) {
        rest[j] = rf[p];
        if (alive[j] && rf[p + 1] === 0) { alive[j] = 0; W._onBreak(j); }
      }
    }
    // tyre contact state
    for (let k = 0; k < nw; k++) {
      const wh = W.wheels[k], o = wheelOff / 4 + k * WHEEL_F;
      wh.nx = rf[o + 8]; wh.ny = rf[o + 9]; wh.nz = rf[o + 10]; wh.load = rf[o + 11];
      wh.contact = rf[o + 12]; wh.normalForce = rf[o + 13];
    }
    read.unmap();
    const pr = this.prof; pr.prep += tB - tA; pr.wait += tC - tB; pr.post += performance.now() - tC; pr.n++;
  }
}
