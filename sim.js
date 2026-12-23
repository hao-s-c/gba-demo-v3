/* =============================================================================
 * sim.js —— 【v2 复杂版】浅水方程求解核心（纯 JS，无任何外部数值库）
 *
 * 与 gba_tide_demo_backup_v1 的简化版差别（简化版留在 backup，本文件不再有简化模式）：
 *
 *      ∂η/∂t + ∇·(H·u) = 0                                    体积守恒（同）
 *      ∂u/∂t = −g∇η − r·u/H            （重力波 + 底摩擦，同）
 *              + f·v                    （科氏力，同）
 *              − u·∇u                   （★ 对流项，new：面上一阶迎风）
 *              + ν∇²u                   （★ 水平涡粘，new：格心拉普拉斯）
 *              + τ_wind/(ρ_w·H)         （★ 风应力，new：来自 Delft3D spiderweb 风场）
 *      τ = ρ_air·C_d·|V₁₀|·V₁₀ ,  C_d = (0.8 + 0.065|V₁₀|)·10⁻³ ,  ρ_air=1.2
 *
 * 显式差分 + CFL 保护：每步按 sqrt(gH)+|u| 与 ν/h² 两个条件算"安全 dt"，
 * 自动子步（substep）到安全步长；再做速度/水位限幅与 NaN 检测，保证不出 NaN。
 *
 * 强迫可开关（opt.tideOn / opt.windOn）：
 *   纯天文潮 / 天文潮+风暴增水 / 仅风场增水 —— 三种模式都由这两个开关组合。
 *
 * 风场来源：data/wind/*.spw（D-Flow FM 手册 C.14.3 的 meteo_on_spiderweb_grid，
 * 由 tools/tctrack_to_spw.py 用 Holland(1980) 从台风路径生成）。
 * 取值方式：极坐标 (r, θ) 双线性插值到模型格 → 时间线性插值 → (u10, v10)。
 * =============================================================================
 *
 * 原始说明（简化版方程）：
 * 控制方程（忽略对流项，保留重力波项 + 线性底摩擦）：
 *
 *      ∂η/∂t + ∇·(H·u) = 0                      ... (1) 连续方程
 *      ∂u/∂t = -g·∇η - r·u/H                    ... (2) 动量方程
 *      ∂v/∂t = -g·∂η/∂y - r·v/H
 *
 *   η : 潮位（自由面相对静水位，m）      u,v : 垂线平均流速（m/s）
 *   H = 原始水深 + η （总水深，m）        g = 9.81 m/s²
 *   r : 线性底摩擦系数 (m/s)，r = Cd·U_ref
 *       Cd = 0.0025（海床粗糙度），U_ref = 1.0 m/s（强潮区特征流速）→ r = 2.5e-3 m/s
 *       取值依据：0.01° 网格能分辨河口窄槽，准平衡流速 u ≈ g·(∂η/∂x)·H/r 与 r 成反比。
 *       在正确的海陆分布下，r=2.5e-3 时峰值流速 3.1 m/s（出现在大屿山以北的
 *       龙鼓水道，水深 29.5 m，强潮河口常见量级），10089 个湿面里只有 1 个超过
 *       2 m/s；维港 M2 振幅 1.21 m。r=1.5e-3 时峰值到 4.7 m/s（偏大）。
 *
 * 离散：Arakawa C 网格 + 显式向前差分（"forward-backward" 顺序：先动量后连续）
 *
 *        ┌────────┬────────┐
 *        │  η(i,j)│        │      η 在格心 (nx × ny)
 *        │ v      │ v      │      u 在东西向面 (nx+1) × ny，位于格 i-1 与 i 之间
 *        ├── u ───┼── u ───┤      v 在南北向面 nx × (ny+1)，位于格 j-1 与 j 之间
 *        │        │        │
 *        └────────┴────────┘
 *
 * 稳定性条件（重力波 CFL）：
 *      Δt ≤ 0.7 · Δx / sqrt(g·H_max)
 *
 * 边界条件：
 *   · 闭边界：面通量为 0（u=0 或 v=0），法向流速为 0
 *   · 开边界：格点潮位按四分潮叠加给定（Dirichlet）
 *              η_b(t) = Σ_i A_i·cos(ω_i·t - φ_i),  i ∈ {M2, S2, K1, O1}
 *              ω_M2=28.984°/h, ω_S2=30.0°/h, ω_K1=15.041°/h, ω_O1=13.943°/h
 *   · 开边界内侧加了 n 层海绵层（nudging），吸收向外传的假反射波
 * ========================================================================== */
