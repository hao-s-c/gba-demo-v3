/* =============================================================================
 * loader.js —— 数据加载 + 分潮格式自动识别
 *
 * 支持的分潮数据格式（自动识别，无需用户指定）：
 *
 *  A) Delft3D 导出格式（JSON）
 *     { "source": "Delft3D-FLOW ...", "boundary_points": [
 *         { "name":"bnd_001", "x":113.14, "y":21.92,
 *           "amplitude": {"M2":1.05,"S2":0.42,"N2":0.2,...},
 *           "phase":     {"M2":95.3,"S2":130.2,...} }, ... ] }
 *     也兼容 "constituents": {"M2":{"amplitude":..,"phase":..}} /
 *            {"M2":[A,phi]} / {"M2":{"A":..,"phi":..}} / 平铺 "M2_amp"/"M2_phase"
 *
 *  B) 手动输入格式（JSON）
 *     { "format":"manual", "default_constituents":{...},
 *       "points":[ {"i":0,"j":0,"idx":0,"M2":[1.05,95.3],"S2":[...],...} ] }
 *
 *  C) Delft3D-TIDE / TRIANA 文本表（.txt）
 *     name  x  y  constituent  amplitude(m)  phase(deg)
 *
 *  D) Delft 天文潮边界格式（JSON，format="delft_bc"）
 *     { "constituent_names":[...32 个...], "omega_deg_per_hour":{...},
 *       "points":[ {"name","lon","lat","amplitude":{...},"phase":{...}} ],
 *       "cells":{"idx":[开边界格点索引],"src":[指向 points 的下标]} }
 *     —— 这是把 D-Flow FM 的 Function=astronomic 边界（east/south/west 三条 .pli +
 *        三个 .bc）搬过来的结果。因为分潮有 32 个，只存 58 个支持点 + 格点映射，
 *        不逐格点展开（否则要 250 KB）。驱动用全部分潮；UI/调和分析仍拆 M2/S2/K1/O1。
 *
 * A/B/C 三种格式只取 M2 / S2 / K1 / O1 四个主要分潮，其余（N2/K2/P1/Q1/M4…）忽略并记录。
 * 点的定位方式：优先 i,j → idx → x,y(经纬度吸附到最近湿格点/边界格点)。
 * ========================================================================== */
