// WGSL compute kernels for the GPU soft-body solver. Same XPBD model as the
// CPU path in World.js (see comments there); one substep =
//   body   : one workgroup per awake body: integrate → beams colour by colour
//            (Gauss–Seidel, storageBarrier between colours) → ground/ramp/tyres
//   detect : one thread per querying node: deepest node-vs-triangle contact,
//            counts contacts per node for mass splitting
//   solve  : apply contacts (mass-split XPBD, momentum conserving) into
//            fixed-point atomic accumulators
//   finish : one thread per node: apply accumulators, derive velocities
//
// Positions are stored relative to an integer per-body origin so f32 keeps
// ~1 µm precision anywhere in the world.

export const MAX_BOXES = 64;
export const BODY_WG = 128;
export const SHARED_NODES = 1000; // bodies up to this size solve beams in workgroup memory (32 KB)
export const WG = 64;
export const K = 16; // candidate triangles kept per contact query

const common = /* wgsl */ `
struct Node { pos: vec4f, prev: vec4f, vel: vec4f, info: vec4i };
// pos.w = effective inverse mass (0 = pinned or asleep), prev.w = radius,
// vel.w = friction, info = (body slot, wheel index or -1, 0, 0)
struct Box { c: vec4f, h: vec4f, c0: vec4f, c1: vec4f, c2: vec4f };
struct Params {
  dt: f32, invDt: f32, invDt2: f32, gravity: f32,
  depen: f32, groundMu: f32, maxSpeed: f32, fix: f32,
  nQueries: u32, nNodes: u32, nBoxes: u32, nBodies: u32,
  nTris: u32, K: u32, sweepT: f32, bigOff: u32,
  boxes: array<Box, ${MAX_BOXES}>,
};
@group(0) @binding(0) var<uniform> P: Params;
`;

