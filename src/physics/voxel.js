// Voxel → node/beam/triangle soft body generator.
// Every occupied voxel contributes its 8 corner nodes and all 28 corner pairs
// as beams (12 edges, 12 face diagonals, 4 body diagonals). Shared nodes and
// beams are de-duplicated; a shared beam keeps the stiffest material.
// Exterior voxel faces become surface quads (render + collision triangles).

const FACE_DIRS = [
  { d: [1, 0, 0], c: [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]] },
  { d: [-1, 0, 0], c: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]] },
  { d: [0, 1, 0], c: [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]] },
  { d: [0, -1, 0], c: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] },
  { d: [0, 0, 1], c: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
  { d: [0, 0, -1], c: [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]] },
];

const vkey = (i, j, k) => ((i + 512) * 1024 + (j + 512)) * 1024 + (k + 512);

/**
 * spec = {
 *   size: [sx, sy, sz],            voxel dimensions (m)
 *   voxels: [{i,j,k, mat, color, group?}],
 *   offset: [ox, oy, oz],          local position of lattice corner (0,0,0)
 *   shape?: (p:[x,y,z], ijk:[i,j,k]) => void   optional node displacement
 *   position: [x,y,z], yaw: radians
 *   mass: total kg,
 *   pin?: (localPos, ijk) => boolean
 *   faceColor?: (voxel, dirIndex) => color
 * }
 */
export function buildVoxelBody(spec) {
  const [sx, sy, sz] = spec.size;
  const occ = new Map();
  for (const v of spec.voxels) occ.set(vkey(v.i, v.j, v.k), v);

  const nodeIndex = new Map();
  const nodeIJK = [];
  const local = [];
  const nodeMassW = [];
  const getNode = (i, j, k) => {
    const key = vkey(i, j, k);
    let idx = nodeIndex.get(key);
    if (idx === undefined) {
      idx = nodeIJK.length;
      nodeIndex.set(key, idx);
      nodeIJK.push([i, j, k]);
      local.push([spec.offset[0] + i * sx, spec.offset[1] + j * sy, spec.offset[2] + k * sz]);
      nodeMassW.push(0);
    }
    return idx;
  };

  const beamIndex = new Map();
  const beams = [];
  const pairKey = (a, b) => (a < b ? a * 1048576 + b : b * 1048576 + a);
  const addBeam = (a, b, mat) => {
    const key = pairKey(a, b);
    const idx = beamIndex.get(key);
    if (idx === undefined) {
      beamIndex.set(key, beams.length);
      beams.push({ a, b, mat });
    } else if (mat.E > beams[idx].mat.E) beams[idx].mat = mat;
  };

  for (const v of spec.voxels) {
    const corners = [];
    for (let c = 0; c < 8; c++) corners.push(getNode(v.i + (c & 1), v.j + ((c >> 1) & 1), v.k + ((c >> 2) & 1)));
    const dw = (v.mat.density ?? 1) / 8;
    for (const n of corners) nodeMassW[n] += dw;
    for (let a = 0; a < 8; a++) for (let b = a + 1; b < 8; b++) addBeam(corners[a], corners[b], v.mat);
  }

  // surface faces
  const faces = [];
  const tris = [];
  for (const v of spec.voxels) {
    FACE_DIRS.forEach((fd, di) => {
      const nb = occ.get(vkey(v.i + fd.d[0], v.j + fd.d[1], v.k + fd.d[2]));
      if (nb && !(spec.separate && nb.group !== v.group)) return;
      const n = fd.c.map((c) => getNode(v.i + c[0], v.j + c[1], v.k + c[2]));
      const edges = [0, 1, 2, 3].map((e) => beamIndex.get(pairKey(n[e], n[(e + 1) % 4])));
      const color = spec.faceColor ? spec.faceColor(v, di) : v.color;
      const fi = faces.length;
      faces.push({ n, edges, color, tri0: tris.length });
      tris.push([n[0], n[1], n[2]], [n[0], n[2], n[3]]);
      void fi;
    });
  }

  // shape deformation (in local space), then transform to world
  if (spec.shape) local.forEach((p, idx) => spec.shape(p, nodeIJK[idx]));
  const cy = Math.cos(spec.yaw || 0), syaw = Math.sin(spec.yaw || 0);
  const [X, Y, Z] = spec.position;
  const positions = new Array(local.length * 3);
  local.forEach((p, idx) => {
    // yaw rotation about +y : x' = x cos + z sin ; z' = -x sin + z cos
    positions[idx * 3] = X + p[0] * cy + p[2] * syaw;
    positions[idx * 3 + 1] = Y + p[1];
    positions[idx * 3 + 2] = Z - p[0] * syaw + p[2] * cy;
  });

  const wsum = nodeMassW.reduce((s, x) => s + x, 0) || 1;
  const masses = nodeMassW.map((x) => Math.max(1e-3, (x / wsum) * spec.mass));
  const pinned = spec.pin ? local.map((p, idx) => spec.pin(p, nodeIJK[idx])) : null;

  // beam -> faces lookup (for hiding torn surface)
  const beamFaces = new Map();
  faces.forEach((f, fi) => f.edges.forEach((b) => {
    if (b === undefined) return;
    if (!beamFaces.has(b)) beamFaces.set(b, []);
    beamFaces.get(b).push(fi);
  }));

  return {
    positions, masses, pinned, beams, tris, faces, beamFaces,
    nodeIJK, local, nodeIndex, getNodeIndex: (i, j, k) => nodeIndex.get(vkey(i, j, k)),
  };
}
