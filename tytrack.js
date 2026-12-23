/* =============================================================================
 * tytrack.js —— 台风路径(tytrack) → Holland(1980) 风场 → D-Flow FM spiderweb(.spw)
 *
 * 纯 JS，无任何外部库；和 tools/tctrack_to_spw.py 是同一套公式，页面里现场转换用。
 *
 * 一、tytrack 文本格式（自动识别两种写法，UTF-8 / BOM 都吃）
 *   最小列（按顺序，制表符/空格/逗号分隔）：
 *       时间(UTC)   中心经度   中心纬度   Pc(hPa)   Vmax(m/s)   Rmax(km)
 *   可选第 7 列：
 *       B
 *   也兼容 PMOST 老写法（中心纬度在前、气压给 Pa、Rmax 给 m）：
 *       时间(UTC)   latTC   lonTC   presTC(Pa)   vmax(m/s)   rmax(m)
 *   有表头就按表头名称认列和单位；没表头就用数值范围猜：
 *       · 某一列出现 >90 的值 → 那一列是经度（据此判定"经度在前"还是"纬度在前"）
 *       · 气压 >1200 → 当 Pa 处理（÷100 得 hPa）
 *       · Rmax >200 → 当 m 处理（÷1000 得 km）
 *   时间一律按 **UTC** 解释（与 .spw / 边界分潮的相位基准一致）。
 *
 * 二、Holland(1980) 梯度风
 *       V(r) = sqrt( (B/ρ)·(Rmax/r)^B·(Penv−Pc)·exp(−(Rmax/r)^B) + (r·f/2)² ) − r·f/2
 *       B    = clamp( ρ·e·Vmax²/(Penv−Pc), 1.0, 1.5 )   （给了 B 列就直接用；都缺则 B=1.0）
 *       Rmax = 46.4·exp(−0.0155·Vmax + 0.0169·|lat|) km （缺 Rmax 列时；Willoughby&Rahn 2004）
 *       Penv = 1013 hPa = 101300 Pa ，ρ = 1.2 kg/m³ ，f = 2Ω·sin(lat)
 *       缺 Pc → Atkinson-Holliday 反推；缺 Vmax → 由 Pc 正推（同一关系式）
 *       海面入流角 20°，北半球逆时针旋 → 再取"风的来向"（航海约定 0=正北来、顺时针）
 * ========================================================================== */
