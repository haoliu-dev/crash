import * as THREE from 'three';
import GUI from 'lil-gui';
import { Game } from './Game.js';
import { VEHICLE_PRESETS } from './physics/builders.js';
import { OBSTACLE_TYPES } from './physics/Simulation.js';
import { SCENES, makeSceneAPI } from './scenes.js';

const game = new Game(document.getElementById('c'));
window.game = game; // debugging

// ------------------------------------------------------------------ state
const state = {
  scene: '游乐场',
  tool: '驾驶',
  yaw: 0,
  aiSpeed: 60,
  blastStrength: 25,
  slowScale: 0.15,
  substeps: 16,
  gpu: true,
  friction: 0.9,
};
const veh = { preset: '轿车', ...VEHICLE_PRESETS['轿车'] };
const obs = { strength: 1, wallWidth: 6, wallHeight: 2.4, poleHeight: 5, brickCols: 9, brickRows: 7, crateRows: 3, rampAngle: 15, rampLength: 8 };
// each obstacle type only receives the panel parameters that belong to it
function obstacleOptions(type) {
  const o = { strength: obs.strength };
  if (type === '混凝土墙') { o.width = obs.wallWidth; o.height = obs.wallHeight; }
  else if (type === '砖墙') { o.cols = obs.brickCols; o.rows = obs.brickRows; }
  else if (type === '路灯杆' || type === '木电线杆') o.height = obs.poleHeight;
  else if (type === '木箱堆') o.rows = obs.crateRows;
  else if (type === '跳台') { o.rampAngle = obs.rampAngle; o.rampLength = obs.rampLength; o.rampWidth = 5; }
  return o;
}
const vehicleParams = () => { const { preset, ...p } = veh; return { ...p }; };

// ------------------------------------------------------------------ helpers
const $ = (id) => document.getElementById(id);
const elToast = $('toast');
let toastTimer = 0;
function toast(msg) {
  elToast.textContent = msg;
  elToast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elToast.classList.remove('show'), 2200);
}

// Buttons that never steal keyboard focus from the game.
function button(text, title, onClick, cls = 'chip') {
  const b = document.createElement('button');
  b.className = cls;
  b.textContent = text;
  if (title) b.title = title;
  b.tabIndex = -1;
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', onClick);
  return b;
}
for (const b of document.querySelectorAll('#toolbar button')) {
  b.tabIndex = -1;
  b.addEventListener('mousedown', (e) => e.preventDefault());
}

// ------------------------------------------------------------------ scenes
const sceneAPI = makeSceneAPI(game, vehicleParams);
const sceneSel = $('sceneSel');
for (const [name, sc] of Object.entries(SCENES)) {
  const o = document.createElement('option');
  o.value = name;
  o.textContent = name;
  o.title = sc.desc;
  sceneSel.appendChild(o);
}
function loadScene(name) {
  state.scene = name;
  sceneSel.value = name;
  game.clear();
  const sc = SCENES[name];
  sc.build(sceneAPI);
  setTool('驾驶');
  if (sc.camera) {
    setCamera('orbit');
    game.camera.position.set(...sc.camera.pos);
    game.controls.target.set(...sc.camera.target);
  } else setCamera('chase');
  game.snapCamera = true;
  toast(`${name}：${sc.desc}`);
}
sceneSel.addEventListener('change', () => { loadScene(sceneSel.value); sceneSel.blur(); });
$('btnReset').addEventListener('click', () => loadScene(state.scene));

// ------------------------------------------------------------------ vehicle chips
const vehChips = $('vehChips');
const vehButtons = {};
for (const name of Object.keys(VEHICLE_PRESETS)) {
  const b = button(name, `一键换成${name}（原地）`, () => applyVehiclePreset(name, true));
  vehButtons[name] = b;
  vehChips.appendChild(b);
}
function markVehicle() { for (const [n, b] of Object.entries(vehButtons)) b.classList.toggle('active', n === veh.preset); }
function applyVehiclePreset(name, swap) {
  Object.assign(veh, VEHICLE_PRESETS[name], { preset: name });
  fVeh.controllersRecursive().forEach((c) => c.updateDisplay());
  markVehicle();
  if (swap) { game.swapPlayer(vehicleParams()); toast('换车：' + name); }
}