const body = common + /* wgsl */ `
struct Beam { a: u32, b: u32, rest0: f32, comp: f32, yieldS: f32, breakS: f32, damp: f32, pad: f32 };
struct Wheel { dir: vec4f, p: vec4f, n: vec4f, s: vec4f };
// dir = (rolling dir, drive N), p = (brake, grip), n = (contact normal, load), s = (contact, normal force)

@group(0) @binding(1) var<storage, read_write> nodes: array<Node>;
@group(0) @binding(2) var<storage, read> beams: array<Beam>;
@group(0) @binding(3) var<storage, read_write> bstate: array<vec2f>; // (rest length, alive)
@group(0) @binding(4) var<storage, read> topo: array<u32>;
@group(0) @binding(5) var<storage, read> bodyList: array<vec4u>; // (n0, nn, colour table, nColours)
@group(0) @binding(6) var<storage, read_write> wheels: array<Wheel>;
@group(0) @binding(7) var<storage, read> origins: array<vec4f>;

const WGS: u32 = ${BODY_WG}u;
var<workgroup> wb: vec4u;

fn tireDrive(k: u32, w: f32) -> vec3f {
  let wh = wheels[k];
  var nf = 0.0;
  if (wh.s.x > 0.0) { nf = wh.n.w / (w * P.dt * P.dt); }
  wheels[k].s.y = nf;
  if (wh.s.x == 0.0 || wh.dir.w == 0.0) { return vec3f(0.0); }
  let n = wh.n.xyz;
  let d = wh.dir.xyz - dot(wh.dir.xyz, n) * n;
  let dl = length(d);
  if (dl < 1e-6) { return vec3f(0.0); }
  let fmax = P.groundMu * wh.p.y * nf;
  return d * (clamp(wh.dir.w, -fmax, fmax) / dl);
}

fn solveBeam(k: u32) {
  let st = bstate[k];
  if (st.y == 0.0) { return; }
  let bm = beams[k];
  let pa = nodes[bm.a].pos;
  let pb = nodes[bm.b].pos;
  let ws = pa.w + pb.w;
  if (ws == 0.0) { return; }
  var d = pa.xyz - pb.xyz;
  let len = length(d);
  if (len < 1e-9) { return; }
  d = d / len;
  let at = bm.comp * P.invDt2;
  let L0 = bm.rest0;
  var rest = st.x;
  var dl = -(len - rest) / (ws + at);
  // plasticity first: elastic strain beyond yield flows into the rest length
  let strain = -dl * at / L0;
  let ys = bm.yieldS;
  if (strain > ys || strain < -ys) {
    if (strain > bm.breakS) { bstate[k] = vec2f(rest, 0.0); return; }
    var r = rest + select(strain + ys, strain - ys, strain > 0.0) * L0;
    if (r - L0 > bm.breakS * L0) { bstate[k] = vec2f(rest, 0.0); return; }
    r = max(r, 0.15 * L0);
    rest = r;
    dl = -(len - r) / (ws + at);
    bstate[k] = vec2f(rest, 1.0);
  }
  let rv = dot((pa.xyz - nodes[bm.a].prev.xyz) - (pb.xyz - nodes[bm.b].prev.xyz), d);
  let s = dl - bm.damp * rv / ws;
  nodes[bm.a].pos = vec4f(pa.xyz + pa.w * s * d, pa.w);
  nodes[bm.b].pos = vec4f(pb.xyz - pb.w * s * d, pb.w);
}

// Coulomb friction against static geometry, or the tyre model for wheels.
fn friction(x: vec3f, pv: vec3f, n: vec3f, pen: f32, muS: f32, wi: i32) -> vec3f {
  let d = x - pv;
  let t = d - dot(d, n) * n;
  if (wi >= 0) {
    let k = u32(wi);
    wheels[k].s.x = 1.0;
    wheels[k].n = vec4f(n, wheels[k].n.w + pen);
    let wh = wheels[k];
    var f = wh.dir.xyz - dot(wh.dir.xyz, n) * n;
    let fl = length(f);
    if (fl < 1e-6) { return x; }
    f = f / fl;
    let l = cross(n, f);
    var cl = -dot(t, l);
    var co = -dot(t, f) * min(1.0, wh.p.x + 0.0008);
    let lim = muS * wh.p.y * pen;
    let mag = sqrt(cl * cl + co * co);
    if (mag > lim) { let s = lim / mag; cl *= s; co *= s; }
    return x + cl * l + co * f;
  }
  let tl = length(t);
  if (tl < 1e-12) { return x; }
  let lim = muS * pen;
  var s = 1.0;
  if (tl > lim) { s = lim / tl; }
  return x - t * s;
}

fn sgn(v: f32) -> f32 { return select(-1.0, 1.0, v >= 0.0); }

struct XP { x: vec3f, pv: vec3f };

// ground plane, static boxes and tyre friction for one node
fn contactNode(nd: Node, xIn: vec3f, pvIn: vec3f) -> XP {
  let wi = nd.info.y;
  var x = xIn;
  var pv = pvIn;
  let r = nd.prev.w;
  let mu = nd.vel.w;
  // ground plane y = 0 (origins have y = 0)
  let pen = r - x.y;
  if (pen > 0.0) {
    x.y += pen;
    let allowed = max(0.0, pv.y - (x.y - pen)) + P.depen;
    if (pen > allowed) { pv.y += pen - allowed; }
    x = friction(x, pv, vec3f(0.0, 1.0, 0.0), pen, min(P.groundMu, mu * 1.2), wi);
  }
  // static oriented boxes (ramps)
  if (P.nBoxes > 0u) {
    let o = origins[nd.info.x].xyz;
    for (var bi = 0u; bi < P.nBoxes; bi++) {
      let bx = P.boxes[bi];
      let d = (o - bx.c.xyz) + x;
      let lim = bx.h.w + r;
      if (dot(d, d) > lim * lim) { continue; }
      let l = vec3f(dot(bx.c0.xyz, d), dot(bx.c1.xyz, d), dot(bx.c2.xyz, d));
      let h = bx.h.xyz;
      var nl = l - clamp(l, -h, h);
      let dd = length(nl);
      var pn = 0.0;
      if (dd > 1e-7) {
        if (dd >= r) { continue; }
        pn = r - dd;
        nl = nl / dd;
      } else {
        let e = h - abs(l);
        nl = vec3f(0.0);
        if (e.x <= e.y && e.x <= e.z) { nl.x = sgn(l.x); pn = e.x + r; }
        else if (e.y <= e.z) { nl.y = sgn(l.y); pn = e.y + r; }
        else { nl.z = sgn(l.z); pn = e.z + r; }
      }
      let n = bx.c0.xyz * nl.x + bx.c1.xyz * nl.y + bx.c2.xyz * nl.z;
      x += n * pn;
      let approach = -dot(x - pv, n) + pn;
      let excess = pn - max(0.0, approach) - P.depen;
      if (excess > 0.0) { pv += n * excess; }
      x = friction(x, pv, n, pn, min(bx.c.w, mu * 1.2), wi);
    }
  }
  return XP(x, pv);
}

fn resetWheel(wi: i32) {
  if (wi >= 0) { wheels[u32(wi)].s.x = 0.0; wheels[u32(wi)].n.w = 0.0; }
}

fn staticContacts(i: u32) {
  let nd = nodes[i];
  resetWheel(nd.info.y);
  if (nd.pos.w == 0.0) { return; }
  let res = contactNode(nd, nd.pos.xyz, nd.prev.xyz);
  nodes[i].pos = vec4f(res.x, nd.pos.w);
  nodes[i].prev = vec4f(res.pv, nd.prev.w);
}

// integrate one node (gravity + tyre drive); returns the new node record
fn integrate(ndIn: Node) -> Node {
  var nd = ndIn;
  let w = nd.pos.w;
  nd.prev = vec4f(nd.pos.xyz, nd.prev.w);
  if (w > 0.0) {
    var f = vec3f(0.0);
    if (nd.info.y >= 0) { f = tireDrive(u32(nd.info.y), w); }
    let v = nd.vel.xyz + (vec3f(0.0, P.gravity, 0.0) + f * w) * P.dt;
    nd.vel = vec4f(v, nd.vel.w);
    nd.pos = vec4f(nd.pos.xyz + v * P.dt, w);
  }
  return nd;
}

// ---- shared-memory path: the body's positions live in workgroup memory
var<workgroup> sp: array<vec4f, ${SHARED_NODES}>; // pos, inverse mass
var<workgroup> spr: array<vec4f, ${SHARED_NODES}>; // prev pos

fn solveBeamS(k: u32, n0: u32) {
  let st = bstate[k];
  if (st.y == 0.0) { return; }
  let bm = beams[k];
  let a = bm.a - n0;
  let b = bm.b - n0;
  let pa = sp[a];
  let pb = sp[b];
  let ws = pa.w + pb.w;
  if (ws == 0.0) { return; }
  var d = pa.xyz - pb.xyz;
  let len = length(d);
  if (len < 1e-9) { return; }
  d = d / len;
  let at = bm.comp * P.invDt2;
  let L0 = bm.rest0;
  var rest = st.x;
  var dl = -(len - rest) / (ws + at);
  let strain = -dl * at / L0;
  let ys = bm.yieldS;
  if (strain > ys || strain < -ys) {
    if (strain > bm.breakS) { bstate[k] = vec2f(rest, 0.0); return; }
    var r = rest + select(strain + ys, strain - ys, strain > 0.0) * L0;
    if (r - L0 > bm.breakS * L0) { bstate[k] = vec2f(rest, 0.0); return; }
    r = max(r, 0.15 * L0);
    rest = r;
    dl = -(len - r) / (ws + at);
    bstate[k] = vec2f(rest, 1.0);
  }
  let rv = dot((pa.xyz - spr[a].xyz) - (pb.xyz - spr[b].xyz), d);
  let s = dl - bm.damp * rv / ws;
  sp[a] = vec4f(pa.xyz + pa.w * s * d, pa.w);
  sp[b] = vec4f(pb.xyz - pb.w * s * d, pb.w);
}

@compute @workgroup_size(${BODY_WG})
fn shared_main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  if (lid == 0u) { wb = bodyList[wid.x]; }
  let rec = workgroupUniformLoad(&wb);
  let n0 = rec.x;
  for (var l = lid; l < rec.y; l += WGS) {
    let nd = integrate(nodes[n0 + l]);
    nodes[n0 + l].vel = nd.vel;
    sp[l] = nd.pos;
    spr[l] = nd.prev;
  }
  workgroupBarrier();
  for (var c = 0u; c < rec.w; c++) {
    let s = topo[rec.z + c];
    let e = topo[rec.z + c + 1u];
    for (var q = s + lid; q < e; q += WGS) { solveBeamS(topo[q], n0); }
    workgroupBarrier();
  }
  for (var l = lid; l < rec.y; l += WGS) {
    let i = n0 + l;
    let nd = nodes[i];
    resetWheel(nd.info.y);
    var x = sp[l].xyz;
    var pv = spr[l].xyz;
    if (sp[l].w > 0.0) { let res = contactNode(nd, x, pv); x = res.x; pv = res.pv; }
    nodes[i].pos = vec4f(x, sp[l].w);
    nodes[i].prev = vec4f(pv, nd.prev.w);
  }
}

@compute @workgroup_size(${BODY_WG})
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  if (lid == 0u) { wb = bodyList[P.bigOff + wid.x]; }
  let rec = workgroupUniformLoad(&wb);
  let n1 = rec.x + rec.y;
  for (var i = rec.x + lid; i < n1; i += WGS) { nodes[i] = integrate(nodes[i]); }
  storageBarrier();
  for (var c = 0u; c < rec.w; c++) {
    let s = topo[rec.z + c];
    let e = topo[rec.z + c + 1u];
    for (var q = s + lid; q < e; q += WGS) { solveBeam(topo[q]); }
    storageBarrier();
  }
  for (var i = rec.x + lid; i < n1; i += WGS) { staticContacts(i); }
}
`;

