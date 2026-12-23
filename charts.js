/* =============================================================================
 * charts.js —— 手写 Canvas 图表（无第三方图表库）
 *   1) drawTimeSeries   观测点 η(t) 滚动时间窗曲线
 *   2) drawDecomposition 四分潮"生长"动画子视图（四条分潮 + 合成曲线）
 * ========================================================================== */
(function (global) {
  'use strict';

  var FONT = '12px "Microsoft YaHei", "PingFang SC", sans-serif';
  var FONT_S = '11px "Microsoft YaHei", "PingFang SC", sans-serif';

  var OMEGA_DEG_H = { M2: 28.984, S2: 30.0, K1: 15.041, O1: 13.943 };
  var COLORS = { M2: '#1f77b4', S2: '#2ca02c', K1: '#d62728', O1: '#9467bd', SUM: '#0b3d91' };

  function setupCanvas(cv, w, h) {
    var dpr = Math.min(2, global.devicePixelRatio || 1);
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return ctx;
  }

  function pad2(v) { return v < 10 ? '0' + v : '' + v; }

  /**
   * 时间轴刻度标签。
   * 给了 epoch（模型起点的绝对时刻，秒）就显示钟点（06:00，**UTC**，和状态栏同一套基准），
   * 否则显示相对小时（-6h）
   */
  function axisLabel(o, hh) {
    if (hh === 0) return '现在';
    if (o.epoch === undefined || o.epoch === null) return hh + 'h';
    var d = new Date((o.epoch + o.tNow + hh * 3600) * 1000);
    return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
  }

  function niceTicks(min, max, n) {
    var span = max - min;
    if (span <= 0) return [min];
    var step = Math.pow(10, Math.floor(Math.log10(span / n)));
    var err = span / n / step;
    if (err >= 7.5) step *= 10; else if (err >= 3.5) step *= 5; else if (err >= 1.5) step *= 2;
    var out = [], v = Math.ceil(min / step) * step;
    for (; v <= max + 1e-9; v += step) out.push(Math.abs(v) < 1e-9 ? 0 : v);
    return out;
  }

  // ---------------------------------------------------------------------------
  //  1. 观测点 η(t) 滚动时间窗
  // ---------------------------------------------------------------------------
  /**
   * @param {HTMLCanvasElement} cv
   * @param {Object} o
   *   times, values : 完整记录（秒 / 米）
   *   tNow          : 当前模拟时间（秒），窗口右端
   *   windowHours   : 滚动时间窗长度
   *   spinupEnd     : 冷启动结束时刻（画阴影）
   *   yRange        : [min,max]，不给则自动
   */
  function drawTimeSeries(cv, o) {
    var W = o.width || cv.parentNode.clientWidth, H = o.height || 190;
    var ctx = setupCanvas(cv, W, H);
    var mL = 44, mR = 10, mT = o.obs ? 24 : 10, mB = 22;
    var pw = W - mL - mR, ph = H - mT - mB;
    var tNow = o.tNow, win = (o.windowHours || 24) * 3600;
    var t0 = tNow - win, t1 = tNow;

    // 取窗口内样本（模型）
    var xs = [], ys = [];
    var T = o.times, V = o.values;
    var lo = Math.max(0, lowerBound(T, t0) - 1);
    for (var k = lo; k < T.length; k++) { xs.push(T[k]); ys.push(V[k]); }

    // ---- 实测（可选）：先算均值对齐，因为观测相对未知基准面 ----
    var obs = null, obsShift = 0, mMean = 0, oMean = 0, nObs = 0;
    if (o.obs && o.obs.length) {
      var os = [], ov = [];
      for (k = 0; k < o.obs.length; k++) {
        var ot = o.obs[k][0], oy = o.obs[k][1];
        if (ot < t0 - 1 || ot > t1 + 1) continue;
        os.push(ot); ov.push(oy);
      }
      if (ov.length > 3) {
        for (k = 0; k < ov.length; k++) oMean += ov[k];
        oMean /= ov.length; nObs = ov.length;
        // 模型均值（同窗口）
        var ms = 0;
        for (k = 0; k < ys.length; k++) ms += ys[k];
        mMean = ys.length ? ms / ys.length : 0;
        obsShift = o.mode === 'raw' ? 0 : (mMean - oMean);
        obs = { t: os, v: ov, shift: obsShift };
      }
    }

    // y 范围
    var ymin = 1e9, ymax = -1e9;
    for (k = 0; k < ys.length; k++) { if (ys[k] < ymin) ymin = ys[k]; if (ys[k] > ymax) ymax = ys[k]; }
    if (o.base && o.base.values) {
      for (k = 0; k < o.base.values.length; k++) {
        var bz = o.base.values[k];
        if (bz < ymin) ymin = bz; if (bz > ymax) ymax = bz;
      }
    }
    if (obs) {
      for (k = 0; k < obs.v.length; k++) {
        var z = obs.v[k] + obs.shift;
        if (z < ymin) ymin = z; if (z > ymax) ymax = z;
      }
    }
    if (!isFinite(ymin)) { ymin = -1; ymax = 1; }
    var pad = Math.max(0.1, (ymax - ymin) * 0.15);
    ymin -= pad; ymax += pad;
    if (o.yRange) { ymin = Math.min(ymin, o.yRange[0]); ymax = Math.max(ymax, o.yRange[1]); }

    var X = function (t) { return mL + (t - t0) / (t1 - t0) * pw; };
    var Y = function (v) { return mT + ph - (v - ymin) / (ymax - ymin) * ph; };

    // 背景 + 网格
    ctx.fillStyle = '#fbfdff'; ctx.fillRect(mL, mT, pw, ph);
    // spin-up 阴影
    if (o.spinupEnd && o.spinupEnd > t0) {
      var sx = X(Math.min(o.spinupEnd, t1));
      ctx.fillStyle = 'rgba(255,196,0,0.13)';
      ctx.fillRect(mL, mT, sx - mL, ph);
      ctx.fillStyle = 'rgba(150,110,0,0.85)'; ctx.font = FONT_S;
      if (sx - mL > 54) ctx.fillText('冷启动过渡', mL + 4, mT + 12);
    }
    ctx.strokeStyle = '#e4ebf2'; ctx.lineWidth = 1;
    ctx.font = FONT_S; ctx.fillStyle = '#5a6b7d';
    var yt = niceTicks(ymin, ymax, 4);
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (k = 0; k < yt.length; k++) {
      var yy = Y(yt[k]);
      ctx.beginPath(); ctx.moveTo(mL, yy); ctx.lineTo(mL + pw, yy); ctx.stroke();
      ctx.fillText(yt[k].toFixed(1), mL - 5, yy);
    }
    // 0 线
    if (ymin < 0 && ymax > 0) {
      ctx.strokeStyle = '#c9d6e2';
      ctx.beginPath(); ctx.moveTo(mL, Y(0)); ctx.lineTo(mL + pw, Y(0)); ctx.stroke();
    }
    // x 轴时间刻度（相对当前时刻的小时数）
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    var stepH = (o.windowHours || 24) > 30 ? 12 : (o.windowHours > 14 ? 6 : 3);
    for (var hh = -Math.floor((o.windowHours || 24) / stepH) * stepH; hh <= 0; hh += stepH) {
      var tx = X(tNow + hh * 3600);
      if (tx < mL - 1 || tx > mL + pw + 1) continue;
      ctx.strokeStyle = '#eef3f8';
      ctx.beginPath(); ctx.moveTo(tx, mT); ctx.lineTo(tx, mT + ph); ctx.stroke();
      ctx.fillStyle = '#5a6b7d';
      ctx.fillText(axisLabel(o, hh), tx, mT + ph + 5);
    }
    // 基线曲线（风暴潮模式下 = 纯天文潮，用来对比增水）：虚线，垫在模型下面
    if (o.base && o.base.times && o.base.times.length > 1) {
      ctx.save();
      ctx.beginPath(); ctx.rect(mL, mT, pw, ph); ctx.clip();
      ctx.strokeStyle = '#7f8c9b'; ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 3]);
      ctx.beginPath();
      var first = true;
      for (k = 0; k < o.base.times.length; k++) {
        var bt = o.base.times[k];
        if (bt < t0 - 1 || bt > t1 + 1) continue;
        var bx = X(bt), by = Y(o.base.values[k]);
        if (first) { ctx.moveTo(bx, by); first = false; } else ctx.lineTo(bx, by);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // 实测曲线（先画，垫在模型下面）
    if (obs) {
      ctx.save();
      ctx.beginPath(); ctx.rect(mL, mT, pw, ph); ctx.clip();
      ctx.strokeStyle = '#e08a00';
      ctx.lineWidth = 2.0;
      ctx.lineJoin = 'round';
      ctx.setLineDash([]);
      ctx.beginPath();
      for (k = 0; k < obs.t.length; k++) {
        var ox = X(obs.t[k]), oy2 = Y(obs.v[k] + obs.shift);
        if (k === 0) ctx.moveTo(ox, oy2); else ctx.lineTo(ox, oy2);
      }
      ctx.stroke();
      ctx.restore();
      // 图例
      ctx.font = FONT_S; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.strokeStyle = '#e08a00'; ctx.lineWidth = 2.4;
      ctx.beginPath(); ctx.moveTo(mL + 2, 10); ctx.lineTo(mL + 18, 10); ctx.stroke();
      ctx.fillStyle = '#8a5500';
      ctx.fillText('实测 ' + (o.obsLabel || '观测') + (o.mode === 'raw' ? '' : '（已对齐均值）'), mL + 22, 4);
      ctx.strokeStyle = o.color || '#0b3d91'; ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(mL + 250, 10); ctx.lineTo(mL + 266, 10); ctx.stroke();
      ctx.fillStyle = '#0b3d91';
      ctx.fillText('模型', mL + 270, 4);
    }
    // 基线圈图例（没有实测时也画）
    if (o.base && o.base.times && o.base.times.length > 1) {
      ctx.font = FONT_S; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      var lx = obs ? (mL + 316) : (mL + 2);
      ctx.strokeStyle = '#7f8c9b'; ctx.lineWidth = 1.5; ctx.setLineDash([5, 3]);
      ctx.beginPath(); ctx.moveTo(lx, 10); ctx.lineTo(lx + 16, 10); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#5a6b7d';
      ctx.fillText(o.baseLabel || '纯天文潮', lx + 20, 4);
    }

    // 曲线
    if (xs.length > 1) {
      ctx.save();
      ctx.beginPath(); ctx.rect(mL, mT, pw, ph); ctx.clip();
      ctx.strokeStyle = o.color || '#0b3d91'; ctx.lineWidth = 1.6;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (k = 0; k < xs.length; k++) {
        var px = X(xs[k]), py = Y(ys[k]);
        if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.stroke();
      // 当前值圆点
      var lastx = xs[xs.length - 1], lasty = ys[ys.length - 1];
      ctx.fillStyle = o.color || '#0b3d91';
      ctx.beginPath(); ctx.arc(X(lastx), Y(lasty), 3, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
    // 边框
    ctx.strokeStyle = '#c9d6e2'; ctx.lineWidth = 1;
    ctx.strokeRect(mL + 0.5, mT + 0.5, pw, ph);
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillStyle = '#5a6b7d'; ctx.font = FONT_S;
    ctx.fillText('η (m)', 4, mT - 2);
    if (xs.length < 2) {
      ctx.fillStyle = '#93a3b3';
      ctx.fillText('等待模型运行…', mL + 10, mT + ph / 2);
    }
  }

  function lowerBound(arr, v) {
    var lo = 0, hi = arr.length;
    while (lo < hi) { var m = (lo + hi) >> 1; if (arr[m] < v) lo = m + 1; else hi = m; }
    return lo;
  }

  // ---------------------------------------------------------------------------
  //  2. 四分潮拆解（生长动画）
  // ---------------------------------------------------------------------------
  /**
   * @param cv canvas
   * @param o {
   *   fit     : harmonicFit() 的返回值
   *   tNow    : 当前模拟时间 (s)
   *   windowHours
   *   progress: 0..1  生长动画进度
   * }
   */
  function drawDecomposition(cv, o) {
    var W = o.width || 860, H = o.height || 470;
    var ctx = setupCanvas(cv, W, H);
    var mL = 58, mR = 64, mT = 16, mB = 26;
    var pw = W - mL - mR;
    var fit = o.fit;
    var win = (o.windowHours || 24) * 3600;
    var t0 = o.tNow - win, t1 = o.tNow;
    var X = function (t) { return mL + (t - t0) / (t1 - t0) * pw; };

    if (!fit || !fit.ok) {
      ctx.fillStyle = '#8a9aab'; ctx.font = FONT;
      ctx.textAlign = 'center';
      ctx.fillText(fit && fit.reason ? fit.reason : '记录长度不足，无法做四分潮拆解', W / 2, H / 2);
      ctx.font = FONT_S;
      ctx.fillText('（"快进 1 天 / 15 天"可以快速积累记录）', W / 2, H / 2 + 22);
      return;
    }

    // 行布局：合成 3 份，四条分潮各 1 份
    var gap = 10;
    var compH = Math.round((H - mT - mB - gap * 5) * 0.40);
    var rowH = Math.round((H - mT - mB - gap * 5 - compH) / 4);
    var progress = o.progress === undefined ? 1 : o.progress;

    // ---- 合成行 ----
    var yComp = mT;
    var sumMax = 0, k;
    for (k = 0; k < fit.consts.length; k++) sumMax += fit.consts[k].A;
    sumMax = Math.max(0.3, sumMax * 1.08);

    // 合成曲线生长进度：前 80% 用于四条分潮，最后 20% 画合成
    var perRow = 0.8 / 4;
    var sumProg = Math.max(0, Math.min(1, (progress - 0.8) / 0.2));

    function rowFrame(y, h, label, sub, maxAbs, color, frac, fn) {
      // 背景
      ctx.fillStyle = '#fbfdff'; ctx.fillRect(mL, y, pw, h);
      ctx.strokeStyle = '#c9d6e2'; ctx.lineWidth = 1;
      ctx.strokeRect(mL + 0.5, y + 0.5, pw, h);
      // 0 线
      var y0 = y + h / 2;
      ctx.strokeStyle = '#dde7f0';
      ctx.beginPath(); ctx.moveTo(mL, y0); ctx.lineTo(mL + pw, y0); ctx.stroke();
      // ± 刻度
      ctx.font = FONT_S; ctx.fillStyle = '#7c8b9a'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      ctx.fillText('+' + maxAbs.toFixed(2), mL - 4, y + 6);
      ctx.fillText('-' + maxAbs.toFixed(2), mL - 4, y + h - 6);
      // 曲线
      if (frac > 0) {
        ctx.save();
        ctx.beginPath(); ctx.rect(mL, y, pw * frac, h); ctx.clip();
        ctx.strokeStyle = color; ctx.lineWidth = 1.8; ctx.lineJoin = 'round';
        ctx.beginPath();
        var N = 220;
        for (var q = 0; q <= N; q++) {
          var t = t0 + (t1 - t0) * q / N;
          var v = fn(t);
          var px = X(t), py = y0 - v / maxAbs * (h / 2 - 3);
          if (q === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.stroke();
        ctx.restore();
      }
      // 标签
      ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.font = FONT;
      ctx.fillStyle = color;
      ctx.fillText(label, mL + 6, y + 4);
      ctx.font = FONT_S; ctx.fillStyle = '#6b7b8b';
      ctx.fillText(sub, mL + 6 + ctx.measureText(label).width + 22, y + 6);
    }

    // 合成行
    (function () {
      var y = yComp, h = compH;
      ctx.fillStyle = '#f4f8fd'; ctx.fillRect(mL, y, pw, h);
      ctx.strokeStyle = '#b8c8d8'; ctx.strokeRect(mL + 0.5, y + 0.5, pw, h);
      var y0 = y + h / 2;
      ctx.strokeStyle = '#dde7f0';
      ctx.beginPath(); ctx.moveTo(mL, y0); ctx.lineTo(mL + pw, y0); ctx.stroke();
      ctx.font = FONT_S; ctx.fillStyle = '#7c8b9a'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      ctx.fillText('+' + sumMax.toFixed(2), mL - 4, y + 8);
      ctx.fillText('-' + sumMax.toFixed(2), mL - 4, y + h - 8);
      if (sumProg > 0) {
        ctx.save();
        ctx.beginPath(); ctx.rect(mL, y, pw * sumProg, h); ctx.clip();
        ctx.strokeStyle = COLORS.SUM; ctx.lineWidth = 2.2; ctx.lineJoin = 'round';
        ctx.beginPath();
        var N = 240;
        for (var q = 0; q <= N; q++) {
          var t = t0 + (t1 - t0) * q / N;
          var v = fit.mean;
          for (var c = 0; c < fit.consts.length; c++) {
            var cc = fit.consts[c];
            v += cc.A * Math.cos(OMEGA_DEG_H[cc.name] * Math.PI / 180 * (t / 3600) - cc.phi * Math.PI / 180);
          }
          var px = X(t), py = y0 - v / sumMax * (h / 2 - 4);
          if (q === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.stroke();
        ctx.restore();
      }
      ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.font = FONT;
      ctx.fillStyle = COLORS.SUM;
      ctx.fillText('合成潮位  η = 均值 + Σ 四分潮', mL + 8, y + 6);
      ctx.font = FONT_S; ctx.fillStyle = '#6b7b8b';
      ctx.fillText('拟合残差 RMS = ' + fit.rms.toFixed(3) + ' m　记录 ' +
        fit.spanHours.toFixed(1) + ' h　样本 ' + fit.n, mL + 8, y + 22);
    })();

    // 四条分潮行
    for (var r = 0; r < 4; r++) {
      var y = yComp + compH + gap + r * (rowH + gap);
      var cc = fit.consts[r];
      var frac = Math.max(0, Math.min(1, (progress - r * perRow) / perRow));
      var maxAbs = Math.max(0.05, cc.A * 1.15);
      (function (cc, frac) {
        rowFrame(y, rowH,
          cc.name,
          'A = ' + cc.A.toFixed(3) + ' m   φ = ' + cc.phi.toFixed(1) + '°' +
          (fit.separable[cc.name] ? '' : '   （记录偏短，与邻近分潮未完全分辨）'),
          maxAbs, COLORS[cc.name], frac,
          function (t) {
            return cc.A * Math.cos(OMEGA_DEG_H[cc.name] * Math.PI / 180 * (t / 3600) - cc.phi * Math.PI / 180);
          });
      })(cc, frac);
    }

    // x 轴刻度
    ctx.font = FONT_S; ctx.fillStyle = '#7c8b9a'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    var stepH = (o.windowHours || 24) > 30 ? 12 : 6;
    for (var hh = -Math.floor((o.windowHours || 24) / stepH) * stepH; hh <= 0; hh += stepH) {
      var tx = X(o.tNow + hh * 3600);
      if (tx < mL - 1 || tx > mL + pw + 1) continue;
      ctx.fillText(axisLabel(o, hh), tx, H - mB + 4);
    }
  }

  var API = {
    drawTimeSeries: drawTimeSeries,
    drawDecomposition: drawDecomposition,
    COLORS: COLORS
  };
  global.Charts = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
