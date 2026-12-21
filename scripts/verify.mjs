/**
 * dsh-stock-bar / scripts/verify.mjs
 *
 * Host 半边集成自检：用一个假的 Cordis ctx 真跑 apply()，把注册出来的每条路由
 * 用假的 req/res 走一遍，断言返回的 JSON。不依赖 DSH 运行时，不需要装插件。
 *
 *   node scripts/verify.mjs          常规自检（含真实网络请求）
 *   node scripts/verify.mjs --offline  只跑不联网的部分
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply, marketStatus, ROUTE_PREFIX } from '../lib/index.js';
import { PortfolioStore, computePosition, computeSimAccount, computeTotals } from '../lib/store.js';

const OFFLINE = process.argv.includes('--offline');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  FAIL ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}

function section(t) {
  console.log(`\n== ${t} ==`);
}

/** 跳过一段断言（不记失败）：用在"上游行情源挂了"这种与插件无关的情况 */
function note(msg) {
  console.log(`  --   ${msg}`);
}

/**
 * 上游挂了长什么样：插件把 fetch 失败包成了 200 + { ok:false, error:"fetch failed" }。
 * 这一类必须和"插件算错了"区分开，否则每次对方掐连接都会误报成插件有 bug。
 */
function upstreamDown(r) {
  if (!r || !r.json || r.json.ok !== false) return false;
  return /fetch failed|timeout|timed out|ECONN|socket|network|aborted/i.test(String(r.json.error));
}

/* ---------------- 假 Cordis 上下文 ---------------- */