// ------------------------------------------------------------------ tool palette
const ICON = {
  混凝土墙: '🧱', 砖墙: '🧱', 水泥柱: '🏛', 路灯杆: '💡', 木电线杆: '🪵', 树: '🌳', 护栏: '🛤', 木栅栏: '🚧',
  交通锥: '🔺', 交通锥阵: '🔺', 油桶: '🛢', 油桶堆: '🛢', 木箱堆: '📦', 单个木箱: '📦', 集装箱: '🚛', 隔离墩: '🚧',
  假人: '🧍', 假人方阵: '👥', 小楼: '🏢', 跳台: '📐',
};
const SPECIAL_TOOLS = [
  ['驾驶', '🎮 驾驶', '不放置，只开车'],
  ['AI车', '🚗 AI车', '放置一辆按「AI车速」直行的车（当前车辆配置）'],
  ['停放车', '🅿️ 停放车', '放置一辆停着的车（当前车辆配置）'],
  ['新车驾驶', '🔑 放置并驾驶', '在点击处放一辆新车并接管'],
  ['接管', '🕹 接管车辆', '点击任意一辆车开始驾驶它'],
  ['爆炸', '💥 爆炸', '点击处产生冲击波'],
  ['删除', '🗑 删除', '点击物体删除（也可 Shift+点击）'],
];
const toolChips = $('toolChips');
const toolButtons = {};
for (const [key, label, title] of SPECIAL_TOOLS) {
  toolButtons[key] = button(label, title, () => setTool(state.tool === key ? '驾驶' : key));
  toolChips.appendChild(toolButtons[key]);
}
for (const t of OBSTACLE_TYPES) {
  const key = 'O:' + t;
  toolButtons[key] = button(`${ICON[t] || '◻️'} ${t}`, `放置${t}`, () => setTool(state.tool === key ? '驾驶' : key));
  toolChips.appendChild(toolButtons[key]);
}
$('paletteTitle').addEventListener('click', () => $('palette').classList.toggle('collapsed'));
if (window.innerHeight < 700) $('palette').classList.add('collapsed');
function setTool(t) {
  state.tool = t;
  for (const [k, b] of Object.entries(toolButtons)) b.classList.toggle('active', k === t);
  ghost.visible = false;
}

// ------------------------------------------------------------------ time & camera
const btnPause = $('btnPause'), btnSlow = $('btnSlow'), btnCam = $('btnCam');
function setPaused(p) { game.paused = p; btnPause.classList.toggle('active', p); btnPause.textContent = p ? '▶ 继续' : '⏸ 暂停'; }
function setSlow(s) { game.timeScale = s ? state.slowScale : 1; btnSlow.classList.toggle('active', s); }
function setCamera(mode) {
  game.cameraMode = mode;
  game.controls.enabled = mode === 'orbit';
  btnCam.textContent = mode === 'chase' ? '🎥 追车' : '🎥 自由视角';
  btnCam.classList.toggle('active', mode === 'orbit');
}
btnPause.addEventListener('click', () => setPaused(!game.paused));
btnSlow.addEventListener('click', () => setSlow(game.timeScale === 1));
btnCam.addEventListener('click', () => setCamera(game.cameraMode === 'chase' ? 'orbit' : 'chase'));

