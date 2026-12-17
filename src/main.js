import * as THREE from 'three';
import GUI from 'lil-gui';
import { Game, OBSTACLE_TYPES } from './Game.js';
import { VEHICLE_PRESETS } from './physics/builders.js';

const game = new Game(document.getElementById('c'));
window.game = game; // handy for debugging in the console

// ------------------------------------------------------------------ state
const state = {
  scene: '游乐场',
  tool: '无',
  yaw: 0, // placement heading, degrees (0 = +x)
  aiSpeed: 60,
  blastStrength: 25,
  timeScale: 1,
  paused: false,
  substeps: 20,
  friction: 0.9,
  camera: '追车',
};
const veh = { preset: '轿车', ...VEHICLE_PRESETS['轿车'] };
const obs = { type: '砖墙', strength: 1, width: 6, height: 2.4, rows: 7, cols: 9, rampAngle: 15, rampLength: 8 };

const vehicleParams = () => {
  const { preset, ...p } = veh;
  return { ...p };
};

// ------------------------------------------------------------------ scenes
const SCENES = {
  游乐场() {
    game.spawnVehicle(vehicleParams(), { position: [-30, 0, 0], yaw: 0 }, { player: true });
    game.spawnObstacle('混凝土墙', { position: [30, 0, 0], yaw: Math.PI / 2 }, { width: 8, height: 2.5 });
    game.spawnObstacle('砖墙', { position: [12, 0, -14], yaw: Math.PI / 2 }, {});
    game.spawnObstacle('假人方阵', { position: [5, 0, 0], yaw: Math.PI / 2 }, {});
    game.spawnObstacle('木箱堆', { position: [-5, 0, 10], yaw: 0 }, {});
    for (let i = 0; i < 4; i++) game.spawnObstacle('路灯杆', { position: [-15 + i * 10, 0, 6], yaw: 0 }, {});
    game.spawnObstacle('跳台', { position: [-10, 0, -25], yaw: 0 }, { rampAngle: 14, rampLength: 8 });
    for (let i = 0; i < 4; i++) game.spawnVehicle({ ...VEHICLE_PRESETS[['微型车', '轿车', 'SUV', '跑车'][i]] }, { position: [8 + i * 2.6, 0, -25], yaw: Math.PI / 2 }, { parked: true });
    game.spawnObstacle('小楼', { position: [30, 0, 22], yaw: 0 }, {});
    for (let i = 0; i < 3; i++) game.spawnObstacle('隔离墩', { position: [16 + i * 3.2, 0, 8], yaw: 0 }, {});
  },
  撞墙测试() {
    game.spawnVehicle(vehicleParams(), { position: [-40, 0, 0], yaw: 0 }, { player: true });
    game.spawnObstacle('混凝土墙', { position: [10, 0, 0], yaw: Math.PI / 2 }, { width: 8, height: 2.5, strength: 3 });
    game.spawnObstacle('假人', { position: [-36, 0, 6], yaw: Math.PI / 2 });
  },
  正面对撞() {
    game.spawnVehicle(vehicleParams(), { position: [-50, 0, -1.2], yaw: 0 }, { player: true });
    game.spawnVehicle({ ...VEHICLE_PRESETS['SUV'], color: '#8e44ad' }, { position: [40, 0, 0.6], yaw: Math.PI }, { ai: true, speed: state.aiSpeed });
    toast('对面的 SUV 正以 ' + state.aiSpeed + ' km/h 驶来！');
  },
  巴士连环撞() {
    for (let i = 0; i < 5; i++) {
      const presets = ['轿车', '微型车', 'SUV', '跑车', '轿车'];
      game.spawnVehicle({ ...VEHICLE_PRESETS[presets[i]], color: ['#c0392b', '#16a085', '#7f8c8d', '#f39c12', '#2980b9'][i] }, { position: [10 + i * 5.5, 0, 0], yaw: 0 }, { parked: true });
    }
    game.spawnVehicle({ ...VEHICLE_PRESETS['巴士'] }, { position: [-35, 0, 0], yaw: 0 }, { ai: true, speed: 70, player: true });
    state.camera = '自由视角'; applyCamera();
    game.camera.position.set(15, 8, 22);
    game.controls.target.set(10, 1, 0);
  },
  假人保龄球() {
    game.spawnVehicle(vehicleParams(), { position: [-40, 0, 0], yaw: 0 }, { player: true });
    for (let r = 0; r < 4; r++) for (let i = 0; i <= r; i++) {
      game.spawnObstacle('假人', { position: [5 + r * 1.3, 0, (i - r / 2) * 1.1], yaw: Math.PI / 2 });
    }
    game.spawnObstacle('木箱堆', { position: [16, 0, 0], yaw: Math.PI / 2 }, { rows: 4 });
  },
  跳台飞跃() {
    game.spawnVehicle({ ...VEHICLE_PRESETS['跑车'] }, { position: [-60, 0, 0], yaw: 0 }, { player: true });
    game.spawnObstacle('跳台', { position: [0, 0, 0], yaw: 0 }, { rampAngle: 16, rampLength: 9, width: 5 });
    for (let i = 0; i < 5; i++) game.spawnVehicle({ ...VEHICLE_PRESETS['轿车'], color: ['#c0392b', '#16a085', '#7f8c8d', '#f39c12', '#2980b9'][i] }, { position: [12 + i * 2.6, 0, 0], yaw: Math.PI / 2 }, { parked: true });
    game.spawnObstacle('砖墙', { position: [34, 0, 0], yaw: Math.PI / 2 }, { cols: 10, rows: 8 });
  },
  空地() {
    game.spawnVehicle(vehicleParams(), { position: [0, 0, 0], yaw: 0 }, { player: true });
  },
};

