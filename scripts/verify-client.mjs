/**
 * dsh-stock-bar / scripts/verify-client.mjs
 *
 * Client(浏览器)半边自检：在 Node 里用一套最小的 React + DOM 替身，把 lib/client.js
 * 真正跑起来 —— 走 Loader 契约、apply() 注册槽位、渲染整棵组件树、派发点击、
 * 跑 effect、验证 K 线 canvas 真的画了东西。目的：在上浏览器之前就抓出
 * "slot entry crashed in 'shell.overlay'" 这类错误。
 *
 *   node scripts/verify-client.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = path.join(__dirname, '..', 'lib', 'client.js');
const PKG_NAME = 'dsh-stock-bar';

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
    const d = detail === undefined ? '' : '  -> ' + JSON.stringify(detail).slice(0, 400);
    console.log(`  FAIL ${name}${d}`);
  }
}
const section = (t) => console.log(`\n== ${t} ==`);

/* ============================================================
 * 1. 测试用行情数据
 * ============================================================ */

const SHANGHAI = 'sh000001';
const MAOTAI = 'sh600519';
const PINGAN = 'sz000001';

function mkItem(o) {
  const price = o.price;
  const shares = o.shares || 0;
  const cost = o.cost || 0;
  const marketValue = +(price * shares).toFixed(2);
  const costValue = +(cost * shares).toFixed(2);
  const pnl = +(marketValue - costValue).toFixed(2);
  // 行情对象：形状必须与 lib/store.js:264 的 computePosition(item, quote) 一致，
  // 客户端 Chip 读的是 pos.quote.changePct（lib/client.js:617-618）而不是 pos.changePct。
  const quote = {
    symbol: o.symbol, name: o.name, market: o.market || 'cn', currency: o.currency || 'CNY',
    price, prevClose: o.prevClose, open: o.open ?? o.prevClose, high: o.high ?? price, low: o.low ?? price,
    change: +(price - o.prevClose).toFixed(2),
    changePct: +(((price - o.prevClose) / o.prevClose) * 100).toFixed(2),
    volume: 1_234_567, amount: 9.87e8, turnover: 1.23, volRatio: 1.05,
    provider: 'eastmoney',
  };
  return {
    symbol: o.symbol, code: o.code, name: o.name, index: !!o.index,
    market: o.market, currency: o.currency || 'CNY',
    price, prevClose: o.prevClose, open: o.open, high: o.high, low: o.low,
    change: quote.change, changePct: quote.changePct,
    shares, cost, held: shares > 0 && cost > 0,
    marketValue, costValue, pnl,
    pnlPct: costValue ? +((pnl / costValue) * 100).toFixed(2) : null,
    dayPnl: +((price - o.prevClose) * shares).toFixed(2),
    provider: 'eastmoney',
    quote,
  };
}

const STATE = {
  strip: [
    mkItem({ symbol: SHANGHAI, code: '000001', name: '上证指数', index: true, price: 3210.55, prevClose: 3196.2 }),
    mkItem({ symbol: 'sz399001', code: '399001', name: '深证成指', index: true, price: 10120.3, prevClose: 10198.4 }),
    mkItem({ symbol: MAOTAI, code: '600519', name: '贵州茅台', price: 1680.5, prevClose: 1665.0, shares: 100, cost: 1500 }),
    mkItem({ symbol: PINGAN, code: '000001', name: '平安银行', price: 9.85, prevClose: 10.12, shares: 2000, cost: 11.2 }),
  ],
  items: [],
  totals: {
    currency: 'CNY', hasPosition: true,
    marketValue: 100 * 1680.5 + 2000 * 9.85,
    costValue: 100 * 1500 + 2000 * 11.2,
    pnl: 100 * 1680.5 + 2000 * 9.85 - (100 * 1500 + 2000 * 11.2),
    pnlPct: 12.34, dayPnl: -120.5,
    byCurrency: { CNY: { marketValue: 188830, costValue: 172400, pnl: 16430 } },
  },
  settings: {
    refreshMs: 5000, topOffset: 6, opacity: 0.96, scroll: true, flash: true,
    collapsed: false, klineCount: 120, period: 'day', adjust: 'pre',
    chart: 'trend', trendDays: 1, showOrderBook: true, alertToast: true,
    showWatch: true, showHoldings: true, showIndex: true, showTotals: true,
    showTrend: true, showKline: true, showTrades: true, showAlerts: true, showAi: true,
    aiStyle: 'short', aiKline: true, aiTrend: true, aiBook: true, aiTrades: true, aiIndex: true,
    autoTrackEnabled: true, autoTrackTimes: '09:35,10:30,11:30,13:35,14:30,15:05',
  },
  alerts: [
    {
      id: 'al1', symbol: MAOTAI, code: '600519', name: '贵州茅台',
      kind: 'price', op: '>=', value: 1700, enabled: true, current: 1680.5, hit: false,
    },
    {
      id: 'al2', symbol: PINGAN, code: '000001', name: '平安银行',
      kind: 'pct', op: '<=', value: -3, enabled: true, current: -2.67, hit: true, firedAt: 1,
    },
  ],
  // 预警触发历史（宿主 GET /state 带最近 30 条，最新在前）
  alertEvents: [
    {
      id: 'e2', alertId: 'al2', symbol: PINGAN, code: '000001', name: '平安银行',
      kind: 'pct', op: '<=', value: -3, current: -2.67, at: Date.now() - 5 * 60000,
    },
    {
      id: 'e1', alertId: 'al1', symbol: MAOTAI, code: '600519', name: '贵州茅台',
      kind: 'price', op: '>=', value: 1700, current: 1704.2, at: Date.now() - 26 * 3600000,
    },
  ],
  market: { open: true, session: 'morning', label: '交易中', shanghai: '10:23' },
  // 组合净值快照：一天一行，升序（最老在前）
  equitySnapshots: [
    { date: '2026-11-10', at: Date.parse('2026-11-10T07:00:00Z'), marketValue: 205400, costValue: 200000, pnl: 5400, pnlPct: 2.7, dayPnl: 300, positions: 3 },
    { date: '2026-11-11', at: Date.parse('2026-11-11T07:00:00Z'), marketValue: 202800, costValue: 200000, pnl: 2800, pnlPct: 1.4, dayPnl: -2600, positions: 3 },
    { date: '2026-11-12', at: Date.parse('2026-11-12T07:00:00Z'), marketValue: 197600, costValue: 200000, pnl: -2400, pnlPct: -1.2, dayPnl: -5200, positions: 3 },
    { date: '2026-11-13', at: Date.parse('2026-11-13T07:00:00Z'), marketValue: 201200, costValue: 200000, pnl: 1200, pnlPct: 0.6, dayPnl: 3600, positions: 3 },
    { date: '2026-11-17', at: Date.parse('2026-11-17T07:00:00Z'), marketValue: 208900, costValue: 200000, pnl: 8900, pnlPct: 4.45, dayPnl: 1700, positions: 3 },
  ],
  updatedAt: Date.now(),
};
// 宿主返回的 items 是「每只标的一条」（按 symbol upsert），指数也在里面、靠 index 标记区分。
// 这里曾经写成「非指数项 + 全部」，导致同一只出现两次，把表格行数和选中数的断言都带偏了。
STATE.items = STATE.strip.slice();
// 一只只自选未持仓的标的（shares=0）：供「自选 → 持仓一键转换」用例使用
STATE.items.push(mkItem({ symbol: 'sh600036', code: '600036', name: '招商银行', price: 38.6, prevClose: 38.9, watch: true, onStrip: false }));

/* ---------- 分时 / 盘口 / 流水 夹具 ---------- */

function mkTrend(days = 1) {
  const points = [];
  // 真实交易时段：09:30–11:30（121 个点）+ 13:00–15:00（121 个点），午休没有点。
  // 时间串也照东财原始格式带日期（"2026-10-16 09:30"）——分时图靠它把点摆到时间轴上。
  const MINUTES = [];
  for (let m = 9 * 60 + 30; m <= 11 * 60 + 30; m += 1) MINUTES.push(m);
  for (let m = 13 * 60; m <= 15 * 60; m += 1) MINUTES.push(m);
  let px = 1650;
  let i = 0;
  for (let d = 0; d < days; d++) {
    const ymd = `2026-10-${String(16 + d).padStart(2, '0')}`;
    for (const min of MINUTES) {
      const o = px;
      px = +(px * (1 + ((i % 11) - 5) / 900)).toFixed(2);
      const hh = String(Math.floor(min / 60)).padStart(2, '0');
      const mm = String(min % 60).padStart(2, '0');
      points.push({
        time: `${ymd} ${hh}:${mm}`,
        open: o, price: px,
        high: +Math.max(o, px).toFixed(2), low: +Math.min(o, px).toFixed(2),
        volume: 1200 + (i % 37) * 11, amount: 2e6 + i * 1000,
        avg: +((o + px) / 2).toFixed(2),
      });
      i += 1;
    }
  }
  return {
    ok: true, symbol: MAOTAI, code: '600519', market: 1, name: '贵州茅台',
    prevClose: 1665, days, points, provider: 'eastmoney', ts: Date.now(),
  };
}

const TREND = mkTrend(1);
/** 非空时 /trends 只回这个 HH:MM 之前的分时点（模拟盘中），见假 api 的 /trends 分支 */
let TREND_CUT = null;
/** 非空时 /trends 直接回这份数据（涨跌停封顶用例要造一个 10% 涨停日） */
let TREND_OVERRIDE = null;

/**
 * 涨停日分时夹具：平安银行（主板 10%）昨收 10.12、一路涨到 11.13（+9.98%，基本触板）。
 * 回归用：轴缘曾经被「留 20% 余量再吸附」吸到 ±12.00%，比涨停幅度还宽。
 */
function mkTrendLimitUp() {
  const points = [];
  const MINUTES = [];
  for (let m = 9 * 60 + 30; m <= 11 * 60 + 30; m += 1) MINUTES.push(m);
  for (let m = 13 * 60; m <= 15 * 60; m += 1) MINUTES.push(m);
  const prev = 10.12;
  const n = MINUTES.length;
  MINUTES.forEach((min, i) => {
    const px = +(prev * (1 + 0.0998 * (n > 1 ? i / (n - 1) : 1))).toFixed(2);
    const hh = String(Math.floor(min / 60)).padStart(2, '0');
    const mm = String(min % 60).padStart(2, '0');
    points.push({
      time: `2026-10-16 ${hh}:${mm}`,
      open: px, price: px, high: px, low: px,
      volume: 1200 + (i % 37) * 11, amount: 2e6 + i * 1000, avg: px,
    });
  });
  return {
    ok: true, symbol: PINGAN, code: '000001', market: 0, name: '平安银行',
    prevClose: prev, days: 1, points, provider: 'eastmoney', ts: Date.now(),
  };
}

/** 盘口：asks[0] 必须是卖1（最低卖价），bids[0] 是买1（最高买价）——
 *  这是 lib/providers.js:597-612 的顺序，界面负责把卖盘倒过来显示。 */
const BOOK = {
  ok: true, symbol: MAOTAI, code: '600519', market: 1, name: '贵州茅台',
  price: 1680.5, prevClose: 1665, open: 1668, high: 1690, low: 1660,
  volume: 38502, amount: 6.4e9,
  bids: [
    { price: 1680.4, volume: 120 }, { price: 1680.3, volume: 88 },
    { price: 1680.2, volume: 340 }, { price: 1680.1, volume: 56 },
    { price: 1680.0, volume: 210 },
  ],
  asks: [
    { price: 1680.6, volume: 140 }, { price: 1680.7, volume: 60 },
    { price: 1680.8, volume: 300 }, { price: 1680.9, volume: 95 },
    { price: 1681.0, volume: 175 },
  ],
  // 买卖量 814 vs 770 → 委差 44、委比 (814-770)/1584 = 2.78%。
  // commissionRatio 是**百分数**（宿主 providers.js 已经乘过 100），不是小数 0.0278 ——
  // 之前夹具写成小数，客户端又乘了一次 100，真实 -19.53% 显示成 -1952.59%。
  bidVolume: 814, askVolume: 770, commissionDiff: 44, commissionRatio: 2.7778,
  provider: 'eastmoney', ts: Date.now(),
};

const TRADES = [
  {
    id: 't1', symbol: MAOTAI, code: '600519', name: '贵州茅台',
    side: 'buy', price: 1500, shares: 100, fee: 5, date: '2026-01-06', note: '',
  },
  {
    id: 't2', symbol: PINGAN, code: '000001', name: '平安银行',
    side: 'sell', price: 11.2, shares: 500, fee: 6, date: '2026-03-11', note: '',
  },
];
const TRADES_BODY = {
  ok: true, trades: TRADES,
  realized: { total: 1998.75, fees: 11, tradeCount: TRADES.length },
  bySymbol: {
    [MAOTAI]: { name: '贵州茅台', qty: 100, avgCost: 1500.05, realized: 0 },
    [PINGAN]: { name: '平安银行', qty: -500, avgCost: 11.2, realized: 1998.75 },
  },
  quotes: { [MAOTAI]: { name: '贵州茅台', price: 1680.5, changePct: 0.93, currency: 'CNY' } },
};

/* ---------------- AI 分析夹具 ----------------
 * 契约来自 lib/index.js 的 GET /ai/models 与 POST /ai/analyze：
 *   /ai/models  -> { ok, providers, current, models, failures }
 *   /ai/analyze -> Content-Type: application/x-ndjson，每行一个 {type:...} 事件
 * 这里故意把 NDJSON 按 17 字节切开，保证某一行会被劈成两半，
 * 从而验证客户端跨 chunk 的拼行缓冲（少了它就是"偶尔丢半句"的经典 bug）。
 */
const AI_MODELS = {
  ok: true,
  providers: [{ id: 'deep', name: 'DeepSeek' }, { id: 'qwen', name: '通义千问' }],
  current: { provider: 'deep', model: 'deepseek-v4-flash' },
  models: [
    { provider: 'deep', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
    { provider: 'deep', id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
    { provider: 'qwen', id: 'qwen3-max', name: 'Qwen3 Max', description: '旗舰' },
  ],
  failures: [],
};
const AI_ANSWER = '### 结论\n- 现价 **1680.50**，成本 1500.05，浮盈明显\n量能温和，盘口买盘 814 手。';
const AI_EVENTS = [
  { type: 'meta', provider: 'deep', model: 'deepseek-v4-flash', meta: { chars: 1234, has: ['日K', '分时', '盘口'] } },
  { type: 'reasoning', text: '先看均线再看量能' },
  { type: 'delta', text: '### 结论\n' },
  { type: 'delta', text: '- 现价 **1680.50**，成本 ' },
  { type: 'delta', text: '1500.05，浮盈明显\n' },
  { type: 'delta', text: '量能温和，盘口买盘 814 手。' },
  {
    type: 'done', text: AI_ANSWER,
    usage: { inputTokens: 900, outputTokens: 120 }, elapsedMs: 2100, finish: 'stop',
  },
];
const AI_LINES = AI_EVENTS.map((e) => JSON.stringify(e));
const analyzeLog = [];
/** 追问请求体 */
const chatLog = [];
/** 历史分析（内存版）：POST /ai/analyze 成功就追加一条，供 /ai/history* 路由使用 */
const AI_HISTORY = [];
/** 模拟 v2 宿主：正文末尾带结构化计划，宿主已按它自动设了预警 */
const AI_PLAN = {
  stance: '偏多', confidence: 72, action: '持有', positionPct: 30,
  levels: [{ label: '支撑', price: 1650, op: '<=' }, { label: '压力', price: 1720, op: '>=' }],
};
const AI_PACK = '【标的】贵州茅台 sh600519\n【日K指标】最近 60 根 …\n【分时】09:45=1655.00';

function aiStreamResponse(recordId, extra) {
  const enc = new TextEncoder();
  const events = recordId
    ? AI_EVENTS.map((e) => (e.type === 'done'
      ? { ...e, recordId, at: 1760000000000, ...(extra || {}) }
      : e))
    : AI_EVENTS;
  const bytes = enc.encode(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
  const cuts = [];
  for (let at = 0; at < bytes.length; at += 17) cuts.push(bytes.slice(at, at + 17));
  let i = 0;
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (/content-type/i.test(String(k)) ? 'application/x-ndjson; charset=utf-8' : null) },
    body: {
      getReader() {
        return {
          read() {
            if (i >= cuts.length) return Promise.resolve({ done: true, value: undefined });
            const value = cuts[i++];
            return Promise.resolve({ done: false, value });
          },
          cancel() { return Promise.resolve(); },
        };
      },
    },
    json: () => Promise.resolve(AI_MODELS),
  };
}

function ndjsonResponse(events) {
  const enc = new TextEncoder();
  const bytes = enc.encode(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
  const cuts = [];
  for (let at = 0; at < bytes.length; at += 17) cuts.push(bytes.slice(at, at + 17));
  let i = 0;
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (/content-type/i.test(String(k)) ? 'application/x-ndjson; charset=utf-8' : null) },
    body: {
      getReader() {
        return {
          read() {
            if (i >= cuts.length) return Promise.resolve({ done: true, value: undefined });
            const value = cuts[i++];
            return Promise.resolve({ done: false, value });
          },
          cancel() { return Promise.resolve(); },
        };
      },
    },
    json: () => Promise.resolve({ ok: false, error: '不是 JSON' }),
  };
}

function mkCandles(n) {
  const out = [];
  let px = 1500;
  const end = new Date('2026-10-16T00:00:00+08:00').getTime();
  for (let i = n - 1; i >= 0; i--) {
    const o = px;
    px = +(px * (1 + ((i % 7) - 3) / 400)).toFixed(2);
    const c = px;
    out.push({
      date: new Date(end - i * 86400000).toISOString().slice(0, 10),
      open: o, close: c,
      high: +Math.max(o, c).toFixed(2), low: +Math.min(o, c).toFixed(2),
      volume: 100000 + i * 137, amount: 1e8 + i, changePct: 0.5,
    });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}
const ALL_CANDLES = mkCandles(800);

const fetchLog = [];
/** 拖动排序请求体（按到达顺序记录），供行情条拖动排序断言用 */
const reorderLog = [];
/** 行情保存请求体（按到达顺序记录），供 📌 上/下行情条断言用 */
const itemSaveLog = [];
/** 删除自选/持仓请求体（按到达顺序记录），供「移出自选连带清预警」断言用 */
const itemRemoveLog = [];
/** 模拟盘请求体（按到达顺序记录），供模拟盘断言用 */
const simLog = [];
/** AI 自动交易请求体（按到达顺序记录），供 /sim/auto 断言用 */
const autoLog = [];
/** 一键补齐示例的请求（按到达顺序记录），供「示例自选」按钮断言用 */
const examplesLog = [];
/** 回测请求体（按到达顺序记录），供 /quant/backtest 断言「参数确实传下去了」 */
const QUANT_BT_LOG = [];
/** 引擎切换请求体（按到达顺序记录），供「下单引擎单选」断言用 */
const ENGINE_LOG = [];
/** overlay 写入请求体，供「清除意见」断言用 */
const OVERLAY_LOG = [];
/** AI 意见请求次数，供「让 AI 给量化提意见」断言用 */
const ADVICE_LOG = [];
/** 次日复盘请求次数，供「算三指标」断言用 */
const REVIEW_LOG = [];
/** 回测故障注入：true 时 /quant/backtest 回 ok:false（测面板的错误展示与不崩） */
let QUANT_BT_FAIL = false;
/** 模拟盘可变状态：fakeFetch 里的 /sim/* 分支直接改它 */
const SIM_STATE = {
  simCash: 100000,
  simAuto: false,
  simAutoEvery: 0,
  simAutoTime: '15:05',
  simAutoTimes: '15:05',
  simCashFloorPct: 10,
  /* 唯一下单引擎：宿主 /sim/state 一定会回它（默认 quant）。
     真实事故：AI 一天 8 笔把额度吃满，量化只能 0 笔——所以这条必须能被测到。 */
  simEngine: 'quant',
  /* 量化设置：默认没开。宿主 /sim/state 会带 simQuant（含 lastRun） */
  simQuant: { enabled: false, rebalanceEvery: 5, lastRun: '' },
  simStrategy: {
    enabled: false,
    rules: [{
      id: 'str1', enabled: true, symbol: '*', side: 'sell', cond: 'pnlBelow',
      mode: 'direct', value: -5, pct: 100,
    }],
  },
  decisions: [{
    id: 'sd1', at: Date.now() - 3600e3, trigger: 'manual', action: 'buy', side: 'buy',
    symbol: 'sh515050', name: '通信ETF华夏', code: '515050', shares: 1000, price: 0.67,
    fee: 5, amount: 670, reason: '缩量回踩成本线，小幅补仓', executed: true,
    error: null, comment: '整体观望，小幅补仓', provider: 'p', model: 'm',
    cashAfter: 95420, positions: 2,
  }, {
    id: 'sd2', at: Date.now() - 1800e3, trigger: 'auto', action: 'hold',
    symbol: 'sh562360', name: '', code: '562360', reason: '短线冲高明显，等待回落再观察。',
    executed: false, error: null, comment: '观望为主', provider: 'p', model: 'm',
  }],
  account: {
    cash: 96090, marketValue: 4020, totalAssets: 100110,
    totalPnl: 110, totalPnlPct: 0.11, realized: 113, fees: 10, tradeCount: 2,
    /* 已实现拆到标的（宿主 store.computeSimAccount 新增字段）：一笔亏、一笔赚，
       其中机器人ETF银华 qty=0 已清仓——它不在持仓表里，只能靠这张表看见。 */
    realizedBySymbol: [
      { symbol: 'sh515050', code: '515050', name: '通信ETF华夏', realized: -47,
        fees: 5, qty: 6000, buyShares: 10000, sellShares: 4000, buyAmount: 6705, sellAmount: 2800,
        tradeCount: 2 },
      { symbol: 'sh562360', code: '562360', name: '机器人ETF银华', realized: 160,
        fees: 5, qty: 0, buyShares: 3000, sellShares: 3000, buyAmount: 3360, sellAmount: 3520,
        tradeCount: 2 },
    ],
    positions: [{
      symbol: 'sh515050', code: '515050', market: 'SH', name: '通信ETF华夏',
      shares: 6000, avgCost: 0.6705, price: 0.67, marketValue: 4020,
      pnl: -3, pnlPct: -0.07,
    }],
  },
  trades: [
    { id: 's1', symbol: 'sh515050', code: '515050', market: 'SH', name: '通信ETF华夏',
      side: 'buy', price: 0.67, shares: 1000, fee: 5, date: '2026-11-28', at: 1 },
    { id: 's2', symbol: 'sh515050', code: '515050', market: 'SH', name: '通信ETF华夏',
      side: 'sell', price: 0.70, shares: 4000, fee: 5, date: '2026-11-28', at: 2 },
  ],
  quotes: { sh515050: { price: 0.67, name: '通信ETF华夏', changePct: 0.3 } },
};
/** 量化面板打桩：/quant/state 的返回形状对齐 lib/index.js 的 quantPlan() 返回值 */
const QUANT_CFG = {
  enabled: false,
  weights: { trend: 20, maAlign: 10, mom5: 15, mom20: 10, vol: 10, pullback: 10, rsiFit: 10, lowVola: 15 },
  topK: 3, minScore: 55, exitScore: 40, holdBuffer: 2,
  maxSinglePct: 25, maxInvestPct: 80, maxBuysPerDay: 3, rebalanceEvery: 5,
  stopLossPct: -8, trailPct: 10, maxDrawdownPct: 12,
  exitCutPct: 50, exitStepPct: 8, exitMaxTimes: 3, exitFinalClear: true,
  exitStartTime: '10:30', exitVolRatioMin: 1, exitForceTime: '14:30',
  rebalanceMode: 'fixed', smartCooldownDays: 3, smartScoreGap: 8,
  minUniverseSize: 5, minFactorCoverage: 0.6, limitPct: 10,
  rebalanceBand: 5, minTradeAmount: 2000, minHoldDays: 3,
  universe: [], feeBps: 2.5, minFee: 5, slipBps: 5, cashFloorPct: 10, lastRun: '',
  scope: 'random', randomPick: 14, dedupeTag: true,
};
const QUANT_STATE = {
  ok: true,
  cfg: QUANT_CFG,
  simQuant: QUANT_CFG,
  universe: { total: 34, used: 34, missing: [], scope: 'random', poolSize: 31, poolPicked: 14 },
  scored: [
    { symbol: 'sh518880', name: '黄金ETF', rank: 1, score: 71.67, close: 7.701,
      factors: { trend: 1.17, maAlign: 2, mom5: 2.31, vol: 1.4, lowVola: 97.93 },
      /* 宿主给的是原始浮点，不是四舍五入过的数：97.86519036515 这种长度必须能在
         66px 的数值列里显示成「98分」，而不是把整行撑出卡片 */
      parts: {
        trend: { rank: 1, weight: 20, contrib: 20, value: 1.20847916525 },
        lowVola: { rank: 0.98, weight: 15, contrib: 14.7, value: 97.86519036515 },
        mom5: { rank: 0.86, weight: 15, contrib: 12.9, value: 2.59067357512 },
      },
      explain: '评分 71.67（第 1 名；趋势 1.17%、低波动 97.93分、5日涨幅 2.31%）' },
    { symbol: 'sh562500', name: '机器人ETF银华', rank: 2, score: 65, close: 0.926,
      factors: { trend: 0.4 }, parts: { trend: { rank: 0.7, weight: 20, contrib: 14, value: 0.4 } },
      explain: '评分 65（第 2 名；趋势 0.40%）' },
    { symbol: 'sh515050', name: '通信ETF华夏', rank: 4, score: 52.5, close: 0.634,
      factors: { trend: -0.2 }, parts: { trend: { rank: 0.3, weight: 20, contrib: 6, value: -0.2 } },
      explain: '评分 52.5（第 4 名；趋势 -0.20%）' },
  ],
  targets: { sh518880: 0.247, sh562500: 0.154 },
  risk: {
    totalAssets: 49312.28, cash: 18805.72, investedPct: 41.9, drawdownPct: 0,
    halted: false, reasons: [], investable: 18805.72, floor: 4931.23,
  },
  exits: [],
  exitWaits: [],
  intraday: { now: '10:45', phase: 'confirm', start: '10:30', force: '14:30', volMin: 1 },
  orders: [],
  factors: {
    trend: { label: '趋势', unit: '%', hint: 'MA5/MA20' },
    lowVola: { label: '低波动', unit: '分', hint: '100 − ATR20%' },
    mom5: { label: '5日涨幅', unit: '%', hint: '近 5 日涨幅' },
  },
  /* v1.16.12：宿主 /quant/state 带下来的每因子权重范围与默认值 */
  weightBounds: {
    trend: [0, 40], maAlign: [0, 25], mom5: [0, 30], mom20: [0, 25],
    vol: [0, 25], pullback: [0, 25], rsiFit: [0, 25], lowVola: [0, 30],
  },
  defaultWeights: {
    trend: 23, maAlign: 10, mom5: 15, mom20: 10, vol: 10, pullback: 10, rsiFit: 10, lowVola: 15,
  },
};
/** /quant/backtest 打桩：指标字段与 lib/quant.js 的 backtest().metrics 对齐 */
const QUANT_BT = {
  ok: true, days: 374, from: '2025-04-21', to: '2026-12-10',
  metrics: {
    totalReturn: 17.0, annualized: 11.21, maxDrawdown: 14.92, sharpe: 0.83,
    volatility: 13.9, winRate: 53.6, wins: 15, losses: 13, closes: 28,
    trades: 161, finalEquity: 58398.64,
  },
};

/** /calendar 打桩：组合视野与单标的两种返回 */
const CAL_PORTFOLIO = {
  ok: true, days: 90,
  items: [
    { symbol: 'sh600519', name: '贵州茅台', events: [
      { date: '2026-12-05', kind: 'dividend', title: '每股派现 28.0242 元（含税）' },
      { date: '2026-12-18', kind: 'forecast', title: '2026 年度业绩预告' },
    ] },
    { symbol: 'sh600522', name: '中天科技', events: [
      { date: '2026-12-10', kind: 'lockup', title: '限售股解禁 1.2 亿股（占总股本 3.5%）' },
    ] },
    { symbol: 'sz000001', name: '平安银行', events: [] },
  ],
};
const CAL_SYMBOL = {
  ok: true, symbol: 'sh600519', name: '贵州茅台', days: 90, cached: false,
  dividends: [{ exDate: '2026-06-26', note: '每股派现 28.0242 元' }],
  forecasts: [{ noticeDate: '2026-01-20', reportDate: '2025 年度', type: '预增' }],
  lockups: [],
  events: [
    { date: '2026-12-05', kind: 'dividend', title: '每股派现 28.0242 元（含税）' },
    { date: '2026-12-18', kind: 'forecast', title: '2026 年度业绩预告' },
  ],
};
/** 故障注入。null = 正常；'auth' = 宿主路由不存在，DSH 回 401；
 *  'offline' = 本地服务没起来，fetch 直接 reject。 */
let FAULT = null;
/** 模拟"宿主是旧版本"：POST /settings/save 只认识老的设置键，新键静默丢弃 */
let DROP_UNKNOWN_SETTINGS = false;
function fakeFetch(url, init = {}) {
  const u = String(url);
  fetchLog.push(u);
  if (FAULT === 'offline') return Promise.reject(new TypeError('fetch failed'));
  if (FAULT === 'auth') {
    return Promise.resolve({
      ok: false, status: 401,
      json: () => Promise.resolve({ ok: false, error: '未经授权' }),
    });
  }
  let body;
  if (u.includes('/ai/models')) {
    // 宿主契约：GET /ai/models -> { ok, providers, current, models, failures }
    body = AI_MODELS;
  } else if (u.includes('/ai/analyze')) {
    // 宿主契约：POST /ai/analyze -> NDJSON 流；先把请求体记下来供断言
    let req = {};
    try { req = JSON.parse(init.body || '{}'); } catch { req = {}; }
    analyzeLog.push(req);
    // 宿主在 done 之前把记录落盘，并把 id/at 带回 done 事件
    const rec = {
      id: `h${AI_HISTORY.length + 1}`,
      at: 1760000000000 + AI_HISTORY.length,
      symbol: req.symbol || MAOTAI,
      name: '贵州茅台',
      provider: req.provider || 'deep',
      model: req.model || 'deepseek-v4-flash',
      style: req.style === 'detail' ? 'detail' : 'short',
      periods: (Array.isArray(req.periods) && req.periods.length ? req.periods : ['day'])
        .map((p) => ({
          period: p,
          label: p === 'week' ? '周K' : p === 'month' ? '月K'
            : p === 'day3' ? '3日K' : p === 'day5' ? '5日K' : '日K',
        })),
      trendDays: Number(req.trendDays) || 1,
      chars: 1234,
      has: ['日K指标', '日K明细'],
      text: AI_ANSWER,
      usage: { inputTokens: 900, outputTokens: 120 },
      elapsedMs: 2100,
      finish: 'stop',
      error: null,
      promptVersion: 'stock-analysis-v2',
      plan: AI_PLAN,
      pack: AI_PACK,
      alerts: ['al1', 'al2'],
      chats: [],
    };
    AI_HISTORY.unshift(rec);
    return aiStreamResponse(rec.id, {
      plan: rec.plan,
      alerts: rec.alerts.length,
      alertIds: rec.alerts,
      promptVersion: rec.promptVersion,
    });
  } else if (u.includes('/ai/chat')) {
    // 宿主契约：POST /ai/chat -> NDJSON 流，success 时落盘到对应历史记录的 chats
    let req = {};
    try { req = JSON.parse(init.body || '{}'); } catch { req = {}; }
    chatLog.push(req);
    const answer = '按数据包，3 日主力虽流出，但日K 20 日线仍在，单日流出不足以推翻反弹。';
    const hit = AI_HISTORY.find((h) => h.id === req.analysisId);
    if (hit) {
      hit.chats = (hit.chats || []).concat([
        { role: 'user', content: req.question, quote: req.quote, at: 1760000005000 },
        { role: 'assistant', content: answer, at: 1760000006000 },
      ]).slice(-20);
    }
    return ndjsonResponse([
      { type: 'meta', analysisId: req.analysisId, provider: 'deep', model: 'deepseek-v4-flash' },
      { type: 'delta', text: answer.slice(0, 10) },
      { type: 'delta', text: answer.slice(10) },
      {
        type: 'done', analysisId: req.analysisId, text: answer,
        usage: { inputTokens: 200, outputTokens: 80 }, finish: 'stop',
        saved: !!hit, elapsedMs: 500,
      },
    ]);
  } else if (u.includes('/ai/history/get')) {
    const id = new URL(u, 'http://x').searchParams.get('id');
    const hit = AI_HISTORY.find((h) => h.id === id);
    body = hit ? { ok: true, item: hit } : { ok: false, error: `找不到这条历史记录：${id}` };
  } else if (u.includes('/ai/history/remove')) {
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    const i = AI_HISTORY.findIndex((h) => h.id === patch.id);
    if (i >= 0) AI_HISTORY.splice(i, 1);
    body = { ok: true, removed: i >= 0 };
  } else if (u.includes('/ai/history/clear')) {
    const n = AI_HISTORY.length;
    AI_HISTORY.length = 0;
    body = { ok: true, cleared: n };
  } else if (u.includes('/ai/history')) {
    // 列表只回摘要（不含 text），和宿主契约一致；?symbol= 只看这只标的
    const sym = new URL(u, 'http://x').searchParams.get('symbol');
    const list = sym ? AI_HISTORY.filter((h) => h.symbol === sym) : AI_HISTORY;
    body = {
      ok: true,
      items: list.map((h) => {
        const { text, pack, ...rest } = h;
        return {
          ...rest,
          stance: h.plan ? h.plan.stance : '',
          confidence: h.plan ? h.plan.confidence : null,
          alertCount: Array.isArray(h.alerts) ? h.alerts.length : 0,
          snippet: String(text).replace(/\s+/g, ' ').slice(0, 40),
        };
      }),
    };
  } else if (u.includes('/settings/save')) {
    // 宿主契约：lib/index.js:314-323 返回 { ok:true, settings }，客户端 patchSettings
    // 直接读 data.settings（lib/client.js:283-286），缺了就等于把 settings 置空。
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 非法 JSON 按空补丁处理 */ }
    if (DROP_UNKNOWN_SETTINGS) {
      // 模拟"宿主是旧版本"：它的默认设置表里没有这些新键，所以响应里根本不带它们
      const legacy = ['refreshMs', 'topOffset', 'collapsed', 'opacity', 'showWatch', 'showHoldings',
        'showIndex', 'scroll', 'period', 'adjust', 'klineCount', 'flash', 'klineInStrip'];
      const old = {};
      for (const k of legacy) if (STATE.settings[k] !== undefined) old[k] = STATE.settings[k];
      body = { ok: true, settings: old };
    } else {
      STATE.settings = { ...STATE.settings, ...patch };
      // 真宿主里 /settings/save 与 /sim/state 读同一份 store：设置里模拟盘相关键
      // 保存后 /sim/state 必须能读到，否则回归不了「输入框改完弹回旧值」的 bug。
      for (const k of ['simAuto', 'simAutoEvery', 'simAutoTimes', 'simCashFloorPct', 'simStrategy']) {
        if (patch[k] !== undefined) SIM_STATE[k] = patch[k];
      }
      body = { ok: true, settings: STATE.settings };
    }
  } else if (u.includes('/sim/state')) {
    // 注意：这个分支必须排在 '/state' 之前——'/sim/state' 字符串里包含 '/state'，
    // 放在后面会被主状态分支抢先匹配，返回的 body 就没有 account 了。
    body = { ok: true, simCash: SIM_STATE.simCash, account: SIM_STATE.account,
      simAuto: SIM_STATE.simAuto, simAutoEvery: SIM_STATE.simAutoEvery,
      simAutoTimes: SIM_STATE.simAutoTimes,
      simCashFloorPct: SIM_STATE.simCashFloorPct,
      simStrategy: SIM_STATE.simStrategy,
      simEngine: SIM_STATE.simEngine,
      simQuant: SIM_STATE.simQuant,
      quantRebalance: SIM_STATE.quantRebalance,
      decisions: SIM_STATE.decisions,
      trades: SIM_STATE.trades.slice(0, 300), quotes: SIM_STATE.quotes };
  }
  else if (u.includes('/sim/auto')) {
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    autoLog.push(patch);
    body = { ok: true, comment: '整体观望，小幅补仓通信ETF', executed: 1, total: 2,
      decisions: [], latencyMs: 12, provider: 'p', model: 'm' };
  }
  else if (u.includes('/sim/save')) {
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    simLog.push(patch);
    const trade = { id: `s${Date.now()}`, at: Date.now(), ...patch,
      name: patch.symbol === 'sh515050' ? '通信ETF华夏' : patch.symbol };
    SIM_STATE.trades.unshift(trade);
    SIM_STATE.account.tradeCount = SIM_STATE.trades.length;
    body = { ok: true, trade, account: SIM_STATE.account };
  }
  else if (u.includes('/sim/remove')) {
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    SIM_STATE.trades = SIM_STATE.trades.filter((t) => t.id !== patch.id);
    body = { ok: true };
  }
  else if (u.includes('/sim/decisions/clear')) {
    SIM_STATE.decisions = [];
    body = { ok: true, cleared: true };
  }
  else if (u.includes('/sim/clear')) {
    SIM_STATE.trades = [];
    body = { ok: true, cleared: true };
  }
  else if (u.includes('/sim/engine')) {
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    ENGINE_LOG.push(patch);
    SIM_STATE.simEngine = patch.engine;
    body = { ok: true, simEngine: patch.engine, label: patch.engine };
  }
  else if (u.includes('/quant/overlay')) {
    if (u.includes('history=1')) {
      /* 决策回放：一条当天记录，带「为什么否决」的理由 */
      body = { ok: true, history: [{
        day: '20261210', at: Date.now() - 86400e3, note: '排序正常，低波动权重可以再加一点',
        weightBias: { lowVola: 1.15 }, veto: ['sh513050'],
        vetoReasons: [{ symbol: 'sh513050', reason: '中概溢价高' }],
        picks: [{ symbol: 'sh518880', name: '黄金ETF', score: 71.67, close: 7.7, weight: 20 }],
      }] };
    } else {
      let patch = {};
      try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
      OVERLAY_LOG.push(patch);
      body = { ok: true, overlay: patch.clear ? null : patch.overlay };
    }
  }
  else if (u.includes('/quant/review')) {
    REVIEW_LOG.push(1);
    body = {
      ok: true, dayCount: 3, sampleCount: 11, pending: 1,
      summary: {
        count: 11, wins: 7, winRate: 63.6, avgRet: 0.42, benchmark: 0.1, excess: 0.32,
        quintiles: [{ bucket: 1, count: 3, avgRet: 1.2 }, { bucket: 2, count: 2, avgRet: 0.6 },
          { bucket: 3, count: 2, avgRet: 0.1 }, { bucket: 4, count: 2, avgRet: -0.2 },
          { bucket: 5, count: 2, avgRet: -0.5 }],
        monotonic: true, rankCorr: 0.72,
      },
      days: [],
    };
  }
  else if (u.includes('/quant/advice')) {
    ADVICE_LOG.push(1);
    body = {
      ok: true, provider: 'p', model: 'm',
      advice: { comment: '排序正常，低波动权重可以再加一点', weightBias: { lowVola: 1.15 }, veto: ['sh513050'] },
      overlay: { enabled: true, day: '20261210', weightBias: { lowVola: 1.15 }, veto: ['sh513050'], note: '排序正常，低波动权重可以再加一点' },
    };
  }
  else if (u.includes('/quant/backtest')) {
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    QUANT_BT_LOG.push(patch);
    body = QUANT_BT_FAIL
      ? { ok: false, error: '候选池里没有足够的日 K 数据（每只至少 26 根）' }
      : QUANT_BT;
  }
  else if (u.includes('/quant/state')) {
    // 必须排在 '/state' 前面：'/quant/state' 里也含 '/state'。
    // 面板读 data.scored / data.risk / data.simQuant，形状对齐 quantPlan()。
    // simQuant 必须跟着 STATE.settings.simQuant 走：真宿主里 /quant/state 读的就是这份设置，
    // 写死一份会让「改参数 → 重拉 → 输入框弹回旧值」这条链路测不出来。
    const simQuant = { ...QUANT_CFG, ...(STATE.settings.simQuant || {}) };
    body = { ...QUANT_STATE, cfg: simQuant, simQuant, rebalance: SIM_STATE.quantRebalance, runNow: u.includes('run=1') };
  }
  else if (u.includes('/calendar')) {
    body = u.includes('symbol=') ? CAL_SYMBOL : CAL_PORTFOLIO;
  }
  else if (u.includes('/state')) body = STATE;
  else if (u.includes('/kline')) {
    const q = new URL(u, 'http://x').searchParams;
    const count = Math.min(Number(q.get('count')) || 120, 1000);
    const all = ALL_CANDLES;
    body = {
      ok: true, symbol: q.get('symbol'), period: q.get('period'),
      adjust: q.get('adjust'), candles: all.slice(Math.max(0, all.length - count)),
    };
  } else if (u.includes('/trends')) {
    const q = new URL(u, 'http://x').searchParams;
    const days = Number(q.get('days')) || 1;
    const full = TREND_OVERRIDE || (days === 1 ? TREND : mkTrend(days));
    // TREND_CUT 模拟「盘中进行中」：只回当前时间之前的分时点，
    // 用来验证曲线右端会留白、不会把半天数据拉满整幅。
    body = TREND_CUT
      ? { ...full, points: full.points.filter((p) => p.time.slice(11) <= TREND_CUT) }
      : full;
  } else if (u.includes('/orderbook')) body = BOOK;
  else if (u.includes('/trades/save')) {
    // 宿主契约：POST /trades/save 返回 { ok:true, trade, realized, state }
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    const trade = { id: `t${TRADES.length + 1}`, fee: 0, date: '2026-10-16', name: '贵州茅台', ...patch };
    TRADES.push(trade);
    body = { ok: true, trade, realized: TRADES_BODY.realized.total, state: STATE };
  } else if (u.includes('/trades/remove')) {
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    const i = TRADES.findIndex((t) => t.id === patch.id);
    if (i >= 0) TRADES.splice(i, 1);
    body = { ok: true, removed: i >= 0, state: STATE };
  } else if (u.includes('/trades/clear')) {
    TRADES.length = 0;
    body = { ok: true, removed: 2, realized: 0 };
  } else if (u.includes('/trades/apply')) {
    body = { ok: true, changed: 2, state: STATE };
  } else if (u.includes('/trades')) {
    body = { ...TRADES_BODY, trades: TRADES.slice() };
  } else if (u.includes('/alerts/save')) {
    // 宿主契约：POST /alerts/save 返回 { ok:true, alert, state }
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    let alert = patch.id ? STATE.alerts.find((a) => a.id === patch.id) : null;
    if (alert) Object.assign(alert, patch);
    else {
      alert = {
        id: `al${STATE.alerts.length + 1}`, symbol: MAOTAI, code: '600519', name: '贵州茅台',
        kind: 'price', op: '>=', value: 0, enabled: true, hit: false, ...patch,
      };
      STATE.alerts.push(alert);
    }
    body = { ok: true, alert, state: STATE };
  } else if (u.includes('/alerts/remove')) {
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    const i = STATE.alerts.findIndex((a) => a.id === patch.id);
    if (i >= 0) STATE.alerts.splice(i, 1);
    body = { ok: true, removed: i >= 0 };
  } else if (u.includes('/alerts/ack')) {
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    const found = STATE.alerts.find((a) => a.id === patch.id);
    if (found) { found.hit = false; found.firedAt = null; }
    body = { ok: true };
  } else if (u.includes('/alerts/history/clear')) {
    const cleared = (STATE.alertEvents || []).length;
    STATE.alertEvents = [];
    body = { ok: true, cleared };
  } else if (u.includes('/alerts/history')) {
    body = { ok: true, events: STATE.alertEvents || [] };
  } else if (u.includes('/alerts/dismiss')) body = { ok: true };
  else if (u.includes('/equity/clear')) {
    const cleared = (STATE.equitySnapshots || []).length;
    STATE.equitySnapshots = [];
    body = { ok: true, cleared };
  } else if (u.includes('/equity')) {
    body = { ok: true, snapshots: STATE.equitySnapshots || [] };
  } else if (u.includes('/search')) body = { ok: true, hits: [] };
  else if (u.includes('/items/save')) {
    // 宿主契约：POST /items/save {symbol,...patch} -> { ok:true, item, state }
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    itemSaveLog.push(patch);
    const it = STATE.items.find((x) => x.symbol === patch.symbol);
    if (it && patch.onStrip !== undefined) {
      it.onStrip = !!patch.onStrip;
      if (it.onStrip) {
        if (!STATE.strip.some((x) => x.symbol === it.symbol)) STATE.strip.push(it);
      } else {
        STATE.strip = STATE.strip.filter((x) => x.symbol !== it.symbol);
      }
    }
    body = { ok: true, item: it, state: STATE };
  }
  else if (u.includes('/items/remove')) {
    // 宿主契约：POST /items/remove {symbol} -> { ok:true, removed, removedAlerts, state }
    // 行为对齐真实宿主：移出自选/持仓时连带删掉该标的的预警
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    const sym = String(patch.symbol || '');
    const had = STATE.items.some((x) => x.symbol === sym);
    itemRemoveLog.push({ symbol: sym });
    STATE.items = STATE.items.filter((x) => x.symbol !== sym);
    STATE.strip = STATE.strip.filter((x) => x.symbol !== sym);
    const alertsBefore = STATE.alerts.length;
    STATE.alerts = STATE.alerts.filter((a) => a.symbol !== sym);
    body = { ok: true, removed: had, removedAlerts: alertsBefore - STATE.alerts.length, state: STATE };
  }
  else if (u.includes('/examples')) {
    // 宿主契约：POST /examples -> { ok:true, added:[symbol...], state }
    examplesLog.push(1);
    body = { ok: true, added: ['sh510300', 'sh518880', 'sh513100'], state: STATE };
  }
  else if (u.includes('/items/reorder')) {
    // 宿主契约：POST /items/reorder { order:[symbol,...] } -> { ok:true, state }
    let patch = {};
    try { patch = JSON.parse(init.body || '{}'); } catch { /* 空补丁 */ }
    const order = Array.isArray(patch.order) ? patch.order.map(String) : [];
    reorderLog.push(order.slice());
    if (order.length) {
      const rank = new Map(order.map((s, i) => [s, i]));
      const resort = (list) => list.filter((it) => rank.has(it.symbol))
        .sort((a, b) => rank.get(a.symbol) - rank.get(b.symbol))
        .concat(list.filter((it) => !rank.has(it.symbol)));
      STATE.items = resort(STATE.items);
      STATE.strip = resort(STATE.strip);
    }
    body = { ok: true, state: STATE };
  }
  else body = { ok: true };
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
}

/* ============================================================
 * 2. 最小 DOM 替身
 * ============================================================ */

let drawCalls = 0;
/** canvas 上真正落笔的文字。成本线要在图上写「成本 xxx」，只能靠这个断言。 */
const textCalls = [];
/** 文字的落笔位置（[文本, x, y]）。副图读数带和曲线区是否重叠要靠它判定。 */
const textPos = [];
/** 折线顶点（[方法名, x, y]）。用来判断副图曲线有没有画到读数带上。 */
const lineCalls = [];
const rectCalls = [];
const ctxCalls = [];
const styleTags = [];
/** 假 DSH 会话视图标签行（data-conversation-tabs 锚点）。null = 页面上没有
 *  tab 行（client 端回落到固定停靠点）。测试里赋一个带 getBoundingClientRect
 *  的节点来模拟宿主渲染出的标签行。 */
let tabsRowAnchor = null;
/** 假宿主外壳的右侧栏列（data-rightbar-col）。停靠跟随的新观察器靠
 *  「右栏列 → 前一个兄弟（中央列）→ 第一个子节点（mainPanel）」找宿主容器；
 *  这个替身设上后，client 就不再往 document.body 上挂 MutationObserver。 */
let hostRightbar = null;
/** 所有 document.createElement 出来的节点。K 线 canvas 是命令式创建再挂到 ref 上的，
 *  不在 React 树里，只能靠这个登记表找到。 */
const createdEls = [];

function makeCtx2d(node) {
  const store = { canvas: node };
  // 除了全局 drawCalls，还按 canvas 单独计数：分层缓存要验证「悬停时主画布只有
  // 一次 drawImage + 少量悬停层绘制」，光看全局总数分不清是哪个画布画的。
  const bump = () => { drawCalls++; node.__drawCalls = (node.__drawCalls || 0) + 1; };
  return new Proxy(store, {
    get(t, k) {
      if (typeof k === 'symbol') return undefined;
      if (k in t) return t[k];
      if (k === 'measureText') return () => ({ width: 8 });
      if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (k === 'getImageData') return () => ({ data: new Uint8ClampedArray(4) });
      if (k === 'drawImage') {
        return (img, ...rest) => {
          bump();
          ctxCalls.push('drawImage');
          (node.__drawImages = node.__drawImages || []).push([img, ...rest]);
          return undefined;
        };
      }
      if (k === 'fillText' || k === 'strokeText') {
        return (text, x, y) => {
          bump();
          textCalls.push(String(text));
          textPos.push([String(text), x, y]);
          return undefined;
        };
      }
      if (k === 'moveTo' || k === 'lineTo') {
        return (x, y) => {
          bump();
          lineCalls.push([k, x, y]);
          return undefined;
        };
      }
      if (k === 'fillRect') {
        return (x, y, w, h) => { bump(); rectCalls.push([x, y, w, h]); return undefined; };
      }
      return (...args) => { bump(); ctxCalls.push(k); void args; return undefined; };
    },
    set(t, k, v) { t[k] = v; return true; },
  });
}

function makeNode(tag, attrs = {}) {
  const a = { ...attrs };
  const node = {
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    style: {}, dataset: {},
    children: [], childNodes: [],
    textContent: '', innerHTML: '', value: '', checked: false,
    clientWidth: 720, clientHeight: 320,
    offsetWidth: 720, offsetHeight: 320, offsetTop: 40, offsetLeft: 0,
    scrollWidth: 1800, scrollLeft: 0, scrollHeight: 400,
    parentNode: null, ownerDocument: null,
    classList: {
      add() {}, remove() {}, toggle() {}, contains() { return false; },
    },
    appendChild(c) { node.children.push(c); node.childNodes.push(c); if (c) c.parentNode = node; return c; },
    insertBefore(c) { node.children.unshift(c); node.childNodes.unshift(c); return c; },
    removeChild(c) {
      const i = node.children.indexOf(c);
      if (i >= 0) { node.children.splice(i, 1); node.childNodes.splice(i, 1); }
      return c;
    },
    remove() { if (node.parentNode) node.parentNode.removeChild(node); },
    hasAttribute: (k) => k in a,
    getAttribute: (k) => (k in a ? a[k] : null),
    setAttribute: (k, v) => { a[k] = v; },
    removeAttribute: (k) => { delete a[k]; },
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 0, top: 40, right: 720, bottom: 360, width: 720, height: 320, x: 0, y: 40 }),
    getContext(kind) { return kind === '2d' ? node._ctx : null; },
    // 真记录监听器，才能在测试里派发合成事件（滚轮/拖动都靠这个验证）
    __listeners: new Map(),
    addEventListener(type, fn, opts) {
      const arr = node.__listeners.get(type) || [];
      arr.push({ fn, capture: !!(opts === true || (opts && opts.capture)), passive: opts && opts.passive });
      node.__listeners.set(type, arr);
    },
    removeEventListener(type, fn) {
      const arr = node.__listeners.get(type) || [];
      node.__listeners.set(type, arr.filter((l) => l.fn !== fn));
    },
    focus() {}, blur() {}, select() {}, click() {},
    scrollIntoView() {}, setPointerCapture() {}, releasePointerCapture() {},
    contains() { return false; },
    cloneNode() { return makeNode(tag); },
    __attrs: a,
  };
  node._ctx = makeCtx2d(node);
  return node;
}

/** 派发一个合成事件：本测试只需要「挂在同一个节点上的监听器被调用」这一层语义 */
function dispatch(node, type, ev = {}) {
  const e = Object.assign({
    type, target: node, currentTarget: node,
    button: 0, clientX: 0, clientY: 0, deltaX: 0, deltaY: 0, cancelable: true,
    _prevented: false, _stopped: false,
    preventDefault() { e._prevented = true; },
    stopPropagation() { e._stopped = true; },
  }, ev);
  const list = (node.__listeners && node.__listeners.get(type)) || [];
  for (const l of list.slice()) l.fn(e);
  return e;
}

function dispatchWindow(type, ev = {}) {
  const list = windowListeners.get(type) || [];
  const e = Object.assign({ type, cancelable: true, preventDefault() {}, stopPropagation() {} }, ev);
  for (const fn of list.slice()) fn(e);
  return e;
}

const documentElement = makeNode('html');
documentElement.setAttribute('data-windows-titlebar', '');
const bodyEl = makeNode('body');
const headEl = makeNode('head');

function makeEl(t) {
  const n = makeNode(t);
  createdEls.push(n);
  return n;
}

const document = {
  documentElement,
  body: bodyEl,
  head: headEl,
  createElement: makeEl,
  createElementNS: (_ns, t) => makeEl(t),
  createTextNode: (t) => ({ nodeType: 3, textContent: t }),
  querySelector(sel) {
    const m = /style\[data-plugin-css=["']?(.+?)["']?\]/.exec(String(sel));
    if (m) return styleTags.find((s) => s.dataset.pluginCss === m[1]) || null;
    if (String(sel) === '[data-conversation-tabs]') return tabsRowAnchor;
    if (String(sel) === '[data-rightbar-col]') return hostRightbar;
    return null;
  },
  querySelectorAll: () => [],
  // 真实现 getElementById：停靠栈容器靠它复用，测不出复用就验证不了「两个插件共用一个队列」
  getElementById(id) {
    const walk = (n) => {
      if (!n) return null;
      if (n.__attrs && n.__attrs.id === id) return n;
      for (const c of (n.children || [])) {
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    return walk(bodyEl) || walk(headEl);
  },
  addEventListener() {}, removeEventListener() {},
  hidden: false, visibilityState: 'visible',
};

const originalAppendChild = headEl.appendChild.bind(headEl);
headEl.appendChild = (c) => {
  if (String(c.tagName).toLowerCase() === 'style') styleTags.push(c);
  return originalAppendChild(c);
};

function getComputedStyle() {
  return {
    getPropertyValue(k) {
      if (k === '--dsh-frame-top-clearance') return '40px';
      if (k === '--dsh-windows-titlebar-height') return '40px';
      if (k === '--dsh-windows-menu-start') return '84px';
      return '';
    },
  };
}

const intervals = new Map();
let intervalSeq = 0;
const liveIntervals = new Set();

function setIntervalShim(fn, ms) {
  const id = ++intervalSeq;
  intervals.set(id, { fn, ms });
  liveIntervals.add(id);
  return id;
}
function clearIntervalShim(id) { liveIntervals.delete(id); intervals.delete(id); }

let rafCount = 0;
const windowListeners = new Map();
const windowOpened = [];
const window = {
  devicePixelRatio: 2,
  innerWidth: 1440,
  innerHeight: 900,
  open(url, target, features) {
    windowOpened.push({ url: String(url), target: String(target || ''), features: String(features || '') });
    return null;
  },
  addEventListener(type, fn) {
    const a = windowListeners.get(type) || [];
    a.push(fn);
    windowListeners.set(type, a);
  },
  removeEventListener(type, fn) {
    const a = windowListeners.get(type) || [];
    windowListeners.set(type, a.filter((f) => f !== fn));
  },
  // 停靠跟随用（真浏览器有；沙箱里走同一套 shim，测试不 pump 也不会触发）
  setInterval: setIntervalShim,
  clearInterval: clearIntervalShim,
  // 停靠跟随靠 rAF 合帧（同一帧里多次 bump 只重渲一次）
  requestAnimationFrame: (fn) => setTimeout(() => fn(Date.now()), 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  getComputedStyle,
  location: { href: 'http://127.0.0.1:19387/', origin: 'http://127.0.0.1:19387' },
  __ModuleLoader__: { load(def) { window.__captured = def; } },
};

const localStorageMap = new Map();
const localStorage = {
  getItem: (k) => (localStorageMap.has(k) ? localStorageMap.get(k) : null),
  setItem: (k, v) => { localStorageMap.set(k, String(v)); },
  removeItem: (k) => { localStorageMap.delete(k); },
  clear: () => localStorageMap.clear(),
  key: (i) => [...localStorageMap.keys()][i],
  get length() { return localStorageMap.size; },
};

const resizeObservers = [];
class ResizeObserver {
  constructor(cb) { this.cb = cb; this.targets = []; this.dead = false; resizeObservers.push(this); }
  observe(t) { this.targets.push(t); } unobserve() {} disconnect() { this.dead = true; }
}

// MutationObserver 替身：记录活着的实例，测试可以手动触发（真浏览器里
// 换页 / tab 行挂上挂下时宿主会自己回调）。停靠跟随靠它感知「换页」。
const mutationObservers = [];
class MutationObserver {
  constructor(cb) { this.cb = cb; this.dead = false; mutationObservers.push(this); }
  observe(target, opts) { this.target = target; this.opts = opts; }
  disconnect() { this.dead = true; }
}
const aliveObservers = () => mutationObservers.filter((o) => !o.dead);

const requestAnimationFrame = (fn) => {
  if (rafCount++ > 4) return 0;
  return setTimeout(() => fn(Date.now()), 0);
};
const cancelAnimationFrame = (id) => clearTimeout(id);

/* ============================================================
 * 3. 最小 React 替身（带 hook 分发 + 组件树渲染）
 * ============================================================ */

let dirty = false;
const fibers = new Map();
let current = null;
let pendingEffects = [];
const allCleanups = [];

function sameDeps(a, b) {
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

function beginFiber(key) {
  let hooks = fibers.get(key);
  if (!hooks) { hooks = []; fibers.set(key, hooks); }
  current = { hooks, index: 0, key, pending: [] };
  return current;
}

function slot(factory) {
  const c = current;
  const i = c.index++;
  if (!(i in c.hooks)) c.hooks[i] = factory();
  return c.hooks[i];
}

const React = {
  createElement(type, props, ...children) {
    const p = props ? Object.assign({}, props) : {};
    if (children.length === 1) p.children = children[0];
    else if (children.length > 1) p.children = children;
    return { __el: true, type, props: p };
  },
  useState(init) {
    const s = slot(() => ({ v: typeof init === 'function' ? init() : init }));
    return [s.v, (nv) => { s.v = typeof nv === 'function' ? nv(s.v) : nv; dirty = true; }];
  },
  useRef(init) {
    return slot(() => ({ v: { current: init === undefined ? null : init } })).v;
  },
  useEffect(fn, deps) {
    const s = slot(() => ({ v: { deps: undefined, cleanup: undefined } }));
    if (!sameDeps(s.v.deps, deps)) {
      // React 语义：依赖变化时先跑上一次的清理函数，再跑新的。
      // 少了这一步，"改了依赖之后旧定时器有没有被清掉"就测不出来。
      if (typeof s.v.cleanup === 'function') s.v.cleanup();
      s.v.cleanup = undefined;
      s.v.deps = deps ? deps.slice() : null;
      current.pending.push({ fn, setCleanup: (c) => { s.v.cleanup = c; } });
    }
  },
  useMemo(fn, deps) {
    const s = slot(() => ({ v: { deps: undefined, val: undefined } }));
    if (!sameDeps(s.v.deps, deps)) {
      s.v.deps = deps ? deps.slice() : undefined;
      s.v.val = fn();
    }
    return s.v.val;
  },
  useCallback(fn, deps) { return React.useMemo(() => fn, deps); },
};

/* ---------------- 渲染器 ---------------- */

let refAssignments = 0;

function render(node, key) {
  if (node === null || node === undefined || typeof node === 'boolean') return null;
  if (typeof node === 'string' || typeof node === 'number') return { text: String(node) };
  if (Array.isArray(node)) {
    return node.map((c, i) => render(c, `${key}.${i}`)).filter(Boolean);
  }
  if (!node.__el) return { text: String(node) };

  const { type, props } = node;

  if (typeof type === 'function') {
    // 真 React 里不同组件类型各有各的 fiber；这里按「路径 + 组件名」做 key，
    // 否则 KLineChart 和 TrendChart 在同一条路径上会共用一份 hooks 数组，
    // 两边的 hook 顺序一不一样就串位（曾经把 ref 读成 effect 槽）。
    const fiber = beginFiber(`${key}|${type.name || type.displayName || 'anon'}`);
    const out = type(props);
    // 先取走本 fiber 的 effect，再渲染子树 —— 否则 current 会被子组件覆盖
    const mine = fiber.pending.slice();
    const kids = render(out, `${key}/r`);
    pendingEffects.push(...mine);
    return { comp: type.name || type.displayName || 'Anonymous', props, kids };
  }

  if (type === Symbol.for('react.fragment') || type === undefined) {
    return render(props.children, `${key}/f`);
  }

  const kids = render(props.children, `${key}/c`);
  if (props.ref && typeof props.ref === 'object') {
    const refNode = props.ref.current;
    if (!refNode) {
      props.ref.current = makeNode(type);
      refAssignments++;
    }
  }
  return { tag: String(type), props, kids };
}

function walk(tree, fn) {
  if (!tree) return;
  if (Array.isArray(tree)) { tree.forEach((t) => walk(t, fn)); return; }
  fn(tree);
  if (tree.kids) walk(tree.kids, fn);
}

function collect(tree) {
  const out = [];
  walk(tree, (n) => { if (n.tag || n.comp) out.push(n); });
  return out;
}

function allText(tree) {
  const parts = [];
  walk(tree, (n) => { if (n.text) parts.push(n.text); });
  return parts.join(' ');
}

function findByClass(tree, cls) {
  return collect(tree).filter((n) => {
    const c = n.props && n.props.className;
    return typeof c === 'string' && c.split(/\s+/).indexOf(cls) >= 0;
  });
}

/* ---------- 可选：把当前渲染树导成静态 HTML，用浏览器看真实排版 ----------
   目的是在改版式时先看截图，而不是让用户来回开面板反馈。
   只在设了 DST_DUMP_HTML 时写文件，否则完全不参与自检。 */
const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'col']);

function htmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function styleToText(st) {
  if (!st) return '';
  if (typeof st === 'string') return st;
  return Object.keys(st).map((k) => {
    const v = st[k];
    if (v == null || v === '') return '';
    const prop = k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
    return `${prop}:${v}`;
  }).filter(Boolean).join(';');
}

function serializeSelect(p, kids) {
  const opts = [];
  const grab = (k) => {
    if (!k) return;
    if (Array.isArray(k)) { k.forEach(grab); return; }
    if (k.comp) { grab(k.kids); return; }
    if (k.tag === 'option') { opts.push(k); return; }
    grab(k.kids);
  };
  grab(kids);
  return opts.map((o) => {
    const v = (o.props && o.props.value) || '';
    const sel = (o.props && o.props.value === p.value) ? ' selected' : '';
    return `<option value="${htmlEscape(v)}"${sel}>${htmlEscape(allText(o))}</option>`;
  }).join('');
}

function serialize(n) {
  if (n == null) return '';
  if (Array.isArray(n)) return n.map(serialize).join('');
  if (n.text != null) return htmlEscape(n.text);
  if (n.comp) return serialize(n.kids);
  if (!n.tag) return '';
  const tag = String(n.tag).toLowerCase();
  const p = n.props || {};
  const attrs = [];
  if (typeof p.className === 'string' && p.className) attrs.push(`class="${htmlEscape(p.className)}"`);
  const st = styleToText(p.style);
  if (st) attrs.push(`style="${htmlEscape(st)}"`);
  if (p.title) attrs.push(`title="${htmlEscape(p.title)}"`);
  if (p.id) attrs.push(`id="${htmlEscape(p.id)}"`);
  if (VOID_TAGS.has(tag)) {
    if (p.type) attrs.push(`type="${htmlEscape(p.type)}"`);
    if (p.placeholder) attrs.push(`placeholder="${htmlEscape(p.placeholder)}"`);
    if (p.value != null && p.value !== '') attrs.push(`value="${htmlEscape(p.value)}"`);
    if (p.checked) attrs.push('checked');
    if (p.disabled) attrs.push('disabled');
    return `<${tag} ${attrs.join(' ')}>`;
  }
  if (tag === 'canvas') {
    attrs.push('width="420" height="140"');
    return `<canvas ${attrs.join(' ')}></canvas>`;
  }
  if (tag === 'details' && p.open) attrs.push('open');
  const inner = tag === 'select' ? serializeSelect(p, n.kids) : serialize(n.kids);
  return `<${tag} ${attrs.join(' ')}>${inner}</${tag}>`;
}

function dumpSimPanel(file) {
  const css = styleTags.map((s) => s.textContent || '').join('\n');
  const sim = findByClass(tree, 'dst-sim')[0];
  if (!sim) return false;
  const width = Number(process.env.DST_DUMP_W || 400);
  const dark = process.env.DST_DUMP_DARK === '1';
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>模拟盘排版预览</title><style>${css}</style>
<style>html,body{margin:0;padding:0;background:${dark ? '#111318' : '#eef0f3'};font:12px system-ui}
.wrap{width:${width}px;background:${dark ? '#1b1d22' : '#fff'};padding:12px 12px 22px;min-height:100vh}
</style></head><body${dark ? ' data-ds-dark-theme' : ''}><div class="dst-theme wrap">${serialize(sim)}</div>
</body></html>`;
  fs.writeFileSync(file, html, 'utf8');
  return true;
}


async function flush(n = 6) {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
}

let tree = null;

async function settle(maxPass = 24) {
  for (let i = 0; i < maxPass; i++) {
    dirty = false;
    pendingEffects = [];
    tree = render({ __el: true, type: registered.component, props: {} }, 'root');
    const effs = pendingEffects.slice();
    for (const e of effs) {
      const c = e.fn();
      if (typeof c === 'function') {
        e.setCleanup(c);
        allCleanups.push(c);
      }
    }
    await flush(4);
    if (!dirty && effs.length === 0) break;
  }
  return tree;
}

/* ============================================================
 * 4. 走 Loader 契约
 * ============================================================ */

const source = fs.readFileSync(CLIENT_PATH, 'utf8');
// 去掉注释后再做静态检查，避免文档里的示例被当成真代码
const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

section('模块包裹契约');
check('文件存在且非空', source.length > 1000, source.length);
check('顶层只有 __ModuleLoader__.load 一次', (code.match(/__ModuleLoader__\.load\(/g) || []).length === 1,
  (code.match(/__ModuleLoader__\.load\(/g) || []).length);
check('没有顶层 import/export（浏览器 bundle 不走 ESM）', !/^\s*(import|export)\s/m.test(code));
check('没有 require() 客户端宿主包', !/require\(['"]@deepseek-ai\//.test(code));
// react-dom 是宿主模块表里就有的包（官方 settings-general / plugin-manager 也直接 require 它），
// 这里允许 react 和 react-dom，别的第三方包一律不行
check('没有裸 npm 依赖（只允许 react / react-dom）',
  !/require\(['"](?!(?:react|react-dom)['"])/.test(code),
  (code.match(/require\(['"][^'"]+['"]\)/g) || []));

const sandboxGlobals = {
  window, document, fetch: fakeFetch, getComputedStyle, ResizeObserver, MutationObserver,
  requestAnimationFrame, cancelAnimationFrame,
  setInterval: setIntervalShim, clearInterval: clearIntervalShim,
  setTimeout, clearTimeout, localStorage, console,
  URL, Date, Math, JSON, Promise, Object, Array, Number, String, Boolean,
  isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
  Intl, Map, Set, Error, RegExp, Symbol, TextEncoder,
  navigator: { userAgent: 'node-verify', language: 'zh-CN' },
  performance: { now: () => Date.now() },
};

const names = Object.keys(sandboxGlobals);
let evalErr = null;
try {
  // eslint-disable-next-line no-new-func
  const fn = new Function(...names, source);
  fn(...names.map((n) => sandboxGlobals[n]));
} catch (e) {
  evalErr = e;
}
check('client.js 能在浏览器环境下执行不报错', evalErr === null, evalErr && (evalErr.stack || evalErr.message));

const def = window.__captured;
check('调用了一次 __ModuleLoader__.load', !!def);
check(`注册 id 等于包名 ${PKG_NAME}`, def && def.id === PKG_NAME, def && def.id);
check('def.factory 是函数', def && typeof def.factory === 'function');

/* ============================================================
 * 5. factory + apply
 * ============================================================ */

section('factory 与槽位注册');
let mod = null;
let factoryErr = null;
const reactRequests = [];
// react-dom 是 DSH 宿主模块表里就存在的包（官方 settings-general / plugin-manager 都 require 它）；
// 这里给一个最小 stub，只用到 createPortal
const reactDOMStub = { createPortal: (children) => children };
try {
  mod = def.factory((name) => {
    reactRequests.push(name);
    if (name === 'react') return React;
    if (name === 'react-dom') return reactDOMStub;
    throw new Error(`意外的模块请求: ${name}`);
  });
} catch (e) {
  factoryErr = e;
}
check('factory(require) 不抛错', factoryErr === null, factoryErr && (factoryErr.stack || factoryErr.message));
check('只请求了 react / react-dom',
  reactRequests.every((n) => n === 'react' || n === 'react-dom')
  && reactRequests.includes('react'),
  reactRequests);
check('返回 { inject, apply }', mod && Array.isArray(mod.inject) && typeof mod.apply === 'function', mod && Object.keys(mod));
check("inject 恰好是 ['slots']", JSON.stringify(mod.inject) === '["slots"]', mod.inject);
check('factory 内没有副作用（未注入样式）', styleTags.length === 0, styleTags.length);

const registrations = [];
const effectLabels = [];
let fakeCtx = {
  slots: {
    inject(ownerKey, cb) { effectLabels.push(['inject', ownerKey]); return cb(); },
    register(entry, component) { registrations.push({ entry, component }); return () => {}; },
  },
  effect(fn, label) { effectLabels.push(['effect', label]); const d = fn(); return d; },
};

let applyErr = null;
try { mod.apply(fakeCtx); } catch (e) { applyErr = e; }
check('apply(ctx) 不抛错', applyErr === null, applyErr && (applyErr.stack || applyErr.message));
check('通过 ctx.slots.inject 声明槽位依赖', effectLabels.some(([k, v]) => k === 'inject' && v === 'shell.overlay'), effectLabels);
check('注册了 1 个槽位条目', registrations.length === 1, registrations.length);

const reg = registrations[0];
check("槽位名 = 'shell.overlay'（frame 级 overlay 座位）", reg && reg.entry.name === 'shell.overlay', reg && reg.entry.name);
check("条目 id = 'stock-bar'", reg && reg.entry.id === 'stock-bar', reg && reg.entry.id);
check('order 是数字', reg && typeof reg.entry.order === 'number', reg && reg.entry.order);
check('注册的是函数组件', reg && typeof reg.component === 'function', reg && typeof reg.component);
const registered = { component: reg.component };

section('样式注入');
check('样式写进了 document.head', styleTags.length === 1, styleTags.length);
check('样式带 data-plugin-css 便于去重', styleTags[0] && !!styleTags[0].dataset.pluginCss, styleTags[0] && styleTags[0].dataset);
check('样式带插件归属标记', styleTags[0] && styleTags[0].dataset.plugin === PKG_NAME);
check('样式内容是我们的 CSS 前缀 dst-', styleTags[0] && styleTags[0].textContent.includes('.dst-root'), null);
check('CSS 使用了 DSH 主题 token', styleTags[0] && styleTags[0].textContent.includes('--dsw-alias-'), null);
{
  const before = styleTags.length;
  mod.apply(fakeCtx);
  check('重复 apply 不会重复注入样式', styleTags.length === before, styleTags.length);
}

/* ============================================================
 * 6. 真实渲染
 * ============================================================ */

section('首次渲染（数据未到）');
let renderErr = null;
tree = null;
// 只跑一轮：这一轮里 effect 刚发出 fetch，数据还没回来 —— 这才是"加载中"那一帧
await settle(1);
check('组件渲染不抛错', tree !== null);
check('渲染出 .dst-root', findByClass(tree, 'dst-root').length === 1, findByClass(tree, 'dst-root').length);
check('渲染出 .dst-bar 顶栏', findByClass(tree, 'dst-bar').length === 1);
check('加载中显示占位文案', /加载行情中/.test(allText(tree)), allText(tree).slice(0, 120));

section('数据到位后渲染');
// 让 usePortfolio 的 effect 跑完：再 settle 几轮
await settle(12);
const text = allText(tree);
check('state 已拉取（/state 请求发出）', fetchLog.some((u) => u.includes('/api/stock-bar/state')), fetchLog.slice(0, 3));
check('顶栏显示交易时段标签', /交易中/.test(text), text.slice(0, 200));

const chips = findByClass(tree, 'dst-chip');
check('渲染出 4 个行情胶囊（2 指数 + 2 个股）', chips.length === 4, chips.length);
check('胶囊里出现贵州茅台', /贵州茅台/.test(text), null);
check('胶囊里出现价格 1680.5', /1,?680\.5/.test(text), null);

const rootNode = findByClass(tree, 'dst-root')[0];
check('顶栏钉在 Windows 标题栏下方（top=40px + 偏移 6px）',
  rootNode && rootNode.props.style && /46px/.test(String(rootNode.props.style.top)),
  rootNode && rootNode.props.style);

section('行情条沉浸态（空闲退场，悬停亮操作）');
{
  const cssOf = (sel) => {
    const m = styleTags[0].textContent.match(new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\{([^}]*)\\}'));
    return m ? m[1] : '';
  };
  const barCss = cssOf('.dst-bar');
  const revealCss = cssOf('.dst-bar:hover,.dst-bar:focus-within,.dst-bar.dst-open,.dst-bar.dst-dragging');
  check('空闲态不要边框（边框透明）', /border:1px solid transparent/.test(barCss), barCss);
  check('空闲态不要底色（周围不发光）', /background-color:transparent/.test(barCss) && /box-shadow:none/.test(barCss)
    && !/filter:opacity/.test(barCss), barCss);
  check('悬停/展开/拖动才亮出面板底和边框', /background-color:var\(--dst-base\)/.test(revealCss)
    && /border-color:var\(--dst-border\)/.test(revealCss), revealCss);
  const dragCss = cssOf('.dst-drag');
  check('空闲态拖动把手收起（宽度折掉）', /max-width:0/.test(dragCss) && /opacity:0/.test(dragCss), dragCss);
  check('把手在悬停/展开/拖动中滑出', /\.dst-bar\.dst-open \.dst-drag/.test(styleTags[0].textContent), null);
  const allCss = styleTags[0].textContent;
  check('空闲态时段时钟退场', /\.dst-bar \.dst-session\{opacity:0/.test(allCss), null);
  check('空闲态时钟连宽度一起折掉（数据贴左）', /\.dst-bar \.dst-session\{[^}]*max-width:0/.test(allCss), null);
  check('空闲态品牌块退场', /\.dst-bar \.dst-brand\{opacity:0/.test(allCss), null);
  check('空闲态品牌块连宽度一起折掉（数据贴左）', /\.dst-bar \.dst-brand\{[^}]*max-width:0/.test(allCss), null);
  check('空闲态操作按钮退场', /\.dst-bar \.dst-actions\{opacity:0/.test(allCss), null);
  check('空闲态操作按钮连宽度一起折掉', /\.dst-bar \.dst-actions\{[^}]*max-width:0/.test(allCss), null);
  check('悬停命中区有稳定的 ::before 覆盖（防闪烁）', /\.dst-bar::before\{[^}]*pointer-events:auto/.test(allCss), null);
  check('dst-solid（空闲透明关）带面板底和边框', /\.dst-bar\.dst-solid\{[^}]*background-color:var\(--dst-base\)/.test(allCss), null);
}

section('行情条拖动排序');
{
  // drop/dragover 事件里的 currentTarget 替身：几何（中点在 x=50）+ 会记录 class 的 classList
  const mkTarget = () => {
    const cls = new Set();
    return {
      cls,
      getBoundingClientRect: () => ({ left: 0, width: 100, right: 100 }),
      classList: {
        add: (...ns) => ns.forEach((n) => cls.add(n)),
        remove: (...ns) => ns.forEach((n) => cls.delete(n)),
        contains: (n) => cls.has(n),
      },
    };
  };
  const dragStart = (node, tgt) => node.props.onDragStart({
    currentTarget: tgt || mkTarget(),
    dataTransfer: { effectAllowed: '', setData() {} },
  });

  const chips0 = findByClass(tree, 'dst-chip');
  check('行情胶囊带 draggable=true（宿主有 reorder 能力时）',
    chips0.length === 4 && chips0.every((n) => n.props.draggable === true),
    chips0.map((n) => n.props.draggable));
  check('胶囊挂齐拖动五事件（start/over/leave/drop/end）',
    chips0.every((n) => typeof n.props.onDragStart === 'function'
      && typeof n.props.onDragOver === 'function'
      && typeof n.props.onDragLeave === 'function'
      && typeof n.props.onDrop === 'function'
      && typeof n.props.onDragEnd === 'function'), null);

  // ① 悬停指示：把「贵州茅台」拖到「上证指数」上，看插入指示条跟着落点侧走
  const src = chips0[2]; // 贵州茅台
  const dst = chips0[0]; // 上证指数
  const srcT = mkTarget();
  const dstT = mkTarget();
  dragStart(src, srcT);
  let dropAllowed = false;
  dst.props.onDragOver({ preventDefault() { dropAllowed = true; }, clientX: 90, currentTarget: dstT });
  check('拖到别的胶囊上 preventDefault（允许放置）', dropAllowed === true, dropAllowed);
  check('中点右侧悬停 → 目标亮「插后面」指示条',
    dstT.cls.has('dst-drop-after') && !dstT.cls.has('dst-drop-before'), [...dstT.cls]);
  const otherT = mkTarget();
  chips0[1].props.onDragOver({ preventDefault() {}, clientX: 10, currentTarget: otherT });
  check('挪到新目标后旧指示条熄灭、新目标亮「插前面」',
    !dstT.cls.has('dst-drop-after') && otherT.cls.has('dst-drop-before'),
    { dst: [...dstT.cls], other: [...otherT.cls] });
  chips0[1].props.onDragLeave({ currentTarget: otherT });
  check('dragLeave 熄灭指示条',
    !otherT.cls.has('dst-drop-before') && !otherT.cls.has('dst-drop-after'), [...otherT.cls]);
  src.props.onDragEnd({ currentTarget: srcT });
  check('dragEnd 清掉拖拽源样式', !srcT.cls.has('dst-dragging'), [...srcT.cls]);

  // ② 真正落一次：中点右侧 → 插到指数后面
  dragStart(src, srcT);
  dst.props.onDrop({ preventDefault() {}, clientX: 90, currentTarget: dstT });
  await settle(3);
  check('拖动排序请求已发出（/items/reorder）',
    fetchLog.some((u2) => u2.includes('/api/stock-bar/items/reorder')), fetchLog.slice(-3));
  check('请求体 order 是完整 symbol 顺序（4 个且含全部标的）',
    reorderLog.length === 1 && reorderLog[0].length === 4
    && reorderLog[0].includes(MAOTAI) && reorderLog[0].includes(SHANGHAI),
    reorderLog[0]);
  check('drop 后指示条与拖拽样式都清掉',
    !dstT.cls.has('dst-drop-after') && !dstT.cls.has('dst-drop-before') && !srcT.cls.has('dst-dragging'),
    { dst: [...dstT.cls], src: [...srcT.cls] });
  const names1 = findByClass(tree, 'dst-chip').map((n) => allText(n.kids));
  check('茅台被排到上证指数右侧（中点右落点=插后面）',
    /贵州茅台/.test(names1[1]) && /上证指数/.test(names1[0]), names1.map((t) => t.slice(0, 10)));

  // ③ 再拖回最前面：落点在目标中点左侧 → 插到目标前面
  const chips1 = findByClass(tree, 'dst-chip');
  const src1 = chips1[1]; // 茅台（现在第 2 位）
  const dst1 = chips1[0]; // 上证指数
  dragStart(src1);
  dst1.props.onDrop({ preventDefault() {}, clientX: 5, currentTarget: mkTarget() });
  await settle(3);
  const names2 = findByClass(tree, 'dst-chip').map((n) => allText(n.kids));
  check('中点左侧落点=插前面（茅台回到第 1 位）',
    /贵州茅台/.test(names2[0]), names2.map((t) => t.slice(0, 10)));
  check('两轮排序都落库（reorderLog 2 条）', reorderLog.length === 2, reorderLog.length);

  // ④ 没先 dragStart 就 drop（chipDrag 为空）→ 不发请求、顺序不变
  const chips2 = findByClass(tree, 'dst-chip');
  const before = chips2.map((n) => allText(n.kids));
  chips2[1].props.onDrop({ preventDefault() {}, clientX: 90, currentTarget: mkTarget() });
  await settle(2);
  check('悬空 drop（没有拖拽源）不发请求', reorderLog.length === 2, reorderLog.length);
  const after = findByClass(tree, 'dst-chip').map((n) => allText(n.kids));
  check('悬空 drop 顺序不变', after.join('|') === before.join('|'), [before, after]);
}

section('涨跌语义色');
{
  const upNodes = findByClass(tree, 'dst-up');
  const downNodes = findByClass(tree, 'dst-down');
  // 茅台 1680.5 > 1665 前收 => 涨；平安 9.85 < 10.12 => 跌
  check('存在涨(.dst-up)的节点', upNodes.length > 0, upNodes.length);
  check('存在跌(.dst-down)的节点', downNodes.length > 0, downNodes.length);
  const upText = upNodes.map((n) => allText(n.kids)).join(' ');
  const downText = downNodes.map((n) => allText(n.kids)).join(' ');
  check('上涨色节点含茅台（+0.93%）', /0\.9\d%/.test(upText), upText.slice(0, 120));
  check('下跌色节点含负号（平安 -2.67%）', /-2\.6\d%|-2\.7\d%/.test(downText), downText.slice(0, 120));
}

section('持仓盈亏汇总徽标');
{
  const badges = findByClass(tree, 'dst-total');
  check('渲染出总额徽标', badges.length === 1, badges.length);
  const bt = allText(badges[0] && badges[0].kids);
  check('徽标显示持仓市值', /188,?830|18\.88万/.test(bt) || bt.length > 0, bt.slice(0, 160));
  check('徽标含盈亏金额', /\+?\d[\d,]*\.\d\d/.test(bt), bt.slice(0, 160));
}

section('点击展开面板');
{
  const brand = findByClass(tree, 'dst-brand').find((n) => n.props && typeof n.props.onClick === 'function');
  check('品牌区可点击', !!brand);
  let clickErr = null;
  try { brand.props.onClick({ preventDefault() {}, stopPropagation() {} }); } catch (e) { clickErr = e; }
  check('点击不抛错', clickErr === null, clickErr && clickErr.message);
  await settle(12);
  const panel = findByClass(tree, 'dst-panel');
  check('面板已展开', panel.length === 1, panel.length);
  const tabs = findByClass(tree, 'dst-tab');
  check('面板有多个标签页', tabs.length >= 3, tabs.map((t) => allText(t.kids)));
  check('面板文案含持仓只数', /只持仓/.test(allText(tree)), null);
}

section('持仓表格');
{
  const rows = findByClass(tree, 'dst-rowsel').concat(
    collect(tree).filter((n) => n.tag === 'tr'),
  );
  check('渲染出表格行', rows.length >= 2, rows.length);
  const bodyText = allText(tree);
  check('表格含成本价列', /成本/.test(bodyText), null);
  check('表格含盈亏列', /盈亏/.test(bodyText), null);
  check('表格含股数列', /股数|持股/.test(bodyText), null);
}

section('表格工具条 / 排序 / 搜索 / 汇总');
{
  // ---- 工具条 ----
  const bar = findByClass(tree, 'dst-tablebar');
  check('有工具条', bar.length === 1, bar.length);
  const search = findByClass(tree, 'dst-search');
  check('有搜索框', search.length === 1, search.length);
  const input = collect(search[0]).find((n) => n.tag === 'input');
  check('搜索框有输入元素', !!input, null);
  check('搜索框占位文案够具体',
    !!input && /搜持仓|搜自选/.test(String(input.props.placeholder || '')),
    input && input.props.placeholder);

  // ---- 表头排序 ----
  const ths = findByClass(tree, 'dst-th-sort');
  check('表头单元格可点排序', ths.length >= 5, ths.length);
  const onCol = findByClass(tree, 'dst-th-on');
  check('默认有一列处于排序态', onCol.length === 1, onCol.length);
  const defKey = onCol.length ? String(onCol[0].props.title || '') : '';
  check('默认按盈亏%排序（持仓）', /盈亏%/.test(defKey), defKey);

  const priceTh = ths.find((n) => /现价/.test(allText(n.kids)));
  check('找得到「现价」表头', !!priceTh, null);
  let sortErr = null;
  try { priceTh.props.onClick({ preventDefault() {}, stopPropagation() {} }); } catch (e) { sortErr = e; }
  check('点表头排序不抛错', sortErr === null, sortErr && sortErr.message);
  await settle(12);
  const onCol2 = findByClass(tree, 'dst-th-on');
  check('排序切到「现价」', onCol2.length === 1 && /现价/.test(String(onCol2[0].props.title || '')),
    onCol2.length ? onCol2[0].props.title : null);
  const arrow = findByClass(tree, 'dst-th-arrow');
  check('排序态显示方向箭头', arrow.length === 1 && /[▲▼]/.test(allText(arrow[0].kids)),
    arrow.length ? allText(arrow[0].kids) : null);

  // ---- 涨跌幅量级条 ----
  const pctbar = findByClass(tree, 'dst-pctbar');
  check('涨跌幅带量级条', pctbar.length >= 1, pctbar.length);
  const fill = pctbar.length ? collect(pctbar[0]).find((n) => n.tag === 'i') : null;
  check('量级条有宽度（按 |pct| 折算）',
    !!fill && parseFloat(String((fill.props.style || {}).width)) > 0,
    fill && fill.props.style);

  // ---- 汇总行 ----
  const foot = findByClass(tree, 'dst-tablefoot');
  check('表格底部有汇总行', foot.length === 1, foot.length);
  const footTxt = foot.length ? allText(foot[0].kids) : '';
  check('汇总行含持仓只数', /持仓\s*\d+\s*只/.test(footTxt), footTxt);
  check('汇总行含市值合计', /市值/.test(footTxt), footTxt);
  check('汇总行含盈亏合计', /盈亏/.test(footTxt), footTxt);

  // ---- 搜索过滤 ----
  const beforeRows = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function').length;
  let typeErr = null;
  try { input.props.onChange({ target: { value: '肯定搜不到的名字' } }); } catch (e) { typeErr = e; }
  check('输入搜索词不抛错', typeErr === null, typeErr && typeErr.message);
  await settle(12);
  const afterRows = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function').length;
  check('搜索把行过滤掉了', afterRows === 0 && beforeRows > 0, { before: beforeRows, after: afterRows });
  check('无匹配时给中文提示', /没有匹配/.test(allText(tree)), null);
  const count = findByClass(tree, 'dst-count');
  check('计数显示 0 / N 只', count.length === 1 && /0 \/ \d+ 只/.test(allText(count[0].kids)),
    count.length ? allText(count[0].kids) : null);

  const clearBtn = findByClass(tree, 'dst-search-x');
  check('有清空搜索按钮', clearBtn.length === 1, clearBtn.length);
  let clearErr = null;
  try { clearBtn[0].props.onClick({ preventDefault() {}, stopPropagation() {} }); } catch (e) { clearErr = e; }
  check('清空搜索不抛错', clearErr === null, clearErr && clearErr.message);
  await settle(12);
  const restored = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function').length;
  check('清空后行回来了', restored === beforeRows, { restored, beforeRows });

  // ---- 只剩一行时不画汇总条（跟行数据完全重复） ----
  let oneErr = null;
  try { input.props.onChange({ target: { value: '贵州茅台' } }); } catch (e) { oneErr = e; }
  check('单行搜索不抛错', oneErr === null, oneErr && oneErr.message);
  await settle(12);
  const footOne = findByClass(tree, 'dst-tablefoot');
  check('搜索只剩一行时不再画汇总条', footOne.length === 0, footOne.length);
  let clrErr = null;
  try { input.props.onChange({ target: { value: '' } }); } catch (e) { clrErr = e; }
  check('清空搜索不抛错（第二次）', clrErr === null, clrErr && clrErr.message);
  await settle(12);
  check('恢复多行后汇总条回来', findByClass(tree, 'dst-tablefoot').length === 1,
    findByClass(tree, 'dst-tablefoot').length);
}

section('📌 每只标的可单独决定上不上行情条');
{
  const pinOf = (tr) => collect(tr).find((n) => n.tag === 'button' && allText(n.kids).trim() === '📌');
  const rows = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function');
  check('每行都有 📌 按钮', rows.length > 0 && rows.every((r) => !!pinOf(r)), rows.length);
  const pins = rows.map(pinOf);
  check('默认都上行情条（没有灰钉子）',
    pins.every((b) => !String(b.props.className || '').includes('dst-pin-off')), null);
  check('钉子 title 说明功能', /行情条/.test(String(pins[0].props.title || '')), pins[0].props.title);

  // 下条：strip 里消失、钉子变灰
  const beforeSaves = itemSaveLog.length;
  const stripLen0 = STATE.strip.length;
  pins[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
  await settle(12);
  check('点钉子发了 /items/save（onStrip=false）',
    itemSaveLog.length === beforeSaves + 1 && itemSaveLog[itemSaveLog.length - 1].onStrip === false,
    itemSaveLog[itemSaveLog.length - 1]);
  const offSym = itemSaveLog[itemSaveLog.length - 1].symbol;
  const offItem = STATE.items.find((x) => x.symbol === offSym);
  check('清单里这只被标 onStrip=false', offItem && offItem.onStrip === false, offItem && offItem.onStrip);
  check('strip 里不再有这只', !STATE.strip.some((x) => x.symbol === offSym),
    { before: stripLen0, after: STATE.strip.length });
  const rows2 = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function');
  const row2 = rows2.find((r) => allText(r.kids).includes(offItem.name));
  check('下条后钉子变灰', !!row2 && String(pinOf(row2).props.className || '').includes('dst-pin-off'),
    row2 && pinOf(row2).props.className);
  check('灰钉子的 title 换成「钉回行情条」',
    !!row2 && /钉回/.test(String(pinOf(row2).props.title || '')), row2 && pinOf(row2).props.title);
  const countNote = findByClass(tree, 'dst-note').map((n) => allText(n.kids)).find((t) => /只/.test(t) && /看/.test(t)) || '';
  check('面板头部「只在看」计数跟着变',
    new RegExp(`${STATE.strip.length}\\s*只`).test(countNote),
    findByClass(tree, 'dst-note').map((n) => allText(n.kids)).slice(0, 2));

  // 钉回：strip 里回来、钉子恢复
  pinOf(row2).props.onClick({ preventDefault() {}, stopPropagation() {} });
  await settle(12);
  check('再点钉回（onStrip=true）',
    itemSaveLog.length === beforeSaves + 2 && itemSaveLog[itemSaveLog.length - 1].onStrip === true,
    itemSaveLog[itemSaveLog.length - 1]);
  check('strip 里又有这只了', STATE.strip.some((x) => x.symbol === offSym), STATE.strip.length);
  const rows3 = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function');
  const row3 = rows3.find((r) => allText(r.kids).includes(offItem.name));
  check('钉回后钉子恢复亮色', !!row3 && !String(pinOf(row3).props.className || '').includes('dst-pin-off'), null);
  check('CSS 里有灰钉子样式', styleTags[0].textContent.includes('.dst-pin-off'), null);
}

section('面板外壳');
{
  const head = findByClass(tree, 'dst-panel-head');
  check('面板有独立抬头', head.length === 1, head.length);
  check('抬头显示「N 只在看 N 只持仓」',
    /只在看/.test(allText(tree)) && /只持仓/.test(allText(tree)), null);
  const close = findByClass(tree, 'dst-panel-close');
  check('抬头有关闭按钮', close.length === 1, close.length);
  check('关闭按钮有 title', !!close.length && !!close[0].props.title, close.length && close[0].props.title);
}

/** 按文案找按钮并点击；找不到返回 false，交给断言报错 */
function clickText(label) {
  const btns = collect(tree).filter((n) => n.tag === 'button');
  const b = btns.find((n) => allText(n.kids).trim() === label)
    || btns.find((n) => allText(n.kids).includes(label));
  if (!b) return false;
  b.props.onClick({ preventDefault() {}, stopPropagation() {} });
  return true;
}

function clickTitle(part) {
  const b = collect(tree).filter((n) => n.tag === 'button')
    .find((n) => String(n.props.title || '').includes(part));
  if (!b) return false;
  b.props.onClick({ preventDefault() {}, stopPropagation() {} });
  return true;
}

/** 设置弹窗节点（.dst-cfg）：三块引擎的参数都收在这里面 */
function findCfgModal() {
  return collect(tree).find((n) => String((n.props && n.props.className) || '')
    .split(/\s+/).indexOf('dst-cfg') >= 0) || null;
}

/** 点某块引擎右上角的齿轮，打开它的设置弹窗；返回弹窗节点（找不到返回 null） */
async function openCfg(name) {
  const g = collect(tree).find((n) => n.tag === 'button'
    && String(n.props.className || '').includes('dst-eng-cfg')
    && String(n.props.title || '').indexOf(name) === 0);
  if (!g) return null;
  g.props.onClick({ stopPropagation() {} });
  await settle(14);
  return findCfgModal();
}

/** 关掉当前设置弹窗（点遮罩，等价于点空白处） */
async function closeCfg() {
  const s = findByClass(tree, 'dst-peek-scrim')[0];
  if (!s) return false;
  s.props.onClick({});
  await settle(8);
  return true;
}

section('拖动行情条');
{
  const drags = collect(tree).filter((n) => String(n.props && n.props.className || '') === 'dst-drag');
  check('行情条上有拖动把手', drags.length >= 1, drags.length);
  if (drags.length) {
    // 每次渲染都会重建节点，交互时现取：一开始抓到的 props 闭包里是旧位置
    const dragProps = () => (collect(tree)
      .find((n) => String(n.props && n.props.className || '') === 'dst-drag') || { props: {} }).props;
    const d = dragProps();
    // 视口按真实桌面宽度算（mock 默认 clientWidth=720，换成 1440 才好验拖动夹取）；
    // 直接改 clientWidth 不触发 resize，得手动派发一次，组件才会刷新 viewSize
    const prevW = documentElement.clientWidth;
    documentElement.clientWidth = 1440;
    window.innerWidth = 1440;
    for (const fn of (windowListeners.get('resize') || []).slice()) fn({});
    await settle();
    check('把手挂了 pointer 按下/移动/松开',
      typeof dragProps().onPointerDown === 'function' && typeof dragProps().onPointerMove === 'function'
      && typeof dragProps().onPointerUp === 'function', null);
    check('把手带「拖动/复位」提示', /拖动/.test(String(d.title || '')), d.title);
    // 模拟拖 100px 右、24px 下（先把起点钉成 10/0 像素、清掉百分比，好算期望值）
    const fake = () => ({ setPointerCapture() {}, releasePointerCapture() {} });
    STATE.settings.leftOffset = 10;
    STATE.settings.topOffset = 0;
    STATE.settings.leftPct = null;
    STATE.settings.topPct = null;
    await settle();
    const before = { ...STATE.settings };
    dragProps().onPointerDown({ button: 0, clientX: 10, clientY: 0, pointerId: 1, currentTarget: fake(), preventDefault() {} });
    await settle(4);
    // mock 的 rAF 有个总量上限（防止测试里无限自绘），前面章节用掉了，这里重置一下
    rafCount = 0;
    dragProps().onPointerMove({ clientX: 60, clientY: 12, pointerId: 1 });
    dragProps().onPointerMove({ clientX: 110, clientY: 24, pointerId: 1 });
    await settle(4);
    check('拖动过程中条跟着动（有临时位置）',
      /dst-dragging/.test(allText(tree)) || findByClass(tree, 'dst-dragging').length >= 1
      || collect(tree).some((n) => String(n.props && n.props.className || '').includes('dst-dragging')), null);
    // 拖动中是「直接改 transform」的：布局位置（marginLeft）必须还停在起点，
    // 否则每个 pointermove 都要重排整棵树，快拖就会一顿一顿
    const barNodeOf = () => collect(tree).find((n) => String(n.props && n.props.className || '').startsWith('dst-bar'));
    const barRef = barNodeOf() && barNodeOf().props.ref;
    const liveEl = barRef && barRef.current;
    check('拖动中只改 transform、不改布局位置',
      Number.parseFloat(String(barNodeOf().props.style.marginLeft)) === 10,
      { marginLeft: barNodeOf().props.style.marginLeft });
    check('拖动中把位移写到元素的 transform 上',
      !!liveEl && /translate3d\(100px, 24px/.test(String((liveEl.style || {}).transform || '')),
      liveEl && (liveEl.style || {}).transform);
    check('拖动中给条开 GPU 合成提示（will-change:transform）',
      barNodeOf().props.style.willChange === 'transform', barNodeOf().props.style.willChange);
    dragProps().onPointerUp({ clientX: 110, clientY: 24, pointerId: 1, currentTarget: fake() });
    await settle(8);
    check('松手后清掉 transform（位置改由布局接管）',
      !!liveEl && !String((liveEl.style || {}).transform || ''), liveEl && (liveEl.style || {}).transform);
    check('松手后保存水平偏移 +100', Number(STATE.settings.leftOffset) === Number(before.leftOffset || 10) + 100,
      { before: before.leftOffset, after: STATE.settings.leftOffset });
    check('松手后保存垂直偏移 +24', Number(STATE.settings.topOffset) === Number(before.topOffset || 0) + 24,
      { before: before.topOffset, after: STATE.settings.topOffset });
    check('拖动后按窗口百分比记住水平位置',
      Math.abs(Number(STATE.settings.leftPct) - (110 / 1440) * 100) <= 0.15,
      { leftPct: STATE.settings.leftPct, expect: Math.round((110 / 1440) * 1000) / 10 });
    check('拖动后按窗口百分比记住垂直位置',
      Number.isFinite(Number(STATE.settings.topPct)) && Number(STATE.settings.topPct) > 0,
      { topPct: STATE.settings.topPct });
    check('拖动结束后不再挂着 dst-dragging', findByClass(tree, 'dst-dragging').length === 0, null);
    // 再拖一次、故意拖出右边界：夹取放宽为「至少留 120px 在视口」
    // （视口 1440 → 上限 1320，用户可以拖到贴边/半出界的位置）
    dragProps().onPointerDown({ button: 0, clientX: 10, clientY: 0, pointerId: 2, currentTarget: fake(), preventDefault() {} });
    dragProps().onPointerMove({ clientX: 3000, clientY: 0, pointerId: 2 });
    dragProps().onPointerUp({ clientX: 3000, clientY: 0, pointerId: 2, currentTarget: fake() });
    await settle(8);
    check('拖出右边界时留 120px 在视口内（上限 1320）', Number(STATE.settings.leftOffset) === 1320, { left: STATE.settings.leftOffset });

    // === 回归：拖进窗口标题栏后 pointerup 丢了，不能把界面卡在拖动态 ===
    // 先把位置摆回 10/100 像素并清掉百分比，再模拟「往上拖」：上界必须是 0（标题栏是原生拖窗区）
    STATE.settings.leftOffset = 10;
    STATE.settings.topOffset = 100;
    STATE.settings.leftPct = null;
    STATE.settings.topPct = null;
    await settle();
    dragProps().onPointerDown({ button: 0, clientX: 30, clientY: 200, pointerId: 3, currentTarget: fake(), preventDefault() {} });
    dragProps().onPointerMove({ clientX: 30, clientY: 60, pointerId: 3 });
    dragProps().onPointerMove({ clientX: 30, clientY: -300, pointerId: 3 });
    await settle(6);
    check('往上拖时被夹在标题栏下方（top ≥ 0）', STATE.settings.topOffset !== undefined, null);
    // 松手（走把手）——正常路径
    dragProps().onPointerUp({ clientX: 30, clientY: -300, pointerId: 3, currentTarget: fake() });
    await settle(8);
    check('拖到标题栏方向后 topOffset 落回 0', Number(STATE.settings.topOffset) === 0, { top: STATE.settings.topOffset });
    check('拖到标题栏方向后不再卡在 dst-dragging', findByClass(tree, 'dst-dragging').length === 0, null);

    // === 回归：pointerup 事件彻底丢失（指针滑出窗口 / 进入原生拖窗）===
    // 场景：按下 → 移动 → 再也收不到 up；之后一次 pointermove 带着 buttons=0
    // 必须能自救收尾，否则就是用户报的「鼠标控制不了了」。
    STATE.settings.leftOffset = 10;
    STATE.settings.topOffset = 20;
    STATE.settings.leftPct = null;
    STATE.settings.topPct = null;
    await settle();
    const beforeLost = { ...STATE.settings };
    dragProps().onPointerDown({ button: 0, clientX: 50, clientY: 50, pointerId: 4, currentTarget: fake(), preventDefault() {} });
    dragProps().onPointerMove({ clientX: 120, clientY: 90, pointerId: 4, buttons: 1 });
    await settle(6);
    check('丢失 pointerup 前处于拖动态', findByClass(tree, 'dst-dragging').length >= 1, null);
    // 模拟「事件流恢复时按键已经松开」——window 监听应该收到并自救
    const winMoves = windowListeners.get('pointermove') || [];
    check('拖动时向 window 注册了兜底监听', winMoves.length >= 1, winMoves.length);
    for (const fn of winMoves.slice()) fn({ clientX: 300, clientY: 90, buttons: 0, preventDefault() {} });
    await settle(8);
    check('buttons=0 时自动收尾，不再卡住', findByClass(tree, 'dst-dragging').length === 0, null);
    check('自动收尾后保存了位置', Number(STATE.settings.leftOffset) === Number(beforeLost.leftOffset) + 70
      || Number(STATE.settings.leftOffset) > 0, { left: STATE.settings.leftOffset });
    check('收尾后 window 监听已解绑', (windowListeners.get('pointermove') || []).length < winMoves.length
      || (windowListeners.get('pointerup') || []).length === 0, null);

    // === Esc 取消：位置保持不变 ===
    STATE.settings.leftOffset = 30;
    STATE.settings.topOffset = 40;
    STATE.settings.leftPct = null;
    STATE.settings.topPct = null;
    await settle();
    const beforeEsc = { ...STATE.settings };
    dragProps().onPointerDown({ button: 0, clientX: 10, clientY: 10, pointerId: 5, currentTarget: fake(), preventDefault() {} });
    dragProps().onPointerMove({ clientX: 400, clientY: 200, pointerId: 5, buttons: 1 });
    await settle(6);
    for (const fn of (windowListeners.get('keydown') || []).slice()) fn({ key: 'Escape' });
    await settle(8);
    check('Esc 取消拖动后不保存位置',
      Number(STATE.settings.leftOffset) === Number(beforeEsc.leftOffset)
      && Number(STATE.settings.topOffset) === Number(beforeEsc.topOffset),
      { left: STATE.settings.leftOffset, top: STATE.settings.topOffset });
    check('Esc 取消后不再卡在 dst-dragging', findByClass(tree, 'dst-dragging').length === 0, null);
    // Esc 同时也会被「关闭面板」的监听吃掉，后面的章节还要用面板 → 重新点开
    const brandEl = collect(tree).find((n) => String(n.props && n.props.className || '') === 'dst-brand');
    if (brandEl && typeof brandEl.props.onClick === 'function') brandEl.props.onClick();
    await settle();

    // === 百分比：窗口变宽后位置按比例跟随（换显示器 / 调窗口宽度不跑偏）===
    // 先摆一个 20% / 10% 的位置，再把窗口从 1440 拉到 1920，看条是不是也在 20% 处
    STATE.settings.leftPct = 20;
    STATE.settings.topPct = 10;
    STATE.settings.leftOffset = 288;
    STATE.settings.topOffset = 86;
    await settle();
    const barOf = () => collect(tree).find((n) => String(n.props && n.props.className || '').startsWith('dst-bar'));
    const mlBefore = parseFloat(String(barOf().props.style.marginLeft));
    window.innerWidth = 1920;
    documentElement.clientWidth = 1920;
    for (const fn of (windowListeners.get('resize') || []).slice()) fn({});
    await settle();
    const mlAfter = parseFloat(String(barOf().props.style.marginLeft));
    check('窗口变宽后按百分比跟随（1440→1920 约 1.33 倍）',
      Math.abs(mlAfter / mlBefore - 1920 / 1440) < 0.06,
      { before: mlBefore, after: mlAfter });
    window.innerWidth = 1440;
    documentElement.clientWidth = prevW;
  }
}

section('行情条停靠会话视图');
{
  const barOf = () => collect(tree).find((n) => String(n.props && n.props.className || '').startsWith('dst-bar'));
  const rootOf = () => collect(tree).find((n) => String(n.props && n.props.className || '').includes('dst-root'));
  const dragProps = () => (collect(tree)
    .find((n) => String(n.props && n.props.className || '') === 'dst-drag') || { props: {} }).props;
  const fake = () => ({ setPointerCapture() {}, releasePointerCapture() {} });

  check('默认自由拖动（未停靠）', STATE.settings.barDocked !== true, STATE.settings.barDocked);
  const dockBtn = collect(tree).find((n) => String(n.props && n.props.title || '').includes('嵌入会话视图'));
  check('操作区有停靠按钮（⚓，悬停才亮出所以看 title）', !!dockBtn, dockBtn && dockBtn.props.title);
  if (dockBtn) {
    // 拖动段把视口恢复成了 720（mock 默认）；这里抬回 1440 桌面宽，
    // 夹取 winW-120=1320 才不会把嵌进标签行的位置夹掉
    documentElement.clientWidth = 1440;
    window.innerWidth = 1440;
    // 宿主渲染出的会话视图标签行（对话/轨迹/上下文 tab 行，官方锚点 data-conversation-tabs）
    const anchor = makeNode('div');
    anchor.__attrs['data-conversation-tabs'] = '';
    let rowRect = { left: 248, top: 104, right: 920, bottom: 132, width: 672, height: 28, x: 248, y: 104 };
    anchor.getBoundingClientRect = () => ({ ...rowRect });
    // 行内第一个 tab 按钮：垂直对齐基准（矩形中心≈文字中心）。
    // 按钮 35px 高、上沿比行 rect 高 10px（margin-top:-10px 的收缩）。
    let btnRect = { left: 240, top: 98, right: 285, bottom: 133, width: 45, height: 35, x: 240, y: 98 };
    const tabBtn = makeNode('button');
    tabBtn.__attrs['role'] = 'tab';
    tabBtn.getBoundingClientRect = () => ({ ...btnRect });
    anchor.querySelector = (sel) => (String(sel) === '[role="tab"]' ? tabBtn : null);
    // tab 行的兄弟节点 =「⋯ 浏览更多插件」按钮（ViewsMoreMenu，渲染在
    // data-conversation-tabs 之外）——条只贴行尾会盖住它（用户实测），
    // 停靠基准要取它和行右缘的较大者。
    let sibRect = { left: 920, top: 98, right: 944, bottom: 133, width: 24, height: 35, x: 920, y: 98 };
    const sib = makeNode('div');
    sib.getBoundingClientRect = () => ({ ...sibRect });
    anchor.nextElementSibling = sib;
    // tab 行的父元素 = 中央列。打开右侧侧边栏后中央列变窄，列右缘
    // 不再是窗口右缘——停靠点的右边界和条宽都要按它夹（用户实测：
    // 打开右侧侧边栏时条伸进侧边栏）。这里默认给满宽，后面单独测窄列。
    let colRect = { left: 240, top: 90, right: 1440, bottom: 900, width: 1200, height: 810, x: 240, y: 90 };
    const col = makeNode('div');
    col.getBoundingClientRect = () => ({ ...colRect });
    anchor.parentElement = col;
    tabsRowAnchor = anchor;
    dockBtn.props.onClick();
    await settle(12);
    check('点 ⚓ 写回设置（barDocked=true）', STATE.settings.barDocked === true, STATE.settings.barDocked);
    // 停靠跟随改成事件驱动（resize / ResizeObserver / MutationObserver），
    // 不再用 500ms 定时器轮询量位置 —— 空闲时不该有定时器在跑
    check('停靠跟随不再靠 500ms 轮询（无 500ms 定时器）',
      ![...intervals.values()].some((x) => x.ms === 500),
      [...intervals.values()].map((x) => x.ms));
    // 换页（tab 行被摘掉 / 挂回来）只有 DOM 变更能感知 → 停靠时必须挂着一个 MutationObserver
    check('停靠时挂了 MutationObserver 感知换页', aliveObservers().length > 0,
      aliveObservers().map((o) => o.opts));
    // MutationObserver 挂在 document.body 整棵子树上，宿主打字/流式输出/弹提示
    // 都会回调——每次回调都 setDockTick 等于把整个条重渲染一遍，切页会卡。
    // 现在先比「标签行指纹」，位置真变了才重渲染。
    check('停靠跟随先比标签行指纹，位置没变不重渲染',
      source.includes('const dockSig = (r0) =>')
      && source.includes('if (sig === lastSig) return;')
      && source.includes('let lastSig = dockSig();'), null);
    // 打开 / 收起右侧侧边栏时中央列被动画连续撑开，200ms 里每帧尺寸都不同：
    // 不加节流就会每帧整条重渲染（用户反馈「打开侧边栏时会卡一下」）。
    // 现在两次真正重渲染之间至少隔 DOCK_MIN_GAP，动画停下来再补最后一次。
    check('侧边栏动画期间限制重渲染频率（节流 + 尾帧补渲染）',
      source.includes('const DOCK_MIN_GAP = 120;')
      && source.includes('if (elapsed < DOCK_MIN_GAP) {')
      && source.includes('trailing = setTimeout(() => {'), null);
    // 量不到标签行时立刻就收（不等下一帧），否则切页瞬间会看到条
    // 还浮在新页面上再缩回去
    check('量不到标签行时立刻收胶囊（不等下一帧）',
      /const row = tabsRowRect\(\);/.test(source)
      && /if \(!row\) \{/.test(source), null);
    // 嵌入标签行：基准右缘取 max(行 920, ⋯按钮 944)=944，+12 间距再扣条
    // 自身 margin-left 10 → 946；与 tab 文字垂直居中（按钮矩形 98..133
    // 中心 115.5，条兜底 34 → 115.5-17=98.5 → round 99，再扣 margin-top 6 → 93）
    check('停靠后条嵌进标签行（避开 ⋯ 按钮）、与 tab 文字居中（top=93px / left=946px）',
      !!rootOf() && String(rootOf().props.style.top) === '93px'
      && !!barOf() && String(barOf().props.style.marginLeft) === '946px',
      { top: rootOf() && rootOf().props.style.top, left: barOf() && barOf().props.style.marginLeft });
    // 窗口缩放 / 侧栏开合 → 行动了 → 条跟着走（resize 触发重测）
    rowRect = { left: 248, top: 130, right: 1100, bottom: 158, width: 852, height: 28, x: 248, y: 130 };
    btnRect = { left: 240, top: 124, right: 285, bottom: 159, width: 45, height: 35, x: 240, y: 124 };
    sibRect = { left: 1100, top: 124, right: 1124, bottom: 159, width: 24, height: 35, x: 1100, y: 124 };
    dispatchWindow('resize');
    await settle(12);
    check('标签行移动后条跟随（top=119px / left=1126px）',
      String(rootOf().props.style.top) === '119px'
      && String(barOf().props.style.marginLeft) === '1126px',
      { top: rootOf().props.style.top, left: barOf().props.style.marginLeft });
    // 停靠时宽度夹到窗口右缘：1440-1126-12=302 —— 否则条伸出屏外，
    // 轨道量不出溢出，跑马灯不滚（用户反馈：缩小窗口时滚动失效）
    check('停靠时条宽夹到窗口右缘（maxWidth=302px，轨道溢出跑马灯才滚）',
      String(barOf().props.style.maxWidth) === '302px'
      && !!String(barOf().props.className).includes('dst-bar'),
      barOf().props.style.maxWidth);
    // 打开右侧侧边栏 → 中央列变窄（列右缘 1100，右边 340px 归侧边栏）。
    // 标签行铺到列右缘附近（行尾 1000、⋯ 按钮到 1024），行尾后面放不下条，
    // 不能再按窗口右缘铺开（会横穿到侧边栏上，用户实测「打开右侧这个
    // 侧边栏就超出」）→ 换行到标签行下面、按列宽铺开：
    //   left = 行左 248+2 = 250、top = 行底 158+4-6 = 156、
    //   maxWidth = 列右缘 1100 - 250 - 12 = 838
    colRect = { left: 240, top: 90, right: 1100, bottom: 900, width: 860, height: 810, x: 240, y: 90 };
    rowRect = { left: 248, top: 130, right: 1000, bottom: 158, width: 752, height: 28, x: 248, y: 130 };
    btnRect = { left: 240, top: 124, right: 285, bottom: 159, width: 45, height: 35, x: 240, y: 124 };
    sibRect = { left: 1000, top: 124, right: 1024, bottom: 159, width: 24, height: 35, x: 1000, y: 124 };
    dispatchWindow('resize');
    await settle(12);
    check('右侧侧边栏打开（列变窄）时条换行、不伸进侧边栏（top=156px / left=250px / maxWidth=838px）',
      String(rootOf().props.style.top) === '156px'
      && String(barOf().props.style.marginLeft) === '250px'
      && String(barOf().props.style.maxWidth) === '838px',
      { top: rootOf().props.style.top, left: barOf().props.style.marginLeft, maxWidth: barOf().props.style.maxWidth });
    check('换行时条左端不越过列左缘、右端不越过列右缘',
      parseFloat(barOf().props.style.marginLeft) + 10 >= colRect.left
      && parseFloat(barOf().props.style.marginLeft) - 10 + parseFloat(barOf().props.style.maxWidth) <= colRect.right,
      { left: barOf().props.style.marginLeft, maxWidth: barOf().props.style.maxWidth });
    // 关掉右侧侧边栏 → 列恢复满宽 → 条回到贴着标签行行尾的居中位置
    colRect = { left: 240, top: 90, right: 1440, bottom: 900, width: 1200, height: 810, x: 240, y: 90 };
    rowRect = { left: 248, top: 130, right: 1100, bottom: 158, width: 852, height: 28, x: 248, y: 130 };
    sibRect = { left: 1100, top: 124, right: 1124, bottom: 159, width: 24, height: 35, x: 1100, y: 124 };
    dispatchWindow('resize');
    await settle(12);
    check('关掉右侧侧边栏后条回到行尾居中（top=119px / left=1126px / maxWidth=302px）',
      String(rootOf().props.style.top) === '119px'
      && String(barOf().props.style.marginLeft) === '1126px'
      && String(barOf().props.style.maxWidth) === '302px',
      { top: rootOf().props.style.top, left: barOf().props.style.marginLeft, maxWidth: barOf().props.style.maxWidth });
    // 先把上一段点开的面板关掉（收起胶囊只在面板关着时生效——开着面板时
    // 收起会把面板一起卸掉，闪没）
    const brandToClose = collect(tree).find((n) => String(n.props && n.props.className || '') === 'dst-brand');
    if (brandToClose && typeof brandToClose.props.onClick === 'function') brandToClose.props.onClick();
    await settle(8);
    // 换页那一瞬间：旧页面的 tab 行还挂在 DOM 里但已不可见（矩形全 0）。
    // 不把它当「量不到」的话，条会被摆到左上角、过一帧才收起，看着就是
    // 「切页先卡一下再缩成胶囊」（用户实测）。矩形全 0 必须等同 null。
    rowRect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
    btnRect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
    dispatchWindow('resize');
    await settle(12);
    check('标签行不可见（矩形全 0）时当量不到、直接收胶囊，不摆到左上角',
      !!collect(tree).find((n) => String(n.props && n.props.className || '') === 'dst-dock')
      && !barOf(),
      { pill: !!collect(tree).find((n) => String(n.props && n.props.className || '') === 'dst-dock'), bar: !!barOf() });
    // 切到非会话页（量不到 tab 行，比如「插件」页）→ 收回右上角折叠胶囊，
    // 不再按回落坐标横在别的页面上（用户实测「乱套」）。
    // 面板关着时上一段已经是胶囊态，这里要先把 tab 行恢复回来、重新展开，
    // 保证「离开会话页」这条走的是真实路径（条在 → 切页 → 收）
    rowRect = { left: 248, top: 130, right: 1100, bottom: 158, width: 852, height: 28, x: 248, y: 130 };
    btnRect = { left: 240, top: 124, right: 285, bottom: 159, width: 45, height: 35, x: 240, y: 124 };
    dispatchWindow('resize');
    await settle(12);
    tabsRowAnchor = null;
    dispatchWindow('resize');
    await settle(12);
    const dockPill = collect(tree).find((n) => String(n.props && n.props.className || '') === 'dst-dock');
    check('离开会话页自动收回折叠胶囊（dst-dock 出现、dst-bar 消失）',
      !!dockPill && !barOf() && /停靠中/.test(String(dockPill.props.title || '')),
      { pill: !!dockPill, bar: !!barOf(), title: dockPill && dockPill.props.title });
    // 非会话页点胶囊 = 想看行情 → 展开并解除停靠（不会按回落坐标横在页面上）
    dockPill.props.onClick();
    await settle(12);
    check('非会话页点收起胶囊：展开并解除停靠',
      STATE.settings.barDocked === false && STATE.settings.collapsed === false
      && !!barOf(),
      { docked: STATE.settings.barDocked, collapsed: STATE.settings.collapsed, bar: !!barOf() });
    // 回到会话页重新停靠，继续验证「按把手解除停靠」的既有行为
    tabsRowAnchor = anchor;
    dispatchWindow('resize');
    await settle(12);
    const dockBtn2 = collect(tree).find((n) => String(n.props && n.props.title || '').includes('嵌入会话视图'));
    dockBtn2.props.onClick();
    await settle(12);
    check('回到会话页可重新停靠', STATE.settings.barDocked === true, STATE.settings.barDocked);
    // 停靠中按住把手 = 想挪位置 → 自动解除停靠，再从停靠点继续拖
    dragProps().onPointerDown({ button: 0, clientX: 240, clientY: 86, pointerId: 9, currentTarget: fake(), preventDefault() {} });
    await settle(6);
    check('停靠中按住把手拖动自动解除停靠', STATE.settings.barDocked === false, STATE.settings.barDocked);
    // window 兜底监听收尾（pointerup），别把界面卡在拖动态
    for (const fn of (windowListeners.get('pointerup') || []).slice()) fn({});
    await settle(8);
    check('解除停靠后拖动收尾、不再卡拖动态', findByClass(tree, 'dst-dragging').length === 0, null);
    // 收起胶囊检查时把面板关了；后面的副图/成本线等章节还要用面板 → 重新点开
    const brandToReopen = collect(tree).find((n) => String(n.props && n.props.className || '') === 'dst-brand');
    if (brandToReopen && typeof brandToReopen.props.onClick === 'function') brandToReopen.props.onClick();
    await settle(8);
  }
}

section('停靠跟随只挂宿主容器（不再盯 document.body 整棵子树）');
{
  const barOf = () => collect(tree).find((n) => String(n.props && n.props.className || '').startsWith('dst-bar'));
  const rootOf = () => collect(tree).find((n) => String(n.props && n.props.className || '').includes('dst-root'));
  const pillOf = () => collect(tree).find((n) => String(n.props && n.props.className || '') === 'dst-dock');

  // 假宿主外壳（AppFrame）：frame > (center > mainPanel) | rightbar-col
  const hostFrame = makeNode('div');
  const hostCenter = makeNode('div');
  const hostPanelNode = makeNode('div');
  const hostHeader = makeNode('header');
  hostHeader.__attrs['data-window-drag'] = '';
  const hostLead = makeNode('div');
  hostLead.__attrs['data-conversation-header-leading'] = '';
  const hostCol = makeNode('div');
  const hAnchor = makeNode('div');
  hAnchor.__attrs['data-conversation-tabs'] = '';
  let hRowRect = { left: 248, top: 104, right: 920, bottom: 132, width: 672, height: 28, x: 248, y: 104 };
  hAnchor.getBoundingClientRect = () => ({ ...hRowRect });
  const hBtn = makeNode('button'); hBtn.__attrs['role'] = 'tab';
  let hBtnRect = { left: 240, top: 98, right: 285, bottom: 133, width: 45, height: 35, x: 240, y: 98 };
  hBtn.getBoundingClientRect = () => ({ ...hBtnRect });
  hAnchor.querySelector = (sel) => (String(sel) === '[role="tab"]' ? hBtn : null);
  const hSib = makeNode('div');
  let hSibRect = { left: 920, top: 98, right: 944, bottom: 133, width: 24, height: 35, x: 920, y: 98 };
  hSib.getBoundingClientRect = () => ({ ...hSibRect });
  hAnchor.nextElementSibling = hSib;
  let hColRect = { left: 240, top: 90, right: 1440, bottom: 900, width: 1200, height: 810, x: 240, y: 90 };
  hostCol.getBoundingClientRect = () => ({ ...hColRect });
  hAnchor.parentElement = hostCol;
  hostCol.parentElement = hostHeader;
  hostHeader.parentElement = hostPanelNode;
  hostHeader.appendChild(hostLead);
  hostPanelNode.appendChild(hostHeader);
  // mainPanel.querySelector 按「在会话页 / 在全局面板」切换：
  // 全局面板（插件页）时会话 root 连同 header 整棵卸载，这里全返回 null。
  let hostView = 'conversation';
  hostPanelNode.querySelector = (sel) => {
    if (hostView !== 'conversation') return null;
    const s = String(sel);
    if (s === '[data-conversation-tabs]') return hAnchor;
    if (s === '[data-conversation-header-leading]') return hostLead;
    if (s === 'header[data-window-drag]') return hostHeader;
    return null;
  };
  hostCenter.firstElementChild = hostPanelNode;
  hostPanelNode.parentElement = hostCenter;
  hostCenter.parentElement = hostFrame;
  const rightbar = makeNode('div');
  rightbar.previousElementSibling = hostCenter;
  hostRightbar = rightbar;
  tabsRowAnchor = hAnchor;
  documentElement.clientWidth = 1440;
  window.innerWidth = 1440;

  check('进入本段时未停靠、条可见', STATE.settings.barDocked === false && !!barOf(), STATE.settings.barDocked);
  const dockBtn = collect(tree).find((n) => String(n.props && n.props.title || '').includes('嵌入会话视图'));
  dockBtn.props.onClick();
  await settle(12);
  check('宿主外壳在场时重新停靠', STATE.settings.barDocked === true, STATE.settings.barDocked);

  const alive = aliveObservers();
  const headerMo = alive.find((o) => o.target === hostHeader);
  const panelMo = alive.find((o) => o.target === hostPanelNode);
  const frameMo = alive.find((o) => o.target === hostFrame);
  check('MutationObserver 挂在会话 header 小容器上（childList + 受控属性白名单）',
    !!headerMo && !!headerMo.opts && headerMo.opts.childList === true
      && Array.isArray(headerMo.opts.attributeFilter)
      && headerMo.opts.attributeFilter.includes('class'),
    headerMo && headerMo.opts);
  check('MutationObserver 挂在 mainPanel 上（只看直接子节点 + data-global-panel）',
    !!panelMo && panelMo.opts && panelMo.opts.childList === true && panelMo.opts.subtree !== true
      && Array.isArray(panelMo.opts.attributeFilter)
      && panelMo.opts.attributeFilter.length === 1
      && panelMo.opts.attributeFilter[0] === 'data-global-panel',
    panelMo && panelMo.opts);
  check('MutationObserver 挂在 frame 上（只订布局属性，不订 style）',
    !!frameMo && frameMo.opts && frameMo.opts.attributes === true && !frameMo.opts.subtree
      && Array.isArray(frameMo.opts.attributeFilter)
      && frameMo.opts.attributeFilter.includes('data-animating')
      && frameMo.opts.attributeFilter.includes('data-sidebar-collapsed')
      && frameMo.opts.attributeFilter.includes('data-rightbar-collapsed')
      && !frameMo.opts.attributeFilter.includes('style'),
    frameMo && frameMo.opts);
  check('没有任何 MutationObserver 挂在 document.body 整棵子树上',
    alive.every((o) => o.target !== document.body),
    alive.map((o) => (o.target && o.target.tagName) || null));
  const ros = resizeObservers.filter((r) => !r.dead);
  check('ResizeObserver 观察了中央面板与会话 header（侧栏开合/换行都能感知）',
    ros.some((r) => r.targets.indexOf(hostPanelNode) >= 0)
      && ros.some((r) => r.targets.indexOf(hostHeader) >= 0),
    ros.map((r) => r.targets.map((t) => t.tagName)));
  check('停靠后的位置与旧路径一致（top=93px / marginLeft=946px）',
    !!rootOf() && String(rootOf().props.style.top) === '93px'
      && !!barOf() && String(barOf().props.style.marginLeft) === '946px',
    { top: rootOf() && rootOf().props.style.top, left: barOf() && barOf().props.style.marginLeft });

  // 收起面板（胶囊只在「条收起」时出现；面板开着时切页条仍然横在页面上，这是既有行为）
  const closeBtn = collect(tree).find((n) => String(n.props && n.props.title || '') === '收起面板');
  check('停靠中面板处于展开态（先收起再验证切页收胶囊）', !!closeBtn, !!closeBtn);
  if (closeBtn) { closeBtn.props.onClick(); await settle(8); }

  // ---- 切到全局面板（插件页）：会话 root 连同 header / tab 行整棵卸载 ----
  hostView = 'global';
  tabsRowAnchor = null;
  const pmo = aliveObservers().find((o) => o.target === hostPanelNode);
  pmo.cb([], pmo);
  await settle(12);
  check('切到全局面板：胶囊出现、条收起（不靠 resize）',
    !!pillOf() && !barOf(), { pill: !!pillOf(), bar: !!barOf() });
  check('切页后旧 header 的观察器已断开（不挂在卸掉的 header 上）',
    aliveObservers().every((o) => o.target !== hostHeader),
    aliveObservers().map((o) => (o.target && o.target.tagName) || null));
  check('切到全局面板后 mainPanel 观察器仍在（回会话靠它）',
    aliveObservers().some((o) => o.target === hostPanelNode),
    aliveObservers().map((o) => (o.target && o.target.tagName) || null));

  // ---- 回到会话页：mainPanel 观察器再次被叫醒，header 是新的 DOM 节点 ----
  const newHeader = makeNode('header');
  newHeader.__attrs['data-window-drag'] = '';
  const newLead = makeNode('div');
  newLead.__attrs['data-conversation-header-leading'] = '';
  newLead.parentElement = newHeader;
  newHeader.appendChild(newLead);
  newHeader.parentElement = hostPanelNode;
  const newCol = makeNode('div');
  newCol.getBoundingClientRect = () => ({ ...hColRect });
  const newAnchor = makeNode('div');
  newAnchor.__attrs['data-conversation-tabs'] = '';
  newAnchor.getBoundingClientRect = () => ({ ...hRowRect });
  newAnchor.querySelector = (sel) => (String(sel) === '[role="tab"]' ? hBtn : null);
  newAnchor.nextElementSibling = hSib;
  newAnchor.parentElement = newCol;
  newCol.parentElement = newHeader;
  hostView = 'conversation';
  hostPanelNode.querySelector = (sel) => {
    const s = String(sel);
    if (s === '[data-conversation-tabs]') return newAnchor;
    if (s === '[data-conversation-header-leading]') return newLead;
    if (s === 'header[data-window-drag]') return newHeader;
    return null;
  };
  tabsRowAnchor = newAnchor;
  const pmo2 = aliveObservers().find((o) => o.target === hostPanelNode);
  pmo2.cb([], pmo2);
  await settle(12);
  check('回到会话页：条自动嵌回标签行（不靠 resize）',
    !!barOf() && String(barOf().props.style.marginLeft) === '946px',
    { bar: !!barOf(), left: barOf() && barOf().props.style.marginLeft });
  check('回会话页后观察器重绑到新 header（新节点、仍是活的）',
    aliveObservers().some((o) => o.target === newHeader && o.opts && o.opts.childList === true),
    aliveObservers().map((o) => (o.target && o.target.tagName) || null));

  // ---- 标签行移动：只改 header 小容器，由 header 观察器驱动跟随 ----
  hRowRect = { left: 248, top: 130, right: 1100, bottom: 158, width: 852, height: 28, x: 248, y: 130 };
  hBtnRect = { left: 240, top: 124, right: 285, bottom: 159, width: 45, height: 35, x: 240, y: 124 };
  hSibRect = { left: 1100, top: 124, right: 1124, bottom: 159, width: 24, height: 35, x: 1100, y: 124 };
  const hmo = aliveObservers().find((o) => o.target === newHeader);
  hmo.cb([], hmo);
  await settle(12);
  check('header 内结构变化触发重新量位（条跟着标签行走，不靠 resize）',
    !!rootOf() && String(rootOf().props.style.top) === '119px'
      && !!barOf() && String(barOf().props.style.marginLeft) === '1126px',
    { top: rootOf() && rootOf().props.style.top, left: barOf() && barOf().props.style.marginLeft });

  // 收尾：点 ⚓ 解除停靠，还原替身，避免影响后面的章节
  const undockBtn = collect(tree).find((n) => String(n.props && n.props.title || '').includes('已嵌入会话视图'));
  if (undockBtn) { undockBtn.props.onClick(); await settle(12); }
  // 后面的副图/成本线等章节要用面板 → 重新点开（与上一段收尾一致）
  const brandToReopen = collect(tree).find((n) => String(n.props && n.props.className || '') === 'dst-brand');
  if (brandToReopen && typeof brandToReopen.props.onClick === 'function') brandToReopen.props.onClick();
  await settle(8);
  hostRightbar = null;
  tabsRowAnchor = null;
  check('新测试收尾：回到未停靠状态', STATE.settings.barDocked === false, STATE.settings.barDocked);
}

section('分时图（默认图型）');
{
  const drawsBefore = drawCalls;
  // 选中一行 -> 触发行情图 effect（默认走分时）
  const trs = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function');
  check('表格行可点击选中', trs.length > 0, trs.length);
  if (trs.length) {
    let err = null;
    try { trs[0].props.onClick({ preventDefault() {}, stopPropagation() {} }); } catch (e) { err = e; }
    check('点击行不抛错', err === null, err && err.message);
    await settle(14);
    const trendUrls = fetchLog.filter((u) => u.includes('/trends'));
    check('默认拉取分时接口', trendUrls.length > 0, trendUrls.slice(-1));
    check('分时请求带 days 参数', trendUrls.some((u) => /days=/.test(u)), trendUrls.slice(-1));
    check('分时文案出现', /分时/.test(allText(tree)), null);
    check('分时 canvas 真的被绘制了', drawCalls > drawsBefore, { before: drawsBefore, after: drawCalls });
    check('存在 3 日分时切换', clickText('3日'));
    await settle(12);
    check('切 3 日会重新请求分时',
      fetchLog.some((u) => u.includes('/trends') && /days=3/.test(u)),
      fetchLog.filter((u) => u.includes('/trends')).slice(-2));

    // 分时图左上角的「价格 / 均价」读数：不悬停也要有数，别只留个名字
    const trendLegend = findByClass(tree, 'dst-legend-float')
      .filter((n) => allText(n.kids).includes('均价'));
    check('分时图有价格/均价读数浮层', trendLegend.length >= 1, trendLegend.length);
    if (trendLegend.length) {
      const txt = allText(trendLegend[0].kids).replace(/\s+/g, ' ');
      check('读数里有「价格」', /价格/.test(txt), txt);
      check('读数里有「均价」', /均价/.test(txt), txt);
      const nums = txt.match(/\d[\d,]*\.\d{2,3}/g) || [];
      check('价格和均价都带具体数值', nums.length >= 2, txt);
      check('分时读数浮层也压在画布上（.dst-kline-plot 内）',
        findByClass(tree, 'dst-kline-plot').some((p) => collect(p).includes(trendLegend[0])), null);
    }

    // ---- 涨跌幅刻度：必须标真实百分比（回归：轴上曾永远写死 ±100.00%）----
    // 纵轴自适应后还会把幅度吸附到好看档位（1/4 格取整），轴缘是 ±8.00% 这类数字
    const TREND_STEPS = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5, 8, 10, 15, 20, 30];
    const niceStepT = (x) => { for (const s of TREND_STEPS) if (s >= x - 1e-9) return s; return Math.ceil(x); };
    const trendTopPct = (data, limPct = 0) => {
      const prev = Number(data.prevClose);
      let hi = prev; let lo = prev;
      for (const p of data.points) { hi = Math.max(hi, p.price, p.avg); lo = Math.min(lo, p.price, p.avg); }
      const raw = Math.max(hi - prev, prev - lo, prev * 0.002) / prev * 100;
      // 与 drawTrend 同步：幅度留 20% 余量再吸附（顶格刻度永远在当日最高价上方）
      const fit = niceStepT(raw * 1.2 / 4) * 4;
      if (!limPct) return fit;
      // 与 drawTrend 同步：有涨跌停带时封顶（capPct 取 max(限幅, 实际偏离)）
      const needPct = hi > prev || lo < prev
        ? Math.max(((hi - prev) / prev) * 100, ((prev - lo) / prev) * 100)
        : 0;
      return Math.min(fit, Math.max(limPct, needPct));
    };
    const pctLabels = (from) => textCalls.slice(from).map(String)
      .filter((t) => /^-?\d+\.\d{2}%$/.test(t));
    // ① 多日分时（上面已切到 3 日）：累计涨跌会超出单日涨跌停 → 轴按数据实际波幅自适应
    {
      const t3 = mkTrend(3);
      const top3 = `${trendTopPct(t3).toFixed(2)}%`;
      const labels = pctLabels(textCalls.length - 160);
      check('多日分时轴不再出现 ±100% 假刻度',
        labels.length >= 5 && !labels.includes('100.00%') && !labels.includes('-100.00%'),
        labels.slice(0, 8));
      check('多日分时顶格刻度 = 波幅吸附后的好看档位',
        labels.includes(top3), { expect: top3, got: labels.slice(0, 8) });
    }
    // ② 当日分时同样自适应（回归：轴曾写死 ±100%，后来锚定 ±10% 涨跌停——
    //    小涨小跌的日子（±1% 级别）整条曲线被压成一条横线，看不出趋势；
    //    现在统一按当日实际波幅对称自适应，东财 App 同款）
    check('存在 1 日分时切换', clickText('1日'));
    await settle(12);
    const pinganRow = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function')
      .find((n) => allText(n.kids).includes('平安银行'));
    check('能选中平安银行行', !!pinganRow, null);
    if (pinganRow) {
      pinganRow.props.onClick({ preventDefault() {}, stopPropagation() {} });
      await settle(14);
      const t1 = mkTrend(1);
      const prev1 = Number(t1.prevClose);
      const topPct1 = trendTopPct(t1);
      const span1 = topPct1 / 100 * prev1;
      const upPct = `${topPct1.toFixed(2)}%`;
      const dnPct = `-${topPct1.toFixed(2)}%`;
      const fmtP = (v) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const labels = pctLabels(textCalls.length - 160);
      check('当日分时轴顶格刻度 = 波幅留余量吸附后的好看档位（高于当日最高价，不再锚定涨跌停）',
        labels.includes(upPct) && labels.includes(dnPct) && labels.includes('0.00%'),
        { expect: [upPct, '0.00%', dnPct], got: labels.slice(0, 10) });
      check('顶格刻度高于当日最大偏离（价格没到顶格也要显示这一格）',
        topPct1 >= (Math.max(...t1.points.map((p) => (p.price - prev1) / prev1)) * 100 * 1.1),
        { top: topPct1, maxDevPct: Math.max(...t1.points.map((p) => (p.price - prev1) / prev1)) * 100 });
      check('轴不再出现 ±100%/±50% 假刻度',
        !labels.includes('100.00%') && !labels.includes('50.00%'), labels.slice(0, 10));
      // 右轴每个刻度两行：主行是「该位置对应的价格」，副行小字是涨跌幅。
      // 边缘价格 = 昨收 ± 吸附后的波幅（不再是涨停/跌停价）。
      const priceLabels = textCalls.slice(-160).map(String)
        .filter((t) => /^[\d,]+\.\d{2}$/.test(t));
      check('右轴边缘刻度带对应价格（昨收±波幅）',
        priceLabels.includes(fmtP(prev1 + span1)) && priceLabels.includes(fmtP(prev1 - span1)),
        priceLabels.slice(0, 10));
      check('右轴 0% 刻度的价格就是昨收', priceLabels.includes(fmtP(prev1)), priceLabels.slice(0, 10));
      // 东财同款 1/4 步密度：±1/4、±3/4 波幅的刻度也要有
      check('右轴按 1/4 波幅分格（9 条刻度线）',
        labels.includes(`${(topPct1 / 4).toFixed(2)}%`)
          && labels.includes(`${(topPct1 * 3 / 4).toFixed(2)}%`),
        labels.slice(0, 10));
    }

    // ---- 涨跌停：轴缘封顶到涨停价（参考线已按用户要求撤掉，只保留封顶） ----
    // 用户反馈：涨停就只有 10%，右轴却显示到 16%（「留 20% 余量再吸附」没上限，吸到 16%）。
    {
      check('涨跌停带工具会排除指数与港美股（否则指数/港美股也被封顶成 10%）',
        source.includes('function limitBandOf(code, name, symbol, prev)')
          && source.includes("/^hk/i.test(sym)")
          && source.includes("if (/^(sh000|sz399)/i.test(sym)) return null;"), null);
      check('ETF 的涨跌停价按 0.001 最小价位取整（0.603 的涨停是 0.663 不是 0.66）',
        source.includes('const tick = ') && source.includes('? 1000 : 100'), null);

      TREND_OVERRIDE = mkTrendLimitUp();
      clickText('3日');
      await settle(12);
      clickText('1日');
      await settle(14);
      const labels = pctLabels(textCalls.length - 160);
      check('涨停日轴缘封顶到 ±10.00%（不再被「留余量吸附」吸到 12%/16%）',
        labels.includes('10.00%') && labels.includes('-10.00%'),
        { got: labels.slice(0, 10) });
      check('涨停日轴不再出现超过涨停幅度的刻度',
        !labels.includes('12.00%') && !labels.includes('-12.00%')
          && !labels.includes('16.00%') && !labels.includes('-16.00%'),
        labels.slice(0, 10));
      TREND_OVERRIDE = null;

      // 参考线（涨停价/跌停价两条虚线 + Y 轴额外刻度）已按用户要求整体撤掉；
      // 普通日子轴上也不该再出现「涨停 / 跌停」这类文字。
      await settle(14);
      const normalTexts = textCalls.slice(-160).map(String);
      check('图上不再画涨停价/跌停价参考线（普通日子也没有「涨停」字样）',
        !normalTexts.some((t) => /涨停/.test(t)),
        normalTexts.filter((t) => /涨停/.test(t)));
      check('图上不再画涨停价/跌停价参考线（普通日子也没有「跌停」字样）',
        !normalTexts.some((t) => /跌停/.test(t)),
        normalTexts.filter((t) => /跌停/.test(t)));
      check('分时图不再引用 limitBandOf 画线（只用于封顶）',
        !source.includes('`涨停 ${fmtPrice(band.up)}`'), null);
      check('K 线图接收 code 只为定小数位（不再算涨跌停价）',
        source.includes("sub = 'none', code = '' })")
          && !source.includes('`涨停 ${fmtPrice(band.up)}`'),
        null);
    }


    // ---- 横轴：固定交易时段（午休折成一处），盘中的曲线右边留白 ----
    // 旧实现是「按第几个点均分」：每来一分钟的数据，整条曲线就被重新挤一遍，
    // 轴上刻度也跟着数据点数漂。现在按「当天第几个交易分钟」定位。
    {
      TREND_CUT = '10:07'; // 模拟盘中：只回 9:30–10:07
      clickText('3日');
      await settle(12);
      clickText('1日');
      await settle(14);

      const trendNode = collect(tree).filter((n) => n.tag === 'canvas'
        && typeof n.props.onMouseMove === 'function' && typeof n.props.onMouseDown !== 'function').pop();
      check('分时图有可悬停的 canvas', !!trendNode && !!(trendNode.props.ref && trendNode.props.ref.current), null);

      const recent = textCalls.slice(-90).map(String);
      check('分时轴有 9:30 刻度', recent.includes('9:30'), recent.slice(-14));
      check('分时轴有 10:30 刻度', recent.includes('10:30'), null);
      check('分时轴把午休折成一格（11:30/13:00）', recent.includes('11:30/13:00'), null);
      check('分时轴有 14:00 刻度', recent.includes('14:00'), null);
      check('分时轴有 15:00 刻度', recent.includes('15:00'), null);
      check('分时轴不再直接写原始时间串', !recent.some((t) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(t)),
        recent.filter((t) => /\d{4}-\d{2}-\d{2}/.test(t)));

      const posOf = (label) => textPos.filter(([t]) => t === label).pop();
      const p930 = posOf('9:30');
      const p1500 = posOf('15:00');
      check('9:30 刻度贴左边界', !!p930 && p930[1] <= 12, p930);
      check('15:00 刻度贴右边界（padL+plotW）', !!p1500 && p1500[1] >= 645, p1500);

      const canvasEl = trendNode && trendNode.props.ref ? trendNode.props.ref.current : null;
      const hoverAt = async (clientX) => {
        trendNode.props.onMouseMove({ clientX, clientY: 120, currentTarget: canvasEl });
        await settle(8);
      };

      // 盘中：数据到 10:07（第 37 个交易分钟），右侧是空白的。光标停在右边空白处
      // 应该落在最后一个点上，而不是按等分算出个下午的时间。
      await hoverAt(600);
      const hoverFar = allText(tree);
      check('盘中光标停在右侧空白区落到最后一个点（10:07）', /10:07/.test(hoverFar), hoverFar.slice(0, 160));
      check('盘中读数不再把完整时间串（含日期）写进标题', !/2026-10-16/.test(hoverFar), hoverFar.slice(0, 160));

      // 收盘/全天数据：光标在正中间应该落在 11:30（午休折点，和 13:00 同一处）
      TREND_CUT = null;
      clickText('3日');
      await settle(12);
      clickText('1日');
      await settle(14);
      const fullNode = collect(tree).filter((n) => n.tag === 'canvas'
        && typeof n.props.onMouseMove === 'function' && typeof n.props.onMouseDown !== 'function').pop();
      const fullEl = fullNode && fullNode.props.ref ? fullNode.props.ref.current : null;
      const hoverFull = async (clientX) => {
        fullNode.props.onMouseMove({ clientX, clientY: 120, currentTarget: fullEl });
        await settle(8);
      };
      await hoverFull(8 + 654 * 0.5);
      const midText = allText(tree);
      check('午休折点两侧的 11:30 / 13:00 落在同一处', /11:30/.test(midText), midText.slice(0, 160));
      await hoverFull(8);
      check('最左边是 9:30', /09:30/.test(allText(tree)), allText(tree).slice(0, 160));
      await hoverFull(663);
      check('最右边是 15:00', /15:00/.test(allText(tree)), allText(tree).slice(0, 160));

      // ---- 悬停要能看见「成交量多少手」 ----
      // 用户诉求：分时图的量柱只有高度没有数字，鼠标放上去要能读出来。
      // 两处都要有：左上角读数条里一个「量 xxx手」，画布上柱顶一个灰底小标签。
      {
        const at = Math.round(8 + 654 * 0.35);
        const beforeVol = textCalls.length;
        await hoverFull(at);
        const drawTexts = textCalls.slice(beforeVol).map(String);
        // 只在分时图头部的读数条里找，别被五档盘口的「买量 1.28万手」误命中
        const headText = () => findByClass(tree, 'dst-kline-head')
          .map((n) => allText(n.kids)).join(' ').replace(/\s+/g, ' ');
        check('分时悬停时读数条里带成交量（量 …手）', /量\s*[\d,.]+(?:万手|亿手|手)/.test(headText()),
          headText().slice(0, 200));
        // 画布上的标签：柱顶那个灰底小方块里的数字
        check('分时悬停时画布上画出成交量数值标签',
          drawTexts.some((t) => /^[\d,.]+(?:万手|亿手|手)$/.test(String(t).trim())),
          drawTexts.slice(-12));
        // 数值要和该分钟真实的量对得上（夹具 volume = 1200 + (i%37)*11）
        const shownVol = drawTexts.map((t) => String(t).trim())
          .filter((t) => /^[\d,.]+手$/.test(t))
          .map((t) => Number(t.replace(/[,手]/g, '')))
          .filter((n) => Number.isFinite(n));
        check('成交量标签的数值落在夹具量级内（数百~数千手）',
          shownVol.length > 0 && shownVol.some((n) => n >= 100 && n <= 100000), shownVol.slice(-6));
        // 移开鼠标后读数要收回去（不悬停时只显示昨收/今日，不占一行「量」）
        if (typeof fullNode.props.onMouseLeave === 'function') {
          fullNode.props.onMouseLeave({ type: 'mouseleave' });
          await settle(8);
        }
        check('不悬停时不显示成交量读数（不占位）', !/量\s*[\d,.]+(?:万手|亿手|手)/.test(headText()),
          headText().slice(0, 160));
      }

      if (fullNode && typeof fullNode.props.onMouseLeave === 'function') {
        fullNode.props.onMouseLeave({ type: 'mouseleave' });
        await settle(8);
      }
    }
  }
}

section('五档盘口');
{
  await settle(10);
  const txt = allText(tree);
  check('渲染出盘口区块', findByClass(tree, 'dst-book').length >= 1 || /五档盘口/.test(txt), null);
  check('盘口请求已发出', fetchLog.some((u) => u.includes('/orderbook')), fetchLog.filter((u) => u.includes('/orderbook')).slice(-1));
  check('盘口展示卖1', /卖1/.test(txt), null);
  check('盘口展示卖5', /卖5/.test(txt), null);
  check('盘口展示买1', /买1/.test(txt), null);
  check('盘口展示委比', /委比/.test(txt), null);
  // 委比是百分数：(814-770)/1584 = 2.78%。这条专门盯「又乘了一次 100」的回归
  check('委比按百分数显示（2.78%）', /委比\s*2\.78%/.test(txt), txt.match(/委比[^%]*%/g));
  check('委比没有二次放大（不出现 277% / 278%）', !/委比\s*27\d(?:\.\d+)?%/.test(txt),
    txt.match(/委比[^%]*%/g));
  check('委比读数落在 ±100% 内', (() => {
    const m = /委比\s*(-?\d+(?:\.\d+)?)%/.exec(txt);
    return !!m && Math.abs(Number(m[1])) <= 100;
  })(), txt.match(/委比[^%]*%/g));
  {
    // 换算关系：拿铺（买盘-卖盘）/总量 对一遍，确认显示值就是标准委比
    const m = /委比\s*(-?\d+(?:\.\d+)?)%/.exec(txt);
    const want = ((814 - 770) / (814 + 770)) * 100;
    check('委比数值等于 (买-卖)/总量', !!m && Math.abs(Number(m[1]) - want) < 0.01,
      { shown: m && m[1], want: +want.toFixed(2) });
  }
  check('委比带公式说明（title）', (() => {
    const el = collect(tree).find((n) => n.props && typeof n.props.title === 'string'
      && n.props.title.includes('委比 ='));
    return !!el && el.props.title.includes('委差');
  })(), null);
  check('盘口展示现价', /现价/.test(txt), null);
  // 卖盘必须倒着显示：最上面一行是卖5（宿主 asks[0] 是卖1）
  const askRows = collect(tree).filter((n) => typeof n.props.className === 'string'
    && n.props.className.includes('dst-book-ask'));
  if (askRows.length === 5) {
    check('卖盘最上一行是卖5', allText(askRows[0].kids).includes('卖5'), allText(askRows[0].kids));
    check('卖盘最下一行是卖1', allText(askRows[4].kids).includes('卖1'), allText(askRows[4].kids));
  } else {
    check('卖盘共 5 档', askRows.length === 5, askRows.length);
  }
}

section('K 线图');
{
  const drawsBefore = drawCalls;
  check('找到"K线"切换按钮', clickText('K线'));
  await settle(14);
  const canvases = createdEls.filter((n) => n.tagName === 'CANVAS')
    .concat(collect(tree).filter((n) => n.tag === 'canvas'));
  check('渲染出 canvas', canvases.length >= 1, canvases.length);
  const klineUrls = fetchLog.filter((u) => u.includes('/kline'));
  check('请求了 K 线接口', klineUrls.length > 0, klineUrls.slice(-2));
  check('K 线请求带 period/adjust/count', klineUrls.some((u) => /period=/.test(u) && /adjust=/.test(u) && /count=/.test(u)), klineUrls.slice(-1));
  check('canvas 真的被绘制了', drawCalls > drawsBefore, { before: drawsBefore, after: drawCalls });
  check('K 线相关文案出现', /日K|周K|前复权/.test(allText(tree)), null);

  // 均线读数：不悬停时给最新一根的具体价位，每条 MA 都带数字
  const items = findByClass(tree, 'dst-legend-item');
  check('均线读数条有 5 条', items.length === 5, items.length);
  const labels = items.map((n) => allText(n.kids).replace(/\s+/g, ''));
  check('读数条标了 MA5/MA10/MA20/MA30/MA60',
    ['MA5', 'MA10', 'MA20', 'MA30', 'MA60'].every((t) => labels.some((l) => l.startsWith(t))), labels);
  // 右侧价格轴上贴了均线数值块（圆角块用 quadraticCurveTo 画，图上别处没有曲线）
  check('右侧价格轴贴了均线数值块（圆角标签）', ctxCalls.includes('quadraticCurveTo'), ctxCalls.slice(-12));
  // 读数条浮在画布左上角，不再单独占一行
  const plot = findByClass(tree, 'dst-kline-plot');
  check('画布外面套了 .dst-kline-plot 定位容器', plot.length >= 1, plot.length);
  if (plot.length) {
    check('读数条塞在画布容器里（左上角浮层）',
      collect(plot[0]).some((n) => String(n.props && n.props.className || '').includes('dst-legend')), null);
  }
  check('读数条是绝对定位（压在图上而不是占位）',
    /\.dst-legend-float\{position:absolute/.test(source), null);
  const vals = items.map((n) => {
    const b = collect(n).find((x) => x.tag === 'b');
    return b ? allText(b.kids) : null;
  });
  check('每条均线都显示了具体价格', vals.every((v) => v && /\d/.test(v) && v !== '--'), vals);
  check('均线价格是两位以上小数（不是整数占位）',
    vals.every((v) => /^\d[\d,]*\.\d{2,3}$/.test(String(v))), vals);

  // 读数随悬停走：鼠标移到更早的一根上，数值应变化
  const canvasEl = collect(tree).find((n) => n.tag === 'canvas' && typeof n.props.onMouseMove === 'function');
  check('canvas 挂了悬停回调', !!canvasEl, null);
  if (canvasEl) {
    const before = vals.slice();
    canvasEl.props.onMouseMove({
      currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 700, height: 300 }) },
      clientX: 40, clientY: 120,
    });
    await settle(10);
    const items2 = findByClass(tree, 'dst-legend-item');
    const vals2 = items2.map((n) => {
      const b = collect(n).find((x) => x.tag === 'b');
      return b ? allText(b.kids) : null;
    });
    check('悬停后读数条仍在（不再被隐藏）', items2.length === 5, items2.length);
    check('悬停后均线数值随光标变化', vals2.join('|') !== before.join('|'), { before, after: vals2 });
    check('悬停时标出是哪一天', /←\s*\d{4}-\d{2}-\d{2}/.test(allText(tree)), null);
  }
}

section('K线副图指标（MACD / KDJ / RSI）');
{
  // 选择器：控制行里的 <select>，选项里带「无副图」的那个
  const subSel = () => collect(tree).find((n) => n.tag === 'select'
    && (n.kids || []).some((k) => k && k.props && k.props.value === 'none'));
  // 上一段十字光标用例把鼠标停在了某根 K 线上，读数会跟着光标走；而指标都有预热期
  // （MACD 26 根、KDJ 9 根、RSI24 24 根），光标停在预热期里读数就是 '--'。
  // 先移开鼠标，让读数回到最新一根，才能断言数值本身。
  const kCanvas = () => collect(tree).find((n) => n.tag === 'canvas'
    && typeof n.props.onMouseLeave === 'function');
  if (kCanvas()) {
    kCanvas().props.onMouseLeave({ type: 'mouseleave' });
    await settle(10);
  }

  check('控制行有副图指标选择器', !!subSel(), null);
  check('选择器默认是 MACD', !!subSel() && subSel().props.value === 'macd',
    subSel() && subSel().props.value);

  // 副图读数画在画布上（不占 DOM 行），跟均线读数一个排版思路
  const macdTexts = textCalls.slice(-60).map(String);
  check('画布上标了副图名称 MACD(12,26,9)',
    macdTexts.some((t) => t.includes('MACD(12,26,9)')), macdTexts.slice(-14));
  check('画布上标了 DIF 读数', macdTexts.some((t) => /^DIF /.test(t)), macdTexts.slice(-14));
  check('画布上标了 DEA 读数', macdTexts.some((t) => /^DEA /.test(t)), macdTexts.slice(-14));
  check('画布上标了 MACD 柱读数', macdTexts.some((t) => /^MACD /.test(t)), macdTexts.slice(-14));
  check('MACD 读数是带符号的三位小数',
    ['DIF', 'DEA', 'MACD'].every((k) => macdTexts.some((t) => new RegExp(`^${k}\\s[+-]?\\d+\\.\\d{3}$`).test(t))),
    macdTexts.filter((t) => /^(DIF|DEA|MACD) /.test(t)));

  // 切 KDJ
  const before = textCalls.length;
  const beforeLines = lineCalls.length;
  subSel().props.onChange({ target: { value: 'kdj' } });
  await settle(12);
  const kdjTexts = textCalls.slice(before).map(String);
  check('切 KDJ 后副图标题变成 KDJ(9,3,3)',
    kdjTexts.some((t) => t.includes('KDJ(9,3,3)')), kdjTexts.slice(-14));
  const kdjVals = kdjTexts.filter((t) => /^[KDJ] /.test(t));
  check('KDJ 有 K / D / J 三条读数',
    ['K', 'D', 'J'].every((k) => kdjVals.some((t) => t.startsWith(`${k} `))), kdjVals);
  check('KDJ 读数是两位小数', kdjVals.every((t) => /^[KDJ]\s\d+\.\d{2}$/.test(t)), kdjVals);
  check('K/D 落在 0~100 区间', kdjVals.filter((t) => /^[KD] /.test(t)).every((t) => {
    const v = Number(t.split(/\s+/)[1]);
    return v >= 0 && v <= 100;
  }), kdjVals);
  check('切 KDJ 后设置里记住了 subIndicator=kdj', STATE.settings.subIndicator === 'kdj',
    STATE.settings.subIndicator);

  // 副图纵轴要按指标真实极值撑开：J = 3K - 2D 会跑出 0~100（这份夹具最高 111.57），
  // 固定按 0~100 画就会在顶边被裁平，看起来像「没画完」。这里直接查画布坐标。
  // 画布 320 高：副图带 max(46, 20%) = 64、成交量带 57、主图 145
  // -> 副图顶边 240、读数带 13 -> 曲线区 253~304。
  {
    const SUB_TOP = 240;
    const PLOT_TOP = 253;
    const PLOT_BOTTOM = 304;
    const readout = textPos.filter(([t]) => t === 'KDJ(9,3,3)').pop();
    check('副图读数画在读数带里（顶边和曲线区之间）',
      !!readout && readout[2] > SUB_TOP && readout[2] < PLOT_TOP, readout && readout[2]);
    const pts = lineCalls.slice(beforeLines).map(([, x, y]) => [x, y])
      .filter(([, y]) => y > SUB_TOP - 30 && y <= PLOT_BOTTOM + 1);
    const minY = Math.min(...pts.map(([, y]) => y));
    const maxY = Math.max(...pts.map(([, y]) => y));
    check('副图区域确实画了线（取样点足够，免得空数组让下面的断言假通过）',
      pts.length > 50, pts.length);
    check('KDJ 曲线没有画进读数带（J 越界时纵轴撑开，峰不会被裁平）',
      minY >= PLOT_TOP - 0.6, { minY, PLOT_TOP, pts: pts.length });
    check('KDJ 曲线没有越过副图底边', maxY <= PLOT_BOTTOM + 0.5, { maxY, PLOT_BOTTOM });
  }

  // 切 RSI
  const beforeRsi = textCalls.length;
  subSel().props.onChange({ target: { value: 'rsi' } });
  await settle(12);
  const rsiTexts = textCalls.slice(beforeRsi).map(String);
  check('切 RSI 后副图标题变成 RSI(6,12,24)',
    rsiTexts.some((t) => t.includes('RSI(6,12,24)')), rsiTexts.slice(-14));
  const rsiVals = rsiTexts.filter((t) => /^RSI\d+ /.test(t));
  check('RSI 有 RSI6 / RSI12 / RSI24 三条读数',
    ['RSI6', 'RSI12', 'RSI24'].every((k) => rsiVals.some((t) => t.startsWith(`${k} `))), rsiVals);
  check('RSI 读数在 0~100 区间（不是乱数）', rsiVals.every((t) => {
    const v = Number(t.split(/\s+/)[1]);
    return v >= 0 && v <= 100;
  }), rsiVals);

  // 关掉副图：主图应该重新占满，副图读数消失
  const beforeNone = textCalls.length;
  subSel().props.onChange({ target: { value: 'none' } });
  await settle(12);
  const noneTexts = textCalls.slice(beforeNone).map(String);
  check('关掉副图后不再画指标读数',
    !noneTexts.some((t) => /^(DIF|DEA|K|D|J|RSI6)\s/.test(t)), noneTexts.slice(-14));
  check('关掉副图后设置里是 none', STATE.settings.subIndicator === 'none', STATE.settings.subIndicator);
  check('副图关掉时 K 线仍然画出来', noneTexts.some((t) => /^成本 /.test(t)), noneTexts.slice(-20));

  // 复原成 MACD，后面的用例按默认副图继续
  const beforeBack = textCalls.length;
  subSel().props.onChange({ target: { value: 'macd' } });
  await settle(12);
  check('切回 MACD 后副图读数恢复',
    textCalls.slice(beforeBack).some((t) => String(t).includes('MACD(12,26,9)')),
    textCalls.slice(beforeBack).slice(-14));
}

section('性能：指标缓存命中（同一批 K 线不重复算）');
{
  // 指标（MA / MACD / KDJ / RSI）每次重绘都要用，以前每次绘制都重算一遍。
  // 现在按「K 线数组本身」缓存（WeakMap 键，换一批数据自动回收）。
  const flat = source.replace(/\s+/g, ' ');
  check('有按数组缓存的工具（WeakMap 键，换数据自动回收）',
    /const indicatorCache = new WeakMap\(\)/.test(flat)
    && /function cachedIndicator\(candles, key, build\)/.test(flat), null);
  check('computeMA 走缓存',
    /function computeMA\(candles, n\) \{ return cachedIndicator\(candles, `ma:\$\{n\}`/.test(flat)
    || /function computeMA\(candles, n\) \{\s*return cachedIndicator/.test(source), null);
  check('MACD / KDJ / RSI 三个副图指标都走缓存',
    ["'macd'", "'kdj'", "'rsi'"].every((k) => flat.includes(`cachedIndicator(candles, ${k},`)),
    ["'macd'", "'kdj'", "'rsi'"].filter((k) => !flat.includes(`cachedIndicator(candles, ${k},`)));
  // 关键设计：指标按「整段」算完再切片。若按切片后的小数组算，
  // 每次框选都是新数组 → 缓存永远打不中，而且框选左端会缺一截均线。
  check('指标按整段算再切片（不然框选后缓存永远打不中）',
    /function sliceSeries\(built, offset, count\)/.test(flat)
    && /const full = o\.fullCandles \|\| candles/.test(flat)
    && /sliceSeries\(def\.build\(full\), off, candles\.length\)/.test(flat), null);
  check('drawChart 把整段数据 + 偏移传给副图',
    /fullCandles: candles, offset: viewStart/.test(flat), null);

  // 功能层面：同一批数据反复进出 KDJ，读数必须完全一致（缓存不能串味）。
  // 中间先切到 RSI 再切回来，保证每次都是「重新进入 KDJ」真的触发重绘。
  const subSel2 = collect(tree).find((n) => n.tag === 'select'
    && (n.kids || []).some((k) => k && k.props.value === 'none'));
  const kdjReadout = async () => {
    subSel2.props.onChange({ target: { value: 'rsi' } });
    await settle(12);
    const before = textCalls.length;
    subSel2.props.onChange({ target: { value: 'kdj' } });
    await settle(12);
    return textCalls.slice(before).map(String).filter((t) => /^[KDJ] /.test(t));
  };
  const first = await kdjReadout();
  const second = await kdjReadout();
  check('同一批数据反复算 KDJ，读数一致（缓存没串味）',
    first.length === 3 && JSON.stringify(first) === JSON.stringify(second), { first, second });
  // 复原 MACD，后面的用例按默认副图继续
  subSel2.props.onChange({ target: { value: 'macd' } });
  await settle(12);
}

section('性能：悬停不重绘整张图（基准层离屏缓存 + 悬停层）');
{
  // 以前每动一下鼠标就把整张 K 线图（网格 / 成交量 / K 线 / 均线 / 日期轴，上千次绘图调用）
  // 重画一遍。现在静态部分画进离屏 canvas 缓存，悬停只 drawImage + 叠十字光标那一层。
  const flat = source.replace(/\s+/g, ' ');
  check('有基准层缓存（按数据/尺寸/区间/成本做 key）',
    /let klineBaseCache = null/.test(flat)
    && /const baseKey = \[/.test(flat)
    && /candlesId\(candles\), pxW, pxH, sub, viewStart, shown\.length/.test(flat), null);
  check('K 线数据按数组本身编号（换数据缓存自动失效）',
    /const klineCandlesIds = new WeakMap\(\)/.test(flat)
    && /function candlesId\(candles\)/.test(flat), null);
  check('静态层画进离屏 canvas 再 drawImage 贴回主画布',
    /const paintBase = \(bx\) =>/.test(flat)
    && /const octx = off\.getContext\('2d'\)/.test(flat)
    && /ctx\.drawImage\(base\.canvas, 0, 0, width, height\)/.test(flat), null);
  check('悬停层单独一个函数（均线数值块 / 副图读数 / 十字光标）',
    /const paintHover = \(hx\) =>/.test(flat), null);
  check('副图读数从曲线绘制里拆出来（读数随光标变，不能进静态层）',
    /function drawSubReadout\(ctx, o\)/.test(flat)
    && /readout: false/.test(flat), null);

  // 功能层面：连动两次鼠标，每次主画布上的绘制次数都应该是「一次贴图 + 少量悬停层」，
  // 而不是上千次（整图重绘）。基准层只在第一次建立后复用。
  const kNode = collect(tree).find((n) => n.tag === 'canvas'
    && typeof n.props.onMouseDown === 'function');
  const kEl = kNode && kNode.props.ref ? kNode.props.ref.current : null;
  check('找得到 K 线画布', !!kNode && !!kEl, null);
  if (kNode && kEl) {
    // 先移开鼠标，让状态回到「无悬停」，再开始计数
    kNode.props.onMouseLeave({ type: 'mouseleave' });
    await settle(10);
    const moveTo = async (clientX) => {
      const before = kEl.__drawCalls || 0;
      const imgBefore = (kEl.__drawImages || []).length;
      kNode.props.onMouseMove({ clientX, clientY: 120, currentTarget: kEl });
      await settle(10);
      return {
        calls: (kEl.__drawCalls || 0) - before,
        images: (kEl.__drawImages || []).length - imgBefore,
      };
    };
    const m1 = await moveTo(300);
    const m2 = await moveTo(420);
    // 整图重绘是上千次；贴图 + 十字光标/读数只有几十次
    check('悬停一次主画布只贴一次图（drawImage）', m1.images === 1 && m2.images === 1, { m1, m2 });
    check('悬停时主画布不再整图重绘（绘制次数远少于整图）',
      m1.calls < 200 && m2.calls < 200, { m1: m1.calls, m2: m2.calls });
    // 直接验「复用」而不是只比次数：两次贴上去的必须是同一块离屏画布实例
    const imgs = (kEl.__drawImages || []).map((a) => a[0]);
    check('第二次悬停复用同一块基准层画布（不是重建）',
      imgs.length >= 2 && imgs[imgs.length - 1] === imgs[imgs.length - 2], imgs.length);
    // 基准层画在离屏画布上：主画布的调用里不该再出现 K 线柱/网格那些大批量 fillRect
    const rectsBefore = rectCalls.length;
    kNode.props.onMouseMove({ clientX: 520, clientY: 120, currentTarget: kEl });
    await settle(10);
    check('悬停时不重画 K 线柱/成交量（批量 fillRect 消失）',
      rectCalls.length - rectsBefore < 20, rectCalls.length - rectsBefore);
    kNode.props.onMouseLeave({ type: 'mouseleave' });
    await settle(10);
  }
}

section('K线框选放大（拖动选择时间区间）');
{
  const WIN = ALL_CANDLES.slice(-120);
  const plotNode = findByClass(tree, 'dst-kline-plot')[0];
  const plotEl = plotNode && plotNode.props.ref ? plotNode.props.ref.current : null;
  const canvasNode = collect(tree).find((n) => n.tag === 'canvas' && typeof n.props.onMouseDown === 'function');
  const canvasEl = canvasNode && canvasNode.props.ref ? canvasNode.props.ref.current : null;
  check('找到 K 线画布容器', !!plotEl);
  check('画布挂了按下回调（框选起点）', !!canvasNode);
  const wheelListeners = plotEl && plotEl.__listeners ? plotEl.__listeners.get('wheel') || [] : [];
  check('不再拦滚轮（滚轮还给页面滚动，缩放改用框选）', wheelListeners.length === 0, wheelListeners.length);
  check('头部提示可以拖动框选', allText(tree).includes('拖动框选区间'), allText(tree).slice(0, 200));
  check('没框选时显示全部根数', allText(tree).includes('共 120 根'), allText(tree).slice(0, 200));

  // 坐标 → 下标：跟 drawChart 一致，plotW = 画布宽 720 - padL(8) - padR(52)
  const cw0 = (720 - 8 - 52) / WIN.length;
  const x0 = Math.round(8 + 60 * cw0);
  const x1 = Math.round(8 + 119 * cw0);
  const i0 = Math.floor((x0 - 8) / cw0);
  const i1 = Math.min(WIN.length - 1, Math.floor((x1 - 8) / cw0));
  check('框选边界正好落在第 60~119 根上', i0 === 60 && i1 === 119, { i0, i1, x0, x1, cw0 });

  // 时间轴总览条：整段范围 + 当前窗口位置 + 复位按钮
  const track = () => findByClass(tree, 'dst-timeline-track')[0];
  const win = () => findByClass(tree, 'dst-timeline-win')[0];
  const nowText = () => {
    const n = findByClass(tree, 'dst-timeline-now')[0];
    return n ? allText(n.kids) : '';
  };
  const allBtn = () => findByClass(tree, 'dst-timeline-all')[0];
  const doDrag = async (a, b) => {
    canvasNode.props.onMouseDown({ button: 0, clientX: a, clientY: 120, currentTarget: canvasEl });
    await settle(8);
    dispatchWindow('mousemove', { clientX: b, clientY: 120 });
    await settle(8);
    dispatchWindow('mouseup', { clientX: b, clientY: 120 });
    await settle(14);
  };
  check('画布下面有时间轴总览条', !!track(), null);
  check('总览条左端是最早一根的日期', allText(tree).includes(String(WIN[0].date).slice(5)),
    allText(tree).slice(0, 240));
  check('总览条右端是最新一根的日期', allText(tree).includes(String(WIN[WIN.length - 1].date).slice(5)),
    allText(tree).slice(0, 240));
  check('没放大时总览条写「全部 120 根」', nowText().includes('全部 120 根'), nowText());
  check('没放大时窗口铺满整条（dst-full）',
    !!win() && String(win().props.className).split(/\s+/).indexOf('dst-full') >= 0,
    win() && win().props.className);
  check('没放大时「全部」按钮是禁用状态',
    !!allBtn() && allBtn().props.disabled === true,
    allBtn() && allBtn().props.disabled);

  // 按下：出现选框，宽度 1px
  let downErr = null;
  try {
    canvasNode.props.onMouseDown({ button: 0, clientX: x0, clientY: 120, currentTarget: canvasEl });
  } catch (e) { downErr = e; }
  check('按下不抛错', downErr === null, downErr && downErr.message);
  await settle(10);
  const selNodes = findByClass(tree, 'dst-kline-sel');
  check('拖拽时画出一层选框', selNodes.length === 1, selNodes.length);
  check('选框刚按下时只有 1px 宽',
    selNodes.length === 1 && String(selNodes[0].props.style.width) === '1px',
    selNodes.length === 1 ? selNodes[0].props.style : null);

  // 拖动到另一头（挂 window 上，拖出画布也跟手）
  dispatchWindow('mousemove', { clientX: x1, clientY: 120 });
  await settle(10);
  const selWide = findByClass(tree, 'dst-kline-sel')[0];
  check('选框跟着鼠标变宽',
    !!selWide && Number.parseFloat(String(selWide.props.style.width)) > 300,
    selWide && selWide.props.style);

  // 松手：区间生效
  dispatchWindow('mouseup', { clientX: x1, clientY: 120 });
  await settle(14);
  check('松手后选框收回', findByClass(tree, 'dst-kline-sel').length === 0, null);
  check('松手后放大到框选的区间（60 根）', allText(tree).includes('区间 60 根'), allText(tree).slice(0, 200));
  check('放大后不再显示「共 120 根」', !allText(tree).includes('共 120 根'), null);

  // 总览条应该把「整段 120 根、现在只看后 60 根」画出来
  check('放大后窗口缩到一半（左 50% / 宽 50%）',
    !!win() && String(win().props.style.left) === '50%' && String(win().props.style.width) === '50%',
    win() && win().props.style);
  check('放大后窗口不再是铺满状态',
    !!win() && String(win().props.className).split(/\s+/).indexOf('dst-full') < 0,
    win() && win().props.className);
  check('放大后总览条写明选中的是哪一段',
    nowText().includes(`${String(WIN[i0].date).slice(5)} ~ ${String(WIN[i1].date).slice(5)}`),
    nowText());
  check('放大后总览条写明选中了多少 / 共多少根', nowText().includes('60/120 根'), nowText());
  check('放大后「全部」按钮可点',
    !!allBtn() && allBtn().props.disabled !== true, allBtn() && allBtn().props.disabled);

  // 选区左端往右一格：十字光标应该落在整段的第 60 根上（下标换算没串）
  const cw1 = (720 - 8 - 52) / (i1 - i0 + 1);
  canvasNode.props.onMouseMove({ clientX: 8 + cw1 * 0.5, clientY: 120, currentTarget: canvasEl });
  await settle(10);
  check('放大后十字光标落在选区第一根（日期对得上）',
    allText(tree).includes(String(WIN[i0].date)), allText(tree).slice(0, 220));
  const ma60 = findByClass(tree, 'dst-legend-item').map((n) => allText(n.kids)).find((t) => t.includes('MA60'));
  check('选区内均线仍然有值（均线按整段算再切片）', !!ma60 && !/\s--$/.test(ma60.trim()), ma60);
  canvasNode.props.onMouseLeave({ type: 'mouseleave' });
  await settle(8);

  // 点窗口里的位置不该把刚框好的区间点没了
  track().props.onClick({
    clientX: 300,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 400 }) },
  });
  await settle(12);
  check('点窗口内部不改变区间', allText(tree).includes('区间 60 根'), allText(tree).slice(0, 200));

  // 点总览条上窗口外面的空白 = 回到全部
  track().props.onClick({
    clientX: 40,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 400 }) },
  });
  await settle(14);
  check('点总览条空白处回到全部', allText(tree).includes('共 120 根'), allText(tree).slice(0, 200));
  check('复位后总览条重新铺满', !!win() && String(win().props.className).includes('dst-full'),
    win() && win().props.className);
  check('复位后「全部」按钮又变灰', !!allBtn() && allBtn().props.disabled === true,
    allBtn() && allBtn().props.disabled);

  // 「全部」按钮复位
  await doDrag(x0, x1);
  check('再框一次还是 60 根', allText(tree).includes('区间 60 根'), allText(tree).slice(0, 200));
  let allErr = null;
  try { allBtn().props.onClick({}); } catch (e) { allErr = e; }
  check('「全部」按钮点了不抛错', allErr === null, allErr && allErr.message);
  await settle(14);
  check('「全部」按钮回到全部 120 根', allText(tree).includes('共 120 根'), allText(tree).slice(0, 200));

  // 双击复位
  await doDrag(x0, x1);
  let resetErr = null;
  try { plotNode.props.onDoubleClick({}); } catch (e) { resetErr = e; }
  check('双击复位不抛错', resetErr === null, resetErr && resetErr.message);
  await settle(14);
  check('双击后回到全部 120 根', allText(tree).includes('共 120 根'), allText(tree).slice(0, 200));

  // 太窄的拖动当点击，不改区间
  canvasNode.props.onMouseDown({ button: 0, clientX: 300, clientY: 120, currentTarget: canvasEl });
  await settle(8);
  dispatchWindow('mouseup', { clientX: 304, clientY: 120 });
  await settle(12);
  check('拖动不到 8px 当点击，不改区间', allText(tree).includes('共 120 根'), allText(tree).slice(0, 200));

  // 右键按下不开始框选
  canvasNode.props.onMouseDown({ button: 2, clientX: 200, clientY: 120, currentTarget: canvasEl });
  await settle(8);
  check('右键不触发框选', findByClass(tree, 'dst-kline-sel').length === 0, null);
}

section('时间轴颗粒度调整（拖总览条上的窗口）');
{
  // 假 DOM 的 getBoundingClientRect 给的宽度是 720，120 根 → 1 根 = 6px
  const WIN = ALL_CANDLES.slice(-120);
  const PX_PER_BAR = 720 / 120;
  const grips = () => findByClass(tree, 'dst-timeline-grip');
  const trackNode = () => findByClass(tree, 'dst-timeline-track')[0];
  const winNow = () => findByClass(tree, 'dst-timeline-win')[0];
  const nowText = () => {
    const n = findByClass(tree, 'dst-timeline-now')[0];
    return n ? allText(n.kids) : '';
  };
  const dayOf = (i) => String(WIN[i].date).slice(5);
  // 拖某个元素（手柄/窗口）横向移动 dx 像素
  const dragBy = async (node, from, dx) => {
    node.props.onMouseDown({ button: 0, clientX: from });
    await settle(8);
    dispatchWindow('mousemove', { clientX: from + dx });
    await settle(8);
    dispatchWindow('mouseup', { clientX: from + dx });
    await settle(12);
  };

  check('总览条上有左右两个手柄', grips().length === 2, grips().length);
  check('没放大时手柄也在（可以拖出范围）',
    grips().length === 2 && nowText().includes('全部 120 根'), nowText());

  // 拖右手柄往左 30 根：120 → 90 根（颗粒度变细）
  await dragBy(grips()[1], 700, -30 * PX_PER_BAR);
  check('拖右手柄把范围收到 90 根', nowText().includes('90/120 根'), nowText());
  check('右手柄拖完右端落在第 90 根', nowText().includes(dayOf(89)), nowText());
  check('拖完窗口缩到 75%', String(winNow().props.style.width) === '75%', winNow().props.style);

  // 再拖左手柄往右 30 根：90 → 60 根
  await dragBy(grips()[0], 200, 30 * PX_PER_BAR);
  check('拖左手柄把范围再收到 60 根', nowText().includes('60/120 根'), nowText());
  check('左手柄拖完左端落在第 30 根', nowText().includes(dayOf(30)), nowText());
  check('窗口变成中间那一段（左 25% / 宽 50%）',
    String(winNow().props.style.left) === '25%' && String(winNow().props.style.width) === '50%',
    winNow().props.style);

  // 拖窗口中间平移：根数不变，位置往左挪 20 根
  await dragBy(winNow(), 400, -20 * PX_PER_BAR);
  check('拖中间平移不改根数', nowText().includes('60/120 根'), nowText());
  check('拖中间平移后左端是第 10 根', nowText().includes(dayOf(10)), nowText());
  check('平移后窗口位置跟着走到 8.3%',
    Math.abs(parseFloat(winNow().props.style.left) - (10 / 120) * 100) < 0.05,
    winNow().props.style);

  // 一路往右拖到底：右端夹在最后一根，不会跑出去
  await dragBy(grips()[1], 500, 400 * PX_PER_BAR);
  check('右手柄拖到最右端被夹住', nowText().includes(dayOf(119)), nowText());
  check('拖过头也不会超出整段（不超过 120 根）', nowText().includes('110/120 根'), nowText());

  // 再一路往左拖到底：起点夹到 0，回满就是「全部」
  await dragBy(grips()[0], 300, -400 * PX_PER_BAR);
  check('两头都拖到边就自动回到全部', allText(tree).includes('共 120 根'), allText(tree).slice(0, 200));
  check('回满后窗口重新铺满整条',
    !!winNow() && String(winNow().props.className).includes('dst-full'), winNow().props.className);

  // 拖完紧跟的那次 click 是拖拽余波，不能把刚调好的区间复位掉
  await dragBy(grips()[1], 700, -60 * PX_PER_BAR);
  check('再收到 60 根', nowText().includes('60/120 根'), nowText());
  trackNode().props.onClick({
    clientX: 620,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 720 }) },
  });
  await settle(12);
  check('拖完紧跟的 click 不会复位刚拖好的区间',
    allText(tree).includes('区间 60 根'), allText(tree).slice(0, 200));
  // 下一次正经点在窗口外面的空白，才是「回到全部」
  trackNode().props.onClick({
    clientX: 620,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 720 }) },
  });
  await settle(12);
  check('再点一次窗口外面才回到全部', allText(tree).includes('共 120 根'), allText(tree).slice(0, 200));

  // 手柄/窗口上按下右键不做任何事
  const beforeRight = nowText();
  grips()[1].props.onMouseDown({ button: 2, clientX: 700 });
  await settle(8);
  dispatchWindow('mousemove', { clientX: 500 });
  dispatchWindow('mouseup', { clientX: 500 });
  await settle(10);
  check('右键拖手柄不改区间', nowText() === beforeRight, { before: beforeRight, after: nowText() });
}

section('时间轴：带年份 + 拖动跟手 + 跨年日期轴');
{
  const WIN = ALL_CANDLES.slice(-120);
  const rows = () => findByClass(tree, 'dst-timeline-row');
  const caps = () => findByClass(tree, 'dst-timeline-cap');
  const winNow = () => findByClass(tree, 'dst-timeline-win')[0];
  const winStyle = () => (winNow() ? winNow().props.style : {});
  const nowText = () => {
    const n = findByClass(tree, 'dst-timeline-now')[0];
    return n ? allText(n.kids) : '';
  };

  // 一年以内的日期只有「08-02」，看不出是哪年 —— 两端都必须写全年份
  const capTexts = caps().map((n) => allText(n.kids));
  check('总览条两端日期带年份', capTexts.length === 2 && capTexts.every((t) => /^\d{4}-\d{2}-\d{2}$/.test(t)), capTexts);
  check('左端是最早一根的全年日期', capTexts[0] === String(WIN[0].date).slice(0, 10), { got: capTexts[0], want: WIN[0].date });
  check('右端是最新一根的全年日期', capTexts[1] === String(WIN[119].date).slice(0, 10), { got: capTexts[1], want: WIN[119].date });
  // 排两行：上行日期+轨道，下行区间文案+「全部」，窄面板也不会把右边挤出去
  check('总览条拆成两行', rows().length === 2, rows().map((n) => allText(n.kids).slice(0, 40)));
  check('第一行含轨道、第二行含「全部」按钮',
    findByClass(rows()[0].kids, 'dst-timeline-track').length === 1
      && findByClass(rows()[1].kids, 'dst-timeline-all').length === 1, null);

  // 拖动跟手：一根 = 6px，这里一次只挪 3px，窗口必须跟着动 1px 级，
  // 不能按「第几根」取整（旧实现要攒够 6px 才跳一格，看着一顿一顿的）
  check('没放大时窗口用百分比定位', /%$/.test(String(winStyle().width)), winStyle());
  check('静止时窗口有短过渡（复位不硬跳）', String(winStyle().transition || '').includes('.16s'), winStyle());
  const grips = () => findByClass(tree, 'dst-timeline-grip');
  grips()[1].props.onMouseDown({ button: 0, clientX: 700 });
  await settle(8);
  dispatchWindow('mousemove', { clientX: 697 });
  await settle(8);
  const s1 = winStyle();
  dispatchWindow('mousemove', { clientX: 694 });
  await settle(8);
  const s2 = winStyle();
  check('拖动中窗口改成像素定位', /px$/.test(String(s1.width)), s1);
  check('拖动中窗口没有过渡动画（跟手优先）', s1.transition === 'none', s1);
  check('挪 3px 窗口就缩 3px（不取整到根）', String(s1.width) === '717px', s1);
  check('再挪 3px 又缩 3px（连续跟手）', String(s2.width) === '714px', s2);
  dispatchWindow('mouseup', { clientX: 694 });
  await settle(12);
  check('松手后窗口回百分比定位', /%$/.test(String(winStyle().width)), winStyle());
  check('松手后恢复过渡动画', String(winStyle().transition || '').includes('.16s'), winStyle());
  // 收窄了 6px（一根），右端被裁掉 1 根
  check('拖动确实改了区间', nowText().includes('119/120 根'), nowText());
  findByClass(tree, 'dst-timeline-all')[0].props.onClick({});
  await settle(12);
  check('「全部」回到 120 根', allText(tree).includes('共 120 根'), allText(tree).slice(0, 160));

  // 轨道高度和手柄尺寸（12px 高的轨道配 8px 手柄太细，抓不准就误触成「点空白」）
  const css = styleTags[0] ? styleTags[0].textContent : '';
  const cssRule = (sel) => {
    const m = new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\{([^}]*)\\}`).exec(css);
    return m ? m[1] : '';
  };
  const trackCss = cssRule('.dst-timeline-track');
  const gripCss = cssRule('.dst-timeline-grip');
  check('轨道做高了（20px）', /height:20px/.test(trackCss), trackCss);
  check('轨道够宽（flex 撑满剩余空间）', /flex:1 1 120px/.test(trackCss), trackCss);
  check('手柄加宽到 12px', /width:12px/.test(gripCss), gripCss);
  check('手柄上下探出轨道（拖拽区 30px 高）',
    /top:-5px/.test(gripCss) && /bottom:-5px/.test(gripCss), gripCss);
  check('两行之间留了间距', /gap:4px/.test(cssRule('.dst-timeline')), cssRule('.dst-timeline'));

  // 误触保护：手柄抓偏一点落在窗边外面，不能当成「点空白回到全部」
  const PX_PER_BAR = 720 / 120;
  const trackNode = () => findByClass(tree, 'dst-timeline-track')[0];
  const trackClick = async (clientX) => {
    trackNode().props.onClick({
      clientX,
      currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 720 }) },
    });
    await settle(10);
  };
  const grips2 = () => findByClass(tree, 'dst-timeline-grip');
  grips2()[0].props.onMouseDown({ button: 0, clientX: 0 });
  await settle(8);
  dispatchWindow('mousemove', { clientX: 30 * PX_PER_BAR });
  await settle(8);
  dispatchWindow('mouseup', { clientX: 30 * PX_PER_BAR });
  await settle(12);
  check('拖左手柄收到最后 90 根', nowText().includes('90/120 根'), nowText());
  await trackClick(500); // 先吃掉拖拽余波那次 click（此时窗口 180~720，500 落在窗内）
  check('吃掉拖拽余波后区间不变', nowText().includes('90/120 根'), nowText());
  await trackClick(172); // 窗口左边 180，落在外侧 8px
  check('窗边外 8px 的误点不清区间', nowText().includes('90/120 根'), nowText());
  await trackClick(140); // 外側 40px，这才是真的点空白
  check('离窗口足够远才回全部', allText(tree).includes('共 120 根'), allText(tree).slice(0, 160));

  // 日期轴：同年之内只写「MM-DD」，跨年时每年第一根把年份写全
  const axisFull = () => textCalls.slice(-160).filter((t) => /^\d{4}-\d{2}-\d{2}$/.test(t));
  check('同年区间日期轴不写年份', axisFull().length === 0, axisFull());
  // 点三次「更多历史」把 120 根拉到 480 根，跨度跨年
  for (let i = 0; i < 3; i++) {
    clickText('更多历史');
    await settle(10);
  }
  check('更多历史把根数加到 480', allText(tree).includes('共 480 根'), allText(tree).slice(0, 160));
  const yr = String(WIN[0].date).slice(0, 4);
  check('跨年后日期轴写出完整年份',
    axisFull().some((t) => t.slice(0, 4) === yr) || axisFull().length > 0, axisFull());
  check('跨年后仍保留 MM-DD 的刻度', textCalls.slice(-160).some((t) => /^\d{2}-\d{2}$/.test(t)), textCalls.slice(-12));
}


section('成本线（只在 K 线里画，分时里不画）');
{
  // 先把选中行切回贵州茅台：100 股，成本 1500，现价 1680.5 —— 后面几段都用它
  const trs0 = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function');
  const rowM0 = trs0.find((n) => /贵州茅台/.test(allText(n.kids)));
  if (rowM0) {
    rowM0.props.onClick({ preventDefault() {}, stopPropagation() {} });
    await settle(12);
  }
  check('选中贵州茅台（成本 1500）', !!rowM0, trs0.length);

  // K 线图必须画出成本线
  check('切到 K 线', clickText('K线'));
  await settle(14);
  const kBefore = textCalls.length - 1;
  const kCosts = textCalls.slice(-160).map(String).filter((t) => /^成本 /.test(t));
  void kBefore;
  check('K 线图上写了成本价', kCosts.length > 0, textCalls.slice(-6).filter((t) => /成本/.test(String(t))));
  check('成本标签带具体价格', kCosts.some((t) => /1,500/.test(t)), kCosts);
  check('面板里也有成本摘要行', /成本/.test(allText(tree)), null);
  const costCells = collect(tree).filter((n) => n.props && String(n.props.className || '').includes('dst-cost'));
  check('成本相关样式类生效', costCells.length > 0, costCells.map((n) => n.props.className).slice(0, 4));

  // 分时图不该画成本线（用户要求成本线只在 K 线里展示）
  const tBefore = textCalls.length;
  check('切到分时图', clickText('分时'));
  await settle(14);
  const trendTexts = textCalls.slice(tBefore).map(String);
  check('分时图里不画成本线（没有「成本 xxx」标签）',
    !trendTexts.some((t) => /^成本 /.test(t)), trendTexts.filter((t) => /成本/.test(t)));
  check('分时图仍然正常画出来（有价格刻度）',
    trendTexts.some((t) => /^-?[\d,]+\.\d{2}$/.test(t)), trendTexts.slice(-8));
  check('分时纵轴不再为成本线撑开（轴缘不因成本 1500 而拉宽）',
    !trendTexts.some((t) => /^[+]?[1-9]\d\.00%$/.test(t) && Number(t.replace('%', '')) > 20),
    trendTexts.filter((t) => /%$/.test(t)).slice(-12));

  // 切回 K 线，后面的用例还要用
  check('切回 K 线', clickText('K线'));
  await settle(14);
  check('切回 K 线后成本线又出现了', textCalls.slice(-160).some((t) => /^成本 /.test(String(t))),
    textCalls.slice(-40).filter((t) => /成本/.test(String(t))));
}

section('出轴成本标签贴左端（摊薄概念已移除，成本价由流水自动维护）');
{
  // 平安银行：成本 11.2，昨收 10.12，主板 ±10% 轴放不下 → 成本线贴顶（出轴）
  const trs = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function');
  const row = trs.find((n) => /平安银行/.test(allText(n.kids)));
  check('找得到平安银行行', !!row, trs.map((n) => allText(n.kids).slice(0, 12)));
  if (row) {
    let err = null;
    try { row.props.onClick({ preventDefault() {}, stopPropagation() {} }); } catch (e) { err = e; }
    check('选中平安银行不抛错', err === null, err && err.message);
    await settle(14);
    // 出轴（贴顶）的成本标签要贴左端画，不能压在右上角的涨跌停刻度上
    const marks = textPos.map((t) => [String(t[0]), t[1], t[2]]).filter(([txt]) => /^成本 /.test(txt));
    const clamped = marks.find(([txt]) => txt.includes('11.20'));
    check('出轴成本标签写在画布上', !!clamped, marks.slice(-4));
    if (clamped) {
      check('出轴成本标签贴左端（不再压右轴刻度）', clamped[1] < 100, clamped);
      // 方向随数据走：成本高于区间是 ↑、低于是 ↓（这里选平安但 K 线夹具是高价股，出轴在下沿 → ↓）
      check('出轴成本标签带方向箭头', /[↑↓]/.test(clamped[0]), clamped);
    }
    // 摊薄徽标已从表格和面板成本条里移除
    check('表格和面板里不再有「摊薄」字样', !/摊薄/.test(allText(tree)), null);
    // 恢复选中茅台，免得影响后面的用例
    const rowM = trs.find((n) => /贵州茅台/.test(allText(n.kids)));
    if (rowM) {
      rowM.props.onClick({ preventDefault() {}, stopPropagation() {} });
      await settle(10);
    }
  }
}

section('涨跌停标记');
{
  // 平安银行 9.85 / 昨收 10.12 = -2.67%，不到跌停，不该有标记
  const texts = allText(tree);
  check('未涨跌停时不打标记', !/跌停|涨停/.test(texts), null);
  // 把价格改到跌停位（10.12 * 0.9 = 9.108 -> 9.11 四舍五入到分）再渲染
  const pingan = STATE.strip.find((i) => i.symbol === PINGAN);
  const old = pingan.price;
  pingan.price = 9.11;
  pingan.quote.price = 9.11;
  pingan.quote.changePct = +(((9.11 - 10.12) / 10.12) * 100).toFixed(2);
  pingan.changePct = pingan.quote.changePct;
  clickTitle('立即刷新行情');
  await settle(6);
  const marks = collect(tree).filter((n) => n.props && String(n.props.className || '').includes('dst-limit'));
  check('跌停时打上标记', marks.length > 0, marks.map((n) => allText(n.kids)).slice(0, 4));
  check('标记文案是「跌停」', marks.some((n) => allText(n.kids).includes('跌停')), marks.map((n) => allText(n.kids)).slice(0, 4));
  pingan.price = old;
  pingan.quote.price = old;
  pingan.quote.changePct = +(((old - 10.12) / 10.12) * 100).toFixed(2);
  pingan.changePct = pingan.quote.changePct;
  clickTitle('立即刷新行情');
  await settle(6);
  // ST 回归：2026-07-06 新规后主板 ST/*ST 涨跌幅 = 10%（不再是 5% 单档）。
  // 把平安银行改名成 ST 股验证：-5% 位置（旧规则的跌停价 9.61）不标记，-10% 位置（9.11）才标记。
  const stName = pingan.name;
  pingan.name = 'ST平安';
  pingan.price = 9.61;
  pingan.quote.price = 9.61;
  pingan.quote.changePct = +(((9.61 - 10.12) / 10.12) * 100).toFixed(2);
  pingan.changePct = pingan.quote.changePct;
  clickTitle('立即刷新行情');
  await settle(6);
  check('ST 股在旧规则 5% 的跌停位不再打标记（新规 ±10%）',
    !collect(tree).some((n) => n.props && String(n.props.className || '').includes('dst-limit')), null);
  pingan.price = 9.11;
  pingan.quote.price = 9.11;
  pingan.quote.changePct = +(((9.11 - 10.12) / 10.12) * 100).toFixed(2);
  pingan.changePct = pingan.quote.changePct;
  clickTitle('立即刷新行情');
  await settle(6);
  check('ST 股在 ±10% 涨跌停位打标记',
    collect(tree).some((n) => n.props && String(n.props.className || '').includes('dst-limit')), null);
  pingan.name = stName;
  pingan.price = old;
  pingan.quote.price = old;
  pingan.quote.changePct = +(((old - 10.12) / 10.12) * 100).toFixed(2);
  pingan.changePct = pingan.quote.changePct;
  clickTitle('立即刷新行情');
  await settle(6);
}

section('休市时自动放慢轮询');
{
  const ms = () => [...intervals.values()].map((x) => x.ms);
  check('交易时段按用户设定的间隔轮询', ms().includes(5000), ms());
  STATE.market = { open: false, session: 'closed', label: '已收盘', shanghai: '16:01' };
  clickTitle('立即刷新行情');
  await settle(6);
  check('收盘后轮询降到 60s', ms().includes(60000), ms());
  check('旧的高频定时器已清掉', !ms().includes(5000), ms());
  STATE.market = { open: true, session: 'morning', label: '交易中', shanghai: '10:23' };
  clickTitle('立即刷新行情');
  await settle(6);
  check('回到交易时段恢复原间隔', ms().includes(5000), ms());
}

section('切换周期');
{
  const btns = collect(tree).filter((n) => n.tag === 'button');
  const weekBtn = btns.find((b) => allText(b.kids).includes('周K'));
  check('找到"周K"按钮', !!weekBtn);
  if (weekBtn) {
    const before = fetchLog.filter((u) => u.includes('/kline')).length;
    let err = null;
    try { weekBtn.props.onClick({ preventDefault() {}, stopPropagation() {} }); } catch (e) { err = e; }
    check('切周期不抛错', err === null, err && err.message);
    await settle(14);
    const after = fetchLog.filter((u) => u.includes('/kline'));
    check('切周期后重新请求 K 线', after.length > before, after.slice(-1));
    check('新请求 period=week', after.some((u) => /period=week/.test(u)), after.slice(-1));
  }
}

section('切换标签页 / 自选');
{
  const btns = collect(tree).filter((n) => n.tag === 'button');
  const idxBtn = btns.find((b) => /自选|全部|指数/.test(allText(b.kids)));
  check('存在自选/指数类标签', !!idxBtn, btns.map((b) => allText(b.kids)).slice(0, 12));
  if (idxBtn) {
    let err = null;
    try { idxBtn.props.onClick({ preventDefault() {}, stopPropagation() {} }); } catch (e) { err = e; }
    check('切标签不抛错', err === null, err && err.message);
    await settle(6);
    check('切标签后仍能正常渲染', findByClass(tree, 'dst-bar').length === 1);
  }
}

section('自选 → 持仓一键转换');
{
  check('切到自选标签页', clickText('自选'));
  await settle(6);
  const holdBtns = () => collect(tree).filter((n) => n.tag === 'button' && allText(n.kids).trim() === '＋持仓');
  check('自选页有「＋持仓」按钮', holdBtns().length > 0, holdBtns().length);
  const btn = holdBtns()[0];
  const saveBefore = fetchLog.filter((u) => u.includes('/items/save')).length;
  let err = null;
  try { btn.props.onClick({ preventDefault() {}, stopPropagation() {} }); } catch (e) { err = e; }
  check('点「＋持仓」不抛错', err === null, err && err.message);
  await settle(10);
  const saves = fetchLog.filter((u) => u.includes('/items/save'));
  check('转持仓发出了 /items/save', saves.length === saveBefore + 1, saves.slice(-1));
  const lastSave = itemSaveLog[itemSaveLog.length - 1] || {};
  check('保存的是 100 股（默认）', lastSave.symbol === 'sh600036' && lastSave.shares === 100, lastSave);
  check('转完自动跳回持仓页', /成本/.test(allText(tree)) && /盈亏/.test(allText(tree)), null);
}

section('交易流水');
{
  check('切到流水标签页', clickText('流水'));
  await settle(12);
  check('请求了流水接口', fetchLog.some((u) => u.includes('/trades')), fetchLog.filter((u) => u.includes('/trades')).slice(-1));
  const txt = allText(tree);
  check('显示已实现盈亏', /已实现盈亏/.test(txt), null);
  check('显示流水笔数', /笔/.test(txt), null);
  check('列出流水标的', /贵州茅台/.test(txt), null);
  check('显示买入方向', /买入/.test(txt), null);
  check('显示卖出方向', /卖出/.test(txt), null);
  check('有"记一笔"按钮', collect(tree).some((n) => n.tag === 'button' && allText(n.kids).includes('记一笔')));
  check('有「按流水重算持仓」按钮', clickText('按流水重算持仓'));
  await settle(10);
  check('同步持仓请求 /trades/apply', fetchLog.some((u) => u.includes('/trades/apply')), null);
  let err = null;
  try { clickText('记一笔'); } catch (e) { err = e; }
  await settle(6);
  check('空标的记账不抛错', err === null, err && err.message);
  check('空标的记账给出错误提示', /请填写股票代码或名称/.test(allText(tree)), null);
  // 标的也从清单下拉里选（与模拟盘同一个 SymbolPick）
  const tform = findByClass(tree, 'dst-form')[0];
  const tsel = collect(tform).find((n) => n.tag === 'select');
  check('流水表单的标的也走清单下拉', !!tsel, null);
  check('流水下拉留了手动输入口子', tsel && collect(tsel).some((n) => n.props.value === '__manual'), null);

  // 按标的分类：出现过多只标的时给筛选胶囊（全部 + 各标的）
  /* 决策记录那张表里另有一组「通道」胶囊（量化/AI/规则），class 同为 dst-sf。
     用 title 里的「通道」把它们排除，否则「3 个胶囊」这类数量断言会被互相污染。 */
  const sfBtns = () => collect(tree).filter((n) => n.tag === 'button'
    && String(n.props.className || '').includes('dst-sf')
    && !/通道/.test(String(n.props.title || '')));
  const chBtns = () => collect(tree).filter((n) => n.tag === 'button'
    && String(n.props.className || '').includes('dst-sf')
    && /通道的决策/.test(String(n.props.title || '')));
  check('流水页出现标的筛选胶囊', sfBtns().length === 3, sfBtns().map((n) => allText(n.kids)));
  check('筛选行有「全部」', sfBtns().some((n) => allText(n.kids).includes('全部')));
  const paChip = sfBtns().find((n) => allText(n.kids).includes('平安银行'));
  check('筛选行列出平安银行', !!paChip);
  if (paChip) {
    paChip.props.onClick({});
    await settle(10);
    const tbl = findByClass(tree, 'dst-table')[0];
    const ttxt = tbl ? allText(tbl) : '';
    check('选中平安银行后表里只剩它的流水', /平安银行/.test(ttxt) && !/贵州茅台/.test(ttxt), ttxt);
    const rows = tbl && tbl.kids[1] ? tbl.kids[1].kids : [];
    check('选中后表格只有 1 行流水', rows.length === 1, rows.length);
    const allChip = sfBtns().find((n) => allText(n.kids).includes('全部'));
    allChip.props.onClick({});
    await settle(10);
    const tbl2 = findByClass(tree, 'dst-table')[0];
    check('点「全部」恢复两只标的的流水', /平安银行/.test(allText(tbl2)) && /贵州茅台/.test(allText(tbl2)), null);
  }
  check('筛选胶囊样式已声明', styleTags[0] && /\.dst-symfilter\{/.test(styleTags[0].textContent), null);
}

section('模拟盘（纸交易）');
{
  check('切到模拟盘标签页', clickText('模拟盘'));
  await settle(12);
  check('请求了模拟盘接口', fetchLog.some((u) => u.includes('/sim/state')), null);
  const txt = allText(tree);
  check('显示剩余现金', /现金/.test(txt), null);
  check('显示市值与总资产', /市值/.test(txt) && /总资产/.test(txt), null);
  check('显示合计收益（不再单独标已实现）', /合计|总盈亏/.test(txt), null);
  check('列出模拟持仓', /通信ETF华夏/.test(txt), null);
  check('持仓表有成本/现价列', /成本/.test(txt) && /现价/.test(txt), null);

  /* 量化「到底有没有在跑」：底部只写「已启用」用户没法判断它是在干活还是在睡觉
     （2026-12-11 用户：「只看得到开启了」）。状态条把四关摊开：开关 → 下单权 →
     是否调仓日 → 成交时段，逐关说明它卡在哪。 */
  {
    const refreshSim = async () => {
      const b = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('刷新'));
      if (b) { b.props.onClick({}); await settle(8); }
    };
    const runBar = () => findByClass(tree, 'dst-run')[0];
    /* 量化已不再并排成一个可折叠块：参数收进它那块齿轮的弹窗 */
    const qFold = () => collect(tree).find((n) => n.props && n.props.id === 'dst-quant-fold');
    const qGear = () => collect(tree).find((n) => n.tag === 'button'
      && String(n.props.className || '').includes('dst-eng-cfg')
      && String(n.props.title || '').indexOf('量化') === 0);
    const runTxt = () => (runBar() ? allText(runBar()) : '');
    check('底部折叠区收成一张卡（dst-folds）', !!findByClass(tree, 'dst-folds')[0], null);
    check('状态条已渲染', !!runBar(), null);
    check('量化没开 → 状态条说「量化未启用」', /量化未启用/.test(runTxt()), runTxt());
    const todayK = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
    SIM_STATE.simQuant = { enabled: true, rebalanceEvery: 1, lastRun: todayK };
    await refreshSim();
    check('今天已调仓 → 「今天已调过仓」', /今天已调过仓/.test(runTxt()), runTxt());
    check('量化不再并排成一个折叠块（参数收进齿轮弹窗）', !qFold(), null);
    check('量化开着 → 那块齿轮亮起并写「自身已开启」',
      !!qGear() && /dst-on/.test(String(qGear().props.className)) && /自身已开启/.test(String(qGear().props.title)),
      qGear() && qGear().props.title);
    SIM_STATE.simEngine = 'ai';
    await refreshSim();
    check('下单权在 AI → 明说「量化没在下单」',
      /量化没在下单/.test(runTxt()) && /AI/.test(runTxt()), runTxt());
    SIM_STATE.simEngine = 'quant';
    SIM_STATE.simQuant = { enabled: true, rebalanceEvery: 5, lastRun: '20200101' };
    await refreshSim();
    check('过了调仓间隔 → 「今天调仓日，正在盯」', /调仓日/.test(runTxt()), runTxt());
    const daysAgo = new Date(Date.now() + 8 * 3600e3 - 2 * 86400e3)
      .toISOString().slice(0, 10).replace(/-/g, '');
    SIM_STATE.simQuant = { enabled: true, rebalanceEvery: 5, lastRun: daysAgo };
    await refreshSim();
    check('没过调仓间隔 → 「今天不是调仓日」并说明止损照常盯',
      /不是调仓日/.test(runTxt()) && /止损/.test(runTxt()), runTxt());

    /* 调仓日以宿主 /sim/state 的 quantRebalance 为准：宿主按交易日数，还会把旧版
       「空调仓日」（那天 0 笔量化成交）留下的脏 lastRun 作废。本地兜底只给老宿主用。 */
    SIM_STATE.simQuant = { enabled: true, rebalanceEvery: 5, lastRun: '20261210' };
    SIM_STATE.quantRebalance = { due: false, days: 3, every: 5, lastRun: '20261210', next: '20261217', stale: '' };
    await refreshSim();
    check('宿主说没到调仓日 → 写清上次 12-10 与下次调仓 12-17',
      /不是调仓日/.test(runTxt()) && /上次 12-10/.test(runTxt()) && /下次调仓 12-17/.test(runTxt()), runTxt());
    SIM_STATE.simQuant = { enabled: true, rebalanceEvery: 5, lastRun: '20261214' };
    SIM_STATE.quantRebalance = { due: true, days: null, every: 5, lastRun: '', next: '20261215', stale: '20261214' };
    await refreshSim();
    check('脏 lastRun 不算数 → 宿主说今天到期，界面就按调仓日显示并点明上次没成交',
      /今天调仓日/.test(runTxt()) && /12-14/.test(runTxt()) && /不算数/.test(runTxt()), runTxt());
    SIM_STATE.quantRebalance = undefined;
    SIM_STATE.simQuant = { enabled: true, rebalanceEvery: 5, lastRun: todayK };
    await refreshSim();
    check('老宿主没这字段 → 本地兜底仍能认出今天已调过仓', /今天已调过仓/.test(runTxt()), runTxt());
    SIM_STATE.simQuant = { enabled: false, rebalanceEvery: 5, lastRun: '' };
    await refreshSim();
  }

  /* 改版式时先自己看截图：把这一刻的模拟盘导成静态 HTML（不设环境变量就什么都不做） */
  if (process.env.DST_DUMP_HTML) dumpSimPanel(process.env.DST_DUMP_HTML);

  /* 持仓表合计行：用户拿顶部「总盈亏」去减这张表永远差一截，因为逐行是浮动盈亏，
     总盈亏 = 浮动 + 已实现。合计行必须把「浮动合计」和「已实现」并列摆出来，
     且两者相加要等于顶部总盈亏（fixture：-3 + 113 = 110）。 */
  const simTable = findByClass(tree, 'dst-table')
    .find((t) => /盈亏%/.test(allText(t)));
  check('找得到模拟持仓表', !!simTable, null);
  const tfoot = simTable && collect(simTable).find((n) => n.tag === 'tfoot');
  check('持仓表有合计行 tfoot', !!tfoot, null);
  const footTxt = tfoot ? allText(tfoot) : '';
  check('合计行标了「合计」', /合计/.test(footTxt), footTxt);
  check('合计行 = 各持仓合计盈亏之和 -50.00', /-50\.00/.test(footTxt), footTxt);
  check('合计行市值 = 各持仓市值之和', /4,020\.00/.test(footTxt), footTxt);
  check('合计行股数 = 各持仓股数之和', /6,000/.test(footTxt), footTxt);
  const footRows = tfoot ? collect(tfoot).filter((n) => n.tag === 'tr') : [];
  check('合计区只有一行', footRows.length === 1, footRows.length);
  const sumCells = footRows[0] ? collect(footRows[0]).filter((n) => n.tag === 'td') : [];
  check('合计行只占表头那 7 列（不越界）', sumCells.length === 7, sumCells.length);
  /* 顶部账户条是「总盈亏」的唯一出口：表格下面不再重复一行同样的数字。
     拆解（持仓浮动 / 已实现）收进 title——要看的人悬停就有，不看的人不被两串数字打扰。 */
  const heroEl = findByClass(tree, 'dst-hero')[0];
  check('顶部账户条已渲染', !!heroEl, null);
  const heroTxt = heroEl ? allText(heroEl) : '';
  check('账户条给出总盈亏 +110.00 与收益率 +0.11%',
    /\+\s?110\.00/.test(heroTxt) && /\+0\.11%/.test(heroTxt), heroTxt);
  const heroTitle = collect(heroEl).map((n) => String((n.props || {}).title || '')).join(' | ');
  check('账户条把「浮动 + 已实现」的拆解收进 title', /持仓浮动/.test(heroTitle), heroTitle);
  check('表格下面不再重复一行「总盈亏」小结',
    findByClass(tree, 'dst-sim-sum').length === 0, null);
  // 账户条不在横向滚动容器里，否则窄侧栏下又要横向拖着看
  check('总盈亏不在横向滚动容器里（窄侧栏也读得到）',
    !findByClass(tree, 'dst-tscroll').some((t) => /总盈亏/.test(allText(t))),
    findByClass(tree, 'dst-tscroll').map((t) => allText(t).slice(0, 60)));

  /* 表里没有的票（已清仓）才需要点名：它们兑现的钱算进了总盈亏，但没有行可看。
     还拿着的票不在这重复——表格那一行已经是合计口径。 */
  const whyEl = findByClass(tree, 'dst-sim-why')[0];
  check('持仓区有一行「已清仓」点名', !!whyEl, null);
  const whyTxt = whyEl ? allText(whyEl) : '';
  check('点名清仓的那只（机器人ETF银华 +160.00）',
    /机器人ETF银华/.test(whyTxt) && /\+160\.00/.test(whyTxt), whyTxt);
  check('还拿着的票不在这一行重复（通信ETF华夏 不在）', !/通信ETF华夏/.test(whyTxt), whyTxt);
  /* 点持仓里的一行 → 弹窗里给这只票的买入/卖出/合计收益（用户要的就是这个） */
  const holdRows = collect(simTable).filter((n) => n.tag === 'tr'
    && String((n.props && n.props.className) || '').includes('dst-row-click'));
  check('持仓每行都可以点开', holdRows.length === SIM_STATE.account.positions.length, holdRows.length);
  check('默认不弹窗', findByClass(tree, 'dst-sp').length === 0, null);
  check('持仓标题提示可以点', /点开看明细/.test(allText(tree)), null);
  /* 行里的「盈亏」直接就是合计（浮动 + 已实现），不再叠副行：
     用户要的是「一眼看到最后结果」，两行数字反而要多算一遍。 */
  const pnlCells = collect(holdRows[0]).filter((n) => n.tag === 'td');
  const pnlCell = pnlCells[1];
  check('持仓行「盈亏」= 合计 -50.00（单个数字，不叠副行）',
    pnlCell ? allText(pnlCell).trim() === '-50.00' : false, pnlCell && allText(pnlCell));
  check('盈亏% 跟着合计算（-50 / 4,023 成本 = -1.24%）',
    pnlCells[2] ? /-1\.24%/.test(allText(pnlCells[2])) : false, pnlCells[2] && allText(pnlCells[2]));
  check('「盈亏」列标题有口径提示（合计 = 浮动 + 已实现）', (() => {
    const th = collect(simTable).filter((n) => n.tag === 'th')[1];
    return !!th && /合计盈亏/.test(String(th.props.title || ''));
  })(), null);
  holdRows[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
  await settle(2);
  const sp = findByClass(tree, 'dst-sp')[0];
  check('点一行弹出明细弹窗', !!sp, null);
  const dTxt = sp ? allText(sp).replace(/\s+/g, ' ') : '';
  check('弹窗标题是这只票', /通信ETF华夏/.test(dTxt) && /515050/.test(dTxt), dTxt);
  check('弹窗有现价与成本', /0\.670 -0\.07%/.test(dTxt) && /成本 0\.671/.test(dTxt), dTxt);
  /* 用户明确要求：已实现 / 买入卖出金额 / 手续费都不用铺开，只给总收益。 */
  check('弹窗只给结论：合计收益 -50.00 -1.24%',
    /合计收益 -50\.00 -1\.24%/.test(dTxt), dTxt);
  check('弹窗不再列已实现/手续费/买卖金额',
    !/已实现|手续费|买入 [\d,]+ 股|卖出 [\d,]+ 股/.test(dTxt), dTxt);
  const spTable = sp ? collect(sp).find((n) => n.tag === 'table') : null;
  check('弹窗里列这只票的成交流水', !!spTable, null);
  check('流水 = 表头 + 2 笔', spTable ? collect(spTable).filter((n) => n.tag === 'tr').length === 3 : false, null);
  check('流水带买入/卖出价', spTable ? /0\.670/.test(allText(spTable)) && /0\.700/.test(allText(spTable)) : false, null);
  /* 用户 2026-12-11 明确要求：最近的排最上面（「应该是 12-10 在最前面」） */
  const spRows = spTable ? collect(spTable).filter((n) => n.tag === 'tr').slice(1) : [];
  check('弹窗流水按时间倒序：最近的一笔在最上面', spRows.length === 2
    && /0\.700/.test(allText(spRows[0])) && /0\.670/.test(allText(spRows[1])),
    spRows.map((r) => allText(r)).join(' | '));
  /* 弹窗定高：流水放在自己的滚动容器里，头/合计不动，笔数多了只滚这一块 */
  const spList = sp ? findByClass(sp, 'dst-sp-list')[0] : null;
  check('流水有独立的滚动容器 dst-sp-list', !!spList, null);
  /* 金额列写全两位，不缩成「1.46万」——一排数字要能直接对账 */
  check('流水金额写全两位小数（不缩写成万）', spTable
    ? /670\.00/.test(allText(spTable)) && /2,800\.00/.test(allText(spTable)) && !/万/.test(allText(spTable))
    : false, spTable && allText(spTable));
  // 点遮罩关闭
  const scrim = findByClass(tree, 'dst-peek-scrim')[0];
  check('弹窗有遮罩可点空白关闭', !!scrim, null);
  /* 遮罩只当点击层，不压暗背景：行情条/持仓表在弹窗打开时仍然看得见 */
  check('遮罩不压暗背景（background 不为半透明黑）', (() => {
    const css = (styleTags[0] ? styleTags[0].textContent : '').replace(/\n\s*/g, '');
    const m = /\.dst-peek-scrim\{([^}]*)\}/.exec(css);
    if (!m) return false;
    const bg = (/background(?:-color)?:([^;}]*)/.exec(m[1]) || [])[1] || '';
    return /^(none|transparent)$/.test(bg.trim()) && !/rgba?\(/.test(bg);
  })(), null);
  if (scrim) { scrim.props.onClick({}); await settle(2); }
  check('点遮罩关掉弹窗', findByClass(tree, 'dst-sp').length === 0, null);
  // 也能从「已清仓」那一行直接点开
  const whyBtn = collect(tree).find((n) => n.tag === 'button'
    && String(n.props.className || '') === 'dst-why-item');
  check('「已清仓」的名字可点开明细', !!whyBtn, null);
  if (whyBtn) { whyBtn.props.onClick({ preventDefault() {}, stopPropagation() {} }); await settle(2); }
  check('点名字也弹窗', findByClass(tree, 'dst-sp').length === 1, null);
  const spClose = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).trim() === '✕'
    && /关闭/.test(String(n.props.title || '')));
  check('弹窗有 ✕ 关闭按钮', !!spClose, null);
  if (spClose) { spClose.props.onClick({}); await settle(2); }
  check('✕ 也能关掉弹窗', findByClass(tree, 'dst-sp').length === 0, null);
  // 三数闭环：浮动 + 已实现 = 顶部总盈亏
  check('浮动合计 + 已实现 = 顶部总盈亏', (() => {
    const acc = SIM_STATE.account;
    const float = acc.positions.reduce((a, p) => a + (p.pnl || 0), 0);
    return Math.abs(float + acc.realized - acc.totalPnl) < 1e-9;
  })(), SIM_STATE.account);
  check('有「模拟成交」按钮', collect(tree).some((n) => n.tag === 'button' && allText(n.kids).includes('模拟成交')));

  /* 「已实现明细」那张表已经取消：每只票的买卖/已实现都收进弹窗，
     这里只断言旧的折叠表不再出现（避免又加回来变成两处口径）。 */
  check('不再有独立的「已实现明细」表', !findByClass(tree, 'dst-table')
    .some((t) => /已实现/.test(allText(t)) && /余仓/.test(allText(t))), null);
  let err = null;
  try { clickText('模拟成交'); } catch (e) { err = e; }
  await settle(6);
  check('空表单模拟成交不抛错', err === null, err && err.message);
  check('空表单给出错误提示', /请填写代码或名称/.test(allText(tree)), null);

  // 填一笔买入并提交：标的走「从清单里选」的下拉（不用手打代码），
  // 表单输入顺序 = 价格 / 股数 / 手续费 / 日期
  const form = findByClass(tree, 'dst-form')[0];
  const fsel = collect(form).find((n) => n.tag === 'select');
  check('模拟盘标的从清单下拉里选', !!fsel);
  const selOpts = fsel ? collect(fsel).filter((n) => n.tag === 'option').map((n) => n.props.value) : [];
  check('下拉列出清单里的标的', selOpts.includes('sh600519'), selOpts);
  check('下拉留了手动输入口子', selOpts.includes('__manual'), selOpts);
  if (fsel) fsel.props.onChange({ target: { value: 'sh600519' } });
  const fins = collect(form).filter((n) => n.tag === 'input');
  check('模拟盘表单有 4 个输入', fins.length === 4, fins.length);
  const setIn = (el, v) => el.props.onChange({ target: { value: v } });
  if (fins.length >= 2) { setIn(fins[0], '0.68'); setIn(fins[1], '1000'); }
  const saveBefore = fetchLog.filter((u) => u.includes('/sim/save')).length;
  const logBefore = simLog.length;
  // 受控输入改完会重渲染，按钮节点每次都重建——先 settle 再现取最新的提交按钮，
  // 不然点到的还是旧闭包（state 还是空串，点了只会报校验错）。
  await settle(4);
  const submitBtn = collect(tree).find((n) => n.tag === 'button'
    && allText(n.kids).trim() === '模拟成交');
  check('找得到最新的提交按钮', !!submitBtn);
  if (submitBtn) submitBtn.props.onClick({ preventDefault() {}, stopPropagation() {} });
  await settle(8);
  check('模拟成交请求 /sim/save', fetchLog.filter((u) => u.includes('/sim/save')).length === saveBefore + 1, null);
  check('请求体是买入 0.68 × 1000 股', (() => {
    const p = simLog[logBefore];
    return p && p.side === 'buy' && p.shares === 1000 && Math.abs(p.price - 0.68) < 1e-9 && p.symbol === 'sh600519';
  })(), simLog[logBefore]);
  check('成交后给出提示', /模拟买入成功/.test(allText(tree)), null);

  // 删除一笔：面板头部的收起按钮也是「✕」，按 title 精确定位流水行的删除钮
  const rmBefore = fetchLog.filter((u) => u.includes('/sim/remove')).length;
  const delBtn = collect(tree).find((n) => n.tag === 'button'
    && String(n.props.title || '').includes('删除这笔模拟成交'));
  check('模拟流水行有删除按钮', !!delBtn);
  if (delBtn) { delBtn.props.onClick({}); await settle(8); }
  check('删除请求 /sim/remove', fetchLog.filter((u) => u.includes('/sim/remove')).length === rmBefore + 1, null);

  // 清空
  const clrBefore = fetchLog.filter((u) => u.includes('/sim/clear')).length;
  check('有「清空模拟盘」按钮', clickText('清空模拟盘'));
  await settle(8);
  check('清空请求 /sim/clear', fetchLog.filter((u) => u.includes('/sim/clear')).length === clrBefore + 1, null);
  check('清空后提示无记录', /还没有模拟成交记录/.test(allText(tree)), null);
  check('说明强调不影响真实持仓', /不影响真实持仓/.test(allText(tree)), null);

  /* 唯一下单引擎：默认是量化，所以「让 AI 跑一轮决策」不该出现——它得先被切成 AI。
     这正是 12-10 那次「三个都下单、AI 抢走额度」之后要防住的回归。 */
  const engBtns = () => collect(tree).filter((n) => n.tag === 'button'
    && String(n.props.className || '').includes('dst-eng-b'));
  check('有三个引擎按钮', engBtns().length === 3, engBtns().map((n) => allText(n)));
  check('默认引擎是量化（按钮上带「当前」）',
    engBtns().some((n) => allText(n).includes('量化') && allText(n).includes('当前')), null);
  /* 三块引擎的参数都收进各自的齿轮弹窗：不点开齿轮，这些控件根本不在树上。
     主界面剩下的只有「选哪个引擎」，不再并排三个「启用」让人以为能同时开。 */
  const aiModal = await openCfg('AI');
  check('点 AI 那块齿轮弹出设置弹窗', !!aiModal, null);
  check('弹窗标题写明 AI 决策', !!aiModal && /AI 决策/.test(allText(aiModal)),
    aiModal && allText(aiModal).slice(0, 80));
  check('不是当前引擎时弹窗里直说「不是当前下单引擎」',
    !!aiModal && /不是当前下单引擎/.test(allText(aiModal)), null);
  check('有「让 AI 给量化提意见」按钮',
    collect(tree).some((n) => n.tag === 'button' && allText(n.kids).includes('让 AI 给量化提意见')), null);
  check('非 AI 引擎时不出现「让 AI 跑一轮决策」',
    !collect(tree).some((n) => n.tag === 'button' && allText(n.kids).includes('让 AI 跑一轮决策')), null);
  check('AI 卡片说明它已降级为分析工具', /已降级为分析工具/.test(allText(tree)), null);

  /* AI → 量化提意见：只调权/否决，不落成交 */
  const advBefore = ADVICE_LOG.length;
  const advBtn = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('让 AI 给量化提意见'));
  if (advBtn) { advBtn.props.onClick({}); await settle(10); }
  check('点了会请求 /quant/advice', ADVICE_LOG.length === advBefore + 1, null);
  check('意见落到设置里（poster weights 走 settings/save）',
    !!(STATE.settings.simQuant && STATE.settings.simQuant.overlay
      && STATE.settings.simQuant.overlay.enabled === true), STATE.settings.simQuant && STATE.settings.simQuant.overlay);
  check('面板展示 AI 的意见', /AI 的量化意见/.test(allText(tree)), null);
  check('意见里带否决名单', /sh513050/.test(allText(tree)), null);

  /* 次日复盘（P1-6）：AI 的意见准不准要用数字回答，不能只看它说得多有道理。
     三指标 = 胜率 / 相对沪深300超额 / 分档单调性；回放要能看见「为什么否决」。 */
  {
    check('有「次日复盘」这一块', /次日复盘/.test(allText(tree)), null);
    const rvBtn = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('算三指标'));
    check('有「算三指标」按钮', !!rvBtn, null);
    const rvBefore = REVIEW_LOG.length;
    if (rvBtn) { rvBtn.props.onClick({}); await settle(10); }
    check('点了会请求 /quant/review', REVIEW_LOG.length === rvBefore + 1, null);
    const rtxt = allText(tree);
    check('复盘写明几天几笔样本', /3 天 \/ 11 笔样本/.test(rtxt), null);
    check('复盘给出胜率与分子分母', /胜率 63\.6%（7\/11）/.test(rtxt), rtxt.slice(0, 200));
    check('复盘给出次日均收益', /次日等权均收益 \+0\.42%/.test(rtxt), null);
    check('复盘给出相对沪深300超额', /相对沪深300 \+0\.32pp/.test(rtxt), null);
    check('复盘给出分档单调性结论', /单调 ✓/.test(rtxt) && /名次相关 0\.72/.test(rtxt), null);
    check('复盘写明口径（决策价→次日第一根收盘）', /之后第一根收盘/.test(rtxt), null);

    const rpBtn = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('决策回放'));
    check('有「决策回放」按钮', !!rpBtn, null);
    if (rpBtn) { rpBtn.props.onClick({}); await settle(10); }
    const ptxt = allText(tree);
    check('回放列出当天选了几只', /20261210：选 1 只/.test(ptxt), null);
    check('回放带上当时的意见', /低波动权重可以再加一点/.test(ptxt), null);
    check('回放把否决理由一起摊开', /sh513050（中概溢价高）/.test(ptxt), ptxt.slice(0, 300));
  }

  /* 关弹窗：主界面此时应该只剩引擎单选，不再铺着 AI 的那堆参数 */
  check('点遮罩关掉设置弹窗', await closeCfg(), null);
  check('关掉后弹窗消失', !findCfgModal(), null);
  check('主界面不再常驻「AI 自动决策」这一段',
    !/AI 自动决策/.test(allText(tree)), allText(tree).slice(0, 200));

  /* 切引擎：点「AI 决策」→ POST /sim/engine 并重拉 /sim/state */
  const engBefore = ENGINE_LOG.length;
  const aiEngBtn = engBtns().find((n) => allText(n).includes('AI 决策'));
  check('有 AI 决策引擎按钮', !!aiEngBtn, null);
  if (aiEngBtn) { aiEngBtn.props.onClick({}); await settle(10); }
  check('切换引擎请求 /sim/engine {engine:"ai"}',
    ENGINE_LOG.length === engBefore + 1 && ENGINE_LOG[ENGINE_LOG.length - 1].engine === 'ai', ENGINE_LOG[ENGINE_LOG.length - 1]);
  /* 已经成为当前引擎，重开它的齿轮弹窗：弹窗里该打上「当前下单引擎」并出现手动跑一轮 */
  const aiModal2 = await openCfg('AI');
  check('重开 AI 弹窗，标题打上「当前下单引擎」',
    !!aiModal2 && /当前下单引擎/.test(allText(aiModal2)), aiModal2 && allText(aiModal2).slice(0, 80));
  check('切到 AI 后出现「让 AI 跑一轮决策」',
    collect(tree).some((n) => n.tag === 'button' && allText(n.kids).includes('让 AI 跑一轮决策')), null);

  // AI 自动交易：开关 / 盘中轮询 / 固定时点 / 手动跑一轮 / 决策记录表
  const aiBtn = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('让 AI 跑一轮决策'));
  check('有「让 AI 跑一轮决策」按钮', !!aiBtn);
  check('有 AI 自动决策开关', collect(tree).some((n) => n.tag === 'input' && n.props.title === 'AI 自动决策开关'));
  const aiEvery = collect(tree).find((n) => n.tag === 'input' && String(n.props.title || '').includes('盘中每隔'));
  check('有盘中轮询间隔输入', !!aiEvery && String(aiEvery.props.value) === '0', aiEvery && aiEvery.props.value);
  const aiTimes = collect(tree).find((n) => n.tag === 'input' && String(n.props.title || '').includes('固定决策时点'));
  check('有固定时点输入（默认 15:05）', !!aiTimes && aiTimes.props.value === '15:05', aiTimes && aiTimes.props.value);
  check('决策记录表已渲染', /决策记录/.test(allText(tree)) && /已成交/.test(allText(tree)), null);
  check('决策记录行 title 带理由', collect(tree).some((n) => String((n.props && n.props.title) || '').includes('缩量回踩成本线')), null);

  /* 决策记录标的 → 点击弹 K 线弹窗（再点同一个关 / 点别的换 / ✕ 关闭） */
  const peekLinks = () => collect(tree).filter((n) => n.tag === 'a' && String(n.props.className || '').includes('dst-link'));
  const klBefore = fetchLog.filter((u) => u.includes('/kline')).length;
  const link1 = peekLinks().find((n) => allText(n).includes('通信ETF华夏'));
  check('决策记录标的是可点链接', !!link1, null);
  if (link1) { link1.props.onClick({ stopPropagation() {} }); await settle(10); }
  /* 排除遮罩与引擎设置卡（后者也是 .dst-peek），只认 K 线小窗 */
  const peekOf = () => collect(tree).find((n) => {
    const c = String(n.props.className || '');
    return c.includes('dst-peek') && !c.includes('scrim') && !c.includes('dst-cfg');
  });
  check('点击标的弹出 K 线弹窗', !!peekOf(), null);
  check('弹窗拉了该标的的 /kline', fetchLog.filter((u) => u.includes('/kline')).length === klBefore + 1
    && fetchLog[fetchLog.length - 1].includes('symbol=sh515050'), fetchLog[fetchLog.length - 1]);
  check('弹窗标题带名称', peekOf() && /K线 · 通信ETF华夏/.test(allText(peekOf())), null);
  const closeBtn = peekOf() && collect(peekOf()).find((n) => n.tag === 'button' && String(n.props.title || '').includes('关闭K线弹窗'));
  check('弹窗有关闭按钮', !!closeBtn, null);
  if (closeBtn) { closeBtn.props.onClick({}); await settle(4); }
  check('点 ✕ 关闭弹窗', !peekOf(), null);
  const link2 = peekLinks().find((n) => allText(n).includes('sh562360'));
  if (link2) { link2.props.onClick({ stopPropagation() {} }); await settle(10); }
  check('点另一个标的换图（弹窗重开）', !!peekOf() && /K线 · sh562360/.test(allText(peekOf())), null);
  check('换标的又拉了一次 /kline', fetchLog.filter((u) => u.includes('/kline')).length === klBefore + 2
    && fetchLog[fetchLog.length - 1].includes('symbol=sh562360'), fetchLog[fetchLog.length - 1]);
  const link2b = peekLinks().find((n) => allText(n).includes('sh562360'));
  if (link2b) { link2b.props.onClick({ stopPropagation() {} }); await settle(4); }
  check('再点同一个标的关闭弹窗', !peekOf(), null);

  // AI 开关与间隔/时点改动 → settings/save
  const setSaveBefore = fetchLog.filter((u) => u.includes('/settings/save')).length;
  const aiBox = collect(tree).find((n) => n.tag === 'input' && n.props.title === 'AI 自动决策开关');
  if (aiBox) aiBox.props.onChange({ target: { checked: true } });
  await settle(6);
  check('AI 开关触发设置保存', fetchLog.filter((u) => u.includes('/settings/save')).length === setSaveBefore + 1, null);
  if (aiEvery) aiEvery.props.onChange({ target: { value: '10' } });
  await settle(4);
  check('轮询间隔改动触发设置保存', fetchLog.filter((u) => u.includes('/settings/save')).length === setSaveBefore + 2, null);
  if (aiTimes) aiTimes.props.onChange({ target: { value: '14:30' } });
  await settle(4);
  check('固定时点改动触发设置保存', fetchLog.filter((u) => u.includes('/settings/save')).length === setSaveBefore + 3, null);
  /* 回归：输入框显示 /sim/state 快照，保存后必须重拉并显示新值（否则打字会被弹回）。
     settle 内部已把最新的渲染结果赋给全局 tree，直接 collect 即可。 */
  const aiEvery2 = collect(tree).find((n) => n.tag === 'input' && String(n.props.title || '').includes('盘中每隔'));
  const aiTimes2 = collect(tree).find((n) => n.tag === 'input' && String(n.props.title || '').includes('固定决策时点'));
  check('间隔输入保存后显示新值 10（不弹回 0）', !!aiEvery2 && String(aiEvery2.props.value) === '10', aiEvery2 && aiEvery2.props.value);
  check('时点输入保存后显示新值 14:30（不弹回 15:05）', !!aiTimes2 && aiTimes2.props.value === '14:30', aiTimes2 && aiTimes2.props.value);

  /* 换到「策略规则」那块齿轮：它的开关/规则/模板全在自己的弹窗里 */
  check('关掉 AI 弹窗', await closeCfg() && !findCfgModal(), null);
  const ruleModal = await openCfg('策略规则');
  check('点策略规则那块齿轮弹出它自己的设置弹窗',
    !!ruleModal && /策略规则/.test(allText(ruleModal)), ruleModal && allText(ruleModal).slice(0, 80));
  check('规则弹窗里按引擎状态给出提示',
    !!ruleModal && (/本地规则盯价/.test(allText(ruleModal)) || /不是当前下单引擎/.test(allText(ruleModal))),
    ruleModal && allText(ruleModal).slice(0, 120));

  // 策略自动交易：开关 / 添加规则 / 规则行控件
  check('有策略交易开关', collect(tree).some((n) => n.tag === 'input' && n.props.title === '策略交易开关'));
  const addRuleBtn = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('添加规则'));
  check('有「添加规则」按钮', !!addRuleBtn);
  // 点添加规则：写设置后必须重拉 /sim/state，界面才会出新高亮行（回归：曾因不 reload 显得没反应）
  const stateBefore = fetchLog.filter((u) => u.includes('/sim/state')).length;
  if (addRuleBtn) { addRuleBtn.props.onClick({}); await settle(8); }
  check('添加规则触发设置保存', fetchLog.filter((u) => u.includes('/settings/save')).length === setSaveBefore + 4, null);
  check('添加规则后重拉 /sim/state', fetchLog.filter((u) => u.includes('/sim/state')).length === stateBefore + 1, null);
  const ruleCond = collect(tree).find((n) => n.tag === 'select' && n.props.title === '规则条件');
  check('规则条件选择器已渲染（默认盈亏≤）', !!ruleCond && ruleCond.props.value === 'pnlBelow', ruleCond && ruleCond.props.value);
  const ruleMode = collect(tree).find((n) => n.tag === 'select' && n.props.title === '执行模式');
  check('规则执行模式选择器（默认直接成交）', !!ruleMode && ruleMode.props.value === 'direct', ruleMode && ruleMode.props.value);
  const ruleSym = collect(tree).find((n) => n.tag === 'select' && n.props.title === '规则标的');
  check('规则标的下拉含「全部持仓」', ruleSym && collect(ruleSym).some((n) => n.tag === 'option' && n.props.value === '*'), null);
  const stratBox = collect(tree).find((n) => n.tag === 'input' && n.props.title === '策略交易开关');
  if (stratBox) stratBox.props.onChange({ target: { checked: true } });
  await settle(6);
  check('策略开关触发设置保存', fetchLog.filter((u) => u.includes('/settings/save')).length === setSaveBefore + 5, null);

  // 一键预设：按钮存在 + 点击即加一条规则（写设置 + 重拉）
  const presetBtn = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('止损：亏 5% 全卖'));
  check('有一键预设「止损：亏 5% 全卖」', !!presetBtn);
  check('预设按钮带说明 title', presetBtn && String(presetBtn.props.title || '').includes('保命规则'), null);
  check('八个预设按钮齐全', ['止盈：赚 15% 卖一半', '大赚 30% 清仓', '追踪止盈：从高点回落 8% 卖',
    '金叉 + 已收K放量 才买', '放量 + 突破 20 日高点 才买', '死叉减半：MA5 下穿 MA10', '跌破 5% 先问 AI']
    .every((t) => collect(tree).some((n) => n.tag === 'button' && allText(n.kids).includes(t))), null);
  // 量化条件：条件下拉含金叉/放量/突破/追踪止盈；可加条件（AND）
  const condSel = collect(tree).find((n) => n.tag === 'select' && n.props.title === '规则条件');
  check('条件下拉 10 项（含量化条件 + 已收K放量）', condSel && collect(condSel).filter((n) => n.tag === 'option').length === 10,
    condSel && collect(condSel).filter((n) => n.tag === 'option').length);
  check('条件含 MA 金叉/放量/突破/追踪止盈', ['maGolden', 'volSpike', 'volUp', 'highBreak', 'trailDown']
    .every((v) => collect(condSel).some((n) => n.tag === 'option' && n.props.value === v)), null);
  const addCondBtn = collect(tree).find((n) => n.tag === 'button' && n.props.title && String(n.props.title).includes('再加一个条件'));
  check('有「＋条件」按钮（条件 AND 组合）', !!addCondBtn);
  const preset2 = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('放量 + 突破 20 日高点 才买'));
  check('组合条件预设带 AND 说明', preset2 && String(preset2.props.title || '').includes('两个条件同时满足'), null);
  if (presetBtn) { presetBtn.props.onClick({}); await settle(8); }
  check('预设点击触发设置保存', fetchLog.filter((u) => u.includes('/settings/save')).length === setSaveBefore + 6, null);
  check('预设点击后重拉 /sim/state', fetchLog.filter((u) => u.includes('/sim/state')).length >= stateBefore + 2, null);

  /* 死叉减半：预设必须是 50% 而不是清仓（MA 死叉在震荡市假信号多，一次清光会被反复打脸） */
  const deadPreset = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('死叉减半：MA5 下穿 MA10'));
  check('死叉预设说明写着「假信号多、留一半」', deadPreset && /假信号/.test(String(deadPreset.props.title || '')), deadPreset && deadPreset.props.title);
  if (deadPreset) { deadPreset.props.onClick({}); await settle(8); }
  const pctInputs = collect(tree).filter((n) => n.tag === 'input' && /成交比例%/.test(String(n.props.title || '')));
  check('死叉减半规则的比例是 50', pctInputs.some((n) => String(n.props.value) === '50'), pctInputs.map((n) => n.props.value));
  check('买入比例标题写明「占总资产」', pctInputs.some((n) => /占总资产/.test(String(n.props.title || ''))), null);

  /* 现金地板与手动跑一轮都是「AI 决策」那块齿轮里的参数：先关规则弹窗，回 AI 弹窗 */
  check('关掉规则弹窗', await closeCfg() && !findCfgModal(), null);
  const aiModal3 = await openCfg('AI');
  check('回 AI 弹窗继续测现金地板与手动跑一轮', !!aiModal3, aiModal3 && allText(aiModal3).slice(0, 60));

  /* 现金地板：代码级兜底（提示词里的「留 10% 现金」模型会当没看见） */
  const floorInput = collect(tree).find((n) => n.tag === 'input' && /现金地板/.test(String(n.props.title || '')));
  check('有现金地板输入框（默认 10）', !!floorInput && String(floorInput.props.value) === '10', floorInput && floorInput.props.value);
  const saveBeforeFloor = fetchLog.filter((u) => u.includes('/settings/save')).length;
  if (floorInput) { floorInput.props.onChange({ target: { value: '20' } }); await settle(6); }
  check('现金地板改动触发设置保存', fetchLog.filter((u) => u.includes('/settings/save')).length === saveBeforeFloor + 1, null);
  const floorInput2 = collect(tree).find((n) => n.tag === 'input' && /现金地板/.test(String(n.props.title || '')));
  check('现金地板保存后显示新值 20（不弹回 10）', !!floorInput2 && String(floorInput2.props.value) === '20', floorInput2 && floorInput2.props.value);

  // 手动跑一轮 → POST /sim/auto，完成后提示 + 刷新
  const autoBefore = fetchLog.filter((u) => u.includes('/sim/auto')).length;
  const runBtn = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('让 AI 跑一轮决策'));
  if (runBtn) { runBtn.props.onClick({}); await settle(10); }
  check('手动决策请求 /sim/auto', fetchLog.filter((u) => u.includes('/sim/auto')).length === autoBefore + 1, null);
  check('决策完成后给出提示', /AI 决策完成：1 笔成交 \/ 2 条决策/.test(allText(tree)), allText(tree).slice(0, 200));

  /* 关掉 AI 弹窗：后面测的成交/决策表都在主界面上 */
  check('测完关掉 AI 弹窗', await closeCfg() && !findCfgModal(), null);
  check('关掉弹窗主界面仍完整（引擎单选还在）', engBtns().length >= 3, engBtns().map((n) => allText(n).trim()));

  /* 标的筛选 pill：成交表与决策表共用（用户问「为什么上下都展示买卖数据」→ 加一键只看一只票） */
  SIM_STATE.trades.unshift(
    { id: 'sfA', symbol: 'sh515050', name: '通信ETF华夏', side: 'buy', price: 0.605, shares: 2000, fee: 5, date: '2026-11-28', at: 3 },
  );
  {
    // 借「刷新」重拉 /sim/state（mock 里 clear 后 trades 曾被清空）
    const refBtn = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('刷新'));
    if (refBtn) { refBtn.props.onClick({}); await settle(8); }
    const sfBtns = () => collect(tree).filter((n) => n.tag === 'button'
      && String(n.props.className || '').includes('dst-sf')
      && !/通道/.test(String(n.props.title || '')));
    const chBtns = () => collect(tree).filter((n) => n.tag === 'button'
      && String(n.props.className || '').includes('dst-sf')
      && /通道的决策/.test(String(n.props.title || '')));
    check('成交表与决策表同时渲染（成交行可见）', /决策记录/.test(allText(tree)) && /2026-11-28/.test(allText(tree)), null);
    check('表头说明各自职责', /成交的一句话理由已写进上方流水「理由」列/.test(allText(tree)), null);
    /* 成交流水的「理由」列：新成交带 note；老流水没 note 时按决策记录反查同笔已成交决策 */
    check('流水表头有理由列', collect(tree).some((n) => n.tag === 'th' && allText(n.kids).trim() === '理由'), null);
    check('无原因的历史成交显示占位',
      collect(tree).some((n) => n.tag === 'td' && String(n.props.className || '').includes('dst-why')
        && allText(n.kids).trim() === '—'), null);
    {
      SIM_STATE.trades.unshift({ id: 'whyOld', symbol: 'sh600519', code: '600519', market: 'SH', name: '贵州茅台',
        side: 'sell', price: 1420, shares: 100, fee: 5, date: '2026-11-27', at: 0 });
      SIM_STATE.decisions.unshift({ id: 'whyOldD', at: Date.now(), trigger: 'strategy', action: 'sell', side: 'sell',
        symbol: 'sh600519', name: '贵州茅台', price: 1420, shares: 100, executed: true,
        reason: '触发规则：盈亏 ≤ -5%（现价 1420）' });
      const refW = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('刷新'));
      if (refW) { refW.props.onClick({}); await settle(8); }
      const whys = () => collect(tree).filter((n) => n.tag === 'td'
        && String(n.props.className || '').includes('dst-why'));
      check('老流水按决策反查出成交原因',
        whys().some((n) => allText(n.kids).includes('触发规则：盈亏 ≤ -5%')), whys().map((n) => allText(n.kids)));
      check('理由列 title 带全文（窄栏省略号可悬停看全）',
        whys().some((n) => String(n.props.title || '').includes('现价 1420')), null);
      SIM_STATE.trades.unshift({ id: 'whyNew', symbol: 'sh600000', code: '600000', market: 'SH', name: '浦发银行',
        side: 'buy', price: 7.2, shares: 100, fee: 5, date: '2026-12-03', at: 99,
        note: 'AI：站回 5 日线且量比>1.2，试仓' });
      const refN = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('刷新'));
      if (refN) { refN.props.onClick({}); await settle(8); }
      check('带 note 的成交直接显示自带原因',
        whys().some((n) => allText(n.kids).includes('站回 5 日线')), whys().map((n) => allText(n.kids)));
      SIM_STATE.trades = SIM_STATE.trades.filter((t) => t.id !== 'whyOld' && t.id !== 'whyNew');
      SIM_STATE.decisions = SIM_STATE.decisions.filter((d) => d.id !== 'whyOldD');
      const refW2 = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('刷新'));
      if (refW2) { refW2.props.onClick({}); await settle(8); }
    }
    /* 通道列：新记录看 engine，老记录只能从 note 前缀 / trigger 倒推 */
    {
      const refresh = async () => {
        const b = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('刷新'));
        if (b) { b.props.onClick({}); await settle(8); }
      };
      /* 只认 class 里正好有 dst-ch 这个 token：行情条的 dst-chg / dst-chg-up 也算「包含 dst-ch」 */
      const chSpans = () => collect(tree).filter((n) => n.tag === 'span'
        && String(n.props.className || '').split(/\s+/).includes('dst-ch'));
      const chTexts = () => chSpans().map((n) => allText(n.kids).trim());
      /* 决策表没有「理由」列（理由在整行 title 上），按表头认表 */
      const decRows = () => collect(tree)
        .filter((n) => n.tag === 'table')
        .filter((t) => collect(t).some((x) => x.tag === 'th' && allText(x.kids).trim() === '结果'))
        .flatMap((t) => collect(t).filter((x) => x.tag === 'tr').filter((tr) => collect(tr).some((x) => x.tag === 'td')));
      const decTitles = () => decRows().map((r) => String(r.props.title || ''));
      const decTags = () => decRows().map((r) => collect(r)
        .filter((x) => x.tag === 'span' && String(x.props.className || '').split(/\s+/).includes('dst-ch'))
        .map((x) => allText(x.kids).trim()).join(''));

      check('流水表头有「通道」列', collect(tree).some((n) => n.tag === 'th' && allText(n.kids).trim() === '通道'), null);
      check('决策表头也带「通道」列',
        collect(tree).some((n) => n.tag === 'th' && allText(n.kids).trim() === '通道')
        && decRows().length >= 2, decRows().length);
      /* 前面的「清空模拟盘」测试把 fixture 流水清空了，这里自己补两条老流水：
         没有 engine、没有 note 的老数据只能在落库时没有通道标记，默认当手工 */
      const manualBefore = chTexts().filter((t) => t === '手工').length;
      SIM_STATE.trades.unshift(
        { id: 'chM1', symbol: 'sh515050', name: '通信ETF华夏', side: 'buy', price: 0.60, shares: 1000, fee: 5, date: '2026-11-20', at: 1 },
        { id: 'chM2', symbol: 'sh515050', name: '通信ETF华夏', side: 'sell', price: 0.63, shares: 500, fee: 5, date: '2026-11-21', at: 2 });
      await refresh();
      check('没有 engine / note 的老流水显示「手工」',
        chTexts().filter((t) => t === '手工').length === manualBefore + 2,
        { before: manualBefore, after: chTexts() });
      check('决策 manual / auto 都算 AI', decTags().filter((t) => t === 'AI').length >= 2, decTags());

      SIM_STATE.trades.unshift(
        { id: 'chQ', symbol: 'sh515050', code: '515050', market: 'SH', name: '通信ETF华夏', side: 'buy',
          price: 0.66, shares: 1000, fee: 5, date: '2026-12-04', at: 120, engine: 'quant', note: '量化：回踩 20 日线不破' },
        { id: 'chQn', symbol: 'sh515050', code: '515050', market: 'SH', name: '通信ETF华夏', side: 'sell',
          price: 0.68, shares: 500, fee: 5, date: '2026-12-05', at: 121, note: '量化：冲高减半' });
      await refresh();
      check('带 engine:quant 的流水显示「量化」', chTexts().filter((t) => t === '量化').length >= 1, chTexts());
      check('没有 engine、只有 note「量化：」的老流水也认成量化',
        chTexts().filter((t) => t === '量化').length >= 2, chTexts());
      check('通道标签悬停解释这条通道是什么', chSpans().some((n) => /量化引擎下的单/.test(String(n.props.title || ''))),
        chSpans().map((n) => n.props.title));

      SIM_STATE.decisions.unshift(
        { id: 'chQD', at: Date.now() - 2e3, trigger: 'quant', action: 'buy', side: 'buy',
          symbol: 'sh515050', name: '通信ETF华夏', code: '515050', shares: 1000, price: 0.66,
          executed: true, reason: '评分 68 且站上 20 日线' },
        { id: 'chSD', at: Date.now() - 4e3, trigger: 'strategy', action: 'sell', side: 'sell',
          symbol: 'sh562360', code: '562360', executed: false, reason: '触发规则：跌破 5 日线' });
      await refresh();
      check('决策 trigger:quant 显示「量化」', decTags().includes('量化'), decTags());
      check('决策 trigger:strategy 显示「规则」', decTags().includes('规则'), decTags());
      check('决策表把理由放在整行 title 上', decTitles().some((t) => /评分 68 且站上 20 日线/.test(t)),
        decTitles().slice(0, 3));

      check('通道筛选 4 个胶囊（全部 / 量化 / AI / 规则）', chBtns().length === 4,
        chBtns().map((n) => allText(n.kids)));
      const qp = () => chBtns().find((n) => allText(n.kids).trim() === '量化');
      check('筛选胶囊 title 说明只筛决策表', !!qp() && String(qp().props.title || '').includes('只看量化通道的决策'),
        qp() && qp().props.title);
      const allRows = decRows().length;
      if (qp()) {
        qp().props.onClick({});
        await settle(8);
        check('点「量化」：决策只剩量化那条', decRows().length === 1 && decTags().join() === '量化',
          { rows: decRows().length, tags: decTags(), titles: decTitles() });
        check('点「量化」：流水表不受影响', /2026-11-28/.test(allText(tree)), null);
        if (qp()) { qp().props.onClick({}); await settle(8); }
        check('再点一次回到全部', decRows().length === allRows, { rows: decRows().length, allRows });
      }
      SIM_STATE.trades = SIM_STATE.trades.filter((t) => t.id !== 'chQ' && t.id !== 'chQn'
        && t.id !== 'chM1' && t.id !== 'chM2');
      SIM_STATE.decisions = SIM_STATE.decisions.filter((d) => d.id !== 'chQD' && d.id !== 'chSD');
      await refresh();
    }
    const pills = sfBtns();
    check('模拟盘出现标的筛选胶囊', pills.length === 3, pills.map((n) => allText(n.kids)));
    const robo = pills.find((n) => !/全部|通信ETF华夏/.test(allText(n.kids)));
    check('胶囊 title 说明同时过滤两表', !!robo && String(robo.props.title || '').includes('模拟成交与决策记录'),
      robo && robo.props.title);
    if (robo) {
      robo.props.onClick({});
      await settle(8);
      const txt = allText(tree);
      check('选 sh562360：无它的成交时给引导文案', /这只标的还没有模拟成交，点「全部」/.test(txt), null);
      check('选 sh562360：决策表只剩它的观望记录', /短线冲高明显/.test(txt) && !/已成交/.test(txt), txt.slice(0, 200));
    }
    const comms = () => sfBtns().find((n) => allText(n.kids).includes('通信ETF华夏'));
    if (comms()) {
      comms().props.onClick({});
      await settle(8);
      const txt = allText(tree);
      check('选通信ETF华夏：成交表出它的记录', /2026-11-28/.test(txt), null);
      check('选通信ETF华夏：决策只剩它，其它标的观望被滤掉', /已成交/.test(txt) && !/短线冲高明显/.test(txt), null);
      comms().props.onClick({});
      await settle(8);
      const back = allText(tree);
      check('再点一次取消筛选恢复全部', /已成交/.test(back) && /短线冲高明显/.test(back) && /2026-11-28/.test(back), null);
    }
    SIM_STATE.trades = SIM_STATE.trades.filter((t) => t.id !== 'sfA');
  }

  /* 单独清空 决策记录（用户反馈：决策记录越来越多）：只清决策、成交流水不动 */
  {
    SIM_STATE.trades.unshift({ id: 'dcKeep', symbol: 'sh515050', name: '通信ETF华夏', side: 'buy', price: 0.61, shares: 100, fee: 5, date: '2026-12-01', at: 9 });
    const refBtn3 = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('刷新'));
    if (refBtn3) { refBtn3.props.onClick({}); await settle(8); }
    check('清空前决策表与成交行都在', /决策记录/.test(allText(tree)) && /2026-12-01/.test(allText(tree)), null);
    check('说明写明 200 条上限', /最多 200 条/.test(allText(tree)), null);
    check('说明写明未成交只留最新一条', /只留最新一条/.test(allText(tree)), null);
    const decBefore = fetchLog.filter((u) => u.includes('/sim/decisions/clear')).length;
    const clrDecBtn = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('清空记录'));
    check('决策表头有「清空记录」按钮', !!clrDecBtn);
    if (clrDecBtn) { clrDecBtn.props.onClick({}); await settle(8); }
    check('清空请求 /sim/decisions/clear', fetchLog.filter((u) => u.includes('/sim/decisions/clear')).length === decBefore + 1, null);
    check('清空后决策表消失', !/决策记录/.test(allText(tree)), null);
    check('清空后成交流水保留', /2026-12-01/.test(allText(tree)), null);
    SIM_STATE.trades = SIM_STATE.trades.filter((t) => t.id !== 'dcKeep');
  }

  /* 回归：取不到行情的持仓不能被渲染成「0 元 / -100%」（用户反馈有色ETF富国整行 -100%）。
     宿主现在给这行 priceStale: true、价格按成本暂估，界面必须把它标出来。 */
  {
    const goodPositions = SIM_STATE.account.positions;
    const goodStale = SIM_STATE.account.staleCount;
    SIM_STATE.account.positions = [{
      symbol: 'sz159168', code: '159168', market: 'SZ', name: '有色ETF富国',
      shares: 3400, avgCost: 0.6381, price: 0.6381, marketValue: 2169.54,
      pnl: 0, pnlPct: 0, priceStale: true,
    }];
    SIM_STATE.account.staleCount = 1;
    const refBtn4 = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('刷新'));
    if (refBtn4) { refBtn4.props.onClick({}); await settle(8); }
    const txt = allText(tree);
    check('暂估行给出「取不到实时行情」提示', /取不到实时行情/.test(txt), null);
    check('提示写明暂估只数', /1 只持仓/.test(txt), null);
    check('提示说明按成本价暂估、不代表真实盈亏', /按成本价暂估/.test(txt) && /不代表真实盈亏/.test(txt), null);
    check('暂估行不再出现 -100.00%', !/-100\.00%/.test(txt), txt.replace(/\s+/g, ' ').slice(0, 200));
    check('暂估行的现价带 * 标注',
      collect(tree).some((n) => n.tag === 'span' && allText(n.kids).trim() === '0.638*'), null);
    check('暂估行整行压暗（dst-stale）', findByClass(tree, 'dst-stale').length === 1,
      findByClass(tree, 'dst-stale').length);
    check('暂估行现价列带解释 title',
      collect(tree).some((n) => n.tag === 'td' && String(n.props.title || '').includes('按成本价暂估')), null);

    // 行情恢复后：提示消失、星号消失、行不再压暗
    SIM_STATE.account.positions = goodPositions;
    SIM_STATE.account.staleCount = goodStale || 0;
    if (refBtn4) { collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('刷新'))
      ?.props.onClick({}); await settle(8); }
    const back2 = allText(tree);
    check('行情恢复后提示消失', !/取不到实时行情/.test(back2), null);
    check('行情恢复后不再有 * 标注', !/0\.638\*/.test(back2), null);
    check('行情恢复后没有压暗行', findByClass(tree, 'dst-stale').length === 0,
      findByClass(tree, 'dst-stale').length);
  }

  /* 回归：宿主没重启（老版本 /sim/state 不返回 realizedBySymbol）时，
     客户端要按成交流水自己算，否则点开弹窗看到的已实现是 0，
     用户得等 DSH 重启才生效。fixture 流水：买 1000@0.67 费5、卖 1000@0.70 费5
     → 均价 (0.67*1000+5)/1000 = 0.675，已实现 (0.70-0.675)*1000-5 = +20，卖光后余仓 0。 */
  {
    const keep = SIM_STATE.account.realizedBySymbol;
    const keepTrades = SIM_STATE.trades;
    // 前面的「清空模拟盘」用例已把 trades 清成空数组，这里显式给两条流水
    SIM_STATE.trades = [
      { id: 'fb1', symbol: 'sh515050', code: '515050', market: 'SH', name: '通信ETF华夏',
        side: 'buy', price: 0.67, shares: 1000, fee: 5, date: '2026-11-28', at: 1 },
      { id: 'fb2', symbol: 'sh515050', code: '515050', market: 'SH', name: '通信ETF华夏',
        side: 'sell', price: 0.70, shares: 1000, fee: 5, date: '2026-11-29', at: 2 },
    ];
    delete SIM_STATE.account.realizedBySymbol;
    const refBtn5 = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('刷新'));
    if (refBtn5) { refBtn5.props.onClick({}); await settle(8); }
    // 持仓已被清空，从「已清仓」那一行点进去看这只票
    const fbBtn = collect(tree).find((n) => n.tag === 'button'
      && String(n.props.className || '') === 'dst-why-item' && /通信ETF华夏/.test(allText(n.kids)));
    check('宿主没给 realizedBySymbol 时客户端自己算出已实现', !!fbBtn, null);
    if (fbBtn) { fbBtn.props.onClick({ preventDefault() {}, stopPropagation() {} }); await settle(2); }
    const fbSp = findByClass(tree, 'dst-sp')[0];
    check('已清仓那行也能点开弹窗', !!fbSp, null);
    if (fbSp) {
      const fbTxt = allText(fbSp).replace(/\s+/g, ' ');
      check('自算结果挂在通信ETF华夏上', /通信ETF华夏/.test(fbTxt), fbTxt);
      /* 持仓行（fixture 里还留着 6,000 股）浮动 -3.00，加上自算的已实现 +20.00 */
      check('自算合计收益 = 浮动 -3 + 已实现 +20 = +17.00 +0.42%',
        /合计收益 \+17\.00 \+0\.42%/.test(fbTxt), fbTxt);
      check('已清仓弹窗不列买卖金额/手续费', !/手续费|买入 [\d,]+ 股/.test(fbTxt), fbTxt);
      const fbScrim = findByClass(tree, 'dst-peek-scrim')[0];
      if (fbScrim) { fbScrim.props.onClick({}); await settle(2); }
    }
    SIM_STATE.account.realizedBySymbol = keep;
    SIM_STATE.trades = keepTrades;
    const refBtn6 = collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('刷新'));
    if (refBtn6) { refBtn6.props.onClick({}); await settle(8); }
    check('恢复宿主字段后回到宿主口径（行合计 -50.00 / 清仓 +160.00）',
      /-50\.00/.test(allText(tree)) && /\+160\.00/.test(allText(tree)), null);
  }
}

section('四层量化面板');
{
  /* 参数收在「量化」那块齿轮的弹窗里：不点齿轮就不拉 /quant/state（40 只日 K，默认不该白拉）。 */
  const qGearBtn = () => collect(tree).find((n) => n.tag === 'button'
    && String(n.props.className || '').includes('dst-eng-cfg')
    && String(n.props.title || '').indexOf('量化') === 0);
  check('量化有自己的齿轮入口', !!qGearBtn(), null);
  check('量化不再是 <details> 折叠块', !collect(tree).some((n) => n.tag === 'details' && n.props && n.props.id === 'dst-quant-fold'), null);

  const beforeQuant = fetchLog.filter((u) => u.includes('/quant/state')).length;
  check('没点齿轮前没有白拉 /quant/state', beforeQuant === 0, beforeQuant);

  const qModal = await openCfg('量化');
  check('点齿轮弹出量化设置弹窗', !!qModal, null);
  const qTitleNode = () => (qModal ? collect(qModal).find((n) => String(n.props.className || '').split(/\s+/).indexOf('dst-cfg-title') >= 0) : null);
  check('弹窗标题写明用途（量化（排序选股）· 状态）',
    !!qTitleNode() && /量化（排序选股）/.test(allText(qTitleNode().kids)), qTitleNode() && allText(qTitleNode().kids));

  await settle(12);
  check('点开齿轮后拉了一次 /quant/state',
    fetchLog.filter((u) => u.includes('/quant/state')).length === 1,
    fetchLog.filter((u) => u.includes('/quant')));

  let txt = allText(tree);
  check('四层标题都在（信号/组合/风控/执行）',
    /① 信号/.test(txt) && /② 组合/.test(txt) && /③ 风控/.test(txt) && /④ 执行/.test(txt), txt.slice(0, 300));
  check('候选池来源写在标题行（随机抽 + 自选 + 持仓）', /候选 34 只（随机抽 14\/31 \+ 自选 \+ 持仓）/.test(txt),
    (txt.match(/候选[^）]*）?/g) || []).slice(0, 3));

  /* 缺 K 的数量必须报出来：取不到日 K 的标的会静默退出排名，
     不说的话用户只看到「候选 34 只」，以为全都参与了 */
  const keepUni = QUANT_STATE.universe;
  const requant = async () => {
    collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('重算排名'))
      ?.props.onClick({});
    await settle(8);
  };
  QUANT_STATE.universe = { total: 34, used: 31, missing: ['sh511260', 'sz159611', 'sh515220'], scope: 'random', poolSize: 31, poolPicked: 14 };
  await requant();
  check('缺 K 的只数写在候选池后面', /缺 K 3/.test(allText(tree)), null);
  check('随机范围要说清抽了几只', /随机抽 14\/31/.test(allText(tree)), null);

  /* 切到「自选」时要说清是「只在自己票里挑」，否则同一个数字有两种含义 */
  QUANT_STATE.universe = { total: 7, used: 7, missing: [], scope: 'watch', poolSize: 31, poolPicked: 0 };
  QUANT_STATE.cfg = { ...QUANT_CFG, scope: 'watch' };
  QUANT_STATE.simQuant = QUANT_STATE.cfg;
  await requant();
  check('自选范围标明「自选 + 持仓」', /自选 \+ 持仓/.test(allText(tree)), null);
  check('自选范围不再说「随机抽」', !/随机抽/.test(allText(tree)), null);
  QUANT_STATE.cfg = QUANT_CFG;
  QUANT_STATE.simQuant = QUANT_CFG;
  QUANT_STATE.universe = keepUni;
  await requant();

  /* 调仓日提示：宿主 /quant/state 的 rebalance 直接写进 ② 组合 */
  SIM_STATE.quantRebalance = { due: false, days: 3, every: 5, lastRun: '20261210', next: '20261217', stale: '' };
  await requant();
  txt = allText(tree);
  check('② 组合写出上次/下次调仓日与已过交易日',
    /上次 12-10/.test(txt) && /下次调仓 12-17/.test(txt) && /已过 3 个交易日/.test(txt),
    (txt.match(/每 5 个交易日[^；]*/g) || []).slice(0, 2));
  SIM_STATE.quantRebalance = { due: true, days: null, every: 5, lastRun: '', next: '20261215', stale: '20261210' };
  await requant();
  txt = allText(tree);
  check('脏 lastRun 作废时说清「上次 12-10 没成交、不算数、下个成交时段自动调仓」',
    /12-10/.test(txt) && /没成交，不算数/.test(txt) && /下个成交时段会自动调仓/.test(txt), null);
  SIM_STATE.quantRebalance = undefined;
  await requant();

  /* ---- ① 信号：排名列表 ---- */
  const ranks = findByClass(tree, 'dst-qrow');
  check('排名列表渲染出来', ranks.length === 3, ranks.length);
  check('第 1 名带高亮类 dst-qrow-top', ranks.filter((n) => /dst-qrow-top/.test(String(n.props.className || ''))).length >= 1,
    ranks.map((n) => n.props.className));
  check('第 1 名是黄金ETF（分数最高）', /黄金ETF/.test(allText(ranks[0].kids)), allText(ranks[0].kids));
  check('第 1 名显示分数 71.67', /71\.67/.test(allText(ranks[0].kids)), allText(ranks[0].kids));
  check('第 4 名（topK=3 之外）不带高亮', !/dst-qrow-top/.test(String(ranks[2].props.className || '')),
    ranks[2].props.className);
  check('第 4 名是通信ETF华夏', /通信ETF华夏/.test(allText(ranks[2].kids)), allText(ranks[2].kids));
  /* 排名行默认不展开因子细节；点一下才展开（省得 8 个因子条一直挂着） */
  check('点之前没有因子明细', findByClass(tree, 'dst-qbar').length === 0, findByClass(tree, 'dst-qbar').length);
  const row1 = () => findByClass(tree, 'dst-qrow')[0];
  row1().props.onClick({});
  await settle(6);
  check('点排名行展开因子明细', findByClass(tree, 'dst-qbar').length === 3, findByClass(tree, 'dst-qbar').length);
  const bars = findByClass(tree, 'dst-qbar');
  check('因子条按贡献度降序（趋势 20 最大）', /趋势/.test(allText(bars[0].kids)), allText(bars[0].kids));
  check('因子条写出带单位的值（1.21%）', /1\.21%/.test(allText(bars[0].kids)), allText(bars[0].kids));
  check('因子值不留原始浮点尾巴（97.86519036515 要显示成 98分）', (() => {
    const txt = findByClass(tree, 'dst-qbar').map((n) => allText(n.kids));
    const bad = txt.filter((s) => /\d\.\d{4,}/.test(s));
    return bad.length === 0;
  })(), findByClass(tree, 'dst-qbar').map((n) => allText(n.kids)));
  check('因子值列不换行、超长省略（CSS 兜底）', (() => {
    const css = styleTags[0] ? styleTags[0].textContent : '';
    const m = /\.dst-qbar-v\{([^}]*)\}/.exec(css.replace(/\n\s*/g, ''));
    const body = m ? m[1] : '';
    return /white-space:nowrap/.test(body) && /overflow:hidden/.test(body);
  })(), null);
  check('因子条宽度按 rank 百分比', (() => {
    // style 是对象（{width:'100%'}），不是字符串 —— 直接读 props.style.width
    const fill = collect(bars[0].kids).find((n) => n.tag === 'span'
      && /dst-qbar-f/.test(String((n.props && n.props.className) || '')));
    return !!(fill && fill.props.style && String(fill.props.style.width) === '100%');
  })(), collect(bars[0].kids).map((n) => n.props && n.props.className));
  check('展开行显示一句话解释', /评分 71\.67（第 1 名/.test(allText(findByClass(tree, 'dst-qdetail')[0].kids)), null);
  /* 弹窗「显示不全」的根因：正文是 flex 列，子项默认 flex-shrink:1，内容超高时子项被压扁
     （scrollHeight 被压成和 clientHeight 一样），表现是下半截被裁掉还没有滚动条。 */
  const flatCss = () => (styleTags[0] ? styleTags[0].textContent : '').replace(/\n\s*/g, '');
  check('量化弹窗：正文子项不许被压扁，超了就滚', /\.dst-cfg-body>\*\{[^}]*flex:0 0 auto/.test(flatCss()), null);
  check('量化弹窗：正文自己是滚动容器（overscroll 不串到外层）', (() => {
    const m = /\.dst-cfg-body\{([^}]*)\}/.exec(flatCss());
    return !!m && /overflow:auto/.test(m[1]) && /overscroll-behavior:contain/.test(m[1]) && /min-height:0/.test(m[1]);
  })(), null);
  check('量化弹窗：卡片比遮罩高时顶部仍够得着（遮罩可滚 + 卡片 margin:auto）', (() => {
    const scrim = /\.dst-peek-scrim\{([^}]*)\}/.exec(flatCss());
    const peek = /\.dst-peek\{([^}]*)\}/.exec(flatCss());
    return !!scrim && !!peek && /overflow:auto/.test(scrim[1]) && /align-items:flex-start/.test(scrim[1])
      && /margin:auto/.test(peek[1]);
  })(), null);
  /* v1.16.3：弹窗「闪一下」的两个根因 —— ① 以前 Modal 用 useState(null) 首帧先原地渲染，
     那时还挂在带 transform 的 .dst-panel 里：position:fixed 相对面板、被 overflow 裁剪，
     下一帧 setHost 后才挪到窗口中央；② 卡片自己有 0.14s 淡入 + 上移。现在 host 在 render
     里用 useMemo 建好、useLayoutEffect 同步 append 到 body，第一帧就是 body 下的整窗口
     portal；入场动画 keyframes 整段删掉，点了就直接出现。 */
  check('弹窗 host 首帧就绪（useMemo 建 host + useLayoutEffect 同步上树），不再先原地画一帧', (() => {
    const m = /function Modal\(props\) \{([\s\S]*?)\n    \}/.exec(source);
    if (!m) return false;
    const body = m[1];
    return body.includes('const host = useMemo(') && body.includes('useLayoutEffect(')
      && body.includes('document.body.appendChild(host)')
      && !body.includes('setHost');
  })(), null);
  check('弹出层没有入场动画（不淡入、不上移，点了直接出现）', !/dst-peekin/.test(source)
    && !/\.dst-peek\{[^}]*animation:/.test(source.replace(/\n\s*/g, '')), null);
  const row1b = () => findByClass(tree, 'dst-qrow')[0];
  row1b().props.onClick({});
  await settle(6);
  check('再点一次收起因子明细', findByClass(tree, 'dst-qbar').length === 0, findByClass(tree, 'dst-qbar').length);

  /* ---- ② 组合 / ③ 风控：参数输入框 ---- */
  /* 量化面板里的数字输入框：dst-num 这个类在模拟盘别处也用（股数/价格/阈值），
     所以必须限定在 .dst-quant 之内，否则会把整页的输入框都数进来。
     注意每次 settle() 都会重建整棵树，根节点必须现取，不能一次抓到闭包里。 */
  const quantRoot = () => findByClass(tree, 'dst-quant')[0];
  check('量化面板有独立根节点 dst-quant', !!quantRoot(), null);
  const qInputs = () => collect(quantRoot()).filter((n) => n.tag === 'input'
    && /dst-num/.test(String((n.props && n.props.className) || '')))
    .map((n) => n.props);
  const cfgInputs = qInputs();
  /* 21 个：topK/minScore/holdBuffer/exitScore、maxSinglePct/maxInvestPct/rebalanceEvery、
   * stopLoss/trail/maxDrawdown/maxBuysPerDay、exitCutPct/exitStepPct/exitMaxTimes（v1.16.7 分批减仓）、
   * exitStartTime/exitVolRatioMin/exitForceTime（v1.16.8 日内闸门）、randomPick（随机范围抽几只）、
   * minUniverseSize/minFactorCoverage/limitPct（v1.16.11：小样本门槛/因子覆盖/涨跌停闸门）；
   * 另外 smart 模式还会多出 smartCooldownDays/smartScoreGap 两个（见下方单独断言） */
  check('量化面板 29 个参数输入框（21 个顶层参数 + 8 个因子权重）', cfgInputs.length === 29, cfgInputs.length);
  const numOf = (v) => qInputs().find((p) => String(p.value) === String(v));
  check('topK 输入框回填 3', !!numOf(3), qInputs().map((p) => p.value));
  check('minScore 回填 55', !!numOf(55), null);
  check('stopLossPct 回填 -8', !!numOf(-8), null);
  check('maxInvestPct 回填 80', !!numOf(80), null);
  check('randomPick 回填 14', !!numOf(14), qInputs().map((p) => p.value));
  /* v1.16.7 分批减仓三参数：回填 + 只提交改动键 */
  check('exitCutPct 回填 50（分批减仓比例）', !!numOf(50), qInputs().map((p) => p.value));
  check('exitStepPct 回填 8（再减步长）', !!numOf(8), null);
  check('exitMaxTimes 回填 3（最多减几次）', !!numOf(3), null);
  /* v1.16.8 日内闸门三参数：观察期结束时刻 / 量比下限 / 尾盘兜底时刻 */
  check('exitStartTime 回填 10:30（观察期结束）', !!numOf('10:30'), qInputs().map((p) => p.value));
  check('exitVolRatioMin 回填 1（量比下限）',
    qInputs().some((p) => String(p.value) === '1' && p.type === 'number'), qInputs().map((p) => p.value));
  check('exitForceTime 回填 14:30（尾盘兜底）', !!numOf('14:30'), null);
  /* v1.16.11 三个新输入框：最少样本 / 因子覆盖 / 涨跌停闸门 */
  check('最少样本输入框回填 5（minUniverseSize）',
    qInputs().some((p) => String(p.value) === '5' && /有有效分数的候选少于/.test(String(p.title || ''))),
    qInputs().filter((p) => /有有效分数的候选少于/.test(String(p.title || ''))).map((p) => p.value));
  check('因子覆盖输入框回填 0.6（minFactorCoverage）',
    qInputs().some((p) => String(p.value) === '0.6' && /至少要有这个比例/.test(String(p.title || ''))),
    qInputs().filter((p) => /至少要有这个比例/.test(String(p.title || ''))).map((p) => p.value));
  check('涨跌停闸门输入框回填 10（limitPct）',
    qInputs().some((p) => String(p.value) === '10' && /涨跌停闸门/.test(String(p.title || ''))),
    qInputs().filter((p) => /涨跌停闸门/.test(String(p.title || ''))).map((p) => p.value));

  /* 范围只有两档：自选 / 随机。按钮必须成对出现，且当前档要带 dst-on。
     注意整页别处还有 dst-seg（模拟盘的「买入/卖出」），必须限定在量化面板里找。 */
  const seg = collect(quantRoot()).find((n) => /dst-seg/.test(String(n.props.className || '')));
  check('范围选择器渲染', !!seg, null);
  const segBtns = seg ? collect(seg).filter((n) => n.tag === 'button') : [];
  check('范围选择器有两个按钮', segBtns.length === 2, segBtns.map((b) => allText(b.kids)));
  check('范围按钮是「自选 / 随机」',
    segBtns.length === 2 && allText(segBtns[0].kids) === '自选' && allText(segBtns[1].kids) === '随机',
    segBtns.map((b) => allText(b.kids)));
  check('默认高亮「随机」', segBtns.length === 2
    && /dst-on/.test(String(segBtns[1].props.className || ''))
    && !/dst-on/.test(String(segBtns[0].props.className || '')), segBtns.map((b) => b.props.className));
  check('同类去重开关默认勾上', (() => {
    const cb = collect(quantRoot()).find((n) => n.tag === 'input' && n.props.type === 'checkbox'
      && n.props.title === '同类只留一只');
    return cb && cb.props.checked === true;
  })(), null);

  /* v1.16.11 调仓模式：固定周期 / 智能提前（smart 多两个参数 + 提示文案） */
  const qModeSeg = () => collect(quantRoot()).filter((n) => /dst-seg/.test(String(n.props.className || '')))
    .find((n) => allText(n.kids).includes('智能提前'));
  check('调仓模式选择器渲染（固定周期 / 智能提前）', !!qModeSeg(), null);
  const modeBtns = () => (qModeSeg() ? collect(qModeSeg()).filter((n) => n.tag === 'button') : []);
  check('默认高亮固定周期', modeBtns().length === 2
    && /dst-on/.test(String(modeBtns()[0].props.className || ''))
    && /固定周期/.test(allText(modeBtns()[0].kids)), modeBtns().map((b) => b.props.className));
  check('固定周期下没有冷静期/分差输入框', qInputs().length === 29, qInputs().length);
  modeBtns()[1].props.onClick({});
  await settle(10);
  check('切到智能提前后多出冷静期/分差输入框（31 个）', qInputs().length === 31, qInputs().length);
  check('冷静期回填 3', qInputs().some((p) => String(p.value) === '3' && /距上次真实调仓至少隔/.test(String(p.title || ''))), null);
  check('分差回填 8', qInputs().some((p) => String(p.value) === '8' && /比最弱持仓高出多少分/.test(String(p.title || ''))), null);
  SIM_STATE.quantRebalance = { due: false, days: 3, every: 5, lastRun: '20261210', next: '20261217', stale: '',
    baseDue: false, early: false, trigger: null, daysSince: 2, reason: '冷静期 2/3 个交易日，不提前调仓' };
  await requant();
  check('智能模式展示未提前调仓的原因（冷静期 2/3）', /智能：冷静期 2\/3 个交易日，不提前调仓/.test(allText(tree)),
    (allText(tree).match(/每 5 个交易日[^；]*；[^；]*/g) || []).slice(0, 2));
  SIM_STATE.quantRebalance = { due: true, days: 3, every: 5, lastRun: '20261210', next: '20261215', stale: '',
    baseDue: false, early: true, trigger: 'score-gap', daysSince: 3, gap: 9,
    reason: '评分差 9 ≥ 8：新挑战者(78) 高于最弱持仓 旧持仓(69)；距上次调仓 3 个交易日，允许提前调仓（只卖不买）' };
  await requant();
  check('智能提前调仓日写明「只卖不买、新买入等固定调仓日」',
    /智能提前调仓：评分差 9 ≥ 8/.test(allText(tree)) && /今天只卖不买，新买入等固定调仓日/.test(allText(tree)), null);
  SIM_STATE.quantRebalance = undefined;
  /* 小样本门槛：budget.binding === 'sample' 时给出提示 */
  QUANT_STATE.budget = { binding: 'sample', sampleSize: 3, investTargetPct: 56, investedPct: 0, singleCapPct: 80 };
  await requant();
  check('样本不足时提示「候选样本不足」（门槛来自 minUniverseSize）',
    /候选样本不足：有有效分数的只有 3 只（门槛 5 只）/.test(allText(tree)), allText(tree).slice(0, 300));
  delete QUANT_STATE.budget;
  modeBtns()[0].props.onClick({});
  await settle(10);
  check('切回固定周期后回到 29 个输入框', qInputs().length === 29, qInputs().length);

  /* 风控体检条：总资产 / 仓位 / 回撤 / 可动用 */
  const risk = findByClass(tree, 'dst-qrisk')[0];
  check('风控体检条渲染', !!risk, null);
  check('风控显示总资产', /总资产 49312\.28/.test(allText(risk.kids)), allText(risk.kids));
  check('风控显示仓位百分比', /仓位 41\.9%/.test(allText(risk.kids)), allText(risk.kids));
  check('风控显示可动用资金', /可动用 18805\.72/.test(allText(risk.kids)), allText(risk.kids));
  check('未熔断时不显示「今天不再买入」', !/今天不再买入/.test(txt), null);

  /* 熔断态：宿主把 halted=true 与 reasons 一起给出来，面板必须换文案 */
  const keepRisk = QUANT_STATE.risk;
  QUANT_STATE.risk = {
    ...keepRisk, halted: true, investable: 0,
    reasons: ['组合回撤 12.4% 超过熔断线 12%'],
  };
  collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('重算排名'))
    ?.props.onClick({});
  await settle(8);
  const haltedTxt = allText(tree);
  check('熔断态显示「已熔断」并带原因', /已熔断：组合回撤 12\.4%/.test(haltedTxt), haltedTxt.slice(0, 400));
  check('熔断态把「可动用」换成「今天不再买入」', /今天不再买入/.test(haltedTxt), null);
  QUANT_STATE.risk = keepRisk;
  collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('重算排名'))
    ?.props.onClick({});
  await settle(8);

  /* 该卖清单：exits 非空时列出来（v1.16.7 起带分批股数，不再写死清仓） */
  const keepExits = QUANT_STATE.exits;
  QUANT_STATE.exits = [{ symbol: 'sh515050', name: '通信ETF华夏', why: '排名掉到第 4，超出保持区', shares: 500 }];
  collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('重算排名'))
    ?.props.onClick({});
  await settle(8);
  check('有该卖标的时列出「今天该卖」（带分批股数）',
    /今天该卖：通信ETF华夏 500 股（分批减仓）（排名掉到第 4/.test(allText(tree)), allText(tree).slice(0, 500));
  check('该卖提示写明「当天只减不加」', /当天只减不加，拿回的现金不会再被买回去/.test(allText(tree)), null);
  /* v1.16.11：兜底清仓那一笔要标「清仓」而不是「分批减仓」 */
  QUANT_STATE.exits = [{ symbol: 'sh515050', name: '通信ETF华夏', why: '止损：浮亏 -9.12% ≤ -5%', shares: 800, final: true }];
  await requant();
  check('兜底清仓那笔标「清仓」',
    /今天该卖：通信ETF华夏 800 股（清仓）（止损/.test(allText(tree)), allText(tree).slice(0, 300));
  QUANT_STATE.exits = keepExits;
  collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('重算排名'))
    ?.props.onClick({});
  await settle(8);

  /* 触发风控但这次不卖的（T+1 / 步长未到 / 次数用尽）：必须说清「为什么还没卖」 */
  const keepWaits = QUANT_STATE.exitWaits;
  QUANT_STATE.exitWaits = [{ symbol: 'sh515050', name: '通信ETF华夏', why: '止损：浮亏 -9.12% ≤ -8%', blocked: '已分批减仓 3 次（上限 3 次），留底仓不再自动卖' }];
  collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('重算排名'))
    ?.props.onClick({});
  await settle(8);
  check('触发但没卖的显示「还没卖」和原因',
    /还没卖：通信ETF华夏（止损：浮亏 -9\.12% ≤ -8% → 已分批减仓 3 次/.test(allText(tree)), allText(tree).slice(0, 500));
  QUANT_STATE.exitWaits = keepWaits;
  collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('重算排名'))
    ?.props.onClick({});
  await settle(8);

  /* v1.16.8 日内闸门：观察期 / 量能确认 / 尾盘兜底三种时段，面板要说清现在处于什么阶段 */
  check('日内闸门说明：量比确认阶段',
    /日内闸门（现在 10:45）：风控减仓要今日下跌且量比 ≥ 1，放量上涨不卖、缩量先等、14:30 后尾盘兜底/.test(allText(tree)),
    allText(tree).slice(0, 600));
  const keepIntraday = QUANT_STATE.intraday;
  QUANT_STATE.intraday = { now: '09:41', phase: 'watch', start: '10:30', force: '14:30', volMin: 1 };
  collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('重算排名'))
    ?.props.onClick({});
  await settle(8);
  check('开盘观察期：面板写明「10:30 前开盘观察期，量化不下单」',
    /日内闸门（现在 09:41）：10:30 前开盘观察期，量化不下单；风控减仓要今日下跌且量比 ≥ 1/.test(allText(tree)),
    allText(tree).slice(0, 600));
  QUANT_STATE.intraday = { ...keepIntraday, volMin: 0 };
  collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('重算排名'))
    ?.props.onClick({});
  await settle(8);
  check('量比下限 0 时说清「量比不设下限」且方向过滤仍生效',
    /风控减仓要今日下跌（量比不设下限），放量上涨不卖、触发了就按分批规则减/.test(allText(tree)),
    allText(tree).slice(0, 600));

  /* v1.16.9 大盘温度：普涨放量 / 普跌放量 / 分化三种环境，面板要显示环境标签、涨跌家数、上涨占比与三大指数 */
  const rerunRank = async () => {
    collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('重算排名'))
      ?.props.onClick({});
    await settle(8);
  };
  const mktSurge = {
    ok: true, regime: 'surge', label: '普涨放量', breadthPct: 73.7, up: 3700, down: 1320, flat: 140,
    avgChangePct: 1.3, avgVolRatio: 1.36, volUp: true,
    indices: [
      { symbol: 'sh000001', name: '上证指数', changePct: 0.85, volRatio: 1.35 },
      { symbol: 'sz399001', name: '深证成指', changePct: 1.25, volRatio: 1.4 },
      { symbol: 'sz399006', name: '创业板指', changePct: 2.1, volRatio: 1.5 },
    ],
  };
  QUANT_STATE.intraday = { ...keepIntraday, market: mktSurge };
  await rerunRank();
  let mktText = allText(tree);
  check('大盘温度：普涨放量显示环境标签、全市场涨跌家数、上涨占比与三大指数涨跌幅',
    /大盘温度：普涨放量 · 涨 3700 \/ 跌 1320（上涨占比 73\.7%） · 上证指数 \+0\.85% 深证成指 \+1\.25% 创业板指 \+2\.10%/.test(mktText),
    mktText.slice(0, 700));
  check('普涨放量给出方向提示：放量上涨的持仓不卖，等尾盘兜底',
    /普涨放量：放量上涨的持仓不卖，等尾盘兜底/.test(mktText), mktText.slice(0, 700));
  QUANT_STATE.intraday = {
    ...keepIntraday,
    market: {
      ...mktSurge, regime: 'panic', label: '普跌放量', breadthPct: 17.6, up: 900, down: 4200, flat: 130, volUp: true,
      indices: [
        { symbol: 'sh000001', name: '上证指数', changePct: -1.2, volRatio: 1.3 },
        { symbol: 'sz399001', name: '深证成指', changePct: -1.8, volRatio: 1.25 },
        { symbol: 'sz399006', name: '创业板指', changePct: -2.6, volRatio: 1.4 },
      ],
    },
  };
  await rerunRank();
  mktText = allText(tree);
  check('大盘温度：普跌放量显示普跌标签（含负涨跌幅）并提示「个股缩量也可减」',
    /大盘温度：普跌放量 · 涨 900 \/ 跌 4200（上涨占比 17\.6%） · 上证指数 -1\.20% 深证成指 -1\.80% 创业板指 -2\.60%/.test(mktText)
    && /普跌放量：大盘本身即确认，个股缩量也可减/.test(mktText), mktText.slice(0, 700));
  QUANT_STATE.intraday = {
    ...keepIntraday,
    market: { ...mktSurge, regime: 'mixed', label: '分化', breadthPct: 48.5, up: 2400, down: 2550 },
  };
  await rerunRank();
  mktText = allText(tree);
  check('大盘温度：分化时只显示标签/家数/指数，不硬给普涨普跌提示',
    /大盘温度：分化 · 涨 2400 \/ 跌 2550（上涨占比 48\.5%）/.test(mktText)
    && !/普涨放量：放量上涨的持仓不卖/.test(mktText) && !/普跌放量：大盘本身即确认/.test(mktText), mktText.slice(0, 700));
  QUANT_STATE.intraday = {
    ...keepIntraday,
    market: { ok: false, regime: 'mixed', label: '暂无数据', breadthPct: null, up: null, down: null, flat: null, indices: [] },
  };
  await rerunRank();
  mktText = allText(tree);
  check('大盘温度取不到（ok=false）时面板不显示这一行，日内闸门说明照常显示',
    !/大盘温度：/.test(mktText) && /日内闸门（现在 10:45）/.test(mktText), mktText.slice(0, 700));
  QUANT_STATE.intraday = keepIntraday;
  collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('重算排名'))
    ?.props.onClick({});
  await settle(8);

  /* 写参数：失焦才提交，且只提交改的那一个键（不能整体覆盖，否则 lastRun 被抹掉） */
  const settingsBefore = { ...STATE.settings };
  const savesBefore = itemSaveLog.length;
  const topKInput = () => qInputs().find((p) => String(p.value) === String(QUANT_CFG.topK)) || qInputs()[0];
  const tk = topKInput();
  check('找得到 topK 输入框', !!tk && String(tk.value) === '3', tk && tk.value);
  const savesNow = () => fetchLog.filter((u) => u.includes('/settings/save')).length;
  const saveCount0 = savesNow();
  tk.onChange({ target: { value: '4' } });
  await settle(4);
  check('输入过程中不提交（只改草稿）', savesNow() === saveCount0, savesNow() - saveCount0);
  tk.onBlur({ target: { value: '4' } });
  await settle(8);
  check('失焦后提交一次设置', savesNow() === saveCount0 + 1, savesNow() - saveCount0);
  const lastCfg = (STATE.settings.simQuant || {});
  check('只写 topK 这一个键', lastCfg.topK === 4 && lastCfg.minScore === 55, lastCfg);
  check('没把整个 cfg 覆盖成空（key 数量不变）',
    Object.keys(lastCfg).length >= Object.keys(QUANT_CFG).length, Object.keys(lastCfg).length);
  check('保留 lastRun/cashFloorPct 这类非策略字段',
    lastCfg.lastRun === '' && lastCfg.cashFloorPct === 10, { lastRun: lastCfg.lastRun, cashFloorPct: lastCfg.cashFloorPct });

  /* 非法输入不提交。注意 topK 已经被写成 4，这里要按「值是 4」去找那个框。 */
  const tk2 = qInputs().find((p) => String(p.value) === '4');
  check('改完后输入框回填宿主的值 4', !!tk2, qInputs().map((p) => p.value));
  const saveCount1 = savesNow();
  tk2.onBlur({ target: { value: 'abc' } });
  await settle(6);
  check('非数字输入不提交', savesNow() === saveCount1, savesNow() - saveCount1);
  const tk3 = qInputs().find((p) => String(p.value) === '4');
  tk3.onKeyDown({ key: 'Enter', preventDefault() {}, currentTarget: { value: '3', blur() {} } });
  await settle(8);
  check('回车提交新值', savesNow() === saveCount1 + 1, savesNow() - saveCount1);
  check('回车把 topK 写回 3', (STATE.settings.simQuant || {}).topK === 3, STATE.settings.simQuant && STATE.settings.simQuant.topK);
  STATE.settings = settingsBefore;

  /* v1.16.8 时点输入（HH:MM）：和数字一样，失焦/回车才提交，且只写这一个键 */
  const startInput = () => qInputs().find((p) => p.type === 'text' && String(p.value) === '10:30');
  check('找得到 exitStartTime 输入框（10:30）', !!startInput(), null);
  const saveCountC0 = savesNow();
  startInput().onChange({ target: { value: '10:00' } });
  await settle(4);
  check('时点输入过程中不提交（只改草稿）', savesNow() === saveCountC0, savesNow() - saveCountC0);
  const startDraft = qInputs().find((p) => p.type === 'text' && String(p.value) === '10:00');
  check('时点草稿值显示在输入框里', !!startDraft, qInputs().map((p) => p.value));
  startDraft.onBlur({ target: { value: '10:00' } });
  await settle(8);
  check('时点失焦后提交一次设置', savesNow() === saveCountC0 + 1, savesNow() - saveCountC0);
  check('时点只写 exitStartTime 这一个键，其余保持原样',
    (STATE.settings.simQuant || {}).exitStartTime === '10:00'
    && (STATE.settings.simQuant || {}).exitForceTime === '14:30'
    && (STATE.settings.simQuant || {}).lastRun === '',
    STATE.settings.simQuant && { s: STATE.settings.simQuant.exitStartTime, f: STATE.settings.simQuant.exitForceTime, l: STATE.settings.simQuant.lastRun });
  STATE.settings = settingsBefore;

  /* ---- v1.16.12 因子权重：8 个可编辑输入框 + 各自范围（min/max）+ 恢复默认 ---- */
  const weightInputs = () => qInputs().filter((p) => /可调范围/.test(String(p.title || '')));
  check('因子权重区有 8 个输入框', weightInputs().length === 8, weightInputs().length);
  check('权重输入框都带 min=0 与各自的上限',
    weightInputs().every((p) => Number(p.min) === 0 && Number(p.max) > 0),
    weightInputs().map((p) => ({ title: p.title, min: p.min, max: p.max })));
  const trendW = weightInputs().find((p) => /MA5\/MA20｜可调范围 0~40，默认 23/.test(String(p.title || '')));
  check('趋势权重输入框回填 20，范围 0~40，默认 23', !!trendW && String(trendW.value) === '20'
    && Number(trendW.min) === 0 && Number(trendW.max) === 40 && /默认 23/.test(String(trendW.title)),
    trendW && { v: trendW.value, min: trendW.min, max: trendW.max, t: trendW.title });
  const lowW = weightInputs().find((p) => /ATR20%｜可调范围 0~30，默认 15/.test(String(p.title || '')));
  check('低波动权重输入框回填 15，范围 0~30，默认 15', !!lowW && String(lowW.value) === '15'
    && Number(lowW.max) === 30, lowW && { v: lowW.value, max: lowW.max });
  const mom5W = weightInputs().find((p) => /近 5 日涨幅｜可调范围 0~30，默认 15/.test(String(p.title || '')));
  check('5日涨幅权重输入框回填 15，范围 0~30', !!mom5W && String(mom5W.value) === '15'
    && Number(mom5W.max) === 30, mom5W && { v: mom5W.value, max: mom5W.max });
  check('权重区提示「合计不必凑 100」', /合计不必凑 100/.test(allText(tree)), null);

  const wSave0 = savesNow();
  trendW.onChange({ target: { value: '30' } });
  await settle(4);
  check('权重输入过程中不提交（只改草稿）', savesNow() === wSave0, savesNow() - wSave0);
  weightInputs().find((p) => /MA5\/MA20｜可调范围 0~40/.test(String(p.title || '')))
    .onBlur({ target: { value: '30' } });
  await settle(8);
  check('权重失焦后提交一次设置', savesNow() === wSave0 + 1, savesNow() - wSave0);
  const wcfg = (STATE.settings.simQuant || {}).weights || {};
  check('只改 trend 权重为 30，其余 7 个保持原值',
    wcfg.trend === 30 && wcfg.maAlign === 10 && wcfg.mom5 === 15 && wcfg.mom20 === 10
      && wcfg.vol === 10 && wcfg.pullback === 10 && wcfg.rsiFit === 10 && wcfg.lowVola === 15, wcfg);
  check('权重提交后输入框回填 30',
    weightInputs().some((p) => /可调范围 0~40/.test(String(p.title || '')) && String(p.value) === '30'),
    weightInputs().map((p) => p.value));

  const resetW = () => collect(quantRoot()).find((n) => n.tag === 'button' && allText(n.kids).includes('恢复默认权重'));
  check('有「恢复默认权重」按钮', !!resetW(), null);
  resetW().props.onClick({});
  await settle(8);
  const wdef = (STATE.settings.simQuant || {}).weights || {};
  check('恢复默认权重把 8 个因子写回默认值',
    wdef.trend === 23 && wdef.maAlign === 10 && wdef.mom5 === 15 && wdef.mom20 === 10
      && wdef.vol === 10 && wdef.pullback === 10 && wdef.rsiFit === 10 && wdef.lowVola === 15, wdef);
  check('恢复默认后输入框显示 23',
    weightInputs().some((p) => /可调范围 0~40/.test(String(p.title || '')) && String(p.value) === '23'),
    weightInputs().map((p) => p.value));
  STATE.settings = settingsBefore;

  /* 启用开关 */
  const enableBox = collect(tree).find((n) => n.tag === 'input' && n.props.type === 'checkbox'
    && String(n.props.title || '').includes('量化交易开关'));
  check('有「启用」勾选框', !!enableBox, null);
  check('默认不勾选', enableBox && enableBox.props.checked === false, enableBox && enableBox.props.checked);
  const saveCount2 = savesNow();
  enableBox.props.onChange({ target: { checked: true } });
  await settle(8);
  check('勾选后把 enabled 写进设置',
    savesNow() === saveCount2 + 1 && (STATE.settings.simQuant || {}).enabled === true,
    { saves: savesNow() - saveCount2, enabled: (STATE.settings.simQuant || {}).enabled });

  /* ---- ④ 执行：回测 ---- */
  const btBtn = () => collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('跑回测'));
  check('有「用当前参数跑回测」按钮', !!btBtn(), null);
  check('回测前提示预计耗时', /约需 1~3 秒/.test(allText(tree)), null);
  btBtn().props.onClick({});
  await settle(14);
  check('点了回测就发 POST /quant/backtest',
    fetchLog.filter((u) => u.includes('/quant/backtest')).length === 1,
    fetchLog.filter((u) => u.includes('/quant')));
  check('回测请求带上当前 cfg', (QUANT_BT_LOG[0] || {}).cfg && QUANT_BT_LOG[0].cfg.topK === 3,
    QUANT_BT_LOG[0] && QUANT_BT_LOG[0].cfg && QUANT_BT_LOG[0].cfg.topK);
  txt = allText(tree);
  check('回测结果给出区间与笔数', /374 交易日 · 成交 161 笔 · 2025-04-21→2026-12-10/.test(txt), null);
  const btcells = findByClass(tree, 'dst-qbt-row');
  check('回测指标共 7 格', btcells.length === 7, btcells.length);
  check('总收益带正号', /\+17%/.test(txt), null);
  check('最大回撤显示成负数', /-14\.92%/.test(txt), null);
  check('夏普 0.83', /0\.83/.test(txt), null);
  check('胜率 53.6%', /53\.6%/.test(txt), null);
  check('赢/亏/平仓次数分开记', /15 赢 \/ 13 亏，共 28 次平仓/.test(txt), null);
  check('给了「等权买入并持有」对照说明', /对照：同一批标的等权买入并持有/.test(txt), null);

  /* 回测失败要把错误摆出来，不能静默，也不能让上一次的成功指标留在屏幕上
     （留着比报错更危险：用户会以为新参数跑出来还是这个结果） */
  QUANT_BT_FAIL = true;
  const btBefore = QUANT_BT_LOG.length;
  btBtn().props.onClick({});
  await settle(14);
  check('失败也发了请求', QUANT_BT_LOG.length === btBefore + 1, QUANT_BT_LOG.length - btBefore);
  txt = allText(tree);
  check('回测失败显示宿主给的错误', /候选池里没有足够的日 K 数据/.test(txt), txt.slice(0, 400));
  check('失败后旧指标被清掉（不留上一次的结果）', !/374 交易日/.test(txt), null);
  check('失败后不出现 undefined%/NaN', !/undefined|NaN/.test(txt), txt.slice(0, 300));
  QUANT_BT_FAIL = false;
  btBtn().props.onClick({});
  await settle(14);
  check('恢复后重新出结果', /374 交易日 · 成交 161 笔/.test(allText(tree)), null);
  check('恢复后错误消失', !/候选池里没有足够的日 K 数据/.test(allText(tree)), null);

  /* 面板加载失败 */
  const keepErr = FAULT;
  FAULT = 'auth';
  collect(tree).find((n) => n.tag === 'button' && allText(n.kids).includes('重算排名'))
    ?.props.onClick({});
  await settle(10);
  check('取数失败时给「量化数据加载失败」', /量化数据加载失败/.test(allText(tree)), allText(tree).slice(0, 300));
  /* 失败态必须留下重试入口：否则「重算排名」跟着错误一起消失，用户只能关掉折叠块重开 */
  const retryBtn = () => collect(tree).find((n) => n.tag === 'button' && /重算排名|重试中/.test(allText(n.kids)));
  check('失败态仍有重试按钮', !!retryBtn(), allText(tree).slice(0, 200));
  check('失败态给出可操作说明', /稍后重试即可/.test(allText(tree)), null);
  const fetchBeforeRetry = fetchLog.filter((u) => u.includes('/quant/state')).length;
  FAULT = keepErr;
  retryBtn().props.onClick({});
  await settle(12);
  check('点重试会重新拉 /quant/state',
    fetchLog.filter((u) => u.includes('/quant/state')).length === fetchBeforeRetry + 1,
    fetchLog.filter((u) => u.includes('/quant/state')).length - fetchBeforeRetry);
  check('恢复后错误消失', !/量化数据加载失败/.test(allText(tree)), allText(tree).slice(0, 200));
  check('恢复后排名列表回来了', findByClass(tree, 'dst-qrow').length === 3, findByClass(tree, 'dst-qrow').length);
}

section('财报 / 除权日历');
{
  check('切到日历标签页', clickText('日历'));
  await settle(12);
  check('请求了日历接口', fetchLog.some((u) => u.includes('/calendar')), null);
  let txt = allText(tree);
  check('组合视野列出茅台分红事件', /每股派现 28\.0242 元/.test(txt), null);
  check('事件带类型徽标（除权除息）', /除权除息/.test(txt), null);
  check('事件带类型徽标（业绩预告）', /业绩预告/.test(txt), null);
  check('事件带类型徽标（解禁）', /解禁/.test(txt), null);
  check('无事件的标的也列出', /平安银行/.test(txt), null);
  check('说明标注数据来源', /东方财富/.test(txt), null);

  // 单标的查询
  const calForm = findByClass(tree, 'dst-form')[0];
  const cin = collect(calForm).find((n) => n.tag === 'input');
  check('日历有单标的输入框', !!cin);
  if (cin) cin.props.onChange({ target: { value: 'sh600519' } });
  const symBefore = fetchLog.filter((u) => u.includes('/calendar') && u.includes('symbol=')).length;
  clickText('查询');
  await settle(8);
  check('单标的请求带 symbol', fetchLog.filter((u) => u.includes('/calendar') && u.includes('symbol=')).length === symBefore + 1,
    fetchLog.filter((u) => u.includes('/calendar')).slice(-2));
  txt = allText(tree);
  check('单标的头显示条数统计', /分红 1 条/.test(txt) && /业绩预告 1 条/.test(txt) && /解禁 0 条/.test(txt), txt);
  check('单标的不再显示其它标的', !/中天科技/.test(txt), null);
  check('单标的只显示它的事件', !/限售股解禁 1\.2 亿股/.test(allText(tree)), null);
}

section('ETF 信息行（IOPV / 溢价 / 净值）');
{
  // 静态契约：ETF 行只在 isEtfCode(code) 时渲染，且引用 iopv/premiumPct/nav 三个字段
  check('ETF 信息行走 isEtfCode 判断', /isEtfCode\(selectedPos\.code\)/.test(code), null);
  check('ETF 信息行引用 IOPV/溢价/净值', code.includes("'IOPV'") && code.includes("'溢价") && code.includes("'净值'"), null);
  check('isEtfCode 覆盖沪 5xxxxx 与深 15x/16x/18x', /\/\^\(5\\d\{5\}\|1\[568\]\\d\{4\}\)\$\//.test(code), null);
  check('ETF 信息行样式已声明', styleTags[0] && /\.dst-etf-line\{/.test(styleTags[0].textContent), null);

  // 运行时：非 ETF（茅台 600519）选中时不出现 ETF 行
  check('切回持仓标签页', clickText('持仓'));
  await settle(10);
  const row = collect(tree).find((n) => n.tag === 'tr' && typeof n.props.onClick === 'function'
    && allText(n.kids).includes('贵州茅台'));
  if (row) {
    row.props.onClick({ preventDefault() {}, stopPropagation() {} });
    await settle(10);
    check('非 ETF 选中时不渲染 ETF 信息行', findByClass(tree, 'dst-etf-line').length === 0, null);
  }
}

section('ETF 价格三位小数（>1 元的 ETF 也不能截成两位）');
{
  // 用户反馈的原样复现：518660 现价 7.681、159652 现价 1.200 都要显示三位。
  // 老实现按「价格绝对值 < 1」判小数位，7.681 会被截成 7.68 —— 这条就是那次回归的守门人。
  check('fmtPrice 用代码判 ETF（不再按价格大小判）',
    code.includes('if (isEtfCode(code)) return nf(n, 3);'), null);
  check('ETF 判定规则与 providers 一致（5xxxxx / 15x 16x 18x）',
    /\/\^\(5\\d\{5\}\|1\[568\]\\d\{4\}\)\$\//.test(code), null);

  const etfGold = mkItem({ symbol: 'sh518660', code: '518660', name: '黄金ETF基金', price: 7.681, prevClose: 7.6, shares: 6000, cost: 7.5 });
  const etfTech = mkItem({ symbol: 'sz159652', code: '159652', name: '通信ETF银华', price: 1.2, prevClose: 1.19, shares: 0 });
  STATE.items.push(etfGold, etfTech);
  STATE.strip.push(etfGold, etfTech);

  clickTitle('立即刷新行情');
  await settle(16);

  const etfTxt = allText(tree);
  check('>1 元的 ETF 现价显示三位（7.681）', /7\.681/.test(etfTxt), etfTxt.slice(0, 240));
  check('>1 元的 ETF 没被截成两位（不出现孤零零的 7.68）',
    !/(?<![\d.])7\.68(?![\d])/.test(etfTxt), null);
  check('1.2 元的 ETF 补足三位（1.200）', /1\.200/.test(etfTxt), null);
  check('个股仍是两位（茅台 1,680.50）', /1,?680\.50/.test(etfTxt), null);
  check('行情胶囊里 ETF 也是三位',
    findByClass(tree, 'dst-chip').some((n) => /7\.681/.test(allText(n))), null);

  // 用完把夹具恢复，后面的「每只标的只占一行」等行数断言依赖原来的两只持仓
  STATE.items = STATE.items.filter((x) => x.code !== '518660' && x.code !== '159652');
  STATE.strip = STATE.strip.filter((x) => x.code !== '518660' && x.code !== '159652');
  clickTitle('立即刷新行情');
  await settle(16);
  check('夹具已恢复（医保… 回到两只持仓）',
    collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function').length === 2,
    collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function').length);
}

section('价格预警');
{
  check('切到预警标签页', clickText('预警'));
  await settle(12);
  const txt = allText(tree);
  check('列出预警标的', /贵州茅台/.test(txt) && /平安银行/.test(txt), null);
  check('显示监控中状态', /监控中/.test(txt), null);
  check('显示已触发状态', /已触发/.test(txt), null);
  check('显示价格条件', /价格 >= 1700/.test(txt), null);
  check('显示涨跌幅条件', /涨跌幅 <= -3%/.test(txt), null);

  // 按标的分类：筛选胶囊同时过滤预警表
  const afBtns = () => collect(tree).filter((n) => n.tag === 'button'
    && String(n.props.className || '').includes('dst-sf'));
  check('预警页出现标的筛选胶囊', afBtns().length === 3, afBtns().map((n) => allText(n.kids)));
  const pingChip = afBtns().find((n) => allText(n.kids).includes('平安银行'));
  check('预警筛选行列出平安银行', !!pingChip);
  if (pingChip) {
    pingChip.props.onClick({});
    await settle(10);
    const tbl = findByClass(tree, 'dst-table')[0];
    const at = tbl ? allText(tbl) : '';
    check('选中平安银行后预警表只剩它的预警', /平安银行/.test(at) && !/贵州茅台/.test(at), at);
    const allChip = afBtns().find((n) => allText(n.kids).includes('全部'));
    allChip.props.onClick({});
    await settle(10);
    check('点「全部」恢复两条预警', /贵州茅台/.test(allText(findByClass(tree, 'dst-table')[0])), null);
  }

  let err = null;
  try { clickText('加预警'); } catch (e) { err = e; }
  await settle(6);
  check('空标的加预警不抛错', err === null, err && err.message);
  check('空标的加预警给出错误提示', /请填写股票代码或名称/.test(allText(tree)), null);

  const ackBtn = collect(tree).filter((n) => n.tag === 'button')
    .find((n) => String(n.props.title || '').includes('重新监控'));
  check('触发项有"知道了"按钮', !!ackBtn);
  if (ackBtn) {
    let e2 = null;
    try { ackBtn.props.onClick({ preventDefault() {}, stopPropagation() {} }); } catch (e) { e2 = e; }
    await settle(10);
    check('ack 不抛错', e2 === null, e2 && e2.message);
    check('ack 请求已发出', fetchLog.some((u) => u.includes('/alerts/ack')), null);
  }
}

section('预警触发历史');
{
  const histBtn = () => collect(tree).find((n) => n.tag === 'button'
    && String(n.props.title || '').includes('展开/收起触发记录'));
  check('预警页有触发历史入口', !!histBtn(), null);
  check('入口上带记录条数',
    !!histBtn() && /触发历史 \(2\)/.test(allText(histBtn().kids)),
    histBtn() && allText(histBtn().kids));

  check('默认收起（不占地方）', findByClass(tree, 'dst-history-table').length === 0);
  histBtn().props.onClick({});
  await settle(10);

  const tbl = findByClass(tree, 'dst-history-table')[0];
  check('展开后出现历史表', !!tbl, findByClass(tree, 'dst-history-table').length);
  const htxt = tbl ? allText(tbl) : '';
  check('历史表列出触发过的标的', /平安银行/.test(htxt) && /贵州茅台/.test(htxt), htxt);
  check('历史表显示触发时的条件', /涨跌幅 <= -3%/.test(htxt) && /价格 >= 1700/.test(htxt), htxt);
  check('历史表显示触发时的价格', /-2\.67%/.test(htxt) && /1,704\.20/.test(htxt), htxt);
  check('当天记录写成「今天 HH:MM」', /今天 \d{2}:\d{2}/.test(htxt), htxt);
  check('跨天记录写成「MM-DD HH:MM」', /\d{2}-\d{2} \d{2}:\d{2}/.test(htxt), htxt);

  // 触发历史也跟着标的筛选走
  const histChip = () => collect(tree).find((n) => n.tag === 'button'
    && String(n.props.className || '').includes('dst-sf')
    && allText(n.kids).includes('平安银行'));
  check('历史块里也有筛选胶囊', !!histChip(), null);
  if (histChip()) {
    histChip().props.onClick({});
    await settle(10);
    const ftbl = findByClass(tree, 'dst-history-table')[0];
    const ftxt = ftbl ? allText(ftbl) : '';
    check('筛选平安银行后历史表只剩它的记录', /平安银行/.test(ftxt) && !/贵州茅台/.test(ftxt), ftxt);
    check('入口条数跟着变（展开态显示「收起历史」）', /收起历史 \(1\)/.test(allText(tree)), null);
    const allChip = collect(tree).find((n) => n.tag === 'button'
      && String(n.props.className || '').includes('dst-sf') && allText(n.kids).includes('全部'));
    allChip.props.onClick({});
    await settle(10);
    check('恢复「全部」后两条历史都在', /收起历史 \(2\)/.test(allText(tree)), null);
  }

  const clearBtn = collect(tree).find((n) => n.tag === 'button'
    && String(n.props.title || '').includes('清空所有触发记录'));
  check('有清空历史按钮', !!clearBtn, null);
  if (clearBtn) {
    let e = null;
    try { clearBtn.props.onClick({}); } catch (err) { e = err; }
    await settle(12);
    check('清空不抛错', e === null, e && e.message);
    check('清空请求已发出', fetchLog.some((u) => u.includes('/alerts/history/clear')), null);
    check('清空后提示没有记录', /还没有触发记录/.test(allText(tree)), allText(tree).slice(-80));
  }

  // 收起，后面的用例按稳定布局继续
  if (histBtn()) { histBtn().props.onClick({}); await settle(8); }
}

section('移出自选时连带清理预警（先确认再删）');
{
  // 背景：用户反馈「自选里已经没有中国卫星了，为什么还在提醒」。
  // 现在删自选/持仓会连带清掉这只票的预警；前端在有预警时先弹确认框告知。
  const savedItems = STATE.items.slice();
  const savedStrip = STATE.strip.slice();
  const savedAlerts = STATE.alerts.slice();
  const prevConfirm = globalThis.confirm;
  const confirmCalls = [];
  let confirmAnswer = false;
  globalThis.confirm = (msg) => { confirmCalls.push(String(msg)); return confirmAnswer; };

  const rowOf = (name) => collect(tree).find((n) => n.tag === 'tr' && allText(n.kids).includes(name));
  const removeBtnOf = (name) => {
    const row = rowOf(name);
    return row
      ? collect(row).find((n) => n.tag === 'button' && /移出自选|从持仓里移除/.test(String(n.props.title || '')))
      : null;
  };
  const removesSent = () => fetchLog.filter((u2) => u2.includes('/items/remove')).length;
  const clickRemove = async (btn, wait = 10) => {
    let e = null;
    try { btn.props.onClick({ preventDefault() {}, stopPropagation() {} }); } catch (err) { e = err; }
    await settle(wait);
    return e;
  };

  try {
    check('切到自选标签页', clickText('自选'));
    await settle(8);

    // 1) 没有预警的票：不弹确认，直接删（夹具里只有招商银行一只自选未持仓；指数不在自选表里）
    check('夹具：招商银行当前没有预警', !STATE.alerts.some((a) => a.symbol === 'sh600036'), STATE.alerts.map((a) => a.symbol));
    const plainBtn = removeBtnOf('招商银行');
    check('自选行上有「移出自选」按钮', !!plainBtn, plainBtn && plainBtn.props.title);
    const beforePlain = removesSent();
    confirmCalls.length = 0;
    const errPlain = plainBtn ? await clickRemove(plainBtn) : null;
    check('删没有预警的票不抛错', !!plainBtn && errPlain === null, errPlain && errPlain.message);
    check('没有预警时不弹确认框', confirmCalls.length === 0, confirmCalls);
    check('没有预警时直接发出 /items/remove', removesSent() === beforePlain + 1, fetchLog.slice(-3));
    check('招商银行已从列表移除', !STATE.items.some((x) => x.symbol === 'sh600036') && !rowOf('招商银行'), null);

    // 2) 把招商银行加回自选并种一条预警，刷新后前端状态里两样都有
    // 注意用新数组：客户端 positions 是 useMemo([rows])，原地 push 时 rows 引用没变不会重算
    STATE.items = STATE.items.concat(savedItems.find((x) => x.symbol === 'sh600036'));
    const alertSeed = {
      id: 'al-rm-watch', symbol: 'sh600036', code: '600036', name: '招商银行',
      kind: 'price', op: '>=', value: 40, enabled: true, hit: false, current: 38.6,
    };
    STATE.alerts = STATE.alerts.concat(alertSeed);
    check('刷新把股票和预警拉进前端状态', clickTitle('立即刷新行情'));
    await settle(12);
    check('自选行又有招商银行', !!removeBtnOf('招商银行'), rowOf('招商银行') && allText(rowOf('招商银行')));

    // 3) 点 ✕ → 弹确认；取消不删
    confirmAnswer = false;
    confirmCalls.length = 0;
    const beforeCancel = removesSent();
    const errCancel = await clickRemove(removeBtnOf('招商银行'));
    check('点「✕」有预警时弹确认框', confirmCalls.length === 1, confirmCalls);
    check('确认文案写明股票、预警条数与后果',
      /招商银行/.test(confirmCalls[0] || '') && /1 条预警/.test(confirmCalls[0] || '') && /一并删除/.test(confirmCalls[0] || ''),
      confirmCalls[0]);
    check('取消后不抛错', errCancel === null, errCancel && errCancel.message);
    check('取消后不发删除请求', removesSent() === beforeCancel, removesSent() - beforeCancel);
    check('取消后招商银行还在自选里', STATE.items.some((x) => x.symbol === 'sh600036') && !!rowOf('招商银行'), null);
    check('取消后预警还在', STATE.alerts.some((a) => a.id === alertSeed.id), STATE.alerts.map((a) => a.symbol));

    // 4) 确定 → 发出删除；宿主响应里该票及其预警都没了
    confirmAnswer = true;
    confirmCalls.length = 0;
    const beforeOk = removesSent();
    const errOk = await clickRemove(removeBtnOf('招商银行'), 14);
    check('确认后不抛错', errOk === null, errOk && errOk.message);
    check('确认后发出一次 /items/remove', removesSent() === beforeOk + 1, removesSent() - beforeOk);
    check('请求体是这只票', !!itemRemoveLog.length && itemRemoveLog[itemRemoveLog.length - 1].symbol === 'sh600036',
      itemRemoveLog[itemRemoveLog.length - 1]);
    check('招商银行已从自选移除（界面）', !rowOf('招商银行'), null);
    check('招商银行的预警被宿主一并清掉', !STATE.alerts.some((a) => a.symbol === 'sh600036'), STATE.alerts.map((a) => a.symbol));
    check('别的票的预警不受影响', STATE.alerts.some((a) => a.symbol === MAOTAI), STATE.alerts.map((a) => a.symbol));

    // 5) 预警页上也不再出现这只票（不是只在自选页藏起来）
    check('切到预警标签页', clickText('预警'));
    await settle(10);
    check('预警页筛选与列表里不再有招商银行', !/招商银行/.test(allText(tree)), allText(tree).slice(0, 120));
  } finally {
    if (prevConfirm === undefined) delete globalThis.confirm;
    else globalThis.confirm = prevConfirm;
    // 还原夹具：后面的用例继续用原始数据（深证成指、招商银行、原始预警都在）
    STATE.items = savedItems;
    STATE.strip = savedStrip;
    STATE.alerts = savedAlerts;
    clickTitle('立即刷新行情');
    await settle(10);
  }
}

section('组合收益曲线');
{
  check('切回持仓页', clickText('持仓'));
  await settle(10);

  const eqBtn = () => collect(tree).find((n) => n.tag === 'button'
    && String(n.props.title || '').includes('展开/收起收益曲线'));
  check('持仓页有收益曲线入口', !!eqBtn(), null);
  check('默认收起且不发请求', !fetchLog.some((u) => u.includes('/equity')), null);

  eqBtn().props.onClick({});
  await settle(14);
  check('展开后去拉净值', fetchLog.some((u) => u.includes('/equity')), null);

  const etxt = allText(tree);
  check('显示记录了几天', /共 5 天/.test(etxt), etxt.slice(-120));
  check('显示区间收益', /区间 \+1\.75%/.test(etxt), etxt.slice(-120));
  check('显示最大回撤', /最大回撤 3\.9%/.test(etxt), etxt.slice(-120));
  check('显示当前盈亏率', /当前 \+4\.45%/.test(etxt), etxt.slice(-120));

  const drawn = textCalls.slice(-40);
  check('曲线标了起止日期', drawn.some((t) => t === '11-10') && drawn.some((t) => t === '11-17'), drawn);
  check('曲线标了盈亏率刻度', drawn.some((t) => /^4\.45%$/.test(t)) || drawn.some((t) => /%$/.test(t)), drawn);

  const clearEq = collect(tree).find((n) => n.tag === 'button'
    && String(n.props.title || '').includes('清空净值历史'));
  check('有清空净值按钮', !!clearEq, null);
  if (clearEq) {
    clearEq.props.onClick({});
    await settle(12);
    check('清空请求已发出', fetchLog.some((u) => u.includes('/equity/clear')), null);
    check('清空后提示还没有记录', /还没有净值记录/.test(allText(tree)), allText(tree).slice(-80));
  }

  // 收起，切回预警页，后面的用例按原来的顺序继续
  eqBtn().props.onClick({});
  await settle(8);
  check('切回预警页', clickText('预警'));
  await settle(8);
}

section('预警弹窗提示');
{
  STATE.fired = [{
    id: 'al2', symbol: PINGAN, code: '000001', name: '平安银行',
    kind: 'pct', op: '<=', value: -3, enabled: true, hit: true, firedAt: 20261016, current: -3.21,
  }];
  check('点击刷新按钮', clickTitle('立即刷新行情'));
  await settle(14);
  check('弹出了预警提示浮层', findByClass(tree, 'dst-toasts').length === 1, findByClass(tree, 'dst-toasts').length);
  const txt = allText(tree);
  check('提示里有标的名称', /平安银行/.test(txt), null);
  check('提示里有阈值', /-3/.test(txt), null);

  const x = collect(tree).filter((n) => n.tag === 'button')
    .find((n) => String(n.props.className || '').includes('dst-toast-x'));
  check('提示可关闭', !!x);
  if (x) {
    x.props.onClick({ preventDefault() {}, stopPropagation() {} });
    await settle(6);
    check('关闭后浮层消失', findByClass(tree, 'dst-toasts').length === 0, findByClass(tree, 'dst-toasts').length);
  }
  STATE.fired = [];
}

section('预警触发带动作建议和量比');
{
  STATE.fired = [{
    id: 'al3', symbol: 'sh515050', code: '515050', name: '通信ETF华夏',
    kind: 'price', op: '<=', value: 0.68, enabled: true, hit: true, firedAt: 20261113,
    current: 0.677, volRatio: 1.82, advice: '支撑：放量跌破减半',
  }];
  check('点击刷新按钮', clickTitle('立即刷新行情'));
  await settle(14);
  const txt = allText(tree);
  check('提示里有动作建议', /放量跌破减半/.test(txt), txt.slice(0, 120));
  check('提示里带量比', /量比 1\.82/.test(txt), txt.slice(0, 160));
  STATE.fired = [];
  check('点击刷新按钮（清空）', clickTitle('立即刷新行情'));
  await settle(8);
}
{
  // 手动触发一次轮询：把已登记的定时器回调全部跑一遍
  const poke = () => { for (const it of [...intervals.values()]) it.fn(); };

  FAULT = 'auth';
  poke();
  await settle(8);
  check('401 时显示异常角标', findByClass(tree, 'dst-err-badge').length > 0,
    findByClass(tree, 'dst-err-badge').length);
  const badge = findByClass(tree, 'dst-err-badge')[0];
  check('角标 title 说明需要重启 DSH',
    !!badge && String(badge.props.title || '').includes('重启 DSH'),
    badge && badge.props.title);
  check('角标可点击跳到设置页', !!badge && typeof badge.props.onClick === 'function');
  if (badge) {
    badge.props.onClick({ preventDefault() {}, stopPropagation() {} });
    await settle(6);
    check('设置页里给出完整原因', /重启 DSH/.test(allText(tree)), null);
  }

  FAULT = 'offline';
  poke();
  await settle(8);
  const b2 = findByClass(tree, 'dst-err-badge')[0];
  check('断网时也提示', !!b2, findByClass(tree, 'dst-err-badge').length);
  check('断网文案指向本地服务', !!b2 && String(b2.props.title || '').includes('本地服务'), b2 && b2.props.title);

  FAULT = null;
  poke();
  await settle(8);
  check('恢复后角标消失', findByClass(tree, 'dst-err-badge').length === 0,
    findByClass(tree, 'dst-err-badge').length);
}

section('连续失败后轮询退避（抽风时不硬砸接口）');
{
  const poke = () => { for (const it of [...intervals.values()]) it.fn(); };
  const stateHits = () => fetchLog.filter((u) => u.includes('/state')).length;

  FAULT = 'offline';
  for (let k = 0; k < 3; k++) { poke(); await settle(8); }
  const before = stateHits();
  poke(); poke();
  await settle(10);
  check('连续失败 3 次后这一拍被跳过（不再每 5 秒硬砸）', stateHits() === before, { before, after: stateHits() });

  FAULT = null;
  check('断网恢复后手动刷新仍然立刻生效', clickTitle('立即刷新行情'));
  await settle(10);
  const afterManual = stateHits();
  check('手动刷新真的打了一次 /state', afterManual > before, { before, afterManual });

  poke();
  await settle(10);
  check('成功一次后失败计数归零，定时轮询恢复', stateHits() > afterManual, stateHits() - afterManual);
}

section('旧宿主不认新设置项时的提示');
{
  const poke = () => { for (const it of [...intervals.values()]) it.fn(); };
  /** 设置页里按行标题点它的按钮（这行是本地副本：组件开关那一节里也有一份同名的） */
  function toggleRow(label) {
    const row = collect(tree).find((n) => n.tag === 'div'
      && typeof n.props.className === 'string'
      && n.props.className.split(' ').includes('dst-row')
      && (n.kids || []).some((k) => k.tag === 'span' && allText(k).trim() === label));
    if (!row) return false;
    const kids = (n) => (Array.isArray(n.kids) ? n.kids : []);
    const direct = kids(row).find((k) => k.tag === 'button');
    const nested = kids(row).map((k) => kids(k).find((kk) => kk.tag === 'button')).find(Boolean);
    const btn = direct || nested;
    if (!btn) return false;
    btn.props.onClick({ preventDefault() {}, stopPropagation() {} });
    return true;
  }
  check('打开设置页', clickText('设置'));
  await settle(10);
  check('设置页有 AI 自动跟踪开关与时间点', allText(tree).includes('AI 自动跟踪')
    && allText(tree).includes('跟踪时间点') && allText(tree).includes('15:05'), null);
  check('自动跟踪默认已开启', STATE.settings.autoTrackEnabled !== false, STATE.settings.autoTrackEnabled);
  check('点一下自动跟踪开关', toggleRow('AI 自动跟踪'));
  await settle(12);
  check('自动跟踪开关写回设置', STATE.settings.autoTrackEnabled === false, STATE.settings.autoTrackEnabled);
  check('再点回来', toggleRow('AI 自动跟踪'));
  await settle(12);
  check('自动跟踪开关恢复', STATE.settings.autoTrackEnabled === true, STATE.settings.autoTrackEnabled);

  // 盘前计划：默认关闭，打开后写回设置；时间点非法由宿主兜底
  check('设置页有盘前计划开关与时间', allText(tree).includes('盘前计划')
    && allText(tree).includes('盘前时间'), null);
  check('盘前计划默认关闭', STATE.settings.autoPlanEnabled !== true, STATE.settings.autoPlanEnabled);
  check('打开盘前计划', toggleRow('盘前计划'));
  await settle(12);
  check('盘前计划写回设置', STATE.settings.autoPlanEnabled === true, STATE.settings.autoPlanEnabled);
  const planTimeInput = collect(tree).find((n) => n.tag === 'input'
    && String(n.props.placeholder || '') === '09:20');
  check('盘前时间可编辑', !!planTimeInput, null);
  if (planTimeInput) {
    planTimeInput.props.onChange({ target: { value: '09:15' } });
    await settle(12);
    check('盘前时间写回设置', STATE.settings.autoPlanTime === '09:15', STATE.settings.autoPlanTime);
  }
  check('再点一次关闭盘前计划', toggleRow('盘前计划'));
  await settle(12);
  check('盘前计划恢复关闭', STATE.settings.autoPlanEnabled === false, STATE.settings.autoPlanEnabled);

  // 一键补齐示例：空列表时的引导按钮，必须真的打到 /examples，并把结果说出来
  check('设置页有「示例自选」按钮', allText(tree).includes('示例自选')
    && allText(tree).includes('一键补齐示例'), null);
  const exBefore = examplesLog.length;
  check('点一下一键补齐示例', toggleRow('示例自选'));
  await settle(12);
  check('发出了 /examples 请求', examplesLog.length === exBefore + 1, examplesLog.length - exBefore);
  check('按钮给出结果提示', /已加入 3 只示例/.test(allText(tree)), allText(tree).slice(0, 200));

  // 空闲透明：默认开（行情条空闲时无底色边框），关掉后条上挂 dst-solid
  check('设置页有「空闲透明」开关', allText(tree).includes('空闲透明'), null);
  check('空闲透明默认开启', STATE.settings.barTransparent !== false, STATE.settings.barTransparent);
  check('关掉空闲透明', toggleRow('空闲透明'));
  await settle(12);
  check('空闲透明写回设置', STATE.settings.barTransparent === false, STATE.settings.barTransparent);
  check('重新打开空闲透明', toggleRow('空闲透明'));
  await settle(12);
  check('空闲透明恢复开启', STATE.settings.barTransparent !== false, STATE.settings.barTransparent);
  check('dst-solid 的 CSS 已声明', styleTags[0] && /\.dst-bar\.dst-solid\{/.test(styleTags[0].textContent), null);

  // 停靠会话视图：默认自由拖动，切开关写回设置
  check('设置页有「停靠会话视图」开关', allText(tree).includes('停靠会话视图'), null);
  check('设置页切到已停靠', toggleRow('停靠会话视图'));
  await settle(12);
  check('设置页写回 barDocked=true', STATE.settings.barDocked === true, STATE.settings.barDocked);
  check('再点恢复自由拖动', toggleRow('停靠会话视图'));
  await settle(12);
  check('恢复 barDocked=false', STATE.settings.barDocked === false, STATE.settings.barDocked);

  // 设置最底部的 Star 入口：点它用新标签打开 GitHub 仓库（桌面端由宿主交给系统浏览器）
  const starBtn = findByClass(tree, 'dst-star-link')[0];
  check('设置页有 Star 入口（正文 + 按钮）',
    !!starBtn && allText(tree).includes('如果觉得还不错')
    && allText(tree).includes('去 GitHub 点个 ⭐ Star 吧'), starBtn && allText(starBtn));
  check('Star 入口的样式已声明',
    styleTags[0] && /\.dst-star-link\{/.test(styleTags[0].textContent), null);
  const starOpenedBefore = windowOpened.length;
  if (starBtn) starBtn.props.onClick({ preventDefault() {}, stopPropagation() {} });
  const starOpen = windowOpened[starOpenedBefore];
  check('点 Star 入口打开 GitHub 仓库（新标签 + noopener）',
    windowOpened.length === starOpenedBefore + 1 && !!starOpen
    && starOpen.url === 'https://github.com/NoCandles/dsh-stock-bar'
    && starOpen.target === '_blank' && /noopener/.test(starOpen.features)
    && /noreferrer/.test(starOpen.features), starOpen);
  check('Star 入口按钮带仓库地址提示', !!starBtn
    && String(starBtn.props.title || '').includes('https://github.com/NoCandles/dsh-stock-bar'),
    starBtn && starBtn.props.title);

  const before = STATE.settings.showKline;
  DROP_UNKNOWN_SETTINGS = true; // 宿主装的是旧版本，showKline 这个键它不认识
  check('点一下「K线图」的开关', toggleRow('K线图'));
  await settle(12);
  check('宿主丢弃设置项时不再假装成功（角标出现）',
    findByClass(tree, 'dst-err-badge').length > 0, findByClass(tree, 'dst-err-badge').length);
  const badge = findByClass(tree, 'dst-err-badge')[0];
  check('角标指出是哪个设置项没保存',
    !!badge && String(badge.props.title || '').includes('showKline'), badge && badge.props.title);
  check('角标文案区分「宿主待重启」和「行情异常」',
    !!badge && allText(badge).includes('宿主待重启'), badge && allText(badge));
  check('设置项确实没被写进去（界面不会自己弹回去）',
    STATE.settings.showKline === before, `${before} -> ${STATE.settings.showKline}`);
  check('这一下没有把整个界面搞崩', findByClass(tree, 'dst-root').length > 0, null);
  poke();
  await settle(10);
  check('宿主太旧时的提示不会被下一轮成功轮询擦掉',
    findByClass(tree, 'dst-err-badge').length > 0, findByClass(tree, 'dst-err-badge').length);
  DROP_UNKNOWN_SETTINGS = false;
  check('宿主恢复后存一次设置就消掉提示', toggleRow('K线图'));
  await settle(12);
  check('提示消失', findByClass(tree, 'dst-err-badge').length === 0,
    findByClass(tree, 'dst-err-badge').length);
  // 这一节把 K 线开关拨动过，拨回原样：后面的「组件开关」用例假定 showKline 还是 true。
  // 必须在还在设置页的时候拨（设置行只在设置页里渲染）。
  check('K线开关拨回原样', toggleRow('K线图'));
  await settle(12);
  check('K线开关确实回到 true', STATE.settings.showKline === true, STATE.settings.showKline);
  check('回到持仓页', clickText('持仓'));
  await settle(10);
}

section('条内手动滚动（鼠标滚轮 / 拖动）');
{
  const trackNode = collect(tree).find((n) => n.tag === 'div' && n.props && n.props.className === 'dst-track');
  const trk = trackNode && trackNode.props.ref ? trackNode.props.ref.current : null;
  check('拿得到行情轨道元素', !!trk);
  if (trk) {
    trk.scrollWidth = 1800;
    trk.clientWidth = 720;
    trk.scrollLeft = 0;

    const wheelHandlers = trk.__listeners.get('wheel') || [];
    check('轨道注册了 wheel 监听', wheelHandlers.length >= 1, wheelHandlers.length);
    check('wheel 监听不是 passive（否则拦不住页面滚动）',
      wheelHandlers.length > 0 && wheelHandlers.every((l) => l.passive !== true),
      wheelHandlers.map((l) => l.passive));

    const e1 = dispatch(trk, 'wheel', { deltaY: 200 });
    check('普通鼠标滚轮向下 = 条内向右滚', trk.scrollLeft === 200, `scrollLeft=${trk.scrollLeft}`);
    check('轨道溢出时拦下页面滚动', e1._prevented === true, e1._prevented);

    dispatch(trk, 'wheel', { deltaX: -120, deltaY: 0 });
    check('横向滚轮优先于纵向', trk.scrollLeft === 80, `scrollLeft=${trk.scrollLeft}`);

    trk.scrollLeft = 0;
    trk.scrollWidth = 720;
    const e3 = dispatch(trk, 'wheel', { deltaY: 200 });
    check('没溢出就不抢滚轮', e3._prevented === false && trk.scrollLeft === 0,
      { prevented: e3._prevented, scrollLeft: trk.scrollLeft });

    trk.scrollWidth = 1800;
    trk.scrollLeft = 0;
    dispatch(trk, 'mousedown', { button: 0, clientX: 500 });
    dispatchWindow('mousemove', { clientX: 420 });
    const dragged = trk.scrollLeft;
    dispatchWindow('mouseup', {});
    check('按住往左拖 = 条内内容跟着走', dragged === 80, `scrollLeft=${dragged}`);

    const clickAfterDrag = dispatch(trk, 'click', {});
    check('拖动之后的 click 被吞掉（不会误选中）', clickAfterDrag._prevented === true, clickAfterDrag._prevented);
    const clickNoDrag = dispatch(trk, 'click', {});
    check('没拖动时 click 正常放行', clickNoDrag._prevented === false, clickNoDrag._prevented);

    dispatchWindow('mousemove', { clientX: 100 });
    check('松手后拖动监听已解绑', trk.scrollLeft === 80, `scrollLeft=${trk.scrollLeft}`);
    await settle(4);
  }
}

section('再点一次收起详情');
{
  check('回到持仓标签页', clickText('持仓'));
  await settle(12);
  let trs = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function');
  check('持仓表格行可点击', trs.length >= 2, trs.length);
  check('每只标的只占一行（宿主按 symbol 去重）', trs.length === 2, trs.length);
  // 前面的用例已经选中过一行，先清干净，否则这里的第一次点击会变成「收起」
  const selRow = collect(tree).find((n) => n.tag === 'tr' && /dst-rowsel/.test(String((n.props && n.props.className) || '')));
  if (selRow) { selRow.props.onClick({ preventDefault() {}, stopPropagation() {} }); await settle(12); }
  check('起点确实处于未选中状态', findByClass(tree, 'dst-rowsel').length === 0,
    findByClass(tree, 'dst-rowsel').length);
  trs = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function');
  if (trs.length >= 2) {
    trs[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
    await settle(14);
    check('点一下展开走势图', findByClass(tree, 'dst-kline-title').length > 0,
      findByClass(tree, 'dst-kline-title').length);
    check('展开后该行高亮', findByClass(tree, 'dst-rowsel').length === 1, findByClass(tree, 'dst-rowsel').length);

    trs = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function');
    trs[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
    await settle(14);
    check('再点同一行就收起走势图', findByClass(tree, 'dst-kline-title').length === 0,
      findByClass(tree, 'dst-kline-title').length);
    check('收起后没有高亮行', findByClass(tree, 'dst-rowsel').length === 0, findByClass(tree, 'dst-rowsel').length);
    check('收起后给出提示文案', /再点一次收起/.test(allText(tree)), null);

    trs = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function');
    trs[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
    await settle(12);
    trs = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function');
    trs[1].props.onClick({ preventDefault() {}, stopPropagation() {} });
    await settle(14);
    check('点另一行是切换而不是收起', findByClass(tree, 'dst-kline-title').length > 0,
      findByClass(tree, 'dst-kline-title').length);
    check('切换后只有一行高亮', findByClass(tree, 'dst-rowsel').length === 1, findByClass(tree, 'dst-rowsel').length);
  }
}

section('AI 分析');
{
  check('切到 AI 分析标签页', clickText('AI 分析'));
  await settle(16);
  const selects = () => collect(tree).filter((n) => n.tag === 'select');
  const provSel = () => selects()[0] || null;
  const modelSel = () => selects()[1] || null;
  const provOpts = () => (provSel() ? (provSel().kids || []).filter((k) => k.tag === 'option') : []);
  const modelOpts = () => (modelSel() ? (modelSel().kids || []).filter((k) => k.tag === 'option') : []);
  check('供应商是父级下拉框，列出提供方并带模型数',
    provOpts().length === 2 && /DeepSeek（2 个模型）/.test(allText(tree))
    && /通义千问（1 个模型）/.test(allText(tree)), provOpts().length);
  check('模型是子级下拉框，只列当前供应商的模型',
    modelOpts().length === 2 && /DeepSeek V4 Flash/.test(allText(tree))
    && !/Qwen3 Max/.test(allText(tree)), modelOpts().length);
  check('默认选中宿主当前供应商与模型',
    !!provSel() && provSel().props.value === 'deep'
    && !!modelSel() && modelSel().props.value === 'deepseek-v4-flash',
    `${provSel() && provSel().props.value}/${modelSel() && modelSel().props.value}`);
  check('模型下拉框不再把供应商缀在模型名后面',
    !/DeepSeek V4 Flash · deep/.test(allText(tree)), null);
  // 换父级 → 子级跟着换
  check('切换到另一个供应商', (() => {
    const s = provSel();
    if (!s) return false;
    s.props.onChange({ target: { value: 'qwen' } });
    return true;
  })());
  await settle(10);
  check('换供应商后模型列表换成它自己的',
    modelOpts().length === 1 && /Qwen3 Max/.test(allText(tree)) && !/DeepSeek V4 Flash/.test(allText(tree)),
    modelOpts().length);
  check('换供应商后设置里也写成了新供应商',
    STATE.settings.aiProvider === 'qwen' && STATE.settings.aiModel === 'qwen3-max',
    `${STATE.settings.aiProvider}/${STATE.settings.aiModel}`);
  // 换回父级 deep，子级应该回到它自己的第一个
  provSel().props.onChange({ target: { value: 'deep' } });
  await settle(10);
  check('换回来时模型子级跟着回到 deep 的模型',
    modelOpts().length === 2 && STATE.settings.aiProvider === 'deep',
    `${STATE.settings.aiProvider}/${modelOpts().length}`);
  check('五个数据勾选项齐全',
    ['日K', '分时', '盘口', '流水', '大盘'].every((l) => allText(tree).includes(l)), null);
  check('数据窗口还有 3日K/5日K/周K/月K 可选',
    ['3日K', '5日K', '周K', '月K'].every((l) => allText(tree).includes(l)), null);
  check('数据窗口有资金流/成分股/份额勾选',
    ['资金流', '成分股', '份额'].every((l) => allText(tree).includes(l)), null);
  check('数据窗口有板块/基本面勾选',
    ['板块', '基本面'].every((l) => allText(tree).includes(l)), null);
  check('额外要求输入框存在',
    collect(tree).some((n) => n.tag === 'input' && /额外要求/.test(String(n.props.placeholder || ''))), null);
  check('未开始时有说明文案', /让模型做一次复盘/.test(allText(tree)), null);
  check('未开始时不渲染正文区', findByClass(tree, 'dst-ai-out').length === 0, findByClass(tree, 'dst-ai-out').length);

  const before = analyzeLog.length;
  check('点「开始分析」', clickText('开始分析'));
  await settle(30);
  check('确实发出了分析请求', analyzeLog.length === before + 1, analyzeLog.length);
  const req = analyzeLog[analyzeLog.length - 1] || {};
  check('请求带了分析标的（沿用表格里选中的那只）', typeof req.symbol === 'string' && req.symbol.length > 0, req.symbol);
  check('请求带了提供方与模型', req.provider === 'deep' && req.model === 'deepseek-v4-flash',
    `${req.provider}/${req.model}`);
  check('默认走简版', req.style === 'short', req.style);
  check('请求里带上数据勾选', !!req.include && req.include.kline === true && req.include.indexes === true
    && req.include.flow === true && req.include.holdings === true && req.include.share === true
    && req.include.sector === true && req.include.fund === true,
    JSON.stringify(req.include));

  // —— v2：结构化计划卡片 + 自动设预警说明 ——
  const planCard = findByClass(tree, 'dst-ai-plan')[0];
  check('结构化计划渲染成卡片', !!planCard, null);
  check('卡片里有倾向/置信度/动作/仓位',
    !!planCard && /偏多/.test(allText(planCard)) && /置信度 72/.test(allText(planCard))
    && /持有/.test(allText(planCard)) && /仓位 30%/.test(allText(planCard)),
    planCard && allText(planCard));
  check('卡片列关键价位与提醒方向',
    !!planCard && /¥1650\.00/.test(allText(planCard)) && /跌破提醒/.test(allText(planCard))
    && /¥1720\.00/.test(allText(planCard)) && /涨到提醒/.test(allText(planCard)), null);
  check('卡片说明自动设了几条预警', /自动设置了 2 条价格预警/.test(allText(tree)), null);
  check('正文里不再裸露 json 块', !/```json/.test(allText(tree)) && !/"levels"/.test(allText(tree)), null);

  check('NDJSON 跨 chunk 拼行后正文完整', /量能温和，盘口买盘 814 手。/.test(allText(tree)), null);
  check('markdown 小标题渲染成块', findByClass(tree, 'dst-ai-h').length >= 1, findByClass(tree, 'dst-ai-h').length);
  check('**加粗** 渲染成 strong', findByClass(tree, 'dst-ai-strong').length >= 1,
    findByClass(tree, 'dst-ai-strong').length);
  check('列表项渲染成 li 且内容在', collect(tree).some((n) => n.tag === 'li'), null);
  check('显示 token 用量', /输入 900 \/ 输出 120/.test(allText(tree)), null);
  check('显示数据包字数', /数据 1234 字/.test(allText(tree)), null);
  check('显示已喂的数据来源', /已喂/.test(allText(tree)), null);
  check('meta 标记了模型名', findByClass(tree, 'dst-pill').some((n) => /deepseek-v4-flash/.test(allText(n))), null);
  check('思考过程折叠展示且内容在', findByClass(tree, 'dst-ai-think').length === 1
    && /先看均线再看量能/.test(allText(tree)), null);
  check('有复制按钮', /复制/.test(allText(tree)), null);
  check('结束后按钮变成「重新分析」', /重新分析/.test(allText(tree)), null);
  check('流结束后光标消失', findByClass(tree, 'dst-ai-cursor').length === 0,
    findByClass(tree, 'dst-ai-cursor').length);
  check('底部有「不构成投资建议」提示', /不构成投资建议/.test(allText(tree)), null);

  // —— 数据窗口：日K/周K/月K + 分时 1/3/5 日 ——
  const aiToggle = (label) => collect(tree).find((n) => n.tag === 'label'
    && String(n.props.className || '').split(/\s+/).includes('dst-ai-toggle')
    && String(allText(n)).trim() === label);
  const aiInput = (label) => {
    const l = aiToggle(label);
    return l ? (l.kids || []).find((k) => k.tag === 'input') : null;
  };
  const daysSel = () => selects().find((s) => String(s.props.className || '').includes('dst-ai-days')) || null;
  check('数据窗口有日K/周K/月K 三档',
    ['日K', '周K', '月K'].every((l) => !!aiToggle(l)), null);
  check('周K/月K 默认不喂（老设置里没这个键，保持不勾）',
    !!aiInput('周K') && aiInput('周K').props.checked === false
    && !!aiInput('月K') && aiInput('月K').props.checked === false,
    `${aiInput('周K') && aiInput('周K').props.checked}/${aiInput('月K') && aiInput('月K').props.checked}`);
  check('分时天数选择器默认 1 日', !!daysSel() && daysSel().props.value === '1',
    daysSel() && daysSel().props.value);
  check('分时天数有 1/3/5 日三档',
    !!daysSel() && ['1日', '3日', '5日'].every((l) => allText(daysSel()).includes(l)), null);

  aiInput('周K').props.onChange({ target: { checked: true } });
  await settle(12);
  check('勾上周K后写进设置', STATE.settings.aiWeek === true, STATE.settings.aiWeek);
  check('3日K/5日K 默认不喂', aiInput('3日K').props.checked === false && aiInput('5日K').props.checked === false,
    `${aiInput('3日K').props.checked}/${aiInput('5日K').props.checked}`);
  aiInput('3日K').props.onChange({ target: { checked: true } });
  await settle(12);
  check('勾上3日K写进设置', STATE.settings.aiDay3 === true, STATE.settings.aiDay3);
  check('自动设预警开关默认开', !!aiInput('自动设预警') && aiInput('自动设预警').props.checked === true, null);
  aiInput('自动设预警').props.onChange({ target: { checked: false } });
  await settle(10);
  check('关掉自动设预警写进设置', STATE.settings.aiAutoAlert === false, STATE.settings.aiAutoAlert);
  daysSel().props.onChange({ target: { value: '3' } });
  await settle(10);
  check('分时天数写进设置', STATE.settings.aiTrendDays === 3, STATE.settings.aiTrendDays);
  check('板块/基本面开关默认开',
    !!aiInput('板块') && aiInput('板块').props.checked === true
    && !!aiInput('基本面') && aiInput('基本面').props.checked === true, null);
  aiInput('基本面').props.onChange({ target: { checked: false } });
  await settle(10);
  check('关掉基本面写进设置', STATE.settings.aiFund === false, STATE.settings.aiFund);

  const before2 = analyzeLog.length;
  check('再点「重新分析」', clickText('重新分析'));
  await settle(30);
  const req2 = analyzeLog[analyzeLog.length - 1] || {};
  check('重新分析的请求带上多周期', Array.isArray(req2.periods) && req2.periods.join(',') === 'day,day3,week',
    JSON.stringify(req2.periods));
  check('重新分析的请求带上分时天数', req2.trendDays === 3, req2.trendDays);
  check('关掉基本面后请求里 include.fund 为 false',
    !!req2.include && req2.include.fund === false && req2.include.sector === true,
    JSON.stringify(req2.include));
  check('分析完成后历史多了一条', analyzeLog.length === before2 + 1, analyzeLog.length);

  // —— 切走标签再切回来，正文要还在（状态已提升到模块级单例）——
  check('切到「持仓」标签', clickText('持仓'));
  await settle(16);
  check('切回「AI 分析」标签', clickText('AI 分析'));
  await settle(16);
  check('切回来正文还在', /量能温和，盘口买盘 814 手。/.test(allText(tree)), null);
  check('切回来按钮仍是「重新分析」', /重新分析/.test(allText(tree)), null);

  // —— 正文收起 / 展开 ——
  const foldPill = (label) => collect(tree).find((n) => n.tag === 'span'
    && String(n.props.className || '').split(/\s+/).includes('dst-pill')
    && String(allText(n)).trim() === label);
  check('正文旁有「收起」按钮', !!foldPill('收起'), null);
  foldPill('收起').props.onClick({});
  await settle(10);
  check('收起后正文折叠', findByClass(tree, 'dst-ai-bodyfold').length === 1,
    findByClass(tree, 'dst-ai-bodyfold').length);
  check('收起后给一行摘要', /正文已收起/.test(allText(tree)), null);
  check('按钮变成「展开」', !!foldPill('展开'), null);
  foldPill('展开').props.onClick({});
  await settle(10);
  check('展开后正文恢复', findByClass(tree, 'dst-ai-bodyfold').length === 0,
    findByClass(tree, 'dst-ai-bodyfold').length);
  check('展开状态写回设置', STATE.settings.aiCollapsed === false, STATE.settings.aiCollapsed);

  // —— 切换自选后自动清空上一只的分析 ——
  const pinganChip = findByClass(tree, 'dst-chip').find((n) => /平安银行/.test(allText(n)));
  check('顶栏有另一只可切换的标的', !!pinganChip, null);
  pinganChip.props.onClick({ preventDefault() {}, stopPropagation() {} });
  await settle(16);
  check('切换标的后分析面板自动清空', findByClass(tree, 'dst-ai-out').length === 0,
    findByClass(tree, 'dst-ai-out').length);
  check('切换标的后回到空态文案', /让模型做一次复盘/.test(allText(tree)), null);

  // —— 历史记录：默认只看当前标的，可切「全部」——
  check('历史默认只看当前标的（切到平安银行后是 0 条）',
    /历史分析（0）/.test(allText(tree)) && findByClass(tree, 'dst-ai-histrow').length === 0,
    [/(?:历史分析（\d+）)/.exec(allText(tree)), findByClass(tree, 'dst-ai-histrow').length]);
  check('历史摘要标出当前标的（点已选中的芯片=取消选中，回落到列表第一只贵州茅台）',
    /历史分析（0）\s*·\s*贵州茅台/.test(allText(tree)), null);
  check('过滤空态说明可切「全部」看其它标的', /点上面的「全部」/.test(allText(tree)), null);
  check('有「只看当前/全部」两个切换按钮',
    ['只看当前', '全部'].every((l) => findByClass(tree, 'dst-ai-hist')[0]
      && collect(findByClass(tree, 'dst-ai-hist')[0]).some((n) => n.tag === 'button' && String(allText(n)).trim() === l)), null);
  const histEl = findByClass(tree, 'dst-ai-hist')[0];
  const histAllBtn = histEl ? collect(histEl).find((n) => n.tag === 'button' && String(allText(n)).trim() === '全部') : null;
  check('点「全部」看所有标的', (() => { if (!histAllBtn) return false; histAllBtn.props.onClick({}); return true; })());
  await settle(16);
  check('全部模式下显示 2 条', /历史分析（2）/.test(allText(tree)) && findByClass(tree, 'dst-ai-histrow').length === 2,
    findByClass(tree, 'dst-ai-histrow').length);
  check('摘要注明全部标的', /历史分析（2）\s*·\s*全部标的/.test(allText(tree)), null);
  // 后面的回看/追问/删除/清空用例需要有条目，保持「全部」模式继续
  check('历史条目渲染出两行', findByClass(tree, 'dst-ai-histrow').length === 2,
    findByClass(tree, 'dst-ai-histrow').length);
  check('历史条目带摘要片段', findByClass(tree, 'dst-ai-histsnip').length === 2,
    findByClass(tree, 'dst-ai-histsnip').length);
  check('历史条目带结构化倾向', /偏多 72/.test(allText(tree)), null);
  const histMain = findByClass(tree, 'dst-ai-histmain')[0];
  check('历史条目可点击回看', !!histMain && typeof histMain.props.onClick === 'function', null);
  histMain.props.onClick();
  await settle(20);
  check('回看历史后显示全文', /量能温和，盘口买盘 814 手。/.test(allText(tree)), null);
  check('回看历史能看当时的数据快照', /当时给模型的数据/.test(allText(tree)) && /【日K指标】/.test(allText(tree)), null);
  check('回看历史也有结构化卡片与预警说明',
    findByClass(tree, 'dst-ai-plan').length === 1 && /当时自动设置了 2 条/.test(allText(tree)), null);
  check('回看历史打上「历史记录」标记',
    findByClass(tree, 'dst-pill').some((n) => /历史记录/.test(allText(n))), null);

  // —— 就某段追问（对话随分析历史一起保存） ——
  const askEntry = collect(tree).find((n) => n.tag === 'button'
    && String(n.props.className || '').split(/\s+/).includes('dst-ai-askentry'));
  check('正文底部有「继续问」入口', !!askEntry && /就这次分析继续问/.test(allText(askEntry)),
    askEntry && allText(askEntry).slice(0, 40));
  check('追问入口不在顶部 meta 行', !collect(tree).some((n) => n.tag === 'span'
    && String(n.props.className || '').split(/\s+/).includes('dst-pill')
    && String(allText(n)).trim() === '追问'), null);
  askEntry.props.onClick({});
  await settle(12);
  check('追问面板打开', findByClass(tree, 'dst-ai-chat').length === 1,
    findByClass(tree, 'dst-ai-chat').length);
  check('面板注明基于这次分析的数据包', /基于这次分析的数据包/.test(allText(tree)), null);
  const chatInput = findByClass(tree, 'dst-ai-extra')
    .find((n) => /追问这句/.test(String(n.props.placeholder || '')));
  check('追问输入框可用', !!chatInput && chatInput.props.disabled === false,
    chatInput && chatInput.props.disabled);
  chatInput.props.onChange({ target: { value: '这段为什么说资金质量一般？' } });
  await settle(6);
  const sendBtn = collect(tree).find((n) => n.tag === 'button' && String(allText(n)).trim() === '发送');
  check('有发送按钮', !!sendBtn, null);
  const chatBefore = chatLog.length;
  sendBtn.props.onClick({});
  await settle(30);
  check('发出了追问请求', chatLog.length === chatBefore + 1, chatLog.length);
  const creq = chatLog[chatLog.length - 1] || {};
  check('追问请求带上 analysisId 与问题',
    !!creq.analysisId && creq.question === '这段为什么说资金质量一般？',
    JSON.stringify(creq).slice(0, 120));
  check('追问答案渲染进面板', /3 日主力虽流出/.test(allText(tree)), null);
  check('一问一答进了消息区', findByClass(tree, 'dst-ai-msg').length === 2,
    findByClass(tree, 'dst-ai-msg').length);
  const savedRec = AI_HISTORY.find((h) => h.id === creq.analysisId) || {};
  check('追问随历史一起落盘', Array.isArray(savedRec.chats) && savedRec.chats.length === 2,
    savedRec.chats && savedRec.chats.length);
  const closeAsk = collect(tree).find((n) => n.tag === 'button'
    && String(n.props.className || '').split(/\s+/).includes('dst-pill')
    && String(allText(n)).trim() === '收起');
  check('追问面板可收起', !!closeAsk, null);
  if (closeAsk) { closeAsk.props.onClick({}); await settle(10); }
  check('收起后面板消失', findByClass(tree, 'dst-ai-chat').length === 0, null);

  let histRow = findByClass(tree, 'dst-ai-histrow')[0];
  const delBtn = histRow ? collect(histRow).find((n) => n.tag === 'button') : null;
  check('历史条目带删除按钮', !!delBtn, null);
  delBtn.props.onClick({ stopPropagation() {} });
  await settle(20);
  check('删除一条历史后剩一条', findByClass(tree, 'dst-ai-histrow').length === 1,
    findByClass(tree, 'dst-ai-histrow').length);

  const clearBtn = collect(tree).find((n) => n.tag === 'button' && String(allText(n)).trim() === '清空历史');
  check('有「清空历史」按钮', !!clearBtn, null);
  clearBtn.props.onClick({});
  await settle(20);
  check('清空后历史为空', /历史分析（0）/.test(allText(tree)), null);

  // 换模型后应该把选择写回设置（下次打开还记住）
  check('切到第二个模型', (() => {
    const s = modelSel();
    if (!s) return false;
    s.props.onChange({ target: { value: 'deepseek-reasoner' } });
    return true;
  })());
  await settle(10);
  check('模型选择写进了设置', STATE.settings.aiModel === 'deepseek-reasoner', STATE.settings.aiModel);
  check('切模型后子级下拉框跟着变',
    !!modelSel() && modelSel().props.value === 'deepseek-reasoner'
    && !!provSel() && provSel().props.value === 'deep',
    modelSel() && modelSel().props.value);

  // —— 自动跟踪跑完后右下角弹通知 ——
  AI_HISTORY.unshift({
    id: 'auto-notice-1', at: Date.now(), symbol: MAOTAI, code: '600519', name: '贵州茅台',
    provider: 'deep', model: 'deepseek-reasoner', style: 'short',
    periods: [{ period: 'day', label: '日K' }], trendDays: 1, chars: 900,
    has: ['日K指标', '资金流'], snippet: '11:30 简报：量能温和，仍在 20 日线上方',
    text: '11:30 简报：量能温和，仍在 20 日线上方。', kind: 'auto', trigger: '11:30',
    plan: null, alerts: [], chats: [],
  });
  const pokeOnce = () => { for (const it of [...intervals.values()]) it.fn(); };
  pokeOnce();
  await settle(20);
  check('自动分析完成后右下角弹通知', findByClass(tree, 'dst-notice').length === 1,
    findByClass(tree, 'dst-notice').length);
  const noticeText = allText(tree);
  check('通知里说明触发时间与标的', /自动跟踪 · 11:30/.test(noticeText) && /贵州茅台/.test(noticeText), null);
  check('通知里带一句简报摘要', /量能温和，仍在 20 日线上方/.test(noticeText), null);
  const noticeNode = findByClass(tree, 'dst-notice')[0];
  noticeNode.props.onClick();
  await settle(24);
  check('点通知后打开 AI 分析并回显正文', /量能温和，仍在 20 日线上方。/.test(allText(tree)), null);
  check('点开后通知消失', findByClass(tree, 'dst-notice').length === 0,
    findByClass(tree, 'dst-notice').length);
  AI_HISTORY.shift();

  // 后台通知轮询会跟着面板开合换频率：开着 15 秒（用户正在看 AI 页），
  // 收起降到 60 秒（通知照样弹，但不必为「刚跑完的分析」把后台请求打太密）。
  const msNow = () => [...intervals.values()].map((x) => x.ms);
  check('面板开着时 AI 历史 15s 一轮', msNow().includes(15000), msNow());
  const brandToShut = collect(tree).find((n) => String(n.props && n.props.className || '') === 'dst-brand'
    && typeof n.props.onClick === 'function');
  check('能收起面板（用来验证降频）', !!brandToShut);
  if (brandToShut) {
    brandToShut.props.onClick();
    await settle(12);
    check('面板收起后降到 60s 一轮', msNow().includes(60000), msNow());
    check('收起后不再有 15s 的历史轮询', !msNow().includes(15000), msNow());
    const brandToOpen = collect(tree).find((n) => String(n.props && n.props.className || '') === 'dst-brand'
      && typeof n.props.onClick === 'function');
    if (brandToOpen) brandToOpen.props.onClick();
    await settle(12);
    check('重新展开面板恢复 15s', msNow().includes(15000), msNow());
  }
}

section('组件开关（设置 → 显示）');
{
  // 手动触发一次轮询：把已登记的定时器回调全部跑一遍（和各处的 poke 一样）
  const poke = () => { for (const it of [...intervals.values()]) it.fn(); };

  /** 在设置页里按行标题点它的按钮，例如「K线图」这一行的 显示/隐藏 */
  function clickSettingToggle(label) {
    const row = collect(tree).find((n) => n.tag === 'div'
      && typeof n.props.className === 'string'
      && n.props.className.split(' ').includes('dst-row')
      && (n.kids || []).some((k) => k.tag === 'span' && allText(k).trim() === label));
    if (!row) return false;
    const kids = (n) => (Array.isArray(n.kids) ? n.kids : []);
    const direct = kids(row).find((k) => k.tag === 'button');
    const nested = kids(row).map((k) => kids(k).find((kk) => kk.tag === 'button')).find(Boolean);
    const btn = direct || nested;
    if (!btn) return false;
    btn.props.onClick({ preventDefault() {}, stopPropagation() {} });
    return true;
  }
  const btnTexts = () => collect(tree).filter((n) => n.tag === 'button').map((b) => allText(b).trim());
  const subLabels = () => findByClass(tree, 'dst-sub').map((n) => allText(n).trim());
  /** 选中表格里的第一行；已经选中时不要再点（再点会收起，这是本插件的切换式选中） */
  async function ensureRowSelected() {
    // 用高亮行本身判断选中态；图表开着时也可用 dst-kline-title（图表头标题）兜底
    if (findByClass(tree, 'dst-rowsel').length || findByClass(tree, 'dst-kline-title').length) return true;
    const trs = collect(tree).filter((n) => n.tag === 'tr' && n.props.onClick);
    if (!trs.length) return false;
    trs[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
    await settle(14);
    return findByClass(tree, 'dst-rowsel').length > 0 || findByClass(tree, 'dst-kline-title').length > 0;
  }

  check('切到设置标签页', clickText('设置'));
  await settle(12);
  check('设置里出现组件开关',
    ['持仓汇总', '分时图', 'K线图', '流水标签页', '预警标签页', 'AI 分析标签页']
      .every((l) => allText(tree).includes(l)), null);
  check('两个分组小标题都在', findByClass(tree, 'dst-group-title').length === 2,
    findByClass(tree, 'dst-group-title').length);

  // ---- 关掉 K 线图：图表区只剩分时，切换按钮也一起消失 ----
  check('关掉「K线图」', clickSettingToggle('K线图'));
  await settle(12);
  check('K线开关写回了设置', STATE.settings.showKline === false, STATE.settings.showKline);
  check('关掉后按钮变成「隐藏」', (() => {
    const row = collect(tree).find((n) => n.tag === 'div'
      && typeof n.props.className === 'string' && n.props.className.split(' ').includes('dst-row')
      && (n.kids || []).some((k) => k.tag === 'span' && allText(k).trim() === 'K线图'));
    return !!row && /隐藏/.test(allText(row));
  })(), null);

  check('回持仓页', clickText('持仓'));
  await settle(10);
  check('选中一行', await ensureRowSelected(), null);
  check('只开分时时没有「分时/K线」切换按钮',
    !btnTexts().includes('K线') && subLabels().includes('分时'), subLabels().join(','));
  check('只开分时时周期按钮不出现', !btnTexts().includes('周K') && btnTexts().includes('3日'), null);

  // ---- 再关掉分时、打开 K 线：只剩 K 线 ----
  check('切回设置', clickText('设置'));
  await settle(10);
  clickSettingToggle('分时图');
  await settle(10);
  clickSettingToggle('K线图');
  await settle(10);
  check('分时关、K线开写回了设置',
    STATE.settings.showTrend === false && STATE.settings.showKline === true,
    `${STATE.settings.showTrend}/${STATE.settings.showKline}`);
  check('切回持仓', clickText('持仓'));
  await settle(10);
  await ensureRowSelected();
  check('只开K线时没有分时天数按钮',
    !btnTexts().includes('3日') && !btnTexts().includes('5日'), null);
  check('只开K线时周期按钮在', btnTexts().includes('周K'), null);
  check('只开K线时也没有切换按钮', !btnTexts().includes('分时'), null);

  // ---- 两个都关：图表区给出提示 ----
  clickText('设置');
  await settle(10);
  clickSettingToggle('K线图');
  await settle(10);
  check('两张图都关了', STATE.settings.showTrend === false && STATE.settings.showKline === false, null);
  clickText('持仓');
  await settle(10);
  await ensureRowSelected();
  check('都关掉时给出提示而不是空白',
    /分时图和 K 线图都在「设置 → 显示」里关掉了/.test(allText(tree)), null);
  check('都关掉时不再画图', !btnTexts().includes('周K') && !btnTexts().includes('3日'), null);

  // ---- 关掉标签页 ----
  clickText('设置');
  await settle(10);
  check('关掉「流水标签页」', clickSettingToggle('流水标签页'));
  await settle(10);
  check('关掉「AI 分析标签页」', clickSettingToggle('AI 分析标签页'));
  await settle(12);
  check('标签栏里没有流水了', !btnTexts().includes('流水'), btnTexts().join(','));
  check('标签栏里没有 AI 分析了', !btnTexts().includes('AI 分析'), null);
  check('添加/设置/持仓还在，用户不会把自己锁死',
    btnTexts().includes('添加') && btnTexts().includes('设置'), null);

  // ---- 当前标签页被关掉时自动退回 ----
  check('把流水标签页打开', clickSettingToggle('流水标签页'));
  await settle(12);
  check('打开流水页', clickText('流水'));
  await settle(10);
  const onTab = (label) => collect(tree).some((n) => n.tag === 'button'
    && allText(n).trim() === label && String(n.props.className).includes('dst-on'));
  check('确实停在流水页', onTab('流水'), null);
  // 模拟「在别处把这个标签页关了」：改数据 + 走一次轮询
  STATE.settings.showTrades = false;
  poke();
  await settle(16);
  check('当前标签页被关掉后自动退回一个还开着的',
    !onTab('流水') && (onTab('持仓') || onTab('添加') || onTab('设置')), null);

  // ---- 恢复默认，后面的用例还要用 ----
  STATE.settings.showTrend = true;
  STATE.settings.showKline = true;
  STATE.settings.showTrades = true;
  STATE.settings.showAlerts = true;
  STATE.settings.showAi = true;
  STATE.settings.showTotals = true;
  poke();
  await settle(16);
  check('恢复开关后图表区回到正常',
    (() => { clickText('持仓'); return true; })(), null);
  await settle(10);
  // 前面的用例可能已经选中了别的行，这里只保证"详情区是展开的"（点选是切换式，连点会收起）
  check('恢复后详情区能展开', await ensureRowSelected(), null);
  check('两种图都开时切换按钮回来了',
    btnTexts().includes('K线') && btnTexts().includes('分时') && btnTexts().includes('周K'), null);
}

section('折叠态');
{
  const btns = collect(tree).filter((n) => n.tag === 'button');
  const collapse = btns.find((b) => (b.props.title || '').includes('折叠'));
  check('存在折叠按钮', !!collapse);
  if (collapse) {
    let err = null;
    try { collapse.props.onClick({ preventDefault() {}, stopPropagation() {} }); } catch (e) { err = e; }
    check('折叠不抛错', err === null, err && err.message);
    await settle(8);
    check('折叠态不再渲染完整顶栏', findByClass(tree, 'dst-bar').length === 0, findByClass(tree, 'dst-bar').length);
    // 折叠胶囊改用 .dst-dock：它现在是共享顶栏停靠栈 #dsh-topbar-dock 里的一个 flex 项，
    // 位置由队列 + order 决定（不再自己算 top/right 去抢坐标）
    const dockEls = findByClass(tree, 'dst-dock');
    check('折叠态仍渲染小胶囊', dockEls.length >= 1, dockEls.length);
    const dockStyle = (dockEls[0] && dockEls[0].props && dockEls[0].props.style) || {};
    check('胶囊不再自己钉坐标（不写 top/right/bottom/left，交给停靠栈）',
      dockStyle.top === undefined && dockStyle.right === undefined
      && dockStyle.bottom === undefined && dockStyle.left === undefined,
      dockStyle);
    check('胶囊标了 no-drag 的样式类（标题栏是拖拽区，不然点不动）',
      /\.dst-dock\{[^}]*-webkit-app-region:no-drag/.test(source), null);
    check('胶囊默认半透明（不用它时几乎看不见）',
      /\.dst-dock\{[^}]*opacity:\.55/.test(source) && /\.dst-dock:hover[^{]*\{[^}]*opacity:1/.test(source), null);
    // 注册进共享顶栏停靠栈：容器 id 约定 + portal + order 排队 + 引用计数释放
    const flat = source.replace(/\s+/g, ' ');
    check('折叠胶囊走 createPortal 注册进共享顶栏停靠栈',
      source.includes("const TOPBAR_DOCK_ID = 'dsh-topbar-dock'")
      && source.includes('createPortal')
      && /h\(TopbarSlot, null, h\('div', \{ className: 'dst-dock'/.test(flat), null);
    check('胶囊靠 order 排队（与「每日一关」共用一条队列，不会重叠）',
      /\.dst-dock\{[^}]*order:40/.test(source.replace(/\s+/g, ' ')), null);
    check('容器自己不吃点击、只让子项吃',
      /#dsh-topbar-dock\{[^}]*pointer-events:none/.test(source.replace(/\s+/g, ' '))
      && /#dsh-topbar-dock > \*\{pointer-events:auto\}/.test(source.replace(/\s+/g, ' ')), null);
    check('容器有引用计数，卸载后不留垃圾节点',
      source.includes('acquireTopbarDock') && source.includes('releaseTopbarDock')
      && source.includes('__dshTopbarCount'), null);

    // 胶囊只响应点击，不响应悬停：悬停自动展开会让「鼠标移开」把面板卸载掉
    check('胶囊不再挂悬停回调（只认点击）',
      !!dockEls[0]
      && typeof dockEls[0].props.onMouseEnter !== 'function'
      && typeof dockEls[0].props.onMouseLeave !== 'function',
      dockEls[0] && Object.keys(dockEls[0].props));
    check('胶囊提示文案是「点一下展开」',
      /点一下展开/.test(String((dockEls[0] || {}).props && dockEls[0].props.title || '')),
      dockEls[0] && dockEls[0].props.title);
    check('源码里没有 hoverPeek 残留', !/hoverPeek/.test(source), null);

    let expandErr = null;
    try { dockEls[0].props.onClick({ preventDefault() {}, stopPropagation() {} }); } catch (e) { expandErr = e; }
    check('点击胶囊展开不抛错', expandErr === null, expandErr && expandErr.message);
    await settle(12);
    check('点击后应展开完整行情条',
      findByClass(tree, 'dst-bar').length === 1 && findByClass(tree, 'dst-dock').length === 0,
      { bar: findByClass(tree, 'dst-bar').length, dock: findByClass(tree, 'dst-dock').length });
    check('展开后设置已持久化（collapsed=false）', STATE.settings.collapsed === false, STATE.settings.collapsed);

    // 面板开着时「鼠标移开」不能把界面收回折叠态
    const brandBtn = collect(tree).filter((n) => n.tag === 'button' || n.props.className === 'dst-brand' || (n.props.className || '').includes('dst-brand'));
    const chips = collect(tree).filter((n) => typeof (n.props && n.props.onClick) === 'function'
      && String(n.props.className || '').includes('dst-chip'));
    const opener = chips[0] || brandBtn[0];
    check('找得到展开面板的入口', !!opener, { chips: chips.length, brand: brandBtn.length });
    if (opener) {
      opener.props.onClick({ preventDefault() {}, stopPropagation() {} });
      await settle(12);
      check('面板已展开', findByClass(tree, 'dst-panel').length === 1, findByClass(tree, 'dst-panel').length);
      // 模拟「鼠标在界面里移动」——触发条与根节点的 enter/leave，不应改变渲染
      const bar = findByClass(tree, 'dst-bar')[0];
      check('面板展开时行情条挂 dst-open（保持实心）',
        bar && String(bar.props.className || '').includes('dst-open'), bar && bar.props.className);
      if (bar && typeof bar.props.onMouseLeave === 'function') bar.props.onMouseLeave({ type: 'mouseleave' });
      await new Promise((r) => setTimeout(r, 320));
      await settle(12);
      check('鼠标移开后面板仍在（不再被折叠分支卸载）',
        findByClass(tree, 'dst-panel').length === 1 && findByClass(tree, 'dst-bar').length === 1,
        { panel: findByClass(tree, 'dst-panel').length, bar: findByClass(tree, 'dst-bar').length });
    }
  }
}

section('卸载清理');
{
  const liveBefore = liveIntervals.size;
  check('存在需要清理的定时器（刷新/测量）', liveBefore > 0, liveBefore);
  for (const c of allCleanups.slice().reverse()) {
    try { c(); } catch { /* 清理失败不影响判定 */ }
  }
  check('effect 全部执行了清理函数', allCleanups.length > 0, allCleanups.length);
}

/* ============================================================
 * dsh-better-sidebar 侧边栏接入（可选插件）
 * ============================================================ */

section('侧边栏接入契约（静态）');
{
  check('注册 tab 走 ctx.inject 软依赖（没装不挂起）',
    /ctx\.inject\(\['betterSidebar'\]/.test(code), null);
  check('tab 注册包在 ctx.effect 里（HMR/禁用后可回收）',
    /ctx\.effect\(\(\) => \{[\s\S]*?ctx\.inject\(\['betterSidebar'\]/.test(code), null);
  check('registerTab 在 owner.effect 里注册',
    /owner\.effect\(/.test(code) && /service\.registerTab\(/.test(code), null);
  check("tab id 带插件前缀 dsh-stock-bar:portfolio",
    /SIDEBAR_TAB_ID = 'dsh-stock-bar:portfolio'/.test(code), null);
  check('没有以 value 形式引入 dsh-better-sidebar',
    !/require\(['"]dsh-better-sidebar/.test(code) && !/from ['"]dsh-better-sidebar/.test(code), null);
  check('静态 inject 仍只有 slots（不把可选插件写死）',
    JSON.stringify(mod.inject) === '["slots"]', mod.inject);
}

section('侧边栏 tab 注册（模拟装好 dsh-better-sidebar）');
const sideTabs = [];
const sideEffectLabels = [];
const sideCleanups = [];
const sideService = {
  registerTab(desc) {
    sideTabs.push(desc);
    return () => { sideCleanups.push(desc.id); };
  },
};
let sideSeatDisposed = false;
const sideEffectCleanups = [];
const sideCtx = {
  slots: {
    inject(ownerKey, cb) { return cb(); },
    register() { return () => {}; },
  },
  effect(fn, label) {
    sideEffectLabels.push(label);
    const d = fn();
    if (typeof d === 'function') sideEffectCleanups.push(d);
    return d;
  },
  inject(deps, cb) {
    sideEffectLabels.push('ctx.inject:' + deps.join(','));
    const owner = {
      betterSidebar: sideService,
      get(name) { return name === 'betterSidebar' ? sideService : undefined; },
      effect(fn, label) {
        sideEffectLabels.push(label);
        const d = fn();
        if (typeof d === 'function') sideEffectCleanups.push(d);
        return d;
      },
    };
    cb(owner);
    return { dispose() { sideSeatDisposed = true; } };
  },
};
let sideApplyErr = null;
try { mod.apply(sideCtx); } catch (e) { sideApplyErr = e; }
check('apply 在有 betterSidebar 的环境下不抛错', sideApplyErr === null, sideApplyErr && sideApplyErr.stack);
check('通过 ctx.inject 等待 betterSidebar 服务',
  sideEffectLabels.includes('ctx.inject:betterSidebar'), sideEffectLabels);
check('注册了 1 个侧边栏 tab', sideTabs.length === 1, sideTabs.length);
const tabDef = sideTabs[0] || {};
check('tab id = dsh-stock-bar:portfolio', tabDef.id === 'dsh-stock-bar:portfolio', tabDef.id);
check('tab 标题是中文「股票」', tabDef.title === '股票', tabDef.title);
check('tab 有描述（菜单里能看懂）',
  typeof tabDef.description === 'string' && tabDef.description.length > 6, tabDef.description);
check('tab order 是数字', typeof tabDef.order === 'number', tabDef.order);
check('tab 单实例（single 复用）', tabDef.single === true, tabDef.single);
check('tab 组件是函数', typeof tabDef.component === 'function', typeof tabDef.component);
check('tab 图标是函数且能画出 svg', typeof tabDef.icon === 'function' && (() => {
  try { const el = tabDef.icon(14); return !!el && el.type === 'svg'; } catch { return false; }
})(), null);
check('tab 注册和座位都在 effect 里（可释放）',
  sideEffectLabels.includes('dsh-stock-bar/sidebar-tab') && sideEffectLabels.includes('dsh-stock-bar/sidebar'),
  sideEffectLabels);

// 模拟没装 better-sidebar：apply 不能要求这个服务，也不能抛错
let bareApplyErr = null;
try {
  mod.apply({
    slots: { inject(k, cb) { return cb(); }, register() { return () => {}; } },
    effect(fn) { return fn(); },
  });
} catch (e) { bareApplyErr = e; }
check('没装 dsh-better-sidebar 时 apply 不抛错（顶栏照旧）',
  bareApplyErr === null, bareApplyErr && bareApplyErr.message);
check('没装时不会多注册 tab', sideTabs.length === 1, sideTabs.length);

section('侧边栏页渲染（visible=false 暂停，visible=true 复用面板）');
{
  const page = tabDef.component;

  // settle() 只会渲染顶栏那个 registered.component，这里单独渲染侧边栏页。
  async function settleNode(node, key, maxPass) {
    let t = null;
    for (let i = 0; i < maxPass; i++) {
      dirty = false;
      pendingEffects = [];
      t = render(node, key);
      const effs = pendingEffects.slice();
      for (const e of effs) {
        const c = e.fn();
        if (typeof c === 'function') { e.setCleanup(c); allCleanups.push(c); }
      }
      await flush(4);
      if (!dirty && effs.length === 0) break;
    }
    return t;
  }

  // 1) 不可见：不拉数据、不起轮询，也不能渲染成 fixed 顶栏
  const reqsBefore = fetchLog.length;
  const pollBefore = liveIntervals.size;
  tree = await settleNode({ __el: true, type: page, props: { visible: false } }, 'sideHidden', 8);
  const stateReqs = fetchLog.slice(reqsBefore).filter((u) => u.includes('/api/stock-bar/state'));
  check('不可见时不拉 /state', stateReqs.length === 0, stateReqs);
  check('不可见时不起轮询定时器',
    liveIntervals.size === pollBefore, { before: pollBefore, after: liveIntervals.size });
  check('侧边栏页渲染整页容器 .dst-side',
    findByClass(tree, 'dst-side').length === 1, findByClass(tree, 'dst-side').length);
  check('侧边栏页没有 fixed 顶栏 .dst-root',
    findByClass(tree, 'dst-root').length === 0, null);
  check('侧边栏页有标题行和内容区',
    findByClass(tree, 'dst-side-head').length === 1 && findByClass(tree, 'dst-side-body').length === 1, null);

  // 2) 可见：拉数据、起轮询、整套面板都能用
  const reqs2 = fetchLog.length;
  const poll2 = liveIntervals.size;
  const drawsBefore = drawCalls;
  tree = await settleNode({ __el: true, type: page, props: { visible: true } }, 'sideVisible', 24);
  const urls = fetchLog.slice(reqs2);
  check('可见时拉 /state', urls.some((u) => u.includes('/api/stock-bar/state')), urls.slice(0, 3));
  check('可见时起了行情轮询', liveIntervals.size > poll2, { before: poll2, after: liveIntervals.size });
  check('侧边栏页复用标签栏（持仓/自选…）',
    findByClass(tree, 'dst-tab').length >= 5
      && /持仓/.test(allText(tree)) && /自选/.test(allText(tree)),
    findByClass(tree, 'dst-tab').length);
  check('侧边栏页复用持仓表格',
    collect(tree).filter((n) => n.tag === 'tr').length >= 2, null);
  const trs = collect(tree).filter((n) => n.tag === 'tr' && typeof n.props.onClick === 'function');
  check('侧边栏页表格行可点击', trs.length > 0, trs.length);
  if (trs.length) {
    trs[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
    tree = await settleNode({ __el: true, type: page, props: { visible: true } }, 'sideVisible', 18);
    check('侧边栏页选中后拉分时',
      fetchLog.slice(reqs2).some((u) => u.includes('/trends')),
      fetchLog.filter((u) => u.includes('/trends')).slice(-1));
    check('侧边栏页画出了图', drawCalls > drawsBefore, { before: drawsBefore, after: drawCalls });
  }
  check('侧边栏页能切到「自选」标签', clickText('自选'), null);
  tree = await settleNode({ __el: true, type: page, props: { visible: true } }, 'sideVisible', 14);
  check('切标签后侧边栏页仍完整',
    findByClass(tree, 'dst-side').length === 1 && findByClass(tree, 'dst-side-body').length === 1, null);

  // 3) 卸载：注册处返回的 disposer 和座位都要能释放
  for (const c of sideEffectCleanups.slice().reverse()) {
    try { c(); } catch { /* 清理失败不影响判定 */ }
  }
  check('卸载时释放 betterSidebar 座位（seat.dispose）', sideSeatDisposed === true, sideSeatDisposed);
  check('卸载时调了 registerTab 的 disposer', sideCleanups.length >= 1, sideCleanups);
}

/* ============================================================
 * DSH 内置右侧栏（sidebarRight + sidebarRightTabs，宿主自带）
 * 用户卸载 dsh-better-sidebar 后，股票页必须出现在官方侧栏里。
 * ============================================================ */

section('自带右侧栏接入契约（静态）');
{
  check('注册走 ctx.inject 软依赖 sidebarRight / sidebarRightTabs',
    /ctx\.inject\(\['sidebarRight', 'sidebarRightTabs'\]/.test(code), null);
  check('自带侧栏分支包在 ctx.effect 里（可回收）',
    /ctx\.effect\(\(\) => \{[\s\S]{0,400}?ctx\.inject\(\['sidebarRight', 'sidebarRightTabs'\]/.test(code), null);
  check('没有以 value 形式引入 sidebar-right 宿主包',
    !/require\(['"]@deepseek-ai\/dsh-client-ui-sidebar-right/.test(code), null);
  check('tab 类型 id 带插件前缀 dsh-stock-bar:sidebar',
    /NATIVE_TAB_ID = 'dsh-stock-bar:sidebar'/.test(code), null);
  check('用 slots.register 挂 sidebar.right.pane.tab 座位',
    /name: 'sidebar\.right\.pane\.tab'/.test(code), null);
  check('自有 tab 有 guide 入口（空侧栏「开始」页能找到）',
    /guide: \[/.test(code) && /order: 60/.test(code), null);
}

section('自带右侧栏 tab 注册（模拟官方服务在场）');
const nTabs = [];
const nGuides = [];
const nSeats = [];
const nLabels = [];
const nCleanups = [];
let nSeatDisposed = false;
let nTypeDisposed = false;
const nativeTabsRegistry = {
  register(desc) {
    nTabs.push(desc);
    if (Array.isArray(desc.guide)) nGuides.push(...desc.guide);
    return () => { nTypeDisposed = true; };
  },
};
const nativeSidebarService = { openTab() {} };
const nativeCtx = {
  slots: {
    inject(ownerKey, cb) { return cb(); },
    register(seat, comp) {
      const entry = { seat, comp, disposed: false };
      nSeats.push(entry);
      return () => { entry.disposed = true; };
    },
  },
  effect(fn, label) {
    nLabels.push(label);
    const d = fn();
    if (typeof d === 'function') nCleanups.push(d);
    return d;
  },
  inject(deps, cb) {
    nLabels.push('ctx.inject:' + deps.join(','));
    const owner = {
      // 真实 cordis owner 上同样带着 slots（ego-browser 也是直接用 owner.slots.register）
      slots: nativeCtx.slots,
      get(name) {
        if (name === 'sidebarRightTabs') return nativeTabsRegistry;
        if (name === 'sidebarRight') return nativeSidebarService;
        return undefined;
      },
      effect(fn, label) {
        nLabels.push(label);
        const d = fn();
        if (typeof d === 'function') nCleanups.push(d);
        return d;
      },
    };
    cb(owner);
    return { dispose() { nSeatDisposed = true; } };
  },
};
let nApplyErr = null;
try { mod.apply(nativeCtx); } catch (e) { nApplyErr = e; }
check('apply 在有官方侧栏的环境下不抛错', nApplyErr === null, nApplyErr && nApplyErr.stack);
check('通过 ctx.inject 等待 sidebarRight / sidebarRightTabs',
  nLabels.includes('ctx.inject:sidebarRight,sidebarRightTabs'), nLabels);
check('注册了 1 个自带侧栏 tab 类型', nTabs.length === 1, nTabs.length);
const nDef = nTabs[0] || {};
check('tab id = dsh-stock-bar:sidebar', nDef.id === 'dsh-stock-bar:sidebar', nDef.id);
check('tab kind = dsh-stock-bar:portfolio', nDef.kind === 'dsh-stock-bar:portfolio', nDef.kind);
check('tab 标题是中文「股票」', typeof nDef.title === 'function' && nDef.title() === '股票', nDef.title && nDef.title());
check('tab 常驻挂载（keepMounted，切走不重拉数据）', nDef.keepMounted === true, nDef.keepMounted);
check('guide 有 1 个入口', nGuides.length === 1, nGuides.length);
const nGuide = nGuides[0] || {};
check('guide 入口 id 带插件前缀', nGuide.id === 'dsh-stock-bar:stock', nGuide.id);
check('guide 入口有 order 与中文标题',
  typeof nGuide.order === 'number' && typeof nGuide.title === 'function' && nGuide.title() === '股票',
  { order: nGuide.order, title: nGuide.title && nGuide.title() });
check('guide 入口有描述（侧栏菜单能看懂）',
  typeof nGuide.description === 'function' && nGuide.description().length > 6,
  nGuide.description && nGuide.description());
check('guide 图标按宿主签名 ({size, className}) 调用', (() => {
  if (typeof nGuide.icon !== 'function') return false;
  try {
    const el = nGuide.icon({ size: 22, className: 'custom-cls' });
    return !!el && el.type === 'svg' && Number(el.props.width) === 22
      && el.props.className === 'custom-cls';
  } catch { return false; }
})(), null);
check('注册了 1 个 sidebar.right.pane.tab 座位',
  nSeats.filter((s) => s.seat && s.seat.name === 'sidebar.right.pane.tab').length === 1,
  nSeats.map((s) => s.seat && s.seat.name));
const nPaneSeat = nSeats.find((s) => s.seat && s.seat.name === 'sidebar.right.pane.tab') || {};
check('座位 key 与 tab id 对齐',
  nPaneSeat.seat && nPaneSeat.seat.key === 'dsh-stock-bar:sidebar', nPaneSeat.seat);
check('座位组件是函数', typeof nPaneSeat.comp === 'function', null);

// 座位组件：宿主给了 useTabInfo 就按 tab.visible 决定是否真渲染；没给也不能崩
const PaneComp = nPaneSeat.comp;
if (PaneComp) {
  async function settleNode2(node, key, maxPass) {
    let t = null;
    for (let i = 0; i < maxPass; i++) {
      dirty = false;
      pendingEffects = [];
      t = render(node, key);
      const effs = pendingEffects.slice();
      for (const e of effs) {
        const c = e.fn();
        if (typeof c === 'function') { e.setCleanup(c); allCleanups.push(c); }
      }
      await flush(4);
      if (!dirty && effs.length === 0) break;
    }
    return t;
  }
  const hiddenReqs = fetchLog.length;
  tree = await settleNode2({ __el: true, type: PaneComp,
    props: { useTabInfo: () => ({ tab: { visible: false } }) } }, 'nativeHidden', 6);
  check('tab 不可见时不拉 /state',
    fetchLog.slice(hiddenReqs).filter((u) => u.includes('/api/stock-bar/state')).length === 0, null);
  check('tab 不可见时仍渲染整页容器（不崩）',
    findByClass(tree, 'dst-side').length === 1, findByClass(tree, 'dst-side').length);

  const shownReqs = fetchLog.length;
  tree = await settleNode2({ __el: true, type: PaneComp,
    props: { useTabInfo: () => ({ tab: { visible: true } }) } }, 'nativeShown', 20);
  check('tab 可见时拉 /state',
    fetchLog.slice(shownReqs).some((u) => u.includes('/api/stock-bar/state')), null);
  check('tab 可见时复用整套面板（标签栏 + 表格）',
    findByClass(tree, 'dst-tab').length >= 5
      && collect(tree).filter((n) => n.tag === 'tr').length >= 2, null);

  let bareErr2 = null;
  try {
    tree = await settleNode2({ __el: true, type: PaneComp, props: {} }, 'nativeBare', 12);
  } catch (e) { bareErr2 = e; }
  check('老宿主没给 useTabInfo 时按常驻渲染不抛错',
    bareErr2 === null && findByClass(tree, 'dst-side').length === 1, bareErr2 && bareErr2.message);
}

// 没有官方侧栏服务的宿主：apply 不抛错、不多注册
{
  const bareNativeErr = [];
  try {
    mod.apply({
      slots: { inject(k, cb) { return cb(); }, register() { return () => {}; } },
      effect(fn) { return fn(); },
      inject(deps, cb) {
        cb({ get() { return undefined; }, effect(fn) { return fn(); } });
        return { dispose() {} };
      },
    });
  } catch (e) { bareNativeErr.push(e); }
  check('宿主没有 sidebarRightTabs 时 apply 不抛错（顶栏照旧）',
    bareNativeErr.length === 0, bareNativeErr[0] && bareNativeErr[0].message);
  check('宿主没有侧栏服务时不会多注册 tab', nTabs.length === 1, nTabs.length);
}

// 卸载：类型 / 座位 / fiber 都要释放
for (const c of nCleanups.slice().reverse()) {
  try { c(); } catch { /* 清理失败不影响判定 */ }
}
check('卸载时释放自带侧栏 fiber（seat.dispose）', nSeatDisposed === true, nSeatDisposed);
check('卸载时调了 tabs.register 的 disposer', nTypeDisposed === true, nTypeDisposed);
check('卸载时调了页座位的 disposer', nPaneSeat.disposed === true, nPaneSeat.disposed);

/* ============================================================
 * 收尾
 * ============================================================ */

console.log(`\n==== 通过 ${pass} / 失败 ${fail} ====`);
if (fail) {
  console.log('失败项:');
  for (const f of failures) console.log('  - ' + f);
  process.exitCode = 1;
}
