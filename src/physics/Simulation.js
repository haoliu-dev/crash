// Simulation = World + vehicles + spawning + render events.
// Runs inside the physics Web Worker (and in Node tests). Talks to the
// renderer only through plain data: `drainEvents()` and `snapshot()`.

import { World } from './World.js';
import { Vehicle } from './Vehicle.js';
import * as B from './builders.js';

export const OBSTACLE_TYPES = [
  '混凝土墙', '砖墙', '水泥柱', '路灯杆', '木电线杆', '树', '护栏', '木栅栏',
  '交通锥', '交通锥阵', '油桶', '油桶堆', '木箱堆', '单个木箱', '集装箱', '隔离墩',
  '假人', '假人方阵', '小楼', '跳台',
];

export class Simulation {
  constructor() {
    this.world = new World();
    this.vehicles = new Map(); // body id -> Vehicle
    this.playerId = 0;
    this.playerInput = { throttle: 0, brake: 0, steer: 0, handbrake: 0 };
    this.events = { added: [], removed: [], boxes: [], boxesRemoved: [], hidden: [] };
    this.stepCount = 0;
    this.physMs = 0;
    this.world.onBeamBreak = (body, k) => this._onBreak(body, k);
  }

  // ------------------------------------------------------------ spawning
  _registerBody(body, opts = {}) {
    const faces = body.render.faces;
    body.render.hidden = new Uint8Array(faces.length);
    const faceNodes = new Int32Array(faces.length * 4);
    const colors = new Array(faces.length);
    faces.forEach((f, i) => { faceNodes.set(f.n, i * 4); colors[i] = f.color; });
    if (opts.sleep) this.world.putToSleep(body);
    this.events.added.push({ id: body.id, kind: body.kind, faceNodes, colors, vehicle: body.kind === 'vehicle' ? { params: body.meta.params, nWheels: body.meta.wheels.length } : null });
  }

  spawnVehicle(params, place, opts = {}) {
    const yaw = place.yaw || 0;
    const v = (opts.speed || 0) / 3.6;
    const fwd = [Math.cos(yaw), 0, -Math.sin(yaw)];
    const body = B.buildVehicle(this.world, params, { position: place.position, yaw, velocity: [fwd[0] * v, 0, fwd[2] * v] });
    const veh = new Vehicle(this.world, body);
    if (opts.ai) veh.autopilot = { speed: v, heading: [fwd[0], fwd[2]] };
    if (opts.parked) veh.input.handbrake = 1;
    this.vehicles.set(body.id, veh);
    if (opts.player) this.playerId = body.id;
    this._registerBody(body, { sleep: opts.sleep && !opts.ai && !opts.player });
    return body;
  }