function loadScene(name) {
  game.clear();
  state.camera = '追车';
  applyCamera();
  SCENES[name]();
  // jump the chase camera behind the new player
  if (game.player) {
    const f = game.player.frame;
    game.camera.position.set(f.pos[0] - 10, f.pos[1] + 4, f.pos[2] + 0.01);
    game.controls.target.set(f.pos[0], f.pos[1], f.pos[2]);
  }
}

// ------------------------------------------------------------------ GUI
const gui = new GUI({ title: '软体碰撞沙盒' });
const fScene = gui.addFolder('场景');
fScene.add(state, 'scene', Object.keys(SCENES)).name('预设场景');
fScene.add({ load: () => loadScene(state.scene) }, 'load').name('加载 / 重置场景');
fScene.add({ clear: () => game.clear() }, 'clear').name('清空所有物体');
fScene.add(state, 'camera', ['追车', '自由视角']).name('相机').onChange(applyCamera).listen();
fScene.add(state, 'paused').name('暂停 (P)').onChange((v) => (game.paused = v)).listen();
fScene.add(state, 'timeScale', 0.02, 1, 0.01).name('时间流速 (T)').onChange((v) => (game.timeScale = v)).listen();
fScene.add(state, 'substeps', 8, 40, 1).name('物理子步/帧').onChange((v) => (game.world.substeps = v));
fScene.add(state, 'friction', 0.2, 1.2, 0.05).name('地面摩擦系数').onChange((v) => (game.world.groundFriction = v));

const fTool = gui.addFolder('工具（点击地面）');
fTool.add(state, 'tool', ['无', '放置障碍物', '放置并驾驶', '放置AI车(直行)', '放置停放车', '爆炸', '删除']).name('当前工具').listen();
fTool.add(state, 'yaw', -180, 180, 15).name('朝向° (Q/E)').listen();
fTool.add(state, 'aiSpeed', 10, 160, 5).name('AI车速 km/h');
fTool.add(state, 'blastStrength', 5, 80, 1).name('爆炸强度');

const fVeh = gui.addFolder('车辆定制');
fVeh.add(veh, 'preset', Object.keys(VEHICLE_PRESETS)).name('预设').onChange((name) => {
  Object.assign(veh, VEHICLE_PRESETS[name]);
  fVeh.controllersRecursive().forEach((c) => c.updateDisplay());
});
fVeh.add(veh, 'length', 2.5, 14, 0.1).name('车长 m');
fVeh.add(veh, 'width', 1.2, 2.8, 0.05).name('车宽 m');
fVeh.add(veh, 'height', 0.9, 3.6, 0.05).name('车高 m');
fVeh.add(veh, 'clearance', 0.12, 0.7, 0.01).name('离地间隙 m');
fVeh.add(veh, 'lowerLayers', 1, 4, 1).name('车身层数');
fVeh.add(veh, 'cabinLayers', 0, 3, 1).name('座舱层数');
fVeh.add(veh, 'cabinStart', 0, 0.9, 0.01).name('座舱起点');
fVeh.add(veh, 'cabinEnd', 0.1, 1, 0.01).name('座舱终点');
fVeh.add(veh, 'mass', 400, 20000, 50).name('质量 kg');
fVeh.add(veh, 'strength', 0.2, 5, 0.05).name('车身强度 ×');
fVeh.add(veh, 'power', 20, 1200, 5).name('功率 kW');
fVeh.add(veh, 'drive', ['FWD', 'RWD', 'AWD']).name('驱动');
fVeh.add(veh, 'grip', 0.4, 1.6, 0.05).name('轮胎抓地');
fVeh.add(veh, 'wheelRadius', 0.22, 0.7, 0.01).name('轮胎半径 m');
fVeh.add(veh, 'slope', true).name('流线车头');
fVeh.addColor(veh, 'color').name('颜色');
fVeh.add({ spawn: () => spawnPlayerHere() }, 'spawn').name('▶ 用此配置换车（原地）');

