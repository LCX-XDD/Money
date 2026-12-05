/*!
 * bundle.js —— 由 config/core/db/app/settings/consistency/scheme-sync 按原加载顺序合并
 * 各段原本都是独立 IIFE，合并后作用域不变；改动请按段内注释定位。
 */


/* ===================== config.js ===================== */

/*!
 * config.js —— 全部可配置项的单一入口（v2：多计薪方案）
 *
 * 设计原则：
 *   1. 默认方案的数值 = 改造前写死的值，保证算出来的钱和以前完全一样；
 *   2. 用户配置只存在浏览器 localStorage，不动数据库结构；
 *   3. 方案（scheme）是一张卡片：一套完整的计薪口径 + 一个名字（可写公司名）；
 *   4. 同一时刻只有一个「应用方案」，切换只影响之后看的/算的数据，不动历史记录。
 *
 * 对外接口：
 *   get()                      → 合并默认值后的配置，且把「当前方案」的计薪字段平铺在顶层
 *                                （page/core 里继续写 cfg.standardHours 就能跟着方案走）
 *   save(patch)                → 计薪字段写进当前方案，品牌字段写顶层
 *   reset()                    → 恢复默认
 *   schemes() / activeScheme() / setActiveScheme(id)
 *   saveScheme(obj)            → 新增或更新一张卡片，返回 id
 *   removeScheme(id)
 *   setTemplate(obj) / paydayAdd(obj) / paydayRemove(id) / nextPaydayGuess()
 *   adminTokenValid() / markAdminLogin()
 */
(function (root) {
  'use strict';

  var STORE_KEY = 'wageConfigV1';
  var TOKEN_KEY = 'wageAdminAt';
  var TOKEN_DAYS = 30;

  // 属于「某套计薪口径」的字段：保存时写进当前方案，而不是写顶层
  var SCHEME_FIELDS = [
    'salaryMode', 'daySalary', 'standardHours', 'salaryVersions',
    'cycleStartDay', 'targetAmount', 'lateAllowance'
  ];
  var BRAND_FIELDS = ['appName', 'docTitle', 'bookName', 'unitLabel', 'currency'];

  // get() 的只读视图缓存：key 为 localStorage 原文，写入时清空
  var viewCache = null;
  var viewCacheKey = null;

  var DEFAULT_VERSIONS = [    { from: '2026-03-01', monthlySalary: 2700 },
    { from: '2026-06-01', monthlySalary: 2900 }
  ];
  var DEFAULT_ALLOWANCE = [
    { hour: 21, amount: 15 },
    { hour: 22, amount: 20 },
    { hour: 23, amount: 25 }
  ];

  function defaultScheme(id) {
    return {
      id: id || 'default',
      name: '默认方案',
      note: '',
      salaryMode: 'hourly',
      daySalary: 150,
      standardHours: 208,
      salaryVersions: DEFAULT_VERSIONS.slice(),
      cycleStartDay: 26,
      targetAmount: 2900,
      lateAllowance: DEFAULT_ALLOWANCE.slice()
    };
  }

  var DEFAULTS = {
    appName: '工时账本',
    docTitle: '工时工资记录',
    bookName: '工资账本',
    unitLabel: '本期收入',
    currency: '¥',

    schemes: [defaultScheme('default')],
    activeSchemeId: 'default',

    // 录入模板：保存成功后自动记住，下次打开/新增记录时预填
    template: { shift: '', start: '', end: '', mealStart: '', mealEnd: '' },

    // 按班次各存一份录入模板：{ '早班': {start,end,mealStart,mealEnd,remark} }
    // 同一班次只保留一份，下次录入同班次内容不同时覆盖
    templates: {},

    // 发薪记录：{ id, at:'YYYY-MM-DD HH:MM', note }
    paydayHistory: []
  };

  function clone(v) { return JSON.parse(JSON.stringify(v)); }
  function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

  // 深合并：数组整体替换，对象递归合并
  function merge(base, patch) {
    var out = clone(base);
    Object.keys(patch || {}).forEach(function (k) {
      var v = patch[k];
      if (isObj(v) && isObj(out[k])) out[k] = merge(out[k], v);
      else if (v !== undefined) out[k] = clone(v);
    });
    return out;
  }

  function storage() {
    try { return root.localStorage; } catch (e) { return null; }
  }

  function readRaw() {
    var s = storage();
    if (!s) return {};
    try {
      var raw = s.getItem(STORE_KEY);
      if (!raw) return {};
      var obj = JSON.parse(raw);
      return isObj(obj) ? obj : {};
    } catch (e) { return {}; }
  }

function writeRaw(obj) {
    var s = storage();
    if (!s) return false;
    try {
      s.setItem(STORE_KEY, JSON.stringify(obj));
      viewCache = null;      // 写成功就作废缓存
      viewCacheKey = null;
    } catch (e) { return false; }
    // 本机每次落笔都把整份配置推到两库 —— 数据库是唯一数据源，本机只是缓存
    try {
      if (!window.__WAGE_SUPPRESS_PUSH__ && window.WageSchemeSync &&
          typeof window.WageSchemeSync.pushSoon === 'function') {
        window.WageSchemeSync.pushSoon();
      }
    } catch (e2) { /* 忽略 */ }
    return true;
  }

  function num(v, dft) {
    var n = Number(v);
    return isFinite(n) && n > 0 ? n : dft;
  }

  function cleanVersions(list) {
    var arr = Array.isArray(list) ? list : [];
    var out = arr.filter(function (v) {
      return v && String(v.from || '').slice(0, 10) && isFinite(Number(v.monthlySalary));
    }).map(function (v) {
      return { from: String(v.from).slice(0, 10), monthlySalary: Number(v.monthlySalary) };
    });
    if (!out.length) out = DEFAULT_VERSIONS.slice();
    out.sort(function (a, b) { return String(a.from).localeCompare(String(b.from)); });
    return out;
  }

  function cleanAllowance(list) {
    var arr = Array.isArray(list) ? list : [];
    var out = arr.filter(function (v) {
      return v && isFinite(Number(v.hour));
    }).map(function (v) {
      return { hour: Number(v.hour), amount: Number(v.amount) || 0 };
    });
    return out.length ? out : DEFAULT_ALLOWANCE.slice();
  }

  // 把一张卡片清洗成合法结构（补默认值、清脏数据）
  function cleanScheme(raw, fallbackId) {
    var base = defaultScheme(raw && raw.id ? String(raw.id) : (fallbackId || 'default'));
    var s = merge(base, isObj(raw) ? raw : {});
    s.id = String(s.id || fallbackId || 'default');
    s.name = String(s.name || '未命名方案').slice(0, 24);
    s.note = String(s.note || '').slice(0, 60);
    s.salaryMode = s.salaryMode === 'daily' ? 'daily' : 'hourly';
    s.daySalary = num(s.daySalary, 150);
    s.standardHours = num(s.standardHours, 208);
    s.cycleStartDay = Math.min(31, Math.max(1, Math.round(num(s.cycleStartDay, 26))));
    s.salaryVersions = cleanVersions(s.salaryVersions);
    s.lateAllowance = cleanAllowance(s.lateAllowance);
    s.targetAmount = num(s.targetAmount, s.salaryVersions[s.salaryVersions.length - 1].monthlySalary);
    return s;
  }

  /**
   * 读取并规整整份配置。
   * 兼容 v1（计薪字段直接写顶层、没有 schemes 列表）→ 自动包成「默认方案」，
   * 这样上一版留下的自定义配置不会丢。
   */
  function readCfg() {
    var raw = readRaw();
    var cfg = {
      appName: DEFAULTS.appName,
      docTitle: DEFAULTS.docTitle,
      bookName: DEFAULTS.bookName,
      unitLabel: DEFAULTS.unitLabel,
      currency: DEFAULTS.currency,
      template: clone(DEFAULTS.template),
      templates: {},
      paydayHistory: [],
      schemes: [],
      activeSchemeId: 'default'
    };

    BRAND_FIELDS.forEach(function (k) {
      // appName 允许存空串：用户想把首页顶部那行名字关掉，空就是关掉
      if (raw[k] !== undefined && raw[k] !== null && (raw[k] !== '' || k === 'appName')) cfg[k] = String(raw[k]);
    });

    if (Array.isArray(raw.schemes) && raw.schemes.length) {
      cfg.schemes = raw.schemes.map(function (s) { return cleanScheme(s); });
    } else {
      // v1 迁移：顶层 salaryMode / standardHours 等 → 默认方案
      var legacy = {};
      var hasLegacy = false;
      SCHEME_FIELDS.forEach(function (k) {
        if (raw[k] !== undefined) { legacy[k] = raw[k]; hasLegacy = true; }
      });
      cfg.schemes = [cleanScheme(hasLegacy ? legacy : null, 'default')];
      cfg.activeSchemeId = 'default';
    }

    // 去重：同 id 只保留第一张
    var seen = {};
    cfg.schemes = cfg.schemes.filter(function (s) {
      if (seen[s.id]) return false;
      seen[s.id] = true;
      return true;
    });
    if (!cfg.schemes.length) cfg.schemes = [defaultScheme('default')];

    var wanted = String(raw.activeSchemeId || '');
    cfg.activeSchemeId = cfg.schemes.some(function (s) { return s.id === wanted; })
      ? wanted : cfg.schemes[0].id;

    if (isObj(raw.template)) cfg.template = merge(DEFAULTS.template, raw.template);

    if (isObj(raw.templates)) {
      Object.keys(raw.templates).forEach(function (name) {
        var n = String(name || '').trim().slice(0, 12);
        if (!n) return;
        cfg.templates[n] = cleanTpl(raw.templates[name]);
      });
    }
    // 旧版只有一份 template：仅当「一次都没写过新结构」时迁移，否则删掉的班次会被旧字段复活
    var legacyShift = String(cfg.template.shift || '').trim();
    if (legacyShift && !raw.tplMigrated && !cfg.templates[legacyShift]) {
      cfg.templates[legacyShift] = cleanTpl(cfg.template);
    }
    cfg.tplMigrated = !!raw.tplMigrated;

    // 发薪记录：直接取原始列表（删除即删除，不留墓碑）
    if (Array.isArray(raw.paydayHistory)) {
      cfg.paydayHistory = raw.paydayHistory.filter(function (p) {
        return p && String(p.at || '').slice(0, 10);
      }).map(function (p) {
        return { id: String(p.id || p.at), at: String(p.at).slice(0, 16), note: String(p.note || '').slice(0, 40) };
      }).sort(function (a, b) { return a.at.localeCompare(b.at); });
    }

    return cfg;
  }

  function findScheme(cfg, id) {
    var hit = null;
    cfg.schemes.forEach(function (s) { if (s.id === id) hit = s; });
    return hit || cfg.schemes[0];
  }

  function activeSchemeOf(cfg) { return findScheme(cfg, cfg.activeSchemeId); }

  /**
   * 对外的 get()：整份配置 + 把当前方案的计薪字段平铺到顶层。
   * 这样 core.js / app.js 里原来写 cfg.standardHours、cfg.cycleStartDay 的地方不用改。
   */
  function get() {
    // 一次渲染会为每条记录算 money，get() 被调用上千次；按 localStorage 原文做一层缓存，
    // 配置一改（写入时清缓存）自然失效，避免每次都 JSON.parse + 清洗
    var s = storage();
    var rawStr = '';
    try { rawStr = s ? (s.getItem(STORE_KEY) || '') : ''; } catch (e) { rawStr = ''; }
    if (viewCache && viewCacheKey === rawStr) return viewCache;

    var cfg = readCfg();
    var sc = activeSchemeOf(cfg);
    var view = clone(cfg);
    SCHEME_FIELDS.forEach(function (k) { view[k] = clone(sc[k]); });
    view.activeSchemeId = sc.id;
    view.activeSchemeName = sc.name;
    view.activeScheme = clone(sc);
    viewCache = view;
    viewCacheKey = rawStr;
    return view;
  }

  // 只拿「当前方案」原始结构（不 overlay），给内部改值用
  function readCfgMut() { return readCfg(); }

  function save(patch) {
    var cfg = readCfgMut();
    var s = activeSchemeOf(cfg);
    Object.keys(patch || {}).forEach(function (k) {
      if (SCHEME_FIELDS.indexOf(k) !== -1) s[k] = clone(patch[k]);
      else if (k === 'template') cfg.template = merge(DEFAULTS.template, patch.template || {});
      else if (k === 'templates') cfg.templates = cleanTemplates(patch.templates);
      else if (k === 'paydayHistory') cfg.paydayHistory = clone(patch[k] || []);
      else if (k === 'schemes' || k === 'activeSchemeId') { /* 这两个走专用接口，不接受直接覆盖 */ }
      else if (patch[k] !== undefined) cfg[k] = clone(patch[k]);
    });
    // 洗一遍再写，避免把非法值存进去
    cfg.schemes = cfg.schemes.map(function (x) { return cleanScheme(x); });
    return writeRaw(cfg);
  }

  function reset() {
    var s = storage();
    if (!s) return false;
    try { s.removeItem(STORE_KEY); return true; } catch (e) { return false; }
  }

  function setTemplate(tpl) { return save({ template: tpl || {} }); }

  /* ---------------- 录入模板（按班次） ---------------- */

  var TPL_FIELDS = ['start', 'end', 'mealStart', 'mealEnd', 'remark'];

  function cleanTpl(t) {
    var o = { start: '', end: '', mealStart: '', mealEnd: '', remark: '' };
    if (isObj(t)) {
      TPL_FIELDS.forEach(function (k) {
        if (t[k] !== undefined && t[k] !== null) o[k] = String(t[k]).slice(0, 40);
      });
    }
    return o;
  }

  function cleanTemplates(obj) {
    var out = {};
    if (!isObj(obj)) return out;
    Object.keys(obj).forEach(function (name) {
      var n = String(name || '').trim().slice(0, 12);
      if (!n) return;
      out[n] = cleanTpl(obj[name]);
    });
    return out;
  }

  function templates() { return cleanTemplates(readCfg().templates); }

  function templateFor(shift) {
    var n = String(shift || '').trim();
    if (!n) return null;
    return readCfg().templates[n] || null;
  }

  // 记一份班次模板：内容与旧模板完全一致时不写（避免无意义的云端同步）
  function setShiftTemplate(shift, tpl) {
    var name = String(shift || '').trim().slice(0, 12);
    if (!name) return false;
    var cfg = readCfgMut();
    var next = cleanTpl(tpl);
    var prev = cfg.templates[name] ? cleanTpl(cfg.templates[name]) : null;
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return false;
    cfg.templates[name] = next;
    cfg.template = merge(DEFAULTS.template, { shift: name, start: next.start, end: next.end, mealStart: next.mealStart, mealEnd: next.mealEnd });
    cfg.tplMigrated = true;      // 标记：新结构已启用，别再拿旧 template 反推班次
    writeRaw(cfg);
    return true;
  }

  function clearTemplates() {
    var cfg = readCfgMut();
    cfg.templates = {};
    cfg.template = merge(DEFAULTS.template, {});   // 顺便忘掉「上次选的班次」
    cfg.tplMigrated = true;
    return writeRaw(cfg);
  }

  /* ---------------- 方案（卡片） ---------------- */

  function schemes() {
    return readCfg().schemes.map(function (s) { return cleanScheme(s); });
  }

  function activeScheme() {
    return cleanScheme(activeSchemeOf(readCfg()));
  }

  function setActiveScheme(id) {
    var cfg = readCfg();
    if (!cfg.schemes.some(function (s) { return s.id === id; })) return false;
    cfg.activeSchemeId = id;
    return writeRaw(cfg);
  }

  function newSchemeId() {
    return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  // 新增或更新一张卡片；不传 id 时自动生成新 id。返回最终 id。
  function saveScheme(raw) {
    var cfg = readCfg();
    var s = cleanScheme(raw, raw && raw.id ? raw.id : newSchemeId());
    var idx = -1;
    cfg.schemes.forEach(function (x, i) { if (x.id === s.id) idx = i; });
    if (idx >= 0) cfg.schemes[idx] = s;
    else cfg.schemes.push(s);
    writeRaw(cfg);
    return s.id;
  }

  function removeScheme(id) {
    var cfg = readCfg();
    if (cfg.schemes.length <= 1) return { ok: false, reason: '至少保留一个方案' };
    var idx = -1;
    cfg.schemes.forEach(function (s, i) { if (s.id === id) idx = i; });
    if (idx < 0) return { ok: false, reason: '方案不存在' };
    cfg.schemes.splice(idx, 1);
    if (cfg.activeSchemeId === id) cfg.activeSchemeId = cfg.schemes[0].id;
    writeRaw(cfg);
    return { ok: true, activeSchemeId: cfg.activeSchemeId };
  }

  /**
   * 用云端的一组卡片覆盖本机（云端是各地访问时看到的那一份，以云端为准）。
   * 只替换 schemes / activeSchemeId，品牌、录入模板、发薪记录留在本机。
   * 返回 false 表示云端数据不合法，什么都没改。
   */
  function importSchemes(list, activeId) {
    if (!Array.isArray(list) || !list.length) return false;
    var cfg = readCfg();
    var cleaned = list.map(function (s) { return cleanScheme(s); });
    var seen = {};
    cleaned = cleaned.filter(function (s) {
      if (seen[s.id]) return false;
      seen[s.id] = true;
      return true;
    });
    if (!cleaned.length) return false;
    cfg.schemes = cleaned;
    var wanted = String(activeId || '');
    cfg.activeSchemeId = cleaned.some(function (s) { return s.id === wanted; })
      ? wanted : cleaned[0].id;
    writeRaw(cfg);
    return true;
  }

  // 版本表排序后返回，保证 hourlyOf 能用顺序查找
  function versions() {
    var list = activeSchemeOf(readCfg()).salaryVersions.slice();
    list.sort(function (a, b) { return String(a.from).localeCompare(String(b.from)); });
    return list;
  }

  function currentMonthlySalary(dateStr) {
    var d = String(dateStr || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
    var list = versions();
    var hit = list[0] ? list[0].monthlySalary : 0;
    list.forEach(function (v) { if (String(v.from) <= d) hit = v.monthlySalary; });
    return Number(hit) || 0;
  }

  /* ---------------- 发薪记录 ---------------- */

  function paydayList() {
    var cfg = readCfg();
    return cfg.paydayHistory.slice().sort(function (a, b) { return a.at.localeCompare(b.at); });
  }

  function paydayAdd(entry) {
    var cfg = readCfg();
    var at = String((entry && entry.at) || '').slice(0, 16);
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(at)) return false;
    // 同一分钟重复记录直接忽略，避免连点
    if (cfg.paydayHistory.some(function (p) { return p.at === at; })) return true;
    cfg.paydayHistory.push({ id: 'pd' + at.replace(/[^0-9]/g, ''), at: at, note: String((entry && entry.note) || '').slice(0, 40) });
    cfg.paydayHistory = cfg.paydayHistory.slice(-24);
    return writeRaw(cfg);
  }

  function paydayRemove(key) {
    var cfg = readCfg();
    var k = String(key == null ? '' : key);
    // 老记录里 id 可能是同一毫秒生成的重复值，按 id 删会误伤；
    // 先按「时间点」精确定位一条，只删这一条。
    var hitAt = null;
    cfg.paydayHistory.forEach(function (p) {
      if (!hitAt && (p.at === k || String(p.id) === k)) hitAt = p.at;
    });
    if (!hitAt) return false;
    var removed = false;
    cfg.paydayHistory = cfg.paydayHistory.filter(function (p) {
      if (!removed && p.at === hitAt) { removed = true; return false; }
      return true;
    });
    // 删除就是删除：不留墓碑。云端那份由随后的 push 直接重写（没有这条就没有了）
    return writeRaw(cfg);
  }

  /**
   * 用云端那份整份覆盖本机（不做并集、不留墓碑）。
   *
   * 这是「数据库是唯一数据源」的实现方式：云端的 data 就是全部真相，
   * 本机 localStorage 只是它的本地缓存。删除之所以能跨设备生效，
   * 是因为云端那份里已经没有那条了，任何设备拉下来都会被覆盖成同一份。
   *
   * 返回 true = 本机有字段被改动（调用方要重算/刷新）。
   */
  function importAll(data) {
    if (!isObj(data)) return false;
    var cfg = readCfg();
    var changed = false;

    // 1) 计薪方案卡片
    if (Array.isArray(data.schemes) && data.schemes.length) {
      var cleaned = data.schemes.map(function (s) { return cleanScheme(s); });
      var seen = {};
      cleaned = cleaned.filter(function (s) {
        if (seen[s.id]) return false;
        seen[s.id] = true;
        return true;
      });
      if (cleaned.length) {
        var wantActive = String(data.activeSchemeId || '');
        var activeOk = cleaned.some(function (s) { return s.id === wantActive; }) ? wantActive : cleaned[0].id;
        if (JSON.stringify(cleaned) !== JSON.stringify(cfg.schemes) || activeOk !== cfg.activeSchemeId) {
          cfg.schemes = cleaned;
          cfg.activeSchemeId = activeOk;
          changed = true;
        }
      }
    }

    // 2) 发薪记录（整份覆盖：云端删掉的，本机跟着消失）
    if (Array.isArray(data.paydayHistory)) {
      var next = data.paydayHistory.filter(function (p) {
        return p && String(p.at || '').slice(0, 10);
      }).map(function (p) {
        return { id: String(p.id || p.at), at: String(p.at).slice(0, 16), note: String(p.note || '').slice(0, 40) };
      }).sort(function (a, b) { return a.at.localeCompare(b.at); }).slice(-24);
      var curKey = cfg.paydayHistory.map(function (p) { return p.at + '|' + p.note; }).join('~');
      var nextKey = next.map(function (p) { return p.at + '|' + p.note; }).join('~');
      if (curKey !== nextKey) { cfg.paydayHistory = next; changed = true; }
    }

    // 3) 录入模板
    if (isObj(data.templates)) {
      var nt = cleanTemplates(data.templates);
      if (JSON.stringify(nt) !== JSON.stringify(cfg.templates)) { cfg.templates = nt; changed = true; }
    }

    // 4) 显示设置
    BRAND_FIELDS.forEach(function (k) {
      if (data[k] === undefined || data[k] === null) return;
      if (String(data[k]) !== String(cfg[k])) { cfg[k] = String(data[k]); changed = true; }
    });

    if (changed) writeRaw(cfg);
    return changed;
  }

  // 本机是否已经存过配置（判断「这台设备用过这个工具」，避免新设备把默认卡片推到云端）
  function hasStoredConfig() {
    var s = storage();
    if (!s) return false;
    try {
      var raw = JSON.parse(s.getItem(STORE_KEY) || 'null');
      return !!(raw && typeof raw === 'object');
    } catch (e) { return false; }
  }

  function pad2(n) { return String(n).padStart(2, '0'); }
  function fmtDay(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function atToDate(at) { return new Date(String(at).replace(' ', 'T')); }

  function addMonthSameDay(d) {
    var y = d.getFullYear(), m = d.getMonth() + 1, day = d.getDate();
    var lastDay = new Date(y, m + 1, 0).getDate();   // 下个月天数
    return new Date(y, m, Math.min(day, lastDay), d.getHours(), d.getMinutes());
  }

  /**
   * 推算下次发薪：用「全部发薪记录」算中位数，而不是照搬最后一次的日期时间。
   *   间隔中位（天）+ 日号中位 → 判断是按月的节奏还是固定间隔；
   *   时刻取全部记录的中位分钟数（不被偶尔一次早发/晚发带偏）。
   * 前端一律标注「仅供参考」。
   */
  function median(nums) {
    if (!nums || !nums.length) return null;
    var s = nums.slice().sort(function (a, b) { return a - b; });
    var m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function minutesOf(at) {
    var d = atToDate(at);
    return d.getHours() * 60 + d.getMinutes();
  }

  function nextPaydayGuess() {
    var list = paydayList();
    if (!list.length) return null;

    var dates = list.map(function (p) { return atToDate(p.at); })
      .filter(function (d) { return !isNaN(d.getTime()); });
    if (!dates.length) return null;
    var last = dates[dates.length - 1];
    var lastAt = list[list.length - 1].at;

    // 间隔：相邻两次的天数差（同一天内的多条当重复，超过 70 天当断档，都不参与）
    var gaps = [];
    for (var i = 1; i < dates.length; i++) {
      var g = Math.round((dates[i].getTime() - dates[i - 1].getTime()) / 86400000);
      if (g >= 1 && g <= 70) gaps.push(g);
    }

    var gapMed = gaps.length ? Math.round(median(gaps)) : null;
    var dayNums = dates.map(function (d) { return d.getDate(); });
    var dayMed = Math.round(median(dayNums));
    var timeMin = Math.round(median(list.map(function (p) { return minutesOf(p.at); }))) || 0;
    if (timeMin < 0) timeMin = 0;
    if (timeMin > 1439) timeMin = 1439;
    var hh = Math.floor(timeMin / 60), mm = timeMin % 60;

    // 间隔落在 27~34 天 = 按月发；否则按固定天数
    var monthly = !gapMed || (gapMed >= 27 && gapMed <= 34);
    var basis = monthly ? 'monthly' : 'interval';
    var anchorDay = monthly ? dayMed : null;

    var today = new Date(); today.setHours(0, 0, 0, 0);
    var guess;

    if (monthly) {
      // 先把「本月按中位日号」的那天算出来，再逐月往后推，直到落在今天或以后
      var y = last.getFullYear(), m = last.getMonth();
      function dayInMonth(yy, mm2) {
        var lastDay = new Date(yy, mm2 + 1, 0).getDate();
        return new Date(yy, mm2, Math.min(anchorDay, lastDay), hh, mm);
      }
      guess = dayInMonth(y, m);
      if (guess.getTime() <= last.getTime()) { m += 1; guess = dayInMonth(y, m); }
      for (var k = 0; k < 24 && guess.getTime() < today.getTime(); k++) {
        m += 1;
        guess = dayInMonth(y, m);
      }
    } else {
      var step = gapMed || 30;
      guess = new Date(last.getTime());
      guess.setHours(hh, mm, 0, 0);
      for (var t = 0; t < 24 && guess.getTime() < today.getTime(); t++) {
        guess = new Date(guess.getTime() + step * 86400000);
      }
    }

    // 给一个「大概范围」：日号或间隔本身有波动时，展示最早/最晚的那一天
    var rangeFrom = null, rangeTo = null;
    if (monthly) {
      var dmin = Math.min.apply(null, dayNums), dmax = Math.max.apply(null, dayNums);
      if (dmax > dmin) { rangeFrom = dmin; rangeTo = dmax; }
    } else if (gaps.length > 1) {
      var gmin = Math.min.apply(null, gaps), gmax = Math.max.apply(null, gaps);
      if (gmax > gmin) {
        var b1 = new Date(last.getTime()); b1.setHours(hh, mm, 0, 0);
        var b2 = new Date(b1.getTime());
        b1 = new Date(b1.getTime() + gmin * 86400000);
        b2 = new Date(b2.getTime() + gmax * 86400000);
        rangeFrom = b1.getDate(); rangeTo = b2.getDate();
      }
    }

    return {
      at: fmtDay(guess) + ' ' + pad2(guess.getHours()) + ':' + pad2(guess.getMinutes()),
      basis: basis,
      intervalDays: gapMed || null,
      anchorDay: anchorDay,
      timeHHMM: pad2(hh) + ':' + pad2(mm),
      samples: list.length,
      lastAt: lastAt,
      rangeFrom: rangeFrom,
      rangeTo: rangeTo,
      gapMin: gaps.length ? Math.min.apply(null, gaps) : null,
      gapMax: gaps.length ? Math.max.apply(null, gaps) : null
    };
  }

  /* ---------------- 登录 ---------------- */

  function adminTokenValid() {
    var s = storage();
    if (!s) return false;
    try {
      var at = Number(s.getItem(TOKEN_KEY) || 0);
      if (!at) return false;
      return (Date.now() - at) < TOKEN_DAYS * 86400000;
    } catch (e) { return false; }
  }

  function markAdminLogin() {
    var s = storage();
    if (!s) return;
    try { s.setItem(TOKEN_KEY, String(Date.now())); } catch (e) { /* 忽略 */ }
  }

  root.WageConfig = {
    DEFAULTS: clone(DEFAULTS),
    STORE_KEY: STORE_KEY,
    SCHEME_FIELDS: SCHEME_FIELDS,
    get: get,
    save: save,
    reset: reset,
    setTemplate: setTemplate,
    templates: templates,
    templateFor: templateFor,
    setShiftTemplate: setShiftTemplate,
    clearTemplates: clearTemplates,
    versions: versions,
    currentMonthlySalary: currentMonthlySalary,
    schemes: schemes,
    activeScheme: activeScheme,
    setActiveScheme: setActiveScheme,
    saveScheme: saveScheme,
    removeScheme: removeScheme,
    importSchemes: importSchemes,
    paydayList: paydayList,
    paydayAdd: paydayAdd,
    paydayRemove: paydayRemove,
    importAll: importAll,
    hasStoredConfig: hasStoredConfig,
    nextPaydayGuess: nextPaydayGuess,
    adminTokenValid: adminTokenValid,
    markAdminLogin: markAdminLogin
  };
})(typeof window !== 'undefined' ? window : this);


/* ===================== core.js ===================== */

/*!
 * core.js —— 工时与金额的纯计算层
 *
 * 为什么单独抽出来：
 *   原来 calcRecordHours / getBaseWageByDate / getCycleRange 混在 5800 行的 app.js 里，
 *   页面、导出模块各有一份同逻辑副本，改一处漏一处。这里统一成唯一实现。
 *
 * 口径说明（与改造前完全一致，除非配置被用户主动修改）：
 *   - 时薪 = 当月生效月薪 ÷ 月标准工时（默认 208）
 *   - 单日基本工资 = 有效工时 × 时薪
 *   - 有效工时 = 工作时段总长 − 饭点与工作时段的重叠部分；饭点只填开始默认扣 1 小时
 *   - 计薪周期默认 26 日 ~ 次月 25 日
 *   - 休息班次工时 0、金额 0
 *
 * 唯一的行为增强：下班时间早于上班时间时按跨零点处理（20:00-05:00 = 9 小时）。
 * 白天班次不受影响，历史数据算出来的结果不变。
 */
(function (root) {
  'use strict';

  function cfg() {
    return (root.WageConfig ? root.WageConfig.get() : {})
      || {};
  }

  function hhmmToMin(v) {
    if (!v) return null;
    var parts = String(v).split(':');
    var h = Number(parts[0]);
    var m = Number(parts[1] || 0);
    if (isNaN(h) || isNaN(m)) return null;
    return h * 60 + m;
  }

  function val(rec, k) {
    if (!rec) return '';
    if (typeof rec.get === 'function') { var v = rec.get(k); return v === undefined || v === null ? '' : v; }
    var r = rec[k];
    return r === undefined || r === null ? '' : r;
  }

  function round3(n) { return Math.round((Number(n) || 0) * 1000) / 1000; }
  function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
  function round6(n) { return Math.round((Number(n) || 0) * 1e6) / 1e6; }

  // 把起止时间转成分钟区间；结束不晚于开始 → 视为跨零点
  function span(startStr, endStr) {
    var a = hhmmToMin(startStr);
    var b = hhmmToMin(endStr);
    if (a === null || b === null) return null;
    if (b <= a) b += 1440;
    return [a, b];
  }

  /**
   * 有效工时（小时）
   * 支持普通班次、拼班两段、休息、跨零点
   */
  function calcHours(rec) {
    if (!rec) return 0;
    if (String(val(rec, 'shift')) === '休息') return 0;

    var segs = [];
    var s1 = span(val(rec, 'shiftStart'), val(rec, 'shiftEnd'));
    if (s1) segs.push(s1);
    if (String(val(rec, 'shift')) === '拼班') {
      var s2 = span(val(rec, 'shiftStart2'), val(rec, 'shiftEnd2'));
      if (s2) segs.push(s2);
    }

    var worked = 0;
    segs.forEach(function (seg) { worked += seg[1] - seg[0]; });

    // 饭点：只填开始 → 默认扣 60 分钟
    var meal = 0;
    var ms = hhmmToMin(val(rec, 'mealStart'));
    if (ms !== null) {
      var raw = hhmmToMin(val(rec, 'mealEnd'));
      var me = (raw === null) ? ms + 60 : raw;
      if (me <= ms) me += 1440;            // 饭点也允许跨零点
      if (me > ms) {
        segs.forEach(function (seg) {
          var overlap = Math.min(seg[1], me) - Math.max(seg[0], ms);
          if (overlap > 0) meal += overlap;
        });
      }
    }
    return Math.max(0, (worked - meal) / 60);
  }

  /**
   * 某一天的时薪
   * 从「月薪版本表」里取生效日期 <= 该日期的最新一条
   */
  function hourlyOf(dateStr) {
    var c = cfg();
    var d = String(dateStr || '').slice(0, 10);
    var list = (root.WageConfig ? root.WageConfig.versions() : []);
    if (!list.length) return 0;
    var hit = list[0];
    if (d) {
      list.forEach(function (v) {
        if (String(v.from || '') <= d) hit = v;
      });
    }
    var monthly = Number(hit.monthlySalary) || 0;
    var hours = Number(c.standardHours) > 0 ? Number(c.standardHours) : 208;
    return monthly / hours;
  }

  /**
   * 单日基本工资
   * hourly：有效工时 × 时薪
   * daily ：出勤一天固定日薪（休息 0）
   */
  function baseMoneyOf(rec) {
    if (!rec) return 0;
    var c = cfg();
    var shift = String(val(rec, 'shift') || '');
    if (shift === '休息') return 0;

    if (String(c.salaryMode) === 'daily') {
      return round6(Number(c.daySalary) || 0);
    }
    var dateStr = String(val(rec, 'date') || '') || todayStr();
    return round6(calcHours(rec) * hourlyOf(dateStr));
  }

  function todayStr() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function daysInMonth(y, m) { return new Date(y, m + 1, 0).getDate(); }
  function clampDate(y, m, d) { return new Date(y, m, Math.min(Math.max(1, d), daysInMonth(y, m))); }

  /**
   * 计薪周期：起始日 startDay 到次月 startDay 的前一天
   * 默认 26 → 本月 26 日 ~ 次月 25 日（与原逻辑一致）
   * startDay=1 时自动变成自然月
   */
  function cycleRange(now, startDay) {
    var d = Number(startDay) || Number(cfg().cycleStartDay) || 26;
    now = now || new Date();
    var y = now.getFullYear();
    var m = now.getMonth();
    var curStart = clampDate(y, m, d);
    var start, next;
    if (now >= curStart) {
      start = curStart;
      next = clampDate(y, m + 1, d);
    } else {
      start = clampDate(y, m - 1, d);
      next = curStart;
    }
    var end = new Date(next.getTime() - 86400000);
    end.setHours(0, 0, 0, 0);
    return { cycleStart: start, cycleEnd: end };
  }

  // 某下班整点对应的补贴金额（保持原来的整点映射口径）
  function allowanceForHour(hour) {
    var list = cfg().lateAllowance || [];
    for (var i = 0; i < list.length; i++) {
      if (Number(list[i].hour) === Number(hour)) return Number(list[i].amount) || 0;
    }
    return 0;
  }

  root.WageCore = {
    hhmmToMin: hhmmToMin,
    calcHours: calcHours,
    hourlyOf: hourlyOf,
    baseMoneyOf: baseMoneyOf,
    cycleRange: cycleRange,
    allowanceForHour: allowanceForHour,
    round2: round2,
    round3: round3,
    round6: round6,
    todayStr: todayStr
  };
})(typeof window !== 'undefined' ? window : this);


/* ===================== db.js ===================== */

/*!
 * db.js —— 数据库层：上半部分是新库适配层（原 db-new.js），下半部分是双库切换/双写层（原 db-dual.js）
 *
 * 设计目标：
 *   1. 旧库（LeanCloud 老应用）和新库（新数据库）用同一套接口，业务层不用关心底层是谁；
 *   2. 支持“双写”：新增/修改/删除时同时落到两边（见本文件下半部分 db-dual 段）；
 *   3. 支持“迁库”:旧库到期关闭后，只需把读写切到新库即可。
 *
 * 支持的后端（driver）：
 *   - supabase : Supabase / PostgREST（Postgres），通过 REST 直连，无需 SDK
 *   - leancloud: 新建的 LeanCloud 应用（和旧库同结构，class 仍叫 Bill）
 *
 * 统一接口（全部 async）：
 *   db.ping()                      连通性自检
 *   db.count()                     记录总数
 *   db.list({limit,skip,order})    查列表（默认按 date 倒序）
 *   db.create(data)                新增一条，返回 id
 *   db.createMany(arr)             批量新增，返回 id 数组
 *   db.update(id, data)            按 id 修改
 *   db.remove(id)                  按 id 删除
 *
 * 记录字段（与旧库 Bill 保持一致）：
 *   date / shift / shiftStart / shiftEnd / shiftStart2 / shiftEnd2 /
 *   mealStart / mealEnd / money / allowance / title
 *   （另带 type / mealSelectVal 两个历史字段，仅做数据保真，业务不使用）
 *
 * 用法：
 *   const db = NewDB.create({ type:'supabase', url:'https://xxx.supabase.co', anonKey:'...' });
 *   await db.createMany(records);
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NewDB = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 会写入新库的字段（顺序无关，仅用于白名单过滤）
  // objectId：旧库的记录 id，双写时靠它把“改/删”精确定位到新库对应行，必须保留
  const BILL_FIELDS = [
    'objectId',
    'date', 'shift',
    'shiftStart', 'shiftEnd', 'shiftStart2', 'shiftEnd2',
    'mealStart', 'mealEnd',
    'money', 'allowance', 'title',
    'type', 'mealSelectVal',
    // 计薪方案标记：哪张「计薪方案卡片」下记的账。老记录没有这个字段，一律算默认方案
    'schemeId'
  ];

  // 记录属于哪个方案：空 → 老数据，归默认方案
  function rowSchemeId(row) {
    const v = row && row.schemeId;
    return String(v === undefined || v === null ? '' : v).trim() || 'default';
  }

  // 只保留白名单字段，并把 money / allowance 规整成数字（避免 "111.538" 这种字符串进库）
  function pickBill(data, { withLegacy = true, keepObjectId = true, withScheme = true } = {}) {
    const out = {};
    BILL_FIELDS.forEach(k => {
      if (!withLegacy && (k === 'type' || k === 'mealSelectVal')) return;
      // 新库表可能还没加 schemeId 列，探测不到列时必须剔掉，否则整次写入会被 PostgREST 拒绝
      if (!withScheme && k === 'schemeId') return;
      // LeanCloud 侧 objectId 是主键，不能再当普通字段提交，否则会被判非法
      if (!keepObjectId && k === 'objectId') return;
      if (data[k] === undefined || data[k] === null) return;
      if (k === 'money' || k === 'allowance') {
        const n = Number(data[k]);
        out[k] = isFinite(n) ? n : 0;
      } else {
        out[k] = data[k];
      }
    });
    return out;
  }

  function chunk(arr, size) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  }

  function trimEnd(s) { return String(s || '').replace(/\/+$/, ''); }

  // ============ 驱动一：LeanCloud（新应用，REST 直连，不依赖全局 AV） ============
  function leancloudDriver(cfg) {
    const base = trimEnd(cfg.serverURL);
    const cls = cfg.className || 'Bill';
    if (!base) throw new Error('LeanCloud 驱动缺少 serverURL');
    if (!cfg.appId || !cfg.appKey) throw new Error('LeanCloud 驱动缺少 appId / appKey');

    const headers = {
      'Content-Type': 'application/json',
      'X-LC-Id': cfg.appId,
      'X-LC-Key': cfg.appKey
    };

    async function req(method, path, body) {
      const res = await fetch(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON 响应 */ }
      if (!res.ok) throw new Error(`LeanCloud ${res.status} ${String(text).slice(0, 300)}`);
      return json;
    }

    return {
      name: 'leancloud',
      async ping() { await req('GET', `/1.1/classes/${cls}?limit=1`); return true; },

      async count() {
        const r = await req('GET', `/1.1/classes/${cls}?limit=0&count=1`);
        return (r && r.count) || 0;
      },

      async list({ limit = 1000, skip = 0, order = '-date' } = {}) {
        const r = await req('GET', `/1.1/classes/${cls}?limit=${limit}&skip=${skip}&order=${encodeURIComponent(order)}`);
        return (r && r.results) || [];
      },

      async create(data) {
        const r = await req('POST', `/1.1/classes/${cls}`, pickBill(data, { keepObjectId: false }));
        return (r && r.objectId) || '';
      },

      // LeanCloud 批量接口：/1.1/batch，单批最多 50 条
      async createMany(list) {
        const ids = [];
        for (const part of chunk(list, 50)) {
          const requests = part.map(d => ({
            method: 'POST',
            path: `/1.1/classes/${cls}`,
            body: pickBill(d, { keepObjectId: false })
          }));
          const r = await req('POST', '/1.1/batch', { requests });
          (r || []).forEach(item => {
            if (item && item.success && item.success.objectId) ids.push(item.success.objectId);
            else ids.push('');
          });
        }
        return ids;
      },

      async update(id, data) {
        await req('PUT', `/1.1/classes/${cls}/${encodeURIComponent(id)}`, pickBill(data, { keepObjectId: false }));
        return id;
      },

      async remove(id) {
        await req('DELETE', `/1.1/classes/${cls}/${encodeURIComponent(id)}`);
        return true;
      },

      // 新版 leancloud 库里 objectId 就是主键，双写时直接按它定位
      async findByObjectId(objectId) {
        const r = await req('GET', `/1.1/classes/${cls}/${encodeURIComponent(objectId)}`);
        return r || null;
      },
      // 按业务日期 + 方案查一行（「当天已有记录就覆盖」用；不同方案可以各有一条）
      async findByDate(date, schemeId) {
        if (!date) return null;
        const where = encodeURIComponent(JSON.stringify({ date }));
        const r = await req('GET', `/1.1/classes/${cls}?where=${where}&limit=20&order=-createdAt`);
        const rows = (r && r.results) || [];
        if (!schemeId) return rows[0] || null;
        return rows.filter(row => rowSchemeId(row) === String(schemeId))[0] || null;
      },
      async updateByObjectId(objectId, data) { return this.update(objectId, data); },
      async removeByObjectId(objectId) { return this.remove(objectId); }
    };
  }

  // ============ 驱动二：Supabase / PostgREST ============
  // 说明：numeric 字段 Supabase 会以字符串返回，这里统一转成数字
  function supabaseDriver(cfg) {
    const base = trimEnd(cfg.url);
    const table = cfg.table || 'Bill';
    if (!base) throw new Error('Supabase 驱动缺少 url');
    if (!cfg.anonKey) throw new Error('Supabase 驱动缺少 anonKey');

    // Supabase 新老两种 key 都要兼容：
    //   老版 anon key 是 JWT（eyJ 开头）→ apikey + Authorization: Bearer 都要带；
    //   新版 sb_publishable_* 不是 JWT → 只能放 apikey 头，塞进 Authorization 会被判为无效令牌。
    function headers(extra) {
      const h = {
        'apikey': cfg.anonKey,
        'Content-Type': 'application/json'
      };
      if (/^eyJ/.test(cfg.anonKey)) h['Authorization'] = 'Bearer ' + cfg.anonKey;
      return Object.assign(h, extra || {});
    }

    async function req(method, path, body, extra) {
      const res = await fetch(`${base}/rest/v1/${path}`, {
        method,
        headers: headers(extra),
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON 响应 */ }
      if (!res.ok) throw new Error(`Supabase ${res.status} ${String(text).slice(0, 300)}`);
      return { json, headers: res.headers };
    }

    function normalize(row) {
      if (!row) return row;
      if (row.money !== undefined && row.money !== null) row.money = Number(row.money);
      if (row.allowance !== undefined && row.allowance !== null) row.allowance = Number(row.allowance);
      // 统一把主键暴露成 id，业务层不用区分 objectId / uuid
      if (row.id !== undefined) row.objectId = row.objectId || row.id;
      return row;
    }

    // 新库是固定表结构：先探一次「有没有 schemeId 列」。
    //   有列  → 正常写入计薪方案标记，两库行为一致；
    //   没列  → 写入时剔掉该字段（绝不因为多一个字段把整条记录写坏），
    //          方案区分退化为「本机 localStorage 映射」，设置页会提示补列。
    let schemeColState = null;
    async function hasSchemeColumn() {
      if (schemeColState !== null) return schemeColState;
      try {
        await req('GET', `${table}?select=schemeId&limit=1`);
        schemeColState = true;
      } catch (e) {
        schemeColState = false;
      }
      return schemeColState;
    }

    return {
      name: 'supabase',
      async ping() { await req('GET', `${table}?select=id&limit=1`); return true; },

      async count() {
        const { headers: h } = await req('GET', `${table}?select=id`, undefined,
          { 'Prefer': 'count=exact', 'Range': '0-0' });
        const cr = h.get('content-range') || '';   // 形如 "0-0/270"
        const total = cr.split('/')[1];
        return total && total !== '*' ? Number(total) : 0;
      },

      async list({ limit = 1000, skip = 0, order = 'date.desc' } = {}) {
        const { json } = await req('GET',
          `${table}?select=*&order=${encodeURIComponent(order)}&limit=${limit}&offset=${skip}`);
        return (json || []).map(normalize);
      },

      async create(data) {
        const withScheme = await hasSchemeColumn();
        const { json } = await req('POST', table, pickBill(data, { withScheme }), { 'Prefer': 'return=representation' });
        const row = Array.isArray(json) ? json[0] : json;
        return (row && row.id) || '';
      },

      async createMany(list) {
        const withScheme = await hasSchemeColumn();
        const ids = [];
        for (const part of chunk(list, 200)) {
          const rows = part.map(d => pickBill(d, { withScheme }));
          // PostgREST 批量插入要求每行键集完全一致（PGRST102），
          // 历史数据里 mealEnd / type 只有部分记录有，这里统一补齐成 null
          const keys = [];
          rows.forEach(r => Object.keys(r).forEach(k => { if (keys.indexOf(k) === -1) keys.push(k); }));
          const uniform = rows.map(r => {
            const o = {};
            keys.forEach(k => { o[k] = r[k] === undefined ? null : r[k]; });
            return o;
          });
          const { json } = await req('POST', table, uniform,
            { 'Prefer': 'return=representation' });
          (json || []).forEach(row => ids.push((row && row.id) || ''));
        }
        return ids;
      },

      async update(id, data) {
        const withScheme = await hasSchemeColumn();
        await req('PATCH', `${table}?id=eq.${encodeURIComponent(id)}`, pickBill(data, { withScheme }),
          { 'Prefer': 'return=minimal' });
        return id;
      },

      async remove(id) {
        await req('DELETE', `${table}?id=eq.${encodeURIComponent(id)}`, undefined,
          { 'Prefer': 'return=minimal' });
        return true;
      },

      // ===== 双写专用：按旧库 objectId 定位（新库主键是 uuid，业务层拿不到）=====
      async findByObjectId(objectId) {
        const { json } = await req('GET',
          `${table}?select=*&objectId=eq.${encodeURIComponent(objectId)}&limit=1`);
        const row = (json || [])[0];
        return row ? normalize(row) : null;
      },

      // 返回实际被改到的行数，0 表示新库里没有这条（双写层据此补一次 insert）
      async updateByObjectId(objectId, data) {
        const withScheme = await hasSchemeColumn();
        const { json } = await req('PATCH', `${table}?objectId=eq.${encodeURIComponent(objectId)}`,
          pickBill(data, { keepObjectId: false, withScheme }), { 'Prefer': 'return=representation' });
        return (json || []).length;
      },

      // 按业务日期 + 方案查一行（同一天同方案有多行时取最新的一行）
      async findByDate(date, schemeId) {
        if (!date) return null;
        const { json } = await req('GET',
          `${table}?select=*&date=eq.${encodeURIComponent(date)}&order=createdAt.desc&limit=20`);
        const rows = (json || []).map(normalize);
        if (!schemeId) return rows[0] || null;
        return rows.filter(row => rowSchemeId(row) === String(schemeId))[0] || null;
      },

      // 返回实际被删到的行数，0 表示新库里本来就没有
      async removeByObjectId(objectId) {
        const { json } = await req('DELETE', `${table}?objectId=eq.${encodeURIComponent(objectId)}`,
          undefined, { 'Prefer': 'return=representation' });
        return (json || []).length;
      }
    };
  }

  // ============ 工厂 ============
  function create(config) {
    const cfg = config || {};
    const type = String(cfg.type || '').toLowerCase();
    if (type === 'supabase') return supabaseDriver(cfg);
    if (type === 'leancloud') return leancloudDriver(cfg);
    throw new Error(`未知的新数据库类型：${cfg.type}（目前支持 supabase / leancloud）`);
  }

  // 建表 SQL（Supabase 用），列名保持与旧库字段一致，便于数据 1:1 迁移
  const SUPABASE_SQL = `-- 新数据库建表（在 Supabase 控制台 → SQL Editor 中执行一次）
create extension if not exists pgcrypto;

create table if not exists "Bill" (
  id            uuid primary key default gen_random_uuid(),
  "objectId"    text,                              -- 旧库 objectId，便于溯源与去重
  "date"        text not null,
  "shift"       text,
  "shiftStart"  text,
  "shiftEnd"    text,
  "shiftStart2" text,
  "shiftEnd2"   text,
  "mealStart"   text,
  "mealEnd"     text,
  "money"       numeric(16,6) default 0,
  "allowance"   numeric(16,6) default 0,
  "title"       text,
  "type"        text,
  "mealSelectVal" text,
  "schemeId"    text,                              -- 计薪方案标记（哪张卡片下记的账）
  "createdAt"   timestamptz default now(),
  "updatedAt"   timestamptz default now()
);

-- 与旧库保持一致的宽松约束：不加 date 唯一约束（旧库允许同一天多条，业务层按 date 取第一条）
create index if not exists "Bill_date_idx" on "Bill" ("date" desc);

-- 允许前端用 anon key 读写（本站没有登录体系，鉴权沿用原有管理员密码）
alter table "Bill" enable row level security;
drop policy if exists "bill_read"  on "Bill";
drop policy if exists "bill_write" on "Bill";
create policy "bill_read"  on "Bill" for select using (true);
create policy "bill_write" on "Bill" for insert with check (true);
drop policy if exists "bill_update" on "Bill";
drop policy if exists "bill_delete" on "Bill";
create policy "bill_update" on "Bill" for update using (true) with check (true);
create policy "bill_delete" on "Bill" for delete using (true);
`;

  // 老表补列（已经建过表、想启用「多计薪方案」时执行一次；不执行也能用，只是换设备后方案归属会退化）
  const SCHEME_MIGRATION_SQL = `-- 给已有的 "Bill" 表补 schemeId 列（Supabase 控制台 → SQL Editor，执行一次即可）
alter table "Bill" add column if not exists "schemeId" text;
`;

  return {
    create,
    BILL_FIELDS,
    pickBill,
    SUPABASE_SQL,
    SCHEME_MIGRATION_SQL
  };
});


/* ============================================================
   以下为双库并写 / 数据源切换层（原 db-dual.js）
   已与上面的 NewDB 适配层合并成同一个 js/db.js，加载顺序天然正确：
   先定义 window.NewDB，再初始化 DB。
   ============================================================ */

/*!
 * db-dual 段 —— 双库并写 / 数据源切换层（旧库 LeanCloud + 新库 Supabase 同时存在）
 *
 * 两件事：
 *   1. 数据源切换：页面顶部「数据库」下拉决定 从哪个库读数据、增删改写到哪个库
 *        both      → 读旧库（新库同步中），写两边（双写）
 *        lean      → 只读写 LeanCloud 旧库，新库完全不动
 *        supabase  → 只读写 Supabase 新库，旧库完全不动
 *      选择会存进 localStorage，刷新后保持。
 *   2. 双写容错：新库写失败只记日志 + 进补写队列（下次进页面自动补），不阻断页面。
 *
 * 一次写入的结果会按“实际动了哪些库”逐条汇报给页面提示，例如：
 *   Supabase 新库写入成功
 *   LeanCloud 旧库修改成功；Supabase 新库修改失败：PGRST102 ...
 *
 * 依赖：js/av-min.js（旧库）；新库适配层就在本文件上半部分（原 db-new.js）。
 * 用法：DB.readRecords() / DB.saveRecord({ editId, data }) / DB.removeRecord(id)
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DB = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ==================== 配置区（换库时只改这里） ====================
  const CONFIG = {
    oldName: 'LeanCloud',
    newName: 'Supabase',
    newDB: {
      type: 'supabase',
      url: 'https://utgsqcmvtdtqnzczljur.supabase.co',
      anonKey: 'sb_publishable_IUchQsWke1OT8eKeyalCvw_aEqY3VPw',
      table: 'Bill'
    },
    sourceKey: 'activeDbSource',   // 当前数据源（localStorage）
    defaultSource: 'both',
    pendingKey: 'dualWritePending',
    readSourceKey: 'activeReadSource',   // 只切「从哪个库读」：'auto' | 'lean' | 'supabase'
    newRetry: 1,
    autoFlush: true,
    newIdPrefix: 'sb-'            // 只写新库时，给新记录生成一个稳定 objectId
  };

  // 数据源定义：targets 决定“写哪些库”，read 决定“读哪个库”
  const SOURCES = {
    both:     { label: '全部（双写）',      short: '全部', read: 'lean',     targets: ['lean', 'supabase'] },
    lean:     { label: 'LeanCloud',   short: 'LeanCloud', read: 'lean',     targets: ['lean'] },
    supabase: { label: 'Supabase',    short: 'Supabase', read: 'supabase', targets: ['supabase'] }
  };

  const ACTION = { create: '写入', update: '修改', remove: '删除' };

  // ==================== 工具 ====================
  function errText(err) {
    if (!err) return '未知原因';
    const raw = err.message || err.errMsg || err.error || err.error_description || String(err);
    const txt = String(raw).replace(/\s+/g, ' ').trim();
    return txt ? txt.slice(0, 140) : '未知原因';
  }

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  function store() {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  }

  // ==================== 旧库适配（原 script.js 里的 AV 调用搬到这里） ====================
  function oldBillClass() {
    if (typeof AV === 'undefined') throw new Error('LeanCloud SDK 未加载（js/av-min.js）');
    return AV.Object.extend('Bill');
  }

  // 记录属于哪个方案：空 → 老数据，归默认方案
  // 注意：这段「双写层」和上面的「新库适配层」是两个彼此独立的闭包，
  // 上面那份 rowSchemeId 在这里看不见，必须自带一份，
  // 否则 AV_OPS.findByDate 一取到 schemeId 就会 ReferenceError（之前 schemeId 为空时才没暴露）
  function rowSchemeId(row) {
    const v = row && row.schemeId;
    return String(v === undefined || v === null ? '' : v).trim() || 'default';
  }

  const AV_OPS = {
    async list() {
      const Bill = oldBillClass();
      const q = new AV.Query(Bill);
      q.descending('createdAt');
      q.limit(1000);
      return await q.find();
    },
    async create(data) {
      const Bill = oldBillClass();
      const obj = new Bill();
      Object.entries(data).forEach(([k, v]) => obj.set(k, v));
      await obj.save();
      return obj.id;
    },
    async update(id, data) {
      const obj = AV.Object.createWithoutData('Bill', id);
      Object.entries(data).forEach(([k, v]) => obj.set(k, v));
      await obj.save();
      return id;
    },
    async remove(id) {
      await AV.Object.createWithoutData('Bill', id).destroy();
      return true;
    },
    async exists(id) {
      try {
        const obj = AV.Object.createWithoutData('Bill', id);
        await obj.fetch();
        // LeanCloud 对已经不存在的 objectId 也可能回 200 + 空对象（不抛错），
        // 只看「没报错」会误判成「还在」，编辑时就会被 PUT 404 卡死。必须确认真取到字段。
        const attrs = obj.attributes || {};
        return Object.keys(attrs).length > 0;
      } catch (e) {
        return false;
      }
    },
    // 按业务日期 + 方案查一行（一天一条：新增当天已有记录时改为覆盖；不同方案互不影响）
    async findByDate(date, schemeId) {
      if (!date) return null;
      const Bill = oldBillClass();
      const q = new AV.Query(Bill);
      q.equalTo('date', date);
      q.descending('createdAt');
      q.limit(20);
      const rows = await q.find();
      const list = rows || [];
      let one = null;
      if (schemeId) {
        one = list.filter(o => rowSchemeId({ schemeId: o.get ? o.get('schemeId') : o.schemeId }) === String(schemeId))[0] || null;
      } else {
        one = list[0] || null;
      }
      return one ? { id: one.id, objectId: one.id, createdAt: one.createdAt } : null;
    }
  };

  // ==================== 新库句柄 ====================
  let dbCache = null;
  function getNewDB() {
    if (dbCache) return dbCache;
    if (typeof NewDB === 'undefined') throw new Error('未加载 js/db.js，新库不可用');
    dbCache = NewDB.create(CONFIG.newDB);
    return dbCache;
  }

  // ==================== 数据源读写 ====================
  function getSource() {
    const s = store();
    const v = s ? s.getItem(CONFIG.sourceKey) : '';
    return SOURCES[v] ? v : CONFIG.defaultSource;
  }

  function setSource(v) {
    const key = SOURCES[v] ? v : CONFIG.defaultSource;
    const s = store();
    if (s) s.setItem(CONFIG.sourceKey, key);
    return key;
  }

  function sourceLabel(v) {
    const key = SOURCES[v] ? v : getSource();
    return SOURCES[key].label;
  }

  function sourceShort(v) {
    const key = SOURCES[v] ? v : getSource();
    return SOURCES[key].short;
  }

  // ---------- 只切读取：不影响 activeDbSource（写哪些库）----------
  // 'auto' = 跟随当前数据源定义；'lean' / 'supabase' = 手动指定从哪个库读
  function getReadSource() {
    const s = store();
    const v = s ? s.getItem(CONFIG.readSourceKey) : '';
    return (v === 'lean' || v === 'supabase') ? v : 'auto';
  }

  function setReadSource(v) {
    const key = (v === 'lean' || v === 'supabase') ? v : 'auto';
    const s = store();
    if (s) {
      if (key === 'auto') s.removeItem(CONFIG.readSourceKey);
      else s.setItem(CONFIG.readSourceKey, key);
    }
    return key;
  }

  // 实际读哪一边：手动指定优先，否则跟随数据源定义
  function resolveRead(source) {
    const over = getReadSource();
    if (over !== 'auto') return over;
    const key = SOURCES[source] ? source : getSource();
    return SOURCES[key].read;
  }

  function readLabel(v) {
    const read = resolveRead(v);
    return SOURCES[read] ? SOURCES[read].label : '';
  }

  // 把新库的一行包成“和 AV.Object 一样能用 get()”的对象，渲染层不用改
  function shimRow(row) {
    const raw = Object.assign({}, row);
    // AV.Object 上 createdAt 是 Date，页面会直接 new Date(item.createdAt) 取时分秒；
    // 新库返回的是 ISO 字符串，这里统一转成 Date，避免显示成 NaN:NaN:NaN
    const toDate = (v) => {
      if (!v) return null;
      const d = v instanceof Date ? v : new Date(v);
      return isNaN(d.getTime()) ? null : d;
    };
    return {
      id: row.objectId || row.id || '',
      objectId: row.objectId || row.id || '',
      createdAt: toDate(raw.createdAt || raw.created_at),
      updatedAt: toDate(raw.updatedAt || raw.updated_at),
      _raw: raw,
      _isNewDBRow: true,
      get(k) { return raw[k]; },
      set(k, v) { raw[k] = v; return this; },
      toJSON() { return Object.assign({}, raw); }
    };
  }

  async function readFromNew() {
    const db = getNewDB();
    const rows = await db.list({ limit: 1000, order: 'createdAt.desc' });
    return (rows || []).map(shimRow);
  }

  async function readRecords(source) {
    // 读哪一边由「读取库」开关决定（默认跟随数据源定义），写哪边仍由 targets 决定
    const read = resolveRead(source);
    if (read === 'supabase') return await readFromNew();
    return await AV_OPS.list();   // 旧库原样返回 AV.Object，业务代码无需改动
  }

  // ==================== 双写核心 ====================
  function makeDual(opts) {
    const oldName = opts.oldName || CONFIG.oldName;
    const newName = opts.newName || CONFIG.newName;
    const oldOps = opts.oldOps;
    const getDb = opts.getNewDB;
    const storage = opts.storage || store();
    const pendingKey = opts.pendingKey || CONFIG.pendingKey;
    const retryTimes = opts.newRetry === undefined ? CONFIG.newRetry : opts.newRetry;

    function queueAdd(item) {
      if (!storage) return;
      try {
        const q = JSON.parse(storage.getItem(pendingKey) || '[]');
        q.push(item);
        storage.setItem(pendingKey, JSON.stringify(q.slice(-80)));
      } catch (e) { /* 队列失败不影响主流程 */ }
    }

    function queueAll() {
      if (!storage) return [];
      try { return JSON.parse(storage.getItem(pendingKey) || '[]') || []; } catch (e) { return []; }
    }

    function queueSave(list) {
      if (!storage) return;
      try { storage.setItem(pendingKey, JSON.stringify(list.slice(-80))); } catch (e) { /* ignore */ }
    }

    // 同步一条记录到新库（幂等：有则改、无则补建；对象 id 对不上时按「日期」兜底，避免同一天出现两行）
    async function mirror(mode, objectId, data) {
      const db = getDb();
      if (mode === 'remove') {
        let removed = await db.removeByObjectId(objectId);
        if (!removed && data && data.date) {
          // objectId 对不上：按日期 + 方案兜底，把那天同方案残留的那行删掉（不动别的方案的记录）
          const byDate = await db.findByDate(data.date, data.schemeId);
          if (byDate) {
            if (byDate.objectId) removed = await db.removeByObjectId(byDate.objectId);
            if (!removed && byDate.id) { await db.remove(byDate.id); removed = 1; }
          }
        }
        if (!removed) throw new Error('Supabase 里没有找到这条记录');
        return;
      }
      if (!objectId) throw new Error('缺少 objectId，无法定位 Supabase 记录');
      if (mode === 'update') {
        const changed = await db.updateByObjectId(objectId, data);
        if (changed > 0) return;
        // 新库里没有这个 objectId：如果当天同方案已有一行（objectId 不同，例如之前只在新库建过），就地覆盖并把它对齐
        const byDate = data && data.date ? await db.findByDate(data.date, data.schemeId) : null;
        if (byDate && byDate.id) {
          await db.update(byDate.id, Object.assign({}, data, { objectId }));
          return;
        }
        await db.create(Object.assign({}, data, { objectId }));
        return;
      }
      const exist = await db.findByObjectId(objectId);
      if (exist) await db.updateByObjectId(objectId, data);
      else await db.create(Object.assign({}, data, { objectId }));
    }

    // 「一天一条」：新增时若该库当天同方案已有记录，就覆盖它，而不是再插一条
    async function upsertNewByDate(payload, preferObjectId) {
      const db = getDb();
      const date = payload && payload.date;
      const byDate = date ? await db.findByDate(date, payload.schemeId) : null;

      if (!byDate) {
        const oid = preferObjectId || newObjectId();
        await mirrorWithRetry('create', oid, payload);
        return { replaced: false, id: oid };
      }

      const existingOid = byDate.objectId || '';

      // 双写场景：目标 objectId（旧库 id）与这行的 objectId 不同
      if (preferObjectId && existingOid && existingOid !== preferObjectId) {
        let byId = null;
        try { byId = await db.findByObjectId(preferObjectId); } catch (e) { byId = null; }
        if (byId && String(byId.id) !== String(byDate.id)) {
          // 同一天存在两行：保留目标 id 那行，删掉按日期找到的重复行
          await removeNewRow(byDate);
          await mirrorWithRetry('update', preferObjectId, payload);
          return { replaced: true, id: preferObjectId };
        }
        // 该行 objectId 与目标不同：按自身主键覆盖，并把 objectId 对齐成旧库 id
        await db.update(byDate.id, Object.assign({}, payload, { objectId: preferObjectId }));
        return { replaced: true, id: preferObjectId };
      }

      if (preferObjectId && !existingOid) {
        await db.update(byDate.id, Object.assign({}, payload, { objectId: preferObjectId }));
        return { replaced: true, id: preferObjectId };
      }

      // 单库模式，或 objectId 已一致：就地覆盖
      if (existingOid) await db.updateByObjectId(existingOid, payload);
      else await db.update(byDate.id, payload);
      return { replaced: true, id: existingOid || preferObjectId || '' };
    }

    async function removeNewRow(row) {
      const db = getDb();
      if (row.objectId) {
        const n = await db.removeByObjectId(row.objectId);
        if (n > 0) return;
      }
      if (row.id) await db.remove(row.id);
    }

    async function mirrorWithRetry(mode, objectId, data) {
      let lastErr = null;
      for (let i = 0; i <= retryTimes; i++) {
        try {
          await mirror(mode, objectId, data);
          return;
        } catch (e) {
          lastErr = e;
          if (i < retryTimes) await sleep(400);
        }
      }
      throw lastErr;
    }

    function newObjectId() {
      return CONFIG.newIdPrefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    }

    function buildResult(mode, parts, ok, note) {
      const act = ACTION[mode];
      const replaced = parts.some(p => p.ok && p.replaced);
      let theme = 'success', title = `${act}成功`;
      if (!ok) {
        const anyOk = parts.some(p => p.ok);
        theme = anyOk ? 'warning' : 'error';
        title = anyOk ? `${act}部分失败` : `${act}失败`;
      } else if (replaced) {
        title = `${act}成功 · 已覆盖当天记录`;
      }
      return {
        mode, ok, allOk: parts.every(p => p.ok), replaced,
        theme, title,
        description: parts.map(p => {
          if (!p.ok) return `${p.name}${act}失败：${p.err || '未知原因'}`;
          if (p.replaced) return `${p.name}已存在数据，已覆盖`;
          return `${p.name}${act}成功`;
        }).join('；') + (note ? `（${note}）` : ''),
        parts
      };
    }

    // 新增 / 修改
    async function saveRecord({ editId, data, source, onStep }) {
      const key = SOURCES[source] ? source : getSource();
      const targets = SOURCES[key].targets;
      const isEdit = !!(editId && String(editId).trim());
      const needLean = targets.indexOf('lean') !== -1;
      const needNew = targets.indexOf('supabase') !== -1;
      // 进度回调：页面据此显示「正在写入 ①旧库 … ②新库 …」，只做提示，不改变写入顺序与结果
      const emit = (ev) => {
        if (typeof onStep !== 'function') return;
        try { onStep(ev); } catch (e) { console.warn('[双写] 进度回调异常', e); }
      };
      emit({ phase: 'plan', mode: isEdit ? 'update' : 'create', lean: needLean, supabase: needNew });
      const stepTotal = (needLean ? 1 : 0) + (needNew ? 1 : 0);
      const oldId0 = isEdit ? String(editId).trim() : '';
      const mode = isEdit ? 'update' : 'create';
      const payload = Object.assign({}, data || {});
      const parts = [];
      let ok = false, note = '', finalId = oldId0;

      // ---- 旧库 ----
      let oldOk = false, oldErr = '', oldId = oldId0, oldExists = true, oldReplaced = false;
      let oldRecreated = false;
      if (needLean) {
        emit({ phase: 'start', target: 'lean', name: oldName, index: 1, total: stepTotal });
        try {
          if (isEdit) { await oldOps.update(oldId0, payload); oldExists = true; }
          else {
            // 一天一条：旧库当天同方案已有记录就直接覆盖，不再插第二条
            const sameDay = await oldOps.findByDate(payload.date, payload.schemeId);
            if (sameDay && sameDay.id) {
              await oldOps.update(sameDay.id, payload);
              oldId = sameDay.id;
              oldReplaced = true;
            } else {
              oldId = await oldOps.create(payload);
            }
          }
          if (!oldId) throw new Error('LeanCloud 未返回 objectId');
          oldOk = true;
        } catch (e) {
          oldErr = errText(e);
          // 只在新区里创建的记录，旧库本来就没有；判断一下，避免“旧库报错 → 整次失败”
          if (isEdit) { try { oldExists = await oldOps.exists(oldId0); } catch (e2) { oldExists = false; } }
          // 旧库里这条已经不在了（例如在别的设备上删过，本机列表还没刷新）：
          // 直接按当前内容补建一条，别让「修改」卡死在 404，也顺带把两库重新对齐
          if (isEdit && !oldExists) {
            try {
              const sameDayOld = await oldOps.findByDate(payload.date, payload.schemeId);
              if (sameDayOld && sameDayOld.id) {
                // 那天同方案已有一行（旧 id 只是列表残留）：改它，等价于覆盖当天记录
                await oldOps.update(sameDayOld.id, payload);
                oldId = sameDayOld.id;
                oldReplaced = true;
              } else {
                oldId = await oldOps.create(payload);
                oldRecreated = true;
              }
              oldErr = '';
              oldOk = true;
            } catch (e3) {
              oldErr = errText(e3);
            }
          }
        }
        emit({ phase: 'done', target: 'lean', name: oldName, ok: oldOk, replaced: oldReplaced, err: oldErr });
      }

      // ---- 新库 ----
      let newOk = false, newErr = '', newReplaced = false;
      if (needNew) {
        emit({ phase: 'start', target: 'supabase', name: newName, index: needLean ? 2 : 1, total: stepTotal });
        if (oldOk || !oldExists || targets.indexOf('lean') === -1) {
          try {
            if (mode === 'create') {
              // 双写时用旧库 id；只写新库时生成一个稳定 id。当天已有记录则该库同样覆盖
              const objectId = oldOk ? oldId : newObjectId();
              const up = await upsertNewByDate(payload, oldOk ? objectId : '');
              finalId = finalId || up.id || objectId;
              newReplaced = !!up.replaced;
              newOk = true;
            } else if (oldRecreated || oldReplaced || !oldExists) {
              // 旧库的 objectId 变了（补建 / 覆盖了当天另一行），或者这条在旧库里本来就没有：
              // 新库不能拿旧 id 去 update，按「日期 + 方案」对齐——有那天的行就覆盖，没有就用新 id 建一条
              const up2 = await upsertNewByDate(payload, oldId);
              finalId = finalId || (up2 && up2.id) || oldId;
              newReplaced = !!(up2 && up2.replaced);
              newOk = true;
            } else {
              await mirrorWithRetry('update', oldId0, payload);
              newOk = true;
            }
          } catch (e) {
            newErr = errText(e);
            queueAdd({ mode, objectId: isEdit ? oldId0 : (oldId || finalId), data: payload, ts: Date.now(), reason: newErr });
          }
        } else {
          newErr = 'LeanCloud 未写入成功，本次未同步 Supabase（避免两库不一致）';
        }
        emit({ phase: 'done', target: 'supabase', name: newName, ok: newOk, replaced: newReplaced, err: newErr });
      }

      if (targets.indexOf('lean') !== -1) parts.push({ name: oldName, ok: oldOk, err: oldErr, replaced: oldReplaced });
      if (needNew) parts.push({ name: newName, ok: newOk, err: newErr, replaced: newReplaced });

      // 页面是否继续（清空表单 + 刷新列表）
      ok = targets.indexOf('lean') === -1 ? newOk : (oldOk || (newOk && !oldExists));
      if (oldRecreated && oldOk) note = '旧库里这条已经被删掉，已按刚才的内容重新写回';
      else if (oldErr && !oldOk && newOk && !oldExists) note = '该记录只存在于 Supabase';

      const result = buildResult(mode, parts, ok, note);
      result.id = oldOk ? oldId : finalId;
      log(result);
      return result;
    }

    // 删除（date 可选：新库里 objectId 对不上时，按业务日期 + 方案找到那天那行再删，避免残留重复行）
    async function removeRecord(objectId, source, date, schemeId) {
      const key = SOURCES[source] ? source : getSource();
      // 删除一律两边一起删：单库模式下只删一边，两库就分家了
      const targets = (SOURCES.both && SOURCES.both.targets) || SOURCES[key].targets;
      const id = String(objectId || '').trim();
      const mode = 'remove';

      if (!id) {
        return buildResult(mode, targets.map(t => ({ name: t === 'lean' ? oldName : newName, ok: false, err: '记录 id 为空' })), false);
      }

      const parts = [];
      let oldOk = false, oldErr = '', oldExists = true;

      if (targets.indexOf('lean') !== -1) {
        try {
          await oldOps.remove(id);
          oldOk = true;
        } catch (e) {
          oldErr = errText(e);
          try { oldExists = await oldOps.exists(id); } catch (e2) { oldExists = false; }
        }
      }

      let newOk = false, newErr = '';
      if (targets.indexOf('supabase') !== -1) {
        if (oldOk || !oldExists || targets.indexOf('lean') === -1) {
          try {
            await mirrorWithRetry('remove', id, date ? { date, schemeId } : null);
            newOk = true;
          } catch (e) {
            newErr = errText(e);
            queueAdd({ mode, objectId: id, data: date ? { date, schemeId } : null, ts: Date.now(), reason: newErr });
          }
        } else {
          newErr = 'LeanCloud 未删除成功，本次未同步 Supabase（避免两库不一致）';
        }
      }

      if (targets.indexOf('lean') !== -1) parts.push({ name: oldName, ok: oldOk, err: oldErr });
      if (targets.indexOf('supabase') !== -1) parts.push({ name: newName, ok: newOk, err: newErr });

      const ok = targets.indexOf('lean') === -1 ? newOk : (oldOk || (newOk && !oldExists));
      const note = (oldErr && !oldOk && newOk && !oldExists) ? '该记录只存在于 Supabase' : '';
      const result = buildResult(mode, parts, ok, note);
      log(result);
      return result;
    }

    // 补写队列：下次进页面把上次写新库失败的记录补齐
    async function flushPending() {
      const list = queueAll();
      if (!list.length) return { total: 0, fixed: 0, left: 0 };
      const left = [];
      let fixed = 0;
      for (const item of list) {
        try {
          await mirrorWithRetry(item.mode, item.objectId, item.data);
          fixed++;
        } catch (e) {
          item.reason = errText(e);
          left.push(item);
        }
      }
      queueSave(left);
      if (fixed) console.log(`[双写补写] 本次补齐 ${fixed} 条，剩余 ${left.length} 条`);
      return { total: list.length, fixed, left: left.length };
    }

    function log(result) {
      console[result.allOk ? 'log' : 'warn'](`[数据源:${sourceShort()}] ${ACTION[result.mode]}｜${result.description}`);
      (result.parts || []).forEach(p => { if (!p.ok) console.warn(`[${p.name}] 原始错误 → ${p.err}`); });
    }

    return { saveRecord, removeRecord, flushPending, pendingList: queueAll };
  }

  // ==================== 默认实例 ====================
  const dual = makeDual({ oldOps: AV_OPS, getNewDB });

  if (typeof window !== 'undefined' && CONFIG.autoFlush) {
    window.addEventListener('load', function () {
      setTimeout(function () {
        dual.flushPending().catch(function (e) { console.warn('[双写] 补写失败', e); });
      }, 1500);
    });
  }

  return {
    CONFIG,
    SOURCES,
    makeDual,
    getSource,
    setSource,
    sourceLabel,
    sourceShort,
    getReadSource,
    setReadSource,
    resolveRead,
    readLabel,
    readRecords,
    saveRecord: dual.saveRecord,
    removeRecord: dual.removeRecord,
    flushPending: dual.flushPending,
    pendingList: dual.pendingList,
    shimRow,
    BILL_FIELDS: NewDB.BILL_FIELDS,
    supabaseSQL: NewDB.SUPABASE_SQL,
    schemeMigrationSQL: NewDB.SCHEME_MIGRATION_SQL,
    async pingNew() { await getNewDB().ping(); return true; },
    async counts() {
      const out = { lean: null, supabase: null };
      try { const r = await AV_OPS.list(); out.lean = r.length; } catch (e) { out.lean = '读取失败'; }
      try { out.supabase = await getNewDB().count(); } catch (e) { out.supabase = '读取失败'; }
      return out;
    }
  };
});


/* ===================== app.js ===================== */

// ========== 全局变量 ==========
let savedScrollTop = 0;
let clickBlocker = null;
// 进度条定时器容器（对象引用，确保动画函数能正确修改状态）
const progressTimerObj = { value: null };
const miniProgressTimerObj = { value: null };
let isLoading = false;
let isRefreshing = false; // 刷新全流程锁，动画未完成前禁止重复点击

let currentYear = new Date().getFullYear();
let currentMonth = new Date().getMonth();
let recordDates = new Set();
let selectedDate = '';
let allBillList = [];
let currentCycleTotalWage = 0; // 本期悬赏金总额（真实计算值，供进度环/金币雨复用，避免读滚动中的文本）
let bodyScrollLockCount = 0; // 滚动锁计数，嵌套弹窗累加，归0才恢复滚动
let isEditMode = false; // 标记是否处于编辑模式

const LC_APP_ID = "PkkbpTxYiRWgHbA8h0noWSwh-gzGzoHsz";
const LC_APP_KEY = "suQbFb5BnNKjjSIEPlxfr7BW";
const LC_SERVER = "https://pkkbptxy.lc-cn-n1-shared.com";

// 计薪参数统一来自 js/config.js（默认值与原写死值完全相同）：
//   月薪 2900 / 试用 2700（2026-03-01~2026-05-31）/ 月标准工时 208
const __WCFG = (typeof WageConfig !== 'undefined') ? WageConfig.get() : null;
const BASE_SALARY = __WCFG ? Number(__WCFG.salaryVersions[__WCFG.salaryVersions.length - 1].monthlySalary) : 2900;
const TRIAL_SALARY = 2700;
const TRIAL_END_DATE = '2026-05-31';

// ========== 计薪方案（每家公司一张卡片）==========
// 记录归属哪个方案，靠记录上的 schemeId 字段；数据库（Supabase）暂时没有这一列时，
// 退化成「本机 objectId → 方案」映射，保证同一台电脑上换方案不串数据。
const SCHEME_MAP_KEY = 'wageSchemeMapV1';

function readSchemeMap() {
  try { return JSON.parse(localStorage.getItem(SCHEME_MAP_KEY) || '{}') || {}; } catch (e) { return {}; }
}

function writeSchemeMap(map) {
  try { localStorage.setItem(SCHEME_MAP_KEY, JSON.stringify(map)); } catch (e) { /* 存不下就算了 */ }
}

function rememberScheme(objectId, schemeId) {
  if (!objectId || !schemeId) return;
  const map = readSchemeMap();
  if (map[objectId] === schemeId) return;
  map[objectId] = schemeId;
  const keys = Object.keys(map);
  // 只留最近 1000 条，防止 localStorage 越滚越大
  if (keys.length > 1000) keys.slice(0, keys.length - 1000).forEach(k => { delete map[k]; });
  writeSchemeMap(map);
}

function forgetScheme(objectId) {
  const map = readSchemeMap();
  if (!objectId || !(objectId in map)) return;
  delete map[objectId];
  writeSchemeMap(map);
}

// 当前「应用」的方案 id
function activeSchemeId() {
  if (typeof WageConfig === 'undefined') return 'default';
  const cfg = WageConfig.get();
  return cfg.activeSchemeId || 'default';
}

// 一条记录属于哪个方案：优先读字段，取不到再看本机映射，都没有就当默认方案
function schemeIdOfRow(item) {
  if (!item) return 'default';
  const raw = (typeof item.get === 'function') ? item.get('schemeId') : item.schemeId;
  const val = String(raw === undefined || raw === null ? '' : raw).trim();
  if (val) return val;
  const oid = String(item.id || (typeof item.get === 'function' ? item.get('objectId') : '') || '');
  const map = readSchemeMap();
  return (oid && map[oid]) ? map[oid] : 'default';
}


// ========== 通用工具函数 ==========

// 时薪计算：交给 WageCore，按「月薪生效日期版本表」取当天月薪 ÷ 标准工时
// 默认版本表与原逻辑等价：2026-03-01~2026-05-31 试用 2700，6 月起转正 2900，月标准工时 208
function getBaseWageByDate(dateStr) {
  if (typeof WageCore !== 'undefined') return WageCore.hourlyOf(dateStr);
  const base = (String(dateStr || '').slice(0, 10) <= TRIAL_END_DATE) ? TRIAL_SALARY : BASE_SALARY;
  return base / 208;
}

// 时间字符串 → 分钟数（HH:MM），空值返回 null
function hhmmToMin(v) {
  if (!v) return null;
  const parts = String(v).split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1] || 0);
  if (isNaN(h) || isNaN(m)) return null;
  return h * 60 + m;
}

// 统一工时算法：交给 WageCore（唯一实现）——工作时段总长 − 饭点与工作时段重叠部分
// 拼班两段、只填饭点开始默认扣 1 小时、跨零点（20:00-05:00）都在 core.js 里统一处理
function calcRecordHours(rec) {
  if (typeof WageCore !== 'undefined') return WageCore.calcHours(rec);
  if (!rec) return 0;
  const get = (k) => (typeof rec.get === 'function' ? (rec.get(k) || '') : (rec[k] || ''));
  if (get('shift') === '休息') return 0;
  const segs = [];
  const push = (s, e) => {
    const a = hhmmToMin(s);
    const b = hhmmToMin(e);
    if (a !== null && b !== null && b > a) segs.push([a, b]);
  };
  push(get('shiftStart'), get('shiftEnd'));
  if (get('shift') === '拼班') push(get('shiftStart2'), get('shiftEnd2'));
  let worked = 0;
  segs.forEach(([a, b]) => { worked += b - a; });
  let meal = 0;
  const ms = hhmmToMin(get('mealStart'));
  if (ms !== null) {
    const meRaw = hhmmToMin(get('mealEnd'));
    const me = meRaw === null ? ms + 60 : meRaw;
    if (me > ms) {
      segs.forEach(([a, b]) => { meal += Math.max(0, Math.min(b, me) - Math.max(a, ms)); });
    }
  }
  return Math.max(0, (worked - meal) / 60);
}

// 单日基本工资：统一由 WageCore 推导（时薪制 = 工时 × 时薪；日薪制 = 固定日薪）
// 保留 6 位精度：只在最终展示取整，避免每天先取整、周期合计偏几分钱
function calcRecordBaseMoney(rec) {
  if (typeof WageCore !== 'undefined') return WageCore.baseMoneyOf(rec);
  const dateStr = (typeof rec.get === 'function' ? rec.get('date') : rec.date) || formatDate(new Date());
  return Math.round(calcRecordHours(rec) * getBaseWageByDate(dateStr) * 1e6) / 1e6;
}


function safeNum(val, fallback = 0) {
  const num = Number(val);
  return isNaN(num) ? fallback : num;
}

// HTML 转义，避免备注里的 & < > " ' 破坏 DOM 或注入脚本
function escapeHtml(str) {
  return String(str === null || str === undefined ? '' : str).replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

// 单日工资保留3位小数（四舍五入，用于计算与存储，保证累加精度）
function round3(num) {
  return Math.round((safeNum(num) + Number.EPSILON) * 1000) / 1000;
}

// 总工资四舍五入到2位小数（最终显示用，和工资表单元格的显示值一致）
function round2(num) {
  return Math.round((safeNum(num) + Number.EPSILON) * 100) / 100;
}

function formatDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// 计薪周期：起始日在设置页可配，默认 26 → 本月 26 日 ~ 次月 25 日（与原逻辑一致）
function getCycleRange(now = new Date()) {
  const startDay = (typeof WageConfig !== 'undefined') ? WageConfig.get().cycleStartDay : 26;
  if (typeof WageCore !== 'undefined') return WageCore.cycleRange(now, startDay);

  let cycleStart, cycleEnd;
  if (now.getDate() >= 26) {
    cycleStart = new Date(now.getFullYear(), now.getMonth(), 26);
    cycleEnd = new Date(now.getFullYear(), now.getMonth() + 1, 25);
  } else {
    cycleStart = new Date(now.getFullYear(), now.getMonth() - 1, 26);
    cycleEnd = new Date(now.getFullYear(), now.getMonth(), 25);
  }
  return { cycleStart, cycleEnd };
}

// 涨水动画时长（毫秒）：水涨得慢一点更像真的漫上来，太短会显得只是整体平移
const PROGRESS_DURATION = 1200;
// 刷新时归零用的时长，短一些，避免刷新的等待感太重
const PROGRESS_RESET_DURATION = 360;

function calcWagePercent(totalWage) {
  // 进度环分母：设置页「目标金额」，默认 2900（与原 BASE_SALARY 一致）
  const target = (typeof WageConfig !== 'undefined') ? Number(WageConfig.get().targetAmount) || BASE_SALARY : BASE_SALARY;
  return Math.max(0, Math.round(safeNum(totalWage) / target * 100));
}

// ===== 环形进度条（对应 CSS 里 stroke-dasharray: 282.743，半径 45 的周长）=====
const RING_CIRC = 282.743;

function setRingProgress(el, percent) {
  if (!el) return;
  const bar = el.querySelector('.t-ring-bar');
  if (!bar) return;
  const p = Math.max(0, Math.min(100, safeNum(percent)));
  bar.style.strokeDashoffset = (RING_CIRC * (1 - p / 100)).toFixed(2);
}

// 从环上反读当前百分比：动画被打断时能接着涨，不会跳回 0
function getRingProgress(el) {
  if (!el) return 0;
  const bar = el.querySelector('.t-ring-bar');
  if (!bar) return 0;
  const off = parseFloat(bar.style.strokeDashoffset);
  if (!isFinite(off)) return 0;
  return Math.max(0, Math.min(100, (1 - off / RING_CIRC) * 100));
}

function runProgressAnim(circleEl, textEl, cssVar, targetPercent, timerRef, min = 0, max = Infinity, onFinish = null, duration = PROGRESS_DURATION) {
  if (!circleEl || !textEl) {
    onFinish?.();
    return;
  }

  // 取消上一个未完成的动画，以及它挂着的兜底定时器（否则旧目标会在 550ms 时把新值覆盖掉）
  if (timerRef.value) {
    cancelAnimationFrame(timerRef.value);
    timerRef.value = null;
  }
  if (timerRef.timeout) {
    clearTimeout(timerRef.timeout);
    timerRef.timeout = null;
  }

  // 原始目标值（可能 >100，用于判定“超标”），显示用的值再做范围限制
  const rawTarget = safeNum(targetPercent);
  targetPercent = Math.max(min, Math.min(max, rawTarget));
  // 从环上当前进度接着涨，动画被打断也不会跳回 0
  const startVal = Math.max(min, Math.min(max, getRingProgress(circleEl)));

  // 先落到起始角度，避免第一帧跳变
  setRingProgress(circleEl, startVal);
  if (cssVar === '--progress') {
    circleEl.dataset.progress = rawTarget > 100 ? 'over' : 'normal';
  }

  const startTime = performance.now();

  // 水位和数字一起逐帧推进：水层高度与计数完全同步，不再依赖 CSS transition
  function animateFrame(now) {
    const elapsed = now - startTime;
    const progress = Math.min(elapsed / duration, 1);
    // 正弦缓动：起步轻、中间匀速、收尾缓，比纯缓出更像水慢慢漫上来
    const eased = -(Math.cos(Math.PI * progress) - 1) / 2;
    const floatVal = startVal + (targetPercent - startVal) * eased;
    setRingProgress(circleEl, floatVal);
    // 当前实时百分比
    textEl.textContent = `${Math.round(floatVal)}%`;

    if (progress < 1) {
      timerRef.value = requestAnimationFrame(animateFrame);
    } else {
      timerRef.value = null;
      if (timerRef.timeout) {
        clearTimeout(timerRef.timeout);
        timerRef.timeout = null;
      }
      onFinish?.();
    }
  }

  timerRef.value = requestAnimationFrame(animateFrame);

  // 超时兜底：动画正常结束时会清掉，不会回头覆盖下一次动画
  timerRef.timeout = setTimeout(() => {
    timerRef.timeout = null;
    if (timerRef.value) {
      cancelAnimationFrame(timerRef.value);
      timerRef.value = null;
    }
    // 兜底时环也要落到终值，否则会出现“数字到头、环没满”的错位
    setRingProgress(circleEl, targetPercent);
    textEl.textContent = `${targetPercent}%`;
    if (cssVar === '--progress') {
      circleEl.dataset.progress = rawTarget > 100 ? 'over' : 'normal';
    }
    onFinish?.();
  }, duration + 50);
}


function animateProgress(targetPercent, duration = PROGRESS_DURATION) {
  return new Promise(resolve => {
    const circle = document.getElementById('bottom-progress');
    const text = document.getElementById('progress-text');
    
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolve();
    };

    runProgressAnim(circle, text, '--progress', targetPercent, progressTimerObj, 0, Infinity, finish, duration);

    // 第二层终极兜底：动画时长之后仍没结束就强制完成，万无一失
    setTimeout(finish, duration + 400);
  });
}

function animateMiniProgress(targetPercent, duration = PROGRESS_DURATION) {
  return new Promise(resolve => {
    const circle = document.getElementById('top-progress');
    const text = document.getElementById('cycle-progress-text');
    
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolve();
    };

    runProgressAnim(circle, text, '--mini-progress', targetPercent, miniProgressTimerObj, 0, 100, finish, duration);

    // 第二层终极兜底
    setTimeout(finish, duration + 400);
  });
}

// ========== 水面物理：重力方向驱动水面 ==========
// 水面是一条水平直线，倾角来自“重力方向”：
//   手机 / 平板 → 陀螺仪（左右侧倾 gamma），进页面就自动开
//   电脑        → 鼠标位置（鼠标在哪，哪边就是“下”）
// 每个球各记一套弹簧状态：鼠标模式下两个球离鼠标的位置不同，倾斜角也各自不同。
const waterLayers = [];
let waterRafId = null;
let lastWaterTs = 0;

const TILT_MAX = 34;          // 陀螺仪模式下的最大水面倾角（度）
const TILT_GAIN = 0.95;       // 陀螺仪灵敏度，1 表示完全跟随
const MOUSE_TILT_MAX = 52;    // 鼠标模式下的最大倾角，鼠标当重力源可以夸张一点
const TILT_STIFFNESS = 24;    // 弹簧刚度：越大跟手越紧
const TILT_DAMPING = 6.2;     // 阻尼：越小回摆越多，越大越黏

// 水层是球的 300%（球 100px → 水层 300px），旋转轴在水层中心、也就是水面以下 150px。
// 绕这么远的轴旋转会把水位整体抬起来，所以按 -150*(1-cosθ) 做位移补偿（体积不变，只改倾角）。
const WATER_PIVOT_DEPTH = 150;

const USE_GYRO = (window.matchMedia && window.matchMedia('(pointer: coarse)').matches)
  || (navigator.maxTouchPoints > 0 && 'ontouchstart' in window);

let gyroTilt = 0;       // 陀螺仪算出的目标倾角（所有球共用）
let gyroStarted = false;

const pointerState = { x: 0, y: 0, has: false };

function initWaterLayers() {
  waterLayers.length = 0;
  document.querySelectorAll('.progress-circle').forEach(circle => {
    const el = circle.querySelector('.wave-layer');
    if (!el) return;
    waterLayers.push({
      el,
      circle,                 // 鼠标模式要用球心坐标算重力方向
      seed: Math.random() * 10,
      angle: 0,               // 当前渲染倾角
      vel: 0,                 // 角速度
      target: 0
    });
  });
  // 进度条已换成环形（没有水层），没有水面就没有重力可言，直接不启动感应，也避免无意义的陀螺仪授权
  if (!waterLayers.length) return;
  startWaterLoop();
  if (USE_GYRO) initGyro();
  else initPointerGravity();
}

function startWaterLoop() {
  if (waterRafId !== null || !waterLayers.length) return;
  lastWaterTs = performance.now();
  waterRafId = requestAnimationFrame(waterTick);
}

function stopWaterLoop() {
  if (waterRafId !== null) {
    cancelAnimationFrame(waterRafId);
    waterRafId = null;
  }
}

function waterTick(now) {
  // 帧间隔超过 60ms（切后台/掉帧）就按 60ms 算，避免水面跳一大下
  const dt = Math.min(now - lastWaterTs, 60) / 1000;
  lastWaterTs = now;

  // 电脑模式：每一帧都按鼠标当前位置重算两个球的重力方向
  if (!USE_GYRO) updatePointerGravity();

  const t = now / 1000;
  for (const w of waterLayers) {
    // 弹簧-阻尼：欠阻尼（阻尼比 ~0.63），方向一变就先冲过头再荡回来，像水
    w.vel += ((w.target - w.angle) * TILT_STIFFNESS - w.vel * TILT_DAMPING) * dt;
    w.angle += w.vel * dt;
    if (Math.abs(w.target - w.angle) < 0.02 && Math.abs(w.vel) < 0.05) {
      w.angle = w.target;
      w.vel = 0;
    }

    const rad = w.angle * Math.PI / 180;
    // 抵消绕远处轴心旋转带来的水位抬升
    const levelFix = -WATER_PIVOT_DEPTH * (1 - Math.cos(rad));
    // 水位轻微起伏，像被晃一下之后的余波
    const bob = Math.sin(t * 1.7 + w.seed) * 1.4;

    w.el.style.transform =
      `translate3d(0, ${(bob + levelFix).toFixed(2)}px, 0) rotate(${w.angle.toFixed(2)}deg)`;
  }

  waterRafId = requestAnimationFrame(waterTick);
}

// ========== 电脑：鼠标位置就是“下” ==========
function initPointerGravity() {
  window.addEventListener('pointermove', e => {
    pointerState.x = e.clientX;
    pointerState.y = e.clientY;
    pointerState.has = true;
  }, { passive: true });
}

// 重力方向 = 球心 → 鼠标；水面垂直于重力，所以
// 水面倾角 θ = atan2(-gx, gy)（屏幕坐标 y 向下为正）
//   鼠标在球正下方 → θ = 0（水面水平，水在下面）
//   鼠标在球右侧   → θ 为负（水往右边堆）
function updatePointerGravity() {
  if (!pointerState.has) return;
  for (const w of waterLayers) {
    const rect = w.circle.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const gx = pointerState.x - cx;
    const gy = pointerState.y - cy;
    const dist = Math.sqrt(gx * gx + gy * gy);
    // 鼠标几乎压在球心时方向没有意义，保持水平，避免来回乱抖
    const deg = dist < 10 ? 0 : Math.atan2(-gx, gy) * 180 / Math.PI;
    w.target = Math.max(-MOUSE_TILT_MAX, Math.min(MOUSE_TILT_MAX, deg));
  }
}

// 把 deviceorientation 的 beta/gamma 按当前屏幕方向换算成“屏幕上左右倾斜”的角度
// 取负号是因为水面要被重力拉住：手机往哪边倾，水面就朝相反方向倒（倾斜量随重力方向保持水平）
function onDeviceOrientation(e) {
  let roll = 0;
  const hasGamma = typeof e.gamma === 'number' && !Number.isNaN(e.gamma);
  const hasBeta = typeof e.beta === 'number' && !Number.isNaN(e.beta);
  // 没装陀螺仪的设备会派发三项全 null 的空事件，不能拿它把倾角归零
  if (!hasGamma && !hasBeta) return;

  const screenAngle = (screen.orientation && typeof screen.orientation.angle === 'number')
    ? screen.orientation.angle
    : (typeof window.orientation === 'number' ? window.orientation : 0);

  if (screenAngle === 90 || screenAngle === -270) {
    roll = hasBeta ? -e.beta : 0;          // 横屏（Home 键在右）
  } else if (screenAngle === -90 || screenAngle === 270) {
    roll = hasBeta ? e.beta : 0;           // 横屏（Home 键在左）
  } else if (Math.abs(screenAngle) === 180) {
    roll = hasGamma ? -e.gamma : 0;        // 倒置竖屏
  } else {
    roll = hasGamma ? e.gamma : 0;         // 正常竖屏：左右侧倾就是 gamma
  }

  gyroTilt = Math.max(-TILT_MAX, Math.min(TILT_MAX, -roll * TILT_GAIN));
  // 事件驱动：一来数据就把每个球的目标倾角更新掉（不必等下一帧去读）
  for (const w of waterLayers) w.target = gyroTilt;
}

// 手机/平板：进页面就自动开，不需要按钮
function initGyro() {
  if (!('DeviceOrientationEvent' in window)) return;
  const DOE = window.DeviceOrientationEvent;

  if (typeof DOE.requestPermission === 'function') {
    // iOS 13+ 规定只能在用户手势里申请权限，所以在页面上的第一次触摸结束 / 点击时静默申请一次，
    // 之后不再打扰；用户允许后水面立刻跟着手机倾。（授权失败也静默，不弹提示）
    const ask = () => {
      document.removeEventListener('touchend', ask);
      document.removeEventListener('click', ask);
      DOE.requestPermission().then(state => {
        if (state === 'granted') startGyroListener();
      }).catch(() => {});
    };
    document.addEventListener('touchend', ask, { passive: true });
    document.addEventListener('click', ask);
  } else {
    // 安卓等浏览器不需要授权，直接开始监听
    startGyroListener();
  }
}

function startGyroListener() {
  if (gyroStarted) return;
  window.addEventListener('deviceorientation', onDeviceOrientation);
  gyroStarted = true;
}

// 页面切到后台暂停波纹循环，回来再继续（省电）
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopWaterLoop();
  else startWaterLoop();
});

function calculateCycleProgress() {
  const { cycleStart, cycleEnd } = getCycleRange();
  const totalMs = cycleEnd - cycleStart;
  const passedMs = Date.now() - cycleStart.getTime();
  return Math.min(Math.round((passedMs / totalMs) * 100), 100);
}

// ========== 金币雨背景 ==========
// 只用各平台都稳定支持的 emoji：🪙（Unicode 13）在部分 Windows 上缺字形，会渲染成空心方框，故不用
const MONEY_EMOJIS = ['💰', '💵', '💴', '💶', '💷', '💸', '💲'];
let moneyRainTimer = null;

// ========== 工资数字滚动动画 ==========
let wageAnimId = null;
function animateWageNumber(target, duration = 1400) {
  const el = document.getElementById('total-wage-num');
  if (!el) return;
  if (wageAnimId) cancelAnimationFrame(wageAnimId);
  // 从目标值 55%~90% 之间随机起始，不是从 0 开始
  const startValue = target * (0.55 + Math.random() * 0.35);
  const start = performance.now();
  const tick = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    const val = startValue + (target - startValue) * eased;
    el.textContent = val.toFixed(2);
    if (t < 1) {
      wageAnimId = requestAnimationFrame(tick);
    } else {
      el.textContent = target.toFixed(2);
      wageAnimId = null;
    }
  };
  wageAnimId = requestAnimationFrame(tick);
}

function updateMoneyRain(totalWage) {
  const backLayer = document.getElementById('money-rain-back');
  const frontLayer = document.getElementById('money-rain-front');
  if (!backLayer || !frontLayer) return;
  // 数量随悬赏金额增长，但上限压低：原来桌面 34 / 手机 16 颗 emoji 同时下落，
  // 每颗再挂 filter 投影，叠加页面 20+ 个毛玻璃卡片（每帧都要重新采样背景）就是主要的掉帧源。
  // 现在桌面 18 / 手机 11，配合下面的「滚动暂停」，肉眼看到的下落层次基本不变。
  const compact = (window.innerWidth || 390) < 768;
  const cap = compact ? 11 : 18;
  const total = Math.max(8, Math.min(cap, Math.round(safeNum(totalWage) / 200) + 6));
  if (backLayer.dataset.count === String(total) && frontLayer.dataset.count === String(total)) return;
  backLayer.dataset.count = String(total);
  frontLayer.dataset.count = String(total);
  backLayer.innerHTML = '';
  frontLayer.innerHTML = '';

  // 动态计算卡片顶部位置和水平范围（比卡片略窄一点）
  const card = document.querySelector('.progress-window');
  let landLeftPct = 25, landRightPct = 75, landY = 26;
  if (card) {
    const r = card.getBoundingClientRect();
    const w = window.innerWidth || 1;
    const h = window.innerHeight || 1;
    // 水平范围：卡片左右各向内缩 8%
    landLeftPct = (r.left / w * 100) + 2;
    landRightPct = (r.right / w * 100) - 2;
    // 垂直位置：卡片顶部（vh）
    landY = (r.top / h * 100);
  }

  // 80% 在卡片后面，20% 在卡片前面飘过
  const backCount = Math.floor(total * 0.8);
  const frontCount = total - backCount;

  function makeDrop(isFront) {
    const el = document.createElement('span');
    const leftPct = Math.random() * 100;
    el.className = 'money-drop';
    el.textContent = MONEY_EMOJIS[Math.floor(Math.random() * MONEY_EMOJIS.length)];
    el.style.left = leftPct + '%';
    const fontSize = Math.round(18 + Math.random() * 22);
    el.style.fontSize = fontSize + 'px';
    // 把自身高度告诉 CSS，落地时用它补偿字号差，保证所有金币停在同一条底线上
    el.style.setProperty('--coin-h', fontSize + 'px');
    // 透明度交给动画里的 var(--drop-opacity) 控制：开头淡入、落到底部后淡出；
    // 前层金币要浮在内容之上，所以压得更淡一点，不抢卡片
    const base = isFront ? 0.34 : 0.45;
    el.style.setProperty('--drop-opacity', (base + Math.random() * 0.18).toFixed(2));
    const dur = 6 + Math.random() * 9;
    el.style.animationDuration = dur + 's';
    el.style.animationDelay = (-Math.random() * dur) + 's';
    return el;
  }
  for (let i = 0; i < backCount; i++) backLayer.appendChild(makeDrop(false));
  for (let i = 0; i < frontCount; i++) frontLayer.appendChild(makeDrop(true));

  // 落地基准对齐：金币高度随字号变化（emoji 行高约 1.25 倍字号），
  // 先把真实高度读出来、再写回 --coin-h，让每颗金币的底边落在同一条线上
  const allDrops = [...backLayer.children, ...frontLayer.children];
  const dropHeights = allDrops.map((el) => el.offsetHeight);
  allDrops.forEach((el, i) => el.style.setProperty('--coin-h', dropHeights[i] + 'px'));

  // 鼠标点击时在点击位置撒一片爱心（10-15个），从点击点向四周散开再落到底部停住
  if (!window._moneyClickBound) {
    window._moneyClickBound = true;
    document.addEventListener('click', function (e) {
      // 卡片（点它会开抽屉）、主题按钮、回到顶部都不撒爱心，避免每次点击都新建十几个动画元素
      if (e.target.closest('button, input, select, textarea, a, .modal-overlay, .drawer-overlay, #total-wage-box, .t-backtop, #theme-switcher, .progress-window')) return;
      // 爱心仍然放到后层（在卡片之下），外观和原来完全一致
      const sp = document.getElementById('money-rain-back');
      if (!sp) return;
      // 连点保护：0.7 秒内只撒一次，狂点也不会堆出几十个动画元素
      const now = Date.now();
      if (now - (window._lastHeartAt || 0) < 700) return;
      window._lastHeartAt = now;
      // 点击生成一片爱心（手机 4-7 个 / 电脑 6-9 个），分散开
      const hearts = ['❤️', '💖', '💕', '💗', '💘', '💝'];
      const count = (window.innerWidth < 768 ? 4 : 6) + Math.floor(Math.random() * 4);
      for (let i = 0; i < count; i++) {
        const el = document.createElement('span');
        el.className = 'money-drop heart-drop';
        el.textContent = hearts[Math.floor(Math.random() * hearts.length)];
        const angle = (Math.PI * 2 * i) / count + Math.random() * 0.5;
        const radius = 40 + Math.random() * 80;
        const offsetX = Math.cos(angle) * radius;
        const offsetY = Math.sin(angle) * radius;
        el.style.left = (e.clientX + offsetX - 10) + 'px';
        el.style.top = (e.clientY + offsetY - 10) + 'px';
        el.style.fontSize = (16 + Math.random() * 14) + 'px';
        el.style.opacity = '0.8';
        el.style.animation = 'none';
        sp.appendChild(el);
        const startY = e.clientY + offsetY;
        const endY = window.innerHeight - 20;
        const dist = endY - startY;
        el.animate([
          { transform: 'translateY(0) rotate(0deg) scale(1)', opacity: 0.8 },
          { transform: 'translateY(' + dist + 'px) rotate(20deg) scale(0.9)', opacity: 0.7, offset: 0.8 },
          { transform: 'translateY(' + dist + 'px) rotate(30deg) scale(0.5)', opacity: 0 }
        ], { duration: 5000 + Math.random() * 4000, easing: 'ease-in', fill: 'forwards' });
        setTimeout(() => el.remove(), 10000);
      }
    });
  }
}

// 卡片鼠标跟随倾斜效果
// 统一合成行内 transform（倾斜 + 按压缩放），否则行内 transform 会盖掉按下反馈
if (!window._cardTiltBound) {
  window._cardTiltBound = true;
  const cards = document.querySelectorAll('.progress-window, .total-wage-box');

  window.applyCardTransform = function (card) {
    if (!card) return;
    const rx = card._tiltRx || 0;
    const ry = card._tiltRy || 0;
    const sc = card._pressScale === undefined ? 1 : card._pressScale;
    card.style.transform = 'perspective(800px) rotateX(' + rx + 'deg) rotateY(' + ry + 'deg) scale(' + sc + ')';
  };

  /* 按下缩放：iOS Safari 不触发 :active，触摸端由这里驱动 */
  window.setCardPressState = function (card, pressed) {
    if (!card) return;
    card._pressScale = pressed ? 0.96 : 1;
    window.applyCardTransform(card);
  };

  cards.forEach(card => {
    card._tiltRx = 0;
    card._tiltRy = 0;
    card._pressScale = 1;
    card.addEventListener('mousemove', function (e) {
      const rect = card.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      const rotateY = ((x - cx) / cx) * 6;
      const rotateX = -((y - cy) / cy) * 6;
      card._tiltRx = rotateX;
      card._tiltRy = rotateY;
      window.applyCardTransform(card);
    });
    card.addEventListener('mouseleave', function () {
      card._tiltRx = 0;
      card._tiltRy = 0;
      window.applyCardTransform(card);
    });
  });
}

// 切换设备/窗口尺寸变化时，重新散落金币位置
window.addEventListener('resize', () => {
  // 用真实计算值，不读正在滚动的数字文本
  updateMoneyRain(currentCycleTotalWage);
});
window.addEventListener('orientationchange', () => {
  setTimeout(() => {
    updateMoneyRain(currentCycleTotalWage);
  }, 300);
});

function initTopMiniCards() {
  const topCircle = document.getElementById('top-progress');
  const topText = document.getElementById('cycle-progress-text');

  // 这里只负责顶部“抓猪进度”（计薪周期已流过的时间百分比）
  // 底部“悬赏进度”统一由 renderTotalAndStat / 刷新按钮驱动，避免首次加载时读到滚动中的工资文本
  if (topCircle) {
    setRingProgress(topCircle, 0);
    topCircle.dataset.progress = 'normal';
  }
  if (topText) topText.textContent = '0%';

  setTimeout(() => {
    animateMiniProgress(calculateCycleProgress());
  }, 200);
}

// ========== 滚动控制 ==========
function disableBodyScroll() {
  bodyScrollLockCount++;
  // 已经处于锁定状态，直接返回，不重复修改位置和样式
  if (bodyScrollLockCount > 1) return;

  savedScrollTop = window.pageYOffset || document.documentElement.scrollTop;
  document.body.style.position = 'fixed';
  document.body.style.top = `-${savedScrollTop}px`;
  document.body.style.width = '100%';
  
  if (!clickBlocker) {
    clickBlocker = document.createElement('div');
    clickBlocker.style.cssText = `
      position: fixed; top: 0; left: 0; width: 100%; height: 100%;
      z-index: 9998; background: transparent; pointer-events: auto;
    `;
    document.body.appendChild(clickBlocker);
  }
}

function enableBodyScroll() {
  const wasLocked = bodyScrollLockCount > 0;
  bodyScrollLockCount = Math.max(0, bodyScrollLockCount - 1);
  // 还有弹窗未关闭，或本来就没锁过，不恢复滚动
  if (bodyScrollLockCount > 0 || !wasLocked) return;

  document.body.style.position = '';
  document.body.style.top = '';
  document.body.style.width = '';
  window.scrollTo(0, savedScrollTop);
  document.activeElement?.blur?.();
  document.body.offsetHeight;
  
  setTimeout(() => {
    if (clickBlocker?.parentNode) {
      clickBlocker.parentNode.removeChild(clickBlocker);
      clickBlocker = null;
    }
  }, 350);
}

// ========== LeanCloud 初始化 ==========
if (!AV.applicationId) {
  AV.init({ appId: LC_APP_ID, appKey: LC_APP_KEY, serverURL: LC_SERVER });
}
const Bill = AV.Object.extend('Bill');

// ========== Toast 提示 ==========
function showToast(text, type = "normal", duration = 2200) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  // 顶部 TDesign Alert 同样居中贴顶，这里把 toast 按 Alert 的实际高度顺次下移，避免两层提示重叠
  const stack = document.getElementById('alert-stack');
  const stackH = stack && stack.children.length ? stack.getBoundingClientRect().height : 0;
  toast.style.top = `${20 + (stackH ? stackH + 8 : 0)}px`;
  toast.innerText = text;
  toast.className = "toast";
  if (type === "success") toast.classList.add("success");
  if (type === "error") toast.classList.add("error");
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), duration);
}

// ========== TDesign Alert 顶部警告提示 ==========
const ALERT_ICONS = {
  info: '<svg viewBox="0 0 24 24" fill="currentColor" class="alert-icon"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z"/></svg>',
  success: '<svg viewBox="0 0 24 24" fill="currentColor" class="alert-icon"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-1.2 14.5-3.2-3.2 1.4-1.4 1.8 1.8 4.6-4.6 1.4 1.4-6 6z"/></svg>',
  warning: '<svg viewBox="0 0 24 24" fill="currentColor" class="alert-icon"><path d="M12 2 1 21h22L12 2zm-1 14h2v2h-2v-2zm0-6h2v4h-2v-4z"/></svg>',
  error: '<svg viewBox="0 0 24 24" fill="currentColor" class="alert-icon"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm3.5 14.1L14.1 17.5 12 15.4l-2.1 2.1-1.4-1.4 2.1-2.1-2.1-2.1 1.4-1.4 2.1 2.1 2.1-2.1 1.4 1.4-2.1 2.1 2.1 2.1z"/></svg>'
};

function getAlertStack() {
  let stack = document.getElementById('alert-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'alert-stack';
    stack.className = 'alert-stack';
    document.body.appendChild(stack);
  }
  return stack;
}

// theme: info / success / warning / error；description 有值时显示二级描述
function showAlert(opts) {
  const { theme = 'info', title = '', description = '', duration = null, closable = true } = opts;
  const stack = getAlertStack();
  const el = document.createElement('div');
  el.className = `t-alert ${theme}`;
  const descHtml = description ? `<div class="alert-desc">${escapeHtml(description)}</div>` : '';
  const closeHtml = closable ? '<button class="alert-close" type="button" aria-label="关闭">×</button>' : '';
  el.innerHTML = `
    ${ALERT_ICONS[theme] || ALERT_ICONS.info}
    <div class="alert-main">
      <div class="alert-title">${escapeHtml(title)}</div>
      ${descHtml}
    </div>
    ${closeHtml}
  `;
  stack.appendChild(el);

  const remove = () => {
    if (!el.isConnected) return;
    el.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(-6px)';
    setTimeout(() => el.remove(), 200);
  };

  el.querySelector('.alert-close')?.addEventListener('click', remove);

  // 自动消失：成功/信息 2600ms；警告/错误 5000ms（有描述停留更久）
  const auto = duration ?? (theme === 'success' || theme === 'info' ? 2600 : (description ? 5200 : 3600));
  setTimeout(remove, auto);
  return el;
}

// ========== 写入进度弹窗（保存时逐库汇报，避免“点了保存没反应”的错觉） ==========
let saveProgressTimer = 0;

function saveStepName(key) {
  return key === 'supabase' ? 'Supabase' : 'LeanCloud';
}

function closeSaveProgress() {
  const wrap = document.querySelector('.save-progress');
  if (saveProgressTimer) { clearTimeout(saveProgressTimer); saveProgressTimer = 0; }
  if (!wrap) return;
  wrap.classList.remove('show');
  setTimeout(() => { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); }, 260);
}

/* 通用任务进度面板：删除 / 切换数据库这类「一步或两步」的操作复用写入面板的样式
   opts: { title, subtitle, hint, steps: [{key, name}], doneTitle } */
function openTaskProgress(opts) {
  closeSaveProgress();
  opts = opts || {};
  const steps = (opts.steps && opts.steps.length) ? opts.steps : [{ key: 'main', name: '记录' }];

  const wrap = document.createElement('div');
  wrap.className = 'save-progress';
  wrap.innerHTML = `
    <div class="sp-panel" role="dialog" aria-modal="true" aria-live="polite">
      <div class="sp-head">
        <span class="sp-spinner" aria-hidden="true"></span>
        <div class="sp-head-text">
          <span class="sp-title">${escapeHtml(opts.title || '处理中…')}</span>
          <span class="sp-sub">${escapeHtml(opts.subtitle || '')}</span>
        </div>
      </div>
      <ul class="sp-steps">
        ${steps.map((s, i) => `
          <li class="sp-step pending" data-key="${s.key}">
            <span class="sp-idx">${i + 1}</span>
            <span class="sp-name">${escapeHtml(s.name || s.key)}</span>
            <span class="sp-state">等待处理</span>
          </li>`).join('')}
      </ul>
      <div class="sp-foot">
        <span class="sp-hint">${escapeHtml(opts.hint || '请勿关闭页面')}</span>
        <button class="sp-close" type="button" hidden>关闭</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  requestAnimationFrame(() => wrap.classList.add('show'));

  const stepEls = {};
  steps.forEach(s => { stepEls[s.key] = wrap.querySelector(`.sp-step[data-key="${s.key}"]`); });

  function setStep(key, stateName, stateText) {
    const el = stepEls[key];
    if (!el) return;
    el.classList.remove('pending', 'writing', 'ok', 'replaced', 'fail', 'skip');
    el.classList.add(stateName);
    const st = el.querySelector('.sp-state');
    if (st) st.textContent = stateText;
  }

  function showClose(show) {
    const btn = wrap.querySelector('.sp-close');
    if (!btn) return;
    btn.hidden = !show;
    if (show && !btn.__wired) {
      btn.__wired = true;
      btn.addEventListener('click', () => closeSaveProgress());
    }
  }

  return {
    step: setStep,
    title(t) { const el = wrap.querySelector('.sp-title'); if (el) el.textContent = t; },
    subtitle(t) { const el = wrap.querySelector('.sp-sub'); if (el) el.textContent = t; },
    hint(t) { const el = wrap.querySelector('.sp-hint'); if (el) el.textContent = t; },
    /* 成功：收起转圈、给结果文案、1.1 秒后自动收起 */
    finish(result) {
      const spinner = wrap.querySelector('.sp-spinner');
      if (spinner) spinner.style.display = 'none';
      const ok = !(result && result.ok === false);
      wrap.classList.toggle('is-done', ok);
      wrap.classList.toggle('is-failed', !ok);
      this.title((result && result.title) || (ok ? '完成' : '失败'));
      if (result && result.sub) this.subtitle(result.sub);
      if (ok) setTimeout(() => closeSaveProgress(), 1100);
      else { showClose(true); this.hint('没有完成，确认原因后再决定是否重试'); }
    },
    /* 失败：转圈消失、保留面板让人看清原因 */
    fail(title, sub) {
      const spinner = wrap.querySelector('.sp-spinner');
      if (spinner) spinner.style.display = 'none';
      wrap.classList.add('is-failed');
      Object.keys(stepEls).forEach(k => {
        const el = stepEls[k];
        if (el && (el.classList.contains('pending') || el.classList.contains('writing'))) setStep(k, 'fail', '失败');
      });
      this.title(title || '操作失败');
      this.subtitle(sub || '请检查网络后重试');
      showClose(true);
    },
    close: closeSaveProgress
  };
}

/* plan: { lean: bool, supabase: bool, mode: 'create' | 'edit' } —— 只给本次真正要写的库排步骤，顺序与 db-dual 的写入顺序一致（先旧库后新库） */
function openSaveProgress(plan) {
  closeSaveProgress();
  const isEdit = !!(plan && plan.mode === 'edit');
  const keys = [];
  if (plan && plan.lean) keys.push('lean');
  if (plan && plan.supabase) keys.push('supabase');
  if (!keys.length) keys.push('lean');

  const wrap = document.createElement('div');
  wrap.className = 'save-progress';
  wrap.innerHTML = `
    <div class="sp-panel" role="dialog" aria-modal="true" aria-live="polite">
      <div class="sp-head">
        <span class="sp-spinner" aria-hidden="true"></span>
        <div class="sp-head-text">
          <span class="sp-title">${isEdit ? '正在保存修改' : '正在写入数据'}…</span>
          <span class="sp-sub">共 ${keys.length} 个数据库，按顺序${isEdit ? '保存' : '写入'}</span>
        </div>
      </div>
      <ul class="sp-steps">
        ${keys.map((k, i) => `
          <li class="sp-step pending" data-key="${k}">
            <span class="sp-idx">${i + 1}</span>
            <span class="sp-name">${escapeHtml(saveStepName(k))}</span>
            <span class="sp-state">等待写入</span>
          </li>`).join('')}
      </ul>
      <div class="sp-foot">
        <span class="sp-hint">写入过程中请不要关闭页面</span>
        <button class="sp-close" type="button" hidden>关闭</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  requestAnimationFrame(() => wrap.classList.add('show'));

  const stepEls = {};
  keys.forEach(k => { stepEls[k] = wrap.querySelector(`.sp-step[data-key="${k}"]`); });

  function setStep(key, stateName, text) {
    const el = stepEls[key];
    if (!el) return;
    el.classList.remove('pending', 'writing', 'ok', 'replaced', 'fail', 'skip');
    el.classList.add(stateName);
    const st = el.querySelector('.sp-state');
    if (st) st.textContent = text;
  }

  const handle = {
    /* 接收 db.js 里 saveRecord 的 onStep 事件，实时改每一行的状态 */
    onStep(ev) {
      if (!ev) return;
      if (ev.phase === 'start') {
        setStep(ev.target, 'writing', isEdit ? '正在保存…' : '正在写入…');
        const t = wrap.querySelector('.sp-title');
        if (t) t.textContent = isEdit ? `正在保存到 ${ev.name}…` : `正在写入 ${ev.name}…`;
      } else if (ev.phase === 'done') {
        if (ev.ok) {
          if (ev.replaced) setStep(ev.target, 'replaced', '已存在数据，覆盖成功');
          else setStep(ev.target, 'ok', isEdit ? '保存成功！' : '写入成功！');
        } else if (ev.err && ev.err.indexOf('未同步 Supabase') !== -1) {
          setStep(ev.target, 'skip', '已跳过');
        } else {
          setStep(ev.target, 'fail', ev.err ? '写入失败' : '写入失败');
        }
      }
    },
    /* 写入流程结束：成功面板自动收起，失败时留着让人看清原因 */
    finish(result) {
      const spinner = wrap.querySelector('.sp-spinner');
      if (spinner) spinner.style.display = 'none';
      const t = wrap.querySelector('.sp-title');
      const s = wrap.querySelector('.sp-sub');
      const done = !!(result && result.ok);

      wrap.classList.toggle('is-done', done);
      wrap.classList.toggle('is-failed', !done);
      // 兜底：任何没收到 done 事件的步骤，按最终结果补状态
      keys.forEach(k => {
        const el = stepEls[k];
        if (!el) return;
        if (el.classList.contains('pending') || el.classList.contains('writing')) {
          const part = (result && result.parts || []).filter(p => p.name === saveStepName(k))[0];
          if (part && part.ok) setStep(k, part.replaced ? 'replaced' : 'ok', part.replaced ? '已存在数据，覆盖成功' : '写入成功！');
          else if (part && !part.ok) setStep(k, 'fail', '写入失败');
        }
      });

      if (done) {
        if (t) t.textContent = isEdit
          ? ((result && result.replaced) ? '修改已保存 · 已覆盖当天记录' : '修改已保存')
          : ((result && result.replaced) ? '写入完成 · 已覆盖当天记录' : '写入完成');
        if (s) s.textContent = result.description || '';
        setTimeout(() => closeSaveProgress(), 1200);
      } else {
        if (t) t.textContent = (result && result.title) || '写入失败';
        if (s) s.textContent = (result && result.description) || '请检查网络后重试';
        const btn = wrap.querySelector('.sp-close');
        if (btn) { btn.hidden = false; btn.addEventListener('click', () => closeSaveProgress()); }
        const hint = wrap.querySelector('.sp-hint');
        if (hint) hint.textContent = '没有全部写入成功，确认原因后再决定是否重试';
      }
    },
    /* 双写模块本身抛错（网络 / 代码异常） */
    fail(err) {
      const spinner = wrap.querySelector('.sp-spinner');
      if (spinner) spinner.style.display = 'none';
      wrap.classList.add('is-failed');
      keys.forEach(k => {
        const el = stepEls[k];
        if (el && (el.classList.contains('pending') || el.classList.contains('writing'))) setStep(k, 'fail', '写入失败');
      });
      const t = wrap.querySelector('.sp-title');
      const s = wrap.querySelector('.sp-sub');
      if (t) t.textContent = '写入失败';
      if (s) s.textContent = '双写模块出错：' + ((err && err.message) || '未知错误');
      const btn = wrap.querySelector('.sp-close');
      if (btn) { btn.hidden = false; btn.addEventListener('click', () => closeSaveProgress()); }
    }
  };

  return handle;
}

// ========== TDesign Popconfirm 气泡确认 ==========
let activePopconfirm = null;

function closePopconfirm() {
  if (activePopconfirm) {
    activePopconfirm.remove();
    activePopconfirm = null;
  }
}

// theme: warning（编辑，中等风险，黄色）/ danger（删除，高危，红色）
function popconfirm(opts) {
  closePopconfirm();
  const { anchor, theme = 'warning', title = '', description = '', confirmText = '确认', cancelText = '取消', onConfirm } = opts;

  const el = document.createElement('div');
  el.className = `t-popconfirm ${theme}`;
  const iconPath = theme === 'danger'
    ? '<path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 14h-2v2h2v-2zm0-9h-2v6h2V7z"/>'
    : '<path d="M12 2 1 21h22L12 2zm-1 14h2v2h-2v-2zm0-6h2v4h-2v-4z"/>';
  el.innerHTML = `
    <div class="t-popconfirm-head">
      <svg viewBox="0 0 24 24" fill="currentColor" class="pc-icon">${iconPath}</svg>
      <div class="pc-text">
        <div class="pc-title">${escapeHtml(title)}</div>
        ${description ? `<div class="pc-desc">${escapeHtml(description)}</div>` : ''}
      </div>
    </div>
    <div class="t-popconfirm-actions">
      <button class="pc-btn" type="button" data-act="cancel">${escapeHtml(cancelText)}</button>
      <button class="pc-btn primary" type="button" data-act="confirm">${escapeHtml(confirmText)}</button>
    </div>
  `;
  document.body.appendChild(el);

  // 定位：锚点按钮上方居中，放不下就翻到下方
  const rect = anchor.getBoundingClientRect();
  const ew = el.offsetWidth, eh = el.offsetHeight;
  let left = rect.left + rect.width / 2 - ew / 2;
  left = Math.max(12, Math.min(left, window.innerWidth - ew - 12));
  let top = rect.top - eh - 10;
  if (top < 12) top = rect.bottom + 10;
  el.style.left = left + 'px';
  el.style.top = top + 'px';

  el.querySelector('[data-act="cancel"]').addEventListener('click', closePopconfirm);
  el.querySelector('[data-act="confirm"]').addEventListener('click', function () {
    closePopconfirm();
    onConfirm && onConfirm();
  });

  // 点气泡外任意处关闭
  setTimeout(() => {
    const onDocClick = (e) => {
      if (!el.isConnected) { document.removeEventListener('click', onDocClick, true); return; }
      if (!el.contains(e.target)) {
        closePopconfirm();
        document.removeEventListener('click', onDocClick, true);
      }
    };
    document.addEventListener('click', onDocClick, true);
  }, 0);

  activePopconfirm = el;
}

// ========== 表单初始化 ==========
function initTimeSelect() {
  const shiftSelect = document.getElementById('record-shift');
  const shiftStart = document.getElementById('shift-start');
  const shiftEnd = document.getElementById('shift-end');
  const shiftStart2 = document.getElementById('shift-start2');
  const shiftEnd2 = document.getElementById('shift-end2');
  const mealStart = document.getElementById('meal-start');
  const mealEnd = document.getElementById('meal-end');
  const workHoursTip = document.getElementById('work-hours-tip');
  const moneyInput = document.getElementById('record-money');
  const allowanceInput = document.getElementById('record-allowance');
  const dateInput = document.getElementById('record-date');
  if (!shiftSelect || !shiftStart || !shiftEnd || !shiftStart2 || !shiftEnd2 || !mealStart || !mealEnd || !workHoursTip || !moneyInput || !allowanceInput || !dateInput) return;
  const allHours = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, '0')}:00`);
  const allOpts = allHours.map(h => `<option value="${h}">${h}</option>`).join('');
  const workOpts = allHours.filter(h => parseInt(h) >= 8).map(h => `<option value="${h}">${h}</option>`).join('');
  const defaultOpt = '<option value="">请选择</option>';
  shiftStart.innerHTML = defaultOpt + workOpts;
  shiftStart2.innerHTML = defaultOpt + workOpts;
  shiftEnd.innerHTML = shiftEnd2.innerHTML = defaultOpt;
  shiftEnd.disabled = shiftEnd2.disabled = false;
  ['normal-time-row', 'normal-end-row', 'part2-start-row', 'part2-end-row', 'meal-wrap'].forEach(id => {
    document.getElementById(id)?.classList.add('hidden');
  });
  function setAllowanceByHour(hour) {
    // 晚班补贴表：设置页可改，默认仍是 21→15 / 22→20 / 23→25
    if (typeof WageCore !== 'undefined') {
      allowanceInput.value = WageCore.allowanceForHour(hour) || 0;
      return;
    }
    const map = { 21: 15, 22: 20, 23: 25 };
    allowanceInput.value = map[hour] || 0;
  }
  function autoFillEnd(startEl, endEl) {
    if (!startEl.value) return;
    const endHour = (parseInt(startEl.value.split(':')[0]) + 9) % 24;
    endEl.value = `${String(endHour).padStart(2, '0')}:00`;
    setAllowanceByHour(endHour);
  }

  // 工具函数：时间字符串转总分钟
  function timeToMin(timeStr) {
    if (!timeStr) return null;
    const [h, m] = timeStr.split(':').map(Number);
    return h * 60 + m;
  }

  function calcWorkHours() {
    const entry = {
      date: dateInput.value || formatDate(new Date()),
      shift: shiftSelect.value,
      shiftStart: shiftStart.value,
      shiftEnd: shiftEnd.value,
      shiftStart2: shiftStart2.value,
      shiftEnd2: shiftEnd2.value,
      mealStart: mealStart.value,
      mealEnd: mealEnd.value
    };
    const total = calcRecordHours(entry);
    workHoursTip.textContent = `有效工时：${total} 小时`;
    // 金额统一走 WageCore：时薪制 = 工时 × 时薪；日薪制 = 固定日薪（默认时薪制，结果与改造前一致）
    // 后台保留3位精度，输入框展示2位
    const calcVal = (typeof WageCore !== 'undefined')
      ? round3(WageCore.baseMoneyOf(entry))
      : round3(total * getBaseWageByDate(entry.date));
    moneyInput.dataset.raw = calcVal; // 隐藏原始高精度值，用于提交
    moneyInput.value = calcVal.toFixed(2);
  }

  // 饭点开始/结束时间变化时重算
  mealStart.addEventListener('change', calcWorkHours);
  mealEnd.addEventListener('change', calcWorkHours);

  shiftSelect.addEventListener('change', () => {
    const val = shiftSelect.value;
    ['normal-time-row', 'normal-end-row', 'part2-start-row', 'part2-end-row', 'meal-wrap'].forEach(id => {
      document.getElementById(id)?.classList.add('hidden');
    });
    if (val === '休息') {
      shiftStart.value = shiftStart2.value = '';
      shiftEnd.innerHTML = shiftEnd2.innerHTML = defaultOpt;
      moneyInput.value = '';
      allowanceInput.value = 0;
      calcWorkHours();
      return;
    }
    if (['早班', '中班', '晚班'].includes(val)) {
      document.getElementById('normal-time-row')?.classList.remove('hidden');
      document.getElementById('normal-end-row')?.classList.remove('hidden');
      document.getElementById('meal-wrap')?.classList.remove('hidden');
    }
    if (val === '拼班') {
      ['normal-time-row', 'normal-end-row', 'part2-start-row', 'part2-end-row'].forEach(id => {
        document.getElementById(id)?.classList.remove('hidden');
      });
    }
    calcWorkHours();
    // 手动选班次时，把该班次上次记的上下班/饭点/备注自动填回来（编辑回填时用标志位挡掉）
    if (val && val !== '休息' && !window.__WAGE_TPL_OFF__) applyShiftTemplate(val);
  });
  shiftStart.addEventListener('change', () => {
    if (!shiftStart.value) {
      shiftEnd.innerHTML = defaultOpt;
      calcWorkHours();
      return;
    }
    const startH = parseInt(shiftStart.value.split(':')[0]);
    const afterOpts = allHours.filter(h => parseInt(h.split(':')[0]) > startH).map(h => `<option value="${h}">${h}</option>`).join('');
    shiftEnd.innerHTML = defaultOpt + afterOpts;
    autoFillEnd(shiftStart, shiftEnd);
    calcWorkHours();
  });
  shiftEnd.addEventListener('change', () => {
    setAllowanceByHour(parseInt(shiftEnd.value.split(':')[0]));
    calcWorkHours();
  });
  shiftStart2.addEventListener('change', () => {
    if (!shiftStart2.value) {
      shiftEnd2.innerHTML = defaultOpt;
      calcWorkHours();
      return;
    }
    const startH = parseInt(shiftStart2.value.split(':')[0]);
    const afterOpts = allHours.filter(h => parseInt(h.split(':')[0]) > startH).map(h => `<option value="${h}">${h}</option>`).join('');
    shiftEnd2.innerHTML = defaultOpt + afterOpts;
    autoFillEnd(shiftStart2, shiftEnd2);
    calcWorkHours();
  });
  shiftEnd2.addEventListener('change', () => {
    setAllowanceByHour(parseInt(shiftEnd2.value.split(':')[0]));
    calcWorkHours();
  });
  window.calcWorkHours = calcWorkHours;
}


// ========== 数据加载 ==========
let pendingLoadArgs = null; // 加载进行中被拦下的请求，等当前结束后补跑一次

async function loadData(retryCount = 0, autoRender = true, showLoading = true, autoStopLoading = true) {
  // 已有请求在跑：排队等它结束再补跑，避免刷新/保存后的重载被静默丢弃
  if (isLoading) {
    pendingLoadArgs = { autoRender, showLoading, autoStopLoading };
    return null;
  }
  isLoading = true;

  const wageBox = document.querySelector('.total-wage-box');
  const refreshBtn = document.getElementById('refresh-data-btn');

  if (showLoading && wageBox) {
    wageBox.classList.add('loading');
    refreshBtn?.classList.add('spinning');
  }

  try {
    let res = null;
    // 用循环重试代替原来的递归：递归会把自己的加载锁当成并发请求，导致重试被直接丢弃
    for (let attempt = 0; attempt <= 3; attempt++) {
      try {
        // 数据来源由页面顶部「数据库」下拉决定：LeanCloud 旧库 / Supabase 新库 / 全部
        res = await DB.readRecords();
        break;
      } catch (err) {
        if (attempt === 3) throw err;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }

    // 只保留「当前应用方案」下的记录：换方案=换一套账本，别家的数据不混进来，
    // 也不会修改任何历史记录（历史记录只是被暂时隐藏，切回原方案就能看到）
    const activeId = activeSchemeId();
    allBillList = (res || []).filter(item => schemeIdOfRow(item) === activeId);
    // 统一按当期时薪重算基本工资（试用期 2700、转正 2900），保证「工时 × 时薪 = 基本工资」恒等
    allBillList.forEach(item => {
      if (!item.get) return;
      item.set('money', calcRecordBaseMoney(item));
    });
    recordDates = new Set(allBillList.map(i => i.get('date') || ''));
    // 每个方案各有几条记录：设置页卡片上直接显示，不用点进去才知道有没有数据
    const schemeCounts = {};
    (res || []).forEach(item => {
      const sid = schemeIdOfRow(item);
      schemeCounts[sid] = (schemeCounts[sid] || 0) + 1;
    });
    window.__WAGE_ROW_COUNTS__ = schemeCounts;
    // 库内总条数：只用在「已连接」小标签的悬浮提示里，不再拿它当显示条数（否则新卡片会误显示 271 条）
    window.__WAGE_TOTAL_ROWS__ = (res || []).length;
    refreshDbSourceHint((res || []).length);

    if (autoRender) {
      renderData(allBillList);
      const now = new Date();
      // 无选中日期时，强制切换到当前计薪周期
      if (!selectedDate) {
        selectedDate = formatDate(now);
        const currentCycle = getCycleRange(now);
        currentYear = currentCycle.cycleStart.getFullYear();
        currentMonth = currentCycle.cycleStart.getMonth();
      }
      renderUserCalendar();
      renderAdminCalendar();
      renderTotalAndStat();
    }
    return res;
  } catch (e) {
    showAlert({ theme:'error', title:'数据加载失败', description:'请检查网络后刷新重试' });
    return null;
  } finally {
    isLoading = false;
    if (autoStopLoading && wageBox) {
      wageBox.classList.remove('loading');
      refreshBtn?.classList.remove('spinning');
    }
    if (pendingLoadArgs) {
      const next = pendingLoadArgs;
      pendingLoadArgs = null;
      setTimeout(() => loadData(0, next.autoRender, next.showLoading, next.autoStopLoading), 0);
    }
  }
}

// 当前「读取库」的库名：手动指定优先，否则跟随数据源
function dbReadLabel() {
  try {
    if (typeof DB !== 'undefined' && DB) {
      if (typeof DB.readLabel === 'function') return DB.readLabel();
      if (typeof DB.sourceLabel === 'function') return DB.sourceLabel();
    }
  } catch (e) { /* 用下面的兜底 */ }
  return 'LeanCloud';
}

// 记录页「已连接 · N 条」：N 只算当前计薪方案下的记录
// （新建的空卡片应该显示 0 条，不能显示整个库的 271 条；库内总数放在悬浮提示里）
// 读库 ≠ 写库时改成橙色「读 X · 写 Y」，避免以为改的是正在看的那个库
function refreshDbReadChip(count) {
  const chip = document.getElementById('db-read-chip');
  if (!chip) return;
  const n = allBillList.length;
  const total = (count === undefined || count === null)
    ? (window.__WAGE_TOTAL_ROWS__ || n)
    : Math.max(Number(count) || 0, n);
  const key = (typeof DB !== 'undefined' && DB) ? DB.getSource() : 'both';
  const read = (typeof DB !== 'undefined' && DB && typeof DB.resolveRead === 'function') ? DB.resolveRead(key) : 'lean';
  const mismatch = key !== 'both' && read !== key;
  const readName = dbReadLabel();
  const writeName = (typeof DB !== 'undefined' && DB) ? DB.sourceLabel(key) : '';
  chip.classList.remove('connecting', 'fail');
  chip.classList.toggle('mismatch', mismatch);
  chip.classList.toggle('ok', !mismatch);
  const txt = document.getElementById('db-read-chip-text');
  if (txt) txt.textContent = mismatch ? ('读 ' + readName + ' · 写 ' + writeName) : ('已连接 · ' + n + ' 条');
  const countTip = total > n
    ? (' · 本方案 ' + n + ' 条 / 库内共 ' + total + ' 条')
    : (' · 共 ' + n + ' 条');
  chip.setAttribute('data-tip', mismatch
    ? ('当前读取：' + readName + '；写入：' + writeName + countTip)
    : ('当前读取：' + readName + countTip));
}

// 顶部「数据库」下拉的状态文案：说明当前这份数据是从哪个库来的
// 全部（双写）→ 双库双写；单选某个库 → 直接显示该库名称
function refreshDbSourceHint(count) {
  const el = document.getElementById('db-source-hint');
  if (typeof DB === 'undefined') return;
  const n = (count === undefined || count === null) ? allBillList.length : count;
  if (el) {
    const key = DB.getSource();
    el.textContent = key === 'both' ? '双库双写' : DB.sourceLabel(key);
  }
  refreshDbReadChip(n);
}

// ========== 管理列表渲染 ==========
function buildCycleMap(list) {
  const map = {};
  list.forEach(item => {
    const dateStr = item.get('date') || '';
    if (!dateStr) return;
    const { cycleStart, cycleEnd } = getCycleRange(new Date(dateStr));
    const key = `${formatDate(cycleStart)} ~ ${formatDate(cycleEnd)}`;
    if (!map[key]) map[key] = [];
    map[key].push(item);
  });
  Object.values(map).forEach(arr => arr.sort((a, b) => new Date(b.get('date')) - new Date(a.get('date'))));
  return map;
}

function renderData(list) {
  const adminList = document.getElementById('admin-list');
  if (!adminList) return;
  adminList.innerHTML = '';
  if (!list.length) {
    adminList.innerHTML = '<div style="text-align:center;color:#8e8e93;padding:20px;">暂无记录</div>';
    return;
  }

  const cycleMap = buildCycleMap(list);
  Object.keys(cycleMap).sort().reverse().forEach(key => {
    const records = cycleMap[key];
    const group = document.createElement('div');
    group.className = 'cycle-group';
    group.innerHTML = `
      <div class="cycle-header" data-cycle="${key}">
        <span>${key}</span>
        <span style="color:#8e8e93;font-size:12px;">${records.length} 条记录</span>
      </div>
    `;
    group.querySelector('.cycle-header').addEventListener('click', () => {
      openAdminCycleDetailPopup(key, records);
    });
    adminList.appendChild(group);
  });
}

// ========== 表单清空 ==========
function clearForm() {
  ['record-shift', 'shift-start', 'shift-end', 'shift-start2', 'shift-end2', 'meal-start', 'meal-end', 'record-allowance', 'record-money', 'record-remark', 'edit-id'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });

  // 日期框保留当前选中日期（如果有），没有则用今天
  const dateInput = document.getElementById('record-date');
  if (dateInput) {
    dateInput.value = selectedDate || formatDate(new Date());
  }

  // 清空后不再自动套模板：模板只在用户主动点选班次时生效
  // （用户要求：进来页面 / 清空表单都不许自己填，必须手动选班次）
  const shiftSelect = document.getElementById('record-shift');
  if (shiftSelect) {
    shiftSelect.value = '';
    shiftSelect.dispatchEvent(new Event('change'));
  }
}

// 用模板预填「新增记录」表单：班次 + 上下班时间 + 饭点
// 只在新增场景调用（编辑/回填走各自逻辑），不会覆盖已有记录
// 按班次套用录入模板（只填时间/饭点/备注，不动日期和班次本身）
function applyShiftTemplate(shift) {
  if (typeof WageConfig === 'undefined' || typeof WageConfig.templateFor !== 'function') return false;
  const tpl = WageConfig.templateFor(shift);
  if (!tpl) return false;

  const startEl = document.getElementById('shift-start');
  const endEl = document.getElementById('shift-end');
  const mealStart = document.getElementById('meal-start');
  const mealEnd = document.getElementById('meal-end');
  const remark = document.getElementById('record-remark');

  if (startEl && tpl.start) {
    startEl.value = tpl.start;
    startEl.dispatchEvent(new Event('change'));   // 会按「+9 小时」先补一个下班时间
  }
  if (endEl && tpl.end) endEl.value = tpl.end;    // 再覆盖成模板里的准确下班时间
  if (mealStart && tpl.mealStart) mealStart.value = tpl.mealStart;
  if (mealEnd && tpl.mealEnd) mealEnd.value = tpl.mealEnd;
  if (remark) remark.value = tpl.remark || '';
  window.calcWorkHours?.();
  return true;
}

function prefillFromTemplate(opts) {
  opts = opts || {};
  if (typeof WageConfig === 'undefined') return;

  const dateInput = document.getElementById('record-date');
  if (dateInput && (opts.forceDate || !dateInput.value)) dateInput.value = formatDate(new Date());

  const shiftSelect = document.getElementById('record-shift');
  if (!shiftSelect) return;

  // 已选班次有模板就直接套；没选过就用「上次保存的那一班」自动选中再套
  const cfg = WageConfig.get();
  const curShift = shiftSelect.value;
  const pick = curShift || (cfg.template && cfg.template.shift) || '';
  if (!pick) return;
  if (!WageConfig.templateFor(pick)) return;

  if (!curShift) {
    shiftSelect.value = pick;
    shiftSelect.dispatchEvent(new Event('change'));   // 让时间/饭点行按班次显示出来
  }
  applyShiftTemplate(pick);
}

// 管理员点日历日期：有记录 → 自动回填等同点编辑；无记录 → 空白表单进编辑
function enterEditModeForDate(dateStr) {
  const record = allBillList.find(item => item.get('date') === dateStr);

  const d = new Date(dateStr);
  const cyc = getCycleRange(d);
  currentYear = cyc.cycleStart.getFullYear();
  currentMonth = cyc.cycleStart.getMonth();
  selectedDate = dateStr;
  renderUserCalendar();
  renderAdminCalendar();

  const dateInput = document.getElementById('record-date');
  const shiftSelect = document.getElementById('record-shift');
  const shiftStart = document.getElementById('shift-start');
  const shiftEnd = document.getElementById('shift-end');
  const shiftStart2 = document.getElementById('shift-start2');
  const shiftEnd2 = document.getElementById('shift-end2');
  const mealStart = document.getElementById('meal-start');
  const mealEnd = document.getElementById('meal-end');
  const allowanceInput = document.getElementById('record-allowance');
  const moneyInput = document.getElementById('record-money');
  const remarkInput = document.getElementById('record-remark');
  const editIdInput = document.getElementById('edit-id');

  if (record) {
    // 有记录：直接回填表单（等同点编辑按钮），弹黄色编辑状态提示
    if (dateInput) dateInput.value = record.get('date') || dateStr;
    if (shiftSelect) {
      shiftSelect.value = record.get('shift') || '';
      window.__WAGE_TPL_OFF__ = true;      // 回填已有记录，别被同班次模板覆盖
      shiftSelect.dispatchEvent(new Event('change'));
      window.__WAGE_TPL_OFF__ = false;
    }
    if (shiftStart) {
      shiftStart.value = record.get('shiftStart') || '';
      shiftStart.dispatchEvent(new Event('change'));
    }
    if (shiftEnd) shiftEnd.value = record.get('shiftEnd') || '';
    if (shiftStart2) shiftStart2.value = record.get('shiftStart2') || '';
    if (shiftEnd2) shiftEnd2.value = record.get('shiftEnd2') || '';
    if (mealStart) mealStart.value = record.get('mealStart') || '';
    if (mealEnd) mealEnd.value = record.get('mealEnd') || '';
    if (allowanceInput) allowanceInput.value = record.get('allowance') || 0;
    if (moneyInput) moneyInput.value = record.get('money') || '';
    if (remarkInput) remarkInput.value = record.get('title') || '';
    if (editIdInput) editIdInput.value = record.id;
    window.calcWorkHours?.();

    const cancelBtn = document.getElementById('cancel-edit-btn');
    if (cancelBtn) {
      cancelBtn.style.display = 'block';
      isEditMode = true;
    }
    showAlert({ theme: 'warning', title: '当前是编辑状态', description: `正在编辑 ${dateStr}，请谨慎操作，修改后点击保存生效` });
  } else {
    // 无记录：清空表单，只填日期，正常新增模式（不弹警告）
    clearForm();
    if (dateInput) dateInput.value = dateStr;
    const cancelBtn = document.getElementById('cancel-edit-btn');
    if (cancelBtn) cancelBtn.style.display = 'none';
    isEditMode = false;
  }
}

// ========== 日历渲染（合并重复逻辑） ==========
function renderCalendar(bodyId, titleId, isAdmin = false) {
  const calendarBody = document.getElementById(bodyId);
  const calendarTitle = document.getElementById(titleId);
  const currentCycleEl = document.getElementById('current-cycle');
  if (!calendarBody || !calendarTitle) return;

  const { cycleStart, cycleEnd } = getCycleRange(new Date(currentYear, currentMonth, 26));
  const displayText = `${formatDate(cycleStart)}~${formatDate(cycleEnd)}`;
  calendarTitle.innerText = displayText;
  if (!isAdmin && currentCycleEl) currentCycleEl.innerText = displayText;

  calendarBody.innerHTML = '';
  const days = [];
  const s = new Date(cycleStart);
  while (s <= cycleEnd) {
    days.push(new Date(s));
    s.setDate(s.getDate() + 1);
  }

  const firstDay = days[0].getDay();
  for (let i = 0; i < firstDay; i++) {
    const el = document.createElement('div');
    el.className = 'calendar-day other';
    calendarBody.appendChild(el);
  }

  days.forEach(date => {
    const dateStr = formatDate(date);
    const el = document.createElement('div');
    el.className = 'calendar-day';
    const record = allBillList.find(item => item.get('date') === dateStr);
    
    if (record) {
      const shift = record.get('shift') || '';
      el.classList.add(shift === '休息' ? 'rest' : 'has-record');
      el.innerHTML = `${date.getDate()}<div class="shift-tag">${shift}</div>`;
    } else {
      el.textContent = date.getDate();
    }

// 精准匹配选中日期，多次渲染也保留样式
if (dateStr === selectedDate) {
  el.classList.add('selected');
} else {
  el.classList.remove('selected');
}

    el.addEventListener('click', () => {
      selectedDate = dateStr;
      if (isAdmin) {
        // 管理员点日期：有记录 → 自动回填等同点编辑；无记录 → 空白表单进入编辑状态
        enterEditModeForDate(dateStr);
      }
      // 点击日历只刷新样式，不切换月份
      renderUserCalendar();
      renderAdminCalendar();
    });
    calendarBody.appendChild(el);
  });
}

function renderUserCalendar() { renderCalendar('calendar-body', 'calendar-title', false); }
function renderAdminCalendar() { renderCalendar('admin-calendar-body', 'admin-calendar-title', true); }

// ========== 统计与进度更新 ==========
function renderTotalAndStat(updateMainCard = true) {
  const totalWageNum = document.getElementById('total-wage-num');
  if (!totalWageNum) return;

  // 新增：同步更新用户页周期文本
  const currentCycleEl = document.getElementById('current-cycle');
  if (currentCycleEl) {
    const { cycleStart, cycleEnd } = getCycleRange();
    currentCycleEl.innerText = `${formatDate(cycleStart)}~${formatDate(cycleEnd)}`;
  }

  const statIds = ['stat-work-hours', 'stat-work-days', 'stat-21h-days', 'stat-22h-days', 'stat-23h-days', 'stat-base-money', 'stat-allowance'];
  const statEls = {};
  statIds.forEach(id => statEls[id] = document.getElementById(id));
  const cycleGroupList = document.getElementById('cycle-group-list');

  const { cycleStart, cycleEnd } = getCycleRange();
  const startStr = formatDate(cycleStart);
  const endStr = formatDate(cycleEnd);
  const currentList = allBillList.filter(item => {
    const d = item.get('date') || '';
    return d >= startStr && d <= endStr;
  });

  let totalWage = 0, totalHours = 0, workDays = 0;
  let day21 = 0, day22 = 0, day23 = 0, totalBase = 0, totalAllow = 0;

// 提取到外层
function timeToMin(timeStr) {
  if (!timeStr) return null;
  const [h, m] = timeStr.split(':').map(Number);
  return h * 60 + m;
}

// 2. 只做循环计算，不操作DOM
currentList.forEach(item => {
  const shift = item.get('shift') || '';
  if (shift === '休息') return;
  const money = safeNum(item.get('money'));
  const allow = safeNum(item.get('allowance'));
  const sEnd = item.get('shiftEnd') || '';
  const sEnd2 = item.get('shiftEnd2') || '';
  const mStart = item.get('mealStart') || '';
  const mEnd = item.get('mealEnd') || '';
  
  workDays++;
  totalBase += money;
  totalAllow += allow;
  totalWage += money + allow;

  totalHours += calcRecordHours(item);

  // 统计晚班天数
  const endHoursArr = [];
  if (sEnd) endHoursArr.push(safeNum(sEnd.split(':')[0]));
  if (shift === '拼班' && sEnd2) endHoursArr.push(safeNum(sEnd2.split(':')[0]));
  if(endHoursArr.length >0){
    const lastEndHour = Math.max(...endHoursArr);
    if (lastEndHour === 21) day21++;
    if (lastEndHour === 22) day22++;
    if (lastEndHour === 23) day23++;
  }
});

// ========== 【循环结束！一次性更新所有DOM】 ==========
const finalWage = round2(totalWage);
currentCycleTotalWage = finalWage;
if (updateMainCard) {
  animateWageNumber(finalWage, PROGRESS_DURATION);
  // 悬赏进度环与工资数字共用同一份计算结果，不再从页面文本反算，避免百分比漂移
  animateProgress(calcWagePercent(finalWage));
}
// 按当前悬赏金额刷新金币雨数量
updateMoneyRain(finalWage);
if (statEls['stat-work-hours']) statEls['stat-work-hours'].innerText = totalHours.toFixed(1) + ' 小时';
if (statEls['stat-work-days']) statEls['stat-work-days'].innerText = workDays + ' 天';
if (statEls['stat-21h-days']) statEls['stat-21h-days'].innerText = day21 + ' 天';
if (statEls['stat-22h-days']) statEls['stat-22h-days'].innerText = day22 + ' 天';
if (statEls['stat-23h-days']) statEls['stat-23h-days'].innerText = day23 + ' 天';
if (statEls['stat-base-money']) statEls['stat-base-money'].innerText = '¥' + totalBase.toFixed(2);
if (statEls['stat-allowance']) statEls['stat-allowance'].innerText = '¥' + totalAllow.toFixed(2);

// 首页摘要条（出勤 / 工时 / 日均 / 距结算）+ 环比，打开页面即可读到
updateQuickStats(finalWage, totalHours, workDays, cycleStart, cycleEnd);

// 周期列表渲染，放到循环外，只执行一次
if (cycleGroupList) {
  cycleGroupList.innerHTML = '';
  const cycleMap = buildCycleMap(allBillList);
  // 首页「出勤/工时/日均」按钮点开明细要用：缓存一份，避免再请求一次
  window.__WAGE_CYCLE_MAP__ = cycleMap;
  Object.keys(cycleMap).sort().reverse().forEach(key => {
    const records = cycleMap[key];
    const group = document.createElement('div');
    group.className = 'cycle-group';
    group.innerHTML = `
      <div class="cycle-header" data-cycle="${key}">
        <span>${key}</span>
        <span style="color:#8e8e93;font-size:12px;">${records.length} 条记录</span>
      </div>
    `;
    group.querySelector('.cycle-header').addEventListener('click', () => {
      openCycleDetailPopup(key, records);
    });
    cycleGroupList.appendChild(group);
  });
}
}

// 首页摘要条：出勤 / 累计工时 / 日均 / 距结算，外加与上一周期的环比
function updateQuickStats(totalWage, totalHours, workDays, cycleStart, cycleEnd) {
  const cur = (typeof WageConfig !== 'undefined') ? WageConfig.get().currency : '¥';

  renderPaydayHint();

  const daysEl = document.getElementById('qs-days');
  const hoursEl = document.getElementById('qs-hours');
  const avgEl = document.getElementById('qs-avg');
  const leftEl = document.getElementById('qs-left');

  if (daysEl) daysEl.textContent = String(workDays);
  if (hoursEl) hoursEl.textContent = String(Math.round(totalHours * 10) / 10);
  if (avgEl) avgEl.textContent = workDays > 0 ? cur + Math.round(totalWage / workDays) : cur + '0';

  // 「距发薪日」的数字改由 renderPaydayHint 填（按发薪记录推算下次发薪日），
  // 这里不再算「距结算」，避免两套口径打架
  if (leftEl && !leftEl.textContent) leftEl.textContent = '—';

  const deltaEl = document.getElementById('wage-delta');
  if (!deltaEl || !cycleStart) return;

  // 上一周期：本期起点往前一天所在的周期
  const prevRange = getCycleRange(new Date(cycleStart.getTime() - 86400000));
  const ps = formatDate(prevRange.cycleStart);
  const pe = formatDate(prevRange.cycleEnd);
  let prevTotal = 0;
  (allBillList || []).forEach(function (item) {
    if (!item || typeof item.get !== 'function') return;
    const d = item.get('date') || '';
    if (!d || d < ps || d > pe) return;
    if ((item.get('shift') || '') === '休息') return;
    prevTotal += safeNum(item.get('money')) + safeNum(item.get('allowance'));
  });

  if (prevTotal <= 0) {
    deltaEl.textContent = '本期暂无同期数据可对比';
    deltaEl.className = 'wage-delta';
    return;
  }
  const diff = totalWage - prevTotal;
  const pct = Math.round(Math.abs(diff) / prevTotal * 1000) / 10;
  const sign = diff >= 0 ? '+' : '-';
  deltaEl.textContent = '较上期 ' + sign + Math.abs(diff).toFixed(2) + '（' + sign + pct + '%）';
  deltaEl.className = 'wage-delta ' + (diff >= 0 ? 'up' : 'down');
}

// 首页「下次发薪 约 X · 仅供参考」：来源是设置页记下的发薪记录，没记录就不占位
/* ========== 首页：发薪记录浮层（点「下次发薪」卡片打开） ========== */
function paydayMask() { return document.getElementById('pdh-mask'); }

function closePaydaySheet() {
  const m = paydayMask();
  if (!m) return;
  m.classList.remove('show');
  if (m.__escBound) {
    document.removeEventListener('keydown', m.__escBound);
    m.__escBound = null;
  }
  setTimeout(function () {
    const mm = paydayMask();
    if (mm && !mm.classList.contains('show')) mm.remove();
  }, 220);
}

function pdhDaysBetween(a, b) {
  const d1 = new Date(a.replace(' ', 'T'));
  const d2 = new Date(b.replace(' ', 'T'));
  if (isNaN(d1.getTime()) || isNaN(d2.getTime())) return null;
  return Math.round((new Date(d2.getFullYear(), d2.getMonth(), d2.getDate()).getTime()
    - new Date(d1.getFullYear(), d1.getMonth(), d1.getDate()).getTime()) / 86400000);
}

function pdhRowHtml(list, i) {
  const p = list[i];
  const d = new Date(p.at.replace(' ', 'T'));
  if (isNaN(d.getTime())) return '';
  const WK = '日一二三四五六';
  const mo = d.getMonth() + 1;
  const da = d.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const ago = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - today.getTime()) / 86400000);
  const agoText = ago === 0 ? '今天' : (ago < 0 ? (-ago) + ' 天前' : ago + ' 天后');
  const gap = i > 0 ? pdhDaysBetween(list[i - 1].at, p.at) : null;
  return '<div class="pdh-row' + (i === list.length - 1 ? ' is-latest' : '') + '">' +
    '<div class="pdh-badge"><b>' + mo + '/' + da + '</b><i>周' + WK[d.getDay()] + '</i></div>' +
    '<div class="pdh-row-main">' +
      '<div class="pdh-row-d">' + d.getFullYear() + ' 年 ' + mo + ' 月 ' + da + ' 日' +
        (i === list.length - 1 ? '<span class="pdh-row-tag">最近一次</span>' : '') + '</div>' +
      '<div class="pdh-row-t">' + hh + ':' + mi + ' · ' + agoText + '</div>' +
    '</div>' +
    (gap !== null && gap >= 0 ? '<span class="pdh-row-gap">隔 ' + gap + ' 天</span>' : '') +
  '</div>';
}

function openPaydaySheet() {
  if (typeof WageConfig === 'undefined' || typeof WageConfig.paydayList !== 'function') return;
  const list = WageConfig.paydayList() || [];
  let g = null;
  try { g = WageConfig.nextPaydayGuess(); } catch (e) { g = null; }

  let sumHtml = '';
  if (g) {
    const d = new Date(g.at.replace(' ', 'T'));
    const WK = '日一二三四五六';
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - today.getTime()) / 86400000);
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    let basis = '按 ' + g.samples + ' 次记录取中位推算';
    if (g.basis === 'monthly') basis += ' · 每月约 ' + (g.anchorDay || d.getDate()) + ' 号';
    else basis += ' · 约每 ' + g.intervalDays + ' 天一次';
    basis += ' · 时刻多在 ' + g.timeHHMM;
    sumHtml =
      '<div class="pdh-sum">' +
        '<div class="pdh-sum-top"><span class="pdh-sum-label">下次发薪预计在</span>' +
          '<span class="pdh-sum-date">' + (d.getMonth() + 1) + '月' + d.getDate() + '日 周' + WK[d.getDay()] + ' ' + hh + ':' + mi + '</span>' +
          (days >= 0 ? '<span class="pdh-chip">' + (days === 0 ? '今天' : '还有 ' + days + ' 天') + '</span>' : '') +
        '</div>' +
        '<div class="pdh-sum-sub">' + basis + '</div>' +
        '<div class="pdh-sum-sub">仅供参考</div>' +
      '</div>';
  }

  const rows = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const html = pdhRowHtml(list, i);
    if (html) rows.push(html);
  }

  const bodyHtml = rows.length
    ? '<div class="pdh-list">' + rows.join('') + '</div>'
    : '<div class="pdh-empty">' +
        '<div class="pdh-empty-t">还没有发薪记录</div>' +
        '<div class="pdh-empty-s">在「设置 → 发薪日」里记下每次发薪的日期和时间，记两次以上就能推算出节奏。</div>' +
      '</div>';

  const statsHtml = list.length >= 2
    ? '<div class="pdh-stats">' +
        '<div class="pdh-stat"><b>' + list.length + '</b><i>次记录</i></div>' +
        '<div class="pdh-stat"><b>' + (g && g.intervalDays ? g.intervalDays : '—') + '</b><i>天中位间隔</i></div>' +
        '<div class="pdh-stat"><b>' + (g && g.timeHHMM ? g.timeHHMM : '—') + '</b><i>常见时刻</i></div>' +
      '</div>'
    : '';

  const footHtml = '<div class="pdh-foot">发薪记录与卡片一起同步到两个数据库</div>';

  let m = paydayMask();
  if (!m) {
    m = document.createElement('div');
    m.id = 'pdh-mask';
    m.className = 'pdh-mask';
    document.body.appendChild(m);
  }
  m.innerHTML =
    '<div class="pdh-panel" role="dialog" aria-modal="true" aria-label="发薪记录">' +
      '<div class="pdh-panel-head">' +
        '<div class="pdh-panel-title">发薪记录</div>' +
        '<button type="button" class="pdh-close" id="pdh-close" aria-label="关闭">' +
          '<svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"><path d="M5 5l14 14M19 5l-14 14"/></svg>' +
        '</button>' +
      '</div>' +
      sumHtml + statsHtml + bodyHtml + footHtml +
    '</div>';

  m.onclick = function (e) { if (e.target === m) closePaydaySheet(); };
  if (!m.__escBound) {
    m.__escBound = function (e) { if (e.key === 'Escape') closePaydaySheet(); };
    document.addEventListener('keydown', m.__escBound);
  }
  const closeBtn = m.querySelector('#pdh-close');
  if (closeBtn) closeBtn.onclick = closePaydaySheet;
  m.classList.add('show');
}

let paydayOpen = false;   // 首页「下次发薪」卡片是否已展开（默认收起，点「距发薪日」才开）

function renderPaydayHint() {
  const el = document.getElementById('payday-hint');
  if (!el) return;
  const qsLeftEl = document.getElementById('qs-left');
  if (typeof WageConfig === 'undefined' || typeof WageConfig.nextPaydayGuess !== 'function') {
    el.style.display = '';
    el.classList.remove('show');
    if (qsLeftEl) qsLeftEl.textContent = '—';
    return;
  }
  const g = WageConfig.nextPaydayGuess();
  if (!g) {
    el.style.display = '';
    el.innerHTML = '';
    el.classList.remove('show');
    if (qsLeftEl) qsLeftEl.textContent = '—';
    return;
  }
  const d = new Date(g.at.replace(' ', 'T'));
  if (isNaN(d.getTime())) {
    el.style.display = '';
    el.classList.remove('show');
    if (qsLeftEl) qsLeftEl.textContent = '—';
    return;
  }

  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const md = (d.getMonth() + 1) + '月' + d.getDate() + '日';
  const wd = '日一二三四五六'[d.getDay()];
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - today.getTime()) / 86400000);

  // 推算依据全部发薪记录：按月看「日号中位 + 时刻中位」，按间隔看「间隔中位」
  let basisText = '按 ' + g.samples + ' 次记录推算 · ';
  if (g.basis === 'monthly') {
    basisText += '每月约 ' + (g.anchorDay || d.getDate()) + ' 号 · 时刻多在 ' + g.timeHHMM;
  } else {
    basisText += '约每 ' + g.intervalDays + ' 天一次 · 时刻多在 ' + g.timeHHMM;
  }
  const rangeText = (g.rangeFrom && g.rangeTo) ? (' · 实际多在 ' + g.rangeFrom + '–' + g.rangeTo + ' 号之间') : '';
  const daysText = days === 0 ? '今天' : (days > 0 ? ('还有 ' + days + ' 天') : '');

  el.innerHTML =
    '<span class="pdh-icon" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">' +
        '<rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M3.5 9.5h17M8 3v3.2M16 3v3.2"/>' +
        '<circle cx="12" cy="14.6" r="2.1" fill="currentColor" stroke="none"/>' +
      '</svg>' +
    '</span>' +
    '<div class="pdh-main">' +
      '<div class="pdh-line1">' +
        '<span class="pdh-label">下次发薪预计在</span>' +
        (daysText ? '<span class="pdh-chip">' + daysText + '</span>' : '') +
      '</div>' +
      '<div class="pdh-date pdh-date-line">' + md + ' 周' + wd + ' ' + hh + ':' + mm + '</div>' +
      '<div class="pdh-sub">' + basisText + rangeText + '</div>' +
      '<div class="pdh-note">仅供参考</div>' +
    '</div>';
  // 默认收起：只有点了首页「距发薪日」才展开（带落卡动画）；这里只决定 class，不写 display
  el.classList.toggle('show', !!paydayOpen);
  // 「距发薪日」按钮上的天数
  const qsLeft = document.getElementById('qs-left');
  if (qsLeft) qsLeft.textContent = (days >= 0 && days !== null) ? String(days) : '—';
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  el.title = '查看历史发薪记录';
  if (!el.__pdBound) {
    el.__pdBound = true;
    el.addEventListener('click', openPaydaySheet);
    el.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPaydaySheet(); }
    });
  }
}

window.__WAGE_REFRESH_PAYDAY__ = renderPaydayHint;
// 设置页删掉方案后，让记录页跟着重新拉一次数据
window.__WAGE_REFRESH_LIST__ = function () {
  try { loadData(0, true, false, true); } catch (e) { /* 忽略 */ }
};

// ========== 抽屉开合（全局）：记录页/详情抽屉/周期抽屉共用 ==========
let lastDrawerOpenAt = 0;   // 抬手打开抽屉后，系统还会补发一次 click，会打在刚出现的遮罩上把抽屉关掉

function openDrawerPanel(overlay) {
  if (!overlay) return;
  lastDrawerOpenAt = Date.now();
  overlay.classList.remove('ready');
  overlay.classList.add('open');
  void overlay.offsetHeight;        // 同步强制重排：先让面板落到初始位置，过渡才有起点可算
  overlay.classList.add('ready');   // 同一任务内的第二次改类，浏览器会正常播放滑入
  /* 抬手那一刻产生的 click 会落在刚滑出的面板上（可能点到某行记录），这 0.5s 内的 click 直接吞掉。
     用定时器移除，别用 once：万一这次没补发 click，once 会留下来把用户下一次正常点击吃掉。 */
  const strayClickGuard = function (ev) {
    if (Date.now() - lastDrawerOpenAt < 500) { ev.stopPropagation(); ev.preventDefault(); }
    document.removeEventListener('click', strayClickGuard, true);
  };
  document.addEventListener('click', strayClickGuard, true);
  setTimeout(function () { document.removeEventListener('click', strayClickGuard, true); }, 500);
  initDrawerDrag(overlay);
}

function closeDrawerPanel(overlay) {
  if (!overlay) return;
  // 拖拽时给面板写过行内 transform，关闭前必须清掉，否则 CSS 的滑出过渡被它压住
  const panel = overlay.querySelector('.drawer-panel');
  if (panel) {
    panel.style.transition = '';
    panel.style.transform = '';
    panel.style.opacity = '';
  }
  overlay.classList.remove('ready');   // 面板滑出
  overlay.classList.remove('open');    // 遮罩淡出
  overlay.classList.remove('dragging');
}

/* 抽屉下拉关闭：手机上面板占 84vh，遮罩只剩顶部一条，点空白很难点中。
   这里给面板顶部加一个小把手，并在面板上支持「往下拖 → 关闭 / 松手回弹」。 */
function initDrawerDrag(overlay) {
  const panel = overlay.querySelector('.drawer-panel');
  if (!panel || panel.__dragInited) return;
  panel.__dragInited = true;

  if (!panel.querySelector('.drawer-grip')) {
    const grip = document.createElement('div');
    grip.className = 'drawer-grip';
    grip.setAttribute('aria-hidden', 'true');
    panel.insertBefore(grip, panel.firstChild);
  }

  const body = panel.querySelector('.drawer-body');
  const head = panel.querySelector('.drawer-head');
  let y0 = 0, dy = 0, t0 = 0, grabbing = false, moved = false;

  function clearInline() {
    panel.style.transition = '';
    panel.style.transform = '';
    panel.style.opacity = '';
  }

  function springBack() {
    panel.style.transition = 'transform .25s cubic-bezier(.2,.7,.3,1), opacity .25s ease';
    panel.style.transform = 'translateY(0)';
    panel.style.opacity = '';
    setTimeout(function () { clearInline(); }, 270);
  }

  panel.addEventListener('touchstart', function (e) {
    if (e.touches.length !== 1) return;
    const inHead = head && head.contains(e.target);
    const atTop = body ? body.scrollTop <= 0 : true;
    if (!inHead && !atTop) { grabbing = false; return; }
    grabbing = true;
    moved = false;
    y0 = e.touches[0].clientY;
    t0 = Date.now();
    dy = 0;
  }, { passive: true });

  panel.addEventListener('touchmove', function (e) {
    if (!grabbing) return;
    if (e.touches.length !== 1) { grabbing = false; return; }
    dy = e.touches[0].clientY - y0;
    // 往上滑 = 想滚内容，立刻交还给浏览器
    if (dy <= 0) {
      if (moved) { panel.style.transform = ''; }
      grabbing = false;
      return;
    }
    if (body && body.scrollTop > 0) { grabbing = false; return; }
    if (e.cancelable) e.preventDefault();
    moved = true;
    overlay.classList.add('dragging');
    panel.style.transition = 'none';
    panel.style.transform = 'translateY(' + dy + 'px)';
    // 越拖越淡，给“松手就关”的暗示
    panel.style.opacity = String(Math.max(0.55, 1 - dy / 420));
  }, { passive: false });

  function endDrag() {
    if (!grabbing) return;
    grabbing = false;
    overlay.classList.remove('dragging');
    const dt = Math.max(1, Date.now() - t0);
    const fast = dy / dt > 0.5;                 // 快速甩一下也当关闭
    if (moved && (dy > 90 || (fast && dy > 36))) {
      clearInline();
      closeDrawerPanel(overlay);
      // 拖拽结束时浏览器可能补一个 click，落在下面的卡片上，短暂吞掉
      const swallow = function (ev) { ev.stopPropagation(); ev.preventDefault(); };
      document.addEventListener('click', swallow, true);
      setTimeout(function () { document.removeEventListener('click', swallow, true); }, 320);
    } else {
      springBack();
    }
    dy = 0; moved = false;
  }

  panel.addEventListener('touchend', endDrag, { passive: true });
  panel.addEventListener('touchcancel', endDrag, { passive: true });
}

// ========== 周期详情弹窗（合并公共逻辑） ==========
// records：当前这一页要渲染的记录；allRecords：整个周期（供“查看本期总工资”统计用）
function buildDetailList(listEl, records, showActions = false, allRecords = null, showCalc = true) {
  const statRecords = allRecords || records;
  const calcBtn = document.createElement('button');
  calcBtn.innerText = '查看本期总工资';
  calcBtn.className = 'cycle-calc-btn';
calcBtn.onclick = function (e) {
  e.stopPropagation();
  e.preventDefault();
  this.blur();

  let totalHours = 0, totalBase = 0, totalAllow = 0, totalWage = 0, workDays = 0;
  statRecords.forEach(item => {
    const shift = item.get('shift') || '';
    if (shift === '休息') return;
    workDays++;

    const money = safeNum(item.get('money'));
    const allow = safeNum(item.get('allowance'));
    totalBase += money;
    totalAllow += allow;
    totalWage += money + allow;

    totalHours += calcRecordHours(item);
  });

  document.getElementById('cycle-total-title').innerText = `${listEl.dataset.cycle} 工资统计`;
  document.getElementById('cycle-total-info').innerHTML = `
    出勤天数：${workDays} 天<br>
    总工时：${totalHours.toFixed(2)} 小时<br>
    总基本工资：¥${totalBase.toFixed(2)}<br>
    总加班补贴：¥${totalAllow.toFixed(2)}<br>
    <hr style="margin:8px 0;border:1px solid rgba(0,0,0,0.1);">
    <strong>本期总工资：¥${round2(totalWage).toFixed(2)}</strong>
  `;
  document.getElementById('cycle-total-overlay').classList.add('show');
  /* 弹窗自身是全屏遮罩，不再锁 body：锁了会触发 iOS 整页重排，动画反而生硬 */
};
  if (showCalc) listEl.appendChild(calcBtn);

  records.forEach(item => {
    const date = item.get('date') || '';
    const time = new Date(item.createdAt);
    // 新库（Supabase）行对外暴露的 createdAt 已是 Date；万一取不到就只显示日期，避免出现 NaN:NaN:NaN
    const timeStr = isNaN(time.getTime())
      ? `${date}`
      : `${date} ${String(time.getHours()).padStart(2,'0')}:${String(time.getMinutes()).padStart(2,'0')}:${String(time.getSeconds()).padStart(2,'0')}`;
    const shift = item.get('shift') || '';
    const s1 = item.get('shiftStart') || '';
    const e1 = item.get('shiftEnd') || '';
    const s2 = item.get('shiftStart2') || '';
    const e2 = item.get('shiftEnd2') || '';
    const meal = item.get('mealStart') || '';
    const money = safeNum(item.get('money')); // 补全：读取数据库存储的基本工资
    const allow = safeNum(item.get('allowance'));
    const remark = item.get('title') || '无';

    // 直接用数据库存储的基本工资+补贴，和表格明细完全一致
    const dailyTotal = round2(money + allow);

    let timeInfo = shift === '拼班'
      ? `${s1 && e1 ? s1+'-'+e1 : '未设置'} / ${s2 && e2 ? s2+'-'+e2 : '未设置'}`
      : `${s1}-${e1}`;

let mealLine = '';
const mStart = item.get('mealStart') || '';
const mEnd = item.get('mealEnd') || '';
if(mStart){
  if(mEnd){
    mealLine = `<div class="info-line">饭点：${mStart}-${mEnd}</div>`;
  }else{
    // 只填开始，默认1小时
    const [h, m] = mStart.split(':').map(Number);
    mealLine = `<div class="info-line">饭点：${mStart}-${String(h+1).padStart(2,'0')}:${String(m).padStart(2,'0')}</div>`;
  }
}


    const itemEl = document.createElement('div');
    itemEl.className = 'cycle-detail-item';
    itemEl.innerHTML = `
      <span class="date-text">${escapeHtml(timeStr)}</span>
      <div class="info-line">班次：${escapeHtml(shift)} | 时间：${escapeHtml(timeInfo)}</div>
      ${mealLine}
      <div class="info-line">当日工资：<span class="money">¥${dailyTotal.toFixed(2)}</span> | 备注：${escapeHtml(remark)}</div>
      ${showActions ? `
        <div class="item-op" style="margin-top:12px;gap:12px;">
          <button class="btn-sm btn-edit">编辑</button>
          <button class="btn-sm btn-del">删除</button>
        </div>
      ` : ''}
    `;

    // 编辑/删除需要的数据统一走 dataset 赋值：
    // 备注里带英文引号也不会把 HTML 属性拼接打断，同时备注内容已被转义
    if (showActions) {
      const editBtn = itemEl.querySelector('.btn-edit');
      const delBtn = itemEl.querySelector('.btn-del');
      if (editBtn) {
        Object.assign(editBtn.dataset, {
          id: item.id,
          date,
          shift,
          shiftStart: s1,
          shiftEnd: e1,
          shiftStart2: s2,
          shiftEnd2: e2,
          mealStart: meal,
          mealEnd: item.get('mealEnd') || '',
          allowance: allow,
          money,
          remark
        });
      }
      if (delBtn) {
        delBtn.dataset.id = item.id;
        // 带上日期：新库里 objectId 对不上时，双写层按「日期 + 方案」兜底删除，避免残留同一天的第二条
        delBtn.dataset.date = item.get('date') || '';
        delBtn.dataset.scheme = schemeIdOfRow(item);
      }
    }

    listEl.appendChild(itemEl);
  });
}

// ========== 周期详情分页（10 条/页，参考 TDesign Pagination） ==========
const PAGE_SIZE = 10;
let cycleDetailState = { key: '', records: [], showActions: false, page: 1 };

// 页码序列：首尾页 + 当前页相邻页，跳号处折叠成省略号（同 TDesign 的规则）
function buildPagerItems(current, pages) {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const keep = new Set([1, pages, current - 1, current, current + 1]);
  const nums = Array.from(keep).filter(n => n >= 1 && n <= pages).sort((a, b) => a - b);
  const items = [];
  let prev = 0;
  nums.forEach(n => {
    if (prev && n - prev > 1) items.push('gap');
    items.push(n);
    prev = n;
  });
  return items;
}

function renderCyclePager() {
  const pager = document.getElementById('cycle-detail-pager');
  if (!pager) return;

  const total = cycleDetailState.records.length;
  if (!total) {
    pager.innerHTML = '';
    return;
  }

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const current = Math.min(cycleDetailState.page, pages);
  const pageBtns = buildPagerItems(current, pages).map(it => it === 'gap'
    ? '<span class="pg-gap">···</span>'
    : `<button class="pg-btn${it === current ? ' active' : ''}" data-page="${it}" type="button">${it}</button>`
  ).join('');

  pager.innerHTML = `
    <div class="t-pagination">
      <button class="pg-btn" data-page="${current - 1}" type="button"${current === 1 ? ' disabled' : ''}>‹</button>
      ${pageBtns}
      <button class="pg-btn" data-page="${current + 1}" type="button"${current === pages ? ' disabled' : ''}>›</button>
    </div>
    <div class="pg-total">共 ${total} 条记录 · 第 ${current}/${pages} 页</div>
  `;
}

function renderCycleDetailPage() {
  const list = document.getElementById('cycle-detail-record-list');
  if (!list) return;

  const st = cycleDetailState;
  const start = (st.page - 1) * PAGE_SIZE;
  const pageRecords = st.records.slice(start, start + PAGE_SIZE);

  list.innerHTML = '';
  list.dataset.cycle = st.key;
  // “查看本期总工资”只在第一页出现，统计始终按整个周期算
  buildDetailList(list, pageRecords, st.showActions, st.records, st.page === 1);
  renderCyclePager();
}

// ========== 回到顶部（参考 TDesign BackTop：圆形、只有图标） ==========
const backTopPairs = [];

// 自己实现缓动滚动：不依赖 scrollTo 的 smooth 参数（部分 WebView 声明支持却不生效）
function smoothScrollTop(scroller, duration = 420) {
  const start = scroller.scrollTop;
  if (start <= 0) return;
  const startTime = performance.now();

  function step(now) {
    const t = Math.min((now - startTime) / duration, 1);
    const eased = 1 - Math.pow(1 - t, 3);
    scroller.scrollTop = start * (1 - eased);
    if (t < 1) {
      requestAnimationFrame(step);
    } else {
      scroller.scrollTop = 0;
    }
  }
  requestAnimationFrame(step);
}

function setupBackTop(btnId, scrollerId) {
  const btn = document.getElementById(btnId);
  const scroller = document.getElementById(scrollerId);
  if (!btn || !scroller) return;

  const update = () => {
    btn.classList.toggle('show', scroller.scrollTop > 100);
  };

  scroller.addEventListener('scroll', update, { passive: true });
  btn.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    smoothScrollTop(scroller);
  });

  backTopPairs.push({ update });
  update();
}

function refreshBackTops() {
  backTopPairs.forEach(p => p.update());
}

function openCycleDetailPopup(cycleKey, records, showActions = false) {
  const title = document.getElementById('cycle-detail-title');
  const overlay = document.getElementById('cycle-detail-overlay');
  const body = document.getElementById('cycle-detail-body');
  if (!title || !overlay) return;

  cycleDetailState = { key: cycleKey, records: records || [], showActions: showActions, page: 1 };
  title.innerText = cycleKey;
  renderCycleDetailPage();

  if (body) body.scrollTop = 0;
  openDrawerPanel(overlay);
  requestAnimationFrame(refreshBackTops);
  /* 抽屉本身是全屏 fixed 遮罩，已挡住背景滚动；不再锁 body，避免 iOS 整页重排 */
}

function openAdminCycleDetailPopup(cycleKey, records) {
  openCycleDetailPopup(cycleKey, records, true);
}

// ========== 数据库下拉：自定义圆角下拉（展开动效 / 键盘操作） ==========
// 原生 select 仍然是唯一的数据源：这里只负责外观与交互，
// 选择后写回 sel.value 并派发 change，原有「切换即重拉」逻辑完全不变。
function initDbSelectUI(sel) {
  const wrap = document.getElementById('db-select');
  const btn = document.getElementById('db-select-btn');
  const textEl = document.getElementById('db-select-text');
  const panel = document.getElementById('db-select-panel');
  if (!wrap || !btn || !textEl || !panel || !sel) return;

  const HINTS = {
    both: '两个库都写，默认读 LeanCloud',
    lean: '只读写 LeanCloud',
    supabase: '只读写 Supabase'
  };

  panel.innerHTML = Array.from(sel.options).map(function (o, i) {
    return '<button type="button" class="db-select-opt" role="option" data-value="' + o.value + '" style="--i:' + i + '">' +
      '<span class="db-select-opt-main">' + o.textContent + '</span>' +
      '<span class="db-select-opt-hint">' + (HINTS[o.value] || '') + '</span>' +
      '<span class="db-select-opt-check" aria-hidden="true">✓</span>' +
    '</button>';
  }).join('');

  function sync() {
    const cur = sel.value;
    const opt = sel.options[sel.selectedIndex];
    textEl.textContent = opt ? opt.textContent : '—';
    Array.prototype.forEach.call(panel.querySelectorAll('.db-select-opt'), function (b) {
      const on = b.getAttribute('data-value') === cur;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function open() {
    wrap.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    try { panel.focus({ preventScroll: true }); } catch (e) { panel.focus(); }
  }

  function close() {
    wrap.classList.remove('open');
    btn.setAttribute('aria-expanded', 'false');
  }

  btn.addEventListener('click', function (e) {
    e.stopPropagation();
    if (wrap.classList.contains('open')) close(); else open();
  });

  panel.addEventListener('click', function (e) {
    const opt = e.target.closest('.db-select-opt');
    if (!opt) return;
    e.stopPropagation();
    const val = opt.getAttribute('data-value');
    close();
    if (sel.value === val) { sync(); return; }  // 没变就不重启一次拉取
    sel.value = val;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    sync();
  });

  document.addEventListener('click', function (e) {
    if (!wrap.contains(e.target) && !panel.contains(e.target)) close();
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { close(); return; }
    if (!wrap.classList.contains('open')) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = Array.prototype.slice.call(panel.querySelectorAll('.db-select-opt'));
      const idx = items.indexOf(document.activeElement);
      let next = idx < 0 ? 0 : idx + (e.key === 'ArrowDown' ? 1 : -1);
      next = Math.max(0, Math.min(items.length - 1, next));
      items[next].focus();
    } else if (e.key === 'Tab') {
      close();
    }
  });

  // 别处（含代码里）改了 select 的值，显示也要跟上
  sel.addEventListener('change', sync);

  sync();
  // 自检 / 调试入口
  window.__DB_SELECT_UI__ = {
    open: open,
    close: close,
    sync: sync,
    isOpen: function () { return wrap.classList.contains('open'); }
  };
}

// ========== 通用自定义下拉：班次 / 上下班时间 ==========
// 原生 select 仍是数据源与事件载体（脚本里既有 .value 赋值、innerHTML 重建、disabled 切换都照旧生效），
// 这里只把外观和展开动效换成圆角面板，并保证面板与 select 的值实时同步。
function initCustomSelect(sel) {
  if (!sel || sel.__csReady) return null;
  sel.__csReady = true;

  const isForm = sel.classList.contains('form-input');
  const isTime = sel.classList.contains('time-select');

  const wrap = document.createElement('div');
  wrap.className = 'cs' + (isForm ? ' cs-form' : '') + (isTime ? ' cs-time' : '');
  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(sel);
  sel.classList.add('cs-native');
  sel.setAttribute('tabindex', '-1');

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'cs-btn';
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-expanded', 'false');

  const textEl = document.createElement('span');
  textEl.className = 'cs-text';

  const caret = document.createElement('span');
  caret.className = 'cs-caret';
  caret.setAttribute('aria-hidden', 'true');
  caret.innerHTML = '<svg viewBox="0 0 12 8" width="11" height="8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M1 1l5 5 5-5"/></svg>';

  btn.appendChild(textEl);
  btn.appendChild(caret);

  const panel = document.createElement('div');
  panel.className = 'cs-panel';
  panel.setAttribute('role', 'listbox');
  panel.tabIndex = -1;

  wrap.appendChild(btn);
  // 面板挂到 body：上下班时间行带 overflow:hidden 与 transform，挂在行内会被裁掉/被变换影响
  document.body.appendChild(panel);
  panel.__wrap = wrap;
  wrap.__panel = panel;   // 自检/调试用：从包裹层能拿到它的面板
  panel.setAttribute('aria-hidden', 'true');

  function syncState() {
    const dis = sel.disabled;
    btn.disabled = dis;
    wrap.classList.toggle('disabled', dis);
    if (dis) close();   // 变灰时连带收起正在展开的面板
  }

  function sync() {
    const opt = sel.options[sel.selectedIndex];
    const v = sel.value;
    textEl.textContent = (opt && opt.textContent) ? opt.textContent : '请选择';
    wrap.classList.toggle('is-empty', !v);
    Array.prototype.forEach.call(panel.children, function (b) {
      if (!b.classList || !b.classList.contains('cs-opt')) return;
      const on = b.getAttribute('data-value') === v;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    syncState();
  }

  function rebuild() {
    const opts = Array.prototype.slice.call(sel.options);
    panel.innerHTML = '';
    if (!opts.length) {
      const empty = document.createElement('div');
      empty.className = 'cs-empty';
      empty.textContent = '暂无可选项';
      panel.appendChild(empty);
      sync();
      return;
    }
    opts.forEach(function (o, i) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cs-opt';
      b.setAttribute('role', 'option');
      b.setAttribute('data-value', o.value);
      b.style.setProperty('--i', i);

      const label = document.createElement('span');
      label.className = 'cs-opt-text';
      label.textContent = o.textContent;

      const check = document.createElement('span');
      check.className = 'cs-opt-check';
      check.setAttribute('aria-hidden', 'true');
      check.textContent = '✓';

      b.appendChild(label);
      b.appendChild(check);
      panel.appendChild(b);
    });
    sync();
  }

  function closeAll() {
    document.querySelectorAll('.cs-panel.show').forEach(function (p) {
      p.classList.remove('show');
      p.setAttribute('aria-hidden', 'true');
      const w = p.__wrap;
      if (w) {
        w.classList.remove('open');
        const ob = w.querySelector('.cs-btn');
        if (ob) ob.setAttribute('aria-expanded', 'false');
      }
    });
  }

  // 面板用 fixed 定位跟着按钮走：行内裁切、滚动、窗口大小变化都不会跑位
  function place() {
    const r = btn.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxW = Math.min(320, vw - 16);
    panel.style.maxWidth = maxW + 'px';
    panel.style.minWidth = Math.min(Math.max(Math.round(r.width), 120), maxW) + 'px';
    if (isForm) panel.style.width = Math.round(r.width) + 'px';
    else panel.style.width = '';

    const pw = panel.offsetWidth || Math.round(r.width);
    let left = isTime ? (r.right - pw) : r.left;
    left = Math.max(8, Math.min(left, vw - pw - 8));
    panel.style.left = Math.round(left) + 'px';

    const ph = panel.offsetHeight || 0;
    const below = vh - r.bottom - 10;
    let top = r.bottom + 6;
    if (ph > below && (r.top - 10) > below) top = Math.max(8, r.top - 6 - ph);
    panel.style.top = Math.round(top) + 'px';
  }

  function open() {
    sync();
    closeAll();
    wrap.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    panel.setAttribute('aria-hidden', 'false');
    place();
    panel.classList.add('show');
    const act = panel.querySelector('.cs-opt.active');
    if (act && act.scrollIntoView) {
      try { act.scrollIntoView({ block: 'nearest' }); } catch (e) {}
    }
    try { panel.focus({ preventScroll: true }); } catch (e) { panel.focus(); }
    // 页面滚动/窗口变化就收起，避免面板和按钮脱节
    window.addEventListener('scroll', close, { passive: true, once: true });
    window.addEventListener('resize', close, { once: true });
  }

  function close() {
    wrap.classList.remove('open');
    panel.classList.remove('show');
    // 焦点还在面板里时设 aria-hidden 会被浏览器拦下，先移出去
    const ae = document.activeElement;
    if (ae && panel.contains(ae) && typeof ae.blur === 'function') ae.blur();
    panel.setAttribute('aria-hidden', 'true');
    btn.setAttribute('aria-expanded', 'false');
  }

  btn.addEventListener('click', function (e) {
    e.stopPropagation();
    if (sel.disabled) return;
    if (wrap.classList.contains('open')) close(); else open();
  });

  panel.addEventListener('click', function (e) {
    const item = e.target.closest('.cs-opt');
    if (!item) return;
    e.stopPropagation();
    const v = item.getAttribute('data-value');
    close();
    if (sel.value === v) { sync(); return; }
    sel.value = v;                                   // 走下面的 value 拦截，界面自动同步
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    sync();
  });

  document.addEventListener('click', function (e) {
    if (!wrap.contains(e.target) && !panel.contains(e.target)) close();
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { close(); return; }
    if (!wrap.classList.contains('open')) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = Array.prototype.slice.call(panel.querySelectorAll('.cs-opt'));
      const idx = items.indexOf(document.activeElement);
      let next = idx < 0 ? 0 : idx + (e.key === 'ArrowDown' ? 1 : -1);
      next = Math.max(0, Math.min(items.length - 1, next));
      if (items[next]) items[next].focus();
    } else if (e.key === 'Tab') {
      close();
    } else if (e.key === 'Enter' || e.key === ' ') {
      const cur = document.activeElement;
      if (cur && cur.classList && cur.classList.contains('cs-opt')) {
        e.preventDefault();
        cur.click();
      }
    }
  });

  // 脚本里直接给 select 赋 .value / .disabled 时，外观同步跟得上
  const vdesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  if (vdesc && vdesc.get) {
    Object.defineProperty(sel, 'value', {
      configurable: true,
      get: function () { return vdesc.get.call(sel); },
      set: function (v) { vdesc.set.call(sel, v); sync(); }
    });
  }
  const ddesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'disabled');
  if (ddesc && ddesc.get) {
    Object.defineProperty(sel, 'disabled', {
      configurable: true,
      get: function () { return ddesc.get.call(sel); },
      set: function (v) { ddesc.set.call(sel, v); syncState(); }
    });
  }
  sel.addEventListener('change', sync);

  // 选项被整体重建（上下班时间会随班次重新 innerHTML）时，面板跟着重建
  let pendingRebuild = 0;
  const mo = new MutationObserver(function () {
    if (pendingRebuild) return;
    // 用 setTimeout 而不是 rAF：页面不在前台时 rAF 会被暂停，面板就会停在旧选项上
    pendingRebuild = setTimeout(function () {
      pendingRebuild = 0;
      rebuild();
      if (wrap.classList.contains('open')) place();
    }, 0);
  });
  mo.observe(sel, { childList: true, subtree: true });

  rebuild();
  sync();
  return { sync: sync, rebuild: rebuild, open: open, close: close };
}

function initCustomSelects() {
  ['record-shift', 'shift-start', 'shift-end', 'shift-start2', 'shift-end2'].forEach(function (id) {
    const sel = document.getElementById(id);
    if (sel) initCustomSelect(sel);
  });
}

// ========== 悬浮信息气泡（圆角、无箭头）==========
// 用法：给元素加 data-tip="文案"；气泡挂在 body 层用 fixed 定位，不会被卡片的 overflow 裁掉
// 手机上触摸不会悬停：给元素再加 data-tip-touch="1" 就会点一下显示 2.4s
function initHoverTips() {
  if (window._hoverTipsBound) return;
  window._hoverTipsBound = true;

  const tip = document.createElement('div');
  tip.className = 'hover-tip';
  tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);

  let cur = null;
  let showTimer = 0;
  let hideTimer = 0;
  let touchTimer = 0;

  function place(el) {
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let top = r.top - th - 10;
    if (top < 8) top = r.bottom + 10;
    let left = r.left + r.width / 2;
    left = Math.max(tw / 2 + 10, Math.min(left, window.innerWidth - tw / 2 - 10));
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
  }

  function show(el) {
    const text = el.getAttribute('data-tip');
    if (!text) return;
    clearTimeout(hideTimer);
    cur = el;
    tip.textContent = text;
    place(el);
    tip.classList.add('show');
  }

  function hide() {
    clearTimeout(showTimer);
    clearTimeout(touchTimer);
    cur = null;
    tip.classList.remove('show');
  }
  window.__hideHoverTip = hide;

  document.addEventListener('mouseover', function (e) {
    const el = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (!el || el === cur) return;
    clearTimeout(showTimer);
    showTimer = setTimeout(function () { show(el); }, 90);
  });

  document.addEventListener('mouseout', function (e) {
    const el = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (!el) return;
    if (e.relatedTarget && el.contains(e.relatedTarget)) return;
    hide();
  });

  document.addEventListener('focusin', function (e) {
    const el = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (el) show(el);
  });
  document.addEventListener('focusout', hide);

  document.addEventListener('touchstart', function (e) {
    const el = e.target && e.target.closest ? e.target.closest('[data-tip][data-tip-touch]') : null;
    if (!el) { hide(); return; }
    show(el);
    clearTimeout(touchTimer);
    touchTimer = setTimeout(hide, 2400);
  }, { passive: true });

  window.addEventListener('scroll', hide, { passive: true, capture: true });
  document.addEventListener('click', hide, true);
}

// ========== 记录页「已连接 · N 条」：只切换读取库，写入规则不变 ==========
let dbReadBusy = false;
const DB_READ_OPTS = [
  { v: 'lean', label: 'LeanCloud', hint: '从 LeanCloud 读取记录' },
  { v: 'supabase', label: 'Supabase', hint: '从 Supabase 读取记录' }
];

function renderDbReadPanel() {
  const panel = document.getElementById('db-read-panel');
  if (!panel || typeof DB === 'undefined') return;
  const cur = (typeof DB.resolveRead === 'function') ? DB.resolveRead() : 'lean';
  panel.innerHTML = DB_READ_OPTS.map(function (o, i) {
    const on = o.v === cur;
    return '<button type="button" class="db-select-opt' + (on ? ' active' : '') + '" role="option"' +
      ' aria-selected="' + on + '" data-v="' + o.v + '" style="--i:' + i + '">' +
      '<span class="db-select-opt-main">' + o.label + '</span>' +
      '<span class="db-select-opt-hint">' + o.hint + '</span>' +
      '<span class="db-select-opt-check">✓</span>' +
      '</button>';
  }).join('');
}

function openDbReadPanel() {
  const wrap = document.getElementById('db-read-select');
  const chip = document.getElementById('db-read-chip');
  const panel = document.getElementById('db-read-panel');
  if (!wrap || !panel) return;
  if (window.__hideHoverTip) window.__hideHoverTip();
  renderDbReadPanel();
  wrap.classList.add('open');
  panel.classList.add('show');
  panel.setAttribute('aria-hidden', 'false');
  if (chip) chip.setAttribute('aria-expanded', 'true');
}

function closeDbReadPanel() {
  const wrap = document.getElementById('db-read-select');
  const chip = document.getElementById('db-read-chip');
  const panel = document.getElementById('db-read-panel');
  if (wrap) wrap.classList.remove('open');
  if (panel) {
    // 收起前先把焦点移出面板：面板里还留着焦点时给祖先设 aria-hidden=true，浏览器会拦下并报警告
    const ae = document.activeElement;
    if (ae && panel.contains(ae) && typeof ae.blur === 'function') ae.blur();
    panel.classList.remove('show');
    panel.setAttribute('aria-hidden', 'true');
  }
  if (chip) chip.setAttribute('aria-expanded', 'false');
}

// 切换「读哪个库」：只写 localStorage 的读取开关，不动 activeDbSource / 双写
async function applyReadSource(next) {
  if (dbReadBusy || typeof DB === 'undefined' || typeof DB.setReadSource !== 'function') return;
  const cur = (typeof DB.resolveRead === 'function') ? DB.resolveRead() : '';
  if (next !== 'lean' && next !== 'supabase') return;
  if (next === cur) { refreshDbReadChip(); return; }

  dbReadBusy = true;
  const wrap = document.getElementById('db-read-select');
  const chip = document.getElementById('db-read-chip');
  const txt = document.getElementById('db-read-chip-text');
  const label = DB.sourceLabel(next);
  if (wrap) wrap.classList.add('busy');
  if (chip) { chip.disabled = true; chip.classList.add('connecting'); }
  if (txt) txt.textContent = '正在切换…';

  const p = openTaskProgress({
    title: '正在切换读取数据库…',
    subtitle: '目标：' + label,
    hint: '只改变「读哪个库」，写入仍是双库同步',
    steps: [
      { key: 'switch', name: '切换读取库' },
      { key: 'fetch', name: '拉取记录' }
    ]
  });
  p.step('switch', 'writing', '正在切换…');
  await new Promise(function (r) { setTimeout(r, 170); });

  DB.setReadSource(next);
  p.step('switch', 'ok', '切换成功');
  p.title('正在拉取数据…');
  p.step('fetch', 'writing', '正在拉取…');

  let list = null;
  try {
    list = await loadData(0, true, false, true);
  } catch (err) {
    list = null;
  }
  const n = (list && typeof list.length === 'number') ? list.length : null;

  if (n === null) {
    p.step('fetch', 'fail', '拉取失败');
    p.fail('切换读取失败', '读取库已指向「' + label + '」，但这次没拉到记录，可点右上角刷新重试');
  } else {
    p.step('fetch', 'ok', n + ' 条记录');
    p.finish({
      ok: true,
      title: '读取库已切换',
      sub: '正在读取「' + label + '」· 共 ' + n + ' 条记录'
    });
  }
  refreshDbReadChip(n);

  // 导出页若已渲染，跟着换数据（状态标签的悬浮提示也会一起更新）
  try {
    if (window.__WAGE_EXPORT__ && typeof window.__WAGE_EXPORT__.refreshData === 'function') {
      window.__WAGE_EXPORT__.refreshData();
    }
  } catch (e) { /* 忽略 */ }

  setTimeout(function () {
    dbReadBusy = false;
    if (wrap) wrap.classList.remove('busy');
    if (chip) { chip.disabled = false; chip.classList.remove('connecting'); }
    refreshDbReadChip();
  }, n === null ? 420 : 1340);
}

// 这条栏自带 backdrop-filter，会形成独立的层叠上下文：面板的 z-index 再高也压不过后面的日历卡片。
// 所以展开任意下拉时给整条栏加 panel-open，收起时去掉（CSS 里把栏抬到 z-index 120）
function initDbBarStack() {
  const bar = document.querySelector('.db-switch-bar');
  if (!bar) return;
  const sync = function () {
    bar.classList.toggle('panel-open', !!bar.querySelector('.db-select.open'));
  };
  const mo = new MutationObserver(sync);
  Array.prototype.forEach.call(bar.querySelectorAll('.db-select'), function (el) {
    mo.observe(el, { attributes: true, attributeFilter: ['class'] });
  });
  sync();
}

function initDbReadChip() {
  const wrap = document.getElementById('db-read-select');
  const chip = document.getElementById('db-read-chip');
  const panel = document.getElementById('db-read-panel');
  if (!wrap || !chip || !panel || typeof DB === 'undefined') return;

  chip.addEventListener('click', function (e) {
    e.stopPropagation();
    if (dbReadBusy) return;
    if (wrap.classList.contains('open')) closeDbReadPanel(); else openDbReadPanel();
  });

  panel.addEventListener('click', function (e) {
    const item = e.target.closest ? e.target.closest('.db-select-opt') : null;
    if (!item) return;
    e.stopPropagation();
    closeDbReadPanel();
    applyReadSource(item.getAttribute('data-v'));
  });

  document.addEventListener('click', function (e) {
    if (!wrap.contains(e.target) && !panel.contains(e.target)) closeDbReadPanel();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeDbReadPanel();
  });
  window.addEventListener('scroll', closeDbReadPanel, { passive: true, capture: true });
  window.addEventListener('resize', closeDbReadPanel);

  refreshDbReadChip(allBillList.length);
}

// ========== 页面初始化 ==========
document.addEventListener('DOMContentLoaded', function () {
  // ========== 数据库切换（全局）：读哪个库、增删改写到哪个库都跟着这个下拉走 ==========
  (function initDbSwitcher() {
    const sel = document.getElementById('db-source-select');
    if (!sel || typeof DB === 'undefined') return;
    sel.value = DB.getSource();
    initDbSelectUI(sel);
    refreshDbSourceHint(allBillList.length);
    initHoverTips();
    initDbReadChip();
    initDbBarStack();

    // 切换数据库：带冷却（面板期间下拉置灰），并把「切换 → 拉取 → 成功」全过程显示出来
    let dbSwitchBusy = false;
    sel.addEventListener('change', async function () {
      if (dbSwitchBusy) {
        // 兜底：冷却期内又改了值，只把显示拉回正在生效的库，不再触发第二次拉取
        this.value = DB.getSource();
        return;
      }
      dbSwitchBusy = true;

      const next = DB.setSource(this.value);
      // 全局切换：清掉手动「读取库」覆盖，让读源重新跟随数据源
      // 这样就做到「选 LeanCloud 就从 LeanCloud 读/删/改，选 Supabase 就走 Supabase」
      try { if (typeof DB.setReadSource === 'function') DB.setReadSource('auto'); } catch (e) { /* 忽略 */ }
      refreshDbReadChip();
      const label = DB.sourceLabel(next);
      const wrapEl = document.getElementById('db-select');
      const btnEl = document.getElementById('db-select-btn');
      if (wrapEl) wrapEl.classList.add('busy');
      if (btnEl) btnEl.disabled = true;

      const p = openTaskProgress({
        title: '正在切换数据库…',
        subtitle: `目标：${label}`,
        hint: '切换期间下拉暂时不可选',
        steps: [
          { key: 'switch', name: '切换数据库' },
          { key: 'fetch', name: '拉取记录' }
        ]
      });
      p.step('switch', 'writing', '正在切换…');

      // 先让第一帧的「正在切换…」落在面板上，再进真实拉取，避免一闪而过
      await new Promise(function (r) { setTimeout(r, 180); });
      p.step('switch', 'ok', '切换成功');
      p.title('正在拉取数据…');
      p.step('fetch', 'writing', '正在拉取…');

      let list = null;
      try {
        list = await loadData(0, true, false, true);
      } catch (err) {
        list = null;
      }
      const n = (list && typeof list.length === 'number') ? list.length : null;

      if (n === null) {
        p.step('fetch', 'fail', '拉取失败');
        p.fail('拉取数据失败', '切换已生效，但这次没拉到记录，可点右上角刷新重试');
      } else {
        p.step('fetch', 'ok', n + ' 条记录');
        p.finish({
          ok: true,
          title: '切换完成',
          sub: '拉取「' + label + '」数据成功 · 共 ' + n + ' 条记录'
        });
      }
      refreshDbSourceHint(n);

      // 导出页/概览页若已渲染，跟着换成新库的数据（标签的悬停提示也会一起刷新）
      try {
        if (window.__WAGE_EXPORT__ && typeof window.__WAGE_EXPORT__.refreshData === 'function') {
          window.__WAGE_EXPORT__.refreshData();
        }
      } catch (e) { /* 忽略 */ }

      // 冷却结束：下拉恢复可选（此时成功面板已开始收起）
      setTimeout(function () {
        dbSwitchBusy = false;
        if (wrapEl) wrapEl.classList.remove('busy');
        if (btnEl) btnEl.disabled = false;
      }, n === null ? 400 : 1340);
    });
  })();

  // 编辑/删除事件委托
// 编辑：回填表单（从记录按钮点击里抽出来，日历点日期进编辑也复用）
function doEditRecord(editBtn) {
  closeDrawerPanel(document.getElementById('cycle-detail-overlay'));
  enableBodyScroll();

  try {
    const data = editBtn.dataset;
    const targetDateStr = data.date;
    const targetDate = new Date(targetDateStr);

    const editCycle = getCycleRange(targetDate);
    currentYear = editCycle.cycleStart.getFullYear();
    currentMonth = editCycle.cycleStart.getMonth();
    selectedDate = targetDateStr;
    renderUserCalendar();
    renderAdminCalendar();

    const shiftSelect = document.getElementById('record-shift');
    const shiftStart = document.getElementById('shift-start');
    const shiftEnd = document.getElementById('shift-end');
    const shiftStart2 = document.getElementById('shift-start2');
    const shiftEnd2 = document.getElementById('shift-end2');
    const mealStart = document.getElementById('meal-start');

    const dateInput = document.getElementById('record-date');
    if (dateInput) dateInput.value = targetDateStr;

    if (shiftSelect) {
      shiftSelect.value = data.shift;
      window.__WAGE_TPL_OFF__ = true;      // 回填已有记录，别被同班次模板覆盖
      shiftSelect.dispatchEvent(new Event('change'));
      window.__WAGE_TPL_OFF__ = false;
    }
    if (shiftStart) {
      shiftStart.value = data.shiftStart;
      shiftStart.dispatchEvent(new Event('change'));
    }
    if (shiftEnd) shiftEnd.value = data.shiftEnd;
    if (mealStart) mealStart.value = data.mealStart;
    const mealEndInput = document.getElementById('meal-end');
    if (mealEndInput) mealEndInput.value = data.mealEnd || '';

    if (data.shift === '拼班' && shiftStart2) {
      shiftStart2.value = data.shiftStart2;
      shiftStart2.dispatchEvent(new Event('change'));
      if (shiftEnd2) shiftEnd2.value = data.shiftEnd2;
    }

    const allowanceInput = document.getElementById('record-allowance');
    const moneyInput = document.getElementById('record-money');
    const remarkInput = document.getElementById('record-remark');
    const editIdInput = document.getElementById('edit-id');
    if (allowanceInput) allowanceInput.value = data.allowance;
    if (moneyInput) moneyInput.value = data.money;
    if (remarkInput) remarkInput.value = data.remark;
    if (editIdInput) editIdInput.value = data.id;

    window.calcWorkHours?.();
  } catch (err) {
    console.error('编辑回填异常：', err);
  }

  const cancelBtn = document.getElementById('cancel-edit-btn');
  if (cancelBtn) {
    cancelBtn.style.display = 'block';
    isEditMode = true;
  }
  showAlert({ theme: 'warning', title: '已进入编辑模式', description: '修改完成后点击保存即可生效' });

  setTimeout(() => {
    document.getElementById('record-money')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, 350);
}

// 删除中的并发保护：面板期间重复点删除按钮不再叠加请求
let deleteInFlight = false;

// 删除后：如果被删的正是右侧表单里正在编辑的那条，把表单退回干净的「新增」态
// （不清的话，时间/工钱会留在输入框里，看着像自动填充，其实是一条已经不存在的记录的残影）
function resetFormIfEditing(deletedId) {
  const editIdEl = document.getElementById('edit-id');
  const editingId = editIdEl ? String(editIdEl.value || '').trim() : '';
  const delId = String(deletedId || '').trim();
  if (!editingId || !delId || editingId !== delId) return;
  const dateInput = document.getElementById('record-date');
  const keepDate = dateInput ? String(dateInput.value || '').trim() : '';
  clearForm();
  const cancelBtn = document.getElementById('cancel-edit-btn');
  if (cancelBtn) cancelBtn.style.display = 'none';
  isEditMode = false;
  // 别把日期跳走：留在用户眼前正在看的那天，只是把内容清空、退回新增态
  if (dateInput) dateInput.value = keepDate || selectedDate || formatDate(new Date());
}
// 调试/自检钩子：外部可确认「删掉正在编辑的那条」是否把表单退回干净态
window.__WAGE_RESET_FORM_IF_EDITING__ = resetFormIfEditing;

async function doDeleteRecord(delBtn) {
  if (deleteInFlight) return;
  deleteInFlight = true;

  const p = openTaskProgress({
    title: '正在删除记录…',
    subtitle: '删除后无法恢复，请稍候',
    hint: '删除过程中请不要关闭页面',
    steps: [{ key: 'cloud', name: '删除云端记录' }]
  });
  p.step('cloud', 'writing', '正在删除…');

  let dual = null;
  try {
    // 双库删除：按顶部「数据库」下拉决定删旧库、删新库还是两边都删
    dual = await DB.removeRecord(delBtn.dataset.id, DB.getSource(), delBtn.dataset.date || '',
      delBtn.dataset.scheme || activeSchemeId());
  } catch (err) {
    p.step('cloud', 'fail', '删除失败');
    p.fail('删除失败', '双写模块出错：' + ((err && err.message) || '未知错误'));
    deleteInFlight = false;
    return;
  }

  if (dual && dual.ok) {
    p.step('cloud', 'ok', '删除成功！');
    p.finish({ ok: true, title: '删除完成', sub: dual.description || '记录已从云端删除' });
    // 删掉的如果正好是右侧表单里正在编辑的那一条，表单必须一起清掉：
    // 否则时间/工钱还留在表单里，再点同一天就会像「进来就自动填充」一样，其实那是死数据
    resetFormIfEditing(delBtn.dataset.id);
    loadData();
    closeDrawerPanel(document.getElementById('cycle-detail-overlay'));
    enableBodyScroll();
  } else {
    p.step('cloud', 'fail', '删除失败');
    p.finish({ ok: false, title: (dual && dual.title) || '删除失败', sub: (dual && dual.description) || '请稍后重试' });
    // 没删成功就保留列表，避免看起来删掉了其实还在
    loadData();
  }
  deleteInFlight = false;
}

const recordList = document.getElementById('cycle-detail-record-list');
if (recordList) {
  recordList.addEventListener('click', function (e) {
    const editBtn = e.target.closest('.btn-edit');
    if (editBtn) {
      e.stopPropagation();
      e.preventDefault();
      editBtn.blur();
      popconfirm({
        anchor: editBtn,
        theme: 'warning',
        title: '确认编辑这条记录？',
        description: '编辑后将覆盖原数据，保存前可随时取消',
        confirmText: '编辑',
        onConfirm: () => doEditRecord(editBtn)
      });
      return;
    }

    const delBtn = e.target.closest('.btn-del');
    if (delBtn) {
      e.stopPropagation();
      e.preventDefault();
      delBtn.blur();
      popconfirm({
        anchor: delBtn,
        theme: 'danger',
        title: '确认删除这条记录？',
        description: '删除后无法恢复，请谨慎操作',
        confirmText: '删除',
        onConfirm: () => doDeleteRecord(delBtn)
      });
    }
  });
}
  // 登录相关
  const adminEntrance = document.getElementById('admin-entrance');
  const loginOverlay = document.getElementById('login-overlay');
  const adminPwdInput = document.getElementById('admin-pwd-input');
  const loginCancel = document.getElementById('login-cancel');
  const loginConfirm = document.getElementById('login-confirm');
  const userView = document.getElementById('user-view');
  const adminView = document.getElementById('admin-view');
  const backUserBtn = document.getElementById('back-user');
  const saveBtn = document.getElementById('save-btn');

  // 进入管理台：登录成功和「30 天内免密」都走这一条路径
  function enterAdminView() {
    if (typeof WageConfig !== 'undefined') WageConfig.markAdminLogin();
    localStorage.setItem('isAdminLoggedIn', 'true');
    loginOverlay?.classList.remove('show');
    enableBodyScroll();
    document.body.classList.add('admin-active');
    userView?.classList.add('hidden');
    adminView?.classList.remove('hidden');
    adminEntrance?.classList.add('hidden');

    // 进入管理页先重置编辑态
    const cancelBtn = document.getElementById('cancel-edit-btn');
    if (cancelBtn) cancelBtn.style.display = 'none';
    isEditMode = false;

    // 清空并预填「今天」：班次/时间来自上次保存的模板，正常情况直接点保存即可
    clearForm();
    const dateInput = document.getElementById('record-date');
    if (dateInput && !dateInput.value) dateInput.value = formatDate(new Date());

    setTimeout(() => loadData(), 300);
  }

  adminEntrance?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();

    // 30 天内进过管理台 → 免密直接进（单人工具，密码只用来防误触）
    if (typeof WageConfig !== 'undefined' && WageConfig.adminTokenValid()) {
      enterAdminView();
      showAlert({ theme: 'info', title: '已免密进入', description: '30 天内有效，可在「设置」页清除登录状态' });
      return;
    }

    loginOverlay?.classList.add('show');
    if (adminPwdInput) {
      adminPwdInput.value = '';
      /* 输入框晚 280ms 再聚焦：立刻聚焦会弹出键盘，键盘上滑正好撞上弹窗的入场动画 */
      setTimeout(function () { adminPwdInput.focus({ preventScroll: true }); }, 280);
    }
    /* 不锁 body：弹窗自己是全屏遮罩，锁了反而触发整页重排 */
  });

  loginCancel?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();
    loginOverlay?.classList.remove('show');
    enableBodyScroll();
  });

  function doLogin() {
    const pwd = adminPwdInput?.value.trim();
    if (pwd === 'admin123') {
      enterAdminView();
      showAlert({ theme:'success', title:'欢迎回来，管理员' });
    } else {
      showAlert({ theme:'error', title:'密码错误', description:'请输入正确的管理员密码' });
    }
  }

  loginConfirm?.addEventListener('click', doLogin);
  adminPwdInput?.addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });

backUserBtn?.addEventListener('click', function (e) {
  e.stopPropagation();
  e.preventDefault();
  this.blur();
  localStorage.removeItem('isAdminLoggedIn');
  document.body.classList.remove('admin-active');
  adminView?.classList.add('hidden');
  userView?.classList.remove('hidden');
  adminEntrance?.classList.remove('hidden');
  clearForm();
  renderTotalAndStat();
  renderUserCalendar();
  initTopMiniCards();
  showAlert({ theme:'info', title:'已返回用户页面' });

  // ✅ 新增：离开管理员页面时，强制重置取消按钮状态（可选，双重保险）
  const cancelBtn = document.getElementById('cancel-edit-btn');
  if (cancelBtn) {
    cancelBtn.style.display = 'none';
  }
});

  saveBtn?.addEventListener('click', async function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();

    const date = document.getElementById('record-date')?.value.trim();
    const shift = document.getElementById('record-shift')?.value;
    if (!date || !shift) {
      showAlert({ theme:'warning', title:'请选择日期和班次' });
      return;
    }

const data = {
  date, shift,
  // 记到当前「应用」的方案里；以后换方案不会改这条记录的归属，也不会改它的工钱
  schemeId: activeSchemeId(),
  shiftStart: document.getElementById('shift-start')?.value,
  shiftEnd: document.getElementById('shift-end')?.value,
  shiftStart2: document.getElementById('shift-start2')?.value,
  shiftEnd2: document.getElementById('shift-end2')?.value,
  mealStart: document.getElementById('meal-start')?.value,
  mealEnd: document.getElementById('meal-end')?.value,
  money: Math.round(safeNum(
    document.getElementById('record-money')?.dataset.raw ||
    document.getElementById('record-money')?.value || 0
  ) * 1e6) / 1e6,
  allowance: safeNum(document.getElementById('record-allowance')?.value),
  title: document.getElementById('record-remark')?.value.trim()
};

const editId = document.getElementById('edit-id')?.value.trim();

    // 写入前先弹出进度窗：真实写入顺序是「先旧库、再新库」，每一步都会立即回填状态
    const srcKey = (typeof DB.getSource === 'function') ? DB.getSource() : 'both';
    const srcDef = (DB.SOURCES && DB.SOURCES[srcKey]) || { targets: ['lean'] };
    const progress = openSaveProgress({
      lean: srcDef.targets.indexOf('lean') !== -1,
      supabase: srcDef.targets.indexOf('supabase') !== -1,
      mode: editId ? 'edit' : 'create'
    });

    // 写入期间锁住按钮：连点两次会真的写出两条，必须挡住
    saveBtn.disabled = true;

    try {
      // 双库写入：按顶部「数据库」下拉决定写旧库、写新库还是两边都写
      const dual = await DB.saveRecord({ editId, data, source: srcKey, onStep: progress.onStep });
      progress.finish(dual);
      // 以旧库为准：旧库没写进去就保留表单让用户重试，不刷新列表
      if (dual.ok) {
        // 记住这条记录属于哪个方案（数据库没 schemeId 列时靠它兜底）
        if (dual.id) rememberScheme(dual.id, data.schemeId);
        // 记住本次这个班次的时间/饭点/备注，下次选到同一班次自动预填
        // （同一班次只留一份，内容变了才覆盖；只影响表单默认值，不影响计薪）
        if (typeof WageConfig !== 'undefined' && WageConfig.setShiftTemplate) {
          const tplChanged = WageConfig.setShiftTemplate(data.shift, {
            start: data.shiftStart || '',
            end: data.shiftEnd || '',
            mealStart: data.mealStart || '',
            mealEnd: data.mealEnd || '',
            remark: data.title || ''
          });
          // 模板也跟着卡片一起存云端（只在本机变了才推）
          if (tplChanged && window.WageSchemeSync && WageSchemeSync.pushSoon) {
            try { WageSchemeSync.pushSoon(); } catch (e) { /* 离线也不影响记账 */ }
          }
        }
        clearForm();
        const cancelBtn = document.getElementById('cancel-edit-btn');
        if (cancelBtn) cancelBtn.style.display = 'none';
        isEditMode = false;
        loadData(0, true, false, true);
      }
    } catch (err) {
      progress.fail(err);
    } finally {
      saveBtn.disabled = false;
    }
  });
// 取消编辑按钮
const cancelEditBtn = document.getElementById('cancel-edit-btn');
cancelEditBtn?.addEventListener('click', function (e) {
  e.stopPropagation();
  e.preventDefault();
  this.blur();

  clearForm();
  this.style.display = 'none';
  showAlert({ theme:'info', title:'已取消编辑', description:'表单已清空，未做任何修改' });
  // 新增
isEditMode = false;

  // 重置为今日
  const today = new Date();
  const todayStr = formatDate(today);
  const dateInput = document.getElementById('record-date');
  if (dateInput) {
    dateInput.value = todayStr;
  }

  // 切换到当前年月 + 选中今日
  const resetCycle = getCycleRange(today);
  currentYear = resetCycle.cycleStart.getFullYear();
  currentMonth = resetCycle.cycleStart.getMonth();
  selectedDate = todayStr;

  // 重绘日历
  renderUserCalendar();
  renderAdminCalendar();
});

  // 详情弹窗
  const detailOverlay = document.getElementById('detail-overlay');
  const detailBody = document.getElementById('detail-body');

  /* 抽屉开合：先让遮罩可见并强制渲染一帧，再用 .ready 触发滑入。
     iOS Safari 不会为「刚变可见的元素」补算初始 transform，同帧改 visibility + transform 会直接跳到终点（看起来就是卡一下突然弹出）。 */
  function openDetailDrawer() {
    if (detailBody) detailBody.scrollTop = 0;
    openDrawerPanel(detailOverlay);
    requestAnimationFrame(refreshBackTops);
    /* 详情抽屉本身是全屏 fixed 遮罩，足够挡住背景滚动；不锁 body，避免 iOS 整页重排 */

  }

  /* 原「查看详细信息」按钮已删除，改为点整张悬赏金卡片展开详情 */
  const totalWageBox = document.getElementById('total-wage-box');
  /* 手指抬起就开抽屉，不等 click：iOS 的 click 要等触摸判定结束才派发，
     那几十到上百毫秒的空白正是「点了没反应、然后突然弹出」的来源 */
  let openedByPointerAt = 0;
  totalWageBox?.addEventListener('click', function (e) {
    // 卡片里的刷新按钮、加载遮罩不触发详情
    if (e.target.closest && (e.target.closest('#refresh-data-btn') || e.target.closest('.loading-overlay'))) return;
    totalWageBox.classList.remove('is-pressed');
    if (Date.now() - openedByPointerAt < 500) return;   // 已经由 pointerup 打开过，别再开一次把动画从头重启
    openDetailDrawer();
  });

  /* iOS Safari / 主屏 Web App 不响应 :active，用指针与触摸事件手动驱动按压缩放 */
  let pressTimer = null;
  let cardPressStart = null;
  const pressOn = function (e) {
    clearTimeout(pressTimer);
    totalWageBox.classList.add('is-pressed');
    if (window.setCardPressState) window.setCardPressState(totalWageBox, true);
    const pt = (e.touches && e.touches[0]) || e;
    cardPressStart = {
      x: pt && pt.clientX,
      y: pt && pt.clientY,
      t: Date.now(),
      skip: !!(e.target.closest && (e.target.closest('#refresh-data-btn') || e.target.closest('.loading-overlay')))
    };
  };
  const pressOff = function (delay) {
    clearTimeout(pressTimer);
    pressTimer = setTimeout(function () {
      totalWageBox.classList.remove('is-pressed');
      if (window.setCardPressState) window.setCardPressState(totalWageBox, false);
    }, delay || 0);
  };
  const pressRelease = function (e, openDrawer) {
    pressOff(140);
    const start = cardPressStart;
    cardPressStart = null;
    if (!openDrawer || !start || start.skip) return;
    const pt = (e.changedTouches && e.changedTouches[0]) || e;
    const moved = (typeof pt.clientX === 'number')
      ? Math.sqrt(Math.pow(pt.clientX - start.x, 2) + Math.pow(pt.clientY - start.y, 2))
      : 0;
    if (moved > 12 || Date.now() - start.t > 800) return;   // 滑动/长按不算点击
    openedByPointerAt = Date.now();
    openDetailDrawer();
  };
  ['pointerdown', 'touchstart'].forEach(function (t) {
    totalWageBox.addEventListener(t, pressOn, { passive: true });
  });
  ['pointerup', 'touchend'].forEach(function (t) {
    totalWageBox.addEventListener(t, function (e) { pressRelease(e, true); }, { passive: true });
  });
  ['pointercancel', 'touchcancel'].forEach(function (t) {
    totalWageBox.addEventListener(t, function (e) { pressRelease(e, false); }, { passive: true });
  });
  totalWageBox?.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openDetailDrawer();
    }
  });
  document.getElementById('detail-close')?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();
    closeDrawerPanel(detailOverlay);
  });
  document.getElementById('detail-x')?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    closeDrawerPanel(detailOverlay);
  });

  const cycleDetailOverlay = document.getElementById('cycle-detail-overlay');
  document.getElementById('cycle-detail-close')?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();
    closeDrawerPanel(cycleDetailOverlay);
    enableBodyScroll();
  });
  document.getElementById('cycle-detail-x')?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    closeDrawerPanel(cycleDetailOverlay);
    enableBodyScroll();
  });

  // 面包屑：点“本期详情”退回上一层抽屉（body 滚动锁保持不变）
  document.getElementById('cycle-crumb-back')?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    closeDrawerPanel(cycleDetailOverlay);
    openDrawerPanel(detailOverlay);
    requestAnimationFrame(refreshBackTops);
  });

  // 分页：只换页，不动抽屉
  document.getElementById('cycle-detail-pager')?.addEventListener('click', function (e) {
    const btn = e.target.closest('.pg-btn');
    if (!btn || btn.disabled) return;
    e.stopPropagation();

    const pages = Math.max(1, Math.ceil(cycleDetailState.records.length / PAGE_SIZE));
    const page = parseInt(btn.dataset.page, 10);
    if (!isFinite(page) || page < 1 || page > pages || page === cycleDetailState.page) return;

    cycleDetailState.page = page;
    renderCycleDetailPage();

    const body = document.getElementById('cycle-detail-body');
    if (body) body.scrollTop = 0;
    refreshBackTops();
  });

  // 两个抽屉里的“回到顶部”（滚动超过 100px 才浮现）
  setupBackTop('detail-backtop', 'detail-body');
  setupBackTop('cycle-detail-backtop', 'cycle-detail-body');

  // 进度卡片：默认只显示居中标题，点击展开环形进度，再点收起
  document.querySelectorAll('.progress-window').forEach(win => {
    win.addEventListener('click', function (e) {
      win.classList.toggle('expanded');
    });
  });

  // ========== 显示模式切换：浅色 / 深色 / 跟随系统 ==========
  (function initThemeSwitcher() {
    const switcher = document.getElementById('theme-switcher');
    const toggleBtn = document.getElementById('theme-toggle');
    const menu = document.getElementById('theme-menu');
    if (!switcher || !toggleBtn || !menu) return;

    const STORAGE_KEY = 'theme-mode-v2'; // 换键：默认浅色后旧版记忆失效，首次统一浅色
    const modes = ['light', 'dark', 'auto'];
    const mql = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    let mode = 'light'; // 没选过时默认浅色，只有用户主动选“跟随系统”才跟系统走
    let menuOpen = false;

    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (modes.indexOf(saved) !== -1) mode = saved;
    } catch (e) {}

    // auto 时按系统偏好决定实际深浅，其余直接用选项值
    function resolveMode(m) {
      if (m === 'light' || m === 'dark') return m;
      return (mql && mql.matches) ? 'dark' : 'light';
    }

    function applyTheme(m, persist) {
      const effective = resolveMode(m);
      document.documentElement.setAttribute('data-theme', effective);
      document.documentElement.style.colorScheme = effective;
      const meta = document.getElementById('theme-color-meta');
      if (meta) meta.setAttribute('content', effective === 'dark' ? '#0f1219' : '#fff8fc');

      modes.forEach(function (k) {
        const icon = document.getElementById('theme-icon-' + k);
        if (icon) icon.style.display = (k === m) ? '' : 'none';
        const opt = menu.querySelector('.theme-option[data-mode="' + k + '"]');
        if (opt) {
          const active = (k === m);
          opt.classList.toggle('active', active);
          opt.setAttribute('aria-checked', active ? 'true' : 'false');
        }
      });

      toggleBtn.setAttribute('aria-label', m === 'light' ? '浅色模式' : (m === 'dark' ? '深色模式' : '跟随系统'));

      mode = m;
      if (persist) {
        try { localStorage.setItem(STORAGE_KEY, m); } catch (e) {}
      }
    }

    function openMenu() {
      menuOpen = true;
      menu.classList.remove('hidden');
      toggleBtn.setAttribute('aria-expanded', 'true');
    }

    function closeMenu() {
      if (!menuOpen) return;
      menuOpen = false;
      menu.classList.add('hidden');
      toggleBtn.setAttribute('aria-expanded', 'false');
    }

    // 首次进入时按保存的模式（或系统）落一次，修正预加载脚本可能没覆盖到的情况
    applyTheme(mode, false);

    toggleBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (menuOpen) closeMenu(); else openMenu();
    });

    menu.addEventListener('click', function (e) {
      const opt = e.target.closest ? e.target.closest('.theme-option') : null;
      if (!opt) return;
      e.stopPropagation();
      applyTheme(opt.dataset.mode, true);
      closeMenu();
    });

    // 点菜单以外的任意区域关闭菜单
    document.addEventListener('pointerdown', function (e) {
      if (!menuOpen) return;
      if (e.target.closest && e.target.closest('#theme-switcher')) return;
      closeMenu();
    }, true);

    // 选“跟随系统”时，系统深浅色变化要实时跟上
    if (mql) {
      const onSystemThemeChange = function () {
        if (mode === 'auto') applyTheme('auto', false);
      };
      if (mql.addEventListener) mql.addEventListener('change', onSystemThemeChange);
      else if (mql.addListener) mql.addListener(onSystemThemeChange);
    }
  })();

  const cycleTotalOverlay = document.getElementById('cycle-total-overlay');
  document.getElementById('cycle-total-close')?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();
    cycleTotalOverlay?.classList.remove('show');
    enableBodyScroll();
  });

  // 遮罩点击关闭 + 移动端滚动修复
  document.querySelectorAll('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', function(e) {
      if (e.target === this) {
        if (this.classList.contains('drawer-overlay')) {
          // iOS 抬手后补发的那次 click 落在刚刚出现的遮罩上，会把抽屉立刻关掉（表现为点了没反应）
          if (Date.now() - lastDrawerOpenAt < 450) return;
          closeDrawerPanel(this);
        } else {
          this.classList.remove('show');
        }
        enableBodyScroll();
      }
    });
    overlay.addEventListener('touchmove', function(e) {
      if (e.target === this) e.preventDefault();
    }, { passive: false });
  });

  // 刷新按钮
  document.getElementById('refresh-data-btn')?.addEventListener('click', async function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();

    // 全流程锁：刷新中（含动画）禁止重复点击
    if (isRefreshing || isLoading) return;
    isRefreshing = true;

    const wageBox = document.querySelector('.total-wage-box');
    const refreshBtn = this;
    const wageNumEl = document.getElementById('total-wage-num');

    try {
      // 1. 进入加载状态：工资卡片显示加载遮罩
      wageBox?.classList.add('loading');
      refreshBtn.classList.add('spinning');

      // 2. 等待两个进度条全部归0完成
      await Promise.all([
        animateProgress(0, PROGRESS_RESET_DURATION),
        animateMiniProgress(0, PROGRESS_RESET_DURATION)
      ]);

      // 3. 加载最新数据
      const data = await loadData(0, false, false, false);
      if (!data) {
        showAlert({ theme:'error', title:'数据加载失败', description:'请检查网络后点击刷新按钮重试' });
        return;
      }

      // 4. 渲染日历、列表、详情统计（不更新主卡片工资数字）
      renderData(data);
      renderUserCalendar();
      renderAdminCalendar();
      renderTotalAndStat(false);

      // 5. 计算目标进度和最终工资（和主页面统计逻辑完全统一）
      // 5. 计算目标进度和最终工资（和表格明细逻辑完全一致）
      const { cycleStart, cycleEnd } = getCycleRange();
      const startStr = formatDate(cycleStart);
      const endStr = formatDate(cycleEnd);
      let totalWage = 0;

      allBillList.forEach(item => {
        const d = item.get('date') || '';
        if (d < startStr || d > endStr) return;
        if (item.get('shift') === '休息') return;
        totalWage += safeNum(item.get('money')) + safeNum(item.get('allowance'));
      });

      const targetProgress = calcWagePercent(round2(totalWage));
      const targetMiniProgress = calculateCycleProgress();

      // 6. 进度条从0增长到目标值，同时数字滚动（并行，时长同步）
      animateWageNumber(round2(totalWage), PROGRESS_DURATION);
      await Promise.all([
        animateProgress(targetProgress),
        animateMiniProgress(targetMiniProgress)
      ]);

      // 7. 同步周期文本 + 弹出成功提示
      const { cycleStart: curStart, cycleEnd: curEnd } = getCycleRange();
const cycleEl = document.getElementById('current-cycle');
if (cycleEl) cycleEl.innerText = `${formatDate(curStart)}~${formatDate(curEnd)}`;
showAlert({ theme:'success', title:'刷新成功', description:'已同步最新数据' });

    } catch (err) {
      showAlert({ theme:'error', title:'刷新失败', description: (err && err.message) || '网络异常，请稍后重试' });
      console.error('刷新异常：', err);
    } finally {
      // 统一清理所有状态，确保锁一定释放
      wageBox?.classList.remove('loading');
      refreshBtn.classList.remove('spinning');
      isRefreshing = false;
    }
  });

  // 初始化登录状态
const isAdmin = localStorage.getItem('isAdminLoggedIn') === 'true';
const today = new Date();
const todayStr = formatDate(today);
// 强制对齐【计薪周期】，无数据也会显示新周期日历
const currentCycle = getCycleRange(today);
selectedDate = todayStr;
// 用周期起始日期的年月作为日历基准，而非单纯今天的年月
currentYear = currentCycle.cycleStart.getFullYear();
currentMonth = currentCycle.cycleStart.getMonth();

// 先把正确的计薪周期写进卡片，避免数据加载失败时还显示 HTML 里写死的旧周期
const initialCycleEl = document.getElementById('current-cycle');
if (initialCycleEl) {
  initialCycleEl.innerText = `${formatDate(currentCycle.cycleStart)}~${formatDate(currentCycle.cycleEnd)}`;
}

// 水面波动循环（手机跟陀螺仪、电脑跟鼠标）
initWaterLayers();

if (isAdmin) {
  document.body.classList.add('admin-active');
  userView?.classList.add('hidden');
  adminView?.classList.remove('hidden');
  adminEntrance?.classList.add('hidden');
  const dateInput = document.getElementById('record-date');
  if (dateInput) dateInput.value = todayStr;

  // 新增：管理员登录强制刷新为当前计薪周期
  const loginCycle = getCycleRange(new Date());
  currentYear = loginCycle.cycleStart.getFullYear();
  currentMonth = loginCycle.cycleStart.getMonth();

  renderUserCalendar();
  renderAdminCalendar();
  loadData(0, true, false, true);
  showAlert({ theme:'success', title:'欢迎回来，管理员' });
} else {
  document.body.classList.remove('admin-active');
  userView?.classList.remove('hidden');
  adminView?.classList.add('hidden');
  adminEntrance?.classList.remove('hidden');
  loadData(0, true, false, true).then(() => {
    renderUserCalendar();
    // 主动更新用户页悬赏金卡片的周期文本（不依赖日历渲染）
    const { cycleStart, cycleEnd } = getCycleRange();
    const cycleText = `${formatDate(cycleStart)}~${formatDate(cycleEnd)}`;
    const currentCycleEl = document.getElementById('current-cycle');
    if (currentCycleEl) currentCycleEl.innerText = cycleText;
    initTopMiniCards();
  });
}
// ========== 日历 上一月 / 下一月 切换按钮 ==========
// 修正为 HTML 实际 ID
const prevMonthBtn = document.getElementById('admin-prev-month-btn');
const nextMonthBtn = document.getElementById('admin-next-month-btn');

function changeMonth(offset) {
  currentMonth += offset;
  // 跨年处理
  while (currentMonth < 0) {
    currentMonth += 12;
    currentYear -= 1;
  }
  while (currentMonth > 11) {
    currentMonth -= 12;
    currentYear += 1;
  }
  // 切换月份后，自动对齐对应周期
  const tempDate = new Date(currentYear, currentMonth, 26);
  const targetCycle = getCycleRange(tempDate);
  currentYear = targetCycle.cycleStart.getFullYear();
  currentMonth = targetCycle.cycleStart.getMonth();

  renderUserCalendar();
  renderAdminCalendar();
  renderTotalAndStat();
  initTopMiniCards();
}

(function () {
  initTopMiniCards();

  prevMonthBtn?.addEventListener('click', function (e) {
    e.preventDefault();
    this.blur();
    changeMonth(-1);
  });

  nextMonthBtn?.addEventListener('click', function (e) {
    e.preventDefault();
    this.blur();
    changeMonth(1);
  });

  initTimeSelect();
  initCustomSelects();   // 班次 / 上下班时间下拉换成圆角自定义样式（原生 select 仍作为数据源）

  // 进页面不自动填模板：班次、上下班时间、饭点、备注都留空，
  // 等用户自己点选班次时才按模板自动填充（见 record-shift 的 change 监听）

  const cancelBtn = document.getElementById('cancel-edit-btn');
  if (cancelBtn) {
    cancelBtn.style.display = 'none';
  }
})();
});


/* ============================================================
   以下为管理页「数据导出」模块（原 export-tool.js）
   已合并进本文件：同一作用域内运行，仍然只依赖全局 DB，行为不变。
   ============================================================ */

/* ============================================================
   管理页「数据导出」模块
   - 底部胶囊导航：记录管理 / 数据导出
   - 导出视图：筛选、统计、明细预览、下载 Excel / CSV
   - 只在管理员页面内运行，普通用户页不受影响
   ============================================================ */
(function () {
  'use strict';

  var root = document.getElementById('admin-export-view');
  var nav = document.getElementById('admin-bottom-nav');
  var recordView = document.getElementById('admin-record-view');
  var overviewView = document.getElementById('admin-overview-view');
  var adminView = document.getElementById('admin-view');
  if (!root || !nav || !recordView || !overviewView || !adminView) return;

  /* ============================================================
     一、配置与常量
     ============================================================ */
  var CFG = {
    appId: typeof LC_APP_ID !== 'undefined' ? LC_APP_ID : 'PkkbpTxYiRWgHbA8h0noWSwh-gzGzoHsz',
    appKey: typeof LC_APP_KEY !== 'undefined' ? LC_APP_KEY : 'suQbFb5BnNKjjSIEPlxfr7BW',
    serverURL: typeof LC_SERVER !== 'undefined' ? LC_SERVER : 'https://pkkbptxy.lc-cn-n1-shared.com'
  };

  var PAGE_SIZE = 20;
  var WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  var SHIFT_ORDER = ['早班', '中班', '晚班', '拼班', '休息'];
  var QUICK = [
    ['all', '全部'],
    ['cycle', '本计薪周期'],
    ['prev', '上个周期'],
    ['30', '近 30 天'],
    ['year', '本年']
  ];

  var DETAIL_HEADER = ['日期', '星期', '班次', '上班', '下班', '第二段上班', '第二段下班',
    '饭点开始', '饭点结束', '有效工时', '基本工资', '加班补贴', '合计', '备注'];

  var state = {
    all: [],
    filtered: [],
    page: 1,
    sortDir: 'desc',
    quick: 'cycle',
    shifts: [],
    keyword: '',
    loading: false,
    error: null,
    loaded: false
  };

  /* ============================================================
     二、通用工具
     ============================================================ */
  function $(id) { return document.getElementById(id); }

  function safeNum(v) {
    var n = Number(v);
    return isNaN(n) ? 0 : n;
  }

  /* 计薪口径与主脚本共用一套：设置页改参数后，导出/概览也会同步 */
  var BASE_SALARY = (typeof WageConfig !== 'undefined') ? WageConfig.currentMonthlySalary() : 2900;
  var TRIAL_SALARY = 2700;
  var TRIAL_END_DATE = '2026-05-31';
  var MONTH_HOURS = (typeof WageConfig !== 'undefined') ? Number(WageConfig.get().standardHours) || 208 : 208;

  function hourlyRate(dateStr) {
    if (typeof WageCore !== 'undefined') return WageCore.hourlyOf(dateStr);
    var base = (String(dateStr || '').slice(0, 10) <= TRIAL_END_DATE) ? TRIAL_SALARY : BASE_SALARY;
    return base / MONTH_HOURS;
  }

  function round3(n) { return Math.round((safeNum(n) + Number.EPSILON) * 1000) / 1000; }


  function round2(n) {
    return Math.round((safeNum(n) + Number.EPSILON) * 100) / 100;
  }

  function escapeHtml(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function formatDate(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function weekdayOf(dateStr) {
    if (!dateStr) return '';
    var p = String(dateStr).split('-');
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    if (isNaN(d.getTime())) return '';
    return WEEK[d.getDay()];
  }

    function hourOf(t) {
    if (!t) return null;
    var h = parseInt(String(t).split(':')[0], 10);
    return isNaN(h) ? null : h;
  }

  function minOf(t) {
    if (!t) return null;
    var p = String(t).split(':');
    var h = Number(p[0]);
    var m = Number(p[1] || 0);
    if (isNaN(h)) return null;
    return h * 60 + (isNaN(m) ? 0 : m);
  }

  function fmtHours(n) {
    var v = safeNum(n);
    if (Math.abs(v - Math.round(v)) < 1e-9) return String(Math.round(v));
    return String(Math.round(v * 100) / 100);
  }

  function notify(theme, title, description) {
    if (typeof showAlert === 'function') {
      showAlert({ theme: theme, title: title, description: description || '' });
    }
  }

  /* 工时算法：与主页面共用 WageCore（拼班两段 / 饭点重叠 / 跨零点口径完全一致） */
  function calcHours(r) {
    if (typeof WageCore !== 'undefined') return WageCore.calcHours(r);
    if (!r || r.shift === '休息') return 0;
    var segs = [];
    var push = function (s, e) {
      var a = minOf(s);
      var b = minOf(e);
      if (a !== null && b !== null && b > a) segs.push([a, b]);
    };
    push(r.shiftStart, r.shiftEnd);
    if (r.shift === '拼班') push(r.shiftStart2, r.shiftEnd2);
    var worked = 0;
    segs.forEach(function (s) { worked += s[1] - s[0]; });
    var meal = 0;
    var ms = minOf(r.mealStart);
    if (ms !== null) {
      var meRaw = minOf(r.mealEnd);
      var me = meRaw === null ? ms + 60 : meRaw;
      if (me > ms) {
        segs.forEach(function (s) { meal += Math.max(0, Math.min(s[1], me) - Math.max(s[0], ms)); });
      }
    }
    return Math.max(0, (worked - meal) / 60);
  }


  function cycleRange(now) {
    var start, end;
    if (now.getDate() >= 26) {
      start = new Date(now.getFullYear(), now.getMonth(), 26);
      end = new Date(now.getFullYear(), now.getMonth() + 1, 25);
    } else {
      start = new Date(now.getFullYear(), now.getMonth() - 1, 26);
      end = new Date(now.getFullYear(), now.getMonth(), 25);
    }
    return { start: start, end: end };
  }

  function rangeText(from, to) {
    if (from && to) return from + ' 至 ' + to;
    if (from) return from + ' 起';
    if (to) return '截至 ' + to;
    return '全部时间';
  }

  /* ============================================================
     三、视图骨架
     ============================================================ */
  function buildUI() {
    var quickChips = QUICK.map(function (q) {
      return '<button class="exp-chip' + (q[0] === state.quick ? ' active' : '') +
        '" type="button" data-quick="' + q[0] + '">' + q[1] + '</button>';
    }).join('');

    var shiftChips = '<button class="exp-chip active" type="button" data-shift="__all">全部</button>' +
      SHIFT_ORDER.map(function (s) {
        return '<button class="exp-chip" type="button" data-shift="' + s + '">' + s + '</button>';
      }).join('');

    root.innerHTML =
      '<div class="exp-head">' +
        '<div>' +
          '<h2 class="exp-title">数据导出</h2>' +
          '<p class="exp-sub" id="exp-sub">读取 LeanCloud 记录库，筛选后导出为 Excel / CSV 表格</p>' +
        '</div>' +
        '<div class="exp-head-side">' +
          '<span class="exp-status" id="exp-status" data-tip="当前读取：LeanCloud" data-tip-touch="1"><span class="exp-dot"></span><span id="exp-status-text">未连接</span></span>' +
          '<button class="exp-btn ghost" id="exp-refresh" type="button">刷新</button>' +
        '</div>' +
      '</div>' +

      '<section class="exp-card">' +
        '<div class="exp-card-head"><span class="exp-card-title">筛选范围</span>' +
          '<button class="exp-link muted" type="button" id="exp-reset">重置</button></div>' +
        '<div class="exp-field"><span class="exp-label">快捷范围</span>' +
          '<div class="exp-chips" id="exp-quick">' + quickChips + '</div></div>' +
        '<div class="exp-field"><span class="exp-label">起止日期</span>' +
          '<div class="exp-dates">' +
            '<input type="date" class="exp-input" id="exp-from" aria-label="开始日期">' +
            '<span class="exp-sep">至</span>' +
            '<input type="date" class="exp-input" id="exp-to" aria-label="结束日期">' +
          '</div></div>' +
        '<div class="exp-field"><span class="exp-label">班次</span>' +
          '<div class="exp-chips" id="exp-shifts">' + shiftChips + '</div></div>' +
        '<div class="exp-field"><span class="exp-label">备注关键词</span>' +
          '<input type="search" class="exp-input" id="exp-kw" placeholder="如：当当、京东、抖音"></div>' +
      '</section>' +

      '<section class="exp-card">' +
        '<div class="exp-card-head"><span class="exp-card-title">本次结果</span>' +
          '<span class="exp-card-meta" id="exp-range">全部时间</span></div>' +
        '<div class="exp-stats">' +
          '<div class="exp-stat"><span class="exp-stat-label">记录条数</span>' +
            '<span class="exp-stat-value" id="exp-records">0</span><span class="exp-stat-unit">条</span></div>' +
          '<div class="exp-stat"><span class="exp-stat-label">出勤天数</span>' +
            '<span class="exp-stat-value" id="exp-days">0</span><span class="exp-stat-unit">天</span></div>' +
          '<div class="exp-stat"><span class="exp-stat-label">有效工时</span>' +
            '<span class="exp-stat-value" id="exp-hours">0</span><span class="exp-stat-unit">小时</span></div>' +
          '<div class="exp-stat"><span class="exp-stat-label">基本工资</span>' +
            '<span class="exp-stat-value" id="exp-base">0.00</span><span class="exp-stat-unit">元</span></div>' +
          '<div class="exp-stat"><span class="exp-stat-label">加班补贴</span>' +
            '<span class="exp-stat-value" id="exp-allow">0.00</span><span class="exp-stat-unit">元</span></div>' +
          '<div class="exp-stat money"><span class="exp-stat-label">应发合计</span>' +
            '<span class="exp-stat-value" id="exp-total">0.00</span><span class="exp-stat-unit">元</span></div>' +
        '</div>' +
        '<div class="exp-actions">' +
          '<button class="exp-btn primary" id="exp-xlsx" type="button" disabled>下载 Excel</button>' +
          '<button class="exp-btn" id="exp-csv" type="button" disabled>下载 CSV</button>' +
        '</div>' +
        '<p class="exp-note">Excel 含「工资明细」与「汇总统计」两张工作表，可用 WPS / Office 直接打开。</p>' +
      '</section>' +

      '<section class="exp-card exp-card-span">' +
        '<div class="exp-card-head"><span class="exp-card-title">全部数据（JSON）</span>' +
          '<span class="exp-card-meta">备份 / 迁移</span></div>' +
        '<p class="exp-note">导出所选数据库的全部记录（不受上方筛选影响）。JSON 结构与导入脚本一致，可当完整备份用。</p>' +
        '<div class="exp-actions">' +
          '<button class="exp-btn primary" id="exp-json" type="button">导出全部数据（JSON）</button>' +
        '</div>' +
        '<p class="exp-note exp-note-dim" id="exp-json-hint">当前数据源：读取中…</p>' +
      '</section>' +

      '<section class="exp-card exp-card-table">' +
        '<div class="exp-card-head"><span class="exp-card-title">明细预览</span>' +
          '<div class="exp-head-tools"><span class="exp-card-meta" id="exp-match">0 条</span>' +
            '<button class="exp-link" type="button" id="exp-sort">日期 ' + (state.sortDir === 'asc' ? '升序' : '降序') + '</button></div></div>' +
        '<div class="exp-table-wrap">' +
          '<table class="exp-table"><thead><tr>' +
            '<th>日期</th><th>星期</th><th>班次</th><th>上班</th><th>下班</th>' +
            '<th class="num" title="有效工时（小时）">工时</th>' +
            '<th class="num" title="当日基本工资">基本</th>' +
            '<th class="num" title="加班补贴">补贴</th>' +
            '<th class="num" title="基本工资 + 加班补贴">合计</th><th>备注</th>' +
          '</tr></thead>' +
          '<tbody id="exp-rows"><tr><td colspan="10" class="exp-state"><strong>正在连接数据库</strong>稍候，正在读取记录</td></tr></tbody>' +
          '</table>' +
        '</div>' +
        '<p class="exp-table-hint">表格可左右滑动查看全部列</p>' +
        '<div class="exp-pager">' +
          '<span class="exp-pager-info" id="exp-pager-info">—</span>' +
          '<div class="exp-pager-btns" id="exp-pager-btns"></div>' +
        '</div>' +
      '</section>';
  }

  /* ============================================================
     四、读取数据
     ============================================================ */
  function ensureAV() {
    if (typeof AV === 'undefined') throw new Error('LeanCloud SDK 未加载');
    if (!AV.applicationId) {
      AV.init({ appId: CFG.appId, appKey: CFG.appKey, serverURL: CFG.serverURL });
    }
  }

  function mapBill(o) {
    return {
      id: o.id || '',
      schemeId: o.get('schemeId') || '',
      date: o.get('date') || '',
      shift: o.get('shift') || '',
      shiftStart: o.get('shiftStart') || '',
      shiftEnd: o.get('shiftEnd') || '',
      shiftStart2: o.get('shiftStart2') || '',
      shiftEnd2: o.get('shiftEnd2') || '',
      mealStart: o.get('mealStart') || '',
      mealEnd: o.get('mealEnd') || '',
      money: safeNum(o.get('money')),
      allowance: safeNum(o.get('allowance')),
      title: o.get('title') || '',
      updatedAt: o.get('updatedAt') || null,
      weekday: '',
      hours: 0
    };
  }

  function fetchBills() {
    // 跟随页面顶部「数据库」下拉：从当前选中的数据源读取（全部 / 旧库 / 新库）
    if (typeof DB !== 'undefined' && DB && typeof DB.readRecords === 'function') {
      return DB.readRecords().then(function (list) {
        // 导出也只导出「当前应用方案」的账，避免把上一家公司的数据混进这一家的表
        var activeId = activeSchemeId();
        return (list || [])
          .filter(function (o) { return schemeIdOfRow(o) === activeId; })
          .map(mapBill);
      });
    }
    // 兜底：没有数据源切换层时，沿用原来的旧库分页读取
    var out = [];
    var skip = 0;

    function nextBatch(resolve, reject, attempt) {
      var q = new AV.Query('Bill');
      q.ascending('createdAt');
      q.limit(1000);
      q.skip(skip);
      q.find().then(function (res) {
        for (var i = 0; i < res.length; i++) out.push(mapBill(res[i]));
        if (res.length < 1000) { resolve(out); return; }
        skip += 1000;
        if (skip >= 10000) { resolve(out); return; }
        nextBatch(resolve, reject, attempt);
      }).catch(function (err) {
        if (attempt >= 2) { reject(err); return; }
        setTimeout(function () { nextBatch(resolve, reject, attempt + 1); }, 600 * (attempt + 1));
      });
    }

    return new Promise(function (resolve, reject) {
      nextBatch(resolve, reject, 0);
    });
  }

  // 当前实际读取的库名（手动指定优先，否则跟随顶部数据源）
  function readNameNow() {
    try {
      if (typeof DB !== 'undefined' && DB) {
        if (typeof DB.readLabel === 'function') return DB.readLabel();
        if (typeof DB.sourceLabel === 'function') return DB.sourceLabel();
      }
    } catch (e) { /* 用下面的兜底 */ }
    return 'LeanCloud';
  }

  function setStatus(kind, text) {
    var chip = $('exp-status');
    if (!chip) return;
    chip.className = 'exp-status' + (kind ? ' ' + kind : '');
    $('exp-status-text').textContent = text;
    // 悬浮气泡显示当前读取的库；副标题也跟着换，避免写着“读取 LeanCloud”却在读新库
    var name = readNameNow();
    chip.setAttribute('data-tip', '当前读取：' + name);
    var sub = $('exp-sub');
    if (sub) sub.textContent = '读取 ' + name + '，筛选后导出为 Excel / CSV 表格';
  }

  function loadData() {
    if (state.loading) return Promise.resolve();
    state.loading = true;
    state.error = null;
    setStatus('connecting', '读取中');
    renderExportButtons();
    renderTable();

    return fetchBills().then(function (list) {
      list.forEach(function (r) {
        r.weekday = weekdayOf(r.date);
        r.hours = calcHours(r);
        // 基本工资统一由 WageCore 推导（默认时薪制：工时 × 当日时薪；与时薪版本表同源）
        // 保留 6 位精度，周期合计才与工资表逐分对齐
        r.money = (typeof WageCore !== 'undefined')
          ? WageCore.baseMoneyOf(r)
          : Math.round(r.hours * hourlyRate(r.date) * 1e6) / 1e6;
      });
      state.all = list;
      state.loaded = true;
      state.loading = false;
      setStatus('ok', '已连接 · ' + list.length + ' 条');
      applyFilters();
      renderOverview();
      notify('success', '已读取 ' + list.length + ' 条记录', '');
    }).catch(function (err) {
      state.loaded = false;
      state.loading = false;
      state.all = [];
      state.filtered = [];
      state.error = err;
      setStatus('fail', '连接失败');
      renderAll();
      renderOverview();
      notify('error', '数据读取失败', '请检查网络，或确认页面是通过 http 访问（本地文件会被浏览器拦截）');
    }).then(function () {
      state.loading = false;
      renderExportButtons();
      renderJsonHint();
    });
  }

  /* ============================================================
     五、筛选、排序、统计
     ============================================================ */
  function applyFilters() {
    var from = $('exp-from') ? $('exp-from').value : '';
    var to = $('exp-to') ? $('exp-to').value : '';
    var kw = state.keyword.trim().toLowerCase();
    var shifts = state.shifts;

    state.filtered = state.all.filter(function (r) {
      if (from && r.date < from) return false;
      if (to && r.date > to) return false;
      if (shifts.length && shifts.indexOf(r.shift) === -1) return false;
      if (kw) {
        var hay = (r.title + ' ' + r.shift).toLowerCase();
        if (hay.indexOf(kw) === -1) return false;
      }
      return true;
    });

    state.filtered.sort(function (a, b) {
      var d = String(a.date).localeCompare(String(b.date));
      if (d !== 0) return state.sortDir === 'asc' ? d : -d;
      return String(a.updatedAt || '').localeCompare(String(b.updatedAt || ''));
    });

    state.page = 1;
    renderAll();
  }

  function summarize(list) {
    var hours = 0, base = 0, allow = 0, days = 0;
    list.forEach(function (r) {
      if (r.shift === '休息') return;
      days += 1;
      hours += r.hours;
      base += r.money;
      allow += r.allowance;
    });
    return {
      records: list.length,
      days: days,
      hours: hours,
      base: base,
      allow: allow,
      total: base + allow
    };
  }

  /* ============================================================
     六、渲染
     ============================================================ */
  function renderAll() {
    renderSummary();
    renderTable();
    renderPager();
    renderExportButtons();
  }

  /* 数字滚动：统计值从 0 数到目标，给筛选 / 刷新一个可见的反馈 */
  var expRAF = {};
  function expCountNum(el, target, fmt, fromZero) {
    if (!el) return;
    var key = el.id || 'x';
    if (expRAF[key]) { cancelAnimationFrame(expRAF[key]); expRAF[key] = 0; }
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var cur = fromZero ? 0 : parseFloat(String(el.textContent).replace(/[^0-9.\-]/g, ''));
    if (!isFinite(cur)) cur = 0;
    if (reduce || Math.abs(cur - target) < 1e-6) { el.textContent = fmt(target); return; }
    var start = 0;
    var dur = 560;
    function frame(ts) {
      if (!start) start = ts;
      var p = Math.min((ts - start) / dur, 1);
      var e = 1 - Math.pow(1 - p, 3);
      el.textContent = fmt(cur + (target - cur) * e);
      if (p < 1) {
        expRAF[key] = requestAnimationFrame(frame);
      } else {
        expRAF[key] = 0;
        el.textContent = fmt(target);
      }
    }
    expRAF[key] = requestAnimationFrame(frame);
  }

  function renderSummary(fromZero) {
    var s = summarize(state.filtered);
    var intFmt = function (v) { return String(Math.round(v)); };
    var moneyFmt = function (v) { return v.toFixed(2); };
    expCountNum($('exp-records'), s.records, intFmt, fromZero);
    expCountNum($('exp-days'), s.days, intFmt, fromZero);
    expCountNum($('exp-hours'), s.hours, fmtHours, fromZero);
    expCountNum($('exp-base'), s.base, moneyFmt, fromZero);
    expCountNum($('exp-allow'), s.allow, moneyFmt, fromZero);
    expCountNum($('exp-total'), round2(s.total), moneyFmt, fromZero);
    $('exp-match').textContent = s.records + ' 条';
    $('exp-range').textContent = rangeText(
      $('exp-from') ? $('exp-from').value : '',
      $('exp-to') ? $('exp-to').value : ''
    );
  }

  function stateRow(title, hint) {
    return '<tr><td colspan="10" class="exp-state"><strong>' + escapeHtml(title) + '</strong>' +
      (hint ? escapeHtml(hint) : '') + '</td></tr>';
  }

  function renderTable() {
    var body = $('exp-rows');
    if (!body) return;

    if (state.loading && !state.loaded) {
      body.innerHTML = stateRow('正在读取数据库', '首次加载需要几秒，请稍候');
      return;
    }
    if (state.error) {
      body.innerHTML = stateRow('没能连上数据库', '请确认网络正常，且页面通过 http 打开；然后点右上角「刷新」重试');
      return;
    }
    if (!state.filtered.length) {
      body.innerHTML = stateRow('这个范围内没有记录', '把日期范围放宽，或点「重置」查看全部数据');
      return;
    }

    var start = (state.page - 1) * PAGE_SIZE;
    var rows = state.filtered.slice(start, start + PAGE_SIZE);

    body.innerHTML = rows.map(function (r) {
      var isRest = r.shift === '休息';
      return '<tr>' +
        '<td>' + escapeHtml(r.date || '—') + '</td>' +
        '<td>' + escapeHtml(r.weekday) + '</td>' +
        '<td><span class="exp-badge' + (isRest ? ' rest' : '') + '">' + escapeHtml(r.shift || '未填') + '</span></td>' +
        '<td><span class="exp-t-start">' + escapeHtml(isRest ? '—' : (r.shiftStart || '—')) + '</span>' +
          '<span class="exp-t-range">' + escapeHtml(isRest ? '—' : ((r.shiftStart || '—') + ' – ' + (r.shiftEnd || '—'))) + '</span></td>' +
        '<td class="exp-t-end">' + escapeHtml(isRest ? '—' : (r.shiftEnd || '—')) + '</td>' +
        '<td class="num">' + fmtHours(r.hours) + '</td>' +
        '<td class="num">' + r.money.toFixed(2) + '</td>' +
        '<td class="num">' + r.allowance.toFixed(2) + '</td>' +
        '<td class="num exp-money-cell">' + (r.money + r.allowance).toFixed(2) + '</td>' +
        '<td class="remark">' + escapeHtml(r.title || '') + '</td>' +
        '</tr>';
    }).join('');

    /* 新数据逐行淡入，最多错峰到 260ms，避免长列表显得慢 */
    var trs = body.querySelectorAll('tr');
    for (var i = 0; i < trs.length; i++) {
      trs[i].style.animationDelay = Math.min(i * 16, 260) + 'ms';
    }
  }

  function renderPager() {
    var total = state.filtered.length;
    var pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (state.page > pages) state.page = pages;

    $('exp-pager-info').textContent = total
      ? '第 ' + ((state.page - 1) * PAGE_SIZE + 1) + ' - ' + Math.min(state.page * PAGE_SIZE, total) + ' 条，共 ' + total + ' 条'
      : '共 0 条';

    var page = state.page;
    var html = '';
    html += '<button class="exp-page-btn" data-page="' + (page - 1) + '"' + (page <= 1 ? ' disabled' : '') + '>上一页</button>';

    var nums = [];
    var from = Math.max(1, page - 2);
    var to = Math.min(pages, page + 2);
    if (from > 1) nums.push(1);
    if (from > 2) nums.push('...');
    for (var i = from; i <= to; i++) nums.push(i);
    if (to < pages - 1) nums.push('...');
    if (to < pages) nums.push(pages);

    nums.forEach(function (n) {
      if (n === '...') {
        html += '<span class="exp-pager-info">…</span>';
      } else {
        html += '<button class="exp-page-btn' + (n === page ? ' current' : '') +
          '" data-page="' + n + '">' + n + '</button>';
      }
    });

    html += '<button class="exp-page-btn" data-page="' + (page + 1) + '"' + (page >= pages ? ' disabled' : '') + '>下一页</button>';
    $('exp-pager-btns').innerHTML = html;
  }

  function renderExportButtons() {
    var disabled = state.loading || !state.filtered.length;
    $('exp-xlsx').disabled = disabled;
    $('exp-csv').disabled = disabled;
  }

  /* ============================================================
     七、交互
     ============================================================ */
  function setQuick(key) {
    var today = new Date();
    var from = '', to = '';
    if (key === 'all') {
      from = ''; to = '';
    } else if (key === 'cycle') {
      var c = cycleRange(today);
      from = formatDate(c.start); to = formatDate(c.end);
    } else if (key === 'prev') {
      var c0 = cycleRange(today);
      var d = new Date(c0.start);
      d.setDate(d.getDate() - 1);
      var c1 = cycleRange(d);
      from = formatDate(c1.start); to = formatDate(c1.end);
    } else if (key === '30') {
      var s = new Date(today);
      s.setDate(s.getDate() - 29);
      from = formatDate(s); to = formatDate(today);
    } else if (key === 'year') {
      from = today.getFullYear() + '-01-01';
      to = today.getFullYear() + '-12-31';
    }

    $('exp-from').value = from;
    $('exp-to').value = to;
    state.quick = key;
    markQuick();
    applyFilters();
  }

  function markQuick() {
    Array.prototype.forEach.call($('exp-quick').children, function (btn) {
      btn.classList.toggle('active', btn.getAttribute('data-quick') === state.quick);
    });
  }

  function markShifts() {
    Array.prototype.forEach.call($('exp-shifts').children, function (btn) {
      var v = btn.getAttribute('data-shift');
      if (v === '__all') btn.classList.toggle('active', state.shifts.length === 0);
      else btn.classList.toggle('active', state.shifts.indexOf(v) !== -1);
    });
  }

  /* 默认筛选：本计薪周期 + 日期降序（最新在前） */
  function initDefaults() {
    var c = cycleRange(new Date());
    $('exp-from').value = formatDate(c.start);
    $('exp-to').value = formatDate(c.end);
    state.quick = 'cycle';
    state.sortDir = 'desc';
    state.page = 1;
    markQuick();
    $('exp-sort').textContent = '日期 降序';
    $('exp-range').textContent = formatDate(c.start) + ' 至 ' + formatDate(c.end);
  }

  function bindUI() {
    $('exp-quick').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-quick]');
      if (!btn) return;
      setQuick(btn.getAttribute('data-quick'));
    });

    $('exp-shifts').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-shift]');
      if (!btn) return;
      var v = btn.getAttribute('data-shift');
      if (v === '__all') {
        state.shifts = [];
      } else {
        var idx = state.shifts.indexOf(v);
        if (idx === -1) state.shifts.push(v);
        else state.shifts.splice(idx, 1);
      }
      markShifts();
      applyFilters();
    });

    $('exp-from').addEventListener('change', function () {
      if (this.value && $('exp-to').value && this.value > $('exp-to').value) {
        $('exp-to').value = this.value;
      }
      state.quick = '';
      markQuick();
      applyFilters();
    });

    $('exp-to').addEventListener('change', function () {
      if (this.value && $('exp-from').value && this.value < $('exp-from').value) {
        $('exp-from').value = this.value;
      }
      state.quick = '';
      markQuick();
      applyFilters();
    });

    var kwTimer = null;
    $('exp-kw').addEventListener('input', function () {
      var v = this.value;
      clearTimeout(kwTimer);
      kwTimer = setTimeout(function () {
        state.keyword = v;
        applyFilters();
      }, 220);
    });

    $('exp-reset').addEventListener('click', function () {
      $('exp-kw').value = '';
      state.keyword = '';
      state.shifts = [];
      markShifts();
      initDefaults();
      applyFilters();
    });

    $('exp-sort').addEventListener('click', function () {
      state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      this.textContent = state.sortDir === 'asc' ? '日期 升序' : '日期 降序';
      applyFilters();
    });

    $('exp-pager-btns').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-page]');
      if (!btn || btn.disabled) return;
      var p = Number(btn.getAttribute('data-page'));
      var pages = Math.max(1, Math.ceil(state.filtered.length / PAGE_SIZE));
      if (p < 1 || p > pages || p === state.page) return;
      state.page = p;
      renderTable();
      renderPager();
    });

    $('exp-refresh').addEventListener('click', function () {
      if (state.loading) return;
      state.loaded = false;
      this.disabled = true;
      var self = this;
      loadData().then(function () { self.disabled = false; });
    });

    $('exp-xlsx').addEventListener('click', function () {
      try {
        var blob = buildWorkbookBlob();
        downloadBlob(blob, fileName('xlsx'));
        notify('success', '已开始下载 Excel', state.filtered.length + ' 条记录');
      } catch (err) {
        notify('error', '导出失败', (err && err.message) || '未知错误');
      }
    });

    $('exp-csv').addEventListener('click', function () {
      try {
        downloadBlob(buildCsvBlob(), fileName('csv'));
        notify('success', '已开始下载 CSV', state.filtered.length + ' 条记录');
      } catch (err) {
        notify('error', '导出失败', (err && err.message) || '未知错误');
      }
    });

    // 导出全部数据（JSON）：两个库并存时会先问导出哪个库
    $('exp-json').addEventListener('click', exportAllJson);
  }

  /* ============================================================
     八、底部导航切换
     ============================================================ */
  function playViewEnter(el) {
    el.classList.remove('admin-view-enter');
    // 强制回流，保证每次切换都能重新播放进入动画
    void el.offsetWidth;
    el.classList.add('admin-view-enter');
    // 动画结束立刻摘掉类，避免任何残留状态影响布局
    el.onanimationend = function (e) {
      if (e.target !== el) return;
      el.classList.remove('admin-view-enter');
      el.onanimationend = null;
    };
  }

  /* 底部高亮块按当前按钮实测定位（三个标签宽度不同也能对齐） */
  var thumbInited = false;

  function syncThumb(instant) {
    var btn = nav.querySelector('.tab-btn.active');
    if (!btn) return;
    var navRect = nav.getBoundingClientRect();
    if (!navRect.width) return;
    var rect = btn.getBoundingClientRect();
    var pad = 6;
    var x = rect.left - navRect.left - pad;
    var w = rect.width;

    nav.style.setProperty('--thumb-x', x.toFixed(1) + 'px');
    nav.style.setProperty('--thumb-w', w.toFixed(1) + 'px');

    if (instant || !thumbInited) {
      nav.classList.remove('thumb-ready');
      void nav.offsetWidth;
      nav.classList.add('thumb-ready');
      thumbInited = true;
    }
  }

  function scheduleThumb(instant) {
    if (adminView.classList.contains('hidden')) return;
    syncThumb(instant);
    requestAnimationFrame(function () {
      if (!adminView.classList.contains('hidden')) syncThumb(instant);
    });
    setTimeout(function () {
      if (!adminView.classList.contains('hidden')) syncThumb(true);
    }, 240);
  }

  function switchTab(tab) {
    var map = {
      record: recordView,
      export: root,
      overview: overviewView,
      settings: document.getElementById('admin-settings-view')
    };
    var showing = map[tab] || recordView;
    var changed = showing.classList.contains('hidden');

    if (changed) {
      Object.keys(map).forEach(function (k) {
        if (map[k] && map[k] !== showing) map[k].classList.add('hidden');
      });
      showing.classList.remove('hidden');
      playViewEnter(showing);
    }

    nav.setAttribute('data-active', tab);
    // 概览页整页铺开，靠这个属性放宽 #admin-view 的宽度；记录页 / 导出页保持原窄版
    adminView.setAttribute('data-tab', tab);

    Array.prototype.forEach.call(nav.querySelectorAll('[data-admin-tab]'), function (btn) {
      var on = btn.getAttribute('data-admin-tab') === tab;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });

    // 选中项展开文字、其余收起，这里重新量一次位置让高亮块跟过去
    scheduleThumb(false);
    ovTipHide();

    if (tab === 'export' && !state.loaded && !state.loading) loadData();
    if (tab === 'export') renderJsonHint();
    if (tab === 'overview') {
      if (!state.loaded && !state.loading) loadData();
      renderOverview();
    }
    if (tab === 'settings' && window.__WAGE_SETTINGS__ && typeof window.__WAGE_SETTINGS__.refresh === 'function') {
      window.__WAGE_SETTINGS__.refresh();
    }

    syncFabBar(tab);
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  /* 记录页的常驻操作条（保存 / 取消编辑）
     它必须挂在 #admin-view 外面：容器有 backdrop-filter，内部 fixed 会相对容器定位 */
  function syncFabCancel() {
    var cancelBtn = document.getElementById('cancel-edit-btn');
    var fabCancel = document.getElementById('fab-cancel');
    if (!cancelBtn || !fabCancel) return;
    var editing = cancelBtn.style.display === 'block';
    fabCancel.classList.toggle('hidden', !editing);
  }

  function syncFabDisabled() {
    var saveBtn = document.getElementById('save-btn');
    var fabSave = document.getElementById('fab-save');
    if (!saveBtn || !fabSave) return;
    fabSave.disabled = !!saveBtn.disabled;
  }

  function syncFabBar(tab) {
    var bar = document.getElementById('fab-bar');
    var activeTab = tab || nav.getAttribute('data-active') || 'record';
    // 记录 body 当前所在的 tab：主题按钮 / 回到顶部要按 tab 调整纵向位置（记录页有常驻保存条）
    document.body.classList.toggle('on-settings', activeTab === 'settings');
    document.body.setAttribute('data-admin-tab', activeTab);
    if (!bar) return;
    var visible = !adminView.classList.contains('hidden') && activeTab === 'record';
    bar.classList.toggle('hidden', !visible);
    if (visible) {
      syncFabCancel();
      syncFabDisabled();
    }
  }

  function bindFab() {
    var fabSave = document.getElementById('fab-save');
    var fabCancel = document.getElementById('fab-cancel');
    var saveBtn = document.getElementById('save-btn');
    var cancelBtn = document.getElementById('cancel-edit-btn');

    if (fabSave && saveBtn) fabSave.addEventListener('click', function () { saveBtn.click(); });
    if (fabCancel && cancelBtn) {
      fabCancel.addEventListener('click', function () { cancelBtn.click(); });
      new MutationObserver(syncFabCancel).observe(cancelBtn, { attributes: true, attributeFilter: ['style'] });
    }
    if (saveBtn) {
      new MutationObserver(syncFabDisabled).observe(saveBtn, { attributes: true, attributeFilter: ['disabled'] });
    }
    syncFabBar(nav.getAttribute('data-active') || 'record');
  }

  function bindNav() {
    nav.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-admin-tab]');
      if (!btn) return;
      switchTab(btn.getAttribute('data-admin-tab'));
    });

    var wasHidden = adminView.classList.contains('hidden');
    var observer = new MutationObserver(function () {
      var nowHidden = adminView.classList.contains('hidden');
      if (wasHidden && !nowHidden) switchTab('record');
      if (wasHidden !== nowHidden) syncFabBar(nav.getAttribute('data-active') || 'record');
      wasHidden = nowHidden;
    });
    observer.observe(adminView, { attributes: true, attributeFilter: ['class'] });

    window.addEventListener('resize', function () {
      if (adminView.classList.contains('hidden')) return;
      scheduleThumb(true);
    });
  }

  /* ============================================================
     九、导出的数据整理
     ============================================================ */
  function detailRows() {
    return state.filtered.map(function (r) {
      return [
        r.date,
        r.weekday,
        r.shift,
        r.shiftStart,
        r.shiftEnd,
        r.shiftStart2,
        r.shiftEnd2,
        r.mealStart,
        r.mealEnd,
        { value: Math.round(r.hours * 100) / 100, style: 'num' },
        { value: Math.round(r.money * 1000) / 1000, style: 'num' },
        { value: Math.round(r.allowance * 1000) / 1000, style: 'num' },
        { value: Math.round((r.money + r.allowance) * 1000) / 1000, style: 'num' },
        r.title
      ];
    });
  }

  function summaryRows() {
    var s = summarize(state.filtered);
    var now = new Date();
    var stamp = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate()) +
      ' ' + pad2(now.getHours()) + ':' + pad2(now.getMinutes());

    return [
      ['导出时间', stamp],
      ['筛选范围', rangeText($('exp-from').value, $('exp-to').value)],
      ['班次筛选', state.shifts.length ? state.shifts.join('、') : '全部班次'],
      ['备注关键词', state.keyword || '无'],
      ['记录条数', { value: s.records, style: 'int' }],
      ['出勤天数', { value: s.days, style: 'int' }],
      ['有效工时（小时）', { value: Math.round(s.hours * 100) / 100, style: 'num' }],
      ['基本工资合计（元）', { value: Math.round(s.base * 1000) / 1000, style: 'num' }],
      ['加班补贴合计（元）', { value: Math.round(s.allow * 1000) / 1000, style: 'num' }],
      ['应发合计（元）', { value: Math.round(s.total * 1000) / 1000, style: 'num' }],
      ['平均时薪（元/小时）', { value: s.hours > 0 ? Math.round((s.base / s.hours) * 100) / 100 : 0, style: 'num' }],
      ['平均每日基本工资（元/天）', { value: s.days > 0 ? Math.round((s.base / s.days) * 100) / 100 : 0, style: 'num' }]
    ];
  }

  function fileName(ext) {
    var from = $('exp-from').value;
    var to = $('exp-to').value;
    var label = from && to ? from + '至' + to : (from ? from + '起' : (to ? '截至' + to : '全部'));
    return '工资明细_' + label + '.' + ext;
  }

  function downloadBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(url);
      if (a.parentNode) a.parentNode.removeChild(a);
    }, 1200);
  }

  /* ============================================================
     九-2、导出全部数据（JSON）
     - 当前是「全部（双写）」：先问导出哪个库；单库模式直接用当前库，不问
     - 选完库再选「下载 JSON 文件」或「复制 JSON 文本」
     - JSON 结构与 tools/import-supabase.js 需要的 { ..., records: [...] } 一致
     ============================================================ */
  var JSON_FIELDS = ['objectId', 'date', 'shift', 'shiftStart', 'shiftEnd', 'shiftStart2', 'shiftEnd2',
    'mealStart', 'mealEnd', 'money', 'allowance', 'title', 'type', 'mealSelectVal', 'schemeId'];

  function jsonSourceNow() {
    if (typeof DB !== 'undefined' && DB && typeof DB.getSource === 'function') return DB.getSource();
    return 'lean';
  }

  function sourceName(key) {
    if (typeof DB !== 'undefined' && DB && typeof DB.sourceLabel === 'function') {
      try { return DB.sourceLabel(key); } catch (e) { /* 用下面的兜底 */ }
    }
    if (key === 'supabase') return 'Supabase';
    if (key === 'both') return '全部（双写）';
    return 'LeanCloud';
  }

  function plainRecord(row) {
    var raw = null;
    if (row && typeof row.toJSON === 'function') {
      try { raw = row.toJSON(); } catch (e) { raw = null; }
    }
    if (!raw) raw = (row && row._raw) || row || {};

    var out = {};
    JSON_FIELDS.forEach(function (k) {
      var v = raw[k];
      if (v === undefined || v === null || v === '') return;
      if (k === 'money' || k === 'allowance') out[k] = safeNum(v);
      else if (k === 'objectId') out[k] = String(v);
      else out[k] = v;
    });
    if (!out.objectId && row) {
      var fallback = row.objectId || row.id;
      if (fallback) out.objectId = String(fallback);
    }
    var created = raw.createdAt || raw.created_at;
    var updated = raw.updatedAt || raw.updated_at;
    if (created) out.createdAt = created instanceof Date ? created.toISOString() : String(created);
    if (updated) out.updatedAt = updated instanceof Date ? updated.toISOString() : String(updated);
    return out;
  }

  /* 读该库的全部记录（和页面筛选无关），按日期升序，方便人看也方便再导入 */
  function allRecordsOf(sourceKey) {
    var key = sourceKey || jsonSourceNow();
    var task;
    if (typeof DB !== 'undefined' && DB && typeof DB.readRecords === 'function') {
      task = DB.readRecords(key);
    } else {
      task = fetchBills();
    }
    return Promise.resolve(task).then(function (list) {
      var rows = (list || []).map(plainRecord);
      rows.sort(function (a, b) {
        var d = String(a.date || '').localeCompare(String(b.date || ''));
        return d !== 0 ? d : String(a.objectId || '').localeCompare(String(b.objectId || ''));
      });
      return rows;
    });
  }

  function buildAllJson(sourceKey) {
    return allRecordsOf(sourceKey).then(function (records) {
      var key = sourceKey || jsonSourceNow();
      var now = new Date();
      var stamp = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate()) +
        ' ' + pad2(now.getHours()) + ':' + pad2(now.getMinutes());
      return {
        app: '工资表',
        version: 1,
        exportedAt: stamp,
        source: key,
        sourceLabel: sourceName(key),
        count: records.length,
        records: records
      };
    });
  }

  function jsonFileName(key) {
    var d = new Date();
    var stamp = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
    var who = key === 'supabase' ? 'Supabase' : 'LeanCloud';
    return '工资表全部数据_' + who + '_' + stamp + '.json';
  }

  function renderJsonHint() {
    var el = $('exp-json-hint');
    if (!el) return;
    var key = jsonSourceNow();
    el.textContent = key === 'both'
      ? '当前是「全部（双写）」：点击导出后先选 LeanCloud 还是 Supabase'
      : '当前数据源：' + sourceName(key) + '（导出该库全部记录）';
  }

  /* ==================== 选择弹窗（通用） ==================== */
  var chooserEl = null;

  function closeChooser() {
    if (chooserEl && chooserEl.parentNode) chooserEl.parentNode.removeChild(chooserEl);
    chooserEl = null;
  }

  /* 返回 Promise：选中返回 value，取消 / Esc 返回 null */
  function chooseModal(opts) {
    closeChooser();
    return new Promise(function (resolve) {
      var wrap = document.createElement('div');
      wrap.className = 'exp-modal';
      wrap.innerHTML =
        '<div class="exp-modal-mask" data-cancel="1"></div>' +
        '<div class="exp-modal-panel" role="dialog" aria-modal="true">' +
          '<div class="exp-modal-head">' +
            '<span class="exp-modal-title">' + escapeHtml(opts.title) + '</span>' +
            '<button class="exp-modal-x" type="button" data-cancel="1" aria-label="关闭">×</button>' +
          '</div>' +
          (opts.desc ? '<p class="exp-modal-desc">' + escapeHtml(opts.desc) + '</p>' : '') +
          '<div class="exp-modal-opts">' +
            (opts.options || []).map(function (o) {
              return '<button class="exp-modal-opt" type="button" data-value="' + escapeHtml(o.value) + '">' +
                '<span class="opt-main">' + escapeHtml(o.label) + '</span>' +
                (o.hint ? '<span class="opt-hint">' + escapeHtml(o.hint) + '</span>' : '') +
                '</button>';
            }).join('') +
          '</div>' +
          '<button class="exp-modal-cancel" type="button" data-cancel="1">取消</button>' +
        '</div>';
      document.body.appendChild(wrap);
      chooserEl = wrap;
      requestAnimationFrame(function () { wrap.classList.add('show'); });

      function finish(val) {
        document.removeEventListener('keydown', onKey);
        closeChooser();
        resolve(val);
      }
      function onKey(e) { if (e.key === 'Escape') finish(null); }

      document.addEventListener('keydown', onKey);
      wrap.addEventListener('click', function (e) {
        var opt = e.target.closest('[data-value]');
        if (opt) { finish(opt.getAttribute('data-value')); return; }
        if (e.target.closest('[data-cancel]')) finish(null);
      });
    });
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) resolve();
      else reject(new Error('浏览器不允许自动复制'));
    });
  }

  /* 复制失败时的兜底：把全文摊出来，手动全选复制 */
  function showJsonTextView(text, payload) {
    closeChooser();
    var wrap = document.createElement('div');
    wrap.className = 'exp-modal';
    wrap.innerHTML =
      '<div class="exp-modal-mask" data-cancel="1"></div>' +
      '<div class="exp-modal-panel wide" role="dialog" aria-modal="true">' +
        '<div class="exp-modal-head"><span class="exp-modal-title">复制 JSON 文本</span>' +
          '<button class="exp-modal-x" type="button" data-cancel="1" aria-label="关闭">×</button></div>' +
        '<p class="exp-modal-desc">浏览器没放行自动复制，点下面的文本框全选后按 Ctrl+C 即可（共 ' +
          escapeHtml((payload && payload.count) || 0) + ' 条）</p>' +
        '<textarea class="exp-modal-text" readonly>' + escapeHtml(text) + '</textarea>' +
        '<div class="exp-modal-foot">' +
          '<button class="exp-modal-cancel" type="button" data-cancel="1">关闭</button>' +
          '<button class="exp-btn primary" type="button" data-selectall="1">全选文本</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(wrap);
    chooserEl = wrap;
    requestAnimationFrame(function () { wrap.classList.add('show'); });
    var ta = wrap.querySelector('.exp-modal-text');
    wrap.addEventListener('click', function (e) {
      if (e.target.closest('[data-selectall]')) { ta.focus(); ta.select(); return; }
      if (e.target.closest('[data-cancel]')) closeChooser();
    });
  }

  function resetJsonBtn() {
    var btn = $('exp-json');
    if (btn) { btn.disabled = false; btn.textContent = '导出全部数据（JSON）'; }
  }

  function exportAllJson() {
    var btn = $('exp-json');
    var current = jsonSourceNow();

    // 第一步：两个库并存时先问导出哪个库；单库模式直接用当前库
    var step1 = current === 'both'
      ? chooseModal({
          title: '导出全部数据（JSON）',
          desc: '当前是「全部（双写）」，两个库各有一份数据，请选择导出哪个库',
          options: [
            { value: 'lean', label: 'LeanCloud', hint: '导出 LeanCloud 全部记录' },
            { value: 'supabase', label: 'Supabase', hint: '导出 Supabase 全部记录' }
          ]
        })
      : Promise.resolve(current);

    step1.then(function (key) {
      if (!key) return null;
      // 第二步：下载文件 / 复制文本
      return chooseModal({
        title: '选择导出方式',
        desc: sourceName(key) + ' · 全部记录（不受上方筛选影响）',
        options: [
          { value: 'download', label: '下载 JSON 文件', hint: '保存到本地，可当完整备份或迁移用' },
          { value: 'copy', label: '复制 JSON 文本', hint: '复制到剪贴板，方便直接粘贴' }
        ]
      }).then(function (method) {
        return method ? { key: key, method: method } : null;
      });
    }).then(function (job) {
      if (!job) return null;
      if (btn) { btn.disabled = true; btn.textContent = '正在读取全部数据…'; }

      return buildAllJson(job.key).then(function (payload) {
        var text = JSON.stringify(payload, null, 2);
        if (job.method === 'download') {
          downloadBlob(new Blob([text], { type: 'application/json;charset=utf-8' }), jsonFileName(job.key));
          notify('success', '已开始下载 JSON', payload.count + ' 条记录 · ' + sourceName(job.key));
          return;
        }
        return copyText(text).then(function () {
          notify('success', 'JSON 已复制到剪贴板', payload.count + ' 条记录 · ' + sourceName(job.key));
        }).catch(function () {
          showJsonTextView(text, payload);
        });
      }).catch(function (err) {
        notify('error', '导出全部数据失败', (err && err.message) || '读取记录失败');
      }).then(resetJsonBtn);
    }).catch(function (err) {
      notify('error', '导出全部数据失败', (err && err.message) || '未知错误');
      resetJsonBtn();
    });
  }

  /* ============================================================
     十、CSV
     ============================================================ */
  function csvCell(v) {
    var s = String(v === null || v === undefined ? '' : v);
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function buildCsvBlob() {
    if (!state.filtered.length) throw new Error('当前没有可导出的记录');
    var lines = [];
    lines.push(DETAIL_HEADER.map(csvCell).join(','));
    state.filtered.forEach(function (r) {
      lines.push([
        r.date, r.weekday, r.shift, r.shiftStart, r.shiftEnd,
        r.shiftStart2, r.shiftEnd2, r.mealStart, r.mealEnd,
        (Math.round(r.hours * 100) / 100).toFixed(2),
        r.money.toFixed(3), r.allowance.toFixed(3), (r.money + r.allowance).toFixed(3),
        r.title
      ].map(csvCell).join(','));
    });
    return new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  }

  /* ===== XLSX-WRITER-START ===== */
  /* 轻量 xlsx 生成器：不使用外部库，按 OOXML 结构直接打包 ZIP（store 模式） */
  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var i = 0; i < 256; i++) {
      var c = i;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function u16(buf, off, v) {
    buf[off] = v & 0xFF;
    buf[off + 1] = (v >>> 8) & 0xFF;
  }

  function u32(buf, off, v) {
    buf[off] = v & 0xFF;
    buf[off + 1] = (v >>> 8) & 0xFF;
    buf[off + 2] = (v >>> 16) & 0xFF;
    buf[off + 3] = (v >>> 24) & 0xFF;
  }

  function concatBytes(parts) {
    var len = 0, i;
    for (i = 0; i < parts.length; i++) len += parts[i].length;
    var out = new Uint8Array(len);
    var p = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], p); p += parts[i].length; }
    return out;
  }

  function toBytes(v) {
    if (v instanceof Uint8Array) return v;
    return new TextEncoder().encode(String(v));
  }

  function zipStore(entries) {
    var now = new Date();
    var dosTime = ((now.getHours() & 0x1F) << 11) | ((now.getMinutes() & 0x3F) << 5) | ((now.getSeconds() >> 1) & 0x1F);
    var dosDate = (((now.getFullYear() - 1980) & 0x7F) << 9) | (((now.getMonth() + 1) & 0x0F) << 5) | (now.getDate() & 0x1F);

    var chunks = [];
    var central = [];
    var offset = 0;

    entries.forEach(function (e) {
      var name = new TextEncoder().encode(e.name);
      var data = toBytes(e.data);
      var crc = crc32(data);

      var lh = new Uint8Array(30 + name.length);
      u32(lh, 0, 0x04034b50);
      u16(lh, 4, 20);
      u16(lh, 6, 0x0800);
      u16(lh, 8, 0);
      u16(lh, 10, dosTime);
      u16(lh, 12, dosDate);
      u32(lh, 14, crc);
      u32(lh, 18, data.length);
      u32(lh, 22, data.length);
      u16(lh, 26, name.length);
      u16(lh, 28, 0);
      lh.set(name, 30);
      chunks.push(lh, data);

      var ch = new Uint8Array(46 + name.length);
      u32(ch, 0, 0x02014b50);
      u16(ch, 4, 20);
      u16(ch, 6, 20);
      u16(ch, 8, 0x0800);
      u16(ch, 10, 0);
      u16(ch, 12, dosTime);
      u16(ch, 14, dosDate);
      u32(ch, 16, crc);
      u32(ch, 20, data.length);
      u32(ch, 24, data.length);
      u16(ch, 28, name.length);
      u16(ch, 30, 0);
      u16(ch, 32, 0);
      u16(ch, 34, 0);
      u16(ch, 36, 0);
      u32(ch, 38, 0);
      u32(ch, 42, offset);
      ch.set(name, 46);
      central.push(ch);

      offset += lh.length + data.length;
    });

    var centralBytes = concatBytes(central);
    var eocd = new Uint8Array(22);
    u32(eocd, 0, 0x06054b50);
    u16(eocd, 4, 0);
    u16(eocd, 6, 0);
    u16(eocd, 8, entries.length);
    u16(eocd, 10, entries.length);
    u32(eocd, 12, centralBytes.length);
    u32(eocd, 16, offset);
    u16(eocd, 20, 0);

    return concatBytes(chunks.concat([centralBytes, eocd]));
  }

  var XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

  function xmlEsc(v) {
    return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c];
    });
  }

  function colLetter(n) {
    var s = '';
    while (n > 0) {
      var m = (n - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  function stringCell(ref, value, styleIdx) {
    var s = (value === null || value === undefined) ? '' : String(value);
    if (s === '') return '';
    var st = styleIdx ? ' s="' + styleIdx + '"' : '';
    return '<c r="' + ref + '"' + st + ' t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(s) + '</t></is></c>';
  }

  function cellXml(ref, item, isHeader) {
    if (item === null || item === undefined) return '';
    if (isHeader) return stringCell(ref, item, 1);

    if (typeof item === 'object' && item.value !== undefined) {
      if (item.style === 'int') return '<c r="' + ref + '" s="3"><v>' + (Number(item.value) || 0) + '</v></c>';
      if (item.style === 'num') return '<c r="' + ref + '" s="2"><v>' + (Number(item.value) || 0) + '</v></c>';
      return stringCell(ref, item.value, 0);
    }
    if (typeof item === 'number' && isFinite(item)) return '<c r="' + ref + '" s="2"><v>' + item + '</v></c>';
    return stringCell(ref, item, 0);
  }

  function sheetXml(header, rows, widths) {
    var totalCols = header.length;
    var xml = XML_HEAD + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
    xml += '<dimension ref="A1:' + colLetter(totalCols) + (rows.length + 1) + '"/>';
    xml += '<sheetViews><sheetView workbookViewId="0">' +
      '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
      '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>' +
      '</sheetView></sheetViews>';
    xml += '<sheetFormatPr defaultRowHeight="16"/>';
    if (widths && widths.length) {
      xml += '<cols>';
      widths.forEach(function (w, i) {
        xml += '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>';
      });
      xml += '</cols>';
    }
    xml += '<sheetData>';
    xml += '<row r="1" ht="24" customHeight="1">';
    header.forEach(function (h, i) {
      xml += '<c r="' + colLetter(i + 1) + '1" s="1" t="inlineStr"><is><t>' + xmlEsc(h) + '</t></is></c>';
    });
    xml += '</row>';
    rows.forEach(function (row, ri) {
      var rn = ri + 2;
      xml += '<row r="' + rn + '">';
      for (var ci = 0; ci < header.length; ci++) {
        xml += cellXml(colLetter(ci + 1) + rn, row[ci], false);
      }
      xml += '</row>';
    });
    xml += '</sheetData>';
    xml += '<autoFilter ref="A1:' + colLetter(totalCols) + (rows.length + 1) + '"/>';
    xml += '</worksheet>';
    return xml;
  }

  function stylesXml() {
    return XML_HEAD +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<fonts count="2">' +
      '<font><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/></font>' +
      '<font><b/><sz val="11"/><color rgb="FF1B3358"/><name val="Calibri"/><family val="2"/></font>' +
      '</fonts>' +
      '<fills count="3">' +
      '<fill><patternFill patternType="none"/></fill>' +
      '<fill><patternFill patternType="gray125"/></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFFDE7F1"/><bgColor indexed="64"/></patternFill></fill>' +
      '</fills>' +
      '<borders count="2">' +
      '<border><left/><right/><top/><bottom/><diagonal/></border>' +
      '<border><left/><right/><top/><bottom style="thin"><color rgb="FFD6E2F0"/></bottom><diagonal/></border>' +
      '</borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="4">' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>' +
      '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">' +
      '<alignment horizontal="center" vertical="center"/></xf>' +
      '<xf numFmtId="2" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>' +
      '<xf numFmtId="1" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>' +
      '</cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '</styleSheet>';
  }

  function contentTypesXml() {
    return XML_HEAD +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '</Types>';
  }

  function rootRelsXml() {
    return XML_HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>';
  }

  function workbookXml() {
    return XML_HEAD +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets>' +
      '<sheet name="工资明细" sheetId="1" r:id="rId1"/>' +
      '<sheet name="汇总统计" sheetId="2" r:id="rId2"/>' +
      '</sheets>' +
      '</workbook>';
  }

  function workbookRelsXml() {
    return XML_HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>';
  }

  function buildXlsxBytes(detailHeader, detailData, summaryHeader, summaryData) {
    var detail = sheetXml(detailHeader, detailData,
      [12, 7, 8, 9, 9, 11, 11, 10, 10, 9, 11, 11, 10, 26]);
    var summary = sheetXml(summaryHeader, summaryData, [26, 20]);

    var files = [
      { name: '[Content_Types].xml', data: contentTypesXml() },
      { name: '_rels/.rels', data: rootRelsXml() },
      { name: 'xl/workbook.xml', data: workbookXml() },
      { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml() },
      { name: 'xl/styles.xml', data: stylesXml() },
      { name: 'xl/worksheets/sheet1.xml', data: detail },
      { name: 'xl/worksheets/sheet2.xml', data: summary }
    ];

    return zipStore(files);
  }
  /* ===== XLSX-WRITER-END ===== */

  function buildWorkbookBlob() {
    if (!state.filtered.length) throw new Error('当前没有可导出的记录');
    var bytes = buildXlsxBytes(DETAIL_HEADER, detailRows(), ['项目', '数值'], summaryRows());
    return new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  /* ============================================================
     十、数据概览（图表全部用内联 SVG 手绘，无第三方库）
     ============================================================ */
  var PALETTE = ['#0052D9', '#3D7FFF', '#2BA471', '#E37318', '#9AA4B6', '#C9CFD9'];
  var SHIFT_COLOR = {
    '早班': PALETTE[0],
    '中班': PALETTE[1],
    '晚班': PALETTE[2],
    '拼班': PALETTE[3],
    '休息': PALETTE[4]
  };
  var COMPOSE_BASE = '#0052D9';
  var COMPOSE_ALLOW = '#E37318';

  function fmtMoney(n) {
    return safeNum(n).toFixed(2);
  }

  function axisNum(n) {
    var v = safeNum(n);
    if (v >= 10000) return (v / 10000).toFixed(v >= 100000 ? 0 : 1) + '万';
    return String(Math.round(v));
  }

  function niceMax(v) {
    if (!(v > 0)) return 1;
    var exp = Math.pow(10, Math.floor(Math.log(v) / Math.LN10));
    var f = v / exp;
    var steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    for (var i = 0; i < steps.length; i++) {
      if (f <= steps[i]) return steps[i] * exp;
    }
    return 10 * exp;
  }

  function monthOf(dateStr) {
    var s = String(dateStr || '');
    return s.length >= 7 ? s.slice(0, 7) : '';
  }

  function monthText(key) {
    return String(Number(String(key).slice(5, 7))) + '月';
  }

  function monthList(count, endKey) {
    var y = Number(endKey.slice(0, 4));
    var m = Number(endKey.slice(5, 7));
    var out = [];
    for (var i = count - 1; i >= 0; i--) {
      var yy = y;
      var mm = m - i;
      while (mm <= 0) { mm += 12; yy -= 1; }
      out.push(String(yy) + '-' + pad2(mm));
    }
    return out;
  }

  function buildMonthMap(list) {
    var map = {};
    list.forEach(function (r) {
      var k = monthOf(r.date);
      if (!k) return;
      var m = map[k] || (map[k] = { key: k, records: 0, days: 0, hours: 0, base: 0, allow: 0, total: 0 });
      m.records += 1;
      if (r.shift !== '休息') {
        m.days += 1;
        m.hours += r.hours;
      }
      m.base += r.money;
      m.allow += r.allowance;
      m.total = m.base + m.allow;
    });
    return map;
  }

  /* 计薪周期 26 日 ~ 次月 25 日：给周期维度出图用 */
  function cycleOf(dateStr) {
    var p = String(dateStr || '').split('-');
    if (p.length < 3) return null;
    var y = Number(p[0]), m = Number(p[1]), d = Number(p[2]);
    if (!y || !m || !d) return null;
    return d >= 26
      ? { start: formatDate(new Date(y, m - 1, 26)), end: formatDate(new Date(y, m, 25)) }
      : { start: formatDate(new Date(y, m - 2, 26)), end: formatDate(new Date(y, m - 1, 25)) };
  }

  function buildCycleMap(list) {
    var map = {};
    list.forEach(function (r) {
      var c = cycleOf(r.date);
      if (!c) return;
      var m = map[c.start] || (map[c.start] = {
        key: c.start, end: c.end, records: 0, days: 0, hours: 0, base: 0, allow: 0, total: 0
      });
      m.records += 1;
      if (r.shift !== '休息') {
        m.days += 1;
        m.hours += r.hours;
      }
      m.base += r.money;
      m.allow += r.allowance;
      m.total = m.base + m.allow;
    });
    return map;
  }

  /* 周期短标签：6.26-7.25 */
  function cycleLabel(item) {
    return Number(item.key.slice(5, 7)) + '.' + Number(item.key.slice(8, 10)) + '-' +
      Number(item.end.slice(5, 7)) + '.' + Number(item.end.slice(8, 10));
  }

  function cycleSeries(map, count) {
    var keys = Object.keys(map).sort();
    if (!keys.length) return [];
    var picked = count ? keys.slice(Math.max(0, keys.length - count)) : keys;
    return picked.map(function (k) { return map[k]; });
  }

  /* 周期内每一天：给「当下周期」的每日曲线/柱图用，没记录的日子也占位（0 元 / 0 小时） */
  function buildDailySeries(list, from, to) {
    var byDate = {};
    list.forEach(function (r) {
      if (!r.date) return;
      var d = byDate[r.date] || (byDate[r.date] = { total: 0, hours: 0, days: 0 });
      d.total += safeNum(r.money) + safeNum(r.allowance);
      if (r.shift !== '休息') {
        d.days += 1;
        d.hours += safeNum(r.hours);
      }
    });
    var out = [];
    var sy = Number(String(from).slice(0, 4)), sm = Number(String(from).slice(5, 7)), sd = Number(String(from).slice(8, 10));
    var ey = Number(String(to).slice(0, 4)), em = Number(String(to).slice(5, 7)), ed = Number(String(to).slice(8, 10));
    var start = new Date(sy, sm - 1, sd);
    var end = new Date(ey, em - 1, ed);
    if (isNaN(start.getTime()) || isNaN(end.getTime()) || end < start) return out;
    for (var t = start.getTime(); t <= end.getTime(); t += 86400000) {
      var ds = formatDate(new Date(t));
      var d = byDate[ds];
      out.push({
        key: ds,
        label: Number(ds.slice(5, 7)) + '.' + Number(ds.slice(8, 10)),
        tip: ds + (d ? '' : ' · 无记录'),
        total: d ? d.total : 0,
        hours: d ? d.hours : 0,
        days: d ? d.days : 0
      });
    }
    return out;
  }

  function recentMonths(map, count) {
    var keys = Object.keys(map).sort();
    var end = keys.length ? keys[keys.length - 1] : formatDate(new Date()).slice(0, 7);
    return monthList(count, end).map(function (k) {
      return map[k] || { key: k, records: 0, days: 0, hours: 0, base: 0, allow: 0, total: 0 };
    });
  }

  function kpiHtml(label, value, unit, cls, num, dec, sub) {
    var attrs = '';
    if (num !== undefined && num !== null) {
      attrs = ' data-num="' + num + '" data-dec="' + (dec || 0) + '"';
    }
    return '<div class="ov-kpi' + (cls ? ' ' + cls : '') + '"' + attrs + '>' +
      '<span class="k-label">' + escapeHtml(label) + '</span>' +
      '<span class="k-value">' + escapeHtml(value) + (unit ? '<small>' + escapeHtml(unit) + '</small>' : '') +
      '</span>' + (sub ? '<span class="k-sub">' + escapeHtml(sub) + '</span>' : '') + '</div>';
  }

  /* 收入趋势：面积折线 */
  function svgTrend(items, width) {
    var W = width || 660, H = 212, padL = 36, padR = 34, padT = 22, padB = 30;
    var n = items.length || 1;
    var iw = W - padL - padR;
    var ih = H - padT - padB;
    var max = niceMax(Math.max.apply(null, items.map(function (it) { return it.total; }).concat([1])));

    var pts = items.map(function (it, idx) {
      var x = n <= 1 ? padL + iw / 2 : padL + idx * iw / (n - 1);
      var y = padT + ih - (it.total / max) * ih;
      return { x: x, y: y };
    });

    var d = pts.map(function (p, i) {
      return (i ? 'L' : 'M') + p.x.toFixed(1) + ',' + p.y.toFixed(1);
    }).join(' ');

    var area = d +
      ' L' + pts[pts.length - 1].x.toFixed(1) + ',' + (padT + ih) +
      ' L' + pts[0].x.toFixed(1) + ',' + (padT + ih) + ' Z';

    var grid = '';
    [0, 0.5, 1].forEach(function (f) {
      var y = padT + ih - f * ih;
      grid += '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) +
        '" stroke="var(--exp-hairline)" stroke-width="1"' +
        (f === 0 ? '' : ' stroke-dasharray="3 4"') + '/>';
      grid += '<text x="' + (padL - 7) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end" class="ov-axis-text">' +
        (f === 0 ? '0' : axisNum(max * f)) + '</text>';
    });

    var xlab = '';
    items.forEach(function (it, idx) {
      if (n > 10 && idx % 2 === 1 && idx !== n - 1) return;
      if (n > 10 && idx === n - 2) return;                 /* 倒数第二个让位给末日标签，避免叠字 */
      var isLast = (n > 10 && idx === n - 1);
      xlab += '<text x="' + (isLast ? pts[idx].x + 2 : pts[idx].x).toFixed(1) + '" y="' + (H - 8) +
        '" text-anchor="' + (isLast ? 'end' : 'middle') + '" class="ov-axis-text">' +
        (it.label || monthText(it.key)) + '</text>';
    });

    var dots = '';
    items.forEach(function (it, idx) {
      if (!it.total) return;
      dots += '<circle cx="' + pts[idx].x.toFixed(1) + '" cy="' + pts[idx].y.toFixed(1) +
        '" r="3" fill="' + PALETTE[0] + '" class="ov-dot-pt" style="animation-delay:' +
        (0.12 + idx * 0.03).toFixed(2) + 's"/>';
    });

    /* 每个点的透明热区：悬停出数值气泡 */
    var hits = '';
    items.forEach(function (it, idx) {
      var tipText = (it.tip || it.label || it.key) + ' · ' + fmtMoney(it.total) + ' 元 · ' +
        fmtHours(it.hours) + ' 小时 · ' + it.days + ' 天出勤';
      hits += '<circle class="ov-hit" cx="' + pts[idx].x.toFixed(1) + '" cy="' + pts[idx].y.toFixed(1) +
        '" r="10" fill="transparent" data-tip="' + escapeHtml(tipText) + '"/>';
    });

    var last = items[items.length - 1];
    var lastPt = pts[pts.length - 1];
    var tip = (last && last.total)
      ? '<text x="' + Math.max(lastPt.x - 8, 60).toFixed(1) + '" y="' + Math.max(lastPt.y - 8, 12).toFixed(1) +
        '" text-anchor="end" class="ov-value-text">' + fmtMoney(last.total) + '</text>'
      : '';

    return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="ov-svg" preserveAspectRatio="xMidYMid meet">' +
      '<defs><linearGradient id="ovAreaGrad" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="#0052D9" stop-opacity="0.18"/>' +
      '<stop offset="100%" stop-color="#0052D9" stop-opacity="0.02"/>' +
      '</linearGradient></defs>' +
      grid +
      '<path class="ov-area" d="' + area + '" fill="url(#ovAreaGrad)"/>' +
      '<path d="' + d + '" fill="none" stroke="' + PALETTE[0] + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="ov-line"/>' +
      dots + tip + xlab + hits +
      '</svg>';
  }

  /* 柱状图（工时 / 月度对比用） */
  function svgBars(items, valueKey, color, width, height) {
    var W = width || 640, H = height || 176, padL = 30, padR = 18, padT = 20, padB = 28;
    var iw = W - padL - padR;
    var ih = H - padT - padB;
    var step = iw / (items.length || 1);
    var bw = Math.min(step * 0.5, 36);
    var max = niceMax(Math.max.apply(null, items.map(function (it) { return it[valueKey]; }).concat([1])));
    var bars = '', vals = '', labs = '', skipLab = step < 34;

    items.forEach(function (it, i) {
      var v = safeNum(it[valueKey]);
      var h = max ? (v / max) * ih : 0;
      var x = padL + i * step + (step - bw) / 2;
      var y = padT + ih - h;
      bars += '<rect class="ov-bar-rect" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) +
        '" height="' + Math.max(h, 1.5).toFixed(1) + '" rx="' + Math.min(bw / 2, 5).toFixed(1) +
        '" fill="' + color + '" opacity="' + (v > 0 ? 0.92 : 0.14) + '"' +
        ' data-tip="' + escapeHtml((it.tip || it.label || it.key) + ' · ' + fmtHours(v) + ' 小时 · ' +
          (it.days ? it.days + ' 天出勤' : '无出勤')) + '"/>';
      if (v > 0) {
        vals += '<text x="' + (x + bw / 2).toFixed(1) + '" y="' + (y - 6).toFixed(1) +
          '" text-anchor="middle" class="ov-value-text">' + fmtHours(v) + '</text>';
      }
      var total = items.length;
      var showLab = !skipLab || i % 2 === 0 || i === total - 1;
      if (skipLab && i === total - 2) showLab = false;      /* 倒数第二个让位给末日标签 */
      if (showLab) {
        var isLastBar = skipLab && i === total - 1;
        labs += '<text x="' + (x + bw / 2 + (isLastBar ? 2 : 0)).toFixed(1) + '" y="' + (H - 9) +
          '" text-anchor="' + (isLastBar ? 'end' : 'middle') + '" class="ov-axis-text">' +
          (it.label || monthText(it.key)) + '</text>';
      }
    });

    return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="ov-svg">' + bars + vals + labs + '</svg>';
  }

  /* 环形图（班次分布） */
  function svgDonut(items, total, centerLabel) {
    var S = 180, r = 63, sw = 21, cx = S / 2, cy = S / 2;
    var C = 2 * Math.PI * r;
    var acc = 0;
    var ring = '';

    items.forEach(function (it) {
      var frac = total ? it.value / total : 0;
      var len = Math.max(frac * C - 3, 0.6);
      var off = -(acc * C) - 1.5;
      var pct = total ? Math.round(frac * 100) : 0;
      ring += '<circle class="ov-arc" cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" stroke="' + it.color +
        '" stroke-width="' + sw + '" stroke-dasharray="' + len.toFixed(2) + ' ' + (C - len).toFixed(2) +
        '" stroke-dashoffset="' + off.toFixed(2) + '" transform="rotate(-90 ' + cx + ' ' + cy + ')"' +
        ' data-name="' + escapeHtml(it.name) + '" data-val="' + it.value + '" data-pct="' + pct + '"' +
        ' data-tip="' + escapeHtml(it.name + ' · ' + it.value + ' 条 · ' + pct + '%') + '"/>';
      acc += frac;
    });

    return '<svg viewBox="0 0 ' + S + ' ' + S + '" class="ov-svg ov-donut" data-total="' + total +
      '" data-cap="' + escapeHtml(centerLabel) + '">' + ring +
      '<text id="ov-donut-num" x="' + cx + '" y="' + (cy + 3) + '" text-anchor="middle" class="ov-donut-num">' +
        total + '</text>' +
      '<text id="ov-donut-cap" x="' + cx + '" y="' + (cy + 20) + '" text-anchor="middle" class="ov-donut-cap">' +
        escapeHtml(centerLabel) + '</text>' +
      '</svg>';
  }

  /* ============================================================
     十、数据概览（指标大盘）
     版式参考 Ant Design「数据可视化页」规范：概览先行、一卡一主题、
     模块控制在 5–9 个、核心指标平铺在页面顶部、附筛选器。
     图表全部用内联 SVG 手绘，无第三方库。
     ============================================================ */
  var ovRange = 'all';

  function rangeRecords(records, range) {
    if (!range || range === 'all') return records;
    if (range === 'cycle') {
      var c = cycleRange(new Date());
      var cs = formatDate(c.start);
      var ce = formatDate(c.end);
      return records.filter(function (r) {
        return r.date && r.date >= cs && r.date <= ce;
      });
    }
    /* 近 6 个月 = 最近 6 个计薪周期（26 日 ~ 次月 25 日），不按自然月切 */
    var keys = Object.keys(buildCycleMap(records)).sort();
    if (!keys.length) return records;
    var keep = {};
    keys.slice(Math.max(0, keys.length - 6)).forEach(function (k) { keep[k] = 1; });
    return records.filter(function (r) {
      var cy = cycleOf(r.date);
      return cy && keep[cy.start];
    });
  }

  function ovRangeText() {
    if (ovRange === 'cycle') {
      var c = cycleRange(new Date());
      return '本计薪周期 ' + formatDate(c.start).slice(5) + ' 至 ' + formatDate(c.end).slice(5);
    }
    if (ovRange === 'all') return '全部周期';
    return '近 6 个周期';
  }

  function buildOverviewUI() {
    var ov = overviewView;
    if (!ov || ov.getAttribute('data-built') === '1') return;
    ov.setAttribute('data-built', '1');

    ov.innerHTML =
      '<div class="ov-page">' +
        '<header class="ov-head">' +
          '<div class="ov-head-left">' +
            '<h2 class="ov-title">数据概览</h2>' +
            '<p class="ov-sub">周期趋势、班次结构与收入构成，一屏看全</p>' +
          '</div>' +
          '<div class="ov-head-tools">' +
            '<div class="ov-range" id="ov-range" role="group" aria-label="统计范围">' +
              '<button type="button" class="on" data-range="all">全部</button>' +
              '<button type="button" data-range="6">近 6 个月</button>' +
              '<button type="button" data-range="cycle">当下周期</button>' +
            '</div>' +
            '<span class="exp-status" id="ov-status" data-tip="当前读取：LeanCloud" data-tip-touch="1" data-tip-static="1"><span class="exp-dot"></span>' +
              '<span id="ov-status-text">待读取</span></span>' +
          '</div>' +
        '</header>' +

        '<div class="ov-grid">' +

          '<section class="exp-card ov-card span-12 ov-anim" style="animation-delay:.02s">' +
            '<div class="exp-card-head"><span class="exp-card-title">关键指标</span>' +
              '<span class="exp-card-meta" id="ov-kpi-meta">全部时间</span></div>' +
            '<div class="ov-kpis" id="ov-kpis"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-8 ov-anim" style="animation-delay:.06s">' +
            '<div class="exp-card-head"><span class="exp-card-title" id="ov-trend-title">周期收入趋势</span>' +
              '<span class="exp-card-meta" id="ov-trend-meta">全部周期</span></div>' +
            '<div class="ov-chart" id="ov-trend"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-4 ov-anim" style="animation-delay:.09s">' +
            '<div class="exp-card-head"><span class="exp-card-title">班次分布</span>' +
              '<span class="exp-card-meta" id="ov-pie-meta">全部时间</span></div>' +
            '<div id="ov-pie"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-6 ov-anim" style="animation-delay:.12s">' +
            '<div class="exp-card-head"><span class="exp-card-title">周期工资对比</span>' +
              '<span class="exp-card-meta" id="ov-month-meta">最近 6 个周期</span></div>' +
            '<div id="ov-month"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-6 ov-anim" style="animation-delay:.18s">' +
            '<div class="exp-card-head"><span class="exp-card-title" id="ov-hours-title">周期工时</span>' +
              '<span class="exp-card-meta" id="ov-hours-meta">全部周期</span></div>' +
            '<div class="ov-chart" id="ov-hours"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-4 ov-anim" style="animation-delay:.15s">' +
            '<div class="exp-card-head"><span class="exp-card-title">收入构成</span>' +
              '<span class="exp-card-meta" id="ov-compose-meta">全部时间</span></div>' +
            '<div id="ov-compose"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-4 ov-anim" style="animation-delay:.21s">' +
            '<div class="exp-card-head"><span class="exp-card-title">星期分布</span>' +
              '<span class="exp-card-meta" id="ov-week-meta">出勤天数</span></div>' +
            '<div id="ov-week"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-4 ov-anim" style="animation-delay:.24s">' +
            '<div class="exp-card-head"><span class="exp-card-title">最近记录</span>' +
              '<span class="exp-card-meta" id="ov-recent-meta">最新 6 条</span></div>' +
            '<div id="ov-recent"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

        '</div>' +
      '</div>';

    bindOverviewRange();
  }

  function bindOverviewRange() {
    var box = $('ov-range');
    if (!box || box.getAttribute('data-bound') === '1') return;
    box.setAttribute('data-bound', '1');
    box.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-range]');
      if (!btn) return;
      ovRange = btn.getAttribute('data-range') || 'all';
      Array.prototype.forEach.call(box.querySelectorAll('[data-range]'), function (x) {
        x.classList.toggle('on', x === btn);
      });
      renderOverview();
    });
  }

  function renderOverview() {
    if (!overviewView || !$('ov-kpis')) return;

    var statusText = $('ov-status-text');
    var chip = $('ov-status');
    // 概览页的「已连接 · N 条」也挂当前读取库的提示（读的是同一个 DB.readRecords）
    if (chip) chip.setAttribute('data-tip', '当前读取：' + dbReadLabel());

    if (state.error) {
      chip.className = 'exp-status fail';
      statusText.textContent = '读取失败';
      $('ov-kpis').innerHTML = '<div class="ov-empty">读取失败，请回导出页点「刷新」重试</div>';
      return;
    }

    if (!state.loaded) {
      chip.className = 'exp-status connecting';
      statusText.textContent = '读取中';
      return;
    }

    var label = ovRangeText();
    var src = rangeRecords(state.all, ovRange);
    var sum = summarize(src);

    /* 统一口径：一切按计薪周期（26 日 ~ 次月 25 日）分组，卡片 x 轴都取自这里 */
    var cmap = buildCycleMap(src);
    var ckeys = Object.keys(cmap).sort();
    var cycleBars = cycleSeries(cmap, 0).map(function (m) {
      m.label = cycleLabel(m);
      m.tip = m.key + ' ~ ' + m.end;
      return m;
    });

    var isCycle = ovRange === 'cycle';
    var axisItems, axisMeta, trendTitle, hoursTitle, windowLabel;

    if (isCycle) {
      /* 当下周期：趋势/工时都拆到周期内的每一天，未来日期不占位 */
      var cr = cycleRange(new Date());
      var cs = formatDate(cr.start);
      var ce = formatDate(cr.end);
      var todayStr = formatDate(new Date());
      var lastDay = ce < todayStr ? ce : todayStr;
      axisItems = buildDailySeries(src, cs, lastDay);
      axisMeta = cycleLabel({ key: cs, end: ce }) + ' · 每日';
      trendTitle = '周期内每日收入';
      hoursTitle = '周期内每日工时';
      windowLabel = '本计薪周期 ' + cs.slice(5) + ' 至 ' + ce.slice(5);
    } else {
      axisItems = cycleBars;
      trendTitle = '周期收入趋势';
      hoursTitle = '周期工时';
      axisMeta = ovRange === '6'
        ? '近 6 个周期 · 共 ' + axisItems.length + ' 个'
        : '全部 ' + axisItems.length + ' 个周期';
      windowLabel = axisMeta;
    }

    var cycleMeta = isCycle
      ? '本期 ' + (cycleBars[0] ? cycleBars[0].label : '')
      : axisMeta;

    chip.className = 'exp-status ok';
    statusText.textContent = '已连接 · ' + state.all.length + ' 条';

    /* 平均时薪：剔除试用期 3–5 月，统一按正式工 2900/208 折算，随筛选实时重算 */
    var RATE_FORMAL = 2900 / 208;
    var formalHours = 0, formalMoney = 0;
    src.forEach(function (r) {
      if (r.shift === '休息' || !r.date || r.date < '2026-06-01') return;
      formalHours += safeNum(r.hours);
      formalMoney += round3(safeNum(r.hours) * RATE_FORMAL) + safeNum(r.allowance);
    });
    var rate = formalHours > 0 ? formalMoney / formalHours : 0;
    var perDay = sum.days ? sum.hours / sum.days : 0;
    var restCount = src.filter(function (r) { return r.shift === '休息'; }).length;
    var shareTips = state.all.length ? Math.round((src.length / state.all.length) * 100) : 0;

    /* 关键指标：一屏平铺，卡片同时给出辅助说明 */
    $('ov-kpis').innerHTML =
      kpiHtml('累计收入', fmtMoney(sum.total), '元', 'money', Math.round(sum.total * 100) / 100, 2,
        '基本 ' + fmtMoney(sum.base) + ' + 补贴 ' + fmtMoney(sum.allow)) +
      kpiHtml('有效工时', fmtHours(sum.hours), '小时', '', Math.round(sum.hours * 10) / 10, sum.hours % 1 ? 1 : 0,
        sum.days ? '日均 ' + perDay.toFixed(2) + ' 小时' : '暂无出勤') +
      kpiHtml('出勤天数', String(sum.days), '天', '', sum.days, 0,
        '含休息 ' + restCount + ' 天 · 覆盖 ' + ckeys.length + ' 个周期') +
      kpiHtml('平均时薪', rate.toFixed(2), '元/时', 'hot', Math.round(rate * 100) / 100, 2,
        '正式工 2900 折算 · 不含试用期 3–5 月') +
      kpiHtml('记录条数', String(sum.records), '条', '', sum.records, 0,
        src.length === state.all.length ? '全部记录' : '占全部 ' + shareTips + '%') +
      kpiHtml('覆盖周期', String(ckeys.length), '个', '', ckeys.length, 0,
        ckeys.length ? cycleLabel(cmap[ckeys[0]]) + ' 起' : '暂无数据');

    $('ov-kpi-meta').textContent = ckeys.length
      ? cycleLabel(cmap[ckeys[0]]) + ' 起 · ' + label
      : label;

    var curStart = formatDate(cycleRange(new Date()).start);
    var inProgress = ckeys.length && ckeys[ckeys.length - 1] === curStart;
    var running = (isCycle ? '' : (inProgress ? ' · 本期进行中' : ''));
    $('ov-trend-title').textContent = trendTitle;
    $('ov-hours-title').textContent = hoursTitle;
    $('ov-trend-meta').textContent = windowLabel + running;
    $('ov-month-meta').textContent = cycleMeta + running;

    /* 收入趋势：全部/近 6 → 每个周期一个点；当下周期 → 周期内每天一个点 */
    /* 手机上把图表的 viewBox 收窄，字号才不会被等比缩小 */
    var narrow = (window.innerWidth || 1024) < 720;
    $('ov-trend').innerHTML = sum.records
      ? svgTrend(axisItems, narrow ? 440 : 660)
      : '<div class="ov-empty">暂无数据</div>';

    /* 周期工资对比：每个计薪周期一根条 */
    var maxTotal = Math.max.apply(null, cycleBars.map(function (m) { return m.total; }).concat([0]));
    var rows = cycleBars.map(function (m) {
      var pct = maxTotal ? (m.total / maxTotal) * 100 : 0;
      var tipText = m.key + ' ~ ' + m.end + ' · ' + fmtMoney(m.total) + ' 元 · ' + fmtHours(m.hours) + ' 小时 · ' +
        m.days + ' 天 · 占最高周期 ' + pct.toFixed(1) + '%';
      return '<div class="ov-bar-row">' +
        '<div class="bar-head"><span>' + cycleLabel(m) + '</span><b>' + fmtMoney(m.total) + ' 元</b></div>' +
        '<div class="ov-bar-track"><i class="ov-bar-fill" style="width:' + pct.toFixed(1) + '%"' +
          ' data-tip="' + escapeHtml(tipText) + '"></i></div>' +
        '</div>';
    }).join('');
    $('ov-month').innerHTML = rows || '<div class="ov-empty">暂无数据</div>';

    /* 收入构成：单独一张卡讲基本工资与补贴的关系 */
    var baseShare = sum.total ? (sum.base / sum.total) * 100 : 0;
    var allowShare = sum.total ? 100 - baseShare : 0;
    $('ov-compose').innerHTML =
      '<div class="ov-compose">' +
        '<div class="ov-compose-nums">' +
          '<div class="ov-num-block"><span>基本工资</span><b>' + fmtMoney(sum.base) +
            '</b><small>元 · ' + baseShare.toFixed(1) + '%</small></div>' +
          '<div class="ov-num-block allow"><span>加班补贴</span><b>' + fmtMoney(sum.allow) +
            '</b><small>元 · ' + allowShare.toFixed(1) + '%</small></div>' +
        '</div>' +
        '<div class="ov-stack">' +
          '<i style="width:' + baseShare.toFixed(1) + '%;background:' + COMPOSE_BASE + '"' +
            ' data-tip="' + escapeHtml('基本工资 ' + fmtMoney(sum.base) + ' 元 · ' + baseShare.toFixed(1) + '%') + '"></i>' +
          '<i style="width:' + allowShare.toFixed(1) + '%;background:' + COMPOSE_ALLOW + '"' +
            ' data-tip="' + escapeHtml('加班补贴 ' + fmtMoney(sum.allow) + ' 元 · ' + allowShare.toFixed(1) + '%') + '"></i>' +
        '</div>' +
        '<div class="ov-legend">' +
          '<span class="lg"><span class="ov-dot" style="background:' + COMPOSE_BASE + '"></span>基本工资 <b>' +
            baseShare.toFixed(1) + '%</b></span>' +
          '<span class="lg"><span class="ov-dot" style="background:' + COMPOSE_ALLOW + '"></span>加班补贴 <b>' +
            allowShare.toFixed(1) + '%</b></span>' +
        '</div>' +
      '</div>';
    $('ov-compose-meta').textContent = label + ' · 合计 ' + fmtMoney(sum.total) + ' 元';

    /* 班次分布 */
    var shifts = SHIFT_ORDER.map(function (name) {
      var count = 0;
      src.forEach(function (r) { if (r.shift === name) count += 1; });
      return { name: name, value: count, color: SHIFT_COLOR[name] || PALETTE[5] };
    }).filter(function (s) { return s.value > 0; });

    var shiftTotal = shifts.reduce(function (a, s) { return a + s.value; }, 0);

    $('ov-pie').innerHTML = shiftTotal
      ? '<div class="ov-pie-wrap">' +
          '<div class="ov-pie-svg">' + svgDonut(shifts, shiftTotal, '条记录') + '</div>' +
          '<div class="ov-legend" style="margin-top:0">' +
            shifts.map(function (s) {
              return '<span class="lg"><span class="ov-dot" style="background:' + s.color + '"></span>' +
                escapeHtml(s.name) + ' <b>' + s.value + '</b> 条 · ' +
                ((s.value / shiftTotal) * 100).toFixed(0) + '%</span>';
            }).join('') +
          '</div></div>'
      : '<div class="ov-empty">暂无数据</div>';
    $('ov-pie-meta').textContent = label + ' · ' + shiftTotal + ' 条';

    /* 工时：与收入趋势同一根 x 轴（周期 / 周期内每天） */
    var hoursSum = axisItems.reduce(function (a, m) { return a + m.hours; }, 0);
    $('ov-hours').innerHTML = sum.records
      ? svgBars(axisItems, 'hours', PALETTE[2], narrow ? 420 : 640, narrow ? 230 : 320)
      : '<div class="ov-empty">暂无数据</div>';
    $('ov-hours-meta').textContent = axisMeta + ' · ' + fmtHours(hoursSum) + ' 小时';

    /* 星期分布 */
    var wk = [0, 0, 0, 0, 0, 0, 0];
    src.forEach(function (r) {
      if (r.shift === '休息') return;
      var d = new Date(r.date);
      if (!isNaN(d.getTime())) wk[d.getDay()] += 1;
    });
    var wkMax = Math.max.apply(null, wk.concat([1]));
    var order = [1, 2, 3, 4, 5, 6, 0];

    $('ov-week').innerHTML = order.map(function (idx) {
      var pct = (wk[idx] / wkMax) * 100;
      var tipText = WEEK[idx] + ' · ' + wk[idx] + ' 天出勤 · 占最高 ' + pct.toFixed(1) + '%';
      return '<div class="ov-week-row">' +
        '<span>' + WEEK[idx] + '</span>' +
        '<span class="wk-track"><i class="wk-fill" style="width:' + pct.toFixed(1) + '%"' +
          ' data-tip="' + escapeHtml(tipText) + '"></i></span>' +
        '<span class="wk-num">' + wk[idx] + ' 天</span>' +
        '</div>';
    }).join('');
    $('ov-week-meta').textContent = label + ' · 共 ' + sum.days + ' 天';

    /* 最近记录（明细分块，呼应规范的「明细」模板） */
    var recent = src.slice().sort(function (a, b) {
      return String(b.date).localeCompare(String(a.date));
    }).slice(0, 6);

    $('ov-recent').innerHTML = recent.length
      ? '<div class="ov-recent">' + recent.map(function (r) {
          var color = SHIFT_COLOR[r.shift] || PALETTE[5];
          var money = safeNum(r.money) + safeNum(r.allowance);
          var tipText = r.date + ' ' + (r.weekday || '') + ' · ' + r.shift + ' · ' +
            fmtHours(r.hours) + ' 小时 · ' + fmtMoney(money) + ' 元';
          return '<div class="rc-row" data-tip="' + escapeHtml(tipText) + '">' +
            '<span class="rc-dot" style="background:' + color + '"></span>' +
            '<span class="rc-date">' + escapeHtml(String(r.date).slice(5)) +
              '<i>' + escapeHtml(r.weekday || '') + '</i></span>' +
            '<span class="rc-shift">' + escapeHtml(r.shift || '') + '</span>' +
            '<span class="rc-hours">' + fmtHours(r.hours) + ' h</span>' +
            '<b class="rc-money">' + fmtMoney(money) + '</b>' +
          '</div>';
        }).join('') + '</div>'
      : '<div class="ov-empty">暂无数据</div>';
    $('ov-recent-meta').textContent = '最新 ' + recent.length + ' 条 · ' + label;

    /* 切档后重放动效：折线重绘 + KPI 数字重新跳动 */
    ovAnimateCharts();
  }

  /* 图表切换动效：面积淡入 / 折线描线 / KPI 数字滚动 */
  function ovAnimateCharts() {
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var svg = $('ov-trend') ? $('ov-trend').querySelector('svg') : null;

    if (svg && !reduce) {
      var area = svg.querySelector('.ov-area');
      var line = svg.querySelector('.ov-line');
      if (area) {
        area.style.transition = 'none';
        area.style.opacity = '0';
        requestAnimationFrame(function () {
          area.style.transition = 'opacity 0.55s ease 0.06s';
          area.style.opacity = '1';
        });
      }
      if (line && line.getTotalLength) {
        var len = line.getTotalLength();
        if (len) {
          line.style.transition = 'none';
          line.style.strokeDasharray = len.toFixed(1) + ' ' + len.toFixed(1);
          line.style.strokeDashoffset = len.toFixed(1);
          requestAnimationFrame(function () {
            line.style.transition = 'stroke-dashoffset 0.8s cubic-bezier(0.3, 0.7, 0.35, 1)';
            line.style.strokeDashoffset = '0';
          });
        }
      }
    }

    var cards = $('ov-kpis') ? $('ov-kpis').querySelectorAll('.ov-kpi') : [];
    Array.prototype.forEach.call(cards, function (card) { ovCountUp(card); });
  }

  /* ============================================================
     十一、概览页悬停交互（数值气泡 / KPI 数字滚动 / 环形中心联动）
     ============================================================ */
  function ovTipEl() {
    var el = $('ov-tip');
    if (!el) {
      el = document.createElement('div');
      el.className = 'ov-tip';
      el.id = 'ov-tip';
      el.setAttribute('aria-hidden', 'true');
    }
    // 必须挂在 body 上：外层玻璃容器带 backdrop-filter 会形成包含块，
    // 挂在其内部时 position:fixed 会相对它定位，气泡就会飘到卡片外面。
    if (el.parentNode !== document.body) document.body.appendChild(el);
    return el;
  }

  function ovTipShow(text, x, y) {
    var el = ovTipEl();
    if (!el || !text) return;
    el.textContent = text;
    el.classList.add('show');
    var w = el.offsetWidth || 140;
    var h = el.offsetHeight || 30;
    var left = x + 14;
    if (left + w > window.innerWidth - 10) left = x - w - 14;
    var top = y - h - 14;
    if (top < 10) top = y + 20;
    if (top + h > window.innerHeight - 10) top = window.innerHeight - h - 10;
    el.style.left = Math.max(8, left) + 'px';
    el.style.top = Math.max(8, top) + 'px';
  }

  function ovTipHide() {
    var el = ovTipEl();
    if (el) el.classList.remove('show');
  }

  function ovDonutCenter(svg, num, cap) {
    if (!svg) return;
    var n = svg.querySelector('#ov-donut-num');
    var c = svg.querySelector('#ov-donut-cap');
    if (n) n.textContent = num;
    if (c) c.textContent = cap;
  }

  function ovDonutRestore(svg) {
    if (!svg) return;
    ovDonutCenter(svg, svg.getAttribute('data-total') || '', svg.getAttribute('data-cap') || '');
  }

  function ovCountUp(card) {
    if (card._animating) return;
    var target = Number(card.getAttribute('data-num'));
    var dec = Number(card.getAttribute('data-dec') || 0);
    var valEl = card.querySelector('.k-value');
    if (!valEl || !isFinite(target)) return;
    var unitEl = valEl.querySelector('small');
    var unitHtml = unitEl ? unitEl.outerHTML : '';
    if (card._raf) cancelAnimationFrame(card._raf);
    card._animating = true;
    var start = 0;
    var dur = 640;

    function frame(ts) {
      if (!start) start = ts;
      var p = Math.min((ts - start) / dur, 1);
      var e = 1 - Math.pow(1 - p, 3);
      var cur = target * e;
      valEl.innerHTML = cur.toFixed(dec) + unitHtml;
      if (p < 1) {
        card._raf = requestAnimationFrame(frame);
      } else {
        valEl.innerHTML = target.toFixed(dec) + unitHtml;
        card._raf = 0;
        card._animating = false;
      }
    }
    card._raf = requestAnimationFrame(frame);
  }

  function ovCountRestore(card) {
    var target = Number(card.getAttribute('data-num'));
    var dec = Number(card.getAttribute('data-dec') || 0);
    var valEl = card.querySelector('.k-value');
    if (!valEl || !isFinite(target)) return;
    if (card._raf) { cancelAnimationFrame(card._raf); card._raf = 0; }
    card._animating = false;
    var unitEl = valEl.querySelector('small');
    valEl.innerHTML = target.toFixed(dec) + (unitEl ? unitEl.outerHTML : '');
  }

  function bindOverviewHover() {
    if (!overviewView || overviewView.getAttribute('data-hover') === '1') return;
    overviewView.setAttribute('data-hover', '1');

    // 概览页顶部「已连接」标签用全局那个固定位置的悬浮气泡，这里不再跟鼠标弹一个
    overviewView.addEventListener('mousemove', function (e) {
      var hit = e.target.closest ? e.target.closest('[data-tip]:not([data-tip-static])') : null;
      if (!hit) return;
      ovTipShow(hit.getAttribute('data-tip'), e.clientX, e.clientY);
    });

    overviewView.addEventListener('mouseover', function (e) {
      var hit = e.target.closest ? e.target.closest('[data-tip]:not([data-tip-static])') : null;
      if (!hit) return;
      ovTipShow(hit.getAttribute('data-tip'), e.clientX, e.clientY);

      var arc = e.target.closest('.ov-arc');
      if (arc) {
        var svg = arc.closest('.ov-donut');
        ovDonutCenter(svg, arc.getAttribute('data-val'),
          arc.getAttribute('data-name') + ' ' + arc.getAttribute('data-pct') + '%');
      }

      var kpi = e.target.closest('.ov-kpi');
      if (kpi) ovCountUp(kpi);
    });

    overviewView.addEventListener('mouseout', function (e) {
      var hit = e.target.closest ? e.target.closest('[data-tip]') : null;
      if (hit && hit !== e.relatedTarget && !(hit.contains && hit.contains(e.relatedTarget))) ovTipHide();

      var arc = e.target.closest('.ov-arc');
      if (arc) {
        var svg = arc.closest('.ov-donut');
        if (!(e.relatedTarget && svg && svg.contains(e.relatedTarget))) ovDonutRestore(svg);
      }

      var kpi = e.target.closest('.ov-kpi');
      if (kpi && !(e.relatedTarget && kpi.contains(e.relatedTarget))) ovCountRestore(kpi);
    });

    window.addEventListener('scroll', ovTipHide, { passive: true });
  }

  /* ============================================================
     十二、启动
     ============================================================ */
  /* 一键回到顶部：滚动超过一屏后出现，点击平滑回顶 */
  function bindBackToTop() {
    var btn = $('back-to-top');
    if (!btn || btn.getAttribute('data-bound') === '1') return;
    btn.setAttribute('data-bound', '1');
    function sync() {
      var y = window.pageYOffset || document.documentElement.scrollTop || 0;
      btn.classList.toggle('show', y > 320);
    }
    window.addEventListener('scroll', sync, { passive: true });
    document.addEventListener('scroll', sync, { passive: true, capture: true });
    window.addEventListener('resize', sync);
    btn.addEventListener('click', function () {
      try {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } catch (e) {
        window.scrollTo(0, 0);
      }
    });
    sync();
  }

  /* 切到「数据导出」标签时重放卡片与统计的入场动效 */
  function expReplayIn() {
    var cards = root.querySelectorAll('.exp-card');
    for (var i = 0; i < cards.length; i++) {
      cards[i].style.animation = 'none';
      cards[i].style.animationDelay = (i * 70) + 'ms';
      void cards[i].offsetWidth;
      cards[i].style.animation = '';
    }
    var stats = root.querySelectorAll('.exp-stat');
    for (var j = 0; j < stats.length; j++) {
      stats[j].style.animation = 'none';
      stats[j].style.animationDelay = (130 + j * 40) + 'ms';
      void stats[j].offsetWidth;
      stats[j].style.animation = '';
    }
    renderSummary(true);
  }

  function watchExportTab() {
    var view = document.getElementById('admin-view');
    if (!view || view.getAttribute('data-exp-watch') === '1') return;
    view.setAttribute('data-exp-watch', '1');
    var prev = view.getAttribute('data-tab');
    new MutationObserver(function () {
      var cur = view.getAttribute('data-tab');
      if (cur === 'export' && prev !== 'export') setTimeout(expReplayIn, 24);
      prev = cur;
    }).observe(view, { attributes: true, attributeFilter: ['data-tab'] });
  }

  function boot() {
    buildUI();
    buildOverviewUI();
    bindUI();
    initDefaults();
    bindNav();
    bindFab();
    bindOverviewHover();
    bindBackToTop();
    watchExportTab();
    renderJsonHint();

    // 若进入时管理页已可见（例如热重载后状态保留），先把默认标签与高亮块摆好
    if (!adminView.classList.contains('hidden')) {
      switchTab('record');
      scheduleThumb(true);
    }
    window.addEventListener('load', function () {
      if (!adminView.classList.contains('hidden')) scheduleThumb(true);
    });
    setTimeout(function () {
      if (!adminView.classList.contains('hidden')) scheduleThumb(true);
    }, 260);
  }

  /* 自检 / 调试入口：只暴露“构造 JSON”的能力，不影响任何 UI 行为 */
  if (typeof window !== 'undefined') {
    window.__WAGE_EXPORT__ = {
      allRecordsOf: allRecordsOf,
      buildAllJson: buildAllJson,
      jsonSourceNow: jsonSourceNow,
      renderJsonHint: renderJsonHint,
      exportAllJson: exportAllJson,
      chooseModal: chooseModal,
      refreshData: function () {
        if (state.loading) return Promise.resolve();
        state.loaded = false;
        state.error = null;
        return loadData();
      }
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

/* ============================================================
   二级页面（全屏遮罩）打开时收起深浅模式按钮
   ------------------------------------------------------------
   遮罩元素有动态创建的（计薪弹窗、确认框、发薪记录浮层），
   光靠 CSS 的 :has() 在这里盯不住，改用 MutationObserver 监听
   遮罩的显隐，命中就给 body 挂 ui-overlay-open，样式在 extra.css。
   ============================================================ */
(function initOverlayThemeGuard() {
  var SEL = [
    '#stg-modal.show',
    '#stg-confirm.show',
    '#login-overlay.show',
    '#cycle-total-overlay.show',
    '#detail-overlay.open',
    '#cycle-detail-overlay.open',
    '.pdh-mask.show'
  ].join(',');

  var last = null;

  function sync() {
    var on = false;
    try { on = !!document.querySelector(SEL); } catch (e) { on = false; }
    if (on === last) return;
    last = on;
    document.body.classList.toggle('ui-overlay-open', on);
    // 回到一级页面时，要是主题菜单还开着就一并收掉，免得悬在那里
    if (!on) {
      var menu = document.getElementById('theme-menu');
      if (menu && menu.classList.contains('show')) {
        menu.classList.remove('show');
        var sw = document.getElementById('theme-switcher');
        if (sw) sw.setAttribute('aria-expanded', 'false');
      }
    }
  }

  try {
    new MutationObserver(sync).observe(document.documentElement, {
      subtree: true, attributes: true, attributeFilter: ['class']
    });
  } catch (e) { /* 老浏览器没有 MutationObserver 就只跑一次 */ }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', sync);
  } else {
    sync();
  }
})();

/* ============================================================
   2026-11-27 迭代（六）
   ① 首页「出勤 / 累计工时 / 日均」整体是一个按钮 → 直接开本周期明细抽屉
   ② 首页「距发薪日」→ 展开/收起「下次发薪」卡片（默认收起，落卡动画）
   ③ 管理台头部两个按钮：按卡片真实矩形写行内坐标，桌面不再跑出框外
   ============================================================ */
(function initHomeAndHeadActions() {
  /* ---------- ② 距发薪日 ---------- */
  var payBtn = document.getElementById('qs-payday');
  var hint = document.getElementById('payday-hint');

  function setPayOpen(open) {
    paydayOpen = !!open;
    if (hint) {
      hint.style.display = '';
      hint.classList.toggle('show', paydayOpen);
    }
    if (payBtn) {
      payBtn.classList.toggle('is-open', paydayOpen);
      payBtn.setAttribute('aria-expanded', paydayOpen ? 'true' : 'false');
    }
  }
  window.__WAGE_SET_PAYDAY_OPEN__ = setPayOpen;

  if (payBtn) {
    payBtn.addEventListener('click', function () {
      // 还没有内容就先算一次（例如刚换设备、还没拉完配置）
      if (!hint || !hint.innerHTML.trim()) {
        try { renderPaydayHint(); } catch (e) { /* 忽略 */ }
      }
      if (!hint || !hint.innerHTML.trim()) {
        if (typeof showToast === 'function') showToast('还没有发薪记录，去设置页加一条');
        return;
      }
      setPayOpen(!paydayOpen);
      if (paydayOpen) {
        setTimeout(function () {
          try { hint.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) { /* 忽略 */ }
        }, 80);
      }
    });
  }

  /* ---------- ① 三项整体 → 本周期明细 ---------- */
  var trio = document.getElementById('qs-trio');
  if (trio) {
    trio.addEventListener('click', function () {
      var map = window.__WAGE_CYCLE_MAP__ || {};
      var range = getCycleRange(new Date());
      var key = formatDate(range.cycleStart) + ' ~ ' + formatDate(range.cycleEnd);
      var records = map[key] || [];
      if (!records.length) {
        if (typeof showToast === 'function') showToast('本周期还没有记录');
        return;
      }
      openCycleDetailPopup(key, records);
    });
  }

  /* ---------- ③ 管理台头部按钮：按卡片真实矩形对齐 ---------- */
  function syncHeadButtons() {
    var av = document.getElementById('admin-view');
    var back = document.querySelector('.btn-back.global-back');
    var sw = document.getElementById('theme-switcher');
    if (!av) return;

    var adminOn = !av.classList.contains('hidden') && document.body.classList.contains('admin-active');
    var compact = window.innerWidth < 1024;
    var gap = compact ? 14 : 18;
    var padTop = compact ? 22 : 34;

    var r = av.getBoundingClientRect();
    var valid = adminOn && r.width > 0;

    /* ---- 返回按钮 ---- */
    if (back) {
      if (valid) {
        back.style.setProperty('position', 'absolute', 'important');
        back.style.setProperty('left', Math.round(r.left + (window.scrollX || 0) + gap) + 'px', 'important');
        back.style.setProperty('top', Math.round(r.top + (window.scrollY || 0) + padTop) + 'px', 'important');
        back.style.setProperty('right', 'auto', 'important');
        back.style.setProperty('bottom', 'auto', 'important');
        back.style.setProperty('opacity', '1', 'important');
        back.style.removeProperty('visibility');
      } else if (!adminOn) {
        ['position', 'left', 'top', 'right', 'bottom', 'opacity'].forEach(function (k) {
          back.style.removeProperty(k);
        });
      }
    }

    /* ---- 深浅模式按钮（容器就是那颗 42px 的圆按钮）---- */
    if (sw) {
      if (valid) {
        sw.style.setProperty('position', 'absolute', 'important');
        sw.style.setProperty('left', 'auto', 'important');
        sw.style.setProperty('right', Math.round(window.innerWidth - r.right + gap) + 'px', 'important');
        sw.style.setProperty('top', Math.round(r.top + (window.scrollY || 0) + padTop) + 'px', 'important');
        sw.style.setProperty('bottom', 'auto', 'important');
        sw.style.setProperty('width', '42px', 'important');
        sw.style.setProperty('height', '42px', 'important');
        sw.style.setProperty('z-index', '906', 'important');
      } else if (!adminOn) {
        ['position', 'left', 'right', 'top', 'bottom', 'width', 'height', 'z-index'].forEach(function (k) {
          sw.style.removeProperty(k);
        });
      }
    }

    /* 坐标写完之后再让按钮露面（避免首帧停在「卡片外」的位置） */
    if (valid) document.body.classList.add('head-ready');
  }
  window.__WAGE_SYNC_HEAD_BUTTONS__ = syncHeadButtons;

  /* 兜底：万一首次同步因为布局还没稳定被跳过，900ms 后无条件让按钮露面 */
  setTimeout(function () { document.body.classList.add('head-ready'); }, 900);

  var rafId = 0;
  function schedule() {
    if (rafId) return;
    rafId = requestAnimationFrame(function () { rafId = 0; syncHeadButtons(); });
    // 页面切换有 padding/宽度的过渡，动画结束后再校一次
    clearTimeout(schedule.__t);
    schedule.__t = setTimeout(syncHeadButtons, 320);
  }

  window.addEventListener('resize', schedule);
  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('orientationchange', schedule);
  window.addEventListener('load', schedule);
  document.addEventListener('DOMContentLoaded', schedule);

  // 管理台显隐 / 切 tab 都会重排
  try {
    new MutationObserver(schedule).observe(document.body, {
      attributes: true, attributeFilter: ['class', 'data-admin-tab']
    });
    var avEl = document.getElementById('admin-view');
    if (avEl) {
      new MutationObserver(schedule).observe(avEl, {
        attributes: true, attributeFilter: ['class']
      });
    }
  } catch (e) { /* 老浏览器忽略 */ }

  schedule();
})();


/* ===================== settings.js ===================== */

/*!
 * settings.js —— 管理台「设置」页（v2：计薪方案卡片）
 *
 * 三块内容：
 *   1. 计薪方案：一家公司一张卡片，里面是一整套计薪口径。
 *      点卡片 → 应用 / 编辑 / 删除；空白处「＋」新建；每张卡片自带名字。
 *   2. 显示：应用名 / 页面标题 / 金额单位标签（改完即生效，不用点保存）。
 *   3. 发薪日：记下每次发薪的日期时间，按历史节奏推算下次（仅供参考）。
 *
 * 「应用」只切换"以后按哪套口径算、看哪套数据"，不会改动任何历史记录。
 * 配置全部存在本机 localStorage（js/config.js），不写数据库结构。
 */
(window.__WAGE_SETTINGS__ = (function () {
  'use strict';

  var root = null;
  var editingId = null;      // 正在编辑的卡片 id（null = 新建）
  var sheetSchemeId = null;  // 操作浮窗对应的卡片 id

  function $(id) { return document.getElementById(id); }

  function cfg() { return window.WageConfig ? WageConfig.get() : null; }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function todayStr() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function nowStr() {
    var d = new Date();
    return todayStr() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function money(n) { return '¥' + (Math.round(Number(n) * 100) / 100); }

  function currentSalaryOf(versions) {
    var d = todayStr();
    var list = (versions || []).slice().sort(function (a, b) { return String(a.from).localeCompare(String(b.from)); });
    var hit = list.length ? Number(list[0].monthlySalary) : 0;
    list.forEach(function (v) { if (String(v.from) <= d) hit = Number(v.monthlySalary); });
    return hit;
  }

  // 每条方案的记录条数（app.js 每次加载数据后回填，没有就显示「—」）
  function rowCountOf(schemeId) {
    var counts = window.__WAGE_ROW_COUNTS__;
    if (!counts || typeof counts !== 'object') return null;
    return Number(counts[schemeId] || 0);
  }

  /* ---------------- 页面结构 ---------------- */
  function build() {
    if (!root) return;
    var c = cfg();
    if (!c) {
      root.innerHTML = '<div class="stg-page"><p class="stg-sub">配置层未加载（js/config.js）</p></div>';
      return;
    }

    root.innerHTML =
      '<div class="stg-page">' +
        '<header class="stg-head">' +
          '<h2 class="stg-title">设置</h2>' +
          '<p class="stg-sub">每张卡片就是一套计薪口径（一家公司一张）。点卡片即可应用、编辑、删除；应用只影响之后的记录，历史一分不动。</p>' +
        '</header>' +

        '<section class="stg-card">' +
          '<div class="stg-card-head">' +
            '<h3 class="stg-card-title">计薪方案</h3>' +
            '<span class="stg-card-note">当前应用：<b id="stg-active-name">' + esc(c.activeSchemeName) + '</b></span>' +
          '</div>' +
          '<div class="stg-scheme-grid" id="stg-scheme-grid">' + schemeCards(c) + '</div>' +
          '<div class="stg-hint">卡片存在两个数据库里（LeanCloud + Supabase），换电脑/换浏览器打开看到的都是同一批。</div>' +
        '</section>' +

        '<section class="stg-card">' +
          '<h3 class="stg-card-title">显示</h3>' +
          '<div class="stg-grid">' +
            '<label class="stg-field"><span>应用名</span>' +
              '<input id="stg-app-name" class="stg-input" value="' + esc(c.appName) + '" placeholder="首页顶部显示的名称 · 留空则不显示"></label>' +
            '<label class="stg-field"><span>页面标题</span>' +
              '<input id="stg-doc-title" class="stg-input" value="' + esc(c.docTitle) + '"></label>' +
            '<label class="stg-field"><span>金额单位标签</span>' +
              '<input id="stg-unit-label" class="stg-input" value="' + esc(c.unitLabel) + '" placeholder="如 本期收入 / 时薪合计"></label>' +
          '</div>' +
          '<div class="stg-hint">改完立刻生效，不需要再点保存。</div>' +
        '</section>' +

        '<section class="stg-card">' +
          '<div class="stg-card-head">' +
            '<h3 class="stg-card-title">发薪日</h3>' +
            '<span class="stg-card-note">按历史节奏取中位推算 · 自动随卡片存云端</span>' +
          '</div>' +
          // 可以补记以前的发薪日：选好日期时间再点添加
          '<div class="stg-payday-add">' +
            '<input type="datetime-local" id="stg-payday-at" class="stg-input" aria-label="发薪日期时间">' +
            '<button type="button" class="stg-btn primary sm" id="stg-payday-add">添加这条</button>' +
            '<button type="button" class="stg-btn ghost sm" id="stg-payday-now">现在发薪</button>' +
          '</div>' +
          '<div class="stg-payday" id="stg-payday-box">' + paydayBox() + '</div>' +
        '</section>' +

        '<section class="stg-card">' +
          '<div class="stg-card-head">' +
            '<h3 class="stg-card-title">录入模板</h3>' +
            '<span class="stg-card-note">每个班次各一份 · 随卡片存云端</span>' +
          '</div>' +
          '<div class="stg-tpl-list" id="stg-tpl-list">' + tplCards() + '</div>' +
          '<div class="stg-tpl-actions">' +
            '<button type="button" class="stg-btn ghost sm" id="stg-tpl-clear">清空全部模板</button>' +
          '</div>' +
          '<div class="stg-hint">' +
            '保存一条记录时，会把这次的上班 / 下班时间、饭点、备注记到对应班次（早班 / 中班 / 晚班 / 拼班）。' +
            '之后每次进管理台、或在记录页选中该班次，都会自动填好这些内容，不用重复敲。' +
            '一个班次只留一份，新一次保存的内容不同才覆盖，完全相同不会动。' +
          '</div>' +
        '</section>' +

        '<section class="stg-card">' +
          '<h3 class="stg-card-title">数据与登录</h3>' +
          '<div class="stg-btn-row">' +
            '<button type="button" class="stg-btn ghost" id="stg-logout">清除免密登录（30 天）</button>' +
            '<button type="button" class="stg-btn danger" id="stg-reset">恢复默认参数</button>' +
          '</div>' +
          '<div class="stg-hint">卡片和发薪记录会自动存到云端（每次改动即时同步，换设备打开自动拉取）；应用名 / 录入模板只在本机。</div>' +
        '</section>' +
      '</div>';

    bind();
  }

  // 卡片操作小菜单：跟着点击的位置弹出来（不再贴屏幕底部），所以只需要一层透明
  // 点穿用的遮罩来接收「点到外面就关掉」
  function ensureSheet() {
    var sheet = $('stg-sheet');
    if (sheet) return sheet;
    sheet = document.createElement('div');
    sheet.className = 'stg-sheet-mask pop';
    sheet.id = 'stg-sheet';
    sheet.setAttribute('aria-hidden', 'true');
    sheet.innerHTML =
      '<div class="stg-sheet" id="stg-sheet-panel">' +
        '<div class="stg-sheet-title" id="stg-sheet-title"></div>' +
        '<button type="button" class="stg-sheet-item" data-sheet-act="apply">应用</button>' +
        '<button type="button" class="stg-sheet-item" data-sheet-act="edit">编辑</button>' +
        '<button type="button" class="stg-sheet-item danger" data-sheet-act="delete">删除</button>' +
      '</div>';
    document.body.appendChild(sheet);
    return sheet;
  }

  // 卡片内容编辑：居中弹窗（原来是插在卡片下面的内联表单，容易和别的卡片内容混在一起）
  function ensureEditorModal() {
    var mask = $('stg-modal');
    if (mask) return mask;
    mask = document.createElement('div');
    mask.className = 'stg-modal-mask';
    mask.id = 'stg-modal';
    mask.setAttribute('aria-hidden', 'true');
    mask.innerHTML = '<div class="stg-modal" role="dialog" aria-modal="true">' +
      '<div class="stg-modal-head">' +
        '<h3 class="stg-modal-title" id="stg-modal-title">新增方案</h3>' +
        '<button type="button" class="stg-modal-close" id="stg-modal-close" aria-label="关闭">×</button>' +
      '</div>' +
      '<div class="stg-modal-body" id="stg-modal-body"></div>' +
    '</div>';
    document.body.appendChild(mask);
    // 点弹窗外面的灰底也能关掉，不用非找 × 
    mask.addEventListener('click', function (e) { if (e.target === mask) closeEditor(); });
    return mask;
  }

  function schemeCards(c) {
    var list = WageConfig.schemes();
    var cards = list.map(function (s) {
      var active = s.id === c.activeSchemeId;
      var n = rowCountOf(s.id);
      var main = s.salaryMode === 'daily'
        ? money(s.daySalary) + ' / 天'
        : money(currentSalaryOf(s.salaryVersions)) + ' / 月';
      var sub = s.salaryMode === 'daily'
        ? '日结'
        : '计时 · ' + s.standardHours + ' 小时/月';
      return '<button type="button" class="stg-scheme ' + (active ? 'is-active' : '') + '" data-scheme-id="' + esc(s.id) + '">' +
        (active ? '<span class="stg-scheme-badge">使用中</span>' : '') +
        '<span class="stg-scheme-name">' + esc(s.name) + '</span>' +
        '<span class="stg-scheme-main">' + main + '</span>' +
        '<span class="stg-scheme-sub">' + sub + '</span>' +
        '<span class="stg-scheme-meta">' +
          (n === null ? '—' : n + ' 条记录') +
          ' · ' + s.cycleStartDay + ' 号起算' +
        '</span>' +
      '</button>';
    }).join('');

    // 末尾永远留一张「＋」卡片：新建 = 点它，不用先找按钮
    return cards +
      '<button type="button" class="stg-scheme add" id="stg-scheme-add">' +
        '<span class="stg-scheme-plus">＋</span>' +
        '<span class="stg-scheme-addtext">新增计薪方案</span>' +
      '</button>';
  }

  function paydayBox() {
    var g = WageConfig.nextPaydayGuess();
    var list = WageConfig.paydayList();
    var guessHtml = '';
    if (g) {
      var d = new Date(g.at.replace(' ', 'T'));
      var md = (d.getMonth() + 1) + '月' + d.getDate() + '日 ' +
        String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      var today = new Date(); today.setHours(0, 0, 0, 0);
      var days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - today.getTime()) / 86400000);
      guessHtml =
        '<div class="stg-payday-guess">' +
          '<span class="stg-payday-next">下次发薪 约 ' + esc(md) + '</span>' +
          (days >= 0 ? '<span class="stg-payday-in">还有 ' + days + ' 天</span>' : '') +
          '<span class="stg-payday-tip">按 ' + g.samples + ' 次记录取中位推算 · 仅供参考</span>' +
        '</div>';
    } else {
      guessHtml = '<div class="stg-payday-guess empty">还没有发薪记录，记两次以上就能推算出节奏（仅供参考）</div>';
    }

    var asc = WageConfig.paydayList();
    var rows = asc.slice(-6).reverse().map(function (p, idx) {
      var i = asc.length - 1 - idx;
      var gap = null;
      if (i > 0) {
        var d1 = new Date(String(asc[i - 1].at).replace(' ', 'T'));
        var d2 = new Date(String(p.at).replace(' ', 'T'));
        if (!isNaN(d1.getTime()) && !isNaN(d2.getTime())) {
          gap = Math.round((new Date(d2.getFullYear(), d2.getMonth(), d2.getDate()).getTime()
            - new Date(d1.getFullYear(), d1.getMonth(), d1.getDate()).getTime()) / 86400000);
        }
      }
      return '<div class="stg-payday-row' + (idx === 0 ? ' is-latest' : '') + '">' +
        '<span class="stg-payday-at">' + esc(p.at) +
          (idx === 0 ? '<b class="stg-payday-now">最近</b>' : '') + '</span>' +
        (gap !== null && gap >= 0 ? '<span class="stg-payday-gap">隔 ' + gap + ' 天</span>' : '') +
        '<button type="button" class="stg-payday-del" data-payday-at="' + esc(p.at) + '" data-payday-id="' + esc(p.id) + '">删除</button>' +
      '</div>';
    }).join('');

    return guessHtml + (rows ? '<div class="stg-payday-list">' + rows + '</div>' : '');
  }

  function tplText(tpl) {
    if (!tpl || !tpl.shift) return '暂无模板（保存一条记录后自动生成）';
    var parts = [tpl.shift];
    if (tpl.start || tpl.end) parts.push((tpl.start || '--:--') + '-' + (tpl.end || '--:--'));
    if (tpl.mealStart) parts.push('饭点 ' + tpl.mealStart + (tpl.mealEnd ? '-' + tpl.mealEnd : ''));
    return esc(parts.join(' · '));
  }

  // 班次顺序固定，没模板的也占一格（灰着显示「还没记过」），一眼看出哪天缺模板
  var TPL_SHIFTS = ['早班', '中班', '晚班', '拼班'];

  function tplCards() {
    var all = (WageConfig && WageConfig.templates) ? (WageConfig.templates() || {}) : {};
    var known = TPL_SHIFTS.slice();
    // 用户自己起过别的班次名，也一并列出来
    Object.keys(all).forEach(function (k) { if (known.indexOf(k) === -1) known.push(k); });

    return known.map(function (shift) {
      var t = all[shift];
      if (!t) {
        return '<div class="stg-tpl-card is-empty">' +
          '<div class="stg-tpl-card-top">' +
            '<span class="stg-tpl-shift">' + esc(shift) + '</span>' +
            '<span class="stg-tpl-state">还没记过</span>' +
          '</div>' +
          '<div class="stg-tpl-card-body">保存一条「' + esc(shift) + '」记录后自动生成</div>' +
        '</div>';
      }
      var timeTxt = (t.start || t.end) ? ((t.start || '--:--') + ' → ' + (t.end || '--:--')) : '时间未填';
      var mealTxt = t.mealStart ? ('饭点 ' + t.mealStart + (t.mealEnd ? '–' + t.mealEnd : '')) : '饭点未填';
      return '<div class="stg-tpl-card">' +
        '<div class="stg-tpl-card-top">' +
          '<span class="stg-tpl-shift">' + esc(shift) + '</span>' +
          '<button type="button" class="stg-tpl-del" data-tpl-del="' + esc(shift) + '" aria-label="删除该模板">删除</button>' +
        '</div>' +
        '<div class="stg-tpl-card-body">' +
          '<div class="stg-tpl-line">' + esc(timeTxt) + '</div>' +
          '<div class="stg-tpl-line">' + esc(mealTxt) + '</div>' +
          (t.remark ? '<div class="stg-tpl-remark">备注：' + esc(t.remark) + '</div>' : '') +
        '</div>' +
      '</div>';
    }).join('');
  }

  // 删掉某一个班次的模板（其余保留）
  function removeShiftTemplate(shift) {
    var all = (WageConfig.templates ? WageConfig.templates() : {}) || {};
    if (!(shift in all)) return;
    delete all[shift];
    WageConfig.save({ templates: all });
    // 记住的「上次班次」正好是这个班次时一起忘掉，免得下次预选了个没模板的空班次
    var cur = (WageConfig.get().template || {}).shift || '';
    if (cur === shift) { WageConfig.save({ template: {} }); }
    if (window.WageSchemeSync && WageSchemeSync.pushSoon) { try { WageSchemeSync.pushSoon(); } catch (e) {} }
  }

  /* ---------------- 卡片编辑（居中弹窗）---------------- */
  function openEditor(id) {
    var mask = ensureEditorModal();
    var host = $('stg-modal-body');
    if (!mask || !host) return;
    closeSheet();
    editingId = id || null;
    var schemes = WageConfig.schemes();
    var s = null;
    if (id) schemes.forEach(function (x) { if (x.id === id) s = x; });
    if (!s) {
      s = {
        id: '', name: '新方案', note: '',
        salaryMode: 'hourly',
        daySalary: 150, standardHours: 208,
        salaryVersions: [{ from: todayStr(), monthlySalary: 2900 }],
        cycleStartDay: 26, targetAmount: 2900,
        lateAllowance: [{ hour: 21, amount: 15 }, { hour: 22, amount: 20 }, { hour: 23, amount: 25 }]
      };
    }
    var curSalary = currentSalaryOf(s.salaryVersions);

    var allowRows = (s.lateAllowance || []).map(function (it, i) {
      return '<div class="stg-inline" data-allow-row="' + i + '">' +
        '<input type="number" class="stg-input" data-allow-hour="' + i + '" min="0" max="24" step="1" value="' + esc(it.hour) + '">' +
        '<span class="stg-unit">点下班 →</span>' +
        '<input type="number" class="stg-input" data-allow-amount="' + i + '" min="0" step="1" value="' + esc(it.amount) + '">' +
        '<span class="stg-unit">元</span>' +
        '</div>';
    }).join('') +
      '<button type="button" class="stg-btn ghost sm" id="stg-allow-add">＋ 加一档</button>';

    host.innerHTML =
      '<div class="stg-editor-inner">' +
        '<div class="stg-grid">' +
          '<label class="stg-field stg-field-wide"><span>卡片名称（建议写公司/岗位）</span>' +
            '<input id="stg-s-name" class="stg-input" maxlength="24" value="' + esc(s.name) + '" placeholder="如 A 公司 / 夜班岗"></label>' +
          '<label class="stg-field stg-field-wide"><span>计薪方式</span>' +
            '<select id="stg-s-mode" class="stg-input">' +
              '<option value="hourly"' + (s.salaryMode === 'hourly' ? ' selected' : '') + '>计时（月薪 ÷ 月工时 × 工时）</option>' +
              '<option value="daily"' + (s.salaryMode === 'daily' ? ' selected' : '') + '>日结（出勤一天固定金额）</option>' +
            '</select></label>' +
          '<label class="stg-field" id="stg-s-monthly-field"><span>月薪</span>' +
            '<input id="stg-s-monthly" class="stg-input" type="number" min="0" step="1" value="' + esc(curSalary || 0) + '"></label>' +
          '<label class="stg-field" id="stg-s-hours-field"><span>月标准工时</span>' +
            '<input id="stg-s-hours" class="stg-input" type="number" min="1" step="1" value="' + esc(s.standardHours) + '"></label>' +
          '<label class="stg-field" id="stg-s-day-field"><span>日薪</span>' +
            '<input id="stg-s-day" class="stg-input" type="number" min="0" step="1" value="' + esc(s.daySalary) + '"></label>' +
          '<label class="stg-field"><span>周期起始日（1-31）</span>' +
            '<input id="stg-s-cycle" class="stg-input" type="number" min="1" max="31" step="1" value="' + esc(s.cycleStartDay) + '"></label>' +
          '<label class="stg-field"><span>工资进度目标</span>' +
            '<input id="stg-s-target" class="stg-input" type="number" min="0" step="1" value="' + esc(s.targetAmount) + '"></label>' +
          '<label class="stg-field stg-field-wide"><span>备注（可空）</span>' +
            '<input id="stg-s-note" class="stg-input" maxlength="60" value="' + esc(s.note) + '"></label>' +
        '</div>' +
        '<div class="stg-field-label">晚班补贴（按下班整点匹配）</div>' +
        '<div class="stg-allow-list" id="stg-s-allow">' + allowRows + '</div>' +
        '<div class="stg-hint">月薪改动会新增一条「今天生效」的版本，历史记录仍按当时的月薪计算。周期起始日 26 = 本月 26 日至次月 25 日。</div>' +
        '<div class="stg-btn-row">' +
          '<button type="button" class="stg-btn primary" id="stg-s-save">保存方案</button>' +
          '<button type="button" class="stg-btn ghost" id="stg-s-cancel">取消</button>' +
          '<button type="button" class="stg-btn ghost" id="stg-s-apply">保存并应用</button>' +
        '</div>' +
      '</div>';

    var maskEl = $('stg-modal');
    var titleEl = $('stg-modal-title');
    if (titleEl) titleEl.textContent = id ? ('编辑方案 · ' + (s.name || '')) : '新增计薪方案';
    if (maskEl) {
      maskEl.classList.add('show');
      maskEl.setAttribute('aria-hidden', 'false');
      document.body.classList.add('stg-modal-open');
      // 桌面端页面滚动发生在 html 上，光锁 body 挡不住，两个一起锁
      document.documentElement.classList.add('stg-modal-open');
      guardMaskScroll(maskEl);
      // 焦点直接进弹窗：键盘和读屏用户不会停在刚被隐藏的卡片菜单上
      var closeBtn = $('stg-modal-close');
      if (closeBtn && typeof closeBtn.focus === 'function') {
        try { closeBtn.focus({ preventScroll: true }); } catch (e) { try { closeBtn.focus(); } catch (e2) {} }
      }
    }

    var modeSel = $('stg-s-mode');
    function syncMode() {
      var daily = modeSel && modeSel.value === 'daily';
      var mf = $('stg-s-monthly-field'), hf = $('stg-s-hours-field'), df = $('stg-s-day-field');
      if (mf) mf.style.display = daily ? 'none' : '';
      if (hf) hf.style.display = daily ? 'none' : '';
      if (df) df.style.display = daily ? '' : 'none';
    }
    modeSel && modeSel.addEventListener('change', syncMode);
    syncMode();

    $('stg-allow-add') && $('stg-allow-add').addEventListener('click', function () {
      var listEl = $('stg-s-allow');
      var idx = listEl.querySelectorAll('[data-allow-row]').length;
      var row = document.createElement('div');
      row.className = 'stg-inline';
      row.setAttribute('data-allow-row', String(idx));
      row.innerHTML = '<input type="number" class="stg-input" data-allow-hour="' + idx + '" min="0" max="24" step="1" value="22">' +
        '<span class="stg-unit">点下班 →</span>' +
        '<input type="number" class="stg-input" data-allow-amount="' + idx + '" min="0" step="1" value="20">' +
        '<span class="stg-unit">元</span>';
      listEl.insertBefore(row, this);
    });

    $('stg-s-cancel') && $('stg-s-cancel').addEventListener('click', closeEditor);
    $('stg-s-save') && $('stg-s-save').addEventListener('click', function () { saveScheme(s, false); });
    $('stg-s-apply') && $('stg-s-apply').addEventListener('click', function () { saveScheme(s, true); });
    $('stg-modal-close') && $('stg-modal-close').addEventListener('click', closeEditor);

    // 弹窗里滚到顶部，长内容从头看
    var modalBody = $('stg-modal-body');
    if (modalBody) modalBody.scrollTop = 0;
  }

  function closeEditor() {
    var mask = $('stg-modal');
    // 焦点还留在弹窗里时立刻 aria-hidden，控制台会报 "aria-hidden on a focused element"
    if (document.activeElement && mask && mask.contains(document.activeElement)) {
      try { document.activeElement.blur(); } catch (e) {}
    }
    if (mask) { mask.classList.remove('show'); mask.setAttribute('aria-hidden', 'true'); }
    document.body.classList.remove('stg-modal-open');
    document.documentElement.classList.remove('stg-modal-open');
    var body = $('stg-modal-body');
    if (body) body.innerHTML = '';
    editingId = null;
  }

  function saveScheme(base, applyAfter) {
    var name = (($('stg-s-name') || {}).value || '').trim();
    var mode = ($('stg-s-mode') || {}).value || 'hourly';
    var monthly = Number(($('stg-s-monthly') || {}).value || 0);
    var stdHours = Number(($('stg-s-hours') || {}).value || 0);
    var daySalary = Number(($('stg-s-day') || {}).value || 0);
    var cycle = Number(($('stg-s-cycle') || {}).value || 26);
    var target = Number(($('stg-s-target') || {}).value || 0);
    var note = (($('stg-s-note') || {}).value || '').trim();

    if (!name) { tip('给这张卡片起个名字（比如公司名）'); return; }
    if (mode === 'hourly' && stdHours <= 0) { tip('月标准工时必须大于 0'); return; }
    if (mode === 'hourly' && monthly <= 0) { tip('月薪必须大于 0'); return; }
    if (cycle < 1 || cycle > 31) { tip('周期起始日需要在 1-31 之间'); return; }

    // 月薪版本：只有真的变了才追加「今天生效」的一条，历史不受影响
    var versions = (base.salaryVersions || []).slice();
    var today = todayStr();
    var cur = currentSalaryOf(versions);
    if (mode === 'hourly' && monthly !== cur) {
      var sameDay = versonsFind(versions, today);
      if (sameDay) sameDay.monthlySalary = monthly;
      else versions.push({ from: today, monthlySalary: monthly });
    }

    var allowance = [];
    Array.prototype.forEach.call(document.querySelectorAll('[data-allow-hour]'), function (input) {
      var i = input.getAttribute('data-allow-hour');
      var amtEl = document.querySelector('[data-allow-amount="' + i + '"]');
      allowance.push({ hour: Number(input.value || 0), amount: Number(amtEl ? amtEl.value : 0) });
    });

    var id = WageConfig.saveScheme({
      id: base.id || '',
      name: name,
      note: note,
      salaryMode: mode,
      daySalary: daySalary || 150,
      standardHours: stdHours || 208,
      salaryVersions: versions,
      cycleStartDay: cycle,
      targetAmount: target || (mode === 'hourly' ? monthly : daySalary * 22) || 2900,
      lateAllowance: allowance
    });

    if (applyAfter) {
      WageConfig.setActiveScheme(id);
      closeEditor();
      syncThenReload('已应用「' + name + '」，正在切换账本…');
      return;
    }
    closeEditor();
    build();
    // 改的是「当前应用」的卡片：数字口径变了，直接把记录页一起重算
    if (id === WageConfig.get().activeSchemeId) {
      syncThenReload('方案已保存，正在按新口径重算…');
      return;
    }
    syncSoon();
    tip('方案已保存');
  }

  // 把卡片写回云端，再刷新页面（保证别处打开时看到的是最新那批卡片）
  function syncThenReload(msg) {
    var done = false;
    function go() {
      if (done) return;
      done = true;
      reloadPage(msg);
    }
    try {
      if (window.WageSchemeSync && typeof WageSchemeSync.push === 'function') {
        WageSchemeSync.push().then(go, go);
        setTimeout(go, 2000);   // 云端慢/离线也不能卡住界面
      } else {
        go();
      }
    } catch (e) { go(); }
  }

  function syncSoon() {
    try {
      if (window.WageSchemeSync && typeof WageSchemeSync.pushSoon === 'function') WageSchemeSync.pushSoon();
    } catch (e) { /* 同步失败不影响本地使用 */ }
  }

  function versonsFind(list, day) {
    var hit = null;
    (list || []).forEach(function (v) { if (String(v.from) === day) hit = v; });
    return hit;
  }

  /* ---------------- 卡片操作小菜单（跟随点击位置）---------------- */
  function openSheet(id, pos) {
    var sheet = $('stg-sheet');
    var panel = $('stg-sheet-panel');
    if (!sheet || !panel) return;
    sheetSchemeId = id;
    var s = null;
    WageConfig.schemes().forEach(function (x) { if (x.id === id) s = x; });
    var titleEl = $('stg-sheet-title');
    if (titleEl) titleEl.textContent = s ? s.name : '';

    sheet.classList.add('show');
    sheet.setAttribute('aria-hidden', 'false');

    // 先显示再量尺寸：菜单宽度跟着内容走，量完再夹到视口里，保证不越界
    panel.style.left = '0px';
    panel.style.top = '0px';
    var w = panel.offsetWidth || 180;
    var h = panel.offsetHeight || 160;
    var gap = 8;
    var vw = window.innerWidth;
    var vh = window.innerHeight;

    var x, y;
    if (pos && isFinite(pos.x) && isFinite(pos.y)) {
      // 优先把菜单的左下角贴在手指/鼠标位置，靠近边缘时自动翻到另一侧
      x = pos.x + gap;
      y = pos.y + gap;
      if (x + w > vw - gap) x = pos.x - w - gap;
      if (y + h > vh - gap) y = pos.y - h - gap;
    } else {
      x = (vw - w) / 2;
      y = (vh - h) / 2;
    }
    x = Math.max(gap, Math.min(x, vw - w - gap));
    y = Math.max(gap, Math.min(y, vh - h - gap));

    panel.style.left = Math.round(x) + 'px';
    panel.style.top = Math.round(y) + 'px';
  }

  function closeSheet() {
    var sheet = $('stg-sheet');
    if (sheet) {
      // 焦点还在菜单里的按钮上就立刻 aria-hidden，浏览器会报
      // "Blocked aria-hidden on an element because its descendant retained focus"
      var ae = document.activeElement;
      if (ae && sheet.contains(ae) && typeof ae.blur === 'function') {
        try { ae.blur(); } catch (e) {}
      }
      sheet.classList.remove('show');
      sheet.setAttribute('aria-hidden', 'true');
    }
    sheetSchemeId = null;
  }

  function handleSheet(action) {
    var id = sheetSchemeId;
    closeSheet();
    if (!id) return;

    if (action === 'apply') {
      if (id === WageConfig.get().activeSchemeId) { tip('已经是当前使用的方案'); return; }
      WageConfig.setActiveScheme(id);
      syncThenReload('已切换计薪方案，正在刷新…');
      return;
    }
    if (action === 'edit') {
      openEditor(id);
      return;
    }
    if (action === 'delete') {
      if (WageConfig.schemes().length <= 1) {
        tip('至少要保留一张方案卡片');
        return;
      }
      var n = rowCountOf(id);
      if (n === null) {
        uiConfirm({
          title: '数据还没加载完',
          desc: '现在无法确认「' + schemeName(id) + '」下有没有记录，仍要删除吗？',
          okText: '仍要删除',
          danger: true,
          onOk: function () { doRemoveScheme(id); }
        });
        return;
      }
      if (n > 0) {
        uiConfirm({
          title: '这张卡片下有 ' + n + ' 条记录',
          desc: '「' + schemeName(id) + '」下的记录删掉卡片后在界面上就看不到了（数据还在库里）。建议留作历史账本，或先导出。',
          okText: '我知道了',
          cancelText: null,
          danger: false
        });
        return;
      }
      uiConfirm({
        title: '删除方案「' + schemeName(id) + '」？',
        desc: '该卡片下没有记录，删除不会影响任何工时工资数据，也不会改动其他卡片。',
        okText: '删除',
        danger: true,
        onOk: function () { doRemoveScheme(id); }
      });
    }
  }

  function doRemoveScheme(id) {
    WageConfig.removeScheme(id);
    syncSoon();
    build();
    window.__WAGE_REFRESH_LIST__ && window.__WAGE_REFRESH_LIST__();
    tip('方案已删除');
  }

  function schemeName(id) {
    var name = '';
    WageConfig.schemes().forEach(function (s) { if (s.id === id) name = s.name; });
    return name;
  }

  /* ---------------- 弹窗滚动守卫 ----------------
     弹窗打开后，遮罩空白处滚轮/手指上下滑不再带动底层页面；
     弹窗内部（stg-modal-body）自己还能正常滚。
     注：body/html 的 overflow 锁已经兜了一层，这里再挡一次“滚动链”，双保险。 */
  function guardMaskScroll(mask) {
    if (!mask || mask.__scrollGuard) return;
    mask.__scrollGuard = true;
    function insideScrollable(target) {
      var body = document.getElementById('stg-modal-body');
      if (!body || !body.contains(target)) return false;
      return body.scrollHeight > body.clientHeight + 2;
    }
    mask.addEventListener('wheel', function (e) {
      if (insideScrollable(e.target)) return;
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    mask.addEventListener('touchmove', function (e) {
      if (insideScrollable(e.target)) return;
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
  }

  /* ---------------- 自定义确认弹窗（替换浏览器原生 confirm）---------------- */
  var confirmCb = null;

  function ensureConfirm() {
    var mask = $('stg-confirm');
    if (mask) return mask;
    mask = document.createElement('div');
    mask.id = 'stg-confirm';
    mask.className = 'stg-modal-mask stg-confirm-mask';
    mask.setAttribute('aria-hidden', 'true');
    mask.innerHTML =
      '<div class="stg-confirm" role="alertdialog" aria-modal="true">' +
        '<div class="stg-confirm-head">' +
          '<span class="stg-confirm-icon" id="stg-confirm-icon">!</span>' +
          '<div class="stg-confirm-texts">' +
            '<h3 class="stg-confirm-title" id="stg-confirm-title">确认操作？</h3>' +
            '<p class="stg-confirm-desc" id="stg-confirm-desc"></p>' +
          '</div>' +
        '</div>' +
        '<div class="stg-confirm-actions">' +
          '<button type="button" class="stg-btn ghost" id="stg-confirm-cancel">取消</button>' +
          '<button type="button" class="stg-btn danger" id="stg-confirm-ok">确定</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(mask);
    return mask;
  }

  function closeConfirm() {
    var mask = $('stg-confirm');
    if (mask) {
      // 同上：别让焦点留在要隐藏的容器里
      var ae = document.activeElement;
      if (ae && mask.contains(ae) && typeof ae.blur === 'function') {
        try { ae.blur(); } catch (e) {}
      }
      mask.classList.remove('show');
      mask.setAttribute('aria-hidden', 'true');
    }
    confirmCb = null;
  }

  function uiConfirm(opts) {
    var o = opts || {};
    var mask = ensureConfirm();
    var icon = $('stg-confirm-icon');
    if (icon) {
      icon.className = 'stg-confirm-icon ' + (o.danger ? 'danger' : 'warn');
      icon.textContent = o.danger ? '!' : '?';
    }
    $('stg-confirm-title').textContent = o.title || '确认操作？';
    var desc = $('stg-confirm-desc');
    desc.textContent = o.desc || '';
    desc.style.display = o.desc ? '' : 'none';
    var cancel = $('stg-confirm-cancel');
    cancel.style.display = (o.cancelText === null) ? 'none' : '';
    cancel.textContent = o.cancelText || '取消';
    var ok = $('stg-confirm-ok');
    ok.textContent = o.okText || '确定';
    ok.classList.toggle('danger', !!o.danger);
    ok.classList.toggle('primary', !o.danger);

    confirmCb = { onOk: o.onOk, onCancel: o.onCancel };
    mask.classList.add('show');
    mask.setAttribute('aria-hidden', 'false');

    ok.onclick = function () {
      var cb = confirmCb;
      closeConfirm();
      if (cb && cb.onOk) cb.onOk();
    };
    cancel.onclick = function () {
      var cb = confirmCb;
      closeConfirm();
      if (cb && cb.onCancel) cb.onCancel();
    };
    mask.onclick = function (e) {
      if (e.target !== mask) return;
      var cb = confirmCb;
      closeConfirm();
      if (cb && cb.onCancel) cb.onCancel();
    };
  }

  /* ---------------- 交互绑定 ---------------- */
  function bind() {
    var grid = $('stg-scheme-grid');
    if (grid) {
      grid.addEventListener('click', function (e) {
        var addBtn = e.target.closest ? e.target.closest('#stg-scheme-add') : null;
        if (addBtn) { openEditor(null); return; }
        var card = e.target.closest ? e.target.closest('[data-scheme-id]') : null;
        if (card) openSheet(card.getAttribute('data-scheme-id'), { x: e.clientX, y: e.clientY });
      });
    }

    var sheet = ensureSheet();
    if (sheet && !sheet.__bound) {
      sheet.__bound = true;
      sheet.addEventListener('click', function (e) {
        if (e.target === sheet) { closeSheet(); return; }
        var btn = e.target.closest ? e.target.closest('[data-sheet-act]') : null;
        if (!btn) return;
        var act = btn.getAttribute('data-sheet-act');
        if (act === 'cancel') { closeSheet(); return; }
        handleSheet(act);
      });
    }

    // 品牌三项：改完即存、即生效，少一次点击
    [['stg-app-name', 'appName', function (v) {
      setHomeTitle(v);   // 允许留空：首页顶部那行直接收起来
    }],
     ['stg-doc-title', 'docTitle', function (v) { document.title = v; }],
     ['stg-unit-label', 'unitLabel', function (v) {
       var el = $('total-wage-label');
       if (el) el.textContent = v;
     }]].forEach(function (row) {
      var el = $(row[0]);
      if (!el) return;
      el.addEventListener('change', function () {
        var v = String(el.value || '').trim();
        // 应用名允许清空（用来把首页那行标题藏掉）；其余三项清空就当没改
        if (!v && row[1] !== 'appName') { el.value = (cfg()[row[1]] || ''); return; }
        WageConfig.save({ [row[1]]: v });
        row[2](v);
        if (window.WageSchemeSync && WageSchemeSync.pushSoon) { try { WageSchemeSync.pushSoon(); } catch (e) {} }
        tip(v ? ('已更新：' + v) : '首页标题已隐藏');
      });
    });

    // 发薪日：既能记「现在」，也能补记以前任意一个日期时间
    function addPayday(at) {
      if (!WageConfig.paydayAdd({ at: at })) { tip('时间格式不对，请重新选择日期和时间'); return false; }
      var box = $('stg-payday-box');
      if (box) { box.__bound = true; box.innerHTML = paydayBox(); }
      syncSoon();   // 发薪记录也跟着卡片一起同步到云端
      window.__WAGE_REFRESH_PAYDAY__ && window.__WAGE_REFRESH_PAYDAY__();
      return true;
    }

    var atInput = $('stg-payday-at');
    if (atInput && !atInput.value) atInput.value = nowStr().replace(' ', 'T');

    $('stg-payday-now') && $('stg-payday-now').addEventListener('click', function () {
      if (addPayday(nowStr())) tip('已记下：现在发薪');
    });

    $('stg-payday-add') && $('stg-payday-add').addEventListener('click', function () {
      var v = $('stg-payday-at') ? $('stg-payday-at').value : '';
      if (!v || v.length < 16) { tip('先选一个发薪的日期和时间'); return; }
      var at = String(v).replace('T', ' ').slice(0, 16);
      if (addPayday(at)) tip('已添加 ' + at);
    });

    bindPayday();

    $('stg-tpl-clear') && $('stg-tpl-clear').addEventListener('click', function () {
      var all = (WageConfig.templates ? WageConfig.templates() : {}) || {};
      if (!Object.keys(all).length) { tip('现在还没有模板'); return; }
      uiConfirm({
        danger: true,
        title: '清空全部录入模板？',
        desc: '四个班次记下的时间、饭点、备注都会清掉，之后要重新保存记录才会再生成。只影响录入默认值，不影响任何记录和工资。',
        okText: '清空',
        onOk: function () {
          WageConfig.clearTemplates();
          if (window.WageSchemeSync && WageSchemeSync.pushSoon) { try { WageSchemeSync.pushSoon(); } catch (e) {} }
          build();
          tip('模板已清空');
        }
      });
    });

    // 单个班次删除：只删这一份，其余班次保留
    root.querySelectorAll('[data-tpl-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var shift = btn.getAttribute('data-tpl-del');
        removeShiftTemplate(shift);
        build();
        tip(shift + ' 模板已删除');
      });
    });

    $('stg-logout') && $('stg-logout').addEventListener('click', function () {
      try { localStorage.removeItem('wageAdminAt'); localStorage.removeItem('isAdminLoggedIn'); } catch (e) { /* 忽略 */ }
      tip('免密登录已清除，下次进管理台需要输密码');
    });

    $('stg-reset') && $('stg-reset').addEventListener('click', function () {
      uiConfirm({
        title: '恢复默认参数？',
        desc: '自定义的方案、应用名、发薪记录都会清掉（云端工时记录不受影响，之后可以重新同步卡片）。',
        okText: '恢复默认',
        danger: true,
        onOk: function () {
          WageConfig.reset();
          reloadPage('已恢复默认，正在刷新…');
        }
      });
    });
  }

  function bindPayday() {
    var box = $('stg-payday-box');
    if (!box || box.__bound) return;
    box.__bound = true;
    box.addEventListener('click', function (e) {
      var btn = e.target.closest ? (e.target.closest('[data-payday-at]') || e.target.closest('[data-payday-id]')) : null;
      if (!btn) return;
      WageConfig.paydayRemove(btn.getAttribute('data-payday-at') || btn.getAttribute('data-payday-id'));
      box.innerHTML = paydayBox();
      syncSoon();
      window.__WAGE_REFRESH_PAYDAY__ && window.__WAGE_REFRESH_PAYDAY__();
    });
  }

  function tip(text) {
    var el = $('stg-save-tip');
    if (!el) {
      // 设置页没有底部保存条了，用一次性小提示代替
      var t = document.createElement('div');
      t.className = 'stg-toast';
      t.textContent = text;
      document.body.appendChild(t);
      setTimeout(function () { t.classList.add('show'); }, 10);
      setTimeout(function () { t.classList.remove('show'); setTimeout(function () { t.remove(); }, 260); }, 1600);
      return;
    }
    el.textContent = text;
    el.classList.add('show');
  }

  function reloadPage(msg) {
    tip(msg || '正在刷新…');
    setTimeout(function () { location.reload(); }, 600);
  }

  /* 首页顶部那行应用名：留空就整行藏起来（不占位、不回退成默认文案） */
  function setHomeTitle(text) {
    var t = document.querySelector('.white-window .title');
    if (!t) return;
    var v = String(text == null ? '' : text).trim();
    t.textContent = v;
    t.style.display = v ? '' : 'none';
  }

  /* ---------------- 应用外观 ---------------- */
  function applyBranding() {
    var c = cfg();
    if (!c) return;
    if (c.docTitle) document.title = c.docTitle;
    setHomeTitle(c.appName || '');
    var entrance = document.getElementById('admin-entrance');
    if (entrance) entrance.textContent = '管理';
    var unit = document.getElementById('total-wage-label');
    if (unit && c.unitLabel) unit.textContent = c.unitLabel;
  }

  function refresh() {
    build();
  }

  function init() {
    root = document.getElementById('admin-settings-view');
    applyBranding();
    ensureSheet();
    if (root) build();
    // Esc 一把关掉小菜单 / 编辑弹窗 / 确认框
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      closeSheet();
      var cf = $('stg-confirm');
      if (cf && cf.classList.contains('show')) { closeConfirm(); return; }
      var mask = $('stg-modal');
      if (mask && mask.classList.contains('show')) closeEditor();
    });
    // 云端同步失败（离线 / 被墙）时说一句，卡片先只存在本机
    window.addEventListener('wage-scheme-sync-fail', function () {
      tip('云端同步失败：卡片暂时只存在本机');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  return { refresh: refresh, build: build, applyBranding: applyBranding };
})());



/* ===================== consistency.js ===================== */

/*!
 * consistency.js —— 设置页「数据一致性自检」
 *
 * 作用：把 LeanCloud（旧库）与 Supabase（新库）各拉一份全量快照，
 *      按七个检查项逐层比对，最后给出一致性裁决。
 *
 *   01 基线快照采样   Baseline Snapshot
 *   02 主键映射校验   Primary-Key Mapping
 *   03 记录覆盖率比对 Coverage Parity
 *   04 日期分布一致性 Date Distribution
 *   05 字段指纹比对   Field Fingerprint
 *   06 方案归属校验   Scheme Attribution
 *   07 一致性裁决     Consistency Verdict
 *
 * 全程只读，不写任何一条记录。
 */
(function (root) {
  'use strict';

  var SB = {
    url: 'https://utgsqcmvtdtqnzczljur.supabase.co',
    key: 'sb_publishable_IUchQsWke1OT8eKeyalCvw_aEqY3VPw',
    table: 'Bill'
  };

  // 两库共有的业务字段（对照 db.js 的 BILL_FIELDS 白名单，不写 remark：新库没有这一列）
  var FIELDS = ['date', 'shift', 'shiftStart', 'shiftEnd', 'shiftStart2', 'shiftEnd2',
                'mealStart', 'mealEnd', 'money', 'allowance', 'schemeId'];
  var PAGE = 1000;
  var TOTAL = 7;

  var state = { running: false, lc: null, sb: null };

  /* ---------------- 工具 ---------------- */

  function nowMs() {
    return (root.performance && root.performance.now) ? root.performance.now() : Date.now();
  }

  function pad(n) { return n < 10 ? '0' + n : String(n); }

  function fmtTime(d) {
    if (!d) return '';
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
           pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function normScheme(v) {
    var s = String(v == null ? '' : v).trim();
    return s || 'default';
  }

  function normText(v) {
    return String(v == null ? '' : v).trim().replace(/\s+/g, ' ');
  }

  function normNum(v) {
    var n = Number(v);
    return isFinite(n) ? Math.round(n * 100) / 100 : 0;
  }

  function hashStr(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return '#' + h.toString(16).slice(0, 8);
  }

  /* ---------------- 两库取数（只读） ---------------- */

  function fetchLeanCloud(onTick) {
    if (typeof AV === 'undefined') return Promise.reject(new Error('LeanCloud SDK 未加载'));
    var Bill = AV.Object.extend('Bill');
    var out = [];
    function page(skip) {
      var q = new AV.Query(Bill);
      q.limit(PAGE);
      q.skip(skip);
      q.ascending('createdAt');
      return q.find().then(function (rows) {
        rows = rows || [];
        rows.forEach(function (o) {
          var r = { objectId: o.id };
          FIELDS.forEach(function (f) { r[f] = o.get(f); });
          out.push(r);
        });
        if (onTick) onTick(out.length);
        if (rows.length === PAGE) return page(skip + PAGE);
        return out;
      });
    }
    return page(0);
  }

  function fetchSupabase(onTick) {
    var out = [];
    function page(offset) {
      var q = 'select=id,objectId,date,shift,shiftStart,shiftEnd,shiftStart2,shiftEnd2,' +
              'mealStart,mealEnd,money,allowance,schemeId' +
              '&limit=' + PAGE + '&offset=' + offset;
      return fetch(SB.url + '/rest/v1/' + SB.table + '?' + q, {
        headers: {
          apikey: SB.key,
          Authorization: 'Bearer ' + SB.key,
          'Content-Type': 'application/json'
        }
      }).then(function (r) {
        if (!r.ok) throw new Error('Supabase HTTP ' + r.status);
        return r.json();
      }).then(function (rows) {
        rows = rows || [];
        rows.forEach(function (o) {
          var r = { objectId: o.objectId || '', id: o.id };
          FIELDS.forEach(function (f) { r[f] = o[f]; });
          out.push(r);
        });
        if (onTick) onTick(out.length);
        if (rows.length === PAGE) return page(offset + PAGE);
        return out;
      });
    }
    return page(0);
  }

  /* ---------------- 检查项 ---------------- */

  function buildSteps(lc, sb) {
    var steps = [];

    // 01 基线快照
    steps.push({
      no: '01', name: '基线快照采样', en: 'Baseline Snapshot',
      status: 'ok',
      detail: '旧库 ' + lc.length + ' 条 · 新库 ' + sb.length + ' 条，快照指纹 ' +
              hashStr(lc.map(function (r) { return r.objectId; }).join('|') + '#' +
                      sb.map(function (r) { return r.objectId; }).join('|'))
    });

    // 02 主键映射
    var lcIds = {}, sbIds = {};
    lc.forEach(function (r) { lcIds[r.objectId] = r; });
    sb.forEach(function (r) { if (r.objectId) sbIds[r.objectId] = r; });
    var onlyLc = Object.keys(lcIds).filter(function (k) { return !sbIds[k]; });
    var onlySb = Object.keys(sbIds).filter(function (k) { return !lcIds[k]; });
    var paired = Object.keys(lcIds).filter(function (k) { return !!sbIds[k]; });
    steps.push({
      no: '02', name: '主键映射校验', en: 'Primary-Key Mapping',
      status: (onlyLc.length || onlySb.length) ? 'fail' : 'ok',
      detail: '主键交集 ' + paired.length + ' 条 · 旧库独有 ' + onlyLc.length + ' · 新库独有 ' + onlySb.length,
      rows: onlyLc.map(function (id) { return '旧库独有 → ' + id + ' · ' + (lcIds[id].date || '无日期'); })
           .concat(onlySb.map(function (id) { return '新库独有 → ' + id + ' · ' + (sbIds[id].date || '无日期'); }))
    });

    // 03 记录覆盖率
    var gap = lc.length - sb.length;
    steps.push({
      no: '03', name: '记录覆盖率比对', en: 'Coverage Parity',
      status: gap === 0 ? 'ok' : 'warn',
      detail: gap === 0
        ? '两库记录数完全对齐（Δ 0）'
        : '差值 ' + (gap > 0 ? '+' : '') + gap + ' 条，' + (gap > 0 ? '新库落后' : '旧库落后')
    });

    // 04 日期分布
    function dateMap(list) {
      var m = {};
      list.forEach(function (r) {
        var d = String(r.date || '').trim();
        if (!d) return;
        var k = d + '#' + normScheme(r.schemeId);
        m[k] = (m[k] || 0) + 1;
      });
      return m;
    }
    var lcD = dateMap(lc), sbD = dateMap(sb);
    var keys = {};
    Object.keys(lcD).forEach(function (k) { keys[k] = 1; });
    Object.keys(sbD).forEach(function (k) { keys[k] = 1; });
    var dateDiff = Object.keys(keys).filter(function (k) { return (lcD[k] || 0) !== (sbD[k] || 0); });
    var repeat = Object.keys(lcD).filter(function (k) { return lcD[k] > 1; });
    steps.push({
      no: '04', name: '日期分布一致性', en: 'Date Distribution',
      status: dateDiff.length ? 'fail' : (repeat.length ? 'warn' : 'ok'),
      detail: '共 ' + Object.keys(keys).length + ' 个「日期 × 方案」桶 · ' +
              (dateDiff.length ? dateDiff.length + ' 桶数量不一致' : '全部一致') +
              (repeat.length ? ' · 旧库 ' + repeat.length + ' 天有重复' : ''),
      rows: dateDiff.slice(0, 12).map(function (k) {
        return k.replace('#', ' · ') + ' → 旧库 ' + (lcD[k] || 0) + ' / 新库 ' + (sbD[k] || 0);
      })
    });

    // 05 字段指纹（schemeId 按「空 → default」归一后再比，避免把等价的老数据算成偏差）
    var fpDiff = [];
    paired.forEach(function (id) {
      var a = lcIds[id], b = sbIds[id];
      FIELDS.forEach(function (f) {
        var va, vb;
        if (f === 'money' || f === 'allowance') { va = normNum(a[f]); vb = normNum(b[f]); }
        else if (f === 'schemeId') { va = normScheme(a[f]); vb = normScheme(b[f]); }
        else { va = normText(a[f]); vb = normText(b[f]); }
        if (va !== vb) fpDiff.push(id + ' · ' + f + '：旧「' + va + '」/ 新「' + vb + '」');
      });
    });
    steps.push({
      no: '05', name: '字段指纹比对', en: 'Field Fingerprint',
      status: fpDiff.length ? 'fail' : 'ok',
      detail: '比对 ' + paired.length + ' 条 × ' + FIELDS.length + ' 字段 = ' +
              (paired.length * FIELDS.length) + ' 个指纹位，差异 ' + fpDiff.length + ' 处' +
              '（schemeId 已按 default 归一）',
      rows: fpDiff.slice(0, 10)
    });

    // 06 方案归属
    var lcEmpty = lc.filter(function (r) { return !String(r.schemeId == null ? '' : r.schemeId).trim(); }).length;
    var sbEmpty = sb.filter(function (r) { return !String(r.schemeId == null ? '' : r.schemeId).trim(); }).length;
    steps.push({
      no: '06', name: '方案归属校验', en: 'Scheme Attribution',
      status: (lcEmpty || sbEmpty) ? 'warn' : 'ok',
      detail: '空 schemeId 归一为 default · 旧库空值 ' + lcEmpty + ' · 新库空值 ' + sbEmpty
    });

    // 07 裁决
    var fail = steps.filter(function (s) { return s.status === 'fail'; }).length;
    var warn = steps.filter(function (s) { return s.status === 'warn'; }).length;
    steps.push({
      no: '07', name: '一致性裁决', en: 'Consistency Verdict',
      status: fail ? 'fail' : (warn ? 'warn' : 'ok'),
      detail: fail ? ('发现 ' + fail + ' 项硬偏差，建议先把新库补齐再继续记录')
             : (warn ? ('无硬偏差，' + warn + ' 项提示可择机处理')
                     : '两库一致，可安全双写')
    });

    return steps;
  }

  /* ---------------- UI ---------------- */

  function cardHTML() {
    return '' +
      '<section class="stg-card diag-card" id="diag-card">' +
        '<div class="stg-card-head">' +
          '<h3 class="stg-card-title">数据一致性自检</h3>' +
          '<span class="stg-card-note" id="diag-stamp">尚未运行</span>' +
        '</div>' +
        '<p class="diag-lead">逐层比对 LeanCloud 旧库与 Supabase 新库：先取基线快照，再校验主键映射、记录覆盖率、' +
          '日期分布、字段指纹与方案归属，最后裁决是否存在偏差。全程只读，不写任何一条记录。</p>' +
        '<div class="diag-actions">' +
          '<button type="button" class="diag-run" id="diag-run">开始自检</button>' +
          '<span class="diag-meta" id="diag-meta">7 个检查项 · 只读 · 不写库</span>' +
        '</div>' +
        '<div class="diag-progress" id="diag-progress" hidden>' +
          '<div class="diag-progress-bar"><i id="diag-progress-fill"></i></div>' +
          '<span class="diag-progress-text" id="diag-progress-text">0 / ' + TOTAL + '</span>' +
        '</div>' +
        '<ol class="diag-steps" id="diag-steps"></ol>' +
      '</section>';
  }

  function stepHTML(s, cost) {
    var label = { ok: '通过', warn: '提示', fail: '偏差', running: '进行中' }[s.status] || '';
    return '' +
      '<li class="diag-step is-' + s.status + '">' +
        '<span class="diag-no">' + s.no + '</span>' +
        '<div class="diag-body">' +
          '<div class="diag-line">' +
            '<span class="diag-name">' + esc(s.name) + '</span>' +
            '<span class="diag-en">' + esc(s.en) + '</span>' +
            '<span class="diag-badge">' + label + '</span>' +
            '<span class="diag-cost">' + (cost != null ? cost + ' ms' : '') + '</span>' +
          '</div>' +
          (s.detail ? '<p class="diag-detail">' + esc(s.detail) + '</p>' : '') +
          (s.rows && s.rows.length
            ? '<ul class="diag-rows">' + s.rows.map(function (r) {
                return '<li>' + esc(r) + '</li>';
              }).join('') + '</ul>'
            : '') +
        '</div>' +
      '</li>';
  }

  function pendingHTML(no, name, en) {
    return '' +
      '<li class="diag-step is-running">' +
        '<span class="diag-no">' + no + '</span>' +
        '<div class="diag-body"><div class="diag-line">' +
          '<span class="diag-name">' + esc(name) + '</span>' +
          '<span class="diag-en">' + esc(en) + '</span>' +
          '<span class="diag-spin"></span>' +
        '</div></div>' +
      '</li>';
  }

  function setProgress(n) {
    var fill = root.document.getElementById('diag-progress-fill');
    var txt = root.document.getElementById('diag-progress-text');
    if (fill) fill.style.width = Math.round((n / TOTAL) * 100) + '%';
    if (txt) txt.textContent = n + ' / ' + TOTAL;
  }

  /* ---------------- 运行 ---------------- */

  function run() {
    if (state.running) return;
    var doc = root.document;
    var btn = doc.getElementById('diag-run');
    var list = doc.getElementById('diag-steps');
    var box = doc.getElementById('diag-progress');
    var meta = doc.getElementById('diag-meta');
    var stamp = doc.getElementById('diag-stamp');
    if (!btn || !list) return;

    state.running = true;
    btn.disabled = true;
    btn.textContent = '自检进行中…';
    if (box) box.hidden = false;
    list.innerHTML = '';
    setProgress(0);
    if (meta) meta.textContent = '正在拉取两库快照…';

    var tAll = nowMs();
    var t0 = nowMs();

    list.innerHTML = pendingHTML('01', '基线快照采样', 'Baseline Snapshot');

    Promise.all([
      fetchLeanCloud(function (n) {
        if (meta) meta.textContent = '旧库已拉取 ' + n + ' 条…';
      }),
      fetchSupabase(function (n) {
        if (meta) meta.textContent = '新库已拉取 ' + n + ' 条…';
      })
    ]).then(function (res) {
      var lc = res[0], sb = res[1];
      state.lc = lc; state.sb = sb;
      var steps = buildSteps(lc, sb);

      // 逐条播放，让每一步都能被看见
      var i = 0;
      var prev = t0;

      function next() {
        if (i >= steps.length) {
          var totalCost = Math.round(nowMs() - tAll);
          if (meta) meta.textContent = '本次自检耗时 ' + totalCost + ' ms · 只读';
          if (stamp) stamp.textContent = '最近自检 ' + fmtTime(new Date());
          setProgress(TOTAL);
          btn.disabled = false;
          btn.textContent = '重新自检';
          state.running = false;
          return;
        }
        var t1 = nowMs();
        var cost = i === 0 ? Math.round(t1 - t0) : Math.round(t1 - prev);
        prev = t1;
        if (i === 0) list.innerHTML = '';
        list.insertAdjacentHTML('beforeend', stepHTML(steps[i], cost));
        setProgress(i + 1);
        i++;
        setTimeout(next, 260);
      }
      setTimeout(next, 300);
    }).catch(function (e) {
      list.insertAdjacentHTML('beforeend',
        stepHTML({
          no: '!', name: '取数失败', en: 'Fetch Failed', status: 'fail',
          detail: String((e && e.message) || e).slice(0, 160)
        }, null));
      if (meta) meta.textContent = '自检中断：两库取数失败，请检查网络或登录状态';
      btn.disabled = false;
      btn.textContent = '重新自检';
      state.running = false;
    });
  }

  /* ---------------- 挂载：设置页每次重渲染后自动追加卡片 ---------------- */

  function mount() {
    var doc = root.document;
    var host = doc.getElementById('admin-settings-view');
    if (!host) return;

    function inject() {
      // 迭代十二：这张卡的能力已并入「云端存储」的逐项比对，默认不再展示；
      // 需要单看只读自检时，设 window.__WAGE_KEEP_DIAG__ = true 即可回来。
      if (window.__WAGE_KEEP_DIAG__ !== true) return;
      if (!host || host.classList.contains('hidden')) return;
      var page = host.querySelector('.stg-page');
      if (!page || doc.getElementById('diag-card')) return;
      page.insertAdjacentHTML('beforeend', cardHTML());
      var btn = doc.getElementById('diag-run');
      if (btn) btn.addEventListener('click', run);
      var box = doc.getElementById('diag-progress');
      if (box) box.hidden = true;
    }

    inject();
    if (root.MutationObserver) {
      var mo = new MutationObserver(function () { setTimeout(inject, 0); });
      mo.observe(host, { childList: true, subtree: false });
    }
  }

  if (root.document.readyState === 'loading') {
    root.document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }

  root.WageConsistency = { run: run, buildSteps: buildSteps, mount: mount };
})(typeof globalThis !== 'undefined' ? globalThis : this);


/* ===================== scheme-sync.js ===================== */

/*!
 * scheme-sync.js —— 配置数据「数据库是唯一数据源」
 *
 * 用户定下的口径（本轮改造的全部依据）：
 *   1. 数据都进数据库，不靠本机 —— 本机 localStorage 只当缓存，
 *      换设备/换浏览器看到的一定是同一份；
 *   2. 删除就是删除 —— 删完直接重写云端那份，不带墓碑、不写软删标记；
 *   3. 两库全量 —— LeanCloud 与 Supabase 各存一模一样的整份配置，
 *      将来要弃用其中一个，另一个随时能顶上，不会缺数据。
 *
 * 一份配置 = {
 *   schemes, activeSchemeId, paydayHistory, templates, appName, docTitle, unitLabel…
 * }
 *   LeanCloud:  class WageSetting, key='schemes', data=JSON 字符串, syncAt=ISO 时间戳
 *   Supabase:   表 WageSetting, 列 key / data(jsonb) / sync_at(text)
 *
 * 冲突处理：两库都带同一个 syncAt，谁的时间戳新用谁（后写的盖先写的）。
 * 取到权威那份后，先整份覆盖本机，再把这一份原样补写到另一个库 ——
 * 保证「A 库有什么，B 库就有什么」。
 */
(window.WageSchemeSync = (function () {
  'use strict';

  var LC = {
    appId: 'PkkbpTxYiRWgHbA8h0noWSwh-gzGzoHsz',
    appKey: 'suQbFb5BnNKjjSIEPlxfr7BW',
    serverURL: 'https://pkbptxy.lc-cn-n1-shared.com'
  };
  var CLS = 'WageSetting';
  var KEY = 'schemes';

  var SB = {
    url: 'https://utgsqcmvtdtqnzczljur.supabase.co',
    key: 'sb_publishable_IUchQsWke1OT8eKeyalCvw_aEqY3VPw',
    table: 'WageSetting'
  };

  var BRAND_KEYS = ['appName', 'docTitle', 'bookName', 'unitLabel', 'currency'];

  // 本机有未推上去的改动时记一笔，刷新/断网后仍然知道「本机比云端新」
  var DKEY = 'wageSyncDirty';
  function writeDirtyFlag(v) {
    try {
      if (v) window.localStorage.setItem(DKEY, '1');
      else window.localStorage.removeItem(DKEY);
    } catch (e) { /* 忽略 */ }
  }
  function readDirtyFlag() {
    try { return window.localStorage.getItem(DKEY) === '1'; } catch (e) { return false; }
  }

  var state = {
    docId: null, timer: null, pushing: false, dirty: false, ready: false,
    lcOk: false, sbOk: false, sbMissing: false, pushBoth: false,
    lcAt: '', sbAt: '', err: [], lastSync: ''
  };
  var _Obj = null;

  function cfg() { return window.WageConfig || null; }
  function msg(e) { return String((e && e.message) || e || '').slice(0, 160); }
  function atMs(s) { var t = Date.parse(String(s || '')); return isNaN(t) ? 0 : t; }
  function cmpAt(a, b) { return atMs(a) - atMs(b); }
  function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

  // 键序无关的序列化：用来判断两库那份「内容是否真的是同一份」
  function stable(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    var keys = Object.keys(v).sort();
    return '{' + keys.map(function (k) {
      return JSON.stringify(k) + ':' + stable(v[k]);
    }).join(',') + '}';
  }

  function ensureAV() {
    if (typeof AV === 'undefined') return false;
    if (!AV.applicationId) {
      try { AV.init(LC); } catch (e) { return false; }
    }
    if (!_Obj) {
      try { _Obj = AV.Object.extend(CLS); } catch (e) { _Obj = null; }
    }
    return !!_Obj;
  }

  /* ---------------- 本机快照：真正要落到两库的整份配置 ---------------- */

  function localPayload() {
    var c = cfg();
    if (!c || typeof c.get !== 'function') return null;
    var v = c.get();
    var out = {
      version: 1,
      schemes: c.schemes(),
      activeSchemeId: v.activeSchemeId,
      paydayHistory: (v.paydayHistory || []).map(function (p) {
        return { id: p.id, at: p.at, note: p.note || '' };
      }),
      templates: (typeof c.templates === 'function') ? c.templates() : {}
    };
    BRAND_KEYS.forEach(function (k) {
      // 品牌字段整份同源：空串也是有效值（应用名留空=隐藏标题），必须写进云端，不能漏
      out[k] = v[k] == null ? '' : String(v[k]);
    });
    return out;
  }

  function samePayload(a, b) {
    if (!a || !b) return false;
    return stable(a) === stable(b);
  }

  /* ---------------- LeanCloud ---------------- */

  async function lcRead() {
    var q = new AV.Query(CLS);
    q.equalTo('key', KEY);
    q.limit(1);
    var rows = await q.find();
    var doc = (rows && rows[0]) || null;
    state.lcOk = true;
    if (!doc) { state.docId = null; state.lcAt = ''; return null; }
    state.docId = doc.id;
    var at = String(doc.get('syncAt') || '');
    if (!at && doc.updatedAt) {
      try { at = new Date(doc.updatedAt).toISOString(); } catch (e) { at = ''; }
    }
    state.lcAt = at;
    var data = null;
    try { data = JSON.parse(doc.get('data') || 'null'); } catch (e) { data = null; }
    if (!isObj(data)) return null;
    return { data: data, at: at };
  }

  async function lcWrite(payload, at) {
    if (!ensureAV()) throw new Error('LeanCloud SDK 未加载');
    var doc = null;
    if (state.docId) {
      try { doc = AV.Object.createWithoutData(CLS, state.docId); } catch (e) { doc = null; }
    }
    if (!doc) {
      var q = new AV.Query(CLS);
      q.equalTo('key', KEY);
      q.limit(1);
      var rows = await q.find();
      doc = (rows && rows[0]) || null;
    }
    if (!doc) { doc = new _Obj(); doc.set('key', KEY); }
    doc.set('data', JSON.stringify(payload));
    doc.set('syncAt', at);
    await doc.save();
    state.docId = doc.id;
    state.lcOk = true;
    state.lcAt = at;
    return true;
  }

  /* ---------------- Supabase ---------------- */

  function sbHeaders(extra) {
    var h = { 'apikey': SB.key, 'Content-Type': 'application/json' };
    if (/^eyJ/.test(SB.key)) h['Authorization'] = 'Bearer ' + SB.key;
    if (extra) Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
    return h;
  }

  async function sbRead() {
    var url = SB.url + '/rest/v1/' + SB.table +
      '?select=key,data,sync_at&key=eq.' + encodeURIComponent(KEY) + '&limit=1';
    var r = await fetch(url, { headers: sbHeaders(), cache: 'no-store' });
    if (r.status === 404) { state.sbOk = false; state.sbMissing = true; return null; }
    if (!r.ok) throw new Error('读 Supabase 失败 ' + r.status);
    var rows = await r.json();
    var row = (rows && rows[0]) || null;
    state.sbOk = true;
    state.sbMissing = false;
    if (!row) { state.sbAt = ''; return null; }
    var data = row.data;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { data = null; } }
    state.sbAt = String(row.sync_at || '');
    if (!isObj(data)) return null;
    return { data: data, at: state.sbAt };
  }

  async function sbWrite(payload, at) {
    var url = SB.url + '/rest/v1/' + SB.table + '?on_conflict=key';
    var r = await fetch(url, {
      method: 'POST',
      headers: sbHeaders({ 'Prefer': 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify([{ key: KEY, data: payload, sync_at: at }])
    });
    if (r.status === 404) {
      state.sbOk = false;
      state.sbMissing = true;
      throw new Error('Supabase 没有 WageSetting 表');
    }
    if (!r.ok) {
      throw new Error('写 Supabase 失败 ' + r.status + ' ' + String(await r.text()).slice(0, 120));
    }
    state.sbOk = true;
    state.sbMissing = false;
    state.sbAt = at;
    return true;
  }

  /* ---------------- 推送：本机那份 → 两库 ---------------- */

  async function doPush() {
    var local = localPayload();
    if (!local) return false;
    if (state.pushing) return false;
    state.pushing = true;
    state.err = [];
    var at = new Date().toISOString();
    var okCount = 0;

    if (ensureAV()) {
      try { await lcWrite(local, at); okCount++; }
      catch (e) { state.err.push('LeanCloud 写入: ' + msg(e)); }
    } else {
      state.err.push('LeanCloud SDK 未加载');
    }

    if (!state.sbMissing) {
      try { await sbWrite(local, at); okCount++; }
      catch (e) { state.err.push('Supabase 写入: ' + msg(e)); }
    }

    state.pushing = false;
    var expect = (ensureAV() ? 1 : 0) + (!state.sbMissing ? 1 : 0);
    state.pushBoth = (okCount === expect && expect > 0);
    if (state.pushBoth) {
      state.dirty = false;
      writeDirtyFlag(false);
      state.lastSync = at;
    } else {
      // 只写成功一个库（或都没写上）：保留脏标记，下次继续把本机这份补全到另一库
      state.dirty = true;
      writeDirtyFlag(true);
    }
    if (!state.pushBoth) fireFail('push');
    return state.pushBoth;
  }

  /* ---------------- 拉取：云端那份 → 覆盖本机 → 补齐另一库 ---------------- */

  async function doPull() {
    var local = localPayload();
    if (!local) return false;
    state.err = [];

    // 上次没推成功的改动还在本机：先把本机这份推上去，再读云端
    if (readDirtyFlag()) state.dirty = true;

    // 本机还有没推上去的改动 → 先推，别让云端旧数据把它盖掉
    var pushedBoth = true;
    if (state.dirty) {
      try { pushedBoth = await doPush(); } catch (e) { pushedBoth = false; }
    }
    // 本机改动没能两库都推上去：保留本机这份，不用云端旧份覆盖（避免刚删的记录被盖回来）
    var protectLocal = state.dirty && !pushedBoth;

    var lean = null, sb = null;
    if (ensureAV()) {
      try { lean = await lcRead(); }
      catch (e) { state.lcOk = false; state.err.push('LeanCloud: ' + msg(e)); }
    } else {
      state.err.push('LeanCloud SDK 未加载');
    }
    if (!state.sbMissing) {
      try { sb = await sbRead(); }
      catch (e) { state.err.push('Supabase: ' + msg(e)); }
    }

    state.ready = true;

    if (!lean && !sb) {
      // 两库都没有这份配置：本机这份就是初始版本，写进两库
      try { await doPush(); } catch (e) { /* 下次再来 */ }
      if (state.err.length) fireFail('pull');
      return false;
    }

    var pick = (lean && sb) ? (cmpAt(sb.at, lean.at) > 0 ? sb : lean) : (lean || sb);

    // 云端那份整份覆盖本机 —— 云端删掉的记录，本机跟着消失（删除才真正生效）
    var changed = false;
    if (!protectLocal) {
      try {
        window.__WAGE_SUPPRESS_PUSH__ = true;
        changed = !!(cfg() && cfg().importAll) && !!cfg().importAll(pick.data);
      } catch (e) {
        state.err.push('写本机失败: ' + msg(e));
      } finally {
        window.__WAGE_SUPPRESS_PUSH__ = false;
      }
    }

    // 同一份补齐到另一库：内容不同或时间戳旧就重写，做到两库一模一样
    var at = pick.at || new Date().toISOString();
    var writes = [];
    if (ensureAV() && (!lean || cmpAt(lean.at, pick.at) < 0 || !samePayload(lean.data, pick.data))) {
      writes.push(lcWrite(pick.data, at));
    }
    if (state.sbOk && (!sb || cmpAt(sb.at, pick.at) < 0 || !samePayload(sb.data, pick.data))) {
      writes.push(sbWrite(pick.data, at));
    }
    if (!protectLocal && writes.length) {
      await Promise.all(writes.map(function (p) {
        return p.then(function () { return null; }, function (e) {
          state.err.push(msg(e));
          return null;
        });
      }));
    }

    if (state.err.length) fireFail('pull');
    state.lastSync = at;
    return changed;
  }

  var running = null;
  function pull() {
    if (running) return running;
    running = doPull().then(function (v) { running = null; return v; },
      function (e) { running = null; console.warn('[配置同步] 拉取异常', e); return false; });
    return running;
  }

  function push() { return doPush(); }

  // 连续操作（连点保存）合并成一次写入
  function pushSoon() {
    state.dirty = true;
    writeDirtyFlag(true);
    clearTimeout(state.timer);
    state.timer = setTimeout(function () {
      if (!state.ready) return;   // 还没和云端对过一次，等 pull 完成再推
      doPush();
    }, 700);
  }

  /* ---------------- 同步报告：逐项比对两个数据库 ---------------- */

  function billLabel(b) {
    var d = String((b && b.date) || '').slice(0, 10);
    var s = (b && b.shift) ? (' ' + b.shift) : '';
    return (d || '无日期') + s;
  }

  /* 两库共有、可以逐字段比对的业务列（不写 remark：Supabase 没有这一列） */
  var BFIELDS = ['date', 'shift', 'shiftStart', 'shiftEnd', 'shiftStart2', 'shiftEnd2',
                 'mealStart', 'mealEnd', 'money', 'allowance', 'title', 'type',
                 'mealSelectVal', 'schemeId'];

  /* 归一化：数值取两位、schemeId 空值当 default、文本去首尾与多余空格 */
  function nv(f, v) {
    if (f === 'money' || f === 'allowance') {
      var n = Number(v);
      return isFinite(n) ? Math.round(n * 100) / 100 : 0;
    }
    if (f === 'schemeId') {
      var x = String(v == null ? '' : v).trim();
      return x || 'default';
    }
    return String(v == null ? '' : v).trim().replace(/\s+/g, ' ');
  }

  function packBill(rowLC) {
    var o = { objectId: rowLC.id, updatedAt: rowLC.updatedAt ? rowLC.updatedAt.getTime() : 0 };
    for (var k = 0; k < BFIELDS.length; k++) o[BFIELDS[k]] = rowLC.get(BFIELDS[k]);
    return o;
  }

  async function lcAllBills() {
    if (!ensureAV()) throw new Error('LeanCloud SDK 未加载');
    var out = [];
    var skip = 0;
    while (true) {
      var q = new AV.Query('Bill');
      q.limit(100);
      q.skip(skip);
      var rows = await q.find();
      if (!rows || !rows.length) break;
      for (var i = 0; i < rows.length; i++) out.push(packBill(rows[i]));
      skip += rows.length;
      if (rows.length < 100) break;
    }
    return out;
  }

  async function sbAllBills() {
    var out = [];
    var sel = 'id,objectId,updatedAt,' + BFIELDS.join(',');
    var offset = 0;
    while (true) {
      var r = await fetch(SB.url + '/rest/v1/Bill?select=' + sel + '&limit=200&offset=' + offset,
        { headers: sbHeaders(), cache: 'no-store' });
      if (r.status === 404) throw new Error('Bill 表不存在');
      if (!r.ok) throw new Error('读 Bill 失败 ' + r.status);
      var rows = await r.json();
      if (!rows || !rows.length) break;
      for (var i = 0; i < rows.length; i++) {
        var o = {
          id: rows[i].id,
          objectId: rows[i].objectId,
          updatedAt: rows[i].updatedAt ? new Date(rows[i].updatedAt).getTime() : 0
        };
        for (var k = 0; k < BFIELDS.length; k++) o[BFIELDS[k]] = rows[i][BFIELDS[k]];
        out.push(o);
      }
      offset += rows.length;
      if (rows.length < 200) break;
    }
    return out;
  }

  /**
   * 比对（只读）：读两库配置 → 比四组配置 → 比工时记录逐字段 → 产出差异清单。
   * 这里一条数据都不写；写不写、写哪几条，交给用户勾选后调 apply()。
   * onStep 每完成一步就回调一次，界面才能「边跑边显示」。
   */
  async function audit(onStep) {
    var steps = [];
    var items = [];
    function addStep(title, tag, lines) {
      var s2 = { title: title, tag: tag, lines: lines || [] };
      steps.push(s2);
      if (typeof onStep === 'function') {
        try { onStep(s2, steps.length); } catch (e) { /* 忽略 */ }
      }
      return s2;
    }

    var t0 = Date.now();
    var local = localPayload();
    if (!local) return { steps: steps, items: items, ms: 0 };

    addStep('本机缓存', 'ok', [
      '方案 ' + local.schemes.length + ' 张 · 发薪记录 ' + local.paydayHistory.length +
      ' 条 · 模板 ' + Object.keys(local.templates || {}).length + ' 个'
    ]);

    var lean = null;
    try { lean = await lcRead(); } catch (e) { lean = null; }
    addStep('读取 LeanCloud 配置', lean ? 'ok' : 'miss', lean ? [
      'syncAt ' + (lean.at || '-'),
      '方案 ' + ((lean.data.schemes || []).length) + ' 张 · 发薪 ' +
      ((lean.data.paydayHistory || []).length) + ' 条 · 模板 ' +
      Object.keys(lean.data.templates || {}).length + ' 个'
    ] : ['读取失败或没有这份配置']);

    var sb = null;
    try { sb = await sbRead(); } catch (e) { sb = null; }
    addStep('读取 Supabase 配置', sb ? 'ok' : 'miss', sb ? [
      'sync_at ' + (sb.at || '-'),
      '方案 ' + ((sb.data.schemes || []).length) + ' 张 · 发薪 ' +
      ((sb.data.paydayHistory || []).length) + ' 条 · 模板 ' +
      Object.keys(sb.data.templates || {}).length + ' 个'
    ] : [state.sbMissing ? 'WageSetting 表不存在，配置没地方写' : '读取失败或没有这一行']);

    var newer = 'lc';
    var cfgSame = false;
    if (lean && sb) {
      cfgSame = samePayload(lean.data, sb.data);
      var c = cmpAt(sb.at, lean.at);
      newer = c > 0 ? 'sb' : 'lc';
      addStep('配置内容对比', cfgSame ? 'ok' : 'warn', [
        '内容：' + (cfgSame ? '完全一致' : '不一致'),
        c > 0 ? 'Supabase 那份较新' : (c < 0 ? 'LeanCloud 那份较新' : '两边时间戳相同')
      ]);
    } else if (lean || sb) {
      newer = lean ? 'lc' : 'sb';
      addStep('配置内容对比', 'warn', [
        lean ? '只有 LeanCloud 有配置，Supabase 里没有' : '只有 Supabase 有配置，LeanCloud 里没有'
      ]);
    }

    if (lean && sb && !cfgSame) {
      var groups = [
        {
          name: '计薪方案',
          get: function (d) { return { s: d.schemes || [], a: d.activeSchemeId || '' }; },
          cnt: function (v) { return (v.s || []).length + ' 张'; }
        },
        {
          name: '发薪记录',
          get: function (d) { return d.paydayHistory || []; },
          cnt: function (v) { return v.length + ' 条'; }
        },
        {
          name: '录入模板',
          get: function (d) { return d.templates || {}; },
          cnt: function (v) { return Object.keys(v).length + ' 个'; }
        },
        {
          name: '显示设置',
          get: function (d) {
            return {
              a: d.appName || '', t: d.docTitle || '', b: d.bookName || '',
              u: d.unitLabel || '', c: d.currency || ''
            };
          },
          cnt: function () { return ''; }
        }
      ];
      var diffs = [];
      groups.forEach(function (g) {
        if (!samePayload(g.get(lean.data), g.get(sb.data))) {
          var ca = g.cnt(g.get(lean.data)), cb = g.cnt(g.get(sb.data));
          diffs.push(g.name + (ca || cb ? '（LeanCloud ' + ca + ' / Supabase ' + cb + '）' : '（内容不同）'));
        }
      });
      if (!diffs.length) diffs.push('其它字段不同');
      items.push({
        id: 'cfg', kind: 'cfg',
        label: '配置：' + diffs.join('、'),
        note: '整份对齐 · 按' + (newer === 'sb' ? 'Supabase' : 'LeanCloud') + '较新那份写两库',
        from: newer,
        to: 'both'
      });
      addStep('配置差异', 'warn', diffs);
    }

    var lcBills = null, sbBills = null;
    try { lcBills = await lcAllBills(); } catch (e) { lcBills = null; }
    try { sbBills = await sbAllBills(); } catch (e) { sbBills = null; }

    var onlyLc = [], onlySb = [];
    if (lcBills && sbBills) {
      var lmap = {}, smap = {};
      lcBills.forEach(function (b) { if (b.objectId) lmap[b.objectId] = b; });
      sbBills.forEach(function (b) { if (b.objectId) smap[b.objectId] = b; });
      var olIds = Object.keys(lmap).filter(function (id) { return !smap[id]; });
      var osIds = Object.keys(smap).filter(function (id) { return !lmap[id]; });
      var bothIds = Object.keys(lmap).filter(function (id) { return !!smap[id]; });
      onlyLc = olIds;
      onlySb = osIds;

      olIds.forEach(function (id) {
        items.push({
          id: 'only:' + id, kind: 'only', objectId: id, from: 'lean', to: 'supabase', data: lmap[id],
          label: billLabel(lmap[id]) + ' 只在 LeanCloud',
          note: '写入 Supabase'
        });
      });
      osIds.forEach(function (id) {
        items.push({
          id: 'only:' + id, kind: 'only', objectId: id, from: 'supabase', to: 'lean',
          data: smap[id], sbId: smap[id].id,
          label: billLabel(smap[id]) + ' 只在 Supabase',
          note: '写入 LeanCloud 并对齐主键'
        });
      });

      var fdiff = [];
      bothIds.forEach(function (id) {
        var a = lmap[id], b = smap[id];
        var bad = [];
        for (var k = 0; k < BFIELDS.length; k++) {
          var f = BFIELDS[k];
          if (nv(f, a[f]) !== nv(f, b[f])) bad.push(f);
        }
        if (!bad.length) return;
        var w = (b.updatedAt > a.updatedAt) ? 'sb' : 'lc';
        fdiff.push(billLabel(a) + '：' + bad.join('、'));
        items.push({
          id: 'field:' + id, kind: 'field', objectId: id, fields: bad,
          from: w, to: (w === 'lc' ? 'supabase' : 'lean'), data: (w === 'lc' ? a : b),
          label: billLabel(a) + ' 字段不同：' + bad.join('、'),
          note: '以 ' + (w === 'lc' ? 'LeanCloud' : 'Supabase') + ' 为准覆盖另一库'
        });
      });

      var lines = [
        'LeanCloud ' + lcBills.length + ' 条 · Supabase ' + sbBills.length +
        ' 条 · 两边都有 ' + bothIds.length + ' 条'
      ];
      if (olIds.length) {
        lines.push('LeanCloud 独有 ' + olIds.length + ' 条（Supabase 里没有）：' +
          olIds.slice(0, 6).map(function (id) { return billLabel(lmap[id]); }).join('、') +
          (olIds.length > 6 ? ' 等' : ''));
      }
      if (osIds.length) {
        lines.push('Supabase 独有 ' + osIds.length + ' 条（LeanCloud 里没有）：' +
          osIds.slice(0, 6).map(function (id) { return billLabel(smap[id]); }).join('、') +
          (osIds.length > 6 ? ' 等' : ''));
      }
      if (!olIds.length && !osIds.length) lines.push('逐条都能对上，没有单边数据');
      addStep('工时记录对比', (olIds.length || osIds.length) ? 'warn' : 'ok', lines);

      addStep('字段指纹比对', fdiff.length ? 'warn' : 'ok', [
        '两边都有的 ' + bothIds.length + ' 条 × ' + BFIELDS.length + ' 个字段 = ' +
        (bothIds.length * BFIELDS.length) + ' 个指纹位（schemeId 已按 default 归一）',
        fdiff.length
          ? fdiff.length + ' 条记录字段不同：' + fdiff.slice(0, 4).join('；') + (fdiff.length > 4 ? ' 等' : '')
          : '所有字段都完全一致'
      ]);
    } else {
      addStep('工时记录对比', 'miss', ['记录没读全，本轮只核对了配置']);
    }

    var cfgDiff = items.filter(function (x) { return x.kind === 'cfg'; }).length;
    var recDiff = items.length - cfgDiff;
    addStep('差异汇总', items.length ? 'warn' : 'ok', items.length ? [
      '共 ' + items.length + ' 处：配置 ' + cfgDiff + ' 处 · 工时记录 ' + recDiff + ' 处',
      '勾选下面要同步的项，或点「全部同步」'
    ] : ['没有发现任何差异，两个数据库完全一致']);

    state.lastSync = new Date().toISOString();
    return {
      steps: steps,
      items: items,
      ms: Date.now() - t0,
      lcBills: lcBills ? lcBills.length : null,
      sbBills: sbBills ? sbBills.length : null,
      onlyLc: onlyLc.length,
      onlySb: onlySb.length,
      cfgDiff: cfgDiff
    };
  }

  /**
   * 执行同步：只处理用户勾选的那几条。
   * list 里每一项都自带来源数据（比对时抓到的快照），写哪边由 to 决定。
   */
  async function apply(list, onItem) {
    var res = [];
    var at = new Date().toISOString();
    list = list || [];

    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      var r = { id: it.id, label: it.label, ok: false, note: '' };
      try {
        if (it.kind === 'cfg') {
          var lean = null, sb = null;
          try { lean = await lcRead(); } catch (e) { lean = null; }
          try { sb = await sbRead(); } catch (e) { sb = null; }
          var pick = it.from === 'sb' ? (sb || lean) : (lean || sb);
          if (!pick) throw new Error('两库都读不到配置，没法对齐');
          var okc = 0;
          if (ensureAV()) {
            try { await lcWrite(pick.data, at); okc++; }
            catch (e) { r.note = 'LeanCloud 写入失败：' + msg(e); }
          }
          if (!state.sbMissing) {
            try { await sbWrite(pick.data, at); okc++; }
            catch (e) { r.note = (r.note ? r.note + '；' : '') + 'Supabase 写入失败：' + msg(e); }
          }
          if (okc < 2) throw new Error(r.note || '两边没写全');
          r.ok = true;
          r.note = '两库已统一为同一份配置';
          state.lastSync = at;
        } else if (it.kind === 'only' && it.to === 'supabase') {
          var pre = await fetch(SB.url + '/rest/v1/Bill?select=id&objectId=eq.' + encodeURIComponent(it.objectId) + '&limit=1',
            { headers: sbHeaders(), cache: 'no-store' });
          var preRows = pre.ok ? await pre.json() : [];
          if (preRows && preRows.length) {
            r.ok = true;
            r.note = 'Supabase 里已经有这条（objectId 相同），跳过，没有重复写';
          } else {
            var body = { objectId: it.objectId };
            for (var b1 = 0; b1 < BFIELDS.length; b1++) {
              var f1 = BFIELDS[b1];
              if (it.data && it.data[f1] != null && it.data[f1] !== '') body[f1] = it.data[f1];
            }
            var r1 = await fetch(SB.url + '/rest/v1/Bill', {
              method: 'POST',
              headers: sbHeaders({ 'Prefer': 'return=minimal' }),
              body: JSON.stringify(body)
            });
            if (!r1.ok && r1.status !== 409) {
              var t1 = '';
              try { t1 = (await r1.text()).slice(0, 80); } catch (e) { t1 = ''; }
              throw new Error('Supabase 写入 ' + r1.status + ' ' + t1);
            }
            r.ok = true;
            r.note = r1.status === 409 ? 'Supabase 里本来就有这条，跳过' : '已写入 Supabase';
          }
        } else if (it.kind === 'only' && it.to === 'lean') {
          if (!ensureAV()) throw new Error('LeanCloud SDK 未加载');
          if (!it.sbId) throw new Error('缺少行标识，为防重复写入已中止');
          var chk = null;
          try {
            var cr = await fetch(SB.url + '/rest/v1/Bill?select=id,objectId&id=eq.' + encodeURIComponent(it.sbId) + '&limit=1',
              { headers: sbHeaders(), cache: 'no-store' });
            var crRows = await cr.json();
            chk = (crRows && crRows.length) ? crRows[0] : null;
          } catch (e) { chk = null; }
          if (!chk) {
            r.ok = true;
            r.note = 'Supabase 里这行已经不存在了，跳过';
          } else if (String(chk.objectId) !== String(it.objectId)) {
            r.ok = true;
            r.note = '这条已经同步过（主键已对齐），跳过，没有重复写';
          } else {
            var obj = new AV.Object('Bill');
            for (var b2 = 0; b2 < BFIELDS.length; b2++) {
              var f2 = BFIELDS[b2];
              if (it.data && it.data[f2] != null && it.data[f2] !== '') obj.set(f2, it.data[f2]);
            }
            await obj.save();
            var r2 = await fetch(SB.url + '/rest/v1/Bill?id=eq.' + encodeURIComponent(it.sbId), {
              method: 'PATCH',
              headers: sbHeaders({ 'Prefer': 'return=minimal' }),
              body: JSON.stringify({ objectId: obj.id })
            });
            if (!r2.ok) throw new Error('主键回写失败 ' + r2.status);
            r.ok = true;
            r.note = '已写入 LeanCloud，Supabase 那边的 objectId 已对齐';
          }
        } else if (it.kind === 'field') {
          var flds = it.fields || BFIELDS;
          var src = it.data || {};
          if (it.to === 'supabase') {
            var pl = {};
            for (var b3 = 0; b3 < flds.length; b3++) {
              var f3 = flds[b3];
              pl[f3] = src[f3] == null ? null : src[f3];
            }
            var r3 = await fetch(SB.url + '/rest/v1/Bill?objectId=eq.' + encodeURIComponent(it.objectId), {
              method: 'PATCH',
              headers: sbHeaders({ 'Prefer': 'return=minimal' }),
              body: JSON.stringify(pl)
            });
            if (!r3.ok) throw new Error('Supabase 更新 ' + r3.status);
            r.ok = true;
            r.note = 'LeanCloud 的 ' + flds.length + ' 个字段已覆盖到 Supabase';
          } else {
            if (!ensureAV()) throw new Error('LeanCloud SDK 未加载');
            var o3 = AV.Object.createWithoutData('Bill', it.objectId);
            for (var b4 = 0; b4 < flds.length; b4++) {
              var f4 = flds[b4];
              o3.set(f4, src[f4] == null ? '' : src[f4]);
            }
            await o3.save();
            r.ok = true;
            r.note = 'Supabase 的 ' + flds.length + ' 个字段已覆盖到 LeanCloud';
          }
        } else {
          throw new Error('未知的差异类型，跳过');
        }
      } catch (e) {
        r.ok = false;
        if (!r.note) r.note = String((e && e.message) || e).slice(0, 120);
      }
      res.push(r);
      if (typeof onItem === 'function') {
        try { onItem(r, i, list.length); } catch (e) { /* 忽略 */ }
      }
    }
    return res;
  }

  function docId() { return state.docId; }

  function status() {
    return {
      lean: !!state.lcOk,
      supabase: !!state.sbOk && !state.sbMissing,
      sbMissing: !!state.sbMissing,
      lcAt: state.lcAt, sbAt: state.sbAt,
      dirty: !!state.dirty, lastSync: state.lastSync,
      docId: state.docId, err: state.err.slice(0, 4)
    };
  }

  // Supabase 表刚建好时用：清掉「表不存在」的标记，重新对一次
  function retrySupabase() {
    state.sbMissing = false;
    state.err = [];
    return pull();
  }

  function refreshPaydayOnly() {
    try {
      if (typeof window.__WAGE_REFRESH_PAYDAY__ === 'function') window.__WAGE_REFRESH_PAYDAY__();
      if (window.__WAGE_SETTINGS__ && typeof window.__WAGE_SETTINGS__.refresh === 'function') {
        window.__WAGE_SETTINGS__.refresh();
      }
    } catch (e) { /* 忽略 */ }
  }

  // 同步失败时给页面一个信号，别让用户以为已经存进数据库了
  function fireFail(where) {
    try {
      window.dispatchEvent(new CustomEvent('wage-scheme-sync-fail', { detail: { where: where, err: state.err.slice(0, 4) } }));
    } catch (e) { /* 老浏览器忽略 */ }
  }

  // 页面被切走 / 关掉前，如果还有没写完的改动，赶紧补一次
  window.addEventListener('pagehide', function () {
    if (!state.dirty) return;
    try { doPush(); } catch (e) { /* 忽略 */ }
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') {
      if (state.dirty) { try { doPush(); } catch (e) { /* 忽略 */ } }
      return;
    }
    // 从别的设备/标签页切回来：再拉一次云端，保证看到的是数据库里最新的那份
    if (!state.dirty && state.ready) {
      pull().then(function (changed) {
        if (changed) { try { location.reload(); } catch (e) { /* 忽略 */ } }
      });
    }
  });

  return {
    pull: pull, push: push, pushSoon: pushSoon,
    docId: docId, status: status, retrySupabase: retrySupabase,
    audit: audit,
    apply: apply,
    refreshPaydayOnly: refreshPaydayOnly
  };
})());

/* ============================================================
 * 迭代九（合并包末端兜底）
 * Bug：首页「发薪记录」面板（#pdh-mask，z-index 920）打开时，右下角
 *      #admin-entrance（z-index 9999）仍压在遮罩之上，能被点到；点进去后
 *      面板会跟着出现在管理页上。
 * 这里做两件事：
 *   1) 入口层级降到遮罩之下（见 app.css 末尾「迭代九」）；
 *   2) 不管从哪个入口进管理页（鼠标、键盘 Enter、免密登录），先关掉所有浮层。
 * ============================================================ */
(function () {
  function killFloating() {
    try { if (typeof closePaydaySheet === 'function') closePaydaySheet(); } catch (e) {}
    try {
      var ov = document.getElementById('detail-overlay');
      if (ov && ov.classList.contains('open') && typeof closeDrawerPanel === 'function') {
        closeDrawerPanel(ov);
      }
    } catch (e) {}
  }

  var entrance = document.getElementById('admin-entrance');
  if (entrance) entrance.addEventListener('click', killFloating, true);

  var adminView = document.getElementById('admin-view');
  if (adminView && typeof MutationObserver !== 'undefined') {
    try {
      new MutationObserver(function () {
        if (!adminView.classList.contains('hidden')) killFloating();
      }).observe(adminView, { attributes: true, attributeFilter: ['class'] });
    } catch (e) { /* 老浏览器忽略 */ }
  }
})();

/* ============================================================
 * 迭代十：设置页「云端存储」卡
 * 让用户一眼看到配置到底有没有真的进数据库、两库是不是都有。
 * ============================================================ */
(function () {
  'use strict';
  var doc = document;

  var SUPABASE_SQL = [
    '-- 在 Supabase SQL Editor 里执行一次即可',
    'create table if not exists "WageSetting" (',
    '  key text primary key,',
    "  data jsonb not null default '{}'::jsonb,",
    '  sync_at text',
    ');',
    'alter table "WageSetting" enable row level security;',
    'drop policy if exists "wage_rw" on "WageSetting";',
    'create policy "wage_rw" on "WageSetting" for all using (true) with check (true);'
  ].join('\n');

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function hm(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function cardHTML() {
    var h = [];
    h.push('<section class="stg-card cc-scope" id="cloud-card">');
    h.push('<div class="stg-card-head"><h3 class="stg-card-title">云端存储</h3>');
    h.push('<span class="stg-card-note">配置与记录都存数据库</span></div>');
    h.push('<div class="cloud-state"></div>');
    h.push('<p class="cloud-tip" id="cloud-tip" hidden></p>');
    h.push('<div class="cloud-actions"><button type="button" class="cloud-btn" id="cloud-sync">立即比对</button></div>');
    h.push('</section>');
    return h.join('');
  }

  /* ---------------- 同步比对浮层（二级页面） ---------------- */

  function sheetHTML() {
    var h = [];
    h.push('<div class="cf-overlay" id="cf-overlay" hidden>');
    h.push('<div class="cf-sheet" role="dialog" aria-modal="true" aria-label="同步比对">');
    h.push('<div class="cf-sheet-head">');
    h.push('<div class="cf-sheet-ttl"><h3>同步比对</h3>');
    h.push('<span class="cf-sheet-sub" id="cf-sheet-sub">两个数据库逐项核对</span></div>');
    h.push('<button type="button" class="cf-sheet-x" id="cf-sheet-x" aria-label="关闭">');
    h.push('<svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">');
    h.push('<path d="M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>');
    h.push('</svg></button>');
    h.push('</div>');
    h.push('<div class="cf-note" id="cf-note" hidden></div>');
    h.push('<div class="cf-sheet-body cc-scope" id="cf-sheet-body">');
    h.push('<div class="cloud-report" id="cloud-report" hidden></div>');
    h.push('<div class="cf-box" id="cf-box" hidden></div>');
    h.push('</div></div></div>');
    return h.join('');
  }

  var savedY = 0, oldHtmlOv = '', oldBodyOv = '', oldStgOv = '';

  function lockPage() {
    savedY = window.scrollY || window.pageYOffset || 0;
    oldHtmlOv = doc.documentElement.style.overflow || '';
    oldBodyOv = doc.body.style.overflow || '';
    doc.documentElement.style.overflow = 'hidden';
    doc.body.style.overflow = 'hidden';
    var stg = doc.getElementById('admin-settings-view');
    oldStgOv = stg ? (stg.style.overflow || '') : '';
    if (stg) stg.style.overflow = 'hidden';
  }

  function unlockPage() {
    doc.documentElement.style.overflow = oldHtmlOv;
    doc.body.style.overflow = oldBodyOv;
    var stg = doc.getElementById('admin-settings-view');
    if (stg) stg.style.overflow = oldStgOv;
    try { window.scrollTo(0, savedY); } catch (e) { /* 忽略 */ }
  }

  function openSheet() {
    var ov = doc.getElementById('cf-overlay');
    if (!ov) return;
    ov.hidden = false;
    lockPage();
    var b = doc.getElementById('cf-sheet-body');
    if (b) b.scrollTop = 0;
  }

  function closeSheet() {
    var ov = doc.getElementById('cf-overlay');
    if (!ov || ov.hidden) return;
    ov.hidden = true;
    unlockPage();
  }

  var lastUserScroll = 0;

  function scrollBottom(force) {
    var b = doc.getElementById('cf-sheet-body');
    var ov = doc.getElementById('cf-overlay');
    if (!b || !ov || ov.hidden) return;
    if (!force && Date.now() - lastUserScroll < 1800) return;
    try { b.scrollTo({ top: b.scrollHeight, behavior: 'smooth' }); }
    catch (e) { b.scrollTop = b.scrollHeight; }
  }

  function injectSheet() {
    if (doc.getElementById('cf-overlay')) return;
    doc.body.insertAdjacentHTML('beforeend', sheetHTML());
    var ov = doc.getElementById('cf-overlay');
    var body = doc.getElementById('cf-sheet-body');
    var x = doc.getElementById('cf-sheet-x');
    if (x) x.addEventListener('click', closeSheet);
    if (ov) ov.addEventListener('click', function (e) { if (e.target === ov) closeSheet(); });
    doc.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' || e.keyCode === 27) closeSheet();
    });
    if (body) {
      body.addEventListener('scroll', function () {
        if (body.scrollHeight - body.scrollTop - body.clientHeight > 40) lastUserScroll = Date.now();
      }, { passive: true });
    }
  }

  function tip(text) {
    var el = doc.getElementById('cloud-tip');
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
    clearTimeout(tip._t);
    tip._t = setTimeout(function () { el.hidden = true; }, 2600);
  }

  function copySql() {
    var fallback = function () {
      var ta = doc.createElement('textarea');
      ta.value = SUPABASE_SQL;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      doc.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = doc.execCommand('copy'); } catch (e) { ok = false; }
      doc.body.removeChild(ta);
      tip(ok ? '建表 SQL 已复制，去 Supabase 跑一下' : '复制失败，请手动选中');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(SUPABASE_SQL).then(function () {
        tip('建表 SQL 已复制，去 Supabase 跑一下');
      }, fallback);
    } else fallback();
  }

  function paint() {
    var card = doc.getElementById('cloud-card');
    if (!card) return;
    var box = card.querySelector('.cloud-state');
    if (!box) return;

    var st = (window.WageSchemeSync && window.WageSchemeSync.status)
      ? window.WageSchemeSync.status() : null;

    if (!st) {
      box.innerHTML = '<div class="cloud-line"><span>同步模块</span><span class="cloud-badge bad">未就绪</span></div>';
      return;
    }

    var sbOk = !!st.supabase;
    var sbText = sbOk ? '已连接' : (st.sbMissing ? '缺少 WageSetting 表' : '未连接');
    var html = '';
    html += '<div class="cloud-line"><span>LeanCloud</span>';
    html += '<span class="cloud-badge ' + (st.lean ? 'ok' : 'bad') + '">' + (st.lean ? '已连接' : '未连接') + '</span></div>';
    html += '<div class="cloud-line"><span>Supabase</span>';
    html += '<span class="cloud-badge ' + (sbOk ? 'ok' : 'bad') + '">' + sbText + '</span></div>';
    html += '<div class="cloud-line cloud-sub"><span>最近同步</span><span>';
    html += (st.lastSync ? hm(st.lastSync) : '尚未同步') + (st.dirty ? ' · 待写入' : '');
    html += '</span></div>';

    if (st.err && st.err.length) {
      html += '<div class="cloud-err">' + esc(st.err[0]) + '</div>';
    }
    if (st.sbMissing) {
      html += '<button type="button" class="cloud-btn cloud-btn-line" id="cloud-sql">复制 Supabase 建表 SQL</button>';
    }
    box.innerHTML = html;

    var sqlBtn = doc.getElementById('cloud-sql');
    if (sqlBtn) sqlBtn.addEventListener('click', copySql);
    bindScan();
  }

  function tagText(t) {
    if (t === 'ok') return '一致';
    if (t === 'warn') return '有差异';
    if (t === 'plan') return '待写入';
    if (t === 'fix') return '已写入';
    return '缺失';
  }

  function nowClock() {
    var d = new Date();
    var p = function (n) { return String(n).padStart(2, '0'); };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function reportStep(s, i) {
    var no = i < 10 ? ('0' + i) : String(i);
    var html = '';
    html += '<div class="cr-step">';
    html += '<div class="cr-row"><span class="cr-no">' + no + '</span>';
    html += '<span class="cr-name">' + esc(s.title) + '</span>';
    html += '<span class="cr-tag ' + (s.tag || 'ok') + '">' + tagText(s.tag) + '</span></div>';
    if (s.lines && s.lines.length) {
      html += '<ul class="cr-lines">';
      for (var k = 0; k < s.lines.length; k++) {
        html += '<li>' + esc(s.lines[k]) + '</li>';
      }
      html += '</ul>';
    }
    html += '</div>';
    return html;
  }

  function reportSummary(rep) {
    var n = (rep.items || []).length;
    var concl = n
      ? ('发现 ' + n + ' 处不一致，请在下面勾选要同步哪些')
      : '两个数据库完全一致，没有任何差异';
    var meta = [];
    if (rep.ms) meta.push('用时 ' + (rep.ms / 1000).toFixed(1) + ' 秒');
    if (rep.lcBills != null && rep.sbBills != null) {
      meta.push('工时记录 LeanCloud ' + rep.lcBills + ' / Supabase ' + rep.sbBills);
    }
    meta.push(n ? '本轮只比对，没有改动任何数据' : '无需同步');
    return '<div class="cr-sum"><div class="cr-sum-t">' + esc(concl) +
      '</div><div class="cr-sum-m">' + esc(meta.join(' · ')) + '</div></div>';
  }

  /* ---------------- 比对 → 差异清单 → 勾选同步 ---------------- */

  var lastItems = [];

  function bindScan() {
    var btn = doc.getElementById('cloud-sync');
    if (btn && !btn._bound) {
      btn._bound = true;
      btn.addEventListener('click', runScan);
    }
  }

  function runScan() {
    var btn = doc.getElementById('cloud-sync');
    var box = doc.getElementById('cloud-report');
    var cfBox = doc.getElementById('cf-box');
    var sub = doc.getElementById('cf-sheet-sub');

    injectSheet();
    openSheet();
    if (btn) { btn.disabled = true; btn.textContent = '比对中…'; btn.classList.add('is-busy'); }
    if (cfBox) { cfBox.hidden = true; cfBox.innerHTML = ''; }
    if (box) {
      box.hidden = false;
      box.innerHTML = '<div class="cr-head-line">同步报告 · ' + nowClock() + '</div>';
    }
    if (sub) sub.textContent = '正在读取两个数据库…';
    var note = doc.getElementById('cf-note');
    if (note) { note.hidden = true; note.textContent = ''; }
    scrollBottom(true);

    var append = function (s, i) {
      if (!box) return;
      box.insertAdjacentHTML('beforeend', reportStep(s, i));
      scrollBottom(false);
    };
    var done = function () {
      if (btn) { btn.disabled = false; btn.textContent = '重新比对'; btn.classList.remove('is-busy'); }
      paint();
    };
    try {
      window.WageSchemeSync.audit(append).then(function (r) {
        if (box) box.insertAdjacentHTML('beforeend', reportSummary(r));
        var n = (r.items || []).length;
        if (sub) sub.textContent = (n ? '发现 ' + n + ' 处不一致' : '两库完全一致') + ' · ' + nowClock();
        renderDiff(r.items || []);
        scrollBottom(true);
        done();
      }, function (e) {
        if (box) {
          box.insertAdjacentHTML('beforeend',
            '<div class="cr-err">比对失败：' + esc(String((e && e.message) || e)) + '</div>');
        }
        if (sub) sub.textContent = '比对失败 · 检查网络或登录状态';
        scrollBottom(true);
        done();
      });
    } catch (e) { done(); }
  }

  function renderDiff(items) {
    var box = doc.getElementById('cf-box');
    if (!box) return;
    lastItems = items || [];
    if (!lastItems.length) { box.hidden = true; box.innerHTML = ''; return; }

    var h = [];
    h.push('<div class="cf-head"><span class="cf-title">发现 ' + lastItems.length + ' 处不一致</span>');
    h.push('<button type="button" class="cf-all" id="cf-all">全不选</button></div>');
    h.push('<ul class="cf-list" id="cf-list">');
    lastItems.forEach(function (it) {
      h.push('<li class="cf-item" data-id="' + esc(it.id) + '">');
      h.push('<label class="cf-lab">');
      h.push('<input type="checkbox" class="cf-ck" value="' + esc(it.id) + '" checked>');
      h.push('<span class="cf-txt">' + esc(it.label) + '</span>');
      h.push('<span class="cf-act">' + esc(it.note || '') + '</span>');
      h.push('</label><span class="cf-res"></span></li>');
    });
    h.push('</ul>');
    h.push('<div class="cf-actions">');
    h.push('<button type="button" class="cloud-btn cf-go" id="cf-go">同步选中</button>');
    h.push('<button type="button" class="cloud-btn cf-goall" id="cf-goall">全部同步</button>');
    h.push('</div>');
    box.innerHTML = h.join('');
    box.hidden = false;

    var ck = box.querySelectorAll('.cf-ck');
    function refresh() {
      var n = 0, i;
      for (i = 0; i < ck.length; i++) if (ck[i].checked) n++;
      var go = doc.getElementById('cf-go');
      if (go) { go.disabled = n === 0; go.textContent = '同步选中（' + n + '）'; }
      var all = doc.getElementById('cf-goall');
      if (all) all.textContent = '全部同步（' + lastItems.length + '）';
    }
    var i2;
    for (i2 = 0; i2 < ck.length; i2++) ck[i2].addEventListener('change', refresh);
    refresh();

    var allBtn = doc.getElementById('cf-all');
    if (allBtn) {
      allBtn.addEventListener('click', function () {
        var anyOff = false, a, b;
        for (a = 0; a < ck.length; a++) if (!ck[a].checked) anyOff = true;
        for (b = 0; b < ck.length; b++) ck[b].checked = anyOff;
        allBtn.textContent = anyOff ? '全不选' : '全选';
        refresh();
      });
    }

    var go = doc.getElementById('cf-go');
    if (go) go.addEventListener('click', function () { runApply(false); });
    var goall = doc.getElementById('cf-goall');
    if (goall) goall.addEventListener('click', function () { runApply(true); });
    scrollBottom(true);
  }

  function findLi(box, id) {
    var lis = box.querySelectorAll('.cf-item');
    for (var i = 0; i < lis.length; i++) {
      if (lis[i].getAttribute('data-id') === id) return lis[i];
    }
    return null;
  }

  function runApply(all) {
    var box = doc.getElementById('cf-box');
    if (!box) return;
    var ck = box.querySelectorAll('.cf-ck');
    var sel = [], i;
    for (i = 0; i < ck.length; i++) {
      if (all || ck[i].checked) {
        for (var j = 0; j < lastItems.length; j++) {
          if (lastItems[j].id === ck[i].value) { sel.push(lastItems[j]); break; }
        }
      }
    }
    if (!sel.length) { tip('先在清单里勾选要同步的项'); return; }

    var btns = box.querySelectorAll('.cf-go, .cf-goall, .cf-all');
    for (i = 0; i < btns.length; i++) btns[i].disabled = true;
    var cks = box.querySelectorAll('.cf-ck');
    for (i = 0; i < cks.length; i++) cks[i].disabled = true;

    var n = 0;
    window.WageSchemeSync.apply(sel, function (r, idx, total) {
      n++;
      var li = findLi(box, r.id);
      if (li) {
        li.className = 'cf-item ' + (r.ok ? 'is-done' : 'is-fail');
        var res = li.querySelector('.cf-res');
        if (res) res.textContent = (r.ok ? '✓ ' : '✗ ') + (r.note || '');
        var c = li.querySelector('.cf-ck');
        if (c) c.checked = false;
      }
    }).then(function (res) {
      var okN = 0, k;
      for (k = 0; k < res.length; k++) if (res[k].ok) okN++;
      var failN = res.length - okN;
      var items = box.querySelectorAll('.cf-item');
      for (var q = 0; q < items.length; q++) items[q].classList.add('is-locked');
      var go = doc.getElementById('cf-go');
      if (go) go.textContent = '已完成';
      var ga = doc.getElementById('cf-goall');
      if (ga) ga.textContent = '已完成';
      var note = doc.getElementById('cf-note');
      if (note) {
        note.hidden = false;
        note.className = 'cf-note' + (failN ? ' bad' : '');
        note.textContent = failN
          ? ('同步完成：成功 ' + okN + ' 项，失败 ' + failN + ' 项 · 想重试就先点右上角关闭，再重新比对')
          : ('已同步 ' + okN + ' 项，两个数据库现在一致 · 想复核可点「重新比对」');
      }
      var subMsg = doc.getElementById('cf-sheet-sub');
      if (subMsg) {
        subMsg.textContent = '已同步 ' + okN + ' 项' + (failN ? '（失败 ' + failN + ' 项）' : '') + ' · 刷新页面后生效';
      }
      tip('已同步 ' + okN + ' 项' + (failN ? '，失败 ' + failN + ' 项' : '') + '，刷新页面后生效');
      var btn = doc.getElementById('cloud-sync');
      if (btn) { btn.disabled = false; btn.textContent = '重新比对'; btn.classList.remove('is-busy'); }
      paint();
    }, function (e) {
      var subErr = doc.getElementById('cf-sheet-sub');
      if (subErr) subErr.textContent = '同步出错：' + String((e && e.message) || e).slice(0, 80);
      tip('同步出错：' + String((e && e.message) || e).slice(0, 80));
      var btn = doc.getElementById('cloud-sync');
      if (btn) { btn.disabled = false; btn.textContent = '重新比对'; }
    });
  }

  function inject() {
    injectSheet();
    var host = doc.getElementById('admin-settings-view');
    if (!host || host.classList.contains('hidden')) return;
    var page = host.querySelector('.stg-page');
    if (!page) return;
    if (!doc.getElementById('cloud-card')) page.insertAdjacentHTML('beforeend', cardHTML());
    bindScan();
    paint();
  }

  var mounted = false;
  function mount() {
    if (mounted) return;
    mounted = true;
    inject();
    if (window.MutationObserver) {
      var host = doc.getElementById('admin-settings-view');
      if (host) {
        new MutationObserver(function () { setTimeout(inject, 0); })
          .observe(host, { childList: true, subtree: false, attributes: true, attributeFilter: ['class'] });
      }
    }
    setInterval(function () {
      if (doc.getElementById('cloud-card')) paint();
    }, 1500);
  }

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
