/**
 * dsh-stock-bar / lib/index.js  —— Host 半边
 *
 * 职责：把行情数据源与本地持仓存储包装成同源 HTTP 路由，供 Client 半边（顶部状态栏）
 * 通过 fetch('/api/stock-bar/...') 读取。浏览器直连 webServer；Electron 下
 * 该 fetch 由桌面宿主经 IPC 桥接，两种形态都走相对路径，无需配置端口。
 *
 * 路由表（kind: 'exact'）：
 *   GET  /api/stock-bar/state          行情条所需的全部数据（行情+持仓+盈亏+设置+预警）
 *   GET  /api/stock-bar/kline          K 线数据
 *   GET  /api/stock-bar/trends         分时数据（当日/多日）
 *   GET  /api/stock-bar/orderbook      五档盘口
 *   GET  /api/stock-bar/search         代码/名称/拼音搜索
 *   GET  /api/stock-bar/trades         交易流水 + 已实现盈亏（加权平均成本法）
 *   GET  /api/stock-bar/health         自检（数据源连通性、存储路径）
 *   POST /api/stock-bar/items/save     新增/修改持仓
 *   POST /api/stock-bar/items/remove   删除
 *   POST /api/stock-bar/settings/save  保存设置
 *   POST /api/stock-bar/trades/save    记一笔买入/卖出
 *   POST /api/stock-bar/trades/remove  删除一笔流水
 *   POST /api/stock-bar/trades/clear   清空流水（可按 symbol）
 *   POST /api/stock-bar/trades/apply   按流水反推持仓，写回 items
 *   POST /api/stock-bar/alerts/save    新建/修改预警
 *   POST /api/stock-bar/alerts/remove  删除预警
 *   POST /api/stock-bar/alerts/ack     确认（解除已触发标记，重新武装）
 *   GET  /api/stock-bar/alerts/history 预警触发历史（最新在前，?limit=50）
 *   POST /api/stock-bar/alerts/history/clear  清空触发历史
 *   GET  /api/stock-bar/equity         组合净值曲线（一天一个点，升序）
 *   POST /api/stock-bar/equity/clear   清空净值历史
 *   GET  /api/stock-bar/ai/models      可用模型目录（转发宿主已挂的 dsh-llm 服务）
 *   POST /api/stock-bar/ai/analyze     AI 分析：取数→组装数据包→调模型，NDJSON 流式回传
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { PortfolioStore, computePosition, computeTotals, computeRealized, computeSimAccount } from './store.js';
import { fetchQuotes, fetchKline, fetchTrends, fetchOrderBook, fetchFundFlow, fetchEtfHoldings, fetchFundShares, fetchFundShareSnapshot, fetchStockBoards, fetchFundamentals, fetchCalendar, searchStock, resolveSymbol, normalizeSymbol } from './providers.js';
import {
  summarizeCandles, condenseCandles, summarizeTrends, summarizeBook,
  summarizeTrades, summarizeFundFlow, summarizeHoldings, summarizeShares,
  summarizeSector, summarizeFundamentals, buildDataPack, buildMessages, aggregateCandles,
  parsePlan, PROMPT_VERSION, buildChatMessages, parseAutoTimes,
} from './analysis.js';
import {
  scoreUniverse, targetWeights, targetWeightsDetail, riskState, checkBuy, exitSignal, planOrders, backtest,
  planExitCut, normalizeExitState, pruneExitState,
  normalizeSimHighWater, highWaterOf,
  exitTimingGate, marketTemperature, parseClock,
  normalizeCfg, describeScore, factorsAt, FACTOR_DEFS, DEFAULT_QUANT_CFG, MIN_BARS,
  DEFAULT_WEIGHTS, WEIGHT_BOUNDS,
  applyOverlayWeights, normalizeOverlay, DEFAULT_UNIVERSE, pickRandomUniverse, etfTag,
  reviewMetrics, feeOf, rebalanceSchedule, tradingDaysBetween, smartRebalance,
} from './quant.js';

export const name = 'dsh-stock-bar';
/** 依赖 webServer 服务注册 HTTP 路由。 */
export const inject = ['webServer'];
export const ROUTE_PREFIX = '/api/stock-bar';

/**
 * 插件版本：直接读同目录上一层的 package.json，不要在代码里再写一份常量。
 * 之前 health 路由硬编码成 1.0.0，package.json 早就 1.14.x 了，自检页一直显示旧版本。
 */
