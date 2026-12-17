import * as THREE from 'three';

// Renders a soft body's surface quads straight from the physics node
// positions (flat shaded, per-face vertex colours). Faces whose edge beams
// have snapped are collapsed so tears open up visibly.
export class BodyMesh {
  constructor(world, body, material) {
    this.world = world;
    this.body = body;
    const faces = body.render.faces;
    this.faces = faces;
    this.hidden = new Uint8Array(faces.length);
    const nv = faces.length * 6;
    this.positions = new Float32Array(nv * 3);
    const colors = new Float32Array(nv * 3);
    const col = new THREE.Color();
    faces.forEach((f, i) => {
      col.set(f.color);
      for (let v = 0; v < 6; v++) colors.set([col.r, col.g, col.b], (i * 6 + v) * 3);
    });
    const geo = new THREE.BufferGeometry();
    const pos = new THREE.BufferAttribute(this.positions, 3);
    pos.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', pos);
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nv * 3), 3));
    this.geometry = geo;
    this.mesh = new THREE.Mesh(geo, material);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    this.mesh.userData.body = body;
    this.update();
  }

  hideFace(fi) {
    if (this.hidden[fi]) return;
    this.hidden[fi] = 1;
    const f = this.faces[fi];
    const W = this.world;
    W.tAlive[this.body.t0 + f.tri0] = 0;
    W.tAlive[this.body.t0 + f.tri0 + 1] = 0;
  }

  onBeamBreak(localBeam) {
    const list = this.body.render.beamFaces.get(localBeam);
    if (list) for (const fi of list) this.hideFace(fi);
  }

  update() {
    const W = this.world, n0 = this.body.n0;
    const { x, y, z } = W;
    const P = this.positions;
    const faces = this.faces;
    let o = 0;
    for (let i = 0; i < faces.length; i++) {
      const n = faces[i].n;
      if (this.hidden[i]) {
        const a = n0 + n[0];
        for (let v = 0; v < 6; v++) { P[o++] = x[a]; P[o++] = y[a]; P[o++] = z[a]; }
        continue;
      }
      const a = n0 + n[0], b = n0 + n[1], c = n0 + n[2], d = n0 + n[3];
      P[o++] = x[a]; P[o++] = y[a]; P[o++] = z[a];
      P[o++] = x[b]; P[o++] = y[b]; P[o++] = z[b];
      P[o++] = x[c]; P[o++] = y[c]; P[o++] = z[c];
      P[o++] = x[a]; P[o++] = y[a]; P[o++] = z[a];
      P[o++] = x[c]; P[o++] = y[c]; P[o++] = z[c];
      P[o++] = x[d]; P[o++] = y[d]; P[o++] = z[d];
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.computeVertexNormals();
    this.geometry.computeBoundingSphere();
  }

  dispose() {
    this.geometry.dispose();
  }
}