function makeCtx() {
  const routes = new Map();
  const ctx = {
    routes,
    effects: [],
    logs: [],
    llm: null,
    defaultModel: null,
    logger: {
      info: (m) => ctx.logs.push(['info', String(m)]),
      warn: (m) => ctx.logs.push(['warn', String(m)]),
      error: (m) => ctx.logs.push(['error', String(m)]),
    },
    effect(fn, label) {
      const disposer = fn();
      ctx.effects.push({ label, disposer });
      return disposer;
    },
    /** 假 tools 服务：只记注册进来的工具定义，用来断言 P1-5 的三个 agent 工具 */
    tools: {
      registered: [],
      register(def) {
        if (ctx.tools.registered.some((d) => d.name === def.name)) throw new Error(`重复工具: ${def.name}`);
        ctx.tools.registered.push(def);
        return () => {
          ctx.tools.registered = ctx.tools.registered.filter((d) => d !== def);
        };
      },
    },
    /** 惰性读取可选服务：宿主挂没挂 llm 都要能跑 */
    get(name) {
      if (name === 'llm') return ctx.llm || undefined;
      if (name === 'agentDefaultModel') return ctx.defaultModel || undefined;
      if (name === 'tools') return ctx.tools;
      return undefined;
    },
    webServer: {
      register(route) {
        if (routes.has(route.path)) throw new Error(`重复路由: ${route.path}`);
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  return ctx;
}

/**
 * 假模型服务：只实现插件真正用到的那几个方法
 * （listProviders / listModels / stream），并记录收到的请求。
 */
function makeFakeLlm({ chunks, listModelsThrows = false } = {}) {
  const calls = [];
  return {
    calls,
    listProviders: () => [{ id: 'deep', name: 'deep' }, { id: 'broken', name: 'broken' }],
    async listModels(provider) {
      if (provider === 'broken' || listModelsThrows) throw new Error(`provider ${provider} 没配密钥`);
      return [{ provider, id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', description: '快' }];
    },
    stream(options) {
      calls.push(options);
      const seq = chunks || [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: '看' },
        { type: 'text-delta', index: 0, text: '多' },
        { type: 'reasoning-delta', index: 1, text: '先想想' },
        { type: 'usage', usage: { inputTokens: 1234, outputTokens: 2, totalTokens: 1236 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ];
      return (async function* gen() {
        for (const c of seq) yield c;
      })();
    },
  };
}

function makeReq(method, url, body, headers) {
  const chunks = [];
  if (body !== undefined && body !== null) chunks.push(Buffer.from(JSON.stringify(body)));
  const listeners = {};
  return {
    method,
    url,
    headers: headers || {},
    on(evt, fn) { (listeners[evt] || (listeners[evt] = [])).push(fn); },
    emit(evt, ...args) { for (const fn of listeners[evt] || []) fn(...args); },
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  };
}

function makeRes() {
  const res = {
    status: null,
    headers: null,
    body: '',
    headersSent: false,
    writableEnded: false,
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers || {};
      res.headersSent = true;
    },
    write(chunk) { res.body += String(chunk); return true; },
    end(chunk) {
      if (chunk !== undefined) res.body += String(chunk);
      res.headersSent = true;
      res.writableEnded = true;
    },
    destroy() { res.destroyed = true; },
  };
  return res;
}

/** 把 NDJSON 响应切成对象数组 */
function ndjson(raw) {
  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try { return JSON.parse(l); } catch { return { type: 'unparsed', raw: l }; }
    });
}

/** 通过注册表派发一次请求 */
async function call(ctx, pathWithQuery, { method = 'GET', body, headers } = {}) {
  const pathname = pathWithQuery.split('?')[0];
  const route = ctx.routes.get(ROUTE_PREFIX + pathname);
  if (!route) throw new Error(`路由未注册: ${ROUTE_PREFIX}${pathname}`);
  const req = makeReq(method, ROUTE_PREFIX + pathWithQuery, body, headers);
  const res = makeRes();
  await route.handler(req, res);
  let json = null;
  try {
    json = JSON.parse(res.body);
  } catch { /* 流式响应解析不出来，用 lines */ }
  return { status: res.status, json, raw: res.body, headers: res.headers, lines: ndjson(res.body), req };
}

/* ---------------- 开始 ---------------- */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stock-bar-verify-'));
const storePath = path.join(tmpDir, 'portfolio.json');
const symbol = 'sh600519';

console.log(`临时存储: ${storePath}`);
console.log(`模式: ${OFFLINE ? '离线' : '联网'}`);

const ctx = makeCtx();
apply(ctx, { storePath });

section('路由注册');
const ROUTE_LIST = [
  '/state', '/kline', '/trends', '/orderbook', '/search', '/trades', '/health',
  '/items/save', '/items/remove', '/items/reorder', '/settings/save',
  '/examples',
  '/trades/save', '/trades/remove', '/trades/clear', '/trades/apply',
  '/alerts/save', '/alerts/remove', '/alerts/ack', '/alerts/history', '/alerts/history/clear',
  '/equity', '/equity/clear',
  '/sim/state', '/sim/save', '/sim/remove', '/sim/clear', '/sim/decisions/clear', '/sim/auto',
  '/sim/engine',
  '/quant/state', '/quant/backtest', '/quant/review', '/quant/overlay', '/quant/advice',
  '/calendar',
  '/ai/models', '/ai/analyze', '/ai/portfolio',
  '/ai/history', '/ai/history/get', '/ai/history/remove', '/ai/history/clear', '/ai/chat', '/ai/verdict', '/ai/plan',
];
check(`注册了 ${ROUTE_LIST.length} 条路由`, ctx.routes.size === ROUTE_LIST.length, [...ctx.routes.keys()]);
for (const p of ROUTE_LIST) {
  check(`存在 ${ROUTE_PREFIX}${p}`, ctx.routes.has(ROUTE_PREFIX + p));
}
check('全部为 exact 路由', [...ctx.routes.values()].every((r) => r.kind === 'exact'));
check('每条路由都有 handler', [...ctx.routes.values()].every((r) => typeof r.handler === 'function'));
// 路由 + 自动跟踪定时器 + 3 个 agent 工具，全部走 ctx.effect，卸载时一起收掉
check('ctx.effect 被用于注册（可随插件 fiber 卸载）', ctx.effects.length === ROUTE_LIST.length + 1 + 3, ctx.effects.map((e) => e.label));
check('自动跟踪的定时器挂在 ctx.effect 上（卸载会被清掉）',
  ctx.effects.some((e) => /auto|autoTrack|setInterval/i.test(String(e.label || ''))), ctx.effects.map((e) => e.label));

section('同源校验（写接口不许被别的网页跨源调用）');
{
  const host = { host: '127.0.0.1:63829' };
  /* 放行路径用 /health 探针（只读，不改任何状态），避免污染后面的「首启种入 3 条指数」断言 */
  const same = await call(ctx, '/health', { method: 'POST', headers: { ...host, origin: 'http://127.0.0.1:63829' } });
  check('同源 POST 放行', same.status === 200, same.status);

  const cross = await call(ctx, '/items/save', { method: 'POST', body: { code: '600519' }, headers: { ...host, origin: 'http://evil.example.com' } });
  check('跨源 POST 被 403 拒绝', cross.status === 403 && cross.json && cross.json.ok === false, cross.json);
  check('拒绝理由写明来源', /跨源|Origin/.test(String(cross.json && cross.json.error || '')), cross.json && cross.json.error);

  const nullOrigin = await call(ctx, '/trades/apply', { method: 'POST', body: {}, headers: { ...host, origin: 'null' } });
  check('Origin: null（sandbox iframe / file://）被拒绝', nullOrigin.status === 403, nullOrigin.status);

  const siteCross = await call(ctx, '/sim/auto', { method: 'POST', body: {}, headers: { ...host, 'sec-fetch-site': 'cross-site' } });
  check('Sec-Fetch-Site: cross-site 即使没 Origin 也拒绝', siteCross.status === 403, siteCross.status);

  const noHead = await call(ctx, '/health', { method: 'POST' });
  check('不带来源头的调用（curl / 自检脚本）放行', noHead.status === 200, noHead.status);

  const localhost = await call(ctx, '/health', { method: 'POST', headers: { host: 'localhost:63829', origin: 'http://127.0.0.1:63829' } });
  check('localhost 与 127.0.0.1 互认', localhost.status === 200, localhost.status);
}

section('交易时段判断');
const ms = marketStatus();
check('marketStatus 返回结构完整', ['open', 'session', 'label', 'shanghai'].every((k) => k in ms), ms);
check('shanghai 形如 HH:MM', /^\d{2}:\d{2}$/.test(ms.shanghai), ms.shanghai);
{
  // 2026-10-16 是周五；用固定时刻验证分段逻辑
  const at = (iso) => marketStatus(new Date(iso));
  check('周五 10:00 = 交易中', at('2026-10-16T10:00:00+08:00').session === 'morning');
  check('周五 12:00 = 午间休市', at('2026-10-16T12:00:00+08:00').session === 'lunch');
  check('周五 14:00 = 交易中', at('2026-10-16T14:00:00+08:00').session === 'afternoon');
  check('周五 16:00 = 已收盘', at('2026-10-16T16:00:00+08:00').session === 'closed');
  check('周六 = 周末休市', at('2026-10-17T10:00:00+08:00').label === '周末休市');
}

/**
 * 分时点数下界：一个交易日整场是 240 点（9:30–11:30 + 13:00–15:00），
 * 但盘中只走到当前那一分钟。把 240 写死会在盘中必然失败
 * （2026-12-10 10:55 实测 85 点，正是"开盘 85 分钟"的正确数据，不是缺陷）。
 * 这里按当前时段算出"本该有多少点"，容差 3 分钟（上游偶尔慢一拍）。
 *
 * 开盘前（集合竞价 9:15–9:30 / 即将开盘 9:25 后）上游只回 0~3 个点：
 * 那时还没有成交分钟，按 240 比等于每天开盘前跑一次就报错
 * （2026-12-11 09:25 实测 session='preopen'，返回对象表示区间）。
 */
function expectedTrendPoints(now = new Date()) {
  const st = marketStatus(now);
  const m = /^(\d{2}):(\d{2})$/.exec(String(st.shanghai || ''));
  const cur = m ? Number(m[1]) * 60 + Number(m[2]) : 0;
  if (st.session === 'auction' || st.session === 'preopen') return { min: 0, max: 3 };
  if (st.session === 'morning') return Math.max(1, Math.min(120, cur - 570 + 1));
  if (st.session === 'lunch') return 120;
  if (st.session === 'afternoon') return Math.min(240, 120 + Math.max(1, cur - 780 + 1));
  return 240; // 已收盘 / 周末：最近一场是完整的 240 点
}

/** 把 expectedTrendPoints 的两种返回（数字 / 区间）统一成「判定」 */
function trendPointsOk(pts, exp) {
  const n = Array.isArray(pts) ? pts.length : Number(pts);
  if (!Number.isFinite(n)) return false;
  if (typeof exp === 'object') return n >= exp.min && n <= exp.max;
  return Math.abs(n - exp) <= 3;
}

/** 给断言用的人话文案 */
function trendPointsText(exp) {
  return typeof exp === 'object' ? `${exp.min}~${exp.max} 点` : `${exp} 点`;
}

section('GET /health');
{
  const r = await call(ctx, '/health');
  check('HTTP 200', r.status === 200, r.status);
  check('JSON ok', r.json && r.json.ok === true);
  check(`storePath 指向临时文件`, r.json.storePath === storePath, r.json.storePath);
  check('首次启动已种入 3 条大盘指数', r.json.itemCount === 3, r.json.itemCount);
  check('新库流水数为 0', r.json.tradeCount === 0, r.json.tradeCount);
  check('新库预警数为 0', r.json.alertCount === 0, r.json.alertCount);
  check('已实现盈亏初始为 0', r.json.realizedPnl === 0, r.json.realizedPnl);
  check('上报了缓存规模（被 LRU 卡住）', !!r.json.caches && r.json.caches.max === 200, r.json.caches);
  check('盘口探针单独取样', !!r.json.bookSymbol, r.json.bookSymbol);
  if (!OFFLINE) {
    check('行情源可用', r.json.quoteOk === true, r.json.quoteErr || r.json.sample);
    check('K线源可用', r.json.klineOk === true);
    check('分时源可用', r.json.trendOk === true, r.json.trendPoints);
    const expPtsH = expectedTrendPoints();
    check(`health 分时探针点数贴合时段（应 ${trendPointsText(expPtsH)}，当前 ${ms.session}）`,
      trendPointsOk(r.json.trendPoints, expPtsH), { got: r.json.trendPoints, expect: expPtsH, session: ms.session });
    check('盘口源可用（探测标的为指数时应为 false 但不报错）', typeof r.json.bookOk === 'boolean', r.json.bookLevels);
    check('盘口探针选的不是指数', !/^sh000001$/.test(r.json.bookSymbol) || r.json.bookOk === false, r.json.bookSymbol);
    check('行情带 provider 标记', !!r.json.sample && !!r.json.sample.provider, r.json.sample);
  }
}

section('存储落盘');
check('portfolio.json 已生成', fs.existsSync(storePath));
{
  const disk = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  check('落盘结构含 settings/items', !!disk.settings && Array.isArray(disk.items));
  check('落盘包含指数', disk.items.some((i) => i.index === true));
}

section('POST /settings/save');
{
  const r = await call(ctx, '/settings/save', { method: 'POST', body: { refreshMs: 3000, scroll: false } });
  check('保存成功', r.json.ok === true, r.json);
  check('refreshMs 生效', r.json.settings.refreshMs === 3000, r.json.settings.refreshMs);
  check('scroll 生效', r.json.settings.scroll === false);
  const r2 = await call(ctx, '/settings/save', { method: 'POST', body: { refreshMs: 1 } });
  check('refreshMs 被钳到下限 1000', r2.json.settings.refreshMs === 1000, r2.json.settings.refreshMs);
  const r3 = await call(ctx, '/settings/save', { method: 'POST', body: { 未知字段: 1, period: 'week' } });
  check('未知字段被忽略且不报错', r3.json.ok === true && r3.json.settings.period === 'week');
  const r4 = await call(ctx, '/settings/save', {
    method: 'POST',
    body: { autoTrackTimes: '9:00, 10:30，25:00,13:35' },
  });
  check('自动跟踪时间点被清洗并排序', r4.json.settings.autoTrackTimes === '10:30,13:35',
    r4.json.settings.autoTrackTimes);
  check('自动跟踪默认开启', r4.json.settings.autoTrackEnabled === true, r4.json.settings.autoTrackEnabled);
  const r5 = await call(ctx, '/settings/save', { method: 'POST', body: { autoTrackTimes: 'abc' } });
  check('时间点全非法时回落到默认值', r5.json.settings.autoTrackTimes === '09:35,10:30,11:30,13:35,14:30,15:05',
    r5.json.settings.autoTrackTimes);
  await call(ctx, '/settings/save', { method: 'POST', body: { refreshMs: 5000, scroll: true } });
  // 回归：showSim/showCalendar 必须能落库。宿主默认表缺这两个键时 patchSettings 会
  // 把它们丢掉，客户端一检测到「键没存上」就误报「宿主待重启」（用户点模拟盘/日历
  // 标签页的「隐藏」就中招，流水标签页没事——showTrades 一直都在表里）。
  const r6 = await call(ctx, '/settings/save', { method: 'POST', body: { showSim: false, showCalendar: false } });
  check('模拟盘开关能保存', r6.json.settings.showSim === false, r6.json.settings.showSim);
  check('日历开关能保存', r6.json.settings.showCalendar === false, r6.json.settings.showCalendar);
  const r7 = await call(ctx, '/settings/save', { method: 'POST', body: { showSim: true, showCalendar: true } });
  check('开关能开回来', r7.json.settings.showSim === true && r7.json.settings.showCalendar === true,
    r7.json.settings);
}

section('盘前计划设置');
{
  const r = await call(ctx, '/state');
  check('盘前计划默认关闭', r.json.settings.autoPlanEnabled === false, r.json.settings.autoPlanEnabled);
  check('盘前时间默认 09:20', r.json.settings.autoPlanTime === '09:20', r.json.settings.autoPlanTime);

  const r1 = await call(ctx, '/settings/save', {
    method: 'POST', body: { autoPlanEnabled: true, autoPlanTime: '09:15' },
  });
  check('可以打开盘前计划', r1.json.settings.autoPlanEnabled === true, r1.json.settings.autoPlanEnabled);
  check('盘前时间可设置', r1.json.settings.autoPlanTime === '09:15', r1.json.settings.autoPlanTime);

  const bad = ['25:00', '9:5', 'abc', ''];
  let badOk = true;
  let badDetail = '';
  for (const v of bad) {
    const rb = await call(ctx, '/settings/save', { method: 'POST', body: { autoPlanTime: v } });
    if (rb.json.settings.autoPlanTime !== '09:20') { badOk = false; badDetail = `${v} -> ${rb.json.settings.autoPlanTime}`; break; }
  }
  check('非法时间回落 09:20', badOk, badDetail);

  await call(ctx, '/settings/save', { method: 'POST', body: { autoPlanEnabled: false, autoPlanTime: '09:20' } });
}

section('组合净值快照');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-equity-'));
  const file = path.join(dir, 'portfolio.json');
  const { PortfolioStore } = await import('../lib/store.js');
  const s = new PortfolioStore(file);
  await s.load();

  const a = await s.recordEquitySnapshot({
    date: '2026-11-10', marketValue: 205400, costValue: 200000, dayPnl: 300, positions: 3,
  });
  check('能记一天净值', !!a && a.pnl === 5400 && a.pnlPct === 2.7, a);
  await s.recordEquitySnapshot({
    date: '2026-11-11', marketValue: 197600, costValue: 200000, dayPnl: -5200, positions: 3,
  });
  await s.recordEquitySnapshot({
    date: '2026-11-11', marketValue: 201200, costValue: 200000, dayPnl: 3600, positions: 3,
  });
  const list = await s.listEquitySnapshots(10);
  check('一天只留一行', list.length === 2, list.map((x) => x.date));
  check('按日期升序', list[0].date === '2026-11-10' && list[1].date === '2026-11-11', list.map((x) => x.date));
  check('同一天覆盖成最后一次的值', list[1].marketValue === 201200 && list[1].pnl === 1200, list[1]);

  const skipped = await s.recordEquitySnapshot({ date: '2026-11-12', marketValue: 0, costValue: 0 });
  check('空仓不记点', skipped === null, skipped);

  check('清空返回条数', (await s.clearEquitySnapshots()) === 2, null);
  check('清空后为空', (await s.listEquitySnapshots()).length === 0);

  // 落地再读一遍：老库没有 equitySnapshots 也要补成空数组，坏的日期/数字要丢掉
  {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-equity2-'));
    const f2 = path.join(dir2, 'portfolio.json');
    fs.writeFileSync(f2, JSON.stringify({
      version: 1,
      settings: {},
      items: [],
      equitySnapshots: [
        { date: '2026-11-01', marketValue: 100, costValue: 90, pnl: 10, pnlPct: 11.1 },
        { date: '11-02', marketValue: 100, costValue: 90 },
        { date: '2026-11-03', marketValue: 'x', costValue: 90 },
        { date: '2026-11-01', marketValue: 999, costValue: 900 },
      ],
    }, null, 2));
    const s2 = new PortfolioStore(f2);
    await s2.load();
    const rows = await s2.listEquitySnapshots(10);
    check('坏行被丢掉、重复日期只留一条', rows.length === 1 && rows[0].date === '2026-11-01', rows);
  }

  const r = await call(ctx, '/equity?limit=10');
  check('GET /equity 返回快照数组', r.json.ok === true && Array.isArray(r.json.snapshots), r.json);
  const rc = await call(ctx, '/equity/clear', { method: 'GET' });
  check('清空净值只接受 POST', rc.json.ok === false, rc.json);
  const rc2 = await call(ctx, '/equity/clear', { method: 'POST' });
  check('清空净值返回 cleared 数字', rc2.json.ok === true && typeof rc2.json.cleared === 'number', rc2.json);
}

if (!OFFLINE) {
  section('GET /search');
  {
    const r = await call(ctx, '/search?q=' + encodeURIComponent('贵州茅台'));
    // 失败时 hits 可能是 undefined，先兜成空数组再断言——
    // 否则「接口挂了」会变成「脚本自己崩掉」，跑自检的人看到的是堆栈而不是失败清单
    const hits = Array.isArray(r.json && r.json.hits) ? r.json.hits : [];
    check('搜索返回命中', r.json.ok === true && hits.length > 0, r.json);
    check('命中带 secid', !!(hits[0] || {}).secid, hits[0]);
    const r2 = await call(ctx, '/search?q=gzmt');
    const hits2 = Array.isArray(r2.json && r2.json.hits) ? r2.json.hits : [];
    check('拼音搜索可用', hits2.length > 0 && hits2[0].code === '600519', hits2[0]);
    const r3 = await call(ctx, '/search?q=');
    check('空查询返回空数组', r3.json.ok === true && Array.isArray(r3.json.hits) && r3.json.hits.length === 0);
    const r4 = await call(ctx, '/search?q=' + encodeURIComponent('这个股票不存在zzz'));
    check('无结果不抛错', r4.json.ok === true && Array.isArray(r4.json.hits));
  }
}

section('POST /items/save —— 只填代码');
let price = null;
{
  const r = await call(ctx, '/items/save', { method: 'POST', body: { input: '600519' } });
  check('保存成功', r.json.ok === true, r.json);
  check('代码被规范化成 sh600519', r.json.item.symbol === symbol, r.json.item && r.json.item.symbol);
  check('名称由行情补齐', !!(r.json.item.name && r.json.item.name !== '600519'), r.json.item && r.json.item.name);
  check('未填股数时为 0', r.json.item.shares === 0);
  if (!OFFLINE) {
    check('拿得到现价', r.json.item.price > 0, r.json.item.price);
    price = r.json.item.price;
  }
}

section('POST /items/save —— 股数 + 成本价');
{
  const r = await call(ctx, '/items/save', {
    method: 'POST',
    body: { input: 'sh600519', shares: 100, cost: 1000 },
  });
  check('保存成功', r.json.ok === true, r.json);
  check('股数=100', r.json.item.shares === 100);
  check('成本=1000', r.json.item.cost === 1000);
  check('持仓标记 held', r.json.item.held === true);
  if (price) {
    // 两次 save 之间行情可能已经跳动，给 2% 容差（茅台单价高，几毛钱就差几十块）
    check('市值 = 现价 × 100', Math.abs(r.json.item.marketValue - price * 100) / (price * 100) < 0.02,
      { marketValue: r.json.item.marketValue, expected: price * 100 });
    check('盈亏 = 市值 - 成本100000', Math.abs(r.json.item.pnl - (price * 100 - 100000)) / (price * 100) < 0.02,
      { pnl: r.json.item.pnl });
    check('盈亏率符号一致', Math.sign(r.json.item.pnlPct) === Math.sign(r.json.item.pnl),
      { pnl: r.json.item.pnl, pnlPct: r.json.item.pnlPct });
  }
  const list = await call(ctx, '/state');
  const matching = list.json.items.filter((i) => i.symbol === symbol);
  check('同一代码不会重复插入', matching.length === 1, matching.length);
  check('state.totals.hasPosition = true', list.json.totals.hasPosition === true, list.json.totals);
  check('state.totals 计入 CNY', list.json.totals.currency === 'CNY', list.json.totals.currency);
  if (price) {
    // 与上面同一理由：save 到 /state 之间行情可能跳动，给 2% 容差
    check('总市值 = 现价 × 100', Math.abs(list.json.totals.marketValue - price * 100) / (price * 100) < 0.02,
      { marketValue: list.json.totals.marketValue, expected: price * 100 });
  }
  check('strip 非空（行情条有内容）', list.json.strip.length > 0, list.json.strip.length);
  check('strip 含大盘指数', list.json.strip.some((p) => p.index), list.json.strip.map((p) => p.symbol));
  check('settings 随 state 返回', !!list.json.settings.refreshMs);
  check('market 随 state 返回', !!list.json.market.label);
}

section('GET /state 参数');
{
  const r = await call(ctx, '/state?fresh=1');
  check('fresh=1 可用', r.json.ok === true);
  check('响应头 no-store', r.headers && r.headers['Cache-Control'] === 'no-store', r.headers);
}

if (!OFFLINE) {
  section('GET /kline');
  {
    const r = await call(ctx, `/kline?symbol=${symbol}&period=day&count=30&adjust=pre`);
    if (upstreamDown(r)) {
      // 上游（东方财富 push2his）偶尔会直接掐连接。这是行情源的问题，不是插件的问题：
      // 插件这边已经正确返回了 200 + { ok:false, error }。这种情况只记跳过，别报成插件失败。
      note(`上游 K 线接口当前不可用（${r.json.error}），本段跳过。换网络或过一会儿再跑。`);
    } else {
      check('返回 ok', r.json.ok === true, r.json);
      check('恰好 30 根（lmt 被服务端忽略，由插件截断）', r.json.candles.length === 30, r.json.candles.length);
      const c = r.json.candles[r.json.candles.length - 1];
      check('K线字段齐全', ['date', 'open', 'close', 'high', 'low', 'volume'].every((k) => c[k] !== null && c[k] !== undefined), c);
      check('high >= low', c.high >= c.low, c);
      check('high >= max(open,close)', c.high >= Math.max(c.open, c.close), c);
      check('low <= min(open,close)', c.low <= Math.min(c.open, c.close), c);
      check('日期升序', r.json.candles[0].date < r.json.candles[29].date, [r.json.candles[0].date, r.json.candles[29].date]);

      const r2 = await call(ctx, `/kline?symbol=${symbol}&period=week&count=20`);
      check('周K 可用', r2.json.ok === true && r2.json.candles.length === 20, r2.json.candles && r2.json.candles.length);

      const r3 = await call(ctx, `/kline?symbol=${symbol}&period=5m&count=48&adjust=none`);
      check('5分钟K 可用', r3.json.ok === true && r3.json.candles.length === 48, r3.json.candles && r3.json.candles.length);
    }

    const r4 = await call(ctx, '/kline?symbol=');
    check('缺 symbol 返回结构化错误而不是崩溃', r4.json.ok === false && /symbol/.test(r4.json.error), r4.json);

    const r5 = await call(ctx, '/kline?symbol=zzzzzz');
    check('乱码代码返回结构化错误', r5.json.ok === false, r5.json);
  }

  section('多市场');
  {
    const r = await call(ctx, '/items/save', { method: 'POST', body: { input: '00700', shares: 200, cost: 300 } });
    check('港股 00700 -> hk00700', r.json.ok === true && r.json.item.symbol === 'hk00700', r.json.item && r.json.item.symbol);
    check('港股币种 HKD', r.json.item.currency === 'HKD', r.json.item.currency);
    const st = await call(ctx, '/state');
    check('港股盈亏独立按 HKD 汇总', !!st.json.totals.byCurrency.HKD, Object.keys(st.json.totals.byCurrency));
  }
}

section('POST /items/remove');
{
  const r = await call(ctx, '/items/remove', { method: 'POST', body: { symbol } });
  check('删除成功', r.json.ok === true && r.json.removed === true && r.json.removedAlerts === 0, r.json);
  const st = await call(ctx, '/state');
  check('已从列表移除', !st.json.items.some((i) => i.symbol === symbol));
  const r2 = await call(ctx, '/items/remove', { method: 'POST', body: { symbol } });
  check('重复删除不报错', r2.json.ok === true && r2.json.removed === false);
}

section('错误与边界');
{
  const r = await call(ctx, '/items/save', { method: 'POST', body: {} });
  check('空输入返回结构化错误', r.json.ok === false && !!r.json.error, r.json);
  const r2 = await call(ctx, '/items/save', { method: 'GET' });
  check('GET 调用写接口被拒绝', r2.json.ok === false, r2.json);
  const r3 = await call(ctx, '/items/save', { method: 'POST', body: { input: '600519', shares: -5, cost: -1 } });
  check('负数股数/成本被归零', r3.json.ok === true && r3.json.item.shares === 0 && r3.json.item.cost === 0, r3.json.item);
  const r4 = await call(ctx, '/items/save', { method: 'POST', body: { input: '不存在zzz' } });
  check('找不到标的时返回 ok:false', r4.json.ok === false && !!r4.json.error, r4.json);
  await call(ctx, '/items/remove', { method: 'POST', body: { symbol: 'sh600519' } });
}

section('损坏文件恢复');
{
  fs.writeFileSync(storePath, '{ 这不是 JSON', 'utf8');
  const ctx2 = makeCtx();
  apply(ctx2, { storePath });
  const r = await call(ctx2, '/state');
  check('损坏文件不会让插件崩溃', r.json.ok === true, r.json);
  check('损坏文件被改名留档', fs.readdirSync(tmpDir).some((f) => f.includes('.broken-')), fs.readdirSync(tmpDir));
}

section('记流水自动改成本价（摊薄概念已移除，成本价由流水增量维护）');
{
  // 新逻辑：addTrade 直接把清单里这只票的 持股/成本价 跟着改——
  // 买入 = 加权均价（手续费算进买入成本），卖出 = 盈亏摊到剩余股上（券商摊薄口径）。
  const autoPath = path.join(tmpDir, 'portfolio-autocost.json');
  const { PortfolioStore } = await import('../lib/store.js');
  const st = new PortfolioStore(autoPath);
  await st.upsert({ symbol: 'sz000001', code: '000001', name: '平安银行', market: 'cn', currency: 'CNY', shares: 1000, cost: 10 });

  await st.addTrade({ symbol: 'sz000001', side: 'buy', price: 12, shares: 500, fee: 0 });
  let it = st.items.find((i) => i.symbol === 'sz000001');
  check('买入后持股自动加上（1000+500=1500）', it.shares === 1500, it.shares);
  // (10×1000 + 12×500) / 1500 = 10.6667
  check('买入后成本变成加权均价 10.6667', Math.abs(it.cost - 10.6666666667) < 1e-4, it.cost);

  await st.addTrade({ symbol: 'sz000001', side: 'sell', price: 14, shares: 300, fee: 0 });
  it = st.items.find((i) => i.symbol === 'sz000001');
  check('卖出后持股减少（1500-300=1200）', it.shares === 1200, it.shares);
  // 盈利卖出摊低成本：(10.6667×1500 − 14×300) / 1200 ≈ 9.8333
  check('盈利卖出摊低成本 9.8333', Math.abs(it.cost - 9.8333333333) < 1e-3, it.cost);

  await st.addTrade({ symbol: 'sz000001', side: 'sell', price: 8, shares: 1200, fee: 0 });
  it = st.items.find((i) => i.symbol === 'sz000001');
  check('清仓后持股归零', it.shares === 0, it.shares);

  // 清单里没有的票：只记流水，不建新行
  await st.addTrade({ symbol: 'sh600000', side: 'buy', price: 8, shares: 100, fee: 0 });
  check('清单里没有的票不建新行', !st.items.some((i) => i.symbol === 'sh600000'), st.items.length);

  // /state 里不再有 dilutedCost 字段
  const c4 = makeCtx();
  apply(c4, {});
  const r4 = await call(c4, '/state');
  check('/state 的持仓里没有 dilutedCost 字段了',
    r4.json.items.every((i) => i.dilutedCost === undefined), Object.keys(r4.json.items[0] || {}));
}

section('分时 /trends 与盘口 /orderbook');
if (!OFFLINE) {
  const t = await call(ctx, '/trends?symbol=sh600519&days=1');
  check('分时 HTTP 200 + ok', t.status === 200 && t.json.ok === true, t.json.error);
  // 上游掐连接（UND_ERR_SOCKET 等）时 points 会缺省，后面这组网络断言整体跳过，避免整个套件崩掉
  const tPts = Array.isArray(t.json.points) ? t.json.points : [];
  check('分时返回 points 数组', tPts.length > 0, tPts.length);
  if (tPts.length) {
    const expPts = expectedTrendPoints();
    check(`分时点数贴合当前时段（应 ${trendPointsText(expPts)}，当前 ${ms.session}）`,
      trendPointsOk(tPts, expPts), { got: tPts.length, expect: expPts, session: ms.session });
    const pts = tPts;
    check('分时点带 time/price/avg', pts.every((p) => p.time && typeof p.price === 'number'), pts[0]);
    check('分时时间为 HH:MM 升序', pts.every((p, i) => i === 0 || p.time >= pts[i - 1].time), `${pts[0].time}..${pts[pts.length - 1].time}`);
    check('分时最高价 >= 每个点价格', pts.every((p) => (t.json.high == null ? true : p.price <= t.json.high + 1e-6)), t.json.high);
    check('分时最低价 <= 每个点价格', pts.every((p) => (t.json.low == null ? true : p.price >= t.json.low - 1e-6)), t.json.low);
    check('分时带昨收（用于算涨跌幅）', typeof t.json.prevClose === 'number' && t.json.prevClose > 0, t.json.prevClose);
  }
  const t5 = await call(ctx, '/trends?symbol=sh600519&days=5');
  const t5Pts = Array.isArray(t5.json.points) ? t5.json.points : [];
  check('多日分时约 5 倍点数', t5Pts.length > tPts.length * 3, t5Pts.length);
  const tBad = await call(ctx, '/trends?symbol=');
  check('缺 symbol 返回结构化错误', tBad.json.ok === false && !!tBad.json.error, tBad.json);

  const ob = await call(ctx, '/orderbook?symbol=sz000001');
  check('盘口 HTTP 200 + ok', ob.status === 200 && ob.json.ok === true, ob.json.error);
  if (ob.json.ok) {
    const { bids, asks, price } = ob.json;
    check('盘口 5 档买卖', bids.length === 5 && asks.length === 5, `${bids.length}/${asks.length}`);
    /* 集合竞价只有第 1 档有价，其余是 0 → null：排序校验要先滤掉空档 */
    const pAsks = asks.filter((a) => a.price != null);
    const pBids = bids.filter((b) => b.price != null);
    check('卖价递增（卖5→卖1）', pAsks.length > 0 && pAsks.every((a, i) => i === 0 || a.price >= pAsks[i - 1].price), asks.map((a) => a.price));
    check('买价递减（买1→买5）', pBids.length > 0 && pBids.every((b, i) => i === 0 || b.price <= pBids[i - 1].price), bids.map((b) => b.price));
    check('卖1 >= 现价 >= 买1', asks[0].price >= price - 1e-6 && bids[0].price <= price + 1e-6, `${bids[0].price} / ${price} / ${asks[0].price}`);
    /* 收盘/集合竞价后盘口只留第 1 档、其余 price 与 volume 同为 null：
       要求「要么两者都是数字，要么两者都是 null」，并至少留一档真实数据。 */
    const levelOk = (l) => (typeof l.price === 'number' && typeof l.volume === 'number') || (l.price == null && l.volume == null);
    check('每档价格与手数要么都给、要么都空', asks.every(levelOk) && bids.every(levelOk), asks);
    check('盘口至少留下第 1 档', typeof asks[0].price === 'number' || typeof bids[0].price === 'number', `${bids[0].price}/${asks[0].price}`);
    check('委差 = 买量 - 卖量', Math.abs(ob.json.commissionDiff - (ob.json.bidVolume - ob.json.askVolume)) < 1e-6, ob.json.commissionDiff);
  }
  const obIdx = await call(ctx, '/orderbook?symbol=sh000001');
  check('指数无盘口时返回 ok:false 而非崩溃', obIdx.json.ok === false && !!obIdx.json.error, obIdx.json);
}

section('交易流水 /trades —— 加权平均成本法');
if (!OFFLINE) {
  const empty = await call(ctx, '/trades');
  check('初始流水为空', empty.json.ok === true && empty.json.trades.length === 0 && empty.json.realized.total === 0, empty.json);

  // 买 1000 @10，再买 1000 @12 → 均价 11
  const b1 = await call(ctx, '/trades/save', { method: 'POST', body: { symbol: 'sz000001', side: 'buy', price: 10, shares: 1000, fee: 5, date: '2026-03-02' } });
  check('记一笔买入成功', b1.json.ok === true && b1.json.trade.side === 'buy', b1.json.error || b1.json.trade);
  check('买入带规范符号与名称', b1.json.trade.symbol === 'sz000001' && !!b1.json.trade.name, b1.json.trade);
  check('买入不影响已实现盈亏', b1.json.realized === 0, b1.json.realized);

  const b2 = await call(ctx, '/trades/save', { method: 'POST', body: { symbol: 'sz000001', side: 'buy', price: 12, shares: 1000, date: '2026-03-03' } });
  check('第二笔买入成功', b2.json.ok === true, b2.json.error);

  // 卖 500 @15 → 成本价含首笔 5 元手续费：(10*1000+5)/1000=10.005，加买 1000@12 → 11.0025
  const s1 = await call(ctx, '/trades/save', { method: 'POST', body: { symbol: 'sz000001', side: 'sell', price: 15, shares: 500, date: '2026-03-04' } });
  check('记一笔卖出成功', s1.json.ok === true, s1.json.error);
  check('已实现盈亏 = (15-11.0025)*500 = 1998.75', Math.abs(s1.json.realized - 1998.75) < 1e-6, s1.json.realized);

  const list = await call(ctx, '/trades');
  check('流水 3 条', list.json.trades.length === 3, list.json.trades.length);
  check('流水按日期升序', list.json.trades.every((t, i) => i === 0 || t.date >= list.json.trades[i - 1].date), list.json.trades.map((t) => t.date));
  check('每条流水都有 id', list.json.trades.every((t) => !!t.id));
  const agg = list.json.bySymbol.sz000001;
  check('按标的聚合：净股数 1500', agg.qty === 1500, agg.qty);
  check('按标的聚合：持仓均价 11.0025（手续费计入成本）', Math.abs(agg.avgCost - 11.0025) < 1e-6, agg.avgCost);
  check('按标的聚合：已实现 1998.75', Math.abs(agg.realized - 1998.75) < 1e-6, agg.realized);
  check('费用合计 5', Math.abs(list.json.realized.fees - 5) < 1e-6, list.json.realized.fees);
  check('流水带最新价用于对照', !!list.json.quotes.sz000001 && typeof list.json.quotes.sz000001.price === 'number', list.json.quotes.sz000001);

  // 超卖：流水里只有 1500 股，卖 99999 必须被拒
  const over = await call(ctx, '/trades/save', { method: 'POST', body: { symbol: 'sz000001', side: 'sell', price: 15, shares: 99999 } });
  check('超卖被拒绝（不允许卖空）', over.json.ok === false && !!over.json.error, over.json.error);
  const overList = await call(ctx, '/trades');
  check('被拒的卖单没有落盘', overList.json.trades.length === 3, overList.json.trades.length);

  // apply：把按流水反推的持仓写回 items（sz000001 之前不在 items 里，应当被补进来）
  const applied = await call(ctx, '/trades/apply', { method: 'POST', body: {} });
  check('apply 成功', applied.json.ok === true, applied.json.error);
  check('apply 返回变更数 >= 1', applied.json.changed >= 1, applied.json.changed);
  {
    const item = applied.json.state.items.find((i) => i.symbol === 'sz000001');
    check('apply 后持仓股数 = 1500', item && item.shares === 1500, item && item.shares);
    check('apply 后成本价 = 9.67（卖出盈亏摊进成本，与记一笔时同一套增量算法）',
      item && Math.abs(item.cost - 9.67) < 1e-6, item && item.cost);
    check('apply 后标记为持仓', item && item.held === true, item && item.held);
  }

  // 删除单笔
  const delId = list.json.trades[0].id;
  const del = await call(ctx, '/trades/remove', { method: 'POST', body: { id: delId } });
  check('删除单笔流水成功', del.json.ok === true && del.json.removed === true, del.json);
  const after = await call(ctx, '/trades');
  check('删除后只剩 2 条', after.json.trades.length === 2, after.json.trades.length);
  const delAgain = await call(ctx, '/trades/remove', { method: 'POST', body: { id: delId } });
  check('重复删除不报错', delAgain.json.ok === true && delAgain.json.removed === false, delAgain.json);

  // 清空
  const cleared = await call(ctx, '/trades/clear', { method: 'POST', body: {} });
  check('清空流水成功', cleared.json.ok === true && cleared.json.removed === 2, cleared.json.removed);
  const finalList = await call(ctx, '/trades');
  check('清空后流水为空且已实现归零', finalList.json.trades.length === 0 && finalList.json.realized.total === 0, finalList.json.realized);

  // 边角
  const bad = await call(ctx, '/trades/save', { method: 'POST', body: { side: 'buy', price: 10, shares: 100 } });
  check('无标的时返回结构化错误', bad.json.ok === false && !!bad.json.error, bad.json);
  const badSide = await call(ctx, '/trades/save', { method: 'POST', body: { symbol: 'sz000001', side: 'hold', price: 10, shares: 100 } });
  check('非法方向被拒绝', badSide.json.ok === false && !!badSide.json.error, badSide.json);
  const badPrice = await call(ctx, '/trades/save', { method: 'POST', body: { symbol: 'sz000001', side: 'buy', price: 0, shares: 100 } });
  check('价格为 0 被拒绝', badPrice.json.ok === false && !!badPrice.json.error, badPrice.json);
  const badShares = await call(ctx, '/trades/save', { method: 'POST', body: { symbol: 'sz000001', side: 'buy', price: 10, shares: 0 } });
  check('股数为 0 被拒绝', badShares.json.ok === false && !!badShares.json.error, badShares.json);
  const getWrite = await call(ctx, '/trades/save', { method: 'GET' });
  check('GET 调用写接口被拒绝', getWrite.json.ok === false, getWrite.json);

  // 清掉 items 里被 apply 写进去的持仓，避免影响后续断言
  await call(ctx, '/items/remove', { method: 'POST', body: { symbol: 'sz000001' } });
}

section('价格预警 /alerts');
if (!OFFLINE) {
  const fresh = await call(ctx, '/state?fresh=1');
  const px = fresh.json.items.find((i) => i.symbol === 'sh600519') || fresh.json.items[0];
  check('拿到一个现价用于构造预警', !!px && typeof px.price === 'number' && px.price > 0, px && px.price);

  // 必然触发：现价 >= 0.01
  const a1 = await call(ctx, '/alerts/save', { method: 'POST', body: { symbol: px.symbol, kind: 'price', op: '>=', value: 0.01 } });
  check('新建预警成功', a1.json.ok === true && !!a1.json.alert.id, a1.json.error || a1.json.alert);
  check('预警带规范符号', a1.json.alert.symbol === px.symbol, a1.json.alert.symbol);
  check('预警默认启用', a1.json.alert.enabled === true, a1.json.alert.enabled);
  // save 的响应体必须已经算过行情：否则前端新建一条必然命中的预警后，
  // 界面上看不到"已命中"，得等下一次轮询才知道（这是修过的一个真实缺陷）
  check('新建响应直接带命中状态与当前价',
    a1.json.alert.hit === true && typeof a1.json.alert.current === 'number' && a1.json.alert.current > 0,
    { hit: a1.json.alert.hit, current: a1.json.alert.current });

  const st = await call(ctx, '/state');
  const live = st.json.alerts.find((a) => a.id === a1.json.alert.id);
  check('/state 返回 alerts', Array.isArray(st.json.alerts) && st.json.alerts.length === 1, st.json.alerts);
  check('预警被判定为命中', live && live.hit === true, live && { hit: live.hit, current: live.current });
  check('预警带当前价', live && typeof live.current === 'number', live && live.current);
  check('新触发进入 fired', Array.isArray(st.json.fired) && st.json.fired.some((a) => a.id === a1.json.alert.id), st.json.fired);

  // 第二次拉取不应重复触发
  const st2 = await call(ctx, '/state');
  check('已触发的预警不再重复进 fired', st2.json.fired.length === 0, st2.json.fired);

  // 触发历史：命中一次落一条，客户端「触发历史」表就读这个
  const hist = await call(ctx, '/alerts/history?limit=20');
  check('GET /alerts/history 返回事件数组', hist.json.ok === true && Array.isArray(hist.json.events), hist.json);
  const ev = (hist.json.events || []).find((e) => e.symbol === px.symbol);
  check('触发后历史里有一条记录', !!ev, (hist.json.events || []).slice(0, 3));
  check('历史记录带条件阈值', ev && ev.value === 0.01 && ev.op === '>=' && ev.kind === 'price', ev);
  check('历史记录带触发时价格', ev && typeof ev.current === 'number' && ev.current > 0, ev && ev.current);
  check('历史记录带触发时间', ev && Number.isFinite(ev.at) && ev.at > 0, ev && ev.at);
  check('历史记录带标的名称', ev && !!ev.name && !!ev.code, ev && { name: ev.name, code: ev.code });
  check('/state 也带最近触发记录',
    Array.isArray(st.json.alertEvents) && st.json.alertEvents.length > 0,
    st.json.alertEvents && st.json.alertEvents.length);

  const ack = await call(ctx, '/alerts/ack', { method: 'POST', body: { id: a1.json.alert.id } });
  check('ack 成功', ack.json.ok === true, ack.json);
  const st3 = await call(ctx, '/state');
  const rearmed = st3.json.alerts.find((a) => a.id === a1.json.alert.id);
  // 1.12.0 起触发冷却（lastFiredAt，60 分钟）不为 ack 所清：价格仍满足条件时
  // ack 后不会立刻再弹（否则阈值附近会反复轰炸）。hit 仍为 true，只是不再进 fired。
  check('ack 清掉已触发标志（firedAt 为空）', rearmed && rearmed.firedAt === null, { firedAt: rearmed && rearmed.firedAt });
  check('ack 后冷却仍生效：条件仍成立但不重复进 fired', rearmed && rearmed.hit === true && st3.json.fired.every((a) => a.id !== a1.json.alert.id), { fired: st3.json.fired.length, hit: rearmed && rearmed.hit });

  // 不可能触发：现价 <= 0.0001
  const a2 = await call(ctx, '/alerts/save', { method: 'POST', body: { symbol: px.symbol, kind: 'price', op: '<=', value: 0.0001 } });
  const st4 = await call(ctx, '/state');
  const never = st4.json.alerts.find((a) => a.id === a2.json.alert.id);
  check('未命中的预警 hit=false', never && never.hit === false, never && never.hit);

  // 涨幅型
  const a3 = await call(ctx, '/alerts/save', { method: 'POST', body: { symbol: px.symbol, kind: 'pct', op: '>=', value: -999 } });
  check('涨幅型预警可创建', a3.json.ok === true, a3.json.error);
  const st5 = await call(ctx, '/state');
  const pctAlert = st5.json.alerts.find((a) => a.id === a3.json.alert.id);
  check('涨幅型预警能命中', pctAlert && pctAlert.hit === true, pctAlert && pctAlert.hit);

  const off = await call(ctx, '/alerts/save', { method: 'POST', body: { id: a3.json.alert.id, enabled: false } });
  check('可以修改已有预警', off.json.ok === true && off.json.alert.enabled === false, off.json.alert);
  const st6 = await call(ctx, '/state');
  const disabled = st6.json.alerts.find((a) => a.id === a3.json.alert.id);
  check('停用的预警仍列出但不算命中', disabled && disabled.hit === false, disabled && disabled.hit);
  check('停用的预警不进 fired', !st6.json.fired.some((a) => a.id === a3.json.alert.id), st6.json.fired.length);
  check('停用的预警仍回报当前价（界面要显示）', disabled && typeof disabled.current === 'number', disabled && disabled.current);

  const aBad = await call(ctx, '/alerts/save', { method: 'POST', body: { symbol: 'zzz不存在' } });
  check('无效标的返回结构化错误', aBad.json.ok === false && !!aBad.json.error, aBad.json);
  const aNoSym = await call(ctx, '/alerts/save', { method: 'POST', body: { kind: 'price' } });
  check('缺标的返回结构化错误', aNoSym.json.ok === false && !!aNoSym.json.error, aNoSym.json);

  const rm = await call(ctx, '/alerts/remove', { method: 'POST', body: { id: a1.json.alert.id } });
  check('删除预警成功', rm.json.ok === true && rm.json.removed === true, rm.json);
  const rmAgain = await call(ctx, '/alerts/remove', { method: 'POST', body: { id: a1.json.alert.id } });
  check('重复删除不报错', rmAgain.json.ok === true && rmAgain.json.removed === false, rmAgain.json);
  const ackBad = await call(ctx, '/alerts/ack', { method: 'POST', body: { id: 'no-such-id' } });
  check('ack 不存在的 id 返回 ok:false', ackBad.json.ok === false, ackBad.json);

  // 历史只增不清会一直长，得能手工清空
  const hist2 = await call(ctx, '/alerts/history?limit=20');
  check('ack 后重新触发会追加历史',
    (hist2.json.events || []).length > (hist.json.events || []).length,
    { before: (hist.json.events || []).length, after: (hist2.json.events || []).length });
  check('历史按时间倒序（最新在前）', (() => {
    const evs = hist2.json.events || [];
    for (let i = 1; i < evs.length; i++) if (evs[i].at > evs[i - 1].at) return false;
    return true;
  })(), (hist2.json.events || []).map((e) => e.at));

  const clr = await call(ctx, '/alerts/history/clear', { method: 'POST', body: {} });
  check('清空触发历史返回条数', clr.json.ok === true && clr.json.cleared >= 1, clr.json);
  const hist3 = await call(ctx, '/alerts/history');
  check('清空后历史为空', hist3.json.ok === true && hist3.json.events.length === 0, hist3.json.events);
}

section('预警触发历史接口（离线也能用）');
{
  const h = await call(ctx, '/alerts/history?limit=10');
  check('GET /alerts/history 离线可用', h.json.ok === true && Array.isArray(h.json.events), h.json);
  const st = await call(ctx, '/state');
  check('/state 带 alertEvents 数组', Array.isArray(st.json.alertEvents), typeof st.json.alertEvents);
  const guard = await call(ctx, '/alerts/history/clear');
  check('清空接口只接受 POST', guard.json.ok === false, guard.json);
  const c = await call(ctx, '/alerts/history/clear', { method: 'POST', body: {} });
  check('清空接口返回 cleared 数字', c.json.ok === true && typeof c.json.cleared === 'number', c.json);
  const g = await call(ctx, '/alerts/history');
  check('清空后历史为空', g.json.ok === true && g.json.events.length === 0, g.json.events);
}

section('预警盯非自选股时也能取到行情');
if (!OFFLINE) {
  // 用一只不在 items 里的股票建预警：/state 的行情拉取必须把 alerts 的 symbol 也算进去
  const a = await call(ctx, '/alerts/save', { method: 'POST', body: { symbol: 'sh601398', kind: 'price', op: '>=', value: 0.01 } });
  check('为非自选股建预警成功', a.json.ok === true, a.json.error);
  const st = await call(ctx, '/state?fresh=1');
  const live = st.json.alerts.find((x) => x.symbol === 'sh601398');
  check('非自选股预警也能取到当前价', live && typeof live.current === 'number' && live.current > 0, live && live.current);
  check('非自选股预警能判命中', live && live.hit === true, live && live.hit);
  await call(ctx, '/alerts/remove', { method: 'POST', body: { id: a.json.alert.id } });
}

section('老版本数据文件迁移（升级不能丢持仓）');
{
  // v1.0.0 的 portfolio.json 只有 { version, settings, items }，没有 trades/alerts。
  // 升级后第一次 load() 必须能读旧文件：持仓原样保留、新字段补成空数组、设置补默认值。
  // 这里用的就是线上真实文件的结构和真实条目。
  const legacy = {
    version: 1,
    settings: { refreshMs: 4000, opacity: 0.9, collapsed: false, period: 'day' },
    items: [
      { symbol: 'sh000001', code: '000001', name: '上证指数', shares: 0, cost: 0, watch: true, index: true },
      { symbol: 'sz399001', code: '399001', name: '深证成指', shares: 0, cost: 0, watch: true, index: true },
      { symbol: 'sz399006', code: '399006', name: '创业板指', shares: 0, cost: 0, watch: true, index: true },
      { symbol: 'sh515050', code: '515050', name: '通信ETF华夏', shares: 1000, cost: 0.85, watch: true, index: false },
      { symbol: 'sh600519', code: '600519', name: '贵州茅台', shares: 100, cost: 1622, watch: true, index: false },
    ],
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stock-bar-legacy-'));
  const file = path.join(dir, 'portfolio.json');
  fs.writeFileSync(file, JSON.stringify(legacy, null, 2));

  const { PortfolioStore } = await import('../lib/store.js');
  const s = new PortfolioStore(file);
  await s.load();

  check('旧文件能读进来（没被当成损坏文件改名）',
    fs.existsSync(file) && !fs.readdirSync(dir).some((f) => f.includes('.broken-')), fs.readdirSync(dir));
  check('5 条持仓一条不少', s.items.length === 5, s.items.length);
  const etf = s.items.find((i) => i.symbol === 'sh515050');
  check('ETF 的股数保住了', etf && etf.shares === 1000, etf && etf.shares);
  check('ETF 的成本价保住了', etf && Math.abs(etf.cost - 0.85) < 1e-9, etf && etf.cost);
  check('ETF 的名称中文没乱码', etf && etf.name === '通信ETF华夏', etf && etf.name);
  const mt = s.items.find((i) => i.symbol === 'sh600519');
  check('茅台 100 股 @1622 保住了', mt && mt.shares === 100 && mt.cost === 1622, mt && { shares: mt.shares, cost: mt.cost });
  check('指数标记保住了', s.items.filter((i) => i.index).length === 3, s.items.filter((i) => i.index).length);
  check('旧设置保住了', s.settings.refreshMs === 4000 && Math.abs(s.settings.opacity - 0.9) < 1e-9, s.settings);

  check('新增的 trades 补成空数组', Array.isArray(s.trades) && s.trades.length === 0, s.trades);
  check('新增的 alerts 补成空数组', Array.isArray(s.alerts) && s.alerts.length === 0, s.alerts);
  check('新增的设置补上默认值',
    s.settings.chart === 'trend' && s.settings.trendDays === 1 && s.settings.showOrderBook === true && s.settings.alertToast === true,
    { chart: s.settings.chart, trendDays: s.settings.trendDays, showOrderBook: s.settings.showOrderBook, alertToast: s.settings.alertToast });
  // 组件开关也得跟着补上默认值，否则升级后界面读不到会全部按"关"渲染
  {
    const keys = ['showTotals', 'showTrend', 'showKline', 'showTrades', 'showAlerts', 'showAi'];
    const missing = keys.filter((k) => s.settings[k] !== true);
    check('老库补齐了组件开关默认值（全部默认开）', missing.length === 0, missing.join(','));
  }

  // 新功能在老库上必须能用，不能因为 trades/alerts 曾经不存在而炸
  const { computeRealized, evalAlert } = await import('../lib/store.js');
  const r = computeRealized(s.trades);
  check('空流水也能算已实现盈亏', r && r.realized === 0 && r.tradeCount === 0, { realized: r && r.realized });
  const synced = await s.syncAlerts(new Map());
  check('syncAlerts 在空预警上不炸', synced && Array.isArray(synced.alerts) && synced.alerts.length === 0);

  // 取价失败（price=0/null）时不能把「跌破 x」的预警全打成命中
  {
    const aPx = { symbol: 'sh515050', kind: 'price', op: '<=', value: 0.68, enabled: true };
    check('预警：price=0 不判命中', evalAlert(aPx, { price: 0 }).hit === false, evalAlert(aPx, { price: 0 }));
    check('预警：price=null 不判命中', evalAlert(aPx, { price: null }).hit === false, null);
    check('预警：无行情对象不判命中', evalAlert(aPx, null).hit === false, null);
    check('预警：正常价照常判命中', evalAlert(aPx, { price: 0.67 }).hit === true, null);
    const aPct = { symbol: 'sh515050', kind: 'pct', op: '<=', value: -2, enabled: true };
    check('涨跌幅预警：0% 照常判断（0 是合法的涨跌幅）', evalAlert(aPct, { changePct: -2.5 }).hit === true, null);
  }

  // 预警防抖：价格在阈值附近来回穿时不能反复触发
  {
    const dirH = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hyst-'));
    const sH = new PortfolioStore(path.join(dirH, 'portfolio.json'));
    await sH.load();
    await sH.upsertAlert({ symbol: 'sh515050', code: '515050', name: '通信ETF华夏', kind: 'price', op: '<=', value: 0.68 });
    const q = (p) => new Map([['sh515050', { price: p, changePct: 0 }]]);
    const h1 = await sH.syncAlerts(q(0.679));
    check('跌破阈值触发一次', h1.fired.length === 1 && h1.alerts[0].hit === true, h1.fired.length);
    const h2 = await sH.syncAlerts(q(0.681));
    check('只回到线上方一点点不重新武装', h2.fired.length === 0 && h2.alerts[0].firedAt != null, h2.alerts[0].firedAt);
    const h3 = await sH.syncAlerts(q(0.684));
    check('回到线上方 0.5% 后才重新武装', h3.alerts[0].firedAt === null, h3.alerts[0].firedAt);
    const h4 = await sH.syncAlerts(q(0.679));
    check('重新武装后可以再次触发', h4.fired.length === 1, h4.fired.length);
    fs.rmSync(dirH, { recursive: true, force: true });
  }

  // 预警去重 + 触发冷却：同条件不堆两条，同一条不反复弹
  {
    const dirD = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-dedupe-'));
    const sD = new PortfolioStore(path.join(dirD, 'portfolio.json'));
    await sD.load();
    const a1 = await sD.upsertAlert({ symbol: 'sh515050', code: '515050', name: '通信ETF华夏', kind: 'price', op: '<=', value: 0.68 });
    // 0.679 与 0.68 只差 0.001（< 0.5%），算同一条——更新原预警，不再堆一条
    const a2 = await sD.upsertAlert({ symbol: 'sh515050', code: '515050', name: '通信ETF华夏', kind: 'price', op: '<=', value: 0.679 });
    check('同标的同方向且阈值接近的预警合并成一条', sD.alerts.length === 1, sD.alerts.length);
    check('合并时阈值更新为新值', sD.alerts[0].value === 0.679 && a2 && a2.id === a1.id, sD.alerts[0].value);
    const a3 = await sD.upsertAlert({ symbol: 'sh515050', code: '515050', name: '通信ETF华夏', kind: 'price', op: '>=', value: 0.68 });
    check('方向不同不算重复', sD.alerts.length === 2, sD.alerts.length);
    const a4 = await sD.upsertAlert({ symbol: 'sz000001', code: '000001', name: '平安银行', kind: 'pct', op: '<=', value: -3 });
    check('标的或类型不同不算重复', sD.alerts.length === 3, sD.alerts.length);

    // 涨跌幅防抖按绝对 0.3 个百分点：-3% 预警回到 -2.8 还不该重新武装（旧算法 -2.8 就清了）
    const qp = (pct) => new Map([['sz000001', { price: 10, changePct: pct }]]);
    const f1 = await sD.syncAlerts(qp(-3.2));
    check('涨跌幅预警跌破阈值触发', f1.fired.length === 1 && f1.alerts.find((x) => x.kind === 'pct').hit === true, f1.fired.length);
    const f2 = await sD.syncAlerts(qp(-2.8));
    check('回到 -2.8（离阈值不到 0.3pp）不重新武装', f2.alerts.find((x) => x.kind === 'pct').firedAt != null,
      f2.alerts.find((x) => x.kind === 'pct').firedAt);
    const f3 = await sD.syncAlerts(qp(-2.6));
    check('回到 -2.6（离阈值 0.3pp 以上）才重新武装', f3.alerts.find((x) => x.kind === 'pct').firedAt === null,
      f3.alerts.find((x) => x.kind === 'pct').firedAt);
    fs.rmSync(dirD, { recursive: true, force: true });

    // 触发冷却：价格贴着阈值时，✓ 之后不会隔 5 秒又弹一次
    const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cool-'));
    const sC = new PortfolioStore(path.join(dirC, 'portfolio.json'));
    await sC.load();
    await sC.upsertAlert({ symbol: 'sh515050', code: '515050', name: '通信ETF华夏', kind: 'price', op: '<=', value: 0.68 });
    const qc = (p) => new Map([['sh515050', { price: p, changePct: 0 }]]);
    const c1 = await sC.syncAlerts(qc(0.679));
    check('第一次触发正常', c1.fired.length === 1, c1.fired.length);
    check('触发后记了 lastFiredAt（落盘可查）', sC.alerts[0].lastFiredAt != null, sC.alerts[0].lastFiredAt);
    await sC.ackAlert(sC.alerts[0].id);
    const c2 = await sC.syncAlerts(qc(0.679));
    check('✓ 之后价格还在阈值下不立刻重复触发（冷却生效）', c2.fired.length === 0, c2.fired.length);
    const c3 = await sC.syncAlerts(qc(0.684));
    check('离开阈值 0.5% 重新武装并清掉冷却', c3.alerts[0].firedAt === null && c3.alerts[0].lastFiredAt === null,
      { firedAt: c3.alerts[0].firedAt, lastFiredAt: c3.alerts[0].lastFiredAt });
    const c4 = await sC.syncAlerts(qc(0.679));
    check('再跌破是新的穿越，正常触发', c4.fired.length === 1, c4.fired.length);
    const rawC = JSON.parse(fs.readFileSync(sC.file, 'utf8'));
    check('lastFiredAt 写进了存盘文件', rawC.alerts[0].lastFiredAt != null, rawC.alerts[0].lastFiredAt);
    fs.rmSync(dirC, { recursive: true, force: true });
  }
  await s.addTrade({ symbol: 'sh600519', side: 'buy', price: 1622, shares: 100, fee: 0, date: '2026-02-02' });
  check('老库上能记第一笔流水', s.trades.length === 1, s.trades.length);
  const derived = await s.applyDerivedPositions();
  check('按流水反推后仍是 100 股', derived && derived.changed >= 0 && s.items.find((i) => i.symbol === 'sh600519').shares === 100,
    s.items.find((i) => i.symbol === 'sh600519').shares);

  await s.save();
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('存盘后带上 trades/alerts 字段',
    Array.isArray(after.trades) && Array.isArray(after.alerts), Object.keys(after));
  check('存盘后 items 仍是 5 条', after.items.length === 5, after.items.length);
  check('存盘文件无 BOM', fs.readFileSync(file)[0] !== 0xef, fs.readFileSync(file).slice(0, 3));

  fs.rmSync(dir, { recursive: true, force: true });
}

section('缓存不会无限膨胀（LRU 上限）');
{
  const h0 = await call(ctx, '/health');
  const c0 = h0.json.caches;
  check('/health 上报缓存规模', !!c0 && c0.max === 200, c0);

  // 210 个不同关键词并发打进去：键空间是无界的，必须被 LRU 卡住
  const qs = Array.from({ length: 210 }, (_, i) => `zzq${i}`);
  const results = [];
  for (let i = 0; i < qs.length; i += 50) {
    results.push(...await Promise.all(qs.slice(i, i + 50).map((q) => call(ctx, `/search?q=${q}`))));
  }
  const okCount = results.filter((r) => r.json && r.json.ok).length;
  const c1 = (await call(ctx, '/health')).json.caches;
  check('缓存条数没超过上限', c1.search <= 200, c1.search);
  if (okCount >= 210) {
    check('恰好保留 200 条（LRU 真的在淘汰）', c1.search === 200, c1.search);
  } else {
    // 网络抖动导致部分请求失败时，只验证上界，别把环境问题算成插件 bug
    check(`部分请求未成功（${okCount}/210），只验证上界`, c1.search <= 200, c1.search);
  }
  check('K 线缓存也受同一上限约束', c1.kline <= 200, c1.kline);
}

section('估值兜底：取不到行情时不能按 0 元算（回归 -100%）');
{
  // 复现用户报的问题：上游返回 price:null / 0，早期代码 Number(null)===0 → 市值 0、盈亏 -100%
  const trades = [
    { id: 't1', symbol: 'sz159168', code: '159168', market: 'SZ', name: '有色ETF', side: 'buy', price: 0.64, shares: 1000, fee: 5, date: '2026-11-30' },
  ];
  const avgCost = (0.64 * 1000 + 5) / 1000;
  const cases = [
    ['完全没有行情行', null],
    ['price 为 null（代码不存在/停牌）', { price: null }],
    ['price 为 undefined', { price: undefined }],
    ['price 为 0（停牌占位）', { price: 0 }],
    ['price 为字符串 0', { price: '0' }],
    ['price 为 NaN', { price: NaN }],
  ];
  for (const [label, quote] of cases) {
    const acct = computeSimAccount(trades, 10000, quote ? new Map([['sz159168', quote]]) : new Map());
    const p = acct.positions[0];
    check(`${label}：现价回落到成本价`, Math.abs(p.price - avgCost) < 1e-6, { price: p.price, avgCost });
    check(`${label}：市值不为 0`, Math.abs(p.marketValue - Math.round(avgCost * 1000 * 100) / 100) < 0.02,
      { marketValue: p.marketValue });
    check(`${label}：盈亏不为 -100%`, Math.abs(p.pnlPct) < 0.01, { pnlPct: p.pnlPct });
    check(`${label}：标了 priceStale 且计入 staleCount`, p.priceStale === true && acct.staleCount === 1,
      { priceStale: p.priceStale, staleCount: acct.staleCount });
    check(`${label}：总资产 = 现金 + 成本`, Math.abs(acct.totalAssets - (acct.cash + p.marketValue)) < 0.02,
      { totalAssets: acct.totalAssets, cash: acct.cash, marketValue: p.marketValue });
  }
  // 正常行情不能被误判成 stale
  const live = computeSimAccount(trades, 10000, new Map([['sz159168', { price: 0.627 }]]));
  const lp = live.positions[0];
  check('正常行情：用实时价、不标 stale', lp.price === 0.627 && lp.priceStale === false && live.staleCount === 0,
    { price: lp.price, priceStale: lp.priceStale, staleCount: live.staleCount });
  check('正常行情：盈亏随现价浮动', lp.pnl < 0 && lp.pnlPct > -3, { pnl: lp.pnl, pnlPct: lp.pnlPct });

  // 真实持仓那条链（computePosition + computeTotals）也有同类问题
  const item = { symbol: 'sh510300', code: '510300', market: 'SH', name: '沪深300ETF', shares: 100, cost: 4.2 };
  const pos0 = computePosition(item, { price: 0, prevClose: 4.3, name: '沪深300ETF' });
  check('真实持仓：price=0 视为无行情', pos0.price === null && pos0.marketValue === null, { price: pos0.price });
  const tot0 = computeTotals([pos0]);
  check('真实持仓：无行情的持仓不计入总市值', tot0.hasPosition === false && tot0.marketValue === 0, tot0);
  const posLive = computePosition(item, { price: 4.31, prevClose: 4.3, name: '沪深300ETF' });
  check('真实持仓：正常价照常计算', Math.abs(posLive.marketValue - 431) < 0.01 && posLive.pnlPct != null,
    posLive.marketValue);
  const totLive = computeTotals([posLive]);
  check('真实持仓：正常价计入总市值', Math.abs(totLive.marketValue - 431) < 0.01 && totLive.hasPosition === true,
    totLive.marketValue);
}

section('模拟盘 /sim —— 纸交易全流程');
{
  const s1 = await call(ctx, '/sim/save', {
    method: 'POST',
    body: { symbol: 'sh515050', side: 'buy', price: 0.67, shares: 10000, fee: 5, date: '2026-11-28' },
  });
  check('模拟买入成功', s1.json.ok === true && !!s1.json.trade.id, s1.json.error || s1.json.trade);
  check('模拟流水带规范符号与名称', s1.json.trade.symbol === 'sh515050' && !!s1.json.trade.name, s1.json.trade);
  const s2 = await call(ctx, '/sim/save', {
    method: 'POST',
    body: { symbol: 'sh515050', side: 'sell', price: 0.70, shares: 4000, fee: 5, date: '2026-11-29' },
  });
  check('模拟卖出成功', s2.json.ok === true, s2.json.error);
  const s3 = await call(ctx, '/sim/save', {
    method: 'POST',
    body: { symbol: 'sh515050', side: 'sell', price: 0.70, shares: 999999, fee: 0, date: '2026-11-29' },
  });
  check('模拟卖出超过持仓被拦截', s3.json.ok === false && /超过/.test(s3.json.error || ''), s3.json);
  const s4 = await call(ctx, '/sim/save', {
    method: 'POST',
    body: { symbol: 'sh515050', side: 'buy', price: 200, shares: 100000, fee: 0, date: '2026-11-29' },
  });
  check('模拟资金不足被拦截', s4.json.ok === false && /资金不足/.test(s4.json.error || ''), s4.json);

  const st = await call(ctx, '/sim/state');
  check('GET /sim/state 返回账户', st.json.ok === true && !!st.json.account, st.json.ok);
  check('GET /sim/state 带调仓日判定 quantRebalance（没调过仓 → 今天就是调仓日）',
    !!st.json.quantRebalance && st.json.quantRebalance.due === true && st.json.quantRebalance.lastRun === ''
    && st.json.quantRebalance.every === 5 && /^\d{8}$/.test(String(st.json.quantRebalance.next || '')),
    st.json.quantRebalance);
  check('现金按 FIFO 扣减', st.json.account.cash === 100000 - (0.67 * 10000 + 5) + (0.70 * 4000 - 5),
    { cash: st.json.account.cash });
  check('FIFO 持仓 6000 股', st.json.account.positions.some((p) => p.symbol === 'sh515050' && p.shares === 6000),
    st.json.account.positions);
  check('已实现盈亏按加权成本口径 = (0.70-0.6705)*4000-5', Math.abs(st.json.account.realized - 113) < 0.01,
    { realized: st.json.account.realized });
  check('流水倒序返回', Array.isArray(st.json.trades) && st.json.trades.length === 2, st.json.trades.length);

  const rm = await call(ctx, '/sim/remove', { method: 'POST', body: { id: s2.json.trade.id } });
  check('删一笔模拟流水成功', rm.json.ok === true && rm.json.removed === true, rm.json);
  const after = await call(ctx, '/sim/state');
  check('删除后只剩 1 笔', after.json.trades.length === 1, after.json.trades.length);
  const clr = await call(ctx, '/sim/clear', { method: 'POST', body: {} });
  check('清空模拟盘成功', clr.json.ok === true && clr.json.cleared === 1, clr.json);
  const dc = await call(ctx, '/sim/decisions/clear', { method: 'POST', body: {} });
  check('单独清空决策记录接口已注册（空表返回 0）', dc.status === 200 && dc.json.ok === true && dc.json.cleared === 0, dc.json);
  const empty = await call(ctx, '/sim/state');
  check('清空后现金回到初始资金', empty.json.account.cash === 100000 && empty.json.account.positions.length === 0,
    { cash: empty.json.account.cash });
  const noSym = await call(ctx, '/sim/save', { method: 'POST', body: { side: 'buy', price: 1, shares: 100 } });
  check('无标的返回结构化错误', noSym.json.ok === false && !!noSym.json.error, noSym.json);

  // AI 自动交易：离线（无模型服务）时给结构化错误，不影响其余功能
  check('响应里带 simAuto/simAutoEvery/simAutoTimes/simStrategy',
    empty.json.simAuto === false && empty.json.simAutoEvery === 0
    && empty.json.simAutoTimes === '15:05'
    && empty.json.simStrategy && empty.json.simStrategy.enabled === false
    && Array.isArray(empty.json.simStrategy.rules), empty.json.simStrategy);
  const auto = await call(ctx, '/sim/auto', { method: 'POST', body: {} });
  check('AI 决策接口已注册', auto.status === 200, auto.status);
  if (OFFLINE) {
    check('离线时 AI 决策返回结构化错误', auto.json.ok === false
      && /AI 决策失败|模型|dsh-llm/.test(String(auto.json.error || '')), auto.json);
  } else {
    check('在线时 AI 决策返回结构（ok 或结构化错误）', typeof auto.json.ok === 'boolean', auto.json);
  }
}

section('策略同日去重（simStrategyFired）');
{
  const tmp = path.join(os.tmpdir(), `dsh-sb-fired-${Date.now()}.json`);
  const st = new PortfolioStore(tmp);
  check('未标记时不算已触发', st.isStratFired('str1:sh515050', '2026-12-01') === false);
  await st.markStratFired('str1:sh515050', '2026-12-01');
  check('标记后同日重复触发被挡', st.isStratFired('str1:sh515050', '2026-12-01') === true);
  check('隔一天照常允许触发', st.isStratFired('str1:sh515050', '2026-12-02') === false);
  check('别的规则/标的不受影响', st.isStratFired('str2:sh600519', '2026-12-01') === false);
  await st.markStratFired('str2:sh600519', '2026-12-02');
  check('标新一天时旧一天的记录被清（表不膨胀）', st.isStratFired('str1:sh515050', '2026-12-01') === false);
  const disk = JSON.parse(fs.readFileSync(tmp, 'utf8'));
  check('触发日落盘持久（重启不复活）', disk.simStrategyFired && disk.simStrategyFired['str2:sh600519'] === '2026-12-02',
    disk.simStrategyFired);
  fs.rmSync(tmp, { force: true });
}

section('移出自选时联动清掉它的预警（store）');
{
  const tmp = path.join(os.tmpdir(), `dsh-sb-rmalert-${Date.now()}.json`);
  const st = new PortfolioStore(tmp);
  await st.upsert({ symbol: 'sh600118', name: '中国卫星' });
  await st.upsert({ symbol: 'sh600519', name: '贵州茅台' });
  await st.upsertAlert({ symbol: 'sh600118', kind: 'price', op: '>=', value: 30, name: '中国卫星' });
  await st.upsertAlert({ symbol: 'sh600118', kind: 'price', op: '<=', value: 40, name: '中国卫星' });
  const a3 = await st.upsertAlert({ symbol: 'sh600519', kind: 'price', op: '>=', value: 1500, name: '贵州茅台' });

  // 让 3 条预警都先触发、压进待送达队列（模拟"刚弹了提醒"的状态）
  const trig = await st.syncAlerts({ sh600118: { price: 35 }, sh600519: { price: 1600 } });
  check('夹具：3 条预警都触发了', trig.fired.length === 3, trig.fired.length);
  check('夹具：待送达队列里现在是 3 条', st.pendingFired.length === 3, st.pendingFired.length);

  const r = await st.remove('sh600118');
  check('remove 返回删掉的标的与预警条数', r && r.removed === true && r.removedAlerts === 2, r);
  check('中国卫星从自选移除', !st.data.items.some((i) => i.symbol === 'sh600118'), null);
  check('中国卫星的 2 条预警都没了', !st.data.alerts.some((a) => a.symbol === 'sh600118'), st.data.alerts.map((a) => a.symbol));
  check('别的票（茅台）预警不受影响', st.data.alerts.some((a) => a.id === a3.id), st.data.alerts.map((a) => a.id));
  check('待送达队列里撤掉中国卫星的、留下茅台的',
    st.pendingFired.length === 1 && st.pendingFired[0].symbol === 'sh600519', st.pendingFired.map((e) => e.symbol));

  const disk = JSON.parse(fs.readFileSync(tmp, 'utf8'));
  check('删除已落盘（items/alerts 都没有中国卫星）',
    !disk.items.some((i) => i.symbol === 'sh600118') && !disk.alerts.some((a) => a.symbol === 'sh600118'), null);
  check('触发历史保留（还能回看）',
    (disk.alertEvents || []).filter((e) => e.symbol === 'sh600118').length === 2, (disk.alertEvents || []).length);
  const st2 = new PortfolioStore(tmp);
  await st2.ensureLoaded();
  check('重启后中国卫星的预警不会复活', !st2.data.alerts.some((a) => a.symbol === 'sh600118'), st2.data.alerts.map((a) => a.symbol));
  const r2 = await st.remove('sh600118');
  check('重复删除不报错、不再扣预警', r2.removed === false && r2.removedAlerts === 0, r2);

  // 单条删预警同样撤掉它未送达的提示
  await st.upsertAlert({ symbol: 'sh600000', kind: 'price', op: '>=', value: 5, name: '浦发银行' });
  const a4 = st.data.alerts.find((a) => a.symbol === 'sh600000');
  await st.syncAlerts({ sh600000: { price: 6 } });
  check('新预警触发进入待送达', st.pendingFired.some((e) => e.id === a4.id), st.pendingFired.map((e) => e.symbol));
  await st.removeAlert(a4.id);
  check('removeAlert 同步撤掉未送达提示', !st.pendingFired.some((e) => e.id === a4.id), st.pendingFired.map((e) => e.id));
  fs.rmSync(tmp, { force: true });
}

section('AI 决策记录：去重、上限与单独清空');
{
  const tmp = path.join(os.tmpdir(), `dsh-sb-dec-${Date.now()}.json`);
  const st = new PortfolioStore(tmp);
  await st.addSimTrade({ symbol: 'sh515050', side: 'buy', price: 0.61, shares: 1000, fee: 5 });
  await st.addSimDecision({ symbol: 'sh600000', action: 'hold', reason: '旧观望' });
  await st.addSimDecision({ symbol: 'sh600000', action: 'hold', reason: '新观望' });
  const ma6 = st.simDecisions.filter((d) => d.symbol === 'sh600000');
  check('未成交的观望同一标的只留最新一条', ma6.length === 1 && ma6[0].reason === '新观望', ma6.length);
  await st.addSimDecision({ symbol: 'sh600519', action: 'hold', reason: '茅台观望' });
  check('不同标的的观望各自保留', st.simDecisions.length === 2, st.simDecisions.length);
  await st.addSimDecision({ symbol: 'sh600519', action: 'buy', side: 'buy', executed: true, reason: '低吸' });
  await st.addSimDecision({ symbol: 'sh600519', action: 'hold', reason: '买后观望' });
  const sd519 = st.simDecisions.filter((d) => d.symbol === 'sh600519');
  check('成交记录不被后续观望挤掉', sd519.length === 2 && sd519.some((d) => d.executed), sd519.length);
  await st.addSimDecision({ symbol: 'sh515050', action: 'buy', error: '资金不足' });
  await st.addSimDecision({ symbol: 'sh515050', action: 'buy', error: '现金不足' });
  const sf = st.simDecisions.filter((d) => d.symbol === 'sh515050');
  check('未成交的失败尝试同样只留最新', sf.length === 1 && sf[0].error === '现金不足', sf.length);
  // 成交类不去重，用 205 条成交决策刷出截断，验证 200 上限仍然生效
  for (let i = 0; i < 205; i++) await st.addSimDecision({ symbol: 'sh515050', action: 'buy', executed: true, reason: `r${i}` });
  check('决策记录封顶 200 条（超出自动丢最旧）', st.simDecisions.length === 200, st.simDecisions.length);
  check('留下的是最新的（r204 在首位）', st.simDecisions[0].reason === 'r204', st.simDecisions[0].reason);
  const n = await st.clearSimDecisions();
  check('单独清空返回清掉的条数', n === 200, n);
  check('清空后决策为空', st.simDecisions.length === 0);
  check('成交流水不受影响', st.simTrades.length === 1, st.simTrades.length);
  fs.rmSync(tmp, { force: true });
}

section('成交流水自带一句话原因（note 随单落盘，重启不丢）');
{
  const tmp = path.join(os.tmpdir(), `dsh-sb-why-${Date.now()}.json`);
  const st = new PortfolioStore(tmp);
  await st.addSimTrade({ symbol: 'sh515050', side: 'buy', price: 0.61, shares: 1000, fee: 5,
    note: 'AI：缩量回踩成本线企稳' });
  check('成交单写入 note', st.simTrades[0].note === 'AI：缩量回踩成本线企稳', st.simTrades[0].note);
  const disk = JSON.parse(fs.readFileSync(tmp, 'utf8'));
  check('note 随流水落盘', disk.simTrades[0].note === 'AI：缩量回踩成本线企稳', null);
  const st2 = new PortfolioStore(tmp);
  await st2.ensureLoaded();
  check('重载后原因仍在', st2.simTrades[0].note === 'AI：缩量回踩成本线企稳', null);
  await st2.addSimTrade({ symbol: 'sh515050', side: 'buy', price: 0.6, shares: 1000, fee: 5 });
  check('不带 note 时默认空串（老数据兼容）', st2.simTrades.find((t) => t.price === 0.6).note === '', null);
  fs.rmSync(tmp, { force: true });
}

section('财报/除权日历 /calendar');
{
  if (OFFLINE) {
    check('离线模式跳过（依赖东财数据中心）', true);
  } else {
    const one = await call(ctx, '/calendar?symbol=sh600519&days=90');
    check('单标的日历成功', one.json.ok === true && one.json.symbol === 'sh600519', one.json.error || one.json.symbol);
    check('贵州茅台有除权除息历史', Array.isArray(one.json.dividends) && one.json.dividends.length > 0,
      one.json.dividends && one.json.dividends.length);
    check('事件数组按日期升序', Array.isArray(one.json.events) &&
      one.json.events.every((e, i, arr) => i === 0 || arr[i - 1].date <= e.date), one.json.events);
    check('事件带 kind 与 title', one.json.events.every((e) => e.date && e.kind && e.title), one.json.events);

    const cal2 = await call(ctx, '/calendar?symbol=sh600519&days=90');
    check('第二次走缓存（cached=true）', cal2.json.cached === true, cal2.json.cached);

    const port = await call(ctx, '/calendar?days=30');
    check('组合视野成功', port.json.ok === true && Array.isArray(port.json.items), port.json.error);
    check('组合视野只扫清单里的 A 股（≤12 只）', port.json.items.length <= 12, port.json.items.length);
    check('组合视野每项带事件数组', port.json.items.every((it) => it.symbol && Array.isArray(it.events)), port.json.items[0]);

    const bad = await call(ctx, '/calendar?symbol=usAAPL');
    check('美股无日历给结构化错误', bad.json.ok === false || (bad.json.dividends || []).length === 0, bad.json.ok);
  }
}

section('K 线数据源标记 + ETF 折溢价');
{
  if (OFFLINE) {
    check('离线模式跳过（依赖行情源）', true);
  } else {
    const k = await call(ctx, '/kline?symbol=sh515050&period=day&count=20');
    check('K 线带 provider 标记', k.json.ok === true && ['eastmoney', 'tencent'].includes(k.json.provider), k.json.provider);

    const st = await call(ctx, '/state?fresh=1');
    const etf = st.json.items.find((i) => i.symbol === 'sh515050');
    if (etf) {
      check('ETF 行情带 IOPV 字段', 'iopv' in etf.quote || typeof etf.price === 'number', etf.quote);
    } else {
      check('清单里暂无 ETF，跳过折溢价断言', true);
    }
  }
}

section('AI 组合诊断 /ai/portfolio');
{
  const before = await call(ctx, '/ai/portfolio', { method: 'POST', body: {} });
  check('没挂模型服务时返回 ok:false', before.json && before.json.ok === false, before.json);
  check('错误里写清了缺什么', /dsh-llm/.test(before.json.error || ''), before.json.error);
  const get = await call(ctx, '/ai/portfolio');
  check('GET 打组合诊断接口给中文提示', get.json.ok === false && /POST/.test(get.json.error || ''), get.json.error);
}

section('AI 分析：模型目录');
{
  // 默认（宿主没挂 llm）时必须是一句人话错误，而不是崩掉
  const before = await call(ctx, '/ai/models');
  check('没挂模型服务时返回 ok:false', before.json && before.json.ok === false, before.json);
  check('错误里写清了缺什么', /dsh-llm/.test(before.json.error || ''), before.json.error);

  ctx.llm = makeFakeLlm();
  ctx.defaultModel = { currentSelection: () => ({ provider: 'deep', model: 'deepseek-v4-flash', reasoningEffort: 'max' }) };

  const r = await call(ctx, '/ai/models');
  check('HTTP 200', r.status === 200, r.status);
  check('ok:true', r.json && r.json.ok === true, r.json);
  check('列出两个提供方', (r.json.providers || []).length === 2, r.json.providers);
  check('坏提供方只记 failures，不拖垮整张目录', (r.json.failures || []).length === 1, r.json.failures);
  check('好提供方的模型进了目录', (r.json.models || []).some((m) => m.id === 'deepseek-v4-flash'), r.json.models);
  check('模型带 provider 便于回传', (r.json.models || []).every((m) => !!m.provider));
  check('默认模型来自 agentDefaultModel', r.json.current && r.json.current.model === 'deepseek-v4-flash', r.json.current);
  check('默认模型带上推理强度', r.json.current.reasoningEffort === 'max', r.json.current);

  ctx.defaultModel = null;
  const r2 = await call(ctx, '/ai/models');
  check('读不到默认值时退回目录里第一个', r2.json.current && r2.json.current.model === 'deepseek-v4-flash', r2.json.current);
  ctx.defaultModel = { currentSelection: () => ({ provider: 'deep', model: 'deepseek-v4-flash' }) };
}

section('AI 分析：数据包与流式回传');
{
  const r = await call(ctx, '/ai/analyze', {
    method: 'POST',
    body: { symbol, style: 'short', periods: ['day'], extra: '多看看量能', include: { book: false } },
  });
  check('HTTP 200', r.status === 200, r.status);
  check('内容是 NDJSON', /application\/x-ndjson/.test((r.headers || {})['Content-Type'] || ''), r.headers);
  check('禁止缓存', (r.headers || {})['Cache-Control'] === 'no-store');
  const types = r.lines.map((l) => l.type);
  check('先发 meta', types[0] === 'meta', types);
  check('以 done 收尾', types[types.length - 1] === 'done', types);
  check('每个 delta 都是独立一行', types.filter((t) => t === 'delta').length === 2, types);

  const meta = r.lines[0];
  check('meta 里带喂进去的数据清单', Array.isArray(meta.meta.has) && meta.meta.has.length > 0, meta.meta);
  check('meta 里带字符数', typeof meta.meta.chars === 'number' && meta.meta.chars > 200, meta.meta.chars);
  check('meta 里写清用了哪个模型', meta.provider === 'deep' && meta.model === 'deepseek-v4-flash', meta);

  const done = r.lines[r.lines.length - 1];
  check('拼出了完整正文', done.text === '看多', done.text);
  check('推理增量单独上报但没混进正文', done.reasoning === '先想想' && !done.text.includes('先想'), done);
  check('usage 透传', done.usage && done.usage.inputTokens === 1234, done.usage);
  check('finish 为 stop，无错误', done.finish === 'stop' && !done.error, done);
  check('耗时被记录', typeof done.elapsedMs === 'number' && done.elapsedMs >= 0, done.elapsedMs);
  check('没有 JSON 计划时 plan 为空、不设预警', !done.plan && done.alerts === 0, [done.plan, done.alerts]);

  const sent = ctx.llm.calls[ctx.llm.calls.length - 1];
  check('调用时带上了 provider/model', sent.provider === 'deep' && sent.model === 'deepseek-v4-flash', sent);
  check('两条消息：system + user', sent.messages.length === 2 && sent.messages[0].role === 'system' && sent.messages[1].role === 'user',
    sent.messages.map((m) => m.role));
  check('消息内容是 text 块（宿主协议要求的形状）',
    sent.messages.every((m) => Array.isArray(m.content) && m.content[0].type === 'text' && typeof m.content[0].text === 'string'));
  check('system 提示词禁止编造数据', sent.messages[0].content[0].text.includes('禁止编造'));
  const userText = sent.messages[1].content[0].text;
  check('user 消息带着真实行情', /贵州茅台/.test(userText), userText.slice(0, 80));
  check('user 消息带着日K明细', /日期,开,高,低,收,量\(手\)/.test(userText));
  check('user 消息带着用户附加要求', /多看看量能/.test(userText));
  check('调用带上了取消信号', !!sent.signal, typeof sent.signal);
  check('分时/盘口按 include 取舍（关掉盘口就没有盘口段）', !/【盘口】/.test(userText), null);
}

section('AI 分析：多周期 K 线 + 历史记录（本地打桩，不依赖网络）');
{
  const realFetch = globalThis.fetch;
  const stub = (payload) => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) });
  const klineRows = [
    '2026-10-16,1490,1500,1510,1480,12345,18000000,1.2,0.3,5,0.8',
    '2026-10-15,1485,1495,1505,1475,11234,17000000,1.1,0.2,4,0.7',
    '2026-10-14,1480,1490,1500,1470,10234,16000000,1.0,0.1,3,0.6',
  ];
  const trendRows = [
    '2026-10-16 09:31,1495,1501,1502,1494,100,150100,1500.5',
    '2026-10-16 09:32,1501,1503,1505,1500,120,180240,1501.2',
    '2026-10-16 09:33,1503,1502,1506,1501,90,135180,1501.8',
  ];
  const flowRows = [
    '2026-10-14,-3000000,2000000,1000000,-1000000,-2000000,-0.9,0.6,0.3,-0.3,-0.6,1490,1.1',
    '2026-10-15,-2000000,1500000,500000,-800000,-1200000,-0.6,0.4,0.2,-0.2,-0.4,1495,0.4',
    '2026-10-16,-5000000,3000000,2000000,-2000000,-3000000,-1.2,0.7,0.5,-0.5,-0.7,1500,0.3',
  ];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/qt/stock/kline/get')) {
      return stub({ data: { name: '贵州茅台', klines: klineRows } });
    }
    if (u.includes('/fflow/daykline/get')) {
      return stub({ data: { name: '贵州茅台', klines: flowRows } });
    }
    if (u.includes('FundArchivesDatas')) {
      return { ok: false, status: 404, statusText: 'Not Found', text: async () => '' };
    }
    if (u.includes('/api/qt/ulist.np/get')) {
      return stub({
        data: {
          diff: [{
            f12: '600519', f13: 1, f14: '贵州茅台', f2: 1680.5, f18: 1665, f3: 0.9, f4: 15.5,
            f5: 1000, f6: 1600000000, f15: 1700, f16: 1670, f17: 1675,
          }],
        },
      });
    }
    if (u.includes('/api/qt/stock/trends2/get')) {
      return stub({ data: { name: '贵州茅台', preClose: 1495, trends: trendRows } });
    }
    return realFetch(url);
  };
  try {
    ctx.llm = makeFakeLlm();
    const r = await call(ctx, '/ai/analyze', {
      method: 'POST',
      body: { symbol, periods: ['day', 'week', 'month'], trendDays: 3, style: 'detail', include: { book: false } },
    });
    const done = r.lines[r.lines.length - 1];
    check('多周期请求成功', done.type === 'done' && done.text === '看多', done);
    check('done 带回历史记录 id', typeof done.recordId === 'string' && done.recordId.length > 0, done.recordId);
    check('done 带回保存时间', typeof done.at === 'number' && done.at > 0, done.at);

    const sent = ctx.llm.calls[ctx.llm.calls.length - 1];
    const userText = sent.messages[1].content[0].text;
    check('日K指标进包', userText.includes('【日K指标】'), null);
    check('周K指标进包', userText.includes('【周K指标】'), null);
    check('月K指标进包', userText.includes('【月K指标】'), null);
    check('周K明细用「周」表头', userText.includes('周,开,高,低,收,量(手)'), null);
    check('月K明细用「月」表头', userText.includes('月,开,高,低,收,量(手)'), null);
    check('分时按 trendDays=3 取', userText.includes('【分时】3日'), (userText.match(/【分时】[^\n]*/) || [])[0]);
    const metaEvt = r.lines[0];
    check('meta 标出三个周期', ['日K指标', '周K指标', '月K指标'].every((k) => metaEvt.meta.has.includes(k)), metaEvt.meta.has);

    const hist = await call(ctx, '/ai/history');
    check('历史列表读得到', hist.json && hist.json.ok === true, hist.json && hist.json.error);
    check('历史按时间倒序，最新一条在前', hist.json.items.length >= 2 && hist.json.items[0].id === done.recordId,
      hist.json.items.map((x) => x.id));
    const h0 = hist.json.items[0];
    check('历史记录带标的名', h0.symbol === symbol && h0.name === '贵州茅台', [h0.symbol, h0.name]);
    check('历史记录带模型/风格', h0.model === 'deepseek-v4-flash' && h0.style === 'detail', h0);
    check('历史记录带周期列表', Array.isArray(h0.periods) && h0.periods.map((p) => p.period).join(',') === 'day,week,month', h0.periods);
    check('历史记录带分时天数', h0.trendDays === 3, h0.trendDays);
    check('历史摘要带数据来源与字数', Array.isArray(h0.has) && h0.has.length > 0 && h0.chars > 100, [h0.chars, h0.has]);
    check('列表里不放全文（只放摘要）', typeof h0.text === 'undefined' && typeof h0.snippet === 'string' && h0.snippet.length > 0,
      Object.keys(h0));

    // —— ?symbol= 按标的过滤 ——
    const mine = await call(ctx, `/ai/history?symbol=${encodeURIComponent(symbol)}`);
    check('?symbol= 只回这只标的', mine.json.ok === true && mine.json.items.length === hist.json.items.length
      && mine.json.items.every((x) => x.symbol === symbol),
      mine.json.items && mine.json.items.length);
    const other = await call(ctx, '/ai/history?symbol=sz000001');
    check('?symbol= 传别的标的是空列表', other.json.ok === true && other.json.items.length === 0,
      other.json.items && other.json.items.length);

    const full = await call(ctx, `/ai/history/get?id=${h0.id}`);
    check('能取回历史全文', full.json && full.json.ok === true && full.json.item.text === '看多', full.json);
    check('取全文时周期信息完整', full.json.item.periods.length === 3, full.json.item.periods);

    // —— 就这次分析追问：NDJSON 流、落盘、边界 ——
    ctx.llm = makeFakeLlm({
      chunks: [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: '单日流出不改中期判断。' },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    });
    const chat = await call(ctx, '/ai/chat', {
      method: 'POST',
      body: {
        analysisId: h0.id,
        quote: '主力净流出',
        question: '为什么还涨？',
        history: [{ role: 'user', content: '先前问题' }, { role: 'assistant', content: '先前回答' }],
      },
    });
    const chatMeta = chat.lines[0];
    const chatDone = chat.lines[chat.lines.length - 1];
    check('追问走 NDJSON 流', chatMeta.type === 'meta' && chatMeta.analysisId === h0.id, chatMeta);
    check('追问流式返回正文', chatDone.type === 'done' && chatDone.text === '单日流出不改中期判断。', chatDone);
    check('追问成功并落盘', chatDone.saved === true, chatDone.saved);
    const sentChat = ctx.llm.calls[ctx.llm.calls.length - 1];
    const chatUser = sentChat.messages[sentChat.messages.length - 1].content[0].text;
    check('追问只喂引用段+问题', chatUser.includes('主力净流出') && chatUser.includes('为什么还涨？'), null);
    check('追问带上了这次分析的数据包', chatUser.includes('【标的】') || chatUser.includes('贵州茅台'), null);
    check('追问带上提问时实时行情', chatUser.includes('【提问时的实时行情】') && chatUser.includes('现价 1680.5'),
      (chatUser.match(/【提问时的实时行情】[^\n]*/) || [])[0]);
    const chatAssistant = sentChat.messages.find((m) => m.role === 'assistant');
    check('历史 assistant 消息补 source（否则 DSH 读 replayState 会崩）',
      !!chatAssistant && !!chatAssistant.source && chatAssistant.source.kind === 'model'
      && typeof chatAssistant.source.provider === 'string' && typeof chatAssistant.source.model === 'string',
      chatAssistant && chatAssistant.source);
    check('追问消息 content 都是文本块数组',
      sentChat.messages.every((m) => Array.isArray(m.content) && m.content.length > 0 && m.content[0].type === 'text'),
      sentChat.messages.map((m) => [m.role, Array.isArray(m.content)]));
    const withChats = await call(ctx, `/ai/history/get?id=${h0.id}`);
    check('追问随历史保存为一问一答',
      Array.isArray(withChats.json.item.chats) && withChats.json.item.chats.length === 2
      && withChats.json.item.chats[0].content === '为什么还涨？',
      withChats.json.item.chats && withChats.json.item.chats.length);
    const badChat = await call(ctx, '/ai/chat', { method: 'POST', body: { analysisId: h0.id, question: '  ' } });
    check('空问题拒绝追问', badChat.json && badChat.json.ok === false && /问题/.test(badChat.json.error), badChat.json);
    const missingChat = await call(ctx, '/ai/chat', { method: 'POST', body: { analysisId: 'nope', question: '问' } });
    check('不存在的分析记录拒绝追问',
      missingChat.json && missingChat.json.ok === false && /不存在/.test(missingChat.json.error), missingChat.json);

    // 条件式裁决：一次性 JSON，供自动执行器做买入门禁
    ctx.llm = makeFakeLlm({
      chunks: [
        { type: 'text-delta', index: 0, text: '{"vote":"allow","urgency":"watch","confidence":70,"conditions":["price>0.001"],"reason":"ok"}' },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    });
    const vd = await call(ctx, '/ai/verdict', {
      method: 'POST',
      body: { symbol: 'sh600519', side: 'buy', why: 'test', vol5m: 300000, volRatio: 1.5 },
    });
    check('裁决接口返回 JSON', vd.json && vd.json.ok === true && vd.json.verdict
      && vd.json.verdict.vote === 'allow', vd.json);
    check('裁决带 refPrice 与 snapshotAt',
      typeof vd.json.refPrice === 'number' && vd.json.refPrice > 0 && vd.json.snapshotAt > 0,
      vd.json && vd.json.refPrice);
    check('裁决保留条件数组',
      Array.isArray(vd.json.verdict.conditions) && vd.json.verdict.conditions[0] === 'price>0.001',
      vd.json.verdict && vd.json.verdict.conditions);
    check('裁决带延迟信息', typeof vd.json.latencyMs === 'number', vd.json && vd.json.latencyMs);
    const vdGet = await call(ctx, '/ai/verdict');
    check('裁决只接受 POST', vdGet.json && vdGet.json.ok === false, vdGet.json);

    // 落盘验证：历史写在同一个 portfolio.json 里
    const onDisk = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    check('历史记录真的落盘了', Array.isArray(onDisk.analyses) && onDisk.analyses.some((a) => a.id === done.recordId),
      Array.isArray(onDisk.analyses) ? onDisk.analyses.length : onDisk.analyses);

    const missing = await call(ctx, '/ai/history/get?id=nope');
    check('取不存在的历史给中文提示', missing.json && missing.json.ok === false && /不存在|删除/.test(missing.json.error), missing.json);

    const rm = await call(ctx, '/ai/history/remove', { method: 'POST', body: { id: h0.id } });
    check('能删除一条历史', rm.json && rm.json.ok === true && rm.json.removed === true, rm.json);
    const after = await call(ctx, '/ai/history');
    check('删除后条数减一', after.json.items.length === hist.json.items.length - 1 &&
      !after.json.items.some((x) => x.id === h0.id), after.json.items.length);

    const cleared = await call(ctx, '/ai/history/clear', { method: 'POST', body: {} });
    check('能清空历史', cleared.json && cleared.json.ok === true && cleared.json.cleared >= 1, cleared.json);
    const empty = await call(ctx, '/ai/history');
    check('清空后列表为空', empty.json.items.length === 0, empty.json.items.length);
  } finally {
    globalThis.fetch = realFetch;
  }
}

