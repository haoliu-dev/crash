// Preset scenes. Roads: one along x (|z| < 5) and one along z (|x| < 5).
// Scenery spawns asleep (zero cost until something moving touches it).
// yaw in degrees: 0 = facing +x, 90 = facing -z.

import { VEHICLE_PRESETS } from './physics/builders.js';

const COLORS = ['#c0392b', '#16a085', '#7f8c8d', '#f39c12', '#2980b9', '#8e44ad', '#d35400', '#2c3e50', '#27ae60', '#bdc3c7'];
const RAD = Math.PI / 180;

export function makeSceneAPI(game, getPlayerParams) {
  let ci = 0;
  const api = {
    /** vehicle: preset name or params object */
    V(preset, x, z, yaw = 0, opts = {}, override = {}) {
      const base = typeof preset === 'string' ? VEHICLE_PRESETS[preset] : preset;
      const params = { ...base, ...override };
      if (!override.color && !opts.player) params.color = COLORS[ci++ % COLORS.length];
      const sleep = !opts.ai && !opts.player;
      game.spawnVehicle(params, { position: [x, 0, z], yaw: yaw * RAD }, { ...opts, sleep, parked: sleep || opts.parked });
    },
    O(type, x, z, yaw = 0, o = {}) {
      game.spawnObstacle(type, { position: [x, 0, z], yaw: yaw * RAD }, { sleep: true, ...o });
    },
    player(x, z, yaw = 0, preset = null) {
      api.V(preset || getPlayerParams(), x, z, yaw, { player: true }, preset ? {} : { color: getPlayerParams().color });
    },
    row(n, x0, z0, dx, dz, fn) { for (let i = 0; i < n; i++) fn(x0 + i * dx, z0 + i * dz, i); },
  };
  return api;
}

