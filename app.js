/* =============================================================================
 * app.js —— 页面控制器：数据装载、动画循环、交互（选站/编辑分潮/拆解四分潮）
 * ========================================================================== */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var CONST = ['M2', 'S2', 'K1', 'O1'];

  // 运行时错误收集：出问题直接显示在页面上，不静默失败
  window.__errs = [];
  function reportError(msg) {
    window.__errs.push(msg);
    var box = document.getElementById('err');
    if (box) { box.style.display = 'block'; box.textContent = 'JS 运行时错误：' + msg; }
  }
  window.addEventListener('error', function (e) {
    reportError((e && e.message ? e.message : 'error') + '  @' + (e.filename || '') + ':' + (e.lineno || 0));
  });
  window.addEventListener('unhandledrejection', function (e) {
    reportError('unhandledrejection: ' + (e.reason && e.reason.message ? e.reason.message : e.reason));
  });

  var App = {
    grid: null, model: null, renderer: null,
    stations: [],
    tideDefaultCells: null,          // 文件加载时的初始分潮值（"恢复默认"目标）
    tideSourceInfo: '',
    playing: true, stepsPerFrame: 2, mode: 'total',
    editMode: false, selectedBnd: -1, selectedStation: -1, tideDirty: false,
    replayIdx: -1,                   // -1 = 实时；>=0 = 正在回看第 replayIdx 个快照
    tab: 'station',                  // 'station' | 'cotidal'
    cotK: 0,                         // 同潮图显示的分潮序号
    tsHeight: 190, cotSize: null, cotTableKey: '',
    valData: null, valWinIdx: -1, valWin: null,   // 实测验证窗口
    basemap: 'sat',                  // 陆格底图：'sat' 卫星/占位纹理 | 'flat' 纯色陆地
    // ---- 风暴潮（v2）----
    forceMode: 'tide',               // 'tide' 纯天文潮 | 'tidewind' 天文潮+风暴增水 | 'wind' 仅风场增水
    windSpw: null,                   // 解析后的 spiderweb 风场（Delft3D 格式）
    windField: null,                 // TideSim.WindField
    windError: '',                   // 风场载入/校验失败的可读原因（空=正常）
    windPendingWarn: '',             // 想开风但没风场时的提示
    showWindArrows: false,           // 「显示风场箭头」开关（只影响绘制）
    windLabel: '',                   // 当前风场来源的可读标签
    windNotes: [],                   // tytrack 转换时的说明（缺列/单位判定等）
    _windNoteCache: '',              // 风场摘要上次渲染的文本（避免每帧动 DOM）
    _windLegendKey: '', _windLegendTxt: '',   // 风场图例：基准箭头画布 / 文字缓存
    // ---- 干湿格点 / 径流（v2 新增）----
    wetDryOn: true,                  // 轻量干湿格点（滞回）开关；关掉 = 老版判据（回归用）
    runoffCfg: null,                 // data/runoff_sources.json（源点表 + 权重，可编辑）
    runoffQ: 3000,                   // 总径流量 m³/s（滑块实时改，下一子步生效）
    runoffInfo: null,                // 上一次解析出的源点摘要（状态栏/tooltip 用）
    runoffNote: '',                  // 源点表载入异常时的提示
    surge: null,                     // 增水场缓存（Float32Array）
    _frozenShown: false,             // 冻结提示是否已经显示过
    windMeta: null,                  // data/wind/*_wind_meta.json（台风参数摘要）
    hkoTide: null,                   // data/hko_tide.json（香港天文台：逐时天文潮 + 最新实测/增水）
    hkoStations: [],                 // HKO 验潮站吸附到模式湿格后的"虚拟观测点"（追加在 App.stations 后面）
    valHko: null,                    // data/validation_hko.json（HKO 天文潮验证窗口）
    surgeVal: null,                  // data/surge_validation.json（风暴增水验证：观测增水参考序列）
    surgeResult: null,               // 上次增水验证的指标（RMSE / r / 峰值…）
    surgeBusy: false,                // 增水验证是否正在跑
    modelBase: null,                 // 基线模型（纯天文潮）：增水 = 主模型 − 基线
    surgeMax: 0, surgeIdx: -1,       // 当前时刻全场最大增水及其格点
    epoch: 0,                        // 模拟起始时刻（绝对时间，秒 since 1970）
    cotSol: null, cotSolKey: '',     // 同潮图：调和分析结果缓存
    cotAt: 0,                        // 同潮图上次重绘时刻（节流）
    ffBusy: false, ffCancel: false,  // 快进状态
    windowHours: 24,
    spinupEnd: 12.5 * 3600,          // 冷启动过渡期（一个 M2 周期）内不做分潮分析
    lastEditT: -Infinity,
    lastChartDraw: 0,
    modalOpen: false,
    decomp: { fit: null, progress: 0, start: 0, raf: 0, dur: 2400 }
  };

  // ---------------------------------------------------------------------------
  //  两个场景
  // ---------------------------------------------------------------------------
  /**
   * fine     —— 小域 0.01°（1.24°×2°），边界分潮是用 GESLA 香港/澳门标定过的
   *             （"反推边界"那一版），交互快，页面上动画流畅
   * expanded —— 扩大域（1140 km × 780 km，内区仍 0.01°、外海几何加粗到 0.10°），
   *             边界直接用 Delft D-Flow FM 模型自带的天文潮输入（32 个分潮，
   *             一点没标定），87 个 Delft 代表站当验证点
   */
  var SCENARIOS = {
    fine: {
      label: '小域 0.01° + 标定边界（交互快）',
      grid: 'grid_coarse.json', stations: 'stations.json',
      tide: 'boundary_tides_calibrated.json',
      tideFallback: 'boundary_tides.json',
      validation: 'validation.json', validationDelft: null,
      modelOpt: {},                                  // 线性底摩擦 r=2.5e-3、无科氏力（当年标定条件）
      wind: true
    },
    expanded: {
      label: '扩大域（内区 0.01°/外海 0.10°）+ Delft 天文潮边界（未标定）',
      grid: 'grid_expanded.json', stations: 'stations_expanded.json',
      tide: 'boundary_tides_delft_bc.json',
      validation: 'validation_delft.json', validationDelft: null,
      // Manning 线性化（n=0.025 与 Delft 生产算例 UnifFrictType=1 一致，U_ref=0.5 m/s）；
      // 域跨度 7° → 科氏力自动打开
      modelOpt: { manning: { n: 0.025, uref: 0.5 } },
      depthScale: 150,
      wind: true
    }
  };

  function init() {
    loadScenario('fine').catch(function (e) {
      $('err').style.display = 'block';
      $('err').textContent = '载入失败：' + (e && e.message ? e.message : e) +
        '\n（若以 file:// 打开，需要同目录存在 data/bundle.js）';
      $('loading').classList.add('hide');
      console.error(e);
    });
  }

  /**
   * 载入一个场景：网格 + 站点 + 边界分潮（+ 验证数据），并重建模型与渲染器。
   * 切换场景会重置积分、清空站点记录与同潮图缓存。
   */
  function loadScenario(name) {
    var sc = SCENARIOS[name] || SCENARIOS.fine;
    App.scenario = name;
    $('loading').classList.remove('hide');
    $('loading').textContent = '正在载入场景：' + sc.label + ' …';
    var pTide = DataLoader.store.load(sc.tide);
    if (sc.tideFallback) pTide = pTide.catch(function () { return DataLoader.store.load(sc.tideFallback); });
    var pVal = sc.validation ? DataLoader.store.load(sc.validation).catch(function () { return null; }) : Promise.resolve(null);
    var pValD = sc.validationDelft ? DataLoader.store.load(sc.validationDelft).catch(function () { return null; }) : Promise.resolve(null);
    var pSt = sc.stations ? DataLoader.store.load(sc.stations).catch(function () { return null; }) : Promise.resolve(null);
    var pWind = sc.wind ? loadWind() : Promise.resolve(null);
    var pHko = DataLoader.store.load('hko_tide.json').catch(function () { return null; });
    var pHkoWin = DataLoader.store.load('validation_hko.json').catch(function () { return null; });
    var pSurge = DataLoader.store.load('surge_validation.json').catch(function () { return null; });
    var pRunoff = DataLoader.store.load('runoff_sources.json').catch(function () { return null; });
    return Promise.all([DataLoader.store.load(sc.grid), pSt, pTide, pVal, pValD, pWind,
                        pHko, pHkoWin, pSurge, pRunoff]).then(function (arr) {
      var grid = DataLoader.parseGrid(arr[0]);
      var stations = [];
      if (arr[1]) stations = DataLoader.parseStations(arr[1], grid);
      else if (sc.stations === 'stations.json') stations = DataLoader.parseStations({ stations: [] }, grid);
      var tide = DataLoader.normalizeTideData(arr[2], grid);

      App.grid = grid;
      App.stations = stations;
      // ---- 香港天文台（HKO）验潮站：吸附到最近湿格，作为"虚拟观测点"追加在自带站点后面 ----
      App.hkoTide = arr[6] || null;
      App.hkoStations = buildHkoStations(grid, App.hkoTide);
      App.tideDefaultCells = JSON.parse(JSON.stringify(tide.cells));
      App.tideSourceInfo = tide;
      App.valData = arr[3];
      // HKO 天文潮窗口合并进「实测标定」下拉（与 GESLA 那套机制完全共用）。
      // 必须放在 App.valData = arr[3] 之后，不然会被覆盖掉。
      App.valHko = arr[7] || null;
      if (App.valData && App.valHko && App.valHko.windows) {
        App.valData = { meta: App.valData.meta, windows: App.valData.windows.concat(App.valHko.windows) };
      } else if (!App.valData && App.valHko && App.valHko.windows) {
        App.valData = { meta: App.valHko.meta, windows: App.valHko.windows.slice() };
      }
      App.valDelft = arr[4];
      App.surgeVal = arr[8] || null;
      // ---- 径流源点表（data/runoff_sources.json，可编辑）----
      // 源点按经纬度定位，落到格点上要等模型建好（不同场景网格不同），所以这里只存配置；
      // setRunoff 由 makeModel 带进构造选项，模型自己解析 + 吸附。
      App.runoffCfg = arr[9] || null;
      App.runoffNote = App.runoffCfg ? '' : '未找到 data/runoff_sources.json，径流滑块不生效';
      if (App.runoffCfg && App.runoffCfg.Q_total !== undefined && !App._runoffTouched) {
        App.runoffQ = +App.runoffCfg.Q_total;      // 用配置文件里的初值（用户拖过滑块就不覆盖）
      }
      App.surgeResult = null;
      App.valWin = null; App.valWinIdx = -1;
      // ★ 换场景必须把旧模型和旧分潮规格一起清掉。
      //   原来只清了 tideSpec，makeModel 里回落到 `App.model ? 旧模型(bndCells) : …`
      //   → 扩大域拿到的还是小域那 312 个边界格（i 0..199 / j 0..89），
      //   在 299×197 的扩大域里全挤到左下角（看着像"三条斜线跑到中间"），
      //   分潮数也停在小域的 4 个而不是 Delft 的 32 个。
      App.tideSpec = null;
      App.model = null; App.modelBase = null;    // 让 makeModel 用新场景的 tideDefaultCells
      App.tideDefaultCells = JSON.parse(JSON.stringify(tide.cells));

      App.epoch = defaultEpoch();
      $('startTime').value = epochToInput(App.epoch);
      if (App.valData) populateValWin();
      else populateValWin();

      App.modelOpt = sc.modelOpt || {};
      App.scenarioOpt = sc;
      // 风场（Delft3D spiderweb 格式 .spw）：只有数据在就载入，载不到就退化成"纯天文潮"
      if (!sc.wind) { App.windField = null; App.windSpw = null; }
      App.model = makeModel('main');
      App.modelBase = null;
      App.scenarioOpt = sc;

      if (!App.renderer) {
        App.renderer = new MapRender.MapRenderer($('map'));
        window.addEventListener('resize', resize);
        // 转屏：浏览器给的 innerHeight 会晚一两帧才稳定，延后再量一次
        window.addEventListener('orientationchange', function () {
          setTimeout(resize, 250); setTimeout(resize, 700);
        });
        if (window.visualViewport) {
          window.visualViewport.addEventListener('resize', resize);
        }
      }
      App.renderer.setGrid(grid);
      // 水深色标上限：小域 50 m（老设定），扩大域按最大水深放大，否则外海一片深蓝
      App.renderer.depthScale = sc.depthScale || 50;
      // 陆格底图：只认 data/land_satellite.jpg（用户自己放的静态卫星图）；
      // 没有就深色纯色占位并标"等待卫星图"，不生成任何假纹理、不联网抓瓦片
      App.renderer.setBasemap(App.basemap);
      // 卫星图自己的经纬度范围（land_satellite.json）要显式传进去：
      // file:// 下没法 fetch，靠 DataLoader.store（会回落到 bundle.js）
      DataLoader.store.load('land_satellite.json').catch(function () { return null; })
        .then(function (lj) {
          var bb = (lj && lj.lon_w !== undefined)
            ? { lonW: +lj.lon_w, lonE: +lj.lon_e, latS: +lj.lat_s, latN: +lj.lat_n } : null;
          return App.renderer.loadLand('data/land_satellite.jpg', bb ? { bbox: bb } : {});
        }).then(function () {
          updateBasemapNote();
          App.lastChartDraw = 0;
        });
      App.selectedStation = -1; App.selectedBnd = -1; App.editMode = false;
      App.cotSol = null; App.cotSolKey = ''; App.cotTableKey = '';
      App.replayIdx = -1; App.lastChartDraw = 0;
      resize();
      if (!App.uiBound) { bindUI(); App.uiBound = true; }
      updateBasemapNote();
      onTideLoaded(tide);
      if ($('scenario')) $('scenario').value = name;
      if ($('tideSource')) $('tideSource').value = sc.tide;
      updateForceSeg();
      updateForceNote();
      updateWindLegend();
      fillDelftPanel();
      updateHkoPanel();
      updateSurgePanel();
      updateRunoffNote();
      if ($('runoffQ')) $('runoffQ').value = App.runoffQ;
      if ($('runoffLabel')) $('runoffLabel').textContent = App.runoffQ.toFixed(0) + ' m³/s';
      if ($('runoffNum')) $('runoffNum').value = App.runoffQ;
      $('mapHint').textContent = (name === 'expanded')
        ? '扩大域算例：内区 0.01°（跟原来一样细）、外海按 1.2 倍几何加粗到 0.10°（约 11 km）；' +
          '开边界 408 格按 Delft 三条边界线给定 32 个分潮的天文潮（未做任何标定）；' +
          '图上每个格画成同样大小，所以内区在图上被压缩了——经纬度刻度按真实格心标注。'
        : '编辑模式（动画已暂停）：红色格点为参与边界驱动的格点，点击任意红格可修改该点的四个分潮 A / φ；改完点“退出编辑”回到主视图，动画从当前时刻继续。';
      $('loading').classList.add('hide');
      if (!App.rafOn) { App.rafOn = true; requestAnimationFrame(loop); }
      return tide;
    }).catch(function (e) {
      $('loading').classList.add('hide');
      $('err').style.display = 'block';
      $('err').textContent = '场景载入失败：' + (e && e.message ? e.message : e);
      throw e;
    });
  }

  // ---------------------------------------------------------------------------
  //  风暴潮：模型构造（复杂方程组） + 风场载入 + 强迫模式
  // ---------------------------------------------------------------------------
  /**
   * 造一个模型实例。v2 的求解器固定是复杂版（对流+涡粘+风应力），
   * 这里只决定两件事：天文潮开不开、风开不开。
   *   role 'main' → 主模型（按当前模式）
   *   role 'base' → 基线模型（只开天文潮，不给风）→ 增水 = main − base
   */
  /**
   * HKO 验潮站 → 模式"虚拟观测点"。
   * 用 hko_tide.json 里的**近似**站点经纬度，在网格上找最近的湿格（半径 40 km），
   * 吸不到就丢掉（那个站在模型域外）。id 用 'HKO_<code>'，
   * 与 validation_hko.json 里 w.stations[i].station 对应。
   */
  function buildHkoStations(grid, hko) {
    if (!hko || !hko.stations || !grid) return [];
    var out = [], R = 40 / 111.0;                 // 搜索半径 40 km（度）
    for (var k = 0; k < hko.stations.length; k++) {
      var h = hko.stations[k];
      var i0 = Math.max(0, Math.min(grid.nx - 1, Math.round((h.lon - grid.meta.lon0) / grid.meta.dlon - 0.5)));
      var j0 = Math.max(0, Math.min(grid.ny - 1, Math.round((h.lat - grid.meta.lat0) / grid.meta.dlat - 0.5)));
      var best = -1, bd = 1e18, rad = 0;
      // 逐圈外扩，找最近的湿格（不做全网格扫描，几十毫秒以内）
      for (var r = 0; r <= 60 && best < 0; r++) {
        for (var jj = j0 - r; jj <= j0 + r; jj++) {
          if (jj < 0 || jj >= grid.ny) continue;
          for (var ii = i0 - r; ii <= i0 + r; ii++) {
            if (ii < 0 || ii >= grid.nx) continue;
            if (Math.abs(ii - i0) !== r && Math.abs(jj - j0) !== r) continue;
            var idx = jj * grid.nx + ii;
            if (!grid.wet[idx]) continue;
            var dx = grid.cellX(ii) - h.lon, dy = grid.cellY(jj) - h.lat;
            var d = dx * dx + dy * dy;
            if (d < bd) { bd = d; best = idx; rad = r; }
          }
        }
        if (r > 0 && best >= 0 && rad < r) break;
      }
      if (best < 0 || Math.sqrt(bd) > R) continue;
      var bi = best % grid.nx, bj = Math.floor(best / grid.nx);
      out.push({
        id: 'HKO_' + h.code, name: 'HKO·' + (h.name_zh || h.name_en),
        name_en: h.name_en, code: h.code,
        idx: best, i: bi, j: bj,
        x: grid.cellX(bi), y: grid.cellY(bj),
        depth: grid.depth[best],
        siteLon: h.lon, siteLat: h.lat,
        distKm: +(Math.sqrt(bd) * 111).toFixed(1),
        note: 'HKO 验潮站（近似坐标）吸附到最近的湿格，偏移 ' +
              (Math.sqrt(bd) * 111).toFixed(1) + ' km'
      });
    }
    return out;
  }

  /**
   * 全部"观测点" = 场景自带的沿岸点 + HKO 验潮站（吸附到最近的湿格）。
   * 模型的 stations 数组与地图上画/可点的圆点都用这一个顺序，
   * 所以 selectedStation 这个下标对两套列表都成立（前 n 个是自带的）。
   */
  function allStations() { return App.stations.concat(App.hkoStations || []); }

  function makeModel(role, opt) {
    var sc = App.scenarioOpt || {};
    var mo = JSON.parse(JSON.stringify(App.modelOpt || {}));
    mo.epoch = App.epoch;
    mo.spatial = (role === 'main');
    if (opt) for (var k in opt) if (Object.prototype.hasOwnProperty.call(opt, k)) mo[k] = opt[k];
    var mode = (role === 'base') ? 'tide' : App.forceMode;
    var tideOn = (mode !== 'wind');
    var wantWind = (mode !== 'tide');
    var windOn = wantWind && windReady();          // 风场没就绪 → 风应力自动关，绝不空指针
    mo.tideOn = tideOn;
    mo.windOn = windOn;
    mo.wind = windOn ? App.windField : null;
    // 干湿格点 / 径流：主模型与基线模型用同一套设置（增水 = 主 − 基线 里径流抬水互相抵消）
    mo.wetDry = App.wetDryOn;
    mo.runoff = App.runoffCfg;
    mo.runoffQ = App.runoffQ;
    if (wantWind && !windOn) {
      // 想开风但没有风场：记下来，界面提示，并且保持可算（等价纯天文潮）
      App.windPendingWarn = App.windError || '风场未加载';
    } else App.windPendingWarn = '';
    var tide = App.tideSpec;
    if (!tide) {
      // 复用"当前模型的边界分潮"只在**同一个网格**下成立（用户编辑过要保留）。
      // 换过场景（网格变了）就不能复用：旧 bndCells 的下标是按旧 nx 算的，落到新网格里
      // 位置全错。这里显式比对网格尺寸，不一致就退回本场景的默认分潮。
      var sameGrid = App.model && App.model.nx === App.grid.nx && App.model.ny === App.grid.ny;
      tide = sameGrid ? curTideSpec(JSON.parse(JSON.stringify(App.model.bndCells)))
        : { cells: JSON.parse(JSON.stringify(App.tideDefaultCells)),
            constituents: (App.tideSourceInfo && App.tideSourceInfo.constituents) || undefined };
    }
    App.tideSpec = tide;
    var m = new TideSim.TideModel(App.grid, tide, mo);
    m.attachStations(allStations());
    if (role === 'main') App.runoffInfo = m.runoffInfo();   // 源点吸附结果（状态栏 / tooltip）
    return m;
  }

  /**
   * 载入 spiderweb 风场（data/wind/*_wind_web.spw）与其参数摘要。
   * 解析后**必须校验**：NaN / Inf / 负风速 / 网格尺寸不对 → 抛可读错误、回退成 0 风场
   * （App.windField = null），绝不让坏数据进动量方程。
   */
  function loadWind() {
    return Promise.all([
      DataLoader.store.loadText('wind/noul2026_wind_web.spw').catch(function () { return null; }),
      DataLoader.store.load('wind/noul2026_wind_meta.json').catch(function () { return null; })
    ]).then(function (r) {
      App.windMeta = r[1];
      App.windError = ''; App.windSpw = null; App.windField = null;
      App.windLabel = 'noul2026（默认示例 data/wind/noul2026_wind_web.spw）';
      App.windNotes = [];
      if (!r[0]) { App.windError = '找不到 data/wind/noul2026_wind_web.spw'; return; }
      var spw = null, msg = '';
      try {
        spw = DataLoader.parseSpw(r[0]);
      } catch (e) {
        msg = 'spw 解析失败：' + (e && e.message ? e.message : e);
      }
      var res = msg ? { ok: false, msg: msg } : installWind(spw, r[1], App.windLabel);
      if (!res.ok) {
        // 回退成"0 风场"：风场对象丢弃，风应力项自动关闭；流场照常跑天文潮
        App.windError = res.msg;
        App.windSpw = null; App.windField = null;
        console.error('[风场] ' + res.msg + '　→ 已回退为 0 风场（风应力关闭）');
        showErr('风场不可用：' + res.msg + '　已回退为 0 风场，只有天文潮在跑。', 9000);
        return;
      }
    });
  }

  /**
   * 把解析/转换好的 spiderweb 格挂成"当前风场"（只校验 + 赋值，不重建模型）。
   * 三个来源共用：默认示例 / 本地 .spw / tytrack 现场转换。
   * @returns {{ok:boolean, msg?:string, field?:Object}}
   */
  function installWind(spw, meta, label) {
    var wf, msg = '';
    try {
      wf = new TideSim.WindField(spw);
    } catch (e) {
      msg = 'spw 解析失败：' + (e && e.message ? e.message : e);
    }
    if (!msg) {
      var chk = wf.validate();
      if (!chk.ok) msg = 'spw 数值校验未通过：' + chk.problems.slice(0, 4).join('；');
    }
    if (msg) return { ok: false, msg: msg };
    App.windError = '';
    App.windSpw = spw; App.windField = wf;
    App.windMeta = meta || metaFromSpw(spw, label);
    App.windLabel = label || (meta && meta.name) || 'spw';
    return { ok: true, field: wf };
  }

  /**
   * 没有 *_wind_meta.json 时（比如用户自己选的 .spw / tytrack 转换结果），
   * 从 spw 本身抽出一份等价的参数摘要，界面照样能显示眼位/风速/时间范围。
   */
  function metaFromSpw(spw, name) {
    var steps = (spw.steps || []).map(function (st) {
      var mx = 0;
      for (var k = 0; k < st.speed.length; k++)
        for (var j = 0; j < st.speed[k].length; j++) if (st.speed[k][j] > mx) mx = st.speed[k][j];
      return {
        t: new Date(st.tUnix * 1000).toISOString().replace(/\.\d+Z$/, 'Z'),
        lat: st.lat, lon: st.lon,
        pc_hPa: (st.pcPa !== undefined ? +(st.pcPa / 100).toFixed(1) : null),
        vmax_ms: (st.vmax !== undefined ? +st.vmax.toFixed(1) : +mx.toFixed(1)),
        rmax_km: (st.rmaxM !== undefined ? +(st.rmaxM / 1000).toFixed(1) : null),
        B: (st.B !== undefined ? +st.B.toFixed(3) : null),
        pdrop_eye_Pa: Math.round(st.pdropEye || 0)
      };
    });
    return {
      name: name || 'spw', source: '（无 meta 文件，参数从 .spw 反推）',
      t0_unix: spw.steps.length ? spw.steps[0].tUnix : 0,
      n_steps: spw.steps.length,
      steps: steps
    };
  }

  /** 换风场之后：对齐起始时刻 → 重建两个模型 → 刷新界面 */
  function afterWindChange(msg) {
    var wf = App.windField;
    if (wf && (App.epoch < wf.t0 || App.epoch > wf.t1)) {
      App.epoch = wf.t0;
      if ($('startTime')) $('startTime').value = epochToInput(App.epoch);
      msg += '；起始时刻已对齐到风场首时刻 ' + fmtAbs(wf.t0) + ' UTC';
    }
    rebuildForForcing();
    updateForceNote(); updateStatus(); updateTimeline(); updateWindLegend(); drawMap();
    if (msg) showInfo(msg, 9000);
  }

  /**
   * 「选择 spw」：读本地 .spw 文本（meteo_on_spiderweb_grid）→ 解析 → 当当前风场。
   * 解析/校验不过就明确报错并**保留原来的风场**（不把好风场换成空的）。
   */
  function loadSpwText(text, name) {
    var spw;
    try {
      spw = DataLoader.parseSpw(text);
    } catch (e) {
      showErr('spw 解析失败：' + (e && e.message ? e.message : e) + '（已保留原来的风场）', 9000);
      return false;
    }
    App.windNotes = [];
    var res = installWind(spw, null, '本地文件 ' + name);
    if (!res.ok) {
      showErr('该 .spw 不可用：' + res.msg + '（已保留原来的风场）', 9000);
      return false;
    }
    var w = res.field;
    afterWindChange('已载入 ' + name + '：' + w.nRows + '×' + w.nCols + ' spiderweb，' + w.steps.length +
      ' 层（Δt=' + ((w.t1 - w.t0) / 3600 / Math.max(1, w.steps.length - 1)).toFixed(1) + ' h），' +
      fmtAbs(w.t0) + ' → ' + fmtAbs(w.t1) + ' UTC');
    return true;
  }

  /**
   * 「Track 转 spw」：读本地 tytrack 文本 → Holland(1980) → spw → 当当前风场。
   * 转换出的 spw 只存在内存里（页面不写文件），参数摘要照常显示 Pc/Vmax/Rmax/B。
   */
  function loadTrackText(text, name) {
    if (!window.TyTrack) { showErr('tytrack.js 没载入，无法转换台风路径。', 8000); return false; }
    var tr;
    try {
      tr = window.TyTrack.parse(text);
    } catch (e) {
      showErr('tytrack 解析失败：' + (e && e.message ? e.message : e), 9000);
      return false;
    }
    if (tr.records.length < 2) {
      showErr('tytrack 里只有 ' + tr.records.length + ' 条记录，至少需要 2 条才能做时间插值。', 8000);
      return false;
    }
    var conv;
    try {
      conv = window.TyTrack.toSpw(tr, { name: name.replace(/\.[^.]+$/, ''), nRows: 60, nCols: 36, radius: 600000 });
    } catch (e) {
      showErr('Holland(1980) 转换失败：' + (e && e.message ? e.message : e), 9000);
      return false;
    }
    var res = installWind(conv.spw, conv.meta, 'tytrack 转换 ' + name);
    if (!res.ok) {
      showErr('转换出的风场不可用：' + res.msg + '（已保留原来的风场）', 9000);
      return false;
    }
    var w = res.field, mt = conv.meta, ex = mt.extent;
    var msg = 'tytrack → spw 完成（' + name + '）：' + tr.records.length + ' 条记录 → ' + w.steps.length +
      ' 层（Δt=' + mt.dt_hours + ' h），' + fmtAbs(w.t0) + ' → ' + fmtAbs(w.t1) + ' UTC' +
      '；Pc 最低 ' + ex.pc_min.toFixed(1) + ' hPa，Vmax 峰值 ' + ex.vmax_max.toFixed(1) +
      ' m/s，眼位 ' + ex.lon_min.toFixed(2) + '–' + ex.lon_max.toFixed(2) + '°E / ' +
      ex.lat_min.toFixed(2) + '–' + ex.lat_max.toFixed(2) + '°N' +
      '（B 见下方参数行）';
    afterWindChange(msg);
    App.windNotes = (tr.notes || []).concat(conv.notes || []);
    updateForceNote();
    return true;
  }

  /**
   * 「参数化风场」：不读任何文件，直接由 4 个台风参数（Pc / Vmax / Rmax / B）+ 眼位 +
   * 移动方向速度，用 Holland(1980) 现场算出 spiderweb 风场并挂成当前风场。
   * 走的是和「Track 转 spw」完全相同的通道：TyTrack.toSpw → installWind → afterWindChange。
   * 返回 true 表示风场已替换（起始时刻若越界会被对齐到新风场首层）。
   */
  function buildParamWind() {
    if (!window.TyTrack || !window.TyTrack.paramTrack) {
      showErr('tytrack.js 没载入（缺 paramTrack），无法生成参数化风场。', 8000); return false;
    }
    var numOrNull = function (id) {
      var el = $(id); if (!el) return null;
      var s = ('' + el.value).trim();
      if (s === '') return null;
      var v = +s;
      return isFinite(v) ? v : null;
    };
    var p = {
      name: ($('wpName') && $('wpName').value.trim()) || 'param_typhoon',
      pcHpa: numOrNull('wpPc'), vmax: numOrNull('wpVmax'),
      rmaxKm: numOrNull('wpRmax'), B: numOrNull('wpB'),
      lon: numOrNull('wpLon'), lat: numOrNull('wpLat'),
      dirDeg: numOrNull('wpDir'), speedKmh: numOrNull('wpSpeed'),
      hours: numOrNull('wpHours'), dtHours: numOrNull('wpDt'),
      t0Unix: $('wpStart') && $('wpStart').value ? inputToEpoch($('wpStart').value) : null
    };
    if (p.lon === null || p.lat === null) { showErr('眼位经纬度不能为空。', 7000); return false; }
    if (p.t0Unix === null || p.t0Unix === undefined) p.t0Unix = App.epoch || nowEpoch();
    var nRows = (numOrNull('wpRows') || 60), nCols = (numOrNull('wpCols') || 36);
    var tr, conv;
    try {
      tr = window.TyTrack.paramTrack(p);
    } catch (e) {
      showErr('参数化台风构造失败：' + (e && e.message ? e.message : e), 9000); return false;
    }
    try {
      conv = window.TyTrack.toSpw(tr, { name: p.name, nRows: nRows, nCols: nCols,
                                        radius: 600000, dtHours: p.dtHours || undefined });
    } catch (e) {
      showErr('Holland(1980) 转换失败：' + (e && e.message ? e.message : e), 9000); return false;
    }
    var res = installWind(conv.spw, conv.meta, '参数化 ' + p.name);
    if (!res.ok) {
      showErr('参数化风场不可用：' + res.msg + '（已保留原来的风场）', 9000); return false;
    }
    var w = res.field, mt = conv.meta, ex = mt.extent;
    var msg = '参数化风场已加载（' + p.name + '）：' + w.steps.length + ' 层（Δt=' + mt.dt_hours +
      ' h），' + fmtAbs(w.t0) + ' → ' + fmtAbs(w.t1) + ' UTC；Pc ' + (p.pcHpa || '—') +
      ' hPa，Vmax 峰值 ' + ex.vmax_max.toFixed(1) + ' m/s，Pc 最低 ' + ex.pc_min.toFixed(1) +
      ' hPa，眼位 ' + ex.lon_min.toFixed(2) + '–' + ex.lon_max.toFixed(2) + '°E / ' +
      ex.lat_min.toFixed(2) + '–' + ex.lat_max.toFixed(2) + '°N';
    afterWindChange(msg);
    App.windNotes = (tr.notes || []).concat(conv.notes || []);
    updateForceNote();
    if ($('wpMsg')) {
      $('wpMsg').innerHTML = '<b>已加载</b>：' + w.steps.length + ' 层，' +
        fmtAbs(w.t0) + ' → ' + fmtAbs(w.t1) + ' UTC（' + nRows + '×' + nCols + ' spiderweb，' +
        '半径 600 km）<br>' + (tr.notes || []).join('<br>');
    }
    return true;
  }

  function openWindParam() {
    var m = $('windParamModal');
    if (!m) return;
    if ($('wpStart') && !$('wpStart').value) $('wpStart').value = epochToInput(App.epoch || nowEpoch());
    m.classList.add('show');
  }
  function closeWindParam() {
    var m = $('windParamModal');
    if (m) m.classList.remove('show');
  }

  /**
   * 「对齐到风场时间」：把模拟起始时刻设成当前风场首时刻并重建模型。
   * 顺带解决"页面默认起始时刻落在风场时段外、风被静默 clamp 成首/末层常值"的问题。
   */
  function alignEpochToWind(notify) {
    if (!windReady()) { showErr('当前没有可用风场，无法对齐风场时间。', 6000); return false; }
    var w0 = App.windField.t0;
    var same = (App.epoch === w0);
    App.epoch = w0;
    if ($('startTime')) $('startTime').value = epochToInput(w0);
    rebuildModel({ epoch: w0, resetTime: true });
    updateForceNote();
    if (notify) showInfo(same ? '起始时刻已经是风场首时刻 ' + fmtAbs(w0) + ' UTC'
                              : '起始时刻已对齐到风场首时刻 ' + fmtAbs(w0) + ' UTC', 6000);
    return true;
  }

  /** 页面右下角提示（可自动消失） */
  function showErr(msg, ms) {
    var box = $('err');
    if (!box) return;
    box.style.display = 'block';
    box.style.background = '#fff0f0'; box.style.borderColor = '#f3b0ab'; box.style.color = '#a32';
    box.textContent = msg;
    if (App._errTimer) clearTimeout(App._errTimer);
    if (ms) {
      App._errTimer = setTimeout(function () {
        if (App.model && App.model.frozen) return;      // 冻结相关的提示不自动消失
        box.style.display = 'none';
      }, ms);
    }
  }

  /** 页面左下角"信息"提示（蓝色，可自动消失）：和红色报错区分开 */
  function showInfo(msg, ms) {
    var box = $('err');
    if (!box) return;
    box.style.display = 'block';
    box.style.background = '#eef6ff'; box.style.borderColor = '#b9d4ef'; box.style.color = '#0b3d91';
    box.textContent = msg;
    if (App._errTimer) clearTimeout(App._errTimer);
    if (ms) {
      App._errTimer = setTimeout(function () {
        if (App.model && App.model.frozen) return;
        box.style.display = 'none';
      }, ms);
    }
  }

  /** 风场是否就绪（含"时间是否落在风场时段内"） */
  function windReady() {
    return !!(App.windField && App.windField.steps && App.windField.steps.length);
  }

  /**
   * 切换强迫模式：纯天文潮 / 天文潮+风暴增水 / 仅风场增水。
   * 要点：
   *   · 需要风但风场没就绪 → 拒绝切换，按钮退回原模式，给出可读提示（不允许拿空风场 step）
   *   · 当前起始时刻落在风场时段外 → 自动把起始时刻挪到风场起点（否则风只能被 clamp 成常值）
   *   · 两个模型（主模型 + 纯天文潮基线）一起重建、一起清零，避免长度不同步
   */
  function setForceMode(mode) {
    var prev = App.forceMode;
    if (mode !== 'tide' && !windReady()) {
      // 风场不可用：不切，退回原模式
      App.forceMode = prev;
      updateForceSeg();
      showErr('风场未就绪，无法切到「' + (mode === 'wind' ? '仅风场增水' : '天文潮+风暴增水') +
        '」：' + (App.windError || 'data/wind/*_wind_web.spw 未加载') + '。仍是纯天文潮模式。', 8000);
      return;
    }
    App.forceMode = mode;
    updateForceSeg();
    if (!App.model) return;

    // 起始时刻落在风场时段外 → 拉到风场起点（这样台风过程才真正进得来）
    if (mode !== 'tide' && windReady()) {
      var tAbs = App.epoch, w0 = App.windField.t0, w1 = App.windField.t1;
      if (tAbs < w0 || tAbs > w1 - 3600) {
        App.epoch = w0;
        if ($('startTime')) $('startTime').value = epochToInput(App.epoch);
        showErr('起始时刻已设为风场起点 ' + fmtAbs(App.epoch) + '（原来在风场时段之外）', 7000);
      }
    }

    var cells = JSON.parse(JSON.stringify(App.model.bndCells));
    App.tideSpec = curTideSpec(cells);
    App.selectedStation = -1; App.selectedBnd = -1;
    rebuildForForcing();
    updateForceNote();
    updateTimeline();
    drawMap();
  }

  /**
   * 强迫 / 风场变了：**主模型和"纯天文潮基线"一起重建**（两者长度必须同步，
   * 否则 surge = main − base 会读到错位的样本），并把所有缓存清掉。
   */
  function rebuildForForcing() {
    if (!App.model) return;
    App.tideSpec = curTideSpec(JSON.parse(JSON.stringify(App.model.bndCells)));
    App.model = makeModel('main');
    App.modelBase = (App.forceMode === 'tidewind') ? makeModel('base') : null;
    App.surge = null; App.surgeMax = 0; App.surgeIdx = -1;
    App.cotSol = null; App.cotSolKey = ''; App.cotTableKey = '';
    App.replayIdx = -1; App.lastChartDraw = 0;
    App._frozenShown = false;
  }

  /** 强迫模式按钮的高亮（跟着 App.forceMode 走，切失败时也要回正） */
  function updateForceSeg() {
    var seg = $('forceSeg');
    if (!seg) return;
    Array.prototype.forEach.call(seg.children, function (b) {
      b.classList.toggle('on', b.dataset.fm === App.forceMode);
    });
  }

  /** 强迫模式说明（模式本身是静态的；风场的动态摘要见 updateWindNote） */
  function updateForceNote() {
    var box = $('forceNote');
    if (!box) return;
    var txt = '';
    if (App.forceMode === 'tide') {
      txt = '纯天文潮：只有开边界四分潮（+32 分潮），风应力关闭。';
    } else if (App.forceMode === 'tidewind') {
      txt = '天文潮 + 风暴增水：边界给天文潮，同时加台风风应力 τ=ρ<sub>a</sub>C<sub>d</sub>|V|V；' +
            '阴影虚线=同一起算的纯天文潮，差值就是增水。';
    } else {
      txt = '仅风场增水：边界水位锁 0，只留风应力 → 直接看到风生增水场。';
    }
    if (App.forceMode !== 'tide') {
      txt += '<br><span style="color:#5a6b7d">西侧（113.1–113.6°E）在台风位于 114°E 以东时' +
        '全程偏北风 = 离岸风，叠加上游浅水与闭合北界（无径流），因此「东增西减」是物理现象' +
        '（证据见帮助 §12.5）。上游河网那个 −2.6 m 峰值是瞬态、且已超过当地水深（干出），' +
        '只能当方向/量级提示，不能当预报值 —— 见帮助 §12.5.1。</span>';
    }
    if (App.windError) txt += '<br><b style="color:#a32">风场错误</b>：' + App.windError + '（已回退 0 风场）';
    box.innerHTML = txt;
    updateWindNote();
  }

  /**
   * 风场摘要（状态栏第二块）：来源 / 时段(UTC) / 当前层 / 眼位 / 台风参数 / 越界警告 / 转换说明。
   * 这些都会随模拟时间变（3 h 一层），所以每帧重算、内容没变就不动 DOM。
   */
  function updateWindNote() {
    var box = $('windNote');
    if (!box) return;
    var txt = '';
    if (App.windField) {
      var w = App.windField, wi = windInfoAt(viewTime());
      txt += '<b>风场来源</b>：' + (App.windLabel || (App.windMeta ? App.windMeta.name : 'spw')) +
        '<br>（' + w.nRows + '×' + w.nCols + ' spiderweb，' + w.steps.length + ' 层，Δt ' +
        (wi ? wi.dtH.toFixed(2) : '?') + ' h 线性插值）';
      if (wi) {
        txt += '<br><b>风场起止(UTC)</b>：' + fmtAbs(w.t0) + ' → ' + fmtAbs(w.t1) +
          '（跨 ' + (wi.spanHours / 24).toFixed(2) + ' 天 / ' + wi.spanHours.toFixed(0) + ' h，' +
          wi.n + ' 层，Δt ' + wi.dtH.toFixed(2) + ' h）';
        if (!wi.out) {
          txt += '<br><b style="color:#0a7a3f">✔ 当前时刻在风场范围内</b>：第 ' + (wi.idx + 1) + '/' +
            wi.n + ' 层' +
            '　眼位 ' + wi.eyeLat.toFixed(2) + '°N ' + wi.eyeLon.toFixed(2) + '°E' +
            '　p<sub>drop</sub>眼 ' + Math.round(wi.pdropEye) + ' Pa';
        } else {
          txt += '<br><b style="color:#a32">' +
            (wi.out === 'before' ? '⛔ 风场尚未开始（无风场强迫）</b>：早于风场起点 '
                                 : '⛔ 风场已结束（无风场强迫）</b>：晚于风场末时刻 ') +
            wi.outHours.toFixed(1) + ' h' +
            '<br>越界后<b>不再</b>拿首/末层常值硬顶：风应力与箭头同乘衰减因子 ' +
            'exp(-Δt/' + (+wi.outTauHours).toFixed(0) + ' h) = <b>' + wi.decay.toFixed(3) + '</b>' +
            (wi.decay <= 0 ? '（已归零 → 严格无风，计算与显示一致）'
                           : '（尚未归零 → 残余风仍在缓慢衰减）') +
            '<br>要看完整台风过程：点「对齐到风场时间」把起始时刻挪到 ' + fmtAbs(w.t0) + ' 附近。';
        }
      }
      if (App.windMeta && App.windMeta.steps && App.windMeta.steps.length) {
        var st = App.windMeta.steps[Math.max(0, Math.min(App.windMeta.steps.length - 1, wi ? wi.idxShown : 0))];
        if (st) {
          txt += '<br>台风参数：Pc ' + (st.pc_hPa === null || st.pc_hPa === undefined ? '—' : st.pc_hPa) +
            ' hPa　Vmax ' + st.vmax_ms + ' m/s　Rmax ' +
            (st.rmax_km === null || st.rmax_km === undefined ? '—' : st.rmax_km) + ' km　B ' +
            (st.B === null || st.B === undefined ? '—' : st.B);
        }
      }
      if (App.windNotes && App.windNotes.length) {
        txt += '<br><span style="color:#8a5500">转换说明：' + App.windNotes.join('；') + '</span>';
      }
    } else {
      txt += '<b>风场未载入</b>（data/wind/*_wind_web.spw 找不到）→ 与纯天文潮等价。';
    }
    if (txt === App._windNoteCache) return;
    App._windNoteCache = txt;
    box.innerHTML = txt;
  }

  /**
   * 当前模拟时刻落在 spw 的第几个时间层（下界层）。
   * **只用来做"第几层 / 眼位 / 台风参数"这类展示**，不决定风的大小。
   * 越界（早于首层 / 晚于末层）→ 返回 **-1**，明确表示"这一刻没有风场数据"；
   * 绝不 clamp 成 0 或 n-1 去暗示"取首/末层常值"（那就是 27 日风场被冻结的原因）。
   */
  function windIndexAt(tSim) {
    if (!windReady()) return -1;
    var st = App.windField.steps, n = st.length;
    var tAbs = App.epoch + (isFinite(tSim) ? tSim : 0);
    if (!isFinite(tAbs)) return -1;
    if (tAbs < st[0].tUnix || tAbs > st[n - 1].tUnix) return -1;   // 越界：没有有效层
    var k = 0;
    for (var i = 0; i < n; i++) if (st[i].tUnix <= tAbs) k = i;
    return Math.max(0, Math.min(n - 1, k));
  }

  /**
   * 当前模拟时刻在风场里的位置（状态栏 / 图例 / 诊断都用它）：
   *   idx        当前时间层（下界层，与 WindField.at() 的时间插值一致）；**越界 = -1**
   *   idxShown   仅用于展示的层号（越界时给最近的那端），别拿它当"风就是这一层"
   *   out        null = 在风场时段内；'before' / 'after' = 越界
   *   outHours   越界多少小时
   *   decay      越界衰减因子 exp(-outHours/outTauHours)；范围内 = 1，衰减到 0 = 无风
   *   inWindow   true/false → 当前模拟时刻是否在风场时段内（界面直接显示）
   * 越界一律显式报出来，并且**风应力与箭头同步乘 decay**（计算和显示同一个数）。
   */
  function windInfoAt(tSim) {
    if (!windReady()) return null;
    var w = App.windField, st = w.steps, n = st.length;
    var tAbs = App.epoch + (isFinite(tSim) ? tSim : 0);
    var idx = windIndexAt(tSim);
    var os = w.outState ? w.outState(tAbs) : { out: null, outHours: 0, decay: 1 };
    var out = (tAbs < w.t0) ? 'before' : (tAbs > w.t1 ? 'after' : null);
    var shown = idx >= 0 ? idx : (out === 'before' ? 0 : n - 1);
    var s = st[Math.max(0, Math.min(n - 1, shown))];
    return {
      idx: idx, idxShown: shown, n: n, tAbs: tAbs, t0: w.t0, t1: w.t1,
      spanHours: (w.t1 - w.t0) / 3600,
      out: out, inWindow: !out,
      outHours: out === 'before' ? (w.t0 - tAbs) / 3600 : (out === 'after' ? (tAbs - w.t1) / 3600 : 0),
      decay: os.decay, outTauHours: w.outTauHours,
      // 越界后眼位不该再画（那一刻的台风眼已经没有风场数据支撑）
      eyeLon: out ? null : s.lon, eyeLat: out ? null : s.lat,
      eyeLonShown: s.lon, eyeLatShown: s.lat,
      pdropEye: s.pdropEye || 0,
      dtH: n > 1 ? (st[n - 1].tUnix - st[0].tUnix) / 3600 / (n - 1) : 0
    };
  }

  /** 越界/在范围内的统一中文说明（状态栏、风场摘要、图例共用同一套文案） */
  function windOutText(wi) {
    if (!wi) return '—';
    if (!wi.out) return '✔ 当前时刻在风场范围内（第 ' + (wi.idx + 1) + '/' + wi.n + ' 层）';
    var span = fmtAbs(wi.t0) + ' → ' + fmtAbs(wi.t1) + ' UTC';
    if (wi.out === 'after') {
      return '⛔ 风场已结束（无风场强迫）：晚于风场末时刻 ' + wi.outHours.toFixed(1) +
        ' h（风场时段 ' + span + '）· 风应力/箭头按 τ=' + (+wi.outTauHours).toFixed(0) +
        ' h 指数衰减，当前衰减因子 ' + wi.decay.toFixed(3) + (wi.decay <= 0 ? '（已归零 = 无风）' : '');
    }
    return '⛔ 风场尚未开始（无风场强迫）：早于风场起点 ' + wi.outHours.toFixed(1) +
      ' h（风场时段 ' + span + '）· 风应力/箭头按 τ=' + (+wi.outTauHours).toFixed(0) +
      ' h 指数衰减，当前衰减因子 ' + wi.decay.toFixed(3) + (wi.decay <= 0 ? '（已归零 = 无风）' : '');
  }

  /** 底图说明：现在是卫星图 / 占位纹理 / 纯色，写在图例下面 */
  function updateBasemapNote() {
    var box = $('basemapNote');
    if (!box) return;
    var r = App.renderer;
    if (r && r._landMask) r._landMask();          // 确保 landCount / noGridCount 已算好
    // 白色那块是"模型域外（无网格）"，跟陆地/海水都不一样，说明里点一句
    var tail = (r.noGridCount ? '　白色 = 模型域外（无网格），不画陆地也不画水。' : '');
    if (App.basemap === 'flat') {
      box.textContent = '陆格：纯色（已关闭底图）。' + tail;
      box.className = 'bmapnote';
      return;
    }
    if (App.basemap === 'ph') {
      box.textContent = '陆格：占位纯色（未使用卫星图；换回"卫星底图"即可显示）。' + tail;
      box.className = 'bmapnote warn';
      return;
    }
    if (r.landSource === 'satellite') {
      box.textContent = r.landInfo + '。' + tail;
      box.className = 'bmapnote ok';
    } else {
      // 没有卫星图：纯色占位，明确写"等待卫星图"
      box.textContent = '等待卫星图：把图放到 data/land_satellite.jpg 即自动启用' +
        '（当前陆格用深色纯色占位，' + (r.landCount || 0).toLocaleString() + ' 格）。' + tail;
      box.className = 'bmapnote warn';
    }
  }

  /** 原理 / 帮助面板（内容是 index.html 里写死的静态说明，含内联 SVG 示意图） */
  function openPrinciple() { $('prinModal').classList.add('show'); }
  function closePrinciple() { $('prinModal').classList.remove('show'); }

  /** Delft 验证点面板：87 个代表站跟 Delft 生产算例（10 min 水位）逐站对比的结果 */
  function fillDelftPanel() {
    var box = $('delftBody');
    if (!box) return;
    var d = App.valDelft;
    if (!d) { $('delftPanel').style.display = 'none'; return; }
    $('delftPanel').style.display = '';
    var st = d.stations || [];
    var ok = st.filter(function (x) { return x.ok !== false; });
    var med = function (a) { var b = a.slice().sort(function (x, y) { return x - y; }); return b[Math.floor(b.length / 2)]; };
    var rmse0 = med(ok.map(function (x) { return x.rmse; }));
    var r0 = med(ok.map(function (x) { return x.r; }));
    var lag = med(ok.map(function (x) { return x.lagMin; }));
    var rLag = med(ok.map(function (x) { return x.rLag; }));
    var rmseLag = med(ok.map(function (x) { return x.rmseLag; }));
    var ar = med(ok.map(function (x) { return x.ampRatio; }));
    var html = '<div style="font-size:11px;line-height:1.5">' +
      '<b>' + d.meta.title + '</b><br>' +
      d.meta.windowText + '<br>' +
      '站点 ' + ok.length + '/' + st.length + '（' + d.meta.gridText + '）<br>' +
      '<span style="color:#0a7a3f">零时移：RMSE 中位 ' + rmse0.toFixed(3) + ' m，r 中位 ' + r0.toFixed(3) + '</span><br>' +
      '最佳时移中位 <b>' + lag + ' min</b>：此时 r 中位 ' + rLag.toFixed(3) +
      '，RMSE 中位 ' + rmseLag.toFixed(3) + ' m<br>' +
      '振幅比（模型/Delft）中位 ' + ar.toFixed(3) + '</div>';
    html += '<table class="dtable"><tr><th>站</th><th>RMSE</th><th>r</th><th>时移</th><th>振幅比</th></tr>';
    st.slice(0, 200).forEach(function (x) {
      if (x.ok === false) return;
      html += '<tr><td>' + x.id + '</td><td>' + x.rmse.toFixed(2) + '</td><td>' + x.r.toFixed(2) +
        '</td><td>' + x.lagMin + '</td><td>' + x.ampRatio.toFixed(2) + '</td></tr>';
    });
    html += '</table>';
    box.innerHTML = html;
  }

  /**
   * HKO 面板：香港天文台的①逐时天文潮（真实预报值）②最新实测潮位与"实测−天文潮"的实时增水。
   * 模型侧的增水只有在"模型时刻 ≈ HKO 实测时刻"时才有可比性，所以给了一个
   * 「对齐到 HKO 实测时刻」按钮（设起点 → 快进 → 读模型增水）。
   */
  function hkoStationIdx(code) {
    var hs = App.hkoStations || [];
    for (var k = 0; k < hs.length; k++) if (hs[k].code === code) return App.stations.length + k;
    return -1;
  }

  function updateHkoPanel() {
    var card = $('hkoPanel'), box = $('hkoBody');
    if (!card || !box) return;
    var hk = App.hkoTide;
    if (!hk) { card.style.display = 'none'; return; }
    card.style.display = '';
    var html = '';
    var astro = hk.astronomical || {};
    html += '<b>天文潮（HHOT 逐时）</b>：' + (astro.from_utc || '').slice(0, 16).replace('T', ' ') +
      ' → ' + (astro.to_utc || '').slice(0, 16).replace('T', ' ') + ' UTC，' + (astro.n_hours || 0) +
      ' 个整点值，' + Object.keys(astro.series || {}).length + ' 个站。' +
      '<br><span style="color:#0a7a3f">已在上面「实测标定」下拉里加了一条 HKO 窗口</span>：' +
      '选它 → 起始时刻自动对齐 → 点地图上的 HKO 圆点看模型 η(t) 与 HKO 天文潮的对比（均值对齐后算 RMSE / r）。';
    // 站点吸附情况
    var hs = App.hkoStations || [];
    if (hs.length) {
      html += '<br><br><b>站点吸附</b>（HKO 近似坐标 → 最近湿格，偏移越小越可信）：<br>';
      for (var k = 0; k < hs.length; k++) {
        html += '<span style="display:inline-block;min-width:170px">· ' + hs[k].name +
          '（' + hs[k].depth.toFixed(1) + ' m 水深，偏移 ' + hs[k].distKm + ' km）</span>';
        if ((k + 1) % 1 === 0) html += '<br>';
      }
    }
    // 最新实测 + 实时增水
    var lt = hk.latest;
    if (lt && lt.stations) {
      var codes = Object.keys(lt.stations);
      html += '<br><b>实测增水 = 实测潮位 − 同刻天文潮</b>（HKO ' +
        (lt.observed_hkt || '').slice(5) + ' HKT / ' + (lt.observed_utc || '').slice(11, 16) + ' UTC）：<br>';
      var tObs = lt.observed_utc ? Date.parse(lt.observed_utc) / 1000 : null;
      var mNow = App.model ? (App.epoch + App.model.t) : null;
      var dH = (tObs && mNow) ? (mNow - tObs) / 3600 : null;
      var comparable = (dH !== null && Math.abs(dH) < 1.0);
      html += '<table style="width:100%;border-collapse:collapse;font-size:10.5px">' +
        '<tr style="color:#5a6b7d"><th style="text-align:left">站</th><th>实测</th><th>天文潮</th>' +
        '<th>HKO 增水</th><th>模型增水</th></tr>';
      var sf = (App.forceMode === 'tide') ? null : surgeField();
      for (var q = 0; q < codes.length; q++) {
        var code = codes[q], v = lt.stations[code];
        if (v.observed_m === null || v.observed_m === undefined) continue;
        var modelTxt = '—';
        if (comparable && sf) {
          var si = hkoStationIdx(code);
          var stObj = (si >= 0 && App.model.stations[si]) ? App.model.stations[si] : null;
          if (stObj && stObj.values.length) modelTxt = stObj.values[stObj.values.length - 1].toFixed(2) + ' m';
        } else if (App.forceMode === 'tide') modelTxt = '（纯天文潮模式）';
        html += '<tr><td style="text-align:left">' + code + '</td>' +
          '<td style="text-align:center">' + v.observed_m.toFixed(2) + '</td>' +
          '<td style="text-align:center">' + (v.astro_m === null ? '—' : v.astro_m.toFixed(2)) + '</td>' +
          '<td style="text-align:center"><b>' + (v.surge_m === null ? '—' : (v.surge_m >= 0 ? '+' : '') + v.surge_m.toFixed(2)) + '</b></td>' +
          '<td style="text-align:center">' + modelTxt + '</td></tr>';
      }
      html += '</table>';
      if (!comparable) {
        html += '<span style="color:#8a5500">模型当前时刻跟 HKO 实测时刻差 ' +
          (dH === null ? '?' : dH.toFixed(1)) + ' h → 点下面「对齐到 HKO 实测时刻」再比。</span>';
      } else {
        html += '<span style="color:#0a7a3f">模型时刻已对齐 HKO 实测时刻（差 ' +
          dH.toFixed(2) + ' h），模型增水可直接比。</span>';
      }
      html += '<br><span style="color:#5a6b7d">注：本 Demo 的台风是 2026-07 的合成过程，' +
        'HKO 没有对应的实测增水；上面的增水是"抓取那一刻"的真实观测值，' +
        '每跑一次 <code>--watch</code> 会追加到 data/hko_tide_history.json，攒够就能画真实增水过程线。</span>';
    }
    if (box.innerHTML !== html) box.innerHTML = html;
  }

  /** 把起始时刻设到 HKO 实测时刻前 12.5 h（一个 M2 周期的冷启动热身），再快进过去 */
  function alignToHkoObs() {
    var lt = App.hkoTide && App.hkoTide.latest;
    if (!lt || !lt.observed_utc) { showErr('没有 HKO 实测时刻（先跑 tools/fetch_hko_tide.py）', 6000); return; }
    var tObs = Date.parse(lt.observed_utc) / 1000;
    var spin = 12.5 * 3600;
    var ep = Math.floor((tObs - spin) / 60) * 60;
    if (App.forceMode === 'tide') setForceMode('tidewind');   // 增水要 主模型 − 纯天文潮基线
    App.epoch = ep;
    if ($('startTime')) $('startTime').value = epochToInput(ep);
    rebuildModel({ epoch: ep, resetTime: true });
    showInfo('起始时刻已设到 HKO 实测时刻前 12.5 h（' + fmtAbs(ep) + ' UTC），正在快进到实测时刻…', 8000);
    fastForward(12.5, function () { updateHkoPanel(); drawMap(); updateStatus(); });
  }

  // ---------------------------------------------------------------------------
  //  风暴增水验证（2023 苏拉）：模型增水 vs 观测增水 → RMSE / r / 峰值
  // ---------------------------------------------------------------------------
  /** 站点序列在某个模型时刻（秒）的水位：线性插值 */
  function stationValueAt(st, tSec) {
    var T = st.times, V = st.values, n = T.length;
    if (!n) return null;
    if (tSec <= T[0]) return V[0];
    if (tSec >= T[n - 1]) return V[n - 1];
    var lo = 0, hi = n - 1;
    while (hi - lo > 1) { var mid = (lo + hi) >> 1; if (T[mid] <= tSec) lo = mid; else hi = mid; }
    var w = (tSec - T[lo]) / Math.max(1e-9, T[hi] - T[lo]);
    return V[lo] + w * (V[hi] - V[lo]);
  }

  /** 增水验证面板（说明 + 上次结果） */
  function updateSurgePanel() {
    var card = $('surgePanel'), box = $('surgeBody');
    if (!card || !box) return;
    var sv = App.surgeVal;
    if (!sv || !sv.cases || !sv.cases.length) { card.style.display = 'none'; return; }
    card.style.display = '';
    var cs = sv.cases[0], r = App.surgeResult;
    var html = '<b>' + cs.name + '</b>　' + (cs.note || '') +
      '<br>风场 <code>' + cs.spw + '</code>（IBTrACS 路径 → Holland → spiderweb），' +
      '起算 ' + fmtAbs(cs.epochEpoch) + ' UTC，积分 ' + cs.totalHours + ' h，' +
      '前 ' + cs.spinupHours + ' h 为冷启动，比对 '
      + cs.windowHours + ' h（' + cs.site + ' → 模型站 ' + cs.station + '）。' +
      '<br>观测增水 = （GESLA 实测水位 − 静默期均值）−（HKO 天文潮 − 静默期均值）；' +
      '模型增水 = 「天文潮+风暴增水」站点水位 − 同起算纯天文潮基线水位。' +
      '<br><span style="color:#5a6b7d">观测增水峰值 <b>' +
      (cs.obsPeak.value >= 0 ? '+' : '') + cs.obsPeak.value.toFixed(2) + ' m</b> @ ' +
      cs.obsPeak.time.slice(5, 16).replace('T', ' ') + ' UTC；' +
      'GESLA 在 08-31 16–23Z 缺测 8 h，这些时刻不计入统计。</span>';
    if (App.surgeBusy) {
      html += '<br><b style="color:#0a7a3f">正在积分…（约需 1–3 分钟，请勿切换场景）</b>';
    } else if (r) {
      html += '<br><br><b style="color:#0a7a3f">验证结果（' + r.n + ' 个有效小时）</b>' +
        '：RMSE <b>' + r.rmse.toFixed(3) + ' m</b>　r = <b>' + r.r.toFixed(3) + '</b>' +
        '　偏差 ' + (r.bias >= 0 ? '+' : '') + r.bias.toFixed(3) + ' m' +
        '<br>峰值增水：观测 <b>' + (r.obsPeak >= 0 ? '+' : '') + r.obsPeak.toFixed(2) +
        ' m</b> @ ' + r.obsPeakT + '　模型 <b>' + (r.modPeak >= 0 ? '+' : '') +
        r.modPeak.toFixed(2) + ' m</b> @ ' + r.modPeakT +
        '（峰值差 ' + (r.modPeak - r.obsPeak >= 0 ? '+' : '') +
        (r.modPeak - r.obsPeak).toFixed(2) + ' m，时差 ' +
        (r.lagHours >= 0 ? '+' : '') + r.lagHours.toFixed(1) + ' h）';
      if (r.r2 !== null && r.r2 !== undefined) {
        html += '<br><b>同口径对比</b>（观测增水扣掉逆压项 p_drop/(ρg)，与"只有风应力"的模型对齐）：' +
          'RMSE <b>' + r.rmse2.toFixed(3) + ' m</b>　r = <b>' + r.r2.toFixed(3) + '</b>' +
          '　偏差 ' + (r.bias2 >= 0 ? '+' : '') + r.bias2.toFixed(3) + ' m';
      }
      html += '<br><span style="color:#8a5500">读法：模型只含风应力、不含气压项，' +
        '而 2023 苏拉中心气压 922 hPa → 逆压抬升约 +0.9 m，观测增水里含这一块；' +
        '另外本算例是小域（北侧闭合）0.01° 网格，强离岸风时维港一带减水偏强。' +
        '所以「原始对比」r 为负、RMSE 偏大是这两个口径差异所致，' +
        '扣掉逆压后仍是负相关 → 说明减水被高估，属于已知的物理/网格局限。</span>';
    }
    if (box.innerHTML !== html) box.innerHTML = html;
    if (r) drawSurgeChart();
  }

  /** 增水过程线：观测（蓝）vs 模型（红） */
  function drawSurgeChart() {
    var cv = $('surgeCv'), r = App.surgeResult;
    if (!cv || !r) return;
    var W = Math.max(300, $('surgeBody').clientWidth || 360), H = 132;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    cv.style.width = W + 'px'; cv.style.height = H + 'px';
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    var mL = 34, mR = 8, mT = 16, mB = 20, pw = W - mL - mR, ph = H - mT - mB;
    var hs = r.hours, ymin = 0, ymax = 0.1, i;
    for (i = 0; i < hs.length; i++) {
      var o = r.obs[i], m = r.model[i];
      if (o !== null && o !== undefined) { if (o < ymin) ymin = o; if (o > ymax) ymax = o; }
      if (m !== null && m !== undefined) { if (m < ymin) ymin = m; if (m > ymax) ymax = m; }
    }
    var pad = Math.max(0.05, (ymax - ymin) * 0.15);
    ymin -= pad; ymax += pad;
    var h0 = hs[0], h1 = hs[hs.length - 1];
    var X = function (h) { return mL + (h - h0) / Math.max(1, h1 - h0) * pw; };
    var Y = function (v) { return mT + ph - (v - ymin) / (ymax - ymin) * ph; };
    ctx.fillStyle = '#fbfdff'; ctx.fillRect(mL, mT, pw, ph);
    ctx.strokeStyle = '#e4ebf2'; ctx.lineWidth = 1;
    ctx.font = '10px monospace'; ctx.fillStyle = '#5a6b7d';
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (i = 0; i <= 2; i++) {
      var vv = ymin + (ymax - ymin) * i / 2, yy = Y(vv);
      ctx.beginPath(); ctx.moveTo(mL, yy); ctx.lineTo(mL + pw, yy); ctx.stroke();
      ctx.fillText(vv.toFixed(1), mL - 4, yy);
    }
    if (ymin < 0 && ymax > 0) {
      ctx.strokeStyle = '#b9c4d0'; ctx.beginPath();
      ctx.moveTo(mL, Y(0)); ctx.lineTo(mL + pw, Y(0)); ctx.stroke();
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for (i = 0; i <= 4; i++) {
      var hh = h0 + (h1 - h0) * i / 4;
      ctx.fillText('+' + hh.toFixed(0) + 'h', X(hh), mT + ph + 4);
    }
    function line(arr, color, dash) {
      ctx.save();
      ctx.strokeStyle = color; ctx.lineWidth = 1.6;
      if (dash) ctx.setLineDash(dash);
      ctx.beginPath();
      var started = false;
      for (var k = 0; k < hs.length; k++) {
        var v = arr[k];
        if (v === null || v === undefined) { started = false; continue; }
        var x = X(hs[k]), y = Y(v);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    }
    line(r.obs, '#1f5fbf', null);
    if (r.ib) {
      var corr = [];
      for (i = 0; i < r.obs.length; i++) {
        corr.push((r.obs[i] === null || r.obs[i] === undefined || r.ib[i] === null || r.ib[i] === undefined)
          ? null : r.obs[i] - r.ib[i]);
      }
      line(corr, '#1a8f4a', [4, 3]);
    }
    line(r.model, '#c0392b', null);
    ctx.font = '10px "Microsoft YaHei", sans-serif';
    ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    ctx.fillStyle = '#1f5fbf'; ctx.fillText('观测增水', mL + 4, mT - 7);
    ctx.fillStyle = '#1a8f4a'; ctx.fillText('观测−逆压', mL + 62, mT - 7);
    ctx.fillStyle = '#c0392b'; ctx.fillText('模型增水', mL + 132, mT - 7);
  }

  /** 「运行增水验证」：换 saola2023 风场 → 起算点设到风场首时刻 → 积分满窗口 → 算指标 */
  function runSurgeValidation() {
    var sv = App.surgeVal;
    if (!sv || !sv.cases || !sv.cases.length) { showErr('没有风暴增水验证数据（data/surge_validation.json）', 7000); return; }
    if (App.surgeBusy) return;
    var cs = sv.cases[0];
    App.surgeBusy = true; App.surgeResult = null; updateSurgePanel();
    showInfo('正在载入 2023 苏拉风场并对「天文潮+风暴增水」积分 ' + cs.totalHours +
      ' h（约 1–3 分钟，请勿切换场景）…', 0);
    DataLoader.store.loadText(cs.spw).then(function (txt) {
      App.epoch = cs.epochEpoch;
      if ($('startTime')) $('startTime').value = epochToInput(App.epoch);
      if (!loadSpwText(txt, cs.spw.split('/').pop())) {
        App.surgeBusy = false; updateSurgePanel(); return;
      }
      if (App.forceMode !== 'tidewind') { App.forceMode = 'tidewind'; updateForceSeg(); }
      rebuildForForcing();
      updateForceNote(); updateStatus(); updateTimeline(); drawMap();
      fastForward(cs.totalHours, function () {
        App.surgeBusy = false;
        App.surgeResult = computeSurgeMetrics(cs);
        updateSurgePanel();
        if (App.surgeResult) {
          var r = App.surgeResult;
          showInfo('增水验证完成：RMSE ' + r.rmse.toFixed(3) + ' m，r = ' + r.r.toFixed(3) +
            '，峰值 观测 ' + r.obsPeak.toFixed(2) + ' / 模型 ' + r.modPeak.toFixed(2) + ' m', 9000);
        } else showErr('增水验证未能取到模型/观测序列（站点或模式不对）', 8000);
      });
    }).catch(function (e) {
      App.surgeBusy = false; updateSurgePanel();
      showErr('载入风场失败：' + (e && e.message ? e.message : e), 9000);
    });
  }

  /** 用模型站点序列 + 观测增水参考序列算指标 */
  function computeSurgeMetrics(cs) {
    var m = App.model, b = App.modelBase;
    if (!m || !b) return null;
    var all = allStations(), k = -1;
    for (var i = 0; i < all.length; i++) if (all[i].id === cs.station) { k = i; break; }
    if (k < 0 || !m.stations[k] || !b.stations[k]) return null;
    var sm = m.stations[k], sb = b.stations[k];
    var h0 = cs.spinupHours, h1 = cs.totalHours;
    var hours = [], obs = [], mod = [], ib = [], pairs = [], pairs2 = [];
    var wf = App.windField, stIdx = all[k].idx;
    for (var h = h0; h <= h1; h++) {
      var t = h * 3600;
      var vm = stationValueAt(sm, t), vb = stationValueAt(sb, t);
      var mm = (vm === null || vb === null) ? null : (vm - vb);
      var oo = (cs.obsSurge && cs.obsSurge[h] !== undefined) ? cs.obsSurge[h] : null;
      // 逆压效应（诊断）：η_IB = p_drop / (ρ·g)
      var pd = (wf && wf.pdropAt) ? wf.pdropAt(App.grid, stIdx, App.epoch + t) : NaN;
      var ibv = isFinite(pd) ? pd / (1025 * 9.81) : null;
      hours.push(h); obs.push(oo); mod.push(mm); ib.push(ibv);
      if (oo !== null && mm !== null) {
        pairs.push([h, oo, mm]);
        if (ibv !== null) pairs2.push([h, oo - ibv, mm]);   // 扣掉逆压后再比（同"只有风应力"的口径）
      }
    }
    function stats(ps) {
      var n = ps.length, so = 0, smm = 0, q;
      for (q = 0; q < n; q++) { so += ps[q][1]; smm += ps[q][2]; }
      var mo = so / n, mmn = smm / n, se = 0, a = 0, bnorm = 0, onorm = 0;
      for (q = 0; q < n; q++) {
        var d1 = ps[q][1] - mo, d2 = ps[q][2] - mmn;
        se += (d2 - d1) * (d2 - d1); a += d1 * d2; bnorm += d1 * d1; onorm += d2 * d2;
      }
      var best = -1e9, at = ps[0][0], bestM = -1e9, atM = ps[0][0];
      for (q = 0; q < n; q++) {
        if (ps[q][1] > best) { best = ps[q][1]; at = ps[q][0]; }
        if (ps[q][2] > bestM) { bestM = ps[q][2]; atM = ps[q][0]; }
      }
      return { n: n, rmse: Math.sqrt(se / n),
        r: (bnorm > 0 && onorm > 0) ? a / Math.sqrt(bnorm * onorm) : 0,
        bias: mmn - mo, obsPeak: best, obsPeakH: at, modPeak: bestM, modPeakH: atM,
        lag: atM - at };
    }
    if (pairs.length < 12) return null;
    var S = stats(pairs);
    var S2 = (pairs2.length >= 12) ? stats(pairs2) : null;
    return {
      n: S.n, rmse: S.rmse, r: S.r, bias: S.bias,
      obsPeak: S.obsPeak, modPeak: S.modPeak,
      obsPeakT: 't=+' + S.obsPeakH + ' h', modPeakT: 't=+' + S.modPeakH + ' h',
      lagHours: S.lag,
      n2: S2 ? S2.n : 0, rmse2: S2 ? S2.rmse : null, r2: S2 ? S2.r : null,
      bias2: S2 ? S2.bias : null,
      hours: hours, obs: obs, model: mod, ib: ib
    };
  }

  /** 当前分潮数据：cells + 驱动清单（扩大域是 32 个分潮，不能只传 cells） */
  function curTideSpec(cells) {
    var m = App.model;
    var o = {}, n = m.consNames, w = m.consOmega;
    for (var q = 0; q < n.length; q++) o[n[q]] = w[q] * 180 / Math.PI * 3600;
    return { cells: cells || JSON.parse(JSON.stringify(m.bndCells)),
             constituents: { names: n.slice(), omega_deg_per_hour: o } };
  }

  function onTideLoaded(tide) {
    var m = App.model;
    $('stTideSrc').textContent = (tide.format === 'delft_bc' ? 'Delft 天文潮边界 ' + m.K + ' 分潮' :
      tide.format === 'delft3d' ? 'Delft3D 导出' :
      tide.format === 'manual' ? '手动输入' : 'Delft3D 文本表') + ' / ' + m.nBnd + ' 点';
    $('ftTide').textContent = tide.notes.length ? '识别说明：' + tide.notes.join('；') : '数据格式：' + tide.format;
    if (App.grid && App.grid.nonUniform && m.K > 4) {
      $('ftTide').textContent += '；页面只能在 4 个主要分潮上编辑，其余 ' + (m.K - 4) + ' 个次要分潮保持原值';
    }
    // 把分潮值填进编辑面板（如果正在编辑）
    if (App.selectedBnd >= m.nBnd) App.selectedBnd = -1;
    if (App.selectedBnd < 0) $('editPanel').classList.remove('show');
    if (App.selectedBnd >= 0) buildEditRows();
  }

  /** 紧凑模式（手机 / 窄窗 / 矮横屏）：与 CSS 里的断点保持一致 */
  function isCompact() {
    return window.matchMedia
      ? window.matchMedia('(max-width:1023px), (max-height:599px)').matches
      : (window.innerWidth <= 1023 || window.innerHeight <= 599);
  }
  /** 矮横屏：右侧面板是底部抽屉（默认收起） */
  function isDrawer() {
    return window.matchMedia
      ? window.matchMedia('(orientation:landscape) and (max-height:599px)').matches
      : (window.innerWidth > window.innerHeight && window.innerHeight <= 599);
  }

  function resize() {
    if (!App.renderer) return;
    var wrap = $('mapwrap');
    // 内边距按实际样式取（桌面 12+12=24，窄屏 8+8=16）
    var st = window.getComputedStyle(wrap);
    var padX = (parseFloat(st.paddingLeft) || 0) + (parseFloat(st.paddingRight) || 0);
    var avail = Math.max(160, wrap.clientWidth - padX);
    // 窄屏才限高：保证「主图 + 时间轴」留在视口里；桌面传 0 → 行为与改动前一致
    var maxH = 0;
    if (isCompact()) {
      var chrome = 0, hd = document.querySelector('header');
      if (hd) chrome += hd.offsetHeight;
      var tl = $('timeline'); if (tl) chrome += tl.offsetHeight + 12;
      var lg = $('legend'); if (lg && lg.offsetHeight) chrome += 28;
      var ft = document.querySelector('footer');
      if (ft && ft.offsetHeight) chrome += ft.offsetHeight;
      chrome += 40;                       // 卡片上下内边距 + 外边距余量
      maxH = Math.max(120, window.innerHeight - chrome);
    }
    App.renderer.resize(avail, { maxH: maxH });
    fitSideCanvases();
    App.lastChartDraw = 0;
  }

  /** 右侧面板里的 canvas 按剩余高度自适应，把空间填满 */
  function fitSideCanvases() {
    var i, el, st, other;
    // 窄屏：面板是自动高度（堆叠 / 抽屉），"剩余高度"没有意义 → 给固定高度，
    // 否则 pane.clientHeight 与 tsHeight 互相依赖会一路缩到最小值 170
    if (isCompact()) {
      App.tsHeight = 190;
      var p0 = $('tabCotidal');
      App.cotSize = { w: Math.max(200, (p0 && p0.clientWidth ? p0.clientWidth : 320) - 24), h: 230 };
      return;
    }
    var pane = $('tabStation'), cv = $('tsChart');
    if (pane && cv && !pane.hidden && pane.clientHeight > 0) {
      other = 0;
      for (i = 0; i < pane.children.length; i++) {
        el = pane.children[i];
        if (el === cv) continue;
        st = window.getComputedStyle(el);
        other += el.offsetHeight + (parseFloat(st.marginTop) || 0) + (parseFloat(st.marginBottom) || 0);
      }
      App.tsHeight = Math.max(170, Math.min(560, pane.clientHeight - other - 8));
    }
    var pane2 = $('tabCotidal'), cv2 = $('cotChart');
    if (pane2 && cv2 && !pane2.hidden && pane2.clientHeight > 0) {
      other = 0;
      for (i = 0; i < pane2.children.length; i++) {
        el = pane2.children[i];
        if (el === cv2) continue;
        st = window.getComputedStyle(el);
        other += el.offsetHeight + (parseFloat(st.marginTop) || 0) + (parseFloat(st.marginBottom) || 0);
      }
      App.cotSize = {
        w: Math.max(200, pane2.clientWidth - 24),
        h: Math.max(200, pane2.clientHeight - other - 8)
      };
    }
  }

  // ---------------------------------------------------------------------------
  //  时间轴回看：正在看的那一帧
  // ---------------------------------------------------------------------------
  /** 当前该显示哪一份 η 场（实时 = 模型当前；回看 = 快照） */
  function viewEta() {
    var s = App.model.snap;
    if (App.replayIdx >= 0 && s && App.replayIdx < s.count) return s.etaAt(App.replayIdx);
    return App.model.eta;
  }
  /** 当前该显示的模拟时刻（秒） */
  function viewTime() {
    var s = App.model.snap;
    if (App.replayIdx >= 0 && s && App.replayIdx < s.count) return s.timeAt(App.replayIdx);
    return App.model.t;
  }

  // ---------------------------------------------------------------------------
  //  主循环
  // ---------------------------------------------------------------------------
  function loop(ts) {
    if (App.playing && !App.editMode && !App.modalOpen && App.model && !App.model.frozen) {
      App.model.advance(App.stepsPerFrame);
      if (App.modelBase && !App.modelBase.frozen) App.modelBase.advance(App.stepsPerFrame);
      App.surge = null;
    }
    // 不管冻结是在 loop 里还是别处发生的，只要发现就被处理一次（暂停 + 明确报错）
    if (App.model && App.model.frozen && !App._frozenShown) {
      App._frozenShown = true;
      onModelFrozen(App.model);
    }
    drawMap();
    if (ts - App.lastChartDraw > 100) {
      if (App.tab === 'station') drawStationChart(); else drawCotidalChart();
      updateValMetrics();
      updateStatus();
      updateTimeline();
      App.lastChartDraw = ts;
    }
    requestAnimationFrame(loop);
  }

  /** 模型被冻结（连续 NaN）时的处理：暂停 + 明确错误，不静默、不留白画布 */
  function onModelFrozen(m) {
    App.playing = false;
    if ($('btnPlay')) $('btnPlay').textContent = '▶ 播放';
    if (App._errTimer) { clearTimeout(App._errTimer); App._errTimer = 0; }
    showErr('数值不稳定：' + (m.frozenReason || '出现非有限值') +
      '\n已回退到最后一张正常的场并暂停。可以：点「重置」重来，或把速度调低（1×）再播放；' +
      '若仍复现，说明风场/边界数据或 dt 需要检查。');
    if ($('stSolve')) $('stSolve').textContent += ' ❄已冻结';
  }

  /**
   * 增水场（只在"天文潮+风暴增水"模式下有定义）：surge = η_main − η_base
   * 结果缓存到 App.surge（长度 n 的 Float32Array），每帧最多算一次。
   */
  function surgeField() {
    if (App.forceMode === 'tide') return null;
    if (App.forceMode === 'tidewind') {
      if (!App.modelBase) return null;
      if (App.modelBase.eta.length !== App.model.eta.length) return null;   // 不同步时不硬算
    }
    if (App.surge) return App.surge;
    var m = App.model, b = App.modelBase, n = m.n;
    var arr = new Float32Array(n);
    var mx = 0, mi = -1;
    for (var i = 0; i < n; i++) {
      if (!m.wet[i]) continue;
      var e = m.eta[i], eb;
      if (App.forceMode === 'wind') eb = 0; else eb = b.eta[i];
      var d = e - eb;
      arr[i] = d;
      if (d > mx) { mx = d; mi = i; }
    }
    App.surge = arr;
    App.surgeMax = mx; App.surgeIdx = mi;
    return arr;
  }

  /**
   * 当前显示时刻的 10 m 风 (u,v) 场 —— 给风场箭头用，**和求解器走同一个 WindField.at()**。
   *   · 时段内：相邻两层线性插值（和计算完全一致）
   *   · 时段外：首/末层 **乘衰减因子 decay**（exp(-Δt/τ)）；decay=0 → 全 0 风场
   * 以前这里直接返回首/末层常值，所以 27 日的箭头跟 26 日末刻一模一样（越界冻结）。
   * 现在箭头会随时间衰减、变短、最终消失，跟计算里的风应力是同一个数。
   */
  function windUVAt(tSim) {
    if (!windReady()) return null;
    var tAbs = App.epoch + (isFinite(tSim) ? tSim : 0);
    var wf = App.windField.at(App.grid, tAbs);
    if (!wf) return null;
    var dec = (wf.decay === undefined || !isFinite(wf.decay)) ? 0 : wf.decay;
    var n = App.grid.nx * App.grid.ny;
    if (!App._au || App._au.length !== n) { App._au = new Float64Array(n); App._av = new Float64Array(n); }
    if (wf.uniform) {
      var sc = (dec >= 1) ? 1 : dec;
      for (var q = 0; q < n; q++) { App._au[q] = sc * wf.u[q]; App._av[q] = sc * wf.v[q]; }
      return { u: App._au, v: App._av, step: wf.step, frac: 0,
               out: wf.out || null, outHours: wf.outHours || 0, decay: dec };
    }
    var fr = isFinite(wf.frac) ? wf.frac : 0;
    var u0 = wf.u0, u1 = wf.u1, v0 = wf.v0, v1 = wf.v1;
    for (var i = 0; i < n; i++) {
      App._au[i] = u0[i] + fr * (u1[i] - u0[i]);
      App._av[i] = v0[i] + fr * (v1[i] - v0[i]);
    }
    return { u: App._au, v: App._av, step: wf.step, frac: fr, out: null, outHours: 0, decay: 1 };
  }

  function mapState() {
    surgeField();
    var winfo = null;
    if (App.showWindArrows && windReady()) {
      var tV = viewTime();
      var uv = windUVAt(tV), wi = windInfoAt(tV);
      if (uv && wi) {
        winfo = { u: uv.u, v: uv.v, step: uv.step, frac: uv.frac,
                  eyeLon: wi.eyeLon, eyeLat: wi.eyeLat,          // 越界时是 null → 不画台风眼
                  out: wi.out, outHours: wi.outHours, decay: wi.decay,
                  t0: wi.t0, t1: wi.t1, inWindow: wi.inWindow, eyeTime: tV };
      }
    }
    return {
      eta: viewEta(), mode: App.mode, basemap: App.basemap,
      // 干格掩膜（只影响绘制：干格画斜纹灰）。回看快照时用的是"当前"干格分布 —— 快照里
      // 没存 dryFlag（省内存），这和站点曲线/同潮图一样属于"以最新状态为准"的近似。
      dry: (App.wetDryOn && App.model && App.model.dryFlag) ? App.model.dryFlag : null,
      stations: allStations(), selectedStation: App.selectedStation,
      editMode: App.editMode,
      bndCells: App.model.bndCells, selectedBnd: App.selectedBnd,
      surgeIdx: (App.forceMode === 'tide') ? -1 : App.surgeIdx,
      surgeMax: App.surgeMax,
      wind: winfo
    };
  }

  /** 「显示风场箭头」开关（只影响主图绘制，不改任何计算） */
  function setWindArrows(on) {
    App.showWindArrows = !!on;
    var b = $('btnWindArrow');
    if (b) b.classList.toggle('on', App.showWindArrows);
    updateWindLegend();
    App.lastChartDraw = 0;
    drawMap();
  }

  /**
   * 风场箭头图例：10 / 20 m/s 两支基准箭头 + 当前风场起止时间 + 当前时刻是否在风场范围内。
   * 越界时这一行直接写「风场已结束（无风场强迫）· 越界多少小时 · 衰减因子」，箭头同时淡出。
   * 画布（基准箭头）只在相关参数变化时重画；文字每帧算，内容没变就不动 DOM。
   */
  function updateWindLegend() {
    var box = $('windLegend');
    if (!box) return;
    var on = !!App.showWindArrows && windReady();
    box.style.display = on ? 'flex' : 'none';
    if (!on) { App._windLegendKey = ''; App._windLegendTxt = ''; return; }
    var pxPerMs = (App.renderer && App.renderer.windPxPerMs) || 1.15;
    var key = 'k' + pxPerMs;
    if (App._windLegendKey !== key) {
      App._windLegendKey = key;
      if (MapRender.drawWindLegend) {
        MapRender.drawWindLegend($('windLegendCv'), { pxPerMs: pxPerMs, refs: [10, 20] });
      }
    }
    var lbl = $('windLegendLabel');
    if (!lbl) return;
    var head = '风场箭头（每 ' + ((App.renderer && App.renderer.windStride) || 5) +
      ' 格一个，半透明，只画海域湿格）';
    var wi = windInfoAt(viewTime());
    var txt = head;
    if (wi) {
      var win = '风场 ' + fmtAbs(wi.t0) + ' → ' + fmtAbs(wi.t1) + ' UTC';
      if (!wi.out) {
        txt += '\n' + win + '\n✔ 当前时刻在风场范围内（第 ' + (wi.idx + 1) + '/' + wi.n + ' 层）';
      } else {
        txt += '\n' + win + '\n⛔ 风场已结束（无风场强迫）· 越界 ' + wi.outHours.toFixed(1) +
          ' h · 衰减因子 ' + wi.decay.toFixed(3) + (wi.decay <= 0 ? ' → 无风' : '');
      }
    }
    if (txt === App._windLegendTxt) return;
    App._windLegendTxt = txt;
    var parts = txt.split('\n');
    lbl.innerHTML = parts[0] +
      (parts[1] ? '<br>' + parts[1] : '') +
      (parts[2] ? '<br><span style="color:' + (wi && wi.out ? '#a32' : '#0a7a3f') + '">' +
        parts[2] + '</span>' : '');
  }

  // ---------------------------------------------------------------------------
  //  时间轴（回溯）
  // ---------------------------------------------------------------------------
  /** 模拟时刻 t（秒，相对起点）→ 绝对时刻（秒 since 1970） */
  function absTime(t) { return App.epoch + t; }

  /**
   * 绝对时刻（秒）→ 'MM-DD HH:MM'（**UTC**）。
   * 全工程统一 UTC：.spw 的 TIME 行、tytrack 的 dateUTC 列、边界分潮的迟角 φ
   * 都是 UTC 基准，界面再按本地时区显示只会造成"差 8 小时"的对不上。
   */
  function fmtAbs(sec) {
    var d = new Date(sec * 1000);
    return pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' ' +
      pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
  }

  /** 模拟时刻（相对起点）的显示文本 */
  function fmtTime(t) {
    var d = Math.floor(t / 86400);
    return fmtAbs(absTime(t)) + (d > 0 ? '（第 ' + (d + 1) + ' 天）' : '');
  }

  /** "现在"截断到整点（UTC）—— 「现在」按钮用 */
  function nowEpoch() {
    var d = new Date();
    d.setUTCMinutes(0, 0, 0);
    return Math.floor(d.getTime() / 1000);
  }

  /**
   * 默认起始时刻：**风场在场就直接对齐风场首时刻**。
   * 以前这里取"现在"，而 noul2026 的风场从 2026-07-25T00:00Z 起（页面默认 07-19 那会儿
   * 差了一周），一开局就落在风场时段外，风被静默 clamp 成首层常值 —— 这就是
   * "日期与风场时间基准错位"。现在只要风场载入了，起点就跟着风场走。
   */
  function defaultEpoch() {
    if (windReady()) return App.windField.t0;
    return nowEpoch();
  }

  /** 秒 → datetime-local 的 value（**UTC** yyyy-MM-ddTHH:MM，与输入框旁的 "UTC" 标注一致） */
  function epochToInput(sec) {
    var d = new Date(sec * 1000);
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate())
      + 'T' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
  }

  /** datetime-local 的 value → 秒（按 **UTC** 解析：输入框里写的时刻就是 UTC 时刻） */
  function inputToEpoch(v) {
    if (!v) return null;
    var p = v.split('T');
    if (p.length !== 2) return null;
    var ymd = p[0].split('-'), hm = p[1].split(':');
    var s = Date.UTC(+ymd[0], +ymd[1] - 1, +ymd[2], +hm[0], +hm[1] || 0, 0) / 1000;
    return isFinite(s) ? s : null;
  }

  /** 改起始时刻：重建模型（潮波相位跟着平移，必须重新积分） */
  function setEpoch(sec) {
    if (sec === null || !isFinite(sec)) return;
    App.epoch = sec;
    $('startTime').value = epochToInput(sec);
    rebuildModel({ epoch: sec, resetTime: true });
    App.lastChartDraw = 0;
  }

  function updateTimeline() {
    var s = App.model.snap, r = $('tlRange');
    if (!s || !r) return;
    var max = Math.max(0, s.count - 1);
    if (r.max !== String(max)) r.max = String(max);
    var isReplay = App.replayIdx >= 0 && App.replayIdx < s.count;
    var val = isReplay ? App.replayIdx : max;
    if (r.value !== String(val)) r.value = String(val);
    var t = viewTime();
    if (isReplay) {
      var dtH = (t - App.model.t) / 3600;
      $('tlInfo').textContent = fmtTime(t) + ' 回看 ' + dtH.toFixed(1) + ' h';
    } else {
      $('tlInfo').textContent = fmtTime(t) + '（实时）';
    }
    $('btnLive').disabled = !isReplay;
    $('btnResumeHere').disabled = !isReplay;
  }

  function setReplay(idx) {
    App.replayIdx = idx;
    if (idx >= 0) setPlaying(false);          // 回看时暂停，避免画面跳动
    App.lastChartDraw = 0;
  }

  /** 把模型退回到当前回看的那个快照，并以它为起点继续积分 */
  function resumeFromReplay() {
    var s = App.model.snap, idx = App.replayIdx;
    if (idx < 0 || !s) return false;
    if (!s.restore(App.model, idx)) return false;
    var t = App.model.t;
    // 站点记录也要回退，否则时间序列会不单调
    App.model.stations.forEach(function (st) {
      while (st.times.length && st.times[st.times.length - 1] > t) { st.times.pop(); st.values.pop(); }
    });
    // 全场调和分析是增量累积的，回退后要从这个时刻重新累积
    if (App.model.spatial) App.model.spatial.reset(t + 2 * 3600);
    App.replayIdx = -1;
    setPlaying(true);
    App.lastChartDraw = 0;
    return true;
  }

  // ---------------------------------------------------------------------------
  //  同潮图
  // ---------------------------------------------------------------------------
  function drawCotidalChart() {
    var cv = $('cotChart'), pane = $('tabCotidal');
    if (!cv || !pane || pane.hidden) return;
    // 全场 marching squares + 9×9 求解都不便宜，同潮图 500 ms 刷一次就够
    var now = performance.now();
    if (now - App.cotAt < 500) return;
    App.cotAt = now;
    var sp = App.model.spatial;
    // 解算结果缓存：统计样本数没变就不用重解
    var skey = sp ? (sp.count + ':' + sp.epoch) : 'na';
    if (skey !== App.cotSolKey) { App.cotSolKey = skey; App.cotSol = sp ? sp.solve() : null; }
    var sol = App.cotSol;
    var W = Math.max(200, pane.clientWidth - 24);
    // 高度按网格比例算（50:31），再留出 6+20 的图例位置，这样图像正好撑满画布
    var H = Math.round((W - 12) * App.grid.ny / App.grid.nx) + 26;
    MapRender.drawCotidal(cv, { grid: App.grid, sol: sol, k: App.cotK, width: W, height: H,
                                reason: sol && sol.reason });
    // 四分潮缩略同潮图（2×2）
    var miniCv = document.querySelectorAll('#cotMinis canvas');
    var mw = Math.round((W - 6) / 2);
    var mh = Math.round((mw - 12) * App.grid.ny / App.grid.nx) + 10;
    for (var mk = 0; mk < miniCv.length; mk++) {
      MapRender.drawCotidal(miniCv[mk], {
        grid: App.grid, sol: sol, k: mk, width: mw, height: mh, legend: false,
        reason: sol && sol.reason
      });
    }

    var info;
    if (sol && sol.ok) {
      var amax = 0, amin = 1e9;
      for (var i = 0; i < App.grid.n; i++) {
        if (!App.grid.wet[i]) continue;
        var a = sol.A[i * 4 + App.cotK];
        if (a > amax) amax = a;
        if (a < amin) amin = a;
      }
      info = CONST[App.cotK] + ' 全场振幅 ' + amin.toFixed(2) + ' ~ ' + amax.toFixed(2) + ' m；' +
        '统计 ' + sol.count + ' 个采样 / ' + sol.spanHours.toFixed(1) + ' h。' +
        (sol.spanHours < 36 ? ' 记录偏短，振幅还没收敛，建议再快进。' : '');
    } else {
      info = (sol && sol.reason ? sol.reason : '全场调和分析样本不足（当前 ' + (sp ? sp.count : 0) + ' 个）。') +
        '　提示：点「观测点 η(t)」页里的"快进 1 天"可以快速积累。';
    }
    $('cotInfo').textContent = info;

    // 四分潮振幅对比表（数据没变就不重画，避免每 100 ms 刷 DOM）
    var key = sol && sol.ok ? (sol.count + ':' + App.cotK) : 'na';
    if (key !== App.cotTableKey) {
      App.cotTableKey = key;
      fillCotTable(sol);
    }
  }

  /** 同潮图下方的四分潮振幅统计 */
  function fillCotTable(sol) {
    var box = $('cotTable');
    if (!sol || !sol.ok) { box.innerHTML = ''; return; }
    var html = '<table>';
    for (var k = 0; k < 4; k++) {
      var sum = 0, mx = 0, cnt = 0;
      for (var i = 0; i < App.grid.n; i++) {
        if (!App.grid.wet[i]) continue;
        var a = sol.A[i * 4 + k];
        sum += a; cnt++;
        if (a > mx) mx = a;
      }
      html += '<tr' + (k === App.cotK ? ' class="on"' : '') + '>' +
        '<td>' + CONST[k] + '</td>' +
        '<td>平均 ' + (cnt ? sum / cnt : 0).toFixed(2) + ' m</td>' +
        '<td>最大 ' + mx.toFixed(2) + ' m</td></tr>';
    }
    html += '</table>';
    box.innerHTML = html;
  }

  function drawMap() {
    App.renderer.draw(mapState());
  }

  /**
   * 径流分摊说明（状态栏下方小字 + 滑块 tooltip）：每个源点一行「名称 权重% → Q m³/s」。
   * 干出的源点会标「未注入」（求解器此时跳过它，等恢复湿后自动接着补）。
   * 内容没变就不动 DOM（每 100 ms 会被 updateStatus 调一次）。
   */
  function updateRunoffNote() {
    var info = App.runoffInfo, sl = $('runoffQ'), box = $('runoffNote');
    var lines = [];
    if (!App.runoffCfg || !info || !info.sources || !info.sources.length) {
      lines.push(App.runoffNote || '径流源点表未载入（data/runoff_sources.json）');
    } else {
      lines.push('径流（虚拟补偿）' + App.runoffQ.toFixed(0) + ' m³/s ÷ ' + info.sources.length +
        ' 源点，按权重分摊（权重来自 data/runoff_sources.json，可编辑）：');
      for (var q = 0; q < info.sources.length; q++) {
        var x = info.sources[q];
        lines.push('　' + x.name + ' ' + (x.weight * 100).toFixed(0) + '% → ' +
          (App.runoffQ * x.weight).toFixed(0) + ' m³/s' +
          (x.dry ? '（当前干出，未注入）' : '') +
          ((x.lon !== null && x.lon !== undefined)
            ? '　' + x.lon.toFixed(2) + '°E ' + x.lat.toFixed(2) + '°N' : '') +
          '  h₀=' + x.depth.toFixed(1) + ' m');
      }
    }
    var txt = lines.join('\n');
    if (sl && sl.title !== txt) sl.title = txt;
    if (box) {
      var key = txt + '|' + App.runoffQ;
      if (App._runoffNoteKey !== key) { App._runoffNoteKey = key; box.textContent = txt; }
    }
  }

  function updateStatus() {
    var m = App.model, t = viewTime();
    $('stTime').textContent = fmtTime(t) + '  t=' + (t / 3600).toFixed(2) + ' h';
    $('stStep').textContent = m.steps + ' 步 / Δt=' + m.dt + ' s（子步 ×' + (m.substepsLast || 1) +
      (m.nsubFlips ? '，跳档 ' + m.nsubFlips + ' 次' : '') + '）';
    $('stCFL').textContent = m.cfl.toFixed(3) + '（Δt 上限 ' + m.dtCFL.toFixed(1) + ' s）';
    $('stGrid').textContent = m.nx + '×' + m.ny + ' / Δx=' + m.dx.toFixed(0) + 'm Δy=' + m.dy.toFixed(0) + 'm';
    $('stDiag').textContent = m.maxAbsEta.toFixed(2) + ' m / ' + m.maxAbsU.toFixed(2) + ' m/s';
    // 复杂方程：粘性/对流/风 + 数值保护计数
    var sb = $('stSolve');
    if (sb) {
      var wtag;
      if (!m.windOn) wtag = '风✘';
      else if (m.windStressOn === false) wtag = '风✘(越界已归零)';
      else if (m.windOut) wtag = '风✔(越界衰减×' + (m.windDecay === undefined ? 0 : m.windDecay).toFixed(3) + ')';
      else wtag = '风✔';
      sb.textContent = (m.advection ? '对流✔ ' : '对流✘ ') + (m.viscosity ? 'ν=' + m.viscosity + ' ' : 'ν✘ ') +
        (m.wetDryOn ? '干湿✔' + ((m.dryFrac || 0) * 100).toFixed(1) + '% ' : '干湿✘ ') +
        wtag + ' NaN=' + (m.nanTotal || 0) + (m.frozen ? ' ❄冻结' : '');
    }
    // ---- 干湿格点 / 径流（v2 新增状态行）----
    var sd = $('stWetDry');
    if (sd) {
      sd.textContent = !m.wetDryOn
        ? '关（退回老判据 h>hmin=' + m.hmin + ' m）'
        : '滞回 h_dry=' + m.hDry + ' / h_wet=' + m.hWet + ' m · 干格 ' + m.dryCount +
          '（' + ((m.dryFrac || 0) * 100).toFixed(2) + '%）· 翻转 ' + m.dryFlips +
          ' · min h=' + (m.minH || 0).toFixed(2) + ' m';
    }
    var sn = $('stNorth');
    if (sn) {
      var ni = m.northInfo ? m.northInfo() : null;
      if (!ni || !ni.n) sn.textContent = '关（旧版闭合墙，northBC=' + m.northBC + '）';
      else {
        sn.textContent = '上游水位边界 ' + ni.n + ' 格 · η_river=' + ni.eta + ' m · τ=' + ni.tau +
          ' s · 净注入 ' + (ni.injected / 1e6).toFixed(1) + '×10⁶ m³';
        sn.title = '补进来 ' + (ni.into / 1e6).toFixed(1) + '×10⁶ m³ / 抽出去 ' +
          (ni.out / 1e6).toFixed(1) + '×10⁶ m³（净 ' + (ni.injected / 1e6).toFixed(1) +
          '×10⁶ m³）。格点表见网格 JSON 的 north_head（tools/patch_north_head.py）';
      }
    }
    var sr = $('stRunoff');
    if (sr) {
      var ri = App.runoffInfo;
      if (!App.runoffCfg || !ri || !ri.sources || !ri.sources.length) sr.textContent = '—（源点表未载入）';
      else {
        sr.textContent = App.runoffQ.toFixed(0) + ' m³/s（' + ri.sources.length + ' 源点，已注入 ' +
          (m.runoffInjected / 1e6).toFixed(2) + '×10⁶ m³' +
          (m.runoffSkipped ? '，干格跳过 ' + m.runoffSkipped + ' 次' : '') + '）';
        sr.title = '各源点分摊：' + ri.sources.map(function (x) {
          return x.name + ' ' + (x.weight * 100).toFixed(0) + '% = ' + (App.runoffQ * x.weight).toFixed(0) +
            ' m³/s' + (x.dry ? '(干出)' : '');
        }).join('，');
      }
    }
    // ---- HKO 面板 / 增水验证面板（模型时刻一变就要跟着更新）+ 风场时段 ----
    updateHkoPanel();
    updateSurgePanel();
    updateWindNote();
    updateRunoffNote();
    updateLegendText(false);        // 干格数变了就更新图例文字（没变不动 DOM）
    if (App.showWindArrows && windReady()) updateWindLegend();   // 图例里的"在不在范围内"跟着时钟走
    var sw = $('stWind');
    var wi = windInfoAt(t);
    if (sw) {
      sw.textContent = wi
        ? (fmtAbs(wi.t0) + ' → ' + fmtAbs(wi.t1) + ' UTC（' + (wi.spanHours / 24).toFixed(2) +
           ' 天 / ' + wi.n + ' 层）')
        : '—（未载入）';
    }
    var sww = $('stWindWarn');
    if (sww) {
      if (wi && wi.out) {
        sww.style.display = 'block';
        sww.textContent = windOutText(wi) + '　→ 点「对齐到风场时间」';
      } else if (wi) {
        // 在范围内也显式写一行，别让人猜"现在到底有没有风场强迫"
        sww.style.display = 'block';
        sww.style.color = '#0a7a3f';
        sww.textContent = windOutText(wi);
      } else if (sww.style.display !== 'none') {
        sww.style.display = 'none'; sww.textContent = '';
      }
    }
    var su = $('stSurge');
    if (su) {
      if (App.forceMode === 'tide') su.textContent = '—（纯天文潮模式）';
      else {
        var arr = surgeField();
        var mx = App.surgeMax || 0, ix = App.surgeIdx;
        su.textContent = mx.toFixed(2) + ' m @ ' +
          (ix >= 0 ? (App.grid.cellX(ix % App.grid.nx).toFixed(2) + '°E ' +
                      App.grid.cellY(Math.floor(ix / App.grid.nx)).toFixed(2) + '°N') : '—');
        if (su.title !== undefined) su.title = '当前时刻全场最大风生增水（总水位 − 纯天文潮）';
      }
    }
  }
  function pad(v) { return v < 10 ? '0' + v : '' + v; }

  // ---------------------------------------------------------------------------
  //  观测点曲线
  // ---------------------------------------------------------------------------
  function drawStationChart() {
    var cv = $('tsChart');
    var cw = Math.max(200, $('tabStation').clientWidth - 24);
    var ch = App.tsHeight || 190;
    if (App.selectedStation < 0) {
      var ctx = cv.getContext('2d');
      var dpr = Math.min(2, window.devicePixelRatio || 1);
      cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr);
      cv.style.width = cw + 'px'; cv.style.height = ch + 'px';
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      ctx.fillStyle = '#93a3b3';
      ctx.font = '13px "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('← 点击地图上的观测点查看 η(t)', cw / 2, ch / 2);
      ctx.textAlign = 'left';
      return;
    }
    var st = App.model.stations[App.selectedStation];
    var obs = obsForStation(App.selectedStation);
    var bas = null;
    if (App.forceMode === 'tidewind' && App.modelBase &&
        App.modelBase.stations[App.selectedStation]) {
      var bs = App.modelBase.stations[App.selectedStation];
      bas = { times: bs.times, values: bs.values };
    }
    Charts.drawTimeSeries(cv, {
      times: st.times, values: st.values,
      tNow: viewTime(), windowHours: App.windowHours,
      spinupEnd: App.spinupEnd, width: cw, height: ch, epoch: App.epoch,
      obs: obs ? obs.arr : null,
      obsLabel: obs ? obs.label : '',
      base: bas, baseLabel: '纯天文潮（同一起算）'
    });
  }

  // ---------------------------------------------------------------------------
  //  实测标定（GESLA 观测数据）
  // ---------------------------------------------------------------------------
  function populateValWin() {
    var sel = $('valWin');
    if (!sel) return;
    sel.innerHTML = '<option value="-1">— 不用实测 —</option>';
    if (!App.valData || !App.valData.windows) return;
    App.valData.windows.forEach(function (w, i) {
      var o = document.createElement('option');
      o.value = String(i); o.textContent = w.label;
      sel.appendChild(o);
    });
  }

  /** 该站点在当前验证窗口里的实测序列 [{t(模型秒), v(m)}]，没有则 null */
  function obsForStation(stationIdx) {
    var w = App.valWin;
    if (!w) return null;
    var site = allStations()[stationIdx], hit = null;
    if (!site) return null;
    for (var i = 0; i < w.stations.length; i++) {
      if (w.stations[i].station === site.id) { hit = w.stations[i]; break; }
    }
    if (!hit) return null;
    var t0 = w.spinupHours * 3600, arr = [];
    for (var h = 0; h < hit.values.length; h++) arr.push([t0 + h * 3600, hit.values[h]]);
    return { arr: arr, label: hit.site, hit: hit };
  }

  /** 模型序列在窗口内按小时取值 */
  function modelHourly(stationIdx, win) {
    var st = App.model.stations[stationIdx];
    var tA = win.spinupHours * 3600, tB = tA + win.windowHours * 3600;
    var out = [], j = 0, T = st.times, V = st.values;
    for (var h = 0; h <= win.windowHours; h += 1) {
      var target = tA + h * 3600;
      while (j + 1 < T.length && T[j + 1] < target) j++;
      if (j >= T.length) break;
      if (T[j] >= tA - 1 && T[j] <= tB + 1) { out.push([tA + h * 3600, V[j]]); }
    }
    return out;
  }

  /** 验证指标：均值对齐后的 RMSE、相关系数、潮差、四分潮振幅比 */
  function valMetrics(stationIdx) {
    var w = App.valWin;
    if (!w) return null;
    var site = allStations()[stationIdx], hit = null;
    if (!site) return null;
    for (var i = 0; i < w.stations.length; i++) {
      if (w.stations[i].station === site.id) { hit = w.stations[i]; break; }
    }
    if (!hit) return null;
    var mh = modelHourly(stationIdx, w);
    var n = Math.min(mh.length, hit.values.length);
    if (n < 12) return null;
    var mm = 0, om = 0, k;
    for (k = 0; k < n; k++) { mm += mh[k][1]; om += hit.values[k]; }
    mm /= n; om /= n;
    var se = 0, sm = 0, so = 0, mo = 0, mov = 0, mmin = 1e9, mmax = -1e9, omin = 1e9, omax = -1e9;
    for (k = 0; k < n; k++) {
      var a = mh[k][1], b = hit.values[k];
      var da = a - mm, db = b - om;
      se += (da - db) * (da - db);
      sm += da * da; so += db * db; mo += da * db;
      if (a < mmin) mmin = a; if (a > mmax) mmax = a;
      if (b < omin) omin = b; if (b > omax) omax = b;
    }
    var rmse = Math.sqrt(se / n);
    var r = (sm > 0 && so > 0) ? mo / Math.sqrt(sm * so) : 0;

    // 四分潮（用与"拆解四分潮"同一套最小二乘；4 天记录只对 M2 可靠）
    var fopt = { epoch: App.epoch };
    var fitM = TideSim.harmonicFit(App.model.stations[stationIdx].times,
      App.model.stations[stationIdx].values,
      w.spinupHours * 3600, { epoch: App.epoch, tEnd: (w.spinupHours + w.windowHours) * 3600 });
    var otimes = [], ovals = [];
    for (k = 0; k < hit.values.length; k++) { otimes.push(w.spinupHours * 3600 + k * 3600); ovals.push(hit.values[k]); }
    var fitO = TideSim.harmonicFit(otimes, ovals, w.spinupHours * 3600,
      { epoch: App.epoch, tEnd: (w.spinupHours + w.windowHours) * 3600 });
    var m2 = null;
    if (fitM.ok && fitO.ok) {
      var a1 = null, a2 = null;
      fitM.consts.forEach(function (c) { if (c.name === 'M2') a1 = c; });
      fitO.consts.forEach(function (c) { if (c.name === 'M2') a2 = c; });
      if (a1 && a2) m2 = { A_mod: a1.A, A_obs: a2.A, dphi: ((a2.phi - a1.phi + 540) % 360) - 180 };
    }
    return {
      n: n, rmse: rmse, r: r, meanMod: mm, meanObs: om,
      rangeMod: mmax - mmin, rangeObs: omax - omin, m2: m2, site: hit
    };
  }

  /**
   * 逐分潮谐波对比：模型 vs 实测（在验证窗口内各做一次四分潮最小二乘）
   * 15 天窗口才分得开 M2/S2（Rayleigh 需 354 h），所以窗口必须够长。
   */
  function valHarmonics(stationIdx, win) {
    var w = win || App.valWin;
    if (!w) return null;
    var site = allStations()[stationIdx], hit = null;
    if (!site) return null;
    for (var i = 0; i < w.stations.length; i++) {
      if (w.stations[i].station === site.id) { hit = w.stations[i]; break; }
    }
    if (!hit) return null;
    var tA = w.spinupHours * 3600, tB = tA + w.windowHours * 3600;
    var st = App.model.stations[stationIdx];
    var fm = TideSim.harmonicFit(st.times, st.values, tA, { epoch: App.epoch, tEnd: tB });
    var ot = [], ov = [];
    for (i = 0; i < hit.values.length; i++) { ot.push(tA + i * 3600); ov.push(hit.values[i]); }
    var fo = TideSim.harmonicFit(ot, ov, tA, { epoch: App.epoch, tEnd: tB });
    if (!fm.ok || !fo.ok) return null;
    return { model: fm, obs: fo, n: fm.n, hit: hit };
  }

  /**
   * 逐分潮标定。
   * 系统是线性的（线性浅水 + 线性底摩擦），所以对每个分潮 c 有
   *     C_观测(站 j) = ζ_c · C_模型(站 j)        （C = A·e^{-iφ}，复数）
   * 其中 ζ_c = a_c·e^{-i p_c} 就是"把该分潮的边界振幅乘 a_c、迟角整体加 p_c"。
   * 多站联合最小二乘： ζ_c = Σ conj(C_m)·C_o / Σ |C_m|²
   * 这样振幅和相位**都**能按分潮各自校正，不像单一时移那样只能修一个整体相位。
   */
  function solveCalib() {
    var w = App.valWin;
    if (!w) return null;
    var per = [], k, c;
    var acc = {};
    var nAll = allStations().length;
    for (k = 0; k < nAll; k++) {
      var h = valHarmonics(k, w);
      if (!h) continue;
      for (c = 0; c < 4; c++) {
        var nm = TideSim.CONSTITUENTS[c];
        var m = h.model.consts[c], o = h.obs.consts[c];
        if (!acc[nm]) acc[nm] = { sr: 0, si: 0, sd: 0, n: 0, sumMod: 0, sumObs: 0 };
        // C = A(cos φ - i sin φ)
        var mx = m.A * Math.cos(m.phi * Math.PI / 180), my = -m.A * Math.sin(m.phi * Math.PI / 180);
        var ox = o.A * Math.cos(o.phi * Math.PI / 180), oy = -o.A * Math.sin(o.phi * Math.PI / 180);
        // ζ = Σ conj(C_m) C_o / Σ |C_m|²
        acc[nm].sr += mx * ox + my * oy;
        acc[nm].si += mx * oy - my * ox;
        acc[nm].sd += mx * mx + my * my;
        acc[nm].n++;
      }
    }
    var rmsBefore = 0, nst = 0;
    for (k = 0; k < nAll; k++) {
      var mm = valMetrics(k);
      if (mm) { rmsBefore += mm.rmse; nst++; }
    }
    if (nst) rmsBefore /= nst;
    for (c = 0; c < 4; c++) {
      var name = TideSim.CONSTITUENTS[c], A = acc[name];
      if (!A || A.sd < 1e-12) { per.push({ name: name, a: 1, p: 0, ok: false }); continue; }
      var zr = A.sr / A.sd, zi = A.si / A.sd;
      per.push({
        name: name, a: Math.sqrt(zr * zr + zi * zi),
        p: Math.atan2(zi, zr) * 180 / Math.PI * -1, ok: true, nSt: A.n
      });
    }
    if (!per.some(function (x) { return x.ok; })) return null;
    return { per: per, nSt: nst, rmsBefore: rmsBefore };
  }

  /** 站点曲线下方的验证指标文字 */
  function valMetricsText(stationIdx) {
    var m = valMetrics(stationIdx);
    if (!m) return '';
    var s = '<b style="color:#8a5500">实测 ' + m.site.site + '</b>：' +
      'RMSE <b>' + m.rmse.toFixed(2) + ' m</b>' +
      '　相关系数 <b>r = ' + m.r.toFixed(3) + '</b>' +
      '　潮差 模型 ' + m.rangeMod.toFixed(2) + ' / 实测 ' + m.rangeObs.toFixed(2) + ' m';
    var h = valHarmonics(stationIdx);
    if (h) {
      s += '<br><span style="font-family:Consolas,monospace;font-size:10px">' +
        '分潮　模型A / 实测A (m)　　模型φ / 实测φ (°)<br>';
      for (var c = 0; c < 4; c++) {
        var a = h.model.consts[c], b = h.obs.consts[c];
        var rat = b.A > 0.01 ? a.A / b.A : 0;
        s += a.name + '　' + a.A.toFixed(3) + ' / ' + b.A.toFixed(3) +
          '　(×' + rat.toFixed(2) + ')　' +
          a.phi.toFixed(0) + ' / ' + b.phi.toFixed(0) +
          '　Δ' + (((b.phi - a.phi + 540) % 360) - 180).toFixed(0) + '°<br>';
      }
      s += '</span>';
    }
    return s;
  }

  /** 站点曲线下方的实测验证指标（每帧重算，开销很小） */
  function updateValMetrics() {
    var box = $('valMetrics');
    if (!box) return;
    if (App.selectedStation < 0) { box.innerHTML = ''; return; }
    var html = '';
    if (App.valWin) html += valMetricsText(App.selectedStation) || '';
    html += surgeText(App.selectedStation) || '';
    box.innerHTML = html;
  }

  /** 站点增水文字：当前增水 + 已出现的最大增水 */
  function surgeText(stationIdx) {
    if (App.forceMode === 'tide') return '';
    var m = App.model, b = App.modelBase;
    var st = m.stations[stationIdx];
    if (!st) return '';
    var T = st.times, V = st.values, n = T.length;
    if (!n) return '';
    // 基线序列长度必须与主模型一致（冻结/重建时可能不同）→ 不一致就不显示增水，免得读到 undefined
    var bv = null;
    if (App.forceMode === 'tidewind' && b && b.stations[stationIdx] &&
        b.stations[stationIdx].values.length === n) bv = b.stations[stationIdx].values;
    if (App.forceMode === 'tidewind' && !bv) return '';
    var last = V[n - 1] - (bv ? bv[n - 1] : 0);
    var mx = -9, tmx = 0;
    for (var q = 0; q < n; q++) {
      var d = V[q] - (bv ? bv[q] : 0);
      if (d > mx) { mx = d; tmx = T[q]; }
    }
    var s = '<div style="font-size:11px;color:#8a5500;line-height:1.5">' +
      '<b>风暴增水</b>：当前 <b>' + last.toFixed(2) + ' m</b>' +
      '　已出现最大 <b>' + mx.toFixed(2) + ' m</b>' +
      '（t≈' + (tmx / 3600).toFixed(1) + ' h）' +
      '　当前总水位 ' + V[n - 1].toFixed(2) + ' m' +
      (bv ? '　纯天文潮 ' + bv[n - 1].toFixed(2) + ' m' : '') +
      '</div>';
    return s;
  }

  /** 选中某个实测窗口：设起始时刻 → 重建 → 自动积分到窗口末 → 选站点 */
  function applyValWin(idx) {
    if (idx < 0 || !App.valData) {
      App.valWin = null; App.valWinIdx = -1;
      $('valInfo').textContent = '';
      $('valMetrics').textContent = '';
      return;
    }
    var w = App.valData.windows[idx];
    App.valWin = w; App.valWinIdx = idx;
    var nSt = w.stations.length;
    $('valInfo').innerHTML = '起始时刻已设为 <b>' + epochToInput(w.epochEpoch).replace('T', ' ') +
      '</b>（= 比对窗口起点前 24 h 热身），积分 ' + w.totalHours + ' h，' +
      '比对窗口 ' + w.windowHours + ' h（' + nSt + ' 个实测站）。' +
      '<br>点地图上对应站点看验证曲线。</br>';
    App.windowHours = w.windowHours;
    var sel = $('winSel');
    if (sel && sel.querySelector('option[value="' + w.windowHours + '"]')) {
      sel.value = String(w.windowHours);
    }
    // 用实测窗口的起始时刻重建模型（潮波相位跟着平移）
    App.epoch = w.epochEpoch;
    $('startTime').value = epochToInput(App.epoch);
    rebuildModel();
    App.valWin = w; App.valWinIdx = idx;      // rebuildModel 会清 valWin？这里重设
    // 自动积分到窗口末尾
    fastForward(w.totalHours, function () {
      // 自动选中第一个有实测的站点
      var all = allStations();
      for (var k = 0; k < all.length; k++) {
        for (var q = 0; q < w.stations.length; q++) {
          if (w.stations[q].station === all[k].id) {
            App.selectedStation = k;
            $('stName').textContent = '· ' + all[k].name;
            $('btnDecompose').disabled = false;
            App.lastChartDraw = 0;
            return;
          }
        }
      }
    });
  }

  /**
   * 用实测标定边界分潮：把 solveCalib 解出的每个分潮的 (a_c, p_c) 分别作用到
   * 该分潮的所有边界格点，然后按同一验证窗口重跑。
   */
  function calibrateFromObs() {
    var w = App.valWin;
    if (!w) { alert('请先在上面选一个「实测标定」窗口'); return; }
    var sol = solveCalib();
    if (!sol) { alert('该窗口里没有可用于标定的站点（需要模型先把窗口算完）'); return; }
    App.lastCalib = sol;
    var cells = App.model.bndCells;
    for (var c = 0; c < 4; c++) {
      var pc = sol.per[c];
      if (!pc.ok) continue;
      for (var i = 0; i < cells.length; i++) {
        cells[i].A[c] = Math.max(0, cells[i].A[c] * pc.a);
        cells[i].phi[c] = ((cells[i].phi[c] + pc.p) % 360 + 360) % 360;
      }
    }
    App.model.replaceTide(curTideSpec(JSON.parse(JSON.stringify(cells))));
    App.model.snapToTarget();
    App.tideDirty = true;
    App.lastEditT = App.model.t;
    var wIdx = App.valWinIdx;
    applyValWin(wIdx);
    var txt = sol.per.map(function (x) {
      return x.name + ' A×' + x.a.toFixed(3) + ' φ' + (x.p >= 0 ? '+' : '') + x.p.toFixed(1) + '°';
    }).join('　');
    $('valInfo').innerHTML += '<br><b style="color:#0a7a3f">已按分潮标定（' + sol.nSt + ' 站联合）</b>：' +
      '<span style="font-family:Consolas,monospace">' + txt + '</span>' +
      '<br>标定前平均 RMSE ' + sol.rmsBefore.toFixed(2) + ' m　正在重算…「恢复默认」可撤销。';
  }

  // ---------------------------------------------------------------------------
  //  UI 绑定
  // ---------------------------------------------------------------------------
  function bindUI() {
    $('btnPlay').onclick = function () {
      if (!App.playing && App.replayIdx >= 0) { resumeFromReplay(); return; }
      setPlaying(!App.playing);
    };
    $('btnReset').onclick = resetModel;

    // ---- 径流总流量滑块：只改模型上的一个标量，下一子步就生效，不重启模拟 ----
    if ($('runoffQ')) {
      var applyRunoff = function (v) {
        v = Math.max(0, Math.min(10000, +v || 0));
        App.runoffQ = v; App._runoffTouched = true;
        if (App.model) App.model.runoffQ = v;              // 主模型（增水/水位）
        if (App.modelBase) App.modelBase.runoffQ = v;      // 基线模型同步，增水定义不变
        if ($('runoffLabel')) $('runoffLabel').textContent = v.toFixed(0) + ' m³/s';
        if ($('runoffNum') && +$('runoffNum').value !== v) $('runoffNum').value = v;
        if (App.model) App.runoffInfo = App.model.runoffInfo();
        updateRunoffNote();
        App.lastChartDraw = 0;                             // 下一帧就把新状态刷出来
      };
      $('runoffQ').oninput = function () { applyRunoff(this.value); };
      $('runoffQ').onchange = function () { applyRunoff(this.value); };
      if ($('runoffNum')) {
        $('runoffNum').onchange = function () {
          applyRunoff(this.value);
          $('runoffQ').value = App.runoffQ;
        };
      }
      App.applyRunoff = applyRunoff;
    }

    // ---- 干湿格点开关：只改模型上的一个布尔（不动已积分的场，不重启）----
    if ($('btnWetDry')) {
      $('btnWetDry').onclick = function () {
        App.wetDryOn = !App.wetDryOn;
        this.classList.toggle('on', App.wetDryOn);
        this.textContent = App.wetDryOn ? '🌊 干湿✔' : '🌊 干湿✘';
        [App.model, App.modelBase].forEach(function (m) {
          if (!m) return;
          m.wetDryOn = App.wetDryOn;
          if (App.wetDryOn) { m.dryFlag.fill(0); m.dryFlips = 0; }   // 重新开 → 全格先算湿
          else { m.dryCount = 0; m.dryFrac = 0; }
        });
        App.lastChartDraw = 0;
      };
      $('btnWetDry').classList.toggle('on', App.wetDryOn);
      $('btnWetDry').textContent = App.wetDryOn ? '🌊 干湿✔' : '🌊 干湿✘';
    }

    $('speed').oninput = function () {
      App.stepsPerFrame = parseInt(this.value, 10);
      $('speedLabel').textContent = App.stepsPerFrame + '× ≈ ' +
        (App.stepsPerFrame * App.model.dt * 60 / 3600).toFixed(1) + ' h/s';
    };
    $('speed').oninput.call($('speed'));

    Array.prototype.forEach.call($('modeSeg').children, function (b) {
      b.onclick = function () {
        Array.prototype.forEach.call($('modeSeg').children, function (x) { x.classList.remove('on'); });
        b.classList.add('on');
        App.mode = b.dataset.mode;
        updateLegend();
      };
    });

    // 风暴潮强迫模式：纯天文潮 / 天文潮+风暴增水 / 仅风场增水
    var fseg = $('forceSeg');
    if (fseg) {
      Array.prototype.forEach.call(fseg.children, function (b) {
        b.onclick = function () {
          if (App.forceMode === b.dataset.fm) return;
          setForceMode(b.dataset.fm);
        };
      });
    }

    // 陆格底图：卫星/占位纹理 ↔ 纯色陆地
    var bmSeg = $('basemapSeg');
    if (bmSeg) {
      Array.prototype.forEach.call(bmSeg.children, function (b) {
        b.onclick = function () {
          Array.prototype.forEach.call(bmSeg.children, function (x) { x.classList.remove('on'); });
          b.classList.add('on');
          App.basemap = b.dataset.bm;
          App.renderer.setBasemap(App.basemap);
          updateBasemapNote();
          App.lastChartDraw = 0;
        };
      });
    }

    $('scenario').onchange = function () {
      var v = this.value;
      if (v === App.scenario) return;
      loadScenario(v).catch(function (e) {
        $('err').style.display = 'block';
        $('err').textContent = '切换场景失败：' + (e && e.message ? e.message : e);
        setTimeout(function () { $('err').style.display = 'none'; }, 6000);
      });
    };

    $('tideSource').onchange = function () {
      loadTideByName(this.value, this.options[this.selectedIndex].text);
    };
    $('btnEdit').onclick = toggleEdit;
    $('btnExitEdit').onclick = toggleEdit;
    $('btnRestoreAll').onclick = restoreDefault;
    $('btnExport').onclick = exportJSON;
    $('btnDecompose').onclick = openDecompose;
    $('btnReplay').onclick = function () { App.decomp.start = performance.now() - 1; };
    $('btnCloseModal').onclick = closeModal;
    $('winSel').onchange = function () { App.windowHours = parseInt(this.value, 10); App.lastChartDraw = 0; };
    // 冷启动斜坡 + 余振要吃掉 12.5 h，所以"快进 2 天"才够凑出 ≥24 h 的有效记录
    $('btnFast1').onclick = function () { fastForward(48); };
    $('btnFast15').onclick = function () { fastForward(15 * 24); };

    // ---- 起始时刻 ----
    $('startTime').onchange = function () {
      var sec = inputToEpoch(this.value);
      if (sec === null) { this.value = epochToInput(App.epoch); return; }
      setEpoch(sec);
    };
    $('btnStartNow').onclick = function () { setEpoch(nowEpoch()); };
    // 「对齐到风场时间」：解决"页面默认起点落在风场时段外"的错位
    if ($('btnAlignWind')) $('btnAlignWind').onclick = function () { alignEpochToWind(true); };
    if ($('btnAlignHko')) $('btnAlignHko').onclick = function () { alignToHkoObs(); };
    if ($('btnRunSurge')) $('btnRunSurge').onclick = function () { runSurgeValidation(); };

    // ---- 参数化风场（Pc / Vmax / Rmax / B → Holland → spiderweb；不读文件） ----
    if ($('btnWindParam')) $('btnWindParam').onclick = openWindParam;
    if ($('btnCloseWindParam')) $('btnCloseWindParam').onclick = closeWindParam;
    if ($('btnMakeWind')) $('btnMakeWind').onclick = function () { buildParamWind(); };
    if ($('windParamModal')) {
      $('windParamModal').addEventListener('click', function (e) {
        if (e.target === $('windParamModal')) closeWindParam();
      });
    }

    // ---- 风场来源切换（不再固定写死 noul2026） ----
    if ($('btnPickSpw') && $('fileSpw')) {
      $('btnPickSpw').onclick = function () { $('fileSpw').click(); };
      $('fileSpw').onchange = function () {
        var f = this.files && this.files[0];
        if (!f) return;
        var fr = new FileReader();
        fr.onload = function () { loadSpwText(String(fr.result), f.name); };
        fr.onerror = function () { showErr('读取 ' + f.name + ' 失败。', 7000); };
        fr.readAsText(f, 'utf-8');
        this.value = '';
      };
    }
    if ($('btnPickTrack') && $('fileTrack')) {
      $('btnPickTrack').onclick = function () { $('fileTrack').click(); };
      $('fileTrack').onchange = function () {
        var f = this.files && this.files[0];
        if (!f) return;
        var fr = new FileReader();
        fr.onload = function () { loadTrackText(String(fr.result), f.name); };
        fr.onerror = function () { showErr('读取 ' + f.name + ' 失败。', 7000); };
        fr.readAsText(f, 'utf-8');
        this.value = '';
      };
    }
    // ---- 风场箭头开关 ----
    if ($('btnWindArrow')) $('btnWindArrow').onclick = function () { setWindArrows(!App.showWindArrows); };

    // ---- 实测标定 ----
    $('valWin').onchange = function () { applyValWin(parseInt(this.value, 10)); };
    $('btnCalib').onclick = calibrateFromObs;

    // ---- 帮助 / 原理 ----
    $('btnHelp').onclick = openHelp;
    $('btnCloseHelp').onclick = function () { $('helpModal').classList.remove('show'); };
    $('helpModal').onclick = function (e) { if (e.target === this) this.classList.remove('show'); };
    if ($('btnPrinciple')) {
      $('btnPrinciple').onclick = openPrinciple;
      $('btnClosePrinciple').onclick = closePrinciple;
      $('prinModal').onclick = function (e) { if (e.target === this) closePrinciple(); };
    }

    // ---- 时间轴 ----
    $('tlRange').oninput = function () {
      var s = App.model.snap;
      if (!s || !s.count) return;
      var v = parseInt(this.value, 10);
      setReplay(v >= s.count - 1 ? -1 : v);
    };
    $('btnLive').onclick = function () { App.replayIdx = -1; setPlaying(true); App.lastChartDraw = 0; };
    $('btnResumeHere').onclick = function () { resumeFromReplay(); };

    // ---- 右侧标签页 ----
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) {
      b.onclick = function () {
        Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (x) { x.classList.remove('on'); });
        b.classList.add('on');
        App.tab = b.dataset.tab;
        $('tabStation').hidden = App.tab !== 'station';
        $('tabCotidal').hidden = App.tab !== 'cotidal';
        App.lastChartDraw = 0;
        resize();
        fitSideCanvases();
      };
    });
    Array.prototype.forEach.call($('cotTabs').children, function (b) {
      b.onclick = function () {
        Array.prototype.forEach.call($('cotTabs').children, function (x) { x.classList.remove('on'); });
        b.classList.add('on');
        App.cotK = parseInt(b.dataset.k, 10);
        App.lastChartDraw = 0;
      };
    });

    // ---- 窄屏「面板」开合：竖屏=收起/展开（body.side-collapsed），横屏=底部抽屉（body.side-open）----
    if ($('btnSide')) {
      var syncSideBtn = function () {
        var open = isDrawer() ? document.body.classList.contains('side-open')
                              : !document.body.classList.contains('side-collapsed');
        $('btnSide').classList.toggle('on', open);
        $('btnSide').textContent = open ? '📋 面板 ▾' : '📋 面板 ▴';
      };
      $('btnSide').onclick = function () {
        if (isDrawer()) document.body.classList.toggle('side-open');
        else document.body.classList.toggle('side-collapsed');
        syncSideBtn();
        resize();
      };
      App.syncSideBtn = syncSideBtn;
      syncSideBtn();
    }

    var cv = $('map');
    // 触摸：轻点 = 选站（与鼠标 click 同一入口），拖动 = 让页面滚动，不误触选站
    var mapTapAt = 0, tStart = null, tMoved = false;
    var mapTap = function (e) { mapTapAt = Date.now(); onMapClick(e); };
    cv.addEventListener('click', mapTap);
    cv.addEventListener('touchstart', function (e) {
      var t = e.touches && e.touches[0]; if (!t) return;
      tStart = [t.clientX, t.clientY]; tMoved = false;
    }, { passive: true });
    cv.addEventListener('touchmove', function (e) {
      var t = e.touches && e.touches[0]; if (!t || !tStart) return;
      if (Math.abs(t.clientX - tStart[0]) + Math.abs(t.clientY - tStart[1]) > 12) tMoved = true;
    }, { passive: true });
    cv.addEventListener('touchend', function (e) {
      if (tMoved) return;                                  // 拖动 → 当滚动，不选站
      if (Date.now() - mapTapAt < 600) return;              // 浏览器已合成 click，避免重复处理
      var t = e.changedTouches && e.changedTouches[0]; if (!t) return;
      mapTap({ clientX: t.clientX, clientY: t.clientY });
    }, { passive: true });
    cv.addEventListener('mousemove', function (e) {
      var wrap = $('mapwrap');
      var hit = hitFromEvent(e);
      wrap.style.cursor = (hit && (hit.type === 'station' || (App.editMode && hit.type === 'bnd')))
        ? 'pointer' : (App.editMode ? 'default' : 'crosshair');
    });

    var fi = $('fileTide');
    if (fi) fi.onchange = function () {
      var f = this.files && this.files[0];
      if (!f) return;
      var fr = new FileReader();
      fr.onload = function () {
        try {
          var raw = fr.result;
          if (/\.json$/i.test(f.name)) raw = JSON.parse(fr.result);
          var tide = DataLoader.normalizeTideData(raw, App.grid);
          if (!tide.cells.length) throw new Error('未解析到任何边界分潮点');
          App.tideDefaultCells = JSON.parse(JSON.stringify(tide.cells));
          App.model.replaceTide(curTideSpec(JSON.parse(JSON.stringify(tide.cells))));
          App.model.snapToTarget(); App.model.refreshBoundary();
          App.lastEditT = App.model.t; App.tideDirty = false;
          onTideLoaded(tide);
        } catch (err) {
          alert('解析失败：' + err.message);
        }
      };
      fr.readAsText(f, 'utf-8');
      this.value = '';
    };

    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if ($('windParamModal') && $('windParamModal').classList.contains('show')) closeWindParam();
      if ($('prinModal') && $('prinModal').classList.contains('show')) closePrinciple();
      else if ($('helpModal').classList.contains('show')) $('helpModal').classList.remove('show');
      else if (App.modalOpen) closeModal();
    });

    updateLegend();
    updateEditHint();
    updateWindLegend();
  }

  function hitFromEvent(e) {
    var cv = $('map'), r = cv.getBoundingClientRect();
    return App.renderer.hitTest(e.clientX - r.left, e.clientY - r.top, mapState());
  }

  function setPlaying(v) {
    App.playing = v;
    $('btnPlay').textContent = v ? '⏸ 暂停' : '▶ 播放';
  }

  function updateLegend() {
    MapRender.drawColorbar($('colorbar'), App.mode === 'eta' ? 'eta' : 'depth',
      App.renderer.depthScale, App.renderer.etaScale);
    updateLegendText(true);
  }

  /**
   * 图例文字。干格数会随潮汐/风场变，所以单独拆出来给 updateStatus 每 100 ms 调；
   * force=true（换显示模式/换场景）时无条件写，否则只在文字真的变了才动 DOM。
   */
  function updateLegendText(force) {
    var m = App.model;
    var lg = App.mode === 'eta' ? '潮位 η（相对静水位，红=正 蓝=负）' :
      App.mode === 'depth' ? '原始水深（静态底图）' :
      '总水深 = 原始水深 + η（浅蓝浅 → 深蓝深）';
    if (App.wetDryOn && m && m.dryCount > 0) {
      lg += '　▨ 斜纹灰 = 干出格（h<' + m.hDry + ' m，' + m.dryCount + ' 个）';
    }
    if (!force && lg === App._legendTxt) return;
    App._legendTxt = lg;
    $('legendLabel').textContent = lg;
  }

  // ---------------------------------------------------------------------------
  //  点击地图
  // ---------------------------------------------------------------------------
  function onMapClick(e) {
    var hit = hitFromEvent(e);
    if (!hit) return;
    if (hit.type === 'station') {
      App.selectedStation = hit.index;
      var s = allStations()[hit.index];
      $('stName').textContent = '· ' + s.name;
      $('btnDecompose').disabled = false;
      App.lastChartDraw = 0;
      return;
    }
    if (App.editMode && hit.type === 'bnd') {
      App.selectedBnd = hit.index;
      buildEditRows();
      $('editPanel').classList.add('show');
      App.model.refreshBoundary();
      return;
    }
  }

  // ---------------------------------------------------------------------------
  //  编辑分潮值
  // ---------------------------------------------------------------------------
  function toggleEdit() {
    App.editMode = !App.editMode;
    $('btnEdit').classList.toggle('on', App.editMode);
    $('btnEdit').textContent = App.editMode ? '✓ 退出编辑' : '✎ 编辑分潮值';
    $('mapwrap').classList.toggle('edit', App.editMode);
    if (App.editMode) {
      setPlaying(false);
      $('stName').textContent = '';
    } else {
      $('editPanel').classList.remove('show');
      App.selectedBnd = -1;
      if (App.tideDirty) { App.lastEditT = App.model.t; App.tideDirty = false; }
      setPlaying(true);                 // 退出编辑：动画从当前时刻继续
    }
    updateEditHint();
  }

  function updateEditHint() {
    $('mapHint').style.display = App.editMode ? 'block' : 'none';
  }

  /** 生成 4 个分潮的编辑行 */
  function buildEditRows() {
    var box = $('constRows');
    box.innerHTML = '';
    var b = App.selectedBnd;
    if (b < 0) return;
    var c = App.model.bndCells[b];
    $('editCellInfo').textContent = '格点 i=' + c.i + ' j=' + c.j + ' (idx=' + c.idx + ')' +
      '  经度 ' + c.x.toFixed(2) + '°E  纬度 ' + c.y.toFixed(2) + '°N';

    for (var k = 0; k < 4; k++) {
      (function (k) {
        var row = document.createElement('div');
        row.className = 'constRow';

        var cn = document.createElement('div');
        cn.className = 'cn'; cn.textContent = CONST[k];
        cn.style.color = Charts.COLORS[CONST[k]];

        var mid = document.createElement('div');
        var lblA = document.createElement('div');
        lblA.className = 'lbl'; lblA.textContent = '振幅 A (m)';
        var rngA = document.createElement('input');
        rngA.type = 'range'; rngA.min = 0; rngA.max = 2.5; rngA.step = 0.01;
        rngA.value = c.A[k];
        var lblP = document.createElement('div');
        lblP.className = 'lbl'; lblP.textContent = '迟角 φ (deg)';
        var rngP = document.createElement('input');
        rngP.type = 'range'; rngP.min = 0; rngP.max = 359; rngP.step = 1;
        rngP.value = c.phi[k];
        mid.appendChild(lblA); mid.appendChild(rngA); mid.appendChild(lblP); mid.appendChild(rngP);

        var nums = document.createElement('div');
        var numA = document.createElement('input');
        numA.type = 'number'; numA.step = 0.01; numA.min = 0; numA.max = 3; numA.value = c.A[k];
        var numP = document.createElement('input');
        numP.type = 'number'; numP.step = 1; numP.value = c.phi[k].toFixed(0);
        numP.style.marginTop = '3px';
        nums.appendChild(numA); nums.appendChild(numP);

        row.appendChild(cn); row.appendChild(mid); row.appendChild(nums);
        box.appendChild(row);

        function apply() {
          var A = parseFloat(numA.value), phi = parseFloat(numP.value);
          if (!isFinite(A)) A = 0; if (!isFinite(phi)) phi = 0;
          A = Math.max(0, Math.min(3, A));
          phi = ((phi % 360) + 360) % 360;
          rngA.value = A; rngP.value = phi; numA.value = A.toFixed(2); numP.value = phi.toFixed(0);
          // 实时生效：写入模型 → 立刻反映到边界格点水位 → 重绘
          App.model.setHarmonic(b, k, A, phi);
          App.model.snapToTarget();
          App.model.refreshBoundary();
          App.tideDirty = true;
          if (App.model.spatial) App.model.spatial.reset(App.model.t + 2 * 3600);
          updateLiveBar();
        }
        rngA.oninput = function () { numA.value = this.value; apply(); };
        rngP.oninput = function () { numP.value = this.value; apply(); };
        numA.onchange = apply;
        numP.onchange = apply;
      })(k);
    }
    updateLiveBar();
  }

  function updateLiveBar() {
    var b = App.selectedBnd;
    if (b < 0) return;
    var e = App.model.boundaryEtaAt(b, App.model.t);
    var parts = [];
    for (var k = 0; k < 4; k++) {
      var c = App.model.bndCells[b];
      parts.push(CONST[k] + ' ' + TideSim.constituentElevation(CONST[k], c.A[k], c.phi[k], App.model.t).toFixed(3));
    }
    $('liveBar').textContent = 'η_b(t) = ' + e.toFixed(3) + ' m  [ ' + parts.join('  ') + ' ]';
  }

  function restoreDefault() {
    if (!App.tideDefaultCells) return;
    App.model.replaceTide({ cells: JSON.parse(JSON.stringify(App.tideDefaultCells)) });
    App.model.snapToTarget();
    App.model.refreshBoundary();
    App.tideDirty = true;
    if (App.model.spatial) App.model.spatial.reset(App.model.t + 2 * 3600);
    buildEditRows();
  }

  function exportJSON() {
    var pts = App.model.bndCells.map(function (c) {
      var o = { name: c.name, i: c.i, j: c.j, idx: c.idx, x: +c.x.toFixed(4), y: +c.y.toFixed(4) };
      for (var k = 0; k < 4; k++) o[CONST[k]] = [+c.A[k].toFixed(3), +c.phi[k].toFixed(1)];
      return o;
    });
    var out = {
      format: 'manual',
      source: '大湾区天文潮 Demo —— 页面编辑后导出',
      exported: new Date().toISOString(),
      data_scheme: '每点 M2/S2/K1/O1 = [振幅A(m), 迟角phi(deg)]',
      units: { amplitude: 'm', phase: 'deg' },
      phase_convention: 'Greenwich 迟角：eta(t) = A*cos(omega*t - phi)',
      omega_deg_per_hour: TideSim.OMEGA_DEG_PER_HOUR,
      points: pts
    };
    var blob = new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'boundary_tides_edited.json';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }

  // ---------------------------------------------------------------------------
  //  数据源切换 / 快进 / 重置
  // ---------------------------------------------------------------------------
  function loadTideByName(name, label) {
    DataLoader.store.load(name).then(function (raw) {
      var tide = DataLoader.normalizeTideData(raw, App.grid);
      if (!tide.cells.length) throw new Error('该文件中没有可用的边界分潮点');
      App.tideDefaultCells = JSON.parse(JSON.stringify(tide.cells));
      App.model.replaceTide(curTideSpec(JSON.parse(JSON.stringify(tide.cells))));
      App.model.snapToTarget(); App.model.refreshBoundary();
      App.lastEditT = App.model.t; App.tideDirty = false;
      if (App.model.spatial) App.model.spatial.reset(App.model.t + 2 * 3600);
      onTideLoaded(tide);
    }).catch(function (e) {
      $('err').style.display = 'block';
      $('err').textContent = '切换分潮数据源失败：' + e.message;
      setTimeout(function () { $('err').style.display = 'none'; }, 6000);
    });
  }

  /**
   * 快进：分块积分，每块之间让出主线程，界面上能看到进度并能中断。
   * 0.01° 网格下 dt=30 s，1 天 = 2880 步、15 天 = 43200 步，
   * 一次性同步跑完会卡住好几秒，所以分 ~40 块。
   */
  function fastForward(hours, onDone) {
    if (App.ffBusy) { App.ffCancel = true; return; }
    var m = App.model;
    var total = Math.round(hours * 3600 / m.dt);
    var chunk = Math.max(1, Math.ceil(total / 40));
    var done = 0, t0 = performance.now();
    App.ffBusy = true; App.ffCancel = false;

    var box = $('err');
    box.style.display = 'block';
    box.style.background = '#eef6ff'; box.style.borderColor = '#b9d4ef'; box.style.color = '#0b3d91';

    function tick() {
      var n = Math.min(chunk, total - done);
      if (n > 0 && !m.frozen) {
        m.advance(n);
        if (App.modelBase && !App.modelBase.frozen) App.modelBase.advance(n);
        App.surge = null;
        if (m.frozen) { App.ffCancel = true; onModelFrozen(m); }
      }
      done += n;
      var pct = Math.round(done * 100 / total);
      box.textContent = '快进 ' + hours + ' 小时：' + pct + '%（' + done + ' / ' + total +
        ' 步，用时 ' + ((performance.now() - t0) / 1000).toFixed(1) + ' s）　点一下这里可中断';
      box.style.cursor = 'pointer';
      box.onclick = function () { App.ffCancel = true; };
      App.lastChartDraw = 0;
      if (done < total && !App.ffCancel) { setTimeout(tick, 0); return; }
      App.ffBusy = false; App.ffCancel = false;
      box.onclick = null; box.style.cursor = '';
      box.textContent = '快进' + (done < total ? '已中断' : '完成') + '：' + done + ' 步 / ' +
        (done * m.dt / 3600).toFixed(1) + ' h，用时 ' + ((performance.now() - t0) / 1000).toFixed(1) + ' s';
      setTimeout(function () { box.style.display = 'none'; }, 3500);
      App.lastChartDraw = 0;
      updateTimeline();
      drawMap();
      if (typeof onDone === 'function' && done >= total) onDone();
    }
    setTimeout(tick, 30);
  }

  /** 用当前分潮值 + 指定起始时刻重建模型（重置 / 改起始时刻都用它） */
  function rebuildModel(opt) {
    opt = opt || {};
    App.tideSpec = curTideSpec(JSON.parse(JSON.stringify(App.model.bndCells)));
    App.model = makeModel('main');
    App.modelBase = (App.forceMode === 'tidewind') ? makeModel('base') : null;
    App.surge = null; App._frozenShown = false;
    App.replayIdx = -1;
    App.lastEditT = -Infinity;
    App.selectedBnd = -1;
    App.selectedStation = -1;
    $('stName').textContent = '';
    $('btnDecompose').disabled = true;
    $('editPanel').classList.remove('show');
    App.cotSol = null; App.cotSolKey = ''; App.cotTableKey = '';
    App.lastChartDraw = 0;
    updateTimeline();
    drawMap();
  }

  function resetModel() { rebuildModel({ resetTime: true }); }

  // ---------------------------------------------------------------------------
  //  拆解四分潮
  // ---------------------------------------------------------------------------
  function fitStartTime() {
    var base = App.spinupEnd;
    if (isFinite(App.lastEditT)) base = Math.max(base, App.lastEditT + 2 * 3600);
    return base;
  }

  function openDecompose() {
    if (App.selectedStation < 0) return;
    var st = App.model.stations[App.selectedStation];
    var fopt = { epoch: App.epoch };
    if (App.replayIdx >= 0) fopt.tEnd = viewTime();
    var fit = TideSim.harmonicFit(st.times, st.values, fitStartTime(), fopt);
    App.decomp.fit = fit;
    App.decomp.progress = 0;
    App.decomp.start = performance.now();
    App.modalOpen = true;

    var s = allStations()[App.selectedStation];
    $('modalTitle').textContent = '四分潮拆解 —— ' + s.name;
    $('modalSub').textContent = '对模型输出的 η(t) 做最小二乘调和分析，得到该点 M2/S2/K1/O1 的振幅与迟角' +
      '（' + s.x.toFixed(2) + '°E, ' + s.y.toFixed(2) + '°N，原始水深 ' + s.depth.toFixed(1) + ' m）';
    var note = [];
    if (fit.ok) {
      note.push('分析样本 ' + fit.n + ' 个，记录长度 ' + fit.spanHours.toFixed(1) + ' h。');
      note.push('残差 RMS ' + fit.rms.toFixed(3) + ' m（含非线性摩擦产生的倍潮成分）。');
      if (!fit.stable)
        note.push('记录偏短，单条分潮的振幅尚未完全收敛（建议 ≥ 36 h）。');
      if (!fit.separable.K1 || !fit.separable.O1)
        note.push('记录 < ' + fit.needDiurHours.toFixed(0) + ' h，K1 与 O1 尚未完全分辨，两条曲线之和是可靠的。');
      if (!fit.separable.M2 || !fit.separable.S2)
        note.push('记录 < ' + fit.needSemiHours.toFixed(0) + ' h，M2 与 S2 尚未完全分辨。');
    } else {
      note.push(fit.reason || '记录不足，请先运行或点击"快进"。');
    }
    $('modalNote').textContent = note.join(' ');
    $('modal').classList.add('show');
    animateDecomp();
  }

  function animateDecomp() {
    var p = (performance.now() - App.decomp.start) / App.decomp.dur;
    if (p > 1) p = 1;
    App.decomp.progress = p;
    Charts.drawDecomposition($('decompChart'), {
      fit: App.decomp.fit, tNow: viewTime(), windowHours: App.windowHours,
      progress: p, width: 880, height: 470, epoch: App.epoch
    });
    if (p < 1) App.decomp.raf = requestAnimationFrame(animateDecomp);
    else App.decomp.raf = 0;
  }

  function closeModal() {
    $('modal').classList.remove('show');
    App.modalOpen = false;
    if (App.decomp.raf) { cancelAnimationFrame(App.decomp.raf); App.decomp.raf = 0; }
    App.lastChartDraw = 0;
  }

  // ---------------------------------------------------------------------------
  //  帮助（内容来自 README.md，由 tools/build_help.py 生成 help.js）
  // ---------------------------------------------------------------------------
  function openHelp() {
    var body = $('helpBody');
    if (!body.innerHTML) {
      body.innerHTML = (window.GBA_HELP_HTML || '<p>帮助内容缺失：请先运行 tools/build_help.py 生成 help.js。</p>');
      body.scrollTop = 0;
    }
    $('helpModal').classList.add('show');
  }

  // ---------------------------------------------------------------------------
  window.addEventListener('DOMContentLoaded', init);
  // 供调试 / 自检用
  App.viewEta = viewEta;
  App.viewTime = viewTime;
  App.valMetrics = valMetrics;
  App.obsForStation = obsForStation;
  App.applyValWin = applyValWin;
  App.calibrateFromObs = calibrateFromObs;
  App.solveCalib = solveCalib;
  App.valHarmonics = valHarmonics;
  App.windReady = windReady;              // 自检/调试用
  App.allStations = allStations;
  App.valMetrics = valMetrics;
  App.valHarmonics = valHarmonics;
  App.surgeField = surgeField;
  App.hkoStationIdx = hkoStationIdx;
  App.updateHkoPanel = updateHkoPanel;
  App.runSurgeValidation = runSurgeValidation;
  App.computeSurgeMetrics = computeSurgeMetrics;
  App.updateSurgePanel = updateSurgePanel;
  App.windIndexAt = windIndexAt;
  App.windInfoAt = windInfoAt;
  App.windUVAt = windUVAt;
  App.loadSpwText = loadSpwText;          // 「选择 spw」背后的入口（文本进）
  App.loadTrackText = loadTrackText;      // 「Track 转 spw」背后的入口（文本进）
  App.alignEpochToWind = alignEpochToWind;
  App.setWindArrows = setWindArrows;
  App.defaultEpoch = defaultEpoch;
  App.fmtAbsUTC = fmtAbs;
  App.epochToInputUTC = epochToInput;
  App.inputToEpochUTC = inputToEpoch;
  App.setForceMode = setForceMode;
  App.surgeField = surgeField;
  App.showErr = showErr;
  App.openPrinciple = openPrinciple;
  App.closePrinciple = closePrinciple;
  // 给回归/基准脚本用（tools/regress_wetdry_runoff.py）：一帧的真实工作量 = advance + drawMap
  App.drawMap = drawMap;
  App.mapState = mapState;
  App.updateStatus = updateStatus;
  App.loadScenario_ = loadScenario;
  window.__App = App;
})();
