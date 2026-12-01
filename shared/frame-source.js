/* 测试图内容（浏览器 / Node 共用）。
 *
 * 画面内容由真实运动驱动：圆点按场级时间移动，行映射错误或场配对错误会
 * 产生可见的梳状/跳变；右侧行码条、左上场标记与底部帧序号条用于逐行核对。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TestPattern = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  function clamp(v) { return v < 0 ? 0 : v > 255 ? 255 : v | 0; }

  // fieldTime 以“场”为单位（帧号*场数 + 场序），保证同帧两场内容不同。
  // 平滑值噪声：以粗网格随机值为控制点，双线性插值。纹理随场级时间在竖直方向平移，
  // 相邻场只平移一小步，时间距离越大差分越强，供运动边界判定使用。
  function hash2(ix, iy) {
    let h = Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967295;
  }

  function noise2(x, y, freqX, freqY) {
    const fx = x * freqX, fy = y * freqY;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    let tx = fx - ix, ty = fy - iy;
    tx = tx * tx * (3 - 2 * tx);
    ty = ty * ty * (3 - 2 * ty);
    const v00 = hash2(ix, iy), v10 = hash2(ix + 1, iy);
    const v01 = hash2(ix, iy + 1), v11 = hash2(ix + 1, iy + 1);
    const a = v00 + (v10 - v00) * tx;
    const b = v01 + (v11 - v01) * tx;
    return a + (b - a) * ty;
  }

  function clamp(v) { return v < 0 ? 0 : v > 255 ? 255 : v | 0; }

  function lumaAt(normX, normY, frameIndex, fieldIndex, lineInField, opts) {
    opts = opts || {};
    const fieldTime = opts.fieldTime != null ? opts.fieldTime : frameIndex * 2 + fieldIndex;
    let base = 46;

    // 平滑底图（低空间频率）：占画面主体，行间差分小。
    base += 30 * (noise2(normX, normY, 3, 5) - 0.5) + 14 * (noise2(normX, normY, 7, 11) - 0.5);

    // 竖直运动楔形：只在若干列带出现，沿 y 线性变化（斜纹）。相邻场只平移
    // 一小步，因此两场交织后斜纹连续；若两场内容不相邻，条纹会明显断裂。
    base += 40 * Math.sin((normY * 14 + fieldTime * 0.05) * Math.PI * 2);

    // 运动圆点：缓慢移动，用于肉眼观察合场是否连续（幅度不压过纹理）。
    const t = fieldTime / 60;
    const dotX = 0.36 + 0.22 * Math.cos(t * Math.PI * 2 * 0.5);
    const dotY = 0.50 + 0.36 * Math.sin(t * Math.PI * 2 * 0.5);
    const dx = normX - dotX, dy = normY - dotY;
    const d = Math.sqrt(dx * dx + dy * dy);
    const dot = Math.max(0, 1 - d / 0.07);
    base = base * (1 - dot) + 230 * dot;

    // 左上：场标记（奇场亮、偶场暗）
    if (normX < 0.05 && normY < 0.05) base = fieldIndex === 0 ? 248 : 16;

    // 顶部：8 色条
    if (normY >= 0.04 && normY < 0.10) {
      const band = Math.floor(normX * 8) & 7;
      base = [235, 210, 170, 145, 110, 80, 45, 8][band];
    }

    // 右侧 0.80..0.98：8 位行二进制码，逐行不同（行映射错误的直接证据）
    if (normX >= 0.80 && normX < 0.98 && normY >= 0.12) {
      const rowCode = (lineInField * 37 + fieldIndex * 101 + frameIndex * 13) & 0xff;
      const seg = Math.min(8, Math.floor((normX - 0.80) / 0.02));
      base = (rowCode >> seg) & 1 ? 242 : 12;
    }

    // 底部：帧号二进制条（核对呈现时间）
    if (normY > 0.96) {
      const bit = Math.min(7, Math.floor(normX / 0.12));
      base = (frameIndex >> bit) & 1 ? 250 : 20;
    }

    return clamp(base);
  }

  function rgbaAt(normX, normY, frameIndex, fieldIndex, lineInField, opts) {
    const y = lumaAt(normX, normY, frameIndex, fieldIndex, lineInField, opts);
    // 场染色：奇场偏暖、偶场偏冷，便于肉眼确认配对
    if (fieldIndex === 0) return [clamp(y * 0.92), clamp(y), clamp(y * 0.96)];
    return [clamp(y), clamp(y * 0.94), clamp(y * 0.88)];
  }

  return { lumaAt, rgbaAt };
});
