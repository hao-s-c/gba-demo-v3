/* =============================================================================
 * render.js —— Canvas 2D 平面场渲染 + 交互命中检测
 *
 * 渲染策略：把 nx×ny 个格点画成 1 像素的离屏位图，再用 drawImage 放大
 *          （imageSmoothingEnabled=false → 清晰的网格块），1550 格点每帧 < 0.5 ms。
 *
 * 三种显示模式：
 *   total  : 总水深 = 原始水深 + η，浅蓝→深蓝
 *   eta    : 只显示 η，红蓝双色（正红 / 负蓝）
 *   depth  : 静态原始水深底图（参照用）
 *
 * 陆地层（basemap）—— 三类格子分开画：
 *   海（depth>0）        : 蓝色水深 / 纯潮位场，不受底图影响
 *   陆（depth=0 且不在 no_grid 里）: 卫星图 / 深色纯色（等图）/ 浅灰蓝纯色（切纯色模式）
 *   干出格（求解器 dryFlag=1，浅水落干）: 浅灰 + 隔格加深的斜纹（DRY_A/DRY_B），
*     与"域外白 / 陆地"三种掩膜互不相同；由 app.js 的 mapState().dry 传入，不改求解。
*   模型域外（在 no_grid 里）: 平铺一层很淡的"域外"底色（默认白 #ffffff）
 *     ---- no_grid 由 tools/patch_nogrid.py 预存，= 三条开边界线外侧的非湿格。
 *     ---- 以前这里是**留空**，露出深海军蓝画布底色 → 扩大域看着"外海全黑"，
 *          容易被误认成深水或数据缺失。现在统一画 OUTSIDE 色（白），
 *          并可用 opt.outsideColor 改成别的颜色（页面里用白）。
 *   底图只认 data/land_satellite.jpg（真实静态卫星图）；没有就纯色占位 + UI 标"等待卫星图"，
 *   不生成任何假纹理、不联网抓瓦片。
 *   对齐：**逐格按该格自己的经纬度范围取卫星图**（lonE[i]..lonE[i+1] / latE[j]..latE[j+1]），
 *   所以非均匀网格（内区 0.01°、外海 0.10°）也对得齐，不会漂移。
 *   清晰度：陆格层烘在画布设备像素上（每格一个 drawImage 源矩形→目标矩形），
 *   不是烘在 nx×ny 网格分辨率再放大。
 *   不用 getImageData 读底图像素 —— file:// 下画布算被污染会抛 SecurityError。
 * ========================================================================== */
