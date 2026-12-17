// Physics Web Worker. The main thread sends commands and a 'step' request per
// rendered frame (only when the previous frame has come back), so rendering
// never blocks on physics: heavy crashes just run in gentle slow motion.
//
// Physics runs on the GPU (WebGPU compute) when available, else on the CPU.
// GPU steps are async, so messages are handled strictly in order through a
// promise chain: no command can touch the world while a GPU step is in flight.

import { Simulation } from './Simulation.js';
import { GpuSolver } from './gpu/GpuSolver.js';

const sim = new Simulation();
let gpu = null;
let wantGpu = true;
let gpuError = '';

let chain = GpuSolver.create().then((s) => {
  gpu = s;
  if (!s) gpuError = '此浏览器不支持 WebGPU';
  sim.world.gpu = wantGpu ? gpu : null;
});

async function handle(m) {
  switch (m.t) {
    case 'step': {
      if (m.dt > 0) {
        try {
          await sim.stepAsync(m.dt);
        } catch (err) {
          // GPU failure (e.g. device lost): fall back to the CPU solver
          console.error('GPU physics failed, falling back to CPU', err);
          gpuError = String(err?.message || err);
          gpu = null;
          sim.world.gpu = null;
        }
      }
      const { msg, transfer } = sim.snapshot();
      msg.stats.backend = sim.world.gpu ? 'GPU' : 'CPU';
      msg.stats.gpuAvailable = !!gpu;
      msg.stats.gpuError = gpuError;
      self.postMessage(msg, transfer);
      break;
    }
    case 'spawnVehicle': sim.spawnVehicle(m.params, m.place, m.opts); break;
    case 'spawnObstacle': sim.spawnObstacle(m.type, m.place, m.o); break;
    case 'remove': sim.remove(m.id); break;
    case 'clear': sim.clear(); break;
    case 'input': sim.playerInput = m.input; break;
    case 'swapPlayer': sim.swapPlayer(m.params); break;
    case 'setPlayer': if (sim.vehicles.has(m.id)) sim.playerId = m.id; break;
    case 'blast': sim.blast(m.pos, m.strength); break;
    case 'set':
      if (m.key === 'substeps') sim.world.substeps = m.value;
      if (m.key === 'friction') sim.world.groundFriction = m.value;
      if (m.key === 'gpu') {
        wantGpu = m.value;
        sim.world.gpu = wantGpu ? gpu : null;
        if (gpu) gpu.structVersion = -1; // CPU steps changed beam state: re-upload
      }
      break;
  }
}

self.onmessage = (e) => {
  const m = e.data;
  chain = chain.then(() => handle(m)).catch((err) => console.error(err));
};
