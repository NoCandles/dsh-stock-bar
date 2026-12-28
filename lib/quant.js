/**
 * dsh-stock-bar / lib/quant.js —— 量化策略内核（纯函数，无 IO）
 *
 * 为什么单独成层：策略要可信，就必须能回测；而回测要可信，回测和模拟盘就必须是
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
 * 内置候选池：31 只主流 ETF，覆盖宽基 / 行业 / 商品 / 债券 / 海外。
 *
 * 为什么必须内置：打分是「在这批标的里做横截面百分位」，只有 7 只自选时
 * 第 1 名和第 7 名的差距是人为的，换个池子整体就翻过来，跨日完全不可比。
 * 30 只上下才有统计意义（2026-12-10 真实池子只有 7 只，排名等于自选排序）。
 *
 * 选股口径：① 全部有连续 400 根以上日 K ② 一手 100 份不超过 2000 元
 * ③ 覆盖不同风险源（不是 10 只科技 ETF 互相重复）。
 * 这里只放代码；中文名由行情接口回填，写死名字会随基金改名过期。
 */
export const DEFAULT_UNIVERSE = [
  // 宽基（大盘 / 中小盘 / 风格）
  'sh510300', // 沪深300
  'sh510500', // 中证500
  'sh510050', // 上证50
  'sh588000', // 科创50
  'sz159915', // 创业板
  'sh512100', // 中证1000
  'sh510880', // 红利
  // 商品 / 债券 / 海外（和 A 股行业相关性低，是分散的主力）
  'sh518880', // 黄金
  'sh513100', // 纳指
  'sh513500', // 标普500
  'sh511260', // 十年国债
  'sh511380', // 可转债
  'sh513050', // 中概互联网
  // 行业（互不重叠的风险源）
  'sh512880', // 证券
  'sh512800', // 银行
  'sh512660', // 军工
  'sh512690', // 酒
  'sh512170', // 医疗
  'sh515030', // 新能源车
  'sh515790', // 光伏
  'sh512480', // 半导体
  'sh515000', // 科技
  'sh516160', // 新能源
  'sh512400', // 有色金属
  'sh516950', // 基建
  'sz159611', // 电力
  'sh515050', // 通信
  'sh562360', // 机器人
  'sh512200', // 房地产
  'sh512980', // 传媒
  'sh515220', // 煤炭
];

/**
 * 品类标签：用来避免「同一种资产买两份」。
 * 2026-12-10 实测：自选里有 黄金ETF华安(518880) 和 黄金ETF工银(518660)，
 * 打分时两只都靠前，topK 会把它们一起收进来——看起来分散，实际是同一个黄金仓位翻倍。
 * 标签口径「同一底层资产」：黄金/纳指/沪深300 各算一类，沪深300 和中证500 不算同类。
 *
 * 值统一写成中文基准名（不是 gold/hs300 这种短码），因为自选里的票没有静态表可查，
 * 只能从名字反推：名字去掉「ETF/LOF/联接/基金 + 后面带的管理人」就是基准名。
 * 「黄金ETF工银」→「黄金」，和表里 sh518880 的值对得上，才会被判为同类。
 */
export const ETF_TAG = {
  sh510300: '沪深300', sh510500: '中证500', sh510050: '上证50', sh588000: '科创50',
  sz159915: '创业板', sh512100: '中证1000', sh510880: '红利',
  sh518880: '黄金', sh513100: '纳指', sh513500: '标普500', sh511260: '十年国债',
  sh511380: '可转债', sh513050: '中概互联网',
  sh512880: '证券', sh512800: '银行', sh512660: '军工', sh512690: '酒',
  sh512170: '医疗', sh515030: '新能源车', sh515790: '光伏', sh512480: '半导体',
  sh515000: '科技', sh516160: '新能源', sh512400: '有色金属', sh516950: '基建',
  sz159611: '电力', sh515050: '通信', sh562360: '机器人', sh512200: '房地产',
  sh512980: '传媒', sh515220: '煤炭',
};

/** 名字同义词归一：不归的话「医药ETF」和「医疗ETF」会被当成两类，去重形同虚设 */
const TAG_ALIAS = {
  医药: '医疗', 生物医药: '医疗', 创新药: '医疗',
  纳斯达克: '纳指', 中概互联: '中概互联网', 标普: '标普500',
};

/**
 * 反推一只票的品类。表里有的直接用表值（不依赖行情回填的名字，接口挂了也判得准）；
 * 表里没有的（用户自己的自选/持仓）从名字里剥：去掉 ETF/LOF/基金 之后的管理人后缀。
 */
export function etfTag(symbol, name) {
  const sym = String(symbol || '').trim();
  if (sym && ETF_TAG[sym]) return ETF_TAG[sym];
  let s = String(name || '').trim();
  if (!s) return '';
  // 「通信ETF华夏」→「通信」；「黄金ETF」→「黄金」；「沪深300ETF华泰柏瑞」→「沪深300」
  s = s.replace(/(ETF|etf|LOF|lof|联接|基金).*$/, '').trim();
  s = s.replace(/[（(].*?[)）]/g, '').trim();
  return TAG_ALIAS[s] || s;
}

/** 把字符串散成一个稳定的数：同一天同一只票永远得到同一个值（不能用 Math.random，否则每次重算都换池） */
function seedHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

/**
 * 「随机」范围：从内置池里抽 count 只。
 * 种子取日期键（YYYYMMDD）：同一天里反复重算拿到的是同一批，排名才可比、决策才不抖；
 * 换一天自然换一批，等于每天扫一片不同的 ETF。
 */
export function pickRandomUniverse(pool, count, seed) {
  const arr = [...new Set((Array.isArray(pool) ? pool : []).filter(Boolean))];
  if (!arr.length) return [];
  const n = Math.min(Math.max(1, Math.round(Number(count) || 1)), arr.length);
  return arr
    .map((sym, i) => ({ sym, k: seedHash(`${seed || ''}|${sym}|${i}`) }))
    .sort((a, b) => a.k - b.k)
    .slice(0, n)
    .map((x) => x.sym);
}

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

/** 默认权重（合计 103，不要求正好 100，内部会归一化；2026-12-28 按用户 quant-desk 配置对齐） */
export const DEFAULT_WEIGHTS = {
  trend: 23, maAlign: 10, mom5: 15, mom20: 10,
  vol: 10, pullback: 10, rsiFit: 10, lowVola: 15,
};

/**
 * 每个因子权重的可调范围（2026-12-28 用户确认「按因子分别给上下限」）。
 * 面板输入框用这个范围做 min/max 提示；保存/读取时 normalizeCfg 也按同一张表钳位，
 * 所以手改配置或旧数据里的越界值不会绕过界面进入打分。
 */
export const WEIGHT_BOUNDS = {
  trend: [0, 40], maAlign: [0, 25], mom5: [0, 30], mom20: [0, 25],
  vol: [0, 25], pullback: [0, 25], rsiFit: [0, 25], lowVola: [0, 30],
};

/** 单个因子权重的合法值：不是数字就回默认值，越界钳到该因子的下限/上限，保留两位小数 */
export function weightValue(k, raw) {
  const b = WEIGHT_BOUNDS[k] || [0, 100];
  const n = num(raw);
  const v = n == null ? (num(DEFAULT_WEIGHTS[k]) ?? b[0]) : n;
  return Math.round(clamp(v, b[0], b[1]) * 100) / 100;
}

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
 * @param {object} opts    { end, minFactorCoverage }
 *                         end 覆盖「已收 K 线根数」；缺省用 candles.length。
 *                         minFactorCoverage：因子覆盖率（该标的实际算得出的因子权重 / 启用因子权重）
 *                         低于该值直接不进入打分，避免缺量/新股带着残缺指标混进排名；缺省 0（不过滤）。
 * @returns {Array} 按 score 降序：{symbol,name,score,rank,factors,parts,close}
 */