(function (global) {
  'use strict';

  var CONSTITUENTS = ['M2', 'S2', 'K1', 'O1'];

  // ---------------------------------------------------------------------------
  //  小工具
  // ---------------------------------------------------------------------------
  function canonName(s) {
    var t = String(s).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (t === 'M02') t = 'M2';
    if (t === 'S02') t = 'S2';
    if (t === 'K01') t = 'K1';
    if (t === 'O01') t = 'O1';
    return t;
  }

  /** 大小写不敏感地在一堆候选键里找一个 */
  function pick(obj, keys) {
    if (!obj || typeof obj !== 'object') return undefined;
    var map = {};
    for (var k in obj) if (Object.prototype.hasOwnProperty.call(obj, k)) map[k.toLowerCase().trim()] = k;
    for (var i = 0; i < keys.length; i++) {
      var hit = map[String(keys[i]).toLowerCase()];
      if (hit !== undefined) return obj[hit];
    }
    return undefined;
  }

  function isPlainObject(v) { return v && typeof v === 'object' && !Array.isArray(v); }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function num(v) { var x = parseFloat(v); return isFinite(x) ? x : 0; }

  /** 判断一个 dict 是不是"分潮名 → 数值"的映射 */
  function looksLikeConstituentMap(d) {
    if (!isPlainObject(d)) return false;
    var keys = Object.keys(d);
    if (!keys.length) return false;
    for (var i = 0; i < keys.length; i++) {
      var v = d[keys[i]];
      if (!(isNum(v) || Array.isArray(v) || isPlainObject(v))) return false;
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  //  1. 从一个点对象里抽出 {M2:{A,phi}, ...}
  // ---------------------------------------------------------------------------
  function extractHarmonics(pt, phaseToDeg, notes) {
    var out = {}, found = {}, extra = [];

    // (1) 容器型：{"constituents":{"M2":{...}}}
    var cont = pick(pt, ['constituents', 'tides', 'harmonics', 'harmonic', 'components',
                         'amp_phase', 'tidal_constituents', 'tide', 'waterlevel']);
    if (looksLikeConstituentMap(cont)) {
      for (var name in cont) {
        var nm = canonName(name), v = cont[name];
        var A = 0, phi = 0, ok = false;
        if (Array.isArray(v) && v.length >= 2) { A = num(v[0]); phi = num(v[1]); ok = true; }
        else if (isNum(v)) { A = v; phi = 0; ok = true; }
        else if (isPlainObject(v)) {
          var a = pick(v, ['amplitude', 'amp', 'A', 'magnitude', 'amplitud']);
          var p = pick(v, ['phase', 'phi', 'phase_deg', 'phasedeg', 'phase_g', 'lag', 'g']);
          var prad = pick(v, ['phase_rad', 'phi_rad']);
          if (a !== undefined) { A = num(a); ok = true; }
          if (p !== undefined) { phi = num(p); }
          if (prad !== undefined) { phi = num(prad) / Math.PI * 180; }
        }
        if (!ok) continue;
        phi *= phaseToDeg;
        if (CONSTITUENTS.indexOf(nm) >= 0) { found[nm] = true; out[nm] = { A: A, phi: phi }; }
        else extra.push(nm);
      }
      return { harm: out, extra: extra };
    }

    // (2) 宽表型：amplitude{...} + phase{...} 两个字典（Delft3D 导出的常见写法）
    var ampD = pick(pt, ['amplitude', 'amp', 'amplitude_m', 'amplitudeM', 'A']);
    var phaD = pick(pt, ['phase', 'phi', 'phase_deg', 'phasedeg', 'phase_g', 'phase_gdeg', 'g']);
    var phaRadD = pick(pt, ['phase_rad', 'phi_rad']);
    if (isPlainObject(ampD) && (isPlainObject(phaD) || isPlainObject(phaRadD))) {
      for (var nm2 in ampD) {
        var cname = canonName(nm2);
        var Av = num(ampD[nm2]);
        var pv = 0;
        if (isPlainObject(phaD)) {
          for (var pk in phaD) if (canonName(pk) === cname) { pv = num(phaD[pk]); break; }
        } else if (isPlainObject(phaRadD)) {
          for (var pk2 in phaRadD) if (canonName(pk2) === cname) { pv = num(phaRadD[pk2]) * 180 / Math.PI; break; }
        }
        if (CONSTITUENTS.indexOf(cname) >= 0) { found[cname] = true; out[cname] = { A: Av, phi: pv * phaseToDeg }; }
        else extra.push(cname);
      }
      return { harm: out, extra: extra };
    }

    // (3) 平铺型：{"M2":[1.05,95.3]} / {"M2":{"A":..,"phi":..}} / {"M2_amp":1.05,"M2_phase":95.3}
    for (var key in pt) {
      if (!Object.prototype.hasOwnProperty.call(pt, key)) continue;
      var low = String(key).toLowerCase().replace(/[()\s]/g, '');

      // 3a) 形如 M2_amp / m2_phase 的扁平写法
      var mm = /^([a-z]{1,2}\d{1,2})[_-]?(amp|amplitude|a|phase|phi|phasedeg|g)$/.exec(low);
      if (mm) {
        var cn = canonName(mm[1]);
        var val = num(pt[key]);
        var cur = out[cn] || { A: 0, phi: 0 };
        if (mm[2].charAt(0) === 'a') cur.A = val; else cur.phi = val * phaseToDeg;
        if (CONSTITUENTS.indexOf(cn) >= 0) out[cn] = cur; else extra.push(cn);
        continue;
      }

      // 3b) 键名本身就是分潮名
      var cnn = canonName(key);
      if (CONSTITUENTS.indexOf(cnn) < 0) {
        // 形如 "N2": [A, phi] 的次要分潮 → 记录但不使用
        if (/^[A-Z]{1,2}\d{1,2}$/.test(cnn) && (Array.isArray(pt[key]) || isNum(pt[key]))) extra.push(cnn);
        continue;
      }
      var v3 = pt[key];
      if (Array.isArray(v3) && v3.length >= 2) {
        out[cnn] = { A: num(v3[0]), phi: num(v3[1]) * phaseToDeg };
      } else if (isPlainObject(v3)) {
        out[cnn] = {
          A: num(pick(v3, ['amplitude', 'amp', 'A'])),
          phi: num(pick(v3, ['phase', 'phi'])) * phaseToDeg
        };
      } else if (isNum(v3)) {
        out[cnn] = { A: v3, phi: 0 };
      }
    }
    return { harm: out, extra: extra };
  }

  // ---------------------------------------------------------------------------
  //  2. 格式识别
  // ---------------------------------------------------------------------------
  function detectTideFormat(raw) {
    if (typeof raw === 'string') return 'text';
    if (!isPlainObject(raw)) return 'unknown';
    var f = pick(raw, ['format', 'source_format', 'file_format']);
    if (typeof f === 'string') {
      var fl = f.toLowerCase();
      if (fl === 'delft_bc') return 'delft_bc';
      if (fl.indexOf('manual') >= 0 || fl.indexOf('手动') >= 0) return 'manual';
      if (fl.indexOf('delft') >= 0 || fl.indexOf('triana') >= 0 || fl.indexOf('d3d') >= 0) return 'delft3d';
    }
    var src = String(pick(raw, ['source', 'model', 'origin']) || '').toLowerCase();
    if (src.indexOf('delft') >= 0 || src.indexOf('triana') >= 0) return 'delft3d';
    if (pick(raw, ['boundary_points', 'constituent_names', 'constituents_list'])) return 'delft3d';
    var pts = findPoints(raw);
    if (pts && pts.length) {
      var p0 = pts[0];
      if (isPlainObject(pick(p0, ['amplitude', 'amp'])) && isPlainObject(pick(p0, ['phase', 'phi']))) return 'delft3d';
    }
    return 'manual';
  }

  function findPoints(raw) {
    if (Array.isArray(raw)) return raw;
    var keys = ['points', 'boundary_points', 'boundaryPoints', 'cells', 'stations',
                'locations', 'data', 'nodes', 'bnd', 'boundary', 'point'];
    for (var i = 0; i < keys.length; i++) {
      var v = pick(raw, [keys[i]]);
      if (Array.isArray(v)) return v;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  //  3. 归一化：统一成 {cells:[{idx,i,j,x,y,name,A:[4],phi:[4]}]}
  // ---------------------------------------------------------------------------
  /**
   * Delft 天文潮边界（format="delft_bc"）：58 个支持点 + 格点映射 + 32 个分潮。
   * 每个格点同时给 A/phi（4 个主要分潮，给 UI 用）和 Aall/phiAll（全部分潮，给求解器用）。
   */
  function normalizeDelftBc(raw, grid, notes) {
    var names = raw.constituent_names || CONSTITUENTS;
    var omega = raw.omega_deg_per_hour || {};
    var pts = raw.points || [];
    var cin = raw.cells || {};
    var idxs = cin.idx || [];
    var srcs = cin.src || [];
    var idx4 = {};
    for (var c0 = 0; c0 < 4; c0++) idx4[CONSTITUENTS[c0]] = c0;
    var cells = [], skipped = 0, notOnBoundary = 0;
    var used = {};
    for (var k = 0; k < idxs.length; k++) {
      var idx = idxs[k], src = pts[srcs[k]];
      if (!src) { skipped++; continue; }
      if (!grid.wet[idx] || !grid.isBoundary[idx]) { notOnBoundary++; continue; }
      if (used[idx]) continue;
      used[idx] = 1;
      var Aall = [], phiAll = [], A4 = [0, 0, 0, 0], phi4 = [0, 0, 0, 0];
      for (var j = 0; j < names.length; j++) {
        var nm = names[j];
        var amp = (src.amplitude && src.amplitude[nm] !== undefined) ? +src.amplitude[nm] : 0;
        var ph = (src.phase && src.phase[nm] !== undefined) ? +src.phase[nm] : 0;
        Aall.push(amp); phiAll.push(((ph % 360) + 360) % 360);
        if (idx4[nm] !== undefined) { A4[idx4[nm]] = amp; phi4[idx4[nm]] = ((ph % 360) + 360) % 360; }
      }
      var i = idx % grid.nx, j2 = Math.floor(idx / grid.nx);
      cells.push({
        idx: idx, i: i, j: j2, x: grid.cellX(i), y: grid.cellY(j2),
        name: src.name, A: A4, phi: phi4, Aall: Aall, phiAll: phiAll
      });
    }
    if (skipped) notes.push(skipped + ' 个格点的源支持点缺失，已忽略');
    if (notOnBoundary) notes.push(notOnBoundary + ' 个格点不在开边界上，已忽略');
    notes.push('驱动分潮 ' + names.length + ' 个（UI 与调和分析仍只拆 M2/S2/K1/O1）');
    return {
      format: 'delft_bc',
      source: raw.source || 'Delft D-Flow FM 天文潮开边界',
      phaseUnit: 'deg',
      constituents: { names: names.slice(), omega_deg_per_hour: omega },
      cells: cells,
      ignored: [],
      notes: notes,
      raw: raw
    };
  }

  function normalizeTideData(raw, grid, opt) {
    opt = opt || {};
    var notes = [];
    var format = detectTideFormat(raw);
    if (format === 'text') {
      raw = parseTideText(raw);
      format = 'text';
    }
    if (format === 'delft_bc') {
      var nb = normalizeDelftBc(raw, grid, notes);
      if (opt.strictBoundary !== false && grid.isBoundary) {
        // 用的是"边界格点映射"，不需要再吸附
        return nb;
      }
      return nb;
    }

    // 相位单位
    var units = pick(raw, ['units', 'unit']);
    var phaseUnit = 'deg';
    if (isPlainObject(units)) {
      var pu = pick(units, ['phase', 'phase_unit', 'angle']);
      if (typeof pu === 'string') phaseUnit = pu.toLowerCase();
    }
    var pu2 = pick(raw, ['phase_unit', 'phase_units', 'angle_unit']);
    if (typeof pu2 === 'string') phaseUnit = pu2.toLowerCase();
    var ptype = String(pick(raw, ['phase_type', 'phase_convention', 'phase_reference']) || '');
    if (/rad/i.test(ptype)) phaseUnit = 'rad';
    var phaseToDeg = (phaseUnit.indexOf('rad') === 0) ? 180 / Math.PI : 1;
    if (phaseToDeg !== 1) notes.push('检测到相位单位为弧度，已转换为度');

    // 缺省分潮（缺失分潮用默认值补）
    var defaults = {};
    var defCont = pick(raw, ['default_constituents', 'defaults', 'default']);
    if (looksLikeConstituentMap(defCont)) {
      for (var dn in defCont) {
        var cdn = canonName(dn), dv = defCont[dn];
        if (CONSTITUENTS.indexOf(cdn) < 0) continue;
        if (Array.isArray(dv)) defaults[cdn] = { A: num(dv[0]), phi: num(dv[1]) * phaseToDeg };
        else if (isPlainObject(dv)) defaults[cdn] = {
          A: num(pick(dv, ['A', 'amplitude', 'amp'])),
          phi: num(pick(dv, ['phi', 'phase'])) * phaseToDeg
        };
      }
    }

    var points = findPoints(raw) || [];
    var isOneBased = false;
    for (var q = 0; q < points.length; q++) {
      var idv = pick(points[q], ['idx', 'index', 'cell_index', 'grid_index', 'n']);
      if (isNum(idv) && idv >= grid.nx * grid.ny && idv <= grid.nx * grid.ny + 1) { isOneBased = true; break; }
    }
    if (isOneBased) notes.push('检测到格点索引从 1 开始，已转换为 0 基');

    var cells = [], used = {}, allExtra = {}, unfilled = 0, notOnBoundary = 0;

    for (var p = 0; p < points.length; p++) {
      var pt = points[p];
      var res = extractHarmonics(pt, phaseToDeg, notes);
      for (var e = 0; e < res.extra.length; e++) allExtra[res.extra[e]] = true;
      var harm = res.harm;
      if (!Object.keys(harm).length) continue;

      // 补齐 + 取出 A/phi 数组（顺序固定 M2,S2,K1,O1）
      var A = [0, 0, 0, 0], phi = [0, 0, 0, 0];
      for (var k = 0; k < 4; k++) {
        var nm = CONSTITUENTS[k];
        if (harm[nm]) { A[k] = harm[nm].A; phi[k] = ((harm[nm].phi % 360) + 360) % 360; }
        else if (defaults[nm]) { A[k] = defaults[nm].A; phi[k] = ((defaults[nm].phi % 360) + 360) % 360; unfilled++; }
      }

      // 定位到网格单元
      var loc = locatePoint(pt, grid, isOneBased);
      if (!loc) { notes.push('第 ' + (p + 1) + ' 个点无法定位到网格，已忽略'); continue; }
      if (!grid.wet[loc.idx]) { notOnBoundary++; continue; }
      if (!grid.isBoundary[loc.idx]) {
        var snap = nearestBoundary(loc.idx, grid);
        if (snap >= 0) { loc = { idx: snap, i: snap % grid.nx, j: Math.floor(snap / grid.nx), snapped: true }; }
        else { notOnBoundary++; continue; }
      }
      if (used[loc.idx]) continue;
      used[loc.idx] = 1;
      cells.push({
        idx: loc.idx, i: loc.i, j: loc.j,
        x: grid.cellX(loc.i), y: grid.cellY(loc.j),
        name: pick(pt, ['name', 'id', 'station', 'label']) || ('bnd_' + (cells.length + 1)),
        A: A, phi: phi
      });
    }

    if (notOnBoundary) notes.push(notOnBoundary + ' 个点不在湿格点/边界上，已忽略');
    if (unfilled) notes.push(unfilled + ' 个缺失分潮用默认值补齐');
    var extraNames = Object.keys(allExtra).filter(function (n) { return CONSTITUENTS.indexOf(n) < 0; });
    if (extraNames.length) notes.push('忽略非主要分潮：' + extraNames.join(', '));

    return {
      format: format,
      source: (typeof pick(raw, ['source']) === 'string' ? pick(raw, ['source']) : '') ||
              (format === 'manual' ? '手动输入分潮' : 'Delft3D 导出分潮'),
      phaseUnit: phaseUnit,
      cells: cells,
      ignored: extraNames,
      notes: notes,
      raw: raw
    };
  }

  function locatePoint(pt, grid, oneBased) {
    var iv = pick(pt, ['i', 'ix', 'col']), jv = pick(pt, ['j', 'iy', 'row']);
    if (isNum(iv) && isNum(jv)) {
      var i0 = Math.round(iv), j0 = Math.round(jv);
      if (oneBased) { i0 -= 1; j0 -= 1; }
      if (i0 >= 0 && i0 < grid.nx && j0 >= 0 && j0 < grid.ny) return { idx: j0 * grid.nx + i0, i: i0, j: j0 };
    }
    var idv = pick(pt, ['idx', 'index', 'cell_index', 'grid_index', 'n']);
    if (isNum(idv)) {
      var id = Math.round(idv);
      if (oneBased) id -= 1;
      if (id >= 0 && id < grid.nx * grid.ny) return { idx: id, i: id % grid.nx, j: Math.floor(id / grid.nx) };
    }
    var xv = pick(pt, ['x', 'lon', 'longitude', 'xlon']), yv = pick(pt, ['y', 'lat', 'latitude', 'ylat']);
    if (isNum(xv) && isNum(yv)) {
      // 经纬度吸附到最近湿格点（先按坐标定位到附近，再在小窗口里挑湿格，
      // 非均匀网格下 ±3 格可能是 3 km 也可能是 30 km，所以窗口仍按"格"走）
      if (grid.locate) {
        var lc = grid.locate(xv, yv);
        var bw = -1, bdw = 1e18;
        for (var jw = Math.max(0, lc.j - 3); jw <= Math.min(grid.ny - 1, lc.j + 3); jw++) {
          for (var iw = Math.max(0, lc.i - 3); iw <= Math.min(grid.nx - 1, lc.i + 3); iw++) {
            var iw2 = jw * grid.nx + iw;
            if (!grid.wet[iw2]) continue;
            var ddxw = (grid.cellX(iw) - xv) * Math.cos(yv * Math.PI / 180);
            var ddyw = grid.cellY(jw) - yv;
            var dw = ddxw * ddxw + ddyw * ddyw;
            if (dw < bdw) { bdw = dw; bw = iw2; }
          }
        }
        if (bw >= 0) return { idx: bw, i: bw % grid.nx, j: Math.floor(bw / grid.nx) };
      }
      // 经纬度吸附到最近湿格点
      var best = -1, bd = 1e18;
      for (var j = 0; j < grid.ny; j++) for (var i = 0; i < grid.nx; i++) {
        var idx = j * grid.nx + i;
        if (!grid.wet[idx]) continue;
        var ddx = (grid.cellX(i) - xv) * Math.cos(yv * Math.PI / 180);
        var ddy = grid.cellY(j) - yv;
        var d = ddx * ddx + ddy * ddy;
        if (d < bd) { bd = d; best = idx; }
      }
      if (best >= 0) return { idx: best, i: best % grid.nx, j: Math.floor(best / grid.nx) };
    }
    return null;
  }

  function nearestBoundary(idx, grid) {
    var nx = grid.nx, ny = grid.ny, i0 = idx % nx, j0 = Math.floor(idx / nx);
    var best = -1, bd = 1e9;
    for (var j = 0; j < ny; j++) for (var i = 0; i < nx; i++) {
      var c = j * nx + i;
      if (!grid.isBoundary[c]) continue;
      var d = (i - i0) * (i - i0) + (j - j0) * (j - j0);
      if (d < bd) { bd = d; best = c; }
    }
    return bd <= 4 ? best : -1;         // 2 格以内才吸附
  }

  // ---------------------------------------------------------------------------
  //  4. Delft3D-TIDE / TRIANA 文本表解析
  //     每行： name  x  y  constituent  amplitude  phase
  // ---------------------------------------------------------------------------
  function parseTideText(text) {
    var lines = String(text).split(/\r?\n/);
    var byName = {}, order = [];
    for (var li = 0; li < lines.length; li++) {
      var line = lines[li].replace(/\*.*$/, '').trim();       // 去掉 * 注释
      if (!line || line.charAt(0) === '#') continue;
      var f = line.split(/[\s,;\t]+/);
      if (f.length < 6) continue;
      if (!isNum(parseFloat(f[1])) || !isNum(parseFloat(f[2]))) continue;
      var nm = f[0], cn = canonName(f[3]);
      var amp = parseFloat(f[4]), ph = parseFloat(f[5]);
      if (!isFinite(amp) || !isFinite(ph)) continue;
      if (!byName[nm]) { byName[nm] = { name: nm, x: parseFloat(f[1]), y: parseFloat(f[2]), harm: {} }; order.push(nm); }
      byName[nm].harm[cn] = { A: amp, phi: ph };
    }
    var points = order.map(function (nm) {
      var o = byName[nm];
      var pt = { name: o.name, x: o.x, y: o.y };
      for (var cn in o.harm) pt[cn] = [o.harm[cn].A, o.harm[cn].phi];
      return pt;
    });
    return {
      format: 'text', source: 'Delft3D-TIDE / TRIANA 文本表示例',
      units: { amplitude: 'm', phase: 'deg' }, points: points
    };
  }

  // ---------------------------------------------------------------------------
  //  4b. D-Flow FM 风场：meteo_on_spiderweb_grid（.spw，手册 C.14.3）
  // ---------------------------------------------------------------------------
  /**
   * 解析 .spw 文本 → {n_rows, n_cols, spw_radius, steps:[{tUnix, tHours, lon, lat, pdropEye,
   *                                                    speed[][], dir[][], pdrop[][]}]}
   * 文件结构：### ... 头 → "### END OF HEADER" → 每步
   *   TIME = <x> hours since <时间>
   *   x_spw_eye = / y_spw_eye = / p_drop_spw_eye =
   *   风速 n_rows 行 × n_cols 个值
   *   风的来向（航海约定，0=正北来、顺时针）同形
   *   气压降 (Pa) 同形
   */
  function parseSpw(text) {
    var lines = String(text).split(/\r?\n/);
    var hdr = {}, li = 0, ended = false;
    for (; li < lines.length; li++) {
      var s = lines[li].trim();
      if (!s) continue;
      if (/^###\s*END OF HEADER/i.test(s)) { li++; ended = true; break; }
      if (s.charAt(0) === '#') continue;
      var e = s.indexOf('=');
      if (e > 0) hdr[s.slice(0, e).trim().toLowerCase()] = s.slice(e + 1).trim();
    }
    if (!ended) throw new Error('.spw 缺少 "### END OF HEADER"');
    var nRows = parseInt(hdr['n_rows'], 10), nCols = parseInt(hdr['n_cols'], 10);
    if (!(nRows > 0 && nCols > 0)) throw new Error('.spw 头里缺 n_rows / n_cols');
    var radius = parseFloat(hdr['spw_radius']) || 600000;

    var steps = [], cur = null;
    function pushVals(arr, vals) { arr.push(vals); }
    for (; li < lines.length; li++) {
      var t = lines[li].trim();
      if (!t || t.charAt(0) === '#') continue;
      if (/^TIME\s*=/i.test(t)) {
        var m = /^TIME\s*=\s*([-0-9.eE+]+)\s*hours?\s+since\s+(.+)$/i.exec(t);
        var th = m ? parseFloat(m[1]) : 0;
        var ref = m ? m[2].trim() : '';
        var tUnix = ref ? (Date.parse(ref.replace(/\s+/g, ' ').replace(/ \+00:00$/, 'Z')) / 1000) : 0;
        if (!isFinite(tUnix)) tUnix = 0;
        cur = { tHours: th, tUnix: tUnix + th * 3600, speed: [], dir: [], pdrop: [], timeLine: t };
        steps.push(cur);
        continue;
      }
      if (!cur) continue;
      var low = t.toLowerCase();
      if (low.indexOf('x_spw_eye') === 0) { cur.lon = parseFloat(t.split('=')[1]); continue; }
      if (low.indexOf('y_spw_eye') === 0) { cur.lat = parseFloat(t.split('=')[1]); continue; }
      if (low.indexOf('p_drop_spw_eye') === 0) { cur.pdropEye = parseFloat(t.split('=')[1]); continue; }
      var vals = t.split(/\s+/).map(parseFloat);
      if (cur.speed.length < nRows) pushVals(cur.speed, vals);
      else if (cur.dir.length < nRows) pushVals(cur.dir, vals);
      else if (cur.pdrop.length < nRows) pushVals(cur.pdrop, vals);
    }
    steps.forEach(function (st) {
      if (!st.speed.length) throw new Error('.spw 有 TIME 块但没有数据');
    });
    return {
      filetype: hdr['filetype'] || '',
      n_rows: nRows, n_cols: nCols, spw_radius: radius,
      merge_frac: parseFloat(hdr['spw_merge_frac']) || 0.5,
      steps: steps, header: hdr
    };
  }

  /**
   * 风场描述（页面展示 / 时间轴用）：从 .spw 抽出参数摘要
   */
  function spwSummary(spw) {
    return spw.steps.map(function (st) {
      var mx = 0, k, j;
      for (k = 0; k < st.speed.length; k++) {
        for (j = 0; j < st.speed[k].length; j++) if (st.speed[k][j] > mx) mx = st.speed[k][j];
      }
      return { tUnix: st.tUnix, lon: st.lon, lat: st.lat, pdropEye: st.pdropEye, vmax: mx };
    });
  }

  // ---------------------------------------------------------------------------
  //  5. 网格 / 站点解析
  // ---------------------------------------------------------------------------
  /**
   * 解析网格。支持两种写法：
   *   A) 紧凑型（本项目 data/grid_coarse.json）：
   *      { meta:{nx,ny,lon0,lat0,dlon,dlat,dx_m,dy_m}, depth:[nx*ny 个], is_boundary:[idx...] }
   *   B) 逐格点对象数组（用户自己导出的文件）：
   *      { meta:{...}, cells:[{i,j,idx,x,y,depth,is_boundary}...] }
   */
  function parseGrid(raw) {
    var meta = raw.meta || {};
    var cells = raw.cells || raw.points || null;
    var nx = meta.nx, ny = meta.ny;
    if (!nx || !ny) {
      if (cells && cells.length) {
        nx = 1; ny = 1;
        for (var q = 0; q < cells.length; q++) {
          nx = Math.max(nx, (cells[q].i || 0) + 1); ny = Math.max(ny, (cells[q].j || 0) + 1);
        }
      } else if (Array.isArray(raw.depth)) {
        throw new Error('网格缺少 meta.nx/meta.ny，无法从 depth 数组还原形状');
      }
    }
    var n = nx * ny;
    var depth = new Float64Array(n);
    var wet = new Uint8Array(n), isBoundary = new Uint8Array(n);
    var cellByIdx = new Array(n);

    if (Array.isArray(raw.depth) && raw.depth.length >= n) {
      // ---- 紧凑型 ----
      for (var k = 0; k < n; k++) depth[k] = Math.max(0, Number(raw.depth[k]) || 0);
      var bl = raw.is_boundary || raw.boundary || [];
      for (k = 0; k < bl.length; k++) {
        var bidx = (typeof bl[k] === 'number') ? bl[k] : bl[k].idx;
        if (bidx >= 0 && bidx < n) isBoundary[bidx] = 1;
      }
    } else if (cells && cells.length) {
      // ---- 逐格点对象 ----
      for (var c2 = 0; c2 < cells.length; c2++) {
        var c = cells[c2];
        var idx = c.idx !== undefined ? c.idx : (c.j * nx + c.i);
        cellByIdx[idx] = c;
        depth[idx] = Math.max(0, c.depth || 0);
        if (c.is_boundary) isBoundary[idx] = 1;
      }
    } else {
      throw new Error('网格文件里既没有 depth 数组也没有 cells 数组');
    }
    for (k = 0; k < n; k++) { if (depth[k] > 0) wet[k] = 1; }
    for (k = 0; k < n; k++) { if (isBoundary[k] && !wet[k]) isBoundary[k] = 0; }

    var dlon = meta.dlon, dlat = meta.dlat, lon0 = meta.lon0, lat0 = meta.lat0;
    var dx = meta.dx_m, dy = meta.dy_m;          // 标量（均匀）或数组（非均匀）
    if (!dx || !dy) {
      var latm = lat0 + ny * dlat / 2;
      dx = dlon * 111320 * Math.cos(latm * Math.PI / 180);
      dy = dlat * 110540;
    }
    // ---- 非均匀网格：逐列/逐行格宽 + 格心经纬度 ----
    // meta 里可以给 dx_deg/dy_deg（度）或 dx_m/dy_m（米）数组；lon_w/lat_s 是西南角。
    var varX = Array.isArray(dx), varY = Array.isArray(dy);
    var lonC = null, latC = null;
    if (Array.isArray(meta.dx_deg) && meta.lon_w !== undefined) {
      lonC = new Float64Array(nx);
      var acc = meta.lon_w;
      for (var ii = 0; ii < nx; ii++) { lonC[ii] = acc + 0.5 * meta.dx_deg[ii]; acc += meta.dx_deg[ii]; }
    }
    if (Array.isArray(meta.dy_deg) && meta.lat_s !== undefined) {
      latC = new Float64Array(ny);
      var acc2 = meta.lat_s;
      for (var jj = 0; jj < ny; jj++) { latC[jj] = acc2 + 0.5 * meta.dy_deg[jj]; acc2 += meta.dy_deg[jj]; }
    }
    // 模型域外（无网格）的格点索引列表：网格里 depth=0 混着"真陆地"和"远海"，
    // 渲染时要把远海留空，所以单独带出来（老网格没有这个字段 → null）。
    var noGrid = Array.isArray(raw.no_grid) ? raw.no_grid : null;
    // 北界上游头（虎门—狮子洋窄槽的北端，见 tools/patch_north_head.py）：
    // 旧版是闭合墙，现在是上游水位边界（sim.js 的 NORTH / northBC='head'）。
    var northHead = Array.isArray(raw.north_head) ? raw.north_head
      : (Array.isArray(meta.north_head) ? meta.north_head : null);
    var grid = {
      nx: nx, ny: ny, n: n, dx: dx, dy: dy, noGrid: noGrid, northHead: northHead,
      dxCell: varX ? Float64Array.from(dx) : null,
      dyCell: varY ? Float64Array.from(dy) : null,
      lonC: lonC, latC: latC,
      depth: depth, wet: wet, isBoundary: isBoundary,
      meta: meta, cells: cellByIdx,
      cellX: function (i) {
        if (lonC) return lonC[i];
        return (lon0 !== undefined) ? lon0 + (i + 0.5) * dlon : i * (dx || 1);
      },
      cellY: function (j) {
        if (latC) return latC[j];
        return (lat0 !== undefined) ? lat0 + (j + 0.5) * dlat : j * (dy || 1);
      },
      // 经纬度 → 最近的格（非均匀网格用二分，避免逐格遍历）
      locate: function (lon, lat) {
        var i;
        if (lonC) {
          i = 0; var lo = 0, hi = nx - 1;
          while (lo < hi) { var mid = (lo + hi) >> 1; if (lonC[mid] < lon) lo = mid + 1; else hi = mid; }
          i = lo;
          if (i > 0 && Math.abs(lonC[i - 1] - lon) < Math.abs(lonC[i] - lon)) i = i - 1;
        } else i = Math.max(0, Math.min(nx - 1, Math.floor((lon - lon0) / dlon)));
        var j;
        if (latC) {
          lo = 0; hi = ny - 1;
          while (lo < hi) { var midj = (lo + hi) >> 1; if (latC[midj] < lat) lo = midj + 1; else hi = midj; }
          j = lo;
          if (j > 0 && Math.abs(latC[j - 1] - lat) < Math.abs(latC[j] - lat)) j = j - 1;
        } else j = Math.max(0, Math.min(ny - 1, Math.floor((lat - lat0) / dlat)));
        return { i: i, j: j, idx: j * nx + i };
      }
    };
    grid.hasGeo = (lon0 !== undefined && lat0 !== undefined) || (lonC !== null);
    return grid;
  }

  function parseStations(raw, grid) {
    var arr = raw.stations || raw.points || raw;
    if (!Array.isArray(arr)) arr = [];
    return arr.map(function (s, k) {
      var idx = s.idx !== undefined ? s.idx : (s.j !== undefined ? s.j * grid.nx + s.i : null);
      if (idx === null && s.x !== undefined) {
        var loc = locatePoint(s, grid, false); idx = loc ? loc.idx : 0;
      }
      return {
        id: s.id || ('S' + k), name: s.name || ('站点' + (k + 1)),
        name_en: s.name_en || '', idx: idx,
        i: idx % grid.nx, j: Math.floor(idx / grid.nx),
        x: grid.cellX(idx % grid.nx), y: grid.cellY(Math.floor(idx / grid.nx)),
        depth: grid.depth[idx], note: s.note || ''
      };
    });
  }

  // ---------------------------------------------------------------------------
  //  6. 取数：优先 fetch JSON（http 服务）；file:// 时回落到 data/bundle.js
  // ---------------------------------------------------------------------------
  var store = {
    bundle: null,
    mode: '',
    memory: {},                     // 用户在页面上手动载入的文件
    /** 读文本（.spw 风场文件是文本，不是 JSON） */
    loadText: function (name) {
      var self = this;
      if (self.memory[name]) return Promise.resolve(self.memory[name]);
      if (self.mode === 'bundle') return Promise.resolve(self.bundle[name]);
      return fetch('data/' + name).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      }).catch(function () {
        if (!self._bundlePromise) self._bundlePromise = loadScript('data/bundle.js');
        return self._bundlePromise.then(function () {
          self.bundle = global.GBA_DATA_BUNDLE || {};
          self.mode = 'bundle';
          if (!self.bundle[name]) throw new Error('内嵌数据中找不到 ' + name);
          return self.bundle[name];
        });
      });
    },
    load: function (name) {
      var self = this;
      if (self.memory[name]) return Promise.resolve(self.memory[name]);
      if (self.mode === 'bundle') return Promise.resolve(self.bundle[name]);
      return fetch('data/' + name).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        self.mode = 'fetch';
        return r.json();
      }).catch(function () {
        // file:// 直接打开时 fetch 不可用 → 回落到 data/bundle.js（只注入一次）
        if (!self._bundlePromise) self._bundlePromise = loadScript('data/bundle.js');
        return self._bundlePromise.then(function () {
          self.bundle = global.GBA_DATA_BUNDLE || {};
          self.mode = 'bundle';
          if (!self.bundle[name]) throw new Error('内嵌数据中找不到 ' + name);
          return self.bundle[name];
        });
      });
    }
  };

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('无法加载 ' + src)); };
      document.head.appendChild(s);
    });
  }

  var API = {
    CONSTITUENTS: CONSTITUENTS,
    canonName: canonName,
    detectTideFormat: detectTideFormat,
    normalizeTideData: normalizeTideData,
    parseTideText: parseTideText,
    parseSpw: parseSpw,
    spwSummary: spwSummary,
    parseGrid: parseGrid,
    parseStations: parseStations,
    store: store
  };
  global.DataLoader = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
