/* ==== src/client/45-kline.js —— 由 scripts/build-client.mjs 拼接，改这里而不是 lib/client.js ==== */
    /* ============================================================ *
     * K 线图（canvas 手绘，无图表库依赖）
     * ============================================================ */

    // 均线周期与配色：5/10/20/30/60，颜色彼此拉开，也避开涨红跌绿
    const MA_DEFS = [
      { n: 5, color: '#e8b339' },
      { n: 10, color: '#3b9dff' },
      { n: 20, color: '#c264e0' },
      { n: 30, color: '#ff9f6b' },
      { n: 60, color: '#48b8a0' },
    ];

    /* 指标结果缓存：键是「K 线数组本身」（WeakMap，数据换一批就是新键，
       旧的自然被回收），值是以参数为键的 Map。
       为什么需要：画布每次重绘（含鼠标每移动一下的十字光标重绘）都会从头
       算 5 条均线 + MACD/KDJ/RSI 全序列，800 根 K 线时是纯浪费——
       同一批数据同一组参数的结果是不变的。 */
    const indicatorCache = new WeakMap();
    function cachedIndicator(candles, key, build) {
      let box = indicatorCache.get(candles);
      if (!box) { box = new Map(); indicatorCache.set(candles, box); }
      if (box.has(key)) return box.get(key);
      const value = build();
      box.set(key, value);
      return value;
    }

    function computeMA(candles, n) {
      return cachedIndicator(candles, `ma:${n}`, () => {
        const out = new Array(candles.length).fill(null);
        let sum = 0;
        for (let i = 0; i < candles.length; i++) {
          sum += candles[i].close;
          if (i >= n) sum -= candles[i - n].close;
          if (i >= n - 1) out[i] = sum / n;
        }
        return out;
      });
    }

    /* ---------------- 副图指标（纯函数，无依赖） ---------------- *
     *
     * 三种都返回「跟 K 线等长的数组」，前面凑不够周期的地方是 null，
     * 画图时直接跳过 null 即可。
     */

    /** MACD(12,26,9)：DIF=EMA12-EMA26，DEA=DIF 的 9 日 EMA，柱=(DIF-DEA)*2 */
    function computeMACD(candles, fast = 12, slow = 26, signal = 9) {
      const n = candles.length;
      const dif = new Array(n).fill(null);
      const dea = new Array(n).fill(null);
      const macd = new Array(n).fill(null);
      if (!n) return { dif, dea, macd };
      const kFast = 2 / (fast + 1);
      const kSlow = 2 / (slow + 1);
      const kSig = 2 / (signal + 1);
      let emaF = candles[0].close;
      let emaS = candles[0].close;
      let deaPrev = 0;
      let started = false;
      for (let i = 0; i < n; i++) {
        const c = candles[i].close;
        emaF = i === 0 ? c : c * kFast + emaF * (1 - kFast);
        emaS = i === 0 ? c : c * kSlow + emaS * (1 - kSlow);
        const d = emaF - emaS;
        // DEA 从第一根 DIF 开始递推（前面没有 DIF 的段落也照样算，只是不显示）
        deaPrev = started ? d * kSig + deaPrev * (1 - kSig) : d;
        started = true;
        if (i >= slow - 1) {
          dif[i] = d;
          dea[i] = deaPrev;
          macd[i] = (d - deaPrev) * 2;
        }
      }
      return { dif, dea, macd };
    }

    /** KDJ(9,3,3)：RSV 的 3 日平滑，K/D 初值 50，J=3K-2D */
    function computeKDJ(candles, n = 9, m1 = 3, m2 = 3) {
      const len = candles.length;
      const k = new Array(len).fill(null);
      const d = new Array(len).fill(null);
      const j = new Array(len).fill(null);
      let kPrev = 50;
      let dPrev = 50;
      for (let i = 0; i < len; i++) {
        if (i < n - 1) continue;
        let hi = -Infinity;
        let lo = Infinity;
        for (let x = i - n + 1; x <= i; x++) {
          if (candles[x].high > hi) hi = candles[x].high;
          if (candles[x].low < lo) lo = candles[x].low;
        }
        const span = hi - lo;
        const rsv = span > 0 ? ((candles[i].close - lo) / span) * 100 : 50;
        kPrev = ((m1 - 1) * kPrev + rsv) / m1;
        dPrev = ((m2 - 1) * dPrev + kPrev) / m2;
        k[i] = kPrev;
        d[i] = dPrev;
        j[i] = 3 * kPrev - 2 * dPrev;
      }
      return { k, d, j };
    }

    /** RSI(n)：Wilder 平滑；前 n 根用简单均值打底 */
    function computeRSI(candles, n = 14) {
      const len = candles.length;
      const out = new Array(len).fill(null);
      if (len < 2) return out;
      let gain = 0;
      let loss = 0;
      for (let i = 1; i < len; i++) {
        const ch = candles[i].close - candles[i - 1].close;
        const up = ch > 0 ? ch : 0;
        const down = ch < 0 ? -ch : 0;
        if (i <= n) {
          gain += up;
          loss += down;
          if (i === n) {
            gain /= n;
            loss /= n;
            out[i] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
          }
        } else {
          gain = (gain * (n - 1) + up) / n;
          loss = (loss * (n - 1) + down) / n;
          out[i] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
        }
      }
      return out;
    }

    /** 副图指标定义：一份配置同时驱动画布、读数条和切换按钮 */
    const SUB_DEFS = {
      macd: {
        label: 'MACD',
        title: 'MACD(12,26,9)',
        // 读数顺序 = 画线顺序，颜色跟线一致
        series: [
          { key: 'dif', label: 'DIF', color: '#3b9dff' },
          { key: 'dea', label: 'DEA', color: '#e8b339' },
          { key: 'macd', label: 'MACD', color: '#c264e0', bar: true },
        ],
        build: (candles) => cachedIndicator(candles, 'macd', () => computeMACD(candles)),
      },
      kdj: {
        label: 'KDJ',
        title: 'KDJ(9,3,3)',
        series: [
          { key: 'k', label: 'K', color: '#3b9dff' },
          { key: 'd', label: 'D', color: '#e8b339' },
          { key: 'j', label: 'J', color: '#c264e0' },
        ],
        build: (candles) => cachedIndicator(candles, 'kdj', () => computeKDJ(candles)),
      },
      rsi: {
        label: 'RSI',
        title: 'RSI(6,12,24)',
        series: [
          { key: 'r6', label: 'RSI6', color: '#3b9dff' },
          { key: 'r12', label: 'RSI12', color: '#e8b339' },
          { key: 'r24', label: 'RSI24', color: '#c264e0' },
        ],
        build: (candles) => cachedIndicator(candles, 'rsi', () => ({
          r6: computeRSI(candles, 6), r12: computeRSI(candles, 12), r24: computeRSI(candles, 24),
        })),
      },
    };

    const SUB_OPTIONS = [['none', '无副图'], ['macd', 'MACD'], ['kdj', 'KDJ'], ['rsi', 'RSI']];

    function KLineChart({ candles, height = 300, title, onNeedMore, cost = null, shares = 0, sub = 'none', code = '' }) {
      const wrapRef = useRef(null);
      const plotRef = useRef(null);
      const canvasRef = useRef(null);
      const trackRef = useRef(null);
      const [width, setWidth] = useState(720);
      const [hover, setHover] = useState(null);
      const stateRef = useRef({ layout: null });
      // 框选区间：view 存的是日期（不是下标）——「更多历史」会在开头补数据，
      // 下标会整体往后挪，日期不会。null = 显示全部。
      const [view, setView] = useState(null);
      // 拖拽中的选框（画布内的横坐标），松手才真的换区间
      const [sel, setSel] = useState(null);
      // 总览条上的拖拽（平移窗口 / 拖两端改范围）
      const [tl, setTl] = useState(null);
      // 拖动中的窗口像素位置：连续跟手，不去按「第几根」取整 —— 否则一条 120 根、
      // 一千像素宽的轨道上每跳一格就是 8px，看着一顿一顿的
      const [tlBox, setTlBox] = useState(null);
      // 拖完紧跟一次 click，别把刚调好的区间又复位了
      const draggedRef = useRef(false);

      // 日期 → 当前数组里的下标。数据换了（切周期、补历史）也能落到同一段时间上
      const viewIdx = useMemo(() => {
        if (!view || !candles.length) return null;
        let s = candles.findIndex((c) => String(c.date) >= view.from);
        if (s < 0) s = 0;
        let e = candles.length - 1;
        while (e > s && String(candles[e].date) > view.to) e -= 1;
        if (e <= s) return null;
        return { start: s, end: e };
      }, [view, candles]);

      // 选框拖到画布外面也照样跟手，所以移动/松手都挂在 window 上
      useEffect(() => {
        if (!sel) return undefined;
        const xOf = (e) => {
          const el = plotRef.current;
          const left = el && typeof el.getBoundingClientRect === 'function'
            ? el.getBoundingClientRect().left : 0;
          const max = el && el.getBoundingClientRect ? el.getBoundingClientRect().width : width;
          const x = Number(e.clientX) - left;
          return Math.max(0, Math.min(Number.isFinite(max) ? max : width, x));
        };
        const onMove = (e) => {
          const x = xOf(e);
          setSel((s) => (s ? { ...s, x1: x } : s));
        };
        const onUp = (e) => {
          const layout = stateRef.current.layout;
          const x = xOf(e);
          const box = { x0: sel.x0, x1: x };
          setSel(null);
          if (!layout || !Number.isFinite(layout.cw) || layout.cw <= 0) return;
          // 太窄当点击（不改区间），至少要看 2 根
          if (Math.abs(box.x1 - box.x0) < 8) return;
          const lo = Math.min(box.x0, box.x1);
          const hiX = Math.max(box.x0, box.x1);
          const idxOf = (px) => layout.start + Math.floor((px - layout.padL) / layout.cw);
          const i0 = Math.max(layout.start, Math.min(idxOf(lo), layout.start + layout.count - 1));
          const i1 = Math.max(layout.start, Math.min(idxOf(hiX), layout.start + layout.count - 1));
          if (i1 - i0 < 1) return;
          setHover(null);
          setView({ from: String(candles[i0].date), to: String(candles[i1].date) });
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        return () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
      }, [sel, candles, width]);

      // 总览条拖拽：窗口跟着鼠标连续走（像素），数据按根数换算后写回 view。
      // 视觉连续 + 数据取整，两件事分开做，拖起来才不一顿一顿的。
      useEffect(() => {
        if (!tl || !candles.length) return undefined;
        const last = candles.length - 1;
        const MIN_PX = 6; // 窗口最窄也有 6px，不然抓不住
        const onMove = (e) => {
          const dx = Number(e.clientX) - tl.x0;
          if (!Number.isFinite(dx)) return;
          if (Math.abs(dx) >= 2) draggedRef.current = true;
          const w = tl.width;
          let leftPx = tl.baseLeftPx;
          let widthPx = tl.baseWidthPx;
          if (tl.mode === 'move') {
            leftPx = Math.max(0, Math.min(w - widthPx, tl.baseLeftPx + dx));
          } else if (tl.mode === 'left') {
            const right = tl.baseLeftPx + tl.baseWidthPx;
            leftPx = Math.max(0, Math.min(right - MIN_PX, tl.baseLeftPx + dx));
            widthPx = right - leftPx;
          } else {
            widthPx = Math.max(MIN_PX, Math.min(w - tl.baseLeftPx, tl.baseWidthPx + dx));
          }
          setTlBox({ left: leftPx, width: widthPx });
          // 落进窗口的每一根都算：左边取最近的根、右边向上取到边界那根。
          // 用 round 而不是 floor —— 百分比来回换算有浮点误差（10/120*720 可能是 59.999…），
          // floor 会凭空多吃/少吃一根。
          let s = Math.round((leftPx / w) * candles.length);
          let en = Math.round(((leftPx + widthPx) / w) * candles.length) - 1;
          s = Math.max(0, Math.min(last, s));
          en = Math.max(s, Math.min(last, en));
          // 拖回整段就当成没放大，窗口重新铺满
          if (s <= 0 && en >= last) { setView(null); return; }
          const next = { from: String(candles[s].date), to: String(candles[en].date) };
          setView((v) => (v && v.from === next.from && v.to === next.to ? v : next));
        };
        const onUp = () => { setTl(null); setTlBox(null); };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        return () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
      }, [tl, candles]);

      useEffect(() => {
        const el = wrapRef.current;
        if (!el || typeof ResizeObserver === 'undefined') return undefined;
        const ro = new ResizeObserver(() => setWidth(el.clientWidth || 720));
        ro.observe(el);
        setWidth(el.clientWidth || 720);
        return () => ro.disconnect();
      }, []);

      useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
        canvas.width = Math.max(1, Math.floor(width * dpr));
        canvas.height = Math.max(1, Math.floor(height * dpr));
        drawChart(canvas, candles, { width, height, dpr, hover, stateRef, cost, shares, sub, view: viewIdx, code });
      }, [candles, width, height, hover, cost, shares, sub, viewIdx, code]);

      const handleMove = (e) => {
        if (sel) return; // 拖框的时候不更新十字光标
        const layout = stateRef.current.layout;
        if (!layout || !candles.length) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const local = Math.floor((x - layout.padL) / layout.cw);
        if (local < 0 || local >= layout.count) {
          setHover(null);
          return;
        }
        setHover({ i: layout.start + local, x, y: e.clientY - rect.top });
      };

      const handleDown = (e) => {
        const layout = stateRef.current.layout;
        if (!layout || !candles.length) return;
        if (typeof e.button === 'number' && e.button !== 0) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
        setHover(null);
        setSel({ x0: x, x1: x });
      };

      const hovered = hover && candles[hover.i] ? candles[hover.i] : null;

      // 均线数值：悬停时跟着光标走（看那天各均线在哪），不悬停时给最新一根
      const mas = useMemo(
        () => MA_DEFS.map((m) => ({ ...m, data: computeMA(candles, m.n) })),
        [candles],
      );
      const maIndex = hover && candles[hover.i] ? hover.i : candles.length - 1;
      const maReadOut = MA_DEFS.map((m) => {
        const series = mas.find((x) => x.n === m.n);
        const v = series && maIndex >= 0 ? series.data[maIndex] : null;
        return { ...m, value: v == null || !Number.isFinite(v) ? null : v };
      });

      // 时间轴总览条要用的一组量：整段根数、当前窗口在整段里的百分比位置
      const totalBars = candles.length;
      // 时间轴上一定带年份：只有「08-02」看不出是哪年，翻两年的图尤其糊
      const ymd = (d) => {
        const s = String(d == null ? '' : d);
        return s.length >= 10 ? s.slice(0, 10) : s;
      };
      const hmOf = (d) => {
        const s = String(d == null ? '' : d);
        return s.length > 10 ? s.slice(11, 16) : '';
      };
      const resetView = () => { setView(null); setSel(null); setHover(null); };
      const selStart = viewIdx ? viewIdx.start : 0;
      const selEnd = viewIdx ? viewIdx.end : Math.max(0, totalBars - 1);
      const winLeft = totalBars > 1 ? (selStart / totalBars) * 100 : 0;
      const winWidth = totalBars > 1 ? ((selEnd - selStart + 1) / totalBars) * 100 : 100;
      // 当前区间文案：同年只写一次年份（2024-12-02 ~ 03-15），跨年两边都写全
      const rangeText = () => {
        if (!viewIdx) return `全部 ${totalBars} 根`;
        const a = candles[selStart].date;
        const b = candles[selEnd].date;
        const right = ymd(a).slice(0, 4) === ymd(b).slice(0, 4) ? ymd(b).slice(5) : ymd(b);
        const t = hmOf(a) || hmOf(b) ? ` ${hmOf(a) || '00:00'}~${hmOf(b) || '00:00'}` : '';
        return `${ymd(a)} ~ ${right}${t} · ${selEnd - selStart + 1}/${totalBars} 根`;
      };
      // 点总览条上窗口外面的空白 = 回到全部；点窗口里不动（避免手抖把刚框好的区间点没了）
      const onTrackClick = (e) => {
        // 刚在总览条上拖过窗口（平移/改范围），这次 click 是拖拽的余波，别拿它当点击
        if (draggedRef.current) {
          draggedRef.current = false;
          return;
        }
        if (!viewIdx) return;
        const el = e.currentTarget;
        const rect = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (!rect || !rect.width) return;
        const px = Math.max(0, Math.min(rect.width, Number(e.clientX) - rect.left));
        const x0 = (winLeft / 100) * rect.width;
        const x1 = ((winLeft + winWidth) / 100) * rect.width;
        // 窗口边上留 12px 缓冲：想抓手柄没抓准、落在窗边外面一点点，也别当成「点空白」把区间清了
        if (px > x0 - 12 && px < x1 + 12) return;
        resetView();
      };

      // 直接在总览条上改颗粒度：拖窗口中间 = 平移这段，拖左右两端 = 改范围大小。
      // 起点记成像素（baseLeftPx/baseWidthPx），拖动时才不会先跳半格。
      const startTimelineDrag = (mode) => (e) => {
        if (typeof e.button === 'number' && e.button !== 0) return;
        if (e.stopPropagation) e.stopPropagation();
        const el = trackRef.current;
        const rect = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (!rect || !rect.width || totalBars < 2) return;
        draggedRef.current = false;
        setHover(null);
        setSel(null);
        setTl({
          mode,
          x0: Number(e.clientX),
          width: rect.width,
          baseLeftPx: (winLeft / 100) * rect.width,
          baseWidthPx: (winWidth / 100) * rect.width,
        });
        setTlBox({ left: (winLeft / 100) * rect.width, width: (winWidth / 100) * rect.width });
      };

      return h('div', { className: 'dst-kline', ref: wrapRef },
        h('div', { className: 'dst-kline-head' },
          h('span', { className: 'dst-kline-title' }, title || 'K线'),
          hovered
            ? h('span', { className: dirClass(hovered.changePct) },
                `${hovered.date}  开${fmtPrice(hovered.open, code)} 高${fmtPrice(hovered.high, code)} ` +
                `低${fmtPrice(hovered.low, code)} 收${fmtPrice(hovered.close, code)} ${fmtPct(hovered.changePct)}`)
            : null,
          h('span', { className: 'dst-spacer' }),
          h('span', { className: 'dst-muted dst-zoom-hint',
            title: viewIdx
              ? '已放大到框选的区间；拖下方时间轴窗口的两端可以继续改范围，双击图表回到全部'
              : '按住鼠标在图上横向拖动，松手就放大到框选的那一段时间；也可以直接拖下方时间轴窗口的两端' },
            viewIdx
              ? `区间 ${viewIdx.end - viewIdx.start + 1} 根 · 双击复位`
              : `共 ${candles.length} 根 · 拖动框选区间`),
          onNeedMore
            ? h('button', { className: 'dst-btn', onClick: onNeedMore, title: '加载更多历史' }, '更多历史')
            : null,
        ),
        // 画布 + 浮在左上角的均线读数（像行情软件那样压在图上，不单独占一行）
        h('div', {
          className: 'dst-kline-plot',
          ref: plotRef,
          // 双击复位：框选几次之后迷路了，点两下回到全部
          onDoubleClick: () => { setView(null); setSel(null); setHover(null); },
        },
          h('canvas', {
            ref: canvasRef,
            style: { height: `${height}px` },
            onMouseDown: handleDown,
            onMouseMove: handleMove,
            onMouseLeave: () => setHover(null),
          }),
          // 拖拽中的选框：纯 DOM 覆盖层，跟着鼠标走，不用一格一格重画画布
          sel
            ? h('div', {
                className: 'dst-kline-sel',
                style: {
                  left: `${Math.min(sel.x0, sel.x1)}px`,
                  width: `${Math.max(1, Math.abs(sel.x1 - sel.x0))}px`,
                },
              })
            : null,
          h('div', { className: 'dst-legend dst-legend-float' },
            MA_DEFS.map((m) => {
              const it = maReadOut.find((x) => x.n === m.n);
              return h('span', { key: m.n, className: 'dst-legend-item',
                title: `${m.n} 日均线${hover && hovered ? `（${hovered.date}）` : '（最新一根）'}` },
                h('i', { style: { background: m.color } }),
                `MA${m.n}`,
                h('b', { className: 'dst-legend-val', style: { color: m.color } },
                  it && it.value != null ? fmtPrice(it.value, code) : '--'));
            }),
            hover && hovered
              ? h('span', { className: 'dst-muted dst-legend-when' }, `← ${hovered.date}`)
              : null,
          ),
        ),
        !candles.length
          ? h('div', { className: 'dst-empty' }, '暂无K线数据')
          : null,
        // 时间轴总览：左边是最早一根、右边是最新一根，中间的蓝色窗口就是现在看到的区间。
        // 放大之后这是唯一一眼能看出「我在整段的哪个位置、丢了多少」的地方，也是复位入口。
        // 排两行：上行只有「日期 — 轨道 — 日期」，下行放当前区间和「全部」，
        // 窄面板里日期带年份变长也不会把右边那截挤出去。
        (totalBars > 1
          ? h('div', { className: 'dst-timeline' },
              h('div', { className: 'dst-timeline-row' },
                h('span', { className: 'dst-timeline-cap', title: `最早一根 ${candles[0].date}` },
                  ymd(candles[0].date)),
                h('div', {
                  className: 'dst-timeline-track',
                  ref: trackRef,
                  title: viewIdx
                    ? `整段 ${totalBars} 根，蓝色窗口是当前放大的 ${selEnd - selStart + 1} 根；`
                      + '拖窗口中间平移、拖左右两端改范围，点窗口外面回到全部'
                    : `整段 ${totalBars} 根，全部显示中；拖窗口两端可以缩小范围（改颗粒度），`
                      + '也可以在图上横向拖动框选',
                  onClick: onTrackClick,
                },
                  h('div', {
                    className: viewIdx ? 'dst-timeline-win' : 'dst-timeline-win dst-full',
                    style: tlBox
                      // 拖动中：直接按像素画，跟手、不取整、不要过渡动画
                      ? { left: `${tlBox.left}px`, width: `${Math.max(2, tlBox.width)}px`, transition: 'none' }
                      // 松手后：按理算出来的百分比，复位/切区间时补一个短过渡，别硬跳
                      : {
                          left: `${winLeft}%`,
                          width: `${Math.max(2, winWidth)}%`,
                          transition: tl ? 'none' : 'left .16s ease, width .16s ease',
                        },
                    onMouseDown: startTimelineDrag('move'),
                    // 拖过窗口之后的那次 click 不要冒到轨道上被当成「点空白复位」
                    onClick: (e) => { if (e.stopPropagation) e.stopPropagation(); },
                  },
                    h('div', {
                      className: 'dst-timeline-grip dst-l',
                      title: '拖动调整起点（改范围）',
                      onMouseDown: startTimelineDrag('left'),
                    }),
                    h('div', {
                      className: 'dst-timeline-grip dst-r',
                      title: '拖动调整终点（改范围）',
                      onMouseDown: startTimelineDrag('right'),
                    }))),
                h('span', { className: 'dst-timeline-cap', title: `最新一根 ${candles[totalBars - 1].date}` },
                  ymd(candles[totalBars - 1].date)),
              ),
              h('div', { className: 'dst-timeline-row' },
                h('span', { className: 'dst-timeline-now', title: rangeText() }, rangeText()),
                h('button', {
                  className: 'dst-timeline-all',
                  disabled: !viewIdx,
                  title: viewIdx ? '回到全部时间范围（也可以双击图表）' : '已经在全部范围',
                  onClick: resetView,
                }, '全部'),
              ),
            )
          : null),
      );
    }

    /* K 线图的「基准层」缓存：网格 / 成交量 / K 线 / 均线 / 成本线 / 日期轴
       都跟鼠标位置无关，只跟数据、尺寸、区间、成本有关。把它们画进离屏 canvas，
       光标移动时只 drawImage 一次，再叠上悬停层（十字光标 + 右轴均线数值 + 副图读数）。
       以前每动一下鼠标就要把整张图（几百次绘图调用）重画一遍。 */
    let klineBaseCache = null;
    let klineCandlesSeq = 0;
    const klineCandlesIds = new WeakMap();
    /** 给一批 K 线一个稳定编号：换数据时基准层缓存自动失效 */
    function candlesId(candles) {
      let id = klineCandlesIds.get(candles);
      if (!id) {
        id = ++klineCandlesSeq;
        klineCandlesIds.set(candles, id);
      }
      return id;
    }

    function drawChart(canvas, candles, opts) {
      const { width, height, dpr, hover, cost = null, shares = 0 } = opts;
      // 价格小数位跟着标的走（ETF 三位），画布里的刻度/读数块也统一用这个 code
      const code = opts.code || '';
      const sub = opts.sub && SUB_DEFS[opts.sub] ? opts.sub : 'none';
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const padL = 8;
      const padR = 52;
      // 顶上留出均线读数条的高度，K 线不会从读数条底下穿出来
      const padT = 26;
      const axisH = 16;
      const gap = 6;
      // 副图（MACD/KDJ/RSI）占一条 20% 的横带；开了副图就把成交量压窄一点，
      // 主图高度最后再兜一个下限，免得小窗口里 K 线被挤成一条缝
      const subH = sub === 'none' ? 0 : Math.max(46, Math.round(height * 0.2));
      const volH = Math.round(Math.min(height * 0.2, (height - padT - axisH - subH - gap * 2) * 0.28));
      const priceH = Math.max(60, height - padT - volH - axisH - gap - (subH ? subH + gap : 0));
      const plotW = Math.max(10, width - padL - padR);
      // 成交量带和副图带的顶边：两者都跟主图共用横轴，必须按同一套算术算出来
      const volTopY = padT + priceH + gap;
      const subTop = subH ? volTopY + volH + gap : 0;

      if (!candles.length) {
        opts.stateRef.current.layout = null;
        return;
      }

      // 框选区间：只画选中的那一段。均线仍按整段数据算再切片，否则选区左端会缺一截均线。
      const view = opts.view || null;
      let viewStart = 0;
      let shown = candles;
      if (view && candles.length) {
        viewStart = Math.max(0, Math.min(Math.round(view.start) || 0, candles.length - 1));
        const viewEnd = Math.max(viewStart, Math.min(Math.round(view.end) || 0, candles.length - 1));
        shown = candles.slice(viewStart, viewEnd + 1);
      }
      // 光标索引换算到「选区里的第几根」，选区间外/选区外的光标不画
      const hov = hover && hover.i >= viewStart && hover.i < viewStart + shown.length
        ? { ...hover, i: hover.i - viewStart }
        : null;

      const cs = getComputedStyle(canvas);
      const up = (cs.getPropertyValue('--dst-up') || '#e5484d').trim();
      const down = (cs.getPropertyValue('--dst-down') || '#0f9d6e').trim();
      const grid = 'rgba(128,138,152,.22)';
      const dim = 'rgba(128,138,152,.9)';
      const costColor = (cs.getPropertyValue('--dst-cost') || '#6b5ce7').trim();

      let hi = -Infinity;
      let lo = Infinity;
      for (const c of shown) {
        if (c.high > hi) hi = c.high;
        if (c.low < lo) lo = c.low;
      }
      const mas = MA_DEFS.map((m) => ({
        ...m,
        data: computeMA(candles, m.n).slice(viewStart, viewStart + shown.length),
      }));
      for (const m of mas) {
        for (const v of m.data) {
          if (v === null) continue;
          if (v > hi) hi = v;
          if (v < lo) lo = v;
        }
      }
      if (!Number.isFinite(hi) || !Number.isFinite(lo)) return;

      // 成本线：落在 K 线附近（±30% 幅度内）就把它纳入纵轴范围，保证看得见；
      // 离得太远就贴边显示，免得为了画一根线把 K 线压成一条缝
      const costNum = Number(cost) > 0 ? Number(cost) : 0;
      let costClamped = null;
      if (costNum) {
        const span = hi - lo || Math.abs(hi) * 0.02 || 1;
        if (costNum >= lo - span * 0.3 && costNum <= hi + span * 0.3) {
          if (costNum > hi) hi = costNum;
          if (costNum < lo) lo = costNum;
        } else {
          costClamped = costNum > hi ? 'above' : 'below';
        }
      }

      const pad = (hi - lo) * 0.06 || Math.abs(hi) * 0.02 || 1;
      hi += pad;
      lo -= pad;

      const yOf = (p) => padT + priceH - ((p - lo) / (hi - lo)) * priceH;
      const cw = plotW / shown.length;

      // 均线数值贴右轴：先算好每条均线当前（光标那天）的价位和标签位置，
      // 挨太近就按 13px 逐条错开，错到图外就丢掉——宁可少贴一个也不要糊成一团。
      // 价格刻度如果被标签压住就不画那个刻度，免得两排数字叠在一起。
      // 宽度留到悬停层用真 ctx 量：基准层是离屏缓存的，量出来的宽度不能带进来。
      const makePills = (maIdx) => {
        const out = [];
        const raw = [];
        for (const m of mas) {
          const v = m.data[maIdx];
          if (v === null || v === undefined || !Number.isFinite(v)) continue;
          raw.push({ color: m.color, v, y: yOf(v), label: fmtPrice(v, code) });
        }
        raw.sort((a, b) => a.y - b.y);
        let lastPillY = padT - 99;
        for (const p of raw) {
          const y = Math.max(p.y, lastPillY + 13);
          if (y > padT + priceH + 4) continue;
          lastPillY = y;
          out.push({ ...p, y });
        }
        return out;
      };
      // 基准层（静态缓存）按最后一根算刻度避让；悬停层按光标那根画数值块
      const maPillsBase = makePills(shown.length - 1);
      const maPills = makePills(hov && shown[hov.i] ? hov.i : shown.length - 1);

      /* 基准层：网格 / 成交量 / 副图曲线 / K 线 / 均线 / 成本线 / 日期轴。
         这一层跟鼠标位置无关，画一次缓存到离屏 canvas，光标移动时直接 drawImage。 */
      const paintBase = (bx) => {
        // 网格 + 价格刻度
        bx.font = '10px system-ui,sans-serif';
        bx.textBaseline = 'middle';
        bx.textAlign = 'left';
        bx.strokeStyle = grid;
        bx.lineWidth = 1;
        for (let g = 0; g <= 4; g++) {
          const y = padT + (priceH * g) / 4;
          bx.beginPath();
          bx.moveTo(padL, y);
          bx.lineTo(padL + plotW, y);
          bx.stroke();
          if (maPillsBase.some((p) => Math.abs(p.y - y) < 8)) continue;
          bx.fillStyle = dim;
          bx.fillText(fmtPrice(hi - ((hi - lo) * g) / 4, code), padL + plotW + 5, y);
        }

        // 成交量
        let maxVol = 0;
        for (const c of shown) if (c.volume > maxVol) maxVol = c.volume;
        const volTop = volTopY;
        if (maxVol > 0) {
          for (let i = 0; i < shown.length; i++) {
            const c = shown[i];
            const bh = (c.volume / maxVol) * (volH - 2);
            const x = padL + i * cw;
            bx.fillStyle = c.close >= c.open ? up : down;
            bx.globalAlpha = 0.55;
            bx.fillRect(x + Math.max(0, cw * 0.15), volTop + (volH - 2 - bh), Math.max(1, cw * 0.7), bh);
            bx.globalAlpha = 1;
          }
          bx.fillStyle = dim;
          bx.textAlign = 'left';
          bx.fillText(fmtVol(maxVol), padL + 2, volTop + 6);
        }

        // 副图（MACD / KDJ / RSI）：曲线与参考线属静态，读数条由悬停层画
        if (subH) {
          drawSubPane(bx, {
            def: SUB_DEFS[sub], candles: shown, fullCandles: candles, offset: viewStart,
            padL, plotW, cw,
            subTop, subH, hover: hov, up, down, dim, grid,
            readout: false,
          });
        }

        // K 线
        const bw = Math.max(1, Math.min(cw * 0.72, 22));
        for (let i = 0; i < shown.length; i++) {
          const c = shown[i];
          const x = padL + i * cw + cw / 2;
          const rise = c.close >= c.open;
          const color = rise ? up : down;
          bx.strokeStyle = color;
          bx.fillStyle = color;
          bx.lineWidth = 1;
          bx.beginPath();
          bx.moveTo(Math.round(x) + 0.5, yOf(c.high));
          bx.lineTo(Math.round(x) + 0.5, yOf(c.low));
          bx.stroke();
          const yO = yOf(c.open);
          const yC = yOf(c.close);
          const top = Math.min(yO, yC);
          const bh2 = Math.max(1, Math.abs(yC - yO));
          if (rise) {
            bx.fillStyle = 'transparent';
            bx.fillRect(x - bw / 2, top, bw, bh2);
            bx.strokeRect(x - bw / 2 + 0.5, top + 0.5, bw - 1, Math.max(1, bh2 - 1));
          } else {
            bx.fillRect(x - bw / 2, top, bw, bh2);
          }
        }

        // 均线
        bx.lineWidth = 1.2;
        for (const m of mas) {
          bx.strokeStyle = m.color;
          bx.beginPath();
          let started = false;
          for (let i = 0; i < m.data.length; i++) {
            const v = m.data[i];
            if (v === null) continue;
            const x = padL + i * cw + cw / 2;
            const y = yOf(v);
            if (!started) {
              bx.moveTo(x, y);
              started = true;
            } else bx.lineTo(x, y);
          }
          bx.stroke();
        }

        // 持仓成本线
        if (costNum) {
          const y = costClamped === 'above' ? padT + 1
            : costClamped === 'below' ? padT + priceH - 1
              : yOf(costNum);
          if (y >= padT - 1 && y <= padT + priceH + 1) {
            bx.save();
            bx.strokeStyle = costColor;
            bx.lineWidth = 1.2;
            bx.setLineDash([6, 4]);
            bx.beginPath();
            bx.moveTo(padL, Math.round(y) + 0.5);
            bx.lineTo(padL + plotW, Math.round(y) + 0.5);
            bx.stroke();
            bx.setLineDash([]);
            const arrow = costClamped === 'above' ? ' ↑' : costClamped === 'below' ? ' ↓' : '';
            const label = `成本 ${fmtPrice(costNum, code)}${arrow}`;
            bx.font = '10px system-ui,sans-serif';
            const lw = bx.measureText(label).width + 8;
            bx.fillStyle = costColor;
            // 出轴（贴边）时贴左端画：右端是均线数值块/价格轴，黑块会压上去；
            // 轴内时贴右端画，避开左上角的均线/价格读数浮层
            const lx = costClamped ? padL + 4 : padL + plotW - lw - 6;
            const ly = costClamped === 'above' ? y + 2 : costClamped === 'below' ? y - 2 : y;
            bx.fillRect(lx, ly - 8, lw, 15);
            bx.fillStyle = '#fff';
            bx.textAlign = 'left';
            bx.fillText(label, lx + 4, ly);
            bx.restore();
          }
        }

        // 日期轴
        bx.fillStyle = dim;
        bx.textAlign = 'center';
        const ticks = Math.max(2, Math.min(6, Math.floor(plotW / 90)));
        // 整段跨年时，每年第一根把年份写全 —— 只写「12-20 / 03-15」看不出是哪年
        const yrOf = (d) => String(d == null ? '' : d).slice(0, 4);
        const crossYear = shown.length > 1 && yrOf(shown[0].date) !== yrOf(shown[shown.length - 1].date);
        let seenYear = '';
        for (let t = 0; t <= ticks; t++) {
          const i = Math.round(((shown.length - 1) * t) / ticks);
          const c = shown[i];
          if (!c) continue;
          const x = padL + i * cw + cw / 2;
          const yr = yrOf(c.date);
          let label = String(c.date).slice(5);
          if (crossYear && yr && yr !== seenYear) label = String(c.date).slice(0, 10);
          seenYear = yr;
          bx.fillText(label, Math.min(width - 32, Math.max(32, x)), height - axisH / 2 - 2);
        }
      };

      /* 悬停层：均线数值块 / 副图读数 / 十字光标。每次光标移动只画这一层。 */
      const paintHover = (hx) => {
        // 均线数值贴右轴：一眼看出「这根均线在图上什么高度」
        if (maPills.length) {
          hx.font = '10px system-ui,sans-serif';
          hx.textAlign = 'left';
          hx.textBaseline = 'middle';
          for (const p of maPills) {
            const x = padL + plotW + 1;
            const top = p.y - 6.5;
            const pw = Math.min(padR - 2, hx.measureText(fmtPrice(p.v, code)).width + 10);
            const r = 3;
            hx.globalAlpha = 0.92;
            hx.fillStyle = p.color;
            hx.beginPath();
            hx.moveTo(x + r, top);
            hx.lineTo(x + pw - r, top);
            hx.quadraticCurveTo(x + pw, top, x + pw, top + r);
            hx.lineTo(x + pw, top + 13 - r);
            hx.quadraticCurveTo(x + pw, top + 13, x + pw - r, top + 13);
            hx.lineTo(x + r, top + 13);
            hx.quadraticCurveTo(x, top + 13, x, top + 13 - r);
            hx.lineTo(x, top + r);
            hx.quadraticCurveTo(x, top, x + r, top);
            hx.closePath();
            hx.fill();
            hx.globalAlpha = 1;
            hx.fillStyle = '#fff';
            hx.fillText(fmtPrice(p.v, code), x + 5, p.y);
          }
        }

        // 副图读数条（随光标那根变，所以放悬停层）
        if (subH) {
          drawSubReadout(hx, {
            def: SUB_DEFS[sub], candles: shown, fullCandles: candles, offset: viewStart,
            padL, plotW, cw, subTop, subH, hover: hov, dim,
          });
        }

        // 十字光标
        if (hov && shown[hov.i]) {
          const i = hov.i;
          const x = padL + i * cw + cw / 2;
          hx.save();
          hx.strokeStyle = 'rgba(128,138,152,.75)';
          hx.setLineDash([3, 3]);
          hx.beginPath();
          hx.moveTo(x, padT);
          hx.lineTo(x, subH ? subTop + subH : padT + priceH);
          hx.stroke();
          if (hov.y > padT && hov.y < padT + priceH) {
            const p = hi - ((hov.y - padT) / priceH) * (hi - lo);
            hx.beginPath();
            hx.moveTo(padL, hov.y);
            hx.lineTo(padL + plotW, hov.y);
            hx.stroke();
            hx.setLineDash([]);
            hx.fillStyle = 'rgba(128,138,152,.9)';
            hx.fillRect(padL + plotW + 1, hov.y - 7, padR - 3, 14);
            hx.fillStyle = '#fff';
            hx.textAlign = 'left';
            hx.textBaseline = 'middle';
            hx.fillText(fmtPrice(p, code), padL + plotW + 5, hov.y);

            // 光标价位对应的持仓盈亏——"如果在这个价位，我是赚还是亏"
            if (costNum && Number(shares) > 0) {
              const pnl = (p - costNum) * Number(shares);
              const pct = costNum > 0 ? ((p - costNum) / costNum) * 100 : 0;
              const txt = `${pnl >= 0 ? '+' : '-'}${fmtMoney(Math.abs(pnl))} ${pct >= 0 ? '+' : ''}${nf(pct, 2)}%`;
              hx.font = '10px system-ui,sans-serif';
              const tw = hx.measureText(txt).width + 8;
              const by = hov.y + 18 < padT + priceH ? hov.y + 18 : hov.y - 18;
              hx.fillStyle = pnl >= 0 ? up : down;
              hx.fillRect(padL + 4, by - 8, tw, 15);
              hx.fillStyle = '#fff';
              hx.textAlign = 'left';
              hx.fillText(txt, padL + 8, by);
            }
          }
          // 成交量读数：光标那根的成交量，贴在柱子顶上（东财分时同款）
          {
            const c = shown[i];
            if (c && c.volume != null) {
              let maxVol2 = 0;
              for (const cc of shown) if (cc.volume > maxVol2) maxVol2 = cc.volume;
              const bh = maxVol2 > 0 ? (c.volume / maxVol2) * (volH - 2) : 0;
              const vy = volTopY + (volH - 2 - bh);
              const vtxt = fmtVol(c.volume);
              hx.font = '10px system-ui,sans-serif';
              hx.textBaseline = 'middle';
              const vtw = hx.measureText(vtxt).width + 8;
              let vx = x + 6;
              if (vx + vtw > padL + plotW) vx = Math.max(padL, x - vtw - 6);
              const vy0 = Math.max(volTopY + 1, vy - 14);
              hx.fillStyle = 'rgba(128,138,152,.9)';
              hx.fillRect(vx, vy0, vtw, 14);
              hx.fillStyle = '#fff';
              hx.textAlign = 'left';
              hx.fillText(vtxt, vx + 4, vy0 + 7);
            }
          }
          hx.restore();
        }
      };

      // 基准层命中判定：数据/尺寸/副图/区间/成本/股数任一变化才重画
      const pxW = Math.max(1, Math.floor(width * dpr));
      const pxH = Math.max(1, Math.floor(height * dpr));
      const baseKey = [
        candlesId(candles), pxW, pxH, sub, viewStart, shown.length,
        costNum, Number(shares) || 0,
      ].join('|');
      let base = klineBaseCache;
      if (!base || base.key !== baseKey) {
        const off = document.createElement('canvas');
        off.width = pxW;
        off.height = pxH;
        const octx = off.getContext('2d');
        if (!octx) return;
        octx.setTransform(dpr, 0, 0, dpr, 0, 0);
        octx.clearRect(0, 0, width, height);
        paintBase(octx);
        base = { key: baseKey, canvas: off };
        klineBaseCache = base;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      // 基准层整张贴上，再叠悬停层——光标移动时这里只有 1 次 drawImage
      ctx.drawImage(base.canvas, 0, 0, width, height);
      paintHover(ctx);

      opts.stateRef.current.layout = {
        padL, cw, priceH, padT, hi, lo,
        // 框选区间时把「选区从整段的第几根开始、一共几根」也带上，鼠标位置才能换算回整段索引
        start: viewStart, count: shown.length,
      };
    }

    /**
     * 画副图（MACD / KDJ / RSI）。
     *
     * 横轴跟主图完全对齐（同一个 padL / cw），纵轴各自自适应：
     * MACD 以 0 轴上下对称，KDJ/RSI 固定 0~100 并画 20/50/80（RSI 30/70）参考线。
     * KDJ 的 J 值会跑出 0~100，所以整段画在 clip 里，宁可截断也不能画到图外去。
     */
    /** 把「按整段算出来的指标序列」切出当前显示的那一段（框选放大时用） */
    function sliceSeries(built, offset, count) {
      if (!offset) return built;
      const out = {};
      for (const k of Object.keys(built)) {
        const arr = built[k];
        out[k] = Array.isArray(arr) ? arr.slice(offset, offset + count) : arr;
      }
      return out;
    }

    function drawSubPane(ctx, o) {
      const { def, candles, padL, plotW, cw, subTop, subH, hover, up, down, dim, grid } = o;
      // 指标按整段数据算（缓存命中率高），再切出当前显示的那一段。
      // 直接按切片后的数组算的话，每次重绘都是一个新数组，缓存永远打不中。
      const full = o.fullCandles || candles;
      const off = Number.isFinite(o.offset) ? o.offset : 0;
      const series = sliceSeries(def.build(full), off, candles.length);
      const idx = hover && candles[hover.i] ? hover.i : candles.length - 1;
      const isMacd = def.label === 'MACD';

      let hi = 0;
      let lo = 0;
      if (isMacd) {
        for (const s of def.series) {
          for (const v of series[s.key] || []) {
            if (v == null || !Number.isFinite(v)) continue;
            if (v > hi) hi = v;
            if (v < lo) lo = v;
          }
        }
        const pad = (hi - lo) * 0.1 || Math.abs(hi) * 0.05 || 0.01;
        hi += pad;
        lo -= pad;
      } else {
        // KDJ 的 J 会跑出 0~100（J = 3K - 2D），RSI 也偶尔越界。
        // 固定按 0~100 画就会在上下边缘被裁掉一段，看着像画不完，
        // 所以真实极值超出去时把纵轴撑开，没超出去仍按 0~100 画。
        let mx = 100;
        let mn = 0;
        for (const s of def.series) {
          for (const v of series[s.key] || []) {
            if (v == null || !Number.isFinite(v)) continue;
            if (v > mx) mx = v;
            if (v < mn) mn = v;
          }
        }
        if (mx > 100 || mn < 0) {
          const pad = (mx - mn) * 0.04 || 1;
          hi = mx + pad;
          lo = mn - pad;
        } else {
          hi = 100;
          lo = 0;
        }
      }
      const span = hi - lo || 1;
      // 顶部留一条读数带，曲线只在下半段画，读数不会被 K/D/J 穿过
      const bandH = 13;
      const plotTop = subTop + bandH;
      const plotH = Math.max(8, subH - bandH);
      const yOf = (v) => plotTop + plotH - ((v - lo) / span) * plotH;

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, subTop, plotW, subH);
      ctx.clip();

      // 读数带和曲线区之间的分隔线（画在曲线区顶上，读数带里不落任何线）
      ctx.strokeStyle = grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, Math.round(plotTop) + 0.5);
      ctx.lineTo(padL + plotW, Math.round(plotTop) + 0.5);
      ctx.stroke();
      const refs = (isMacd ? [0] : def.label === 'KDJ' ? [20, 50, 80] : [30, 70])
        .filter((r) => r >= lo && r <= hi);
      for (const r of refs) {
        const y = Math.round(yOf(r)) + 0.5;
        ctx.setLineDash(r === 50 || r === 0 ? [] : [3, 3]);
        ctx.globalAlpha = 0.5;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      ctx.setLineDash([]);

      // MACD 的柱子先画，折线压在上面
      if (isMacd) {
        const bars = series.macd || [];
        const bw = Math.max(1, Math.min(cw * 0.5, 6));
        const zeroY = yOf(0);
        for (let i = 0; i < candles.length; i++) {
          const v = bars[i];
          if (v == null || !Number.isFinite(v)) continue;
          const y = yOf(v);
          ctx.fillStyle = v >= 0 ? up : down;
          ctx.globalAlpha = 0.5;
          ctx.fillRect(padL + i * cw + cw / 2 - bw / 2, Math.min(y, zeroY), bw, Math.max(1, Math.abs(y - zeroY)));
          ctx.globalAlpha = 1;
        }
      }

      // 折线
      ctx.lineWidth = 1.2;
      for (const s of def.series) {
        if (s.bar) continue;
        const data = series[s.key] || [];
        ctx.strokeStyle = s.color;
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < candles.length; i++) {
          const v = data[i];
          if (v == null || !Number.isFinite(v)) { started = false; continue; }
          const x = padL + i * cw + cw / 2;
          const y = yOf(v);
          if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }

      // 读数条：独占副图顶部那条 13px 的带子，曲线从带子底下开始画，
      // 所以不会出现线穿字、或者读数被裁成半截。
      // 读数随光标变化 → 由悬停层单独画（o.readout === false 时这里跳过）
      if (o.readout !== false) {
        drawSubReadout(ctx, {
          def, candles, fullCandles: full, offset: off,
          padL, plotW, cw, subTop, subH, hover, dim,
        });
      }
      ctx.restore();
    }

    /** 副图读数条单独成一个函数：基准层只画曲线，读数交给悬停层，免得每次动鼠标重算整条曲线 */
    function drawSubReadout(ctx, o) {
      const { def, candles, padL, plotW, subTop, subH, hover, dim } = o;
      const full = o.fullCandles || candles;
      const off = Number.isFinite(o.offset) ? o.offset : 0;
      const series = sliceSeries(def.build(full), off, candles.length);
      const idx = hover && candles[hover.i] ? hover.i : candles.length - 1;
      const isMacd = def.label === 'MACD';

      const bandH = 13;
      ctx.font = '10px system-ui,sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const limitX = padL + plotW;
      let tx = padL + 2;
      const ty = subTop + bandH / 2 + 1;
      ctx.fillStyle = dim;
      ctx.fillText(def.title, tx, ty);
      tx += ctx.measureText(def.title).width + 8;
      for (const s of def.series) {
        const v = (series[s.key] || [])[idx];
        const txt = `${s.label} ${v == null || !Number.isFinite(v) ? '--' : (isMacd ? fmtSigned(v, 3) : nf(v, 2))}`;
        // 窄图里最后一项可能放不下，放不下就不画，别让它被裁掉一半
        if (tx + ctx.measureText(txt).width > limitX) break;
        ctx.fillStyle = s.color;
        ctx.fillText(txt, tx, ty);
        tx += ctx.measureText(txt).width + 8;
      }
    }