// ------------------------------------------------------------------ advanced GUI (collapsed)
const gui = new GUI({ title: '⚙️ 高级设置' });
const fVeh = gui.addFolder('车辆参数（换车/放置车辆时使用）');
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
fVeh.add({ go: () => { game.swapPlayer(vehicleParams()); toast('已按自定义参数换车'); } }, 'go').name('▶ 用这些参数换车');
fVeh.close();
const fObs = gui.addFolder('障碍物参数');
fObs.add(obs, 'strength', 0.1, 5, 0.05).name('强度 ×');
fObs.add(obs, 'wallWidth', 1, 16, 0.5).name('混凝土墙宽 m');
fObs.add(obs, 'wallHeight', 0.5, 6, 0.1).name('混凝土墙高 m');
fObs.add(obs, 'poleHeight', 2, 10, 0.5).name('路灯/电线杆高 m');
fObs.add(obs, 'brickCols', 2, 16, 1).name('砖墙列数');
fObs.add(obs, 'brickRows', 1, 12, 1).name('砖墙层数');
fObs.add(obs, 'crateRows', 1, 6, 1).name('木箱堆层数');
fObs.add(obs, 'rampAngle', 5, 35, 1).name('跳台角度°');
fObs.add(obs, 'rampLength', 3, 20, 0.5).name('跳台长度 m');
fObs.close();
const fTool = gui.addFolder('工具参数');
fTool.add(state, 'aiSpeed', 10, 160, 5).name('AI车速 km/h');
fTool.add(state, 'blastStrength', 5, 80, 1).name('爆炸强度');
fTool.add(state, 'slowScale', 0.02, 0.8, 0.01).name('慢动作倍率').onChange(() => { if (game.timeScale !== 1) setSlow(true); });
fTool.close();
const fPhys = gui.addFolder('物理');
fPhys.add(state, 'substeps', 8, 40, 1).name('子步/帧（精度↔速度）').onChange((v) => game.setPhysics('substeps', v));
fPhys.add(state, 'friction', 0.2, 1.2, 0.05).name('地面摩擦系数').onChange((v) => game.setPhysics('friction', v));
fPhys.add(state, 'gpu').name('GPU 加速（WebGPU）').onChange((v) => game.setPhysics('gpu', v));
fPhys.close();
gui.close();

// ------------------------------------------------------------------ focus handling
// The game always owns the keyboard. Panel inputs keep focus only while the
// user is typing a number; any driving key hands control straight back.
const GAME_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space',
  'KeyC', 'KeyP', 'KeyT', 'KeyR', 'KeyQ', 'KeyE', 'Escape', 'ShiftLeft', 'ShiftRight']);
const isTextField = (el) => el && el.tagName === 'INPUT' && (el.type === 'text' || el.type === 'number');
function releaseFocus() {
  const el = document.activeElement;
  if (el && el !== document.body && el.blur) el.blur();
  updateFocusTip();
}
gui.domElement.addEventListener('change', () => setTimeout(() => { if (!isTextField(document.activeElement)) releaseFocus(); }));
gui.domElement.addEventListener('pointerup', () => setTimeout(() => { if (!isTextField(document.activeElement)) releaseFocus(); }));
document.addEventListener('focusin', updateFocusTip);
document.addEventListener('focusout', () => setTimeout(updateFocusTip));
const focusTip = $('focusTip');
function updateFocusTip() {
  const typing = isTextField(document.activeElement) || document.activeElement?.tagName === 'SELECT';
  focusTip.className = 'focus ' + (typing ? 'ui' : 'game');
  focusTip.textContent = typing ? '⌨ 正在编辑参数 — 按 Esc 或点击画面回到驾驶' : '🎮 驾驶控制中';
}

const keys = new Set();
function sendInput() {
  game.setInput({
    throttle: keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0,
    brake: keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0,
    steer: (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0) - (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0),
    handbrake: keys.has('Space') ? 1 : 0,
    boost: keys.has('ShiftLeft') || keys.has('ShiftRight') ? 1 : 0,
  });
}
window.addEventListener('keydown', (e) => {
  const el = document.activeElement;
  if (isTextField(el) || el?.tagName === 'SELECT') {
    if (!GAME_KEYS.has(e.code)) return; // typing digits etc. into a field
    releaseFocus();
  }
  if (GAME_KEYS.has(e.code)) e.preventDefault();
  if (keys.has(e.code)) return; // auto-repeat
  keys.add(e.code);
  switch (e.code) {
    case 'KeyC': setCamera(game.cameraMode === 'chase' ? 'orbit' : 'chase'); break;
    case 'KeyP': setPaused(!game.paused); break;
    case 'KeyT': setSlow(game.timeScale === 1); toast(game.timeScale < 1 ? '慢动作' : '正常速度'); break;
    case 'KeyR': game.swapPlayer(null); toast('车辆已扶正'); break;
    case 'KeyQ': setYaw(state.yaw + 15); break;
    case 'KeyE': setYaw(state.yaw - 15); break;
    case 'Escape': setTool('驾驶'); break;
  }
  sendInput();
}, true);
window.addEventListener('keyup', (e) => { keys.delete(e.code); sendInput(); }, true);
window.addEventListener('blur', () => { keys.clear(); sendInput(); });

