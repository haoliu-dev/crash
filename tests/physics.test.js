import { World } from '../src/physics/World.js';
import { buildVehicle, VEHICLE_PRESETS, buildConcreteWall, buildDummy, buildBrickWall } from '../src/physics/builders.js';
import { Vehicle } from '../src/physics/Vehicle.js';
import { GpuSolver } from '../src/physics/gpu/GpuSolver.js';

// `deno run -A tests/physics.test.js --gpu` runs the same checks on the WebGPU solver
const args = globalThis.Deno?.args ?? globalThis.process?.argv ?? [];
const solver = args.includes('--gpu') ? await GpuSolver.create() : null;
if (args.includes('--gpu') && !solver) { console.log('FAIL no WebGPU'); globalThis.Deno?.exit(1); }
console.log(`backend: ${solver ? 'GPU' : 'CPU'}`);

const dt = 1 / 60;
async function run(world, secs, each) { world.gpu = solver; const n = Math.round(secs / dt); for (let i = 0; i < n; i++) { each && each(i * dt); await world.stepAsync(dt); } }
let fails = 0;
const check = (name, ok, info) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${info ?? ''}`); if (!ok) fails++; };

// 1. car rests on its wheels
{
  const w = new World();
  const body = buildVehicle(w, VEHICLE_PRESETS['轿车'], { position: [0, 0.05, 0], yaw: 0 });
  const car = new Vehicle(w, body);
  console.log('car nodes', body.nn, 'beams', body.nb, 'tris', body.nt);
  const t0 = performance.now();
  await run(w, 3, () => car.update(dt));
  const ms = (performance.now() - t0) / 180;
  car.updateFrame();
  const v = w.bodyVelocity(body);
  check('car settles', Math.hypot(...v) < 0.05, `v=${Math.hypot(...v).toFixed(3)} refY=${car.frame.pos[1].toFixed(3)} ms/frame=${ms.toFixed(2)}`);
  check('car upright', car.frame.up[1] > 0.98, `up=${car.frame.up.map(x=>x.toFixed(2))}`);
  check('car not damaged at rest', car.damage() < 0.02, `dmg=${car.damage().toFixed(3)}`);
  // 2. drive forward
  car.input.throttle = 1;
  await run(w, 5, () => car.update(dt));
  car.updateFrame();
  check('car accelerates', car.speed > 15, `speed=${(car.speed*3.6).toFixed(1)} km/h pos=${car.frame.pos.map(x=>x.toFixed(1))} dmg=${car.damage().toFixed(3)}`);
  car.input.throttle = 0; car.input.steer = 1;
  await run(w, 2, () => car.update(dt));
  car.updateFrame();
  check('car turns', Math.abs(car.frame.fwd[2]) > 0.3, `fwd=${car.frame.fwd.map(x=>x.toFixed(2))} up=${car.frame.up[1].toFixed(2)}`);
  car.input.steer = 0; car.input.brake = 1;
  let minSpeed = 1e9, tStop = -1;
  await run(w, 4, (t) => { car.update(dt); car.updateFrame(); if (Math.abs(car.speed) < minSpeed) { minSpeed = Math.abs(car.speed); if (minSpeed < 0.5 && tStop < 0) tStop = t; } });
  check('car brakes to stop', minSpeed < 0.5, `minSpeed=${minSpeed.toFixed(2)} t=${tStop.toFixed(2)}s`);
}

// 3. crash into wall at 50 km/h: deforms, momentum goes to wall, no explosion
{
  const w = new World();
  const body = buildVehicle(w, VEHICLE_PRESETS['轿车'], { position: [0, 0.05, 0], yaw: 0, velocity: [50 / 3.6, 0, 0] });
  const car = new Vehicle(w, body);
  buildConcreteWall(w, { position: [8, 0, 0], yaw: Math.PI / 2 }, { strength: 3 });
  let maxV = 0;
  const t0 = performance.now();
  await run(w, 2.5, () => { car.update(dt); for (let i = 0; i < w.nNodes; i++) maxV = Math.max(maxV, Math.hypot(w.vx[i], w.vy[i], w.vz[i])); });
  const ms = (performance.now() - t0) / 150;
  car.updateFrame();
  check('car stopped by wall', car.frame.pos[0] < 8 && Math.abs(car.speed) < 3, `x=${car.frame.pos[0].toFixed(2)} speed=${car.speed.toFixed(2)} maxV=${maxV.toFixed(1)} ms/frame=${ms.toFixed(2)} pairs=${w.stats.pairs}`);
  check('car crumpled', car.damage() > 0.05, `dmg=${car.damage().toFixed(3)} broken=${body.broken}`);
  let minX = 1e9, maxX = -1e9;
  for (let i = body.n0; i < body.n0 + body.nn; i++) { minX = Math.min(minX, w.x[i]); maxX = Math.max(maxX, w.x[i]); }
  check('length reduced', maxX - minX < 4.4, `len=${(maxX-minX).toFixed(2)}`);
}

// 4. momentum conservation in free-space collision (gravity off)
{
  const w = new World(); w.gravity = 0;
  const a = buildVehicle(w, VEHICLE_PRESETS['轿车'], { position: [-4, 6, 0], yaw: 0, velocity: [15, 0, 0] });
  const b = buildVehicle(w, VEHICLE_PRESETS['微型车'], { position: [4, 6, 0.4], yaw: Math.PI, velocity: [-10, 0, 0] });
  const p0 = w.momentum();
  await run(w, 1.5);
  const p1 = w.momentum();
  check('momentum conserved', Math.abs(p1.mx - p0.mx) / Math.abs(p0.mx) < 0.02 && Math.abs(p1.mz) < 0.02 * Math.abs(p0.mx), `p0=${p0.mx.toFixed(0)} p1=${p1.mx.toFixed(0)},${p1.my.toFixed(0)},${p1.mz.toFixed(0)} KE ${p0.ke.toFixed(0)}→${p1.ke.toFixed(0)}`);
  const va = w.bodyVelocity(a), vb = w.bodyVelocity(b);
  check('bodies interacted', va[0] < 10 && vb[0] > -8, `va=${va[0].toFixed(2)} vb=${vb[0].toFixed(2)}`);
}

// 5. dummy stands, brick wall stable
{
  const w = new World();
  const d = buildDummy(w, { position: [0, 0, 0], yaw: 0 });
  buildBrickWall(w, { position: [5, 0, 0], yaw: 0 });
  const t0 = performance.now();
  await run(w, 3);
  const ms = (performance.now() - t0) / 180;
  let top = 0; for (let i = d.n0; i < d.n0 + d.nn; i++) top = Math.max(top, w.y[i]);
  check('dummy stands', top > 1.6, `head=${top.toFixed(2)} nodes=${d.nn}`);
  const m = w.momentum();
  check('brick wall at rest', m.ke < 5, `KE=${m.ke.toFixed(2)} ms/frame=${ms.toFixed(2)} pairs=${w.stats.pairs}`);
}
// 6. building stands under its own weight; sleeping kicks in
{
  const { buildBuilding } = await import('../src/physics/builders.js');
  const w = new World();
  const b = buildBuilding(w, { position: [0, 0, 0], yaw: 0 });
  await run(w, 3);
  check('building intact at rest', b.broken === 0, `broken=${b.broken} beams=${b.nb}`);
  check('building asleep', w.isSleeping(b), `awake=${w.stats.awake}`);
}
// 7. moving car wakes a sleeping brick wall and knocks bricks over
{
  const w = new World();
  const bricks = buildBrickWall(w, { position: [10, 0, 0], yaw: Math.PI / 2 }, { cols: 6, rows: 5 });
  await run(w, 2);
  check('wall asleep before impact', bricks.every((b) => w.isSleeping(b)), `awake=${w.stats.awake}`);
  const body = buildVehicle(w, VEHICLE_PRESETS['轿车'], { position: [-10, 0.05, 0], yaw: 0, velocity: [40 / 3.6, 0, 0] });
  const t0 = performance.now();
  await run(w, 3);
  const ms = (performance.now() - t0) / 180;
  const moved = bricks.filter((b) => Math.abs(w.bodyCenter(b)[0] - 10) > 0.5).length;
  let minY = 1e9; for (let i = 0; i < w.nNodes; i++) minY = Math.min(minY, w.y[i]);
  check('bricks knocked over', moved >= 4, `moved=${moved}/${bricks.length} ms/frame=${ms.toFixed(2)}`);
  check('nothing tunneled below ground', minY > -0.05, `minY=${minY.toFixed(3)}`);
}
// 7. every obstacle type stands where it is placed (no sagging / collapse),
//    including an oversized pillar
{
  const { Simulation, OBSTACLE_TYPES } = await import('../src/physics/Simulation.js');
  const cases = OBSTACLE_TYPES.filter((t) => t !== '跳台').map((t) => [t, {}]);
  cases.push(['水泥柱', { width: 3, height: 4 }]);
  const bad = [];
  for (const [type, o] of cases) {
    const sim = new Simulation();
    sim.world.sleepEnabled = false;
    const bodies = sim.spawnObstacle(type, { position: [0, 0, 0], yaw: 0.3 }, o);
    const W = sim.world;
    const top = () => { let hi = -1e9; for (const b of bodies) for (let i = b.n0; i < b.n0 + b.nn; i++) hi = Math.max(hi, W.y[i]); return hi; };
    const h0 = top();
    await run(W, 3, () => sim._preStep(dt));
    const h1 = top();
    if (h0 - h1 > 0.06) bad.push(`${type}${o.width ? `(${o.width}×${o.height})` : ''} ${h0.toFixed(2)}→${h1.toFixed(2)}`);
  }
  check('obstacles keep their height', bad.length === 0, bad.join(', ') || `${cases.length} types`);
}
console.log(fails ? `${fails} FAILED` : 'ALL PASS');
(globalThis.Deno ?? globalThis.process).exit(fails ? 1 : 0);
