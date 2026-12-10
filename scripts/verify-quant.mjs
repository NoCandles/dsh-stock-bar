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
  DEFAULT_QUANT_CFG, normalizeCfg,
  riskState, checkBuy, targetWeights, exitSignal, planOrders,
  backtest,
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
  check('分数高者权重更大', w[0].weight > w[1].weight && w[1].weight > w[2].weight);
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

console.log(`\n==== 通过 ${pass} / 失败 ${fail} ====`);
if (fail) {
  console.log('失败项：');
  for (const f of failures) console.log('  - ' + f);
  process.exitCode = 1;
}