const contactCommon = common + /* wgsl */ `
@group(0) @binding(1) var<storage, read> nodes: array<Node>;
@group(0) @binding(2) var<storage, read> tris: array<vec4u>; // (a, b, c, depth bits; depth < 0 = hidden)
@group(0) @binding(3) var<storage, read> queries: array<vec4u>; // (node, tri start, tri end, tri body slot)
`;

const detect = contactCommon + /* wgsl */ `
@group(0) @binding(4) var<storage, read> origins: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> contacts: array<vec4f>; // (normal, C), (bary, tri or -1)
@group(0) @binding(6) var<storage, read_write> acc: array<atomic<i32>>; // per node: dx dy dz dpx dpy dpz count -
@group(0) @binding(7) var<storage, read> cand: array<u32>; // per query: count, K triangle indices

struct CP { b: vec3f, interior: bool };

// closest point on triangle (Ericson, RTCD 5.1.5) as barycentric weights
fn closest(ab: vec3f, ac: vec3f, ap: vec3f, bp: vec3f, cp: vec3f) -> CP {
  let d1 = dot(ab, ap); let d2 = dot(ac, ap);
  if (d1 <= 0.0 && d2 <= 0.0) { return CP(vec3f(1.0, 0.0, 0.0), false); }
  let d3 = dot(ab, bp); let d4 = dot(ac, bp);
  if (d3 >= 0.0 && d4 <= d3) { return CP(vec3f(0.0, 1.0, 0.0), false); }
  let vc = d1 * d4 - d3 * d2;
  if (vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0) { let s = d1 / (d1 - d3); return CP(vec3f(1.0 - s, s, 0.0), false); }
  let d5 = dot(ab, cp); let d6 = dot(ac, cp);
  if (d6 >= 0.0 && d5 <= d6) { return CP(vec3f(0.0, 0.0, 1.0), false); }
  let vb = d5 * d2 - d1 * d6;
  if (vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0) { let s = d2 / (d2 - d6); return CP(vec3f(1.0 - s, 0.0, s), false); }
  let va = d3 * d6 - d5 * d4;
  if (va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0) {
    let s = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    return CP(vec3f(0.0, 1.0 - s, s), false);
  }
  let den = 1.0 / (va + vb + vc);
  let v = vb * den; let w = vc * den;
  return CP(vec3f(1.0 - v - w, v, w), true);
}

@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let q = gid.x;
  if (q >= P.nQueries) { return; }
  let qq = queries[q];
  let i = qq.x;
  let ni = nodes[i];
  let off = origins[qq.w].xyz - origins[ni.info.x].xyz;
  let base = q * (P.K + 1u);
  let nc = cand[base];
  let p = ni.pos.xyz;
  let r = ni.prev.w;
  var bestC = 0.0;
  var bestT = -1.0;
  var bb = vec3f(0.0);
  var bn = vec3f(0.0);
  for (var k = 0u; k < nc; k++) {
    let t = cand[base + 1u + k];
    let tr = tris[t];
    let A = nodes[tr.x].pos.xyz + off;
    let B = nodes[tr.y].pos.xyz + off;
    let Cc = nodes[tr.z].pos.xyz + off;
    let ab = B - A; let ac = Cc - A; let ap = p - A;
    var n = cross(ab, ac);
    let nl = length(n);
    if (nl < 1e-12) { continue; }
    n = n / nl;
    let sd = dot(ap, n);
    if (sd > r) { continue; }
    let cp = closest(ab, ac, ap, p - B, p - Cc);
    var cn = n;
    var dist = sd;
    if (cp.interior) {
      if (sd < -bitcast<f32>(tr.w)) { continue; }
    } else {
      if (sd < 0.0) { continue; }
      let ev = p - (A + ab * cp.b.y + ac * cp.b.z);
      dist = length(ev);
      if (dist >= r || dist < 1e-9) { continue; }
      cn = ev / dist;
    }
    let C = dist - r;
    if (C < bestC) { bestC = C; bestT = f32(t); bb = cp.b; bn = cn; }
  }
  contacts[q * 2u] = vec4f(bn, bestC);
  contacts[q * 2u + 1u] = vec4f(bb, bestT);
  if (bestT < 0.0) { return; }
  // contact counts per node -> mass splitting in the solve pass
  if (ni.pos.w > 0.0) { atomicAdd(&acc[i * 8u + 6u], 1); }
  let tr = tris[u32(bestT)];
  if (bb.x > 0.0 && nodes[tr.x].pos.w > 0.0) { atomicAdd(&acc[tr.x * 8u + 6u], 1); }
  if (bb.y > 0.0 && nodes[tr.y].pos.w > 0.0) { atomicAdd(&acc[tr.y * 8u + 6u], 1); }
  if (bb.z > 0.0 && nodes[tr.z].pos.w > 0.0) { atomicAdd(&acc[tr.z * 8u + 6u], 1); }
}
`;

