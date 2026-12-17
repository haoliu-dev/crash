// Dev-only benchmark: /bench.html?gpu=1&frames=300&scene=游乐场
import { Simulation } from './physics/Simulation.js';
import { SCENES as PRESET_SCENES, makeSceneAPI } from './scenes.js';
let SCENES = PRESET_SCENES;
import { VEHICLE_PRESETS } from './physics/builders.js';
import { GpuSolver } from './physics/gpu/GpuSolver.js';

const q = new URLSearchParams(location.search);
const out = document.getElementById('out');
const frames = +(q.get('frames') || 300);
const solver = q.get('gpu') === '1' ? await GpuSolver.create() : null;
if (solver && q.get('skip')) for (const k of q.get('skip').split(',')) solver.skip[k] = true;
if (q.get('substeps')) globalThis.__substeps = +q.get('substeps');
const lines = [`backend ${solver ? 'GPU' : 'CPU'} skip ${q.get('skip') || '-'} substeps ${q.get('substeps') || 16}`];
// stress=N: N cars in two rows driving head-on into each other
const stress = +(q.get('stress') || 0);
if (stress) SCENES = { [`stress${stress}`]: { build: (api) => {
  for (let k = 0; k < stress; k++) {
    const row = k % 2, x = Math.floor(k / 2) * 3.2 - stress * 0.8;
    api.V('轿车', x, row ? 25 : -25, row ? 90 : -90, { ai: true, speed: 60 });
  }
} } };
const names = q.get('scene') ? [q.get('scene')] : Object.keys(SCENES);
for (const name of names) {
  const sim = new Simulation();
  sim.world.gpu = solver;
  if (globalThis.__substeps) sim.world.substeps = globalThis.__substeps;
  const proxy = { spawnVehicle: (p, pl, o) => sim.spawnVehicle(p, pl, o), spawnObstacle: (t, pl, o) => sim.spawnObstacle(t, pl, o) };
  SCENES[name].build(makeSceneAPI(proxy, () => ({ ...VEHICLE_PRESETS['轿车'] })));
  sim.playerInput = { throttle: 1, brake: 0, steer: 0, handbrake: 0 };
  if (solver) solver.prof = { prep: 0, wait: 0, post: 0, n: 0 };
  const times = [];
  for (let i = 0; i < frames; i++) { const t = performance.now(); await sim.stepAsync(1 / 60); sim.snapshot(); times.push(performance.now() - t); }
  times.sort((a, b) => a - b);
  const W = sim.world, f = (p) => times[Math.floor(p * (frames - 1))].toFixed(1);
  lines.push(`${name.padEnd(6)} nodes ${W.nNodes} beams ${W.nBeams} | median ${f(0.5)} p95 ${f(0.95)} max ${f(1)} ms | broken ${W.stats.broken} awake ${W.stats.awake} player ${(Math.abs(sim.vehicles.get(sim.playerId)?.speed ?? 0) * 3.6).toFixed(0)} km/h` + (solver ? ` | per seg prep ${(solver.prof.prep/solver.prof.n).toFixed(2)} wait ${(solver.prof.wait/solver.prof.n).toFixed(2)} post ${(solver.prof.post/solver.prof.n).toFixed(2)} segs/frame ${(solver.prof.n/frames).toFixed(1)}` : ''));
  out.textContent = lines.join('\n') + '\n…';
}
out.textContent = lines.join('\n') + '\nDONE';
