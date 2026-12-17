// Material presets. E = axial beam stiffness (N per unit strain),
// yieldS = elastic strain limit (plastic flow beyond), breakS = tensile
// strain (elastic or plastic) at which the beam fractures,
// damp = fraction of relative axial velocity removed per substep,
// density = relative weight used to distribute body mass over voxels.

export const MATERIALS = {
  frame: { E: 6e5, yieldS: 0.01, breakS: 0.35, damp: 0.05, density: 1.6, friction: 0.6 },
  body: { E: 3e5, yieldS: 0.007, breakS: 0.3, damp: 0.05, density: 1.0, friction: 0.6 },
  glass: { E: 2.5e5, yieldS: 0.004, breakS: 0.03, damp: 0.05, density: 0.6, friction: 0.5 },
  suspension: { E: 1.6e4, yieldS: 0.35, breakS: 0.9, damp: 0.12, density: 0, friction: 0.8 },
  concrete: { E: 4e6, yieldS: 0.0015, breakS: 0.003, damp: 0.05, density: 2.4, friction: 0.8 },
  rc: { E: 4e6, yieldS: 0.004, breakS: 0.03, damp: 0.05, density: 2.4, friction: 0.8 }, // reinforced concrete
  brick: { E: 1.2e6, yieldS: 0.05, breakS: 5, damp: 0.08, density: 1.9, friction: 0.8 },
  wood: { E: 1.5e5, yieldS: 0.01, breakS: 0.06, damp: 0.06, density: 0.5, friction: 0.7 },
  steelPole: { E: 6e5, yieldS: 0.005, breakS: 0.6, damp: 0.05, density: 7.8, friction: 0.6 },
  woodPole: { E: 4e5, yieldS: 0.004, breakS: 0.02, damp: 0.05, density: 0.7, friction: 0.7 },
  rubber: { E: 3e4, yieldS: 0.5, breakS: 5, damp: 0.15, density: 1.1, friction: 1.0 },
  dummy: { E: 6e4, yieldS: 0.04, breakS: 3, damp: 0.12, density: 1.0, friction: 0.8 },
  dummyJoint: { E: 1.2e4, yieldS: 0.01, breakS: 4, damp: 0.18, density: 1.0, friction: 0.8 },
};

export function scaled(mat, strength) {
  return { ...mat, E: mat.E * strength };
}