const solve = contactCommon + /* wgsl */ `
@group(0) @binding(5) var<storage, read> contacts: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> acc: array<atomic<i32>>;

fn cnt(n: u32) -> f32 { return f32(max(1, atomicLoad(&acc[n * 8u + 6u]))); }
fn add(n: u32, o: u32, v: vec3f) {
  let b = n * 8u + o;
  atomicAdd(&acc[b], i32(round(v.x * P.fix)));
  atomicAdd(&acc[b + 1u], i32(round(v.y * P.fix)));
  atomicAdd(&acc[b + 2u], i32(round(v.z * P.fix)));
}

@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let q = gid.x;
  if (q >= P.nQueries) { return; }
  let c1 = contacts[q * 2u + 1u];
  if (c1.w < 0.0) { return; }
  let c0 = contacts[q * 2u];
  let i = queries[q].x;
  let tr = tris[u32(c1.w)];
  let ni = nodes[i]; let na = nodes[tr.x]; let nb = nodes[tr.y]; let nc = nodes[tr.z];
  let wi = ni.pos.w; let wa = na.pos.w; let wb = nb.pos.w; let wc = nc.pos.w;
  let u = c1.x; let v = c1.y; let ww = c1.z;
  // mass splitting: a node in k contacts acts with k× inverse mass in each
  let wsum = wi * cnt(i) + u * u * wa * cnt(tr.x) + v * v * wb * cnt(tr.y) + ww * ww * wc * cnt(tr.z);
  if (wsum == 0.0) { return; }
  let n = c0.xyz;
  let C = c0.w;
  let dl = -C / wsum;
  // relative displacement this substep (before correction)
  let rd = (ni.pos.xyz - ni.prev.xyz) - (u * (na.pos.xyz - na.prev.xyz) + v * (nb.pos.xyz - nb.prev.xyz) + ww * (nc.pos.xyz - nc.prev.xyz));
  let appr = -dot(rd, n);
  var Di = n * (wi * dl);
  var Dt = -n * dl; // per unit (bary · w) for triangle nodes
  // remove velocity from resolving pre-existing overlap (beyond approach + MAX_DEPEN)
  let ex = (-C - max(0.0, appr) - P.depen) / wsum;
  // friction from the tangential relative displacement
  var tv = rd - dot(rd, n) * n;
  let tl = length(tv);
  if (tl > 1e-12) {
    let dlt = min(tl / wsum, min(ni.vel.w, na.vel.w) * dl);
    tv = tv * (dlt / tl);
    Di -= wi * tv;
    Dt += tv;
  }
  if (wi > 0.0) { add(i, 0u, Di); if (ex > 0.0) { add(i, 3u, n * (wi * ex)); } }
  if (wa > 0.0 && u > 0.0) { add(tr.x, 0u, Dt * (u * wa)); if (ex > 0.0) { add(tr.x, 3u, n * (-u * wa * ex)); } }
  if (wb > 0.0 && v > 0.0) { add(tr.y, 0u, Dt * (v * wb)); if (ex > 0.0) { add(tr.y, 3u, n * (-v * wb * ex)); } }
  if (wc > 0.0 && ww > 0.0) { add(tr.z, 0u, Dt * (ww * wc)); if (ex > 0.0) { add(tr.z, 3u, n * (-ww * wc * ex)); } }
}
`;