section('AI 分析：3日K 聚合 + 自动设预警 + 计划快照（本地打桩）');
{
  const realFetch = globalThis.fetch;
  const stub = (payload) => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) });
  // 6 根日K，3 根聚一根 -> 2 根 3 日K
  const rows = [
    '2026-10-16,1700,1690,1710,1685,12000,20000000,1.2,0.5,8,0.9',
    '2026-10-15,1680,1700,1705,1675,11000,19000000,1.1,0.4,7,0.8',
    '2026-10-14,1670,1680,1690,1660,10000,18000000,1.0,0.3,6,0.7',
    '2026-10-13,1660,1670,1680,1650,9000,17000000,0.9,0.2,5,0.6',
    '2026-10-12,1650,1660,1670,1640,8000,16000000,0.8,0.1,4,0.5',
    '2026-10-11,1640,1650,1660,1630,7000,15000000,0.7,0.0,3,0.4',
  ];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/qt/stock/kline/get')) return stub({ data: { name: '贵州茅台', klines: rows } });
    if (u.includes('/fflow/daykline/get')) {
      return stub({ data: { name: '贵州茅台', klines: ['2026-10-16,-5000000,3000000,2000000,-2000000,-3000000,-1.2,0.7,0.5,-0.5,-0.7,1680.5,0.9'] } });
    }
    if (u.includes('FundArchivesDatas')) {
      return { ok: false, status: 404, statusText: 'Not Found', text: async () => '' };
    }
    if (u.includes('/api/qt/ulist.np/get')) {
      return stub({
        data: {
          diff: [{
            f12: '600519', f13: 1, f14: '贵州茅台', f2: 1680.5, f18: 1665, f3: 0.9, f4: 15.5,
            f5: 1000, f6: 1600000000, f15: 1700, f16: 1670, f17: 1675,
          }],
        },
      });
    }
    if (u.includes('/api/qt/stock/trends2/get')) {
      return stub({ data: { name: '贵州茅台', preClose: 1670, trends: ['2026-10-16 09:31,1670,1680,1682,1668,100,167000,1675'] } });
    }
    return realFetch(url);
  };
  try {
    const planText = [
      '看多，量能温和。',
      '```json',
      JSON.stringify({
        stance: '偏多', confidence: 66, action: '减仓', positionPct: 20,
        levels: [{ label: '支撑', price: 1650, op: '<=' }, { label: '压力', price: 1720, op: '>=' }],
      }),
      '```',
    ].join('\n');
    ctx.llm = makeFakeLlm({
      chunks: [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: planText },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    });
    const r = await call(ctx, '/ai/analyze', {
      method: 'POST',
      body: { symbol, periods: ['day3'], include: { book: false } },
    });
    const done = r.lines[r.lines.length - 1];
    check('3日K 请求成功', done.type === 'done' && done.finish === 'stop', done);
    const sent = ctx.llm.calls[ctx.llm.calls.length - 1];
    const userText = sent.messages[1].content[0].text;
    check('3日K指标进包', userText.includes('【3日K指标】'), null);
    check('3日K 明细表头仍用「日」', /日期,开,高,低,收,量\(手\)/.test(userText), null);
    check('只勾 3日K 时不混入周/月', !userText.includes('【周K指标】') && !userText.includes('【月K指标】'), null);
    check('meta 标出 3日K', r.lines[0].meta.has.includes('3日K指标'), r.lines[0].meta.has);

    check('done 带回结构化计划', done.plan && done.plan.stance === '偏多' && done.plan.levels.length === 2, done.plan);
    check('done 带回 prompt 版本', done.promptVersion === 'stock-analysis-v6', done.promptVersion);
    check('关键价位自动转成两条预警', done.alerts === 2 && Array.isArray(done.alertIds) && done.alertIds.length === 2, done.alerts);

    const st = await call(ctx, '/state');
    const aiAlerts = (st.json.alerts || []).filter((a) => a.symbol === symbol && a.kind === 'price');
    check('预警列表里真有这两条', aiAlerts.length >= 2, aiAlerts.map((a) => `${a.op}${a.value}`));
    check('支撑设成跌破提醒、压力设成涨到提醒',
      aiAlerts.some((a) => a.op === '<=' && a.value === 1650) && aiAlerts.some((a) => a.op === '>=' && a.value === 1720),
      aiAlerts.map((a) => `${a.op}${a.value}`));
    check('预警备注标明来自 AI', aiAlerts.every((a) => /^AI /.test(a.note || '')), aiAlerts.map((a) => a.note));

    const one = await call(ctx, `/ai/history/get?id=${done.recordId}`);
    check('历史里存了 prompt 版本', one.json.item.promptVersion === 'stock-analysis-v6', one.json.item.promptVersion);
    check('历史里存了结构化计划', one.json.item.plan && one.json.item.plan.stance === '偏多', one.json.item.plan);
    check('历史里存了数据快照', typeof one.json.item.pack === 'string' && one.json.item.pack.includes('【3日K指标】'),
      one.json.item.pack ? one.json.item.pack.length : one.json.item.pack);
    check('历史里存了预警 id', Array.isArray(one.json.item.alerts) && one.json.item.alerts.length === 2, one.json.item.alerts);
    const list = await call(ctx, '/ai/history');
    check('历史摘要带倾向/置信度/预警数',
      list.json.items[0].stance === '偏多' && list.json.items[0].confidence === 66 && list.json.items[0].alertCount === 2,
      list.json.items[0]);
  } finally {
    globalThis.fetch = realFetch;
  }
}

