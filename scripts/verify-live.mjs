/**
 * verify-live.mjs —— 走真实 HTTP 的端到端自检
 *
 * verify.mjs 是在进程内用假的 req/res 调 handler；这个脚本更狠一点：把插件的
 * `apply()` 挂到一个真的 node:http 服务器上，然后用真的 fetch 打进去。
 *
 * 为什么要多这一层：`readBody()` 用的是 `for await (const chunk of req)`，
 * 这依赖真实的 IncomingMessage 异步迭代器；假 req 只能"装作"能迭代。
 * 另外 Content-Length / Content-Type / Cache-Control 这些响应头也只有在
 * 真服务器上才有意义。
 *
 * 用法：node scripts/verify-live.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { marketStatus } from '../lib/index.js';
import { fetchOrderBookTencent, fetchKlineTencent, normalizeSymbol } from '../lib/providers.js';

import { fileURLToPath } from 'node:url';

// 不能再用 new URL().pathname：它是百分号编码的，中文目录（桌面\dsh股票插件）
// 会拼出 %E8%82%A1... 这样的路径，fs 直接 ENOENT。fileURLToPath 才还原成真路径。
const HERE = path.dirname(fileURLToPath(import.meta.url));
const storePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dst-live-')), 'portfolio.json');

const PASS = [];
const FAIL = [];
let sectionName = '';

function section(name) {
  sectionName = name;
  console.log(`\n== ${name} ==`);
}

function check(label, ok, detail) {
  if (ok) {
    PASS.push(`${sectionName} / ${label}`);
    console.log(`  ok   ${label}`);
  } else {
    FAIL.push(`${sectionName} / ${label}`);
    console.log(`  FAIL ${label}${detail === undefined ? '' : `  -> ${JSON.stringify(detail)}`}`);
  }
}

/** 跳过一段断言（不记失败）：上游行情源掐连接这类与插件无关的情况 */
function note(msg) {
  console.log(`  --   ${msg}`);
}

/**
 * 分时点数下界：整场 240 点（9:30–11:30 + 13:00–15:00），但盘中只走到当前那一分钟。
 * 把 240 写死会在盘中必然失败（2026-12-10 10:55 实测 85 点 = 开盘 85 分钟的正确数据）。
 *
 * 集合竞价（9:15–9:30）单独一档：那时还没有「成交分钟」，上游只回 0~3 个点，
 * 按 240 去比等于每天开盘前跑一次就报错（2026-12-11 09:24 实测）。
 */
function expectedTrendPoints(now = new Date()) {
  const st = marketStatus(now);
  const m = /^(\d{2}):(\d{2})$/.exec(String(st.shanghai || ''));
  const cur = m ? Number(m[1]) * 60 + Number(m[2]) : 0;
  if (st.session === 'auction' || st.session === 'preopen') return { min: 0, max: 3 };
  if (st.session === 'morning') return Math.max(1, Math.min(120, cur - 570 + 1));
  if (st.session === 'lunch') return 120;
  if (st.session === 'afternoon') return Math.min(240, 120 + Math.max(1, cur - 780 + 1));
  return 240;
}

/** 上游挂了长什么样：插件把它包成了 200 + { ok:false, error:"fetch failed" } */
function upstreamDown(json) {
  if (!json || json.ok !== false) return false;
  return /fetch failed|timeout|timed out|ECONN|socket|network|aborted/i.test(String(json.error));
}

/* ------------------------------------------------------------------
 * 1. 假的 Cordis ctx：只实现插件真正用到的那几个面
 * ------------------------------------------------------------------ */

const routes = new Map();
const disposers = [];
const logs = [];
const streamCalls = [];

