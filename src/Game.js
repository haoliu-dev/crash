import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { World } from './physics/World.js';
import { Vehicle } from './physics/Vehicle.js';
import * as B from './physics/builders.js';
import { BodyMesh } from './render/BodyMesh.js';

export const OBSTACLE_TYPES = ['混凝土墙', '砖墙', '水泥柱', '路灯杆', '木电线杆', '木箱堆', '单个木箱', '假人', '假人方阵', '隔离墩', '小楼', '跳台'];

export class Game {
  constructor(canvas) {
    this.world = new World();
    this.world.onBeamBreak = (body, k) => { const m = this.meshes.get(body.id); if (m) m.onBeamBreak(k); };
    this.meshes = new Map(); // body.id -> BodyMesh
    this.vehicles = [];
    this.player = null;
    this.boxMeshes = new Map(); // box rec -> mesh
    this.paused = false;
    this.timeScale = 1;
    this.cameraMode = 'chase';
    this.physMs = 0;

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
    sc.left = sc.bottom = -35; sc.right = sc.top = 35; sc.near = 1; sc.far = 200;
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
    this.ground = ground;
    // a road strip for orientation
    const road = new THREE.Mesh(new THREE.PlaneGeometry(400, 8), new THREE.MeshStandardMaterial({ color: '#4a4c50', roughness: 0.9 }));
    road.rotation.x = -Math.PI / 2; road.position.y = 0.005; road.receiveShadow = true;
    scene.add(road);
    const lines = new THREE.Mesh(new THREE.PlaneGeometry(400, 0.15), new THREE.MeshBasicMaterial({ color: '#e8e2c8' }));
    lines.rotation.x = -Math.PI / 2; lines.position.y = 0.01;
    scene.add(lines);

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

  // ------------------------------------------------------------ spawning
  _addMesh(body) {
    const bm = new BodyMesh(this.world, body, this.bodyMaterial);
    this.meshes.set(body.id, bm);
    this.scene.add(bm.mesh);
    return bm;
  }

  spawnVehicle(params, place, opts = {}) {
    const yaw = place.yaw || 0;
    const v = (opts.speed || 0) / 3.6;
    const fwd = [Math.cos(yaw), 0, -Math.sin(yaw)];
    const body = B.buildVehicle(this.world, params, {
      position: place.position, yaw, velocity: [fwd[0] * v, 0, fwd[2] * v],
    });
    this._addMesh(body);
    const veh = new Vehicle(this.world, body);
    veh.wheelMeshes = veh.wheels.map(() => {
      const grp = new THREE.Group();
      const tire = new THREE.Mesh(this.wheelGeo, this.wheelMat);
      tire.scale.set(params.wheelRadius, params.wheelRadius, 0.26);
      const hub = new THREE.Mesh(new THREE.BoxGeometry(params.wheelRadius * 1.2, params.wheelRadius * 0.25, 0.28), this.hubMat);
      tire.castShadow = true;
      grp.add(tire, hub);
      grp.matrixAutoUpdate = false;
      this.scene.add(grp);
      return grp;
    });
    if (opts.ai) veh.autopilot = { speed: v, heading: [fwd[0], fwd[2]] };
    if (opts.parked) veh.input.handbrake = 1;
    this.vehicles.push(veh);
    if (opts.player) this.player = veh;
    return veh;
  }

  spawnObstacle(type, place, o = {}) {
    const W = this.world;
    let bodies = [];
    switch (type) {
      case '混凝土墙': bodies = [B.buildConcreteWall(W, place, o)]; break;
      case '砖墙': bodies = B.buildBrickWall(W, place, o); break;
      case '水泥柱': bodies = [B.buildPillar(W, place, o)]; break;
      case '路灯杆': bodies = [B.buildPole(W, place, o)]; break;
      case '木电线杆': bodies = [B.buildPole(W, place, { ...o, wood: true })]; break;
      case '木箱堆': bodies = B.buildCrateStack(W, place, o); break;
      case '单个木箱': bodies = [B.buildCrate(W, place, o)]; break;
      case '假人': bodies = [B.buildDummy(W, place, o)]; break;
      case '假人方阵': {
        const c = Math.cos(place.yaw || 0), s = Math.sin(place.yaw || 0);
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
          const lx = (i - 1) * 1.1, lz = (j - 1) * 1.0;
          bodies.push(B.buildDummy(W, { position: [place.position[0] + lx * c + lz * s, place.position[1], place.position[2] - lx * s + lz * c], yaw: (place.yaw || 0) + (Math.random() - 0.5) * 0.4 }, o));
        }
        break;
      }
      case '隔离墩': bodies = [B.buildBarrier(W, place, o)]; break;
      case '小楼': bodies = [B.buildBuilding(W, place, o)]; break;
      case '跳台': return this.addRamp(place, o);
      default: return [];
    }
    for (const b of bodies) this._addMesh(b);
    return bodies;
  }