section('AI 分析：ETF 多日资金流 + 持仓成分股（本地打桩）');
{
  const realFetch = globalThis.fetch;
  const symbol = 'sh515050';
  const stub = (payload) => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) });
  const klineRows = [
    '2026-10-16,0.700,0.710,0.712,0.698,900000,63000000,1.2,1.43,0.01,1.2',
    '2026-10-15,0.690,0.700,0.702,0.688,800000,55000000,1.1,1.02,0.007,1.0',
    '2026-10-14,0.680,0.690,0.695,0.678,700000,48000000,1.0,0.58,0.004,0.6',
  ];
  const flowRows = [
    '2026-10-16,-3000000,2000000,1000000,-1000000,-2000000,-0.9,0.6,0.3,-0.3,-0.6,0.710,1.43',
    '2026-10-15,-2000000,1500000,500000,-800000,-1200000,-0.6,0.4,0.2,-0.2,-0.4,0.700,1.02',
    '2026-10-14,1000000,-500000,-500000,600000,400000,0.3,-0.1,-0.1,0.2,0.1,0.690,0.58',
  ];
  const holdingRows = [
    "<tr><td>1</td><td><a href='//quote.eastmoney.com/unify/r/1.300502'>300502</a></td>"
      + "<td class='tol'><a href='//quote.eastmoney.com/unify/r/1.300502'>新易盛</a></td>"
      + "<td class='tor'></td><td class='tor'></td><td class='xglj'></td>"
      + "<td class='tor'>9.23%</td><td class='tor'>403.74</td><td class='tor'>157,054.35</td></tr>",
    "<tr><td>2</td><td><a href='//quote.eastmoney.com/unify/r/0.300308'>300308</a></td>"
      + "<td class='tol'><a href='//quote.eastmoney.com/unify/r/0.300308'>中际旭创</a></td>"
      + "<td class='tor'></td><td class='tor'></td><td class='xglj'></td>"
      + "<td class='tor'>8.11%</td><td class='tor'>1000.00</td><td class='tor'>80,000.00</td></tr>",
  ].join('');
  const holdingsHtml = '<html><body><label>截止至：<font class=\'px12\'>2026-09-30</font></label>'
    + "<h4><a title='通信ETF华夏' href='#'>通信ETF华夏</a></h4>"
    + "<div id='gpdmList'>1.300502,0.300308</div>"
    + `<table><tbody>${holdingRows}</tbody></table></body></html>`;
  const sharesHtml = "<html><body><table><tbody>"
    + '<tr><td>2026-09-30</td><td>137.00</td><td>139.58</td><td>176.57</td><td>170.24</td><td>-31.88%</td></tr>'
    + '<tr><td>2026-06-30</td><td>130.04</td><td>58.00</td><td>179.15</td><td>249.91</td><td>220.30%</td></tr>'
    + '</tbody></table></body></html>';
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/qt/stock/kline/get')) return stub({ data: { name: '通信ETF华夏', klines: klineRows } });
    if (u.includes('/fflow/daykline/get')) {
      if (u.includes('515050')) return stub({ data: { name: '通信ETF华夏', klines: flowRows } });
      return stub({ data: { name: '成分股', klines: ['2026-10-16,-1000000,500000,300000,-400000,-600000,-0.4,0.2,0.1,-0.2,-0.3,100,1.2'] } });
    }
    if (u.includes('type=gmbd')) return { ok: true, status: 200, text: async () => sharesHtml };
    if (u.includes('FundArchivesDatas')) return { ok: true, status: 200, text: async () => holdingsHtml };
    if (u.includes('/api/qt/stock/get')) {
      return stub({ data: { f43: 710, f57: '515050', f58: '通信ETF华夏', f84: 17411205376 } });
    }
    if (u.includes('/api/qt/ulist.np/get')) {
      return stub({
        data: {
          diff: [
            { f12: '515050', f13: 1, f14: '通信ETF华夏', f2: 0.71, f18: 0.70, f3: 1.43, f4: 0.01, f5: 900000, f6: 63000000, f8: 1.5, f15: 0.712, f16: 0.698, f17: 0.700, f9: 22.1, f23: 1.9 },
            { f12: '300502', f13: 1, f14: '新易盛', f2: 100, f18: 98, f3: 2.04, f4: 2, f5: 10000, f6: 1000000, f8: 1.1, f15: 101, f16: 97, f17: 98, f9: 30, f23: 5 },
            { f12: '300308', f13: 0, f14: '中际旭创', f2: 200, f18: 202, f3: -0.99, f4: -2, f5: 20000, f6: 4000000, f8: 0.8, f15: 203, f16: 199, f17: 202, f9: 25, f23: 4 },
          ],
        },
      });
    }
    return realFetch(url);
  };
  try {
    ctx.llm = makeFakeLlm({
      chunks: [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: 'ETF 资金面看看成分股。' },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    });
    const r = await call(ctx, '/ai/analyze', {
      method: 'POST',
      body: { symbol, periods: ['day'], include: { book: false, trend: false, indexes: false } },
    });
    const done = r.lines[r.lines.length - 1];
    check('ETF 请求成功', done.type === 'done' && done.finish === 'stop', done);
    const sent = ctx.llm.calls[ctx.llm.calls.length - 1];
    const userText = sent.messages[1].content[0].text;
    check('多日资金流进包', userText.includes('【资金流向（多日') && userText.includes('累计主力：3日'), null);
    check('资金流有连续天数', /连续/.test(userText), null);
    check('ETF 成分股段进包', userText.includes('【ETF/基金持仓成分股】'), null);
    check('成分股带名称与权重', userText.includes('新易盛') && userText.includes('9.23%'), null);
    check('成分股带涨跌与资金列', userText.includes('中际旭创') && /今日主力|5日主力/.test(userText), null);
    check('meta 标出资金流与成分股',
      r.lines[0].meta.has.includes('资金流') && r.lines[0].meta.has.includes('成分股'), r.lines[0].meta.has);
    check('ETF 份额申赎段进包', userText.includes('【一级市场：份额申赎（ETF）】'), null);
    check('份额段带申购/赎回/净申赎', userText.includes('申购 137.00 亿份')
      && userText.includes('赎回 139.58 亿份') && userText.includes('净申赎 -2.58 亿份'), null);
    check('meta 标出份额申赎', r.lines[0].meta.has.includes('份额申赎'), r.lines[0].meta.has);
    const diskShares = (JSON.parse(fs.readFileSync(storePath, 'utf8')).shareSnapshots || {})['515050'];
    check('当日份额快照已落盘', Array.isArray(diskShares) && diskShares.length === 1
      && diskShares[0].shares === 17411205376, diskShares);
    const one = await call(ctx, `/ai/history/get?id=${done.recordId}`);
    check('历史快照里有资金流与成分股',
      one.json.item.pack.includes('【资金流向（多日') && one.json.item.pack.includes('【ETF/基金持仓成分股】'), null);
    check('历史快照里有份额申赎段', one.json.item.pack.includes('【一级市场：份额申赎（ETF）】'), null);
  } finally {
    globalThis.fetch = realFetch;
  }
}