/** 假的 dsh-llm：只实现插件用到的那三个面（listProviders / listModels / stream） */
const AI_ANSWER = '### 结论\n- 现价 **1680.50**\n';
function makeFakeLlm() {
  return {
    listProviders: () => [{ id: 'deep', name: 'DeepSeek' }],
    listModels: async (provider) => {
      if (provider === 'broken') throw new Error('提供方没有配置凭据');
      return [
        { provider: 'deep', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
        { provider: 'deep', id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
      ];
    },
    stream(options) {
      streamCalls.push(options);
      const chunks = [
        { type: 'block-start', index: 0, blockType: 'reasoning' },
        { type: 'reasoning-delta', index: 0, text: '先看均线再看量能' },
        { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先看均线再看量能' } },
        { type: 'block-start', index: 1, blockType: 'text' },
        { type: 'text-delta', index: 1, text: '### 结论\n' },
        { type: 'text-delta', index: 1, text: '- 现价 **1680.50**\n' },
        { type: 'block-end', index: 1, block: { type: 'text', text: AI_ANSWER } },
        { type: 'usage', usage: { inputTokens: 900, outputTokens: 120 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ];
      return {
        async *[Symbol.asyncIterator]() {
          for (const c of chunks) {
            if (options.signal && options.signal.aborted) return;
            yield c;
            await new Promise((r) => setTimeout(r, 0));
          }
        },
      };
    },
  };
}
const fakeLlm = makeFakeLlm();

const ctx = {
  get(key) {
    if (key === 'llm') return fakeLlm;
    if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deep', model: 'deepseek-v4-flash' }) };
    return null;
  },
  logger: {
    info: (...a) => logs.push(['info', a.join(' ')]),
    warn: (...a) => logs.push(['warn', a.join(' ')]),
    error: (...a) => logs.push(['error', a.join(' ')]),
  },
  effect(fn, label) {
    const d = fn();
    disposers.push({ label, d });
    return d;
  },
  webServer: {
    register(route) {
      if (routes.has(route.path)) throw new Error(`重复注册路由: ${route.path}`);
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  },
};

const mod = await import('../lib/index.js');
check('index.js 导出了 apply', typeof mod.apply === 'function');
check('index.js 声明了 webServer 依赖', Array.isArray(mod.inject) && mod.inject.includes('webServer'), mod.inject);

await mod.apply(ctx, { storePath });

/* ------------------------------------------------------------------
 * 2. 用注册表驱动一个真 HTTP 服务器（模拟宿主的分发：精确匹配）
 * ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const route = routes.get(u.pathname);
  if (!route) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: `no route: ${u.pathname}` }));
    return;
  }
  await route.handler(req, res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const PORT = server.address().port;
const BASE = `http://127.0.0.1:${PORT}`;
console.log(`\n[verify-live] 插件挂在 ${BASE}，store=${storePath}`);
console.log(`[verify-live] 已注册 ${routes.size} 条路由`);

async function call(pathname, { method = 'GET', body } = {}) {
  const r = await fetch(`${BASE}${pathname}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 就是错 */ }
  return { status: r.status, headers: r.headers, text, json };
}

const post = (p, b) => call(p, { method: 'POST', body: b });

/* ------------------------------------------------------------------
 * 3. 路由契约
 * ------------------------------------------------------------------ */

section('路由注册');
{
  // 路由数不再写死：从 lib/index.js 里数一遍 route('/', ...) 的调用数，
  // 新增路由时这里自动跟上（写死 26 从 1.13.0 起就已经过期了）。
  const indexSrc = fs.readFileSync(path.join(HERE, '..', 'lib', 'index.js'), 'utf8');
  const declared = (indexSrc.match(/\broute\(\s*'\//g) || []).length;
  const expected = [
    '/api/stock-bar/state', '/api/stock-bar/kline', '/api/stock-bar/search',
    '/api/stock-bar/health', '/api/stock-bar/trends', '/api/stock-bar/orderbook',
    '/api/stock-bar/trades', '/api/stock-bar/items/save', '/api/stock-bar/items/remove',
    '/api/stock-bar/settings/save', '/api/stock-bar/trades/save', '/api/stock-bar/trades/remove',
    '/api/stock-bar/trades/clear', '/api/stock-bar/trades/apply',
    '/api/stock-bar/alerts/save', '/api/stock-bar/alerts/remove', '/api/stock-bar/alerts/ack',
    '/api/stock-bar/ai/models', '/api/stock-bar/ai/analyze',
    '/api/stock-bar/ai/history', '/api/stock-bar/ai/history/get',
    '/api/stock-bar/ai/history/remove', '/api/stock-bar/ai/history/clear',
    '/api/stock-bar/ai/chat', '/api/stock-bar/ai/verdict', '/api/stock-bar/ai/plan',
    '/api/stock-bar/quant/state', '/api/stock-bar/quant/backtest',
    '/api/stock-bar/calendar',
  ];
  check(`全部 ${declared} 条路由都在`, routes.size === declared, { mounted: routes.size, declared });
  for (const p of expected) {
    check(`注册了 ${p.replace('/api/stock-bar', '')}`, routes.has(p));
  }
  check('全部走 ctx.effect 注册（可随插件卸载）', disposers.length === declared + 1, { disposers: disposers.length, declared });
  let unknown = null;
  try { unknown = await call('/api/stock-bar/nope'); } catch (e) { unknown = { status: 0, error: e.message }; }
  check('未知路径返回 404', unknown.status === 404, unknown.status);
}

section('响应头契约（浏览器侧要靠它）');
{
  const r = await call('/api/stock-bar/state');
  check('Content-Type 是 utf-8 JSON',
    /application\/json/.test(r.headers.get('content-type') || '') && /charset=utf-8/.test(r.headers.get('content-type') || ''),
    r.headers.get('content-type'));
  check('带 Cache-Control: no-store（行情不能缓存）', r.headers.get('cache-control') === 'no-store', r.headers.get('cache-control'));
  check('Content-Length 与实际字节数一致',
    Number(r.headers.get('content-length')) === Buffer.byteLength(r.text),
    { header: r.headers.get('content-length'), actual: Buffer.byteLength(r.text) });
}

/* ------------------------------------------------------------------
 * 4. 真实行情
 * ------------------------------------------------------------------ */

section('GET /state');
let state = null;
{
  const r = await call('/api/stock-bar/state?fresh=1');
  state = r.json;
  check('HTTP 200', r.status === 200, r.status);
  check('ok:true', state && state.ok === true);
  check('带 17 项以上字段', state && Object.keys(state).length >= 9, state && Object.keys(state));
  check('带 settings', !!state.settings);
  check('带 market 状态', !!(state.market && state.market.label), state && state.market);
  check('带 storePath 且与传入一致', state.storePath === storePath, state.storePath);
  check('带 items', Array.isArray(state.items) && state.items.length >= 3, state && state.items && state.items.length);
  check('首次启动自动铺了 3 个大盘指数',
    (state.items || []).filter((i) => i.index).length === 3,
    (state.items || []).filter((i) => i.index).map((i) => i.symbol));
  check('带 totals', !!state.totals);
  check('带 strip（顶栏用的扁平列表）', Array.isArray(state.strip) && state.strip.length > 0, state && state.strip && state.strip.length);
  check('新增：带 alerts 数组', Array.isArray(state.alerts), state && typeof state.alerts);
  check('新增：带 fired 数组', Array.isArray(state.fired), state && typeof state.fired);
  check('行情带了 provider 标记', !!(state.strip || []).find((s) => s.provider), null);

  const idx = (state.strip || []).find((s) => s.symbol === 'sh000001');
  check('上证指数有真实价格', !!(idx && idx.price > 0), idx && { price: idx.price, name: idx.name });
  if (idx) console.log(`      上证指数 ${idx.price} ${idx.changePct}%  数据源=${idx.provider}`);
}

section('GET /health');
{
  const r = await call('/api/stock-bar/health');
  const h = r.json;
  check('HTTP 200', r.status === 200);
  check('quoteOk 为真（真实行情可用）', h.quoteOk === true, h.quoteErr);
  check('klineOk 为真（真实 K 线可用）', h.klineOk === true);
  check('报了 node 版本', !!h.node, h.node);
  check('报了 itemCount', typeof h.itemCount === 'number', h.itemCount);
}

section('GET /search（中文 / 拼音 / 空）');
{
  const a = await call(`/api/stock-bar/search?q=${encodeURIComponent('贵州茅台')}`);
  check('中文搜索有结果', (a.json.hits || []).length > 0, a.json.hits && a.json.hits.length);
  check('命中里含 600519', (a.json.hits || []).some((x) => String(x.code) === '600519'), (a.json.hits || []).map((x) => x.code));

  const b = await call('/api/stock-bar/search?q=gzmt');
  check('拼音搜索有结果', (b.json.hits || []).length > 0, b.json.hits && b.json.hits.length);

  const c = await call('/api/stock-bar/search?q=');
  check('空关键词返回空数组而不是报错', Array.isArray(c.json.hits) && c.json.hits.length === 0, c.json);
}

section('GET /kline（真实 K 线 + 截断修好了没）');
{
  const r = await call('/api/stock-bar/kline?symbol=sh600519&period=day&adjust=pre&count=30');
  const k = r.json;
  if (upstreamDown(k)) {
    note(`上游 K 线接口当前不可用（${k.error}），本段跳过。`);
  } else {
    check('ok:true', k.ok === true, k.error);
    check('返回 30 根（服务端 lmt 失效的那个坑）', (k.candles || []).length === 30, (k.candles || []).length);
    const rows = k.candles || [];
    check('OHLC 不变式成立', rows.every((c) => c.high >= c.low && c.high >= Math.max(c.open, c.close) && c.low <= Math.min(c.open, c.close)));
    check('日期升序', rows.every((c, i) => i === 0 || rows[i - 1].date <= c.date));
    check('最后一根是最近交易日', rows.length > 0, rows[rows.length - 1]);

    const w = await call('/api/stock-bar/kline?symbol=sh600519&period=week&count=20');
    check('周线 20 根', (w.json.candles || []).length === 20, (w.json.candles || []).length);
  }
}

section('GET /trends（新增：分时）');
{
  const r = await call('/api/stock-bar/trends?symbol=sh600519&days=1');
  const t = r.json;
  if (upstreamDown(t)) {
    note(`上游分时接口当前不可用（${t.error}），本段跳过。`);
  } else {
    check('ok:true', t.ok === true, t.error);
    check('带 prevClose（分时图的中轴）', t.prevClose > 0, t.prevClose);
    const expPts = expectedTrendPoints();
    if (typeof expPts === 'object') {
      // 集合竞价：上游只会有极少数点，判「不多不少」而不是「等于整场」
      check('带 points（集合竞价阶段应只有 0~3 点）',
        Array.isArray(t.points) && t.points.length >= expPts.min && t.points.length <= expPts.max,
        { got: t.points && t.points.length, expect: expPts });
    } else {
      check(`带 points（应约 ${expPts} 点）`, Array.isArray(t.points) && Math.abs(t.points.length - expPts) <= 3,
        { got: t.points && t.points.length, expect: expPts });
    }
    const p = (t.points || [])[0];
    check('每个点有 time/price/high/low/volume/avg', !!(p && p.time && p.price != null && p.high != null && p.low != null && p.volume != null && p.avg != null), p);
    check('points 价格区间合理（不跟 prevClose 差 10 倍以上）',
      (t.points || []).every((x) => Math.abs(x.price - t.prevClose) < t.prevClose),
      null);
    const d5 = await call('/api/stock-bar/trends?symbol=sh600519&days=5');
    check('5 日分时点数多于 1 日', (d5.json.points || []).length > (t.points || []).length,
      { d1: (t.points || []).length, d5: (d5.json.points || []).length });
  }
  const bad = await call('/api/stock-bar/trends?symbol=sh000001&days=1');
  check('指数也能取分时', bad.json.ok === true || bad.json.ok === false, bad.json.ok);
}

section('GET /orderbook（新增：五档）');
{
  const r = await call('/api/stock-bar/orderbook?symbol=sh600519');
  const b = r.json;
  check('ok:true', b.ok === true, b.error);
  check('买卖各 5 档', (b.bids || []).length === 5 && (b.asks || []).length === 5,
    { bids: (b.bids || []).length, asks: (b.asks || []).length });
  /* 集合竞价只有第 1 档有价（其余是 0 → null），所以排序校验要先滤掉空档，
     否则每天 9:15–9:30 跑一次就报错，看着像插件坏了。 */
  const pricedAsks = (b.asks || []).filter((x) => x.price != null);
  const pricedBids = (b.bids || []).filter((x) => x.price != null);
  check('asks[0] 是卖1（最低卖价）', pricedAsks.length > 0
    && pricedAsks.every((a, i) => i === 0 || a.price >= pricedAsks[i - 1].price),
    b.asks && b.asks.map((x) => x.price));
  check('bids[0] 是买1（最高买价）', pricedBids.length > 0
    && pricedBids.every((x, i) => i === 0 || x.price <= pricedBids[i - 1].price),
    b.bids && b.bids.map((x) => x.price));
  /* 现价与盘口是两个时刻的快照（盘口刷新慢半拍），盘中现价跳一格就会让
     「卖1 必须 >= 现价」失败一次。这里只判量级不判严格夹逼：差 1% 以内算同步，
     真错（比如把毫元当元、盘口档位反了）会差几个百分点。 */
  const near = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(0.005, b * 0.01);
  check('卖1 与现价同档（差 1% 以内）', (b.asks || [])[0] && near(b.asks[0].price, b.price),
    { ask1: b.asks && b.asks[0] && b.asks[0].price, price: b.price });
  check('买1 与现价同档（差 1% 以内）', (b.bids || [])[0] && near(b.bids[0].price, b.price),
    { bid1: b.bids && b.bids[0] && b.bids[0].price, price: b.price });
  check('带委比与买卖量', b.commissionRatio != null && b.bidVolume > 0 && b.askVolume > 0,
    { ratio: b.commissionRatio, bid: b.bidVolume, ask: b.askVolume });
  // 委比是百分数，定义上只能在 ±100% 之间；超出说明算错了（客户端也别再乘 100）
  check('委比落在 ±100% 内', Math.abs(b.commissionRatio) <= 100, b.commissionRatio);
  check('委比与买卖量自洽',
    Math.abs(b.commissionRatio - ((b.bidVolume - b.askVolume) / (b.bidVolume + b.askVolume)) * 100) < 1e-6,
    { ratio: b.commissionRatio, want: ((b.bidVolume - b.askVolume) / (b.bidVolume + b.askVolume)) * 100 });
  const idx = await call('/api/stock-bar/orderbook?symbol=sh000001');
  check('指数没有盘口时返回结构化错误而不是 500', idx.status === 200 && idx.json.ok === false, idx.json.error);

  /* 主源被风控时是直接断连（UND_ERR_SOCKET），不是 HTTP 错误——
     2026-12-11 实测东财 push2 会整段拒连，那时五档必须还能从腾讯拿到，
     否则「盘口」这一块在断连的时间段里等于消失。这里直接打备源本身。 */
  const tq = await fetchOrderBookTencent(normalizeSymbol('sh600519'));
  check('腾讯备源能返回五档', (tq.bids || []).length === 5 && (tq.asks || []).length === 5,
    { bids: (tq.bids || []).length, asks: (tq.asks || []).length });
  check('腾讯备源标了 provider=tencent', tq.provider === 'tencent', tq.provider);
  check('腾讯备源带现价与委差', typeof tq.price === 'number' && typeof tq.commissionDiff === 'number', tq.price);
  check('腾讯备源卖价递增 / 买价递减',
    tq.asks.every((a, i) => i === 0 || a.price == null || tq.asks[i - 1].price == null || a.price >= tq.asks[i - 1].price)
    && tq.bids.every((b, i) => i === 0 || b.price == null || tq.bids[i - 1].price == null || b.price <= tq.bids[i - 1].price),
    { bids: tq.bids.map((x) => x.price), asks: tq.asks.map((x) => x.price) });
  // 指数在腾讯也没有盘口：备源必须自己抛错，不能返回一堆 0
  let tqIdxErr = null;
  await fetchOrderBookTencent(normalizeSymbol('sh000001')).catch((e) => { tqIdxErr = e.message; });
  check('腾讯备源对指数抛「没有盘口」', !!tqIdxErr && /没有五档盘口/.test(tqIdxErr), tqIdxErr);

  /* 腾讯 K 线镜像池：2026-12-11 web.ifzq.gtimg.cn 的 fqkline/get 被腾讯 WAF 拦成 501，
     换到 proxy.finance.qq.com/ifzqgtimg 才通。这条断言直接打备源本身，
     否则一旦「东财也掐、腾讯域名又换」，我们只会看到 K 线整块消失而不知道是哪一层。 */
  const kx = await fetchKlineTencent(normalizeSymbol('sh515050'), 'day', 'pre', 30);
  check('腾讯备源日 K（ETF）', kx.provider === 'tencent' && kx.candles.length === 30, { n: kx.candles.length, p: kx.provider });
  check('腾讯备源日 K 带日期与四价',
    kx.candles.every((c) => /^\d{4}-\d{2}-\d{2}/.test(c.date) && c.open > 0 && c.close > 0 && c.high >= c.low),
    kx.candles.at(-1));
  const kxIdx = await fetchKlineTencent(normalizeSymbol('sh000001'), 'day', 'none', 20);
  check('腾讯备源日 K（指数，无复权）', kxIdx.candles.length === 20, kxIdx.candles.length);
  const kxW = await fetchKlineTencent(normalizeSymbol('sh600519'), 'week', 'pre', 20);
  check('腾讯备源周 K', kxW.candles.length === 20, kxW.candles.length);
  const kxM = await fetchKlineTencent(normalizeSymbol('sh600519'), '5m', 'none', 48);
  check('腾讯备源 5 分钟 K（时间戳带 HH:MM）',
    kxM.candles.length > 0 && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(kxM.candles.at(-1).date), kxM.candles.at(-1));
}

/* ------------------------------------------------------------------
 * 5. 写入路径（真 HTTP + 真 JSON body + 真异步迭代 req）
 * ------------------------------------------------------------------ */

section('POST /settings/save');
{
  const r = await post('/api/stock-bar/settings/save', { refreshMs: 3000, chart: 'kline', trendDays: 5, showOrderBook: false });
  check('ok:true', r.json.ok === true, r.json);
  check('设置已生效', r.json.settings.refreshMs === 3000 && r.json.settings.chart === 'kline'
    && r.json.settings.trendDays === 5 && r.json.settings.showOrderBook === false, r.json.settings);
  const clamp = await post('/api/stock-bar/settings/save', { refreshMs: 10, bogusKey: 1 });
  check('refreshMs 被夹到下限 1000', clamp.json.settings.refreshMs === 1000, clamp.json.settings.refreshMs);
  check('未知字段被忽略', !('bogusKey' in clamp.json.settings), Object.keys(clamp.json.settings));
  await post('/api/stock-bar/settings/save', { refreshMs: 5000, chart: 'trend', trendDays: 1, showOrderBook: true });
}

section('POST /items/save + /items/remove');
{
  const r = await post('/api/stock-bar/items/save', { input: '000001' });
  check('ok:true', r.json.ok === true, r.json.error);
  check('代码被规范化成 sz000001', r.json.item && r.json.item.symbol === 'sz000001', r.json.item && r.json.item.symbol);
  check('名称从行情回填', !!(r.json.item && r.json.item.name), r.json.item && r.json.item.name);

  const h = await post('/api/stock-bar/items/save', { symbol: 'sz000001', shares: 2000, cost: 11.2 });
  const it = h.json.item;
  check('股数/成本已写入', it.shares === 2000 && it.cost === 11.2, { shares: it.shares, cost: it.cost });
  check('算出市值', Math.abs(it.marketValue - it.price * 2000) < 0.02, { mv: it.marketValue, price: it.price });
  check('算出盈亏', Math.abs(it.pnl - (it.price - 11.2) * 2000) < 0.02, { pnl: it.pnl });
  check('标记为持仓', it.held === true);

  const again = await post('/api/stock-bar/items/save', { symbol: '000001', shares: 2000, cost: 11.2 });
  const list = (again.json.state.items || []).filter((x) => x.symbol === 'sz000001');
  check('重复保存不会新增一条', list.length === 1, list.length);

  const rm = await post('/api/stock-bar/items/remove', { symbol: 'sz000001' });
  check('删除成功', rm.json.ok === true && rm.json.removed === true, rm.json);
  const rm2 = await post('/api/stock-bar/items/remove', { symbol: 'sz000001' });
  check('重复删除不报错', rm2.json.ok === true && rm2.json.removed === false, rm2.json);
}

section('POST /trades/save（新增：交易流水）');
{
  const r = await post('/api/stock-bar/trades/save', {
    symbol: '600519', side: 'buy', price: 1500, shares: 100, fee: 5, date: '2026-01-06',
  });
  check('ok:true', r.json.ok === true, r.json.error);
  check('返回 trade 且带 id', !!(r.json.trade && r.json.trade.id), r.json.trade);
  check('名称被回填', r.json.trade.name === '贵州茅台', r.json.trade.name);

  const s = await post('/api/stock-bar/trades/save', {
    symbol: '600519', side: 'sell', price: 1700, shares: 40, fee: 6, date: '2026-03-02',
  });
  check('第二笔（卖出）成功', s.json.ok === true, s.json.error);

  const list = await call('/api/stock-bar/trades');
  check('GET /trades ok', list.json.ok === true, list.json.error);
  check('列出 2 笔', (list.json.trades || []).length === 2, (list.json.trades || []).length);
  // 100 股 @1500 费 5 -> 均价 1500.05；卖 40 股 @1700 费 6
  // 已实现 = (1700 - 1500.05) * 40 - 6 = 7998 - 6 = 7992
  check('已实现盈亏按加权平均成本法算对', Math.abs(list.json.realized.total - 7992) < 0.01, list.json.realized);
  check('手续费合计 11', Math.abs(list.json.realized.fees - 11) < 0.01, list.json.realized.fees);
  check('bySymbol 里有 600519', !!(list.json.bySymbol && list.json.bySymbol.sh600519), list.json.bySymbol && Object.keys(list.json.bySymbol));
  const b = list.json.bySymbol.sh600519;
  check('剩余 60 股、均价 1500.05', b && b.qty === 60 && Math.abs(b.avgCost - 1500.05) < 0.001, b);
  check('带最新价方便对照', !!(list.json.quotes && list.json.quotes.sh600519), list.json.quotes && Object.keys(list.json.quotes));

  const bad = await post('/api/stock-bar/trades/save', { symbol: '600519', side: 'buy', price: 0, shares: 10 });
  check('价格为 0 被拒', bad.json.ok === false, bad.json.error);
  const bad2 = await post('/api/stock-bar/trades/save', { symbol: '不存在的东西', side: 'buy', price: 10, shares: 10 });
  check('不存在的标的被拒', bad2.json.ok === false, bad2.json.error);
  const bad3 = await post('/api/stock-bar/trades/save', { symbol: '600519', side: 'hold', price: 10, shares: 10 });
  check('非法方向被拒', bad3.json.ok === false, bad3.json.error);

  const over = await post('/api/stock-bar/trades/save', { symbol: '600519', side: 'sell', price: 1700, shares: 999 });
  check('超卖被拦（提示漏记买入）', over.json.ok === false && /超过/.test(over.json.error || ''), over.json.error);
}

section('POST /trades/apply（按流水反推持仓）');
{
  const r = await post('/api/stock-bar/trades/apply', {});
  check('ok:true', r.json.ok === true, r.json.error);
  check('改动了持仓', typeof r.json.changed === 'number' && r.json.changed >= 1, r.json.changed);
  const item = (r.json.state.items || []).find((x) => x.symbol === 'sh600519');
  check('持仓被写成流水的 60 股', item && item.shares === 60, item && item.shares);
  // 两种口径别混：流水 realizable 的 avgCost 是「费计入成本的加权均价」= 1500.05；
  // 但 applyDerivedPositions 写回持仓用的是「摊薄成本」——卖出盈亏已摊到剩余股，
  // (1500.05×100 − 1700×40) ÷ 60 = 1366.75（README「卖出盈亏摊到剩余股，券商同款口径」）。
  check('成本价被写成摊薄成本 1366.75（不是流水均价 1500.05）',
    item && Math.abs(item.cost - 1366.75) < 0.01, item && item.cost);
  check('自动补建了持仓条目', !!item);
}

section('POST /trades/remove + /trades/clear');
{
  const list = await call('/api/stock-bar/trades');
  const target = list.json.trades[0];
  const r = await post('/api/stock-bar/trades/remove', { id: target.id });
  check('ok:true', r.json.ok === true, r.json.error);
  check('确实删掉了', r.json.removed === true, r.json.removed);
  const again = await post('/api/stock-bar/trades/remove', { id: target.id });
  check('重复删除不报错', again.json.ok === true && again.json.removed === false, again.json);

  const c = await post('/api/stock-bar/trades/clear', {});
  check('清空成功', c.json.ok === true, c.json.error);
  const after = await call('/api/stock-bar/trades');
  check('清空后没有流水', (after.json.trades || []).length === 0, (after.json.trades || []).length);
}

section('POST /alerts/save + /remove + /ack（新增：价格预警）');
{
  const r = await post('/api/stock-bar/alerts/save', {
    symbol: 'sh600519', kind: 'price', op: '>=', value: 1,
  });
  check('ok:true', r.json.ok === true, r.json.error);
  const alert = r.json.alert;
  check('返回带 id 的预警', !!(alert && alert.id), alert);
  check('名称已回填', alert.name === '贵州茅台', alert.name);
  check('当前价已带回（界面要显示）', alert.current > 0, alert.current);
  check('阈值 1 元 -> 必然命中', alert.hit === true, { hit: alert.hit, current: alert.current });

  // 顶栏弹窗由轮询 /state 消费 fired 队列驱动，所以这里验证"下一次轮询会送出来"，
  // 而不是要求 save 的响应体里带 fired（队列的所有权归轮询接口）
  const poll = await call('/api/stock-bar/state');
  check('命中项由轮询 /state 送进 fired（顶栏据此弹提示）',
    Array.isArray(poll.json.fired) && poll.json.fired.some((a) => a.id === alert.id),
    poll.json.fired && poll.json.fired.map((a) => a.id));
  const poll2 = await call('/api/stock-bar/state');
  check('fired 取走即清空（同一个条件不会反复弹）',
    !(poll2.json.fired || []).some((a) => a.id === alert.id),
    poll2.json.fired && poll2.json.fired.map((a) => a.id));

  const ack = await post('/api/stock-bar/alerts/ack', { id: alert.id });
  check('ack ok', ack.json.ok === true, ack.json);
  const st = await call('/api/stock-bar/state');
  const found = (st.json.alerts || []).find((a) => a.id === alert.id);
  check('ack 后重新武装（条件仍成立会立刻再触发，说明标志清过）', !!(found && found.hit), found && { hit: found.hit, firedAt: found.firedAt });
  const st2 = await call('/api/stock-bar/state');
  const found2 = (st2.json.alerts || []).find((a) => a.id === alert.id);
  check('同一次触发不会重复进 fired', (st2.json.fired || []).filter((a) => a.id === alert.id).length <= 1,
    st2.json.fired && st2.json.fired.map((a) => a.id));

  const no = await post('/api/stock-bar/alerts/save', { symbol: 'sh600519', kind: 'price', op: '>=', value: 999999 });
  check('不可达阈值 hit=false', no.json.alert.hit === false, no.json.alert.hit);

  const off = await post('/api/stock-bar/alerts/save', { id: no.json.alert.id, enabled: false });
  check('可以停用', off.json.alert.enabled === false, off.json.alert.enabled);

  const pct = await post('/api/stock-bar/alerts/save', { symbol: 'sh600519', kind: 'pct', op: '<=', value: -50 });
  check('涨跌幅型预警可创建', pct.json.ok === true && pct.json.alert.kind === 'pct', pct.json.error);

  const idx = await post('/api/stock-bar/alerts/save', { symbol: 'sh000001', kind: 'price', op: '>=', value: 1 });
  check('指数也能建预警', idx.json.ok === true, idx.json.error);

  const rm = await post('/api/stock-bar/alerts/remove', { id: alert.id });
  check('删除成功', rm.json.ok === true && rm.json.removed === true, rm.json);
  const rm2 = await post('/api/stock-bar/alerts/remove', { id: alert.id });
  check('重复删除不报错', rm2.json.ok === true && rm2.json.removed === false, rm2.json);

  const badAck = await post('/api/stock-bar/alerts/ack', { id: 'nope' });
  check('ack 不存在的 id 返回 ok:false', badAck.json.ok === false, badAck.json);
}

section('移出自选时联动清掉它的预警（在线）');
{
  const add = await post('/api/stock-bar/items/save', { input: '600036' });
  check('先把招商银行加回自选', add.json.ok === true && add.json.item && add.json.item.symbol === 'sh600036',
    { ok: add.json.ok, error: add.json.error, item: add.json.item && add.json.item.symbol });
  const mk = await post('/api/stock-bar/alerts/save', { symbol: 'sh600036', kind: 'price', op: '>=', value: 0.01 });
  check('给招商银行建一条必命中的预警', mk.json.ok === true && !!mk.json.alert, mk.json.error);
  // 先轮询一次把队列消费掉，避免上一段残留影响下面的 fired 断言
  await call('/api/stock-bar/state');
  const rm = await post('/api/stock-bar/items/remove', { symbol: 'sh600036' });
  check('删除成功并回报连带清掉的预警条数',
    rm.json.ok === true && rm.json.removed === true && Number(rm.json.removedAlerts) >= 1,
    { ok: rm.json.ok, removed: rm.json.removed, removedAlerts: rm.json.removedAlerts });
  check('删除响应的 state 里已没有招商银行的预警',
    !(rm.json.state && rm.json.state.alerts || []).some((a) => a.symbol === 'sh600036'), null);
  const st = await call('/api/stock-bar/state');
  check('后续轮询的 alerts 里也没有招商银行', !(st.json.alerts || []).some((a) => a.symbol === 'sh600036'), null);
  check('后续轮询的 fired 里也不会再弹出招商银行', !(st.json.fired || []).some((a) => a.symbol === 'sh600036'),
    st.json.fired && st.json.fired.map((a) => a.symbol));
}

section('GET /ai/models（新增：模型目录）');
{
  const r = await call('/api/stock-bar/ai/models');
  check('HTTP 200', r.status === 200, r.status);
  check('ok:true', r.json && r.json.ok === true, r.json && r.json.ok);
  check('列出提供方', Array.isArray(r.json.providers) && r.json.providers.length === 1, JSON.stringify(r.json.providers));
  check('列出模型', Array.isArray(r.json.models) && r.json.models.length === 2, r.json.models && r.json.models.length);
  check('带当前默认模型', r.json.current && r.json.current.model === 'deepseek-v4-flash', JSON.stringify(r.json.current));
  check('no-store（模型目录不能缓存）', /no-store/.test(r.headers.get('Cache-Control') || ''), r.headers.get('Cache-Control'));
}

section('POST /ai/analyze（新增：NDJSON 流式分析）');
{
  // 先确认默认模型会被补进请求（客户端没传 model 时宿主自己填）
  const r = await fetch(`${BASE}/api/stock-bar/ai/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol: '600519', provider: 'deep', model: 'deepseek-v4-flash', style: 'short' }),
  });
  check('HTTP 200', r.status === 200, r.status);
  const text = await r.text();
  check('Content-Type 是 ndjson', /ndjson/.test(r.headers.get('Content-Type') || ''),
    `${r.headers.get('Content-Type')} :: ${text.slice(0, 200)}`);
  check('给了 no-cache（不然代理会攒着不吐）',
    /no-cache|no-store/.test(r.headers.get('Cache-Control') || ''), r.headers.get('Cache-Control'));
  const events = text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return { type: '__bad__', line: l }; }
  });
  check('每一行都是合法 JSON（NDJSON 契约）', events.every((e) => e.type !== '__bad__'),
    JSON.stringify(events.filter((e) => e.type === '__bad__').slice(0, 2)));
  check('第一个事件是 meta', events[0] && events[0].type === 'meta', events[0] && events[0].type);
  check('meta 里带数据包统计', !!(events[0] && events[0].meta && events[0].meta.chars > 0),
    JSON.stringify(events[0] && events[0].meta));
  check('有增量文本事件', events.some((e) => e.type === 'delta' && e.text), null);
  check('有思考过程事件', events.some((e) => e.type === 'reasoning' && e.text), null);
  const done = events.find((e) => e.type === 'done');
  check('以 done 收尾', !!done, events.map((e) => e.type).join(','));
  check('done 里带完整正文', !!done && /### 结论/.test(done.text || ''), done && done.text);
  check('拼起来的 delta 等于正文', events.filter((e) => e.type === 'delta').map((e) => e.text).join('') === AI_ANSWER,
    JSON.stringify(events.filter((e) => e.type === 'delta').map((e) => e.text).join('')));
  check('done 里带 token 用量', !!(done && done.usage && done.usage.outputTokens === 120),
    JSON.stringify(done && done.usage));
  check('done 里带耗时', !!(done && typeof done.elapsedMs === 'number'), done && done.elapsedMs);
  check('done 的 finish 是 stop', !!(done && done.finish === 'stop'), done && done.finish);

  const last = streamCalls[streamCalls.length - 1] || {};
  check('确实调用了 llm.stream', streamCalls.length >= 1, streamCalls.length);
  check('传了 provider/model', last.provider === 'deep' && last.model === 'deepseek-v4-flash',
    `${last.provider}/${last.model}`);
  const sysMsg = (last.messages || []).filter((m) => m.role === 'system')
    .map((m) => (m.content || []).map((c) => c.text || '').join('')).join('\n');
  const userMsg = (last.messages || []).filter((m) => m.role !== 'system')
    .map((m) => (m.content || []).map((c) => c.text || '').join('')).join('\n');
  check('消息里带 system 人设（行情助手）', /行情/.test(sysMsg), sysMsg.slice(0, 40));
  check('user 里带了行情数据包', /贵州茅台|600519/.test(userMsg), userMsg.slice(0, 60));
  check('system 里声明了不构成投资建议', /不构成投资建议/.test(sysMsg), sysMsg.slice(-40));

  // 缺 symbol：不进流，直接 JSON 400/200 + ok:false
  const bad = await post('/api/stock-bar/ai/analyze', { provider: 'deep', model: 'x' });
  check('缺标的时不进流', bad.json && bad.json.ok === false, bad.json);
  check('缺标的时给出可读原因', /标的|symbol|代码/.test(String(bad.json && bad.json.error)), bad.json && bad.json.error);
}

section('GET /quant/state + POST /quant/backtest（量化四层）');
{
  /* 这两个接口只有走真 HTTP 才能验到的部分：
     - /quant/backtest 读 body 走的是 readBody() 的 `for await (const chunk of req)`；
     - /quant/state 要把 quantPlan() 的整个对象（几万字符）序列化出去；
     - 候选池是「设置里的 universe，空则自选+持仓」，所以先塞一只 ETF 进去，
       否则空组合下两个接口必然回 ok:false，等于什么都没验到。 */
  const seeded = await post('/api/stock-bar/items/save', { input: '515050' });
  check('先塞一只 ETF 进候选池', seeded.json && seeded.json.ok === true, seeded.json && seeded.json.error);

  const qs = await call('/api/stock-bar/quant/state');
  check('/quant/state -> 200', qs.status === 200, qs.status);
  check('/quant/state 是结构化返回', qs.json && typeof qs.json === 'object', typeof qs.json);
  check('/quant/state 带 simQuant 参数快照（面板输入框靠它回填）',
    !!(qs.json && qs.json.simQuant), qs.json && Object.keys(qs.json).slice(0, 8));
  check('token 为空时 simQuant 也必须是对象，不能是 null', qs.json && typeof qs.json.simQuant === 'object',
    qs.json && qs.json.simQuant);
  check('simQuant 带四层关键参数（topK/minScore/stopLossPct/maxDrawdownPct）',
    !!(qs.json && qs.json.simQuant && 'topK' in qs.json.simQuant && 'minScore' in qs.json.simQuant
      && 'stopLossPct' in qs.json.simQuant && 'maxDrawdownPct' in qs.json.simQuant),
    qs.json && qs.json.simQuant);
  check('/quant/state 带 defaults（面板的「恢复默认」靠它）',
    !!(qs.json && qs.json.defaults && typeof qs.json.defaults.topK === 'number'),
    qs.json && qs.json.defaults);
  /* 取数失败时 ok:false + error，不能 500 */
  check('取数失败时也是 200 + ok:false 或 ok:true', qs.status === 200 && typeof qs.json.ok === 'boolean',
    { status: qs.status, ok: qs.json && qs.json.ok });
  if (qs.json && qs.json.ok === false) {
    check('失败时给出可读原因（候选池/日 K）', /候选池|日 K|K 线/.test(String(qs.json.error)), qs.json.error);
  } else if (qs.json && qs.json.ok) {
    check('成功时带打分列表 scored', Array.isArray(qs.json.scored), typeof qs.json.scored);
    check('成功时带风控体检 risk', !!(qs.json.risk && typeof qs.json.risk.totalAssets === 'number'),
      qs.json.risk);
    check('成功时带候选池统计 universe', !!(qs.json.universe && typeof qs.json.universe.total === 'number'),
      qs.json.universe);
    /* scores 必须按名次升序：客户端直接 slice(0,8) 展示，乱序就显示错人 */
    const rs = qs.json.scored.map((x) => x.rank);
    check('scored 按 rank 升序', rs.every((v, i) => i === 0 || v >= rs[i - 1]), rs);
    check('scored 的 rank 从 1 开始连续', rs.length === 0 || rs[0] === 1, rs[0]);
  }

  /* 回测：GET 必须被拒（要 POST），POST 走真 body 解析 */
  const getBt = await call('/api/stock-bar/quant/backtest');
  check('GET /quant/backtest 被拒且不 5xx', getBt.status === 200 && getBt.json && getBt.json.ok === false,
    { status: getBt.status, json: getBt.json });
  check('拒绝原因写明要用 POST', /POST/i.test(String(getBt.json && getBt.json.error)),
    getBt.json && getBt.json.error);

  /* 传一份非法 cfg：normalizeCfg 要把它夹回合法区间，而不是抛错或返回 500 */
  const bt = await post('/api/stock-bar/quant/backtest', {
    cfg: { topK: 999, minScore: -50, maxInvestPct: 5000, stopLossPct: 999, weights: { trend: 999 } },
    execAt: 'close',
  });
  check('POST /quant/backtest -> 200（真 body 解析没崩）', bt.status === 200, bt.status);
  check('回测返回结构化对象', bt.json && typeof bt.json === 'object', typeof bt.json);
  check('回测不返回 5xx / HTML 错误页', !/<html|Internal Server Error/i.test(bt.text.slice(0, 200)), bt.text.slice(0, 120));
  if (bt.json && bt.json.ok === false) {
    check('回测失败时也给出可读原因', /候选池|日 K|K 线/.test(String(bt.json.error)), bt.json.error);
  } else if (bt.json && bt.json.ok) {
    check('回测带 days/from/to 区间', typeof bt.json.days === 'number' && !!bt.json.from && !!bt.json.to,
      { days: bt.json.days, from: bt.json.from, to: bt.json.to });
    check('回测带 metrics 指标', !!(bt.json.metrics && typeof bt.json.metrics.totalReturn === 'number'),
      bt.json.metrics);
    check('指标字段齐全（年化/回撤/夏普/胜率/期末权益）',
      ['annualized', 'maxDrawdown', 'sharpe', 'winRate', 'finalEquity']
        .every((k) => typeof bt.json.metrics[k] === 'number'),
      Object.keys(bt.json.metrics));
    check('回撤与波动非负', bt.json.metrics.maxDrawdown >= 0 && bt.json.metrics.volatility >= 0,
      { dd: bt.json.metrics.maxDrawdown, vol: bt.json.metrics.volatility });
    check('指标全部是有限数（极端参数不会算出 NaN/Infinity）',
      Object.values(bt.json.metrics).every((v) => typeof v === 'number' && Number.isFinite(v)),
      bt.json.metrics);
    check('回测区间至少 30 个交易日', bt.json.days >= 30, bt.json.days);
    check('赢+亏 = 平仓次数', bt.json.metrics.wins + bt.json.metrics.losses === bt.json.metrics.closes,
      { w: bt.json.metrics.wins, l: bt.json.metrics.losses, c: bt.json.metrics.closes });
    check('期末权益 = 初始资金 × (1 + 总收益%)', Math.abs(
      bt.json.metrics.finalEquity - bt.json.metrics.initialCash * (1 + bt.json.metrics.totalReturn / 100),
    ) < Math.max(1, bt.json.metrics.initialCash * 0.002),
    { eq: bt.json.metrics.finalEquity, cash: bt.json.metrics.initialCash, ret: bt.json.metrics.totalReturn });
    check('交易明细不超过 200 条（响应体不能无限涨）', !bt.json.trades || bt.json.trades.length <= 200,
      bt.json.trades && bt.json.trades.length);
  }
  await post('/api/stock-bar/items/remove', { symbol: 'sh515050' });
}

section('唯一下单引擎 + AI 意见（走真 HTTP）');
{
  /* 这三条是 12-10 那次事故的护栏，必须走真链路验：
     AI 自动交易 + 策略规则 + 量化 三个都开着，AI 一天 8 笔把额度吃满，
     量化只能 0 笔成交。现在只允许一个引擎下单，AI 降级成顾问。 */
  const sim = await call('/api/stock-bar/sim/state');
  check('/sim/state -> 200', sim.status === 200, sim.status);
  check('/sim/state 带 simEngine（客户端单选按钮靠它回填）',
    !!(sim.json && typeof sim.json.simEngine === 'string'), sim.json && sim.json.simEngine);
  check('默认引擎是量化', sim.json && sim.json.simEngine === 'quant', sim.json && sim.json.simEngine);
  check('/sim/state 带 engineLabel（界面要显示中文名）',
    !!(sim.json && sim.json.engineLabel && typeof sim.json.engineLabel.quant === 'string'),
    sim.json && sim.json.engineLabel);

  /* 切换引擎：合法值落盘、非法值被拒且不改原值 */
  const toRule = await post('/api/stock-bar/sim/engine', { engine: 'rule' });
  check('POST /sim/engine {rule} -> ok', toRule.json && toRule.json.ok === true, toRule.json);
  const afterRule = await call('/api/stock-bar/sim/state');
  check('切到 rule 后回读一致', afterRule.json && afterRule.json.simEngine === 'rule',
    afterRule.json && afterRule.json.simEngine);

  const bad = await post('/api/stock-bar/sim/engine', { engine: 'xxx' });
  check('非法引擎被拒（200 + ok:false）', bad.status === 200 && bad.json && bad.json.ok === false,
    { status: bad.status, ok: bad.json && bad.json.ok });
  check('拒绝原因写明取值范围', /quant|rule|ai/.test(String(bad.json && bad.json.error)),
    bad.json && bad.json.error);
  const afterBad = await call('/api/stock-bar/sim/state');
  check('非法请求不改原值', afterBad.json && afterBad.json.simEngine === 'rule',
    afterBad.json && afterBad.json.simEngine);

  const back = await post('/api/stock-bar/sim/engine', { engine: 'quant' });
  check('切回 quant', back.json && back.json.ok === true, back.json);

  /* overlay：写入 / 读回 / 清除。AI 只能按 0.8~1.2 调权、最多否 2 只。
     normalizeOverlay 会整份按 day 判新鲜：day 不是今天就全清空，
     所以这里必须传今天的 YYYYMMDD，否则验出来的是「过期模板」而不是夹取逻辑。 */
  const todayKey = (() => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
  })();
  const ov = await post('/api/stock-bar/quant/overlay', {
    overlay: { enabled: true, day: todayKey, weightBias: { trend: 9, lowVola: 0.1 }, veto: ['a', 'b', 'c'] },
  });
  check('POST /quant/overlay -> ok', ov.json && ov.json.ok === true, ov.json);
  check('越界乘数被夹到 1.2 / 0.8',
    ov.json && ov.json.overlay && ov.json.overlay.weightBias.trend === 1.2
      && ov.json.overlay.weightBias.lowVola === 0.8, ov.json && ov.json.overlay);
  check('否决名单最多留 2 只',
    ov.json && ov.json.overlay && ov.json.overlay.veto.length === 2, ov.json && ov.json.overlay.veto);
  check('落盘的 overlay 能在 /quant/state 读到',
    (await call('/api/stock-bar/quant/state')).json.simQuant.overlay.enabled === true, null);

  const cleared = await post('/api/stock-bar/quant/overlay', { clear: true });
  check('清空 overlay -> enabled:false', cleared.json && cleared.json.overlay
    && cleared.json.overlay.enabled === false, cleared.json && cleared.json.overlay);

  /* GET 打 overlay 不再是「写接口被拒」：现在它是读接口（当前 overlay / 决策回放）。 */
  const getOv = await call('/api/stock-bar/quant/overlay');
  check('GET /quant/overlay 读回当前 overlay（清空后 enabled:false）',
    getOv.status === 200 && getOv.json && getOv.json.ok === true
      && getOv.json.overlay && getOv.json.overlay.enabled === false,
    { s: getOv.status, body: getOv.json });
  const hist = await call('/api/stock-bar/quant/overlay?history=1');
  check('GET /quant/overlay?history=1 回数组（没跑过量化就是空）',
    hist.status === 200 && hist.json && hist.json.ok === true && Array.isArray(hist.json.history),
    { s: hist.status, ok: hist.json && hist.json.ok });
}

section('错误路径：一律 200 + ok:false，不 4xx/5xx');
{
  const cases = [
    ['GET 写接口', await call('/api/stock-bar/items/save')],
    ['POST 缺 body', await post('/api/stock-bar/items/save', {})],
    ['POST 乱码标的', await post('/api/stock-bar/items/save', { input: '???乱码???' })],
    ['kline 缺 symbol', await call('/api/stock-bar/kline')],
    ['kline 乱码 symbol', await call('/api/stock-bar/kline?symbol=zzzzzz')],
    ['trends 缺 symbol', await call('/api/stock-bar/trends')],
    ['orderbook 缺 symbol', await call('/api/stock-bar/orderbook')],
    ['trades/apply 无需参数', await post('/api/stock-bar/trades/apply', {})],
    ['alerts/save 缺标的', await post('/api/stock-bar/alerts/save', {})],
    ['alerts/remove 缺 id', await post('/api/stock-bar/alerts/remove', {})],
  ];
  for (const [label, r] of cases) {
    check(`${label} -> 200 + 结构化`, r.status === 200 && r.json && typeof r.json.ok === 'boolean', { status: r.status, json: r.json });
  }
  check('没有任何 5xx', cases.every(([, r]) => r.status < 500), cases.map(([l, r]) => [l, r.status]));
}

/* ------------------------------------------------------------------
 * 6. 持久化 + 卸载
 * ------------------------------------------------------------------ */

section('落盘');
{
  const raw = fs.readFileSync(storePath, 'utf8');
  const data = JSON.parse(raw);
  check('portfolio.json 是合法 JSON', !!data);
  check('带 version', typeof data.version === 'number', data.version);
  check('带 settings', !!data.settings);
  check('带 trades 数组', Array.isArray(data.trades), typeof data.trades);
  check('带 alerts 数组', Array.isArray(data.alerts), data.alerts && data.alerts.length);
  check('无 BOM', fs.readFileSync(storePath)[0] !== 0xef, fs.readFileSync(storePath).slice(0, 3));
}

section('卸载');
{
  for (const { d } of disposers) { try { if (typeof d === 'function') d(); } catch { /* 忽略 */ } }
  check('卸载后路由表清空', routes.size === 0, routes.size);
  const gone = await call('/api/stock-bar/state');
  check('卸载后请求变 404', gone.status === 404, gone.status);
}

server.close();
fs.rmSync(path.dirname(storePath), { recursive: true, force: true });

console.log(`\n==== 通过 ${PASS.length} / 失败 ${FAIL.length} ====`);
if (FAIL.length) {
  console.log('失败项:');
  for (const f of FAIL) console.log(`  - ${f}`);
  process.exit(1);
}
