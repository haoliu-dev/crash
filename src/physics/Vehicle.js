// Vehicle controller: reads the soft-body chassis frame, drives the tire model
// (engine force limited by power, steering, brakes) and applies aero drag.

export class Vehicle {
  constructor(world, body) {
    this.world = world;
    this.body = body;
    this.params = body.meta.params;
    this.wheels = body.meta.wheels;
    this.input = { throttle: 0, brake: 0, steer: 0, handbrake: 0, boost: 0 };
    this.steer = 0;
    this.autopilot = null; // {speed: m/s, heading: [x,z]}
    this.frame = { pos: [0, 0, 0], fwd: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0] };
    this.speed = 0; // signed forward speed m/s
    this.vel = [0, 0, 0];
    this.updateFrame();
  }

  get alive() { return this.world.bodyById.has(this.body.id); }

  updateFrame() {
    const W = this.world, r = this.body.meta.refs;
    const n0 = this.body.n0;
    const P = (i) => [W.x[n0 + i], W.y[n0 + i], W.z[n0 + i]];
    const fl = P(r.fl), fr = P(r.fr), rl = P(r.rl), rr = P(r.rr);
    const f = [0, 1, 2].map((k) => (fl[k] + fr[k] - rl[k] - rr[k]) / 2);
    const s = [0, 1, 2].map((k) => (fr[k] + rr[k] - fl[k] - rl[k]) / 2);
    const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
    const fwd = norm(f);
    // up = right x fwd  (x fwd, y up, z right)
    let up = norm([s[1] * fwd[2] - s[2] * fwd[1], s[2] * fwd[0] - s[0] * fwd[2], s[0] * fwd[1] - s[1] * fwd[0]]);
    const right = norm([fwd[1] * up[2] - fwd[2] * up[1], fwd[2] * up[0] - fwd[0] * up[2], fwd[0] * up[1] - fwd[1] * up[0]]);
    this.frame.fwd = fwd;
    this.frame.up = up;
    this.frame.right = right;
    this.frame.pos = [0, 1, 2].map((k) => (fl[k] + fr[k] + rl[k] + rr[k]) / 4);
    W.bodyVelocity(this.body, this.vel);
    this.speed = this.vel[0] * fwd[0] + this.vel[1] * fwd[1] + this.vel[2] * fwd[2];
  }

  update(dt) {
    if (!this.alive) return;
    this.updateFrame();
    const P = this.params;
    const inp = { ...this.input };
    if (this.autopilot || inp.throttle || inp.brake || inp.steer || inp.boost) this.world.wake(this.body);

    if (this.autopilot) {
      const ap = this.autopilot;
      const err = ap.speed - this.speed;
      inp.throttle = Math.max(0, Math.min(1, err * 0.5));
      inp.brake = err < -2 ? 0.3 : 0;
      // heading hold
      const h = ap.heading;
      const cross = this.frame.fwd[2] * h[0] - this.frame.fwd[0] * h[1];
      inp.steer = Math.max(-1, Math.min(1, cross * 3));
    }

    // smooth steering, reduce lock with speed
    const target = inp.steer * 0.6 / (1 + Math.abs(this.speed) / 18);
    this.steer += (target - this.steer) * Math.min(1, dt * 8);

    // engine: constant power curve, traction-limited inside the tire model
    const v = Math.abs(this.speed);
    const g = 9.81;
    const maxForce = P.mass * g * 2.0; // engine/gearing limit; tyres limit further via μN
    let drive = 0, brake = 0;
    if (inp.throttle > 0) drive = inp.throttle * Math.min(maxForce, (P.power * 1000) / Math.max(v, 2));
    if (inp.brake > 0) {
      if (this.speed > 0.5) brake = inp.brake;
      else drive = -inp.brake * Math.min(maxForce * 0.5, (P.power * 400) / Math.max(v, 2));
    }
    const driven = this.wheels.filter((w) => w.driven).length || 1;
    const { fwd, right } = this.frame;
    for (const w of this.wheels) {
      const st = w.front ? this.steer : 0;
      const c = Math.cos(st), s = Math.sin(st);
      // steer>0 = left. left = -right
      w.phys.dir[0] = fwd[0] * c - right[0] * s;
      w.phys.dir[1] = fwd[1] * c - right[1] * s;
      w.phys.dir[2] = fwd[2] * c - right[2] * s;
      w.steer = st;
      w.phys.drive = w.driven ? drive / driven : 0;
      w.phys.brake = brake * 0.25 + (!w.front && inp.handbrake ? 0.5 : 0);
      // visual spin from rolling speed of the wheel node
      const n = w.phys.node, W = this.world;
      const vl = W.vx[n] * w.phys.dir[0] + W.vy[n] * w.phys.dir[1] + W.vz[n] * w.phys.dir[2];
      if (!(w.phys.brake > 0.2 && w.phys.contact)) w.spin += (vl * dt) / P.wheelRadius;
    }

    // nitro: a thrust force on the whole chassis (external force, so the
    // collision/momentum physics stays consistent), ~1.2 g extra
    if (inp.boost) {
      const a = 12 * inp.boost;
      const W = this.world, f = this.frame.fwd;
      for (let i = this.body.n0; i < this.body.n0 + this.body.nn; i++) {
        if (W.w[i] === 0) continue;
        W.vx[i] += f[0] * a * dt; W.vy[i] += f[1] * a * dt; W.vz[i] += f[2] * a * dt;
      }
    }

    // aerodynamic drag  F = ½ ρ Cd A v², applied as a mass-proportional decel
    const A = P.width * P.height * 0.85, Cd = 0.35;
    const vel = this.vel;
    const sp = Math.hypot(vel[0], vel[1], vel[2]);
    if (sp > 0.1) {
      const a = (0.5 * 1.2 * Cd * A * sp * sp) / this.body.mass; // m/s²
      const k = Math.min(1, (a * dt) / sp);
      const W = this.world;
      for (let i = this.body.n0; i < this.body.n0 + this.body.nn; i++) {
        W.vx[i] -= vel[0] * k; W.vy[i] -= vel[1] * k; W.vz[i] -= vel[2] * k;
      }
    }
  }

  /** Damage ratio 0..1 from plastic deformation and broken beams. */
  damage() {
    const W = this.world, b = this.body;
    let acc = 0;
    for (let k = b.b0; k < b.b0 + b.nb; k++) {
      if (!W.alive[k]) { acc += 0.3; continue; }
      acc += Math.min(0.3, Math.abs(W.rest[k] - W.rest0[k]) / W.rest0[k]);
    }
    return Math.min(1, (acc / b.nb) * 12);
  }
}