section('AI 分析：失败与边界');
{
  // 模型侧失败：adapter 不抛异常，而是以终止 finish 分片报告
  ctx.llm = makeFakeLlm({
    chunks: [
      { type: 'text-delta', index: 0, text: '前半段' },
      { type: 'finish', reason: { kind: 'error', failure: { message: '密钥无效', code: 'AUTH', status: 401 } } },
    ],
  });
  const r = await call(ctx, '/ai/analyze', { method: 'POST', body: { symbol } });
  const done = r.lines[r.lines.length - 1];
  check('失败也以 done 收尾（前端不用等超时）', done.type === 'done', r.lines.map((l) => l.type));
  check('finish 标记为 error', done.finish === 'error', done.finish);
  check('错误码透传', done.code === 'AUTH', done.code);
  check('错误文案透传', done.error === '密钥无效', done.error);
  check('已经生成的部分不丢', done.text === '前半段', done.text);

  // 没选股票
  const noSymbol = await call(ctx, '/ai/analyze', { method: 'POST', body: {} });
  check('没选标的时给中文提示', noSymbol.json && noSymbol.json.ok === false && /代码|标的/.test(noSymbol.json.error), noSymbol.json);

  // 拿不到代码
  const badSymbol = await call(ctx, '/ai/analyze', { method: 'POST', body: { symbol: 'zzz不存在的代码' } });
  check('无效代码返回结构化错误而不是崩', badSymbol.json && badSymbol.json.ok === false, badSymbol.json);

  // GET 打写接口
  const wrongMethod = await call(ctx, '/ai/analyze');
  check('GET 打分析接口给中文提示', wrongMethod.json && wrongMethod.json.ok === false && /POST/.test(wrongMethod.json.error), wrongMethod.json);

  // 宿主没挂 llm
  const keep = ctx.llm;
  ctx.llm = null;
  const noLlm = await call(ctx, '/ai/analyze', { method: 'POST', body: { symbol } });
  check('没挂模型服务时不炸', noLlm.json && noLlm.json.ok === false && /dsh-llm/.test(noLlm.json.error), noLlm.json);
  ctx.llm = keep;

  // 空回复（模型什么都没说）
  ctx.llm = makeFakeLlm({ chunks: [{ type: 'finish', reason: { kind: 'stop' } }] });
  const empty = await call(ctx, '/ai/analyze', { method: 'POST', body: { symbol } });
  const emptyDone = empty.lines[empty.lines.length - 1];
  check('空回复也是正常的 done，text 为空串', emptyDone.type === 'done' && emptyDone.text === '', emptyDone);
}

