// Physics Web Worker. The main thread sends commands and a 'step' request per
// rendered frame (only when the previous frame has come back), so rendering
// never blocks on physics: heavy crashes just run in gentle slow motion.

import { Simulation } from './Simulation.js';

const sim = new Simulation();

self.onmessage = (e) => {
  const m = e.data;
  switch (m.t) {
    case 'step': {
      if (m.dt > 0) sim.step(m.dt);
      const { msg, transfer } = sim.snapshot();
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
      break;
  }
};