export function scoreUniverse(rows, weights, opts = {}) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && r.symbol);
  const w = { ...DEFAULT_WEIGHTS, ...(weights || {}) };
  const keys = Object.keys(FACTOR_DEFS).filter((k) => Number(w[k]) > 0);
  const minCoverage = opts.minFactorCoverage == null ? 0 : clamp(Number(opts.minFactorCoverage) || 0, 0, 1);
  const enabledWeight = keys.reduce((a, k) => a + Number(w[k]), 0);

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
    /* 分母用 used（该标的**实际算得出来**的因子权重之和），不能用全部启用因子的权重和。
       否则新股/停牌无量这类缺因子的标的，缺掉的那部分权重被当成 0 分计入，
       分数被系统性压低（实测压 7.94 分），排名错位。 */
    const score = used > 0 ? (acc / used) * 100 : 0;
    /* 因子覆盖率：该标的算得出的因子权重 / 启用的因子总权重。缺因子的票即使排名靠前也
       不该带着半份指标进入组合——低于门槛直接剔除（quant-desk 同款，默认 0.6）。 */
    const coverage = enabledWeight > 0 ? used / enabledWeight : 0;
    if (minCoverage > 0 && coverage + 1e-9 < minCoverage) return null;
    return {
      symbol: p.row.symbol,
      name: p.row.name || p.row.symbol,
      /* 品类：组合层据此保证同一底层资产只进一只（黄金/纳指/沪深300…），
         界面也用它提示「这只和已选的那只是同一类」 */
      tag: etfTag(p.row.symbol, p.row.name),
      score: round(score, 2),
      factors: p.f,
      parts,
      close: num(p.row.price) || p.f.close,
      barsUsed: p.f.bars,
      factorCoverage: round(coverage, 3),
    };
  }).filter(Boolean);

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

/* ---------- 日内时点（HH:MM，北京）：v1.16.8 开盘观察期 / 尾盘兜底用的时钟解析 ---------- */

/** 'HH:MM'（允许一位小时，如 '9:30'）→ 当天分钟数；不合法返回 null */
export function parseClock(v) {
  const m = /^\s*(\d{1,2}):(\d{1,2})\s*$/.exec(String(v == null ? '' : v));
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}

/** 分钟数 → 'HH:MM' */
export function clockText(min) {
  const v = Math.max(0, Math.min(23 * 60 + 59, Math.round(Number(min) || 0)));
  return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
}

/** 时点归一化：合法值保留（规范成 HH:MM），否则回落 fallback；极端值钳到 09:30~15:00 交易时段 */
export function normalizeClock(v, fallback) {
  const n = parseClock(v);
  const f = parseClock(fallback);
  const mins = n != null ? n : (f != null ? f : 10 * 60 + 30);
  return clockText(clamp(mins, 9 * 60 + 30, 15 * 60));
}

/** 量化策略默认参数。全部可在设置里改；改完必须能跑回测验证。 */
export const DEFAULT_QUANT_CFG = {
  enabled: false,
  weights: { ...DEFAULT_WEIGHTS },
  topK: 10,              // 只买评分前 K 名
  minScore: 70,          // 低于这个分数不买（0~100）
  exitScore: 50,         // 持仓评分跌破这个就卖（换仓/走弱）
  maxSinglePct: 25,      // 单票上限（占总资产 %）
  maxInvestPct: 80,      // 总仓位上限（%）
  maxBuysPerDay: 3,      // 单日最多新开几笔（普通日）
  rebalanceBuys: 6,      // 调仓日单独给一笔额度：一次正常调仓常要 3~5 笔，3 笔会自己卡自己
  investBaseFrac: 0.7,   // 目标仓位下限系数：investPct = maxInvestPct*(baseFrac + (1-baseFrac)*conf)
                         // 以前是 0.4，导致"评分刚过线"时目标仓位只有上限的 40%，
                         // 实际持仓却被 AI 顶到 76%，一放行就要一次性砍半仓
  stopLossPct: -5,       // 单票止损（%）；0=关闭
  trailPct: 10,          // 从持有期最高价回落这么多就卖（%）
  /* 分批减仓（v1.16.7）：风控卖出不再一把清仓——每次只卖可卖股数的 exitCutPct%，
     且至少留 100 股底仓；同一只减过一次后，要比上次减仓价再跌 exitStepPct% 才减下一次；
     最多减 exitMaxTimes 次。exitCutPct=0 表示只提示不下单。 */
  exitCutPct: 30,        // 每次风控减仓卖多少（%）
  exitStepPct: 8,        // 再减一次的步长（相对上次减仓价，%）
  exitMaxTimes: 3,       // 同一只最多自动减几次（之后默认清掉剩余，见 exitFinalClear）
  exitFinalClear: true,  // 减到上限/不足一手时若信号仍成立，清掉全部可卖股数（含零股）
  /* 日内时点 + 量能闸门（v1.16.8）：止损不是任何时刻都能卖，也不是任何量都该卖。
     exitStartTime  —— 开盘观察期到几点结束（HH:MM，北京）：此前量化不下任何单（卖和买都等），
                       开盘低开触发的止损，10:30 后价格若拉回止损线上方，信号自然不成立，
                       避免「一开盘就砍在最低点」。
     exitVolRatioMin —— 观察期过后，风控减仓（止损/追止/掉队）还要求量比 ≥ 这个数才卖：
                       放量下跌才卖，缩量先等；量比缺失（null）不当理由拦单；设 0 = 不看量。
     exitForceTime  —— 尾盘兜底：到这个点（HH:MM）仍触发风控就按分批规则减，不再看量；
                       否则一路缩量阴跌到收盘，止损永远不执行。
     时点不合法回落默认值；exitForceTime 早于 exitStartTime 时按 exitStartTime 处理。
     把 exitStartTime 设成 09:30 且 exitVolRatioMin 设成 0 就等于关掉闸门。 */
  exitStartTime: '10:30',
  exitVolRatioMin: 1,
  exitForceTime: '14:30',
  maxDrawdownPct: 0,     // 组合从权益高点回撤超过这个就熔断：当日只卖不买；0=关闭
  /* 智能调仓（quant-desk 同款）：固定周期没到也可以因「评分差」提前调仓，但必须同时满足
     冷静期（距上次真实成交 ≥ smartCooldownDays 个交易日）与分数差（未持有前 topK 最强挑战者
     的分数比最弱持仓高出 ≥ smartScoreGap）；提前调仓当天只卖不买。 */
  rebalanceMode: 'fixed',   // fixed=按周期；smart=周期未到也可因评分差提前调仓
  smartCooldownDays: 3,     // 智能调仓冷静期（交易日）
  smartScoreGap: 8,         // 智能调仓阈值：评分差 ≥ 此值才提前调仓
  minUniverseSize: 5,       // 小样本门槛：有限分数的候选少于该数量时不开新仓/不调仓
  minFactorCoverage: 0.6,   // 因子覆盖度：可用权重/启用权重低于该值的标的不进入打分
  limitPct: 10,             // 回测涨跌停幅度（%）；ETF/科创板等按品种覆盖；0=不启用涨跌停闸门
  rebalanceBand: 5,      // 目标权重偏离超过几个百分点才调（防止天天来回刷手续费）
  minTradeAmount: 1000,  // 单笔低于这个金额不调（元）
  holdBuffer: 2,         // 缓冲名次：持仓跌到 topK+holdBuffer 之外才清（挡住排名抖动）
  minHoldDays: 3,        // 最短持有天数，到期前不因换仓卖出（止损不受此限）
  rebalanceEvery: 5,     // 调仓周期（交易日）：只在第 1/6/11… 天重排，其余日只管止损
  /* 选股范围（只有两档，别的都不是「范围」问题）：
     watch  —— 自选 + 持仓：就在自己盯的票里挑，缺点是横截面太小，排名等于自选排序
     random —— 从内置 DEFAULT_UNIVERSE 里随机抽 randomPick 只 + 持仓：每天换一片，
               覆盖自己没盯过的品种；同一天内固定（按日期做种子），排名才能比较 */
  scope: 'random',
  randomPick: 14,        // random 范围一次抽几只（内置池 31 只里抽）
  dedupeTag: true,       // 同一底层资产只留一只（黄金ETF华安/工银不会同时进 topK）
  universe: [],          // 额外候选池：强制并进范围，不参与随机
  feeBps: 2.5,           // 佣金（万分之几）
  minFee: 5,             // 最低佣金（元）
  slipBps: 5,            // 回测滑点（万分之几）
  cashFloorPct: 10,      // 现金地板（%，与设置页共用同一口径）
  lastRun: '',           // 上次调仓日 YYYYMMDD（执行层节流用，不是策略参数）
};