(function (global) {
  'use strict';

  function clamp01(x) { return x < 0 ? 0 : (x > 1 ? 1 : x); }
  function lerp(a, b, t) { return a + (b - a) * t; }

  // ---- 色标 ----
  // 水深：浅蓝(浅) → 深蓝(深)；用 sqrt 拉伸以突出浅水区（河口）的变化
  var DEPTH_STOPS = [
    [0.00, 233, 246, 255],
    [0.10, 190, 229, 250],
    [0.28, 124, 193, 236],
    [0.50, 58, 146, 213],
    [0.75, 20, 92, 176],
    [1.00, 7, 38, 104]
  ];
  // 潮位：负 蓝 / 0 近白 / 正 红
  var ETA_NEG = [24, 84, 196], ETA_MID = [246, 246, 244], ETA_POS = [198, 40, 40];
  var LAND = [188, 196, 202], LAND_EDGE = [150, 160, 168];
  var LAND_WAIT = [58, 72, 62];       // 等待卫星图时陆格的深灰绿占位色（纯色，不是纹理）
  var OUTSIDE = [255, 255, 255];      // 模型域外（no_grid）的平铺底色：白（原先是透出深色画布）
  // 干出格（浅水落干，求解器里的"干格"）：浅灰底 + **两格宽的斜纹带**。
  // 之前用 ((i+j)&1) 隔格交替 → 放大后是 1 格 1 格的**棋盘**，容易被误当成"水位/流速
  // 数据的高频振荡"（实际是掩膜本身的花纹）。现在改成 ((i+j)>>1)&1 → 斜向 2 格宽的条带，
  // 一眼就能看出是"遮罩"而不是数据。只是显示，不改任何计算。
  var DRY_A = [232, 234, 239];
  var DRY_B = [198, 202, 212];

  function depthColor(t) {
    t = clamp01(t);
    for (var i = 1; i < DEPTH_STOPS.length; i++) {
      if (t <= DEPTH_STOPS[i][0]) {
        var a = DEPTH_STOPS[i - 1], b = DEPTH_STOPS[i];
        var f = (t - a[0]) / (b[0] - a[0]);
        return [Math.round(lerp(a[1], b[1], f)), Math.round(lerp(a[2], b[2], f)), Math.round(lerp(a[3], b[3], f))];
      }
    }
    var z = DEPTH_STOPS[DEPTH_STOPS.length - 1];
    return [z[1], z[2], z[3]];
  }

  function etaColor(t) {                      // t ∈ [-1, 1]
    t = t < -1 ? -1 : (t > 1 ? 1 : t);
    var c = t < 0 ? ETA_NEG : ETA_POS, f = Math.abs(t);
    return [Math.round(lerp(ETA_MID[0], c[0], f)),
            Math.round(lerp(ETA_MID[1], c[1], f)),
            Math.round(lerp(ETA_MID[2], c[2], f))];
  }

  // ===========================================================================
  function MapRenderer(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.off = document.createElement('canvas');
    this.octx = this.off.getContext('2d');
    this.grid = null;
    this.cs = 12;                 // 单格像素
    this.ox = 0; this.oy = 0;
    this.etaScale = 2.5;          // η 模式的色标上限 (m)
    this.depthScale = 50;         // 水深模式色标上限 (m)
    this.img = null;
    this.dpr = 1;
    // ---- 陆地层（底图）----
    this.landLayer = null;         // 离屏画布（画布设备像素），只有陆格像素，其余透明
    this.landImage = null;         // data/land_satellite.jpg 载入后的 Image
    this.landSource = '';          // 'satellite' | 'waiting'（还没放图）
    this.landInfo = '';            // 给界面显示的一行说明
    this.landBBox = null;          // 卫星图自己的经纬度范围
    this.landCount = 0;            // 陆格数
    this.noGridCount = 0;          // 模型域外（远海）格数
    this.outsideColor = OUTSIDE.slice();   // 模型域外铺什么颜色（默认白）
    this.basemap = 'sat';          // 'sat'（卫星/纯色占位）| 'flat'（纯色陆地）
    // ---- 风场矢量箭头（目视检查用，不参与任何计算）----
    this.windStride = 5;           // 抽稀：每 5 格画一个箭头（4~6 都行）
    this.windPxPerMs = 1.15;       // 每 1 m/s 对应多少像素（20 m/s → 23 px，不会跟邻格糊在一起）
    this.windMinSpeed = 0.5;       // 低于这个风速不画（远海 / 蛛网半径外是 0）
    this.windMinLen = 2;           // 箭头短于这个像素数也不画（0.5 m/s 只画得出 1 px 的点，
                                   // 那是视觉噪声）。风场越界衰减时箭头就是靠这条逐个消失的。
    this._arrowBuf = null;
  }

  MapRenderer.prototype.setGrid = function (grid) {
    this.grid = grid;
    this.off.width = grid.nx; this.off.height = grid.ny;
    this.img = this.octx.createImageData(grid.nx, grid.ny);
    // 非均匀网格（内区 0.01°、外海加粗到 0.10°）下，图上每个格仍画成同样大小：
    // 这是"计算网格视图"，格宽在图上不按比例（真要按比例，最细格 1 px 时整幅要 4000+ px）。
    // 经纬度标注改用真实格心坐标，所以能看出内区被压缩的位置。
    this.nonUniform = !!(grid.dxCell && grid.dyCell);
    // 换网格 → 陆格集合和经纬度范围都变了，陆格层必须重烘（图本身不用重载）
    this.landLayer = null;
    this._landMaskCache = null;
    this.landInfo = '';
  };

  /**
   * 经纬度 → 像素的坐标轴边界（度）。
   *   均匀网格：lon0 + i*dlon
   *   非均匀网格：meta.lon_w + cumsum(meta.dx_deg)（loadScenario 里 parseGrid 构造的）
   * 底图取样完全用这套边界，所以"缩放/平移漂移"在这套写法下不可能出现。
   */
  MapRenderer.prototype._axisEdges = function () {
    var g = this.grid, m = g.meta || {}, i, j;
    var lonE = null, latE = null;
    if (Array.isArray(m.dx_deg) && m.lon_w !== undefined && m.dx_deg.length >= g.nx) {
      lonE = new Float64Array(g.nx + 1); lonE[0] = m.lon_w;
      for (i = 0; i < g.nx; i++) lonE[i + 1] = lonE[i] + m.dx_deg[i];
    } else if (m.lon0 !== undefined && m.dlon) {
      lonE = new Float64Array(g.nx + 1);
      for (i = 0; i <= g.nx; i++) lonE[i] = m.lon0 + i * m.dlon;
    }
    if (Array.isArray(m.dy_deg) && m.lat_s !== undefined && m.dy_deg.length >= g.ny) {
      latE = new Float64Array(g.ny + 1); latE[0] = m.lat_s;
      for (j = 0; j < g.ny; j++) latE[j + 1] = latE[j] + m.dy_deg[j];
    } else if (m.lat0 !== undefined && m.dlat) {
      latE = new Float64Array(g.ny + 1);
      for (j = 0; j <= g.ny; j++) latE[j] = m.lat0 + j * m.dlat;
    }
    if (!lonE || !latE) return null;
    return { lonE: lonE, latE: latE };
  };

  /** 网格经纬度范围（底图的默认范围） */
  MapRenderer.prototype.gridBBox = function () {
    var e = this._axisEdges();
    if (!e) return null;
    return {
      lonW: e.lonE[0], lonE: e.lonE[e.lonE.length - 1],
      latS: e.latE[0], latN: e.latE[e.latE.length - 1]
    };
  };

  /**
   * 陆地底色三态：
   *   'sat'  卫星底图（有图就用图，没图就用深色纯色占位并标"等待卫星图"）
   *   'ph'   占位：不管有没有图，一律深色纯色占位
   *   'flat' 纯色陆地：老版本的浅灰蓝纯色
   */
  MapRenderer.prototype.setBasemap = function (mode) {
    this.basemap = (mode === 'flat' || mode === 'ph') ? mode : 'sat';
  };

  /**
   * 陆格掩膜：哪些格该铺陆地基底。
   *   = 非湿格 **减去** meta.no_grid（模型域外的远海）
   * no_grid 由 tools/patch_nogrid.py 预存在网格 JSON 里（三条开边界线以外的格点）。
   * 没有这个字段的老网格（小域）→ 所有非湿格都算陆地，行为不变。
   */
  MapRenderer.prototype._landMask = function () {
    var g = this.grid, n = g.nx * g.ny;
    if (this._landMaskCache && this._landMaskN === n) return this._landMaskCache;
    var noGrid = g.noGrid || ((g.meta && Array.isArray(g.meta.no_grid)) ? g.meta.no_grid : null);
    var skip = null;
    if (noGrid && noGrid.length) {
      skip = new Uint8Array(n);
      for (var q = 0; q < noGrid.length; q++) {
        var ix = noGrid[q];
        if (ix >= 0 && ix < n) skip[ix] = 1;
      }
    }
    var mk = new Uint8Array(n), cnt = 0;
    for (var k = 0; k < n; k++) {
      if (!g.wet[k] && !(skip && skip[k])) { mk[k] = 1; cnt++; }
    }
    this._landMaskCache = mk; this._landMaskN = n;
    this.landCount = cnt;                       // 陆格数
    this.noGridCount = noGrid ? noGrid.length : 0;
    return mk;
  };

  /**
   * 模型域外（no_grid）掩膜：这些格既不是水也不是陆地，画 OUTSIDE 底色。
   * 没有 no_grid 的老网格（小域）→ 返回 null，行为不变（所有非湿格都算陆地）。
   */
  MapRenderer.prototype._outsideMask = function () {
    var g = this.grid, n = g.nx * g.ny;
    if (this._outsideCache && this._outsideN === n) return this._outsideCache;
    var noGrid = g.noGrid || ((g.meta && Array.isArray(g.meta.no_grid)) ? g.meta.no_grid : null);
    var mk = null;
    if (noGrid && noGrid.length) {
      mk = new Uint8Array(n);
      for (var q = 0; q < noGrid.length; q++) {
        var ix = noGrid[q];
        if (ix >= 0 && ix < n) mk[ix] = 1;
      }
    }
    this._outsideCache = mk; this._outsideN = n;
    return mk;
  };

  /**
   * 载入真实卫星底图。只认 data/land_satellite.jpg（用户自己放的静态图），
   * 联网抓瓦片 / 程序生成假纹理都不做：
   *   载不到 → landSource='waiting'，陆格先用纯色占位，界面标"等待卫星图"。
   * 可选 data/land_satellite.json 声明这张图自己的经纬度范围（不在网格 bbox 对上时用）。
   * @returns {Promise<string>} 'satellite' | 'waiting'
   */
  MapRenderer.prototype.loadLand = function (url, opt) {
    var self = this;
    opt = opt || {};
    url = url || 'data/land_satellite.jpg';
    var gridAtStart = this.grid;
    return new Promise(function (resolve) {
      if (typeof global.Image !== 'function') { resolve(self._setWaiting()); return; }
      var img = new global.Image();
      img.onload = function () {
        if (self.grid !== gridAtStart) { resolve(self.landSource || 'waiting'); return; }
        var gridBb = self.gridBBox();
        var finish = function (bb) {
          if (self.grid !== gridAtStart) { resolve(self.landSource || 'waiting'); return; }
          self.landImage = img;
          self.landBBox = bb || bbox;
          self.landSource = 'satellite';
          self.landLayer = null;
          self._bakeLandLayer();
          resolve('satellite');
        };
        if (opt.bbox) { finish(opt.bbox); return; }     // 调用方直接给了图自己的经纬度范围
        if (opt.bboxMeta !== false && typeof global.fetch === 'function' &&
            global.location && /^https?:/.test(global.location.protocol)) {
          global.fetch(opt.bboxUrl || 'data/land_satellite.json').then(function (r) {
            return r.ok ? r.json() : null;
          }).then(function (jb) {
            if (jb && jb.lon_w !== undefined && jb.lon_e !== undefined) {
              finish({ lonW: +jb.lon_w, lonE: +jb.lon_e, latS: +jb.lat_s, latN: +jb.lat_n });
            } else finish(gridBb);
          }).catch(function () { finish(gridBb); });
        } else finish(gridBb);
      };
      img.onerror = function () {
        if (self.grid !== gridAtStart) { resolve(self.landSource || 'waiting'); return; }
        self.landImage = null;
        self.landLayer = null;
        resolve(self._setWaiting());
      };
      img.src = url;
    });
  };

  /** 没拿到卫星图：陆格用纯色占位，不改任何纹理（不做假底图） */
  MapRenderer.prototype._setWaiting = function () {
    this.landSource = 'waiting';
    this.landLayer = null;
    this.landImage = null;
    return 'waiting';
  };

  /**
   * 把卫星图烘成"陆格层"（离屏画布，尺寸 = 画布设备像素），只画陆格：
   *   逐格 drawImage(img, 该格经纬度对应的源矩形 → 该格在画布上的矩形)
   * 所以：
   *   · 严格按陆格掩膜裁剪 —— 海域、模型域外的远海都不画（层里是透明）；
   *   · 非均匀网格也对得齐 —— 第 i 列的像素位置与列宽都来自网格自己（sxPix = W/nx），
   *     源矩形用该格真实的 lonE[i]..lonE[i+1] / latE[j]..latE[j+1]，不靠"整幅拉伸"；
   *   · 在设备像素上烘（不是网格分辨率），所以不会糊 —— 每格拿到的是卫星图上那块
   *     区域的平均色，而不是先缩到 1 px 再放大。
   * 不用 getImageData 读底图像素（file:// 下画布算被污染，会抛 SecurityError）。
   */
  MapRenderer.prototype._bakeLandLayer = function () {
    var g = this.grid;
    this.landLayer = null;
    if (!this.landImage || !this.landBBox) return;
    var e = this._axisEdges();
    var bb = this.landBBox, img = this.landImage;
    var W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
    var dLon = bb.lonE - bb.lonW, dLat = bb.latN - bb.latS;
    if (!e || !(W > 0) || !(dLon > 0) || !(dLat > 0)) return;

    var nx = g.nx, ny = g.ny;
    var dpr = this.dpr || 1;
    var pw = Math.max(1, Math.round(this.pxW * dpr)), ph = Math.max(1, Math.round(this.pxH * dpr));
    var sxPix = pw / nx, syPix = ph / ny;
    var cv = document.createElement('canvas');
    cv.width = pw; cv.height = ph;
    var c2 = cv.getContext('2d');
    c2.imageSmoothingEnabled = true;
    if (c2.imageSmoothingQuality) c2.imageSmoothingQuality = 'high';

    var mask = this._landMask();
    var eps = 0.5;                                  // 目标矩形各向外扩 0.5 设备像素，避免格间细缝
    var i, j, k, u0, u1, v0, v1, sxs, sys_, sw, sh, dx0, dy0, dw, dh;
    for (j = 0; j < ny; j++) {
      v1 = (bb.latN - e.latE[j]) / dLat;              // 上边（图 y 向下）
      v0 = (bb.latN - e.latE[j + 1]) / dLat;
      for (i = 0; i < nx; i++) {
        k = j * nx + i;
        if (!mask[k]) continue;                       // 只画陆格
        u0 = (e.lonE[i] - bb.lonW) / dLon;
        u1 = (e.lonE[i + 1] - bb.lonW) / dLon;
        if (u1 <= 0 || u0 >= 1 || v1 <= 0 || v0 >= 1) continue;   // 落在图外 → 不画
        sxs = Math.max(0, Math.min(W - 1, u0 * W));
        sys_ = Math.max(0, Math.min(H - 1, v0 * H));
        sw = Math.max(1, Math.min(W - sxs, (Math.min(1, u1) - Math.max(0, u0)) * W));
        sh = Math.max(1, Math.min(H - sys_, (Math.min(1, v1) - Math.max(0, v0)) * H));
        dx0 = i * sxPix - eps;
        dy0 = (ny - 1 - j) * syPix - eps;
        dw = sxPix + 2 * eps;
        dh = syPix + 2 * eps;
        c2.drawImage(img, sxs, sys_, sw, sh, dx0, dy0, dw, dh);
      }
    }
    this.landLayer = cv;
    this.landInfo = '底图：data/land_satellite.jpg（' + W + '×' + H + ' px）' +
      '　陆格 ' + this.landCount.toLocaleString() + ' 个' +
      '，模型域外 ' + (this.noGridCount || 0).toLocaleString() + ' 格画白色（无网格）';
  };

  /**
   * 根据容器宽度调整画布尺寸。
   * **画布的位置和大小只跟容器有关，跟网格大小无关**：用固定的参考网格
   * （小域 0.01° 的 200×124）算出画布尺寸，切换场景（比如换成 299×197 的扩大域）
   * 时画布还是原来那块，只是框里的地理范围变了 —— 不然扩大域一进来就会把周围挤掉。
   * 绘制时用 sx/sy（每格占多少像素）把离屏位图缩放到这块固定画布上。
   */
  MapRenderer.prototype.resize = function (cssWidth, opt) {
    var g = this.grid;
    if (!g) return;
    var REFX = 200, REFY = 124;                     // 参考网格（小域 0.01°）
    var maxCs = Math.floor(cssWidth / REFX);
    var cs, w, h;
    if (maxCs >= 5) {
      // 容器够宽（桌面）：保持原来的"整数格宽 5..24"，与改动前完全一致
      cs = Math.min(24, maxCs);
      this.cs = cs;                                  // 只用于画布尺寸，不代表当前网格格宽
      w = REFX * cs; h = REFY * cs;
    } else {
      // 容器太窄（手机 / 窄窗）：原来的 min=5 会让画布固定 1000px 宽、撑破布局
      // → 改成按容器宽度连续缩放；opt.maxH 给了就再按高度压一下（保证时间轴留在视口内）
      var wid = Math.max(160, Math.floor(cssWidth));
      if (opt && opt.maxH) wid = Math.min(wid, Math.max(160, Math.floor(opt.maxH * REFX / REFY)));
      w = wid; h = Math.round(wid * REFY / REFX);
      cs = w / REFX;
      this.cs = cs;
    }
    this.dpr = Math.min(2, global.devicePixelRatio || 1);
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.canvas.style.width = w + 'px';
    this.canvas.style.height = h + 'px';
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ox = 0; this.oy = 0;
    this.pxW = w; this.pxH = h;
    this.sx = w / g.nx;                              // 每格宽多少像素
    this.sy = h / g.ny;                              // 每格高多少像素
    // 陆格层是按设备像素烘的，画布尺寸一变就得重烘（有卫星图才烘）。
    // 拖窗口时会连发 resize，这里节流 150 ms，避免反复烘 2~3 万次 drawImage。
    if (this.landImage && this.landSource === 'satellite') {
      var self2 = this;
      if (this._bakeTimer) global.clearTimeout(this._bakeTimer);
      this._bakeTimer = global.setTimeout(function () {
        self2._bakeTimer = 0;
        self2._bakeLandLayer();
      }, 150);
    }
  };

  MapRenderer.prototype.cellSize = function () { return this.cs; };

  /**
   * @param {Object} st {
   *    eta, mode:'total'|'eta'|'depth',
   *    stations:[{name,x,y,i,j,idx}], selectedStation:number,
   *    editMode:bool, bndCells:[{idx}], selectedBnd:number, hoverIdx:number
   * }
   */
  MapRenderer.prototype.draw = function (st) {
    var g = this.grid, ctx = this.ctx, nx = g.nx, ny = g.ny;
    var sx = this.sx || this.cs, sy = this.sy || this.cs;   // 每格像素（x / y 可不同）
    var px = this.img.data, mode = st.mode || 'total';
    var dmax = this.depthScale, emax = st.etaScale || this.etaScale;

    // 陆格填什么：
    //   sat 模式 + 有卫星图 → 透明（下面垫 landLayer）
    //   sat 模式 + 还没放图 → 深色纯色（等待卫星图）
    //   flat 模式          → 原来的浅灰蓝纯色
    // 模型域外（no_grid）铺 outsideColor（默认白）→ 不再露出深色画布底（以前"外海全黑"）。
    var bm = st.basemap || this.basemap;
    var modeSat = (bm === 'sat');                 // 只有 sat 才允许用卫星图层
    var darkLand = (bm === 'sat' || bm === 'ph');  // 深色占位 / 卫星图（无图时露深色）
    var dryMask = st.dry || null;                 // 求解器的干格标记（Uint8Array）；null/无干湿 → 不画
    var landMask = this._landMask();
    var outsideMask = this._outsideMask();
    var useLayer = modeSat && !!this.landLayer;
    var flatLand = darkLand ? LAND_WAIT : LAND;
    var outC = this.outsideColor || OUTSIDE;

    // ---- 1. 离屏位图（只画水：海格 = 蓝色场，陆格 = 透明 / 纯色）----
    for (var j = 0; j < ny; j++) {
      for (var i = 0; i < nx; i++) {
        var k = j * nx + i;
        var p = ((ny - 1 - j) * nx + i) * 4;       // 图像行序与 j 相反
        if (!g.wet[k]) {
          if (outsideMask && outsideMask[k]) {       // 模型域外（无网格）→ 平铺 OUTSIDE 色（白）
            px[p] = outC[0]; px[p + 1] = outC[1]; px[p + 2] = outC[2]; px[p + 3] = 255;
          } else if (!landMask[k] || useLayer) {     // 有卫星图层 → 透明（下面垫卫星图）
            px[p] = 0; px[p + 1] = 0; px[p + 2] = 0; px[p + 3] = 0;
          } else {
            px[p] = flatLand[0]; px[p + 1] = flatLand[1]; px[p + 2] = flatLand[2]; px[p + 3] = 255;
          }
          continue;
        }
        if (dryMask && dryMask[k]) {               // 干出格 → 斜纹灰掩膜（不随显示模式变色）
          var hc = (((i + j) >> 1) & 1) ? DRY_B : DRY_A;
          px[p] = hc[0]; px[p + 1] = hc[1]; px[p + 2] = hc[2]; px[p + 3] = 255;
          continue;
        }
        var c;
        if (mode === 'eta') {
          c = etaColor(st.eta[k] / emax);
        } else if (mode === 'depth') {
          c = depthColor(Math.sqrt(g.depth[k] / dmax));
        } else {
          c = depthColor(Math.sqrt(Math.max(0, g.depth[k] + st.eta[k]) / dmax));
        }
        px[p] = c[0]; px[p + 1] = c[1]; px[p + 2] = c[2]; px[p + 3] = 255;
      }
    }
    this.octx.putImageData(this.img, 0, 0);
    ctx.clearRect(0, 0, this.pxW, this.pxH);
    // ---- 1b. 卫星陆格层垫在最下面（层里只有陆格像素，海域/远海是透明）----
    if (useLayer) {
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(this.landLayer, 0, 0, this.pxW, this.pxH);
    }
    ctx.imageSmoothingEnabled = false;
    // 直接铺满整块固定画布（nx/ny 与参考网格不同也不会改画布大小）
    ctx.drawImage(this.off, 0, 0, nx, ny, this.ox, this.oy, this.pxW, this.pxH);
    ctx.imageSmoothingEnabled = true;

    // ---- 1c. 风场矢量箭头（开关打开 + 有 wind 数据时才画）----
    if (st.wind && st.wind.u) this._drawWindArrows(ctx, st, sx, sy);
    else if (this._arrowBuf) {          // 关掉开关：把上一次的箭头缓存清空，别留假状态
      var ab = this._arrowBuf;
      ab.x.length = ab.y.length = ab.dx.length = ab.dy.length = ab.L.length = 0;
    }

    // ---- 2. 编辑模式：参与边界驱动的格点标红 ----
    if (st.editMode) {
      var bc = st.bndCells || [];
      ctx.save();
      for (var q = 0; q < bc.length; q++) {
        var cell = bc[q], ii = cell.idx % nx, jj = Math.floor(cell.idx / nx);
        var X = this.ox + ii * sx, Y = this.oy + (ny - 1 - jj) * sy;
        ctx.fillStyle = 'rgba(255, 45, 45, 0.55)';
        ctx.fillRect(X, Y, sx, sy);
        ctx.strokeStyle = 'rgba(255,0,0,0.95)';
        ctx.lineWidth = 1;
        ctx.strokeRect(X + 0.5, Y + 0.5, Math.max(1, sx - 1), Math.max(1, sy - 1));
      }
      if (st.selectedBnd !== undefined && st.selectedBnd >= 0 && bc[st.selectedBnd]) {
        var c2 = bc[st.selectedBnd], i2 = c2.idx % nx, j2 = Math.floor(c2.idx / nx);
        var X2 = this.ox + i2 * sx, Y2 = this.oy + (ny - 1 - j2) * sy;
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 3;
        ctx.strokeRect(X2 - 1.5, Y2 - 1.5, sx + 3, sy + 3);
        ctx.strokeStyle = '#ff2d2d'; ctx.lineWidth = 1.5;
        ctx.strokeRect(X2 - 1.5, Y2 - 1.5, sx + 3, sy + 3);
      }
      ctx.restore();
    }

    // ---- 3. 沿岸观测点 ----
    if (!st.editMode && st.stations) {
      ctx.save();
      ctx.font = '12px "Microsoft YaHei", sans-serif';
      ctx.textBaseline = 'middle';
      for (q = 0; q < st.stations.length; q++) {
        var s = st.stations[q];
        var si = s.idx % nx, sj = Math.floor(s.idx / nx);
        var SX = this.ox + (si + 0.5) * sx, SY = this.oy + (ny - 1 - sj + 0.5) * sy;
        var sel = (st.selectedStation === q);
        ctx.beginPath();
        ctx.arc(SX, SY, sel ? 7 : 5, 0, Math.PI * 2);
        ctx.fillStyle = sel ? '#ffd400' : '#ffffff';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = sel ? '#c47f00' : '#0b3a6f';
        ctx.stroke();
        // 标签
        var txt = s.name.split('·').pop();
        var tw = ctx.measureText(txt).width;
        ctx.fillStyle = 'rgba(255,255,255,0.82)';
        ctx.fillRect(SX + 9, SY - 8, tw + 8, 16);
        ctx.fillStyle = '#123';
        ctx.fillText(txt, SX + 13, SY + 1);
      }
      ctx.restore();
    }

    // ---- 3b. （已删除）原先在这里用红色靶心标"全场最大增水点" ----
    // 模拟过程中那个靶心每帧乱跳、还会盖住潮位颜色、看不出任何趋势，收益为负 → 去掉。
    // 最大增水值仍在侧栏「最大增水」一行里显示（数字 + 位置见 stSurge 文本）。

    // ---- 4. 经纬度标注 ----
    if (g.hasGeo) {
      ctx.save();
      ctx.fillStyle = 'rgba(20,40,60,0.75)';
      ctx.font = '11px monospace';
      if (this.nonUniform) {
        // 非均匀网格：把刻度放在格心经/纬度最接近整度的那一列/行
        var put = {};
        for (i = 0; i < nx; i++) {
          var lo = g.cellX(i), tick = Math.round(lo);
          if (Math.abs(lo - tick) < 0.02 && !put['x' + tick]) {
            put['x' + tick] = 1;
            ctx.fillText(tick + '°E', this.ox + i * sx + 2, this.oy + ny * sy - 5);
          }
        }
        for (j = 0; j < ny; j++) {
          var la = g.cellY(j), tk = Math.round(la);
          if (Math.abs(la - tk) < 0.02 && !put['y' + tk]) {
            put['y' + tk] = 1;
            ctx.fillText(tk + '°N', this.ox + 3, this.oy + (ny - j) * sy - 6);
          }
        }
      } else {
        var lon0 = g.meta.lon0, lat0 = g.meta.lat0, dlon = g.meta.dlon, dlat = g.meta.dlat;
        for (i = 0; i <= nx; i += 10) {
          ctx.fillText((lon0 + i * dlon).toFixed(1) + '°E', this.ox + i * sx + 2, this.oy + ny * sy - 5);
        }
        for (j = 0; j <= ny; j += 10) {
          ctx.fillText((lat0 + j * dlat).toFixed(1) + '°N', this.ox + 3, this.oy + (ny - j) * sy - 6);
        }
      }
      ctx.restore();
    }
  };

  // ---------------------------------------------------------------------------
  //  风场矢量箭头（半透明窄箭头，只画海域湿格，抽稀显示）
  // ---------------------------------------------------------------------------
  /**
   * 箭头画法：
   *   · 方向 = (u, v) 的物理方向（east/north → canvas 的 +x/-y）
   *   · 长度 = 风速 × windPxPerMs（20 m/s ≈ 23 px），窄线 + 半透明，先描一层浅色边再压深色
   *   · 只画湿格（陆地不画），风速 < windMinSpeed 的远海/蛛网外不画，每 windStride 格一个
   *   · 台风眼位置用虚线圆圈标出来（看"眼在哪、风怎么绕"最直观）
   *   · 传入的 (u,v) 已经乘过越界衰减因子（见 app.js windUVAt）→ 风场结束后箭头
   *     会随时间变短、变稀、最终全部消失，不会停在最后一刻不动；此时眼位是 null，
   *     台风眼圆圈不再画，改在左上角写一行「风场已结束（无风场强迫）」。
   */
  MapRenderer.prototype._drawWindArrows = function (ctx, st, sx, sy) {
    var g = this.grid, nx = g.nx, ny = g.ny, w = st.wind;
    var U = w.u, V = w.v;
    var stride = Math.max(3, this.windStride || 5);
    var k = this.windPxPerMs || 1.15;
    var vmin = this.windMinSpeed === undefined ? 0.5 : this.windMinSpeed;
    var buf = this._arrowBuf || (this._arrowBuf = { x: [], y: [], dx: [], dy: [], L: [] });
    buf.x.length = buf.y.length = buf.dx.length = buf.dy.length = buf.L.length = 0;

    var half = stride >> 1, i, j, c, u, v, sp, len;
    for (j = half; j < ny; j += stride) {
      var Y = this.oy + (ny - 1 - j + 0.5) * sy;
      for (i = half; i < nx; i += stride) {
        c = j * nx + i;
        if (!g.wet[c]) continue;                       // 陆地不画
        u = U[c]; v = V[c];
        if (!isFinite(u) || !isFinite(v)) continue;
        sp = Math.sqrt(u * u + v * v);
        if (sp < vmin) continue;                       // 远海 / 蛛网半径外
        len = Math.min(30, sp * k);
        if (len < (this.windMinLen === undefined ? 2 : this.windMinLen)) continue;  // 太短画不出箭头
        buf.x.push(this.ox + (i + 0.5) * sx);
        buf.y.push(Y);
        buf.dx.push(u / sp); buf.dy.push(-v / sp);     // v 向北 → 屏幕 y 向上
        buf.L.push(len);
      }
    }
    var n = buf.x.length;
    ctx.save();
    ctx.lineCap = 'round';
    if (n) {
      var strokeAll = function (style, lw) {
        ctx.strokeStyle = style; ctx.lineWidth = lw;
        ctx.beginPath();
        for (var q = 0; q < n; q++) {
          var x0 = buf.x[q] - buf.dx[q] * buf.L[q] * 0.5,
              y0 = buf.y[q] - buf.dy[q] * buf.L[q] * 0.5,
              x1 = buf.x[q] + buf.dx[q] * buf.L[q] * 0.5,
              y1 = buf.y[q] + buf.dy[q] * buf.L[q] * 0.5;
          var hs = Math.max(2.2, Math.min(5, buf.L[q] * 0.42));
          ctx.moveTo(x0, y0); ctx.lineTo(x1, y1);
          ctx.moveTo(x1, y1); ctx.lineTo(x1 - buf.dx[q] * hs + buf.dy[q] * hs * 0.55,
                                          y1 - buf.dy[q] * hs - buf.dx[q] * hs * 0.55);
          ctx.moveTo(x1, y1); ctx.lineTo(x1 - buf.dx[q] * hs - buf.dy[q] * hs * 0.55,
                                          y1 - buf.dy[q] * hs + buf.dx[q] * hs * 0.55);
        }
        ctx.stroke();
      };
      // 半透明窄箭头：先描一条深色细边（浅色潮位上不糊），再压一条浅色芯（深色海面上能看见）。
      // 两层 alpha 都低、线也窄（每 5 格才一支），所以几乎不遮挡底下的潮位颜色。
      strokeAll('rgba(6,16,30,0.50)', 2.1);
      strokeAll('rgba(255,255,255,0.78)', 1.0);
    }
    // ---- 越界提示（风场结束后箭头会淡出，这里明确写一行，别让人以为"图上没风"是 bug）----
    if (w.out) {
      var cap = '⛔ 风场已结束（无风场强迫）· 越界 ' + (w.outHours || 0).toFixed(1) +
        ' h · 衰减因子 ' + (w.decay === undefined ? 0 : w.decay).toFixed(3);
      ctx.font = '11px "Microsoft YaHei", sans-serif';
      ctx.textBaseline = 'middle';
      var cw2 = ctx.measureText(cap).width;
      var cx0 = this.ox + 10, cy0 = this.oy + 18;
      ctx.fillStyle = 'rgba(255,240,240,0.92)';
      ctx.fillRect(cx0, cy0 - 9, cw2 + 12, 18);
      ctx.strokeStyle = 'rgba(180,60,50,0.75)'; ctx.lineWidth = 1;
      ctx.strokeRect(cx0, cy0 - 9, cw2 + 12, 18);
      ctx.fillStyle = 'rgba(140,30,20,0.95)';
      ctx.fillText(cap, cx0 + 6, cy0);
    }
    // ---- 台风眼位置（越界时 eyeLon/eyeLat 是 null → 不画）----
    if (w.eyeLon !== undefined && w.eyeLon !== null && w.eyeLat !== undefined && w.eyeLat !== null &&
        isFinite(w.eyeLon) && isFinite(w.eyeLat)) {
      var e = this._lonlatToPix(w.eyeLon, w.eyeLat, sx, sy);
      if (e) {
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = 'rgba(200,40,30,0.9)'; ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.arc(e.x, e.y, 9, 0, Math.PI * 2); ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(e.x - 13, e.y); ctx.lineTo(e.x - 4, e.y);
        ctx.moveTo(e.x + 4, e.y); ctx.lineTo(e.x + 13, e.y);
        ctx.moveTo(e.x, e.y - 13); ctx.lineTo(e.x, e.y - 4);
        ctx.moveTo(e.x, e.y + 4); ctx.lineTo(e.x, e.y + 13);
        ctx.stroke();
        ctx.font = '10px "Microsoft YaHei", sans-serif';
        ctx.textBaseline = 'middle';
        var lbl = '台风眼 ' + w.eyeLat.toFixed(2) + '°N ' + w.eyeLon.toFixed(2) + '°E';
        var tw = ctx.measureText(lbl).width;
        ctx.fillStyle = 'rgba(200,40,30,0.88)';
        ctx.fillRect(e.x + 12, e.y - 16, tw + 8, 15);
        ctx.fillStyle = '#fff';
        ctx.fillText(lbl, e.x + 16, e.y - 8);
      }
    }
    ctx.restore();
  };

  /** 经纬度 → 画布像素（用网格自己的格心坐标反查，非均匀网格也对得上） */
  MapRenderer.prototype._lonlatToPix = function (lon, lat, sx, sy) {
    var g = this.grid, nx = g.nx, ny = g.ny, m = g.meta || {};
    sx = sx || this.sx; sy = sy || this.sy;
    var i, j, best;
    if (m.lon0 !== undefined && m.dlon && !this.nonUniform) {
      i = Math.round((lon - m.lon0) / m.dlon - 0.5);
    } else {
      best = 0;
      for (i = 1; i < nx; i++) if (Math.abs(g.cellX(i) - lon) < Math.abs(g.cellX(best) - lon)) best = i;
      i = best;
    }
    if (m.lat0 !== undefined && m.dlat && !this.nonUniform) {
      j = Math.round((lat - m.lat0) / m.dlat - 0.5);
    } else {
      best = 0;
      for (j = 1; j < ny; j++) if (Math.abs(g.cellY(j) - lat) < Math.abs(g.cellY(best) - lat)) best = j;
      j = best;
    }
    if (i < -2 || i > nx + 2 || j < -2 || j > ny + 2) return null;
    return { x: this.ox + (i + 0.5) * sx, y: this.oy + (ny - 1 - j + 0.5) * sy, i: i, j: j };
  };

  // ---- 命中检测 ----
  /** @returns {type:'station',index} | {type:'bnd',index} | null */
  MapRenderer.prototype.hitTest = function (px, py, st) {
    var g = this.grid, nx = g.nx, ny = g.ny;
    var sx = this.sx || this.cs, sy = this.sy || this.cs;
    if (!st.editMode && st.stations) {
      var best = -1, bd = 16 * 16;
      for (var q = 0; q < st.stations.length; q++) {
        var s = st.stations[q];
        var SX = this.ox + ((s.idx % nx) + 0.5) * sx, SY = this.oy + (ny - 1 - Math.floor(s.idx / nx) + 0.5) * sy;
        var d = (SX - px) * (SX - px) + (SY - py) * (SY - py);
        if (d < bd) { bd = d; best = q; }
      }
      if (best >= 0) return { type: 'station', index: best };
    }
    var i = Math.floor((px - this.ox) / sx), jr = Math.floor((py - this.oy) / sy);
    if (i < 0 || i >= nx || jr < 0 || jr >= ny) return null;
    var j = ny - 1 - jr, idx = j * nx + i;
    if (st.editMode) {
      var bc = st.bndCells || [];
      for (var k = 0; k < bc.length; k++) if (bc[k].idx === idx) return { type: 'bnd', index: k };
      return { type: 'cell', index: idx };
    }
    return { type: 'cell', index: idx };
  };

  // ---- 色标 ----
  function drawColorbar(canvas, mode, dmax, emax) {
    var ctx = canvas.getContext('2d');
    var w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    var pad = 4, barH = h - 22;
    for (var x = 0; x < w - 2 * pad; x++) {
      var t = x / (w - 2 * pad - 1);
      var c;
      if (mode === 'eta') c = etaColor(t * 2 - 1);
      else c = depthColor(Math.sqrt(t));
      ctx.fillStyle = 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')';
      ctx.fillRect(pad + x, 2, 1, barH);
    }
    ctx.strokeStyle = 'rgba(0,0,0,0.25)';
    ctx.strokeRect(pad + 0.5, 2.5, w - 2 * pad - 1, barH);
    ctx.fillStyle = '#334';
    ctx.font = '11px monospace';
    ctx.textBaseline = 'top';
    if (mode === 'eta') {
      ctx.fillText('-' + emax.toFixed(1) + ' m', pad, barH + 6);
      ctx.textAlign = 'center';
      ctx.fillText('0', w / 2, barH + 6);
      ctx.textAlign = 'right';
      ctx.fillText('+' + emax.toFixed(1) + ' m', w - pad, barH + 6);
      ctx.textAlign = 'left';
    } else {
      ctx.fillText('0', pad, barH + 6);
      ctx.textAlign = 'center';
      ctx.fillText((dmax / 4).toFixed(0), w / 2, barH + 6);
      ctx.textAlign = 'right';
      ctx.fillText(dmax.toFixed(0) + ' m', w - pad, barH + 6);
      ctx.textAlign = 'left';
    }
  }


  // ===========================================================================
  //  同潮图（cotidal chart）：等振幅线 + 同潮时线
  // ===========================================================================

  /**
   * 单个格单元的 marching squares（i,j 为单元左下角格索引，v = [v00,v10,v11,v01]）
   *   边编号：bottom(v00-v10)、right(v10-v11)、top(v11-v01)、left(v01-v00)
   */
  function cellContour(v, i, j, level, out) {
    var v00 = v[0], v10 = v[1], v11 = v[2], v01 = v[3];
    var idx = (v00 > level ? 1 : 0) | (v10 > level ? 2 : 0) | (v11 > level ? 4 : 0) | (v01 > level ? 8 : 0);
    if (idx === 0 || idx === 15) return;
    var bx = i + (v10 === v00 ? 0.5 : (level - v00) / (v10 - v00)), by = j;
    var rx = i + 1, ry = j + (v11 === v10 ? 0.5 : (level - v10) / (v11 - v10));
    var tx = i + (v11 === v01 ? 0.5 : (level - v01) / (v11 - v01)), ty = j + 1;
    var lx = i, ly = j + (v01 === v00 ? 0.5 : (level - v00) / (v01 - v00));
    var c, c2;
    switch (idx) {
      case 1: case 14: out.push([lx, ly, bx, by]); break;
      case 2: case 13: out.push([bx, by, rx, ry]); break;
      case 3: case 12: out.push([lx, ly, rx, ry]); break;
      case 4: case 11: out.push([rx, ry, tx, ty]); break;
      case 6: case 9:  out.push([bx, by, tx, ty]); break;
      case 7: case 8:  out.push([lx, ly, tx, ty]); break;
      case 5:                                        // 鞍点，用中心值判断连通方式
        c = (v00 + v10 + v11 + v01) / 4;
        if (c > level) { out.push([lx, ly, bx, by]); out.push([rx, ry, tx, ty]); }
        else { out.push([lx, ly, tx, ty]); out.push([bx, by, rx, ry]); }
        break;
      case 10:
        c2 = (v00 + v10 + v11 + v01) / 4;
        if (c2 > level) { out.push([lx, ly, tx, ty]); out.push([bx, by, rx, ry]); }
        else { out.push([lx, ly, bx, by]); out.push([rx, ry, tx, ty]); }
        break;
    }
  }

  /**
   * 全场等值线。
   * @param vals  Float32Array(nx*ny) 格点值
   * @param mask  Uint8Array(nx*ny)   湿格掩膜
   * @param level 等值线水平
   * @param out   输出 [x1,y1,x2,y2]（格索引坐标，连续值）
   * @param wrap  true = 相位场，单元内跨度 > 180° 时跳过（跨了 0/360 卷绕）
   */
  function contourField(vals, nx, ny, mask, level, out, wrap) {
    var v = [0, 0, 0, 0];
    for (var j = 0; j < ny - 1; j++) {
      for (var i = 0; i < nx - 1; i++) {
        var k00 = j * nx + i, k10 = k00 + 1, k11 = k00 + nx + 1, k01 = k00 + nx;
        if (!mask[k00] || !mask[k10] || !mask[k11] || !mask[k01]) continue;
        v[0] = vals[k00]; v[1] = vals[k10]; v[2] = vals[k11]; v[3] = vals[k01];
        if (v[0] !== v[0] || v[1] !== v[1] || v[2] !== v[2] || v[3] !== v[3]) continue;
        if (wrap) {
          var lo = Math.min(v[0], v[1], v[2], v[3]), hi = Math.max(v[0], v[1], v[2], v[3]);
          if (hi - lo > 180) continue;
        }
        cellContour(v, i, j, level, out);
      }
    }
  }

  /**
   * 画同潮图。
   * @param cv  canvas
   * @param o   { grid, sol, k, width, height, stations }
   *            sol = TideSim.SpatialHarmonics.solve() 的结果，k = 分潮序号
   */
  function drawCotidal(cv, o) {
    var grid = o.grid, nx = grid.nx, ny = grid.ny, n = nx * ny;
    var sol = o.sol, k = o.k || 0;
    var W = o.width || 400;
    var H = o.height || Math.round(W * ny / nx);
    var dpr = Math.min(2, global.devicePixelRatio || 1);
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    cv.style.width = W + 'px'; cv.style.height = H + 'px';
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    var legend = o.legend !== false;
    var mL = 6, mR = 6, mT = 6, mB = legend ? 20 : 4;
    var pw = W - mL - mR, ph = H - mT - mB;
    // 保持网格比例（Δx≈Δy，格子是正方形），在可用区域里居中
    var s = Math.min(pw / nx, ph / ny);
    var gw = nx * s, gh = ny * s;
    var gx = mL + (pw - gw) / 2, gy = mT + (ph - gh) / 2;
    var X = function (i) { return gx + (i + 0.5) * s; };
    var Y = function (j) { return gy + (ny - 1 - j + 0.5) * s; };

    if (!sol || !sol.ok) {
      ctx.fillStyle = '#eef3f8'; ctx.fillRect(mL, mT, pw, ph);
      ctx.fillStyle = '#8a9aab'; ctx.font = '12px "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('记录不足，做不了全场调和分析', mL + pw / 2, mT + ph / 2 - 10);
      ctx.fillText(o.reason || '（先运行 / 快进 1 天以上）', mL + pw / 2, mT + ph / 2 + 10);
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      return;
    }

    // ---- 取字段 ----
    var amp = new Float32Array(n), phi = new Float32Array(n);
    var amax = 0;
    for (var q = 0; q < n; q++) {
      if (!grid.wet[q]) { amp[q] = NaN; phi[q] = NaN; continue; }
      amp[q] = sol.A[q * 4 + k];
      phi[q] = sol.phi[q * 4 + k];
      if (amp[q] > amax) amax = amp[q];
    }
    if (!(amax > 0.01)) amax = 0.01;

    // ---- 背景：振幅着色（离屏 nx×ny → drawImage 放大，自动插值变平滑）----
    var off = cv._off;                      // 复用离屏画布，避免反复 new
    if (!off) { off = cv._off = document.createElement('canvas'); off.width = nx; off.height = ny; }
    var octx = off.getContext('2d');
    var img = octx.createImageData(nx, ny);
    var px = img.data;
    for (var j = 0; j < ny; j++) {
      for (var i = 0; i < nx; i++) {
        var kk = j * nx + i;
        var pp = ((ny - 1 - j) * nx + i) * 4;
        var c;
        if (!grid.wet[kk]) c = [226, 232, 238];
        else {
          var t = Math.min(1, Math.sqrt(amp[kk] / amax));   // sqrt 拉伸，浅水河口看得清
          c = [Math.round(255 - t * 175), Math.round(255 - t * 105), Math.round(255 - t * 10)];
        }
        px[pp] = c[0]; px[pp + 1] = c[1]; px[pp + 2] = c[2]; px[pp + 3] = 255;
      }
    }
    octx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(off, 0, 0, nx, ny, gx, gy, gw, gh);

    // ---- 等振幅线（实线）----
    var stepA = amax > 1.2 ? 0.2 : (amax > 0.6 ? 0.1 : 0.05);
    var segs = [];
    ctx.save();
    ctx.beginPath(); ctx.rect(gx, gy, gw, gh); ctx.clip();
    ctx.strokeStyle = 'rgba(12,45,95,0.85)';
    ctx.lineWidth = 1;
    for (var lv = stepA; lv < amax; lv += stepA) {
      segs.length = 0;
      contourField(amp, nx, ny, grid.wet, lv, segs, false);
      ctx.beginPath();
      for (q = 0; q < segs.length; q++) {
        var sgm = segs[q];
        ctx.moveTo(X(sgm[0]), Y(sgm[1]));
        ctx.lineTo(X(sgm[2]), Y(sgm[3]));
      }
      ctx.stroke();
    }

    // ---- 同潮时线（红色虚线，每 30°）----
    ctx.strokeStyle = 'rgba(200,40,40,0.9)';
    ctx.lineWidth = 1.2;
    ctx.setLineDash([4, 3]);
    for (var ang = 0; ang < 360; ang += 30) {
      segs.length = 0;
      contourField(phi, nx, ny, grid.wet, ang, segs, true);
      ctx.beginPath();
      for (q = 0; q < segs.length; q++) {
        var sg = segs[q];
        ctx.moveTo(X(sg[0]), Y(sg[1]));
        ctx.lineTo(X(sg[2]), Y(sg[3]));
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();

    // ---- 外框 ----
    ctx.strokeStyle = '#c9d6e2'; ctx.lineWidth = 1;
    ctx.strokeRect(gx + 0.5, gy + 0.5, gw, gh);

    if (!legend) return;
    // ---- 图例 ----
    ctx.font = '11px "Microsoft YaHei", sans-serif';
    ctx.textBaseline = 'top';
    var ly = gy + gh + 6;
    ctx.strokeStyle = 'rgba(12,45,95,0.85)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(mL, ly + 5); ctx.lineTo(mL + 16, ly + 5); ctx.stroke();
    ctx.fillStyle = '#33415a';
    ctx.fillText('等振幅线 ' + stepA.toFixed(2) + ' m', mL + 20, ly);
    ctx.strokeStyle = 'rgba(200,40,40,0.9)';
    ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(mL + 140, ly + 5); ctx.lineTo(mL + 156, ly + 5); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#33415a';
    ctx.fillText('同潮时线 30°', mL + 160, ly);
  }

  /**
   * 风场箭头量级图例：10 / 20 m/s 两支基准箭头（长度与主图同一套标度 pxPerMs）。
   * 主图上的箭头 = 风速 × pxPerMs 像素，所以这里量的就是主图上的真实长度。
   */
  function drawWindLegend(cv, o) {
    if (!cv) return;
    o = o || {};
    var ctx = cv.getContext('2d');
    var W = cv.width, H = cv.height;
    var k = o.pxPerMs || 1.15, refs = o.refs || [10, 20];
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#fbfdff'; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = '#d7e2ec'; ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, W - 1, H - 1);
    ctx.font = '10px Consolas,monospace';
    ctx.textBaseline = 'middle';
    var y = 14, i, sp, L, x0 = 12, x1;
    for (i = 0; i < refs.length; i++) {
      sp = refs[i];
      L = Math.min(30, sp * k);
      x1 = x0 + L;
      ctx.strokeStyle = 'rgba(10,22,38,0.75)'; ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(x0, y); ctx.lineTo(x1, y);
      var hs = Math.max(2.2, Math.min(5, L * 0.42));
      ctx.moveTo(x1, y); ctx.lineTo(x1 - hs, y - hs * 0.55);
      ctx.moveTo(x1, y); ctx.lineTo(x1 - hs, y + hs * 0.55);
      ctx.stroke();
      ctx.fillStyle = '#33415a';
      ctx.fillText(sp + ' m/s', x1 + 6, y);
      y += 16;
    }
    ctx.fillStyle = '#5a6b7d';
    ctx.font = '10px "Microsoft YaHei", sans-serif';
    ctx.fillText('箭头方向 = 风吹去的方向（北半球逆时针）', 12, H - 10);
  }

  var API = {
    MapRenderer: MapRenderer,
    drawColorbar: drawColorbar,
    drawWindLegend: drawWindLegend,
    drawCotidal: drawCotidal,
    depthColor: depthColor,
    etaColor: etaColor
  };
  global.MapRender = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