const fObs = gui.addFolder('障碍物');
fObs.add(obs, 'type', OBSTACLE_TYPES).name('类型').onChange(() => { state.tool = '放置障碍物'; });
fObs.add(obs, 'strength', 0.1, 5, 0.05).name('强度 ×');
fObs.add(obs, 'width', 1, 16, 0.5).name('宽度 m (墙)');
fObs.add(obs, 'height', 0.5, 6, 0.1).name('高度 m (墙/杆)');
fObs.add(obs, 'cols', 2, 16, 1).name('砖墙列数');
fObs.add(obs, 'rows', 1, 12, 1).name('砖墙层数/箱堆层数');
fObs.add(obs, 'rampAngle', 5, 35, 1).name('跳台角度°');
fObs.add(obs, 'rampLength', 3, 20, 0.5).name('跳台长度 m');
fObs.add({ go: () => { state.tool = '放置障碍物'; } }, 'go').name('▶ 点击地面放置');
fObs.close();

function applyCamera() {
  game.cameraMode = state.camera === '追车' ? 'chase' : 'orbit';
  game.controls.enabled = game.cameraMode === 'orbit';
}
applyCamera();

function spawnPlayerHere() {
  let pos = [0, 0, 0], yaw = 0;
  if (game.player) {
    const f = game.player.frame;
    pos = [f.pos[0], 0, f.pos[2]];
    yaw = Math.atan2(-f.fwd[2], f.fwd[0]);
    game.removeBody(game.player.body);
  }
  game.spawnVehicle(vehicleParams(), { position: pos, yaw }, { player: true });
  toast('已换车：' + veh.preset);
}

// ------------------------------------------------------------------ input
const keys = new Set();
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  keys.add(e.code);
  switch (e.code) {
    case 'KeyC': state.camera = state.camera === '追车' ? '自由视角' : '追车'; applyCamera(); break;
    case 'KeyP': state.paused = !state.paused; game.paused = state.paused; break;
    case 'KeyT': state.timeScale = state.timeScale < 1 ? 1 : 0.15; game.timeScale = state.timeScale; toast(state.timeScale < 1 ? '慢动作' : '正常速度'); break;
    case 'KeyR': if (game.player) { const p = { ...game.player.params }; game.resetPlayer(p); } break;
    case 'KeyQ': state.yaw = ((state.yaw + 15 + 180) % 360) - 180; break;
    case 'KeyE': state.yaw = ((state.yaw - 15 + 540) % 360) - 180; break;
    case 'KeyH': { const h = document.getElementById('help'); h.style.display = h.style.display === 'none' ? '' : 'none'; break; }
    case 'Escape': state.tool = '无'; break;
  }
  if (['Space', 'ArrowUp', 'ArrowDown'].includes(e.code)) e.preventDefault();
});
window.addEventListener('keyup', (e) => keys.delete(e.code));

function applyPlayerInput() {
  const p = game.player;
  if (!p || p.autopilot) return;
  p.input.throttle = keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0;
  p.input.brake = keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0;
  p.input.steer = (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0) - (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0);
  p.input.handbrake = keys.has('Space') ? 1 : 0;
}