export function normalizeCfg(cfg) {
  /* src 是「用户真正存下来的那份配置」，c 是并了默认值的。
     scope 必须看 src：c.scope 永远有默认值，用它就分不清「用户没说」和「用户说了 random」，
     老配置的 usePool:false 会被默认值盖掉。 */
  const src = cfg || {};
  const c = { ...DEFAULT_QUANT_CFG, ...src };
  /* 缺省/空串/非数字一律回落 DEFAULT_QUANT_CFG，不在各处散写魔法数字：
     例如 exitCutPct 的默认值只有一处（DEFAULT_QUANT_CFG），改默认不用再翻十个 if。 */
  const pick = (k) => {
    const v = c[k];
    return v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : DEFAULT_QUANT_CFG[k];
  };
  const out = {
    enabled: c.enabled === true,
    weights: {},
    topK: Math.round(clamp(c.topK, 1, 10)),
    minScore: clamp(c.minScore, 0, 100),
    exitScore: clamp(c.exitScore, 0, 100),
    maxSinglePct: clamp(c.maxSinglePct, 1, 100),
    maxInvestPct: clamp(c.maxInvestPct, 1, 100),
    maxBuysPerDay: Math.round(clamp(c.maxBuysPerDay, 1, 20)),
    rebalanceBuys: Math.round(clamp(c.rebalanceBuys, 1, 20)),
    investBaseFrac: clamp(pick('investBaseFrac'), 0, 1),
    /* AI overlay（AI 只出意见，不改下单纪律）：
       enabled   —— 是否让 AI 的调权/否决生效
       weightBias—— 因子权重乘数，如 { trend: 1.2, lowVola: 0.8 }
       veto      —— 当日黑名单（最多 2 只），只挡买入，不强制卖出 */
    overlay: normalizeOverlay(c.overlay),
    stopLossPct: clamp(c.stopLossPct, -50, 0),
    trailPct: clamp(c.trailPct, 0, 50),
    exitCutPct: clamp(pick('exitCutPct'), 0, 100),
    exitStepPct: clamp(pick('exitStepPct'), 0.1, 50),
    exitMaxTimes: Math.round(clamp(pick('exitMaxTimes'), 1, 20)),
    /* 减到上限（或不足一手）时若风控信号仍成立就清掉全部可卖股数（含零股），不再留 100 股底仓；
       设 false 则保持旧口径「留底仓，不再自动卖」。 */
    exitFinalClear: c.exitFinalClear !== false,
    /* 日内时点（HH:MM）：非法值回落默认；尾盘兜底不能早于观察期结束（只给一个时点时取后者） */
    exitStartTime: normalizeClock(c.exitStartTime, DEFAULT_QUANT_CFG.exitStartTime),
    exitVolRatioMin: clamp(pick('exitVolRatioMin'), 0, 10),
    exitForceTime: normalizeClock(c.exitForceTime, DEFAULT_QUANT_CFG.exitForceTime),
    maxDrawdownPct: clamp(c.maxDrawdownPct, 0, 60),
    rebalanceMode: c.rebalanceMode === 'smart' ? 'smart' : 'fixed',
    smartCooldownDays: Math.round(clamp(pick('smartCooldownDays'), 1, 30)),
    smartScoreGap: clamp(pick('smartScoreGap'), 0, 50),
    minUniverseSize: Math.round(clamp(pick('minUniverseSize'), 1, 40)),
    minFactorCoverage: clamp(pick('minFactorCoverage'), 0, 1),
    limitPct: clamp(pick('limitPct'), 0, 30),
    rebalanceBand: clamp(c.rebalanceBand, 0, 50),
    minTradeAmount: clamp(c.minTradeAmount, 0, 1e7),
    holdBuffer: Math.round(clamp(c.holdBuffer, 0, 5)),
    minHoldDays: Math.round(clamp(c.minHoldDays, 0, 60)),
    rebalanceEvery: Math.round(clamp(c.rebalanceEvery, 1, 60)),
    /* scope：选股范围只有两档。老的 usePool 布尔值仍能映射过来
       （false 曾经表示「只用自选」，升级后不该悄悄改掉用户原来的行为）。 */
    scope: (() => {
      const raw = String(src.scope || '').trim();
      if (raw === 'watch' || raw === 'random') return raw;
      if (src.usePool === false) return 'watch';
      return DEFAULT_QUANT_CFG.scope;
    })(),
    /* 随机池至少要和「最小候选池」一样大，否则小样本门槛永远过不去 */
    randomPick: Math.round(clamp(Math.max(pick('randomPick'), pick('minUniverseSize')), 3, 40)),
    dedupeTag: c.dedupeTag !== false,
    universe: Array.isArray(c.universe) ? c.universe.filter(Boolean).slice(0, 40) : [],
    feeBps: clamp(c.feeBps, 0, 100),
    minFee: clamp(c.minFee, 0, 100),
    slipBps: clamp(c.slipBps, 0, 200),
    // 两个「不是策略参数、但必须原样带回来」的字段：
    // cashFloorPct 与设置页共用；lastRun 是调仓节流依据，丢了就会每次 tick 都当调仓日
    cashFloorPct: clamp(pick('cashFloorPct'), 0, 50),
    lastRun: /^\d{8}$/.test(String(c.lastRun || '')) ? String(c.lastRun) : '',
  };
  for (const k of Object.keys(FACTOR_DEFS)) {
    out.weights[k] = weightValue(k, (c.weights || {})[k]);
  }
  if (out.exitScore > out.minScore) out.exitScore = out.minScore;
  if (parseClock(out.exitForceTime) < parseClock(out.exitStartTime)) out.exitForceTime = out.exitStartTime;
  return out;
}

/** 当日有效，隔天自动失效：AI 的偏见不该永久改写策略参数 */
function todayKey() {
  return new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
}

/** 把 YYYYMMDD（或 YYYY-MM-DD）解析成 UTC 零点毫秒；不是真实日期返回 NaN */
function ymdMs(v) {
  const k = String(v == null ? '' : v).replace(/-/g, '').slice(0, 8);
  if (!/^\d{8}$/.test(k)) return NaN;
  const y = +k.slice(0, 4); const m = +k.slice(4, 6); const d = +k.slice(6, 8);
  const t = Date.UTC(y, m - 1, d);
  const dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return NaN;
  return t;
}

function ymdOf(ms) {
  return new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
}

/**
 * 从 fromKey 的次日到 toKey（含）之间有几个交易日：只数周一~周五。
 * 法定节假日不建表——节假日盘后 tick 本来就不会成交，下一个交易日照常补上，最多顺延一天。
 * @returns {number} fromKey/toKey 不合法或 toKey<=fromKey 时返回 0
 */
export function tradingDaysBetween(fromKey, toKey) {
  const a = ymdMs(fromKey); const b = ymdMs(toKey);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0;
  let n = 0;
  for (let t = a + 86400000; t <= b; t += 86400000) {
    const wd = new Date(t).getUTCDay();
    if (wd >= 1 && wd <= 5) n++;
  }
  return n;
}

/**
 * 量化调仓日判定（纯函数，便于自检）。
 * - 一律数「交易日」（周一~周五），不再用自然日 ×0.7：7×0.7=4.9<5，会把每 5 个交易日拖成 6 个。
 * - lastRun 为空 → 视为还没调过仓，今天就是调仓日（首次自动建仓/调仓）。
 * - hasTrades=false → lastRun 那天其实一笔量化成交都没有（旧版本无条件盖戳的遗留脏数据），
 *   这个日期不作数，按从未调仓处理，避免倒计时被一个假的调仓日卡住。
 * @returns {{due:boolean, days:number|null, every:number, lastRun:string, next:string, stale:string}}
 */
export function rebalanceSchedule({ lastRun, every, today, hasTrades = true } = {}) {
  const n = Math.max(1, Math.round(clamp(Number(every) || 5, 1, 60)));
  const nowMs = ymdMs(today || todayKey());
  const now = Number.isFinite(nowMs) ? ymdOf(nowMs) : todayKey();
  const raw = String(lastRun || '');
  const valid = /^\d{8}$/.test(raw) && Number.isFinite(ymdMs(raw)) ? raw : '';
  if (!valid) return { due: true, days: null, every: n, lastRun: '', next: now, stale: '' };
  if (hasTrades !== true) return { due: true, days: null, every: n, lastRun: '', next: now, stale: valid };
  const days = tradingDaysBetween(valid, now);
  if (days >= n) return { due: true, days, every: n, lastRun: valid, next: now, stale: '' };
  let t = ymdMs(now);
  for (let guard = 0; guard < 126; guard++) {
    t += 86400000;
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6 && tradingDaysBetween(valid, ymdOf(t)) >= n) break;
  }
  return { due: false, days, every: n, lastRun: valid, next: ymdOf(t), stale: '' };
}

