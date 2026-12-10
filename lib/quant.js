/**
 * dsh-stock-bar / lib/quant.js —— 量化策略内核（纯函数，无 IO）
 *
 * 为什么单独成层：策略要可信，就必须能回测；而回测要可信，回测和实盘就必须是
 * **同一份代码**。所以这一层只接受数组、只返回数字：没有网络、没有 store、
 * 没有 Date.now()、没有随机数 —— 时间一律由调用方以「bar 下标」传进来。
 *
 * 四层结构（调用顺序 = 优先级从低到高，风控永远最后说话）：
 *   ① 信号层  factorsAt()        把 K 线算成一组**连续因子**，不是「金叉成立/不成立」
 *   ② 组合层  scoreUniverse()    横截面排名打分 → 只取前 K 名 → 仓位随分数缩放
 *   ③ 风控层  riskState()/checkBuy()  硬闸门：单票/总仓/现金地板/回撤熔断/单日笔数
 *   ④ 执行层  planOrders()       目标权重 → 具体股数（整手、费用、T+1、最小成交额）
 *
 * 和「规则列表」的区别：规则是「条件成立就买 30%」，彼此不知道对方存在；
 * 这里是「全体候选一起排序，只买最好的几只，分数低的自动让位」。
 */

/* ========================= 基础工具 ========================= */