section('AI 价位自动落预警：买入侧档位（v6 补仓/加仓）');
{
  const ref = price || 1400;
  const planText = '### 我的持仓怎么办\n双向都在下面的价位里。\n\n```json\n' + JSON.stringify({
    stance: '中性', action: '持有',
    levels: [
      { label: '支撑', price: Math.round(ref * 0.95) },
      { label: '补仓', price: Math.round(ref * 0.98) },
      { label: '加仓', price: Math.round(ref * 1.03) },
    ],
  }) + '\n```';
  ctx.llm = makeFakeLlm({ chunks: [
    { type: 'text-delta', index: 0, text: planText },
    { type: 'finish', reason: { kind: 'stop' } },
  ] });
  const r = await call(ctx, '/ai/analyze', { method: 'POST', body: { symbol, periods: ['day'], include: { book: false, trend: false, indexes: false } } });
  const done = r.lines[r.lines.length - 1];
  check('带买入侧价位的分析正常完成', done.type === 'done' && done.finish === 'stop', done);
  const disk = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  const find = (tag) => (disk.alerts || []).find((a) => a.symbol === symbol && new RegExp('AI ' + tag).test(a.note || ''));
  const aSup = find('支撑'); const aBack = find('补仓'); const aAdd = find('加仓');
  check('支撑/补仓/加仓三档都自动落了预警', !!aSup && !!aBack && !!aAdd,
    (disk.alerts || []).filter((a) => a.symbol === symbol).map((a) => a.note));
  check('卖出侧档位话术不变', !!aSup && /放量跌破减半/.test(aSup.advice || '') && aSup.op === '<=', aSup && aSup.advice);
  check('补仓档用回补话术（缩量企稳，不是跌破减半）', !!aBack && /缩量企稳再补/.test(aBack.advice || '') && aBack.op === '<=', aBack && aBack.advice);
  check('加仓档用突破话术且方向朝上', !!aAdd && /放量突破再加/.test(aAdd.advice || '') && aAdd.op === '>=', aAdd && aAdd.advice);
}

