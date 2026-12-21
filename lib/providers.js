/**
 * dsh-stock-bar / lib/providers.js
 *
 * 行情数据源适配层。纯 Node，无第三方依赖，不依赖 DSH 运行时，可单独测试。
 *
 *   fetchQuotes(symbols)        -> Map<symbol, Quote>    批量实时行情
 *   fetchKline(symbol, opts)    -> Candle[]              K线
 *   fetchTrends(symbol, opts)   -> 分时点[]               当日/多日分时走势
 *   fetchOrderBook(symbol)      -> 五档盘口               买一到买五、卖一到卖五
 *   searchStock(keyword)        -> SearchHit[]           代码/名称/拼音搜索
 *   normalizeSymbol(input)      -> { symbol, code, market, secid } | null
 *   resolveSymbol(input)        -> 同上，必要时走搜索接口（支持美股/港股）
 *
 * 主源：东方财富 push2 / push2his / searchapi / datacenter（JSON，UTF-8，无需鉴权，无 CORS 限制——
 *       由 Host 侧调用，不受浏览器同源策略约束）
 * 备源：腾讯 qt.gtimg.cn（GBK 实时行情）、ifzq.gtimg.cn（K 线/分时，K 线主源失败时自动切换）
 */

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const TIMEOUT_MS = 8000;

/** 市场代码（东方财富 secid 前缀） */
const MARKET = {
  SZ: 0,
  SH: 1,
  BJ: 0, // 北交所与深市同前缀 0
  HK: 116,
  US_NASDAQ: 105,
  US_NYSE: 106,
  US_AMEX: 107,
};

/** K线周期 -> 东方财富 klt */
const KLT = {
  '1m': 1,
  '5m': 5,
  '15m': 15,
  '30m': 30,
  '60m': 60,
  day: 101,
  week: 102,
  month: 103,
};

/** 复权 -> 东方财富 fqt */
const FQT = { none: 0, pre: 1, post: 2 };

/** ulist.np 请求的字段（含义见 parseUlistDiff） */
const QUOTE_FIELDS = [
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11',
  'f12', 'f13', 'f14', 'f15', 'f16', 'f17', 'f18', 'f20', 'f21', 'f22',
  'f23', 'f24', 'f25', 'f26', 'f33', 'f62', 'f104', 'f105', 'f106', 'f115', 'f124', 'f152',
].join(',');

const KLINE_FIELDS1 = 'f1,f2,f3,f4,f5,f6';
const KLINE_FIELDS2 = 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61';

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

function withTimeout(ms = TIMEOUT_MS) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  return { signal: ac.signal, done: () => clearTimeout(timer) };
}