(function (global) {
  'use strict';

  var DEG = Math.PI / 180;

  /**
   * 四个主要分潮名（UI 与调和分析固定用这四个，全工程统一）。
   * 注意：**驱动边界**的分潮清单可以更长（见 registerConstituents / tide.constituents），
   * 例如 Delft 天文潮边界一次给 32 个分潮。分析/展示仍只拆这四个。
   */
  var CONSTITUENTS = ['M2', 'S2', 'K1', 'O1'];
  /** 分潮角频率（度/小时） */
  var OMEGA_DEG_PER_HOUR = { M2: 28.984, S2: 30.0, K1: 15.041, O1: 13.943 };
  /** 分潮角频率（弧度/秒），用于 t 以秒计时 */
  var OMEGA_RAD_PER_SEC = {};
  /** 已登记的全部分潮名（含次要分潮） */
  var ALL_CONSTITUENTS = CONSTITUENTS.slice();
  /**
   * 干湿格点参数（轻量滞回版）—— 集中定义，方便调参。
   *   hDry : 格点总水深 h = depth + η 低于它 → 判"干出"（四周界面通量置 0，不参与动量）
   *   hWet : 干格总水深回升到它以上 → 恢复"湿"（恢复时相邻面流速清零）
   * hDry < hWet 构成滞回，避免在阈值附近来回翻转。
   * 注意：hmin（0.1 m）仍是最小总水深下限，只用于 H 的取值与摩擦/风应力分母，
   *      **不参与**干湿判定；所以 hDry 可以小于 hmin。
   */
  var WETDRY = {
    hDry: 0.05,      // h < hDry → 判干
    hWet: 0.10,      // h > hWet → 恢复湿
    // ★ 复湿（flooding）：干格四周界面被切断，它自己的 η 不会再变，所以**不能**指望
    //   "自己的 h 涨到 hWet"来复湿 —— 那样干格会永久冻结在干出那一刻的负 η 上
    //   （复核：扩大域 20 h 时 25 个干格永久停在 −0.45 m，而四邻湿格已经 +0.18 m，
    //    本该被淹没；干格数还单调累积 25→29→33）。
    //   照 Delft3D 的做法，用**邻格水位**判：若有活动湿邻格且 depth + η_邻 > hWet
    //   → 复湿，先给一层"薄水膜"（h = hWet + rewetFilm），之后由正常通量填满。
    //   薄水膜只加极少的水量（~0.06 m × 格面积），全部记进 rewetInjected 便于对账。
    rewetFilm: 0.01
  };

  /** 径流源项默认配置（源点表本身放在 data/runoff_sources.json，界面可编辑） */
  var RUNOFF_DEFAULT_Q = 0;          // 默认总流量 m³/s（页面初始化时改成 3000）

  /**
   * 北界上游水位边界（水库型）参数 —— 集中定义，方便调参。
   *
   * 背景：小域/扩大域的北侧（珠江上游，虎门—狮子洋窄槽）本来是**闭合墙**，
   * 台风离岸风时整条河口被抽水、上游没有任何补水通道，水位一路掉到床面
   * （复核 −2.558 m ≈ −(当地水深 2.66 m) + 残余水深）。
   *
   * 现在把上游头（grid.north_head，两套网格各 8 个格，见 tools/patch_north_head.py）
   * 改成上游水位边界：每个子步把这几格的 η 松弛到河段水位 η_river
   *     η ← η + (dt/τ)·(η_river − η)
   * 等价于"上游接了一个水位基本不变的水库"。松弛（而不是硬 Dirichlet）是为了
   * 让潮汐仍能在上游端保留大部分振幅（τ=3 h 对 M2 只有约 16% 的衰减），
   * 同时缺口一出现就往里补水。补进来的体积逐子步记入 headInjected，
   * 可以和 runoffInjected 一样做质量对账。
   */
  var NORTH = {
    eta: 0.0,          // 河段水位 η_river (m)；上游来水充足时上游水面大致在静水位附近
    // 松弛时标 τ (s)。τ 越小 = 越接近硬 Dirichlet（上游头钉在 η_river 上）。
    // 实测（小域，2026-07-25 00Z 起 33 h 台风时段，Q=0）：
    //     τ=3 h  → 上游最低水位 −2.152 m，头格潮差 2.26 m（几乎不衰减）
    //     τ=5 min→               −1.383 m
    //     τ=1 min→               −1.267 m，头格潮差 ≈ 0
    // 取 1 min：把"上游缺水"这条彻底解决（见 README §6.11 的取舍说明；
    // 闭合墙时那 8 格的潮差是 2.49 m —— 那是**闭合端的反射放大**，本来就偏大，
    // 真实狮子洋一带约 1.5 m，所以钉平它并不是把对的东西弄坏）。
    tauSec: 60,
    mode: 'head'       // 'head' = 上游水位边界（默认）；'closed' = 旧版闭合墙（回归用）
  };

  function regOne(name, degPerHour) {
    if (OMEGA_DEG_PER_HOUR[name] === undefined) {
      OMEGA_DEG_PER_HOUR[name] = degPerHour;
      if (ALL_CONSTITUENTS.indexOf(name) < 0) ALL_CONSTITUENTS.push(name);
    }
    OMEGA_RAD_PER_SEC[name] = OMEGA_DEG_PER_HOUR[name] * DEG / 3600;
  }
  CONSTITUENTS.forEach(function (k) {
    OMEGA_RAD_PER_SEC[k] = OMEGA_DEG_PER_HOUR[k] * DEG / 3600;
  });
  /**
   * 登记额外分潮的角频率（度/小时）。数据文件（如 Delft 天文潮边界）里带的
   * 次要分潮（N2/K2/P1/Q1/…）用这个函数注册，之后 tideElevation 就能算它们。
   * @param {Object} map { name: omega_deg_per_hour }
   */
  function registerConstituents(map) {
    if (!map) return;
    Object.keys(map).forEach(function (n) {
      var w = +map[n];
      if (isFinite(w) && w > 0) regOne(n, w);
    });
  }

  /**
   * 四分潮叠加：η_b(t) = Σ A_i·cos(ω_i t - φ_i)
   * @param {Object} h  {M2:{A,phi}, S2:..., K1:..., O1:...}，phi 单位为度
   * @param {number} tSec 时间（秒）
   */
  function tideElevation(h, tSec) {
    var e = 0;
    for (var nm in h) {
      if (!Object.prototype.hasOwnProperty.call(h, nm)) continue;
      var c = h[nm], w = OMEGA_RAD_PER_SEC[nm];
      if (!c || w === undefined) continue;
      e += c.A * Math.cos(w * tSec - c.phi * DEG);
    }
    return e;
  }

  /** 单个分潮分量在 tSec 时的水位（供"拆解四分潮"子视图用） */
  function constituentElevation(name, A, phiDeg, tSec) {
    return A * Math.cos(OMEGA_RAD_PER_SEC[name] * tSec - phiDeg * DEG);
  }

  // ===========================================================================
  //  浅水方程模型
  // ===========================================================================
  /**
   * @param {Object} grid  {nx, ny, dx, dy, depth:Float64Array(nx*ny)}  depth>0 为湿格点
   * @param {Object} tide  归一化后的分潮数据 {cells:[{idx, harmonics:{M2:{A,phi}...}}]}
   * @param {Object} opt   数值参数
   */
  function TideModel(grid, tide, opt) {
    opt = opt || {};
    var nx = this.nx = grid.nx, ny = this.ny = grid.ny, n = this.n = nx * ny;
    this.g = 9.81;
    this.grid = grid;              // 风场插值要用（cellX/cellY）

    // ---- 网格步长：可以是标量（均匀网格）也可以是逐列/逐行的数组（非均匀网格）----
    // 扩大域网格是"张量积"非均匀网格：dx 只由 i 决定、dy 只由 j 决定。
    //   dxCell[i] : 第 i 列格宽 (m)          gxCell[i] : 面 i 两侧格心距离 (m)
    //   dyCell[j] : 第 j 行格高 (m)          gyCell[j] : 面 j 两侧格心距离 (m)
    // 均匀网格下三者都等于 dx / dy，所以对老数据完全等价。
    var dxIn = grid.dx, dyIn = grid.dy;
    var dxUniform = (typeof dxIn === 'number');
    var dyUniform = (typeof dyIn === 'number');
    var dxCell = new Float64Array(nx), dyCell = new Float64Array(ny);
    var i, j;
    for (i = 0; i < nx; i++) dxCell[i] = dxUniform ? dxIn : +dxIn[i];
    for (j = 0; j < ny; j++) dyCell[j] = dyUniform ? dyIn : +dyIn[j];
    var gxCell = new Float64Array(nx), gyCell = new Float64Array(ny);
    gxCell[0] = dxCell[0]; gxCell[nx - 1] = dxCell[nx - 1];
    for (i = 1; i < nx - 1; i++) gxCell[i] = 0.5 * (dxCell[i - 1] + dxCell[i]);
    gyCell[0] = dyCell[0]; gyCell[ny - 1] = dyCell[ny - 1];
    for (j = 1; j < ny - 1; j++) gyCell[j] = 0.5 * (dyCell[j - 1] + dyCell[j]);
    this.dxCell = dxCell; this.dyCell = dyCell;
    this.gxCell = gxCell; this.gyCell = gyCell;
    this.nonUniform = !(dxUniform && dyUniform);

    // ---- 科氏参数 f(j) = 2Ω·sin(纬度) ----
    // 小域（0.01°，约 120 km 宽）可以忽略；扩大域宽 1100 km、纬度 19~26°，
    // f/ω_M2 ≈ 0.4，不考虑科氏力东侧岸线就"漏波"、潮波相位场会明显不对。
    // grid.latC 是逐行纬度（非均匀网格），老网格没有 latC 时用 meta.lat0+dlat*j 或 opt.fPlane。
    // 默认开还是关：由"域跨度"决定。小域（0.01° 网格，南北 1.24°）当年是在无科氏力
    // 条件下标定的，为了不推翻已有标定保持关闭；扩大域（18.6~25.65°N，7° 跨度）
    // 必须开（f/ω_M2≈0.4，Delft 那边 Icoriolistype=5 也是开的）。
    this.fCor = new Float64Array(ny);
    var latSpan = 0;
    if (grid.latC) latSpan = Math.abs(grid.latC[ny - 1] - grid.latC[0]);
    else if (grid.meta && grid.meta.dlat) latSpan = Math.abs(grid.meta.dlat) * ny;
    var useCor = (opt.coriolis !== undefined) ? !!opt.coriolis : (latSpan > 3);
    this.coriolisOn = useCor;
    if (useCor) {
      var OMEGA_E = 7.2921159e-5;
      var latv = null;
      if (grid.latC) latv = function (jj) { return grid.latC[jj]; };
      else if (grid.meta && grid.meta.lat0 !== undefined && grid.meta.dlat) {
        latv = function (jj) { return grid.meta.lat0 + (jj + 0.5) * grid.meta.dlat; };
      }
      if (latv) {
        for (j = 0; j < ny; j++) this.fCor[j] = 2 * OMEGA_E * Math.sin(latv(j) * Math.PI / 180);
        this.hasCoriolis = true;
      } else {
        var f0 = opt.fPlane || 0;
        for (j = 0; j < ny; j++) this.fCor[j] = f0;
        this.hasCoriolis = f0 !== 0;
      }
    }
    this.hasCoriolis = this.hasCoriolis && useCor;
    this.dx = dxCell[Math.floor(nx / 2)];      // 兼容旧代码：取中间一列做"代表值"
    this.dy = dyCell[Math.floor(ny / 2)];

    // ---- 地形 ----
    this.depth = grid.depth;                       // Float64Array(n)，0 = 陆地
    this.wet = new Uint8Array(n);
    var hmax = 0;
    for (var i = 0; i < n; i++) {
      if (this.depth[i] > 0) { this.wet[i] = 1; if (this.depth[i] > hmax) hmax = this.depth[i]; }
    }
    this.hmax = hmax;

    // ---- 数值参数 ----
    this.rLinear = opt.rLinear !== undefined ? opt.rLinear : 2.5e-3;  // 线性底摩擦 (m/s)
    // 底摩擦还可以用 Manning 律线性化（Delft 那边就是 Manning）：
    //     τ/ρ = g·n²·|u|·u/H^(1/3)  →  线性化 r(H) = g·n²·U_ref/H^(1/3)
    //     动量方程里的阻尼项 = r(H)/H·u = g·n²·U_ref/H^(4/3)·u ≡ kd·u
    // kd 逐格预存（只跟局部水深有关，与 η 无关 → 仍然是线性方程）。
    this.manningN = opt.manning ? (opt.manning.n || 0.025) : 0;
    this.manningUref = opt.manning ? (opt.manning.uref || 0.5) : 0;

    // ---- 复杂版项（v2 默认全开；opt 可关，但界面上不提供切回简化版）----
    this.advection = opt.advection !== false;              // 对流项 u·∇u
    this.viscosity = opt.viscosity !== undefined ? +opt.viscosity : 0.1;  // 水平涡粘 ν (m²/s)
    this.rhoAir = opt.rhoAir !== undefined ? +opt.rhoAir : 1.2;
    this.rhoWater = opt.rhoWater !== undefined ? +opt.rhoWater : 1025.0;
    // 风应力拖曳系数 Cd 的三种取法（默认 'wu'，都不改默认结果）：
    //   'wu'    : Wu(1980) 线性式  Cd = (0.8 + 0.065·V)·1e-3，V 用 60 m/s 截断（**默认**）
    //   'sat'   : 饱和型  Cd = (0.8 + 0.065·min(V, cdSatV))·1e-3 —— V > cdSatV 后 Cd 取常数
    //             （cdSatV 默认 25 m/s → Cd 封顶 2.425e-3）。依据：Large & Pond (1981) 高风速段
    //             上限 ~2.1e-3（25 m/s 处）、Powell et al. (2003, Nature) 观测到 Cd 在 >33 m/s
    //             趋于 ~2.3e-3 的平台；工程风暴潮计算常用"25 m/s 以上 Cd 取常数"。
    //             这是**通用饱和式**，不为任何单站调参。
    //   'fixed' : 常数 cdFixed
    this.cdMode = opt.cdMode || 'wu';
    this.cdFixed = opt.cdFixed !== undefined ? +opt.cdFixed : 1.2e-3;
    this.cdSatV = opt.cdSatV !== undefined ? +opt.cdSatV : 25.0;   // 'sat' 的饱和风速 (m/s)
    this.vmaxClamp = opt.vmaxClamp || 14.0;                // 流速限幅 (m/s)，防炸
    this.etaClamp = opt.etaClamp || 40.0;                  // 水位限幅 (m)
    this.windField = opt.wind || null;                     // WindField 实例（可为 null）
    // ---- 开边界叠加风暴潮水位（实验，**默认关**，不改变任何现有默认结果）----
    //   'none'（默认）：边界只由分潮给出，与改动前逐位一致
    //   'ib'          ：η_b(t) = η_tide(t) + η_surge(t)，η_surge = p_drop/(ρ_w·g)（逆压）
    //                   只取 p_drop，不改风应力、不做外海模型；海绵层 nudging 目标同步加它
    //   η_surge 的时间基准与风场一致（UTC，epoch + t），逐层缓存后按层线性插值
    this.boundarySurgeMode = opt.boundarySurgeMode
      || (opt.boundarySurgeOn ? 'ib' : 'none');
    this._bsCacheKey = null;                               // 缓存的所属 windField
    this._bsLayers = null;                                 // [层号] → Float64Array(nBnd) 的 η_surge
    this.tideOn = opt.tideOn !== false;                    // 天文潮开边界开关
    this.windOn = opt.windOn !== false && !!opt.wind;      // 风应力开关
    this.maxSubsteps = opt.maxSubsteps || 8;
    this.cflLimit = opt.cflLimit !== undefined ? +opt.cflLimit : 0.7;   // 子步判据用的 CFL 上限
    this.nanCount = 0;                                     // 连续出现非有限值的次数（应恒为 0）
    this.nanTotal = 0;                                     // 累计出现次数（诊断用）
    this.frozen = false;                                   // 连续 NaN 后退回并冻结
    this.frozenReason = '';
    this.windBroken = false;                               // 风场数据校验失败 → 视作无风
    this.windOut = null;                                   // null/'before'/'after'：本步时间是否在风场时段外
    this.windOutHours = 0;                                 // 越界多少小时
    this.windDecay = 1;                                    // 越界衰减因子（0 = 严格无风；风应力同步乘它）
    this.windStressOn = false;                             // 本步风应力项实际有没有参与（衰减到 0 时为 false）
    this.substepsLast = 1;
    // 子步数滞回半宽（见 step() 里的说明）；0 = 关掉滞回（退回纯 ceil，回归对照用）
    this.nsubHyst = opt.nsubHyst !== undefined ? Math.max(0, +opt.nsubHyst) : 0.08;
    this.nsubPrev = 1;                             // 上一个名义步用的子步数
    this.nsubFlips = 0;                            // 子步数累计跳档次数（诊断）
    this.kdCell = null;
    if (this.manningN > 0) {
      var kdc = new Float64Array(n);
      var g0 = this.g;
      for (i = 0; i < n; i++) {
        var h0 = this.depth[i] > 1 ? this.depth[i] : 1;
        kdc[i] = g0 * this.manningN * this.manningN * this.manningUref / Math.pow(h0, 4 / 3);
      }
      this.kdCell = kdc;
    }
    this.hmin = opt.hmin !== undefined ? opt.hmin : 0.1;              // 最小总水深 (m)

    // ---- 干湿格点（轻量滞回）----
    // wetDryOn=false 时走原来的判据（wet && H > hmin），结果与旧版逐位一致（回归用）。
    this.wetDryOn = opt.wetDry !== false;
    this.hDry = opt.hDry !== undefined ? +opt.hDry : WETDRY.hDry;
    this.hWet = opt.hWet !== undefined ? +opt.hWet : WETDRY.hWet;
    this.act = new Uint8Array(n);          // 1 = 本步该格参与界面通量（陆地/干出都是 0）
    this.dryFlag = new Uint8Array(n);      // 1 = 干出（只对静态湿格有意义）
    this.dryCount = 0;                     // 最近一步的干格数
    this.dryFrac = 0;                      // 干格 / 静态湿格
    this.dryFlips = 0;                     // 累计干湿翻转格次数（看有没有抖）
    // 干格索引表：复湿判定只遍历这张表（O(干格数)），不新增全网格遍历
    this.dryList = new Int32Array(n);
    this.dryN = 0;
    this.rewetOn = opt.rewet !== false;     // 复湿开关（关掉 = 旧行为：干格永久冻结，对照用）
    this.rewetFilm = opt.rewetFilm !== undefined ? +opt.rewetFilm : WETDRY.rewetFilm;
    this.rewetInjected = 0;                // 复湿时补进来的体积 (m³)
    this.rewetCount = 0;                   // 累计复湿格次
    this._rewetBuf = new Int32Array(16);   // 最近一次复湿的格索引（诊断）
    this.lastRewetN = 0;
    this.minH = 0;                         // 最近一步"活动格"的最小总水深 (m)
    this.nWetStatic = 0;
    for (var iw = 0; iw < n; iw++) if (this.wet[iw]) this.nWetStatic++;
    this.rampHours = opt.rampHours !== undefined ? opt.rampHours : 6; // 冷启动斜坡
    this.rampDur = this.rampHours * 3600;
    this.spongeCells = opt.spongeCells !== undefined ? opt.spongeCells : 2;
    this.spongeTau = opt.spongeTau !== undefined ? opt.spongeTau : 3600; // 海绵层松弛时标 (s)

    // ---- Δt：CFL ≤ 0.7（取最小格宽作特征尺度）----
    var dmin = Infinity;
    for (i = 0; i < nx; i++) if (dxCell[i] < dmin) dmin = dxCell[i];
    for (j = 0; j < ny; j++) if (dyCell[j] < dmin) dmin = dyCell[j];
    this.dxC = dmin;                              // 名字沿用旧版：最小格宽 (m)
    this.dtCFL = 0.7 * dmin / Math.sqrt(this.g * hmax);   // 硬性上限
    this.dt = opt.dt !== undefined ? opt.dt : Math.min(120, Math.floor(this.dtCFL / 10) * 10);
    this.cfl = this.dt * Math.sqrt(this.g * hmax) / dmin;

    // ---- 状态量 ----
    this.eta = new Float64Array(n);                // 潮位 (m)
    this.u = new Float64Array((nx + 1) * ny);      // 东西向面流速 (m/s)
    this.v = new Float64Array(nx * (ny + 1));      // 南北向面流速 (m/s)
    this.H = new Float64Array(n);                  // 总水深 (m)
    this.Hu = new Float64Array((nx + 1) * ny);     // 面总水深（0 表示该面无通量）
    this.Hv = new Float64Array(nx * (ny + 1));
    this.t = 0;                                    // 模拟时间 (s)
    this.steps = 0;

    // ---- 开边界 ----
    this.isBnd = new Uint8Array(n);
    this.setTide(tide);

    // ---- 北界上游水位边界（见 NORTH 注释 / grid.north_head）----
    this.northBC = opt.northBC || NORTH.mode;
    this.headEta = opt.northHeadEta !== undefined ? +opt.northHeadEta : NORTH.eta;
    this.headTau = opt.northHeadTau !== undefined ? +opt.northHeadTau : NORTH.tauSec;
    this.headIdx = null; this.headArea = null;
    this.headInjected = 0;                     // 上游边界累计注入体积 (m³，净)
    this.headIn = 0; this.headOut = 0;         // 补进来 / 抽出去 的累计体积（毛，供审计）
    if (this.northBC === 'head' && grid && grid.northHead && grid.northHead.length) {
      var hi = [], ha = [];
      for (var ih = 0; ih < grid.northHead.length; ih++) {
        var hc = grid.northHead[ih] | 0;
        if (hc < 0 || hc >= n || !this.wet[hc]) continue;   // 只认静态湿格
        hi.push(hc);
        var hci = hc % nx, hcj = (hc - hci) / nx;
        ha.push(dxCell[hci] * dyCell[hcj]);
      }
      if (hi.length) {
        this.headIdx = Int32Array.from(hi);
        this.headArea = Float64Array.from(ha);
        this.headN = hi.length;
      }
    }
    this.headN = this.headIdx ? this.headIdx.length : 0;

    // ---- 径流（虚拟补偿源项；源点表见 data/runoff_sources.json）----
    this.runoffQ = opt.runoffQ !== undefined ? +opt.runoffQ : RUNOFF_DEFAULT_Q;  // 总流量 m³/s
    this.runoffIdx = null;        // Int32Array：源点格索引
    this.runoffW = null;          // Float64Array：权重（已归一到和 = 1）
    this.runoffCoef = null;       // Float64Array：权重 / 格面积 (1/m²)
    this.runoffNames = null;
    this.runoffInjected = 0;      // 累计注入体积 (m³)，用于质量守恒对账
    this.runoffSkipped = 0;       // 因源点格干出/是边界而跳过的注入次数（诊断）
    if (opt.runoff) this.setRunoff(opt.runoff);

    // ---- 站点采样 ----
    this.stations = [];                            // [{id,name,idx,times:[],values:[]}]
    this.sampleEvery = Math.max(1, Math.round((opt.sampleDt || 300) / this.dt));

    // ---- 起始时刻（绝对时间，秒 since 1970-01-01 UTC）----
    // 模型内部 t 是从 0 开始的模拟秒数；绝对时刻 = epoch + t。
    // 分潮相位 φ 是 Greenwich 迟角，所以 η_b 必须用绝对时刻算：
    //     η_b(t) = Σ A·cos(ω·(epoch + t) − φ)
    // 改 epoch 等于把整条潮波平移，所以换起始时刻后要重新积分。
    this.epoch = opt.epoch || 0;

    // ---- 时间轴快照（回溯用）：环形缓冲 ----
    // 每 snapshotInterval 模拟秒存一份 (η,u,v)。默认 1800 s / 100 份
    // → 覆盖 50 模拟小时；200×124 网格下每份 ≈ 292 KB，合计 ≈ 29 MB。
    this.snap = new SnapshotStore(this, opt.snapshotCapacity || 100, opt.snapshotInterval || 1800);
    // ---- 全场调和分析（同潮图用）：增量最小二乘 ----------
    this.spatial = (opt.spatial === false) ? null : new SpatialHarmonics(nx, ny);
    if (this.spatial) {
      this.spatial.epoch = this.epoch;
      this.spatial.startT = this.rampDur + 6 * 3600;   // 冷启动 + 余振之后再起算
    }
    this.spatialEvery = Math.max(1, Math.round((opt.spatialInterval || 1800) / this.dt));

    // ---- 诊断 ----
    this.maxAbsEta = 0;
    this.maxAbsU = 0;
  }

  /**
   * 载入/替换分潮数据（可反复调用，用于"恢复默认"或换数据源）
   * 内部把 A,φ 预先转成 a=A·cosφ, b=A·sinφ，使每个时间步只需算 8 次三角函数
   */
  /**
   * 从 tide 数据里解析"驱动用分潮清单"。
   * tide.constituents = { names:[...], omega_deg_per_hour:{...} } 时用它的清单
   * （Delft 天文潮边界是 32 个分潮）；没有就退回 4 个主要分潮。
   */
  TideModel.prototype._resolveTideConstituents = function (tide) {
    var cc = tide.constituents || {};
    var names = (cc.names && cc.names.length) ? cc.names.slice() : CONSTITUENTS.slice();
    if (cc.omega_deg_per_hour) registerConstituents(cc.omega_deg_per_hour);
    var omega = new Float64Array(names.length);
    for (var k = 0; k < names.length; k++) {
      var w = OMEGA_RAD_PER_SEC[names[k]];
      if (w === undefined) {
        throw new Error('分潮 ' + names[k] + ' 缺角频率，请先 TideSim.registerConstituents');
      }
      omega[k] = w;
    }
    return { names: names, omega: omega };
  };

  /** 取第 b 个边界格点第 k 个驱动分潮的 [A, phi]（兼容 A/phi 与 Aall/phiAll 两种存法）*/
  function cellHarm(cell, k) {
    if (cell.Aall) return [cell.Aall[k], cell.phiAll[k]];
    return [cell.A[k], cell.phi[k]];
  }

  TideModel.prototype.setTide = function (tide) {
    var nb = tide.cells.length;
    var rc = this._resolveTideConstituents(tide);
    this.consNames = rc.names;                     // 驱动分潮名（K 个）
    this.consOmega = rc.omega;                     // 角频率 rad/s（K 个）
    var K = this.K = rc.names.length;
    this.bndCells = tide.cells.slice();            // [{idx, A:[4], phi:[4], Aall, phiAll}]
    this.nBnd = nb;
    this.bndIdx = new Int32Array(nb);
    // 目标(tar) / 已生效(app) / 斜坡起始(from) 三套系数，长度 nb*K
    this.tarAc = new Float64Array(nb * K); this.tarBs = new Float64Array(nb * K);
    this.appAc = new Float64Array(nb * K); this.appBs = new Float64Array(nb * K);
    this.fromAc = new Float64Array(nb * K); this.fromBs = new Float64Array(nb * K);
    this.cosw = new Float64Array(K); this.sinw = new Float64Array(K);
    this.rampFrac = 1;
    this.editRampDur = 3600;                       // 修改分潮后 1 小时内平滑过渡

    this.isBnd.fill(0);
    for (var b = 0; b < nb; b++) {
      var c = this.bndCells[b];
      this.bndIdx[b] = c.idx;
      this.isBnd[c.idx] = 1;
      for (var k = 0; k < K; k++) {
        var h = cellHarm(c, k);
        this.tarAc[b * K + k] = h[0] * Math.cos(h[1] * DEG);
        this.tarBs[b * K + k] = h[0] * Math.sin(h[1] * DEG);
      }
    }
    this.appAc.set(this.tarAc); this.appBs.set(this.tarBs);
    this._buildSponge();
  };

  /** 由分潮数据重建海绵层（边界内侧 1..spongeCells 层，BFS 找最近的边界源） */
  TideModel.prototype._buildSponge = function () {
    var nx = this.nx, ny = this.ny, n = this.n;
    var srcOf = new Int32Array(n).fill(-1);
    var idxL = [], srcL = [], coefL = [];
    var frontier = [];
    for (var b = 0; b < this.nBnd; b++) { srcOf[this.bndIdx[b]] = b; frontier.push(this.bndIdx[b]); }
    var nSp = this.spongeCells;
    for (var layer = 1; layer <= nSp; layer++) {
      var next = [];
      for (var q = 0; q < frontier.length; q++) {
        var c = frontier[q], i = c % nx, j = (c - i) / nx;
        var nb = [];
        if (i > 0) nb.push(c - 1);
        if (i < nx - 1) nb.push(c + 1);
        if (j > 0) nb.push(c - nx);
        if (j < ny - 1) nb.push(c + nx);
        for (var m = 0; m < nb.length; m++) {
          var cc = nb[m];
          if (!this.wet[cc] || srcOf[cc] >= 0) continue;
          srcOf[cc] = srcOf[c];
          idxL.push(cc); srcL.push(srcOf[c]);
          coefL.push((nSp + 1 - layer) / (nSp + 1));
          next.push(cc);
        }
      }
      frontier = next;
      if (!frontier.length) break;
    }
    this.spIdx = Int32Array.from(idxL);
    this.spSrc = Int32Array.from(srcL);
    this.spCoef = Float64Array.from(coefL);
  };

  /**
   * 修改某个边界格点的分潮值（编辑模式用）。
   * 只改内存里的数据，随后由 1 小时斜坡平滑过渡到新值（避免边界水位跳变激起假波）。
   * @param {number} b   边界格点在 bndCells 中的序号
   * @param {number} k   分潮序号 0..3
   * @param {number} A   振幅 (m)
   * @param {number} phi 迟角 (deg)
   */
  TideModel.prototype.setHarmonic = function (b, k, A, phi) {
    var c = this.bndCells[b];
    c.A[k] = A; c.phi[k] = phi;
    if (c.Aall) { c.Aall[k] = A; c.phiAll[k] = phi; }
    // 快照当前已生效的系数作为斜坡起点
    this.fromAc.set(this.appAc); this.fromBs.set(this.appBs);
    var K = this.K;
    this.tarAc[b * K + k] = A * Math.cos(phi * DEG);
    this.tarBs[b * K + k] = A * Math.sin(phi * DEG);
    this.rampFrac = 0;
  };

  /** 整体替换分潮数据（恢复默认 / 换数据源），同样走平滑过渡 */
  TideModel.prototype.replaceTide = function (tide) {
    var oldApp = this.appAc ? Float64Array.from(this.appAc) : null;
    var oldBs = this.appBs ? Float64Array.from(this.appBs) : null;
    this.setTide(tide);
    if (oldApp) { this.fromAc = oldApp; this.fromBs = oldBs; this.rampFrac = 0; }
  };

  /** 强制把斜坡拉满（例如"恢复默认"后希望立刻生效） */
  TideModel.prototype.snapToTarget = function () {
    this.appAc.set(this.tarAc); this.appBs.set(this.tarBs); this.rampFrac = 1;
  };

  /** 给定模拟时刻 t（秒，相对模型起点）的边界潮位（用于暂停态下的即时预览） */
  TideModel.prototype.boundaryEtaAt = function (b, t) {
    var ta = this.epoch + t, e = 0, K = this.K;
    for (var k = 0; k < K; k++) {
      var w = this.consOmega[k] * ta;
      e += this.appAc[b * K + k] * Math.cos(w) + this.appBs[b * K + k] * Math.sin(w);
    }
    return e * this.rampFactor(t);
  };

  TideModel.prototype.rampFactor = function (t) {
    if (this.rampDur <= 0) return 1;
    if (t >= this.rampDur) return 1;
    return 0.5 * (1 - Math.cos(Math.PI * t / this.rampDur));
  };

  /** 用当前分潮系数刷新边界格点水位（暂停编辑时立刻看到新边界值） */
  TideModel.prototype.refreshBoundary = function () {
    var K = this.K;
    var cC = new Float64Array(K), sS = new Float64Array(K), t = this.epoch + this.t;
    for (var k = 0; k < K; k++) {
      var w = this.consOmega[k] * t;
      cC[k] = Math.cos(w); sS[k] = Math.sin(w);
    }
    var rf = this.rampFactor(t);
    for (var b = 0; b < this.nBnd; b++) {
      var e = 0;
      for (var q = 0; q < K; q++) e += this.appAc[b * K + q] * cC[q] + this.appBs[b * K + q] * sS[q];
      this.eta[this.bndIdx[b]] = e * rf;
    }
  };

  // ---------------------------------------------------------------------------
  //  单步推进
  // ---------------------------------------------------------------------------
  /**
   * 风场：D-Flow FM 的 meteo_on_spiderweb_grid（.spw）→ 模型格上的 (u10, v10)。
   *
   * .spw 是"极坐标压缩网格"：n_rows 个同心环（半径 k*spw_radius/n_rows） × n_cols 个方位，
   * 每步给眼位置 + 三块场（风速 / 风的来向 / 气压降）。取值做法：
   *   1) 先把每个时间层的 speed/from_dir 转成 (u,v) 分量（方向插值必须对分量做，不然 0/360 会翻）
   *   2) 对每个模型格：算出相对眼的 (r, θ) → 在 (r, θ) 上双线性插值 → (u10, v10)
   *   3) 时间上线性插值（每层结果缓存，步内只做一维 lerp）
   */
  function WindField(spw, opt) {
    opt = opt || {};
    this.nRows = spw.n_rows;
    this.nCols = spw.n_cols;
    this.radius = spw.spw_radius;
    this.dr = this.radius / this.nRows;
    this.dAng = 360 / this.nCols;
    this.steps = spw.steps;                       // [{tUnix, lon, lat, speed[][], dir[][], pdrop[][], pdropEye}]
    this.t0 = spw.steps.length ? spw.steps[0].tUnix : 0;
    this.t1 = spw.steps.length ? spw.steps[spw.steps.length - 1].tUnix : 0;
    this._cache = {};                            // k → {u:Float64Array, v:Float64Array}
    this._cacheKeys = [];
    this.cacheMax = opt.cacheMax || 6;
    // ---- 越界（早于首层 / 晚于末层）处理 ----
    // 以前 at() 把时间 clamp 到 [t0,t1]，越界就等于"首/末层常值风"：
    // 27 日的箭头跟 26 日末刻一模一样、风应力也照吹不误（越界冻结）。
    // 现在越界一律按 exp(-Δt/outTauHours) 指数衰减到 0（默认 14 h，与
    // tools/extend_tctrack.py 的 --tau-v 一致），低于 outFloor 就当严格 0 风。
    this.outTauHours = (opt.outTauHours !== undefined) ? opt.outTauHours : 14;
    this.outFloor = (opt.outFloor !== undefined) ? opt.outFloor : 1e-3;
    this.mergeFrac = opt.mergeFrac !== undefined ? opt.mergeFrac : 0.5;
    // 预先算好每层的 (u,v) 分量
    this.uv = this.steps.map(function (st) {
      var nr = st.speed.length, nc = st.speed[0].length;
      var u = new Float64Array(nr * nc), v = new Float64Array(nr * nc);
      for (var k = 0; k < nr; k++) {
        for (var j = 0; j < nc; j++) {
          var s = st.speed[k][j], d = st.dir[k][j] * Math.PI / 180;
          // 来向 d（航海：0=北来，顺时针）→ 去向矢量 = -(sin d, cos d)
          u[k * nc + j] = -s * Math.sin(d);
          v[k * nc + j] = -s * Math.cos(d);
        }
      }
      return { u: u, v: v };
    });
    this._fu = null; this._fv = null;
  }

  /** 某层风场插值到模型格（结果缓存） */
  WindField.prototype._slice = function (grid, k) {
    var key = k;
    if (this._cache[key]) return this._cache[key];
    var nx = grid.nx, ny = grid.ny, n = nx * ny;
    var st = this.steps[k], uv = this.uv[k];
    var nr = this.nRows, nc = this.nCols;
    var u = new Float64Array(n), v = new Float64Array(n);
    var eyeLon = st.lon, eyeLat = st.lat;
    if (!isFinite(eyeLon) || !isFinite(eyeLat)) eyeLon = eyeLat = 0;
    var KX = 111320 * Math.cos(eyeLat * Math.PI / 180), KY = 110540;
    var dr = this.dr, dA = this.dAng;
    var R_EPS = 1e-3;                                    // 台风眼 r 的下限 (m)，防除零
    for (var j = 0; j < ny; j++) {
      var lat = grid.cellY(j);
      var dy = (lat - eyeLat) * KY;
      for (var i = 0; i < nx; i++) {
        var lon = grid.cellX(i);
        var dx = (lon - eyeLon) * KX;
        var r = Math.sqrt(dx * dx + dy * dy);
        if (r > this.radius) continue;                 // 蜘蛛网外面：风 0（合并由时间窗外的层负责）
        if (!(r > 0)) r = R_EPS;                       // 眼处 r=0 → 取下限，避免除零/NaN
        var uu_r = r / dr;                             // 环号坐标：1 → 第 1 环（数组下标 0）
        var th = Math.atan2(dx, dy) * 180 / Math.PI;   // 0=正北，顺时针
        if (th < 0) th += 360;
        var fj = th / dA;
        var j0 = Math.floor(fj), tj = fj - j0;
        var c0 = ((j0 % nc) + nc) % nc, c1 = (c0 + 1) % nc;
        var a = uv.u, b = uv.v;
        var idx = j * nx + i;
        if (uu_r <= 1) {
          // 眼到第一环之间：台风眼里风速为 0，线性升到第 1 环的值
          var w0 = uu_r < 0 ? 0 : uu_r;
          u[idx] = w0 * a[c0]; v[idx] = w0 * b[c0];
          continue;
        }
        var k0 = Math.floor(uu_r) - 1;
        if (k0 < 0) k0 = 0;
        if (k0 > nr - 1) k0 = nr - 1;
        var tk = uu_r - (k0 + 1);
        if (tk < 0) tk = 0;
        var r0 = k0, r1 = Math.min(nr - 1, k0 + 1);
        var u00 = a[r0 * nc + c0], u01 = a[r0 * nc + c1], u10 = a[r1 * nc + c0], u11 = a[r1 * nc + c1];
        var v00 = b[r0 * nc + c0], v01 = b[r0 * nc + c1], v10 = b[r1 * nc + c0], v11 = b[r1 * nc + c1];
        var uu = (u00 * (1 - tj) + u01 * tj) * (1 - tk) + (u10 * (1 - tj) + u11 * tj) * tk;
        var vv = (v00 * (1 - tj) + v01 * tj) * (1 - tk) + (v10 * (1 - tj) + v11 * tj) * tk;
        u[idx] = isFinite(uu) ? uu : 0;
        v[idx] = isFinite(vv) ? vv : 0;
      }
    }
    var out = { u: u, v: v };
    this._cache[key] = out;
    this._cacheKeys.push(key);
    if (this._cacheKeys.length > this.cacheMax) {
      var drop = this._cacheKeys.shift();
      delete this._cache[drop];
    }
    return out;
  };

  /**
   * 某时刻是否在风场时段外 + 该乘的衰减因子（**唯一的越界判据**，绘图和计算共用）。
   *   out       null(在范围内) / 'before'(早于首层) / 'after'(晚于末层)
   *   outHours  越界多少小时
   *   decay     exp(-outHours/outTauHours)，clamp 到 [0,1]；低于 outFloor → 0（=无风）
   * 注意：越界**不**返回"首/末层常值"，衰减到 0 才是物理上说得通的"风场已结束"。
   */
  WindField.prototype.outState = function (tSec) {
    var out = null, outHours = 0;
    if (!isFinite(tSec)) return { out: null, outHours: 0, decay: 1 };
    if (tSec < this.t0) { out = 'before'; outHours = (this.t0 - tSec) / 3600; }
    else if (tSec > this.t1) { out = 'after'; outHours = (tSec - this.t1) / 3600; }
    if (!out) return { out: null, outHours: 0, decay: 1 };
    var tau = this.outTauHours;
    var d = (isFinite(tau) && tau > 0) ? Math.exp(-outHours / tau) : 0;
    if (!isFinite(d) || d < 0) d = 0;
    if (d > 1) d = 1;
    if (d < this.outFloor) d = 0;
    return { out: out, outHours: outHours, decay: d };
  };

  /**
   * 绝对时刻（秒）的 10 m 风。两种返回形状，用 uniform 区分（**不能**用 frac===undefined 判断：
   * 时段外曾返回 frac:0，结果被当成"要插值"，去读不存在的 u0 —— 就是这个 bug 让一开风就崩）：
   *   { uniform:true,  u, v, out, outHours, decay }  时段之外：取首/末层再乘衰减因子 decay
   *   { uniform:false, u0,u1,v0,v1, frac(0..1), out:null, decay:1 }  时段之内：线性插值
   * **越界不再 clamp 成末层常值**：decay = exp(-outHours/outTauHours) → 0。
   * 调用方必须把 u,v（或插值结果）乘上 decay —— 计算（sim.js）和绘图（app.js）都是同一套。
   */
  WindField.prototype.at = function (grid, tSec) {
    var st = this.steps;
    if (!st.length || !grid) return null;
    if (!isFinite(tSec)) tSec = this.t0;
    if (tSec <= this.t0) {
      var s0 = this._slice(grid, 0);
      var o0 = this.outState(tSec);
      return { uniform: true, u: s0.u, v: s0.v, step: 0, clamped: 'start',
               out: o0.out, outHours: o0.outHours, decay: o0.decay };
    }
    if (tSec >= this.t1) {
      var s1 = this._slice(grid, st.length - 1);
      var o1 = this.outState(tSec);
      return { uniform: true, u: s1.u, v: s1.v, step: st.length - 1, clamped: 'end',
               out: o1.out, outHours: o1.outHours, decay: o1.decay };
    }
    var k = 0;
    while (k < st.length - 2 && st[k + 1].tUnix <= tSec) k++;
    var a = st[k].tUnix, b = st[k + 1].tUnix;
    var w = (tSec - a) / Math.max(1, b - a);
    if (!isFinite(w)) w = 0;
    if (w < 0) w = 0; else if (w > 1) w = 1;          // clamp
    var sl0 = this._slice(grid, k), sl1 = this._slice(grid, k + 1);
    return { uniform: false, u0: sl0.u, u1: sl1.u, v0: sl0.v, v1: sl1.v, frac: w,
             step: k, out: null, outHours: 0, decay: 1 };
  };

  /**
   * 某个格点在过去时刻的大气压降 (Pa)：只在**诊断**里用（算逆压效应），不进方程。
   * 做法和 _slice 一致：把格点的 (r,θ) 换到 spiderweb 极坐标格上双线性插值，
   * 相邻两层再做时间线性插值。越界时取最近的一层（气压降本身是缓变的）。
   * @returns {number} pdrop（Pa）；取不到返回 NaN
   */
  WindField.prototype.pdropAt = function (grid, idx, tSec) {
    var st = this.steps;
    if (!st.length || !grid) return NaN;
    var nx = grid.nx, i = idx % nx, j = Math.floor(idx / nx);
    var lon = grid.cellX(i), lat = grid.cellY(j);
    function one(k) {
      var s = st[k];
      if (!s.pdrop || !s.pdrop.length) return NaN;
      var nr = s.pdrop.length, nc = s.pdrop[0].length;
      var dr = this.radius / nr, dA = 360 / nc;
      var KX = 111320 * Math.cos(s.lat * Math.PI / 180), KY = 110540;
      var dx = (lon - s.lon) * KX, dy = (lat - s.lat) * KY;
      var r = Math.sqrt(dx * dx + dy * dy);
      if (!(r > 0)) r = 1e-3;
      if (r > this.radius) return 0;
      var uu = r / dr;
      var th = Math.atan2(dx, dy) * 180 / Math.PI; if (th < 0) th += 360;
      var fj = th / dA, j0 = Math.floor(fj), tj = fj - j0;
      var c0 = ((j0 % nc) + nc) % nc, c1 = (c0 + 1) % nc;
      var k0 = Math.min(nr - 1, Math.max(0, Math.floor(uu) - 1));
      var k1 = Math.min(nr - 1, k0 + 1);
      var tk = Math.min(1, Math.max(0, uu - (k0 + 1)));
      var a00 = s.pdrop[k0][c0], a01 = s.pdrop[k0][c1];
      var a10 = s.pdrop[k1][c0], a11 = s.pdrop[k1][c1];
      var v0 = a00 * (1 - tj) + a01 * tj, v1 = a10 * (1 - tj) + a11 * tj;
      var val = v0 * (1 - tk) + v1 * tk;
      return isFinite(val) ? val : NaN;
    }
    if (!isFinite(tSec)) tSec = this.t0;
    if (tSec <= this.t0) return one.call(this, 0);
    if (tSec >= this.t1) return one.call(this, st.length - 1);
    var k = 0;
    while (k < st.length - 2 && st[k + 1].tUnix <= tSec) k++;
    var a = one.call(this, k), b = one.call(this, k + 1);
    if (!isFinite(a)) return b;
    if (!isFinite(b)) return a;
    var w = (tSec - st[k].tUnix) / Math.max(1, st[k + 1].tUnix - st[k].tUnix);
    if (!isFinite(w)) w = 0;
    if (w < 0) w = 0; else if (w > 1) w = 1;
    return a + w * (b - a);
  };

  /**
   * 校验 spw 里所有数值有没有 NaN / Inf / 负风速，返回可读的问题清单。
   * 加载后调用一次；有问题就抛错并回退成 0 风场（不让坏数据传染流场）。
   */
  WindField.prototype.validate = function () {
    var probs = [];
    var st = this.steps;
    if (!st.length) { probs.push('spw 里没有任何时间层'); return { ok: false, problems: probs }; }
    for (var k = 0; k < st.length; k++) {
      var s = st[k];
      if (!isFinite(s.tUnix)) probs.push('第 ' + (k + 1) + ' 层时间不是有限值');
      if (!isFinite(s.lon) || !isFinite(s.lat)) probs.push('第 ' + (k + 1) + ' 层眼位缺失');
      if (s.speed.length !== this.nRows || s.speed[0].length !== this.nCols)
        probs.push('第 ' + (k + 1) + ' 层风速网格尺寸不对（' + s.speed.length + '×' +
          (s.speed[0] ? s.speed[0].length : 0) + '，应为 ' + this.nRows + '×' + this.nCols + '）');
      else {
        var bad = 0, neg = 0, huge = 0;
        for (var r = 0; r < this.nRows; r++) {
          for (var c = 0; c < this.nCols; c++) {
            var v = s.speed[r][c];
            if (!isFinite(v)) bad++;
            else if (v < 0) neg++;
            else if (v > 120) huge++;
          }
        }
        if (bad) probs.push('第 ' + (k + 1) + ' 层风速有 ' + bad + ' 个非有限值');
        if (neg) probs.push('第 ' + (k + 1) + ' 层风速有 ' + neg + ' 个负值');
        if (huge) probs.push('第 ' + (k + 1) + ' 层风速有 ' + huge + ' 个 >120 m/s 的异常值');
      }
      if (s.dir.length !== this.nRows) probs.push('第 ' + (k + 1) + ' 层风向网格不完整');
      if (probs.length > 6) break;                     // 报够 6 条就够诊断了
    }
    // 时段之外 windOn 仍然可用：u,v 取首/末层再乘 decay（指数衰减到 0），不再是常值风
    if (this.t1 <= this.t0) probs.push('风场只有一个时间层或时段为空，无法做时间插值');
    return { ok: probs.length === 0, problems: probs };
  };

  // ---------------------------------------------------------------------------
  //  单步推进
  // ---------------------------------------------------------------------------
  /**
   * 开边界上的逆压水位 η_surge（m），按风场时间层取 + 层间线性插值。
   *   每层只算一次（缓存），nBnd=312 个格点 → 每个子步只是两次数组查表 + 一次线性插值。
   * @param {number} absT 绝对时刻（秒，UTC；调用方传 epoch + t）
   * @returns {Float64Array|null} 长度 nBnd 的 η_surge；没有风场/无 pdrop → null
   */
  TideModel.prototype._boundarySurgeAt = function (absT) {
    if (this.boundarySurgeMode !== 'ib') return null;
    var wf = this.windField;
    if (!wf || typeof wf.pdropAt !== 'function') return null;
    var st = wf.steps;
    if (!st || !st.length) return null;

    // 逐层缓存（按风场对象身份失效）
    if (this._bsCacheKey !== wf) {
      this._bsCacheKey = wf;
      this._bsLayers = {};
    }
    var self = this, g = this.grid, nb = this.nBnd, idx = this.bndIdx;
    var kInv = 1 / (this.rhoWater * this.g);              // η_IB = p_drop / (ρ_w·g)
    function layer(k) {
      var c = self._bsLayers[k];
      if (c) return c;
      var arr = new Float64Array(nb), tint = st[k].tUnix;
      for (var b = 0; b < nb; b++) {
        var pd = wf.pdropAt(g, idx[b], tint);
        arr[b] = (isFinite(pd) ? pd : 0) * kInv;
      }
      self._bsLayers[k] = arr;
      return arr;
    }

    var last = st.length - 1;
    if (!isFinite(absT) || absT <= st[0].tUnix) return layer(0);
    if (absT >= st[last].tUnix) return layer(last);
    var k = 0;
    while (k < last - 1 && st[k + 1].tUnix <= absT) k++;
    var a = layer(k), b2 = layer(k + 1);
    var w = (absT - st[k].tUnix) / Math.max(1, st[k + 1].tUnix - st[k].tUnix);
    if (!isFinite(w)) w = 0;
    if (w < 0) w = 0; else if (w > 1) w = 1;
    if (w === 0) return a;
    var out = this._bsBlend;
    if (!out || out.length !== nb) out = this._bsBlend = new Float64Array(nb);
    for (var q = 0; q < nb; q++) out[q] = a[q] + w * (b2[q] - a[q]);
    return out;
  };

  /** 安全步长：重力波+对流 CFL，以及粘性 CFL，取小 */
  TideModel.prototype._safeDt = function () {
    var n = this.n, eta = this.eta, depth = this.depth, wet = this.wet, dry = this.dryFlag;
    var mH = 0, i;
    // 干出格不参与 CFL：它们没有通量，不该把安全步长压小
    for (i = 0; i < n; i++) if (wet[i] && !dry[i]) { var hh = depth[i] + eta[i]; if (hh > mH) mH = hh; }
    var mu = this.maxAbsU || 0;
    var c = Math.sqrt(this.g * Math.max(mH, 1)) + mu;
    var dmin = this.dxC;
    var dtG = this.cflLimit * dmin / Math.max(c, 1e-6);
    var dtV = this.viscosity > 0 ? (0.2 * dmin * dmin / this.viscosity) : 1e12;
    return Math.min(dtG, dtV);
  };

  /**
   * 推进一个"名义步长" this.dt：内部按 CFL 自动子步，保证不出 NaN。
   * 每步先把 (η,u,v) 存一份备份；跑完检查有没有非有限值 —— 有就**回退到上一步并冻结**，
   * 这样画面上留在最后一张正常的场（不会整块空白），页面再显示明确错误。
   */
  TideModel.prototype.step = function () {
    if (this.frozen) return 0;                      // 冻结后不再推进（等用户处理）

    // ---- 备份上一步状态（预分配，避免每步 new）----
    if (!this._bEta) {
      this._bEta = new Float64Array(this.n);
      this._bU = new Float64Array(this.u.length);
      this._bV = new Float64Array(this.v.length);
      this._bDry = new Uint8Array(this.n);
    }
    var bE = this._bEta, bU = this._bU, bV = this._bV, bD = this._bDry;
    bE.set(this.eta); bU.set(this.u); bV.set(this.v); bD.set(this.dryFlag);
    var bInj = this.runoffInjected;               // 回退时注入量也要退回去
    var bHead = this.headInjected, bHIn = this.headIn, bHOut = this.headOut;
    var bRewet = this.rewetInjected, bRewetN = this.rewetCount, bDryN = this.dryN;

    // ---- 子步数决策：**带滞回**，避免 nsub 在 1↔2 之间抖 ----
    // 为什么要滞回：dt=30 s 只比硬上限 dtCFL=32.6 s 低 8%，而 _safeDt() 还要再扣掉
    // |u| 与"实际最大总水深 > 静态 hmax"这两项，于是 safe 长期贴着 dt 上下浮动，
    // ceil(dt/safe) 会随 max|u| 在 1↔2 之间反复跳（复核：扩大域 900 帧跳 5 次，
    // 帧率在两档之间摆）。抖动的根源不是稳定性要求变了，而是 dt 与 safe 贴得太近。
    //
    // 判据（一条带子，半宽 hyst = 0.08）：
    //   升档：把 dt 拆成 prevN 份后，单步长超出 safe 超过 hyst 才增加子步
    //         dt/prevN > safe·(1+hyst)  →  nsub = ceil(dt/safe)
    //   降档：只有"按 prevN−1 份算，单步长已经不超过 safe"才减子步（名义判据，不留额外余量）
    //         dt/(prevN−1) ≤ safe        →  nsub = prevN − 1
    // 中间那一段保持上一个决定 → 不抖。带内允许"最坏格"的局地 CFL 用到
    // cflLimit·(1+hyst) = 0.7×1.08 = 0.756（本格式的理论稳定界是 1.0，仍留 24% 余量），
    // 一旦超出带子立刻多子步；NaN 回退（dt 减半 + maxSubsteps+2）逻辑完全不变。
    // opt.nsubHyst = 0 时退回纯 ceil(dt/safe)（旧行为，回归对照用）。
    var safe = this._safeDt();
    var sf = Math.max(safe, 1e-3);
    var need = Math.ceil(this.dt / sf);            // 纯稳定性所需的最小整数子步
    if (!isFinite(need) || need < 1) need = 1;
    if (need > this.maxSubsteps) need = this.maxSubsteps;
    var hyst = this.nsubHyst, prevN = this.nsubPrev || 1;
    var nsub = prevN;
    if (need > prevN) {
      // 需要更多子步：只有超出滞回带才升（否则留在原档），升就直接升到 need
      nsub = (this.dt / prevN > sf * (1 + hyst)) ? need : prevN;
    } else {
      // 持平或可降档：一次只降一档，且要求名义判据被满足
      var cand = prevN - 1;
      if (cand < 1) cand = 1;
      if (cand < need) cand = need;
      if (this.dt / cand <= sf) nsub = cand;
    }
    if (nsub < 1) nsub = 1;
    if (nsub > this.maxSubsteps) nsub = this.maxSubsteps;
    if (nsub !== prevN) this.nsubFlips++;          // 诊断：累计跳档次数
    this.nsubPrev = nsub;
    this.substepsLast = nsub;
    var h = this.dt / nsub;
    this._nanSeen = false;
    for (var s = 0; s < nsub; s++) this._stepOnce(h);

    // ---- NaN / Inf 检测：有就回退并冻结 ----
    var bad = 0, firstBad = -1, i;
    for (i = 0; i < this.n; i++) if (!isFinite(this.eta[i])) { bad++; if (firstBad < 0) firstBad = i; }
    var uBad = 0, vBad = 0;
    for (i = 0; i < this.u.length; i++) if (!isFinite(this.u[i])) uBad++;
    for (i = 0; i < this.v.length; i++) if (!isFinite(this.v[i])) vBad++;
    if (bad || uBad || vBad) {
      this.eta.set(bE); this.u.set(bU); this.v.set(bV);   // 回退到上一步
      this.dryFlag.set(bD); this.runoffInjected = bInj;    // 干湿状态/径流注入同步回退
      this.headInjected = bHead;                           // 上游边界注入量同步回退
      this.headIn = bHIn; this.headOut = bHOut;
      this.rewetInjected = bRewet; this.rewetCount = bRewetN; this.dryN = bDryN;
      this.t -= this.dt;                                  // 时间也退回去
      this.dt = this.dt * 0.5;                            // 下一步用半步，多半能过去
      this.maxSubsteps = Math.min(16, this.maxSubsteps + 2);
      // 诊断：记下哪里出了非有限值（供 status/调试用，不参与计算）
      this.nanInfo = { step: this.steps, t: this.t, etaBad: bad, uBad: uBad, vBad: vBad,
                       firstEta: firstBad >= 0 ? { i: firstBad % this.nx, j: Math.floor(firstBad / this.nx),
                                                   v: this.eta[firstBad], depth: this.depth[firstBad] } : null,
                       lastRewetN: this.lastRewetN };
      this.nanCount++; this.nanTotal++;
      if (this.nanCount >= 3) {
        this.frozen = true;
        this.frozenReason = '连续 ' + this.nanCount + ' 次出现非有限值（η:' + bad +
          ' u:' + uBad + ' v:' + vBad + '），已冻结并回退到最后一张正常的场。' +
          '常见原因：风场或边界数据异常、dt 过大、局部水深过浅。';
      }
      return -1;
    }

    this.steps++;
    this.nanCount = 0;                                  // 连续计数：中间正常就清零
    // ---- 时间轴快照 + 全场调和分析（同潮图用）----
    if (this.snap) this.snap.maybeRecord(this);
    if (this.spatial && this.steps % this.spatialEvery === 0) {
      this.spatial.add(this.t, this.eta, this.wet);
    }
    // ---- 诊断（每 10 步统计一次，避免拖慢主循环）----
    var n = this.n, eta = this.eta, u = this.u, v = this.v, i;
    if (this.steps % 10 === 0) {
      var mx = 0, mu = 0;
      for (i = 0; i < n; i++) { var ae = Math.abs(eta[i]); if (ae > mx) mx = ae; }
      for (i = 0; i < u.length; i++) { var au = Math.abs(u[i]); if (au > mu) mu = au; }
      for (i = 0; i < v.length; i++) { var av = Math.abs(v[i]); if (av > mu) mu = av; }
      this.maxAbsEta = mx; this.maxAbsU = mu;
    }
    // ---- 站点采样 ----
    if (this.sampleEvery > 1 && (this.steps % this.sampleEvery) !== 0) return;
    this.recordSample();
  };

  TideModel.prototype._stepOnce = function (dt) {
    var nx = this.nx, ny = this.ny, n = this.n, g = this.g;
    var r = this.rLinear, hmin = this.hmin;
    var dxC = this.dxCell, dyC = this.dyCell, gx = this.gxCell, gy = this.gyCell;
    var eta = this.eta, u = this.u, v = this.v, H = this.H, Hu = this.Hu, Hv = this.Hv;
    var depth = this.depth, wet = this.wet, isBnd = this.isBnd;
    var K = this.K, om = this.consOmega, cw = this.cosw, sw = this.sinw;
    var w1 = nx + 1;

    this.t += dt;
    var t = this.epoch + this.t;

    // ---- 0. 分潮系数斜坡 + 本步所有分潮的 cos/sin ----
    if (this.rampFrac < 1) {
      this.rampFrac = Math.min(1, this.rampFrac + dt / this.editRampDur);
      var f = this.rampFrac, fa = this.fromAc, fb = this.fromBs;
      for (var q = 0; q < this.appAc.length; q++) {
        this.appAc[q] = fa[q] + f * (this.tarAc[q] - fa[q]);
        this.appBs[q] = fb[q] + f * (this.tarBs[q] - fb[q]);
      }
    }
    for (var k = 0; k < K; k++) { var w = om[k] * t; cw[k] = Math.cos(w); sw[k] = Math.sin(w); }
    var rf = this.rampFactor(this.t);
    var appAc = this.appAc, appBs = this.appBs;

    // ---- 1. 开边界：η = η_b(t)（Dirichlet）；tideOn=false 时边界置 0（仅风场增水）----
    // boundarySurgeMode='ib' 时再叠加 η_surge（逆压），默认 'none' → 与改动前逐位一致
    var bSurge = this.tideOn ? this._boundarySurgeAt(this.epoch + this.t) : null;
    if (this.tideOn) {
      for (var b = 0; b < this.nBnd; b++) {
        var o = b * K, e = 0;
        for (k = 0; k < K; k++) e += appAc[o + k] * cw[k] + appBs[o + k] * sw[k];
        eta[this.bndIdx[b]] = e * rf + (bSurge ? bSurge[b] * rf : 0);
      }
    } else {
      for (var b2 = 0; b2 < this.nBnd; b2++) eta[this.bndIdx[b2]] = 0;
    }

    // ---- 2. 总水深 + 干湿状态 + 面总水深 ----
    // act[i] = 1 表示该格本步"参与界面通量"：
    //   · 干湿开（this.wetDryOn）：静态湿格 且 不在干出状态。
    //     滞回：h = depth+η 掉到 hDry 以下 → 判干；回到 hWet 以上 → 恢复湿。
    //     干格的四周界面 H 一律为 0 → 通量 0 → 动量循环里 u/v 被置 0（干格不参与动量推进），
    //     连续方程照常跑（通量为 0，所以干格 η 自然不再变，不做任何"冻结"特判）。
    //   · 干湿关：退回原判据 wet && H>hmin（与旧版逐位一致，回归 T1 用）。
    // 干湿判断就塞在这个**本来就要跑的格点循环**里 —— 不新增任何全网格遍历。
    var i, j, c, a, bb;
    var wdOn = this.wetDryOn, dry = this.dryFlag, act = this.act;
    var hDry = this.hDry, hWet = this.hWet, nDry = 0, minH = Infinity;
    for (i = 0; i < n; i++) {
      if (wet[i]) {
        var hh = depth[i] + eta[i];
        if (wdOn) {
          if (dry[i]) {
            if (hh > hWet) {                        // 干 → 湿：恢复，并把相邻面流速清零
              dry[i] = 0; this.dryFlips++;
              var fi = i % nx, fj = (i - fi) / nx, fu = fj * w1, fv = fj * nx;
              u[fu + fi] = 0; u[fu + fi + 1] = 0;
              v[fv + fi] = 0; v[fv + nx + fi] = 0;
            }
          } else if (hh < hDry) {                   // 湿 → 干：登记进干格表
            dry[i] = 1; this.dryFlips++;
            if (this.dryN < n) this.dryList[this.dryN++] = i;
          }
          if (dry[i]) { act[i] = 0; nDry++; }
          else { act[i] = 1; if (hh < minH) minH = hh; }
        } else {
          act[i] = hh > hmin ? 1 : 0;
          if (act[i] && hh < minH) minH = hh;
        }
        H[i] = hh > hmin ? hh : hmin;
      } else { H[i] = 0; act[i] = 0; }
    }
    // ---- 2a. 复湿（flooding）：用邻格水位判，只遍历干格表（O(#dry)）----
    // 干格四周界面被切断 → 自己的 η 冻结 → 只能靠邻格水位漫过来才恢复。
    // 判据：存在活动湿邻格 且 depth[i] + η_邻 > h_wet；满足就给一层薄水膜（h = hWet + 膜厚），
    // 之后由正常界面通量把它填满（u=v 此时本来就是 0，等于同时满足"恢复时 u=v=0"）。
    if (wdOn && this.rewetOn && this.dryN) {
      var dl = this.dryList, dn = this.dryN, wq = 0, rewet = 0, rewetV = 0;
      var filmH = hWet + this.rewetFilm;
      for (var dq = 0; dq < dn; dq++) {
        var dc = dl[dq];
        if (!dry[dc]) continue;                      // 已在别处恢复 → 丢弃
        var di2 = dc % nx, dj2 = (dc - di2) / nx, nbMax = -Infinity;
        if (di2 > 0     && act[dc - 1])  nbMax = eta[dc - 1];
        if (di2 < nx - 1 && act[dc + 1]  && eta[dc + 1]  > nbMax) nbMax = eta[dc + 1];
        if (dj2 > 0      && act[dc - nx]) nbMax = eta[dc - nx] > nbMax ? eta[dc - nx] : nbMax;
        if (dj2 < ny - 1 && act[dc + nx] && eta[dc + nx] > nbMax) nbMax = eta[dc + nx];
        if (nbMax > -Infinity && depth[dc] + nbMax > hWet) {
          var oldE = eta[dc];
          eta[dc] = filmH - depth[dc];
          if (rewet < 16) this._rewetBuf[rewet] = dc;
          rewetV += (eta[dc] - oldE) * this.dxCell[di2] * this.dyCell[dj2];
          dry[dc] = 0; act[dc] = 1; rewet++;
          var hh3 = filmH;
          H[dc] = hh3 > hmin ? hh3 : hmin;
          if (hh3 < minH) minH = hh3;
          var fi2 = di2, fj2 = dj2, fu2 = fj2 * w1, fv2 = fj2 * nx;
          u[fu2 + fi2] = 0; u[fu2 + fi2 + 1] = 0;    // 恢复时相邻面 u=v=0
          v[fv2 + fi2] = 0; v[fv2 + nx + fi2] = 0;
          continue;                                  // 不再留在干格表里
        }
        dl[wq++] = dc;                               // 仍然干 → 保留
      }
      this.dryN = wq;
      this.lastRewetN = rewet;
      if (rewet) {
        nDry -= rewet; this.dryFlips += rewet; this.rewetCount += rewet;
        this.rewetInjected += rewetV;
      }
    }
    if (wdOn) { this.dryCount = nDry; this.dryFrac = this.nWetStatic ? nDry / this.nWetStatic : 0; }
    this.minH = isFinite(minH) ? minH : 0;

    // 面总水深：两侧都"活动"才有通量（干湿判断在这里顺手完成，先动量后连续的顺序不变）
    for (j = 0; j < ny; j++) {
      Hu[j * w1] = 0; Hu[j * w1 + nx] = 0;
      for (i = 1; i < nx; i++) {
        a = j * nx + i - 1; bb = a + 1;
        Hu[j * w1 + i] = (act[a] && act[bb]) ? 0.5 * (H[a] + H[bb]) : 0;
      }
    }
    for (i = 0; i < nx; i++) { Hv[i] = 0; Hv[ny * nx + i] = 0; }
    for (j = 1; j < ny; j++) {
      for (i = 0; i < nx; i++) {
        a = (j - 1) * nx + i; bb = a + nx;
        Hv[j * nx + i] = (act[a] && act[bb]) ? 0.5 * (H[a] + H[bb]) : 0;
      }
    }

    // ---- 2b. 本步的 10 m 风（spiderweb 风场 → 模型格 (u10,v10)）----
    var windOn = this.windOn && this.windField && !this.windBroken;
    var wU = null, wV = null;
    if (windOn) {
      var wf = this.windField.at(this.grid || null, t);
      if (wf && wf.uniform) {
        // 时段外：首/末层 **乘衰减因子**（以前是"取末层常值"→ 27 日的风应力跟 26 日末刻一样）
        var dec = (wf.decay === undefined || !isFinite(wf.decay)) ? 0 : wf.decay;
        this.windOut = wf.out || null; this.windOutHours = wf.outHours || 0; this.windDecay = dec;
        if (dec <= 0) {
          windOn = false;                            // 衰减到 0 → 严格无风，风应力项整体跳过
        } else if (dec >= 1) {
          wU = wf.u; wV = wf.v;                      // 恰好卡在端点：不额外拷贝
        } else {
          if (!this._wu || this._wu.length !== n) { this._wu = new Float64Array(n); this._wv = new Float64Array(n); }
          wU = this._wu; wV = this._wv;
          for (i = 0; i < n; i++) {
            wU[i] = dec * wf.u[i];
            wV[i] = dec * wf.v[i];
          }
        }
      } else if (wf) {                               // 时段内：相邻两层线性插值
        if (!this._wu || this._wu.length !== n) { this._wu = new Float64Array(n); this._wv = new Float64Array(n); }
        wU = this._wu; wV = this._wv;
        var fr = wf.frac;
        if (!isFinite(fr)) fr = 0;
        for (i = 0; i < n; i++) {
          var uu0 = wf.u0[i], uu1 = wf.u1[i], vv0 = wf.v0[i], vv1 = wf.v1[i];
          var a1 = uu0 + fr * (uu1 - uu0), a2 = vv0 + fr * (vv1 - vv0);
          wU[i] = isFinite(a1) ? a1 : 0;
          wV[i] = isFinite(a2) ? a2 : 0;
        }
        this.windOut = null; this.windOutHours = 0; this.windDecay = 1;
      } else { windOn = false; }
    } else if (this.windOn && this.windField) {
      this.windOut = null; this.windOutHours = 0; this.windDecay = 1;
    }
    this.windStressOn = !!windOn;                 // 本步风应力是否真的进动量方程（诊断/状态栏用）
    var rhoA = this.rhoAir, rhoW = this.rhoWater, cdFixed = this.cdFixed, cdWu = this.cdMode === 'wu';
    var cdSat = this.cdMode === 'sat', cdSatV = this.cdSatV;
    // 风应力里 H 的下限：H ≤ 0 / 极小时不能除零（.spw 眼位、干出格都可能碰到）
    var H_WIND_MIN = 1e-3;

    // ---- 3. 动量方程 ----
    var cor = this.hasCoriolis, fCor = this.fCor, kdC = this.kdCell;
    var manning = kdC !== null;
    var advOn = this.advection, nu = this.viscosity;
    var vcl = this.vmaxClamp;

    // 3a. u（东西向面）
    for (j = 0; j < ny; j++) {
      var rowU = j * w1, rowE = j * nx, fj = fCor[j];
      var dyp = (j < ny - 1) ? 0.5 * (dyC[j] + dyC[j + 1]) : dyC[j];
      var dyn = (j > 0) ? 0.5 * (dyC[j] + dyC[j - 1]) : dyC[j];
      for (i = 1; i < nx; i++) {
        var p = rowU + i, hf = Hu[p];
        if (hf <= 0) { u[p] = 0; continue; }
        a = rowE + i - 1; bb = a + 1;
        var cur = u[p];
        var vbar = 0;
        if (cor || advOn) vbar = 0.25 * (v[j * nx + i] + v[j * nx + i - 1] + v[(j + 1) * nx + i] + v[(j + 1) * nx + i - 1]);
        var acc = -g * (eta[bb] - eta[a]) / gx[i] - ((manning ? 0.5 * (kdC[a] + kdC[bb]) : r / hf)) * cur;
        if (cor) acc += fj * vbar;
        if (advOn) {
          // 一阶迎风：x 向用 u 自己，y 向用面平均 v
          var dudx, dudy;
          if (cur > 0) dudx = (cur - u[p - 1]) / dxC[i - 1];
          else dudx = (u[p + 1] - cur) / dxC[i];
          if (j === 0) dudy = (u[p + w1] - cur) / dyp;
          else if (j === ny - 1) dudy = (cur - u[p - w1]) / dyn;
          else if (vbar > 0) dudy = (cur - u[p - w1]) / dyn;
          else dudy = (u[p + w1] - cur) / dyp;
          acc -= cur * dudx + vbar * dudy;
        }
        if (nu > 0) {
          var dxh = 0.5 * (dxC[i - 1] + dxC[i]);
          var uE = (i + 1 <= nx) ? u[p + 1] : cur, uW = (i - 1 >= 0) ? u[p - 1] : cur;
          var uN = (j + 1 <= ny - 1) ? u[p + w1] : cur, uS = (j - 1 >= 0) ? u[p - w1] : cur;
          var dyh = 0.5 * (dyp + dyn);
          var lap = (uE - 2 * cur + uW) / (dxh * dxh) + (uN - 2 * cur + uS) / (dyh * dyh);
          acc += nu * lap;
        }
        if (windOn) {
          var wux = 0.5 * (wU[a] + wU[bb]), wuy = 0.5 * (wV[a] + wV[bb]);
          var spd = Math.sqrt(wux * wux + wuy * wuy);
          if (isFinite(spd) && spd > 1e-6) {
            var cd = cdWu ? (0.8 + 0.065 * Math.min(spd, 60)) * 1e-3
              : (cdSat ? (0.8 + 0.065 * Math.min(spd, cdSatV)) * 1e-3 : cdFixed);
            var hW = hf > H_WIND_MIN ? hf : H_WIND_MIN;       // ★ H 下限保护
            acc += (rhoA * cd * spd * wux) / (rhoW * hW);
          }
        }
        var un = cur + dt * acc;
        if (un > vcl) un = vcl; else if (un < -vcl) un = -vcl;
        u[p] = un;
      }
    }

    // 3b. v（南北向面）
    for (j = 1; j < ny; j++) {
      var rowV = j * nx, gyj = gy[j], fjv = cor ? 0.5 * (fCor[j - 1] + fCor[j]) : 0;
      for (i = 0; i < nx; i++) {
        var pv = rowV + i, hfv = Hv[pv];
        if (hfv <= 0) { v[pv] = 0; continue; }
        a = (j - 1) * nx + i; bb = a + nx;
        var curv = v[pv];
        var ubar = 0;
        if (cor || advOn) ubar = 0.5 * (u[j * w1 + i] + u[j * w1 + i + 1]);
        var accv = -g * (eta[bb] - eta[a]) / gyj - ((manning ? 0.5 * (kdC[a] + kdC[bb]) : r / hfv)) * curv;
        if (cor) accv -= fjv * ubar;
        if (advOn) {
          var dvdy, dvdx;
          if (curv > 0) dvdy = (curv - v[pv - nx]) / dyC[j - 1];
          else dvdy = (v[pv + nx] - curv) / dyC[j];
          var dxw = (i > 0) ? 0.5 * (dxC[i - 1] + dxC[i]) : dxC[i];
          var dxe = (i < nx - 1) ? 0.5 * (dxC[i] + dxC[i + 1]) : dxC[i];
          if (i === 0) dvdx = (v[pv + 1] - curv) / dxe;
          else if (i === nx - 1) dvdx = (curv - v[pv - 1]) / dxw;
          else if (ubar > 0) dvdx = (curv - v[pv - 1]) / dxw;
          else dvdx = (v[pv + 1] - curv) / dxe;
          accv -= ubar * dvdx + curv * dvdy;
        }
        if (nu > 0) {
          var dvx = (i > 0 && i < nx - 1) ? 0.5 * (dxC[i - 1] + dxC[i + 1]) : dxC[i];
          var vE = (i + 1 <= nx - 1) ? v[pv + 1] : curv, vW = (i - 1 >= 0) ? v[pv - 1] : curv;
          var vN = (j + 1 <= ny) ? v[pv + nx] : curv, vS = (j - 1 >= 0) ? v[pv - nx] : curv;
          var dyv = (j > 0 && j < ny - 1) ? 0.5 * (dyC[j - 1] + dyC[j]) : dyC[Math.min(j, ny - 1)];
          var lapv = (vE - 2 * curv + vW) / (dvx * dvx) + (vN - 2 * curv + vS) / (dyv * dyv);
          accv += nu * lapv;
        }
        if (windOn) {
          var wvx = 0.5 * (wU[a] + wU[bb]), wvy = 0.5 * (wV[a] + wV[bb]);
          var spdv = Math.sqrt(wvx * wvx + wvy * wvy);
          if (isFinite(spdv) && spdv > 1e-6) {
            var cdv = cdWu ? (0.8 + 0.065 * Math.min(spdv, 60)) * 1e-3
              : (cdSat ? (0.8 + 0.065 * Math.min(spdv, cdSatV)) * 1e-3 : cdFixed);
            var hWv = hfv > H_WIND_MIN ? hfv : H_WIND_MIN;    // ★ H 下限保护
            accv += (rhoA * cdv * spdv * wvy) / (rhoW * hWv);
          }
        }
        var vn = curv + dt * accv;
        if (vn > vcl) vn = vcl; else if (vn < -vcl) vn = -vcl;
        v[pv] = vn;
      }
    }

    // ---- 4. 连续方程 ----
    for (j = 0; j < ny; j++) {
      var rowE2 = j * nx, rowU2 = j * w1, rowV2 = j * nx, rowVN = (j + 1) * nx;
      var dyj = dyC[j];
      for (i = 0; i < nx; i++) {
        c = rowE2 + i;
        if (!wet[c] || isBnd[c]) continue;
        var div = (Hu[rowU2 + i + 1] * u[rowU2 + i + 1] - Hu[rowU2 + i] * u[rowU2 + i]) / dxC[i]
                + (Hv[rowVN + i] * v[rowVN + i] - Hv[rowV2 + i] * v[rowV2 + i]) / dyj;
        eta[c] -= dt * div;
      }
    }

    // ---- 4b. 径流源项（虚拟补偿）：η += Q_i·dt/A_cell，只在湿格注入 ----
    // 源点格干出时跳过（不注入、不计入注入量），等它恢复湿了下一子步自然又补上。
    // 6 个源点 = O(1) 循环，且只读 runoffQ 一个标量 → 界面改总流量下一子步就生效。
    var rIdx = this.runoffIdx;
    if (rIdx && this.runoffQ !== 0) {
      var rQ = this.runoffQ, rCoef = this.runoffCoef, rW = this.runoffW;
      for (var rk = 0; rk < rIdx.length; rk++) {
        c = rIdx[rk];
        if (!wet[c] || dry[c] || isBnd[c]) { this.runoffSkipped++; continue; }
        // ★ 还得有"水路"：四个邻格至少有一个是活动湿格。否则就是往一个被干格围死的
        //   小水塘里硬灌（强离岸风时 横门/蕉门 一带会出现），η 会一路抬到水位限幅 40 m。
        //   干格不注入 + 无水路不注入 = 径流只在"连通的水体"里放水。
        var ri2 = c % nx, rj2 = (c - ri2) / nx;
        if (!((ri2 > 0 && act[c - 1]) || (ri2 < nx - 1 && act[c + 1]) ||
              (rj2 > 0 && act[c - nx]) || (rj2 < ny - 1 && act[c + nx]))) {
          this.runoffSkipped++;
          continue;
        }
        eta[c] += rQ * rCoef[rk] * dt;               // Δη = Q_i·dt / A_cell
        this.runoffInjected += rQ * rW[rk] * dt;     // 质量守恒对账用
      }
    }

    // ---- 5. 海绵层 ----
    var sp = this.spIdx, spSrc = this.spSrc, spCoef = this.spCoef, spTau = this.spongeTau;
    if (this.tideOn) {
      for (var m = 0; m < sp.length; m++) {
        c = sp[m];
        var so = spSrc[m] * K, eb = 0;
        for (k = 0; k < K; k++) eb += appAc[so + k] * cw[k] + appBs[so + k] * sw[k];
        // 海绵层目标与边界同步加 η_surge（否则边界与 nudging 目标打架）
        if (bSurge) eb += bSurge[spSrc[m]];
        eta[c] += dt / spTau * spCoef[m] * (eb * rf - eta[c]);
      }
    }

    // ---- 5b. 北界上游头：松弛到河段水位（水库型上游边界）----
    // 干格也照补（上游补水就是要让干了的上游头重新有水）；体积记入 headInjected。
    var hIdx = this.headIdx;
    if (hIdx) {
      var kf = dt / this.headTau;
      if (kf > 0.5) kf = 0.5;              // 单步最多改一半，任何 dt/τ 组合都不会来回振荡
      var hA = this.headArea, hE = this.headEta;
      for (var hk = 0; hk < hIdx.length; hk++) {
        c = hIdx[hk];
        var dH = (hE - eta[c]) * kf;
        if (dH === 0) continue;
        eta[c] += dH;
        var dV = dH * hA[hk];
        this.headInjected += dV;
        if (dV > 0) this.headIn += dV; else this.headOut -= dV;
      }
    }

    // ---- 6. 数值保护：只对"有限值"做水位限幅 ----
    // 注意：这里**不**把 NaN 就地清零 —— 清零会把问题掩盖掉，step() 就检测不到、也没法回退。
    // 发现非有限值时只打个标记，由 step() 统一回退到上一步并决定是否冻结。
    var ecl = this.etaClamp;
    for (i = 0; i < n; i++) {
      var ev = eta[i];
      if (!isFinite(ev)) { this._nanSeen = true; continue; }
      if (ev > ecl) eta[i] = ecl;
      else if (ev < -ecl) eta[i] = -ecl;
    }
    for (i = 0; i < u.length; i++) if (!isFinite(u[i])) this._nanSeen = true;
    for (i = 0; i < v.length; i++) if (!isFinite(v[i])) this._nanSeen = true;
  };

  /** 站点水位记录（滚动时间窗 + 调和分析共用） */
  TideModel.prototype.recordSample = function () {
    var t = this.t;
    for (var s = 0; s < this.stations.length; s++) {
      var st = this.stations[s];
      st.times.push(t);
      st.values.push(this.eta[st.idx]);
      // 环形裁剪：超过上限时丢掉最旧的 1/6，避免数组无限增长
      if (st.times.length > 30000) {
        st.times.splice(0, 5000); st.values.splice(0, 5000);
      }
    }
  };

  TideModel.prototype.attachStations = function (list) {
    this.stations = list.map(function (s) {
      return { id: s.id, name: s.name, idx: s.idx, times: [], values: [] };
    });
  };

  /** 积分 n 步 */
  TideModel.prototype.advance = function (n) {
    for (var k = 0; k < n; k++) {
      if (this.frozen) break;
      this.step();
    }
  };

  /** 快速积分若干小时（用于"快进"以积累足够记录做分潮分析），不渲染 */
  TideModel.prototype.runFast = function (hours) {
    var n = Math.round(hours * 3600 / this.dt);
    for (var k = 0; k < n; k++) { if (this.frozen) break; this.step(); }
    return n;
  };

  /** 域内总水量（用于质量守恒检查） */
  TideModel.prototype.totalVolume = function () {
    var nx = this.nx, ny = this.ny, dxC = this.dxCell, dyC = this.dyCell, s = 0;
    for (var j = 0; j < ny; j++) {
      var dyj = dyC[j], row = j * nx;
      for (var i = 0; i < nx; i++) {
        var c = row + i;
        if (this.wet[c]) s += (this.depth[c] + this.eta[c]) * dxC[i] * dyj;
      }
    }
    return s;
  };

  // ===========================================================================
  //  径流源点（珠江口多源，虚拟补偿）
  // ===========================================================================
  /**
   * 配置径流源点。总流量由 this.runoffQ 控制（m³/s，界面实时改，下一子步就生效）：
   *     Q_i = w_i · Q_total ,   η(源点格) += Q_i · dt / A_cell
   * 各源点按权重 w 分摊总流量（权重自动归一到和 = 1）。
   *
   * 定位优先级：idx → (i,j) → (lon,lat)（用 grid.locate 吸附，±snapRadius 格内找
   * "静态湿格 + 非开边界/非海绵层 + 水深 ≥ minDepth"的最近格 —— 落在开边界上的源点
   * 会被 Dirichlet 覆盖、落在海绵层里会被 nudging 吃掉，所以必须避开）。
   *
   * @param {Object|Array} cfg {sources:[{name, lon, lat, w}]}
   * @returns {{ok:boolean, sources:Array, missed:Array<string>}}
   */
  TideModel.prototype.setRunoff = function (cfg) {
    var nx = this.nx, ny = this.ny;
    var list = (cfg && cfg.sources) ? cfg.sources : (Array.isArray(cfg) ? cfg : []);
    var snap = (cfg && cfg.snapRadius !== undefined) ? +cfg.snapRadius : 3;
    var minDepth = (cfg && cfg.minDepth !== undefined) ? +cfg.minDepth : 2.0;
    // 开边界 + 海绵层上的格点不能用（会被 Dirichlet / nudging 抹掉）
    var blocked = new Uint8Array(this.n);
    var q;
    for (q = 0; q < this.bndIdx.length; q++) blocked[this.bndIdx[q]] = 1;
    for (q = 0; q < this.spIdx.length; q++) blocked[this.spIdx[q]] = 1;
    var idx = [], w = [], names = [], out = [], missed = [], wsum = 0;
    for (var k = 0; k < list.length; k++) {
      var src = list[k] || {};
      var nm = src.name || ('源' + (k + 1));
      var i0 = null, j0 = null;
      if (typeof src.idx === 'number') { i0 = src.idx % nx; j0 = Math.floor(src.idx / nx); }
      else if (typeof src.i === 'number' && typeof src.j === 'number') { i0 = src.i; j0 = src.j; }
      else if (src.lon !== undefined && src.lat !== undefined && this.grid && this.grid.locate) {
        var loc = this.grid.locate(+src.lon, +src.lat); i0 = loc.i; j0 = loc.j;
      }
      if (i0 === null || j0 === null) { missed.push(nm + '：缺经纬度/索引'); continue; }
      var best = -1, bestD = Infinity;
      for (var jj = Math.max(0, j0 - snap); jj <= Math.min(ny - 1, j0 + snap); jj++) {
        for (var ii = Math.max(0, i0 - snap); ii <= Math.min(nx - 1, i0 + snap); ii++) {
          var cc = jj * nx + ii;
          if (!this.wet[cc] || blocked[cc] || this.depth[cc] < minDepth) continue;
          var d2 = (ii - i0) * (ii - i0) + (jj - j0) * (jj - j0);
          if (d2 < bestD) { bestD = d2; best = cc; }
        }
      }
      if (best < 0) { missed.push(nm + '：±' + snap + ' 格内找不到可用湿格（水深≥' + minDepth + ' m）'); continue; }
      var bi = best % nx, bj = (best - bi) / nx;
      var wi = (src.w !== undefined) ? +src.w : 1;
      if (!(wi > 0)) wi = 0;
      idx.push(best); w.push(wi); names.push(nm); wsum += wi;
      out.push({
        name: nm, idx: best, i: bi, j: bj,
        lon: (this.grid && this.grid.cellX) ? this.grid.cellX(bi) : null,
        lat: (this.grid && this.grid.cellY) ? this.grid.cellY(bj) : null,
        depth: +this.depth[best].toFixed(2), weight: wi,
        area: this.dxCell[bi] * this.dyCell[bj],
        snapCells: Math.sqrt(bestD)
      });
    }
    if (!idx.length) {
      this.runoffIdx = null; this.runoffW = null; this.runoffCoef = null; this.runoffNames = null;
      return { ok: false, sources: [], missed: missed };
    }
    var W = new Float64Array(idx.length), C = new Float64Array(idx.length);
    for (q = 0; q < idx.length; q++) {
      W[q] = wsum > 0 ? w[q] / wsum : 1 / idx.length;
      var ci = idx[q] % nx, cj = (idx[q] - ci) / nx;
      C[q] = W[q] / (this.dxCell[ci] * this.dyCell[cj]);     // Δη/dt = Q·C
      out[q].weight = W[q];
    }
    this.runoffIdx = Int32Array.from(idx);
    this.runoffW = W; this.runoffCoef = C; this.runoffNames = names;
    return { ok: true, sources: out, missed: missed };
  };

  /** 北界上游边界摘要（状态栏 / 测试用） */
  TideModel.prototype.northInfo = function () {
    return {
      mode: this.northBC, n: this.headN || 0,
      eta: this.headEta, tau: this.headTau,
      injected: this.headInjected, into: this.headIn, out: this.headOut,
      cells: this.headIdx ? Array.prototype.slice.call(this.headIdx) : []
    };
  };

  /** 当前径流配置摘要（状态栏 / tooltip 用）：总流量 + 各源点分摊流量与是否干出 */
  TideModel.prototype.runoffInfo = function () {
    var r = { Q: this.runoffQ, injected: this.runoffInjected, skipped: this.runoffSkipped, sources: [] };
    if (!this.runoffIdx) return r;
    for (var q = 0; q < this.runoffIdx.length; q++) {
      var c = this.runoffIdx[q], i = c % this.nx, j = (c - i) / this.nx;
      r.sources.push({
        name: this.runoffNames[q], idx: c, i: i, j: j,
        lon: (this.grid && this.grid.cellX) ? this.grid.cellX(i) : null,
        lat: (this.grid && this.grid.cellY) ? this.grid.cellY(j) : null,
        weight: this.runoffW[q], Q: this.runoffQ * this.runoffW[q],
        depth: this.depth[c], dry: !!this.dryFlag[c]
      });
    }
    return r;
  };

  // ===========================================================================
  //  站点序列调和分析（最小二乘拟合 M2/S2/K1/O1 + 常数项）
  // ===========================================================================
  /**
   * η(t) = η0 + Σ [ a_i·cos(ω_i t) + b_i·sin(ω_i t) ]
   *   → A_i = sqrt(a²+b²),  φ_i = atan2(b, a)
   * 线性系统对 4 个分潮是线性的（底摩擦已线性化），因此相关系数下拟合是精确的；
   * 记录长度不足时 K1/O1（以及 M2/S2）会互相混叠，用 Tikonov 正则化稳定求解，
   * 并给出"可分辨"标记（Rayleigh 准则）。
   * @param {Array<number>} times 采样时刻（秒）
   * @param {Array<number>} vals  对应水位（m）
   * @param {number} tStart       只用 t ≥ tStart 的样本（跳过 spin-up / 编辑前）
   * @param {Object} opt          {minSpanHours:24, stableHours:36, epoch:0}
   *        epoch = 模型 t=0 对应的绝对时刻（秒）。给了 epoch，基函数就用绝对时刻，
   *        拟合出的 φ 才是 Greenwich 迟角，能和输入的分潮 φ 直接比较。
   *
   * 注意：M2/S2/K1/O1 在短记录下高度共线，实测记录 < ~24 h 时拟合会发散
   *      （M2 能拟合出 10 m 这种离谱值），因此 < minSpanHours 直接判为不可用。
   */
  function harmonicFit(times, vals, tStart, opt) {
    opt = opt || {};
    var minSpanHours = opt.minSpanHours !== undefined ? opt.minSpanHours : 24;
    var stableHours = opt.stableHours !== undefined ? opt.stableHours : 36;
    var tEnd = opt.tEnd;
    var epoch = opt.epoch || 0;
    var names = CONSTITUENTS;
    var rows = [], ys = [], _t0 = NaN, _t1 = NaN;
    for (var q = 0; q < times.length; q++) {
      var t = times[q];
      if (t < tStart) continue;
      if (tEnd !== undefined && t > tEnd) continue;
      if (_t0 !== _t0) _t0 = t;
      _t1 = t;
      var th = (epoch + t) / 3600;                        // 绝对时刻（小时），数值更稳
      rows.push([
        1,
        Math.cos(OMEGA_DEG_PER_HOUR.M2 * DEG * th), Math.sin(OMEGA_DEG_PER_HOUR.M2 * DEG * th),
        Math.cos(OMEGA_DEG_PER_HOUR.S2 * DEG * th), Math.sin(OMEGA_DEG_PER_HOUR.S2 * DEG * th),
        Math.cos(OMEGA_DEG_PER_HOUR.K1 * DEG * th), Math.sin(OMEGA_DEG_PER_HOUR.K1 * DEG * th),
        Math.cos(OMEGA_DEG_PER_HOUR.O1 * DEG * th), Math.sin(OMEGA_DEG_PER_HOUR.O1 * DEG * th)
      ]);
      ys.push(vals[q]);
    }
    var m = ys.length, P = 9;
    var res = {
      n: m, t0: _t0 === _t0 ? _t0 : 0, t1: _t1 === _t1 ? _t1 : 0,
      mean: 0, consts: [], rms: 0, ok: false, spanHours: 0, stable: false, reason: '',
      separable: { M2: false, S2: false, K1: false, O1: false },
      needSemiHours: 360 / Math.abs(OMEGA_DEG_PER_HOUR.M2 - OMEGA_DEG_PER_HOUR.S2),
      needDiurHours: 360 / Math.abs(OMEGA_DEG_PER_HOUR.K1 - OMEGA_DEG_PER_HOUR.O1)
    };
    if (m < P + 4) {
      var totSpan = (_t0 === _t0 && _t1 === _t1) ? (_t1 - _t0) / 3600 : 0;
      res.spanHours = totSpan;
      res.reason = '可用记录仅 ' + totSpan.toFixed(1) + ' h（已跳过冷启动过渡期），' +
        '至少需要 ' + minSpanHours + ' h，请继续运行或点"快进"';
      return res;
    }
    var spanH = (_t1 - _t0) / 3600;
    if (spanH < minSpanHours) {
      res.spanHours = spanH;
      res.reason = '记录仅 ' + spanH.toFixed(1) + ' h，短于 ' + minSpanHours +
        ' h 时四个分潮在统计上无法分离（拟合会发散），请继续运行或点"快进"';
      return res;
    }

    // 正规方程 (MᵀM + λI)·x = Mᵀy
    var A = [], bvec = new Array(P).fill(0);
    for (var p = 0; p < P; p++) A.push(new Array(P).fill(0));
    for (var r = 0; r < m; r++) {
      var row = rows[r], y = ys[r];
      for (var p1 = 0; p1 < P; p1++) {
        bvec[p1] += row[p1] * y;
        for (var p2 = 0; p2 < P; p2++) A[p1][p2] += row[p1] * row[p2];
      }
    }
    var tr = 0;
    for (p = 0; p < P; p++) tr += A[p][p];
    var lam = 1e-9 * tr + 1e-12;
    for (p = 0; p < P; p++) A[p][p] += lam;
    var x = solveLinear(A, bvec);
    if (!x) return res;

    res.ok = true;
    res.mean = x[0];
    var span = (res.t1 - res.t0) / 3600;
    res.spanHours = span;
    for (var k = 0; k < 4; k++) {
      var aa = x[1 + 2 * k], bbb = x[2 + 2 * k];
      var Amp = Math.sqrt(aa * aa + bbb * bbb);
      var phi = Math.atan2(bbb, aa) / DEG; if (phi < 0) phi += 360;
      res.consts.push({ name: names[k], A: Amp, phi: phi, a: aa, b: bbb });
    }
    // 残差
    var ss = 0;
    for (r = 0; r < m; r++) {
      var fit = 0, rr = rows[r];
      for (p = 0; p < P; p++) fit += rr[p] * x[p];
      var d = fit - ys[r]; ss += d * d;
    }
    res.rms = Math.sqrt(ss / m);

    // Rayleigh 判据：要分辨两个分潮，记录长度需 ≥ 360/|Δω|
    res.separable.M2 = res.separable.S2 = span >= res.needSemiHours;   // ≈354 h
    res.separable.K1 = res.separable.O1 = span >= res.needDiurHours;   // ≈328 h
    res.stable = span >= stableHours;                                  // 单分潮振幅是否已收敛
    return res;
  }

  /** 高斯消元（带部分主元）求解 A·x = b */
  function solveLinear(A, b) {
    var n = b.length, M = A.map(function (r) { return r.slice(); }), y = b.slice();
    for (var i = 0; i < n; i++) {
      var piv = i;
      for (var j = i + 1; j < n; j++) if (Math.abs(M[j][i]) > Math.abs(M[piv][i])) piv = j;
      if (Math.abs(M[piv][i]) < 1e-18) return null;
      if (piv !== i) { var tmp = M[i]; M[i] = M[piv]; M[piv] = tmp; var ty = y[i]; y[i] = y[piv]; y[piv] = ty; }
      for (j = i + 1; j < n; j++) {
        var f = M[j][i] / M[i][i];
        if (f === 0) continue;
        for (var k = i; k < n; k++) M[j][k] -= f * M[i][k];
        y[j] -= f * y[i];
      }
    }
    var x = new Array(n).fill(0);
    for (i = n - 1; i >= 0; i--) {
      var s = y[i];
      for (j = i + 1; j < n; j++) s -= M[i][j] * x[j];
      x[i] = s / M[i][i];
    }
    return x;
  }


  // ===========================================================================
  //  时间轴快照（回溯用）
  // ===========================================================================
  /**
   * 环形缓冲。每 intervalSec 秒（默认 600 s 模拟时间）存一份完整状态 (η, u, v)，
   * 最多保留 cap 份（默认 600 → 覆盖 100 模拟小时）。
   * 拖动时间轴时直接从缓冲里取那一帧来画，不需要重算。
   */
  function SnapshotStore(model, capacity, intervalSec) {
    this.cap = capacity || 600;
    this.intervalSec = intervalSec || 600;
    this.nEta = model.n;
    this.nU = (model.nx + 1) * model.ny;
    this.nV = model.nx * (model.ny + 1);
    this.stride = this.nEta + this.nU + this.nV;
    this.buf = new Float32Array(this.cap * this.stride);
    this.times = new Float64Array(this.cap);
    this.count = 0;               // 已存快照数
    this.head = 0;                // 下一个写入槽位
    this.lastT = -Infinity;
  }

  SnapshotStore.prototype.maybeRecord = function (model) {
    if (model.t - this.lastT < this.intervalSec) return;
    this.record(model);
  };

  SnapshotStore.prototype.record = function (model) {
    var base = this.head * this.stride;
    this.buf.set(model.eta, base);
    this.buf.set(model.u, base + this.nEta);
    this.buf.set(model.v, base + this.nEta + this.nU);
    this.times[this.head] = model.t;
    this.head = (this.head + 1) % this.cap;
    if (this.count < this.cap) this.count++;
    this.lastT = model.t;
  };

  /** 第 k 个快照（0 = 最旧）在缓冲中的槽位 */
  SnapshotStore.prototype.slotOf = function (k) {
    var oldest = (this.head - this.count + this.cap) % this.cap;
    return (oldest + k) % this.cap;
  };
  SnapshotStore.prototype.timeAt = function (k) { return this.times[this.slotOf(k)]; };
  SnapshotStore.prototype.etaAt = function (k) {
    var b = this.slotOf(k) * this.stride;
    return this.buf.subarray(b, b + this.nEta);
  };
  SnapshotStore.prototype.latestTime = function () {
    return this.count ? this.times[this.slotOf(this.count - 1)] : 0;
  };
  /** 把模型状态恢复到第 k 个快照，并丢弃它之后的快照（"从此处继续算"） */
  SnapshotStore.prototype.restore = function (model, k) {
    if (k < 0 || k >= this.count) return false;
    var s = this.slotOf(k), b = s * this.stride;
    model.eta.set(this.buf.subarray(b, b + this.nEta));
    model.u.set(this.buf.subarray(b + this.nEta, b + this.nEta + this.nU));
    model.v.set(this.buf.subarray(b + this.nEta + this.nU, b + this.stride));
    model.t = this.times[s];
    this.count = k + 1;
    this.head = (s + 1) % this.cap;
    this.lastT = model.t;
    return true;
  };
  SnapshotStore.prototype.clear = function () {
    this.count = 0; this.head = 0; this.lastT = -Infinity;
  };

  // ===========================================================================
  //  全场调和分析（同潮图用）
  // ===========================================================================
  var HM_P = 9;                              // 1(常数) + 4 分潮 × (cos, sin)
  var HM_NTRI = HM_P * (HM_P + 1) / 2;       // 45
  var HM_IDX = (function () {                // 对称矩阵压缩到上三角
    var t = new Int32Array(HM_P * HM_P), k = 0, p, q;
    for (p = 0; p < HM_P; p++) for (q = p; q < HM_P; q++) { t[p * HM_P + q] = k; t[q * HM_P + p] = k; k++; }
    return t;
  })();

  /**
   * 增量最小二乘：对每个湿格点维护正规方程的程量 AᵀA（9×9 对称，压缩存 45 个）
   * 和 Aᵀy（9 个）。每来一个采样时刻就把一行基函数累加进去。
   * 内存只有 n×54×8 ≈ 420 KB，不需要保存整条时间序列。
   *
   *   基函数： [1, cos ω_M2 t, sin ω_M2 t, ..., cos ω_O1 t, sin ω_O1 t]
   *   → A_i = √(a_i²+b_i²)，φ_i = atan2(b_i, a_i)
   */
  function SpatialHarmonics(nx, ny) {
    this.nx = nx; this.ny = ny; this.n = nx * ny;
    this.atA = new Float64Array(this.n * HM_NTRI);
    this.aty = new Float64Array(this.n * HM_P);
    this.count = 0;
    this.tMin = Infinity; this.tMax = -Infinity;
    this.startT = -Infinity;              // 早于这个时刻的样本丢弃（跳过冷启动/瞬变）
    this.epoch = 0;                       // 模型 t=0 的绝对时刻（秒），决定 φ 的基准
    this._row = new Float64Array(HM_P);
    this._outer = new Float64Array(HM_NTRI);
  }

  SpatialHarmonics.prototype.reset = function (startT) {
    this.atA.fill(0); this.aty.fill(0);
    this.count = 0; this.tMin = Infinity; this.tMax = -Infinity;
    if (startT !== undefined) this.startT = startT;
  };

  SpatialHarmonics.prototype.add = function (tSec, eta, wet) {
    if (tSec < this.startT) return;          // 冷启动/改分潮后的瞬变段不计入统计
    var th = (this.epoch + tSec) / 3600, D = DEG, w = OMEGA_DEG_PER_HOUR;
    var r = this._row, out = this._outer, p, q, k;
    r[0] = 1;
    r[1] = Math.cos(w.M2 * D * th); r[2] = Math.sin(w.M2 * D * th);
    r[3] = Math.cos(w.S2 * D * th); r[4] = Math.sin(w.S2 * D * th);
    r[5] = Math.cos(w.K1 * D * th); r[6] = Math.sin(w.K1 * D * th);
    r[7] = Math.cos(w.O1 * D * th); r[8] = Math.sin(w.O1 * D * th);
    k = 0;
    for (p = 0; p < HM_P; p++) for (q = p; q < HM_P; q++) out[k++] = r[p] * r[q];

    var n = this.n, atA = this.atA, aty = this.aty;
    for (var i = 0; i < n; i++) {
      if (!wet[i]) continue;
      var y = eta[i], b1 = i * HM_NTRI, b2 = i * HM_P;
      for (k = 0; k < HM_NTRI; k++) atA[b1 + k] += out[k];
      for (p = 0; p < HM_P; p++) aty[b2 + p] += r[p] * y;
    }
    this.count++;
    if (tSec < this.tMin) this.tMin = tSec;
    if (tSec > this.tMax) this.tMax = tSec;
  };

  /** 就地高斯消元解 M·y = y（M 为 n×n 行优先，解写回 y） */
  function gaussSolve(M, y, n) {
    var i, j, k;
    for (i = 0; i < n; i++) {
      var piv = i, best = Math.abs(M[i * n + i]);
      for (j = i + 1; j < n; j++) {
        var v = Math.abs(M[j * n + i]);
        if (v > best) { best = v; piv = j; }
      }
      if (best < 1e-18) return false;
      if (piv !== i) {
        for (k = i; k < n; k++) { var t = M[i * n + k]; M[i * n + k] = M[piv * n + k]; M[piv * n + k] = t; }
        var ty = y[i]; y[i] = y[piv]; y[piv] = ty;
      }
      var d = M[i * n + i];
      for (j = i + 1; j < n; j++) {
        var f = M[j * n + i] / d;
        if (f === 0) continue;
        for (k = i; k < n; k++) M[j * n + k] -= f * M[i * n + k];
        y[j] -= f * y[i];
      }
    }
    for (i = n - 1; i >= 0; i--) {
      var s = y[i];
      for (j = i + 1; j < n; j++) s -= M[i * n + j] * y[j];
      y[i] = s / M[i * n + i];
    }
    return true;
  }

  /**
   * 解出每个格点的 M2/S2/K1/O1 振幅与迟角。
   * @returns {ok, count, spanHours, A:Float32Array(n*4), phi:Float32Array(n*4), mean:Float32Array(n)}
   */
  SpatialHarmonics.prototype.solve = function () {
    var n = this.n, P = HM_P;
    var res = {
      ok: false, count: this.count,
      spanHours: this.count ? (this.tMax - this.tMin) / 3600 : 0,
      reason: '',
      A: new Float32Array(n * 4), phi: new Float32Array(n * 4), mean: new Float32Array(n)
    };
    if (this.count < 12) { res.reason = '采样不足（' + this.count + ' 个，至少 12 个）'; return res; }
    // 短记录下四分潮在统计上无法分离，拟合会发散（实测 6 h → 振幅能到 140 m）
    if (res.spanHours < 24) {
      res.reason = '记录仅 ' + res.spanHours.toFixed(1) + ' h，短于 24 h 时全场调和分析会发散，请继续运行或"快进 1 天"';
      return res;
    }
    var M = new Float64Array(P * P), b = new Float64Array(P);
    var atA = this.atA, aty = this.aty, p, q, any = 0;
    for (var i = 0; i < n; i++) {
      var b1 = i * HM_NTRI, b2 = i * HM_P;
      if (atA[b1] === 0 && aty[b2] === 0) continue;       // 陆地：完全没累加过
      var tr = 0;
      for (p = 0; p < P; p++) {
        b[p] = aty[b2 + p];
        for (q = 0; q < P; q++) M[p * P + q] = atA[b1 + HM_IDX[p * P + q]];
        tr += M[p * P + p];
      }
      var lam = 1e-9 * tr + 1e-12;                       // 轻微正则化，抑制病态
      for (p = 0; p < P; p++) M[p * P + p] += lam;
      if (!gaussSolve(M, b, P)) continue;
      res.mean[i] = b[0];
      for (var c = 0; c < 4; c++) {
        var aa = b[1 + 2 * c], bb = b[2 + 2 * c];
        res.A[i * 4 + c] = Math.sqrt(aa * aa + bb * bb);
        var ph = Math.atan2(bb, aa) / DEG; if (ph < 0) ph += 360;
        res.phi[i * 4 + c] = ph;
      }
      any++;
    }
    res.ok = any > 0;
    return res;
  };

  // ===========================================================================
  var API = {
    DEG: DEG,
    CONSTITUENTS: CONSTITUENTS,
    ALL_CONSTITUENTS: ALL_CONSTITUENTS,
    registerConstituents: registerConstituents,
    OMEGA_DEG_PER_HOUR: OMEGA_DEG_PER_HOUR,
    OMEGA_RAD_PER_SEC: OMEGA_RAD_PER_SEC,
    tideElevation: tideElevation,
    constituentElevation: constituentElevation,
    TideModel: TideModel,
    WETDRY: WETDRY,
    NORTH: NORTH,
    WindField: WindField,
    harmonicFit: harmonicFit,
    SnapshotStore: SnapshotStore,
    SpatialHarmonics: SpatialHarmonics
  };
  global.TideSim = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