// --- mouse: ground picking, placement ghost
const canvas = game.renderer.domElement;
const raycaster = new THREE.Raycaster();
const mouse = new THREE.Vector2();
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const ghost = new THREE.Group();
const ghostRing = new THREE.Mesh(new THREE.RingGeometry(0.9, 1.1, 32), new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.7, side: THREE.DoubleSide }));
ghostRing.rotation.x = -Math.PI / 2;
ghostRing.position.y = 0.03;
const ghostArrow = new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0.1, 0), 3, '#ffdd33', 0.8, 0.5);
ghost.add(ghostRing, ghostArrow);
ghost.visible = false;
game.scene.add(ghost);

function pickGround(ev) {
  const r = canvas.getBoundingClientRect();
  mouse.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(mouse, game.camera);
  const hit = new THREE.Vector3();
  return raycaster.ray.intersectPlane(groundPlane, hit) ? hit : null;
}

function pickObject() {
  const meshes = [...game.meshes.values()].map((m) => m.mesh).concat([...game.boxMeshes.values()]);
  const hits = raycaster.intersectObjects(meshes, false);
  if (!hits.length) return null;
  return hits[0].object.userData;
}

canvas.addEventListener('pointermove', (ev) => {
  const hit = pickGround(ev);
  const placing = state.tool !== '无' && state.tool !== '删除';
  ghost.visible = !!hit && placing;
  if (hit) {
    ghost.position.copy(hit);
    const yaw = (state.yaw * Math.PI) / 180;
    ghostArrow.setDirection(new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw)));
    ghostArrow.visible = state.tool !== '爆炸';
    ghostRing.scale.setScalar(state.tool === '爆炸' ? 4 : 1);
  }
});

let downAt = null;
canvas.addEventListener('pointerdown', (ev) => { downAt = [ev.clientX, ev.clientY]; });
canvas.addEventListener('pointerup', (ev) => {
  if (!downAt || ev.button !== 0) return;
  const moved = Math.hypot(ev.clientX - downAt[0], ev.clientY - downAt[1]);
  downAt = null;
  if (moved > 5) return; // it was a camera drag
  const hit = pickGround(ev);
  if (ev.shiftKey || state.tool === '删除') {
    const u = pickObject();
    if (u && u.body) game.removeBody(u.body);
    else if (u && u.box) game.removeBox(u.box);
    return;
  }
  if (!hit) return;
  const place = { position: [hit.x, 0, hit.z], yaw: (state.yaw * Math.PI) / 180 };
  switch (state.tool) {
    case '放置障碍物': game.spawnObstacle(obs.type, place, { ...obs }); break;
    case '放置并驾驶':
      if (game.player && !game.player.autopilot) game.player.input = { throttle: 0, brake: 0, steer: 0, handbrake: 0 };
      game.spawnVehicle(vehicleParams(), place, { player: true });
      state.camera = '追车'; applyCamera();
      break;
    case '放置AI车(直行)': game.spawnVehicle(vehicleParams(), place, { ai: true, speed: state.aiSpeed }); break;
    case '放置停放车': game.spawnVehicle(vehicleParams(), place, { parked: true }); break;
    case '爆炸': game.world.blast(hit.x, 0.5, hit.z, 4, state.blastStrength); break;
  }
});

// ------------------------------------------------------------------ HUD
const elSpd = document.getElementById('spd');
const elDmg = document.getElementById('dmgbar');
const elStats = document.getElementById('stats');
const elToast = document.getElementById('toast');
let toastTimer = 0;
function toast(msg) {
  elToast.textContent = msg;
  elToast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elToast.classList.remove('show'), 2200);
}

let last = performance.now(), fps = 60, hudTimer = 0;
function frame(now) {
  const dt = (now - last) / 1000;
  last = now;
  fps = fps * 0.95 + (1 / Math.max(dt, 1e-3)) * 0.05;
  applyPlayerInput();
  game.update(dt);
  hudTimer += dt;
  if (hudTimer > 0.1) {
    hudTimer = 0;
    const p = game.player;
    elSpd.textContent = p && p.alive ? Math.round(Math.abs(p.speed) * 3.6) : 0;
    elDmg.style.width = p && p.alive ? `${(p.damage() * 100).toFixed(0)}%` : '0%';
    const W = game.world;
    elStats.textContent = `FPS ${fps.toFixed(0)} · 物理 ${game.physMs.toFixed(1)} ms · 节点 ${W.nNodes} · 梁 ${W.nBeams} · 接触对 ${W.stats.pairs} · 断裂 ${W.stats.broken}`;
  }
  requestAnimationFrame(frame);
}

loadScene(state.scene);
requestAnimationFrame(frame);