// Broad phase on the GPU, every few substeps: per-triangle swept bounds and
// plane, then per query the K nearest candidate triangles of the other body.
const triBox = common + /* wgsl */ `
@group(0) @binding(1) var<storage, read> nodes: array<Node>;
@group(0) @binding(2) var<storage, read> tris: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> tbox: array<vec4f>; // min (w = depth, <0 hidden), max (w = sweep), plane

@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let t = gid.x;
  if (t >= P.nTris) { return; }
  let tr = tris[t];
  let a = nodes[tr.x]; let b = nodes[tr.y]; let c = nodes[tr.z];
  let sw = max(length(a.vel.xyz), max(length(b.vel.xyz), length(c.vel.xyz))) * P.sweepT + 0.01;
  var n = cross(b.pos.xyz - a.pos.xyz, c.pos.xyz - a.pos.xyz);
  let nl = length(n);
  if (nl > 1e-12) { n = n / nl; } else { n = vec3f(0.0); }
  tbox[t * 3u] = vec4f(min(a.pos.xyz, min(b.pos.xyz, c.pos.xyz)), bitcast<f32>(tr.w));
  tbox[t * 3u + 1u] = vec4f(max(a.pos.xyz, max(b.pos.xyz, c.pos.xyz)), sw);
  tbox[t * 3u + 2u] = vec4f(n, dot(n, a.pos.xyz));
}
`;