  addRamp(place, o = {}) {
    const angle = ((o.rampAngle ?? 15) * Math.PI) / 180;
    const len = o.rampLength ?? 8, wid = o.width ?? 5, th = 0.4;
    const yaw = place.yaw || 0;
    // box tilted about its local z (pitch), resting with its low end on the ground
    const cy = (len / 2) * Math.sin(angle) - (th / 2) * Math.cos(angle) + place.position[1];
    const rec = this.world.addBox({
      center: [place.position[0], cy, place.position[2]],
      half: [len / 2, th / 2, wid / 2],
      yaw, pitch: angle, friction: 0.9,
    });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(len, th, wid), new THREE.MeshStandardMaterial({ color: '#c2a878', roughness: 0.8 }));
    const R = rec.R;
    const m = new THREE.Matrix4().set(R[0], R[1], R[2], rec.center[0], R[3], R[4], R[5], rec.center[1], R[6], R[7], R[8], rec.center[2], 0, 0, 0, 1);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(m);
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.userData.box = rec;
    this.scene.add(mesh);
    this.boxMeshes.set(rec, mesh);
    return [rec];
  }

  removeBody(body) {
    const bm = this.meshes.get(body.id);
    if (bm) { this.scene.remove(bm.mesh); bm.dispose(); this.meshes.delete(body.id); }
    const vi = this.vehicles.findIndex((v) => v.body === body);
    if (vi >= 0) {
      for (const m of this.vehicles[vi].wheelMeshes) this.scene.remove(m);
      if (this.player === this.vehicles[vi]) this.player = null;
      this.vehicles.splice(vi, 1);
    }
    this.world.removeBody(body);
  }

  removeBox(rec) {
    const m = this.boxMeshes.get(rec);
    if (m) { this.scene.remove(m); m.geometry.dispose(); }
    this.boxMeshes.delete(rec);
    this.world.removeBox(rec);
  }

  clear() {
    for (const bm of this.meshes.values()) { this.scene.remove(bm.mesh); bm.dispose(); }
    for (const v of this.vehicles) for (const m of v.wheelMeshes) this.scene.remove(m);
    for (const m of this.boxMeshes.values()) { this.scene.remove(m); m.geometry.dispose(); }
    this.meshes.clear();
    this.boxMeshes.clear();
    this.vehicles = [];
    this.player = null;
    this.world.clear();
  }

  /** Respawn the player's vehicle upright at its current position. */
  resetPlayer(params) {
    if (!this.player) return;
    const f = this.player.frame;
    const yaw = Math.atan2(-f.fwd[2], f.fwd[0]);
    const pos = [f.pos[0], 0, f.pos[2]];
    this.removeBody(this.player.body);
    this.spawnVehicle(params, { position: pos, yaw }, { player: true });
  }

  // ------------------------------------------------------------ loop
  update(realDt) {
    const dt = Math.min(realDt, 1 / 30) * this.timeScale;
    if (!this.paused && dt > 0) {
      const t0 = performance.now();
      for (const v of this.vehicles) v.update(dt);
      this.world.step(dt);
      this.physMs = this.physMs * 0.9 + (performance.now() - t0) * 0.1;
    }
    // vehicles that fell far away
    for (const v of [...this.vehicles]) if (v.frame.pos[1] < -50) this.removeBody(v.body);
    for (const bm of this.meshes.values()) {
      // sleeping bodies don't move: refresh their mesh once, then skip
      if (this.world.isSleeping(bm.body)) { if (bm.asleep) continue; bm.asleep = true; } else bm.asleep = false;
      bm.update();
    }
    this._updateWheels();
    this._updateCamera(realDt);
    this.renderer.render(this.scene, this.camera);
  }

  _updateWheels() {
    const W = this.world;
    const m = new THREE.Matrix4(), rot = new THREE.Matrix4();
    const X = new THREE.Vector3(), Y = new THREE.Vector3(), Z = new THREE.Vector3();
    for (const v of this.vehicles) {
      v.updateFrame();
      const up = v.frame.up;
      v.wheels.forEach((w, i) => {
        const d = w.phys.dir;
        X.set(d[0], d[1], d[2]).normalize();
        Y.set(up[0], up[1], up[2]);
        Z.crossVectors(X, Y).normalize();
        Y.crossVectors(Z, X).normalize();
        m.makeBasis(X, Y, Z);
        rot.makeRotationZ(-w.spin);
        m.multiply(rot);
        m.setPosition(W.x[w.node], W.y[w.node], W.z[w.node]);
        v.wheelMeshes[i].matrix.copy(m);
        v.wheelMeshes[i].matrixWorldNeedsUpdate = true;
      });
    }
  }

  _updateCamera(dt) {
    const cam = this.camera;
    const p = this.player;
    if (this.cameraMode === 'chase' && p && p.alive) {
      const f = p.frame;
      const fl = Math.hypot(f.fwd[0], f.fwd[2]) || 1;
      const fx = f.fwd[0] / fl, fz = f.fwd[2] / fl;
      const size = p.params.length;
      const dist = 4 + size * 1.0, h = 1.5 + p.params.height * 0.9;
      const target = new THREE.Vector3(f.pos[0], f.pos[1] + p.params.height * 0.5, f.pos[2]);
      const desired = new THREE.Vector3(f.pos[0] - fx * dist, f.pos[1] + h, f.pos[2] - fz * dist);
      const k = 1 - Math.exp(-dt * 5);
      cam.position.lerp(desired, k);
      if (cam.position.y < 0.5) cam.position.y = 0.5;
      this.controls.target.lerp(target, Math.min(1, k * 2));
      cam.lookAt(this.controls.target);
    } else {
      this.controls.update();
    }
    // shadow camera follows view target
    const t = this.controls.target;
    this.sun.position.set(t.x + 30, t.y + 50, t.z + 20);
    this.sun.target.position.copy(t);
  }
}
