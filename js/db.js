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
    'type', 'mealSelectVal'
  ];

  // 只保留白名单字段，并把 money / allowance 规整成数字（避免 "111.538" 这种字符串进库）
  function pickBill(data, { withLegacy = true, keepObjectId = true } = {}) {
    const out = {};
    BILL_FIELDS.forEach(k => {
      if (!withLegacy && (k === 'type' || k === 'mealSelectVal')) return;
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
      // 按业务日期查一行（「当天已有记录就覆盖」用）
      async findByDate(date) {
        if (!date) return null;
        const where = encodeURIComponent(JSON.stringify({ date }));
        const r = await req('GET', `/1.1/classes/${cls}?where=${where}&limit=1&order=-createdAt`);
        const rows = (r && r.results) || [];
        return rows[0] || null;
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
        const { json } = await req('POST', table, pickBill(data), { 'Prefer': 'return=representation' });
        const row = Array.isArray(json) ? json[0] : json;
        return (row && row.id) || '';
      },

      async createMany(list) {
        const ids = [];
        for (const part of chunk(list, 200)) {
          const rows = part.map(d => pickBill(d));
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
        await req('PATCH', `${table}?id=eq.${encodeURIComponent(id)}`, pickBill(data),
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
        const { json } = await req('PATCH', `${table}?objectId=eq.${encodeURIComponent(objectId)}`,
          pickBill(data, { keepObjectId: false }), { 'Prefer': 'return=representation' });
        return (json || []).length;
      },

      // 按业务日期查一行（「当天已有记录就覆盖」用；同一天有多行时取最新的一行）
      async findByDate(date) {
        if (!date) return null;
        const { json } = await req('GET',
          `${table}?select=*&date=eq.${encodeURIComponent(date)}&order=createdAt.desc&limit=1`);
        const row = (json || [])[0];
        return row ? normalize(row) : null;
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

  return {
    create,
    BILL_FIELDS,
    pickBill,
    SUPABASE_SQL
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
        await AV.Object.createWithoutData('Bill', id).fetch();
        return true;
      } catch (e) {
        return false;
      }
    },
    // 按业务日期查一行（一天一条：新增当天已有记录时改为覆盖）
    async findByDate(date) {
      if (!date) return null;
      const Bill = oldBillClass();
      const q = new AV.Query(Bill);
      q.equalTo('date', date);
      q.descending('createdAt');
      q.limit(1);
      const rows = await q.find();
      const one = (rows || [])[0];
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
          // objectId 对不上：按日期兜底，把那天残留的那行删掉
          const byDate = await db.findByDate(data.date);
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
        // 新库里没有这个 objectId：如果当天已有一行（objectId 不同，例如之前只在新库建过），就地覆盖并把它对齐
        const byDate = data && data.date ? await db.findByDate(data.date) : null;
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

    // 「一天一条」：新增时若该库当天已有记录，就覆盖它，而不是再插一条
    async function upsertNewByDate(payload, preferObjectId) {
      const db = getDb();
      const date = payload && payload.date;
      const byDate = date ? await db.findByDate(date) : null;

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
      if (needLean) {
        emit({ phase: 'start', target: 'lean', name: oldName, index: 1, total: stepTotal });
        try {
          if (isEdit) { await oldOps.update(oldId0, payload); oldExists = true; }
          else {
            // 一天一条：旧库当天已有记录就直接覆盖，不再插第二条
            const sameDay = await oldOps.findByDate(payload.date);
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
      if (oldErr && !oldOk && newOk && !oldExists) note = '该记录只存在于 Supabase';

      const result = buildResult(mode, parts, ok, note);
      result.id = oldOk ? oldId : finalId;
      log(result);
      return result;
    }

    // 删除（date 可选：新库里 objectId 对不上时，按业务日期找到那天那行再删，避免残留重复行）
    async function removeRecord(objectId, source, date) {
      const key = SOURCES[source] ? source : getSource();
      const targets = SOURCES[key].targets;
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
            await mirrorWithRetry('remove', id, date ? { date } : null);
            newOk = true;
          } catch (e) {
            newErr = errText(e);
            queueAdd({ mode, objectId: id, data: date ? { date } : null, ts: Date.now(), reason: newErr });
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
    async pingNew() { await getNewDB().ping(); return true; },
    async counts() {
      const out = { lean: null, supabase: null };
      try { const r = await AV_OPS.list(); out.lean = r.length; } catch (e) { out.lean = '读取失败'; }
      try { out.supabase = await getNewDB().count(); } catch (e) { out.supabase = '读取失败'; }
      return out;
    }
  };
});