const collect = common + /* wgsl */ `
@group(0) @binding(1) var<storage, read> nodes: array<Node>;
@group(0) @binding(3) var<storage, read> queries: array<vec4u>;
@group(0) @binding(4) var<storage, read> origins: array<vec4f>;
@group(0) @binding(5) var<storage, read> tbox: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> cand: array<u32>;

@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let q = gid.x;
  if (q >= P.nQueries) { return; }
  let qq = queries[q];
  let nd = nodes[qq.x];
  // node position in the triangle body's frame, swept radius
  let p = nd.pos.xyz + (origins[nd.info.x].xyz - origins[qq.w].xyz);
  let ri = nd.prev.w + length(nd.vel.xyz) * P.sweepT + 0.01;
  let base = q * (P.K + 1u);
  var n = 0u;
  var worst = 0.0;
  var worstK = 0u;
  var keys: array<f32, ${K}>;
  for (var t = qq.y; t < qq.z; t++) {
    let lo = tbox[t * 3u];
    if (lo.w < 0.0) { continue; }
    let hi = tbox[t * 3u + 1u];
    let rp = ri + hi.w;
    let dv = max(lo.xyz - p, p - hi.xyz);
    if (dv.x > rp || dv.y > rp || dv.z > rp) { continue; }
    let pl = tbox[t * 3u + 2u];
    let sd = dot(pl.xyz, p) - pl.w;
    if (sd > rp || sd < -(lo.w + rp)) { continue; }
    let dc = max(dv, vec3f(0.0));
    let key = dot(dc, dc) + sd * sd * 0.01;
    if (n < P.K) {
      keys[n] = key; cand[base + 1u + n] = t;
      if (n == 0u || key > worst) { worst = key; worstK = n; }
      n++;
    } else if (key < worst) {
      keys[worstK] = key; cand[base + 1u + worstK] = t;
      worst = keys[0]; worstK = 0u;
      for (var k = 1u; k < P.K; k++) { if (keys[k] > worst) { worst = keys[k]; worstK = k; } }
    }
  }
  cand[base] = n;
}
`;
// one workgroup per awake body (sleepers never receive contact corrections)
const finish = common + /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> nodes: array<Node>;
@group(0) @binding(2) var<storage, read_write> acc: array<atomic<i32>>;
@group(0) @binding(3) var<storage, read> bodyList: array<vec4u>;

