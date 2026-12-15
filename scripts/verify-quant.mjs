/**
 * lib/quant.js 的纯函数单测。
 *
 * 为什么单独一个脚本：量化这一层是「拿真钱口径算的东西」——
 * 排名、目标权重、止损线、回测收益，只要有一个算歪，界面上那个
 * 「+19.31%」就是在骗人。所以这里不用网络、不用 DSH，全部用
 * 能手算的等差/等比序列，把每个公式对齐到纸面答案。
 *
 * 运行：node scripts/verify-quant.mjs
 */

import {
  clamp, percentileRanks, smaAt, rsiAt, atrPctAt,
  factorsAt, scoreUniverse, describeScore, FACTOR_DEFS, DEFAULT_WEIGHTS, MIN_BARS,
  DEFAULT_QUANT_CFG, normalizeCfg, DEFAULT_UNIVERSE,
  riskState, checkBuy, targetWeights, targetWeightsDetail, exitSignal, planOrders,
  etfTag, pickRandomUniverse, ETF_TAG,
  normalizeOverlay, reviewMetrics,
  backtest, tradingDaysBetween, rebalanceSchedule,
} from '../lib/quant.js';

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  ok   ${name}`); return; }
  fail++;
  failures.push(name);
  console.log(`  FAIL ${name}${detail === undefined ? '' : `  -> ${JSON.stringify(detail)}`}`);
}

function near(a, b, tol = 1e-6) {
  return typeof a === 'number' && Number.isFinite(a) && Math.abs(a - b) <= tol;
}

function section(title) { console.log(`\n== ${title} ==`); }

/* ---------------- 夹具：40 根线性上涨日K ----------------
   close = 100 + i（i 从 1 到 40）→ 最后一根收 140，high = close+1，low = close-1，vol = 1000+i
   end = 40 时手算：
     MA5  = (136+137+138+139+140)/5 = 138
     MA10 = (131..140) 均值 = 135.5
     MA20 = (121..140) 均值 = 130.5
     trend    = (138/130.5 − 1)×100 = 5.747126436781609
     mom5     = (140/135 − 1)×100 = 3.7037037037037037
     mom20    = (140/120 − 1)×100 = 16.666666666666668
     pullback = (140/141 − 1)×100 = −0.7092198581560284
     vol      = 1040 / 1037 = 1.002892...
     rsi(14)  = 100（一路上涨，无下跌）
     atrPct   = (2/140)×100 = 1.4285714285714286
     lowVola  = 100 − 1.42857 = 98.571428...
     rsiFit   = (1 − |100−60|/60)×100 = 33.3333333
--------------------------------------------------------- */
function makeCandles(n, base = 100, slope = 1) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    const close = base + i * slope;
    out.push({
      date: `2026-01-${String(((i - 1) % 28) + 1).padStart(2, '0')}`,
      open: close - 0.5, high: close + 1, low: close - 1,
      close, volume: 1000 + i,
    });
  }
  // 日期必须严格递增，回测按日期轴推进
  for (let i = 0; i < out.length; i++) {
    out[i].date = new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10);
  }
  return out;
}

const CANDLES = makeCandles(40);

section('基础工具：clamp / percentileRanks');
{
  check('clamp 夹住下界', clamp(-5, 0, 10) === 0);
  check('clamp 夹住上界', clamp(50, 0, 10) === 10);
  check('clamp 非数字回落下界', clamp('abc', 3, 10) === 3);
  check('clamp 原位返回', clamp(4, 0, 10) === 4);

  const r = percentileRanks([1, 2, 3, 4]);
  check('百分位：最小是 0、最大是 1', near(r[0], 0) && near(r[3], 1));
  check('百分位：4 个样本分成 0/⅓/⅔/1', near(r[1], 1 / 3) && near(r[2], 2 / 3));

  const t = percentileRanks([5, 5, 5]);
  check('百分位：全并列一律 0.5', t.every((x) => near(x, 0.5)));

  const one = percentileRanks([7]);
  check('百分位：只有 1 个候选给 0.5（否则永远买不进）', near(one[0], 0.5));

  const nul = percentileRanks([1, null, 3]);
  check('百分位：非数字返回 null 不参与排名', nul[1] === null && near(nul[0], 0) && near(nul[2], 1));

  const tie = percentileRanks([1, 2, 2, 3]);
  check('百分位：并列取平均位（两个 2 都拿 0.5）', near(tie[1], 0.5) && near(tie[2], 0.5) && near(tie[1], tie[2]), tie);
}

section('均线 / RSI / ATR（手算对齐）');
{
  const closes = [1, 2, 3, 4, 5].map((c) => ({ close: c }));
  check('sma 取最后 n 个', near(smaAt(closes, 3, 5), 4));
  check('sma 数据不足返回 null', smaAt(closes, 6, 5) === null);
  check('sma 有空洞返回 null', smaAt([{ close: 1 }, {}, { close: 3 }], 3, 3) === null);
  check('MA5 = 138（线性 40 根）', near(smaAt(CANDLES, 5, 40), 138));
  check('MA10 = 135.5', near(smaAt(CANDLES, 10, 40), 135.5));
  check('MA20 = 130.5', near(smaAt(CANDLES, 20, 40), 130.5));

  check('RSI 一路上涨 = 100', near(rsiAt(CANDLES, 14, 40), 100));
  const flat = Array.from({ length: 20 }, (_, i) => ({ close: 10 }));
  check('RSI 完全不动 = 50', near(rsiAt(flat, 14, 20), 50));
  check('RSI 样本不足返回 null', rsiAt(CANDLES, 14, 14) === null);
  const down = Array.from({ length: 20 }, (_, i) => ({ close: 100 - i }));
  check('RSI 一路下跌 = 0', near(rsiAt(down, 14, 20), 0));

  check('ATR% = 2/140×100', near(atrPctAt(CANDLES, 20, 40), 2 / 140 * 100, 1e-9));
  check('ATR% 样本不足返回 null', atrPctAt(CANDLES, 20, 20) === null);
}

section('① 信号层：factorsAt（八个因子都得对上手算）');
{
  check('不足 26 根返回 null（不许拿半个指标凑数）', factorsAt(makeCandles(25), 25) === null);
  check('end 传 0 返回 null', factorsAt(CANDLES, 0) === null);
  check('candles 不是数组返回 null', factorsAt(null, 10) === null);

  const f = factorsAt(CANDLES, 40);
  check('factorsAt 有结果', !!f);
  check('trend = 5.7471', near(f.trend, (138 / 130.5 - 1) * 100, 1e-9), f && f.trend);
  check('maAlign = 100（双多头）', near(f.maAlign, 100));
  check('mom5 = 3.7037', near(f.mom5, (140 / 135 - 1) * 100, 1e-9), f && f.mom5);
  check('mom20 = 16.6667', near(f.mom20, (140 / 120 - 1) * 100, 1e-9), f && f.mom20);
  check('vol = 1040/1037', near(f.vol, 1040 / 1037, 1e-9), f && f.vol);
  check('pullback = −0.7092', near(f.pullback, (140 / 141 - 1) * 100, 1e-9), f && f.pullback);
  check('rsiFit = 33.3333', near(f.rsiFit, (1 - 40 / 60) * 100, 1e-9), f && f.rsiFit);
  check('lowVola = 98.5714', near(f.lowVola, 100 - 2 / 140 * 100, 1e-9), f && f.lowVola);
  check('raw 里带 ma5/ma10/ma20 供界面解释', near(f.raw.ma5, 138) && near(f.raw.ma20, 130.5));
  check('bars 记录用了多少根', f.bars === 40);
}

section('① 信号层：scoreUniverse（横截面排序）');
{
  /* 三只票：强 / 中 / 弱（斜率 2 / 1 / 0.5）。
     斜率越大，trend/mom5/mom20/maAlign 全胜 → 强的一定排第 1。 */
  const rows = [
    { symbol: 'STRONG', name: '强', candles: makeCandles(40, 100, 2) },
    { symbol: 'MID', name: '中', candles: makeCandles(40, 100, 1) },
    { symbol: 'WEAK', name: '弱', candles: makeCandles(40, 100, 0.5) },
  ];
  const s = scoreUniverse(rows, DEFAULT_WEIGHTS);
  check('三只都能算出分', s.length === 3);
  check('排名从 1 开始连续', s.map((x) => x.rank).join(',') === '1,2,3');
  check('斜率高者排第 1', s[0].symbol === 'STRONG', s.map((x) => x.symbol));
  check('斜率最弱者排最后', s[2].symbol === 'WEAK');
  check('分数落在 0~100', s.every((x) => x.score >= 0 && x.score <= 100));
  check('分数按降序', s[0].score >= s[1].score && s[1].score >= s[2].score);
  check('每只都带 parts 明细', s.every((x) => x.parts && Object.keys(x.parts).length >= 6));

  // 权重全 0：没有可加权因子 → 分数 0，但仍然要出结果而不是崩
  const zero = scoreUniverse(rows, Object.fromEntries(Object.keys(FACTOR_DEFS).map((k) => [k, 0])));
  check('权重全 0 不崩、分数为 0', zero.length === 3 && zero.every((x) => x.score === 0));

  // 数据不够的标的被跳过，不占名次
  const mixed = scoreUniverse([...rows, { symbol: 'SHORT', candles: makeCandles(10) }], DEFAULT_WEIGHTS);
  check('K 线不够的标的被跳过', mixed.length === 3 && !mixed.some((x) => x.symbol === 'SHORT'));

  // 缺某个因子（没量）时该因子不参与，不影响出分
  const noVol = makeCandles(40).map((c) => ({ ...c, volume: null }));
  const nv = scoreUniverse([{ symbol: 'NV', candles: noVol }], DEFAULT_WEIGHTS);
  check('缺量能因子仍能出分（该因子按不参与）', nv.length === 1 && Number.isFinite(nv[0].score), nv[0] && nv[0].score);

  /* 回归：缺因子的票不该被系统性压分。
     四只票价格走势完全相同（所有价格类因子的百分位都是 0.5），只有一只没有成交量。
     归一化分母必须用「该标的实际算得出来的因子权重之和」，
     这样缺量那只仍然得 50 分；若分母用全部启用因子权重，缺掉的量比权重会按 0 分计入，分数被压低。 */
  const flat = makeCandles(40, 100, 1);
  const flatNoVol = flat.map((c) => ({ ...c, volume: null }));
  const nvRows = [
    { symbol: 'A', name: 'A', candles: flat },
    { symbol: 'B', name: 'B', candles: flat },
    { symbol: 'C', name: 'C', candles: flat },
    { symbol: 'NV', name: 'NV', candles: flatNoVol },
  ];
  const nvScore = scoreUniverse(nvRows, DEFAULT_WEIGHTS);
  const nvBy = Object.fromEntries(nvScore.map((x) => [x.symbol, x.score]));
  check(
    '缺量能的票与同走势的票同分（分母用已参与因子权重）',
    Math.abs(nvBy.NV - nvBy.A) < 0.05,
    nvBy,
  );
  check('缺量能的票分数不被压低（≈50 分）', nvBy.NV >= 49.9 && nvBy.NV <= 50.1, nvBy);

  check('空候选池返回空数组', scoreUniverse([], DEFAULT_WEIGHTS).length === 0);
  check('describeScore 写人话', /趋势|5日|20日|低波动|多头排列/.test(describeScore(s[0])));
}

section('参数规范化：normalizeCfg（范围钳制）');
{
  const c = normalizeCfg({});
  check('缺省 topK = 3', c.topK === 3);
  check('缺省 minScore = 55', c.minScore === 55);
  check('缺省止损 = −8%', c.stopLossPct === -8);

  check('topK 超上界钳到 10', normalizeCfg({ topK: 999 }).topK === 10);
  check('topK 低于下界钳到 1', normalizeCfg({ topK: 0 }).topK === 1);
  check('topK 取整', normalizeCfg({ topK: 2.6 }).topK === 3);
  check('止损不许为正数（止损不能变成止盈）', normalizeCfg({ stopLossPct: 5 }).stopLossPct === 0);
  check('止损下界 −50%', normalizeCfg({ stopLossPct: -99 }).stopLossPct === -50);
  check('minScore 超 100 钳到 100', normalizeCfg({ minScore: 300 }).minScore === 100);
  check('exitScore 不许高于 minScore（否则刚买就卖）',
    normalizeCfg({ minScore: 50, exitScore: 90 }).exitScore === 50);
  check('holdBuffer 钳到 0~5', normalizeCfg({ holdBuffer: 9 }).holdBuffer === 5);
  check('rebalanceEvery 至少 1', normalizeCfg({ rebalanceEvery: 0 }).rebalanceEvery === 1);
  check('universe 只留真值并截 40', normalizeCfg({ universe: ['a', null, 'b'] }).universe.join(',') === 'a,b');
  check('weights 缺项回落默认', near(normalizeCfg({ weights: {} }).weights.trend, DEFAULT_WEIGHTS.trend));
  check('weights 负数钳到 0', normalizeCfg({ weights: { trend: -5 } }).weights.trend === 0);
  check('lastRun 只认 8 位数字', normalizeCfg({ lastRun: '20261210' }).lastRun === '20261210');
  check('lastRun 乱写清空', normalizeCfg({ lastRun: 'x' }).lastRun === '');
  check('lastRun 必须原样带回（丢了就每次 tick 都当调仓日）',
    normalizeCfg({ lastRun: '20261210', topK: 2 }).lastRun === '20261210');
  check('cashFloorPct 原样带回', normalizeCfg({ cashFloorPct: 20 }).cashFloorPct === 20);
}

section('③ 风控层：riskState（还能买多少）');
{
  const base = {
    totalAssets: 100000, cash: 50000, positions: [{ symbol: 'A', shares: 1000, price: 50, marketValue: 50000 }],
    cfg: DEFAULT_QUANT_CFG, peakEquity: 100000, buysToday: 0,
  };
  const r = riskState(base);
  check('总资产/现金四舍五入到分', r.totalAssets === 100000 && r.cash === 50000);
  check('持仓市值从 position 汇总', r.marketValue === 50000);
  check('仓位 50%', r.investedPct === 50);
  check('现金地板 = 10% = 10000', r.floor === 10000);
  check('可动用 = min(现金−地板, 仓位空间)', r.investable === 30000);
  check('没回撤不熔断', r.halted === false && r.reasons.length === 0);

  const dd = riskState({ ...base, totalAssets: 80000, peakEquity: 100000 });
  check('回撤 20% ≥ 熔断线 12% 触发熔断', dd.halted === true);
  check('熔断后一分钱都不许买', dd.investable === 0);
  check('熔断理由写明回撤与熔断线', /回撤/.test(dd.reasons.join('')) && /熔断/.test(dd.reasons.join('')));

  const cap = riskState({ ...base, buysToday: 3 });
  check('当日已开 3 笔 ≥ 上限 3 笔触发熔断', cap.halted === true && /3 笔/.test(cap.reasons.join('')));

  const full = riskState({ ...base, totalAssets: 100000, cash: 1000, positions: [{ symbol: 'A', shares: 1980, price: 50, marketValue: 99000 }] });
  check('仓位 ≥ 80% 触发熔断', full.halted === true && /仓位/.test(full.reasons.join('')));

  // marketValue 缺失时用 price×shares 兜底
  const noMv = riskState({ ...base, positions: [{ symbol: 'A', shares: 1000, price: 50 }] });
  check('没给 marketValue 就用 价×股数 兜底', noMv.marketValue === 50000);

  const noPos = riskState({ ...base, positions: [], cash: 100000 });
  check('空仓时仓位 0', noPos.investedPct === 0);
  check('空仓时可动用 = min(现金−地板, 总仓上限) = 80000',
    noPos.investable === 80000, noPos.investable);
}

section('③ 风控层：checkBuy（最后一道闸门）');
{
  const risk = { halted: false, totalAssets: 100000, investable: 30000 };
  const ok = checkBuy({ risk, amount: 10000, symbol: 'A', positions: [], cfg: DEFAULT_QUANT_CFG });
  check('额度够就放行', ok.ok === true && ok.amount === 10000);

  const halted = checkBuy({ risk: { ...risk, halted: true, reasons: ['回撤熔断'] }, amount: 10000, symbol: 'A', positions: [], cfg: DEFAULT_QUANT_CFG });
  check('熔断时一律拒绝', halted.ok === false && halted.amount === 0);
  check('熔断理由带原文', /回撤熔断/.test(halted.reason));

  const capped = checkBuy({ risk, amount: 999999, symbol: 'A', positions: [], cfg: DEFAULT_QUANT_CFG });
  check('请求金额超过可投额度 → 削到额度（也受单票 25% = 2.5 万压制）',
    capped.ok === true && capped.amount === 25000, capped);

  const single = checkBuy({
    risk, amount: 50000, symbol: 'A',
    positions: [{ symbol: 'A', marketValue: 20000 }], cfg: DEFAULT_QUANT_CFG,
  });
  check('单票上限 25% − 已持 2 万 = 还能买 5000', single.ok === true && single.amount === 5000, single);

  const tooSmall = checkBuy({ risk: { ...risk, investable: 500 }, amount: 1000, symbol: 'A', positions: [], cfg: DEFAULT_QUANT_CFG });
  check('小于最小交易额（2000）拒绝', tooSmall.ok === false);
  check('拒绝理由说明是额度不足', /额度/.test(tooSmall.reason));
}

section('② 组合层：targetWeights（买谁、买多少）');
{
  const scored = [
    { symbol: 'A', name: 'A', score: 90, rank: 1, close: 10 },
    { symbol: 'B', name: 'B', score: 80, rank: 2, close: 20 },
    { symbol: 'C', name: 'C', score: 70, rank: 3, close: 30 },
    { symbol: 'D', name: 'D', score: 60, rank: 4, close: 40 },
  ];
  const w = targetWeights(scored, DEFAULT_QUANT_CFG);
  check('只取 topK=3 只', w.length === 3 && !w.some((x) => x.symbol === 'D'));
  // 注意：单票上限是硬顶。当目标仓位够高、前两名都撞到 25% 时，两名会「一样大」——
  // 这不是 bug，而是「宁可相等也不越过单票上限」。所以这里只能要求单调不减，
  // 严格递减要在单票上限不生效的参数下单独验（见下面 strict 那段）。
  check('分数高者拿得不比低分少', w[0].weight >= w[1].weight && w[1].weight >= w[2].weight,
    w.map((x) => x.weight));
  const strict = targetWeights(scored, { ...DEFAULT_QUANT_CFG, maxSinglePct: 60 });
  check('单票上限不生效时严格按分数递减',
    strict[0].weight > strict[1].weight && strict[1].weight > strict[2].weight,
    strict.map((x) => x.weight));
  check('总权重不超过总仓上限 80%', w.reduce((a, x) => a + x.weight, 0) <= 80.0001);
  check('单票不超过 25%', w.every((x) => x.weight <= 25.0001));
  check('权重带价格（下单要算股数）', w.every((x) => near(x.price, scored.find((s) => s.symbol === x.symbol).close)));

  const none = targetWeights([{ symbol: 'A', score: 10, rank: 1, close: 10 }], DEFAULT_QUANT_CFG);
  check('全部低于最低分 → 空仓不买', none.length === 0);

  // 一只票 100 分也应被单票上限压住
  const one = targetWeights([{ symbol: 'A', score: 100, rank: 1, close: 10 }], DEFAULT_QUANT_CFG);
  check('满分的单只票仍受 25% 单票上限', one[0].weight <= 25.0001, one[0].weight);

  // 三只票挤在一起时，削顶后省下的额度要分给没超的（不能凭空蒸发）
  const tight = targetWeights(scored, { ...DEFAULT_QUANT_CFG, maxSinglePct: 10, topK: 3 });
  check('削顶后总权重仍接近满仓（额度没蒸发）',
    tight.reduce((a, x) => a + x.weight, 0) > 20, tight.map((x) => x.weight));
  check('削顶后每只都不超上限', tight.every((x) => x.weight <= 10.0001));

  /* 仓位额度要说清楚「是谁卡住的」：
     topK=3 + 单票 25% 时最多只能铺到 75%，设 80% 是永远够不到的。
     以前这里静默返回 75%，用户会以为「总仓位上限」这个参数没生效。 */
  const full = targetWeightsDetail(
    [{ symbol: 'A', score: 100, rank: 1, close: 10 },
     { symbol: 'B', score: 99, rank: 2, close: 10 },
     { symbol: 'C', score: 98, rank: 3, close: 10 }],
    DEFAULT_QUANT_CFG,
  );
  check('满分级目标仓位报出真实目标值', full.investTargetPct > full.investedPct, full);
  check('单票上限截断时要标记 binding=maxSinglePct', full.binding === 'maxSinglePct', full);
  check('单票上限天花板 = topK × maxSinglePct', near(full.singleCapPct, 75), full.singleCapPct);
  check('实际铺到的仓位与 targets 求和一致',
    near(full.targets.reduce((a, x) => a + x.weight, 0), full.investedPct), full);

  const roomy = targetWeightsDetail(scored, { ...DEFAULT_QUANT_CFG, maxSinglePct: 60 });
  check('单票上限不构成约束时不报 binding', roomy.binding === null, roomy);
}

section('③ 风控层：exitSignal（什么时候卖）');
{
  const sym = new Map([['A', { symbol: 'A', score: 80, rank: 1 }]]);
  const cfg = normalizeCfg({});
  check('空持仓返回 null', exitSignal(null, sym, cfg) === null);
  check('0 股返回 null', exitSignal({ symbol: 'A', shares: 0 }, sym, cfg) === null);
  check('没成本价返回 null', exitSignal({ symbol: 'A', shares: 100, avgCost: 0, price: 10 }, sym, cfg) === null);

  const stop = exitSignal({ symbol: 'A', shares: 100, avgCost: 10, price: 9.1, highWater: 10 }, sym, cfg);
  check('浮亏 −9% ≤ −8% 触发止损', !!stop && /止损/.test(stop), stop);

  const hold = exitSignal({ symbol: 'A', shares: 100, avgCost: 10, price: 10.5, highWater: 10.6 }, sym, cfg);
  check('小赚小亏都不动', hold === null, hold);

  const trail = exitSignal({ symbol: 'A', shares: 100, avgCost: 10, price: 9.5, highWater: 11 }, sym, cfg);
  check('从高点 11 回落 13.6% ≥ 10% 触发追踪止盈', !!trail && /追踪止盈/.test(trail), trail);

  const lowScore = new Map([['A', { symbol: 'A', score: 20, rank: 9 }]]);
  const drop = exitSignal({ symbol: 'A', shares: 100, avgCost: 10, price: 10, heldDays: 10 }, lowScore, cfg);
  check('评分跌破退出线 40 → 掉队卖出', !!drop && /掉队/.test(drop), drop);

  const young = exitSignal({ symbol: 'A', shares: 100, avgCost: 10, price: 10, heldDays: 1 }, lowScore, cfg);
  check('不足最短持有 3 天不因换仓卖出', young === null);

  const youngStop = exitSignal({ symbol: 'A', shares: 100, avgCost: 10, price: 8.5, heldDays: 1 }, lowScore, cfg);
  check('最短持有期不挡止损（亏了立刻能走）', !!youngStop && /止损/.test(youngStop));

  const noExit = normalizeCfg({ exitScore: 0 });
  check('exitScore=0 关闭掉队线', exitSignal({ symbol: 'A', shares: 100, avgCost: 10, price: 10, heldDays: 10 }, lowScore, noExit) === null);
}

section('④ 执行层：planOrders（T+1 / 整手 / 缓冲 / 非调仓日）');
{
  const scored = [
    { symbol: 'A', score: 90, rank: 1, close: 10 },
    { symbol: 'B', score: 80, rank: 2, close: 10 },
    { symbol: 'C', score: 10, rank: 9, close: 10 },
  ];
  const cfg = normalizeCfg({ minTradeAmount: 100, rebalanceBand: 0 });

  // T+1：今天买的，止损也得等明天
  const t1 = planOrders({
    targets: [], positions: [{ symbol: 'A', shares: 1000, price: 10, marketValue: 10000 }],
    mustSell: [{ symbol: 'A', shares: 1000, why: '止损' }],
    scored, totalAssets: 100000, cash: 90000, cfg, cannotSell: new Set(['A']),
  });
  check('T+1 当天买的不许卖', t1.sells.length === 0);
  check('T+1 拒绝写明原因', /T\+1/.test(t1.notes.join('')));

  // 缓冲：topK=3 + 缓冲 5 → 前 8 名都在保持区
  const keptScored = [
    ...scored.slice(0, 2).map((s, i) => ({ ...s, rank: i + 1 })),
    { symbol: 'C', score: 60, rank: 6, close: 10 },
    { symbol: 'X', score: 10, rank: 9, close: 10 },
  ];
  const kept = planOrders({
    targets: [], positions: [{ symbol: 'C', shares: 1000, price: 10, marketValue: 10000 }],
    mustSell: [], scored: keptScored, totalAssets: 100000, cash: 90000,
    cfg: normalizeCfg({ topK: 3, holdBuffer: 5 }), cannotSell: new Set(),
  });
  check('在保持区内的持仓不清（挡排名抖动）', kept.sells.length === 0, kept.notes);

  // 出保持区 → 清仓
  const cut = planOrders({
    targets: [], positions: [{ symbol: 'X', shares: 1000, price: 10, marketValue: 10000 }],
    mustSell: [], scored: keptScored, totalAssets: 100000, cash: 90000,
    cfg: normalizeCfg({ topK: 1, holdBuffer: 0 }), cannotSell: new Set(),
  });
  check('掉出保持区就清仓', cut.sells.length === 1 && cut.sells[0].symbol === 'X');
  check('清仓理由写明名次', /第 9 名/.test(cut.sells[0].why || ''), cut.sells[0] && cut.sells[0].why);

  // 非调仓日：只处理强制卖出，不动名次/目标
  const noReb = planOrders({
    targets: [{ symbol: 'B', weight: 40, price: 10, score: 80, rank: 2 }],
    positions: [{ symbol: 'C', shares: 1000, price: 10, marketValue: 10000 }],
    mustSell: [], scored, totalAssets: 100000, cash: 90000,
    cfg: normalizeCfg({ topK: 1, holdBuffer: 0 }), cannotSell: new Set(), rebalance: false,
  });
  check('非调仓日不因名次卖出', noReb.sells.length === 0);
  check('非调仓日也不新开仓', noReb.buys.length === 0);

  // 买入必须整手（100 股），且金额低于最小交易额不动
  const buy = planOrders({
    targets: [{ symbol: 'A', weight: 15, price: 10, score: 90, rank: 1 }],
    positions: [], mustSell: [], scored, totalAssets: 100000, cash: 90000,
    cfg: normalizeCfg({ minTradeAmount: 100, cashFloorPct: 10 }), cannotSell: new Set(),
  });
  check('新开仓按整手下单', buy.buys.length === 1 && buy.buys[0].shares % 100 === 0, buy.buys[0]);
  check('15% × 10 万 = 1.5 万元 → 1500 股', buy.buys[0].shares === 1500, buy.buys[0] && buy.buys[0].shares);
  check('买入带理由（界面要解释）', /目标权重/.test(buy.buys[0].why || ''));

  const tiny = planOrders({
    targets: [{ symbol: 'A', weight: 2, price: 100, score: 90, rank: 1 }],
    positions: [], mustSell: [], scored, totalAssets: 100000, cash: 90000,
    cfg: normalizeCfg({ minTradeAmount: 5000 }), cannotSell: new Set(),
  });
  check('2000 元 < 最小交易额 5000 → 不买', tiny.buys.length === 0);

  // 现金地板：可投额度被 "现金 − 地板" 卡住
  const floor = planOrders({
    targets: [{ symbol: 'A', weight: 70, price: 10, score: 90, rank: 1 }],
    positions: [], mustSell: [], scored, totalAssets: 100000, cash: 12000,
    cfg: normalizeCfg({ minTradeAmount: 100, cashFloorPct: 10 }), cannotSell: new Set(),
  });
  const spent = floor.buys.reduce((a, b) => a + b.shares * b.price, 0);
  check('买入金额 ≤ 现金 − 现金地板（1.2万 − 1万 = 2千）', spent <= 2000 + 1e-6, spent);
}

section('④ 执行层：backtest（不许有未来函数）');
{
  /* 造 6 只匀速上涨的标的，跑 60 个交易日。上涨趋势里策略应当有成交、权益曲线逐日推进。 */
  const candlesBySym = new Map();
  for (let k = 0; k < 6; k++) {
    candlesBySym.set(`S${k}`, makeCandles(70, 100, 0.5 + k * 0.2));
  }
  const r = backtest({ candlesBySym, cfg: normalizeCfg({ minScore: 0 }), initialCash: 100000 });
  check('回测跑通', r.ok === true, r.error);
  check('权益曲线长度 = 交易日数', r.equity.length === r.days && r.days > 0);
  check('每根权益都有日期和权益值', r.equity.every((e) => /^\d{4}-\d{2}-\d{2}$/.test(e.date) && Number.isFinite(e.equity)));
  check('回测出了成交', r.trades.length > 0);

  /* 未来函数检查：
     - 权益曲线必须从「第 27 个交易日」才开始（前 26 天是 MIN_BARS 预热，不出信号）
     - 第一笔成交只能落在第一天可出信号的那天（用当天开盘价成交，不许用当天收盘价反推） */
  const dayDates = makeCandles(70).map((c) => c.date);
  const firstSignalDay = dayDates[MIN_BARS];
  check('权益曲线从预热结束那天开始', r.equity[0].date === firstSignalDay, r.equity[0].date);
  check('交易日数 = 总日期数 − 预热根数', r.days === dayDates.length - MIN_BARS, { days: r.days, all: dayDates.length });
  check('第一笔成交不早于首个信号日（无未来函数）',
    !r.trades.length || r.trades[0].date >= firstSignalDay, r.trades[0] && r.trades[0].date);

  check('买卖方向只有 buy/sell', r.trades.every((t) => t.side === 'buy' || t.side === 'sell'));
  check('每笔成交有整手股数与正价格', r.trades.every((t) => t.shares > 0 && t.price > 0));

  const m = r.metrics;
  check('总收益与首末权益自洽',
    near(m.totalReturn, (r.equity[r.equity.length - 1].equity / r.equity[0].equity - 1) * 100, 0.02),
    { totalReturn: m.totalReturn, first: r.equity[0].equity, last: r.equity[r.equity.length - 1].equity });
  check('期末权益与最后一天权益一致', near(m.finalEquity, r.equity[r.equity.length - 1].equity, 0.01));
  check('初始资金原样带回', m.initialCash === 100000);
  check('平仓次数 = 卖出笔数', m.closes === r.trades.filter((t) => t.side === 'sell').length);
  check('赢+亏 = 平仓次数', m.wins + m.losses === m.closes, { wins: m.wins, losses: m.losses, closes: m.closes });
  check('最大回撤非负', m.maxDrawdown >= 0);
  check('波动率非负', m.volatility >= 0);
  check('回测区间有起止日期', /^\d{4}-\d{2}-\d{2}$/.test(r.from) && /^\d{4}-\d{2}-\d{2}$/.test(r.to));

  const tooShort = backtest({ candlesBySym: new Map([['S0', makeCandles(20)]]), cfg: DEFAULT_QUANT_CFG, initialCash: 100000 });
  check('K 线太少时明确报错而不是瞎跑', tooShort.ok === false && /太少/.test(tooShort.error || ''));

  const flat = new Map();
  for (let k = 0; k < 3; k++) {
    flat.set(`F${k}`, makeCandles(70).map((c) => ({ ...c, close: 100, open: 100, high: 101, low: 99 })));
  }
  const fr = backtest({ candlesBySym: flat, cfg: normalizeCfg({ minScore: 0 }), initialCash: 100000 });
  check('横盘不动时不做无意义换手（成交笔数很少）', fr.ok && fr.trades.length < 30, fr.trades && fr.trades.length);

  /* 回归：现金地板必须跟用户设置走。
     以前 lib/quant.js 里回测把 cashFloorPct 硬编码成 10，
     用户在设置页改成 0 或 40，回测结果一个字都不变（三档收益完全相同）。 */
  const wide = new Map();
  for (let k = 0; k < 8; k++) wide.set(`W${k}`, makeCandles(70, 100, 0.8 + k * 0.15));
  /* 要让地板真的绑定，目标仓位必须先超过「100% − 地板」：
     2 只 × 单票上限 60% + investBaseFrac 1 → 首日目标约 58%，floor 50 才卡得住（可投只剩 5 万）。 */
  const tight = { minScore: 0, investBaseFrac: 1, maxSinglePct: 60, topK: 2 };
  const f0 = backtest({ candlesBySym: wide, cfg: normalizeCfg({ ...tight, cashFloorPct: 0 }), initialCash: 100000 });
  const f50 = backtest({ candlesBySym: wide, cfg: normalizeCfg({ ...tight, cashFloorPct: 50 }), initialCash: 100000 });
  check('现金地板 0 与 50 的回测结果必须不同（参数真的生效）',
    f0.ok && f50.ok && f0.metrics.finalEquity !== f50.metrics.finalEquity,
    { f0: f0.metrics.finalEquity, f50: f50.metrics.finalEquity });
  check('现金地板越高、期末权益越低（留的现金不参与上涨）',
    f50.metrics.finalEquity < f0.metrics.finalEquity,
    { f0: f0.metrics.finalEquity, f50: f50.metrics.finalEquity });

  /* 回归：回测必须建模单日买入笔数上限。
     以前回测完全不限笔数，可以一天开无限笔，「把笔数调小」在回测里毫无反应。 */
  const cap1 = backtest({
    candlesBySym: wide,
    cfg: normalizeCfg({ minScore: 0, maxBuysPerDay: 1, rebalanceBuys: 1 }),
    initialCash: 100000,
  });
  const buyPerDay = new Map();
  for (const t of cap1.trades) {
    if (t.side !== 'buy') continue;
    buyPerDay.set(t.date, (buyPerDay.get(t.date) || 0) + 1);
  }
  const maxPerDay = Math.max(0, ...buyPerDay.values());
  check('单日买入上限 = 1 时回测一天最多买 1 笔', cap1.ok && maxPerDay <= 1, { maxPerDay });
  check('被笔数上限挡掉时要有记录', cap1.ok && cap1.metrics.cappedBuys > 0, cap1.metrics && cap1.metrics.cappedBuys);
  check('挡掉的明细带日期与标的', cap1.cappedBuys.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date) && !!x.symbol));
}

section('一致性：常量与默认值');
{
  check('MIN_BARS = 26（20 日均线 + 缓冲）', MIN_BARS === 26);
  check('默认权重覆盖全部因子',
    Object.keys(FACTOR_DEFS).every((k) => Number(DEFAULT_WEIGHTS[k]) > 0));
  check('默认权重里有 8 个因子', Object.keys(DEFAULT_WEIGHTS).length === 8);
  check('默认参数 topK=3 / minScore=55 / 止损 −8',
    DEFAULT_QUANT_CFG.topK === 3 && DEFAULT_QUANT_CFG.minScore === 55 && DEFAULT_QUANT_CFG.stopLossPct === -8);
  check('默认参数允许调仓周期 5 个交易日', DEFAULT_QUANT_CFG.rebalanceEvery === 5);
  check('每个因子都有 label 与 unit（界面要显示）',
    Object.values(FACTOR_DEFS).every((d) => typeof d.label === 'string' && typeof d.unit === 'string'));
}

section('候选池：内置 DEFAULT_UNIVERSE');
{
  check('默认范围是「随机」（旧配置缺 scope 时按随机处理）', normalizeCfg({}).scope === 'random');
  check('显式 watch 才会回到「只用自选」', normalizeCfg({ scope: 'watch' }).scope === 'watch');
  // 老配置里 usePool:false 曾经表示「只用自选」，升级不该悄悄改掉用户原来的行为
  check('旧配置 usePool:false 仍映射成 watch', normalizeCfg({ usePool: false }).scope === 'watch');
  check('非法 scope 值回落成 random', normalizeCfg({ scope: '乱写' }).scope === 'random');
  check('随机抽取只数夹在 3~40', normalizeCfg({ randomPick: 999 }).randomPick === 40
    && normalizeCfg({ randomPick: 1 }).randomPick === 3);
  check('同类去重默认开', normalizeCfg({}).dedupeTag === true);
  check('内置池至少 20 只（少于 20 只百分位排名没有意义）', DEFAULT_UNIVERSE.length >= 20, DEFAULT_UNIVERSE.length);
  check('内置池不超过池子上限 40 只', DEFAULT_UNIVERSE.length <= 40, DEFAULT_UNIVERSE.length);
  check('内置池没有重复代码', new Set(DEFAULT_UNIVERSE).size === DEFAULT_UNIVERSE.length);
  check('全是带市场前缀的合法代码', DEFAULT_UNIVERSE.every((s) => /^(sh|sz)\d{6}$/.test(s)));
  // 名字写死在代码里会随基金改名过期，所以池子只存代码，名字由行情接口回填
  check('池子里存的是代码不是中文名', DEFAULT_UNIVERSE.every((s) => typeof s === 'string'));
  // 宽基 / 商品债 / 行业 三类都要有，否则相关性太高，分散是假的
  const broad = ['sh510300', 'sh510500', 'sh510050', 'sz159915', 'sh512100', 'sh510880'];
  const commodity = ['sh518880', 'sh511260', 'sh511380', 'sh513100', 'sh513500'];
  const industry = ['sh512880', 'sh512800', 'sh512660', 'sh512170', 'sh512480', 'sh515220'];
  check('覆盖宽基', broad.every((s) => DEFAULT_UNIVERSE.includes(s)));
  check('覆盖商品 / 债券 / 海外', commodity.every((s) => DEFAULT_UNIVERSE.includes(s)));
  check('覆盖行业', industry.every((s) => DEFAULT_UNIVERSE.includes(s)));
  // 池子合并后不能超过 40（宿主 slice(0,40)），否则尾部会被静默截掉
  check('内置池 + 常见自选仍在上限内', DEFAULT_UNIVERSE.length + 7 <= 40, DEFAULT_UNIVERSE.length + 7);
}

section('品类标签：同一底层资产只算一类');
{
  // 用户 2026-12-10 的原话：不能出现两只黄金 ETF
  check('两只黄金 ETF 同标签', etfTag('sh518880', '黄金ETF华安') === etfTag('sh518660', '黄金ETF工银'));
  check('黄金标签是「黄金」', etfTag('sh518880', '') === '黄金');
  check('同类不同管理人也判得出（只有名字）', etfTag('sh999999', '黄金ETF工银') === '黄金');
  check('医药 / 医疗 归一', etfTag('sz159929', '医药ETF') === etfTag('sh512170', '医疗ETF华宝'));
  check('纳指 / 纳斯达克 归一', etfTag('sh999998', '纳斯达克ETF') === etfTag('sh513100', '纳指ETF'));
  check('沪深300 与 中证500 不算同类', etfTag('sh510300', '') !== etfTag('sh510500', ''));
  check('空名字不炸', etfTag('', '') === '');
  check('内置池每只都有品类', DEFAULT_UNIVERSE.every((s) => etfTag(s, '') !== ''));
  // 去重的前提是「不同品类的数量 ≥ topK 的上限」，否则 topK 会被品类卡死
  const tags = new Set(DEFAULT_UNIVERSE.map((s) => etfTag(s, '')));
  check('内置池的品类数不少于 15', tags.size >= 15, tags.size);

  /* 真跑一遍 targetWeights：造 6 只票，其中 2 只黄金、2 只医疗，
     topK=3 的正确结果是「3 个不同品类」，而不是「分数最高的 3 只」 */
  const mk = (symbol, name, score) => ({ symbol, name, score, rank: 0, close: 1, tag: etfTag(symbol, name) });
  const scored = [
    mk('sh518880', '黄金ETF华安', 90),
    mk('sh518660', '黄金ETF工银', 88),
    mk('sh512170', '医疗ETF华宝', 86),
    mk('sh512171', '医疗ETF易方达', 85),
    mk('sh515050', '通信ETF华夏', 70),
    mk('sh510300', '沪深300ETF华泰柏瑞', 60),
  ];
  const cfg = { topK: 3, minScore: 50, maxSinglePct: 100, maxInvestPct: 100, investBaseFrac: 1 };
  const detail = targetWeightsDetail(scored, cfg);
  const got = detail.targets.map((t) => t.symbol);
  check('同类去重后目标里没有两只黄金', !(got.includes('sh518880') && got.includes('sh518660')), got.join(','));
  check('同类去重后目标里没有两只医疗', !(got.includes('sh512170') && got.includes('sh512171')), got.join(','));
  check('去重后仍凑满 topK=3 只', got.length === 3, got.join(','));
  check('目标里品类两两不同', new Set(detail.targets.map((t) => t.tag)).size === detail.targets.length);
  check('高分的那只黄金留下（先到先得按分数）', got.includes('sh518880'), got.join(','));
  check('被挡掉的同类要报出来', detail.skipped.length === 2
    && detail.skipped.every((x) => /同类/.test(x.why)), JSON.stringify(detail.skipped.map((x) => x.symbol)));
  check('关掉去重就按纯分数取', targetWeights(scored, { ...cfg, dedupeTag: false }).length === 3
    && targetWeights(scored, { ...cfg, dedupeTag: false }).some((t) => t.symbol === 'sh518660'));
}

section('AI overlay：否决理由可回放');
{
  const dk = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const old = '20200101';
  // 老格式（纯 symbol 数组）必须继续兼容：AI 老提示词还在吐这种
const legacy = normalizeOverlay({ enabled: true, day: dk, veto: ['sh600519', 'sz000001', 'sh600000'] });
  /* 真事故：day 为空时 fresh 被算成 ''，enabled 于是返回 ''（字符串假值），
     前端 `enabled === false` 判不出来。归一化结果必须是真布尔。 */
  const empty = normalizeOverlay(null);
  check('空 overlay 的 enabled 是布尔 false（不是空字符串）',
    empty.enabled === false && typeof empty.enabled === 'boolean', empty.enabled);
  check('空 overlay 的 day 是空字符串', empty.day === '', empty.day);
  check('字符串否决照样收', legacy.veto.length === 2, legacy.veto);
  check('否决最多 2 只', legacy.veto.join(',') === 'sh600519,sz000001', legacy.veto);
  check('没有理由时 vetoReasons 是空数组', Array.isArray(legacy.vetoReasons) && legacy.vetoReasons.length === 0);

  // 新格式：对象带理由，复盘时要能原样读回来
  const withReason = normalizeOverlay({
    enabled: true, day: dk,
    veto: [{ symbol: 'sh600519', reason: '日线破位' }, { symbol: 'sz000001', reason: '量能萎缩' }],
  });
  check('对象否决的 symbol 被提到 veto 里', withReason.veto.join(',') === 'sh600519,sz000001', withReason.veto);
  check('理由按 symbol 记进 vetoReasons', withReason.vetoReasons.length === 2
    && withReason.vetoReasons[0].symbol === 'sh600519' && withReason.vetoReasons[0].reason === '日线破位', withReason.vetoReasons);
  check('重复的 symbol 只留一次', normalizeOverlay({ enabled: true, day: dk, veto: ['sh600519', 'sh600519'] }).veto.length === 1);
  check('理由超过 80 字被截断',
    normalizeOverlay({ enabled: true, day: dk, veto: [{ symbol: 'sh600519', reason: 'x'.repeat(200) }] }).vetoReasons[0].reason.length === 80);
  check('空理由不进 vetoReasons',
    normalizeOverlay({ enabled: true, day: dk, veto: [{ symbol: 'sh600519' }] }).vetoReasons.length === 0);
  const expired = normalizeOverlay({ enabled: true, day: old, veto: [{ symbol: 'sh600519', reason: 'x' }] });
  check('隔天的意见整份失效（理由也不留）', expired.enabled === false && expired.veto.length === 0 && expired.vetoReasons.length === 0);
  check('坏输入不炸', normalizeOverlay(null).veto.length === 0 && normalizeOverlay({ veto: 'oops' }).vetoReasons.length === 0);
}

section('次日复盘三指标：reviewMetrics');
{
  /* 手算夹具：5 只票按分数降序，次日收益也降序 → 胜率 3/5、均收益 1.2%、
     分档每档 1 只、单调成立、等级相关 +1 */
  const rows = [
    { symbol: 'a', score: 90, ret: 5 },
    { symbol: 'b', score: 80, ret: 3 },
    { symbol: 'c', score: 70, ret: 1 },
    { symbol: 'd', score: 60, ret: -1 },
    { symbol: 'e', score: 50, ret: -2 },
  ];
  const m = reviewMetrics(rows, 0.5);
  check('样本数 5', m.count === 5, m.count);
  check('胜率 60%（3 胜 2 负）', near(m.winRate, 60, 1e-9), m.winRate);
  check('等权次日收益 1.2%', near(m.avgRet, 1.2, 1e-9), m.avgRet);
  check('超额 = 1.2 − 0.5 = 0.7', near(m.excess, 0.7, 1e-9), m.excess);
  check('分 5 档且每档 1 只', m.quintiles.length === 5 && m.quintiles.every((q) => q.count === 1), m.quintiles);
  check('第 1 档均收益 5%', near(m.quintiles[0].avgRet, 5, 1e-9), m.quintiles[0]);
  check('档均收益单调递减', m.monotonic === true);
  check('等级相关 +1（分高=更赚）', near(m.rankCorr, 1, 1e-9), m.rankCorr);

  // 收益反过来：分越高越亏 → 单调不成立、相关 −1
  const inv = reviewMetrics(rows.map((r) => ({ ...r, ret: -r.ret })));
  check('收益反向时单调不成立', inv.monotonic === false, inv.quintiles.map((q) => q.avgRet));
  check('收益反向时等级相关 −1', near(inv.rankCorr, -1, 1e-9), inv.rankCorr);
  check('没给基准时超额为 null', inv.excess === null && inv.benchmark === null);
  check('收益反向时胜率 40%', near(inv.winRate, 40, 1e-9), inv.winRate);

  // 边界：空样本 / 样本不足 5 只 / 缺 ret 的行 / 平局
  const empty = reviewMetrics([]);
  check('空样本给 0 条并说明原因', empty.count === 0 && empty.winRate === null && /没有/.test(empty.note), empty.note);
  const few = reviewMetrics(rows.slice(0, 4));
  check('不足 5 只不给分档（但胜率照算）', few.quintiles.length === 0 && few.monotonic === null && few.winRate === 75, few);
  const dirty = reviewMetrics([...rows, { symbol: 'x', score: 10 }, { symbol: 'y', score: 5, ret: null }]);
  check('缺 ret 的行被剔掉', dirty.count === 5, dirty.count);
  const tied = reviewMetrics([
    { symbol: 'a', score: 80, ret: 2 }, { symbol: 'b', score: 80, ret: 2 },
    { symbol: 'c', score: 80, ret: 2 }, { symbol: 'd', score: 80, ret: 2 },
    { symbol: 'e', score: 80, ret: 2 },
  ]);
  check('全同分同收益时相关给 0 或不给（不出现 NaN）', tied.rankCorr === 0 || tied.rankCorr === null, tied.rankCorr);
  check('全同分时单调成立（相等也算非递增）', tied.monotonic === true, tied.quintiles.map((q) => q.avgRet));
}

section('随机范围：按日期种子抽池');
{
  const a = pickRandomUniverse(DEFAULT_UNIVERSE, 14, '20261210');
  const b = pickRandomUniverse(DEFAULT_UNIVERSE, 14, '20261210');
  const c = pickRandomUniverse(DEFAULT_UNIVERSE, 14, '20261211');
  check('抽出来的是 14 只', a.length === 14, a.length);
  check('同一天重算拿到同一批（排名才可比）', JSON.stringify(a) === JSON.stringify(b));
  check('换一天会换一批', JSON.stringify(a) !== JSON.stringify(c), c.join(','));
  check('抽出来的都在内置池里', a.every((s) => DEFAULT_UNIVERSE.includes(s)));
  check('不重复', new Set(a).size === a.length);
  check('超过池子大小时给全池', pickRandomUniverse(DEFAULT_UNIVERSE, 999, 'x').length === DEFAULT_UNIVERSE.length);
  check('空池不炸', pickRandomUniverse([], 5, 'x').length === 0);
  // 随机不是为了随机而随机：14 只里品类要够多，否则 topK 会被同质化品种占满
  const uniq = new Set(a.map((s) => etfTag(s, ''))).size;
  check('抽到 14 只里至少 10 个不同品类', uniq >= 10, uniq);
}

section('调仓日：按交易日计，旧版「空调仓日」不算数');
{
  check('12-10(四)→12-15(二) 过了 3 个交易日', tradingDaysBetween('20261210', '20261215') === 3, tradingDaysBetween('20261210', '20261215'));
  check('跨周末：周五 12-18→周一 12-21 只算 1 个交易日', tradingDaysBetween('20261218', '20261221') === 1, tradingDaysBetween('20261218', '20261221'));
  check('同一天过 0 个交易日', tradingDaysBetween('20261215', '20261215') === 0);
  check('反向或非法日期返回 0', tradingDaysBetween('20261215', '20261210') === 0 && tradingDaysBetween('bad', '20261215') === 0);

  const a = rebalanceSchedule({ lastRun: '20261210', every: 5, today: '20261215', hasTrades: true });
  check('12-15 只过了 3/5 个交易日 → 还不是调仓日', a.due === false && a.days === 3, a);
  check('下次调仓是 12-17（第 5 个交易日）', a.next === '20261217', a.next);
  const b = rebalanceSchedule({ lastRun: '20261210', every: 5, today: '20261216', hasTrades: true });
  check('12-16 过了 4 个交易日 → 仍不到', b.due === false && b.days === 4, b);
  const c = rebalanceSchedule({ lastRun: '20261210', every: 5, today: '20261217', hasTrades: true });
  check('12-17 满 5 个交易日 → 到调仓日', c.due === true && c.days === 5 && c.next === '20261217', c);
  const old = rebalanceSchedule({ lastRun: '20261214', every: 5, today: '20261221', hasTrades: true });
  check('旧公式 7×0.7=4.9<5 会拖到周二；新规则 12-21 满 5 个交易日就算到期', old.due === true && old.days === 5, old);

  const none = rebalanceSchedule({ lastRun: '', every: 5, today: '20261215' });
  check('从没调过仓 → 今天就是调仓日', none.due === true && none.days === null && none.lastRun === '' && none.stale === '', none);
  const stale = rebalanceSchedule({ lastRun: '20261210', every: 5, today: '20261215', hasTrades: false });
  check('lastRun 那天 0 笔量化成交 → 脏数据作废，按没调过仓处理', stale.due === true && stale.lastRun === '' && stale.stale === '20261210', stale);
  const same = rebalanceSchedule({ lastRun: '20261215', every: 5, today: '20261215', hasTrades: true });
  check('当天刚调完 → 不是调仓日，下次 12-22', same.due === false && same.days === 0 && same.next === '20261222', same);
  const one = rebalanceSchedule({ lastRun: '20261215', every: 1, today: '20261216', hasTrades: true });
  check('间隔 1 个交易日：隔一天就到', one.due === true, one);
  const wk = rebalanceSchedule({ lastRun: '20261218', every: 1, today: '20261220', hasTrades: true });
  check('周末不计：周五调完到周日还没过 1 个交易日，下次是周一', wk.due === false && wk.next === '20261221', wk);
  const clamped = rebalanceSchedule({ lastRun: '', every: 99, today: '20261215' });
  check('间隔夹到 1~60，非法值按默认 5', clamped.every === 60 && rebalanceSchedule({ lastRun: '', every: 'x', today: '20261215' }).every === 5, clamped.every);
  const badToday = rebalanceSchedule({ lastRun: '', every: 5, today: '2026x' });
  check('today 非法回退真实日期且不炸', badToday.due === true && /^\d{8}$/.test(badToday.next), badToday);
}

console.log(`\n==== 通过 ${pass} / 失败 ${fail} ====`);
if (fail) {
  console.log('失败项：');
  for (const f of failures) console.log('  - ' + f);
  process.exitCode = 1;
}
