// Main-thread side: Three.js rendering, camera, and a thin proxy that sends
// commands to the physics worker and applies the frames it streams back.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { BodyMesh } from './render/BodyMesh.js';

export class Game {
  constructor(canvas) {
    this.worker = new Worker(new URL('./physics/worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this._onFrame(e.data);
    this.pending = false;
    this.acc = 0;
    this.paused = false;
    this.timeScale = 1;
    this.cameraMode = 'chase';
    this.bodies = new Map(); // id -> {bm, kind, vehicle}
    this.boxMeshes = new Map(); // id -> mesh
    this.player = null; // latest player vehicle state from worker
    this.playerId = 0;
    this.stats = {};
    this.snapCamera = true;
    this.onFrameCallbacks = [];

    // --- three setup
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer = renderer;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#a9c8e8');
    scene.fog = new THREE.Fog('#a9c8e8', 120, 420);
    this.scene = scene;
    this.camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    this.camera.position.set(-14, 7, 10);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI * 0.495;

    scene.add(new THREE.HemisphereLight('#dfefff', '#5a5040', 1.4));
    const sun = new THREE.DirectionalLight('#fff4e0', 2.2);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const sc = sun.shadow.camera;
    sc.left = sc.bottom = -40; sc.right = sc.top = 40; sc.near = 1; sc.far = 220;
    sun.shadow.bias = -0.0005;
    scene.add(sun, sun.target);
    this.sun = sun;

    // ground with grid texture
    const tc = document.createElement('canvas');
    tc.width = tc.height = 256;
    const g = tc.getContext('2d');
    g.fillStyle = '#7d8a74'; g.fillRect(0, 0, 256, 256);
    g.fillStyle = '#76836d'; g.fillRect(0, 0, 128, 128); g.fillRect(128, 128, 128, 128);
    g.strokeStyle = 'rgba(255,255,255,0.25)'; g.lineWidth = 2; g.strokeRect(0, 0, 256, 256);
    const tex = new THREE.CanvasTexture(tc);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(200, 200);
    tex.anisotropy = 8;
    tex.colorSpace = THREE.SRGBColorSpace;
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(1000, 1000), new THREE.MeshStandardMaterial({ map: tex, roughness: 0.95 }));
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);
    const roadMat = new THREE.MeshStandardMaterial({ color: '#4a4c50', roughness: 0.9 });
    const lineMat = new THREE.MeshBasicMaterial({ color: '#e8e2c8' });
    const addRoad = (w, h, x, z, rot) => {
      const road = new THREE.Mesh(new THREE.PlaneGeometry(w, h), roadMat);
      road.rotation.x = -Math.PI / 2; road.rotation.z = rot; road.position.set(x, 0.005, z); road.receiveShadow = true;
      scene.add(road);
      const line = new THREE.Mesh(new THREE.PlaneGeometry(w, 0.15), lineMat);
      line.rotation.x = -Math.PI / 2; line.rotation.z = rot; line.position.set(x, 0.01, z);
      scene.add(line);
    };
    addRoad(400, 10, 0, 0, 0);
    addRoad(400, 10, 0, 0, Math.PI / 2);

    this.bodyMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.1, side: THREE.DoubleSide, flatShading: true });
    this.wheelGeo = new THREE.CylinderGeometry(1, 1, 1, 18);
    this.wheelGeo.rotateX(Math.PI / 2);
    this.wheelMat = new THREE.MeshStandardMaterial({ color: '#1d1d1f', roughness: 0.8 });
    this.hubMat = new THREE.MeshStandardMaterial({ color: '#b8b8c0', roughness: 0.3, metalness: 0.6 });

    this.resize();
    window.addEventListener('resize', () => this.resize());
  }

  resize() {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // ------------------------------------------------------------ commands
  send(msg) { this.worker.postMessage(msg); }
  spawnVehicle(params, place, opts = {}) { this.send({ t: 'spawnVehicle', params, place, opts }); }
  spawnObstacle(type, place, o = {}) { this.send({ t: 'spawnObstacle', type, place, o }); }
  remove(id) { this.send({ t: 'remove', id }); }
  clear() { this.send({ t: 'clear' }); this.snapCamera = true; }
  swapPlayer(params) { this.send({ t: 'swapPlayer', params }); }
  blast(pos, strength) { this.send({ t: 'blast', pos, strength }); }
  setInput(input) { this.send({ t: 'input', input }); }
  setPhysics(key, value) { this.send({ t: 'set', key, value }); }

  // ------------------------------------------------------------ worker frames
  _onFrame(m) {
    this.pending = false;
    const ev = m.events;
    for (const id of ev.removed) this._removeBody(id);
    for (const id of ev.boxesRemoved) {
      const mesh = this.boxMeshes.get(id);
      if (mesh) { this.scene.remove(mesh); mesh.geometry.dispose(); this.boxMeshes.delete(id); }
    }
    for (const a of ev.added) this._addBody(a);
    for (const b of ev.boxes) this._addBox(b);
    for (let i = 0; i < ev.hidden.length; i += 2) {
      const rec = this.bodies.get(ev.hidden[i]);
      if (rec) rec.bm.hideFace(ev.hidden[i + 1]);
    }
    // body positions
    const L = m.layout;
    for (let i = 0; i < L.length; i += 3) {
      const rec = this.bodies.get(L[i]);
      if (!rec) continue;
      rec.bm.sleeping = L[i + 2] === 1;
      rec.bm.update(m.pos, L[i + 1]);
    }
    // vehicles
    this.playerId = m.playerId;
    this.player = null;
    for (const v of m.vehicles) {
      const rec = this.bodies.get(v.id);
      if (!rec || !rec.vehicle) continue;
      rec.vehicle.state = v;
      this._updateWheels(rec.vehicle, v);
      if (v.id === m.playerId) this.player = { ...v, params: rec.vehicle.params };
    }
    this.stats = m.stats;
    for (const cb of this.onFrameCallbacks) cb(m);
  }

  _addBody(a) {
    const bm = new BodyMesh(a.id, a.faceNodes, a.colors, this.bodyMaterial);
    this.scene.add(bm.mesh);
    const rec = { bm, kind: a.kind, vehicle: null };
    if (a.vehicle) {
      const p = a.vehicle.params;
      rec.vehicle = {
        params: p,
        wheelMeshes: Array.from({ length: a.vehicle.nWheels }, () => {
          const grp = new THREE.Group();
          const tire = new THREE.Mesh(this.wheelGeo, this.wheelMat);
          tire.scale.set(p.wheelRadius, p.wheelRadius, 0.26);
          tire.castShadow = true;
          const hub = new THREE.Mesh(new THREE.BoxGeometry(p.wheelRadius * 1.2, p.wheelRadius * 0.25, 0.28), this.hubMat);
          grp.add(tire, hub);
          grp.matrixAutoUpdate = false;
          this.scene.add(grp);
          return grp;
        }),
      };
    }
    this.bodies.set(a.id, rec);
  }

  _addBox(b) {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(b.half[0] * 2, b.half[1] * 2, b.half[2] * 2),
      new THREE.MeshStandardMaterial({ color: '#c2a878', roughness: 0.8 }),
    );
    const R = b.R;
    mesh.matrixAutoUpdate = false;
    mesh.matrix.set(R[0], R[1], R[2], b.center[0], R[3], R[4], R[5], b.center[1], R[6], R[7], R[8], b.center[2], 0, 0, 0, 1);
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.userData.boxId = b.id;
    this.scene.add(mesh);
    this.boxMeshes.set(b.id, mesh);
  }

  _removeBody(id) {
    const rec = this.bodies.get(id);
    if (!rec) return;
    this.scene.remove(rec.bm.mesh);
    rec.bm.dispose();
    if (rec.vehicle) for (const m of rec.vehicle.wheelMeshes) this.scene.remove(m);
    this.bodies.delete(id);
  }

  _updateWheels(veh, v) {
    const m = this._m || (this._m = new THREE.Matrix4());
    const rot = this._rot || (this._rot = new THREE.Matrix4());
    const X = new THREE.Vector3(), Y = new THREE.Vector3(), Z = new THREE.Vector3();
    v.wheels.forEach((w, i) => {
      X.set(w[3], w[4], w[5]).normalize();
      Y.set(v.up[0], v.up[1], v.up[2]);
      Z.crossVectors(X, Y).normalize();
      Y.crossVectors(Z, X).normalize();
      m.makeBasis(X, Y, Z);
      rot.makeRotationZ(-w[6]);
      m.multiply(rot);
      m.setPosition(w[0], w[1], w[2]);
      const mesh = veh.wheelMeshes[i];
      if (mesh) { mesh.matrix.copy(m); mesh.matrixWorldNeedsUpdate = true; }
    });
  }

  // ------------------------------------------------------------ loop
  update(realDt) {
    this.acc += realDt;
    if (!this.pending) {
      // physics never more than 1/30 s per frame: if it can't keep up the
      // simulation slows down instead of the rendering stalling
      const dt = this.paused ? 0 : Math.min(this.acc, 1 / 30) * this.timeScale;
      this.acc = 0;
      this.pending = true;
      this.send({ t: 'step', dt });
    }
    this._updateCamera(realDt);
    this.renderer.render(this.scene, this.camera);
  }

  _updateCamera(dt) {
    const cam = this.camera;
    const p = this.player;
    if (this.cameraMode === 'chase' && p) {
      const fl = Math.hypot(p.fwd[0], p.fwd[2]) || 1;
      const fx = p.fwd[0] / fl, fz = p.fwd[2] / fl;
      const dist = 4 + p.params.length, h = 1.5 + p.params.height * 0.9;
      const target = new THREE.Vector3(p.pos[0], p.pos[1] + p.params.height * 0.5, p.pos[2]);
      const desired = new THREE.Vector3(p.pos[0] - fx * dist, p.pos[1] + h, p.pos[2] - fz * dist);
      if (this.snapCamera) { cam.position.copy(desired); this.controls.target.copy(target); this.snapCamera = false; }
      const k = 1 - Math.exp(-dt * 5);
      cam.position.lerp(desired, k);
      if (cam.position.y < 0.5) cam.position.y = 0.5;
      this.controls.target.lerp(target, Math.min(1, k * 2));
      cam.lookAt(this.controls.target);
    } else {
      this.controls.update();
    }
    const t = this.controls.target;
    this.sun.position.set(t.x + 30, t.y + 50, t.z + 20);
    this.sun.target.position.copy(t);
  }
}