const PLUGIN_VERSION = (() => {
  try {
    return createRequire(import.meta.url)('../package.json').version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/** 行情缓存存活时间：避免多个窗口各自轮询时把上游打爆 */
const QUOTE_TTL_MS = 2000;
const SEARCH_TTL_MS = 60_000;
const KLINE_TTL_MS = 15_000;
/** 分时/盘口只在交易时段频繁变，缓存短一点 */
const TREND_TTL_MS = 20_000;
const BOOK_TTL_MS = 3_000;

/** 净值快照：同一天最多每 10 分钟覆盖一次，收盘那次写进去就是当天收盘净值 */
const EQUITY_MIN_GAP_MS = 10 * 60_000;

/** 下单引擎的人话名称（三选一互斥，见 settings.simEngine） */
const ENGINE_LABEL = { quant: '量化', rule: '策略规则', ai: 'AI 决策', manual: '手动' };

/** 大盘温度（v1.16.9）用的三大指数：不管自选里有没有指数，量化都按这三个取行情 */
const MARKET_INDEXES = [
  { symbol: 'sh000001', name: '上证指数' },
  { symbol: 'sz399001', name: '深证成指' },
  { symbol: 'sz399006', name: '创业板指' },
];

  /** 北京时间的 YYYY-MM-DD（净值快照按这个分天） */
  function shanghaiDay(now = new Date()) {
    return new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }

/** K 线周期 -> 喂给模型的人话标签 */
const PERIOD_LABEL = {
  '1m': '1分钟K', '5m': '5分钟K', '15m': '15分钟K', '30m': '30分钟K', '60m': '60分钟K',
  day: '日K', day3: '3日K', day5: '5日K', week: '周K', month: '月K',
};

/** AI 给的关键价位 → 价格预警。
 *  用户不用自己算阈值：支撑/失效/补仓设成跌破提醒（<=），压力/加仓设成涨破提醒（>=）。
 *  去重、过滤偏离现价 30% 以上的离谱价位，单个标的已有 8 条就不再加。 */
async function applyPlanAlerts(store, { symbol, name, code, quote, plan, provider, model }) {
  const created = [];
  if (!store || !plan || !Array.isArray(plan.levels) || !plan.levels.length) return created;
  await store.ensureLoaded();
  const ref = Number(quote && quote.price);
  const existing = (store.alerts || []).filter((a) => a.symbol === symbol && a.kind === 'price');
  if (existing.length >= 8) return created;
  for (const lv of plan.levels) {
    if (created.length >= 4) break;
    const price = Number(lv && lv.price);
    if (!Number.isFinite(price) || price <= 0) continue;
    // 模型偶尔会把别的列当价格，偏离现价 30% 以上直接不设
    if (Number.isFinite(ref) && ref > 0 && Math.abs(price - ref) / ref > 0.3) continue;
    const op = lv.op === '>=' ? '>=' : '<=';
    const dup = existing.some((a) => a.op === op && Math.abs(Number(a.value) - price) / price < 0.002);
    if (dup) continue;
    const label = String(lv.label || '').slice(0, 8);
    // 买入侧档位（回补/加仓）的提醒话术与卖出侧完全不同：不能写「跌破减半」
    const isBuy = /补仓|加仓/.test(label);
    const advice = isBuy
      ? (op === '>=' ? '放量突破再加；缩量假突破不追' : '回踩到位看缩量企稳再补；跌破失效位不接飞刀')
      : op === '>='
        ? '放量站上再确认；冲高不追，回踩不破可持有'
        : '放量跌破减半；缩量等收盘确认，不急着补';
    const alert = await store.upsertAlert({
      symbol,
      code,
      name,
      kind: 'price',
      op,
      value: price,
      note: `AI ${label || '价位'}（${model || provider}）`,
      advice: label ? `${label}：${advice}` : advice,
    });
    existing.push(alert);
    created.push(alert);
  }
  return created;
}

/**
 * 注册全部路由。每个 handler 自己兜住异常，返回 JSON 错误而不是让请求 400。
 * @param {object} ctx Cordis 上下文
 * @param {object} config 插件配置
 */
export function apply(ctx, config = {}) {
  const store = new PortfolioStore(config.storePath);
  const log = (level, msg) => {
    try {
      ctx.logger?.[level]?.(msg instanceof Error ? msg : new Error(String(msg)));
    } catch { /* 日志失败不影响业务 */ }
  };

  /**
   * 手续费唯一口径：佣金率 + 最低佣金都从 settings.simQuant 读，
   * 公式直接复用回测的 feeOf()（lib/quant.js），不再各写一份。
   *
   * 以前成交这边写死「万 2.5、最低 5 元」（2026-12-14 复审 A 条），
   * 用户把设置改成万 1.2 之后，真实流水还是按万 2.5 记，
   * 回测说赚 12%、模拟盘只有 9%，差出来的那截全在这里。
   * 注意：必须定义在 apply 内（这里能读到 store）；放到模块顶层会报 store is not defined。
   */
  function tradeFee(price, shares) {
    const q = (store.data && store.data.settings && store.data.settings.simQuant) || {};
    return Math.round(feeOf(Number(price) * Number(shares), q) * 100) / 100;
  }

  // 行情缓存
  const quoteCache = { map: new Map(), at: 0 };
  // 上次写净值快照的时间（同一天每 10 分钟最多覆盖一次，别把磁盘写爆）
  let lastEquityAt = 0;
  const searchCache = new Map();
  const klineCache = new Map();
  const trendCache = new Map();
  const bookCache = new Map();

  /**
   * 缓存条目上限。这些缓存按 symbol/周期/搜索词做键，键空间是无界的：
   * 用户翻几轮周期、改几次 K 线根数、搜几十次股票，条目就只增不减。
   * 卡一个上限 + LRU 淘汰，最坏情况也只是多打一次接口。
   */
  const CACHE_MAX = 200;

  /** 读缓存；过期即删，命中则刷新 LRU 位置 */
  function cacheGet(map, key, ttl) {
    const hit = map.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > ttl) {
      map.delete(key);
      return null;
    }
    map.delete(key);
    map.set(key, hit);
    return hit.value;
  }

  /** 写缓存 + LRU 淘汰（Map 保持插入序，第一个就是最久没用的） */
  function cacheSet(map, key, value) {
    map.delete(key);
    map.set(key, { at: Date.now(), value });
    while (map.size > CACHE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /** 只给 /health 看：确认缓存没有无限膨胀 */
  function cacheSizes() {
    return {
      quote: quoteCache.map.size,
      search: searchCache.size,
      kline: klineCache.size,
      trend: trendCache.size,
      book: bookCache.size,
      max: CACHE_MAX,
    };
  }

  /* ---------------- 日 K 磁盘缓存 + 上游熔断 ----------------
     候选池从 7 只扩到 34 只以后，每展开一次量化面板就要拉 34 × 400 根日 K。
     2026-12-10 实测：连续几轮这么打，东财 push2his 开始直接断连（UND_ERR_SOCKET），
     腾讯备源同时返回 501，K 线整个不可用——面板因此全盘报「没有足够的日 K」。
     两条硬约束：
     ① 日 K 一天只需要一份：当天拉过的落盘，当天再开面板不再打网络。
        （盘中那根未走完的 K 由实时价覆盖，见 quantPlan，不靠这里刷新。）
     ② 上游出错必须熔断：连续失败到阈值就停一阵，改拿磁盘里的旧数据顶着。
        宁可排名基于昨天的收盘，也不要把用户晾在「全部缺 K」。
  */

  /** 日 K 落盘文件：和 portfolio.json 同目录，跟着用户的 DSH_HOME 走 */
  const klineDiskFile = () => path.join(path.dirname(store.file), 'kline-daily.json');
  const klineDisk = { map: new Map(), loaded: false, dirty: false, saving: null };
  /** 磁盘里留多少只：候选池上限 40，留一倍余量给自选/持仓进出 */
  const KLINE_DISK_MAX = 80;

  async function klineDiskLoad() {
    if (klineDisk.loaded) return;
    klineDisk.loaded = true;
    try {
      const raw = await fsp.readFile(klineDiskFile(), 'utf8');
      const data = JSON.parse(raw);
      const rows = (data && data.symbols) || {};
      for (const [sym, v] of Object.entries(rows)) {
        if (v && Array.isArray(v.candles) && v.candles.length) klineDisk.map.set(sym, v);
      }
    } catch { /* 首次运行没有文件，或不合法：当空缓存处理 */ }
  }

  /** 写盘串行化 + 合并：一次量化要落 34 只，不能每只都写一遍文件 */
  function klineDiskScheduleSave() {
    klineDisk.dirty = true;
    if (klineDisk.saving) return;
    klineDisk.saving = (async () => {
      try {
        while (klineDisk.dirty) {
          klineDisk.dirty = false;
          const symbols = {};
          const entries = [...klineDisk.map.entries()]
            .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
            .slice(0, KLINE_DISK_MAX);
          for (const [sym, v] of entries) symbols[sym] = v;
          const body = JSON.stringify({ version: 1, savedAt: Date.now(), symbols });
          const file = klineDiskFile();
          await fsp.mkdir(path.dirname(file), { recursive: true });
          const tmp = `${file}.tmp`;
          await fsp.writeFile(tmp, body, 'utf8');
          await fsp.rename(tmp, file);
        }
      } catch { /* 落盘失败不影响本次计算：内存里还有 */ } finally {
        klineDisk.saving = null;
      }
    })();
  }

  /* 上游熔断：连续 N 次失败 → 停 M 分钟，期间只用磁盘旧数据 */
  const BREAKER_FAILS = 3;
  const BREAKER_MS = 5 * 60_000;
  const upstreamBreaker = { fails: 0, openUntil: 0, lastError: '' };
  const breakerOpen = () => Date.now() < upstreamBreaker.openUntil;

  /* 请求节流：两次取 K 至少间隔这么久，避免 34 只一口气把上游打限流 */
  const KLINE_NET_GAP_MS = 180;
  let klineNetAt = 0;
  async function klineNetGate() {
    const wait = klineNetAt + KLINE_NET_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    klineNetAt = Date.now();
  }

  /** 把磁盘里的旧 K 包成和网络返回同形状的结果（stale 标记用于界面提示） */
  function staleKline(sym, disk) {
    if (!disk || !Array.isArray(disk.candles) || disk.candles.length < MIN_BARS) return null;
    return {
      ok: true, symbol: sym, name: disk.name || sym, period: 'day', adjust: 'pre',
      candles: disk.candles, provider: disk.provider || 'disk', ts: disk.at || 0, stale: true,
    };
  }

  /**
   * 取一份可以直接算因子的日 K：内存 → 当天磁盘 → 网络（熔断期内跳过）。
   * 返回 { kl, stale }，kl 为 null 表示这只确实拿不到（连旧数据都没有）。
   */
  async function dailyKline(sym) {
    const key = `${sym}|day|pre|400`;
    const mem = cacheGet(klineCache, key, KLINE_TTL_MS);
    if (mem && Array.isArray(mem.candles)) return { kl: mem, stale: !!mem.stale };

    await klineDiskLoad();
    const disk = klineDisk.map.get(sym);
    const today = shDayKey();
    // 当天已经拉过 → 直接复用，不打网络
    if (disk && disk.day === today && Array.isArray(disk.candles) && disk.candles.length >= MIN_BARS) {
      const kl = { ok: true, symbol: sym, name: disk.name || sym, candles: disk.candles,
        provider: disk.provider || 'disk', ts: disk.at || 0 };
      cacheSet(klineCache, key, kl);
      return { kl, stale: false };
    }
    if (breakerOpen()) {
      const kl = staleKline(sym, disk);
      if (kl) cacheSet(klineCache, key, kl);
      return { kl, stale: true };
    }
    try {
      await klineNetGate();
      const kl = { ...(await fetchKline(sym, { period: 'day', adjust: 'pre', count: 400 })) };
      upstreamBreaker.fails = 0;
      upstreamBreaker.lastError = '';
      cacheSet(klineCache, key, { ok: true, ...kl });
      klineDisk.map.set(sym, {
        day: today, at: Date.now(), name: kl.name || sym,
        provider: kl.provider || '', candles: kl.candles,
      });
      klineDiskScheduleSave();
      return { kl, stale: false };
    } catch (err) {
      upstreamBreaker.fails += 1;
      upstreamBreaker.lastError = err && err.message ? String(err.message) : 'fetch failed';
      if (upstreamBreaker.fails >= BREAKER_FAILS && !breakerOpen()) {
        upstreamBreaker.openUntil = Date.now() + BREAKER_MS;
        log('warn', `K 线上游连续失败 ${upstreamBreaker.fails} 次，熔断 ${Math.round(BREAKER_MS / 60000)} 分钟：${upstreamBreaker.lastError}`);
      }
      const kl = staleKline(sym, disk);
      if (kl) cacheSet(klineCache, key, kl);
      return { kl, stale: true };
    }
  }

  let ready = null;
  const init = () => (ready ||= (async () => {
    await store.load();
    const seeded = await store.seedIndexes();
    log('info', `[stock-bar] 存储文件: ${store.file}${seeded ? '（已写入默认大盘指数）' : ''}`);
    return store;
  })());

  /** 拉取（带缓存的）全部关注标的行情 */
  async function quotesFor(items, { force = false } = {}) {
    const symbols = items.map((it) => it.symbol).filter(Boolean);
    const fresh = Date.now() - quoteCache.at < QUOTE_TTL_MS && !force;
    const missing = symbols.filter((s) => !quoteCache.map.has(s));
    if (fresh && !missing.length) return pick(quoteCache.map, symbols);

    try {
      const got = await fetchQuotes(symbols);
      for (const [k, v] of got) quoteCache.map.set(k, v);
      quoteCache.at = Date.now();
    } catch (err) {
      log('warn', `[stock-bar] 行情拉取失败: ${err && err.message ? err.message : err}`);
      // 失败时保留旧值（客户端能看到 stale 标记）
    }
    return pick(quoteCache.map, symbols);
  }

  function pick(map, keys) {
    const out = new Map();
    for (const k of keys) if (map.has(k)) out.set(k, map.get(k));
    return out;
  }

  /**
   * 把用户输入（代码/名称/拼音）解析成规范符号，并尽量带一份行情回来。
   * 记流水和设预警都需要"名称+市场"，但都不应该在行情失败时中断操作。
   * @returns {Promise<{symbol:string, code:string, market:number, name:string, quote:object|null}|null>}
   */
  async function resolveWithQuote(input) {
    const text = String(input == null ? '' : input).trim();
    if (!text) return null;
    const resolved = await resolveSymbol(text).catch(() => null);
    if (!resolved) return null;

    let quote = null;
    try {
      const m = await fetchQuotes([resolved.symbol]);
      quote = m.get(resolved.symbol) || null;
    } catch { /* 行情失败不阻塞落库 */ }

    return {
      symbol: resolved.symbol,
      code: resolved.code,
      market: resolved.market,
      name: (quote && quote.name) || resolved.name || text,
      quote,
    };
  }

  /**
   * 组装 /state 响应。
   * @param {{force?:boolean, consumeFired?:boolean}} opts
   *   consumeFired 只有轮询用的 GET /state 才该传 true —— 写接口内部也会调 buildState，
   *   如果它们把"新触发"的预警队列取走，客户端的通知就永远不会弹出来。
   */
  async function buildState({ force = false, consumeFired = false } = {}) {
    const s = await init();
    const items = s.items;
    // 预警可能盯着一只没加进自选的股票，行情要按 items ∪ alerts 的并集去拉
    const alertSymbols = s.alerts.map((a) => a.symbol).filter(Boolean);
    const quotes = await quotesFor(
      [...items, ...alertSymbols.map((symbol) => ({ symbol }))],
      { force },
    );

    const positions = items.map((it) => {
      const q = quotes.get(it.symbol);
      const pos = computePosition(it, q);
      if (q && q.name && q.name !== it.name) {
        // 名称以行情为准（首次添加时可能只填了代码）
        it.name = q.name;
        if (it.market == null) it.market = q.market;
        s.save().catch(() => {});
      }
      return pos;
    });

    const strip = positions.filter(
      (p) => (p.watch && p.onStrip !== false && (p.index ? s.settings.showIndex : s.settings.showHoldings || !p.held ? s.settings.showWatch || s.settings.showHoldings : true)),
    );

    // 跑一遍预警：新触发的进队列，只有轮询接口会取走
    const { alerts } = await s.syncAlerts(quotes);
    const fired = consumeFired ? s.drainFired() : [];

    const totals = computeTotals(positions.filter((p) => !p.index));

    // 净值快照：一天一行，每 10 分钟最多覆盖一次当天那一行（收盘那次就是当天净值）
    if (totals && Number.isFinite(totals.marketValue)) {
      const now = Date.now();
      if (force || now - lastEquityAt > EQUITY_MIN_GAP_MS) {
        lastEquityAt = now;
        try {
          await s.recordEquitySnapshot({
            date: shanghaiDay(),
            at: now,
            marketValue: totals.marketValue,
            costValue: totals.costValue,
            pnl: totals.pnl,
            pnlPct: totals.pnlPct,
            dayPnl: totals.dayPnl,
            positions: positions.filter((p) => !p.index && Number(p.shares) > 0).length,
          });
        } catch (err) {
          log('warn', `[stock-bar] 记净值快照失败: ${err && err.message ? err.message : err}`);
        }
      }
    }

    return {
      ok: true,
      serverTime: Date.now(),
      market: marketStatus(),
      settings: s.settings,
      storePath: s.file,
      items: positions,
      strip,
      totals,
      alerts,
      alertEvents: await s.listAlertEvents(30),
      fired,
      quotesStale: Date.now() - quoteCache.at > 30_000,
      provider: firstProvider(quotes),
    };
  }

  function firstProvider(quotes) {
    for (const [, q] of quotes) return q.provider || 'eastmoney';
    return null;
  }

  /* ---------------- 路由 ---------------- */

  const route = (path, handler) => {
    ctx.effect(
      () => ctx.webServer.register({ kind: 'exact', path: ROUTE_PREFIX + path, handler }),
      `stock-bar: ${ROUTE_PREFIX}${path}`,
    );
  };

  /** 统一的 JSON 回复 */
  const json = (res, status, value) => {
    const body = JSON.stringify(value);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(body)),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  };

  /** 包一层：任何异常都变成 200 + {ok:false,error}，绝不 400/500 掉线 */
  const safe = (fn) => async (req, res) => {
    try {
      /* 同源校验（fail-closed）：这 44 条路由里有 /trades/apply、/sim/auto、/ai/plan
         这种会动钱的写接口。以前没有任何 Origin 校验，任何本机网页都能直接 POST 过来。
         规则：带 Origin 的请求必须和 Host 同源；Sec-Fetch-Site 明确是跨站的一律拒。
         不带 Origin 的（curl、自检脚本、同源 GET）放行——本机回环默认可信。 */
      const blocked = sameOriginViolation(req);
      if (blocked) {
        log('warn', `[stock-bar] 拒绝跨源请求 ${req.method} ${req.url}: ${blocked}`);
        json(res, 403, { ok: false, error: `跨源请求被拒绝：${blocked}` });
        return;
      }
      await fn(req, res);
    } catch (err) {
      log('warn', `[stock-bar] 路由异常: ${err && err.stack ? err.stack : err}`);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      json(res, 200, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  };

  const url = (req) => new URL(req.url || '/', 'http://127.0.0.1');

  /**
   * 同源判定：返回 null 表示放行，返回字符串表示拒绝理由。
   * - 浏览器跨源请求一定带 Origin（POST）或 Sec-Fetch-Site: cross-site
   * - 只读请求（GET/HEAD）即使跨源也改不了数据，但 Sec-Fetch-Site 明确跨站时仍然拒，
   *   免得别的站点借 <img>/<script> 把数据读走
   * - 不带任何来源头的调用（curl / 自检脚本 / 旧宿主）按可信处理
   */
  function sameOriginViolation(req) {
    const hd = req.headers || {};
    const site = String(hd['sec-fetch-site'] || '').toLowerCase();
    if (site === 'cross-site') return 'Sec-Fetch-Site: cross-site';

    const origin = hd.origin;
    if (!origin || origin === 'null') {
      // Origin: null 来自 sandbox iframe / file:// —— 这两种都能被恶意外壳利用，一律拒
      if (origin === 'null') return 'Origin: null';
      return null;
    }
    const host = hd.host || '';
    let hostname = '';
    try { hostname = new URL(origin).host; } catch { return `Origin 无法解析: ${origin}`; }
    if (host && hostname === host) return null;

    // 127.0.0.1 与 localhost 同机互认（不同宿主端口可能不一致时也给宽一点）
    const norm = (h) => String(h).replace(/^localhost(?=[:$])/, '127.0.0.1');
    if (norm(hostname) === norm(host)) return null;
    return `Origin ${origin} 与 Host ${host} 不同源`;
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 512 * 1024) throw new Error('请求体过大');
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw.trim()) return {};
    return JSON.parse(raw);
  }

  /* GET /state */
  route('/state', safe(async (req, res) => {
    const u = url(req);
    json(res, 200, await buildState({
      force: u.searchParams.get('fresh') === '1',
      consumeFired: true,
    }));
  }));

  /**
   * GET /kline  —— 内存 → 网络（熔断时直接跳过）→ 磁盘旧 K 兜底
   *
   * 以前这条路由是「内存没有就打网络，网络一失败整张图空白」：
   * 磁盘里明明躺着昨天的日 K（量化和复盘早就在用），面板却报错。
   * 现在「日 K + 前复权」这条路复用同一份磁盘文件：
   *   ① 拉成功就写盘，和量化共用一份 400 根的日 K；
   *   ② 熔断期 / 网络失败 → 返回磁盘里的旧 K，带 stale:true 让界面标「离线数据」；
   *   ③ ?fresh=1 跳过内存缓存（手动刷新用）。
   * 注意不能「磁盘有就优先返回」：盘中最后一根 K 要靠网络刷新，
   * 拿早上落盘的那份会把这根冻住。
   */
  route('/kline', safe(async (req, res) => {
    const u = url(req);
    const symbol = u.searchParams.get('symbol') || '';
    if (!symbol) {
      json(res, 200, { ok: false, error: '缺少 symbol 参数' });
      return;
    }
    const s = await init();
    const period = u.searchParams.get('period') || s.settings.period;
    const adjust = u.searchParams.get('adjust') || s.settings.adjust;
    const count = Number(u.searchParams.get('count') || s.settings.klineCount);
    const key = `${symbol}|${period}|${adjust}|${count}`;
    const fresh = u.searchParams.get('fresh') === '1';
    // 只有「日 K + 前复权」才和量化/复盘共用磁盘那份，别的周期形态不同不能混用
    const dayKeyed = period === 'day' && adjust === 'pre';

    if (!fresh) {
      const hit = cacheGet(klineCache, key, KLINE_TTL_MS);
      if (hit) {
        json(res, 200, hit);
        return;
      }
    }

    // 熔断期内不再敲上游：直接拿磁盘旧数据，比让面板空白强
    if (dayKeyed && breakerOpen()) {
      await klineDiskLoad();
      const stale = staleKline(symbol, klineDisk.map.get(symbol));
      if (stale) {
        json(res, 200, { ...stale, period, adjust, candles: stale.candles.slice(-count) });
        return;
      }
    }

    try {
      await klineNetGate();
      const value = { ok: true, ...(await fetchKline(symbol, { period, adjust, count })) };
      upstreamBreaker.fails = 0;
      upstreamBreaker.lastError = '';
      cacheSet(klineCache, key, value);
      if (dayKeyed) {
        // 只有够长的一份才写盘（图上只要 30 根，写进去会把量化的 400 根覆盖掉）
        const prev = klineDisk.map.get(symbol);
        const series = value.candles && value.candles.length >= MIN_BARS
          ? value.candles : (prev && prev.candles);
        if (Array.isArray(series) && series.length >= MIN_BARS) {
          klineDisk.map.set(symbol, {
            day: shDayKey(), at: Date.now(), name: value.name || symbol,
            provider: value.provider || '', candles: series,
          });
          klineDiskScheduleSave();
        }
      }
      json(res, 200, value);
    } catch (err) {
      upstreamBreaker.fails += 1;
      upstreamBreaker.lastError = (err && err.message) || 'fetch failed';
      if (upstreamBreaker.fails >= BREAKER_FAILS && !breakerOpen()) {
        upstreamBreaker.openUntil = Date.now() + BREAKER_MS;
        log('warn', `K 线上游连续失败 ${upstreamBreaker.fails} 次，熔断 ${Math.round(BREAKER_MS / 60000)} 分钟：${upstreamBreaker.lastError}`);
      }
      if (dayKeyed) {
        await klineDiskLoad();
        const stale = staleKline(symbol, klineDisk.map.get(symbol));
        if (stale) {
          json(res, 200, { ...stale, period, adjust, candles: stale.candles.slice(-count) });
          return;
        }
      }
      json(res, 200, {
        ok: false, symbol,
        error: `K 线取不到：${(err && err.message) || err}`,
      });
    }
  }));

  /* GET /search */
  route('/search', safe(async (req, res) => {
    const u = url(req);
    const q = (u.searchParams.get('q') || '').trim();
    if (!q) {
      json(res, 200, { ok: true, hits: [] });
      return;
    }
    const hit = cacheGet(searchCache, q, SEARCH_TTL_MS);
    if (hit) {
      json(res, 200, { ok: true, hits: hit, cached: true });
      return;
    }
    const hits = await searchStock(q, 12);
    cacheSet(searchCache, q, hits);
    json(res, 200, { ok: true, hits });
  }));

  /* GET /health */
  route('/health', safe(async (_req, res) => {
    const s = await init();
    const probeSymbol = s.items[0]?.symbol || 'sh000001';
    // 盘口只有个股有，指数没有。拿第一只非指数来探，否则 bookOk 永远是 false，
    // 看起来像"盘口坏了"，其实只是探针选错了标的。
    const bookSymbol = (s.items.find((i) => !i.index) || s.items[0])?.symbol || 'sh000001';
    let quoteOk = false;
    let quoteErr = null;
    let sample = null;
    try {
      const m = await fetchQuotes([probeSymbol]);
      const q = m.get(probeSymbol);
      quoteOk = !!q;
      sample = q ? { symbol: q.symbol, name: q.name, price: q.price, changePct: q.changePct, provider: q.provider } : null;
    } catch (err) {
      quoteErr = err && err.message ? err.message : String(err);
    }
    let klineOk = false;
    let klineProvider = null;
    try {
      const k = await fetchKline(probeSymbol, { period: 'day', count: 5 });
      klineOk = k.candles.length > 0;
      klineProvider = k.provider || null;
    } catch { /* 记在 klineOk */ }

    let trendOk = false;
    let trendPoints = 0;
    try {
      const t = await fetchTrends(probeSymbol, { days: 1 });
      trendOk = t.points.length > 0;
      trendPoints = t.points.length;
    } catch { /* 记在 trendOk */ }

    let bookOk = false;
    let bookLevels = 0;
    try {
      const b = await fetchOrderBook(bookSymbol);
      bookOk = b.bids.length === 5 && b.asks.length === 5;
      bookLevels = b.bids.length + b.asks.length;
    } catch { /* 指数没有盘口，记在 bookOk */ }

    const realized = computeRealized(s.trades);

    json(res, 200, {
      ok: true,
      plugin: `${name}@${PLUGIN_VERSION}`,
      node: process.version,
      storePath: s.file,
      itemCount: s.items.length,
      tradeCount: s.trades.length,
      alertCount: s.alerts.length,
      realizedPnl: realized.realized,
      probeSymbol,
      bookSymbol,
      quoteOk,
      quoteErr,
      sample,
      klineOk,
      klineProvider,
      trendOk,
      trendPoints,
      bookOk,
      bookLevels,
      caches: cacheSizes(),
      market: marketStatus(),
    });
  }));

  /* POST /items/save */
  route('/items/save', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const input = String(body.symbol || body.code || body.input || '').trim();
    if (!input) {
      json(res, 200, { ok: false, error: '请输入股票代码或名称' });
      return;
    }

    const s = await init();
    // 解析成规范符号；必要时走搜索（美股/指数/基金）
    let norm = body.secid ? null : null;
    let resolved = await resolveSymbol(input).catch(() => null);
    let quote = null;
    if (!resolved) {
      json(res, 200, { ok: false, error: `没找到「${input}」，请检查代码或名称` });
      return;
    }

    // 取一次行情，把名字/市场补齐
    try {
      const m = await fetchQuotes([resolved.symbol]);
      quote = m.get(resolved.symbol) || null;
    } catch { /* 行情失败也能先把持仓存下来 */ }

    const saved = await s.upsert({
      symbol: resolved.symbol,
      code: resolved.code,
      market: resolved.market,
      name: (quote && quote.name) || resolved.name || input,
      shares: body.shares,
      cost: body.cost,
      watch: body.watch,
      onStrip: body.onStrip,
      note: body.note,
    });

    json(res, 200, {
      ok: true,
      item: computePosition(saved, quote),
      state: await buildState({ force: true }),
    });
  }));

  /* POST /items/remove */
  route('/items/remove', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const s = await init();
    // 删自选/持仓会连带清掉这只票的预警（见 store.remove），返回清掉了几条
    const result = await s.remove(String(body.symbol || ''));
    json(res, 200, { ok: true, removed: result.removed, removedAlerts: result.removedAlerts, state: await buildState() });
  }));

  /* POST /examples —— 一键补齐示例自选（3 根指数 + 3 只不同资产类别的 ETF）。
     新用户第一次打开只有一个空列表的话，不知道该加什么；这个按钮把「怎么用」直接变成内容。
     已存在的标的跳过，不覆盖用户改过的名字/成本。 */
  route('/examples', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const s = await init();
    const added = await s.seedExamples();
    json(res, 200, { ok: true, added, state: await buildState({ force: true }) });
  }));

  /* POST /items/reorder —— 行情条拖动排序：body = { order: [symbol, ...] } */
  route('/items/reorder', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const order = Array.isArray(body.order) ? body.order.map((x) => String(x)) : [];
    if (!order.length) {
      json(res, 200, { ok: false, error: '缺少 order 数组' });
      return;
    }
    const s = await init();
    await s.reorder(order);
    json(res, 200, { ok: true, state: await buildState() });
  }));

  /* POST /settings/save */
  route('/settings/save', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const s = await init();
    const settings = await s.patchSettings(body || {});
    json(res, 200, { ok: true, settings });
  }));

  /* GET /trends */
  route('/trends', safe(async (req, res) => {
    const u = url(req);
    const symbol = u.searchParams.get('symbol') || '';
    if (!symbol) {
      json(res, 200, { ok: false, error: '缺少 symbol 参数' });
      return;
    }
    const s = await init();
    const days = Number(u.searchParams.get('days') || s.settings.trendDays || 1);
    const key = `${symbol}|${days}`;

    const hit = cacheGet(trendCache, key, TREND_TTL_MS);
    if (hit) {
      json(res, 200, hit);
      return;
    }
    const value = { ok: true, ...(await fetchTrends(symbol, { days })) };
    cacheSet(trendCache, key, value);
    json(res, 200, value);
  }));

  /* GET /orderbook */
  route('/orderbook', safe(async (req, res) => {
    const u = url(req);
    const symbol = u.searchParams.get('symbol') || '';
    if (!symbol) {
      json(res, 200, { ok: false, error: '缺少 symbol 参数' });
      return;
    }
    const hit = cacheGet(bookCache, symbol, BOOK_TTL_MS);
    if (hit) {
      json(res, 200, hit);
      return;
    }
    const value = { ok: true, ...(await fetchOrderBook(symbol)) };
    cacheSet(bookCache, symbol, value);
    json(res, 200, value);
  }));

  /* GET /trades */
  route('/trades', safe(async (_req, res) => {
    const s = await init();
    const summary = computeRealized(s.trades);
    const bySymbol = {};
    for (const [sym, v] of summary.bySymbol) bySymbol[sym] = v;

    // 顺带带上最新价，界面上好对照"这笔买卖现在值多少"
    let quotes = {};
    try {
      const syms = summary.symbols;
      if (syms.length) {
        const m = await quotesFor(syms.map((symbol) => ({ symbol })));
        quotes = Object.fromEntries(
          [...m.entries()].map(([k, q]) => [k, { name: q.name, price: q.price, changePct: q.changePct, currency: q.currency }]),
        );
      }
    } catch { /* 行情失败不影响流水本身 */ }

    json(res, 200, {
      ok: true,
      trades: s.trades,
      realized: { total: summary.realized, fees: summary.fees, tradeCount: summary.tradeCount },
      bySymbol,
      quotes,
    });
  }));

  /* POST /trades/save */
  route('/trades/save', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const s = await init();

    // 允许只填 code / name，先解析成规范符号
    let resolved = null;
    if (body.symbol) resolved = await resolveWithQuote(body.symbol).catch(() => null);
    if (!resolved) {
      const input = String(body.code || body.input || body.name || '').trim();
      if (input) resolved = await resolveWithQuote(input);
    }
    if (!resolved) {
      json(res, 200, { ok: false, error: `没找到「${body.symbol || body.code || ''}」` });
      return;
    }
    if (!resolved.quote) {
      json(res, 200, { ok: false, error: `未能确认「${resolved.symbol}」的行情，无法记账` });
      return;
    }

    const trade = await s.addTrade({
      id: body.id,
      symbol: resolved.symbol,
      code: resolved.code,
      market: resolved.market,
      name: resolved.name,
      side: body.side,
      price: body.price,
      shares: body.shares,
      fee: body.fee,
      date: body.date,
      note: body.note,
    });
    const summary = computeRealized(s.trades);
    json(res, 200, { ok: true, trade, realized: summary.realized, state: await buildState({ force: true }) });
  }));

  /* POST /trades/remove */
  route('/trades/remove', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const s = await init();
    const removed = await s.removeTrade(body.id);
    json(res, 200, { ok: true, removed, realized: computeRealized(s.trades).realized });
  }));

  /* POST /trades/clear */
  route('/trades/clear', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const s = await init();
    const removed = await s.clearTrades(body.symbol ? String(body.symbol) : null);
    json(res, 200, { ok: true, removed, realized: 0 });
  }));

  /* POST /trades/apply —— 按流水反推的股数/均价写回持仓 */
  route('/trades/apply', safe(async (_req, res) => {
    const s = await init();
    const { changed } = await s.applyDerivedPositions();
    json(res, 200, { ok: true, changed, state: await buildState({ force: true }) });
  }));

  /* POST /alerts/save */
  route('/alerts/save', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const s = await init();

    let patch = { ...body };
    if (!body.id) {
      if (!body.symbol) {
        json(res, 200, { ok: false, error: '请选择要预警的股票' });
        return;
      }
      const resolved = await resolveWithQuote(body.symbol).catch(() => null);
      if (!resolved) {
        json(res, 200, { ok: false, error: `没找到「${body.symbol}」` });
        return;
      }
      patch = { ...patch, symbol: resolved.symbol, code: resolved.code, market: resolved.market, name: resolved.name };
    }

    // upsertAlert 返回的是落盘对象，此刻还没有 hit/current——那两个字段是
    // buildState 里 syncAlerts 才按最新行情算出来的。所以先跑一遍 state，
    // 再从 state.alerts 里取回同一条，前端才能立刻把"已命中/当前价"画出来。
    const saved = await s.upsertAlert(patch);
    const state = await buildState({ force: true });
    const alert = (state.alerts || []).find((a) => a.id === saved.id) || { ...saved };
    // 注意：fired 队列归轮询接口（GET /state）独占消费，这里不取，
    // 否则"新建预警立刻触发"的提示会被这里吃掉、顶栏再也弹不出来。
    json(res, 200, { ok: true, alert, state });
  }));

  /* POST /alerts/remove */
  route('/alerts/remove', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const s = await init();
    const removed = await s.removeAlert(body.id);
    json(res, 200, { ok: true, removed });
  }));

  /* POST /alerts/ack */
  route('/alerts/ack', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const s = await init();
    const ok = await s.ackAlert(body.id);
    json(res, 200, { ok });
  }));

  /* GET /alerts/history —— 预警触发历史（最新在前） */
  route('/alerts/history', safe(async (req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(url.searchParams.get('limit')) || 50)));
    const s = await init();
    json(res, 200, { ok: true, events: await s.listAlertEvents(limit) });
  }));

  /* POST /alerts/history/clear */
  route('/alerts/history/clear', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const s = await init();
    const cleared = await s.clearAlertEvents();
    json(res, 200, { ok: true, cleared });
  }));

  /* GET /equity —— 组合净值曲线（升序，最老在前） */
  route('/equity', safe(async (req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    const limit = Math.min(400, Math.max(1, Math.trunc(Number(url.searchParams.get('limit')) || 120)));
    const s = await init();
    json(res, 200, { ok: true, snapshots: await s.listEquitySnapshots(limit) });
  }));

  /* POST /equity/clear —— 清空净值历史（换策略/换组合时用） */
  route('/equity/clear', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const s = await init();
    const cleared = await s.clearEquitySnapshots();
    json(res, 200, { ok: true, cleared });
  }));

  /* ---------------- 模拟盘（纸交易） ---------------- */

  /* GET /sim/state —— 模拟盘账户快照（现金/FIFO持仓/统计）+ 最近流水 */
  route('/sim/state', safe(async (_req, res) => {
    const s = await init();
    const symbols = [...new Set(s.simTrades.map((t) => t.symbol))];
    const quotes = symbols.length ? await fetchQuotes(symbols).catch(() => new Map()) : new Map();
    const account = computeSimAccount(s.simTrades, s.settings.simCash, quotes);
    /* 智能调仓（v1.16.11）：调仓日要看评分差，固定周期判定算不了这个——
       smart 模式下多跑一次 quantPlan 拿它算好的 rebalance（非 smart 保持原样，不拉 K 线）。 */
    let quantRebalance = quantRebalanceOf(s, s.settings.simQuant || {}, shDayKey());
    if (s.settings.simQuant && s.settings.simQuant.rebalanceMode === 'smart') {
      try {
        const qp = await quantPlan(s, s.settings.simQuant || {});
        if (qp && qp.ok && qp.rebalance) quantRebalance = qp.rebalance;
      } catch { /* 取不到就退回固定周期判定 */ }
    }
    json(res, 200, {
      ok: true,
      simCash: s.settings.simCash,
      // 唯一有权下单的引擎：quant / rule / ai（其余通道即使开关打开也只出建议）
      simEngine: currentEngine(),
      engineLabel: ENGINE_LABEL,
      simAuto: s.settings.simAuto === true,
      simAutoEvery: Math.max(0, Math.round(Number(s.settings.simAutoEvery) || 0)),
      simAutoTimes: s.settings.simAutoTimes || s.settings.simAutoTime || '15:05',
      simCashFloorPct: Math.min(50, Math.max(0, Number(s.settings.simCashFloorPct) || 0)),
      simStrategy: s.settings.simStrategy || { enabled: false, rules: [] },
      simQuant: s.settings.simQuant || null,
      // 调仓日判定由宿主统一算好给界面用：交易日计数 + 旧版「空调仓日」不算数
      quantRebalance,
      account,
      trades: s.simTrades.slice(-300).reverse(),
      decisions: (s.simDecisions || []).slice(0, 100),
      quotes: Object.fromEntries([...quotes].map(([k, v]) => [k, { price: v.price, name: v.name, changePct: v.changePct }])),
    });
  }));

  /* ---------------- 量化四层：打分 / 体检 / 回测 ---------------- */

  /**
   * 组装候选池的日 K（带缓存）。量化的一切判断都建立在这份数据上，
   * 所以这里必须保证：① 每只标的 K 线根数够算因子 ② 当天没收盘的那根要被剔掉。
   *
   * 池子来源按优先级拼：cfg.universe（用户显式指定）→ 持仓 → 范围（scope）→ 自选。
   * 顺序有意义：池子截断到 40 只时，用户点名的和自己手上的必须先保住——
   * 持仓一旦被截掉，量化就看不见它，止损/掉队判断会静默失效。
   *
   * scope 只有两档（用户 2026-12-10 明确要求）：
   *   watch  —— 自选 + 持仓，不并内置池
   *   random —— 内置 DEFAULT_UNIVERSE 里按日期种子抽 randomPick 只 + 持仓 + 自选
   */
  async function quantUniverse(s, cfg) {
    const s2 = s;
    const fromCfg = (cfg && Array.isArray(cfg.universe) ? cfg.universe : []).filter(Boolean);
    const scope = cfg && cfg.scope === 'watch' ? 'watch' : 'random';
    // 大盘指数只做市场温度计，不能进候选池：它一手就是几千块（3600 点 × 100），
    // 排名靠前时会把真正的 ETF 挤出 topK，结果算得好看、实际一手都买不起
    const fromItems = (s2.items || []).filter((it) => it && !it.index).map((it) => it.symbol);
    const held = computeSimAccount(s2.simTrades, s2.settings.simCash, new Map()).positions
      .filter((p) => p.shares > 0).map((p) => p.symbol);
    const pickCount = Math.round(Number(cfg && cfg.randomPick) || 14);
    // 种子用日期键：同一天内反复重算拿到同一批（排名可比、不会自己抖），换日自动换一批
    const fromPool = scope === 'random'
      ? pickRandomUniverse(DEFAULT_UNIVERSE, pickCount, shDayKey())
      : [];
    const syms = [...new Set([...fromCfg, ...held, ...fromPool, ...fromItems])]
      .filter(Boolean).slice(0, 40);

    const rows = [];
    const missing = [];
    /* 日 K 走 dailyKline：内存 → 当天磁盘 → 网络（带节流与熔断）。
       池子从 7 只扩到 31 只后，串行取 400 根会让「重算排名」卡十几秒，
       并发又容易把上游打到限流（2026-12-10 实测被断连），所以并发压到 4。 */
    const CONCURRENCY = 4;
    const tasks = syms.map((sym) => async () => {
      const { kl, stale } = await dailyKline(sym);
      return { sym, kl, stale };
    });
    const results = new Array(tasks.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, async () => {
      while (cursor < tasks.length) {
        const i = cursor++;
        results[i] = await tasks[i]();
      }
    }));
    let staleCount = 0;
    for (const { sym, kl, stale } of results) {
      if (!kl || !Array.isArray(kl.candles) || kl.candles.length < MIN_BARS) { missing.push(sym); continue; }
      if (stale) staleCount += 1;
      rows.push({ symbol: sym, name: kl.name || sym, candles: kl.candles });
    }
    return {
      rows, missing, symbols: syms,
      staleCount,
      scope,
      poolPicked: fromPool,
      upstream: {
        breakerOpen: breakerOpen(),
        fails: upstreamBreaker.fails,
        lastError: upstreamBreaker.lastError,
      },
    };
  }

  /**
   * 复盘样本落盘：把「今天这套 overlay 意见 + 它选中的票」按天存一条。
   * 次日复盘三指标要靠它把「当时的判断」和「后来的涨跌」对上号——
   * 事后重算排名是算不出当时名次的（分数每天都在变），所以必须当场记账。
   * 只在 overlay 启用（AI 提过意见）的日子记，最多留 30 天。
   */
  async function rememberQuantDay(s, plan) {
    const ov = (plan && plan.cfg && plan.cfg.overlay) || {};
    if (ov.enabled !== true) return;
    const picks = (Array.isArray(plan.targets) ? plan.targets : []).slice(0, 8).map((t) => ({
      symbol: t.symbol,
      name: t.name || '',
      score: t.score,
      close: t.price,
      weight: t.weight,
    }));
    if (!picks.length) return;
    const day = shDayKey();
    const entry = {
      day,
      at: Date.now(),
      note: String(ov.note || '').slice(0, 200),
      weightBias: ov.weightBias || {},
      veto: Array.isArray(ov.veto) ? ov.veto.slice(0, 2) : [],
      vetoReasons: Array.isArray(ov.vetoReasons) ? ov.vetoReasons.slice(0, 2) : [],
      picks,
    };
    const log = Array.isArray(s.settings.quantLog) ? s.settings.quantLog.slice() : [];
    const idx = log.findIndex((e) => e && e.day === day);
    const prev = idx >= 0 ? log[idx] : null;
    // 同一套东西（选中的票与否决理由都没变）就不用反复写盘
    if (prev && JSON.stringify(prev.picks) === JSON.stringify(entry.picks)
      && JSON.stringify(prev.vetoReasons) === JSON.stringify(entry.vetoReasons)) return;
    if (idx >= 0) log[idx] = entry; else log.push(entry);
    while (log.length > 30) log.shift();
    await s.patchSettings({ quantLog: log }).catch(() => {});
  }

  /** 跑一遍量化：打分 + 目标权重 + 风控体检（不动任何账户） */
  async function quantPlan(s, cfgIn, opts = {}) {
    const cfg = normalizeCfg({ ...(cfgIn || s.settings.simQuant || {}), cashFloorPct: s.settings.simCashFloorPct });
    // 非调仓日只保留止损/追踪止盈这类硬风控，评分掉队（换仓）留到调仓日一起做——
    // 否则「每 N 个交易日调一次仓」形同虚设，每天都被评分线抠掉几只、再补几只。
    // exitScore 传 -1：normalizeCfg 会把它 clamp 到 0，而分数恒 >=0，评分线永远不触发。
    /* v1.16.11: rb/exitCfg moved below (after scoring) so smartRebalance can compare scores */
    /* 日内闸门（v1.16.8）：当前北京时刻（'HH:MM'）；测试可用 opts.now 传 'HH:MM' 或 Date 覆盖 */
    const nowClock = typeof opts.now === 'string' && parseClock(opts.now) != null
      ? opts.now
      : marketStatus(opts.now instanceof Date ? opts.now : new Date()).shanghai;
    const nowMin = parseClock(nowClock);
    /* 开盘观察期：exitStartTime 之前量化不下任何单（买、卖都等） */
    const inWatch = nowMin != null && nowMin < parseClock(cfg.exitStartTime);
    const { rows, missing, symbols, staleCount, upstream, scope, poolPicked } = await quantUniverse(s, cfg);
    if (!rows.length) {
      return { ok: false, error: '候选池里没有足够的日 K 数据（每只至少 26 根）', missing, upstream, scope };
    }
    const quotes = await quotesFor(rows.map((r) => ({ symbol: r.symbol }))).catch(() => new Map());
    /* 大盘温度（v1.16.9）：取三大指数行情（东财指数行 f104/f105/f106 带全市场涨跌家数），
       不管自选里有没有指数都取；取不到就 ok:false，闸门只按个股方向 + 量比走。 */
    let market = null;
    try {
      const idxQuotes = await quotesFor(MARKET_INDEXES);
      market = marketTemperature(MARKET_INDEXES.map((it) => ({ ...it, ...(idxQuotes.get(it.symbol) || {}) })));
    } catch {
      market = null;
    }
    // 用实时价刷新最后一根已收 K 的收盘价：盘中判断要用最新价，否则信号永远慢一天
    const rowsLive = rows.map((r) => {
      const q = quotes.get(r.symbol);
      if (!q || !(Number(q.price) > 0)) return r;
      const cs = r.candles.slice();
      const last = { ...cs[cs.length - 1] };
      const d = String(last.date || '').slice(0, 10).replace(/-/g, '');
      // 最后一根就是今天 → 用实时价替换；否则把实时价当新的一根「未收」追加（stratBarEnd 会剔掉）
      if (d === shDayKey()) { last.close = Number(q.price); cs[cs.length - 1] = last; }
      return { ...r, candles: cs, price: Number(q.price) };
    });

    // AI overlay 只在「当日、已启用」时改权重；否则等价于用户自己存的基础权重
    const effWeights = applyOverlayWeights(cfg.weights, cfg.overlay);
    const scored = scoreUniverse(rowsLive, effWeights, { minFactorCoverage: cfg.minFactorCoverage });
    const heldSymList = computeSimAccount(s.simTrades, s.settings.simCash, new Map()).positions
      .filter((p) => p.shares > 0).map((p) => p.symbol);
    const heldSet = new Set(heldSymList);
    const scoredWithPrice = scored.map((x) => {
      const q = quotes.get(x.symbol);
      const px = q && Number(q.price) > 0 ? Number(q.price) : x.close;
      // held 给组合层做同分裁决：同类两只 ETF 分数接近时优先留已经在手上的，避免无谓换仓
      return { ...x, close: px, name: (q && q.name) || x.name, held: heldSet.has(x.symbol) };
    });
    const { targets, skipped: deduped, investTargetPct, investedPct, singleCapPct, binding, sampleSize } =
      targetWeightsDetail(scoredWithPrice, cfg);
    /* 调仓节律（v1.16.11）：fixed=rebalanceSchedule；smart=固定周期没到也可因评分差提前调仓。
       必须在打分之后算——smart 要比较最强挑战者与最弱持仓的评分差。 */
    const rb = quantRebalanceOf(s, cfg, shDayKey(), { scored: scoredWithPrice, heldSymbols: heldSet });
    const exitCfg = rb.due ? cfg : { ...cfg, exitScore: -1 };

    const accQuotes = await quotesFor(
      [...new Set([...heldSymList, ...scored.map((x) => x.symbol)])]
        .map((sym) => ({ symbol: sym })),
    ).catch(() => new Map());
    const acc = computeSimAccount(s.simTrades, s.settings.simCash, accQuotes);
    const risk = riskState({
      totalAssets: acc.totalAssets,
      cash: acc.cash,
      positions: acc.positions,
      cfg,
      peakEquity: simPeakEquity(acc.totalAssets),
      // 笔数额度按量化自己数：这里是量化的风控体检，不该被 AI/规则的单子占名额
      buysToday: simBuysToday('quant'),
    });

    const scoredBySym = new Map(scoredWithPrice.map((x) => [x.symbol, x]));
    /* 分批减仓（v1.16.7）：exitSignal 只回答「该不该走」，真正卖多少由 planExitCut 决定——
       只卖可卖股数的一部分、至少留一手底仓、按步长/次数限制；状态跨 tick 记住。 */
    const exitStateAll = normalizeExitState(s.settings.simExitState);
    const simFrozen = simBoughtToday();
    /* v1.16.10：每只持仓的持有天数只算一次，exitSignal（评分掉队）和 planOrders（最短持有期不换仓）共用。 */
    const heldDaysOf = new Map();
    for (const p of acc.positions) {
      if (!(p.shares > 0)) continue;
      heldDaysOf.set(p.symbol, simHeldDays(p.symbol));
    }
    /* 模拟盘水位（v1.16.10）：持久化在 settings.simHighWater（由 runQuantTick 每个 tick 刷新），
       同一轮持仓只涨不跌，换一轮重新起算。 */
    const simHw = normalizeSimHighWater(s.settings.simHighWater);
    const exits = [];
    const exitWaits = []; // 触发了风控但这一次不卖的：界面要能说清为什么还没卖
    for (const p of acc.positions) {
      if (!(p.shares > 0)) continue;
      // v1.16.10：模拟盘也把持仓最高价喂给 exitSignal，追踪止盈线在模拟盘终于能触发（以前 highWater 恒为 0）
      const hw = highWaterOf({
        prev: simHw[p.symbol] && simHw[p.symbol].highWater,
        prevSince: simHw[p.symbol] && simHw[p.symbol].since,
        since: simOpenDate(p.symbol),
        cost: p.avgCost,
        price: p.price,
      });
      const heldDays = heldDaysOf.has(p.symbol) ? heldDaysOf.get(p.symbol) : simHeldDays(p.symbol);
      const why = exitSignal({ ...p, highWater: hw, heldDays }, scoredBySym, exitCfg);
      if (!why) continue;
      let sellable = p.shares;
      if (simFrozen.has(p.symbol)) sellable = 0;
      if (!(sellable > 0)) {
        exitWaits.push({ symbol: p.symbol, name: p.name, why, blocked: '今天买的，T+1 不能卖' });
        continue;
      }
      /* 日内时点 + 量能闸门（v1.16.8）+ 方向过滤（v1.16.9）：观察期内不卖；观察期后要
         今天在跌且量比够才卖（放量下跌才确认）；今天在涨/平盘的先持有观察；尾盘兜底不再看量。
         被闸门拦下的记 gate 标记，下面再把它的 symbol 交给 planOrders 的 frozen——只走分批减仓那条路，
         再平衡不许按目标权重减它的仓、也不许把排名掉队的它整只清掉（v1.16.10 起所有风控票一起冻）。 */
      const gq = accQuotes.get(p.symbol) || quotes.get(p.symbol) || {};
      const gate = exitTimingGate({ now: nowClock, volRatio: gq.volRatio, changePct: gq.changePct, market, cfg });
      if (!gate.allow) {
        exitWaits.push({ symbol: p.symbol, name: p.name, why, blocked: gate.wait, gate: gate.phase });
        continue;
      }
      const cut = planExitCut({ shares: sellable, price: p.price, state: exitStateAll[p.symbol], cfg });
      if (cut.shares > 0) {
        exits.push({ symbol: p.symbol, name: p.name, why, shares: cut.shares, next: cut.next, final: !!cut.final });
      } else if (cut.blocked) {
        exitWaits.push({ symbol: p.symbol, name: p.name, why, blocked: cut.blocked });
      }
    }

    /* 风控冻结（v1.16.10）：凡是被风控退出点名的票——已生成分批卖单的（exits）、被闸门/T+1/
       减仓步长拦下的（exitWaits）——都交给 planExitCut 那条路，planOrders 的再平衡一律不许碰：
       不许按目标权重减它的仓、不许因排名掉队整只清掉、也不许拿目标权重的买单把它再买回来。
       以前只冻了「被闸门拦下」的，且是从 targets/positions 里删：
       - 被 planExitCut 的步长/最小金额拦下、或被 T+1 拦下的票不冻，照样被再平衡减仓或清仓；
       - exits 里的票没从 targets 里拿掉，planOrders 的 mustSell 只卖一部分并 held.delete 后，
         第 2 步看到「没这只持仓了」又按目标权重把它买回来。 */
    const riskFrozen = new Set([...exitWaits.map((w) => w.symbol), ...exits.map((e) => e.symbol)]);
    // v1.16.10：持仓行带上 heldDays，planOrders 里的「最短持有期不换仓」在模拟盘也生效（回测早就带着）
    const planPositions = acc.positions.map((p) => ({
      ...p,
      heldDays: heldDaysOf.has(p.symbol) ? heldDaysOf.get(p.symbol) : simHeldDays(p.symbol),
    }));
    const orders = planOrders({
      // mustSell 带的是「这一批减多少」，不是清仓：planOrders 的 mustSell 分支只卖 shares 这么多
      // 小样本门槛（binding==='sample'）只允许风控退出：不按目标权重调仓、不清排名掉队
      targets: binding === 'sample' ? [] : targets,
      positions: planPositions,
      frozen: riskFrozen,
      mustSell: exits.map((e) => ({ ...e, shares: e.shares })),
      scored: scoredWithPrice, totalAssets: acc.totalAssets, cash: acc.cash, cfg,
      cannotSell: simFrozen,
      rebalance: rb.due && binding !== 'sample',
    });
    /* smart 评分差提前触发：只卖不买（新买入等固定调仓日，与 quant-desk 回测同一口径） */
    if (rb.early) {
      if (orders.buys.length) {
        orders.notes = Array.isArray(orders.notes) ? orders.notes.slice() : [];
        orders.notes.push('智能调仓：评分差触发提前调仓 → 今天只卖不买，新买入等固定调仓日');
      }
      orders.buys = [];
    }
    /* 观察期内连调仓单一并推迟：开盘第一波价格噪音最大，等 exitStartTime 之后下次 tick 再算 */
    if (inWatch) {
      if (orders.sells.length || orders.buys.length) {
        orders.notes = Array.isArray(orders.notes) ? orders.notes.slice() : [];
        orders.notes.push(`开盘观察期：${cfg.exitStartTime} 前量化不下单（现在 ${nowClock}），过后自动重算`);
      }
      orders.sells = [];
      orders.buys = [];
    }

    // 记账失败不能拖垮排名：复盘样本是「以后能看」，不是「现在必须」
    await rememberQuantDay(s, { cfg, targets }).catch(() => {});

    return {
      ok: true,
      cfg,
      rebalance: rb,
      /* scope / poolSize 要让界面能说清「池子是哪来的」：只报总数的话，
         用户会以为「候选 20 只」是自己自选里冒出来的 20 只。 */
      universe: {
        total: symbols.length, used: rows.length, missing,
        scope: scope || 'random',
        poolSize: DEFAULT_UNIVERSE.length,
        poolPicked: (poolPicked || []).length,
        /* 有多少只是拿磁盘旧数据顶上的：改成「每天只拉一次」以后，
           盘中/断网时会出现排名基于昨日收盘的情况，界面必须说清楚 */
        stale: staleCount || 0,
      },
      upstream,
      scored: scoredWithPrice.map((x) => ({
        symbol: x.symbol, name: x.name, rank: x.rank, score: x.score, close: x.close,
        tag: x.tag || '', held: !!x.held,
        factors: x.factors, parts: x.parts, explain: describeScore(x),
        factorCoverage: x.factorCoverage,
      })),
      targets,
      /* 分数够但因「和已选的同类」被挡掉的票：界面上要能看到，
         否则用户会觉得算法瞎了——明明第 2 名没进来 */
      deduped: deduped || [],
      /* 仓位额度到底能用多少：单票硬顶会把「总仓位上限」截断，
         界面要能说清「设了 80% 但只能到 75%，因为 3 只 × 单票 25%」 */
      budget: { investTargetPct, investedPct, singleCapPct, binding, sampleSize },
      risk,
      exits,
      exitWaits,
      /* 日内闸门体检（v1.16.8）：界面要说清「现在是什么时段、为什么不卖」 */
      intraday: {
        now: nowClock,
        phase: inWatch ? 'watch' : (nowMin != null && nowMin >= parseClock(cfg.exitForceTime) ? 'force' : 'confirm'),
        start: cfg.exitStartTime,
        force: cfg.exitForceTime,
        volMin: cfg.exitVolRatioMin,
        /* 大盘温度（v1.16.9）：环境标签 + 涨跌家数 + 三大指数涨跌幅，界面据此解释为什么还没卖 */
        market,
      },
      orders,
      factors: FACTOR_DEFS,
      /* 面板「因子权重」区的每个因子上下限与默认值（v1.16.12）：界面不自己写死一套，跟后端同源 */
      weightBounds: WEIGHT_BOUNDS,
      defaultWeights: DEFAULT_WEIGHTS,
    };
  }

  /* GET /quant/state —— 量化参数 + 当前打分 + 风控体检（客户端面板全靠它） */
  route('/quant/state', safe(async (req, res) => {
    const s = await init();
    const u = url(req);
    const plan = await quantPlan(s, s.settings.simQuant || {});
    json(res, 200, {
      ...plan,
      simQuant: normalizeCfg({ ...(s.settings.simQuant || {}), cashFloorPct: s.settings.simCashFloorPct }),
      defaults: { ...DEFAULT_QUANT_CFG, cashFloorPct: s.settings.simCashFloorPct },
      runNow: u.searchParams.get('run') === '1',
    });
  }));

  /* POST /quant/backtest —— 参数的历史体检；不动模拟盘 */
  route('/quant/backtest', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const s = await init();
    const body = await readBody(req);
    const over = body && typeof body.cfg === 'object' ? body.cfg : {};
    const cfg = normalizeCfg({ ...(s.settings.simQuant || {}), ...over, cashFloorPct: s.settings.simCashFloorPct });
    const { rows, missing, staleCount, upstream } = await quantUniverse(s, cfg);
    if (!rows.length) {
      json(res, 200, { ok: false, error: '候选池里没有足够的日 K 数据', missing, upstream });
      return;
    }
    const candlesBySym = new Map(rows.map((r) => [r.symbol, r.candles]));
    const names = {};
    for (const r of rows) names[r.symbol] = r.name || '';
    const bt = backtest({
      candlesBySym, cfg, names,
      initialCash: Math.max(10000, Number(s.settings.simCash) || 100000),
      execAt: body.execAt === 'close' ? 'close' : 'open',
    });
    json(res, 200, { ...bt, missing, candleCount: rows.length, stale: staleCount || 0, upstream });
  }));

  /**
   * GET /quant/review —— 次日复盘：拿量化当时记下的账（settings.quantLog）对上涨跌。
   * 三个指标见 quant.js 的 reviewMetrics：胜率 / 相对沪深300超额 / 分档单调性。
   * 「次日」口径：决策时记下的价格 → 之后第一根收盘；当天刚记的账还没次日，算 pending。
   */
  route('/quant/review', safe(async (req, res) => {
    const n2 = (v) => { const x = Number(v); return Number.isFinite(x) ? x : null; };
    const dayKeyOf = (d) => String(d || '').slice(0, 10).replace(/-/g, '');
    const s = await init();
    const log = Array.isArray(s.settings.quantLog) ? s.settings.quantLog.slice(-20) : [];
    if (!log.length) {
      json(res, 200, { ok: false, error: '还没有复盘样本：先让 AI 在量化页提一次意见（overlay 启用），跑一轮就会记账' });
      return;
    }
    const syms = [...new Set(log.flatMap((e) => (Array.isArray(e.picks) ? e.picks.map((p) => p.symbol) : [])))].slice(0, 60);
    const candlesBySym = new Map();
    for (const sym of syms) {
      const got = await dailyKline(sym).catch(() => null);
      if (got && got.kl && Array.isArray(got.kl.candles)) candlesBySym.set(sym, got.kl.candles);
    }
    const benchKl = await dailyKline('sh000300').catch(() => null);
    const bcs = benchKl && Array.isArray(benchKl.candles) ? benchKl.candles : [];

    const rows = [];
    const days = [];
    let pending = 0;
    for (const e of log) {
      const dkey = dayKeyOf(e.day);
      const dRows = [];
      for (const p of Array.isArray(e.picks) ? e.picks : []) {
        const cs = candlesBySym.get(p.symbol);
        if (!cs || !cs.length) { pending += 1; continue; }
        const i = cs.findIndex((c) => dayKeyOf(c.date) === dkey);
        const next = i >= 0 ? cs[i + 1] : null;
        const entryClose = n2(p.close) > 0 ? n2(p.close) : (i >= 0 ? n2(cs[i].close) : null);
        if (!next || !(n2(next.close) > 0) || !(entryClose > 0)) { pending += 1; continue; }
        const row = { symbol: p.symbol, score: n2(p.score), ret: Math.round((n2(next.close) / entryClose - 1) * 10000) / 100 };
        dRows.push(row);
        rows.push(row);
      }
      let bret = null;
      const bi = bcs.findIndex((c) => dayKeyOf(c.date) === dkey);
      if (bi >= 0 && bcs[bi + 1] && n2(bcs[bi + 1].close) > 0 && n2(bcs[bi].close) > 0) {
        bret = (n2(bcs[bi + 1].close) / n2(bcs[bi].close) - 1) * 100;
      }
      if (dRows.length) days.push({ day: dkey, ...reviewMetrics(dRows, bret) });
    }
    if (!rows.length) {
      json(res, 200, { ok: false, error: '样本还没走到「次日」（今天刚记的账，明天才有得对）', pending, days: [] });
      return;
    }
    const benchRets = days.map((d) => d.benchmark).filter((v) => v != null);
    const benchAvg = benchRets.length ? benchRets.reduce((a, b) => a + b, 0) / benchRets.length : null;
    json(res, 200, {
      ok: true,
      dayCount: days.length,
      sampleCount: rows.length,
      pending,
      summary: reviewMetrics(rows, benchAvg),
      days,
    });
  }));
  /* POST /quant/overlay —— 保存 / 清除 AI 调权（AI 只能在这几个硬约束内提意见）
     GET  /quant/overlay —— 看当前生效的那份；?history=1 回放历史决策（含否决理由） */
  route('/quant/overlay', safe(async (req, res) => {
    if (req.method !== 'POST') {
      const s = await init();
      const u = url(req);
      if (u.searchParams.get('history') === '1') {
        const log = Array.isArray(s.settings.quantLog) ? s.settings.quantLog : [];
        json(res, 200, { ok: true, history: log.slice().reverse() });
        return;
      }
      json(res, 200, { ok: true, overlay: normalizeOverlay((s.settings.simQuant || {}).overlay) });
      return;
    }
    const s = await init();
    const body = await readBody(req);
    const raw = s.settings.simQuant || {};
    const overlay = body && body.clear === true
      ? { enabled: false, day: '', weightBias: {}, veto: [], vetoReasons: [], note: '' }
      : normalizeOverlay(body && body.overlay);
    await s.patchSettings({ simQuant: { ...raw, overlay } });
    json(res, 200, { ok: true, overlay });
  }));

  /**
   * POST /quant/advice —— 让 AI 看一遍量化的排序，只产出「意见」，不下单。
   * 输出被 normalizeOverlay 钳死：权重乘数 0.8~1.2、否决最多 2 只、隔日失效。
   * 这是「AI 降级为分析工具」的落地形态：它影响量化怎么排，但不替量化扣扳机。
   */
  route('/quant/advice', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const llm = llmOf();
    if (!llm) { json(res, 200, { ok: false, error: '没有可用的模型' }); return; }
    const s = await init();
    const body = await readBody(req);
    const plan = await quantPlan(s, s.settings.simQuant || {});
    if (!plan.ok) { json(res, 200, { ok: false, error: plan.error }); return; }

    const top = plan.scored.slice(0, 12);
    const lines = top.map((x) => `第${x.rank}名 ${x.symbol} ${x.name} 评分 ${x.score}`
      + `（${Object.entries(x.parts || {}).map(([k, v]) => `${k} ${v}`).join('，')}）`).join('\n');
    const sys = [
      '你是量化策略的顾问，不上场交易。你的意见会被系统按硬约束裁剪后再喂给策略。',
      '只输出一个 JSON 对象，字段：',
      'comment: 不超过 80 字的整体判断（这轮排序可信吗、哪里可能有坑）',
      'weightBias: 因子权重乘数，如 {"trend":1.15,"lowVola":0.9}，取值范围必须 0.8~1.2，只能调 1~3 个因子，不改动的不要写',
      'veto: 最多 2 只的当日黑名单，写成 [{"symbol":"sh600519","reason":"为什么挡它，不超过 40 字"}]；只挡买入不强制卖出，没把握就给空数组',
      '理由写进 comment，不要输出 trades，也不要给出买卖建议。',
    ].join('\n');
    const usr = [
      `【策略参数】前 ${plan.cfg.topK} 名、分数线 ${plan.cfg.minScore}、退出线 ${plan.cfg.exitScore}、`
      + `总仓上限 ${plan.cfg.maxInvestPct}%、单票上限 ${plan.cfg.maxSinglePct}%、调仓周期 ${plan.cfg.rebalanceEvery} 个交易日`,
      `【候选池】${plan.universe.used} 只有效 / 共 ${plan.universe.total} 只`,
      `【当前排序】\n${lines || '（空）'}`,
      `【当前持仓】${plan.risk.investedPct}% 仓位，回撤 ${plan.risk.drawdownPct}%`,
      `【今日】${marketStatus().label}`,
      '请给 JSON。',
    ].join('\n');

    const selection = (ctx.get && ctx.get('agentDefaultModel') && ctx.get('agentDefaultModel').currentSelection)
      ? ctx.get('agentDefaultModel').currentSelection() : null;
    const provider = body.provider || (selection && selection.provider) || s.settings.aiProvider || '';
    const model = body.model || (selection && selection.model) || s.settings.aiModel || '';

    let text = '';
    for await (const chunk of llm.stream({
      provider, model,
      messages: [{ role: 'system', content: [{ type: 'text', text: sys }] },
                 { role: 'user', content: [{ type: 'text', text: usr }] }],
    })) {
      if (chunk && chunk.type === 'text-delta' && chunk.text) text += chunk.text;
    }
    const i0 = text.indexOf('{'); const i1 = text.lastIndexOf('}');
    let advice = null;
    if (i0 >= 0 && i1 > i0) { try { advice = JSON.parse(text.slice(i0, i1 + 1)); } catch { /* 解析失败 */ } }
    if (!advice) { json(res, 200, { ok: false, error: `模型没有返回合法 JSON：${text.slice(0, 120)}` }); return; }

    // 归一化时补上 todayKey()：隔天这份意见自动失效，不用手动清
    const overlay = normalizeOverlay({
      enabled: true, day: new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10).replace(/-/g, ''),
      weightBias: advice.weightBias, veto: advice.veto, note: advice.comment,
    });
    json(res, 200, { ok: true, advice, overlay, provider, model, raw: advice });
  }));

  /* POST /sim/engine —— 切换唯一下单引擎（quant / rule / ai） */
  route('/sim/engine', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const want = String((body && body.engine) || '');
    if (!['quant', 'rule', 'ai'].includes(want)) {
      json(res, 200, { ok: false, error: 'engine 只能是 quant / rule / ai' });
      return;
    }
    const s = await init();
    await s.patchSettings({ simEngine: want });
    json(res, 200, { ok: true, simEngine: want, label: ENGINE_LABEL[want] });
  }));

  route('/sim/save', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const s = await init();
    const resolved = await resolveWithQuote(body.symbol);
    if (!resolved) {
      json(res, 200, { ok: false, error: `无法识别的证券代码: ${body.symbol || ''}` });
      return;
    }
    const trade = await s.addSimTrade({
      ...body,
      symbol: resolved.symbol,
      code: resolved.code,
      market: resolved.market,
      name: resolved.name,
    });
    json(res, 200, { ok: true, trade });
  }));

  /* POST /sim/remove —— 删一笔模拟流水 */
  route('/sim/remove', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const s = await init();
    const removed = await s.removeSimTrade(body.id);
    json(res, 200, { ok: true, removed });
  }));

  /* POST /sim/clear —— 清空模拟盘（?symbol= 或全部） */
  route('/sim/clear', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const body = await readBody(req);
    const s = await init();
    const cleared = await s.clearSimTrades(body.symbol ? String(body.symbol) : '');
    json(res, 200, { ok: true, cleared });
  }));

  /* POST /sim/decisions/clear —— 只清 AI 决策记录，不动成交流水 */
  route('/sim/decisions/clear', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    const s = await init();
    const cleared = await s.clearSimDecisions();
    json(res, 200, { ok: true, cleared });
  }));

  /* ---------------- AI 自动交易（模拟盘） ---------------- */

  let simAutoBusy = false;
  const simAutoSlots = new Set();

  /**
   * 跑一轮 AI 模拟盘决策：取模拟账户 + 清单行情 → LLM 出 JSON 决策 →
   * 逐条校验（标的可识别、卖超持仓、单笔金额上限）后自动成交。
   * 任何一条失败都记进决策历史（executed:false + error），不中断其余决策。
   */
  async function runSimAutoRound({ trigger = 'manual', provider, model, focus, planOnly = false } = {}) {
    if (simAutoBusy) throw new Error('上一轮决策还在跑，稍等几秒');
    simAutoBusy = true;
    const started = Date.now();
    try {
      const llm = llmOf();
      if (!llm) throw new Error(NO_LLM);
      const s = await init();
      const state = await buildState({});

      // 候选池 = 清单里全部非指数标的（含实时行情）
      const pool = (state.items || []).filter((p) => !p.index);
      const quotes = pool.length
        ? await quotesFor(pool, { force: true }).catch(() => new Map())
        : new Map();
      // 账户用实时行情重算：空行情算出来的总资产是按成本估的，AI 看到的仓位比例会失真
      const acc = computeSimAccount(s.simTrades, s.settings.simCash, quotes);

      /* 技术面。AI 之前只拿得到「现价/昨收/最高/最低」，等于让它闭眼做 T；
         这里补上均线、20 日区间位置、回撤、量比，全部用已收 K 线（stratKline 有 5 分钟缓存）。 */
      const heldSyms = (acc.positions || []).filter((p) => p.shares > 0).map((p) => p.symbol);
      const techSyms = [...new Set([...pool.map((it) => it.symbol), ...heldSyms])].filter(Boolean);
      const klMap = new Map();
      for (const sym of techSyms) {
        const kl = await stratKline(sym).catch(() => null);
        if (kl && kl.candles && kl.candles.length) klMap.set(sym, kl.candles);
      }
      const techMap = new Map();
      for (const [sym, cs] of klMap) {
        const t = techOf(cs, Number((quotes.get(sym) || {}).price) || 0);
        if (t) techMap.set(sym, t);
      }
      const sellSignals = stratSellSignals(s, acc, quotes, klMap); // 规则此刻就在喊卖的标的
      const soldToday = new Map();  // 规则今天已经卖掉的标的：当天不许买回
      const dayKey = shanghaiDay();   // 与 stratDay 同一个日键（北京日），否则凌晨 0–8 点两边对不上
      for (const [sym, v] of stratExit) if (v && v.day === dayKey) soldToday.set(sym, v.why || '');

      const posLines = (acc.positions || []).map((p) =>
        `${p.symbol} ${p.name}：${p.shares} 股，成本 ${p.avgCost}，`
        + (p.priceStale ? '现价取不到（按成本暂估）' : `现价 ${p.price}`)
        + `，浮动 ${p.pnl >= 0 ? '+' : ''}${p.pnl} 元（${p.pnlPct}%）`
        + (techMap.get(p.symbol) ? `\n    技术面：${techMap.get(p.symbol)}` : '')
      ).join('\n') || '（模拟盘空仓）';

      const poolLines = pool.map((it) => {
        const q = quotes.get(it.symbol) || {};
        return `${it.symbol} ${it.name || ''}：现价 ${Number(q.price) || '—'}`
          + `（${Number.isFinite(Number(q.changePct)) ? q.changePct + '%' : '—'}），昨收 ${q.prevClose ?? '—'}，高 ${q.high ?? '—'} 低 ${q.low ?? '—'}`
          + (techMap.get(it.symbol) ? `\n    技术面：${techMap.get(it.symbol)}` : '');
      }).join('\n') || '（清单为空）';

      const recent = (s.simDecisions || []).slice(0, 8).map((d) =>
        `${new Date(d.at).toISOString().slice(0, 16).replace('T', ' ')} ${d.action} ${d.symbol} ${d.shares || ''} ${d.executed ? '已成交' : `未成交(${d.error || '跳过'})`}`
      ).join('\n') || '（无）';

      const total = Number(acc.totalAssets) || s.settings.simCash || 100000;
      const floorPct = Math.min(50, Math.max(0, Number(s.settings.simCashFloorPct) || 0));
      const floor = total * floorPct / 100;                 // 现金地板金额
      const spendable = Math.max(0, acc.cash - floor);      // 本轮真正能动的钱
      const signalLines = (sellSignals.size || soldToday.size)
        ? [
            ...Array.from(sellSignals, ([sym, why]) => `${sym}：规则此刻在喊卖（${why}）`),
            ...Array.from(soldToday, ([sym, why]) => `${sym}：规则今天已经卖出过（${why}）`),
          ].join('\n')
        : '（无）';

      const system = [
        '你是模拟盘的自动交易引擎，管理一个虚拟 A 股账户。只根据用户提供的数据做决策，禁止编造新闻或基本面。',
        '只输出一个 JSON 对象（不要 Markdown 代码围栏、不要多余文字），字段：',
        'comment: 不超过 60 字的整体判断',
        'trades: 决策数组，每条 {action, symbol, shares, pct, reason}：',
        '  action: buy | sell | hold',
        '  symbol: 6 位代码（带 sh/sz 前缀更稳，如 sh510300）；优先从候选池里选；清单外的标的也允许，但必须是真实存在的代码',
        '  shares: 股数（卖出必填；买入可与 pct 二选一）',
        '  pct: 买入时愿投入总资产的百分比（1-100 整数），省略则用 shares',
        '  reason: 不超过 50 字的理由（必填）',
        '原则：',
        '- 无仓可平、无强信号时就少动：trades 可以为空数组（观望也是决策）',
        '- 卖出只能卖模拟盘里已有的持仓',
        `- 单笔买入金额会被系统截断到 min(可投现金 ${Math.round(spendable)} 元, 总资产 30%)；买入后账户至少留总资产 ${floorPct}% 的现金（约 ${Math.round(floor)} 元），不要满仓`,
        '- 规则引擎正在喊卖、或今天已经卖出的标的，不要买（系统会直接拦掉，白写一条）',
        '- 技术面给的是「已收 K 线」的均线/区间/量比：不要让现价刚好在均线上下来回穿就动手',
        '- 数据不足或拿不准的标的给 hold 并写明原因，不要硬编',
      ].join('\n');

      const user = [
        `【账户】总资产 ${total} 元，可用现金 ${acc.cash} 元（地板外可投 ${Math.round(spendable)} 元），已实现盈亏 ${acc.realized}，手续费累计 ${acc.fees}`,
        `【模拟持仓】\n${posLines}`,
        `【候选池（清单+实时行情）】\n${poolLines}`,
        `【规则引擎信号（这些标的别买）】\n${signalLines}`,
        `【最近决策（防重复操作）】\n${recent}`,
        `【市场状态】${marketStatus().label}`,
        planOnly
          ? '【本轮触发】收盘后计划轮：只出计划、不会成交，不用算手数和手续费，说清明天想怎么做'
          : trigger === 'auto'
            ? '【本轮触发】交易日盘中自动决策（按现价成交）'
            : '【本轮触发】用户手动点击',
        focus ? `【本轮重点】${focus}` : '【本轮重点】（无特定触发，常规巡视）',
        '请给出 JSON 决策。',
      ].join('\n');

      const messages = [
        { role: 'system', content: [{ type: 'text', text: system }] },
        { role: 'user', content: [{ type: 'text', text: user }] },
      ];
      const selection = (ctx.get && ctx.get('agentDefaultModel') && ctx.get('agentDefaultModel').currentSelection)
        ? ctx.get('agentDefaultModel').currentSelection() : null;
      provider = provider || (selection && selection.provider) || s.settings.aiProvider || '';
      model = model || (selection && selection.model) || s.settings.aiModel || '';

      let text = '';
      for await (const chunk of llm.stream({ provider, model, messages })) {
        if (chunk && chunk.type === 'text-delta' && chunk.text) text += chunk.text;
      }
      const i0 = text.indexOf('{');
      const i1 = text.lastIndexOf('}');
      let plan = null;
      if (i0 >= 0 && i1 > i0) {
        try { plan = JSON.parse(text.slice(i0, i1 + 1)); } catch { /* 解析失败按 null */ }
      }
      if (!plan || typeof plan !== 'object') {
        throw new Error(`模型没有返回合法 JSON：${text.slice(0, 120)}`);
      }
      const comment = String(plan.comment || '').slice(0, 200);
      const rawTrades = Array.isArray(plan.trades) ? plan.trades.slice(0, 8) : [];

      // 收盘后那一轮只出计划：照样把 AI 的判断记进历史，但一笔都不下
      //（15:05 成交等于按收盘价补记，纯浪费一次模型调用还污染成本）
      if (planOnly) {
        const results = [];
        for (const raw of rawTrades) {
          const action = raw && raw.action === 'buy' ? 'buy' : raw && raw.action === 'sell' ? 'sell' : 'hold';
          const symRaw = String((raw && raw.symbol) || '').trim();
          const held2 = pool.find((p) => p.symbol === symRaw || p.code === symRaw.replace(/^[a-z]+/, ''));
          results.push(await s.addSimDecision({
            trigger, action, reason: String((raw && raw.reason) || '').slice(0, 200), comment, provider, model,
            symbol: symRaw || '（未给）', name: held2 ? (held2.name || '') : '',
            executed: false, error: '收盘后只出计划，未下单',
          }));
        }
        log('info', `[stock-bar] AI 收盘计划轮完成：${results.length} 条计划（未下单），耗时 ${Date.now() - started}ms`);
        return {
          ok: true, comment, planOnly: true, executed: 0, total: results.length,
          decisions: results.slice(0, 20), latencyMs: Date.now() - started, provider, model,
        };
      }

      // 逐条执行
      const results = [];
      const curCash = () => computeSimAccount(s.simTrades, s.settings.simCash, new Map()).cash;
      for (const raw of rawTrades) {
        const action = raw && raw.action === 'buy' ? 'buy' : raw && raw.action === 'sell' ? 'sell' : 'hold';
        const reason = String((raw && raw.reason) || '').slice(0, 200);
        const symRaw = String((raw && raw.symbol) || '').trim();
        const common = { trigger, action, reason, comment, provider, model };
        if (action === 'hold' || !symRaw) {
          // 观望/未给代码也要带名称：从候选池反查（不然记录里只能显示 sh515050 这种代码）
          const held2 = pool.find((p) => p.symbol === symRaw || p.code === symRaw.replace(/^[a-z]+/, ''));
          results.push(await s.addSimDecision({
            ...common, symbol: symRaw || '（未给）', name: held2 ? (held2.name || '') : '', executed: false,
            error: action === 'hold' ? null : '未给出代码',
          }));
          continue;
        }
        // 标的解析：清单里直接用；清单外必须查到行情才允许
        let symbol = symRaw;
        let name = '';
        const code = symRaw.replace(/^[a-z]+/, '');
        let price = 0;
        const inPool = pool.find((p) => p.symbol === symbol || p.code === code);
        if (inPool) {
          const q = quotes.get(inPool.symbol) || {};
          symbol = inPool.symbol;
          name = inPool.name || q.name || '';
          price = Number(q.price) || 0;
        } else {
          const resolved = await resolveWithQuote(symbol).catch(() => null);
          if (!resolved || !(resolved.quote && Number(resolved.quote.price) > 0)) {
            results.push(await s.addSimDecision({
              ...common, symbol, name, code, executed: false,
              error: '标的查不到行情，已跳过（清单外标的必须真实存在）',
            }));
            continue;
          }
          symbol = resolved.symbol;
          name = resolved.name;
          price = Number(resolved.quote.price);
        }
        if (!(price > 0)) {
          results.push(await s.addSimDecision({ ...common, symbol, name, code, executed: false, error: '现价无效，已跳过' }));
          continue;
        }
        const feeOf = (n) => tradeFee(price, n); // 与量化/回测同一口径（settings.simQuant）

        if (action === 'sell') {
          const held = (acc.positions || []).find((p) => p.symbol === symbol);
          if (!held || !(held.shares > 0)) {
            results.push(await s.addSimDecision({ ...common, symbol, name, code, price, executed: false, error: '模拟盘没有这只持仓，卖不了' }));
            continue;
          }
          let shares = Math.round(Number(raw.shares) || 0);
          if (!(shares > 0) && Number.isFinite(Number(raw.pct))) {
            shares = Math.floor(held.shares * Math.min(100, Math.max(1, Number(raw.pct))) / 100);
          }
          if (!(shares > 0)) {
            results.push(await s.addSimDecision({ ...common, symbol, name, code, price, executed: false, error: '没有给出有效卖出股数' }));
            continue;
          }
          shares = Math.min(shares, held.shares);
          shares = Math.floor(shares / 100) * 100; // A 股一手 100 股
          if (!(shares > 0)) shares = held.shares;  // 持仓不足一手时全清
          try {
            const fee = feeOf(shares);
            const ao = await placeOrder({
              engine: 'ai', symbol, side: 'sell', price, shares, code, name,
              note: reason ? `AI：${reason}` : 'AI 决策',
            });
            if (!ao.ok) throw new Error(ao.why);
            results.push(await s.addSimDecision({
              ...common, side: 'sell', symbol, name, code, price, shares, fee,
              amount: price * shares, executed: true,
              cashAfter: curCash(), positions: s.simTrades.length,
            }));
          } catch (err) {
            results.push(await s.addSimDecision({
              ...common, side: 'sell', symbol, name, code, price, shares, executed: false,
              error: `成交被拦截：${(err && err.message) || err}`,
            }));
          }
          continue;
        }

        // 规则优先：规则此刻在喊卖、或今天已经卖过的标的，AI 不许买回来
        const blockWhy = sellSignals.get(symbol) || soldToday.get(symbol);
        if (blockWhy) {
          results.push(await s.addSimDecision({
            ...common, side: 'buy', symbol, name, code, price, executed: false,
            error: `规则引擎${sellSignals.has(symbol) ? '正在喊卖' : '今天已卖出'}这只（${blockWhy}），AI 不买回`,
          }));
          continue;
        }

        // buy：pct = 占总资产（不是占剩余现金）；金额上限 = min(现金*0.99, 现金−现金地板, 总资产*30%)
        let shares = Math.round(Number(raw.shares) || 0);
        let amount = shares > 0 ? shares * price : 0;
        if (!(shares > 0) && Number.isFinite(Number(raw.pct))) {
          amount = total * Math.min(100, Math.max(1, Number(raw.pct))) / 100;
        }
        const cash2 = curCash();
        const floorNow = total * floorPct / 100;
        const cap = Math.min(cash2 * 0.99, Math.max(0, cash2 - floorNow), total * 0.3);
        if (amount > cap) amount = cap;
        shares = Math.floor(amount / price / 100) * 100;
        if (!(shares > 0)) {
          results.push(await s.addSimDecision({
            ...common, side: 'buy', symbol, name, code, price, executed: false,
            error: `买不起一手（可买上限 ${cap.toFixed(0)} 元，现金 ${cash2.toFixed(0)}、地板 ${floorNow.toFixed(0)}，一手 ${(price * 100).toFixed(0)} 元）`,
          }));
          continue;
        }
        try {
          const fee = feeOf(shares);
          const bo = await placeOrder({
            engine: 'ai', symbol, side: 'buy', price, shares, code, name,
            note: reason ? `AI：${reason}` : 'AI 决策',
          });
          if (!bo.ok) throw new Error(bo.why);
          results.push(await s.addSimDecision({
            ...common, side: 'buy', symbol, name, code, price, shares, fee,
            amount: price * shares, executed: true,
            cashAfter: curCash(), positions: s.simTrades.length,
          }));
        } catch (err) {
          results.push(await s.addSimDecision({
            ...common, side: 'buy', symbol, name, code, price, shares, executed: false,
            error: `成交被拦截：${(err && err.message) || err}`,
          }));
        }
      }

      log('info', `[stock-bar] AI 模拟盘决策（${trigger}）完成：${results.filter((r) => r.executed).length} 笔成交 / ${results.length} 条决策，耗时 ${Date.now() - started}ms`);
      return {
        ok: true,
        comment,
        executed: results.filter((r) => r.executed).length,
        total: results.length,
        decisions: results.slice(0, 20),
        latencyMs: Date.now() - started,
        provider,
        model,
      };
    } finally {
      simAutoBusy = false;
    }
  }

  /* ---------------- 策略自动交易（本地规则引擎，不调模型） ----------------
     autoTick 每 20s 评估一次：条件命中 → mode=direct 立即按规则成交；
     mode=ai 则在触发那一刻才调 AI 决策（AI 参与的时机=价格到位的时机）。
     每条规则最多 3 个条件 AND 组合，支持：
       盈亏 ≤/≥ 阈值% | 价格 ≤/≥ 阈值 | MA 金叉/死叉（value=快线 value2=慢线）
       放量（当日量 ≥ 前 value2 日均量 × value 倍）| 已收 K 放量（只用走完的日线）
       突破 N 日高点（value2=N）| 追踪止盈（从持有期最高价回落 value%）
     2026-12-09 修：MA 金叉/死叉改用「已走完的日线」判（stratBarEnd），盘中不再因为
     当天那根没走完的 K 线抖动出假信号；量能过滤同理用已收 K 线（cond=volUp）。
     日 K 用 5 分钟缓存；只在交易时段评估（收盘后行情价冻结，跑一次等于按收盘价补记一笔）；
     每条规则+标的每个交易日只触发一次（simStrategyFired 落盘，重启 DSH 也不会今天重复触发）。 */

  const stratKl = new Map();   // sym -> { ts, kl }
  const stratHigh = new Map(); // `${ruleId}:${sym}` -> 追踪止盈的最高价
  let stratAiAt = 0;
  const STRAT_AI_GAP_MS = 10 * 60 * 1000;
  const STRAT_KL_TTL_MS = 5 * 60 * 1000;
  /* 规则引擎今天卖出过的标的：AI 当天不许再买回。
     2026-12-09 09:30 规则把 sh510300 清仓 6600 股 @4.072，同一分钟 AI 又买回 1800 股 @4.073，
     一进一出白送手续费。互斥只朝一个方向：规则优先，AI 让路。 */
  const stratExit = new Map(); // sym -> { day, at, why }

  /* 量化通道上次调仓的日期键（YYYYMMDD）。落盘在 settings.simQuant.lastRun，
     这里只是内存镜像；重启后从 settings 恢复，避免重启当天就漏跑调仓。 */
  let quantLastRun = '';
  /* 量化算一轮很贵（要 40 只日 K + 全横截面排名），autoTick 是 20 秒一次，
     所以按 3 分钟节流。规则引擎是本地条件，不受这个限制。 */
  let quantPlanAt = 0;
  const QUANT_PLAN_GAP_MS = 3 * 60 * 1000;
  /** 计划失败后的重试间隔：失败不该占满整个 3 分钟窗口 */
  const QUANT_RETRY_MS = 60 * 1000;

  const STRAT_CONDS = {
    pnlBelow:  { label: '盈亏 ≤ 阈值%',  kline: false },
    pnlAbove:  { label: '盈亏 ≥ 阈值%',  kline: false },
    priceBelow:{ label: '价格 ≤ 阈值',   kline: false },
    priceAbove:{ label: '价格 ≥ 阈值',   kline: false },
    maGolden:  { label: 'MA 金叉（快线上穿慢线）', kline: true },
    maDead:    { label: 'MA 死叉（快线下穿慢线）', kline: true },
    volSpike:  { label: '放量（量 ≥ N 日均量×M 倍）', kline: true },
    volUp:     { label: '已收 K 放量（量 ≥ 前 N 日均量×M 倍）', kline: true },
    highBreak: { label: '突破 N 日最高价', kline: true },
    trailDown: { label: '从最高点回落 X%（追踪止盈）', kline: true },
  };

  function trimStratMaps() {
    while (stratKl.size > 80) stratKl.delete(stratKl.keys().next().value);
    while (stratHigh.size > 300) stratHigh.delete(stratHigh.values().next().value);
    while (stratExit.size > 300) stratExit.delete(stratExit.keys().next().value);
  }

  /** 上海时区的日期键 YYYYMMDD，用来判断最后一根 K 线是不是「今天还没走完那根」 */
  function shDayKey(ts) {
    return new Date((ts == null ? Date.now() : ts) + 8 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  }

  /* ---- 量化风控要用的三个「账户昨天到今天」的事实 ---- */

  /** 组合权益高点（用于回撤熔断）：从今天的净值 + 历史快照里取最大值 */
  function simPeakEquity(totalNow) {
    const t = Number(totalNow) || 0;
    const snaps = (store.data && Array.isArray(store.data.equitySnapshots)) ? store.data.equitySnapshots : [];
    let peak = t;
    for (const s of snaps) {
      // 快照存的是「持仓市值 + 成本」，没有现金；用市值+成本近似权益，宁高勿低（熔断只该更保守）
      const v = Number(s && (s.totalAssets != null ? s.totalAssets : (Number(s.marketValue) || 0) + (Number(s.costValue) || 0)));
      if (v > peak) peak = v;
    }
    return peak;
  }

  /** 今天已经开了几笔买入（单日笔数上限用）。
     传 engine 时只数这个通道的 —— 笔数额度是「每个引擎自己的纪律」，
     不能让 AI 的 8 笔把量化的 3 笔额度占满（2026-12-10 实证：量化因此 0 笔）。 */
  function simBuysToday(engine) {
    const k = shDayKey();
    const want = engine ? String(engine) : '';
    let n = 0;
    for (const t of (store.data && store.data.simTrades) || []) {
      if (!t || t.side !== 'buy') continue;
      if (String(t.date || '').replace(/-/g, '').slice(0, 8) !== k) continue;
      // 历史流水没有 engine 字段：按 note 前缀兜底归类，否则老数据全算作「无归属」
      if (want && engineOfTrade(t) !== want) continue;
      n++;
    }
    return n;
  }

  /** 老流水没有 engine 字段，从 note 前缀反推（`量化：…` / `AI：…` / `规则：…`） */
  function engineOfTrade(t) {
    if (!t) return '';
    if (t.engine) return String(t.engine);
    const note = String(t.note || '');
    if (note.startsWith('量化')) return 'quant';
    if (note.startsWith('AI')) return 'ai';
    if (note.startsWith('规则')) return 'rule';
    if (note.startsWith('手动')) return 'manual';
    return '';
  }

  /**
   * 量化现在算不算调仓日。交易日计数的规则在 lib/quant.js 的 rebalanceSchedule 里，
   * 这里只多补一个事实：lastRun 那天到底有没有真的量化成交。
   * 旧版本即使 0 笔也把当天盖成 lastRun，那种「空调仓日」会让倒计时一直卡着，所以不算数。
   */
  function quantRebalanceOf(s, raw, todayKey = shDayKey(), ctx = null) {
    const r = raw || {};
    const last = /^\d{8}$/.test(String(r.lastRun || '')) ? String(r.lastRun) : '';
    const hasTrades = !!last && ((s && s.simTrades) || []).some((t) => engineOfTrade(t) === 'quant'
      && String(t.date || '').replace(/-/g, '').slice(0, 8) === last);
    /* smart mode: needs scored list + held symbols; callers without ctx keep the plain schedule */
    if (ctx && Array.isArray(ctx.scored) && r.rebalanceMode === 'smart') {
      return smartRebalance({
        lastRun: r.lastRun, every: r.rebalanceEvery, today: todayKey, hasTrades,
        cfg: normalizeCfg({ ...r, cashFloorPct: s.settings.simCashFloorPct }),
        scored: ctx.scored, heldSymbols: ctx.heldSymbols,
      });
    }
    return rebalanceSchedule({ lastRun: r.lastRun, every: r.rebalanceEvery, today: todayKey, hasTrades });
  }

  /** 当前唯一有权下单的引擎：quant / rule / ai */
  function currentEngine() {
    const v = String((store.data.settings && store.data.settings.simEngine) || 'quant');
    return ['quant', 'rule', 'ai'].includes(v) ? v : 'quant';
  }

  /** 只有这一个引擎能下单；其余通道即使自己的开关打开了，也只能出建议 */
  function engineMayOrder(engine) {
    return currentEngine() === String(engine);
  }

  /**
   * 现在这一刻允许成交吗。
   * 集合竞价（09:15–09:25）不算：那时只有一个虚拟参考价，按它成交等于凭空给账户
   * 记一笔不存在的成交（2026-12-10 09:15:17 那两笔规则卖出就是这么来的）。
   */
  function tradeWindow() {
    const st = marketStatus();
    if (st.session === 'morning' || st.session === 'afternoon') return { ok: true, why: '' };
    if (st.session === 'auction') return { ok: false, why: '集合竞价阶段不成交（只有一个参考价）' };
    return { ok: false, why: `${st.label}，不在成交时段` };
  }

  /**
   * 唯一下单出口。所有通道（量化 / 规则 / AI / 手动）都必须走这里，
   * 校验口径只写一遍，才不会出现「A 通道有 T+1 检查、B 通道没有」这种漂移。
   *
   * @returns {{ok:boolean, trade?:object, why?:string}}
   */
  async function placeOrder({
    engine, symbol, side, price, shares, name = '', code = '', note = '',
    allowAuction = false, skipWindow = false,
  }) {
    const eng = String(engine || 'manual');
    if (side !== 'buy' && side !== 'sell') return { ok: false, why: '买卖方向不合法' };
    if (!(Number(price) > 0)) return { ok: false, why: '成交价无效' };
    if (!(Number(shares) > 0)) return { ok: false, why: '股数无效' };
    // 手动记录不受引擎独占和交易时段约束（用户自己补记历史单）
    if (eng !== 'manual') {
      if (!engineMayOrder(eng)) {
        return { ok: false, why: `当前下单引擎是「${ENGINE_LABEL[currentEngine()] || currentEngine()}」，${ENGINE_LABEL[eng] || eng}只能出建议` };
      }
      if (!skipWindow) {
        const w = tradeWindow();
        if (!w.ok && !(allowAuction && marketStatus().session === 'auction')) return { ok: false, why: w.why };
      }
    }
    // T+1：当天买入的份额当天不能卖（规则/量化早就靠 cannotSell 挡了，AI 腿一直没有，这里统一兜住）
    if (side === 'sell' && eng !== 'manual' && simBoughtToday().has(symbol)) {
      return { ok: false, why: 'T+1：今天买入的份额今天不能卖' };
    }
    const t = await store.addSimTrade({
      symbol, code, name: name || symbol, side,
      price: Number(price), shares: Number(shares),
      fee: tradeFee(price, shares),
      note, engine: eng,
    });
    return { ok: true, trade: t };
  }

  /** 今天买过的标的（T+1：当天不能卖） */
  function simBoughtToday() {
    const k = shDayKey();
    const set = new Set();
    for (const t of (store.data && store.data.simTrades) || []) {
      if (!t || t.side !== 'buy') continue;
      if (String(t.date || '').replace(/-/g, '').slice(0, 8) === k) set.add(t.symbol);
    }
    return set;
  }

  /** 某只标的这一轮模拟持仓的开仓日（YYYYMMDD 北京日；清仓后再买回算新一轮）。没持仓返回 '' */
  function simOpenDate(symbol) {
    const trades = ((store.data && store.data.simTrades) || [])
      .filter((t) => t && t.symbol === symbol).sort((a, b) => String(a.date).localeCompare(String(b.date)));
    let qty = 0;
    let openDate = '';
    for (const t of trades) {
      const sh = Number(t.shares) || 0;
      if (t.side === 'buy') { if (qty <= 0) openDate = String(t.date || ''); qty += sh; }
      else { qty -= sh; if (qty <= 1e-9) { qty = 0; openDate = ''; } }
    }
    return qty > 0 ? openDate.slice(0, 10).replace(/-/g, '') : '';
  }

  /** 某只标的从建仓到今天持有了几个交易日（数周一~周五，和调仓日同一把尺子） */
  function simHeldDays(symbol) {
    const openDate = simOpenDate(symbol);
    if (!openDate) return null;
    // 不再用「自然日 ×0.7」粗算（会把 1 个交易日算成 0 天）；周末/节假日不计入持有天数
    return tradingDaysBetween(openDate, shDayKey());
  }

  /**
   * 技术信号只用「已经走完」的日线。fetchKline 盘中会把今天那根未完成的 K 一并带回来，
   * 拿它算 MA 会让金叉在盘中反复成立/失效 —— 同一根 K 上反复买卖就是这么来的。
   * 返回已收 K 线的右开边界（即 maAt/切片用的 end）。
   */
  function stratBarEnd(candles) {
    if (!candles || !candles.length) return 0;
    const last = candles[candles.length - 1] || {};
    const d = String(last.date || last.time || last.day || '').slice(0, 10).replace(/-/g, '');
    return d && d === shDayKey() ? candles.length - 1 : candles.length;
  }

  /** 给 AI 看的技术面一行：均线、20 日区间位置、距高点回撤、量比、5 日涨幅（全用已收 K 线） */
  function techOf(candles, price) {
    const end = stratBarEnd(candles);
    if (!end || end < 5) return null;
    const maTxt = [5, 10, 20].map((n) => {
      const m = end >= n ? maAt(candles, n, end) : null;
      return m == null ? null : `MA${n}=${m.toFixed(3)}`;
    }).filter(Boolean).join(' ');
    const win = candles.slice(Math.max(0, end - 20), end);
    const highs = win.map((c) => Number(c.high) || 0).filter((x) => x > 0);
    const lows = win.map((c) => Number(c.low) || 0).filter((x) => x > 0);
    const hi = highs.length ? Math.max(...highs) : 0;
    const lo = lows.length ? Math.min(...lows) : 0;
    const pos = hi > lo && price > 0
      ? `20日区间 ${lo.toFixed(3)}–${hi.toFixed(3)}，现价在区间 ${Math.round((price - lo) / (hi - lo) * 100)}% 位置、距20日高 ${((price / hi - 1) * 100).toFixed(1)}%`
      : '';
    const vols = candles.slice(Math.max(0, end - 6), end - 1).map((c) => Number(c.volume) || 0);
    const avgVol = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : 0;
    const lastVol = Number(candles[end - 1].volume) || 0;
    const vr = avgVol > 0 ? `量比 ${(lastVol / avgVol).toFixed(2)}` : '';
    const c0 = end >= 6 ? Number(candles[end - 6].close) || 0 : 0;
    const c1 = Number(candles[end - 1].close) || 0;
    const chg5 = c0 > 0 && c1 > 0 ? `近5日 ${((c1 / c0 - 1) * 100).toFixed(1)}%` : '';
    return [maTxt, pos, vr, chg5].filter(Boolean).join('；') || null;
  }

  async function stratKline(sym) {
    const c = stratKl.get(sym);
    if (c && Date.now() - c.ts < STRAT_KL_TTL_MS) return c.kl;
    const kl = await fetchKline(sym, { count: 60 }).catch(() => null);
    stratKl.set(sym, { ts: Date.now(), kl });
    trimStratMaps();
    return kl;
  }

  function maAt(candles, n, end) { // end：不含当根的截止下标（用前 n 根收盘均值）
    if (end < n) return null;
    let sum = 0;
    for (let i = end - n; i < end; i++) sum += Number(candles[i].close) || 0;
    return sum / n;
  }

  function condTextOf(c) {
    const v = Number(c.value);
    const v2 = Number(c.value2);
    switch (c.cond) {
      case 'pnlBelow': return `盈亏≤${v}%`;
      case 'pnlAbove': return `盈亏≥${v}%`;
      case 'priceBelow': return `价格≤${v}`;
      case 'priceAbove': return `价格≥${v}`;
      case 'maGolden': return `MA${v||5}上穿MA${v2||10}`;
      case 'maDead': return `MA${v||5}下穿MA${v2||10}`;
      case 'volSpike': return `量≥前${v2||5}日均量×${v||2}`;
      case 'volUp': return `已收K量≥前${v2||5}日均量×${v||1.2}`;
      case 'highBreak': return `突破${v2||20}日最高`;
      case 'trailDown': return `从最高回落${v||8}%`;
      default: return c.cond;
    }
  }

  /* 评估单个条件；ctx = { price, pnlPct, candles } */
  function evalStratCond(c, ctx) {
    const v = Number(c.value);
    const v2 = Number(c.value2);
    const { price, pnlPct, candles } = ctx;
    switch (c.cond) {
      case 'pnlBelow': return pnlPct != null && pnlPct <= v;
      case 'pnlAbove': return pnlPct != null && pnlPct >= v;
      case 'priceBelow': return price > 0 && price <= v;
      case 'priceAbove': return price > 0 && price >= v;
      case 'maGolden': {
        const f = v || 5; const s2 = v2 || 10;
        // 只用已走完的 K 线判交叉：今天那根没收盘之前不再变卦
        const end = stratBarEnd(candles);
        if (!candles || end < Math.max(f, s2) + 1) return false;
        const pF = maAt(candles, f, end - 1); const pS = maAt(candles, s2, end - 1);
        const nF = maAt(candles, f, end); const nS = maAt(candles, s2, end);
        return pF != null && pS != null && nF != null && nS != null && pF <= pS && nF > nS;
      }
      case 'maDead': {
        const f = v || 5; const s2 = v2 || 10;
        const end = stratBarEnd(candles);
        if (!candles || end < Math.max(f, s2) + 1) return false;
        const pF = maAt(candles, f, end - 1); const pS = maAt(candles, s2, end - 1);
        const nF = maAt(candles, f, end); const nS = maAt(candles, s2, end);
        return pF != null && pS != null && nF != null && nS != null && pF >= pS && nF < nS;
      }
      case 'volSpike': {
        if (!candles || candles.length < (v2 || 5) + 1) return false;
        const n = v2 || 5;
        const prev = candles.slice(-1 - n, -1);
        const avg = prev.reduce((s2, x) => s2 + (Number(x.volume) || 0), 0) / n;
        const today = Number(candles[candles.length - 1].volume) || 0;
        return avg > 0 && today >= avg * (v || 2);
      }
      case 'volUp': {
        // 只认已收 K 线：最后一根走完的日线量 ≥ 前 N 日均量 × M 倍（盘中量会缩水，用它当过滤等于没过滤）
        const n = v2 || 5;
        const end = stratBarEnd(candles);
        if (!candles || end < n + 1) return false;
        let sum = 0;
        for (let i = end - 1 - n; i < end - 1; i++) sum += Number(candles[i].volume) || 0;
        const avg = sum / n;
        const last = Number(candles[end - 1].volume) || 0;
        return avg > 0 && last >= avg * (v || 1.2);
      }
      case 'highBreak': {
        if (!candles || candles.length < (v2 || 20) + 1) return false;
        const n = v2 || 20;
        const prevHigh = Math.max(...candles.slice(-1 - n, -1).map((x) => Number(x.high) || 0));
        return prevHigh > 0 && price >= prevHigh;
      }
      case 'trailDown': {
        // 最高价水位由调用方随 ctx.highWater 维护：无水位时用近 20 日最高做种子
        const hw = Number(ctx.highWater) || 0;
        if (!(hw > 0)) return false;
        return price <= hw * (1 - (v || 8) / 100);
      }
      default: return false;
    }
  }

  function seedHighWater(key, price, candles) {
    let hw = stratHigh.get(key) || 0;
    if (!(hw > 0)) {
      const n = Math.min(20, candles ? candles.length : 0);
      hw = n ? Math.max(...candles.slice(-n).map((x) => Number(x.close) || 0)) : 0;
    }
    stratHigh.set(key, Math.max(hw, price));
    trimStratMaps();
    return stratHigh.get(key);
  }

  /**
   * 扫一遍「现在就成立的规则卖出信号」：只算 direct 卖出规则，全部条件 AND 成立才算。
   * 用途有两个：喂给 AI 当输入（让它知道规则正准备卖），以及硬拦这些标的的买入
   * —— AI 不该在规则正要清仓的时候接盘。
   */
  function stratSellSignals(s, acc, quotes, klMap) {
    const out = new Map(); // sym -> 触发文字
    const strat = s.settings.simStrategy;
    if (!strat || strat.enabled !== true || !Array.isArray(strat.rules)) return out;
    const held = (acc.positions || []).filter((p) => p.shares > 0);
    if (!held.length) return out;
    for (const r of strat.rules) {
      if (!r || r.enabled === false || r.side !== 'sell') continue;
      const conds = r.conds && r.conds.length ? r.conds : [];
      if (!conds.length) continue;
      const targets = (!r.symbol || r.symbol === '*') ? held : held.filter((p) => p.symbol === r.symbol);
      for (const p of targets) {
        if (out.has(p.symbol)) continue;
        const q = quotes.get(p.symbol) || {};
        const price = Number(q.price) || Number(p.price) || 0;
        if (!(price > 0)) continue;
        const avgCost = Number(p.avgCost) || 0;
        const pnlPct = avgCost > 0 ? (price / avgCost - 1) * 100 : null;
        const candles = (klMap && klMap.get(p.symbol)) || null;
        const highWater = conds.some((c) => c.cond === 'trailDown')
          ? (stratHigh.get(`${r.id}:${p.symbol}`) || 0) : 0;
        if (conds.every((c) => evalStratCond(c, { price, pnlPct, candles, highWater }))) {
          out.set(p.symbol, conds.map(condTextOf).join(' 且 '));
        }
      }
    }
    return out;
  }

  /**
   * 四层量化的模拟盘执行通道：和规则引擎并列、互不干扰。
   *
   * 和规则引擎的分工：
   *   - 规则 = 「某条件成立 → 买这只 N%」，条件彼此孤立；
   *   - 量化 = 「全体候选一起排序 → 只买前 K 名 → 风控说能买多少就买多少」。
   * 两者都写同一份模拟盘账本，但各自按 enabled 开关，可以只开一个。
   *
   * 只在「调仓日」动手（每 rebalanceEvery 个交易日一次），其余交易日只处理
   * 止损/追踪止盈 —— 这条约束是为了不让排名每天的抖动变成手续费。
   */
  async function runQuantTick() {
    const s = await init();
    const raw = s.settings.simQuant;
    if (!raw || raw.enabled !== true) return 0;
    // 引擎独占：AI / 规则被选为下单引擎时，量化只出建议不下单（面板照样能看到打分和体检）
    if (!engineMayOrder('quant')) return 0;
    // 集合竞价不成交：只有虚拟参考价，按它记账等于凭空造一笔
    if (!tradeWindow().ok) return 0;
    // 20 秒一次的 tick 不值得每次都全网重排一遍：3 分钟内复用上一次的结论
    if (Date.now() - quantPlanAt < QUANT_PLAN_GAP_MS) return 0;

    const cfg = normalizeCfg({ ...raw, cashFloorPct: s.settings.simCashFloorPct });
    /* v1.16.10：每一轮先按现价刷新「模拟盘持仓最高价」并落盘 settings.simHighWater——追踪止盈（exitSignal）
       靠它。以前模拟盘持仓的 highWater 永远是 0，trailPct 在模拟盘等于没开。同一轮持仓
       （开仓日 since 不变）只涨不跌；清仓后再买回 since 变了 → 重新以 max(成本, 现价) 起步。 */
    try {
      const acct = computeSimAccount(s.simTrades, s.settings.simCash, new Map());
      const heldNow = acct.positions.filter((p) => p.shares > 0);
      if (heldNow.length) {
        const qs = await quotesFor(heldNow.map((p) => ({ symbol: p.symbol })));
        const rawHw = normalizeSimHighWater(s.settings.simHighWater);
        const nextHw = {};
        for (const p of heldNow) {
          const sym = p.symbol;
          const since = simOpenDate(sym);
          if (!since) continue;
          const prev = rawHw[sym];
          const q = qs.get(sym);
          const px = q && Number(q.price) > 0 ? Number(q.price) : 0;
          let hw;
          if (px > 0) {
            hw = highWaterOf({ prev: prev && prev.highWater, prevSince: prev && prev.since, since, cost: p.avgCost, price: px });
          } else if (prev && prev.since === since && prev.highWater > 0) {
            hw = prev.highWater;   // 取不到行情：同一轮的旧水位先留着，别因为一次拉价失败就清零
          } else continue;
          if (!(hw > 0)) continue;
          nextHw[sym] = { highWater: hw, since };
        }
        const keysA = Object.keys(rawHw);
        const keysB = Object.keys(nextHw);
        const touched = keysA.length !== keysB.length || keysB.some((k) => !rawHw[k]
          || Math.abs((rawHw[k].highWater || 0) - nextHw[k].highWater) > 1e-9 || rawHw[k].since !== nextHw[k].since);
        if (touched) await s.patchSettings({ simHighWater: nextHw });
      } else if (Object.keys(normalizeSimHighWater(s.settings.simHighWater)).length) {
        await s.patchSettings({ simHighWater: {} });   // 清仓后把旧水位清掉
      }
    } catch (err) {
      log('warn', `[stock-bar] 量化模拟盘刷新持仓高点失败: ${(err && err.message) || err}`);
    }
    // 重启恢复上次调仓日：内存镜像优先，其次读 settings.simQuant.lastRun
    if (!quantLastRun) quantLastRun = String(raw.lastRun || '');
    /* 置位顺序：以前是先占住 3 分钟窗口再去算计划，一旦抛错（网络/解析）就静默停工 3 分钟；
       现在成功才占满窗口，失败只退 60 秒再试。 */
    let plan;
    try {
      plan = await quantPlan(s, cfg);
    } catch (err) {
      plan = { ok: false, error: (err && err.message) || String(err) };
    }
    if (!plan.ok) {
      quantPlanAt = Date.now() - QUANT_PLAN_GAP_MS + QUANT_RETRY_MS;
      log('warn', `[stock-bar] 量化跳过：${plan.error}`);
      return 0;
    }
    quantPlanAt = Date.now();

    const dayKey = shDayKey();
    /* 调仓日一律听 quantPlan 的（lib/quant.js rebalanceSchedule）：按真实交易日数，不再用
       「自然日 ×0.7」（7×0.7=4.9<5，每 5 个交易日会被拖成 6 个）；旧版无条件盖戳留下的
       空调仓日（那天 0 笔量化成交）不算数，否则倒计时会被一个假的 lastRun 卡住。 */
    const isRebalanceDay = !!(plan.rebalance && plan.rebalance.due);

    const acc = computeSimAccount(s.simTrades, s.settings.simCash, new Map());
    const heldSym = new Set(acc.positions.filter((p) => p.shares > 0).map((p) => p.symbol));
    /* 分批减仓状态只保留还在持仓里的：清仓后再买回算新一轮，次数/减仓价重新开始 */
    try {
      const rawSt = normalizeExitState(s.settings.simExitState);
      const prunedSt = pruneExitState(rawSt, heldSym);
      if (Object.keys(prunedSt).length !== Object.keys(rawSt).length) {
        await s.patchSettings({ simExitState: prunedSt });
      }
    } catch { /* 状态落盘失败不影响本轮 */ }
    const cannotSell = simBoughtToday();
    const quotes = await quotesFor(
      [...new Set([...heldSym, ...plan.targets.map((t) => t.symbol), ...plan.exits.map((e) => e.symbol)])]
        .map((sym) => ({ symbol: sym })),
    ).catch(() => new Map());

    let fired = 0;
    // 手续费口径和回测保持一致，否则「回测很好、模拟盘差一截」说不清是谁的问题
    const feeOf = (price2, n) => tradeFee(price2, n);

    /* --- 卖出：止损/追踪止盈每天都查；换仓只在调仓日 --- */
    let riskCuts = 0; // 本轮真的成交了的「风控减仓」笔数：>0 → 当天只减不加
    for (const e of plan.exits) {
      if (cannotSell.has(e.symbol)) continue;               // T+1
      const p = acc.positions.find((x) => x.symbol === e.symbol);
      const q = quotes.get(e.symbol) || {};
      const price = Number(q.price) || Number(p && p.price) || 0;
      if (!(p && p.shares > 0) || !(price > 0)) continue;
      /* 分批减仓（v1.16.7）：这一笔只卖 e.shares 股（不是清仓）；兜底不超过当前持仓、整手。
         v1.16.11：兜底清仓（e.shares 已覆盖全部持仓，exitFinalClear 或清仓那一步）允许零股一次卖完。 */
      const wantSh = Number(e.shares) || 0;
      const shares = wantSh >= p.shares
        ? p.shares
        : Math.min(p.shares, Math.floor(wantSh / 100) * 100);
      if (!(shares > 0)) continue;
      const times0 = (e.next && Number(e.next.times)) || 1;
      const r = await placeOrder({
        engine: 'quant', symbol: e.symbol, side: 'sell', price, shares,
        code: q.code || p.code || '', name: q.name || p.name,
        note: `量化：${e.why}（分批减仓第 ${times0} 次，卖 ${shares} 股 / 持有 ${p.shares} 股）`,
      });
      if (r.ok) {
        const fee = tradeFee(price, shares);
        /* 成交后才推进分批状态：记下本次减仓价与已减次数（下一批要再跌 exitStepPct% 才卖） */
        try {
          const curSt = normalizeExitState(s.settings.simExitState);
          const nextSt = e.next && Number(e.next.times) > 0
            ? e.next
            : { times: ((curSt[e.symbol] && curSt[e.symbol].times) || 0) + 1, lastPrice: Math.round(price * 10000) / 10000 };
          await s.patchSettings({ simExitState: { ...curSt, [e.symbol]: nextSt } });
        } catch { /* 状态落盘失败不影响成交 */ }
        await s.addSimDecision({
          trigger: 'quant', action: 'sell', side: 'sell', symbol: e.symbol, name: q.name || p.name,
          code: q.code || '', price, shares, fee, amount: price * shares,
          reason: `量化：${e.why}（分批减仓第 ${times0} 次）`, executed: true,
          positions: s.simTrades.length,
        }).catch(() => {});
        riskCuts++;
        fired++;
      } else {
        await s.addSimDecision({
          trigger: 'quant', action: 'sell', side: 'sell', symbol: e.symbol, name: p.name, price,
          reason: `量化：${e.why}`, executed: false, error: r.why,
        }).catch(() => {});
      }
    }

    if (!isRebalanceDay) return fired;

    /* --- 调仓：按目标权重买卖（卖出的钱当天就能用，所以先卖）--- */
    // 卖完后重算一次，避免用过期持仓；这一腿抛错同样只记 warn，不能把整个 tick 掀翻
    let plan2;
    try {
      plan2 = await quantPlan(s, cfg);
    } catch (err) {
      log('warn', `[stock-bar] 量化调仓计划失败：${(err && err.message) || err}`);
      return fired;
    }
    if (!plan2.ok) return fired;
    const quotes2 = quotes;
    for (const so of plan2.orders.sells) {
      if (cannotSell.has(so.symbol)) continue;
      const p = computeSimAccount(s.simTrades, s.settings.simCash, new Map()).positions
        .find((x) => x.symbol === so.symbol);
      if (!(p && p.shares > 0)) continue;
      const q = quotes2.get(so.symbol) || {};
      const price = Number(q.price) || Number(p.price) || 0;
      if (!(price > 0)) continue;
      const shares = Math.min(so.shares, p.shares);
      if (!(shares > 0)) continue;
      const r = await placeOrder({
        engine: 'quant', symbol: so.symbol, side: 'sell', price, shares,
        code: q.code || p.code || '', name: q.name || p.name, note: `量化：${so.why}`,
      });
      if (r.ok) {
        const fee = feeOf(price, shares);
        await s.addSimDecision({
          trigger: 'quant', action: 'sell', side: 'sell', symbol: so.symbol, name: q.name || p.name,
          code: q.code || '', price, shares, fee, amount: price * shares,
          reason: `量化：${so.why}`, executed: true, positions: s.simTrades.length,
        }).catch(() => {});
        fired++;
      }
    }

    let buys = 0;
    // 笔数额度按本通道计：AI 的买单不能占量化的名额
    // 调仓日要一次把组合换到位，通常 3~5 笔；沿用 3 笔会自己卡自己（第 4 笔明明该买却买不了）
    const buyCap = isRebalanceDay
      ? Math.max(cfg.maxBuysPerDay, cfg.rebalanceBuys)
      : cfg.maxBuysPerDay;
    const buysLeft = () => buyCap - simBuysToday('quant');
    /* 风控减仓发生当天：只减不加 —— 拿回来的现金当天不再被「再平衡买入」花掉，仓位才真的降下来。
       今天照常记 lastRun，下个调仓日再恢复正常按目标权重调仓。 */
    const noBuyToday = riskCuts > 0;
    if (noBuyToday) {
      log('info', `[stock-bar] 量化：本轮做了 ${riskCuts} 笔风控减仓 → 今天只减不加，跳过 ${plan2.orders.buys.length} 笔买入`);
      for (const bo of plan2.orders.buys) {
        await s.addSimDecision({
          trigger: 'quant', action: 'skip', symbol: bo.symbol, name: bo.name,
          reason: `量化：${bo.why}`, executed: false, error: '今天已触发风控减仓 → 当日只减不加',
        }).catch(() => {});
      }
    }
    for (const bo of (noBuyToday ? [] : plan2.orders.buys)) {
      if (buys >= buysLeft()) {
        // 一次性说明为什么后面的都不下了，而不是静默 break
        await s.addSimDecision({
          trigger: 'quant', action: 'skip', symbol: bo.symbol, name: bo.name,
          reason: '量化：单日买入笔数已达上限',
          executed: false, error: `今天量化已开 ${simBuysToday('quant')} 笔 ≥ 上限 ${buyCap} 笔`,
        }).catch(() => {});
        break;
      }
      const q = quotes2.get(bo.symbol) || {};
      const price = Number(q.price) || Number(bo.price) || 0;
      if (!(price > 0)) continue;
      const accNow = computeSimAccount(s.simTrades, s.settings.simCash, quotes2);
      // 风控最后说话：即使用了目标权重，也要再过一遍单票/总额/现金地板
      const gate = checkBuy({
        risk: plan2.risk, amount: bo.shares * price, symbol: bo.symbol,
        positions: accNow.positions, cfg,
      });
      if (!gate.ok) {
        await s.addSimDecision({
          trigger: 'quant', action: 'buy', side: 'buy', symbol: bo.symbol, name: bo.name, price,
          reason: `量化：${bo.why}`, executed: false, error: gate.reason,
        }).catch(() => {});
        continue;
      }
      const shares = Math.floor(Math.min(gate.amount, bo.shares * price) / price / 100) * 100;
      if (!(shares > 0)) continue;
      const r2 = await placeOrder({
        engine: 'quant', symbol: bo.symbol, side: 'buy', price, shares,
        code: q.code || '', name: q.name || bo.name, note: `量化：${bo.why}`,
      });
      if (r2.ok) {
        const fee = feeOf(price, shares);
        await s.addSimDecision({
          trigger: 'quant', action: 'buy', side: 'buy', symbol: bo.symbol, name: q.name || bo.name,
          code: q.code || '', price, shares, fee, amount: price * shares,
          reason: `量化：${bo.why}`, executed: true, positions: s.simTrades.length,
        }).catch(() => {});
        buys++;
        fired++;
      } else {
        await s.addSimDecision({
          trigger: 'quant', action: 'buy', side: 'buy', symbol: bo.symbol, name: bo.name, price,
          reason: `量化：${bo.why}`, executed: false, error: r2.why,
        }).catch(() => {});
      }
    }

    /* 只有真的产生过调仓成交，才把今天记成「已调仓」。
       以前无条件盖戳，导致 lastRun 天天更新，而账户其实一笔没动 ——
       量化自己以为自己调过仓，之后 N 天都不再动手（2026-12-10 量化 0 笔而 lastRun=20261210）。 */
    if (fired > 0) {
      quantLastRun = dayKey;
      try {
        await s.patchSettings({ simQuant: { ...raw, lastRun: dayKey } });
      } catch { /* 落盘失败不影响本轮成交 */ }
    }
    return fired;
  }

  async function runStrategyTick() {
    const s = await init();
    const strat = s.settings.simStrategy;
    if (!strat || strat.enabled !== true) return 0;
    // 引擎独占：当前下单引擎不是「规则」时，规则只算信号、不成交
    if (!engineMayOrder('rule')) return 0;
    const rules = (strat.rules || [])
      .map((r) => ({ ...r, conds: (r.conds && r.conds.length ? r.conds : (r.cond ? [{ cond: r.cond, value: r.value }] : [])) }))
      .filter((r) => r.enabled !== false && r.conds.length);
    if (!rules.length) return 0;
    // 只在交易时段评估：金叉/放量这类日线条件一旦成立会整天为真，
    // 收盘后继续跑就等于拿冻结的收盘价每隔冷却重复成交（历史 bug：一晚上补了 8 笔）
    if (!tradeWindow().ok) return 0;
        // 北京日：交易时段 09:30-15:00 恰好也落在同一 UTC 日内，所以以前用 UTC 日没出事；
        // 但和「今天规则卖过的票不许买回」那一侧（第 1557 行）必须是同一个键，统一改成北京日。
        const stratDay = shanghaiDay();

    const held0 = computeSimAccount(s.simTrades, s.settings.simCash, new Map()).positions
      .filter((p) => p.shares > 0);
    const wantSymbols = [...new Set([
      ...rules.map((r) => r.symbol).filter((x) => x && x !== '*'),
      ...held0.map((p) => p.symbol),
    ])].filter(Boolean);
    if (!wantSymbols.length) return 0;
    const quotes = await quotesFor(wantSymbols.map((sym) => ({ symbol: sym }))).catch(() => new Map());
    const acc = computeSimAccount(s.simTrades, s.settings.simCash, quotes);
    const held = acc.positions.filter((p) => p.shares > 0);

    // 需要 K 线的标的先取好（带缓存）
    const klineConds = rules.some((r) => r.conds.some((c) => STRAT_CONDS[c.cond] && STRAT_CONDS[c.cond].kline));
    const klMap = new Map();
    if (klineConds) {
      for (const sym of wantSymbols) {
        const kl = await stratKline(sym);
        if (kl && kl.candles && kl.candles.length) klMap.set(sym, kl.candles);
      }
    }

    let fired = 0;
    for (const r of rules) {
      if (r.side === 'buy' && r.symbol === '*') continue; // 买入必须指定标的
      // 卖出：逐只持仓评估（'*'=全部持仓）；买入：只评估规则指定的那只（不要求已持有）
      const targets = r.side === 'sell'
        ? (r.symbol === '*' ? held : held.filter((p) => p.symbol === r.symbol))
        : [{ symbol: r.symbol, name: null, shares: 0, avgCost: 0 }];

      if (!targets.length) {
        if (r.side === 'sell' && r.symbol !== '*') {
          const q = quotes.get(r.symbol) || {};
          const px = Number(q.price) || 0;
          const ck0 = `${r.id}:${r.symbol}`;
          // 条件真成立才记一条「卖不了」，且每个交易日只记一次（以前是无条件每 30 分钟刷一条）
          if (px > 0 && !s.isStratFired(ck0, stratDay)) {
            const hit0 = r.conds.every((c) => evalStratCond(c,
              { price: px, pnlPct: null, candles: klMap.get(r.symbol) || null, highWater: 0 }));
            if (hit0) {
              await s.markStratFired(ck0, stratDay);
              await s.addSimDecision({
                trigger: 'strategy', action: 'sell', symbol: r.symbol, name: q.name || r.symbol,
                price: px,
                reason: `触发规则：${r.conds.map(condTextOf).join(' 且 ')}（现价 ${px}）`,
                executed: false, error: '模拟盘没有这只持仓，卖不了',
              }).catch(() => {});
            }
          }
        }
        continue;
      }
      for (const p of targets) {
        const sym = p.symbol;
        const q = quotes.get(sym) || {};
        const price = Number(q.price) || 0;
        if (!(price > 0)) continue;
        const candles = klMap.get(sym) || null;
        const avgCost = Number(p.avgCost) || 0;
        const pnlPct = avgCost > 0 ? (price / avgCost - 1) * 100 : null;
        const hwKey = `${r.id}:${sym}`;
        const highWater = r.conds.some((c) => c.cond === 'trailDown')
          ? seedHighWater(hwKey, price, candles) : 0;
        const ctx = { price, pnlPct, candles, highWater };
        const hit = r.conds.every((c) => evalStratCond(c, ctx));
        if (!hit) continue;

        const ck = `${r.id}:${sym}`;
        if (s.isStratFired(ck, stratDay)) continue; // 今天这条规则对这只标的已触发过（日线条件会全天为真）
        await s.markStratFired(ck, stratDay);

        const name = (q && q.name) || p.name || sym;
        const condText = `触发规则：${r.conds.map(condTextOf).join(' 且 ')}`
          + `（现价 ${price}${pnlPct != null ? `，盈亏 ${pnlPct.toFixed(2)}%` : ''}${highWater > 0 ? `，高点 ${highWater.toFixed(2)}` : ''}）`;
        const feeOf = (n) => tradeFee(price, n);
        const cashNow = () => computeSimAccount(s.simTrades, s.settings.simCash, new Map()).cash;

        if (r.mode === 'ai') {
          // AI 参与的时机=规则触发那一刻：把触发上下文交给 AI 二次决策
          if (Date.now() - stratAiAt < STRAT_AI_GAP_MS) continue;
          stratAiAt = Date.now();
          try {
            const res = await runSimAutoRound({
              trigger: 'auto',
              focus: `${condText}，标的 ${sym} ${name}（规则${r.side === 'buy' ? '买入' : '卖出'}意向 ${r.pct}%），请就这个触发做买卖判断`,
            });
            log('info', `[stock-bar] 策略触发 AI 决策：${sym} ${condText} → ${res.executed} 笔成交 / ${res.total} 条`);
          } catch (err) {
            log('warn', `[stock-bar] 策略触发 AI 决策失败: ${err && err.message ? err.message : err}`);
          }
          continue;
        }

        // direct：立即按规则成交
        try {
          if (r.side === 'sell') {
            if (!(p.shares > 0)) continue;
            let shares = Math.floor(p.shares * Math.min(100, Math.max(1, r.pct)) / 100 / 100) * 100;
            if (!(shares > 0)) shares = p.shares; // 持仓不足一手全清
            shares = Math.min(shares, p.shares);
            const fee = feeOf(shares);
            const ro = await placeOrder({
              engine: 'rule', symbol: sym, side: 'sell', price, shares,
              code: (q && q.code) || '', name, note: condText,
            });
            if (!ro.ok) throw new Error(ro.why);
            await s.addSimDecision({
              trigger: 'strategy', action: 'sell', side: 'sell', symbol: sym, name,
              code: (q && q.code) || '', price, shares, fee, amount: price * shares,
              reason: condText, executed: true, cashAfter: cashNow(), positions: s.simTrades.length,
            });
            fired++;
            // 记下「规则今天卖过这只」，AI 当天不许买回
            stratExit.set(sym, { day: stratDay, at: Date.now(), why: condText });
            trimStratMaps();
          } else {
            const cash = cashNow();
            const totalNow = Number(computeSimAccount(s.simTrades, s.settings.simCash, quotes).totalAssets) || 0;
            const floorPct = Math.min(50, Math.max(0, Number(s.settings.simCashFloorPct) || 0));
            const floor = totalNow * floorPct / 100;   // 现金地板：买完至少留这么多现金
            const spendable = Math.max(0, cash - floor);
            const cap = Math.min(cash * 0.99, spendable);
            // pct 是「占总资产」而不是「占剩余现金」：否则连开几枪一笔比一笔小，
            // 仓位跟着现金缩水一起缩（11-30 那晚 5075→4982→4506→… 就是这么来的）
            let amount = totalNow * Math.min(100, Math.max(1, r.pct)) / 100;
            if (amount > cap) amount = cap;
            const shares = Math.floor(amount / price / 100) * 100;
            if (!(shares > 0)) {
              await s.addSimDecision({
                trigger: 'strategy', action: 'buy', side: 'buy', symbol: sym, name, price,
                reason: condText, executed: false,
                error: floor > 0 && cap <= spendable + 1
                  ? `可买上限 ${cap.toFixed(0)} 元（现金 ${cash.toFixed(0)} − 地板 ${floor.toFixed(0)}），一手要 ${(price * 100).toFixed(0)} 元`
                  : `买不起一手（上限 ${cap.toFixed(0)} 元）`,
              }).catch(() => {});
              continue;
            }
            const fee = feeOf(shares);
            const bo2 = await placeOrder({
              engine: 'rule', symbol: sym, side: 'buy', price, shares,
              code: (q && q.code) || '', name, note: condText,
            });
            if (!bo2.ok) throw new Error(bo2.why);
            await s.addSimDecision({
              trigger: 'strategy', action: 'buy', side: 'buy', symbol: sym, name,
              code: (q && q.code) || '', price, shares, fee, amount: price * shares,
              reason: condText, executed: true, cashAfter: cashNow(), positions: s.simTrades.length,
            });
            fired++;
          }
        } catch (err) {
          await s.addSimDecision({
            trigger: 'strategy', action: r.side, side: r.side, symbol: sym, name, price,
            reason: condText, executed: false, error: `成交被拦截：${(err && err.message) || err}`,
          }).catch(() => {});
        }
      }
    }
    return fired;
  }

  /* POST /sim/auto —— AI 自动交易：跑一轮模拟盘决策（可传 provider/model） */
  route('/sim/auto', safe(async (req, res) => {
    if (req.method !== 'POST') {
      json(res, 200, { ok: false, error: '请使用 POST' });
      return;
    }
    try {
      const body = await readBody(req);
      const r = await runSimAutoRound({ trigger: 'manual', provider: body.provider, model: body.model });
      json(res, 200, r);
    } catch (err) {
      json(res, 200, { ok: false, error: `AI 决策失败：${(err && err.message) || err}` });
    }
  }));

  /* ---------------- 财报/除权日历 ---------------- */

  const calendarCache = new Map();
  const CALENDAR_TTL_MS = 6 * 3600 * 1000;

  /** 单标的日历（带 6h 缓存）。非 A 股/网络失败会抛错 */
  async function calendarFor(symbol) {
    const hit = cacheGet(calendarCache, symbol, CALENDAR_TTL_MS);
    if (hit) return hit;
    const cal = await fetchCalendar(symbol);
    cacheSet(calendarCache, symbol, cal);
    return cal;
  }

  /** 从一份日历里挑「今天起 N 天内」的事件，按日期升序 */
  function calendarEvents(cal, days) {
    const today = shanghaiDay();
    const end = dayShift(today, days);
    const evts = [];
    for (const d of cal.dividends || []) {
      if (d.exDate >= today && d.exDate <= end) {
        const bits = [];
        if (d.bonus) bits.push(`每股派息 ${d.bonus} 元`);
        if (d.bonusRatio) bits.push(`每10股送 ${d.bonusRatio} 股`);
        if (d.transferRatio) bits.push(`每10股转增 ${d.transferRatio} 股`);
        evts.push({ date: d.exDate, kind: 'dividend', title: `除权除息：${bits.join('，') || d.progress || ''}` });
      }
    }
    for (const f of cal.forecasts || []) {
      if (f.noticeDate >= today && f.noticeDate <= end) {
        evts.push({
          date: f.noticeDate,
          kind: 'forecast',
          title: `业绩预告：${f.finance || '业绩'} ${f.type || ''}（报告期 ${f.reportDate || ''}）`,
        });
      }
    }
    for (const l of cal.lockups || []) {
      if (l.freeDate >= today && l.freeDate <= end) {
        const bits = [];
        if (l.shares) bits.push(`${(l.shares / 1e8).toFixed(2)} 亿股`);
        if (l.ratio) bits.push(`占总股本 ${l.ratio}%`);
        if (l.type) bits.push(l.type);
        evts.push({ date: l.freeDate, kind: 'lockup', title: `限售解禁：${bits.join('，')}` });
      }
    }
    evts.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    return evts;
  }

  function dayShift(day, n) {
    const d = new Date(`${day}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  /* GET /calendar?symbol=xxx  单标的全部日历（含历史）
     GET /calendar?days=90     组合视野：扫清单里前 12 只 A 股，只回未来 N 天的事件 */
  route('/calendar', safe(async (req, res) => {
    const u = url(req);
    const days = Math.min(365, Math.max(1, Number(u.searchParams.get('days')) || 90));
    const single = (u.searchParams.get('symbol') || '').trim();

    if (single) {
      const cal = await calendarFor(single);
      json(res, 200, {
        ok: true,
        asOf: shanghaiDay(),
        horizonDays: days,
        symbol: cal.symbol,
        code: cal.code,
        dividends: cal.dividends,
        forecasts: cal.forecasts,
        lockups: cal.lockups,
        events: calendarEvents(cal, days),
        cached: !!cacheGet(calendarCache, single, CALENDAR_TTL_MS),
      });
      return;
    }

    // 组合视野：只扫清单（持仓优先），数据中心接口串行慢走，单只失败不影响整体
    const s = await init();
    const targets = (s.items || [])
      .filter((p) => !p.index)
      .sort((a, b) => (Number(b.shares) || 0) - (Number(a.shares) || 0))
      .slice(0, 12);
    const items = [];
    for (const t of targets) {
      const cal = await calendarFor(t.symbol).catch(() => null);
      if (cal) {
        items.push({ symbol: t.symbol, name: t.name || cal.name || t.symbol, events: calendarEvents(cal, days) });
      }
      if (targets.indexOf(t) < targets.length - 1) {
        await new Promise((r) => setTimeout(r, 250)); // 东财数据中心限流：串行 + 间隔
      }
    }
    items.sort((a, b) => {
      const ax = a.events.length ? a.events[0].date : '9999';
      const bx = b.events.length ? b.events[0].date : '9999';
      return ax < bx ? -1 : ax > bx ? 1 : 0;
    });
    json(res, 200, { ok: true, asOf: shanghaiDay(), horizonDays: days, items });
  }));

  /* ---------------- AI 分析 ---------------- *
   * 走宿主已经挂好的模型服务（@deepseek-ai/dsh-llm），不自己发 HTTP、不需要 API Key：
   * 适配器会按各提供方的凭据缝自己解析密钥。服务用 ctx.get('llm') 惰性读取——
   * 不写进 inject，是为了让「没挂模型服务」的配置仍然能正常用行情条，
   * 只让 AI 标签页显示一句人话错误，而不是整个插件加载失败。
   * ------------------------------------------------------------------ */

  const llmOf = () => {
    try {
      const svc = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm;
      return svc && typeof svc.stream === 'function' ? svc : null;
    } catch {
      return null;
    }
  };

  const NO_LLM = '这个 DSH 配置里没有挂载模型服务（@deepseek-ai/dsh-llm），AI 分析用不了';

  /* GET /ai/models —— 模型目录，供界面下拉框 */
  route('/ai/models', safe(async (_req, res) => {
    const llm = llmOf();
    if (!llm) {
      json(res, 200, { ok: false, error: NO_LLM });
      return;
    }
    let providers = [];
    try {
      providers = llm.listProviders() || [];
    } catch (err) {
      json(res, 200, { ok: false, error: `读取模型提供方失败：${err && err.message ? err.message : err}` });
      return;
    }
    const models = [];
    const failures = [];
    for (const p of providers) {
      try {
        const list = await llm.listModels(p.id);
        for (const m of list || []) {
          models.push({
            provider: m.provider || p.id,
            id: m.id,
            name: m.name || m.id,
            description: m.description || '',
          });
        }
      } catch (err) {
        // 单个提供方不可用（没配密钥等）不该让整张目录失败
        failures.push({ provider: p.id, error: err && err.message ? err.message : String(err) });
      }
    }

    let current = null;
    try {
      const dm = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null;
      const sel = dm && typeof dm.currentSelection === 'function' ? dm.currentSelection() : null;
      if (sel && sel.provider && sel.model) {
        current = { provider: sel.provider, model: sel.model, reasoningEffort: sel.reasoningEffort || null };
      }
    } catch { /* 读不到默认值就退回第一个模型 */ }
    if (!current && models.length) current = { provider: models[0].provider, model: models[0].id, reasoningEffort: null };

    json(res, 200, {
      ok: true,
      providers: providers.map((p) => ({ id: p.id, name: p.name || p.id })),
      models,
      failures,
      current,
    });
  }));

  /* GET /ai/history —— 历史分析列表（只回摘要，点开再取全文；?symbol= 只看某只标的） */
  route('/ai/history', safe(async (req, res) => {
    const u = url(req);
    const limit = Math.min(50, Math.max(1, Number(u.searchParams.get('limit')) || 20));
    const symbol = String(u.searchParams.get('symbol') || '').trim();
    const s = await init();
    let items = s.listAnalyses(limit);
    if (symbol) items = items.filter((it) => it.symbol === symbol);
    json(res, 200, { ok: true, items });
  }));

  /* GET /ai/history/get?id= —— 取一条历史分析的全文 */
  route('/ai/history/get', safe(async (req, res) => {
    const u = url(req);
    const id = (u.searchParams.get('id') || '').trim();
    if (!id) {
      json(res, 200, { ok: false, error: '缺少 id 参数' });
      return;
    }
    const s = await init();
    const item = s.getAnalysis(id);
    if (!item) {
      json(res, 200, { ok: false, error: '这条分析记录不存在或已被删除' });
      return;
    }
    json(res, 200, { ok: true, item });
  }));

  /* POST /ai/history/remove —— 删一条 */
  route('/ai/history/remove', safe(async (req, res) => {
    const body = await readBody(req);
    const id = String(body.id || '').trim();
    if (!id) {
      json(res, 200, { ok: false, error: '缺少 id' });
      return;
    }
    const s = await init();
    const removed = await s.removeAnalysis(id);
    json(res, 200, { ok: true, removed });
  }));

  /* POST /ai/history/clear —— 清空 */
  route('/ai/history/clear', safe(async (_req, res) => {
    const s = await init();
    const cleared = await s.clearAnalyses();
    json(res, 200, { ok: true, cleared });
  }));

  /* POST /ai/chat —— 针对某次分析/某段正文的追问，用 NDJSON 流式回传 */
  route('/ai/chat', async (req, res) => {
    let streaming = false;
    const send = (obj) => {
      try { if (!res.writableEnded) res.write(`${JSON.stringify(obj)}\n`); } catch { /* 客户端断开 */ }
    };
    try {
      if (req.method !== 'POST') {
        json(res, 200, { ok: false, error: '请使用 POST' });
        return;
      }
      const llm = llmOf();
      if (!llm) {
        json(res, 200, { ok: false, error: NO_LLM });
        return;
      }
      const body = await readBody(req);
      const analysisId = String(body.analysisId || '').trim();
      const question = String(body.question || '').trim();
      const quote = String(body.quote || '').trim();
      if (!analysisId) {
        json(res, 200, { ok: false, error: '缺少 analysisId：追问要挂在那次分析记录上' });
        return;
      }
      if (!question) {
        json(res, 200, { ok: false, error: '问题不能为空' });
        return;
      }
      const s = await init();
      const rec = s.getAnalysis(analysisId);
      if (!rec) {
        json(res, 200, { ok: false, error: '这条分析记录不存在或已被删除' });
        return;
      }

      // 追问时补一份实时行情：用户问「现在多少钱」时模型不用只能说数据里没有
      let live = '';
      try {
        const qmap = await fetchQuotes([rec.symbol]);
        const q = qmap.get(rec.symbol);
        if (q && q.price != null) {
          const pct = (v) => (v == null || !Number.isFinite(Number(v)) ? '--' : `${Number(v) >= 0 ? '+' : ''}${Number(v).toFixed(2)}%`);
          live = [
            `${q.name || rec.name || rec.symbol}(${rec.symbol})`,
            `现价 ${q.price}`,
            `涨跌 ${q.change == null ? '--' : q.change} (${pct(q.changePct)})`,
            q.open != null ? `今开 ${q.open}` : '',
            q.high != null ? `最高 ${q.high}` : '',
            q.low != null ? `最低 ${q.low}` : '',
            q.prevClose != null ? `昨收 ${q.prevClose}` : '',
            `行情时间 ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}`,
          ].filter(Boolean).join('  ');
        }
      } catch (err) {
        log('warn', `[stock-bar] 追问取实时行情失败: ${err && err.message ? err.message : err}`);
      }

      // 历史对话只回传 user/assistant 文本，服务端再做一次裁剪，避免客户端灌垃圾
      const history = (Array.isArray(body.history) ? body.history : [])
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && m.content)
        .slice(-10)
        .map((m) => ({ role: m.role, content: String(m.content).slice(0, 2000) }));

      // DSH 的 llm.stream 会把历史里的 assistant 消息当成「模型产物」还原：
      // 缺 source 时它会在读 source.replayState 处抛 TypeError，
      // 所以每一条 assistant 历史都补一个 provider 标记（没有 replayState 时它会走
      // provider-neutral 降级，不会把上一轮的私有状态硬塞给新请求）。
      const messages = buildChatMessages({ pack: rec.pack || '', quote, question, live, history })
        .map((m) => {
          const out = { role: m.role, content: [{ type: 'text', text: String(m.content) }] };
          if (m.role === 'assistant') {
            out.source = { kind: 'model', provider: rec.provider || '', model: rec.model || '' };
          }
          return out;
        });

      let provider = body.provider ? String(body.provider) : '';
      let model = body.model ? String(body.model) : '';
      if (!provider || !model) {
        try {
          const dm = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null;
          const sel = dm && typeof dm.currentSelection === 'function' ? dm.currentSelection() : null;
          if (sel && sel.provider && sel.model) {
            provider = provider || sel.provider;
            model = model || sel.model;
          }
        } catch { /* 用界面传上来的 */ }
      }
      if (!provider || !model) {
        json(res, 200, { ok: false, error: '没有可用的模型：先在设置里选一个默认模型' });
        return;
      }

      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      if (controller && typeof req.on === 'function') {
        req.on('close', () => { try { controller.abort(); } catch { /* ignore */ } });
      }

      const asOf = Date.now();
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      streaming = true;
      send({ type: 'meta', analysisId, provider, model });

      let text = '';
      let reasoning = '';
      let usage = null;
      let finish = null;
      for await (const chunk of llm.stream({ provider, model, messages, signal: controller ? controller.signal : undefined })) {
        if (!chunk || typeof chunk !== 'object') continue;
        if (chunk.type === 'text-delta') {
          text += chunk.text || '';
          send({ type: 'delta', text: chunk.text || '' });
        } else if (chunk.type === 'reasoning-delta') {
          reasoning += chunk.text || '';
          send({ type: 'reasoning', text: chunk.text || '' });
        } else if (chunk.type === 'usage') {
          usage = chunk.usage || null;
        } else if (chunk.type === 'finish') {
          finish = chunk.reason || null;
        }
      }
      const failure = finish && finish.failure ? finish.failure : null;
      let saved = false;
      if (text.trim() && !failure) {
        try {
          const out = await s.appendChat(analysisId, { question, answer: text, quote, model });
          saved = !!out.ok;
        } catch (err) {
          log('warn', `[stock-bar] 保存追问失败: ${err && err.message ? err.message : err}`);
        }
      }
      send({
        type: 'done',
        analysisId,
        text,
        reasoning,
        usage,
        finish: finish ? finish.kind : 'stop',
        code: failure ? failure.code || 'ERROR' : null,
        error: failure ? failure.message || failure.code || '模型调用失败' : null,
        elapsedMs: Date.now() - asOf,
        saved,
      });
      if (!res.writableEnded) res.end();
    } catch (err) {
      if (streaming && !res.writableEnded) {
        try {
          send({ type: 'error', error: `追问失败：${err && err.message ? err.message : err}` });
          send({ type: 'done', text: '', finish: 'error', error: String((err && err.message) || err) });
        } catch { /* ignore */ }
        try { res.end(); } catch { /* ignore */ }
      } else if (!streaming && !res.writableEnded) {
        json(res, 200, { ok: false, error: `追问失败：${err && err.message ? err.message : err}` });
      }
    }
  });

  /**
   * 条件式裁决：给自动执行器的「买入门禁 / 盘中建议」用。
   * 只回 JSON（一次性），延迟由调用方控制；结论必须带 refPrice + conditions，
   * 调用方拿到后要用最新行情重新校验，避免「分析完价格已经变了」。
   */
  route('/ai/verdict', async (req, res) => {
    const started = Date.now();
    try {
      if (req.method !== 'POST') {
        json(res, 200, { ok: false, error: '请使用 POST' });
        return;
      }
      const body = await readBody(req);
      const llm = llmOf();
      if (!llm) {
        json(res, 200, { ok: false, error: NO_LLM });
        return;
      }
      let symbol = String(body.symbol || '').trim();
      if (!symbol) {
        json(res, 200, { ok: false, error: '缺少标的（symbol）' });
        return;
      }
      const direct = normalizeSymbol(symbol);
      if (direct && direct.symbol) symbol = direct.symbol;
      const s = await init();
      const state = await buildState({});
      let pos = (state.items || []).find((p) => p.symbol === symbol) || null;
      let quote = pos ? pos.quote : null;
      if (!quote) {
        const one = await fetchQuotes([symbol]).catch(() => new Map());
        quote = one.get(symbol) || null;
      }
      if (!quote) {
        json(res, 200, { ok: false, error: `取不到「${symbol}」的行情` });
        return;
      }
      const refPrice = Number(quote.price);
      if (!(refPrice > 0)) {
        json(res, 200, { ok: false, error: '行情里没有有效现价' });
        return;
      }

      const side = String(body.side || '').slice(0, 8);
      const why = String(body.why || '').slice(0, 80);
      const vol5m = Number(body.vol5m) || 0;
      const volRatio = Number(body.volRatio) || 0;

      const [barRes, flowRes, dayRes] = await Promise.all([
        fetchKline(symbol, { period: '5m', count: 12, adjust: 'none' }).catch(() => null),
        fetchFundFlow(symbol, { days: 10 }).catch(() => null),
        fetchKline(symbol, { period: 'day', count: 120 }).catch(() => null),
      ]);
      const bars = (barRes && Array.isArray(barRes.candles)) ? barRes.candles.slice(-6) : [];
      const barText = bars.map((b) => `${String(b.date).slice(-5)} 收${b.close} 量${b.volume}`).join('\n') || '（无）';
      const dayCandles = (dayRes && Array.isArray(dayRes.candles)) ? dayRes.candles : [];
      const daySum = dayCandles.length ? summarizeCandles(dayCandles) : null;
      const dayText = daySum
        ? `MA5 ${daySum.ma['5']} / MA10 ${daySum.ma['10']} / MA20 ${daySum.ma['20']} / MA60 ${daySum.ma['60']}；`
          + `20日高 ${daySum.hi20} 低 ${daySum.lo20}（现价距低点 ${((refPrice / daySum.lo20 - 1) * 100).toFixed(1)}%）；`
          + `20日区间位置 ${(daySum.posIn20 * 100).toFixed(0)}%`
        : '（无）';
      const fs = summarizeFundFlow(flowRes);
      const flowText = fs
        ? `今日主力 ${fs.last ? fs.last.main : '--'}，5日 ${fs.sum5}，10日 ${fs.sum10}，连续 ${fs.streak} 日${fs.streakUp ? '流入' : '流出'}`
        : '（无）';

      let planText = '（无）';
      try {
        const latest = (s.listAnalyses(8) || []).find((it) => it.kind === 'auto' && it.id);
        const rec = latest ? s.getAnalysis(latest.id) : null;
        if (rec && rec.plan) planText = JSON.stringify(rec.plan);
      } catch { /* ignore */ }

      const holdText = pos && pos.shares > 0
        ? `持仓 ${pos.shares} 股，成本 ${pos.cost}，现价 ${refPrice}，浮盈亏 ${((refPrice - pos.cost) * pos.shares).toFixed(0)} 元`
        : '当前无持仓';

      const system = [
        '你是 A 股/ETF 交易风控顾问，只根据用户提供的数据判断，禁止编造新闻或基本面。',
        '只输出一个 JSON 对象（不要 Markdown、不要多余文字），字段：',
        'vote: allow | veto | watch（是否允许本次动作）',
        'urgency: watch | reduce | exit（是否需要减仓/离场）',
        'confidence: 0-100 的整数',
        'conditions: 字符串数组，每条必须是可被程序判断的表达式，支持：',
        '  price>0.655 / price<0.640 / vol5m>=300000 / volRatio>=1.5 / gapdown<=2',
        'reason: 不超过 40 个汉字的理由',
        '原则：数据不足时 vote=watch；不要给出买卖价格预测；止损类动作优先；',
        '离场判断必须结合【日线位置】：现价还在 20 日低点上方、且未跌破 MA20/MA60 时，不要只凭单日资金流出就给 exit；',
        '确有破位（跌破 20 日低点或关键均线）才给 exit，否则给 watch/reduce。',
        '如果本次请求是买入而你看不出优势，vote=veto。',
      ].join('\n');

      const user = [
        `【标的】${pos ? pos.name : quote.name} ${symbol}`,
        `【现价】${refPrice}（涨跌 ${quote.changePct}%，今开 ${quote.open}，高 ${quote.high}，低 ${quote.low}，昨收 ${quote.prevClose}）`,
        `【5分钟】本次请求量 ${vol5m} 手，量比 ${volRatio}`,
        `【日线位置】${dayText}`,
        `【最近5分钟K】\n${barText}`,
        `【资金流】${flowText}`,
        `【持仓】${holdText}`,
        `【最近一次自动分析的结构化计划】${planText}`,
        `【本次请求的动作】${side || '观察'}；理由：${why || '（未提供）'}`,
        '请给出 JSON。',
      ].join('\n');

      let text = '';
      const messages = [
        { role: 'system', content: [{ type: 'text', text: system }] },
        { role: 'user', content: [{ type: 'text', text: user }] },
      ];
      const selection = (ctx.get && ctx.get('agentDefaultModel') && ctx.get('agentDefaultModel').currentSelection)
        ? ctx.get('agentDefaultModel').currentSelection() : null;
      const provider = body.provider || (selection && selection.provider) || s.settings.aiProvider || '';
      const model = body.model || (selection && selection.model) || s.settings.aiModel || '';
      for await (const chunk of llm.stream({ provider, model, messages })) {
        if (chunk && chunk.type === 'text-delta' && chunk.text) text += chunk.text;
      }
      const i0 = text.indexOf('{');
      const i1 = text.lastIndexOf('}');
      let verdict = null;
      if (i0 >= 0 && i1 > i0) {
        try { verdict = JSON.parse(text.slice(i0, i1 + 1)); } catch { /* 解析失败按 null 处理 */ }
      }
      if (!verdict || typeof verdict !== 'object') {
        json(res, 200, { ok: false, error: `模型没有返回合法 JSON：${text.slice(0, 120)}`, latencyMs: Date.now() - started });
        return;
      }
      const v = {
        vote: ['allow', 'veto', 'watch'].includes(verdict.vote) ? verdict.vote : 'watch',
        urgency: ['watch', 'reduce', 'exit'].includes(verdict.urgency) ? verdict.urgency : 'watch',
        confidence: Math.max(0, Math.min(100, Math.round(Number(verdict.confidence) || 0))),
        conditions: Array.isArray(verdict.conditions)
          ? verdict.conditions.filter((c) => typeof c === 'string').slice(0, 6) : [],
        reason: String(verdict.reason || '').slice(0, 60),
      };
      json(res, 200, {
        ok: true,
        verdict: v,
        refPrice,
        snapshotAt: Date.now(),
        at: Date.now(),
        latencyMs: Date.now() - started,
        provider,
        model,
        snapshot: { price: refPrice, vol5m, volRatio },
      });
    } catch (err) {
      json(res, 200, { ok: false, error: `裁决失败：${(err && err.message) || err}`, latencyMs: Date.now() - started });
    }
  });

  /**
   * 盘前计划：AI 结合隔夜外盘 + 昨日量价 + 持仓，产出当日可执行的计划 JSON。
   * 计划只描述「什么条件做什么」，实际下单仍由执行器按实时价二次校验。
   */
  route('/ai/plan', async (req, res) => {
    const started = Date.now();
    try {
      if (req.method !== 'POST') {
        json(res, 200, { ok: false, error: '请使用 POST' });
        return;
      }
      const body = await readBody(req);
      const llm = llmOf();
      if (!llm) {
        json(res, 200, { ok: false, error: NO_LLM });
        return;
      }
      let symbol = String(body.symbol || '').trim();
      if (!symbol) {
        json(res, 200, { ok: false, error: '缺少标的（symbol）' });
        return;
      }
      const direct = normalizeSymbol(symbol);
      if (direct && direct.symbol) symbol = direct.symbol;
      const s = await init();
      const state = await buildState({});
      let pos = (state.items || []).find((p) => p.symbol === symbol) || null;
      let quote = pos ? pos.quote : null;
      if (!quote) {
        const one = await fetchQuotes([symbol]).catch(() => new Map());
        quote = one.get(symbol) || null;
      }
      if (!quote) {
        json(res, 200, { ok: false, error: `取不到「${symbol}」的行情` });
        return;
      }
      const refPrice = Number(quote.price) || 0;

      const [dayRes, weekRes, flowRes] = await Promise.all([
        fetchKline(symbol, { period: 'day', count: 120 }).catch(() => null),
        fetchKline(symbol, { period: 'week', count: 30 }).catch(() => null),
        fetchFundFlow(symbol, { days: 10 }).catch(() => null),
      ]);
      const day = (dayRes && dayRes.candles) || [];
      const week = (weekRes && weekRes.candles) || [];
      const sumDay = day.length ? summarizeCandles(day) : null;
      const sumWeek = week.length ? summarizeCandles(week) : null;
      const dayLines = day.slice(-20).map((b) => `${String(b.date).slice(5)} 开${b.open} 高${b.high} 低${b.low} 收${b.close} 量${b.volume}`).join('\n') || '（无）';
      const fs = summarizeFundFlow(flowRes);
      const holdText = pos && pos.shares > 0
        ? `持仓 ${pos.shares} 股，成本 ${pos.cost}，现价 ${refPrice}，浮盈亏 ${((refPrice - pos.cost) * pos.shares).toFixed(0)} 元`
        : '当前无持仓';

      // 隔夜外盘：新浪美股/期货快照（失败不影响主流程）
      let overnight = '（取不到隔夜数据）';
      try {
        const resp = await fetch(
          'https://hq.sinajs.cn/list=gb_$ndx,gb_$dji,gb_$inx,hf_CHA50CFD,gb_nvda,gb_avgo',
          { headers: { Referer: 'https://finance.sina.com.cn' }, signal: AbortSignal.timeout(6000) },
        );
        // 新浪返回 GBK，按 UTF-8 解会把中文名解成乱码
        const txt = new TextDecoder('gbk').decode(await resp.arrayBuffer());
        const rows = [];
        for (const line of txt.split('\n')) {
          const m = line.match(/hq_str_([^=]+)="([^"]*)"/);
          if (!m || !m[2]) continue;
          const f = m[2].split(',');
          if (f.length < 3) continue;
          const key = m[1];
          let name;
          let price;
          let chg;
          if (key.startsWith('hf_')) {
            // 外盘期货格式：价格, 空, 昨收, 开, 高, 低, 时间...
            name = key === 'hf_CHA50CFD' ? '富时中国A50期货' : key;
            price = Number(f[0]);
            const prev = Number(f[2]);
            chg = prev > 0 ? ((price / prev) - 1) * 100 : null;
          } else {
            name = f[0];
            price = Number(f[1]);
            chg = Number(f[2]);
          }
          if (!Number.isFinite(price)) continue;
          rows.push(`${name} ${price}（${Number.isFinite(chg) ? (chg > 0 ? '+' : '') + chg.toFixed(2) : '?'}%）`);
        }
        if (rows.length) overnight = rows.join('；');
      } catch { /* 忽略 */ }

      const system = [
        '你是 A 股/ETF 的盘前交易计划助手，只能依据下面给出的数据，禁止编造新闻或基本面。',
        '只输出一个 JSON 对象（不要 Markdown、不要多余文字）：',
        '{',
        '  "date": "YYYY-MM-DD",',
        '  "stance": "偏多|偏空|中性",',
        '  "confidence": 0-100,',
        '  "keyLevels": { "support": [数字...], "resistance": [数字...] },',
        '  "actions": [',
        '    { "when": "price<=0.660", "do": "buy|sell|watch", "qty": 股数, "why": "不超过30字" }',
        '  ],',
        '  "invalidations": ["计划失效条件", ...],',
        '  "risk": "一句话风险提示"',
        '}',
        '规则：',
        '- when 必须是程序可判断的表达式，只允许 price/volRatio/vol5m/gapdown 的比较；',
        '- 动作只能是低吸、反弹减仓、止损三类，禁止追高；qty 必须是 100 的整数倍且在 100–2500 之间；',
        '- 给 2–4 条动作，按优先级排序；不确定就给 watch；',
        '- 数据不足时要明说，不要编造。',
      ].join('\n');

      const user = [
        `【标的】${pos ? pos.name : quote.name} ${symbol}`,
        `【现价】${refPrice}（涨跌 ${quote.changePct}%，今开 ${quote.open}，高 ${quote.high}，低 ${quote.low}，昨收 ${quote.prevClose}）`,
        `【隔夜外盘】${overnight}`,
        sumDay ? `【日线】MA5 ${sumDay.ma['5']} / MA10 ${sumDay.ma['10']} / MA20 ${sumDay.ma['20']} / MA60 ${sumDay.ma['60']}，20日高 ${sumDay.hi20} 低 ${sumDay.lo20}，ATR ${sumDay.atr14}（${sumDay.atr14Pct}%）` : '【日线】（无）',
        sumWeek ? `【周线】MA20 ${sumWeek.ma['20']}，20周高 ${sumWeek.hi20} 低 ${sumWeek.lo20}` : '【周线】（无）',
        `【最近20根日K】\n${dayLines}`,
        fs ? `【资金流】今日 ${fs.last ? fs.last.main : '--'}，5日 ${fs.sum5}，10日 ${fs.sum10}，连续 ${fs.streak} 日${fs.streakUp ? '流入' : '流出'}` : '【资金流】（无）',
        `【持仓】${holdText}`,
        `【日期】${shanghaiDay()}`,
        '请给出 JSON。',
      ].join('\n');

      let text = '';
      const messages = [
        { role: 'system', content: [{ type: 'text', text: system }] },
        { role: 'user', content: [{ type: 'text', text: user }] },
      ];
      const selection = (ctx.get && ctx.get('agentDefaultModel') && ctx.get('agentDefaultModel').currentSelection)
        ? ctx.get('agentDefaultModel').currentSelection() : null;
      const provider = body.provider || (selection && selection.provider) || s.settings.aiProvider || '';
      const model = body.model || (selection && selection.model) || s.settings.aiModel || '';
      for await (const chunk of llm.stream({ provider, model, messages })) {
        if (chunk && chunk.type === 'text-delta' && chunk.text) text += chunk.text;
      }
      const i0 = text.indexOf('{');
      const i1 = text.lastIndexOf('}');
      let raw = null;
      if (i0 >= 0 && i1 > i0) {
        try { raw = JSON.parse(text.slice(i0, i1 + 1)); } catch { /* ignore */ }
      }
      if (!raw || typeof raw !== 'object') {
        json(res, 200, { ok: false, error: `模型没有返回合法 JSON：${text.slice(0, 120)}`, latencyMs: Date.now() - started });
        return;
      }
      const condRe = /^(price|volRatio|vol5m|gapdown)\s*(<=|>=|<|>)\s*-?\d+(\.\d+)?$/;
      const levels = (arr) => (Array.isArray(arr) ? arr.map(Number).filter((n) => n > 0).slice(0, 4) : []);
      const plan = {
        date: String(raw.date || shanghaiDay()).slice(0, 12),
        symbol,
        name: pos ? pos.name : quote.name,
        refPrice,
        stance: ['偏多', '偏空', '中性'].includes(raw.stance) ? raw.stance : '中性',
        confidence: Math.max(0, Math.min(100, Math.round(Number(raw.confidence) || 0))),
        keyLevels: {
          support: levels(raw.keyLevels && raw.keyLevels.support),
          resistance: levels(raw.keyLevels && raw.keyLevels.resistance),
        },
        actions: (Array.isArray(raw.actions) ? raw.actions : [])
          .filter((a) => a && typeof a.when === 'string' && condRe.test(a.when.trim()))
          .slice(0, 4)
          .map((a) => ({
            when: a.when.trim(),
            do: ['buy', 'sell', 'watch'].includes(a.do) ? a.do : 'watch',
            qty: Math.max(0, Math.min(2500, Math.round((Number(a.qty) || 0) / 100) * 100)),
            why: String(a.why || '').slice(0, 40),
          })),
        invalidations: (Array.isArray(raw.invalidations) ? raw.invalidations : []).filter((x) => typeof x === 'string').slice(0, 5).map((x) => x.slice(0, 60)),
        risk: String(raw.risk || '').slice(0, 60),
      };
      json(res, 200, {
        ok: true,
        plan,
        refPrice,
        at: Date.now(),
        latencyMs: Date.now() - started,
        provider,
        model,
        overnight,
      });
    } catch (err) {
      json(res, 200, { ok: false, error: `盘前计划失败：${(err && err.message) || err}`, latencyMs: Date.now() - started });
    }
  });

  /**
   * 板块对照摘要。个股用自身归属；ETF/基金本身没有板块（东财 rc:102），
   * 退而取第一大重仓股的所属板块当代理，并在 proxy 里注明口径。
   */
  async function buildSectorSummary({ symbol, pos, isFund, holdingsRaw }) {
    const target = isFund && holdingsRaw && Array.isArray(holdingsRaw.holdings) && holdingsRaw.holdings[0]
      ? holdingsRaw.holdings[0].symbol
      : symbol;
    const raw = await fetchStockBoards(target).catch(() => null);
    if (!raw || !raw.boards || !raw.boards.length) return null;
    const summary = summarizeSector(raw);
    if (!summary) return null;
    if (target !== symbol) {
      const holder = holdingsRaw.holdings[0];
      summary.proxy = `ETF/基金本身无板块归属，以下取第一大重仓股 ${(holder && holder.name) || (holder && holder.code) || ''} 的所属板块对照`;
    }
    return summary;
  }

  /**
   * 自动跟踪：不开 HTTP、不落流，直接把一次分析跑完并落库。
   * 收盘（deep=true）跑完整复盘并更新预警；盘中只跑简报，不动已有预警。
   */
  async function runAutoAnalysis(opts = {}) {
    const symbol = String(opts.symbol || '').trim();
    if (!symbol) throw new Error('缺少标的');
    const llm = llmOf();
    if (!llm) throw new Error(NO_LLM);
    const s = await init();
    const state = await buildState({});
    let pos = (state.items || []).find((p) => p.symbol === symbol) || null;
    if (!pos) {
      const one = await fetchQuotes([symbol]).catch(() => new Map());
      const q = one.get(symbol) || null;
      if (!q) throw new Error(`取不到「${symbol}」的行情`);
      pos = { symbol, code: q.code, market: q.market, name: q.name, quote: q, shares: 0, cost: 0, index: false };
    }

    const deep = !!opts.deep;
    const wantKline = true;
    const wantTrend = !deep;
    const wantBook = false;
    const wantTrades = true;
    const wantIndexes = true;
    const wantFlow = true;
    const wantHoldings = true;
    const wantShare = deep;
    const periods = deep ? ['day', 'week'] : ['day'];
    const adjust = s.settings.adjust || 'pre';
    const count = 120;
    const trendDays = 1;
    const DAY_N = { day3: 3, day5: 5 };
    const specs = periods.map((p) => ({
      period: p,
      n: DAY_N[p] || 1,
      source: DAY_N[p] ? 'day' : p,
      count: DAY_N[p] ? Math.min(500, count * DAY_N[p]) : count,
    }));

    const [klineResults, trend, flow, holdingsRaw] = await Promise.all([
      Promise.all(specs.map((sp) => fetchKline(symbol, { period: sp.source, adjust, count: sp.count }).catch(() => null))),
      wantTrend ? fetchTrends(symbol, { days: trendDays }).catch(() => null) : null,
      wantFlow ? fetchFundFlow(symbol, { days: 30 }).catch(() => null) : null,
      wantHoldings ? fetchEtfHoldings(pos.code, { top: 10 }).catch(() => null) : null,
    ]);

    let holdingsSummary = null;
    if (holdingsRaw && Array.isArray(holdingsRaw.holdings) && holdingsRaw.holdings.length) {
      const list = holdingsRaw.holdings;
      const [quoteMap, ...flowResults] = await Promise.all([
        fetchQuotes(list.map((h) => h.symbol)).catch(() => new Map()),
        ...list.map((h) => fetchFundFlow(h.symbol, { days: 10 }).catch(() => null)),
      ]);
      const rows = list.map((h, i) => {
        const q = quoteMap.get(h.symbol) || null;
        const fs = summarizeFundFlow(flowResults[i]);
        return {
          code: h.code,
          name: h.name,
          weight: h.weight,
          chgPct: q ? q.changePct : null,
          mainToday: fs && fs.last ? fs.last.main : null,
          main5: fs ? fs.sum5 : null,
        };
      });
      holdingsSummary = summarizeHoldings({ asOf: holdingsRaw.asOf, rows });
    }

    const isFund = /^(15|16|18|5\d)\d{4}$/.test(String(pos.code || ''));
    let shareSummary = null;
    if (wantShare && isFund) {
      const shareChanges = await fetchFundShares(pos.code, { limit: 8 }).catch(() => null);
      shareSummary = summarizeShares({
        changes: shareChanges ? shareChanges.rows : [],
        snapshots: s.getShareSnapshots(pos.code),
        price: pos.quote ? pos.quote.price : null,
      });
    }

    const klines = [];
    for (let i = 0; i < specs.length; i++) {
      const sp = specs[i];
      const k = klineResults[i];
      const rawCandles = k && Array.isArray(k.candles) ? k.candles : [];
      if (!rawCandles.length) continue;
      const candles = sp.n > 1 ? aggregateCandles(rawCandles, sp.n) : rawCandles;
      const summary = summarizeCandles(candles);
      if (!summary) continue;
      const label = PERIOD_LABEL[sp.period] || '日K';
      klines.push({ period: sp.period, label, summary, text: condenseCandles(candles, 60, label, pos.code) });
    }

    const pack = buildDataPack({
      symbol,
      name: pos.name,
      code: pos.code,
      quote: pos.quote,
      klines,
      trendSummary: trend ? summarizeTrends(trend, pos.code) : null,
      flowSummary: flow ? summarizeFundFlow(flow) : null,
      holdingsSummary,
      shareSummary,
      sectorSummary: await buildSectorSummary({ symbol, pos, isFund, holdingsRaw }),
      fundSummary: deep && !isFund ? summarizeFundamentals(await fetchFundamentals(symbol).catch(() => null)) : null,
      tradeSummary: wantTrades ? summarizeTrades(s.trades, symbol, pos.code) : null,
      market: state.market,
      position: pos.cost > 0 || pos.shares > 0 ? pos : null,
      alerts: (state.alerts || []).filter((a) => a.symbol === symbol),
      indexes: wantIndexes ? (state.items || []).filter((p) => p.index) : [],
      asOf: new Date(),
    });

    const style = deep ? 'detail' : 'short';
    const trigger = String(opts.trigger || '').slice(0, 20) || 'auto';
    const extra = deep
      ? '这是收盘自动跟踪复盘。请对照上一次自动分析，重点说明结论有没有变化、关键价位有没有移动。'
      : `这是 ${trigger} 的盘中自动跟踪简报，只给两三句话：现在是否触及关键位、资金/走势有没有新变化、需不需要操作。`;
    const messages = buildMessages(pack, { style, extra })
      .map((m) => ({ role: m.role, content: [{ type: 'text', text: m.content }] }));

    let provider = s.settings.aiProvider || '';
    let model = s.settings.aiModel || '';
    if (!provider || !model) {
      try {
        const dm = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null;
        const sel = dm && typeof dm.currentSelection === 'function' ? dm.currentSelection() : null;
        if (sel && sel.provider && sel.model) { provider = provider || sel.provider; model = model || sel.model; }
      } catch { /* 忽略 */ }
    }
    if (!provider || !model) throw new Error('没指定模型，也没读到 DSH 的默认模型');

    const asOf = Date.now();
    const controller = new AbortController();
    let text = '';
    let reasoning = '';
    let usage = null;
    let finish = null;
    for await (const chunk of llm.stream({ provider, model, messages, signal: controller.signal })) {
      if (!chunk || typeof chunk !== 'object') continue;
      if (chunk.type === 'text-delta') text += chunk.text || '';
      else if (chunk.type === 'reasoning-delta') reasoning += chunk.text || '';
      else if (chunk.type === 'usage') usage = chunk.usage || null;
      else if (chunk.type === 'finish') finish = chunk.reason || null;
    }
    const failure = finish && finish.failure ? finish.failure : null;
    const plan = failure ? null : parsePlan(text);

    let createdAlerts = [];
    if (deep && plan && plan.levels.length && !failure && s.settings.aiAutoAlert !== false) {
      try {
        createdAlerts = await applyPlanAlerts(s, { symbol, name: pos.name, code: pos.code, quote: pos.quote, plan, provider, model });
      } catch (err) {
        log('warn', `[stock-bar] 自动跟踪设预警失败: ${err && err.message ? err.message : err}`);
      }
    }

    let recordId = null;
    if (text.trim()) {
      const rec = await s.addAnalysis({
        symbol,
        name: pos.name,
        provider,
        model,
        style,
        kind: 'auto',
        trigger,
        periods: klines.map((k) => ({ period: k.period, label: k.label })),
        trendDays,
        include: {
          kline: wantKline, trend: wantTrend, book: wantBook,
          trades: wantTrades, indexes: wantIndexes,
          flow: wantFlow, holdings: wantHoldings, share: wantShare,
        },
        chars: pack.meta.chars,
        has: pack.meta.has,
        text,
        usage,
        elapsedMs: Date.now() - asOf,
        finish: finish ? finish.kind : 'stop',
        error: failure ? failure.message || failure.code || '模型调用失败' : null,
        promptVersion: PROMPT_VERSION,
        plan,
        pack: pack.text,
        alerts: createdAlerts.map((a) => a.id),
      });
      recordId = rec.id;
    }

    return { symbol, recordId, text, plan, alertIds: createdAlerts.map((a) => a.id) };
  }

  /* 自动跟踪调度：每 20 秒看一次时间，命中 settings.autoTrackTimes 就跑持仓。
   * 另外 settings.autoPlanEnabled 打开后，开盘前（autoPlanTime）跑一次「盘前计划」：
   * 深度分析 → 结构化计划里的价位自动落成价格预警，结果以 kind='auto' 落历史，
   * 客户端轮询 /ai/history 就能弹出通知。这样不用再挂外部脚本。 */
  let autoTickBusy = false;
  const autoSlots = new Set();
  const planSlots = new Set();
  async function autoTick() {
    if (autoTickBusy) return;
    autoTickBusy = true;
    try {
      const s = await init();
      const st = marketStatus();
      if (st.label === '周末休市') return;
      const nowMin = (() => {
        const [h, m] = st.shanghai.split(':').map(Number);
        return h * 60 + m;
      })();
      // 到点判定：允许 3 分钟窗口（约等于调度间隔），同一天同一个点只跑一次
      const dueOf = (t) => {
        const [h, m] = String(t || '').split(':').map(Number);
        if (!Number.isFinite(h) || !Number.isFinite(m)) return false;
        const diff = nowMin - (h * 60 + m);
        return diff >= 0 && diff <= 3;
      };
      const day = shanghaiDay();   // 定时任务按北京日去重，跨零点不能错位

      // 盘前计划：开盘前把持仓跑一遍深度分析，关键价位直接变成预警
      const planAt = String(s.settings.autoPlanTime || '');
      if (s.settings.autoPlanEnabled !== false && planAt && dueOf(planAt)) {
        const planKey = `${day} plan ${planAt}`;
        if (!planSlots.has(planKey)) {
          planSlots.add(planKey);
          while (planSlots.size > 40) planSlots.delete(planSlots.values().next().value);
          const state = await buildState({});
          const held = (state.items || []).filter((p) => !p.index && Number(p.shares) > 0);
          for (const p of held) {
            try {
              await runAutoAnalysis({ symbol: p.symbol, deep: true, trigger: 'preplan' });
              log('info', `[stock-bar] 盘前计划 ${planAt} ${p.symbol} 完成`);
            } catch (err) {
              log('warn', `[stock-bar] 盘前计划 ${planAt} ${p.symbol} 失败: ${err && err.message ? err.message : err}`);
            }
            await new Promise((r) => setTimeout(r, 1200));
          }
        }
      }

      // 策略规则引擎：每个 tick 都评估（本地规则不调模型；
      // mode=ai 的规则在触发那一刻才让 AI 参与，保证不错过触发价）
      try {
        const fired = await runStrategyTick();
        if (fired > 0) log('info', `[stock-bar] 策略自动交易：本轮触发成交 ${fired} 笔`);
      } catch (err) {
        log('warn', `[stock-bar] 策略规则评估失败: ${err && err.message ? err.message : err}`);
      }

      // 量化四层通道：与规则引擎并列。规则是「单条件→固定比例」，
      // 量化是「全体排序→只买前 K→风控说多少就多少」；两者共用模拟盘账本但独立开关。
      try {
        const qFired = await runQuantTick();
        if (qFired > 0) log('info', `[stock-bar] 量化自动交易：本轮成交 ${qFired} 笔`);
      } catch (err) {
        log('warn', `[stock-bar] 量化执行失败: ${err && err.message ? err.message : err}`);
      }

      /* AI 自动交易：只有当下单引擎是 AI 时才真跑成交轮。
         其它引擎时 AI 不再每小时烧一遍模型钱去出「反正不会成交」的决策，
         只在收盘后跑一轮「给量化的意见」（见下面 AI_OVERLAY）。 */
      if (s.settings.simAuto === true && engineMayOrder('ai')) {
        const simTimes = parseAutoTimes(s.settings.simAutoTimes || s.settings.simAutoTime || '15:05');
        for (const simAt of simTimes) {
          if (!dueOf(simAt)) continue;
          const simKey = `${day} sim ${simAt}`;
          if (simAutoSlots.has(simKey)) continue;
          simAutoSlots.add(simKey);
          while (simAutoSlots.size > 40) simAutoSlots.delete(simAutoSlots.values().next().value);
          try {
            // 非交易时段（收盘后 / 午休）这一轮只出计划、不下单：
            // 按冻结的收盘价成交没有意义，还会多花一次模型调用
            const planOnly = !st.open;
            const r = await runSimAutoRound({ trigger: 'auto', planOnly });
            log('info', planOnly
              ? `[stock-bar] AI ${simAt} 收盘计划轮：${r.total} 条计划（未下单）`
              : `[stock-bar] AI 自动交易 ${simAt} 完成：${r.executed} 笔成交 / ${r.total} 条决策`);
          } catch (err) {
            log('warn', `[stock-bar] AI 自动交易 ${simAt} 失败: ${err && err.message ? err.message : err}`);
          }
        }
        // 盘中轮询（可选）：simAutoEvery>0 且在交易时段内，每 N 分钟跑一轮 AI 决策
        const every = Math.max(0, Math.min(120, Math.round(Number(s.settings.simAutoEvery) || 0)));
        if (every > 0 && (st.session === 'morning' || st.session === 'afternoon')) {
          const eKey = `${day} simE ${Math.floor(nowMin / every)}`;
          if (!simAutoSlots.has(eKey)) {
            simAutoSlots.add(eKey);
            while (simAutoSlots.size > 60) simAutoSlots.delete(simAutoSlots.values().next().value);
            try {
              const r = await runSimAutoRound({ trigger: 'auto' });
              log('info', `[stock-bar] AI 盘中轮询决策（每 ${every} 分钟）：${r.executed} 笔成交 / ${r.total} 条`);
            } catch (err) {
              log('warn', `[stock-bar] AI 盘中轮询决策失败: ${err && err.message ? err.message : err}`);
            }
          }
        }
      }

      if (s.settings.autoTrackEnabled === false) return;
      const times = parseAutoTimes(s.settings.autoTrackTimes);
      if (!times.length) return;
      const due = times.find((t) => dueOf(t));
      if (!due) return;
      const slotKey = `${day} ${due}`;
      if (autoSlots.has(slotKey)) return;
      autoSlots.add(slotKey);
      while (autoSlots.size > 80) autoSlots.delete(autoSlots.values().next().value);

      const state = await buildState({});
      const held = (state.items || []).filter((p) => !p.index && Number(p.shares) > 0);
      if (!held.length) return;
      const deep = due === '15:05' || due === '15:00';
      for (const p of held) {
        try {
          await runAutoAnalysis({ symbol: p.symbol, deep, trigger: due });
          log('info', `[stock-bar] 自动跟踪 ${due} ${p.symbol} 完成`);
        } catch (err) {
          log('warn', `[stock-bar] 自动跟踪 ${due} ${p.symbol} 失败: ${err && err.message ? err.message : err}`);
        }
        await new Promise((r) => setTimeout(r, 1200));
      }
    } catch (err) {
      log('warn', `[stock-bar] 自动跟踪调度失败: ${err && err.message ? err.message : err}`);
    } finally {
      autoTickBusy = false;
    }
  }

  ctx.effect(() => {
    const timer = setInterval(() => { autoTick(); }, 20000);
    return () => clearInterval(timer);
  }, 'stock-bar-auto-track');

  /* POST /ai/analyze —— 取数 → 组装数据包 → 调模型，用 NDJSON 边生成边回传 */
  route('/ai/analyze', async (req, res) => {
    // 故意不套 safe()：safe 在 headersSent 之后会 destroy socket，
    // 那样前端只能看到"连接中断"，拿不到真正的错误原因。这里自己兜底。
    let streaming = false;
    const send = (obj) => {
      try { if (!res.writableEnded) res.write(`${JSON.stringify(obj)}\n`); } catch { /* 客户端断开 */ }
    };

    try {
      if (req.method !== 'POST') {
        json(res, 200, { ok: false, error: '请使用 POST' });
        return;
      }
      const body = await readBody(req);
      const raw = String(body.symbol || '').trim();
      if (!raw) {
        json(res, 200, { ok: false, error: '缺少标的：请求里要带上股票代码（symbol），例如 sh600519' });
        return;
      }
      // 直接传 6 位代码/拼音也认：先归一化，归一化不了再走一次搜索
      let symbol = raw;
      const direct = normalizeSymbol(raw);
      if (direct && direct.symbol) symbol = direct.symbol;
      else {
        const hit = await resolveSymbol(raw).catch(() => null);
        if (hit && hit.symbol) symbol = hit.symbol;
      }
      const llm = llmOf();
      if (!llm) {
        json(res, 200, { ok: false, error: NO_LLM });
        return;
      }

      const s = await init();
      const state = await buildState({});
      let pos = (state.items || []).find((p) => p.symbol === symbol) || null;
      if (!pos) {
        // 不在自选里也能分析：单独取一次行情
        const one = await fetchQuotes([symbol]).catch(() => new Map());
        const q = one.get(symbol) || null;
        if (!q) {
          json(res, 200, { ok: false, error: `取不到「${symbol}」的行情，检查一下代码` });
          return;
        }
        pos = { symbol, code: q.code, market: q.market, name: q.name, quote: q, shares: 0, cost: 0, index: false };
      }

      const include = body.include && typeof body.include === 'object' ? body.include : {};
      const wantKline = include.kline !== false;
      const wantTrend = include.trend !== false;
      const wantBook = include.book !== false;
      const wantTrades = include.trades !== false;
      const wantIndexes = include.indexes !== false;
      const wantFlow = include.flow !== false;
      const wantHoldings = include.holdings !== false;
      const wantShare = include.share !== false;
      const wantSector = include.sector !== false;
      const wantFund = include.fund !== false;

      // 多周期 K 线：日 / 3日 / 5日 / 周 / 月。3日/5日 拿日K在本地聚合，不额外打行情源。
      const KLINE_PERIODS = ['day', 'day3', 'day5', 'week', 'month'];
      const DAY_N = { day3: 3, day5: 5 };
      let periods;
      if (Array.isArray(body.periods) && body.periods.length) {
        periods = body.periods.filter((p) => KLINE_PERIODS.includes(p));
        if (!periods.length) periods = ['day'];
      } else {
        const legacy = String(body.period || s.settings.period || 'day');
        periods = [PERIOD_LABEL[legacy] ? legacy : 'day'];
      }
      periods = [...new Set(periods)];

      const adjust = body.adjust || s.settings.adjust || 'pre';
      const count = Math.min(240, Math.max(30, Number(body.count) || 120));
      const trendDays = Math.min(5, Math.max(1,
        Math.round(Number(body.trendDays) || Number(s.settings.aiTrendDays) || 1)));

      // 3日/5日K 需要成倍的日K，聚合后仍能凑够 60 根窗口
      const specs = periods.map((p) => ({
        period: p,
        n: DAY_N[p] || 1,
        source: DAY_N[p] ? 'day' : p,
        count: DAY_N[p] ? Math.min(500, count * DAY_N[p]) : count,
      }));

      const [klineResults, trend, book, flow, holdingsRaw] = await Promise.all([
        wantKline
          ? Promise.all(specs.map((sp) => fetchKline(symbol, {
            period: sp.source, adjust, count: sp.count,
          }).catch(() => null)))
          : Promise.resolve(specs.map(() => null)),
        wantTrend ? fetchTrends(symbol, { days: trendDays }).catch(() => null) : null,
        wantBook ? fetchOrderBook(symbol).catch(() => null) : null,
        wantFlow ? fetchFundFlow(symbol, { days: 30 }).catch(() => null) : null,
        // 只有基金/ETF 有这个接口；个股会 404，catch 掉即可
        wantHoldings ? fetchEtfHoldings(pos.code, { top: 10 }).catch(() => null) : null,
      ]);

      // 成分股补齐：批量行情 + 每只近 10 日资金流（并行，单个失败不影响整体）
      let holdingsSummary = null;
      if (holdingsRaw && Array.isArray(holdingsRaw.holdings) && holdingsRaw.holdings.length) {
        const list = holdingsRaw.holdings;
        const [quoteMap, ...flowResults] = await Promise.all([
          fetchQuotes(list.map((h) => h.symbol)).catch(() => new Map()),
          ...list.map((h) => fetchFundFlow(h.symbol, { days: 10 }).catch(() => null)),
        ]);
        const rows = list.map((h, i) => {
          const q = quoteMap.get(h.symbol) || null;
          const fs = summarizeFundFlow(flowResults[i]);
          return {
            code: h.code,
            name: h.name,
            weight: h.weight,
            chgPct: q ? q.changePct : null,
            mainToday: fs && fs.last ? fs.last.main : null,
            main5: fs ? fs.sum5 : null,
          };
        });
        holdingsSummary = summarizeHoldings({ asOf: holdingsRaw.asOf, rows });
      }

      // 一级市场份额申赎：只对 ETF/LOF 试（普通股票这个接口会 404）
      const isFund = /^(15|16|18|5\d)\d{4}$/.test(String(pos.code || ''));
      let shareSummary = null;
      if (wantShare && isFund) {
        const [shareChanges, shareSnap] = await Promise.all([
          fetchFundShares(pos.code, { limit: 8 }).catch(() => null),
          fetchFundShareSnapshot(pos.code).catch(() => null),
        ]);
        if (shareSnap && Number(shareSnap.shares) > 0) {
          try {
            await s.recordShareSnapshot(pos.code, shareSnap.shares);
          } catch (err) {
            log('warn', `[stock-bar] 记录份额快照失败: ${err && err.message ? err.message : err}`);
          }
        }
        shareSummary = summarizeShares({
          changes: shareChanges ? shareChanges.rows : [],
          snapshots: s.getShareSnapshots(pos.code),
          price: pos.quote ? pos.quote.price : null,
        });
      }

      const klines = [];
      for (let i = 0; i < specs.length; i++) {
        const sp = specs[i];
        const k = klineResults[i];
        const rawCandles = k && Array.isArray(k.candles) ? k.candles : [];
        if (!rawCandles.length) continue;
        const candles = sp.n > 1 ? aggregateCandles(rawCandles, sp.n) : rawCandles;
        const summary = summarizeCandles(candles);
        if (!summary) continue;
        const label = PERIOD_LABEL[sp.period] || '日K';
        klines.push({
          period: sp.period,
          label,
          summary,
          text: condenseCandles(candles, 60, label, pos.code),
        });
      }

      const pack = buildDataPack({
        symbol,
        name: pos.name,
        code: pos.code,
        quote: pos.quote,
        klines,
        trendSummary: trend ? summarizeTrends(trend, pos.code) : null,
        bookSummary: book ? summarizeBook(book, pos.code) : null,
        flowSummary: flow ? summarizeFundFlow(flow) : null,
        holdingsSummary,
        shareSummary,
        sectorSummary: await buildSectorSummary({ symbol, pos, isFund, holdingsRaw }),
        fundSummary: wantFund && !isFund ? summarizeFundamentals(await fetchFundamentals(symbol).catch(() => null)) : null,
        tradeSummary: wantTrades ? summarizeTrades(s.trades, symbol, pos.code) : null,
        market: state.market,
        position: pos.cost > 0 || pos.shares > 0 ? pos : null,
        alerts: (state.alerts || []).filter((a) => a.symbol === symbol),
        indexes: wantIndexes ? (state.items || []).filter((p) => p.index) : [],
        asOf: new Date(),
      });

      const style = body.style === 'detail' ? 'detail' : 'short';
      const messages = buildMessages(pack, { style, extra: typeof body.extra === 'string' ? body.extra : '' })
        .map((m) => ({ role: m.role, content: [{ type: 'text', text: m.content }] }));

      let provider = body.provider ? String(body.provider) : '';
      let model = body.model ? String(body.model) : '';
      if (!provider || !model) {
        try {
          const dm = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null;
          const sel = dm && typeof dm.currentSelection === 'function' ? dm.currentSelection() : null;
          if (sel && sel.provider && sel.model) { provider = provider || sel.provider; model = model || sel.model; }
        } catch { /* 忽略 */ }
      }
      if (!provider || !model) {
        json(res, 200, { ok: false, error: '没指定模型，也没读到 DSH 的默认模型；请在上方下拉框里选一个' });
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      streaming = true;

      const asOf = Date.now();
      send({ type: 'meta', meta: pack.meta, provider, model, style, asOf, symbol, name: pos.name });
      log('info', `[stock-bar] AI 分析 ${symbol} via ${provider}/${model}，数据 ${pack.meta.chars} 字`);

      const controller = new AbortController();
      req.on('close', () => controller.abort());

      let text = '';
      let reasoning = '';
      let usage = null;
      let finish = null;
      for await (const chunk of llm.stream({ provider, model, messages, signal: controller.signal })) {
        if (!chunk || typeof chunk !== 'object') continue;
        if (chunk.type === 'text-delta') {
          text += chunk.text || '';
          send({ type: 'delta', text: chunk.text || '' });
        } else if (chunk.type === 'reasoning-delta') {
          reasoning += chunk.text || '';
          send({ type: 'reasoning', text: chunk.text || '' });
        } else if (chunk.type === 'usage') {
          usage = chunk.usage || null;
        } else if (chunk.type === 'finish') {
          finish = chunk.reason || null;
        }
      }

      const failure = finish && finish.failure ? finish.failure : null;
      // 结构化计划：模型正文末尾的 json 代码块。解析失败不影响正文展示。
      const plan = failure ? null : parsePlan(text);
      // 按计划里的关键价位自动设价格预警（用户不用自己算阈值）
      let createdAlerts = [];
      if (plan && plan.levels.length && !failure && s.settings.aiAutoAlert !== false) {
        try {
          createdAlerts = await applyPlanAlerts(s, {
            symbol,
            name: pos.name,
            code: pos.code,
            quote: pos.quote,
            plan,
            provider,
            model,
          });
        } catch (err) {
          log('warn', `[stock-bar] 自动设置预警失败: ${err && err.message ? err.message : err}`);
        }
      }
      // 分析完把正文存进历史（只存正文，不存思考过程/请求体），刷新页面后还能翻回来
      let recordId = null;
      let savedAt = null;
      if (text.trim()) {
        try {
          const rec = await s.addAnalysis({
            symbol,
            name: pos.name,
            provider,
            model,
            style,
            periods: klines.map((k) => ({ period: k.period, label: k.label })),
            trendDays,
            include: {
              kline: wantKline, trend: wantTrend, book: wantBook,
              trades: wantTrades, indexes: wantIndexes,
              flow: wantFlow, holdings: wantHoldings, share: wantShare,
              sector: wantSector, fund: wantFund,
            },
            chars: pack.meta.chars,
            has: pack.meta.has,
            text,
            usage,
            elapsedMs: Date.now() - asOf,
            finish: finish ? finish.kind : 'stop',
            error: failure ? failure.message || failure.code || '模型调用失败' : null,
            promptVersion: PROMPT_VERSION,
            plan,
            pack: pack.text,
            alerts: createdAlerts.map((a) => a.id),
          });
          recordId = rec.id;
          savedAt = rec.at;
        } catch (err) {
          log('warn', `[stock-bar] 保存 AI 分析历史失败: ${err && err.message ? err.message : err}`);
        }
      }
      send({
        type: 'done',
        text,
        reasoning,
        usage,
        finish: finish ? finish.kind : 'stop',
        code: failure ? failure.code || 'ERROR' : null,
        error: failure ? failure.message || failure.code || '模型调用失败' : null,
        elapsedMs: Date.now() - asOf,
        recordId,
        at: savedAt,
        plan,
        alerts: createdAlerts.length,
        alertIds: createdAlerts.map((a) => a.id),
        promptVersion: PROMPT_VERSION,
      });
      res.end();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      log('warn', `[stock-bar] AI 分析失败: ${err && err.stack ? err.stack : msg}`);
      if (streaming) {
        send({ type: 'error', error: msg });
        try { res.end(); } catch { /* 已断开 */ }
      } else if (!res.headersSent) {
        json(res, 200, { ok: false, error: msg });
      } else {
        res.destroy();
      }
    }
  });

  /* POST /ai/portfolio —— 组合级 AI 诊断（流式，NDJSON 协议与 /ai/analyze 相同） */
  route('/ai/portfolio', async (req, res) => {
    let streaming = false;
    const send = (obj) => {
      try { if (!res.writableEnded) res.write(`${JSON.stringify(obj)}\n`); } catch { /* 客户端断开 */ }
    };

    try {
      if (req.method !== 'POST') {
        json(res, 200, { ok: false, error: '请使用 POST' });
        return;
      }
      const body = await readBody(req);
      const llm = llmOf();
      if (!llm) {
        json(res, 200, { ok: false, error: NO_LLM });
        return;
      }
      const s = await init();
      const state = await buildState({});
      const held = (state.items || []).filter((p) => (Number(p.shares) || 0) > 0 && !p.index);
      const watched = (state.items || []).filter((p) => !(Number(p.shares) || 0) && p.watch && !p.index);
      if (!held.length && !watched.length) {
        json(res, 200, { ok: false, error: '清单里还没有标的：先在行情条添加持仓或自选' });
        return;
      }

      const quotes = await quotesFor(state.items);
      const positions = held
        .map((it) => computePosition(it, quotes.get(it.symbol)))
        .filter((p) => p && p.held);
      const totals = computeTotals(positions);
      const heldMV = positions.reduce((acc, p) => acc + (p.marketValue || 0), 0);

      // 集中度：按市值占比
      const weightRows = positions
        .slice()
        .sort((a, b) => (b.marketValue || 0) - (a.marketValue || 0))
        .map((p) => ({
          symbol: p.symbol,
          name: p.name,
          weight: heldMV > 0 ? Math.round(((p.marketValue || 0) / heldMV) * 1000) / 10 : null,
        }));
      const top1 = weightRows.length ? weightRows[0].weight : null;
      const top3 = weightRows.length
        ? Math.round(weightRows.slice(0, 3).reduce((acc, r) => acc + (r.weight || 0), 0) * 10) / 10
        : null;
      const hhi = Math.round(
        weightRows.reduce((acc, r) => acc + ((r.weight || 0) / 100) ** 2, 0) * 1000,
      ) / 1000;

      // 板块归属：最多前 12 只持仓（东财接口，串行慢走）
      const sectorRows = [];
      for (const p of positions.slice(0, 12)) {
        const b = await fetchStockBoards(p.symbol).catch(() => null);
        sectorRows.push({
          symbol: p.symbol,
          name: p.name,
          boards: b && Array.isArray(b.boards) ? b.boards.slice(0, 2).map((x) => x.name).filter(Boolean) : [],
        });
      }
      // 聚合成板块权重（按持仓市值）
      const sectorAgg = new Map();
      for (let i = 0; i < sectorRows.length; i++) {
        const mv = positions[i] && positions[i].marketValue ? positions[i].marketValue : 0;
        for (const name of sectorRows[i].boards) {
          sectorAgg.set(name, (sectorAgg.get(name) || 0) + mv);
        }
      }
      const sectorWeights = [...sectorAgg.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([name, mv]) => ({ name, weight: heldMV > 0 ? Math.round((mv / heldMV) * 1000) / 10 : null }));

      // 相对沪深300：beta / 相关系数（近 60 个交易日日收益）
      async function betaStat(symbol) {
        const [k, bench] = await Promise.all([
          fetchKline(symbol, { period: 'day', adjust: 'none', count: 61 }).catch(() => null),
          fetchKline('sh000300', { period: 'day', adjust: 'none', count: 61 }).catch(() => null),
        ]);
        if (!k || !bench || !k.candles.length || !bench.candles.length) return null;
        const bMap = new Map(bench.candles.map((c) => [c.date, c.close]));
        const rk = [];
        const rb = [];
        let prevK = null;
        let prevB = null;
        for (const c of k.candles) {
          const bClose = bMap.get(c.date);
          if (bClose == null) continue;
          if (prevK != null && prevB != null && prevK > 0 && prevB > 0) {
            rk.push(c.close / prevK - 1);
            rb.push(bClose / prevB - 1);
          }
          prevK = c.close;
          prevB = bClose;
        }
        const n = rk.length;
        if (n < 20) return null;
        const mk = rk.reduce((a, x) => a + x, 0) / n;
        const mb = rb.reduce((a, x) => a + x, 0) / n;
        let cov = 0;
        let vk = 0;
        let vb = 0;
        for (let i = 0; i < n; i++) {
          cov += (rk[i] - mk) * (rb[i] - mb);
          vk += (rk[i] - mk) ** 2;
          vb += (rb[i] - mb) ** 2;
        }
        if (vb <= 0) return null;
        return {
          beta: Math.round((cov / vb) * 100) / 100,
          corr: vb > 0 && vk > 0 ? Math.round((cov / Math.sqrt(vk * vb)) * 100) / 100 : null,
          days: n,
        };
      }

      const betaRows = [];
      for (const p of positions.slice(0, 10)) {
        const st = await betaStat(p.symbol).catch(() => null);
        if (st) betaRows.push({ symbol: p.symbol, name: p.name, ...st });
      }

      // 组装文本数据包
      const money = (v) => (v == null || !Number.isFinite(v) ? '—' : Number(v).toFixed(2));
      const pct = (v) => (v == null || !Number.isFinite(v) ? '—' : `${Number(v).toFixed(2)}%`);
      const lines = [];
      lines.push(`组合快照（${new Date().toISOString()}）`);
      if (totals.hasPosition) {
        lines.push(
          `持仓市值 ${money(totals.marketValue)} / 成本 ${money(totals.costValue)} / 浮动盈亏 ${money(totals.pnl)}（${pct(totals.pnlPct)}） / 当日盈亏 ${money(totals.dayPnl)}`,
          `涨跌家数：${totals.upCount} 涨 / ${totals.downCount} 跌 / ${totals.flatCount} 平`,
        );
      } else {
        lines.push('当前无持仓（纯自选观察）');
      }
      if (positions.length) {
        lines.push('', '持仓明细（代码 名称 现价 持股 成本 市值 权重% 浮盈% 今日%）：');
        for (const p of positions) {
          const w = heldMV > 0 ? ((p.marketValue || 0) / heldMV * 100).toFixed(1) : '—';
          lines.push(
            `${p.symbol} ${p.name} ${money(p.price)} ${p.shares} ${money(p.cost)} ${money(p.marketValue)} ${w}% ${pct(p.pnlPct)} ${pct(p.changePct)}`,
          );
        }
        lines.push('', `集中度：第一大 ${pct(top1)} / 前三大 ${pct(top3)} / HHI ${hhi}`);
        if (sectorWeights.length) {
          lines.push(`板块分布（按持仓市值）：${sectorWeights.map((x) => `${x.name} ${pct(x.weight)}`).join('、')}`);
        }
        if (betaRows.length) {
          lines.push('', `相对沪深300（近60交易日 beta/相关系数）：${betaRows.map((b) => `${b.name} β${b.beta} r${b.corr == null ? '—' : b.corr}`).join('、')}`);
        }
      }
      if (watched.length) {
        lines.push('', '自选观察（未持有）：');
        for (const it of watched) {
          const q = quotes.get(it.symbol);
          lines.push(`${it.symbol} ${it.name} ${q ? `${money(q.price)} 今日${pct(q.changePct)}` : '无行情'}`);
        }
      }
      if (indexRows.length) {
        lines.push('', `大盘：${indexRows.map((it) => {
          const q = quotes.get(it.symbol);
          return `${it.name} ${q ? `${money(q.price)} ${pct(q.changePct)}` : ''}`.trim();
        }).join('、')}`);
      }
      const realized = computeRealized(s.trades);
      if (realized.tradeCount) {
        lines.push('', `流水：${realized.tradeCount} 笔，累计已实现盈亏 ${money(realized.realized)}，费用 ${money(realized.fees)}`);
      }
      lines.push('', `市场状态：${marketStatus().label}`);
      if (typeof body.extra === 'string' && body.extra.trim()) {
        lines.push('', `用户补充：${body.extra.trim()}`);
      }
      const packText = lines.join('\n');

      const messages = [
        {
          role: 'system',
          content: [{ type: 'text', text: '你是一个严谨的组合诊断助手。基于给出的组合数据做整体诊断，不要编造数据里没有的信息。' }],
        },
        {
          role: 'user',
          content: [{
            type: 'text',
            text: `下面是我当前的持仓组合数据。请从组合管理角度诊断：\n` +
              `1. 总体盈亏与当日表现；\n` +
              `2. 集中度风险（单票权重、板块是否扎堆）；\n` +
              `3. 各持仓的 beta/相关性含义（相对沪深300的敞口）；\n` +
              `4. 每只持仓给一句具体点评（结合盈亏与今日涨跌）；\n` +
              `5. 2-3 条可执行的调整建议（仓位/止损/对冲思路），并明确说明这是分析参考而非投资建议。\n\n` +
              packText,
          }],
        },
      ];

      let provider = body.provider ? String(body.provider) : '';
      let model = body.model ? String(body.model) : '';
      if (!provider || !model) {
        try {
          const dm = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null;
          const sel = dm && typeof dm.currentSelection === 'function' ? dm.currentSelection() : null;
          if (sel && sel.provider && sel.model) { provider = provider || sel.provider; model = model || sel.model; }
        } catch { /* 忽略 */ }
      }
      if (!provider || !model) {
        json(res, 200, { ok: false, error: '没指定模型，也没读到 DSH 的默认模型；请在上方下拉框里选一个' });
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      streaming = true;

      const asOf = Date.now();
      send({ type: 'meta', meta: { chars: packText.length }, provider, model, symbol: 'PORTFOLIO', asOf });
      log('info', `[stock-bar] AI 组合诊断 via ${provider}/${model}，持仓 ${positions.length} 只`);

      const controller = new AbortController();
      req.on('close', () => controller.abort());

      let text = '';
      let usage = null;
      let finish = null;
      for await (const chunk of llm.stream({ provider, model, messages, signal: controller.signal })) {
        if (!chunk || typeof chunk !== 'object') continue;
        if (chunk.type === 'text-delta') {
          text += chunk.text || '';
          send({ type: 'delta', text: chunk.text || '' });
        } else if (chunk.type === 'usage') {
          usage = chunk.usage || null;
        } else if (chunk.type === 'finish') {
          finish = chunk.reason || null;
        }
      }

      const failure = finish && finish.failure ? finish.failure : null;
      let recordId = null;
      let savedAt = null;
      if (text.trim()) {
        try {
          const rec = await s.addAnalysis({
            symbol: 'PORTFOLIO',
            name: '组合诊断',
            provider,
            model,
            style: 'short',
            trigger: 'portfolio',
            include: { portfolio: true },
            chars: packText.length,
            has: ['portfolio'],
            text,
            usage,
            elapsedMs: Date.now() - asOf,
            finish: finish ? finish.kind : 'stop',
            error: failure ? failure.message || failure.code || '模型调用失败' : null,
            pack: packText.slice(0, 12000),
          });
          recordId = rec.id;
          savedAt = rec.at;
        } catch (err) {
          log('warn', `[stock-bar] 保存组合诊断失败: ${err && err.message ? err.message : err}`);
        }
      }
      send({
        type: 'done',
        text,
        usage,
        finish: finish ? finish.kind : 'stop',
        code: failure ? failure.code || 'ERROR' : null,
        error: failure ? failure.message || failure.code || '模型调用失败' : null,
        elapsedMs: Date.now() - asOf,
        recordId,
        at: savedAt,
      });
      res.end();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      log('warn', `[stock-bar] AI 组合诊断失败: ${err && err.stack ? err.stack : msg}`);
      if (streaming) {
        send({ type: 'error', error: msg });
        try { res.end(); } catch { /* 已断开 */ }
      } else if (!res.headersSent) {
        json(res, 200, { ok: false, error: msg });
      } else {
        res.destroy();
      }
    }
  });

  /* ---------------- Agent 工具（P1-5） ----------------
   * 把「查行情 / 看持仓 / 看预警」三件事接到 DSH 的对话 agent 上：用户在对话里
   * 问「我的持仓今天怎么样」，agent 直接调工具拿数据，不用人工去面板里抄表格。
   *
   * 三处细节：
   * 1) tools 服务可能比本插件晚就绪，也可能这个宿主压根没有（老版本 DSH）。
   *    所以先 ctx.get 摸一次，摸不到再用 ctx.inject 等它；两个都拿不到就静默跳过——
   *    行情条本身不依赖工具，注册失败不该拖垮整个插件。
   * 2) 工具只读：不改持仓、不下单、不新建/删除预警。写操作仍然只能走 HTTP 路由与界面。
   * 3) 输出走 render 的纯文本块，模型看到的就是几行人话，不用再解析 JSON。
   */
  const fmtNum = (v, digits = 2) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(digits));
  const fmtPctText = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : `${Number(v) >= 0 ? '+' : ''}${Number(v).toFixed(2)}%`);
  const fmtMoneyText = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString('zh-CN', { maximumFractionDigits: 2 }));
  const textOutput = {
    schema: {
      type: 'object',
      properties: { text: { type: 'string', description: '给模型看的纯文本结果' } },
      required: ['text'],
      additionalProperties: false,
    },
    render(_args, value) {
      const t = value && typeof value === 'object' && typeof value.text === 'string' ? value.text : '';
      return [{ type: 'text', text: t || '（没有数据）' }];
    },
  };

  const quoteTool = {
    name: 'stock_quotes',
    description: [
      '查 A 股/ETF 的实时行情。不传 symbols 就返回行情条里自选+持仓+指数的全部标的；',
      '传 symbols 只查这几只（600519、sh600519、510300、sz159915 都认）。',
      '返回现价、涨跌幅、今开/最高/最低/昨收/成交额，以及当前市场状态。',
      '用户问「现在某某多少钱」「帮我看看自选今天涨了没」时用它。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        symbols: {
          type: 'array',
          items: { type: 'string' },
          description: '要查的代码，最多 20 个。留空表示整个清单（自选+持仓+指数）。',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: textOutput,
    async execute(args) {
      const want = Array.isArray(args && args.symbols) ? args.symbols.map((x) => String(x)).slice(0, 20) : [];
      const market = marketStatus();
      const head = `【市场】${market.label} ${market.shanghai}（沪深）`;
      if (!want.length) {
        const state = await buildState({});
        const items = state.items || [];
        if (!items.length) return { ok: true, text: `${head}\n行情条里还没有标的，先在面板里加持仓或自选。` };
        const rows = items.map((p) => {
          const q = p.quote || {};
          const tag = p.index ? ' [指数]' : p.held ? ' [持仓]' : '';
          return `${p.symbol} ${p.name} ${fmtNum(p.price)} ${fmtPctText(p.changePct)}（今开 ${fmtNum(q.open)} 高 ${fmtNum(q.high)} 低 ${fmtNum(q.low)} 昨收 ${fmtNum(q.prevClose)}）${tag}`;
        });
        return { ok: true, count: items.length, text: [head, ...rows].join('\n') };
      }
      const syms = want.map((x) => {
        const n = normalizeSymbol(x);
        return n && n.symbol ? n.symbol : x;
      });
      const quotes = await fetchQuotes(syms, { force: true }).catch(() => new Map());
      const rows = [];
      const missing = [];
      for (const sym of syms) {
        const q = quotes.get(sym);
        if (!q) { missing.push(sym); continue; }
        rows.push(`${sym} ${q.name} ${fmtNum(q.price)} ${fmtPctText(q.changePct)}（今开 ${fmtNum(q.open)} 高 ${fmtNum(q.high)} 低 ${fmtNum(q.low)} 昨收 ${fmtNum(q.prevClose)} 成交额 ${fmtMoneyText(q.amount)}）`);
      }
      if (missing.length) rows.push(`取不到行情：${missing.join('、')}`);
      return { ok: true, count: syms.length - missing.length, missing, text: [head, ...rows].join('\n') };
    },
  };

  const portfolioTool = {
    name: 'stock_portfolio',
    description: [
      '读当前持仓（模拟盘账本）：总市值、总成本、浮动盈亏、当日盈亏、涨跌家数，',
      '以及每只的股数/成本/市值/权重/浮盈。用户问「我的持仓怎么样」「今天赚了多少」',
      '「仓位多重」时用它。不含指数。只读，不会改任何持仓数据。',
    ].join(''),
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: textOutput,
    async execute() {
      const state = await buildState({});
      const items = state.items || [];
      const held = items.filter((p) => !p.index && Number(p.shares) > 0);
      const t = state.totals || {};
      if (!held.length) {
        const watch = items.filter((p) => p.watch && !p.index).length;
        return { ok: true, count: 0, text: `当前没有持仓（自选 ${watch} 只）。` };
      }
      const mv = held.reduce((acc, p) => acc + (Number(p.marketValue) || 0), 0);
      const lines = [
        `持仓 ${held.length} 只｜市值 ${fmtMoneyText(t.marketValue)}｜成本 ${fmtMoneyText(t.costValue)}｜浮盈 ${fmtMoneyText(t.pnl)}（${fmtPctText(t.pnlPct)}）｜当日 ${fmtMoneyText(t.dayPnl)}`,
        `涨跌：${t.upCount == null ? '—' : t.upCount} 涨 / ${t.downCount == null ? '—' : t.downCount} 跌 / ${t.flatCount == null ? '—' : t.flatCount} 平`,
        '',
      ];
      for (const p of held) {
        const w = mv > 0 ? ((Number(p.marketValue) || 0) / mv) * 100 : null;
        lines.push(`${p.symbol} ${p.name} 现价 ${fmtNum(p.price)}｜${p.shares} 股｜成本 ${fmtNum(p.cost)}｜市值 ${fmtMoneyText(p.marketValue)}｜权重 ${w == null ? '—' : `${fmtNum(w, 1)}%`}｜浮盈 ${fmtMoneyText(p.pnl)}（${fmtPctText(p.pnlPct)}）｜今日 ${fmtPctText(p.changePct)}`);
      }
      return { ok: true, count: held.length, text: lines.join('\n') };
    },
  };

  const alertsTool = {
    name: 'stock_alerts',
    description: [
      '读价格预警：当前挂着的预警（代码/条件/是否启用/备注）和最近触发记录。',
      '用户问「我设了哪些预警」「有没有触发过」时用它。只读：不会新建、删除或改预警。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '触发记录最多返回几条，默认 10，最多 50。' },
      },
      required: [],
      additionalProperties: false,
    },
    output: textOutput,
    async execute(args) {
      const s = await init();
      const limit = Math.max(1, Math.min(50, Math.trunc(Number(args && args.limit) || 10)));
      const alerts = s.alerts || [];
      const events = await s.listAlertEvents(limit);
      const enabledCount = alerts.filter((a) => a.enabled !== false).length;
      const cond = (a) => `${a.kind === 'pct' ? '涨跌幅' : '价格'} ${a.op} ${a.value}`;
      const lines = [`预警 ${alerts.length} 条（启用 ${enabledCount} 条）`];
      for (const a of alerts) {
        lines.push(`${a.enabled === false ? '（停用）' : ''}${a.symbol} ${a.name || ''} ${cond(a)}${a.note ? ` ｜${a.note}` : ''}`);
      }
      lines.push('');
      if (!events.length) {
        lines.push('还没有触发记录。');
      } else {
        lines.push(`最近触发 ${events.length} 条：`);
        for (const e of events) {
          const when = new Date(e.at).toISOString().slice(5, 16).replace('T', ' ');
          lines.push(`${when} ${e.symbol} ${e.name || ''} ${e.kind === 'pct' ? '涨跌幅' : '价格'} ${e.op} ${e.value} → 现值 ${fmtNum(e.current)}`);
        }
      }
      return { ok: true, alertCount: alerts.length, eventCount: events.length, text: lines.join('\n') };
    },
  };

  const STOCK_TOOLS = [quoteTool, portfolioTool, alertsTool];
  const installStockTools = (tools) => {
    for (const def of STOCK_TOOLS) {
      ctx.effect(() => tools.register(def), `dsh-stock-bar: ${def.name}`);
    }
    log('info', `[stock-bar] 已注册 ${STOCK_TOOLS.length} 个 agent 工具：${STOCK_TOOLS.map((d) => d.name).join(' / ')}`);
  };
  {
    const direct = typeof ctx.get === 'function' ? ctx.get('tools') : null;
    if (direct && typeof direct.register === 'function') {
      installStockTools(direct);
    } else if (typeof ctx.inject === 'function') {
      // 服务还没就绪：等它挂上再注册，插件卸载时 ctx 会把 fiber 一起收掉
      try {
        ctx.inject(['tools'], (toolCtx) => installStockTools(toolCtx.tools));
      } catch (err) {
        log('warn', `[stock-bar] 注册 agent 工具失败（不影响行情条）: ${err && err.message ? err.message : err}`);
      }
    }
  }

  log('info', `[stock-bar] 已注册 ${ROUTE_PREFIX}/* 路由`);
}

/* ------------------------------------------------------------------ *
 * 交易时段判断（Asia/Shanghai）
 * ------------------------------------------------------------------ */

/** @returns {{open:boolean, session:string, label:string, shanghai:string}} */
export function marketStatus(now = new Date()) {
  const parts = shanghaiParts(now);
  const { weekday, hour, minute } = parts;
  const mins = hour * 60 + minute;
  const isWeekday = weekday >= 1 && weekday <= 5;

  let session = 'closed';
  if (isWeekday) {
    if (mins >= 9 * 60 + 15 && mins < 9 * 60 + 25) session = 'auction';
    else if (mins >= 9 * 60 + 30 && mins <= 11 * 60 + 30) session = 'morning';
    else if (mins >= 13 * 60 && mins <= 15 * 60) session = 'afternoon';
    else if (mins > 11 * 60 + 30 && mins < 13 * 60) session = 'lunch';
    else if (mins >= 9 * 60 + 25 && mins < 9 * 60 + 30) session = 'preopen';
  }

  const labels = {
    auction: '集合竞价',
    preopen: '即将开盘',
    morning: '交易中',
    lunch: '午间休市',
    afternoon: '交易中',
    closed: isWeekday ? '已收盘' : '周末休市',
  };

  return {
    open: session === 'morning' || session === 'afternoon' || session === 'auction',
    session,
    label: labels[session] || '休市',
    shanghai: `${pad(hour)}:${pad(minute)}`,
  };
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function shanghaiParts(date) {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      hour12: false,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
    const map = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    let weekday = 0;
    let hour = 0;
    let minute = 0;
    for (const p of fmt.formatToParts(date)) {
      if (p.type === 'weekday') weekday = map[p.value] ?? 0;
      else if (p.type === 'hour') hour = Number(p.value) % 24;
      else if (p.type === 'minute') minute = Number(p.value);
    }
    return { weekday, hour, minute };
  } catch {
    // 极端情况下退回本地时间
    return { weekday: date.getDay(), hour: date.getHours(), minute: date.getMinutes() };
  }
}