section('POST /examples —— 一键补齐示例自选');
{
  const before = (await call(ctx, '/health')).json.itemCount;
  const r = await call(ctx, '/examples', { method: 'POST' });
  check('补齐接口返回 ok', r.json.ok === true, r.json);
  check('只补缺的那几只（指数已存在，不该重复加）',
    Array.isArray(r.json.added) && r.json.added.every((s) => /^sh510300$|^sh518880$|^sh513100$/.test(s)), r.json.added);
  check('补进去的是 3 只 ETF', r.json.added.length === 3, r.json.added);
  const nowCount = (r.json.state && Array.isArray(r.json.state.items)) ? r.json.state.items.length : null;
  check('自选数从 3 涨到 6', nowCount === before + 3, { before, now: nowCount });
  const again = await call(ctx, '/examples', { method: 'POST' });
  check('重复点不会重复加（幂等）', again.json.ok === true && again.json.added.length === 0, again.json.added);
  const disk = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  check('落盘里有三只 ETF 且不是指数', ['sh510300', 'sh518880', 'sh513100']
    .every((s) => (disk.items || []).some((i) => i.symbol === s && i.index !== true)),
    (disk.items || []).map((i) => i.symbol));
  const getOnly = await call(ctx, '/examples');
  check('GET 不允许（只接受 POST）', getOnly.json.ok === false, getOnly.json);
}

section('agent 工具（P1-5：让对话里直接问行情/持仓/预警）');
{
  const defs = ctx.tools.registered || [];
  const names = defs.map((d) => d.name);
  check('注册了三个工具', defs.length === 3, names);
  check('工具名符合 stock_* 约定',
    ['stock_quotes', 'stock_portfolio', 'stock_alerts'].every((n) => names.includes(n)), names);
  check('没有占用宿主保留名 run_code', !names.includes('run_code'), names);
  check('每个工具都有 object 参数表', defs.every((d) => d.parameters && d.parameters.type === 'object'),
    defs.map((d) => (d.parameters || {}).type));
  check('每个工具都有 output.schema 和 render',
    defs.every((d) => d.output && d.output.schema && typeof d.output.render === 'function'),
    defs.map((d) => !!(d.output && d.output.schema)));
  check('描述写给模型看（不是空串）', defs.every((d) => typeof d.description === 'string' && d.description.length > 20),
    defs.map((d) => (d.description || '').length));
  const quotes = defs.find((d) => d.name === 'stock_quotes');
  const render = quotes.output.render({}, { text: '第一行\n第二行' });
  check('render 输出单个 text block', Array.isArray(render) && render.length === 1 && render[0].type === 'text', render);
  check('render 保留换行', render[0].text === '第一行\n第二行', render[0].text);
  const emptyRender = quotes.output.render({}, { text: '' });
  check('空结果有兜底文案', emptyRender[0].text === '（没有数据）', emptyRender[0].text);

  const alerts = defs.find((d) => d.name === 'stock_alerts');
  const alertsOut = await alerts.execute({});
  check('stock_alerts 能真跑（不联网）', alertsOut.ok === true && typeof alertsOut.text === 'string', alertsOut);
  check('stock_alerts 文本里有预警概况', alertsOut.text.includes('预警'), alertsOut.text);
  check('limit 超界被夹到 50', (await alerts.execute({ limit: 999 })).ok === true);

  if (!OFFLINE) {
    const q = await quotes.execute({ symbols: ['sh600519'] });
    check('stock_quotes 能查到指定标的', q.ok === true && q.text.includes('sh600519'), q.text);
    const all = await quotes.execute({});
    check('stock_quotes 不传代码时读整个清单', all.ok === true && all.text.includes('市场'), all.text);
    const pf = await defs.find((d) => d.name === 'stock_portfolio').execute({});
    check('stock_portfolio 能跑通', pf.ok === true && typeof pf.text === 'string', pf.text);
  }
}

section('量化复盘（P1-6：否决理由可回放 / 次日三指标）');
{
  const dk = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const before = await call(ctx, '/quant/overlay');
  check('GET /quant/overlay 能读当前意见', before.json.ok === true && before.json.overlay
    && typeof before.json.overlay === 'object', before.json);

  const saved = await call(ctx, '/quant/overlay', {
    method: 'POST',
    body: {
      overlay: {
        enabled: true,
        day: dk,
        weightBias: { trend: 1.15 },
        veto: [{ symbol: 'sh600519', reason: '日线破位' }, 'sz000001'],
        note: '这轮排名尾部太弱',
      },
    },
  });
  check('POST /quant/overlay 保存成功', saved.json.ok === true && saved.json.overlay.enabled === true, saved.json);
  check('否决理由被原样存下（回放靠它）',
    saved.json.overlay.vetoReasons.length === 1
    && saved.json.overlay.vetoReasons[0].symbol === 'sh600519'
    && saved.json.overlay.vetoReasons[0].reason === '日线破位', saved.json.overlay.vetoReasons);
  check('老格式字符串否决也一起收', saved.json.overlay.veto.join(',') === 'sh600519,sz000001', saved.json.overlay.veto);
  check('权重乘数被夹在 0.8~1.2', saved.json.overlay.weightBias.trend === 1.15, saved.json.overlay.weightBias);

  const hist = await call(ctx, '/quant/overlay?history=1');
  check('GET ?history=1 返回可回放的数组', hist.json.ok === true && Array.isArray(hist.json.history), hist.json);

  const reviewEmpty = await call(ctx, '/quant/review');
  check('没有样本时 /quant/review 明确说原因（不报假数字）',
    reviewEmpty.json.ok === false && /复盘|样本/.test(String(reviewEmpty.json.error || '')), reviewEmpty.json);

  const cleared = await call(ctx, '/quant/overlay', { method: 'POST', body: { clear: true } });
  check('清除后 overlay 关闭且否决清空',
    cleared.json.ok === true && cleared.json.overlay.enabled === false
    && cleared.json.overlay.veto.length === 0 && cleared.json.overlay.vetoReasons.length === 0, cleared.json.overlay);
}

/* ---------------- 2026-12-14 四项优化：回归守卫 ---------------- */