  spawnObstacle(type, place, o = {}) {
    const W = this.world;
    let bodies = [];
    const rot = (lx, lz) => {
      const c = Math.cos(place.yaw || 0), s = Math.sin(place.yaw || 0);
      return [place.position[0] + lx * c + lz * s, place.position[1], place.position[2] - lx * s + lz * c];
    };
    switch (type) {
      case '混凝土墙': bodies = [B.buildConcreteWall(W, place, o)]; break;
      case '砖墙': bodies = B.buildBrickWall(W, place, o); break;
      case '水泥柱': bodies = [B.buildPillar(W, place, o)]; break;
      case '路灯杆': bodies = [B.buildPole(W, place, o)]; break;
      case '木电线杆': bodies = [B.buildPole(W, place, { ...o, wood: true })]; break;
      case '树': bodies = [B.buildTree(W, place, o)]; break;
      case '护栏': bodies = [B.buildGuardrail(W, place, o)]; break;
      case '木栅栏': bodies = [B.buildFence(W, place, o)]; break;
      case '交通锥': bodies = [B.buildCone(W, place, o)]; break;
      case '交通锥阵':
        for (let i = 0; i < 6; i++) bodies.push(B.buildCone(W, { position: rot(i * 3, (i % 2 ? 1 : -1) * 1.2), yaw: 0 }, o));
        break;
      case '油桶': bodies = [B.buildBarrel(W, place, o)]; break;
      case '油桶堆':
        for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) bodies.push(B.buildBarrel(W, { position: rot((i - 1) * 0.72, (j - 0.5) * 0.72), yaw: 0 }, o));
        for (const lx of [-0.36, 0.36]) {
          const p = rot(lx, 0);
          p[1] += 0.96; // second tier rests on the first
          bodies.push(B.buildBarrel(W, { position: p, yaw: 0 }, o));
        }
        break;
      case '木箱堆': bodies = B.buildCrateStack(W, place, o); break;
      case '单个木箱': bodies = [B.buildCrate(W, place, o)]; break;
      case '集装箱': bodies = [B.buildContainer(W, place, o)]; break;
      case '假人': bodies = [B.buildDummy(W, place, o)]; break;
      case '假人方阵':
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
          bodies.push(B.buildDummy(W, { position: rot((i - 1) * 1.4, (j - 1) * 1.2), yaw: (place.yaw || 0) + (Math.random() - 0.5) * 0.3 }, o));
        }
        break;
      case '隔离墩': bodies = [B.buildBarrier(W, place, o)]; break;
      case '小楼': bodies = [B.buildBuilding(W, place, o)]; break;
      case '跳台': return [this.addRamp(place, o)];
      default: return [];
    }
    for (const b of bodies) this._registerBody(b, { sleep: o.sleep });
    return bodies;
  }

  addRamp(place, o = {}) {
    const angle = ((o.rampAngle ?? 15) * Math.PI) / 180;
    const len = o.rampLength ?? 8, wid = o.rampWidth ?? 5, th = 0.4;
    const cy = (len / 2) * Math.sin(angle) - (th / 2) * Math.cos(angle) + place.position[1];
    const rec = this.world.addBox({
      center: [place.position[0], cy, place.position[2]],
      half: [len / 2, th / 2, wid / 2],
      yaw: place.yaw || 0, pitch: angle, friction: 0.9,
    });
    this.events.boxes.push({ id: rec.id, center: rec.center, half: rec.half, R: rec.R });
    return rec;
  }

  remove(id) {
    const W = this.world;
    const body = W.bodyById.get(id);
    if (body) {
      // wake whatever rested on / against it
      const bb = W.bodyBounds(body);
      W.removeBody(body);
      W.wakeInBounds(bb, 0.3);
      this.vehicles.delete(id);
      if (this.playerId === id) this.playerId = 0;
      this.events.removed.push(id);
      return;
    }
    const box = W.boxes.find((b) => b.id === id);
    if (box) {
      W.removeBox(box);
      W.wakeAll();
      this.events.boxesRemoved.push(id);
    }
  }

  clear() {
    for (const b of this.world.bodies) this.events.removed.push(b.id);
    for (const b of this.world.boxes) this.events.boxesRemoved.push(b.id);
    this.world.clear();
    this.vehicles.clear();
    this.playerId = 0;
  }

  /** Replace the player's vehicle in place (new params, or same params = reset upright). */
  swapPlayer(params) {
    const old = this.vehicles.get(this.playerId);
    let pos = [0, 0, 0], yaw = 0;
    if (old) {
      old.updateFrame();
      const f = old.frame;
      pos = [f.pos[0], 0, f.pos[2]];
      yaw = Math.atan2(-f.fwd[2], f.fwd[0]);
      params = params || old.params;
      this.remove(old.body.id);
    }
    if (params) this.spawnVehicle(params, { position: pos, yaw }, { player: true });
  }

  blast(p, strength) { this.world.blast(p[0], p[1], p[2], 4, strength); }

  _onBreak(body, k) {
    const list = body.render.beamFaces.get(k);
    if (!list) return;
    const W = this.world, hidden = body.render.hidden;
    for (const fi of list) {
      if (hidden[fi]) continue;
      hidden[fi] = 1;
      const t = body.t0 + body.render.faces[fi].tri0;
      W.tAlive[t] = 0;
      W.tAlive[t + 1] = 0;
      W.triDirty = true;
      this.events.hidden.push(body.id, fi);
    }
  }

  // ------------------------------------------------------------ stepping
  step(dt) {
    const t0 = this._preStep(dt);
    this.world.step(dt);
    this._postStep(t0);
  }

  /** Same as step(), on the GPU solver when one is attached to the world. */
  async stepAsync(dt) {
    const t0 = this._preStep(dt);
    await this.world.stepAsync(dt);
    this._postStep(t0);
  }

  _preStep(dt) {
    const t0 = performance.now();
    const player = this.vehicles.get(this.playerId);
    if (player && !player.autopilot) Object.assign(player.input, this.playerInput);
    for (const v of this.vehicles.values()) v.update(dt);
    return t0;
  }

  _postStep(t0) {
    // drop things that fell off the world
    for (const b of [...this.world.bodies]) if (this.world.y[b.n0] < -50) this.remove(b.id);
    this.stepCount++;
    if (this.stepCount % 10 === 0) for (const v of this.vehicles.values()) v.cachedDamage = v.damage();
    this.physMs = this.physMs * 0.9 + (performance.now() - t0) * 0.1;
  }

  drainEvents() {
    const e = this.events;
    this.events = { added: [], removed: [], boxes: [], boxesRemoved: [], hidden: [] };
    return e;
  }

  /** Per-frame render state. Returns {msg, transfer}. */
  snapshot() {
    const W = this.world;
    const n = W.nNodes;
    const pos = new Float32Array(n * 3);
    for (let i = 0, o = 0; i < n; i++, o += 3) { pos[o] = W.x[i]; pos[o + 1] = W.y[i]; pos[o + 2] = W.z[i]; }
    const layout = new Int32Array(W.bodies.length * 3);
    W.bodies.forEach((b, i) => { layout[i * 3] = b.id; layout[i * 3 + 1] = b.n0; layout[i * 3 + 2] = W.bSleep[b.id]; });
    const vehicles = [];
    for (const v of this.vehicles.values()) {
      v.updateFrame();
      vehicles.push({
        id: v.body.id,
        speed: v.speed,
        damage: v.cachedDamage ?? 0,
        pos: v.frame.pos, fwd: v.frame.fwd, up: v.frame.up,
        wheels: v.wheels.map((w) => { const k = w.phys.node; return [W.x[k], W.y[k], W.z[k], w.phys.dir[0], w.phys.dir[1], w.phys.dir[2], w.spin]; }),
      });
    }
    const msg = {
      t: 'frame',
      pos, layout, vehicles,
      playerId: this.playerId,
      events: this.drainEvents(),
      stats: {
        physMs: this.physMs, nodes: n, beams: W.nBeams, pairs: W.stats.pairs,
        broken: W.stats.broken, awake: W.stats.awake ?? 0, bodies: W.bodies.length,
      },
    };
    return { msg, transfer: [pos.buffer, layout.buffer] };
  }
}