export const SCENES = {
  游乐场: {
    desc: '各种障碍一应俱全的综合场地',
    build({ V, O, player, row }) {
      player(-45, -2.5, 0);
      O('交通锥阵', -32, 2.5, 0);
      O('假人方阵', 0, -2.5, 90);
      O('油桶堆', 10, 3, 0);
      O('木箱堆', 18, -3, 90, { rows: 3 });
      O('砖墙', 32, 0, 90, { cols: 14, rows: 6 });
      O('混凝土墙', 55, 0, 90, { width: 10, height: 2.5 });
      O('集装箱', 62, 0, 90);
      row(8, -40, 7, 12, 0, (x) => O('路灯杆', x, 0, 0));
      row(7, -36, -9, 14, 0, (x) => O('树', x, 0, 0));
      row(5, -36, -6.5, 8.5, 0, (x) => O('护栏', x, 0, 0));
      // jump area
      O('跳台', -22, -30, 0, { rampAngle: 15, rampLength: 8 });
      row(5, -6, -30, 2.6, 0, (x) => V('轿车', x, -30, 90));
      O('集装箱', 12, -30, 90);
      O('集装箱', 12, -27.5, 90);
      // cross road
      row(4, 0, 18, 0, 6, (x, z) => V(['SUV', '微型车', '跑车', '轿车'][Math.round((z - 18) / 6)], 2.5, z, 90));
      row(3, -3, 30, 3.2, 0, (x) => O('隔离墩', x, 30, 0));
      O('小楼', 22, 24, 0);
      O('小楼', 38, 24, 0);
      O('木栅栏', 30, 16, 0, { length: 12 });
      O('假人', 26, 14, 0);
      O('假人', 34, 14, 30);
    },
  },
  城市街区: {
    desc: '楼房、行人、路边停车和来往车流',
    build({ V, O, player, row }) {
      player(-70, -2.5, 0);
      for (const side of [-1, 1]) {
        row(5, -50, side * 15, 22, 0, (x) => O('小楼', x, side * 15, 0, { nx: 7 + ((x / 22) & 1), ny: 5 + ((x / 11) & 1) }));
        row(10, -60, side * 7.2, 12, 0, (x) => O('路灯杆', x, side * 7.2, 0));
        row(7, -54, side * 8.5, 16, 0, (x) => O('树', x, side * 8.5, 0));
        row(6, -48, side * 3.9, 9, 0, (x, z, i) => { if (Math.abs(x) > 8) V(['轿车', '微型车', 'SUV'][i % 3], x, side * 3.9, side > 0 ? 180 : 0); });
        row(4, -40, side * 6.2, 18, 0, (x) => O('假人', x + 3, side * 6.2, side > 0 ? 90 : -90));
      }
      // traffic
      V('轿车', -20, -2.2, 0, { ai: true, speed: 45 });
      V('巴士', 40, 2.2, 180, { ai: true, speed: 35 });
      V('SUV', 2.2, 40, 90, { ai: true, speed: 40 });
      V('微型车', -2.2, -45, -90, { ai: true, speed: 40 });
      O('交通锥阵', 20, -1, 0);
      O('油桶堆', 60, 0, 0);
      O('隔离墩', 75, -2, 90);
      O('隔离墩', 75, 1.5, 90);
    },
  },
  对撞测试场: {
    desc: '三组车辆同时正面对撞（自由视角观看）',
    camera: { pos: [-18, 9, 26], target: [0, 1, 0] },
    build({ V, player }) {
      const pairs = [['轿车', '轿车'], ['SUV', '微型车'], ['巴士', '跑车']];
      pairs.forEach(([a, b], i) => {
        const z = (i - 1) * 12;
        V(a, -35, z - 0.3, 0, { ai: true, speed: 60 });
        V(b, 35, z + 0.3, 180, { ai: true, speed: 60 });
      });
      player(-60, 24, 0);
    },
  },
  巴士连环撞: {
    desc: '你开着自动驾驶的巴士冲进停着的车（C 切换自由视角）',
    build({ V, row }) {
      row(6, 8, -2.4, 5.4, 0, (x, z, i) => V(['轿车', '微型车', 'SUV', '跑车', '轿车', 'SUV'][i], x, -2.4, 0));
      row(6, 10, 2.4, 5.4, 0, (x, z, i) => V(['SUV', '轿车', '微型车', '轿车', '跑车', '微型车'][i], x, 2.4, 0));
      V('巴士', -40, -2.4, 0, { ai: true, speed: 70, player: true });
      V('卡车', -55, 2.4, 0, { ai: true, speed: 65 });
    },
  },
  假人保龄球: {
    desc: '15 个假人摆成三角阵，后面还有木箱墙',
    build({ O, player }) {
      player(-45, 0, 0);
      for (let r = 0; r < 5; r++) for (let i = 0; i <= r; i++) O('假人', 5 + r * 1.3, (i - r / 2) * 1.35, 90);
      O('木箱堆', 18, -2, 90, { rows: 4 });
      O('木箱堆', 18, 2.5, 90, { rows: 3 });
      O('油桶堆', 24, 0, 0);
    },
  },
  跳台飞跃: {
    desc: '冲上跳台，飞过车队和集装箱',
    build({ V, O, player, row }) {
      player(-70, 0, 0, '跑车');
      O('跳台', 0, 0, 0, { rampAngle: 16, rampLength: 9, rampWidth: 6 });
      row(6, 12, 0, 2.6, 0, (x) => V('轿车', x, 0, 90));
      V('巴士', 32, 0, 90);
      O('集装箱', 40, -1.4, 90);
      O('集装箱', 40, 1.4, 90);
      O('砖墙', 52, 0, 90, { cols: 14, rows: 8 });
      O('交通锥阵', -40, -1, 0);
    },
  },
  停车场: {
    desc: '24 辆车整齐停放，随便撞',
    build({ V, O, player, row }) {
      for (let r = 0; r < 4; r++) row(6, 10, -12 + r * 8 - 2, 2.8, 0, (x) => V(['轿车', 'SUV', '微型车', '跑车'][(x / 2.8 + r) & 3], x, -12 + r * 8 - 2, r % 2 ? 90 : -90));
      row(7, 8, -20, 3.2, 0, (x) => O('隔离墩', x, -20, 0));
      row(7, 8, 18, 3.2, 0, (x) => O('隔离墩', x, 18, 0));
      row(5, 6, -16, 0, 8, (x, z) => O('路灯杆', 6, z, 0));
      V('卡车', 50, 0, 180, { ai: true, speed: 40 });
      player(-30, 0, 0);
    },
  },
  拆迁现场: {
    desc: '开重卡撞楼、撞墙、撞柱子',
    build({ O, player, row }) {
      player(-40, 0, 0, '卡车');
      O('小楼', 10, 0, 0, { nx: 8, ny: 7, nz: 8 });
      O('小楼', 25, -12, 0);
      O('小楼', 25, 12, 0);
      row(5, -10, -8, 4, 0, (x) => O('水泥柱', x, -8, 0, { height: 4 }));
      row(5, -10, 8, 4, 0, (x) => O('水泥柱', x, 8, 0, { height: 4 }));
      O('混凝土墙', -20, -14, 0, { width: 10 });
      O('砖墙', -20, 14, 0, { cols: 14, rows: 7 });
      O('集装箱', 40, 0, 0);
      O('集装箱', 40, 2.6, 0);
      O('油桶堆', -5, 0, 0);
    },
  },
  障碍赛道: {
    desc: '锥桶绕桩、油桶、隔离墩和终点砖墙',
    build({ O, player, row }) {
      player(-80, 0, 0, '跑车');
      row(10, -60, 0, 5, 0, (x, z, i) => O('交通锥', x, (i % 2 ? 1.6 : -1.6), 0));
      row(3, -5, 0, 7, 0, (x, z, i) => { O('隔离墩', x, i % 2 ? 2.5 : -2.5, 0); });
      row(4, 18, 0, 6, 0, (x, z, i) => O('油桶', x, i % 2 ? 1.5 : -1.5, 0));
      O('跳台', 45, 0, 0, { rampAngle: 12, rampLength: 8 });
      O('木箱堆', 62, 0, 90, { rows: 3 });
      O('木栅栏', 70, 0, 90, { length: 8 });
      O('砖墙', 80, 0, 90, { cols: 14, rows: 6 });
      row(12, -70, -7, 13, 0, (x) => O('护栏', x, -7, 0));
      row(12, -70, 7, 13, 0, (x) => O('护栏', x, 7, 0));
    },
  },
  空地: {
    desc: '什么都没有，自己摆',
    build({ player }) { player(0, 0, 0); },
  },
};