export function clamp(x, lo, hi) {
  const v = Number(x);
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * 取数值：拿不到就返回 null，不要返回 0。
 * 这里必须显式挡掉 null / '' / false —— Number(null) 和 Number('') 都是 0，
 * 行情里「这一根没有量」「这只票没成本价」会因此被当成真 0，
 * 一路算下去就变成「0 元止损」「量能 0 倍」这种看着像数据的假结论。
 */
function num(v) {
  if (v == null || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round(x, d = 2) {
  const p = 10 ** d;
  return Math.round((Number(x) || 0) * p) / p;
}

/**
 * 横截面百分位排名：一组数值 → 0..1（并列取平均位，最小=0、最大=1）。
 * 非有限值返回 null，不参与排名（调用方据此跳过该标的）。
 * 只有一个样本时返回 0.5，否则「一个候选」会因为排名 0 分而永远买不进。
 */
export function percentileRanks(values) {
  const list = Array.isArray(values) ? values : [];
  const out = new Array(list.length).fill(null);
  const idx = [];
  for (let i = 0; i < list.length; i++) {
    const v = num(list[i]);
    if (v != null) idx.push([v, i]);
  }
  if (!idx.length) return out;
  idx.sort((a, b) => a[0] - b[0]);
  if (idx.length === 1) {
    out[idx[0][1]] = 0.5;
    return out;
  }
  const denom = idx.length - 1;
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    const rank = ((i + j) / 2) / denom;
    for (let k = i; k <= j; k++) out[idx[k][1]] = rank;
    i = j + 1;
  }
  return out;
}

/** n 日均线，截止 end（不含 end 本身；end 就是「已走完的 K 线根数」） */
export function smaAt(candles, n, end) {
  if (!Array.isArray(candles) || n <= 0 || end < n) return null;
  let sum = 0;
  for (let i = end - n; i < end; i++) {
    const c = num(candles[i] && candles[i].close);
    if (c == null) return null;
    sum += c;
  }
  return sum / n;
}

/** RSI（等权均值，不做 Wilder 平滑；口径固定才好和回测对齐） */
export function rsiAt(candles, n, end) {
  if (!Array.isArray(candles) || end < n + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = end - n; i < end; i++) {
    const c = num(candles[i] && candles[i].close);
    const p = num(candles[i - 1] && candles[i - 1].close);
    if (c == null || p == null) return null;
    const d = c - p;
    if (d >= 0) gain += d;
    else loss -= d;
  }
  const ag = gain / n;
  const al = loss / n;
  if (al === 0) return ag === 0 ? 50 : 100;
  return 100 - 100 / (1 + ag / al);
}

/** ATR 占价格百分比（波动率）：单位是 %，越大越颠 */
export function atrPctAt(candles, n, end) {
  if (!Array.isArray(candles) || end < n + 1) return null;
  let sum = 0;
  for (let i = end - n; i < end; i++) {
    const c = candles[i] || {};
    const p = candles[i - 1] || {};
    const h = num(c.high);
    const l = num(c.low);
    const pc = num(p.close);
    if (h == null || l == null || pc == null) return null;
    sum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  const close = num(candles[end - 1] && candles[end - 1].close);
  if (close == null || close <= 0) return null;
  return (sum / n) / close * 100;
}

/* ========================= ① 信号层 ========================= */

/**
 * 因子定义。每个因子都朝「越大越好」对齐，这样加权求和才有意义。
 * 单位写清楚：% 是百分数，0..1 是比例，倍数就是倍数。
 */
export const FACTOR_DEFS = {
  trend: {
    label: '趋势',
    unit: '%',
    hint: '(MA5 / MA20 − 1) × 100：均线离得越开，趋势越强',
  },
  maAlign: {
    label: '多头排列',
    unit: '分',
    hint: 'MA5>MA10 得 1 分、MA10>MA20 再得 1 分，0~2 折成 0~100',
  },
  mom5: {
    label: '5日涨幅',
    unit: '%',
    hint: '近 5 个交易日涨了多少',
  },
  mom20: {
    label: '20日涨幅',
    unit: '%',
    hint: '近 20 个交易日涨了多少（中期动量）',
  },
  vol: {
    label: '量比',
    unit: '倍',
    hint: '最后一根已收 K 的量 ÷ 前 5 日均量：放量说明这次是真的',
  },
  pullback: {
    label: '距20日高',
    unit: '%',
    hint: '现价距 20 日最高的距离（0 附近=贴着高点，-20=已经跌了 20%）',
  },
  rsiFit: {
    label: 'RSI 适配',
    unit: '分',
    hint: '1 − |RSI14 − 60| / 60 折成 0~100：太弱没戏、太热易接盘，60 附近最好',
  },
  lowVola: {
    label: '低波动',
    unit: '分',
    hint: '100 − ATR20%：同样涨，波动小拿得住',
  },
};

/** 默认权重（合计 100，不要求正好 100，内部会归一化） */
export const DEFAULT_WEIGHTS = {
  trend: 20, maAlign: 10, mom5: 15, mom20: 10,
  vol: 10, pullback: 10, rsiFit: 10, lowVola: 15,
};

/** 算因子最少要多少根已收 K 线（20 日均线 + 20 日区间 + 缓冲） */
export const MIN_BARS = 26;

/**
 * 把「已收 K 线」算成一组连续因子。
 * @param {Array} candles 日 K，按时间升序
 * @param {number} end     已走完的 K 线根数（不含当天那根没收盘的）
 * @returns {object|null}  数据不够返回 null（调用方跳过该标的，不要拿半个指标凑数）
 */
export function factorsAt(candles, end) {
  if (!Array.isArray(candles)) return null;
  const e = Math.min(Number(end) || 0, candles.length);
  if (e < MIN_BARS) return null;
  const close = num(candles[e - 1] && candles[e - 1].close);
  if (close == null || close <= 0) return null;

  const ma5 = smaAt(candles, 5, e);
  const ma10 = smaAt(candles, 10, e);
  const ma20 = smaAt(candles, 20, e);
  if (ma5 == null || ma10 == null || ma20 == null || ma20 <= 0) return null;

  const win = candles.slice(e - 20, e);
  const hi = Math.max(...win.map((c) => num(c.high) || 0));
  const lo = Math.min(...win.map((c) => num(c.low) || 0).filter((x) => x > 0));
  const loSafe = lo > 0 ? lo : close;

  const c5 = num(candles[e - 6] && candles[e - 6].close);
  const c20 = num(candles[e - 21] && candles[e - 21].close);

  const vols = candles.slice(Math.max(0, e - 6), e - 1).map((c) => num(c.volume) || 0);
  const avgVol = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : 0;
  const lastVol = num(candles[e - 1].volume) || 0;

  const rsi = rsiAt(candles, 14, e);
  const atr = atrPctAt(candles, 20, e);

  const align = (ma5 > ma10 ? 1 : 0) + (ma10 > ma20 ? 1 : 0);

  return {
    trend: (ma5 / ma20 - 1) * 100,
    maAlign: align / 2 * 100,
    mom5: c5 && c5 > 0 ? (close / c5 - 1) * 100 : null,
    mom20: c20 && c20 > 0 ? (close / c20 - 1) * 100 : null,
    vol: avgVol > 0 ? lastVol / avgVol : null,
    pullback: hi > 0 ? (close / hi - 1) * 100 : null,
    rsiFit: rsi == null ? null : Math.max(0, 1 - Math.abs(rsi - 60) / 60) * 100,
    lowVola: atr == null ? null : Math.max(0, 100 - atr),
    // 原始值也留着：界面上要能解释「为什么这只分高」
    raw: { rsi, atrPct: atr, ma5, ma10, ma20, hi, lo: loSafe },
    bars: e,
    close,
  };
}

/**
 * ② 组合层核心：全体候选横截面排序打分。
 *
 * @param {Array<{symbol,name,candles,price?}>} rows 候选池（一次给全，不是逐只）
 * @param {object} weights 因子权重 {trend:20,...}，缺省用 DEFAULT_WEIGHTS
 * @param {object} opts    { end }  覆盖「已收 K 线根数」；缺省用 candles.length
 * @returns {Array} 按 score 降序：{symbol,name,score,rank,factors,parts,close}
 */
export function scoreUniverse(rows, weights, opts = {}) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && r.symbol);
  const w = { ...DEFAULT_WEIGHTS, ...(weights || {}) };
  const keys = Object.keys(FACTOR_DEFS).filter((k) => Number(w[k]) > 0);
  const wSum = keys.reduce((a, k) => a + Number(w[k]), 0);

  const prepared = [];
  for (const r of list) {
    const end = opts.end != null ? opts.end : (Array.isArray(r.candles) ? r.candles.length : 0);
    const f = factorsAt(r.candles, end);
    if (!f) continue;
    prepared.push({ row: r, f });
  }
  if (!prepared.length) return [];

  // 逐因子做横截面百分位排名（因子值域差几个数量级，不做排名就没法加权）
  const rankMap = new Map();
  for (const k of keys) {
    rankMap.set(k, percentileRanks(prepared.map((p) => p.f[k])));
  }

  const scored = prepared.map((p, i) => {
    let acc = 0;
    let used = 0;
    const parts = {};
    for (const k of keys) {
      const rk = rankMap.get(k)[i];
      if (rk == null) continue;               // 该标的这个因子算不出来（比如没量），按「不参与」处理
      const ww = Number(w[k]);
      parts[k] = { rank: round(rk, 3), weight: ww, contrib: round(rk * ww, 2), value: p.f[k] };
      acc += rk * ww;
      used += ww;
    }
    const score = used > 0 && wSum > 0 ? (acc / wSum) * 100 : 0;
    return {
      symbol: p.row.symbol,
      name: p.row.name || p.row.symbol,
      score: round(score, 2),
      factors: p.f,
      parts,
      close: num(p.row.price) || p.f.close,
      barsUsed: p.f.bars,
    };
  });

  scored.sort((a, b) => b.score - a.score);
  scored.forEach((s, i) => { s.rank = i + 1; });
  return scored;
}

/** 一句话解释一只票的分数构成（进决策记录的 reason 用） */
export function describeScore(s, topN = 3) {
  if (!s || !s.parts) return '';
  const items = Object.entries(s.parts)
    .sort((a, b) => b[1].contrib - a[1].contrib)
    .slice(0, topN)
    .map(([k, v]) => {
      const d = FACTOR_DEFS[k] || { label: k, unit: '' };
      const val = num(v.value);
      const shown = val == null ? '—'
        : (Math.abs(val) >= 10 ? val.toFixed(1) : val.toFixed(2));
      return `${d.label} ${shown}${d.unit}`;
    });
  return `评分 ${s.score}（第 ${s.rank} 名；${items.join('、')}）`;
}

/* ========================= ③ 风控层 ========================= */

/** 量化策略默认参数。全部可在设置里改；改完必须能跑回测验证。 */
export const DEFAULT_QUANT_CFG = {
  enabled: false,
  weights: { ...DEFAULT_WEIGHTS },
  topK: 3,               // 只买评分前 K 名
  minScore: 55,          // 低于这个分数不买（0~100）
  exitScore: 40,         // 持仓评分跌破这个就卖（换仓/走弱）
  maxSinglePct: 25,      // 单票上限（占总资产 %）
  maxInvestPct: 80,      // 总仓位上限（%）
  maxBuysPerDay: 3,      // 单日最多新开几笔
  stopLossPct: -8,       // 单票止损（%）
  trailPct: 10,          // 从持有期最高价回落这么多就卖（%）
  maxDrawdownPct: 12,    // 组合从权益高点回撤超过这个就熔断：当日只卖不买
  rebalanceBand: 5,      // 目标权重偏离超过几个百分点才调（防止天天来回刷手续费）
  minTradeAmount: 2000,  // 单笔低于这个金额不调（元）
  holdBuffer: 2,         // 缓冲名次：持仓跌到 topK+holdBuffer 之外才清（挡住排名抖动）
  minHoldDays: 3,        // 最短持有天数，到期前不因换仓卖出（止损不受此限）
  rebalanceEvery: 5,     // 调仓周期（交易日）：只在第 1/6/11… 天重排，其余日只管止损
  universe: [],          // 候选池；空 = 自选 + 持仓
  feeBps: 2.5,           // 佣金（万分之几）
  minFee: 5,             // 最低佣金（元）
  slipBps: 5,            // 回测滑点（万分之几）
  cashFloorPct: 10,      // 现金地板（%，与设置页共用同一口径）
  lastRun: '',           // 上次调仓日 YYYYMMDD（执行层节流用，不是策略参数）
};

export function normalizeCfg(cfg) {
  const c = { ...DEFAULT_QUANT_CFG, ...(cfg || {}) };
  const out = {
    enabled: c.enabled === true,
    weights: {},
    topK: Math.round(clamp(c.topK, 1, 10)),
    minScore: clamp(c.minScore, 0, 100),
    exitScore: clamp(c.exitScore, 0, 100),
    maxSinglePct: clamp(c.maxSinglePct, 1, 100),
    maxInvestPct: clamp(c.maxInvestPct, 1, 100),
    maxBuysPerDay: Math.round(clamp(c.maxBuysPerDay, 1, 20)),
    stopLossPct: clamp(c.stopLossPct, -50, 0),
    trailPct: clamp(c.trailPct, 0, 50),
    maxDrawdownPct: clamp(c.maxDrawdownPct, 0, 60),
    rebalanceBand: clamp(c.rebalanceBand, 0, 50),
    minTradeAmount: clamp(c.minTradeAmount, 0, 1e7),
    holdBuffer: Math.round(clamp(c.holdBuffer, 0, 5)),
    minHoldDays: Math.round(clamp(c.minHoldDays, 0, 60)),
    rebalanceEvery: Math.round(clamp(c.rebalanceEvery, 1, 60)),
    universe: Array.isArray(c.universe) ? c.universe.filter(Boolean).slice(0, 40) : [],
    feeBps: clamp(c.feeBps, 0, 100),
    minFee: clamp(c.minFee, 0, 100),
    slipBps: clamp(c.slipBps, 0, 200),
    // 两个「不是策略参数、但必须原样带回来」的字段：
    // cashFloorPct 与设置页共用；lastRun 是调仓节流依据，丢了就会每次 tick 都当调仓日
    cashFloorPct: clamp(c.cashFloorPct != null ? c.cashFloorPct : 10, 0, 50),
    lastRun: /^\d{8}$/.test(String(c.lastRun || '')) ? String(c.lastRun) : '',
  };
  for (const k of Object.keys(FACTOR_DEFS)) {
    out.weights[k] = clamp((c.weights || {})[k] != null ? c.weights[k] : DEFAULT_WEIGHTS[k], 0, 100);
  }
  if (out.exitScore > out.minScore) out.exitScore = out.minScore;
  return out;
}

/**
 * 组合级风控体检：先算「现在还能买多少」，再谈买什么。
 * @returns {object} { floor, investable, investedPct, drawdownPct, halted, reasons }
 */
export function riskState({ totalAssets, cash, positions, cfg, peakEquity, buysToday = 0 }) {
  const c = normalizeCfg(cfg);
  const ta = num(totalAssets) || 0;
  const ca = num(cash) || 0;
  const held = (Array.isArray(positions) ? positions : [])
    .filter((p) => p && num(p.shares) > 0);
  const mv = held.reduce((a, p) => a + (num(p.marketValue) || (num(p.price) || 0) * (num(p.shares) || 0)), 0);
  const investedPct = ta > 0 ? mv / ta * 100 : 0;

  const peak = num(peakEquity) > 0 ? num(peakEquity) : ta;
  const drawdownPct = peak > 0 ? Math.max(0, (peak - ta) / peak * 100) : 0;
  const reasons = [];

  // 现金地板用 simCashFloorPct 那一套口径：默认留 10%
  const floorPct = clamp(c.cashFloorPct != null ? c.cashFloorPct : 10, 0, 50);
  const floor = ta * floorPct / 100;

  let halted = false;
  if (drawdownPct >= c.maxDrawdownPct) {
    halted = true;
    reasons.push(`组合回撤 ${drawdownPct.toFixed(1)}% ≥ 熔断线 ${c.maxDrawdownPct}%（当日只卖不买）`);
  }
  if (buysToday >= c.maxBuysPerDay) {
    halted = true;
    reasons.push(`今天已开 ${buysToday} 笔 ≥ 上限 ${c.maxBuysPerDay} 笔`);
  }
  if (investedPct >= c.maxInvestPct) {
    halted = true;
    reasons.push(`仓位已 ${investedPct.toFixed(0)}% ≥ 上限 ${c.maxInvestPct}%`);
  }

  const roomByPosition = Math.max(0, ta * (c.maxInvestPct - investedPct) / 100);
  const roomByCash = Math.max(0, ca - floor);
  const investable = halted ? 0 : Math.min(roomByCash, roomByPosition);

  return {
    totalAssets: round(ta, 2),
    cash: round(ca, 2),
    marketValue: round(mv, 2),
    investedPct: round(investedPct, 1),
    floor: round(floor, 2),
    floorPct,
    investable: round(investable, 2),
    drawdownPct: round(drawdownPct, 1),
    peakEquity: round(peak, 2),
    buysToday,
    halted,
    reasons,
  };
}

/** 单笔买入风控：这道闸门永远最后说话，AI 和信号层都过不去 */
export function checkBuy({ risk, amount, symbol, positions, cfg }) {
  const c = normalizeCfg(cfg);
  const r = risk || {};
  if (r.halted) return { ok: false, amount: 0, reason: r.reasons.join('；') || '风控熔断' };
  const want = Math.max(0, num(amount) || 0);
  const held = (Array.isArray(positions) ? positions : []).find((p) => p && p.symbol === symbol);
  const heldMv = held ? (num(held.marketValue) || 0) : 0;
  const capBySingle = Math.max(0, (num(r.totalAssets) || 0) * c.maxSinglePct / 100 - heldMv);
  const take = Math.min(want, num(r.investable) || 0, capBySingle);
  if (!(take >= Math.max(1, c.minTradeAmount))) {
    const why = capBySingle < Math.max(1, c.minTradeAmount)
      ? `单票仓位已达上限（${c.maxSinglePct}% 总资产）`
      : `可投额度不足（可投 ${round(num(r.investable) || 0, 0)} 元）`;
    return { ok: false, amount: 0, reason: why };
  }
  return { ok: true, amount: round(take, 2), reason: '' };
}

/* ========================= ② 组合层：目标权重 ========================= */

/**
 * 由打分结果算目标权重（%，占总资产）。
 * - 只取前 topK 且分数 ≥ minScore 的
 * - 权重按「超出阈值的分数」分配：高分多买
 * - 总仓位随整体信心缩放：刚过线时只投 40% 的 maxInvestPct，满分级才用满
 * - 单票受 maxSinglePct 硬顶
 */
export function targetWeights(scored, cfg) {
  const c = normalizeCfg(cfg);
  const picks = (Array.isArray(scored) ? scored : [])
    .filter((r) => r && num(r.score) != null && r.score >= c.minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, c.topK);
  if (!picks.length) return [];

  const raw = picks.map((r) => Math.max(0.01, r.score - c.minScore + 1));
  const sum = raw.reduce((a, b) => a + b, 0);
  const avg = picks.reduce((a, r) => a + num(r.score) + 0, 0) / picks.length;
  const conf = clamp((avg - c.minScore) / Math.max(1, 100 - c.minScore), 0, 1);
  const investPct = c.maxInvestPct * (0.4 + 0.6 * conf);

  let ws = picks.map((r, i) => ({
    symbol: r.symbol,
    name: r.name,
    score: r.score,
    rank: r.rank,
    price: num(r.close),          // 带上价格：下单时没有持仓也要能算出股数
    weight: raw[i] / sum * investPct,
  }));

  // 单票硬顶：超了的削到上限，省下的额度按比例分给没超的（一次削不动就再来一轮）
  for (let pass = 0; pass < 4; pass++) {
    const over = ws.filter((w) => w.weight > c.maxSinglePct);
    if (!over.length) break;
    let spare = 0;
    for (const w of over) { spare += w.weight - c.maxSinglePct; w.weight = c.maxSinglePct; }
    const under = ws.filter((w) => w.weight < c.maxSinglePct);
    const usum = under.reduce((a, w) => a + w.weight, 0);
    if (!under.length || usum <= 0) break;
    for (const w of under) w.weight += spare * (w.weight / usum);
  }

  const total = ws.reduce((a, w) => a + w.weight, 0);
  if (total > c.maxInvestPct && total > 0) {
    for (const w of ws) w.weight = w.weight / total * c.maxInvestPct;
  }
  for (const w of ws) w.weight = round(w.weight, 2);
  return ws;
}

/**
 * 持仓退出判断（止损 / 追踪止盈 / 评分掉队）。
 * @param {object} pos  {symbol, shares, avgCost, price, highWater}
 * @param {Map} scoredBySym symbol -> 打分项
 * @returns {string|null} 卖出理由，null=继续持有
 */
export function exitSignal(pos, scoredBySym, cfg) {
  const c = normalizeCfg(cfg);
  if (!pos || !(num(pos.shares) > 0)) return null;
  const price = num(pos.price);
  const cost = num(pos.avgCost);
  if (!(price > 0) || !(cost > 0)) return null;

  const pnlPct = (price / cost - 1) * 100;
  if (pnlPct <= c.stopLossPct) {
    return `止损：浮亏 ${pnlPct.toFixed(2)}% ≤ ${c.stopLossPct}%`;
  }
  const hw = num(pos.highWater) || 0;
  if (c.trailPct > 0 && hw > 0 && price <= hw * (1 - c.trailPct / 100)) {
    return `追踪止盈：从高点 ${hw.toFixed(3)} 回落 ${((price / hw - 1) * 100).toFixed(1)}%`;
  }
  const s = scoredBySym && scoredBySym.get ? scoredBySym.get(pos.symbol) : null;
  if (s && num(s.score) != null && s.score < c.exitScore) {
    // 最短持有期只挡「换仓」类卖出，不挡止损（止损上面已经判完了）
    const held = num(pos.heldDays);
    if (held == null || held >= c.minHoldDays) {
      return `评分掉队：${s.score} < 退出线 ${c.exitScore}（当前第 ${s.rank} 名）`;
    }
  }
  return null;
}

/**
 * ④ 执行层：目标权重 → 具体股数。
 * 先卖后买（卖出释放的现金当天就能用），整手 100 股，低于 minTradeAmount 不动。
 *
 * @param {object} a
 * @param {Array}  a.targets     targetWeights() 的结果
 * @param {Array}  a.positions   [{symbol, shares, price, marketValue, heldDays?}]
 * @param {Array}  a.mustSell    [{symbol, shares, why}] 风控强制卖出（止损等，不受最短持有期限制）
 * @param {Array}  a.scored      scoreUniverse() 全量结果，用来判断持仓「真的掉队了吗」
 * @param {number} a.totalAssets
 * @param {number} a.cash
 * @param {object} a.cfg
 * @param {Set}    a.cannotSell  今天买入、T+1 不能卖的 symbol
 * @returns {object} { sells, buys, notes }
 */
export function planOrders({ targets, positions, mustSell, scored, totalAssets, cash, cfg, cannotSell, rebalance = true }) {
  const c = normalizeCfg(cfg);
  const ta = num(totalAssets) || 0;
  const held = new Map();
  for (const p of Array.isArray(positions) ? positions : []) {
    if (!p || !p.symbol) continue;
    const shares = Math.round((num(p.shares) || 0) * 1e6) / 1e6;
    if (!(shares > 0)) continue;
    held.set(p.symbol, { ...p, shares });
  }
  const noSell = cannotSell instanceof Set ? cannotSell : new Set();
  const sells = [];
  const buys = [];
  const notes = [];

  // 名次表：清仓/减仓都靠它，别只看 topK 名单（名单每天抖，进进出出就是白交手续费）
  const rankBySym = new Map();
  const keepSyms = new Set();
  for (const s of Array.isArray(scored) ? scored : []) {
    if (!s || !s.symbol) continue;
    rankBySym.set(s.symbol, num(s.rank) || 999);
    if ((num(s.rank) || 999) <= c.topK + c.holdBuffer) keepSyms.add(s.symbol);
  }
  const tooYoung = (p) => c.minHoldDays > 0 && num(p && p.heldDays) != null && p.heldDays < c.minHoldDays;
  const canReduce = (sym, p) => {
    if (noSell.has(sym)) { notes.push(`${sym} 今天买的，T+1 不能卖`); return false; }
    if (tooYoung(p)) { notes.push(`${sym} 才持有 ${p.heldDays} 天 < ${c.minHoldDays} 天，暂不换仓`); return false; }
    return true;
  };

  /* --- 1. 强制卖出（止损/追踪止盈/评分掉队）--- */
  for (const m of Array.isArray(mustSell) ? mustSell : []) {
    const p = held.get(m.symbol);
    if (!p) continue;
    // T+1 是硬约束：当天买的当天卖不掉，止损也得等明天（真实规则，不能为了好看绕过）
    if (noSell.has(m.symbol)) { notes.push(`${m.symbol} 今天买的，T+1 不能卖`); continue; }
    const shares = Math.min(p.shares, Math.max(0, num(m.shares) || p.shares));
    if (!(shares > 0)) continue;
    // 清仓时不强求整手（零股必须一次卖完），减仓时按整手
    const rounded = shares >= p.shares ? shares : Math.floor(shares / 100) * 100;
    if (!(rounded > 0)) continue;
    sells.push({ symbol: m.symbol, name: p.name, shares: rounded, why: m.why || '风控卖出' });
    held.delete(m.symbol);
  }

  /* --- 2. 目标权重 → 目标股数，算出要减的仓 --- */
  // 非调仓日连「按目标权重调仓」都不做：只留第 1 步的强制卖出（止损/止盈）。
  // 这个 return 之前放过一次错——targets 照算、买入照发，调仓周期形同虚设，
  // 手续费就是这么被吃光的。调用方传了 targets 也必须由这里拦住。
  let buyBudget = Math.max(0, num(cash) || 0);
  if (!rebalance) {
    return { sells, buys, notes };
  }
  for (const t of Array.isArray(targets) ? targets : []) {
    const p = held.get(t.symbol);
    // 价格优先取实时/当日价，其次用目标权重里带的收盘价（新开仓没有持仓行）
    const price = num(p && p.price) || num(t.price);
    if (!(price > 0)) { notes.push(`${t.symbol} 取不到价格，跳过`); continue; }
    const targetAmount = ta * (num(t.weight) || 0) / 100;
    const targetShares = Math.floor(targetAmount / price / 100) * 100;
    const curShares = p ? p.shares : 0;
    const deltaAmount = Math.abs(targetShares - curShares) * price;
    if (deltaAmount < c.minTradeAmount) continue;                        // 换手带：小偏差不动
    const gapPct = ta > 0 ? deltaAmount / ta * 100 : 0;
    if (gapPct < c.rebalanceBand && curShares > 0) continue;             // 偏离太小不调

    if (targetShares < curShares) {
      if (!canReduce(t.symbol, p)) continue;
      const shares = curShares - targetShares;
      sells.push({
        symbol: t.symbol, name: (p && p.name) || t.name, shares,
        why: `再平衡：权重 ${((curShares * price) / ta * 100).toFixed(1)}% → ${round(t.weight, 1)}%`,
      });
      buyBudget += shares * price;
      held.set(t.symbol, { ...p, shares: targetShares });
    } else if (targetShares > curShares) {
      buys.push({
        symbol: t.symbol, name: (p && p.name) || t.name,
        shares: targetShares - curShares,
        price,
        why: `目标权重 ${round(t.weight, 1)}%（评分 ${t.score}，第 ${(t.rank || '?')} 名）`,
      });
    }
  }

  /* --- 3. 不在保持区（前 topK+缓冲名）里的持仓：清掉 --- */
  // 非调仓日已在第 2 步之前 return（连目标权重都不动），走到这里一定是调仓日
  for (const [sym, p] of [...held]) {
    if (keepSyms.has(sym)) continue;
    if (!canReduce(sym, p)) continue;
    const price = num(p.price);
    if (!(price > 0)) continue;
    if (p.shares * price < c.minTradeAmount) continue;
    const rk = rankBySym.get(sym);
    sells.push({
      symbol: sym, name: p.name, shares: p.shares,
      why: rk != null ? `排名掉到第 ${rk} 名（保持区外）` : '不在候选池里了',
    });
    buyBudget += p.shares * price;
    held.delete(sym);
  }

  /* --- 4. 买入：受卖出回款 + 现金地板 + 单票/总仓上限约束 --- */
  let avail = Math.max(0, buyBudget - ta * clamp(c.cashFloorPct != null ? c.cashFloorPct : 10, 0, 50) / 100);

  const keptBuys = [];
  for (const b of buys) {
    const want = b.shares * b.price;
    const take = Math.min(want, avail);
    const shares = Math.floor(take / b.price / 100) * 100;
    if (!(shares > 0) || shares * b.price < Math.max(1, c.minTradeAmount)) {
      notes.push(`${b.symbol} 可买额度不足一手（额度 ${round(take, 0)} 元）`);
      continue;
    }
    avail -= shares * b.price;
    keptBuys.push({ ...b, shares });
  }

  return { sells, buys: keptBuys, notes };
}

/* ========================= 回测 ========================= */

function barDate(c) {
  return String((c && (c.date || c.time || c.day)) || '').slice(0, 10);
}

function feeOf(amount, cfg) {
  const c = cfg || {};
  const bps = num(c.feeBps) != null ? num(c.feeBps) : 2.5;
  const minFee = num(c.minFee) != null ? num(c.minFee) : 5;
  return Math.max(minFee, Math.abs(amount) * bps / 1e4);
}

/**
 * 逐日回测：信号只看「当天开盘前已走完的 K 线」，成交在当天开盘价（含滑点），
 * 这样不会出现「用收盘价算出信号、又用同一个收盘价成交」的未来函数。
 *
 * @param {object} a
 * @param {Map<string,Array>} a.candlesBySym 每只标的的日 K（升序）
 * @param {object} a.cfg
 * @param {number} a.initialCash
 * @param {string} a.execAt 'open'（默认，次日开盘成交）| 'close'
 * @returns {object} 绩效指标 + 权益曲线 + 成交明细
 */
export function backtest({ candlesBySym, cfg, initialCash = 100000, execAt = 'open' }) {
  const c = normalizeCfg(cfg);
  const syms = candlesBySym instanceof Map ? [...candlesBySym.keys()] : Object.keys(candlesBySym || {});
  const getCandles = (s) => (candlesBySym instanceof Map ? candlesBySym.get(s) : candlesBySym[s]) || [];

  // 日期轴 = 所有标的日期的并集（按升序）
  const dateSet = new Set();
  const byDate = new Map(); // sym -> Map(date -> bar)
  for (const s of syms) {
    const arr = getCandles(s);
    const m = new Map();
    const sorted = [...arr].sort((a, b) => barDate(a).localeCompare(barDate(b)));
    for (const b of sorted) {
      const d = barDate(b);
      if (!d) continue;
      m.set(d, b);
      dateSet.add(d);
    }
    byDate.set(s, m);
  }
  const dates = [...dateSet].sort();
  if (dates.length < MIN_BARS + 5) {
    return {
      ok: false, error: `历史数据太少（${dates.length} 个交易日，至少要 ${MIN_BARS + 5} 个）`,
      metrics: null, equity: [], trades: [],
    };
  }

  // 每只标的「截至某日已收盘」的 K 线缓存（逐日推进，不重复 slice）
  const hist = new Map(); // sym -> 已收盘 K 线数组
  for (const s of syms) hist.set(s, []);

  let cash = Number(initialCash) || 0;
  const pos = new Map(); // sym -> { shares, avgCost, highWater, boughtOn }
  const trades = [];
  const equity = [];
  let peak = cash;
  let maxDD = 0;
  let wins = 0;
  let losses = 0;
  let haltUntilDay = null;

  const priceOf = (s, d, field) => {
    const b = byDate.get(s) && byDate.get(s).get(d);
    if (!b) return null;
    return num(b[field]);
  };

  const markValue = (d) => {
    let mv = 0;
    for (const [s, p] of pos) {
      const px = priceOf(s, d, 'close') || priceOf(s, d, 'open') || p.avgCost;
      mv += p.shares * px;
    }
    return mv;
  };

  for (let i = 0; i < dates.length; i++) {
    const d = dates[i];

    // ① 把「昨天及以前」的 K 线并入历史（今天这根还没走完，不能参与信号）
    if (i > 0) {
      const prev = dates[i - 1];
      for (const s of syms) {
        const b = byDate.get(s) && byDate.get(s).get(prev);
        if (b) hist.get(s).push(b);
      }
    }
    if (i < MIN_BARS) continue;

    // ② 信号：全体候选横截面打分（和实盘同一个函数）
    const rows = syms.map((s) => ({ symbol: s, name: s, candles: hist.get(s) }));
    const scored = scoreUniverse(rows, c.weights);
    const scoredBySym = new Map(scored.map((x) => [x.symbol, x]));
    const targets = targetWeights(scored, c);

    // ③ 估值（用当日开盘价算持仓市值，成交也在开盘）
    let mv = 0;
    for (const [s, p] of pos) {
      const px = priceOf(s, d, execAt === 'close' ? 'close' : 'open')
        || priceOf(s, d, 'close') || p.avgCost;
      mv += p.shares * px;
      p.highWater = Math.max(p.highWater || 0, px);
    }
    const totalAssets = cash + mv;
    peak = Math.max(peak, totalAssets);
    const dd = peak > 0 ? (peak - totalAssets) / peak * 100 : 0;
    maxDD = Math.max(maxDD, dd);

    // 回撤熔断：当日只卖不买
    const halted = dd >= c.maxDrawdownPct;
    const positions = [...pos].map(([s, p]) => {
      const px = priceOf(s, d, execAt === 'close' ? 'close' : 'open') || p.avgCost;
      // heldDays：信号用「第几根 K」算，回测天数用日期轴下标算，两处口径一致
      const heldDays = p.boughtIdx != null ? i - p.boughtIdx : null;
      return {
        symbol: s,
        name: s,
        shares: p.shares,
        avgCost: p.avgCost,
        price: px,
        marketValue: p.shares * px,
        highWater: p.highWater,
        heldDays,
      };
    });

    // 调仓日：每 rebalanceEvery 个交易日重排一次；非调仓日只跑止损/止盈
    const rebalanceDay = ((i - MIN_BARS) % Math.max(1, c.rebalanceEvery)) === 0;

    // 非调仓日只管「风险离场」（止损/追踪止盈），评分掉队留到调仓日再判，
    // 否则每天都能因为名次抖动卖一次，手续费吃光收益
    const exitCfg = rebalanceDay ? c : { ...c, exitScore: -1 };

    // ④ 卖出判断
    const mustSell = [];
    for (const p of positions) {
      const why = exitSignal(p, scoredBySym, exitCfg);
      if (why) mustSell.push({ symbol: p.symbol, shares: p.shares, why });
    }
    const cannotSell = new Set(positions.filter((p) => pos.get(p.symbol) && pos.get(p.symbol).boughtOn === d).map((p) => p.symbol));

    const orders = planOrders({
      targets: rebalanceDay ? targets : [],
      positions, mustSell,
      scored: rebalanceDay ? scored : [],
      rebalance: rebalanceDay,
      totalAssets, cash,
      cfg: { ...c, cashFloorPct: 10 }, cannotSell,
    });
    if (halted) orders.buys = [];

    // ⑤ 成交
    const px = (s) => {
      const v = priceOf(s, d, execAt === 'close' ? 'close' : 'open');
      return v && v > 0 ? v : null;
    };
    for (const so of orders.sells) {
      const base = px(so.symbol);
      if (!base) continue;
      const price = base * (1 - c.slipBps / 1e4);
      const amount = price * so.shares;
      const fee = feeOf(amount, c);
      const p = pos.get(so.symbol);
      if (!p) continue;
      const realized = (price - p.avgCost) * so.shares - fee;
      if (realized >= 0) wins++; else losses++;
      cash += amount - fee;
      p.shares -= so.shares;
      if (p.shares <= 1e-6) pos.delete(so.symbol);
      trades.push({ date: d, side: 'sell', symbol: so.symbol, shares: so.shares, price: round(price, 3), fee: round(fee, 2), realized: round(realized, 2), why: so.why });
    }
    for (const bo of orders.buys) {
      const base = px(bo.symbol);
      if (!base) continue;
      const price = base * (1 + c.slipBps / 1e4);
      const amount = price * bo.shares;
      const fee = feeOf(amount, c);
      if (amount + fee > cash) continue;
      cash -= amount + fee;
      const cur = pos.get(bo.symbol);
      if (cur) {
        cur.avgCost = (cur.avgCost * cur.shares + amount) / (cur.shares + bo.shares);
        cur.shares += bo.shares;
      } else {
        pos.set(bo.symbol, { shares: bo.shares, avgCost: amount / bo.shares, highWater: price, boughtOn: d, boughtIdx: i });
      }
      trades.push({ date: d, side: 'buy', symbol: bo.symbol, shares: bo.shares, price: round(price, 3), fee: round(fee, 2), realized: 0, why: bo.why });
    }

    // ⑥ 收盘权益
    const mvEnd = markValue(d);
    equity.push({ date: d, equity: round(cash + mvEnd, 2), cash: round(cash, 2), positions: pos.size });
  }

  /* --- 绩效指标 --- */
  const first = equity[0];
  const last = equity[equity.length - 1];
  const ret = (v) => (first && first.equity > 0 ? (v / first.equity - 1) * 100 : 0);
  const totalReturn = last ? ret(last.equity) : 0;
  const days = equity.length;
  const ann = days > 0 ? ((1 + totalReturn / 100) ** (252 / days) - 1) * 100 : 0;

  // 日收益 → 年化波动、夏普（无风险利率按 0）
  let sumR = 0;
  let sumR2 = 0;
  let nR = 0;
  for (let i = 1; i < equity.length; i++) {
    const a = equity[i - 1].equity;
    const b = equity[i].equity;
    if (!(a > 1 && b > 1)) continue;
    const r = b / a - 1;
    sumR += r; sumR2 += r * r; nR++;
  }
  const meanR = nR ? sumR / nR : 0;
  const varR = nR > 1 ? (sumR2 - nR * meanR * meanR) / (nR - 1) : 0;
  const sdR = Math.sqrt(Math.max(0, varR));
  const sharpe = sdR > 1e-9 ? (meanR / sdR) * Math.sqrt(252) : 0;
  const volAnn = sdR * Math.sqrt(252) * 100;

  const tradeCount = trades.length;
  const closed = trades.filter((t) => t.side === 'sell');
  const winRate = closed.length ? wins / closed.length * 100 : 0;

  return {
    ok: true,
    from: dates[0],
    to: dates[dates.length - 1],
    days,
    metrics: {
      totalReturn: round(totalReturn, 2),
      annualized: round(ann, 2),
      maxDrawdown: round(maxDD, 2),
      sharpe: round(sharpe, 2),
      volatility: round(volAnn, 2),
      winRate: round(winRate, 2),
      trades: tradeCount,
      closes: closed.length,
      wins,
      losses,
      finalEquity: last ? last.equity : 0,
      initialCash: Number(initialCash) || 0,
    },
    equity,
    trades: trades.slice(-200),
  };
}