async function getText(url, { headers = {}, timeoutMs = TIMEOUT_MS } = {}) {
  const t = withTimeout(timeoutMs);
  try {
    const res = await fetch(url, {
      signal: t.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': UA,
        Accept: '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...headers,
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return await res.text();
  } finally {
    t.done();
  }
}

async function getJson(url, opts) {
  const text = await getText(url, opts);
  return parseJsonLoose(text);
}

/**
 * 解析「可能是 JSON、也可能是 JSONP」的响应体。
 *
 * 东财 searchapi 在部分网络条件下会返回 `jQuery3510...({...})`（text/javascript），
 * 直接 JSON.parse 会抛 `Unexpected token 'j'`，把整个搜索功能打死。
 * 这里先按严格 JSON 解，失败再剥 JSONP 壳，最后才报错（错误信息带响应体开头，方便定位）。
 */
function parseJsonLoose(text) {
  const body = String(text || '').trim();
  if (!body) throw new Error('响应体为空');
  try {
    return JSON.parse(body);
  } catch {
    /* 继续尝试剥 JSONP 壳 */
  }
  const m = /^[A-Za-z_$][\w$.]*\s*\(([\s\S]*)\)\s*;?\s*$/.exec(body);
  if (m) {
    const inner = m[1].trim();
    try {
      return JSON.parse(inner);
    } catch {
      /* 少数回调里是键没有引号的 JS 对象字面量，做一次宽松修补再试 */
    }
    try {
      return JSON.parse(inner.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":'));
    } catch {
      /* 落到下面统一报错 */
    }
  }
  throw new Error(`响应不是 JSON（开头：${body.slice(0, 60)}）`);
}

function decodeGbk(buffer) {
  try {
    return new TextDecoder('gbk').decode(buffer);
  } catch {
    // 无完整 ICU 时退回 latin1（腾讯源将不可用，但不影响东财主源）
    return new TextDecoder('latin1').decode(buffer);
  }
}

async function getGbkText(url, { timeoutMs = TIMEOUT_MS } = {}) {
  const t = withTimeout(timeoutMs);
  try {
    const res = await fetch(url, {
      signal: t.signal,
      headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    return decodeGbk(buf);
  } finally {
    t.done();
  }
}

function num(v) {
  if (v === null || v === undefined || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/* ------------------------------------------------------------------ *
 * 代码规范化
 * ------------------------------------------------------------------ */

/**
 * 把用户输入的各种写法统一成 { symbol, code, market, secid }。
 * 无法靠规则判定（如美股）时返回 null，交给 resolveSymbol() 走搜索接口。
 *
 * 支持：600519 / sh600519 / 600519.SH / 1.600519 / 000001 / 00700 / hk00700 / AAPL / us.AAPL
 */
export function normalizeSymbol(input) {
  if (!input) return null;
  let raw = String(input).trim();
  if (!raw) return null;

  // 已经是本模块输出的规范符号（sh600519 / sz000001 / hk00700 / us105.AAPL）就按原样拆回来。
  // 必须先于下面「前缀式」正则：否则 us105.AAPL 会被拆成 market=105 + code='105.AAPL'，
  // 得到 secid='105.105.AAPL'，取行情时一条都拿不到（美股刷新一次就空）。
  const canonical = /^(sh|sz|bj|hk)(\d{5,6})$|^us(\d{3})\.([A-Za-z0-9.\-]+)$/i.exec(raw);
  if (canonical) {
    if (canonical[3]) {
      const market = Number(canonical[3]);
      const code = canonical[4].toUpperCase();
      if (market === MARKET.US_NASDAQ || market === MARKET.US_NYSE || market === MARKET.US_AMEX) {
        return { symbol: `us${market}.${code}`, code, market, secid: `${market}.${code}` };
      }
    } else {
      const tag = canonical[1].toLowerCase();
      const code = canonical[2].toUpperCase();
      const market = marketFromTag(tag);
      if (market !== null) {
        return { symbol: makeSymbol(code, market), code, market, secid: `${market}.${code}` };
      }
    }
  }

  // 已经带了 secid（1.600519）
  const secidLike = /^(\d{1,3})\.([A-Za-z0-9.\-]+)$/.exec(raw);
  if (secidLike) {
    const market = Number(secidLike[1]);
    const code = secidLike[2].toUpperCase();
    return { symbol: makeSymbol(code, market), code, market, secid: `${market}.${code}` };
  }

  // 前缀式 sh600519 / sz000001 / hk00700 / usAAPL
  const prefixed = /^(sh|sz|bj|hk|us|nasdaq|nyse|amex)[.:]?(.+)$/i.exec(raw);
  if (prefixed) {
    const tag = prefixed[1].toLowerCase();
    const code = prefixed[2].toUpperCase();
    const market = marketFromTag(tag);
    if (market !== null) {
      return { symbol: makeSymbol(code, market), code, market, secid: `${market}.${code}` };
    }
  }

  // 后缀式 600519.SH
  const suffixed = /^([A-Za-z0-9.\-]+)[.](SH|SZ|BJ|HK|US)$/i.exec(raw);
  if (suffixed) {
    const tag = suffixed[2].toLowerCase();
    const code = suffixed[1].toUpperCase();
    const market = marketFromTag(tag);
    if (market !== null) {
      return { symbol: makeSymbol(code, market), code, market, secid: `${market}.${code}` };
    }
  }

  // 纯数字
  if (/^\d+$/.test(raw)) {
    // 5 位 -> 港股
    if (raw.length <= 5) {
      const code = raw.padStart(5, '0');
      return { symbol: makeSymbol(code, MARKET.HK), code, market: MARKET.HK, secid: `${MARKET.HK}.${code}` };
    }
    if (raw.length === 6) {
      const market = marketFromAShareCode(raw);
      return { symbol: makeSymbol(raw, market), code: raw, market, secid: `${market}.${raw}` };
    }
    return null;
  }

  // 纯字母 -> 美股，但需要交易所，交给搜索
  if (/^[A-Za-z][A-Za-z.\-]{0,9}$/.test(raw)) return null;

  return null;
}

/** 由搜索接口返回的 QuoteID / MktNum 构造规范符号 */
export function fromSecid(secid, code, name) {
  const [m, c] = String(secid).split('.');
  const market = Number(m);
  const upper = String(code || c).toUpperCase();
  return { symbol: makeSymbol(upper, market), code: upper, market, secid: `${market}.${upper}`, name };
}

function marketFromTag(tag) {
  switch (tag) {
    case 'sh': return MARKET.SH;
    case 'sz': return MARKET.SZ;
    case 'bj': return MARKET.BJ;
    case 'hk': return MARKET.HK;
    case 'us': return MARKET.US_NASDAQ;
    case 'nasdaq': return MARKET.US_NASDAQ;
    case 'nyse': return MARKET.US_NYSE;
    case 'amex': return MARKET.US_AMEX;
    default: return null;
  }
}

/** 6 位 A 股代码 -> 市场前缀 */
export function marketFromAShareCode(code) {
  const c = String(code);
  if (/^(60|68|90|50|51|52|56|58|11|13|20|5)/.test(c)) {
    // 6xx 沪A / 688 科创 / 9xx 沪B / 5xx 沪基金 / 11x 沪转债 / 2xx 沪B
    if (c.startsWith('2')) return MARKET.SZ; // 200xxx 是深B
    if (c.startsWith('13')) return MARKET.SZ;
    if (c.startsWith('12')) return MARKET.SZ;
    if (c.startsWith('11')) return MARKET.SH;
    if (c.startsWith('5')) return c.startsWith('50') || c.startsWith('51') || c.startsWith('52') || c.startsWith('56') || c.startsWith('58') ? MARKET.SH : MARKET.SH;
    return MARKET.SH;
  }
  if (/^(00|30|15|16|18|12|13|20|08)/.test(c)) return MARKET.SZ;
  if (/^(4|8)/.test(c)) return MARKET.BJ;
  return MARKET.SH;
}

/** 规范符号串：sh600519 / sz000001 / hk00700 / us105.AAPL */
function makeSymbol(code, market) {
  switch (market) {
    case MARKET.SH: return `sh${code}`;
    case MARKET.SZ: return `sz${code}`;
    case MARKET.BJ: return `bj${code}`;
    case MARKET.HK: return `hk${code}`;
    case MARKET.US_NASDAQ:
    case MARKET.US_NYSE:
    case MARKET.US_AMEX: return `us${market}.${code}`;
    default: return `${market}.${code}`;
  }
}

/* ------------------------------------------------------------------ *
 * 实时行情
 * ------------------------------------------------------------------ */

/**
 * 批量拉取实时行情。
 * @param {Array<string|{symbol:string}>} symbols 规范符号或用户输入
 * @returns {Promise<Map<string, object>>} key 为规范符号
 */
export async function fetchQuotes(symbols) {
  const list = dedupe(symbols.map((s) => (typeof s === 'string' ? s : s && s.symbol)).filter(Boolean));
  const out = new Map();
  if (!list.length) return out;

  const resolved = [];
  for (const sym of list) {
    const norm = normalizeSymbol(sym);
    if (norm) resolved.push({ symbol: sym, ...norm });
    else {
      // 非规则内代码（美股等）逐个解析
      const hit = await resolveSymbol(sym).catch(() => null);
      if (hit) resolved.push({ symbol: sym, ...hit });
    }
  }
  if (!resolved.length) return out;

  try {
    const secids = resolved.map((r) => r.secid).join(',');
    const url =
      `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&np=1&dect=1` +
      `&fields=${QUOTE_FIELDS}&secids=${encodeURIComponent(secids)}`;
    const json = await getJson(url);
    const diff = json && json.data && json.data.diff;
    const rows = Array.isArray(diff) ? diff : diff ? Object.values(diff) : [];
    const bySecid = new Map();
    for (const row of rows) {
      const key = `${row.f13}.${row.f12}`;
      bySecid.set(key, uniqueQuote(row));
    }
    for (const r of resolved) {
      const q = bySecid.get(r.secid);
      if (q) out.set(r.symbol, q);
    }
  } catch {
    /* 落到腾讯备源 */
  }

  const missing = resolved.filter((r) => !out.has(r.symbol));
  if (missing.length) {
    const fb = await fetchQuotesTencent(missing).catch(() => new Map());
    for (const [k, v] of fb) out.set(k, v);
  }

  // ETF 补 IOPV/净值/溢价率：东财行情没有这几项，单独向腾讯要一次（只拉 ETF，别浪费请求）
  const etfs = resolved.filter((r) => isEtfCode(r.code, r.market) && out.has(r.symbol));
  if (etfs.length) {
    const fb = await fetchQuotesTencent(etfs).catch(() => new Map());
    for (const [k, v] of fb) {
      const q = out.get(k);
      if (!q || q.provider !== 'eastmoney') continue; // 腾讯备源的 quote 已自带这三个字段
      if (v.iopv !== null) q.iopv = v.iopv;
      if (v.nav !== null) q.nav = v.nav;
      if (v.premiumPct !== null) q.premiumPct = v.premiumPct;
    }
  }

  for (const [k] of out) out.get(k).provider = out.get(k).provider || 'eastmoney';
  return out;
}

/** A 股基金（ETF/LOF）代码：沪 5xxxxx、深 15/16/18xxxx */
function isEtfCode(code, market) {
  const c = String(code || '');
  if (market === MARKET.SH) return /^5\d{5}$/.test(c);
  if (market === MARKET.SZ) return /^(15|16|18)\d{4}$/.test(c);
  return false;
}

/** ulist.np 单行 -> 统一 Quote */
function uniqueQuote(row) {
  const price = num(row.f2);
  const prevClose = num(row.f18);
  const change = num(row.f4);
  const changePct = num(row.f3);
  return {
    code: row.f12,
    name: row.f14,
    market: row.f13,
    symbol: makeSymbol(row.f12, row.f13),
    price,
    prevClose,
    open: num(row.f17),
    high: num(row.f15),
    low: num(row.f16),
    change,
    changePct,
    volume: num(row.f5),      // 手
    amount: num(row.f6),      // 元
    amplitude: num(row.f7),   // 振幅 %
    turnover: num(row.f8),    // 换手率 %
    pe: num(row.f9),          // 市盈率(动)
    volRatio: num(row.f10),   // 量比
    speed: num(row.f22),      // 涨速 %
    pb: num(row.f23),         // 市净率
    change60d: num(row.f24),
    changeYtd: num(row.f25),
    marketCap: num(row.f20),  // 总市值
    floatCap: num(row.f21),   // 流通市值
    mainInflow: num(row.f62), // 主力净流入
    limitUp: num(row.f26) === 1,
    limitDown: num(row.f26) === 2,
    // 指数专属（v1.16.9）：该指数覆盖市场的涨/跌/平家数。个股行 f104~f106 为 '-' → null；
    // 上证指数=沪市全市场、深证成指=深市全市场，创业板指/沪深300 是子集（不能相加）。
    upCount: num(row.f104),
    downCount: num(row.f105),
    flatCount: num(row.f106),
    suspended: price === null || price === 0,
    currency: currencyOf(row.f13),
    // ETF 专属：IOPV/单位净值/溢价率。东财 ulist 没有这三项，
    // fetchQuotes 会再向腾讯要一次并合并进来（见 isEtfCode）
    iopv: null,
    nav: null,
    premiumPct: null,
    provider: 'eastmoney',
    ts: Date.now(),
  };
}

function currencyOf(market) {
  switch (Number(market)) {
    case MARKET.HK: return 'HKD';
    case MARKET.US_NASDAQ:
    case MARKET.US_NYSE:
    case MARKET.US_AMEX: return 'USD';
    default: return 'CNY';
  }
}

/** 备源：腾讯行情（GBK）。symbol 需带上市场前缀 */
async function fetchQuotesTencent(items) {
  const out = new Map();
  if (!items.length) return out;

  const codeOf = (r) => {
    switch (r.market) {
      case MARKET.SH: return `sh${r.code}`;
      case MARKET.SZ: return `sz${r.code}`;
      case MARKET.BJ: return `bj${r.code}`;
      case MARKET.HK: return `hk${r.code}`;
      case MARKET.US_NASDAQ: return `us${r.code}`;
      case MARKET.US_NYSE: return `us${r.code}`;
      case MARKET.US_AMEX: return `us${r.code}`;
      default: return `sh${r.code}`;
    }
  };

  const codes = items.map(codeOf);
  const text = await getGbkText(`https://qt.gtimg.cn/q=${codes.join(',')}`);
  for (const line of text.split(';')) {
    const m = /v_([a-z]{2}\d*|us[A-Z.]+)="([^"]*)"/i.exec(line.trim());
    if (!m) continue;
    const f = m[2].split('~');
    if (f.length < 40) continue;
    const tencCode = m[1];
    const found = items.find((it) => codeOf(it).toLowerCase() === tencCode.toLowerCase());
    if (!found) continue;
    // ETF 字段（实测校准 2026-11-30）：[85]=IOPV（实时基金净值估算，折溢价用它算），
    // [81]=最新单位净值（与东财官方净值一致）；其余市场这两位是空，num() 会归一成 null
    const iopv = num(f[85]);
    const nav = num(f[81]);
    const tPrice = num(f[3]);
    out.set(found.symbol, {
      code: found.code,
      name: f[1],
      market: found.market,
      symbol: found.symbol,
      price: tPrice,
      prevClose: num(f[4]),
      open: num(f[5]),
      high: num(f[33]),
      low: num(f[34]),
      change: num(f[31]),
      changePct: num(f[32]),
      volume: num(f[6]),
      amount: num(f[37]) === null ? null : num(f[37]) * 10000,
      amplitude: null,
      turnover: num(f[38]),
      pe: num(f[39]),
      volRatio: num(f[49]),
      pb: num(f[46]),
      speed: null,
      marketCap: num(f[45]) === null ? null : num(f[45]) * 100000000,
      floatCap: num(f[44]) === null ? null : num(f[44]) * 100000000,
      mainInflow: null,
      change60d: null,
      changeYtd: null,
      limitUp: false,
      limitDown: false,
      suspended: !num(f[3]),
      currency: currencyOf(found.market),
      iopv,
      nav,
      premiumPct: iopv !== null && iopv > 0 && tPrice !== null
        ? Math.round(((tPrice - iopv) / iopv) * 10000) / 100
        : null,
      provider: 'tencent',
      ts: Date.now(),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * K 线
 * ------------------------------------------------------------------ */

/** 规范符号 -> 腾讯 ifzq 代码。美股规则不稳定（要交易所后缀），返回 null 表示放弃备源 */
function tencentCode(norm) {
  switch (norm.market) {
    case MARKET.SH: return `sh${norm.code}`;
    case MARKET.SZ: return `sz${norm.code}`;
    case MARKET.BJ: return `bj${norm.code}`;
    case MARKET.HK: return `hk${norm.code}`;
    default: return null;
  }
}

/**
 * 腾讯 K 线的镜像主机池。
 * 2026-12-11 实测：web.ifzq.gtimg.cn 的 fqkline/get 被腾讯 WAF 拦成 501（跳 waf.tencent.com），
 * 同一份数据在 proxy.finance.qq.com/ifzqgtimg 下还能正常取（87ms、200、JSON 完整）；
 * mkline / minute/query 三个主机都还活着。所以别写死一个域名，轮着试。
 */
const TX_HOSTS = [
  'https://proxy.finance.qq.com/ifzqgtimg',
  'https://web.ifzq.gtimg.cn',
  'https://ifzq.gtimg.cn',
];

/** 依次试一组 URL，返回第一个拿到的 JSON；全失败抛最后一个错误 */
async function getJsonAny(urls) {
  let lastErr = null;
  for (const u of urls) {
    try {
      const j = await getJson(u);
      if (j) return j;
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

/**
 * 备源：腾讯 ifzq K 线。
 * day/week/month 走 fqkline/get（支持前/后复权），分钟线走 kline/mkline（无复权概念，原样返回）。
 * 行格式 [date, open, close, high, low, volume, ...]，amount 缺失记 null（客户端已有兼容）。
 * 注意：mkline 必须走 ifzq.gtimg.cn；web.ifzq 会 301 到不存在的 web3.ifzq.gtimg.cn。
 * @returns {Promise<{name:string|null, candles:Candle[], provider:string}>}
 */
export async function fetchKlineTencent(norm, period, adjust, count) {
  const tc = tencentCode(norm);
  if (!tc) return null;

  if (KLT[period] < 100) {
    const mp = { '1m': 'm1', '5m': 'm5', '15m': 'm15', '30m': 'm30', '60m': 'm60' }[period] || 'm5';
    const json = await getJsonAny(TX_HOSTS.map((h) => `${h}/appstock/app/kline/mkline?param=${tc},${mp},,${count}`));
    const d = json && json.data && json.data[tc];
    const key = d ? Object.keys(d).find((k) => Array.isArray(d[k]) && d[k].length) : null;
    const rows = key ? d[key] : [];
    const candles = rows.map((r) => {
      if (!Array.isArray(r) || r.length < 6) return null;
      const ts = String(r[0]);
      if (!/^\d{12}$/.test(ts)) return null;
      const date = `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)} ${ts.slice(8, 10)}:${ts.slice(10, 12)}`;
      const c = {
        date,
        open: num(r[1]), close: num(r[2]), high: num(r[3]), low: num(r[4]),
        volume: num(r[5]), amount: null, amplitude: null, changePct: null,
        change: null, turnover: null,
      };
      if (c.open === null || c.close === null) return null;
      return c;
    }).filter(Boolean).slice(-count);
    if (!candles.length) throw new Error(`腾讯分钟K线为空: ${norm.symbol}`);
    return { name: null, candles, provider: 'tencent' };
  }

  const tp = period === 'week' ? 'week' : period === 'month' ? 'month' : 'day';
  const qa = adjust === 'pre' ? 'qfq' : adjust === 'post' ? 'hfq' : '';
  // 参数槽位：param=代码,周期,起始,结束,条数,复权 —— 起始/结束留空（实测模板，2026-11-30）
  const json = await getJsonAny(TX_HOSTS.map((h) =>
    `${h}/appstock/app/fqkline/get?param=${tc},${tp},,,${count},${qa}`));
  const d = json && json.data && json.data[tc];
  const wantKey = `${qa}${tp}`;
  // 复权数据有时放在 qfqday 这类键里，有时只有 day：先要复权键，退回裸键
  const rows = d && Array.isArray(d[wantKey]) && d[wantKey].length
    ? d[wantKey]
    : (d && Array.isArray(d[tp]) ? d[tp] : []);
  const candles = rows.map((r) => {
    if (!Array.isArray(r) || r.length < 6) return null;
    const c = {
      date: String(r[0]),
      open: num(r[1]), close: num(r[2]), high: num(r[3]), low: num(r[4]),
      volume: num(r[5]), amount: null, amplitude: null, changePct: null,
      change: null, turnover: null,
    };
    if (c.open === null || c.close === null) return null;
    return c;
  }).filter(Boolean).slice(-count);
  if (!candles.length) throw new Error(`腾讯 K 线为空: ${norm.symbol}`);
  return { name: null, candles, provider: 'tencent' };
}

/**
 * 备源：腾讯当日分时（minute/query，仅 days=1）。
 * data.data.data 行格式 "HHMM 现价 累计量(手) 累计额(元)"，量额都是当日累计，
 * 均价用交易所口径 = 累计额 / (累计量*100)，与东财 trends2 的第 8 列同源同义。
 */
async function fetchTrendsTencent(norm) {
  const tc = tencentCode(norm);
  if (!tc) return null;

  const json = await getJsonAny(TX_HOSTS.map((h) => `${h}/appstock/app/minute/query?code=${tc}`));
  const d = json && json.data && json.data[tc];
  const rows = d && d.data && Array.isArray(d.data.data) ? d.data.data : [];
  const qt = d && d.qt && d.qt[tc] ? d.qt[tc] : null;
  const prevClose = qt ? num(qt[4]) : null;

  const points = [];
  let prevVol = 0;
  let prevAmt = 0;
  for (const row of rows) {
    const f = String(row).trim().split(/\s+/);
    if (f.length < 3) continue;
    const price = num(f[1]);
    if (price === null) continue;
    const cumVol = num(f[2]) || 0;
    const cumAmt = num(f[3]) || 0;
    const vol = Math.max(0, cumVol - prevVol);
    const amt = Math.max(0, cumAmt - prevAmt);
    prevVol = cumVol;
    prevAmt = cumAmt;
    points.push({
      time: `${f[0].slice(0, 2)}:${f[0].slice(2, 4)}`,
      open: null,
      high: null,
      low: null,
      price,
      volume: vol,
      amount: amt,
      avg: cumVol > 0 ? cumAmt / (cumVol * 100) : null,
    });
  }
  if (!points.length) throw new Error(`腾讯分时为空: ${norm.symbol}`);
  return { prevClose, points };
}

/**
 * 拉取 K 线。
 * @param {string} symbol 规范符号或用户输入
 * @param {{period?:string, count?:number, adjust?:'none'|'pre'|'post'}} opts
 * @returns {Promise<{symbol:string, name:string|null, period:string, adjust:string, candles:Candle[]}>}
 */
export async function fetchKline(symbol, opts = {}) {
  const period = KLT[opts.period] ? opts.period : 'day';
  const adjust = FQT[opts.adjust] !== undefined ? opts.adjust : 'pre';
  const count = clamp(Number(opts.count) || 120, 20, 800);

  let norm = normalizeSymbol(symbol);
  if (!norm) norm = await resolveSymbol(symbol);
  if (!norm) throw new Error(`无法识别的证券代码: ${symbol}`);

  const klt = KLT[period];
  const fqt = FQT[adjust];

  let parsed;
  try {
    const url =
      `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(norm.secid)}` +
      `&klt=${klt}&fqt=${fqt}&beg=0&end=20500101&lmt=${count}` +
      `&fields1=${KLINE_FIELDS1}&fields2=${KLINE_FIELDS2}`;

    /* 东财这台机器是按连接卡人的：实测同一分钟内 4 次里 3 次 UND_ERR_SOCKET、1 次正常。
       直接判死会让「K 线不可用」变成常态，所以先给自己一次重试的机会（同一秒内重连多半换到别的节点）。 */
    let json = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 2 && !json; attempt += 1) {
      try {
        json = await getJson(url);
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 120));
      }
    }
    if (!json) throw lastErr || new Error(`未获取到 K 线数据: ${norm.symbol}`);

    const data = json && json.data;
    if (!data) throw new Error(`未获取到 K 线数据: ${norm.symbol}`);

    const raw = Array.isArray(data.klines) ? data.klines : [];
    // 注意：push2his 在 beg=0&end=20500101 时会忽略 lmt，返回全部历史，必须自行截断
    const candles = raw.map(parseKlineRow).filter(Boolean).slice(-count);
    if (!candles.length) throw new Error(`K 线数据为空: ${norm.symbol}`);
    parsed = { name: data.name || null, candles, provider: 'eastmoney' };
  } catch (emErr) {
    // 主源挂了/被风控/返回空 → 腾讯备源；备源也失败就抛主源的错误
    const fb = await fetchKlineTencent(norm, period, adjust, count).catch(() => null);
    if (!fb) throw emErr;
    parsed = fb;
  }

  return {
    symbol: norm.symbol,
    code: norm.code,
    market: norm.market,
    name: parsed.name,
    period,
    adjust,
    candles: parsed.candles,
    provider: parsed.provider,
    ts: Date.now(),
  };
}

function parseKlineRow(row) {
  if (typeof row !== 'string') return null;
  const f = row.split(',');
  if (f.length < 6) return null;
  const c = {
    date: f[0],
    open: num(f[1]),
    close: num(f[2]),
    high: num(f[3]),
    low: num(f[4]),
    volume: num(f[5]),
    amount: num(f[6]),
    amplitude: num(f[7]),
    changePct: num(f[8]),
    change: num(f[9]),
    turnover: num(f[10]),
  };
  if (c.open === null || c.close === null) return null;
  return c;
}

/* ------------------------------------------------------------------ *
 * 分时（当日走势）
 * ------------------------------------------------------------------ */

const TREND_FIELDS1 = 'f1,f2,f3,f4,f5,f6,f7,f8';
const TREND_FIELDS2 = 'f51,f52,f53,f54,f55,f56,f57,f58';

/**
 * 拉取分时数据。
 *
 * 东方财富 trends2 每个交易日返回 241 个点（09:30 集合竞价 + 09:31..11:30 + 13:01..15:00），
 * 每行格式：`时间,开,收,高,低,成交量(手),成交额,均价`。
 * 均价线是交易所口径的累计成交额/累计成交量，直接取第 8 列，不要自己算。
 *
 * @param {string} symbol 规范符号或用户输入
 * @param {{days?:number}} opts days: 1=当日（默认）, 2..5=最近 N 个交易日连续显示
 * @returns {Promise<{symbol:string, code:string, market:number, name:string|null,
 *                    prevClose:number|null, days:number,
 *                    points:Array<{time:string, price:number|null, avg:number|null,
 *                                  open:number|null, high:number|null, low:number|null,
 *                                  volume:number|null, amount:number|null}>,
 *                    provider:string, ts:number}>}
 */
export async function fetchTrends(symbol, opts = {}) {
  const days = clamp(Number(opts.days) || 1, 1, 5);

  let norm = normalizeSymbol(symbol);
  if (!norm) norm = await resolveSymbol(symbol);
  if (!norm) throw new Error(`无法识别的证券代码: ${symbol}`);

  try {
    const url =
      `https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=${encodeURIComponent(norm.secid)}` +
      `&fields1=${TREND_FIELDS1}&fields2=${TREND_FIELDS2}&iscr=0&ndays=${days}`;

    const json = await getJson(url);
    const data = json && json.data;
    if (!data) throw new Error(`未获取到分时数据: ${norm.symbol}`);

    const raw = Array.isArray(data.trends) ? data.trends : [];
    const points = raw.map(parseTrendRow).filter(Boolean);
    if (!points.length) throw new Error(`分时数据为空: ${norm.symbol}`);

    return {
      symbol: norm.symbol,
      code: norm.code,
      market: norm.market,
      name: data.name || null,
      prevClose: num(data.preClose) ?? num(data.prePrice) ?? null,
      days,
      points,
      provider: 'eastmoney',
      ts: Date.now(),
    };
  } catch (emErr) {
    // 腾讯只有当日分时；多日分时没有备源，主源失败只能原样抛错
    if (days !== 1) throw emErr;
    const fb = await fetchTrendsTencent(norm).catch(() => null);
    if (!fb) throw emErr;
    return {
      symbol: norm.symbol,
      code: norm.code,
      market: norm.market,
      name: norm.name || null,
      prevClose: fb.prevClose,
      days: 1,
      points: fb.points,
      provider: 'tencent',
      ts: Date.now(),
    };
  }
}

function parseTrendRow(row) {
  if (typeof row !== 'string') return null;
  const f = row.split(',');
  if (f.length < 3) return null;
  const price = num(f[2]);
  if (price === null) return null;
  return {
    time: f[0],
    open: num(f[1]),
    price, // 第 3 列是"收"，分时图上画的就是它
    high: num(f[3]),
    low: num(f[4]),
    volume: num(f[5]),
    amount: num(f[6]),
    avg: num(f[7]), // 交易所口径均价（均价线）
  };
}

/* ------------------------------------------------------------------ *
 * 五档盘口
 * ------------------------------------------------------------------ */

/**
 * 买卖五档。价格字段用 fltt=2 直接给到小数，量单位是"手"。
 *
 * ⚠️ 这个接口必须**不带 `fields` 参数**：显式列字段时东方财富会把 f11..f20 / f31..f40
 * 这一整段买卖盘字段丢掉，只回 f43..f58。不带 fields 时返回全部 58 个字段，五档齐全。
 *
 * 字段映射（已实测核对）：
 *   卖5=f31/f32  卖4=f33/f34  卖3=f35/f36  卖2=f37/f38  卖1=f39/f40
 *   买1=f19/f20  买2=f17/f18  买3=f15/f16  买4=f13/f14  买5=f11/f12
 *
 * @param {string} symbol
 * @returns {Promise<{symbol:string, code:string, market:number, name:string|null,
 *                    price:number|null, prevClose:number|null, open:number|null,
 *                    high:number|null, low:number|null, volume:number|null, amount:number|null,
 *                    bids:Array<{price:number|null, volume:number|null}>,
 *                    asks:Array<{price:number|null, volume:number|null}>,
 *                    bidVolume:number, askVolume:number,
 *                    commissionDiff:number,
 *                    commissionRatio:number|null,
 *                    provider:string, ts:number}>}
 *   commissionRatio 是**百分数**（口径 -100 ~ +100，例如 -19.53），不是 0.1953 这种小数。
 *   展示端直接用，别再乘 100。
 */
export async function fetchOrderBook(symbol) {
  let norm = normalizeSymbol(symbol);
  if (!norm) norm = await resolveSymbol(symbol);
  if (!norm) throw new Error(`无法识别的证券代码: ${symbol}`);

  const url =
    `https://push2.eastmoney.com/api/qt/stock/get?secid=${encodeURIComponent(norm.secid)}` +
    `&invt=2&fltt=2`;

  /* 主源被风控时会直接断连（UND_ERR_SOCKET，不是 HTTP 错误），
     所以这里不能只 catch HTTP 状态：整段都要能落到腾讯备源。 */
  const json = await getJson(url).catch((e) => ({ __err: e }));
  const d = json && json.data;
  if (!d) {
    const fb = await fetchOrderBookTencent(norm).catch(() => null);
    if (fb) return fb;
    if (json && json.__err) throw json.__err;
    throw new Error(`未获取到盘口数据: ${norm.symbol}`);
  }

  // 买盘：买1 在最前（f19/f20），依次到买5（f11/f12）
  const bids = [
    { price: num(d.f19), volume: num(d.f20) },
    { price: num(d.f17), volume: num(d.f18) },
    { price: num(d.f15), volume: num(d.f16) },
    { price: num(d.f13), volume: num(d.f14) },
    { price: num(d.f11), volume: num(d.f12) },
  ];
  // 卖盘：卖1 在最前（f39/f40），依次到卖5（f31/f32）
  const asks = [
    { price: num(d.f39), volume: num(d.f40) },
    { price: num(d.f37), volume: num(d.f38) },
    { price: num(d.f35), volume: num(d.f36) },
    { price: num(d.f33), volume: num(d.f34) },
    { price: num(d.f31), volume: num(d.f32) },
  ];

  /* 收盘后 / 集合竞价时东财只给第 1 档，其余档位 f31/f32 这类字段会「有价无量」
     或「无量无价」。统一成两档口径：没有价就是空档（价量都 null），
     有价但量缺失补 0，否则客户端会画出「有价格、手数 —」的怪行。 */
  const cleanLevel = (r) => {
    const price = r.price != null && r.price !== 0 ? r.price : null;
    if (price == null) return { price: null, volume: null };
    return { price, volume: Number.isFinite(r.volume) ? r.volume : 0 };
  };
  for (let i = 0; i < bids.length; i++) bids[i] = cleanLevel(bids[i]);
  for (let i = 0; i < asks.length; i++) asks[i] = cleanLevel(asks[i]);

  // 指数、部分基金没有盘口
  const hasBook = [...bids, ...asks].some((r) => r.price !== null);
  if (!hasBook) throw new Error(`该品种没有五档盘口数据: ${norm.symbol}`);

  const sum = (rows) =>
    rows.reduce((acc, r) => acc + (Number.isFinite(r.volume) ? r.volume : 0), 0);
  const bidVolume = sum(bids);
  const askVolume = sum(asks);
  const total = bidVolume + askVolume;

  return {
    symbol: norm.symbol,
    code: norm.code,
    market: norm.market,
    name: d.f58 || null,
    price: num(d.f43),
    prevClose: num(d.f60),
    open: num(d.f46),
    high: num(d.f44),
    low: num(d.f45),
    volume: num(d.f47),
    amount: num(d.f48),
    bids,
    asks,
    bidVolume,
    askVolume,
    // 委差 = 买盘总量 - 卖盘总量；委比 = 委差 / 总量 * 100。自己算，不依赖 f191/f192
    // （那两个字段在 fltt=2 下经常是空的）。
    commissionDiff: bidVolume - askVolume,
    commissionRatio: total > 0 ? ((bidVolume - askVolume) / total) * 100 : null,
    provider: 'eastmoney',
    ts: Date.now(),
  };
}

/**
 * 备源：腾讯五档盘口（GBK 文本，同一套字段下标见下）。
 *
 * 下标实测（2026-12-11 用 sh600000 逐位核对）：
 *   买1=f9/f10  买2=f11/f12  买3=f13/f14  买4=f15/f16  买5=f17/f18
 *   卖1=f19/f20 卖2=f21/f22  卖3=f23/f24  卖4=f25/f26  卖5=f27/f28
 * 量单位是「手」，与东财 f20/f40 口径一致，可以直接混用。
 * 指数/停牌时这一整段是 0.00 / 0，交给调用方按「没有盘口」处理。
 */
export async function fetchOrderBookTencent(norm) {
  const tc = tencentCode(norm);
  if (!tc) throw new Error(`腾讯盘口不支持该市场: ${norm.symbol}`);
  const text = await getGbkText(`https://qt.gtimg.cn/q=${tc}`);
  const m = /="([^"]*)"/.exec(text);
  if (!m) throw new Error(`腾讯盘口返回格式异常: ${norm.symbol}`);
  const f = m[1].split('~');
  if (f.length < 30) throw new Error(`腾讯盘口字段不足: ${norm.symbol}`);

  const lvl = (pi, vi) => ({ price: num(f[pi]), volume: num(f[vi]) });
  const bids = [lvl(9, 10), lvl(11, 12), lvl(13, 14), lvl(15, 16), lvl(17, 18)];
  const asks = [lvl(19, 20), lvl(21, 22), lvl(23, 24), lvl(25, 26), lvl(27, 28)];

  // 0.00 在腾讯里等于「没有这一档」，统一成 null，免得界面显示一排 0.00
  const clean = (rows) => rows.map((r) => ({
    price: r.price === 0 ? null : r.price,
    volume: r.volume === 0 ? null : r.volume,
  }));
  const bidsC = clean(bids);
  const asksC = clean(asks);
  const hasBook = [...bidsC, ...asksC].some((r) => r.price !== null);
  if (!hasBook) throw new Error(`该品种没有五档盘口数据: ${norm.symbol}`);

  const sum = (rows) => rows.reduce((acc, r) => acc + (Number.isFinite(r.volume) ? r.volume : 0), 0);
  const bidVolume = sum(bidsC);
  const askVolume = sum(asksC);
  const total = bidVolume + askVolume;
  const price = num(f[3]);

  return {
    symbol: norm.symbol,
    code: norm.code,
    market: norm.market,
    name: f[1] || null,
    price,
    prevClose: num(f[4]),
    open: num(f[5]) === 0 ? null : num(f[5]),
    high: num(f[33]) === 0 ? null : num(f[33]),
    low: num(f[34]) === 0 ? null : num(f[34]),
    volume: num(f[6]),
    amount: num(f[37]) === null ? null : num(f[37]) * 10000,
    bids: bidsC,
    asks: asksC,
    bidVolume,
    askVolume,
    commissionDiff: bidVolume - askVolume,
    commissionRatio: total > 0 ? ((bidVolume - askVolume) / total) * 100 : null,
    provider: 'tencent',
    ts: Date.now(),
  };
}

/* ------------------------------------------------------------------ *
 * 搜索
 * ------------------------------------------------------------------ */
const SEARCH_TOKEN = 'D43BF722C8E33BDC906FB84D85E326E8';

/**
 * 按代码 / 名称 / 拼音搜索证券。
 *
 * 主源：search-codetable（纯 JSON，code/shortName/market/pinyin 字段齐全，
 *       实测中文名、拼音、代码、美股代码全部能命中）。
 * 备源：searchapi/suggest（老接口。个别网络条件会返回 JSONP，或被上游换成
 *       股吧用户搜索的 result.passportWeb，所以只当兜底）。
 *
 * @returns {Promise<Array<{code,name,symbol,secid,market,marketName,type}>>}
 */
export async function searchStock(keyword, limit = 12) {
  const q = String(keyword || '').trim();
  if (!q) return [];

  let hits = [];
  try {
    hits = await searchByCodetable(q, limit);
  } catch {
    hits = [];
  }
  if (!hits.length) {
    try {
      hits = await searchBySuggest(q, limit);
    } catch {
      hits = [];
    }
  }
  if (!hits.length) return [];

  // 把完全匹配排前面
  const upper = q.toUpperCase();
  hits.sort((a, b) => score(b) - score(a));
  function score(h) {
    let s = 0;
    if (h.code === upper) s += 100;
    if (h.name === q) s += 90;
    if (h.code.startsWith(upper)) s += 30;
    if (h.pinyin && String(h.pinyin).toUpperCase().startsWith(upper)) s += 20;
    // 主板/创业板/科创板优先于港美，港美优先于概念板块、债券、期货
    if (h.market === MARKET.SH || h.market === MARKET.SZ) s += 6;
    else if (h.market === MARKET.HK) s += 4;
    else if (h.market === MARKET.US_NASDAQ || h.market === MARKET.US_NYSE || h.market === MARKET.US_AMEX) s += 3;
    if (/股|指数|基金/.test(String(h.marketName || ''))) s += 2;
    return s;
  }
  return hits;
}

/** 东财代码表搜索（纯 JSON） */
async function searchByCodetable(q, limit) {
  const url =
    'https://search-codetable.eastmoney.com/codetable/search/web' +
    '?client=web&clientType=webSuggest&clientVersion=lastest' +
    `&pageIndex=1&pageSize=${clamp(limit, 1, 30)}` +
    `&keyword=${encodeURIComponent(q)}`;
  const json = await getJson(url, { headers: { Referer: 'https://www.eastmoney.com/' } });
  const rows = (json && Array.isArray(json.result) && json.result) || [];
  const hits = [];
  for (const r of rows) {
    const code = String(r.code || '').toUpperCase();
    const market = Number(r.market);
    if (!code || !Number.isFinite(market)) continue;
    hits.push({
      code,
      name: r.shortName || code,
      pinyin: r.pinyin || '',
      symbol: makeSymbol(code, market),
      secid: `${market}.${code}`,
      market,
      marketName: r.securityTypeName || '',
      type: Array.isArray(r.securityType) ? String(r.securityType[0] ?? '') : '',
      marketType: r.smallType != null ? String(r.smallType) : '',
    });
  }
  return hits;
}

/** 东财 suggest 搜索（老接口，JSONP 由 getJson 内部剥壳） */
async function searchBySuggest(q, limit) {
  const url =
    `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(q)}` +
    `&type=14&token=${SEARCH_TOKEN}&count=${clamp(limit, 1, 30)}`;
  const json = await getJson(url, { headers: { Referer: 'https://www.eastmoney.com/' } });
  const rows =
    (json && json.QuotationCodeTable && json.QuotationCodeTable.Data) || [];

  const hits = [];
  for (const r of rows) {
    const quoteId = r.QuoteID || (r.MktNum !== undefined ? `${r.MktNum}.${r.Code}` : null);
    if (!quoteId) continue;
    const market = Number(String(quoteId).split('.')[0]);
    const code = String(r.Code || '').toUpperCase();
    hits.push({
      code,
      name: r.Name,
      pinyin: r.PinYin || '',
      symbol: makeSymbol(code, market),
      secid: quoteId,
      market,
      marketName: r.SecurityTypeName || r.Classify || '',
      type: r.SecurityType || '',
      marketType: r.MarketType || '',
    });
  }
  return hits;
}

/** 解析任意输入为规范符号，必要时走搜索（美股、指数等） */
export async function resolveSymbol(input) {
  const direct = normalizeSymbol(input);
  if (direct) return direct;
  const hits = await searchStock(input, 5).catch(() => []);
  if (!hits.length) return null;
  const best = hits[0];
  return { symbol: best.symbol, code: best.code, market: best.market, secid: best.secid, name: best.name };
}

/* ------------------------------------------------------------------ *
 * 资金流向（多日）
 * ------------------------------------------------------------------ */

/**
 * 个股 / ETF 的日级资金流向（东方财富 fflow daykline）。
 *
 * 每行格式：`日期,主力净流入,小单,中单,大单,超大单,主力占比,小单占比,中单占比,大单占比,超大单占比,收盘价,涨跌幅`
 * 金额单位：元；主力 = 大单 + 超大单。ETF 的这个口径是**二级市场按单笔金额**统计的，
 * 和一级市场申赎不是一回事，不能互相替代。
 *
 * @param {string} symbol 规范符号或用户输入
 * @param {{days?:number}} opts 返回最近 N 个交易日（默认 30）
 * @returns {Promise<{symbol:string,code:string,market:number,name:string|null,
 *                    days:Array<{date:string,main:number|null,small:number|null,mid:number|null,
 *                                big:number|null,superBig:number|null,mainPct:number|null,
 *                                close:number|null,chgPct:number|null}>,
 *                    provider:string, ts:number}>}
 */
export async function fetchFundFlow(symbol, opts = {}) {
  const days = clamp(Number(opts.days) || 30, 5, 120);

  let norm = normalizeSymbol(symbol);
  if (!norm) norm = await resolveSymbol(symbol);
  if (!norm) throw new Error(`无法识别的证券代码: ${symbol}`);

  const url =
    `https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?lmt=0&klt=101` +
    `&secid=${encodeURIComponent(norm.secid)}` +
    `&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63`;

  const json = await getJson(url);
  const data = json && json.data;
  if (!data || !Array.isArray(data.klines)) throw new Error(`未获取到资金流向: ${norm.symbol}`);

  const rows = data.klines.map(parseFlowRow).filter(Boolean).slice(-days);
  if (!rows.length) throw new Error(`资金流向为空: ${norm.symbol}`);

  return {
    symbol: norm.symbol,
    code: norm.code,
    market: norm.market,
    name: data.name || null,
    days: rows,
    provider: 'eastmoney',
    ts: Date.now(),
  };
}

function parseFlowRow(row) {
  if (typeof row !== 'string') return null;
  const f = row.split(',');
  if (f.length < 6) return null;
  return {
    date: f[0],
    main: num(f[1]),
    small: num(f[2]),
    mid: num(f[3]),
    big: num(f[4]),
    superBig: num(f[5]),
    mainPct: num(f[6]),
    close: num(f[11]),
    chgPct: num(f[12]),
  };
}

/* ------------------------------------------------------------------ *
 * 基金 / ETF 持仓成分股
 * ------------------------------------------------------------------ */

/**
 * 拉取基金/ETF 的前十大重仓股（天天基金 F10，公开 HTML）。
 *
 * 只对基金代码有意义；个股代码会 404，调用方自行 catch。
 * 返回的 `weight` 是占基金净值比例（%），不是流通股占比。
 *
 * @param {string} code 6 位基金代码，例如 515050
 * @param {{top?:number}} opts 取前 N 只（默认 10）
 * @returns {Promise<{code:string,name:string|null,asOf:string|null,top:number,
 *                    holdings:Array<{symbol:string,code:string,market:number,name:string,
 *                                     weight:number|null,shares:number|null,value:number|null}>,
 *                    provider:string, ts:number}>}
 */
export async function fetchEtfHoldings(code, opts = {}) {
  const top = clamp(Number(opts.top) || 10, 1, 20);
  const clean = String(code || '').replace(/\D/g, '').slice(0, 6);
  if (!clean) throw new Error('缺少基金代码');

  const url =
    `https://fundf10.eastmoney.com/FundArchivesDatas.aspx?type=jjcc&code=${encodeURIComponent(clean)}` +
    `&topline=${top}`;
  const text = await getText(url, { headers: { Referer: 'https://fundf10.eastmoney.com/' } });
  const body = text.replace(/\\"/g, '"');

  const nameMatch = /<a title='([^']+)'/.exec(body);
  const asOfMatch = /截止至：<font[^>]*>([\d-]+)<\/font>/.exec(body);
  const secidsMatch = /id='gpdmList'>([^<]*)<\/div>/.exec(body);
  const secids = secidsMatch
    ? secidsMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  const holdings = [];
  const rowRe = /<tr>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = rowRe.exec(body))) {
    const tr = m[1];
    const link = /unify\/r\/(\d+)\.(\d{6})'[^>]*>(\d{6})<\/a>/.exec(tr);
    const nameM = /class='tol'><a[^>]*>([^<]+)<\/a>/.exec(tr);
    if (!link || !nameM) continue;
    const market = Number(link[1]);
    const stockCode = link[3];
    const tors = [...tr.matchAll(/<td class='tor'>([^<]*)<\/td>/g)].map((x) => x[1].trim());
    const weightRaw = tors.length >= 3 ? tors[tors.length - 3] : '';
    const sharesRaw = tors.length >= 2 ? tors[tors.length - 2] : '';
    const valueRaw = tors.length >= 1 ? tors[tors.length - 1] : '';
    holdings.push({
      symbol: makeSymbol(stockCode, market),
      code: stockCode,
      market,
      name: nameM[1],
      weight: /%$/.test(weightRaw) ? num(weightRaw.replace('%', '')) : null,
      shares: num(sharesRaw.replace(/,/g, '')),
      value: num(valueRaw.replace(/,/g, '')),
    });
    if (holdings.length >= top) break;
  }

  if (!holdings.length) throw new Error(`未获取到基金持仓: ${clean}`);

  return {
    code: clean,
    name: nameMatch ? nameMatch[1] : null,
    asOf: asOfMatch ? asOfMatch[1] : null,
    top,
    holdings,
    secids,
    provider: 'eastmoney',
    ts: Date.now(),
  };
}

/**
 * 基金份额申赎（天天基金「规模变动」季报）。
 * 返回每个报告期的申购/赎回/期末总份额/净资产，值是「亿份 / 亿元」。
 *
 * @param {string} code 6 位基金代码
 * @param {{limit?: number}} [opts]
 * @returns {Promise<{code:string, rows:Array<{date:string, subscribe:number|null,
 *                    redeem:number|null, shares:number|null, netAssets:number|null,
 *                    changePct:number|null}>, provider:string, ts:number}>}
 */
export async function fetchFundShares(code, opts = {}) {
  const limit = clamp(Number(opts.limit) || 8, 1, 40);
  const clean = String(code || '').replace(/\D/g, '').slice(0, 6);
  if (!clean) throw new Error('缺少基金代码');

  const url =
    `https://fundf10.eastmoney.com/FundArchivesDatas.aspx?type=gmbd&code=${encodeURIComponent(clean)}`;
  const text = await getText(url, {
    headers: { Referer: `https://fundf10.eastmoney.com/gmbd_${clean}.html` },
  });
  const body = text.replace(/\\"/g, '"');

  const rows = [];
  const rowRe = /<tr>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = rowRe.exec(body))) {
    const tr = m[1];
    const tds = [...tr.matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map((x) => x[1].trim());
    if (tds.length < 6) continue;
    const date = tds[0];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const numOf = (raw) => (raw === '---' ? null : num(raw.replace(/[,%]/g, '')));
    rows.push({
      date,
      subscribe: numOf(tds[1]),
      redeem: numOf(tds[2]),
      shares: numOf(tds[3]),
      netAssets: numOf(tds[4]),
      changePct: numOf(tds[5]),
    });
    if (rows.length >= limit) break;
  }

  if (!rows.length) throw new Error(`未获取到基金份额数据: ${clean}`);

  return { code: clean, rows, provider: 'eastmoney', ts: Date.now() };
}

/**
 * 基金当前总份额快照（东方财富行情接口 f84，单位：份）。
 * 只在交易时段/收盘后返回最新值，可用于逐日累积成份额序列。
 *
 * @param {string} code 6 位基金代码
 * @returns {Promise<{code:string, name:string|null, shares:number, price:number|null,
 *                    provider:string, ts:number}>}
 */
export async function fetchFundShareSnapshot(code) {
  const clean = String(code || '').replace(/\D/g, '').slice(0, 6);
  if (!clean) throw new Error('缺少基金代码');
  const market = clean.startsWith('5') ? 1 : 0;
  const url =
    `https://push2.eastmoney.com/api/qt/stock/get?secid=${market}.${clean}` +
    '&fields=f43,f57,f58,f84';
  const json = await getJson(url);
  const data = json && json.data;
  const shares = data && num(data.f84);
  if (!shares) throw new Error(`未获取到基金份额快照: ${clean}`);
  return {
    code: clean,
    name: data.f58 || null,
    shares,
    price: data.f43 != null ? num(data.f43) / 1000 : null,
    provider: 'eastmoney',
    ts: Date.now(),
  };
}

/* ------------------------------------------------------------------ *
 * 板块归属 + 个股基本面（AI 数据包的「板块对照」）
 * ------------------------------------------------------------------ */

/**
 * 个股所属的行业/地域/概念板块，连带每个板块当日的涨跌、主力净流入与涨跌家数。
 *
 * 东财 slist spt=3 一条请求全带回；返回顺序由细到粗（航空装备Ⅲ -> Ⅱ -> 国防军工 -> …），
 * **前几条是行业板块，后面混着地域/概念/指数类**，展示端原样给出即可，由模型自己分辨。
 * ETF 与指数没有板块归属（接口回 rc:102 data:null），会抛错，调用方 catch 掉就行。
 *
 * @param {string} symbol 规范符号或用户输入
 * @param {{limit?:number}} opts 最多取几个板块（默认 12）
 * @returns {Promise<{symbol:string,code:string,
 *   boards:Array<{code:string,name:string,chgPct:number|null,mainInflow:number|null,
 *                 upCount:number|null,downCount:number|null}>,provider:string,ts:number}>}
 */
export async function fetchStockBoards(symbol, opts = {}) {
  const limit = clamp(Number(opts.limit) || 12, 1, 30);
  let norm = normalizeSymbol(symbol);
  if (!norm) norm = await resolveSymbol(symbol);
  if (!norm) throw new Error(`无法识别的证券代码: ${symbol}`);

  const url =
    `https://push2.eastmoney.com/api/qt/slist/get?spt=3&secid=${encodeURIComponent(norm.secid)}` +
    `&fields=f12,f14,f3,f62,f104,f105&pn=1&pz=${limit}&po=1&np=1&fltt=2&invt=2`;
  const json = await getJson(url, { headers: { Referer: 'https://quote.eastmoney.com/' } });
  const rows = json && json.data && Array.isArray(json.data.diff) ? json.data.diff : [];

  const boards = [];
  for (const r of rows) {
    const code = String(r.f12 || '');
    if (!/^BK\d+/i.test(code)) continue;
    boards.push({
      code,
      name: String(r.f14 || ''),
      chgPct: num(r.f3),
      mainInflow: num(r.f62),
      upCount: num(r.f104),
      downCount: num(r.f105),
    });
  }
  if (!boards.length) throw new Error(`未获取到板块归属: ${norm.symbol}`);
  return { symbol: norm.symbol, code: norm.code, boards, provider: 'eastmoney', ts: Date.now() };
}

/**
 * 个股基本面快照（东财 stock/get 派生字段，均为「最新报告期/TTM」口径）。
 * 金额单位：元；比率单位：%。ETF 没有这些字段，关键值全空时会抛错。
 *
 * @param {string} symbol 规范符号或用户输入
 * @returns {Promise<{symbol:string,code:string,peTtm:number|null,peDyn:number|null,
 *   pb:number|null,totalMarket:number|null,floatMarket:number|null,turnover:number|null,
 *   eps:number|null,bvps:number|null,roe:number|null,netProfit:number|null,
 *   revenue:number|null,revenueYoy:number|null,profitYoy:number|null,
 *   grossMargin:number|null,netMargin:number|null,debtRatio:number|null,
 *   provider:string,ts:number}>}
 */
export async function fetchFundamentals(symbol) {
  let norm = normalizeSymbol(symbol);
  if (!norm) norm = await resolveSymbol(symbol);
  if (!norm) throw new Error(`无法识别的证券代码: ${symbol}`);

  const url =
    `https://push2.eastmoney.com/api/qt/stock/get?secid=${encodeURIComponent(norm.secid)}` +
    '&fields=f55,f58,f84,f85,f92,f105,f116,f117,f162,f163,f167,f168,f173,f183,f184,f185,f186,f187,f188' +
    '&fltt=2&invt=2';
  const json = await getJson(url, { headers: { Referer: 'https://quote.eastmoney.com/' } });
  const d = json && json.data;
  if (!d || (num(d.f162) === null && num(d.f116) === null)) {
    throw new Error(`未获取到基本面数据: ${norm.symbol}`);
  }
  return {
    symbol: norm.symbol,
    code: norm.code,
    name: String(d.f58 || '') || null,
    peTtm: num(d.f162),
    peDyn: num(d.f163),
    pb: num(d.f167),
    totalMarket: num(d.f116),
    floatMarket: num(d.f117),
    turnover: num(d.f168),
    eps: num(d.f55),
    bvps: num(d.f92),
    roe: num(d.f173),
    netProfit: num(d.f105),
    revenue: num(d.f183),
    revenueYoy: num(d.f184),
    profitYoy: num(d.f185),
    grossMargin: num(d.f186),
    netMargin: num(d.f187),
    debtRatio: num(d.f188),
    provider: 'eastmoney',
    ts: Date.now(),
  };
}

/* ------------------------------------------------------------------ *
 * 财报/除权日历（东财数据中心，仅 A 股）
 * ------------------------------------------------------------------ */

/**
 * 除权除息 + 业绩预告 + 限售解禁。三类各取最近若干条，调用方自行按日期筛「未来 N 天」。
 * 财报「预约披露时间」的东财报表已下线（RPT_PUBLIC_BS_APPOINT 等均 404），故不含该项。
 *
 * @param {string} symbol 规范符号或用户输入
 * @returns {Promise<{symbol:string, code:string, name:string|null,
 *   dividends:Array<{exDate:string, bonus:number|null, transferRatio:number|null,
 *                    bonusRatio:number|null, progress:string}>,
 *   forecasts:Array<{noticeDate:string, reportDate:string, type:string,
 *                    finance:string, content:string, changeLow:number|null, changeHigh:number|null}>,
 *   lockups:Array<{freeDate:string, type:string, shares:number|null, ratio:number|null}>,
 *   provider:string, ts:number}>}
 */
export async function fetchCalendar(symbol, opts = {}) {
  let norm = normalizeSymbol(symbol);
  if (!norm) norm = await resolveSymbol(symbol);
  if (!norm) throw new Error(`无法识别的证券代码: ${symbol}`);
  if (norm.market !== MARKET.SH && norm.market !== MARKET.SZ && norm.market !== MARKET.BJ) {
    throw new Error('日历只支持 A 股标的');
  }
  const limits = {
    dividends: Math.min(20, Math.max(1, Number(opts.dividendCount) || 8)),
    forecasts: Math.min(10, Math.max(1, Number(opts.forecastCount) || 4)),
    lockups: Math.min(20, Math.max(1, Number(opts.lockupCount) || 6)),
  };

  const dc = (name, sort, pageSize) =>
    `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=${name}&columns=ALL` +
    `&filter=${encodeURIComponent(`(SECURITY_CODE="${norm.code}")`)}` +
    `&pageNumber=1&pageSize=${pageSize}&sortColumns=${sort}&sortTypes=-1&source=WEB&client=WEB`;
  const dcRows = (j) => (j && j.result && Array.isArray(j.result.data) ? j.result.data : []);

  // 串行而非并发：数据中心接口有风控，小步慢走
  const [divJ, predJ, liftJ] = [
    await getJson(dc('RPT_SHAREBONUS_DET', 'EX_DIVIDEND_DATE', 40), { headers: { Referer: 'https://data.eastmoney.com/' } }).catch(() => null),
    await getJson(dc('RPT_PUBLIC_OP_NEWPREDICT', 'NOTICE_DATE', 12), { headers: { Referer: 'https://data.eastmoney.com/' } }).catch(() => null),
    await getJson(dc('RPT_LIFT_STAGE', 'FREE_DATE', 40), { headers: { Referer: 'https://data.eastmoney.com/' } }).catch(() => null),
  ];

  const dividends = dcRows(divJ)
    .filter((r) => r.EX_DIVIDEND_DATE)
    .slice(0, limits.dividends)
    .map((r) => ({
      exDate: String(r.EX_DIVIDEND_DATE).slice(0, 10),
      bonus: num(r.PRETAX_BONUS_RMB),        // 每股派息（税前，元）
      transferRatio: num(r.TRANSFER_RATIO),  // 每10股转增
      bonusRatio: num(r.BONUS_RATIO),        // 每10股送股
      progress: r.ASSIGN_PROGRESS ? String(r.ASSIGN_PROGRESS) : '',
    }));

  const forecasts = dcRows(predJ)
    .filter((r) => r.NOTICE_DATE)
    // 同一天会出营收+净利两条预告，按报告期+科目去重
    .filter((r, i, all) => all.findIndex((x) =>
      String(x.NOTICE_DATE) === String(r.NOTICE_DATE) && x.PREDICT_FINANCE === r.PREDICT_FINANCE) === i)
    .slice(0, limits.forecasts)
    .map((r) => ({
      noticeDate: String(r.NOTICE_DATE).slice(0, 10),
      reportDate: String(r.REPORT_DATE || '').slice(0, 10),
      type: r.PREDICT_TYPE ? String(r.PREDICT_TYPE) : '',
      finance: r.PREDICT_FINANCE ? String(r.PREDICT_FINANCE) : '',
      content: r.PREDICT_CONTENT ? String(r.PREDICT_CONTENT).slice(0, 160) : '',
      changeLow: num(r.ADD_AMP_LOWER),
      changeHigh: num(r.ADD_AMP_UPPER),
    }));

  const lockups = dcRows(liftJ)
    .filter((r) => r.FREE_DATE)
    .slice(0, limits.lockups)
    .map((r) => ({
      freeDate: String(r.FREE_DATE).slice(0, 10),
      type: r.LIMITED_STOCK_TYPE ? String(r.LIMITED_STOCK_TYPE) : '',
      shares: num(r.FREE_SHARES_NUM),
      ratio: num(r.FREE_RATIO),
    }));

  return {
    symbol: norm.symbol,
    code: norm.code,
    name: null,
    dividends,
    forecasts,
    lockups,
    provider: 'eastmoney-datacenter',
    ts: Date.now(),
  };
}

/* ------------------------------------------------------------------ *
 * 杂项
 * ------------------------------------------------------------------ */

export function dedupe(arr) {
  return Array.from(new Set(arr));
}

export function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

export const PROVIDER_META = {
  periods: Object.keys(KLT),
  adjusts: Object.keys(FQT),
  markets: MARKET,
};