function setYaw(d) {
  state.yaw = ((d + 540) % 360) - 180;
  $('yawVal').textContent = state.yaw + '°';
  updateGhost();
}

// ------------------------------------------------------------------ mouse: picking & placement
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
  const meshes = [...game.bodies.values()].map((r) => r.bm.mesh).concat([...game.boxMeshes.values()]);
  const hits = raycaster.intersectObjects(meshes, false);
  return hits.length ? hits[0].object.userData : null;
}
function updateGhost() {
  const yaw = (state.yaw * Math.PI) / 180;
  ghostArrow.setDirection(new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw)));
  ghostArrow.visible = state.tool !== '爆炸';
  ghostRing.scale.setScalar(state.tool === '爆炸' ? 4 : 1);
}
canvas.addEventListener('pointermove', (ev) => {
  const hit = pickGround(ev);
  ghost.visible = !!hit && !['驾驶', '删除', '接管'].includes(state.tool);
  if (hit) { ghost.position.copy(hit); updateGhost(); }
});

let downAt = null;
canvas.addEventListener('pointerdown', (ev) => { downAt = [ev.clientX, ev.clientY]; releaseFocus(); });
canvas.addEventListener('pointerup', (ev) => {
  if (!downAt || ev.button !== 0) return;
  const moved = Math.hypot(ev.clientX - downAt[0], ev.clientY - downAt[1]);
  downAt = null;
  if (moved > 5) return; // camera drag
  const hit = pickGround(ev);
  if (ev.shiftKey || state.tool === '删除' || state.tool === '接管') {
    const u = pickObject();
    if (!u) return;
    if (state.tool === '接管') {
      const rec = game.bodies.get(u.bodyId);
      if (rec?.vehicle) { game.send({ t: 'setPlayer', id: u.bodyId }); setCamera('chase'); setTool('驾驶'); toast('已接管这辆车'); }
      return;
    }
    game.remove(u.bodyId ?? u.boxId);
    return;
  }
  if (!hit) return;
  const place = { position: [hit.x, 0, hit.z], yaw: (state.yaw * Math.PI) / 180 };
  const t = state.tool;
  if (t.startsWith('O:')) game.spawnObstacle(t.slice(2), place, obstacleOptions(t.slice(2)));
  else if (t === 'AI车') game.spawnVehicle(vehicleParams(), place, { ai: true, speed: state.aiSpeed });
  else if (t === '停放车') game.spawnVehicle(vehicleParams(), place, { parked: true });
  else if (t === '新车驾驶') { game.spawnVehicle(vehicleParams(), place, { player: true }); setCamera('chase'); setTool('驾驶'); }
  else if (t === '爆炸') game.blast([hit.x, 0.5, hit.z], state.blastStrength);
});

// ------------------------------------------------------------------ HUD & loop
const elSpd = $('spd'), elDmg = $('dmgbar'), elStats = $('stats');
let last = performance.now(), fps = 60, hudTimer = 0;
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  fps = fps * 0.95 + (1 / Math.max(dt, 1e-3)) * 0.05;
  game.update(dt);
  hudTimer += dt;
  if (hudTimer > 0.1) {
    hudTimer = 0;
    const p = game.player;
    elSpd.textContent = p ? Math.round(Math.abs(p.speed) * 3.6) : 0;
    elDmg.style.width = p ? `${(p.damage * 100).toFixed(0)}%` : '0%';
    const s = game.stats;
    if (s.nodes !== undefined) {
      const be = s.backend === 'GPU' ? 'GPU' : (s.gpuAvailable ? 'CPU' : 'CPU（无 WebGPU）');
      elStats.textContent = `FPS ${fps.toFixed(0)} · 物理 ${be} ${s.physMs.toFixed(1)} ms · 活动 ${s.awake}/${s.bodies} 物体 · 节点 ${s.nodes} · 梁 ${s.beams} · 断裂 ${s.broken}`;
    }
  }
  requestAnimationFrame(frame);
}

markVehicle();
setTool('驾驶');
setYaw(0);
updateFocusTip();
loadScene(state.scene);
requestAnimationFrame(frame);