/**
 * 调仓节律的智能模式（rebalanceMode='smart'，quant-desk 同款）。
 * 只回答「今天是否允许调仓」，不改变选股/权重/风控规则：
 *   1) 固定周期已到 → 一定调仓（baseDue=true，trigger='schedule'）；
 *   2) 否则仅在 smart 模式下考虑提前调仓（early=true 时调用方只执行卖出、清空买入）：
 *      - 距上次真实调仓 ≥ smartCooldownDays 个交易日；
 *      - 当前有持仓；
 *      - 未持有、在前 topK 且分数 ≥ minScore 的最强挑战者，比最弱持仓（只比有分数的）高出 ≥ smartScoreGap。
 * 不读真实时钟：today 与「上次调仓有没有成交」都由调用方传入，回测/模拟盘共用。
 */
export function smartRebalance({ lastRun, every, today, hasTrades = true, cfg, scored, heldSymbols } = {}) {
  const c = normalizeCfg(cfg);
  const base = rebalanceSchedule({
    lastRun,
    every: every == null ? c.rebalanceEvery : every,
    today,
    hasTrades,
  });
  if (base.due) {
    const reason = base.stale
      ? `上次调仓日（${base.stale}）没有真实量化成交，按未调仓处理`
      : base.lastRun
        ? '固定调仓周期已到'
        : '首次调仓：尚无历史调仓成交，今天按调仓日处理';
    return { ...base, baseDue: true, early: false, trigger: 'schedule', reason };
  }
  if (c.rebalanceMode !== 'smart') return { ...base, baseDue: false, early: false, trigger: null, reason: '' };
  const held = heldSymbols instanceof Set ? heldSymbols : new Set(Array.isArray(heldSymbols) ? heldSymbols : []);
  const daysSince = tradingDaysBetween(base.lastRun, today);
  if (!held.size) {
    return { ...base, baseDue: false, early: false, trigger: null, daysSince, reason: '没有持仓，等待固定调仓日' };
  }
  if (daysSince < c.smartCooldownDays) {
    return {
      ...base, baseDue: false, early: false, trigger: null, daysSince,
      reason: `冷静期 ${daysSince}/${c.smartCooldownDays} 个交易日，不提前调仓`,
    };
  }
  const list = (Array.isArray(scored) ? scored : [])
    .filter((s) => s && s.symbol && num(s.score) != null)
    .map((s) => ({ symbol: s.symbol, name: s.name || s.symbol, score: Number(s.score), rank: Number(s.rank) || 999 }))
    .sort((a, b) => a.rank - b.rank || b.score - a.score);
  const heldScored = list.filter((s) => held.has(s.symbol));
  const weakest = [...heldScored].sort((a, b) => a.score - b.score || b.rank - a.rank)[0];
  const challenger = list.find((s) => !held.has(s.symbol) && s.rank <= c.topK && s.score >= c.minScore);
  if (!weakest) {
    return { ...base, baseDue: false, early: false, trigger: null, daysSince, reason: '持仓暂无有效评分，不提前调仓' };
  }
  if (!challenger) {
    return {
      ...base, baseDue: false, early: false, trigger: null, daysSince,
      reason: '前 topK 没有可替换的未持有强势候选',
    };
  }
  const gap = Math.round((challenger.score - weakest.score) * 100) / 100;
  if (gap < c.smartScoreGap) {
    return {
      ...base, baseDue: false, early: false, trigger: null, daysSince, gap, challenger, weakest,
      reason: `评分差 ${gap} < ${c.smartScoreGap}，不提前调仓`,
    };
  }
  return {
    ...base, due: true, baseDue: false, early: true, trigger: 'score-gap', daysSince, gap, challenger, weakest,
    reason: `评分差 ${gap} ≥ ${c.smartScoreGap}：${challenger.name}(${challenger.score}) 高于最弱持仓 ${weakest.name}(${weakest.score})；距上次调仓 ${daysSince} 个交易日，允许提前调仓（只卖不买）`,
  };
}

/**
 * AI overlay 归一化。硬约束（这是「AI 只能提意见」的落地形态）：
 * - 权重乘数只在 0.8~1.2 之间：AI 能微调偏重，不能把策略改成另一个策略
 * - 否决名单最多 2 只：挡住最看不顺眼的，但不能把整个池子拉黑
 * - 全部当日有效：day 字段不等于今天，整份 overlay 视为过期
 */
export function normalizeOverlay(raw) {
  const o = (raw && typeof raw === 'object') ? raw : {};
  const day = /^\d{8}$/.test(String(o.day || '')) ? String(o.day) : '';
  /* 注意别写成 `const fresh = day && day === todayKey()`：day 为空时 fresh 会是 ''，
     于是 `enabled` 被算成 '' 而不是 false，前端拿到字符串形式的假值。 */
  const fresh = Boolean(day) && day === todayKey();
  const weightBias = {};
  if (fresh && o.weightBias && typeof o.weightBias === 'object') {
    for (const k of Object.keys(FACTOR_DEFS)) {
      const v = num(o.weightBias[k]);
      if (v != null && v > 0) weightBias[k] = clamp(v, 0.8, 1.2);
    }
  }
  /* 否决名单两种写法都收：老格式 ["sh600519"]，新格式 [{symbol:'sh600519', reason:'日线破位'}]。
     理由只用来回放（复盘时回答「当时为什么挡掉它」），不参与打分。 */
  const veto = [];
  const vetoReasons = [];
  const rawVeto = fresh && Array.isArray(o.veto) ? o.veto : [];
  for (const item of rawVeto) {
    if (veto.length >= 2) break;
    const sym = (typeof item === 'string' ? item : (item && item.symbol)) || '';
    const s2 = String(sym).trim();
    if (!s2 || veto.includes(s2)) continue;
    veto.push(s2);
    const reason = (item && typeof item === 'object')
      ? String(item.reason || '').trim().slice(0, 80) : '';
    if (reason) vetoReasons.push({ symbol: s2, reason });
  }
  return {
    enabled: fresh && o.enabled === true,
    day: fresh ? day : '',
    weightBias,
    veto,
    vetoReasons,
    note: fresh ? String(o.note || '').slice(0, 200) : '',
  };
}

/** 把 overlay 的权重乘数套到因子权重上（只影响下一次打分，不改用户存的基础权重） */
export function applyOverlayWeights(weights, overlay) {
  const o = normalizeOverlay(overlay);
  const base = { ...DEFAULT_WEIGHTS, ...(weights || {}) };
  if (!o.enabled) return base;
  const out = { ...base };
  for (const [k, mul] of Object.entries(o.weightBias)) {
    if (out[k] != null) {
      const b = WEIGHT_BOUNDS[k] || [0, 100];
      out[k] = clamp(Number(out[k]) * mul, b[0], b[1]);
    }
  }
  return out;
}

/**
 * 次日复盘三指标（纯函数，喂「某日选出来的票 + 次日实际涨跌」就能算）：
 *   rows: [{ symbol, score, ret }]，ret = 次日涨跌幅（%）
 *   benchmarkRet: 基准（沪深300）同期涨跌幅（%），不传则不算超额
 *
 * 返回的三件事分别回答三个问题：
 * - 胜率：选中的票有几成次日收涨（方向对不对）
 * - 超额：这批票等权次日涨跌 − 基准涨跌（跑赢大盘没有）
 * - 分档单调性：按分数从高到低分 5 档，高档是否真的比低档赚（排名有没有信息量）；
 *   rankCorr 是分数排名与收益排名的斯皮尔曼相关，正数越大越说明「分高=更赚」
 */
