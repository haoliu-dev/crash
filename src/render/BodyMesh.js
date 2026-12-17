import * as THREE from 'three';

// Renders a soft body's surface quads from the node positions streamed by the
// physics worker (flat shaded, per-face colours). Faces whose edge beams have
// snapped are collapsed so tears open up visibly.
export class BodyMesh {
  constructor(id, faceNodes, colors, material) {
    this.id = id;
    this.faceNodes = faceNodes;
    const nf = faceNodes.length / 4;
    this.nf = nf;
    this.hidden = new Uint8Array(nf);
    this.n0 = -1;
    this.sleeping = false;
    this.drawnAsleep = false;
    const nv = nf * 6;
    this.positions = new Float32Array(nv * 3);
    const col = new Float32Array(nv * 3);
    const c = new THREE.Color();
    const cache = new Map();
    for (let i = 0; i < nf; i++) {
      let rgb = cache.get(colors[i]);
      if (!rgb) { c.set(colors[i]); rgb = [c.r, c.g, c.b]; cache.set(colors[i], rgb); }
      for (let v = 0; v < 6; v++) col.set(rgb, (i * 6 + v) * 3);
    }
    const geo = new THREE.BufferGeometry();
    const pos = new THREE.BufferAttribute(this.positions, 3);
    pos.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', pos);
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nv * 3), 3));
    this.geometry = geo;
    this.mesh = new THREE.Mesh(geo, material);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    this.mesh.userData.bodyId = id;
  }

  hideFace(fi) {
    this.hidden[fi] = 1;
    this.drawnAsleep = false;
  }

  /** pos: Float32Array of all nodes (xyz), n0: this body's first node. */
  update(pos, n0) {
    // sleeping bodies don't move: draw once, then skip until something changes
    if (this.sleeping && this.drawnAsleep && n0 === this.n0) return;
    this.n0 = n0;
    this.drawnAsleep = this.sleeping;
    const F = this.faceNodes, P = this.positions, H = this.hidden;
    let o = 0;
    for (let i = 0; i < this.nf; i++) {
      const a = (n0 + F[i * 4]) * 3;
      if (H[i]) {
        for (let v = 0; v < 6; v++) { P[o++] = pos[a]; P[o++] = pos[a + 1]; P[o++] = pos[a + 2]; }
        continue;
      }
      const b = (n0 + F[i * 4 + 1]) * 3, c = (n0 + F[i * 4 + 2]) * 3, d = (n0 + F[i * 4 + 3]) * 3;
      P[o++] = pos[a]; P[o++] = pos[a + 1]; P[o++] = pos[a + 2];
      P[o++] = pos[b]; P[o++] = pos[b + 1]; P[o++] = pos[b + 2];
      P[o++] = pos[c]; P[o++] = pos[c + 1]; P[o++] = pos[c + 2];
      P[o++] = pos[a]; P[o++] = pos[a + 1]; P[o++] = pos[a + 2];
      P[o++] = pos[c]; P[o++] = pos[c + 1]; P[o++] = pos[c + 2];
      P[o++] = pos[d]; P[o++] = pos[d + 1]; P[o++] = pos[d + 2];
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.computeVertexNormals();
  }

  dispose() {
    this.geometry.dispose();
  }
}