@compute @workgroup_size(${WG})
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  let rec = bodyList[wid.x];
  for (var i = rec.x + lid; i < rec.x + rec.y; i += ${WG}u) {
    let b = i * 8u;
    let w = nodes[i].pos.w;
    if (w > 0.0) {
      let inv = 1.0 / P.fix;
      let dx = vec3f(f32(atomicLoad(&acc[b])), f32(atomicLoad(&acc[b + 1u])), f32(atomicLoad(&acc[b + 2u]))) * inv;
      let dp = vec3f(f32(atomicLoad(&acc[b + 3u])), f32(atomicLoad(&acc[b + 4u])), f32(atomicLoad(&acc[b + 5u]))) * inv;
      var nd = nodes[i];
      let x = nd.pos.xyz + dx;
      let pv = nd.prev.xyz + dp;
      var v = (x - pv) * P.invDt;
      let s2 = dot(v, v);
      if (s2 > P.maxSpeed * P.maxSpeed) { v = v * (P.maxSpeed / sqrt(s2)); }
      nd.pos = vec4f(x, w);
      nd.prev = vec4f(pv, nd.prev.w);
      nd.vel = vec4f(v, nd.vel.w);
      nodes[i] = nd;
      for (var k = 0u; k < 8u; k++) { atomicStore(&acc[b + k], 0); }
    }
  }
}
`;

export const SHADERS = { body, triBox, collect, detect, solve, finish };