(function (global) {
  'use strict';

  var DEG = Math.PI / 180;
  var PENV = 101300.0;          // Pa (1013 hPa)
  var RHO = 1.2;                // kg/m3
  var OMEGA = 7.2921e-5;        // rad/s
  var INFLOW_DEG = 20.0;        // 海面入流角

  // ---------------------------------------------------------------------------
  //  1. 解析 tytrack 文本
  // ---------------------------------------------------------------------------
  function num(s) {
    if (s === undefined || s === null) return null;
    var v = parseFloat(String(s).replace(/[^0-9eE+\-.]/g, ''));
    return isFinite(v) ? v : null;
  }

  /** 'YYYY-MM-DD HH:MM[:SS]' / 'YYYY-MM-DDTHH:MM:SSZ' / 'YYYYMMDDHH' → unix 秒（UTC） */
  function parseTime(s) {
    var m = /(\d{4})[-/]?(\d{2})[-/]?(\d{2})[T\s_]*(\d{2})?:?(\d{2})?:?(\d{2})?/.exec(String(s).trim());
    if (!m) return null;
    // 纯 10 位 'YYYYMMDDHH' 的情况：年+月+日+时
    var Y = +m[1], M = +m[2], D = +m[3], h = m[4] ? +m[4] : 0, mi = m[5] ? +m[5] : 0, se = m[6] ? +m[6] : 0;
    var t = Date.UTC(Y, M - 1, D, h, mi, se) / 1000;
    return isFinite(t) ? t : null;
  }

  /**
   * 解析 tytrack 文本 → { records:[{tUnix, lat, lon, pcPa, vmax, rmaxM, B}], notes:[] }
   * 缺项一律留 null，由后面的 Holland 步骤补。
   */
  function parse(text) {
    var notes = [];
    var lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
    var head = null;                       // 表头列名（小写）
    var rows = [];
    for (var li = 0; li < lines.length; li++) {
      var raw = lines[li];
      var s = raw.trim();
      if (!s || s.charAt(0) === '#' || s.charAt(0) === '*' || s.charAt(0) === '!') continue;
      var f = s.replace(/,/g, ' ').replace(/\t/g, ' ').split(/\s+/);
      if (f.length < 4) continue;
      // 表头行：包含字母且解析不出时间
      if (!head && parseTime(f[0] + (f[1] && /^\d/.test(f[1]) ? ' ' + f[1] : '')) === null &&
          /[a-zA-Z]/.test(s)) {
        head = f.map(function (x) { return x.toLowerCase(); });
        continue;
      }
      // 前两列拼起来当时间（'2026-07-25' + '00:00:00'）
      var tStr = f[0], rest = 1;
      if (/^\d{4}[-/]\d{2}[-/]\d{2}$/.test(f[0]) && f[1] && /^\d{1,2}:\d{2}/.test(f[1])) {
        tStr = f[0] + ' ' + f[1]; rest = 2;
      } else if (/^\d{4}\d{4}$/.test(f[0]) && f[1] && /^\d{2,4}$/.test(f[1])) {
        tStr = f[0] + ' ' + f[1]; rest = 2;      // '20260725' '00'
      }
      var tUnix = parseTime(tStr);
      if (tUnix === null) continue;
      var cols = f.slice(rest);
      if (cols.length < 3) continue;
      rows.push({ tUnix: tUnix, cols: cols });
    }
    if (!rows.length) throw new Error('tytrack 里没读到任何带时间的记录');

    // ---- 判定经纬度列序 / 单位 ----
    var colA = rows.map(function (r) { return num(r.cols[0]); });
    var colB = rows.map(function (r) { return num(r.cols[1]); });
    var maxA = 0, maxB = 0;
    colA.forEach(function (v) { if (v !== null && Math.abs(v) > maxA) maxA = Math.abs(v); });
    colB.forEach(function (v) { if (v !== null && Math.abs(v) > maxB) maxB = Math.abs(v); });
    var lonFirst = true;                                    // 文档里的最小列序：经度在前
    var pcUnit = 'hPa', rmaxUnit = 'km';
    if (head) {
      // 表头里时间占几个词（'date' 'time' 可能是两列），据此把数据列对回表头列
      var iLat = -1, iLon = -1, iPc = -1, iRm = -1, q;
      for (q = 0; q < head.length; q++) {
        if (iLat < 0 && /lat/.test(head[q])) iLat = q;
        if (iLon < 0 && /lon/.test(head[q])) iLon = q;
        if (iPc < 0 && /pres|pc|hpa|pa\b/.test(head[q])) iPc = q;
        if (iRm < 0 && /rmax|radius/.test(head[q])) iRm = q;
      }
      if (iLat >= 0 && iLon >= 0) lonFirst = iLon < iLat;
      if (iPc >= 0 && /\(pa\)|pascal/.test(head[iPc])) pcUnit = 'Pa';
      if (iRm >= 0 && /\(m\)|_m\b/.test(head[iRm])) rmaxUnit = 'm';
    } else if (maxB > 90 && maxA <= 90) {
      lonFirst = false;                                     // 第 3 列出现 >90 → 经度在后
    }
    rows.forEach(function (r) {
      var p = num(r.cols[2]);
      if (p !== null && p > 1200) pcUnit = 'Pa';            // 数值自己说明单位
      var rm = num(r.cols[3]);
      if (rm !== null && rm > 200) rmaxUnit = 'm';
    });
    notes.push('列序：' + (lonFirst ? '经度在前（标准 tytrack）' : '纬度在前（PMOST 老写法）') +
               '；气压单位 ' + pcUnit + '；Rmax 单位 ' + rmaxUnit +
               '；时间按 UTC 解释');

    var records = rows.map(function (r) {
      var A = num(r.cols[0]), B = num(r.cols[1]);
      var pc = num(r.cols[2]), vmax = num(r.cols[3]), rmax = num(r.cols[4]);
      var bcol = num(r.cols[5]);
      var lon = lonFirst ? A : B, lat = lonFirst ? B : A;
      if (lon !== null && lon > 180) lon -= 360;
      return {
        tUnix: r.tUnix,
        lat: lat, lon: lon,
        pcPa: pc === null ? null : (pcUnit === 'Pa' ? pc : pc * 100),
        vmax: vmax,
        rmaxM: rmax === null ? null : (rmaxUnit === 'm' ? rmax : rmax * 1000),
        B: (bcol !== null && bcol > 0 && bcol < 5) ? bcol : null
      };
    }).filter(function (r) { return r.lat !== null && r.lon !== null; });

    if (!records.length) throw new Error('tytrack 里没有合法的经纬度记录');
    records.sort(function (a, b) { return a.tUnix - b.tUnix; });
    return { records: records, notes: notes };
  }
  // ---------------------------------------------------------------------------
  //  2. Holland(1980)
  // ---------------------------------------------------------------------------
  function hollandB(pcPa, vmax, bDefault) {
    if (pcPa === null || vmax === null || pcPa >= PENV) return bDefault;
    var b = RHO * Math.E * vmax * vmax / (PENV - pcPa);
    return Math.max(1.0, Math.min(1.5, b));
  }
  function rmaxDefault(vmax, lat) {
    if (vmax === null) return 40000.0;
    var r = 46.4 * Math.exp(-0.0155 * vmax + 0.0169 * Math.abs(lat));
    return Math.max(15000.0, Math.min(120000.0, r * 1000.0));
  }
  function pcFromVmax(vmax) {                     // Atkinson-Holliday 反推
    if (vmax === null) return 100000.0;
    var kt = vmax / 0.514444;
    var dp = Math.pow(kt / 6.7, 1 / 0.644);
    return Math.max(88000.0, PENV - dp * 100.0);
  }
  function vmaxFromPc(pcPa) {
    var dp = Math.max(1.0, PENV - pcPa);
    return 6.7 * Math.pow(dp / 100.0, 0.644) * 0.514444;
  }
  function hollandWind(r, pcPa, rmaxM, B, lat) {
    if (!(r > 1)) return 0;
    var f = 2 * OMEGA * Math.sin(lat * DEG);
    var x = Math.pow(rmaxM / r, B);
    var term = (B / RHO) * x * (PENV - pcPa) * Math.exp(-x) + Math.pow(r * f / 2, 2);
    return Math.max(Math.sqrt(Math.max(term, 0)) - r * f / 2, 0);
  }
  /** 相对眼位置 (dx,dy) 与切向风速 → (u,v)（北半球逆时针 + 入流角） */
  function windVec(dx, dy, vt) {
    var r = Math.sqrt(dx * dx + dy * dy);
    if (r < 1e-6 || !(vt > 0)) return [0, 0];
    var ex = dx / r, ey = dy / r;                 // 径向（向外）
    var tx = -ey, ty = ex;                        // 切向（逆时针）
    var b = INFLOW_DEG * DEG;
    var ux = Math.cos(b) * tx - Math.sin(b) * ex;
    var uy = Math.cos(b) * ty - Math.sin(b) * ey;
    return [vt * ux, vt * uy];
  }
  /** 路径线性插值 */
  function interp(records, tUnix) {
    if (tUnix <= records[0].tUnix) return records[0];
    var last = records[records.length - 1];
    if (tUnix >= last.tUnix) return last;
    for (var i = 0; i < records.length - 1; i++) {
      var a = records[i], b = records[i + 1];
      if (tUnix >= a.tUnix && tUnix <= b.tUnix) {
        var w = (tUnix - a.tUnix) / Math.max(1, b.tUnix - a.tUnix);
        var f = function (k) {
          if (a[k] === null || a[k] === undefined) return b[k];
          if (b[k] === null || b[k] === undefined) return a[k];
          return a[k] + w * (b[k] - a[k]);
        };
        return {
          tUnix: tUnix, lat: f('lat'), lon: f('lon'),
          pcPa: f('pcPa'), vmax: f('vmax'), rmaxM: f('rmaxM'),
          B: (a.B !== null && a.B !== undefined) ? a.B : b.B
        };
      }
    }
    return last;
  }

  // ---------------------------------------------------------------------------
  //  3. → spiderweb (.spw 等价对象，直接喂 TideSim.WindField)
  // ---------------------------------------------------------------------------
  /**
   * @param {Object} track  parse() 的返回值
   * @param {Object} opt    {name, nRows:60, nCols:36, radius:600000, dtHours:null, maxSteps:200}
   * @returns {{spw:Object, meta:Object, notes:[string]}}
   */
  function toSpw(track, opt) {
    opt = opt || {};
    var recs = track.records;
    var nRows = opt.nRows || 60, nCols = opt.nCols || 36;
    var radius = opt.radius || 600000.0;
    var name = opt.name || 'tytrack';
    var notes = [];

    // ---- 时间轴：路径自身的时间间隔（取中位数）为主，可用 opt.dtHours 覆盖 ----
    var dtH = opt.dtHours || null;
    if (!dtH) {
      var ds = [];
      for (var q = 1; q < recs.length; q++) ds.push((recs[q].tUnix - recs[q - 1].tUnix) / 3600);
      ds.sort(function (a, b) { return a - b; });
      dtH = ds.length ? ds[Math.floor(ds.length / 2)] : 6;
      if (!(dtH >= 1)) dtH = 3;
    }
    dtH = Math.round(dtH * 100) / 100;
    var t0 = recs[0].tUnix, t1 = recs[recs.length - 1].tUnix;
    var nSteps = Math.round((t1 - t0) / (dtH * 3600)) + 1;
    var maxSteps = opt.maxSteps || 200;
    if (nSteps > maxSteps) {
      var oldH = dtH;
      dtH = Math.round((t1 - t0) / 3600 / (maxSteps - 1) * 100) / 100;
      nSteps = Math.round((t1 - t0) / (dtH * 3600)) + 1;
      notes.push('路径跨度太长：输出间隔从 ' + oldH + ' h 放宽到 ' + dtH + ' h（限 ' + maxSteps + ' 层）');
    }

    var dr = radius / nRows;
    var ang = [], j, k;
    for (j = 0; j < nCols; j++) ang.push(j * 360.0 / nCols);

    var steps = [], msteps = [];
    for (var si = 0; si < nSteps; si++) {
      var t = t0 + si * dtH * 3600;
      var s = interp(recs, t);
      var lat = s.lat, lon = s.lon;
      var pc = s.pcPa, vmax = s.vmax, rmax = s.rmaxM;
      if (pc === null) { pc = pcFromVmax(vmax); notes.push('缺 Pc 列 → 用 Atkinson-Holliday 由 Vmax 反推'); }
      if (vmax === null) { vmax = vmaxFromPc(pc); notes.push('缺 Vmax 列 → 由 Pc 正推'); }
      if (rmax === null) { rmax = rmaxDefault(vmax, lat); notes.push('缺 Rmax 列 → 用 Willoughby&Rahn 经验式'); }
      var B = (s.B !== null && s.B !== undefined) ? s.B : hollandB(pc, vmax, 1.0);
      if (s.B === null || s.B === undefined) notes.push('缺 B 列 → B=clamp(ρeVmax²/(Penv−Pc),1.0,1.5)（兜底 1.0）');
      var dp0 = Math.max(0, PENV - pc);

      var speed = [], dir = [], pdrop = [];
      for (k = 0; k < nRows; k++) {
        var r = (k + 1) * dr;
        var vt = hollandWind(r, pc, rmax, B, lat);
        var pdr = dp0 * Math.exp(-Math.pow(rmax / r, B));
        var srow = new Array(nCols), drow = new Array(nCols), prow = new Array(nCols);
        for (j = 0; j < nCols; j++) {
          var th = ang[j] * DEG;                    // 0 = 正北，顺时针
          var dx = r * Math.sin(th), dy = r * Math.cos(th);
          var uv = windVec(dx, dy, vt);
          srow[j] = vt;
          // 风的"来向"（航海约定：0=正北来，顺时针）
          drow[j] = ((Math.atan2(-uv[0], -uv[1]) / DEG) % 360 + 360) % 360;
          prow[j] = pdr;
        }
        speed.push(srow); dir.push(drow); pdrop.push(prow);
      }
      steps.push({
        tUnix: t, tHours: (t - t0) / 3600, lon: lon, lat: lat,
        pdropEye: dp0, speed: speed, dir: dir, pdrop: pdrop,
        pcPa: pc, vmax: vmax, rmaxM: rmax, B: B
      });
      msteps.push({
        t: new Date(t * 1000).toISOString().replace(/\.\d+Z$/, 'Z'),
        lat: +lat.toFixed(3), lon: +lon.toFixed(3),
        pc_hPa: +(pc / 100).toFixed(1), vmax_ms: +vmax.toFixed(1),
        rmax_km: +(rmax / 1000).toFixed(1), B: +B.toFixed(3),
        pdrop_eye_Pa: Math.round(dp0)
      });
    }

    var spw = {
      filetype: 'meteo_on_spiderweb_grid',
      n_rows: nRows, n_cols: nCols, spw_radius: radius, merge_frac: 0.5,
      steps: steps,
      header: {
        fileversion: '1.03', filetype: 'meteo_on_spiderweb_grid',
        n_rows: String(nRows), n_cols: String(nCols),
        spw_radius: String(radius), spw_merge_frac: '0.5',
        quantity1: 'wind_speed', quantity2: 'wind_from_direction', quantity3: 'p_drop'
      }
    };
    var meta = {
      name: name, source: 'tytrack（页面内 Holland 1980 现场转换）',
      t0: new Date(t0 * 1000).toISOString().replace(/\.\d+Z$/, 'Z'), t0_unix: t0,
      t1: new Date(steps[steps.length - 1].tUnix * 1000).toISOString().replace(/\.\d+Z$/, 'Z'),
      n_steps: steps.length, dt_hours: dtH, radius_m: radius,
      holland: { Penv_Pa: PENV, rho_air: RHO, inflow_deg: INFLOW_DEG,
                 B_mode: 'B = clamp(rho*e*Vmax^2/(Penv-Pc), 1.0, 1.5)（有 B 列则用文件值）' },
      steps: msteps,
      extent: { lat_min: Math.min.apply(null, msteps.map(function (x) { return x.lat; })),
                lat_max: Math.max.apply(null, msteps.map(function (x) { return x.lat; })),
                lon_min: Math.min.apply(null, msteps.map(function (x) { return x.lon; })),
                lon_max: Math.max.apply(null, msteps.map(function (x) { return x.lon; })),
                pc_min: Math.min.apply(null, msteps.map(function (x) { return x.pc_hPa; })),
                vmax_max: Math.max.apply(null, msteps.map(function (x) { return x.vmax_ms; })) }
    };
    // 去重提示
    var seen = {}, uniq = [];
    notes.forEach(function (x) { if (!seen[x]) { seen[x] = 1; uniq.push(x); } });
    return { spw: spw, meta: meta, notes: uniq };
  }

  /**
   * 由**参数**直接造一条 track（不读文件）——「参数化风场」输入用。
   * 参数化台风的经典 4 参数：中心气压 Pc、最大风速 Vmax、最大风速半径 Rmax、形状参数 B，
   * 再给眼位（经度/纬度）、移动方向与速度、时长与输出间隔，就能用 Holland(1980)
   * 现场算出一整套 spiderweb 风场（与 tytrack 转换走同一条 toSpw 通道）。
   *
   * @param {Object} p {
   *   t0Unix, hours, dtHours, lat, lon, pcHpa, vmax, rmaxKm, B,
   *   dirDeg(移动方向,0=正北顺时针), speedKmh
   * }
   * @returns {{records:Array, notes:Array}}
   */
  function paramTrack(p) {
    var notes = [];
    var t0 = +p.t0Unix || Math.floor(Date.now() / 1000);
    var hours = p.hours > 0 ? +p.hours : 48;
    var dtH = p.dtHours > 0 ? +p.dtHours : 3;
    var lat0 = +p.lat, lon0 = +p.lon;
    var pcPa = (p.pcHpa !== null && p.pcHpa !== undefined && +p.pcHpa > 0) ? +p.pcHpa * 100 : null;
    var vmax = (p.vmax !== null && p.vmax !== undefined && +p.vmax > 0) ? +p.vmax : null;
    var rmaxM = (p.rmaxKm !== null && p.rmaxKm !== undefined && +p.rmaxKm > 0) ? +p.rmaxKm * 1000 : null;
    var B = (p.B !== null && p.B !== undefined && +p.B > 0) ? +p.B : null;
    if (pcPa === null && vmax === null) throw new Error('中心气压 Pc 与最大风速 Vmax 至少给一个');
    if (pcPa === null) { pcPa = pcFromVmax(vmax); notes.push('缺 Pc → 由 Vmax 用 Atkinson-Holliday 反推为 ' + (pcPa / 100).toFixed(1) + ' hPa'); }
    if (vmax === null) { vmax = vmaxFromPc(pcPa); notes.push('缺 Vmax → 由 Pc 正推为 ' + vmax.toFixed(1) + ' m/s'); }
    if (rmaxM === null) { rmaxM = rmaxDefault(vmax, lat0); notes.push('缺 Rmax → 用 Willoughby&Rahn 经验式得 ' + (rmaxM / 1000).toFixed(1) + ' km'); }
    if (B === null) { B = hollandB(pcPa, vmax, 1.0); notes.push('缺 B → B=clamp(ρeVmax²/(Penv−Pc),1.0,1.5) 得 ' + B.toFixed(3)); }
    var dir = (p.dirDeg === undefined || p.dirDeg === null || p.dirDeg === '') ? 315 : +p.dirDeg;
    var spd = (p.speedKmh === undefined || p.speedKmh === null || p.speedKmh === '') ? 20 : +p.speedKmh;
    notes.push('参数化台风：Pc ' + (pcPa / 100).toFixed(1) + ' hPa、Vmax ' + vmax.toFixed(1) +
      ' m/s、Rmax ' + (rmaxM / 1000).toFixed(1) + ' km、B ' + B.toFixed(2) +
      '；移动 ' + dir + '° / ' + spd + ' km/h（0°=正北，顺时针）');
    var records = [];
    var n = Math.floor(hours / dtH) + 1;
    for (var q = 0; q < n; q++) {
      var th = q * dtH;
      var dist = spd * th;                                   // km
      var dN = dist * Math.cos(dir * DEG), dE = dist * Math.sin(dir * DEG);
      records.push({
        tUnix: t0 + th * 3600,
        lat: lat0 + dN / 111.32,
        lon: lon0 + dE / (111.32 * Math.max(0.2, Math.cos(lat0 * Math.PI / 180))),
        pcPa: pcPa, vmax: vmax, rmaxM: rmaxM, B: B
      });
    }
    return { records: records, notes: notes };
  }

  global.TyTrack = {
    parse: parse, toSpw: toSpw, paramTrack: paramTrack,
    hollandWind: hollandWind, hollandB: hollandB,
    PENV: PENV, RHO: RHO, INFLOW_DEG: INFLOW_DEG,
    _parseTime: parseTime
  };
})(typeof window !== 'undefined' ? window : this);