export function reviewMetrics(rows, benchmarkRet = null) {
  const r1 = (v) => Math.round(v * 10) / 10;
  const list = (Array.isArray(rows) ? rows : [])
    .map((r) => ({
      symbol: String((r && r.symbol) || ''),
      score: num(r && r.score),
      ret: num(r && r.ret),
    }))
    .filter((r) => r.ret != null);
  const n = list.length;
  const bench = num(benchmarkRet);
  if (!n) {
    return {
      count: 0, wins: 0, winRate: null, avgRet: null,
      benchmark: bench, excess: null, quintiles: [], monotonic: null, rankCorr: null,
      note: '还没有可复盘的样本',
    };
  }
  const wins = list.filter((r) => r.ret > 0).length;
  const avg = list.reduce((a, r) => a + r.ret, 0) / n;
  const out = {
    count: n,
    wins,
    winRate: r1((wins / n) * 100),
    avgRet: r1(avg),
    benchmark: bench,
    excess: bench == null ? null : r1(avg - bench),
    quintiles: [],
    monotonic: null,
    rankCorr: null,
    note: '',
  };

  /* 按分数从高到低排队再均分 5 档。同分的票可能被拆到相邻档，
     这是横截面排名的常规做法：要看的是「排名靠前是否真的更赚」，不是同分归并。 */
  const sc = (r) => (r.score == null ? -1e15 : r.score);
  const ranked = list.slice().sort((a, b) => sc(b) - sc(a));
  if (n >= 5) {
    const buckets = [[], [], [], [], []];
    ranked.forEach((r, i) => { buckets[Math.min(4, Math.floor((i * 5) / n))].push(r); });
    out.quintiles = buckets
      .map((b, i) => ({
        bucket: i + 1,
        count: b.length,
        avgRet: b.length ? r1(b.reduce((a, r) => a + r.ret, 0) / b.length) : null,
        fromScore: b.length ? b[0].score : null,
        toScore: b.length ? b[b.length - 1].score : null,
      }))
      .filter((q) => q.count > 0);
    out.monotonic = out.quintiles.length >= 3
      ? out.quintiles.every((q, i, arr) => i === 0 || arr[i - 1].avgRet >= q.avgRet)
      : null;
  } else {
    out.note = '样本不足 5 只，分档单调性不给';
  }

  // 斯皮尔曼等级相关：分数名次 vs 收益名次。ties 取平均名次，避免同分把相关系数带偏
  if (n >= 3) {
    const rankOf = (vals) => {
      const idx = vals.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
      const out2 = new Array(vals.length);
      let i = 0;
      while (i < idx.length) {
        let j = i;
        while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j += 1;
        const avgRank = (i + j) / 2 + 1;
        for (let k = i; k <= j; k += 1) out2[idx[k][1]] = avgRank;
        i = j + 1;
      }
      return out2;
    };
    const rx = rankOf(list.map((r) => sc(r)));
    const ry = rankOf(list.map((r) => r.ret));
    const mx = rx.reduce((a, b) => a + b, 0) / n;
    const my = ry.reduce((a, b) => a + b, 0) / n;
    let sxy = 0; let sxx = 0; let syy = 0;
    for (let i = 0; i < n; i += 1) {
      sxy += (rx[i] - mx) * (ry[i] - my);
      sxx += (rx[i] - mx) ** 2;
      syy += (ry[i] - my) ** 2;
    }
    out.rankCorr = sxx > 0 && syy > 0 ? Math.round((sxy / Math.sqrt(sxx * syy)) * 1000) / 1000 : null;
  }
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
  if (c.maxDrawdownPct > 0 && drawdownPct >= c.maxDrawdownPct) {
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
 * - 同一底层资产只留一只（dedupeTag，见 ETF_TAG）
 * - 权重按「超出阈值的分数」分配：高分多买
 * - 总仓位随整体信心缩放：investPct = maxInvestPct × (base + (1−base) × conf)，
 *   base 默认 0.7（见 investBaseFrac），满分级才用满 maxInvestPct
 * - 单票受 maxSinglePct 硬顶
 *
 * 返回 { targets, skipped }：skipped 是被同类去重挡掉的高分票，
 * 界面要说清楚「它分数够、但和已选的是一类」，不然用户会以为算法漏了。
 */
export function targetWeightsDetail(scored, cfg) {
  const c = normalizeCfg(cfg);
  /* 小样本门槛（quant-desk 同款）：有有限分数的候选少于 minUniverseSize 时，横截面排名
     没有统计意义，宁可这轮不开新仓/不调仓，也不拿一两只票的排名硬凑 topK。 */
  const validScored = (Array.isArray(scored) ? scored : []).filter((r) => r && num(r.score) != null);
  const sampleSize = validScored.length;
  if (sampleSize < c.minUniverseSize) {
    return { targets: [], skipped: [], investTargetPct: 0, investedPct: 0, singleCapPct: 0, binding: 'sample', sampleSize };
  }
  const veto = new Set(c.overlay && c.overlay.enabled ? c.overlay.veto : []);
  const pool = validScored
    .filter((r) => r.score >= c.minScore)
    // AI 否决：只挡新建仓，不强制卖出（卖出仍由止损/掉队规则决定，AI 不能替你做减法）
    .filter((r) => !veto.has(r.symbol))
    /* 同分时已持有的优先：否则两只同类 ETF 谁分高一点都不稳定，
       今天选 A、明天选 B，一买一卖白交手续费 */
    .sort((a, b) => (b.score - a.score) || ((b.held ? 1 : 0) - (a.held ? 1 : 0)));

  /* 同一底层资产只留一只：黄金ETF华安 + 黄金ETF工银都进 topK 的话，
     名义上是两只票，风险敞口却是同一个黄金仓位翻倍（2026-12-10 用户指出）。 */
  const picks = [];
  const usedTag = new Set();
  const skipped = [];
  for (const r of pool) {
    const tag = c.dedupeTag ? (r.tag || etfTag(r.symbol, r.name)) : '';
    if (tag && usedTag.has(tag)) {
      skipped.push({ symbol: r.symbol, name: r.name, score: r.score, tag, why: `和已选的同类（${tag}）` });
      continue;
    }
    picks.push(r);
    if (tag) usedTag.add(tag);
    if (picks.length >= c.topK) break;
  }
  if (!picks.length) {
    return { targets: [], skipped, investTargetPct: 0, investedPct: 0, singleCapPct: 0, binding: null, sampleSize };
  }

  const raw = picks.map((r) => Math.max(0.01, r.score - c.minScore + 1));
  const sum = raw.reduce((a, b) => a + b, 0);
  const avg = picks.reduce((a, r) => a + num(r.score) + 0, 0) / picks.length;
  const conf = clamp((avg - c.minScore) / Math.max(1, 100 - c.minScore), 0, 1);
  // 下限系数默认 0.7：评分刚过线时也要拿到上限 70% 的仓位。以前是 0.4，
  // 结果目标仓位只有 39%，与实际持仓 76% 差一大截，一放行就等于腰斩。
  const base = clamp(c.investBaseFrac != null ? c.investBaseFrac : 0.7, 0, 1);
  const investPct = c.maxInvestPct * (base + (1 - base) * conf);

  let ws = picks.map((r, i) => ({
    symbol: r.symbol,
    name: r.name,
    score: r.score,
    rank: r.rank,
    tag: r.tag || '',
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

  /* 目标仓位 / 实际铺到的仓位 / 是谁卡住的。
     单票硬顶存在时，最多只能铺开 topK × maxSinglePct；这个乘积小于 maxInvestPct 的话，
     参数面板里那个「总仓位上限」是永远够不到的（默认 topK=3、单票 25% 就卡在 75%。
     以前这里静默返回 75%，用户会以为参数没生效），必须把真实上限交给界面说明。 */
  const investedPct = round(ws.reduce((a, w) => a + w.weight, 0), 2);
  const investTargetPct = round(investPct, 2);
  const singleCapPct = round(c.topK * c.maxSinglePct, 2);
  let binding = null;
  if (investedPct + 0.01 < investTargetPct) {
    binding = singleCapPct + 0.01 < investTargetPct ? 'maxSinglePct' : 'pool';
  }
  return { targets: ws, skipped, investTargetPct, investedPct, singleCapPct, binding, sampleSize };
}

/** 兼容入口：只要目标权重数组（老调用方和自检都按数组用） */
export function targetWeights(scored, cfg) {
  return targetWeightsDetail(scored, cfg).targets;
}

/**
 * 持仓退出判断（止损 / 追踪止盈 / 评分掉队）。
 * @param {object} pos  {symbol, shares, avgCost, price, highWater, heldDays}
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

/* ---------- 模拟盘持仓最高价（v1.16.10）：追踪止盈在模拟盘也能触发 ---------- */

/**
 * 模拟盘水位状态归整：{ [标的]: { highWater, since } }。
 * since = 这一轮持仓的开仓日（YYYYMMDD）：同一轮里水位只涨不跌，清仓后再买回算新一轮。
 */
export function normalizeSimHighWater(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const k of Object.keys(raw)) {
    const v = raw[k];
    if (!v || typeof v !== 'object') continue;
    const hw = num(v.highWater);
    if (!(hw > 0)) continue;
    const since = /^\d{8}$/.test(String(v.since || '')) ? String(v.since) : '';
    out[k] = { highWater: Math.round(hw * 10000) / 10000, since };
  }
  return out;
}

/**
 * 算一只票新的持仓最高价（模拟盘水位）。
 * - 同一轮持仓（since 和上次记的一致）：只涨不跌，取 max(上次高点, 现价)；
 * - 新一轮 / 没有上次记录（首刷、升级前的老数据、只跑过一次 tick 的场景）：以 max(成本, 现价) 起步——
 *   升级后第一次刷新不能凭空知道历史最高，从成本起步最保守（最多晚一点止盈，不会提前误卖）。
 * @returns {number} >0 的新水位；既没旧水位也取不到价/成本时返回 0
 */
export function highWaterOf({ prev, prevSince, since, cost, price } = {}) {
  const px = num(price) || 0;
  const c0 = num(cost) || 0;
  const p0 = num(prev) || 0;
  const sameRound = !!since && String(prevSince || '') === String(since) && p0 > 0;
  const base = sameRound ? p0 : Math.max(c0, px);
  const hw = Math.max(base, px);
  return hw > 0 ? Math.round(hw * 10000) / 10000 : 0;
}

/* ---------- 分批减仓（v1.16.7）：风控卖出不再一把清仓 ---------- */

/**
 * 分批减仓状态归整：{ [symbol]: { times, lastPrice } }。
 * 坏数据直接丢掉（不能因为一条旧状态坏了就让整份量化计划抛错）。
 */
export function normalizeExitState(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const k of Object.keys(raw)) {
    const v = raw[k];
    if (!v || typeof v !== 'object') continue;
    const times = Math.max(0, Math.floor(num(v.times) || 0));
    const lp = num(v.lastPrice) || 0;
    if (times > 0 || lp > 0) out[k] = { times, lastPrice: lp > 0 ? round(lp, 4) : 0 };
  }
  return out;
}

/** 只保留还在持仓里的状态：清仓后再买回是新一轮，次数/减仓价重新算 */
export function pruneExitState(raw, heldSymbols) {
  const st = normalizeExitState(raw);
  const keep = heldSymbols instanceof Set ? heldSymbols : new Set(heldSymbols || []);
  const out = {};
  for (const sym of Object.keys(st)) if (keep.has(sym)) out[sym] = st[sym];
  return out;
}

/**
 * 一只票触发风控退出（止损/追踪止盈/评分掉队）时，这一次卖多少：
 *   - 每次卖「可卖股数」的 exitCutPct%，向下取整到 100 股；
 *   - 减仓阶段至少留 100 股（一手）底仓；exitFinalClear（默认开）时，减到 exitMaxTimes 上限、
 *     或按比例减不出一手、或可卖股数本身不足一手（零股）且信号仍成立 → 清掉全部可卖股数（含零股），
 *     不再永远留着底仓（quant-desk 口径）；exitFinalClear=false 则保持旧口径「留底仓不再自动卖」；
 *   - 同一只减过一次后，价格要比上次减仓价再跌 exitStepPct% 才允许减下一次（防阴跌天天砍）；
 *   - 最多减 exitMaxTimes 次；exitCutPct=0 表示只提示、不下单。
 * 状态只在这里算（纯函数）；调用方在「这笔委托真的成了」之后才把 next 写回去。
 *
 * @param {object} a
 * @param {number} a.shares 当前可卖股数（要扣掉当天买的 T+1 冻结部分）
 * @param {number} a.price  当前价
 * @param {object} a.state  该票上次的分批状态 { times, lastPrice }
 * @param {object} a.cfg
 * @returns {{ shares:number, next?:{times:number,lastPrice:number}, blocked:string, final?:boolean }}
 */
export function planExitCut({ shares, price, state, cfg }) {
  const c = normalizeCfg(cfg);
  const raw = Math.max(0, num(shares) || 0);
  const have = Math.max(0, Math.floor(raw / 100) * 100);
  const px = num(price) || 0;
  const st = state && typeof state === 'object' ? state : {};
  const times = Math.max(0, Math.floor(num(st.times) || 0));
  const last = num(st.lastPrice) || 0;
  if (!(raw > 0) || !(px > 0)) return { shares: 0, blocked: '' };
  if (!(c.exitCutPct > 0)) return { shares: 0, blocked: '减仓比例 = 0：只提示、不下单' };
  const finish = () => ({ shares: raw, next: { times: times + 1, lastPrice: round(px, 4) }, blocked: '', final: true });
  if (times >= c.exitMaxTimes) {
    if (c.exitFinalClear) return finish();
    return { shares: 0, blocked: `已分批减仓 ${times} 次（上限 ${c.exitMaxTimes} 次），留底仓不再自动卖` };
  }
  if (last > 0 && px > last * (1 - c.exitStepPct / 100) + 1e-9) {
    const trigger = last * (1 - c.exitStepPct / 100);
    return { shares: 0, blocked: `上次减仓价 ${round(last, 3)}，要再跌 ${c.exitStepPct}% 到 ${round(trigger, 3)} 才减下一次` };
  }
  const maxCut = Math.floor((have - 100) / 100) * 100; // 给底仓留一手
  let cut = Math.floor((have * c.exitCutPct) / 100 / 100) * 100;
  cut = Math.min(cut, maxCut);
  if (!(cut > 0)) {
    if (c.exitFinalClear) return finish();
    return { shares: 0, blocked: `可卖 ${have} 股，按 ${c.exitCutPct}% 减不出一手（留底仓不动）` };
  }
  return { shares: cut, next: { times: times + 1, lastPrice: round(px, 4) }, blocked: '' };
}

/* ---------- 日内时点 + 量能闸门（v1.16.8）+ 方向过滤（v1.16.9）：止损不是任何时刻都能卖，也不是任何下跌都该卖 ---------- */

/**
 * 大盘温度（v1.16.9）：把指数行情汇总成「今天是普涨还是普跌、放没放量」。纯函数，不取数。
 *
 * 两个口径（别弄错）：
 *   - 涨跌家数：东财指数行的 f104/f105/f106 是该指数覆盖市场的家数。上证指数 = 沪市全市场，
 *     深证成指 = 深市全市场，两者相加才是全市场；创业板指/沪深300 是子集，再加就重复计数了。
 *     所以家数只认 sh000001 + sz399001。
 *   - 环境标签：主要指数全涨（≥2 个）+ 上涨家数占比 ≥ 65% → 普涨；全跌 + 占比 ≤ 35% → 普跌；
 *     其余算分化。放没放量看指数平均量比（≥1）；拿不到量比 volUp = null（不硬说放量）。
 *
 * @param {Array<{symbol?:string,name?:string,changePct?:number|null,volRatio?:number|null,upCount?:number|null,downCount?:number|null,flatCount?:number|null}>} rows
 * @returns {{ok:boolean, regime:'surge'|'panic'|'mixed', label:string, breadthPct:number|null, up:number|null, down:number|null, flat:number|null, avgChangePct:number|null, avgVolRatio:number|null, volUp:boolean|null, indices:Array<{symbol:string,name:string,changePct:number|null,volRatio:number|null}>}}
 */
export function marketTemperature(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && typeof r === 'object');
  const indices = list
    .filter((r) => num(r.changePct) != null || num(r.volRatio) != null)
    .map((r) => ({
      symbol: String(r.symbol || ''),
      name: String(r.name || r.symbol || ''),
      changePct: num(r.changePct),
      volRatio: num(r.volRatio),
    }));
  let up = null;
  let down = null;
  let flat = null;
  for (const r of list) {
    if (r.symbol !== 'sh000001' && r.symbol !== 'sz399001') continue;
    const u = num(r.upCount);
    const d = num(r.downCount);
    if (u == null || d == null) continue;
    up = (up || 0) + u;
    down = (down || 0) + d;
    flat = (flat || 0) + (num(r.flatCount) || 0);
  }
  const counted = up != null && down != null ? up + down : 0;
  const breadthPct = counted > 0 ? round((up / counted) * 100, 1) : null;
  const chgList = indices.map((i) => i.changePct).filter((v) => v != null);
  const volList = indices.map((i) => i.volRatio).filter((v) => v != null);
  const avgChangePct = chgList.length ? round(chgList.reduce((a, b) => a + b, 0) / chgList.length, 2) : null;
  const avgVolRatio = volList.length ? round(volList.reduce((a, b) => a + b, 0) / volList.length, 2) : null;
  const volUp = avgVolRatio == null ? null : avgVolRatio >= 1;
  const allUp = chgList.length >= 2 && chgList.every((v) => v > 0);
  const allDown = chgList.length >= 2 && chgList.every((v) => v < 0);
  let regime = 'mixed';
  if (allUp && breadthPct != null && breadthPct >= 65) regime = 'surge';
  else if (allDown && breadthPct != null && breadthPct <= 35) regime = 'panic';
  let label = '分化';
  if (regime === 'surge') label = volUp === true ? '普涨放量' : volUp === false ? '普涨（缩量）' : '普涨';
  else if (regime === 'panic') label = volUp === true ? '普跌放量' : volUp === false ? '普跌（缩量）' : '普跌';
  else if (!chgList.length && breadthPct == null) label = '暂无数据';
  return { ok: chgList.length > 0 || breadthPct != null, regime, label, breadthPct, up, down, flat, avgChangePct, avgVolRatio, volUp, indices };
}

/**
 * 风控卖出的「什么时候卖」闸门（纯函数；回测不走这里——日 K 既没有日内时刻也没有实时量比）。
 *   ① 开盘观察期（now < exitStartTime）：不卖。低开触发的止损最容易被开盘情绪打脸，
 *      10:30 后价格若拉回止损线上方，信号自己就不成立了。
 *   ② 方向 + 量能确认（exitStartTime ≤ now < exitForceTime）：
 *      - 方向（v1.16.9）：今天在涨 / 平盘（changePct ≥ 0）就不是「放量下跌」→ 不卖，先持有观察，
 *        到 exitForceTime 仍触发风控再由尾盘兜底（放量上涨卖的往往是上涨途中的筹码）。
 *      - 量能：今天在跌（changePct < 0）才看量比，量比 ≥ exitVolRatioMin → 放量下跌确认；
 *        缩量下跌多半是情绪盘/假破位，先等。
 *      - 缺数据不拦单：涨跌幅或量比拿不到（null）就跳过该项检查，不拿「缺数据」当不卖的理由。
 *      - 大盘温度（market，可缺省）：普跌放量时大盘本身就是在放量下跌，个股量比不足也算确认
 *        （regime === 'panic' 且 market.volUp !== false）→ 放行；普涨时方向过滤已经把上涨的挡住，
 *        当日仍放量下跌的弱势股照常卖。
 *   ③ 尾盘兜底（now ≥ exitForceTime）：仍触发风控就按分批规则减，不再看量——
 *      否则一路缩量阴跌到收盘，止损永远不执行。
 * @param {{now?:string|number, volRatio?:number|null, changePct?:number|null, market?:{regime?:string,label?:string,volUp?:boolean|null}|null, cfg?:object}} a
 * @returns {{allow:boolean, phase:'watch'|'confirm'|'force', wait:string, label:string}}
 */
export function exitTimingGate({ now, volRatio, changePct, market, cfg } = {}) {
  const c = normalizeCfg(cfg);
  const nowMin = typeof now === 'number' ? now : parseClock(now);
  const startMin = parseClock(c.exitStartTime);
  const forceMin = parseClock(c.exitForceTime);
  if (nowMin == null || nowMin < startMin) {
    const nowText = nowMin == null ? '' : clockText(nowMin);
    return {
      allow: false, phase: 'watch',
      wait: `开盘观察期未过：${c.exitStartTime} 前不卖，等走出方向再确认${nowText ? `（现在 ${nowText}）` : ''}`,
      label: '开盘观察期',
    };
  }
  if (nowMin >= forceMin) return { allow: true, phase: 'force', wait: '', label: '尾盘兜底，不再看量' };
  const cp = num(changePct);
  const mkt = market && typeof market === 'object' ? market : null;
  const regime = mkt && typeof mkt.regime === 'string' ? mkt.regime : '';
  const mktTag = mkt && mkt.label ? `（大盘：${mkt.label}）` : '';
  /* 方向过滤：今天没在跌就不算「放量下跌」，先持有观察，等尾盘兜底 */
  if (cp != null && cp >= 0) {
    return {
      allow: false, phase: 'confirm',
      wait: `${cp > 0 ? `今日上涨 +${round(cp, 2)}%` : '今日平盘'}：不是放量下跌，先持有观察${mktTag}，到 ${c.exitForceTime} 仍触发风控再兜底`,
      label: cp > 0 ? '上涨不卖' : '平盘不卖',
    };
  }
  if (!(c.exitVolRatioMin > 0)) return { allow: true, phase: 'confirm', wait: '', label: '未设量能下限' };
  const vr = num(volRatio);
  if (vr == null) return { allow: true, phase: 'confirm', wait: '', label: '量比缺失，不拦' };
  if (vr >= c.exitVolRatioMin) {
    return { allow: true, phase: 'confirm', wait: '', label: `放量下跌确认（量比 ${round(vr, 2)} ≥ ${c.exitVolRatioMin}）` };
  }
  /* 普跌放量：大盘级别的放量下跌本身就是确认 → 个股缩量也放行 */
  if (regime === 'panic' && mkt.volUp !== false) {
    return {
      allow: true, phase: 'confirm', wait: '',
      label: `大盘普跌放量，个股缩量也放行（量比 ${round(vr, 2)} < ${c.exitVolRatioMin}）`,
    };
  }
  return {
    allow: false, phase: 'confirm',
    wait: `缩量等待：量比 ${round(vr, 2)} < ${c.exitVolRatioMin}${cp != null ? `，今日 ${round(cp, 2)}%` : ''}，到 ${c.exitForceTime} 仍不足就尾盘兜底`,
    label: '缩量等待',
  };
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
 * @param {Set|Array} a.frozen   被风控退出/日内闸门冻住的 symbol（v1.16.10）：
 *                               这些票只允许走 mustSell 那条路（分批减仓），
 *                               第 2/3 步的再平衡不许碰它们——不然「卖 100 股留底仓」
 *                               的票会被顺带清仓或减到目标股数
 * @returns {object} { sells, buys, notes }
 */
export function planOrders({ targets, positions, mustSell, scored, totalAssets, cash, cfg, cannotSell, frozen, rebalance = true }) {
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
  // 风控冻结（v1.16.10）：触发止损/追踪止盈/评分掉队、或正被日内闸门拦着的票
  // 交给 planExitCut 分批处理，这里不能再按目标权重砍它的仓、也不能把排名掉队的它整只清掉
  const frozenSet = frozen instanceof Set ? frozen : new Set(Array.isArray(frozen) ? frozen : []);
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
    // exit: true —— 这是「风控减仓」那一条（回测靠它记分批进度 / 判断当天只减不加）
    sells.push({ symbol: m.symbol, name: p.name, shares: rounded, why: m.why || '风控卖出', exit: true });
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
    if (frozenSet.has(t.symbol)) continue;   // 风控冻结的票不参与再平衡（减仓只走 mustSell）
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
    if (frozenSet.has(sym)) continue;   // 风控冻结的票不整只清仓（它自己的减仓已在 mustSell 里）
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

/** 最小报价单位：ETF/LOF（sh5xxxxx、sz1xxxxx）0.001，其余股票 0.01（quant-desk 同款）。 */
export function tickSizeOf(symbol) {
  const s = String(symbol || '').trim().toLowerCase();
  return /^(sh5|sz1)/.test(s) ? 0.001 : 0.01;
}

/**
 * 涨跌停幅度（%）按品种代码静态推断（quant-desk 同款）：
 * 北交所 30%；创业板/科创板及 588/159915 类 ETF 20%；主板 ST 5%；其余用 defaultPct（默认 10）。
 * 名称缺失时无法识别 ST；新股上市初期无涨跌幅/特殊规则不在此覆盖，属已知限制。
 */
export function limitPctOf(symbol, name, defaultPct = 10) {
  const s = String(symbol || '').trim().toLowerCase();
  const base = Number.isFinite(Number(defaultPct)) ? Number(defaultPct) : 10;
  if (/^bj/.test(s)) return 30;
  if (/^sh688/.test(s) || /^sz30[01]/.test(s)) return 20;
  if (/^sh588/.test(s) || /^sz159915/.test(s)) return 20;
  if (/st/i.test(String(name || ''))) return 5;
  return base;
}

function tickRound(v, tick) {
  if (!(Number.isFinite(v) && tick > 0)) return null;
  const dec = tick < 0.005 ? 3 : 2;
  return Number((Math.round(v / tick) * tick).toFixed(dec));
}

/**
 * 一笔成交的手续费（元）：`max(minFee, |成交额| × feeBps/10000)`。
 * 回测（本文件）和真实流水（index.js 的 tradeFee）共用这一个公式，
 * 以前两边各写一份，改一处另一处不动，账就算不平。
 */
export function feeOf(amount, cfg) {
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
 * @param {object} a.names 可选 {symbol: 名称}，给 ST 识别用
 * @returns {object} 绩效指标 + 权益曲线 + 成交明细
 */
export function backtest({ candlesBySym, cfg, initialCash = 100000, execAt = 'open', names = null }) {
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
  const exitState = new Map(); // sym -> { times, lastPrice }：分批减仓进度
  const trades = [];
  const equity = [];
  let peak = cash;
  let maxDD = 0;
  const cappedBuys = [];
  const unfilled = [];
  const prevClose = new Map(); // 昨日收盘价（涨跌停基准）
  let lastRunBt = '';
  let lastRunHasTradesBt = true;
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

    // ② 信号：全体候选横截面打分（和模拟盘同一个函数）
    const rows = syms.map((s) => ({ symbol: s, name: (names && names[s]) || s, candles: hist.get(s) }));
    const scored = scoreUniverse(rows, c.weights, { minFactorCoverage: c.minFactorCoverage });
    const scoredBySym = new Map(scored.map((x) => [x.symbol, x]));
    /* 小样本门槛：有限分数的候选不够 minUniverseSize 时这轮只做风控退出、不按目标权重调仓 */
    const targets = targetWeightsDetail(scored, c);
    /* 调仓节律：fixed 沿用原「每 N 个交易日」格点；smart 与模拟盘共用 smartRebalance
       （周期到→调仓；没到但过了冷静期且评分差够大→提前调仓，只卖不买） */
    let rebalanceDay;
    let earlyOnly = false;
    if (c.rebalanceMode === 'smart') {
      const sch = smartRebalance({
        lastRun: lastRunBt, every: c.rebalanceEvery, today: d.replace(/-/g, ''),
        hasTrades: lastRunHasTradesBt, cfg: c, scored, heldSymbols: new Set(pos.keys()),
      });
      rebalanceDay = !!sch.due;
      earlyOnly = !!sch.early;
    } else {
      rebalanceDay = ((i - MIN_BARS) % Math.max(1, c.rebalanceEvery)) === 0;
    }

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
    const halted = c.maxDrawdownPct > 0 && dd >= c.maxDrawdownPct;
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

    // 非调仓日只管「风险离场」（止损/追踪止盈），评分掉队留到调仓日再判，
    // 否则每天都能因为名次抖动卖一次，手续费吃光收益
    const exitCfg = rebalanceDay ? c : { ...c, exitScore: -1 };

    // ④ 卖出判断
    const mustSell = [];
    for (const p of positions) {
      const why = exitSignal(p, scoredBySym, exitCfg);
      if (!why) continue;
      /* v1.16.7 分批减仓：和模拟盘 planExitCut 同一把尺子——只卖一部分、留底仓、按步长/次数限制 */
      const cut = planExitCut({ shares: p.shares, price: p.price, state: exitState.get(p.symbol), cfg: c });
      if (cut.shares > 0) mustSell.push({ symbol: p.symbol, shares: cut.shares, why });
    }
    const cannotSell = new Set(positions.filter((p) => pos.get(p.symbol) && pos.get(p.symbol).boughtOn === d).map((p) => p.symbol));

    const orders = planOrders({
      targets: rebalanceDay && targets.binding !== 'sample' ? targets.targets : [],
      positions, mustSell,
      scored: rebalanceDay ? scored : [],
      /* 小样本门槛（binding='sample'）只允许风控退出，不允许目标权重/排名清仓或新开仓 */
      rebalance: rebalanceDay && targets.binding !== 'sample',
      totalAssets, cash,
      /* cashFloorPct 必须跟用户设置走。以前这里硬编码 10，
         结果用户在设置页把现金地板改成 0 或 40，回测结果一个字都不变（实测三档收益完全相同）。 */
      cfg: c, cannotSell,
    });
    if (halted) orders.buys = [];
    /* smart 评分差提前触发：只卖不买（新买入等固定调仓日，与模拟盘同一口径） */
    if (earlyOnly) orders.buys = [];
    /* 风控减仓发生的当天只减不加：卖回来的现金当天不再被调仓买回去（与模拟盘同一口径） */
    if (orders.sells.some((so) => so.exit === true)) orders.buys = [];

    /* 单日买入笔数上限：lib/index.js 执行层按通道卡（调仓日放宽到 rebalanceBuys），
       回测以前完全不建模，可以一天开无限笔，于是「把笔数调小」在回测里毫无反应。
       这里用和模拟盘同一口径截断，多出来的买单记进 cappedBuys 便于事后核对。 */
    const buyCap = rebalanceDay ? Math.max(c.maxBuysPerDay, c.rebalanceBuys) : c.maxBuysPerDay;
    if (orders.buys.length > buyCap) {
      for (const bo of orders.buys.slice(buyCap)) cappedBuys.push({ date: d, symbol: bo.symbol, why: bo.why });
      orders.buys = orders.buys.slice(0, buyCap);
    }

    // ⑤ 成交
    const px = (s) => {
      const v = priceOf(s, d, execAt === 'close' ? 'close' : 'open');
      return v && v > 0 ? v : null;
    };
    /* 涨跌停闸门（quant-desk 同款）：前收 ± 涨跌幅，按最小报价单位四舍五入。
       limitPct=0 明确关闭闸门；ETF/科创板等按品种幅度覆盖，主板 ST 按 5%。 */
    const limitOf = (s, dir) => {
      if (!(c.limitPct > 0)) return null;
      const pc = prevClose.get(s);
      if (!(pc > 0)) return null;
      const pct = limitPctOf(s, (names && names[s]) || '', c.limitPct);
      const tick = tickSizeOf(s);
      return tickRound(pc * (1 + (dir * pct) / 100), tick);
    };
    let filledRebalanceToday = false;
    for (const so of orders.sells) {
      const base = px(so.symbol);
      if (!base) continue;
      const limitDown = limitOf(so.symbol, -1);
      if (limitDown != null && base <= limitDown + 1e-6) {
        unfilled.push({ date: d, symbol: so.symbol, side: 'sell', why: '跌停未成交（卖出）' });
        continue;
      }
      const price = base * (1 - c.slipBps / 1e4);
      const amount = price * so.shares;
      const fee = feeOf(amount, c);
      const p = pos.get(so.symbol);
      if (!p) continue;
      const realized = (price - p.avgCost) * so.shares - fee;
      if (realized >= 0) wins++; else losses++;
      cash += amount - fee;
      p.shares -= so.shares;
      if (so.exit === true) {
        const prev0 = exitState.get(so.symbol);
        exitState.set(so.symbol, { times: ((prev0 && prev0.times) || 0) + 1, lastPrice: round(price, 4) });
      } else filledRebalanceToday = true;
      if (p.shares <= 1e-6) { pos.delete(so.symbol); exitState.delete(so.symbol); }
      trades.push({ date: d, side: 'sell', symbol: so.symbol, shares: so.shares, price: round(price, 3), fee: round(fee, 2), realized: round(realized, 2), why: so.why });
    }
    for (const bo of orders.buys) {
      const base = px(bo.symbol);
      if (!base) continue;
      const limitUp = limitOf(bo.symbol, 1);
      if (limitUp != null && base >= limitUp - 1e-6) {
        unfilled.push({ date: d, symbol: bo.symbol, side: 'buy', why: '涨停未成交（买入）' });
        continue;
      }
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
      filledRebalanceToday = true;
    }

    /* 只有真的产生过「再平衡成交」（非风控退出）才把今天记成上次调仓日：
       smart 模式靠它判断冷静期与固定周期。 */
    if (filledRebalanceToday) {
      lastRunBt = d.replace(/-/g, '');
      lastRunHasTradesBt = true;
    }

    // ⑥ 收盘权益
    const mvEnd = markValue(d);
    equity.push({ date: d, equity: round(cash + mvEnd, 2), cash: round(cash, 2), positions: pos.size });
    /* 收盘后更新昨收：涨跌停闸门的基准（停牌日没有新 bar，保留更早的收盘价） */
    for (const s of syms) {
      const cl = priceOf(s, d, 'close');
      if (cl > 0) prevClose.set(s, cl);
    }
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
      cappedBuys: cappedBuys.length,
      unfilled: unfilled.length,
    },
    equity,
    trades: trades.slice(-200),
    /* 被单日笔数上限挡掉的买单（只留最近 50 条）：回测里也要能解释「为什么没买到」 */
    cappedBuys: cappedBuys.slice(-50),
    /* 被涨跌停闸门挡掉的委托（只留最近 50 条） */
    unfilled: unfilled.slice(-50),
  };
}