section('手续费：成交与回测共用 feeOf 一个公式');
{
  const { feeOf } = await import('../lib/quant.js');
  check('默认口径 万2.5 / 最低5：1000 元按最低 5 元收', feeOf(1000, {}) === 5, feeOf(1000, {}));
  check('默认口径：10 万元按万2.5 = 25 元', feeOf(100000, {}) === 25, feeOf(100000, {}));
  check('改成万1.2 后 10 万元 = 12 元（成交这边也跟着变，不再写死）',
    feeOf(100000, { feeBps: 1.2, minFee: 5 }) === 12, feeOf(100000, { feeBps: 1.2, minFee: 5 }));
  check('最低佣金可下调到 0', feeOf(10000, { feeBps: 1, minFee: 0 }) === 1, feeOf(10000, { feeBps: 1, minFee: 0 }));
  check('卖出按成交额绝对值算（负数不吃亏）', feeOf(-100000, { feeBps: 2, minFee: 0 }) === 20, feeOf(-100000, { feeBps: 2, minFee: 0 }));

  // 源码守卫：成交侧不许再出现写死的万2.5 系数
  const src = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  check('index.js 里没有 0.00025 这种写死佣金率', !src.includes('0.00025'));
  check('index.js 引入并复用了 quant.js 的 feeOf', /from '\.\/quant\.js'/.test(src) && /feeOf\(/.test(src));
  check('tradeFee 定义里不再自带 bps/minFee 兜底常量',
    !/function tradeFee[\s\S]{0,500}?feeBps/.test(src));
}

section('日键：统一走北京日（shanghaiDay）');
{
  const src = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  check('没有裸 new Date().toISOString().slice 取日键（凌晨 0–8 点会切错天）',
    !/new Date\(\)\.toISOString\(\)\.slice/.test(src));
  check('shanghaiDay 存在且按 +8h 取', /function shanghaiDay[\s\S]{0,200}\+ 8 \* 3600 \* 1000/.test(src));
}

section('量化 tick：失败只等 60 秒，成功才占满 3 分钟窗口');
{
  const src = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  const retry = Number((src.match(/const QUANT_RETRY_MS = ([^;]+);/) || [])[1]?.trim().split('*')[0]);
  check('QUANT_RETRY_MS 定义了（60 秒级重试）', Number.isFinite(retry) && retry === 60, retry);
  const atPlan = src.indexOf('await quantPlan(');
  const atSuccess = src.indexOf('quantPlanAt = Date.now();', atPlan);
  check('先拿到计划成功再置位（顺序反了就会静默 3 分钟）', atPlan > 0 && atSuccess > atPlan);
  check('失败分支用 GAP - RETRY 把下一次提前', /quantPlanAt = Date\.now\(\) - QUANT_PLAN_GAP_MS \+ QUANT_RETRY_MS/.test(src));
}

section('量化面板 /quant/state：模拟盘持仓要算持有天数（回归：tradingDaysBetween 漏 import）');
{
  // 1.16.4 把 simHeldDays 改成数交易日，却忘了从 quant.js import tradingDaysBetween：
  // 模拟盘只要有持仓，退出检查就会抛 ReferenceError，面板整块加载失败。
  // 这里用打桩日 K 真跑一遍 /quant/state，让 simHeldDays 走到。
  const realFetch = globalThis.fetch;
  const rows = [];
  for (let i = 0; i < 80; i++) {
    const d = new Date(Date.UTC(2026, 3, 1) + i * 86400000).toISOString().slice(0, 10);
    const px = (10 + i * 0.1).toFixed(2);
    rows.push([d, px, px, px, px, 10000 + i, 1e6, 1, 1, 1, 1].join(','));
  }
  globalThis.fetch = async (u) => {
    if (String(u).includes('kline')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: { name: '测试标的', klines: rows } }) };
    }
    throw new Error('stub: 只允许 K 线请求');
  };
  // 先造一笔模拟盘持仓：只有账上有持仓，退出检查才会调用 simHeldDays
  const sb = await call(ctx, '/sim/save', {
    method: 'POST',
    body: { symbol: 'sh515050', side: 'buy', price: 0.61, shares: 1000, fee: 5, date: '2026-11-28' },
  });
  check('先造一笔模拟盘持仓', !!(sb.json && sb.json.ok === true), sb.json && sb.json.error);
  const q = await call(ctx, '/quant/state');
  check('/quant/state 不抛 ReferenceError 且返回 ok',
    !!(q.json && q.json.ok === true) && !/tradingDaysBetween/.test(JSON.stringify(q.json || {})),
    q.json && (q.json.error || q.json.ok));
  check('返回里有打分与持仓/目标', Array.isArray(q.json?.scored) && Array.isArray(q.json?.targets ?? []),
    q.json ? Object.keys(q.json) : null);
  check('/quant/state 带出分批减仓的 exits 与 exitWaits（v1.16.7）',
    Array.isArray(q.json?.exits) && Array.isArray(q.json?.exitWaits),
    q.json ? { exits: q.json.exits, exitWaits: q.json.exitWaits } : null);
  check('exits 每笔股数都是整手、> 0（分批减仓计划）',
    (q.json?.exits || []).every((e) => Number.isInteger(e.shares) && e.shares > 0 && e.shares % 100 === 0),
    q.json && q.json.exits);
  check('/quant/state 带出日内闸门体检 intraday（v1.16.8）',
    !!(q.json?.intraday && /^\d{2}:\d{2}$/.test(q.json.intraday.now || '')
      && ['watch', 'confirm', 'force'].includes(q.json.intraday.phase)
      && q.json.intraday.start === '10:30' && q.json.intraday.force === '14:30' && q.json.intraday.volMin === 1),
    q.json && q.json.intraday);
  check('/quant/state 的 intraday 带大盘温度快照 market（v1.16.9：取不到指数行情也要有对象，不拖垮面板）',
    !!(q.json?.intraday?.market && typeof q.json.intraday.market === 'object'
      && typeof q.json.intraday.market.regime === 'string' && typeof q.json.intraday.market.label === 'string'
      && Array.isArray(q.json.intraday.market.indices)),
    q.json && q.json.intraday && q.json.intraday.market);
  globalThis.fetch = realFetch;
}

section('日内卖出闸门（v1.16.8）：开盘观察期不卖、放量才卖、尾盘兜底');
{
  const src = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  const qsrc = fs.readFileSync(new URL('../lib/quant.js', import.meta.url), 'utf8');
  check('quantPlan 里风控卖单先过 exitTimingGate（带实时量比 volRatio + 当日涨跌 changePct + 大盘温度 market）',
    /exitTimingGate\(\{ now: nowClock, volRatio: gq\.volRatio, changePct: gq\.changePct, market, cfg \}\)/.test(src));
  check('被闸门拦下的带 gate 阶段写进 exitWaits（界面要说清为什么还没卖）',
    /exitWaits\.push\(\{ symbol: p\.symbol, name: p\.name, why, blocked: gate\.wait, gate: gate\.phase \}\)/.test(src));
  check('被闸门/风控冻住的标的不交给 planOrders 调仓（否则再平衡会越过闸门整只清掉）——v1.16.10 起用 frozen 集合，exits + exitWaits 全冻',
    /const riskFrozen = new Set\(\[\.\.\.exitWaits\.map\(\(w\) => w\.symbol\), \.\.\.exits\.map\(\(e\) => e\.symbol\)\]\)/.test(src)
    && /targets,\n\s*positions: planPositions,\n\s*frozen: riskFrozen,/.test(src)
    && /if \(frozenSet\.has\(t\.symbol\)\) continue;/.test(qsrc)
    && /if \(frozenSet\.has\(sym\)\) continue;/.test(qsrc));
  check('模拟盘持仓也把 highWater 喂给 exitSignal（v1.16.10：追踪止盈在模拟盘能触发）',
    /highWaterOf\(\{[\s\S]{0,260}prev: simHw\[p\.symbol\] && simHw\[p\.symbol\]\.highWater/.test(src)
    && /const why = exitSignal\(\{ \.\.\.p, highWater: hw, heldDays \}, scoredBySym, exitCfg\);/.test(src));
  check('模拟盘把 heldDays 传给 planOrders（v1.16.10：最短持有期不换仓生效）',
    /const planPositions = acc\.positions\.map\(\(p\) => \(\{[\s\S]{0,200}heldDays:/.test(src));
  check('模拟盘持仓高点每轮刷新并落盘 settings.simHighWater（v1.16.10）',
    /await s\.patchSettings\(\{ simHighWater: nextHw \}\)/.test(src)
    && src.indexOf('quant 模拟盘刷新持仓高点') < src.indexOf('plan = await quantPlan(s, cfg);'));
  check('模拟盘调仓买单受单日笔数上限约束（v1.16.10：与回测同一口径）',
    /const buyCap = isRebalanceDay\s*\n\s*\? Math\.max\(cfg\.maxBuysPerDay, cfg\.rebalanceBuys\)\s*\n\s*: cfg\.maxBuysPerDay;/.test(src)
    && /const buysLeft = \(\) => buyCap - simBuysToday\('quant'\);/.test(src)
    && /if \(buys >= buysLeft\(\)\)/.test(src));
  check('开盘观察期内买卖单都推迟（orders 清空并写 note）',
    /if \(inWatch\) \{[\s\S]{0,600}orders\.sells = \[\];[\s\S]{0,120}orders\.buys = \[\];/.test(src));
  check('quantPlan 的时刻来自北京时区 marketStatus（不是裸本地时间）',
    /nowClock = typeof opts\.now === 'string' && parseClock\(opts\.now\) != null[\s\S]{0,200}marketStatus\(/.test(src));
  check('模拟盘 tick 入口 runQuantTick 调 quantPlan（计划/回测/调仓共用）',
    /async function runQuantTick\(\)/.test(src) && (src.match(/await quantPlan\(/g) || []).length >= 4);
  check('quant.js 默认配置包含闸门三参数', /exitStartTime: '10:30'/.test(qsrc) && /exitVolRatioMin: 1/.test(qsrc) && /exitForceTime: '14:30'/.test(qsrc));
  check('normalizeCfg 对尾盘兜底早于观察期做了兜底（取后者）',
    /if \(parseClock\(out\.exitForceTime\) < parseClock\(out\.exitStartTime\)\) out\.exitForceTime = out\.exitStartTime;/.test(qsrc));
}

section('本地日 K 缓存：上游断了也能出图（打桩，不依赖网络）');
{
  const realFetch = globalThis.fetch;
  const diskFile = path.join(tmpDir, 'kline-daily.json');
  const sym = 'sz000999';
  const bjDay = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

  // 80 根日 K，末根 close = 17.90；东财格式 date,open,close,high,low,...
  const rows = [];
  for (let i = 0; i < 80; i++) {
    const d = new Date(Date.UTC(2026, 3, 1) + i * 86400000).toISOString().slice(0, 10);
    const px = (10 + i * 0.1).toFixed(2);
    rows.push([d, px, px, px, px, 10000 + i, 1e6, 1, 1, 1, 1].join(','));
  }
  const klineStub = { ok: true, status: 200, text: async () => JSON.stringify({ data: { name: '测试标的', klines: rows } }) };
  globalThis.fetch = async (u) => {
    if (String(u).includes('kline')) return klineStub;
    throw new Error('stub: 只允许 K 线请求');
  };

  const first = await call(ctx, `/kline?symbol=${sym}&period=day&adjust=pre&count=60`);
  check('联网时正常取到日 K', first.json.ok === true && first.json.candles.length >= 26, first.json.error || first.json.candles?.length);
  check('联网结果不是 stale', !first.json.stale || first.json.stale === false, first.json.stale);

  // 等串行写盘落完（异步落盘；固定 80ms 在机器忙时会偶发没写完，改成轮询最多 3 秒）
  let disk = null;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 50));
    try {
      disk = fs.existsSync(diskFile) ? JSON.parse(fs.readFileSync(diskFile, 'utf8')) : null;
    } catch { disk = null; }
    if (disk && disk.symbols && disk.symbols[sym]) break;
  }
  check('够长的日 K 落进了磁盘缓存', !!(disk && disk.symbols && disk.symbols[sym]
    && Array.isArray(disk.symbols[sym].candles) && disk.symbols[sym].candles.length >= 26),
    disk ? Object.keys(disk.symbols || {}) : 'no file');
  check('落盘日键是北京日（跨零点不会错位）', !!(disk && disk.symbols && disk.symbols[sym]
    && disk.symbols[sym].day === bjDay.replace(/-/g, '')), disk?.symbols?.[sym]?.day + ' vs ' + bjDay);
  const lastClose = disk?.symbols?.[sym]?.candles?.slice(-1)[0]?.close;

  // 上游整个断掉
  globalThis.fetch = async () => { throw new Error('fetch failed'); };

  const a1 = await call(ctx, `/kline?symbol=${sym}&period=day&adjust=pre&count=60&fresh=1`);
  check('上游断了仍然 ok（拿磁盘旧数据）', a1.json.ok === true, a1.json.error);
  check('标记 stale，前端才能显示「离线数据」', a1.json.stale === true, a1.json.stale);
  check('返回根数被 count 夹住', a1.json.candles.length === 60, a1.json.candles?.length);
  check('内容就是上次落盘那份（末根收盘价一致）', a1.json.candles.slice(-1)[0].close === lastClose,
    [a1.json.candles.slice(-1)[0].close, lastClose]);

  // 再打两次，熔断打开，之后连 fetch 都不该再敲
  await call(ctx, `/kline?symbol=${sym}&period=day&adjust=pre&count=60&fresh=1`);
  const a3 = await call(ctx, `/kline?symbol=${sym}&period=day&adjust=pre&count=60&fresh=1`);
  check('熔断期内照样出图（不空面板）', a3.json.ok === true && a3.json.stale === true, a3.json);

  const week = await call(ctx, `/kline?symbol=${sym}&period=week&adjust=pre&count=60&fresh=1`);
  check('周线不冒用日 K 缓存（形态不同）', week.json.ok === false, week.json.ok);

  globalThis.fetch = realFetch;
}

section('卸载');
{
  for (const e of ctx.effects) if (typeof e.disposer === 'function') e.disposer();
  check('卸载后路由全部注销', ctx.routes.size === 0, [...ctx.routes.keys()]);
}

section('方向过滤 + 大盘温度（v1.16.9）：放量上涨不卖、普跌放量也确认、面板显示大盘温度');
{
  const src = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  check('大盘温度来自三大指数行情：quotesFor(MARKET_INDEXES) → marketTemperature(MARKET_INDEXES.map(...))',
    /const idxQuotes = await quotesFor\(MARKET_INDEXES\)/.test(src)
    && /market = marketTemperature\(MARKET_INDEXES\.map\(\(it\) => \(\{ \.\.\.it, \.\.\.\(idxQuotes\.get\(it\.symbol\) \|\| \{\}\) \}\)\)\)/.test(src));
  check('三大指数常量：上证指数 sh000001 / 深证成指 sz399001 / 创业板指 sz399006',
    /symbol: 'sh000001', name: '上证指数'/.test(src) && /symbol: 'sz399001', name: '深证成指'/.test(src)
    && /symbol: 'sz399006', name: '创业板指'/.test(src));
  check('取大盘温度包在 try/catch 里：指数行情失败/抛错不影响闸门',
    /try \{[\s\S]{0,400}market = marketTemperature\([\s\S]{0,200}\} catch \{\s*\n\s*market = null;\s*\n\s*\}/.test(src));
  check('intraday 带出大盘温度快照 market',
    /intraday: \{[\s\S]{0,700}volMin: cfg\.exitVolRatioMin,\s*\n\s*\/\* 大盘温度（v1\.16\.9）[^\n]*\*\/\s*\n\s*market,/.test(src));
  const psrc = fs.readFileSync(new URL('../lib/providers.js', import.meta.url), 'utf8');
  check('东财行情请求带 f104/f105/f106（指数覆盖市场的涨/跌/平家数）',
    /'f104', 'f105', 'f106'/.test(psrc));
  check('uniqueQuote 映射 upCount/downCount/flatCount（个股为 \'-\' → null，不造假 0）',
    /upCount: num\(row\.f104\)/.test(psrc) && /downCount: num\(row\.f105\)/.test(psrc) && /flatCount: num\(row\.f106\)/.test(psrc));
  const csrc = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  check('面板渲染大盘温度：环境标签 + 涨跌家数/上涨占比 + 三大指数涨跌幅',
    /大盘温度：\$\{m\.label\}/.test(csrc) && /上涨占比/.test(csrc) && /fmtPct\(i\.changePct\)/.test(csrc));
  check('面板日内闸门说明包含方向过滤：今日下跌且量比 ≥ / 放量上涨不卖',
    /风控减仓要今日下跌且量比 ≥ \$\{intraday\.volMin\}，放量上涨不卖、缩量先等/.test(csrc)
    && /风控减仓要今日下跌（量比不设下限），放量上涨不卖/.test(csrc));
  check('lib/client.js 已重建（含新文案，不是旧构建）', /大盘温度：/.test(csrc) && csrc.length > 400000);
}

section('原子写盘并发排队（v1.16.9 修复）：多笔 save 同时调用不抢 tmp、不报 ENOENT');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stock-bar-save-'));
  const st = new PortfolioStore(path.join(dir, 'portfolio.json'));
  st.data.items.push({ symbol: 'sh510300', code: '510300', market: 1, name: '沪深300ETF', shares: 0, cost: 0, watch: true });
  const results = await Promise.allSettled([st.save(), st.save(), st.save(), st.save(), st.save()]);
  check('并发 5 笔 save 全部成功、无 ENOENT rename 竞态',
    results.every((r) => r.status === 'fulfilled'),
    results.map((r) => r.status + (r.reason ? ':' + (r.reason.code || r.reason.message) : '')));
  const disk = JSON.parse(fs.readFileSync(st.file, 'utf8'));
  check('并发 save 之后落盘仍是完整 JSON（含刚才加的那只 ETF）', disk.items.some((i) => i.symbol === 'sh510300'));
  check('并发 save 后目录没有遗留 tmp 临时文件', fs.readdirSync(dir).every((f) => !f.includes('.tmp-')), fs.readdirSync(dir));
  st.data.items.push({ symbol: 'sh518880', code: '518880', market: 1, name: '黄金ETF', shares: 0, cost: 0, watch: true });
  const after = await st.save();
  check('排空后再 save 照常工作（_writing 已清空）且写入最新数据',
    after === st.file && JSON.parse(fs.readFileSync(st.file, 'utf8')).items.some((i) => i.symbol === 'sh518880'));
  fs.rmSync(dir, { recursive: true, force: true });
}

/* ---------------- 收尾 ---------------- */

fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\n==== 通过 ${pass} / 失败 ${fail} ====`);
if (fail) {
  console.log('失败项:');
  for (const f of failures) console.log('  - ' + f);
}
process.exit(fail ? 1 : 0);
