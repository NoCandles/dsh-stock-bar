/* ==== src/client/50-views.js —— 由 scripts/build-client.mjs 拼接，改这里而不是 lib/client.js ==== */
    /* ============================================================ *
     * 分时图（canvas 手绘）
     * ============================================================ */

    /* 组合净值曲线：一天一个点，画的是浮动盈亏率。
       持仓页里折叠着，不展开就完全不发请求。 */
    function drawEquity(canvas, snaps, opts) {
      const ctx = canvas.getContext('2d');
      if (!ctx || !snaps || snaps.length < 2) return;
      const { width, height, dpr } = opts;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const padL = 42;
      const padR = 12;
      const padT = 10;
      const padB = 18;
      const plotW = Math.max(10, width - padL - padR);
      const plotH = Math.max(10, height - padT - padB);
      const vals = snaps.map((s) => Number(s.pnlPct) || 0);
      let hi = Math.max(0, ...vals);
      let lo = Math.min(0, ...vals);
      if (hi === lo) { hi += 1; lo -= 1; }
      const pad = (hi - lo) * 0.14;
      const top = hi + pad;
      const bot = lo - pad;
      const yOf = (v) => padT + plotH - ((v - bot) / (top - bot)) * plotH;
      const xOf = (i) => padL + (plotW * i) / Math.max(1, snaps.length - 1);

      // 0 轴
      const zeroY = yOf(0);
      ctx.strokeStyle = 'rgba(128,128,128,.45)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(padL, zeroY);
      ctx.lineTo(padL + plotW, zeroY);
      ctx.stroke();
      ctx.setLineDash([]);

      const lastVal = vals[vals.length - 1];
      const chg = lastVal - vals[0];
      const color = chg >= 0 ? '#e5484d' : '#0f9d6e';

      // 面积
      const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      grad.addColorStop(0, chg >= 0 ? 'rgba(229,72,77,.22)' : 'rgba(15,157,110,.22)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.beginPath();
      ctx.moveTo(xOf(0), yOf(vals[0]));
      for (let i = 1; i < vals.length; i++) ctx.lineTo(xOf(i), yOf(vals[i]));
      ctx.lineTo(xOf(vals.length - 1), padT + plotH);
      ctx.lineTo(xOf(0), padT + plotH);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      // 折线
      ctx.beginPath();
      ctx.moveTo(xOf(0), yOf(vals[0]));
      for (let i = 1; i < vals.length; i++) ctx.lineTo(xOf(i), yOf(vals[i]));
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // 末点
      ctx.beginPath();
      ctx.arc(xOf(vals.length - 1), yOf(lastVal), 2.4, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();

      // 轴标签：上下界百分比 + 起止日期
      ctx.font = '10px system-ui,sans-serif';
      ctx.fillStyle = 'rgba(128,128,128,.95)';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${nf(hi, 1)}%`, padL - 6, yOf(hi));
      ctx.fillText(`${nf(lo, 1)}%`, padL - 6, yOf(lo));
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(String(snaps[0].date || '').slice(5), padL, padT + plotH + 5);
      ctx.textAlign = 'right';
      ctx.fillText(String(snaps[snaps.length - 1].date || '').slice(5), padL + plotW, padT + plotH + 5);
    }

    function EquityCard({ refreshKey }) {
      const [open, setOpen] = useState(false);
      const [snaps, setSnaps] = useState(null);
      const [error, setError] = useState(null);
      const [width, setWidth] = useState(680);
      const wrapRef = useRef(null);
      const canvasRef = useRef(null);
      const height = 140;

      useEffect(() => {
        if (!open) return undefined;
        let alive = true;
        api('/equity?limit=120')
          .then((d) => {
            if (!alive) return;
            setSnaps(Array.isArray(d && d.snapshots) ? d.snapshots : []);
            setError(null);
          })
          .catch((err) => { if (alive) setError(err && err.message ? err.message : String(err)); });
        return () => { alive = false; };
      }, [open, refreshKey]);

      useEffect(() => {
        if (!open) return undefined;
        const el = wrapRef.current;
        if (!el || typeof ResizeObserver === 'undefined') return undefined;
        const ro = new ResizeObserver(() => setWidth(el.clientWidth || 680));
        ro.observe(el);
        setWidth(el.clientWidth || 680);
        return () => ro.disconnect();
      }, [open]);

      useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas || !open || !snaps || snaps.length < 2) return;
        const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
        canvas.width = Math.max(1, Math.floor(width * dpr));
        canvas.height = Math.max(1, Math.floor(height * dpr));
        canvas.style.width = `${width}px`;
        drawEquity(canvas, snaps, { width, height, dpr });
      }, [snaps, width, open]);

      const list = snaps || [];
      const first = list[0];
      const last = list[list.length - 1];
      const span = first && last ? (Number(last.pnlPct) || 0) - (Number(first.pnlPct) || 0) : null;
      let drawdown = 0;
      let peak = -Infinity;
      for (const s of list) {
        const v = Number(s.pnlPct) || 0;
        if (v > peak) peak = v;
        const d = peak - v;
        if (d > drawdown) drawdown = d;
      }

      const clearAll = async () => {
        try {
          const d = await post('/equity/clear', {});
          if (d && d.ok === false) throw new Error(d.error || '清空失败');
          setSnaps([]);
          setError(null);
        } catch (err) {
          setError(err && err.message ? err.message : String(err));
        }
      };

      return h('div', { className: 'dst-equity', ref: wrapRef },
        h('div', { className: 'dst-row', style: { margin: '6px 0 4px' } },
          h('button', {
            className: `dst-btn ${open ? 'dst-on' : ''}`,
            title: '展开/收起收益曲线',
            onClick: () => setOpen((v) => !v),
          }, open && list.length ? `收益曲线 (${list.length} 天)` : '收益曲线'),
          open
            ? h('span', { className: 'dst-muted' }, '每天一个点，用浮动盈亏率画，剔除加仓造成的跳变')
            : h('span', { className: 'dst-muted' }, '按天记净值，看组合整体的走势'),
        ),
        open
          ? h('div', { className: 'dst-equity-body' },
              error
                ? h('div', { className: 'dst-empty' }, error)
                : !list.length
                  ? h('div', { className: 'dst-empty' }, '还没有净值记录。交易时段打开就会开始记，一天一个点。')
                  : [
                      h('div', { className: 'dst-row dst-equity-sum' },
                        h('span', { className: 'dst-muted' }, `共 ${list.length} 天`),
                        span != null
                          ? h('span', { className: dirClass(span) }, `区间 ${fmtSigned(span)}%`)
                          : null,
                        h('span', { className: 'dst-muted' }, `最大回撤 ${nf(drawdown, 1)}%`),
                        last
                          ? h('span', { className: dirClass(last.pnlPct) }, `当前 ${fmtPct(last.pnlPct)}`)
                          : null,
                        h('span', { className: 'dst-spacer' }),
                        h('button', {
                          className: 'dst-btn-ghost', title: '清空净值历史',
                          onClick: clearAll,
                        }, '清空'),
                      ),
                      list.length >= 2
                        ? h('div', { className: 'dst-kline-plot' },
                            h('canvas', { ref: canvasRef, style: { height: `${height}px` } }))
                        : h('div', { className: 'dst-empty' }, '至少要两天的记录才能画曲线，明天再看。'),
                    ]
            )
          : null,
      );
    }

    /* ---------------- 分时图的时间轴 ----------------
     * 分时图的横轴不是「第几个点」，而是「今天第几个交易分钟」。A 股每天两段
     * 09:30–11:30、13:00–15:00，各 120 分钟；午休不占宽度（11:30 和 13:00 画在同一处，
     * 和东财分时图一样）。这样开盘后曲线从左往右长、右边留着当天剩下的时间，
     * 而不是每来一个点就把整条曲线重新挤一遍。
     */
    const TREND_SLOTS = 240; // 一个交易日的分钟槽数
    const TREND_OPEN = 9 * 60 + 30;
    const TREND_NOON = 11 * 60 + 30;
    const TREND_AFTERNOON = 13 * 60;
    const TREND_CLOSE = 15 * 60;
    // 单日刻度的固定标签（槽位 0 / 60 / 120 / 180 / 240）
    const TREND_TICKS = ['9:30', '10:30', '11:30/13:00', '14:00', '15:00'];
    // 纵轴幅度吸附档位：1/4 格取整到这些「好看的刻度」，轴缘是 ±8.00% / ±3.00% 这类数字；
    // 当天逼近涨跌停时（±9.9% 级别）自然吸到 ±10.00%，和直觉一致
    const TREND_STEP_LADDER = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5, 8, 10, 15, 20, 30];
    function niceTrendStep(x) {
      for (const s of TREND_STEP_LADDER) if (s >= x - 1e-9) return s;
      return Math.ceil(x);
    }

    /** "2026-11-24 09:30" / "09:30" / "09:30:00" -> 当天第几分钟 */
    function trendMinuteOf(time) {
      const m = /(\d{1,2}):(\d{2})/.exec(String(time || ''));
      if (!m) return null;
      const h = Number(m[1]);
      const mi = Number(m[2]);
      if (!Number.isFinite(h) || !Number.isFinite(mi)) return null;
      return h * 60 + mi;
    }

    /** 当天第几分钟 -> 分钟槽（0..240，午休折叠） */
    function trendSlotOf(time) {
      const min = trendMinuteOf(time);
      if (min == null) return null;
      if (min <= TREND_OPEN) return 0;
      if (min <= TREND_NOON) return min - TREND_OPEN;
      if (min < TREND_AFTERNOON) return TREND_NOON - TREND_OPEN; // 午休里的点贴到折点
      if (min <= TREND_CLOSE) return (TREND_NOON - TREND_OPEN) + (min - TREND_AFTERNOON);
      return TREND_SLOTS; // 盘后（15:00 之后）夹到收盘
    }

    /** 时间里的 HH:MM，取不到就原样返回 */
    function trendHm(time) {
      const m = /(\d{1,2}):(\d{2})/.exec(String(time || ''));
      return m ? `${String(Number(m[1])).padStart(2, '0')}:${m[2]}` : String(time || '');
    }

    /** 时间里的 MM-DD（多日分时的日分隔用） */
    function trendDay(time) {
      const m = /(\d{4})-(\d{2})-(\d{2})/.exec(String(time || ''));
      return m ? `${m[2]}-${m[3]}` : '';
    }

    /**
     * 把一串分时点摊成「连续槽位」：返回每点的槽、跨了几天、总槽数。
     * 多日数据是一天接一天拼起来的，时间从 15:00 跳回 09:30 就认为换了一天
     * （午休 11:30 -> 13:00 是往前跳，不会被误判）。
     */
    function trendLayout(points) {
      const days = [];
      const slots = [];
      let dayIdx = 0;
      let dayKey = '';
      let prevMin = null;
      for (const p of points) {
        const min = trendMinuteOf(p.time);
        if (prevMin != null && min != null && min < prevMin - 60) dayIdx += 1;
        // 带日期时优先用日期判天，跨月/跨年也不会串
        const key = /^\s*\d{4}-\d{2}-\d{2}/.test(String(p.time || '')) ? trendDay(p.time) : '';
        if (key && dayKey && key !== dayKey) dayIdx = Math.max(dayIdx, days.length);
        if (key) dayKey = key;
        if (!days[dayIdx]) days[dayIdx] = { index: dayIdx, label: key || '' };
        const slot = trendSlotOf(p.time);
        slots.push(dayIdx * TREND_SLOTS + (slot == null ? 0 : slot));
        if (min != null) prevMin = min;
      }
      const dayCount = Math.max(1, days.length);
      return { slots, dayCount, total: dayCount * TREND_SLOTS, days };
    }

    /** 槽位数组是单调不减的，二分找离 target 最近的下标 */
    function nearestSlotIndex(slots, target) {
      if (!slots || !slots.length) return -1;
      if (target <= slots[0]) return 0;
      const lastIdx = slots.length - 1;
      if (target >= slots[lastIdx]) return lastIdx;
      let lo = 0;
      let hi = lastIdx;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (slots[mid] < target) lo = mid + 1; else hi = mid;
      }
      // lo 是第一个 >= target 的位置，和它前一个比谁更近
      const prevIdx = Math.max(0, lo - 1);
      const dPrev = Math.abs(slots[prevIdx] - target);
      const dNext = Math.abs(slots[lo] - target);
      return dPrev <= dNext ? prevIdx : lo;
    }

    /** 悬停读数里的时间：多日分时带日期，单日只给 HH:MM */
    function trendStamp(time, multiDay) {
      const hm = trendHm(time);
      const d = trendDay(time);
      return d && multiDay ? `${d} ${hm}` : hm;
    }

    function TrendChart({ data, height = 300, title, cost = null, shares = 0, code = '', name = '', symbol = '' }) {
      const wrapRef = useRef(null);
      const canvasRef = useRef(null);
      const [width, setWidth] = useState(720);
      const [hover, setHover] = useState(null);
      const stateRef = useRef({ layout: null });

      useEffect(() => {
        const el = wrapRef.current;
        if (!el || typeof ResizeObserver === 'undefined') return undefined;
        const ro = new ResizeObserver(() => setWidth(el.clientWidth || 720));
        ro.observe(el);
        setWidth(el.clientWidth || 720);
        return () => ro.disconnect();
      }, []);

      const points = (data && data.points) || [];

      useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
        canvas.width = Math.max(1, Math.floor(width * dpr));
        canvas.height = Math.max(1, Math.floor(height * dpr));
        drawTrend(canvas, data, { width, height, dpr, hover, stateRef, cost, shares, code, name, symbol });
      }, [data, width, height, hover, cost, shares, code, name, symbol]);

      const handleMove = (e) => {
        const layout = stateRef.current.layout;
        if (!layout || !points.length || !layout.slots) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const slot = ((x - layout.padL) / layout.plotW) * layout.total;
        const i = nearestSlotIndex(layout.slots, slot);
        if (i < 0) return;
        setHover({ i, x, y: e.clientY - rect.top });
      };

      const multiDay = Number(data && data.days) > 1;
      const hovered = hover && points[hover.i] ? points[hover.i] : null;
      const prev = data ? data.prevClose : null;
      const hoverPct = hovered && prev ? ((hovered.price - prev) / prev) * 100 : null;

      // 读数取「光标那天」或「最新一个点」，别让均价只在悬停时才有数
      const last = points.length ? points[points.length - 1] : null;
      const readAt = hovered || last;
      const readPct = readAt && prev ? ((readAt.price - prev) / prev) * 100 : null;

      return h('div', { className: 'dst-kline', ref: wrapRef },
        h('div', { className: 'dst-kline-head' },
          h('span', { className: 'dst-kline-title' }, title || '分时'),
          hovered
            ? h('span', { className: dirClass(hoverPct) },
                `${trendStamp(hovered.time, multiDay)}  ${fmtPrice(hovered.price, code)}  ${fmtPct(hoverPct)}  均${fmtPrice(hovered.avg, code)}`
                + (hovered.volume != null ? `  量${fmtVol(hovered.volume)}` : ''))
            : h('span', { className: 'dst-muted' },
                prev ? `昨收 ${fmtPrice(prev, code)}　${data.days > 1 ? `${data.days}日` : '今日'}` : ''),
          h('span', { className: 'dst-spacer' }),
          data && data.provider ? h('span', { className: 'dst-muted' }, data.provider) : null,
        ),
        // 画布 + 浮在左上角的价格/均价读数（跟 K 线均线读数一个位置、一套样式）
        h('div', { className: 'dst-kline-plot' },
          h('canvas', {
            ref: canvasRef,
            style: { height: `${height}px` },
            onMouseMove: handleMove,
            onMouseLeave: () => setHover(null),
          }),
          h('div', { className: 'dst-legend dst-legend-float' },
            h('span', { className: 'dst-legend-item',
              title: `现价${hovered ? `（${trendStamp(hovered.time, multiDay)}）` : '（最新）'}` },
              h('i', { style: { background: readPct != null && readPct < 0 ? 'var(--dst-down)' : 'var(--dst-up)' } }),
              '价格',
              h('b', { className: `dst-legend-val ${readPct != null ? dirClass(readPct) : ''}` },
                readAt ? fmtPrice(readAt.price, code) : '--')),
            h('span', { className: 'dst-legend-item',
              title: `均价${hovered ? `（${trendStamp(hovered.time, multiDay)}）` : '（最新）'}` },
              h('i', { style: { background: '#e8b339' } }),
              '均价',
              h('b', { className: 'dst-legend-val', style: { color: '#e8b339' } },
                readAt ? fmtPrice(readAt.avg, code) : '--')),
            hovered ? h('span', { className: 'dst-muted dst-legend-when' }, `← ${trendStamp(hovered.time, multiDay)}`) : null,
          ),
        ),
        points.length ? null : h('div', { className: 'dst-empty' }, '暂无分时数据'),
      );
    }

    function drawTrend(canvas, data, opts) {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const { width, height, dpr, hover, stateRef, cost = null, shares = 0, code = '', name = '', symbol = '' } = opts;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const points = (data && data.points) || [];
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(canvas) : null;
      const cssVar = (name, fallback) => {
        const v = style ? style.getPropertyValue(name) : '';
        return (v && v.trim()) || fallback;
      };
      const UP = cssVar('--dst-up', '#e5484d');
      const DOWN = cssVar('--dst-down', '#0f9d6e');
      const FG = cssVar('--dst-flat', '#8b949e');
      const GRID = cssVar('--dst-grid', 'rgba(128,138,152,.16)');

      const padL = 8;
      const padR = 58;
      // 顶部留出「价格/均价」浮层的高度，曲线不会从读数条底下穿出来
      const padT = 26;
      const gapV = 10;
      const volH = Math.max(30, Math.round((height - padT) * 0.2));
      const priceH = height - padT - volH - gapV;
      const plotW = Math.max(10, width - padL - padR);

      if (!points.length) {
        ctx.fillStyle = FG;
        ctx.font = '12px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('暂无分时数据', width / 2, height / 2);
        stateRef.current.layout = null;
        return;
      }

      const prev = Number(data.prevClose) || Number(points[0].price) || 1;
      let hi = prev;
      let lo = prev;
      for (const p of points) {
        hi = Math.max(hi, p.price, p.avg || p.price);
        lo = Math.min(lo, p.price, p.avg || p.price);
      }
      // 以昨收为中心做对称区间 —— 分时图的惯例，0% 线在正中间。
      // 纵轴一律按当日实际波幅自适应（东财 App 同款）：涨多少跌多少，曲线就占大头。
      // 曾经两版极端都不对——写死 ±100% 时小波动看不见，锚定 ±10% 涨跌停后
      // 小涨小跌的日子（±1% 级别）整条曲线又被压成一条横线，同样看不出趋势。
      // 指数、港美股、多日分时本来就自适应；现在个股/ETF 当日也统一自适应。
      // 幅度先留 20% 余量再吸附到好看档位（东财同款：顶格刻度永远在当日最高价上方，
      // 「价格没到也要把最高这格显示出来」——当日偏离 7.46% 时轴缘是 ±10.00%）。
      // 成本价不再画进分时图（用户要求：成本线只在 K 线里展示），
      // 所以也不再为「让成本线看得见」去撑开纵轴 —— 分时纵轴只服务当天走势。
      const costNum = Number(cost) > 0 ? Number(cost) : 0;
      let spanPct = Math.max(hi - prev, prev - lo, prev * 0.002) / prev * 100;
      // 涨跌停带：轴缘封顶在这里（涨停日就是 ±10.00%，不会因为「留 20% 余量再吸附」
      // 吸到 16% 去）；指数/港美股返回 null 就不封顶，也不画那两条参考线。
      // 多日分时是累计涨跌（几天叠起来早超过单日幅度），也不画、不封顶。
      const multiDay = Number(data && data.days) > 1;
      const band = multiDay ? null : limitBandOf(code, name, symbol, prev);
      const limPct = band ? band.pct : 0;
      // 封顶用「实际最高价/最低价」而不是 ±幅度：涨停价四舍五入到分后可能比 prev*1.1 略低，
      // 曲线尖顶会顶出轴外（例如 0.603 → 涨停 0.663，而 prev*1.1 = 0.6633）。
      const needPct = hi > prev || lo < prev
        ? Math.max(((hi - prev) / prev) * 100, ((prev - lo) / prev) * 100)
        : 0;
      const spanFit = niceTrendStep(spanPct * 1.2 / 4) * 4 * prev / 100;
      let span = spanFit;
      if (limPct > 0) {
        const capPct = Math.max(limPct, needPct);
        span = Math.min(spanFit, (capPct * prev) / 100);
      }
      const top = prev + span;
      const bot = prev - span;
      const yOf = (v) => padT + ((top - v) / (top - bot)) * priceH;

      // 网格 + 右侧刻度：第一行是「这个位置对应的价格」，下面一行小字标涨跌幅
      // （用户反馈：光标指到哪儿，直接看到对应今天的什么价，比只写百分比直观）。
      // 按 1/4 步画 9 条线（东财同款密度），波幅小时趋势一眼能看出来
      ctx.textAlign = 'left';
      for (const frac of [1, 0.75, 0.5, 0.25, 0, -0.25, -0.5, -0.75, -1]) {
        const v = prev + span * frac;
        const y = yOf(v);
        ctx.strokeStyle = frac === 0 ? 'rgba(128,138,152,.42)' : GRID;
        ctx.setLineDash(frac === 0 ? [4, 4] : []);
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
        ctx.setLineDash([]);
        // 价格（主）：0% 那行是昨收，边缘是当日最高/最低方向上的对称价
        ctx.font = '11px system-ui, -apple-system, sans-serif';
        ctx.fillStyle = v > prev ? UP : v < prev ? DOWN : FG;
        ctx.fillText(fmtPrice(v, code), padL + plotW + 4, y + 3);
        // 涨跌幅（辅）：随当日实际波幅走（如 ±2.58%）
        ctx.font = '9px system-ui, -apple-system, sans-serif';
        ctx.fillStyle = FG;
        ctx.fillText(fmtPct(((v - prev) / prev) * 100, false), padL + plotW + 4, y + 13);
      }

      /* ---- 横轴：按交易分钟定位，而不是按「第几个点」均分 ----
       * 时间解析不出来（老数据/别的市场）就退回「按点序均分」，不让图变成一条竖线。
       */
      const axis = trendLayout(points);
      const axisOk = points.length > 1 && axis.slots[axis.slots.length - 1] > axis.slots[0];
      const plotSlots = axisOk ? axis.slots : points.map((_, i) => i);
      const plotTotal = axisOk ? axis.total : Math.max(1, points.length - 1);
      const xOf = (i) => padL + (plotW * plotSlots[i]) / plotTotal;

      // 分时段竖向网格：单日在 10:30 / 11:30|13:00 / 14:00，多日在每天的午休折点
      {
        const marks = [];
        if (axisOk && axis.dayCount > 1) {
          for (let d = 0; d < axis.dayCount; d++) marks.push(d * TREND_SLOTS + TREND_SLOTS / 2);
        } else if (axisOk) {
          marks.push(60, 120, 180);
        }
        if (marks.length) {
          ctx.save();
          ctx.strokeStyle = GRID;
          ctx.setLineDash([]);
          ctx.beginPath();
          for (const m of marks) {
            const x = Math.round(padL + (plotW * m) / plotTotal) + 0.5;
            ctx.moveTo(x, padT);
            ctx.lineTo(x, padT + priceH + volH);
          }
          ctx.stroke();
          ctx.restore();
        }
      }

      // 成交量（柱子的 x 和价格线同一个映射，收盘前右边就是空的）
      let maxVol = 0;
      for (const p of points) maxVol = Math.max(maxVol, p.volume || 0);
      const volTop = padT + priceH + gapV;
      const barW = Math.max(0.6, axisOk ? Math.min(14, (plotW / plotTotal) * 0.9) : plotW / Math.max(1, points.length) - 0.6);
      const last = points[points.length - 1].price;
      const line = last >= prev ? UP : DOWN;

      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        const x = xOf(i);
        const hh = maxVol > 0 ? ((p.volume || 0) / maxVol) * (volH - 4) : 0;
        const up = p.price >= prev;
        ctx.fillStyle = up ? UP : DOWN;
        ctx.globalAlpha = 0.5;
        ctx.fillRect(x - barW / 2, volTop + (volH - hh), barW, hh);
      }
      ctx.globalAlpha = 1;

      // 价格线 + 面积
      const grad = ctx.createLinearGradient(0, padT, 0, padT + priceH);
      grad.addColorStop(0, line === UP ? 'rgba(229,72,77,.24)' : 'rgba(15,157,110,.24)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.beginPath();
      ctx.moveTo(xOf(0), yOf(points[0].price));
      for (let i = 1; i < points.length; i++) ctx.lineTo(xOf(i), yOf(points[i].price));
      ctx.lineTo(xOf(points.length - 1), padT + priceH);
      ctx.lineTo(xOf(0), padT + priceH);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(xOf(0), yOf(points[0].price));
      for (let i = 1; i < points.length; i++) ctx.lineTo(xOf(i), yOf(points[i].price));
      ctx.strokeStyle = line;
      ctx.lineWidth = 1.4;
      ctx.stroke();

      // 均价线
      if (points.some((p) => p.avg)) {
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < points.length; i++) {
          if (!points[i].avg) continue;
          const x = xOf(i);
          const y = yOf(points[i].avg);
          if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = '#e8b339';
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      // 现价小圆点：收盘前线头停在「现在」，收盘后贴在 15:00 那条线上
      {
        const xe = xOf(points.length - 1);
        const ye = yOf(last);
        ctx.beginPath();
        ctx.arc(xe, ye, 2.6, 0, Math.PI * 2);
        ctx.fillStyle = line;
        ctx.fill();
      }

      // 时间轴：固定刻度。单日就是 9:30 / 10:30 / 11:30|13:00 / 14:00 / 15:00
      // （午休折掉，所以 11:30 和 13:00 是同一个位置）；多日每天标一个日期。
      ctx.fillStyle = FG;
      ctx.font = '11px system-ui, -apple-system, sans-serif';
      const axisY = padT + priceH + 12;
      if (axisOk && axis.dayCount > 1) {
        ctx.textAlign = 'left';
        for (let d = 0; d < axis.dayCount; d++) {
          const label = (axis.days[d] && axis.days[d].label) || '';
          if (!label) continue;
          ctx.fillText(label, padL + (plotW * (d * TREND_SLOTS)) / plotTotal + 2, axisY);
        }
      } else if (axisOk) {
        for (let k = 0; k < TREND_TICKS.length; k++) {
          const slot = (TREND_SLOTS * k) / (TREND_TICKS.length - 1);
          ctx.textAlign = k === 0 ? 'left' : k === TREND_TICKS.length - 1 ? 'right' : 'center';
          ctx.fillText(TREND_TICKS[k], padL + (plotW * slot) / plotTotal, axisY);
        }
      } else {
        ctx.textAlign = 'center';
        const step = Math.max(1, Math.floor(points.length / 4));
        for (let i = 0; i < points.length; i += step) {
          ctx.fillText(trendHm(points[i].time), xOf(i), axisY);
        }
      }

      // 十字光标
      if (hover && points[hover.i]) {
        const p = points[hover.i];
        const x = xOf(hover.i);
        const y = yOf(p.price);
        ctx.strokeStyle = 'rgba(128,138,152,.7)';
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(x, padT);
        ctx.lineTo(x, padT + priceH + volH);
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(x, y, 3, 0, Math.PI * 2);
        ctx.fillStyle = line;
        ctx.fill();
        ctx.fillStyle = 'rgba(128,138,152,.9)';
        ctx.fillRect(padL + plotW + 1, y - 7, padR - 3, 14);
        ctx.fillStyle = '#fff';
        ctx.textAlign = 'left';
        ctx.fillText(fmtPrice(p.price, code), padL + plotW + 5, y + 4);

        // 成交量读数：光标那一分钟的成交量，贴在柱子顶上（东财分时同款）
        if (p.volume != null) {
          const vh = maxVol > 0 ? ((p.volume || 0) / maxVol) * (volH - 4) : 0;
          const vy = volTop + (volH - vh);
          const vtxt = fmtVol(p.volume);
          ctx.font = '10px system-ui, sans-serif';
          const vtw = ctx.measureText(vtxt).width + 8;
          let vx = x + 6;
          if (vx + vtw > padL + plotW) vx = Math.max(padL, x - vtw - 6);
          const vy0 = Math.max(volTop + 1, vy - 15);
          ctx.fillStyle = 'rgba(128,138,152,.9)';
          ctx.fillRect(vx, vy0, vtw, 14);
          ctx.fillStyle = '#fff';
          ctx.textAlign = 'left';
          ctx.fillText(vtxt, vx + 4, vy0 + 10);
        }

        // 该价位的持仓盈亏
        if (costNum && Number(shares) > 0) {
          const pnl = (p.price - costNum) * Number(shares);
          const pct = ((p.price - costNum) / costNum) * 100;
          const txt = `${pnl >= 0 ? '+' : '-'}${fmtMoney(Math.abs(pnl))} ${pct >= 0 ? '+' : ''}${nf(pct, 2)}%`;
          ctx.font = '10px system-ui, sans-serif';
          const tw = ctx.measureText(txt).width + 8;
          const by = y + 18 < padT + priceH ? y + 18 : y - 18;
          ctx.fillStyle = pnl >= 0 ? UP : DOWN;
          ctx.fillRect(padL + 4, by - 8, tw, 15);
          ctx.fillStyle = '#fff';
          ctx.textAlign = 'left';
          ctx.fillText(txt, padL + 8, by);
        }
      }

      stateRef.current.layout = { padL, plotW, priceH, padT, top, bot, slots: plotSlots, total: plotTotal };
    }

    /* ============================================================ *
     * 五档盘口
     * ============================================================ */

    function OrderBookCard({ symbol, height, code = '' }) {
      const [book, setBook] = useState(null);
      const [error, setError] = useState(null);

      useEffect(() => {
        if (!symbol) return undefined;
        let alive = true;
        const tick = async () => {
          if (typeof document !== 'undefined' && document.hidden) return;
          try {
            const d = await api(`/orderbook?symbol=${encodeURIComponent(symbol)}`);
            if (alive) { setBook(d); setError(null); }
          } catch (err) {
            if (alive) setError(err && err.message ? err.message : String(err));
          }
        };
        tick();
        const id = setInterval(tick, 4000);
        return () => { alive = false; clearInterval(id); };
      }, [symbol]);

      if (error) return h('div', { className: 'dst-book' }, h('div', { className: 'dst-empty' }, error));
      if (!book) return h('div', { className: 'dst-book' }, h('div', { className: 'dst-empty' }, '盘口加载中…'));

      // 宿主返回的 asks[0] 是卖1（最低卖价），bids[0] 是买1（最高买价）。
      // 盘口惯例是「卖5 在最上、卖1 贴近现价」，所以卖盘要倒过来显示。
      const asks = (book.asks || []).slice().reverse();
      const bids = (book.bids || []).slice();
      const maxVol = Math.max(1, ...asks.map((a) => a.volume || 0), ...bids.map((b) => b.volume || 0));
      void height;

      const row = (lvl, kind, i) => h('div', { className: `dst-book-row dst-book-${kind}`, key: `${kind}${i}` },
        h('span', { className: 'dst-book-lv' }, kind === 'ask' ? `卖${asks.length - i}` : `买${i + 1}`),
        h('span', { className: 'dst-book-px' }, fmtPrice(lvl.price, code)),
        h('span', { className: 'dst-book-vol' }, fmtVol(lvl.volume)),
        h('i', { className: 'dst-book-bar', style: { width: `${Math.min(100, ((lvl.volume || 0) / maxVol) * 100)}%` } }),
      );

      // 委比已经是百分数（宿主 providers.js 里就乘过 100 了），这里不能再乘一次。
      // 旧代码写成 `(x * 100).toFixed(2)`，真实 -19.53% 会显示成 -1952.59%。
      const bookRatio = Number.isFinite(Number(book.commissionRatio))
        ? Math.max(-100, Math.min(100, Number(book.commissionRatio)))
        : null;
      const ratioText = bookRatio == null ? '--' : `${bookRatio.toFixed(2)}%`;
      const diff = Number(book.commissionDiff);
      const diffText = Number.isFinite(diff)
        ? `${diff >= 0 ? '+' : '-'}${fmtVol(Math.abs(diff))}`
        : '--';
      const ratioTitle = bookRatio == null
        ? '没有盘口数据，算不出委比'
        : `委比 =（买盘总量 − 卖盘总量）÷ 买卖总量 × 100%\n`
          + `买盘 ${fmtVol(book.bidVolume)} · 卖盘 ${fmtVol(book.askVolume)} · 委差 ${diffText}\n`
          + '正值买盘强（想买的挂单多），负值卖盘强；±100% 只在一边完全没挂单时出现。';

      return h('div', { className: 'dst-book' },
        h('div', { className: 'dst-book-head' },
          h('span', null, '五档盘口'),
          h('span', { className: 'dst-spacer' }),
          h('span', { className: 'dst-muted', title: ratioTitle }, `委比 ${ratioText}`),
        ),
        h('div', { className: 'dst-book-sides' },
          h('div', { className: 'dst-book-col' },
            asks.map((l, i) => row(l, 'ask', i)),
          ),
          h('div', { className: 'dst-book-col' },
            bids.map((l, i) => row(l, 'bid', i)),
          ),
        ),
        h('div', { className: 'dst-book-foot' },
          h('span', null, `现价 ${fmtPrice(book.price, code)}`),
          h('span', { className: 'dst-spacer' }),
          h('span', { className: 'dst-muted' }, `买量 ${fmtVol(book.bidVolume)}　卖量 ${fmtVol(book.askVolume)}`),
        ),
      );
    }

    /* ============================================================ *
     * 预警提示浮层
     * ============================================================ */

    /* 自动跟踪完成通知的"已读"游标：模块级，顶栏/侧边栏复用同一份，避免重复弹 */
    const autoNoticeSeen = { ready: false, id: null, ids: new Set() };

    function Toasts({ toasts, onDismiss, notices, onOpenNotice, onDismissNotice }) {
      const alerts = toasts || [];
      const notes = notices || [];
      if (!alerts.length && !notes.length) return null;
      return h('div', { className: 'dst-toasts' },
        notes.map((n) => h('div', {
          className: 'dst-toast dst-notice',
          key: `n:${n.id}`,
          onClick: () => onOpenNotice(n),
        },
          h('span', { className: 'dst-toast-icon' }, '🤖'),
          h('span', { className: 'dst-toast-body' },
            h('b', null, `${n.trigger === 'preplan' ? '盘前计划' : '自动跟踪'} · ${n.trigger === 'preplan' ? '开盘前' : (n.trigger || '收盘')}`),
            h('div', null, n.name || n.symbol),
            h('span', { className: 'dst-muted' }, n.snippet || ''),
            h('div', { className: 'dst-notice-hint' }, '点击查看全文'),
          ),
          h('button', {
            className: 'dst-toast-x',
            onClick: (e) => { if (e && e.stopPropagation) e.stopPropagation(); onDismissNotice(n.id); },
            title: '知道了',
          }, '✕'),
        )),
        alerts.map((a) => {
          const key = `${a.id}:${a.firedAt || 0}`;
          const isPct = a.kind === 'pct';
          const sign = a.op === '>=' ? '↑' : '↓';
          // 触发时给一句动作建议：优先用预警自带的 advice，没有就按方向兜底
          const advice = a.advice || (isPct ? '' : (a.op === '>='
            ? `站上 ${a.value}：放量再确认，冲高不追`
            : `跌破 ${a.value}：先看量能，放量才减，缩量等收盘`));
          return h('div', { className: 'dst-toast', key },
            h('span', { className: 'dst-toast-icon' }, '🔔'),
            h('span', { className: 'dst-toast-body' },
              h('b', null, a.name || a.symbol),
              h('span', null, ` ${isPct ? '涨跌幅' : '价格'} ${sign} ${a.value}${isPct ? '%' : ''}`),
              h('span', { className: 'dst-muted' }, `　现价 ${fmtPrice(a.current, a.code)}${
                a.volRatio != null && Number.isFinite(Number(a.volRatio))
                  ? ` · 量比 ${Number(a.volRatio).toFixed(2)}` : ''}`),
              advice ? h('div', { className: 'dst-toast-advice' }, `⤷ ${advice}`) : null,
            ),
            h('button', {
              className: 'dst-toast-x',
              onClick: () => onDismiss(key),
              title: '知道了',
            }, '✕'),
          );
        }),
      );
    }

    /* ============================================================ *
     * 顶部条
     * ============================================================ */

    /** 价格变动闪烁 */
    function useFlash(symbol, price, enabled) {
      const prev = useRef(price);
      const [flash, setFlash] = useState(null);
      useEffect(() => {
        if (!enabled || price === null || price === undefined) {
          prev.current = price;
          return undefined;
        }
        const before = prev.current;
        prev.current = price;
        if (before === null || before === undefined || before === price) return undefined;
        setFlash(price > before ? 'up' : 'down');
        const id = setTimeout(() => setFlash(null), 700);
        return () => clearTimeout(id);
      }, [price, enabled, symbol]);
      return flash;
    }

    /**
     * 条内横向滚动。
     * 触摸板本来就能横向滑，但鼠标滚轮只产生 deltaY，而轨道是 overflow-x，
     * 所以以前只有触摸板能滑 —— 这里把纵向滚轮换算成横向，并支持按住拖动。
     * enabled 时再叠加匀速自动滚动（类似歌词条），鼠标悬停/拖动时暂停。
     */
    function useMarquee(ref, enabled, deps) {
      useEffect(() => {
        const el = ref.current;
        if (!el) return undefined;
        let raf = 0;
        let last = 0;
        let pos = 0;
        let paused = false;
        let drag = null;
        let dragMoved = false;
        let swallowClick = false;
        let max = 0;
        let lastMeasure = 0;
        const maxScroll = () => Math.max(0, el.scrollWidth - el.clientWidth);

        const onEnter = () => { paused = true; };
        const onLeave = () => { paused = false; };
        const onWheel = (e) => {
          const max = maxScroll();
          if (max <= 2) return; // 没溢出就不拦滚轮，交给页面
          // 横向滚轮优先，否则用纵向（普通鼠标只有纵向）
          const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
          if (!d) return;
          paused = true;
          el.scrollLeft = Math.min(max, Math.max(0, el.scrollLeft + d));
          pos = el.scrollLeft;
          if (e.cancelable !== false) e.preventDefault();
        };
        const onDown = (e) => {
          if (e.button !== 0 || maxScroll() <= 2) return;
          drag = { x: e.clientX, left: el.scrollLeft };
          dragMoved = false;
          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        };
        const onMove = (e) => {
          if (!drag) return;
          const dx = e.clientX - drag.x;
          if (!dragMoved && Math.abs(dx) < 4) return; // 抖动阈值：小抖动仍算点击
          dragMoved = true;
          paused = true;
          el.scrollLeft = Math.min(maxScroll(), Math.max(0, drag.left - dx));
          pos = el.scrollLeft;
          if (e.cancelable !== false) e.preventDefault();
        };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          drag = null;
          if (dragMoved) {
            // 拖动结束浏览器还会补一次 click，别让它变成「选中这只」
            swallowClick = true;
            setTimeout(() => { swallowClick = false; }, 0);
          }
        };
        const onClickCapture = (e) => {
          if (!swallowClick) return;
          swallowClick = false;
          e.stopPropagation();
          if (e.cancelable !== false) e.preventDefault();
        };
        const tick = (t) => {
          raf = requestAnimationFrame(tick);
          if (paused) { last = t; return; }
          if (!last) { last = t; return; }
          const dt = Math.min(64, t - last);
          last = t;
          // 量 scrollWidth/clientWidth 会强制回流，每帧都量的话跑马灯一直在
          // 触发主线程布局——侧边栏动画（连续改列宽）期间尤其明显，会卡。
          // 改成每 400ms 才重量一次，其余帧用缓存值；滚动量没动就不写
          // scrollLeft（写同一个值也可能触发滚动重算）。
          if (t - lastMeasure > 400) {
            lastMeasure = t;
            max = maxScroll();
            if (max <= 2 && pos !== 0) { pos = 0; el.scrollLeft = 0; }
          }
          if (max <= 2) return;
          pos += dt * 0.04;
          if (pos >= max) pos = 0;
          if (Math.abs(el.scrollLeft - pos) > 0.5) el.scrollLeft = pos;
        };
        el.addEventListener('mouseenter', onEnter);
        el.addEventListener('mouseleave', onLeave);
        el.addEventListener('wheel', onWheel, { passive: false });
        el.addEventListener('mousedown', onDown);
        el.addEventListener('click', onClickCapture, true);
        if (enabled) raf = requestAnimationFrame(tick);
        return () => {
          cancelAnimationFrame(raf);
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          el.removeEventListener('mouseenter', onEnter);
          el.removeEventListener('mouseleave', onLeave);
          el.removeEventListener('wheel', onWheel);
          el.removeEventListener('mousedown', onDown);
          el.removeEventListener('click', onClickCapture, true);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [enabled, deps]);
    }

    function Chip({ pos, selected, onSelect, flash, dragHandlers }) {
      const q = pos.quote;
      // pos.changePct 是宿主 computePosition 拍平出来的字段，比嵌套的 quote 更可靠
      const changePct = pos.changePct != null ? pos.changePct : q ? q.changePct : null;
      const cls = useFlash(pos.symbol, pos.price, flash);
      const title = q
        ? `${q.name || pos.name} ${pos.code}\n现价 ${fmtPrice(q.price, pos.code)}  涨跌 ${fmtSigned(q.change, isEtfCode(pos.code) ? 3 : 2)} (${fmtPct(q.changePct)})\n` +
          `今开 ${fmtPrice(q.open, pos.code)}  昨收 ${fmtPrice(q.prevClose, pos.code)}\n最高 ${fmtPrice(q.high, pos.code)}  最低 ${fmtPrice(q.low, pos.code)}\n` +
          `成交 ${fmtVol(q.volume)}  额 ${fmtMoney(q.amount)}\n换手 ${q.turnover != null ? nf(q.turnover, 2) + '%' : '--'}  量比 ${q.volRatio != null ? nf(q.volRatio, 2) : '--'}\n` +
          (pos.held
            ? `持股 ${pos.shares}  成本 ${fmtPrice(pos.cost, pos.code)}\n市值 ${fmtMoney(pos.marketValue)}  盈亏 ${fmtSigned(pos.pnl)} (${fmtPct(pos.pnlPct)})`
            : '未持仓')
        : `${pos.name} ${pos.code}`;

      const children = [
        h('span', { key: 'n', className: 'dst-chip-name' }, pos.name || pos.code),
        h('span', { key: 'p', className: `dst-chip-price ${dirClass(changePct)} ${cls ? 'dst-flash-' + cls : ''}` },
          fmtPrice(pos.price, pos.code)),
        h('span', { key: 'c', className: dirClass(changePct) }, fmtPct(changePct)),
      ];
      const lim = limitState(pos);
      if (lim) {
        children.push(h('span', { key: 'l', className: `dst-limit dst-limit-${lim}` }, LIMIT_TEXT[lim]));
      }
      if (pos.held) {
        children.push(h('span', { key: 'h', className: 'dst-chip-code' }, `持${pos.shares}`));
      }

      return h('div', {
        className: `dst-chip ${selected ? 'dst-active' : ''}${lim ? ' dst-chip-' + lim : ''}`,
        title,
        onClick: () => onSelect(pos.symbol),
        // 拖动排序（可选能力：宿主没带 reorder 时 dragHandlers 为空，行为不变）
        draggable: !!(dragHandlers && dragHandlers.onDrop),
        onDragStart: dragHandlers && dragHandlers.onDragStart,
        onDragOver: dragHandlers && dragHandlers.onDragOver,
        onDragLeave: dragHandlers && dragHandlers.onDragLeave,
        onDrop: dragHandlers && dragHandlers.onDrop,
        onDragEnd: dragHandlers && dragHandlers.onDragEnd,
      }, children);
    }

    function TotalsBadge({ totals, currency, onClick }) {
      const sign = CURRENCY_SIGN[currency] || '';
      if (!totals || !totals.hasPosition) {
        return h('div', { className: 'dst-total', onClick, title: '还没有录入持仓（在面板「添加」里填写股数和成本价）' },
          h('span', { className: 'dst-total-label' }, '未持仓'));
      }
      return h('div', { className: 'dst-total', onClick, title: '点击查看持仓明细' },
        h('span', { className: 'dst-total-label' }, '总盈亏'),
        h('span', { className: dirClass(totals.pnl) }, `${sign}${fmtSigned(totals.pnl)}`),
        h('span', { className: dirClass(totals.pnlPct) }, fmtPct(totals.pnlPct)),
        h('span', { className: 'dst-total-label' }, `市值 ${sign}${fmtMoney(totals.marketValue)}`),
      );
    }

    /* ============================================================ *
     * 可编辑数字单元格
     * ============================================================ */

    function NumCell({ value, onCommit, placeholder, title }) {
      const [draft, setDraft] = useState(value === null || value === undefined ? '' : String(value));
      const [editing, setEditing] = useState(false);
      useEffect(() => {
        if (!editing) setDraft(value === null || value === undefined ? '' : String(value));
      }, [value, editing]);

      const commit = () => {
        setEditing(false);
        const next = draft.trim() === '' ? 0 : Number(draft);
        if (!Number.isFinite(next) || next < 0) {
          setDraft(value === null || value === undefined ? '' : String(value));
          return;
        }
        if (next !== Number(value)) onCommit(next);
      };

      return h('input', {
        className: 'dst-input dst-num',
        title: title || '双击输入，回车或失焦保存',
        value: draft,
        placeholder: placeholder || '0',
        onFocus: () => setEditing(true),
        onChange: (e) => setDraft(e.target.value),
        onBlur: commit,
        onKeyDown: (e) => {
          if (e.key === 'Enter') { e.currentTarget.blur(); }
          else if (e.key === 'Escape') {
            setDraft(value === null || value === undefined ? '' : String(value));
            setEditing(false);
            e.currentTarget.blur();
          }
        },
        onClick: (e) => e.stopPropagation(),
      });
    }

    /* ============================================================ *
     * 添加 / 搜索表单
     * ============================================================ */

    function AddForm({ onSave, onSaved }) {
      const [q, setQ] = useState('');
      const [hits, setHits] = useState([]);
      const [showHits, setShowHits] = useState(false);
      const [picked, setPicked] = useState(null);
      const [shares, setShares] = useState('');
      const [cost, setCost] = useState('');
      const [busy, setBusy] = useState(false);
      const [err, setErr] = useState(null);
      const [notice, setNotice] = useState(null);
      const boxRef = useRef(null);

      useEffect(() => {
        const term = q.trim();
        if (picked || term.length < 1) { setHits([]); return undefined; }
        let alive = true;
        const id = setTimeout(async () => {
          try {
            const d = await api(`/search?q=${encodeURIComponent(term)}`);
            if (alive) { setHits(d.hits || []); setShowHits(true); }
          } catch {
            if (alive) setHits([]);
          }
        }, 200);
        return () => { alive = false; clearTimeout(id); };
      }, [q, picked]);

      useEffect(() => {
        const onDoc = (e) => {
          if (boxRef.current && !boxRef.current.contains(e.target)) setShowHits(false);
        };
        document.addEventListener('mousedown', onDoc);
        return () => document.removeEventListener('mousedown', onDoc);
      }, []);

      const submit = async () => {
        const term = q.trim();
        if (!picked && !term) { setErr('请输入股票代码或名称'); return; }
        setBusy(true);
        setErr(null);
        setNotice(null);
        try {
          const item = await onSave({
            symbol: picked ? picked.symbol : undefined,
            input: picked ? undefined : term,
            code: picked ? picked.code : undefined,
            market: picked ? picked.market : undefined,
            name: picked ? picked.name : undefined,
            shares: shares === '' ? undefined : Number(shares),
            cost: cost === '' ? undefined : Number(cost),
            watch: true,
          });
          setNotice(`已加入：${item.name || item.code}${item.shares ? `  持股 ${item.shares}` : ''}${item.cost ? `  成本 ${fmtPrice(item.cost, item.code)}` : ''}`);
          setQ('');
          setPicked(null);
          setShares('');
          setCost('');
          setShowHits(false);
          if (onSaved) onSaved(item.symbol);
        } catch (e) {
          setErr(e && e.message ? e.message : String(e));
        } finally {
          setBusy(false);
        }
      };

      return h('div', { className: 'dst-form', ref: boxRef, style: { position: 'relative' } },
        h('div', { style: { position: 'relative' } },
          h('input', {
            className: 'dst-input dst-search',
            placeholder: '代码 / 名称 / 拼音，如 600519 或 茅台 或 gzmt',
            value: picked ? `${picked.name} (${picked.code})` : q,
            onChange: (e) => { setPicked(null); setQ(e.target.value); },
            onFocus: () => { if (hits.length) setShowHits(true); },
            onKeyDown: (e) => {
              if (e.key === 'Enter') { e.preventDefault(); if (hits.length && !picked) { setPicked(hits[0]); setShowHits(false); } else submit(); }
              if (e.key === 'Escape') setShowHits(false);
            },
          }),
          showHits && hits.length
            ? h('div', { className: 'dst-hits' },
                hits.map((hit) => h('div', {
                  key: hit.symbol,
                  className: 'dst-hit',
                  onClick: () => { setPicked(hit); setShowHits(false); },
                },
                  h('span', { className: 'dst-hit-code' }, hit.code),
                  h('span', { className: 'dst-name' }, hit.name),
                  h('span', { className: 'dst-sub' }, hit.marketName || ''),
                )),
              )
            : null,
        ),
        h('label', { className: 'dst-field' }, '持股',
          h('input', {
            className: 'dst-input dst-num', placeholder: '0', value: shares,
            onChange: (e) => setShares(e.target.value.replace(/[^\d.]/g, '')),
            onKeyDown: (e) => { if (e.key === 'Enter') submit(); },
          })),
        h('label', { className: 'dst-field' }, '成本价',
          h('input', {
            className: 'dst-input dst-num', placeholder: '0.00', value: cost,
            onChange: (e) => setCost(e.target.value.replace(/[^\d.]/g, '')),
            onKeyDown: (e) => { if (e.key === 'Enter') submit(); },
          })),
        h('button', { className: 'dst-btn-primary', disabled: busy, onClick: submit },
          busy ? '添加中…' : '加入自选'),
        err ? h('span', { className: 'dst-err' }, err) : null,
        notice ? h('span', { className: 'dst-flat' }, notice) : null,
        h('div', { className: 'dst-note', style: { flexBasis: '100%' } },
          '提示：只填代码点「加入自选」也能加；股数和成本价可以之后在「持仓」里直接改。'),
      );
    }

    /* ============================================================ *
     * 行情表
     * ============================================================ */

    /** 涨跌幅底下的小量级条：宽度按 |pct| 相对 10% 封顶（颜色继承单元格的涨跌色） */
    function PctBar({ pct, children }) {
      const v = Number(pct);
      const w = Number.isFinite(v) ? Math.min(Math.abs(v) / 10, 1) * 100 : 0;
      return h('span', { className: 'dst-pctbar' },
        w > 1 ? h('i', { style: { width: `${w.toFixed(1)}%` } }) : null,
        h('span', null, children),
      );
    }

    /** 表格排序取值：名称按字符串比较，其余取数字；缺失值统一排到最后 */
    function sortValue(p, key) {
      if (key === 'name') return p.name || p.code || '';
      const q = p.quote || {};
      const map = {
        price: p.price, changePct: p.changePct,
        shares: p.shares, cost: p.cost, marketValue: p.marketValue,
        pnl: p.pnl, pnlPct: p.pnlPct, dayPnl: p.dayPnl,
        open: q.open, high: q.high, low: q.low, turnover: q.turnover, volRatio: q.volRatio,
      };
      return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
    }

    const HOLD_COLS = [
      ['name', '名称'], ['price', '现价'], ['changePct', '涨跌幅'],
      ['shares', '持股'], ['cost', '成本价'], ['marketValue', '市值'],
      ['pnl', '盈亏'], ['pnlPct', '盈亏%'], ['dayPnl', '当日'],
    ];
    const WATCH_COLS = [
      ['name', '名称'], ['price', '现价'], ['changePct', '涨跌幅'],
      ['open', '今开'], ['high', '最高'], ['low', '最低'],
      ['turnover', '换手'], ['volRatio', '量比'],
    ];

    function QuoteTable({ rows, mode, selected, onSelect, onSave, onRemove, onHold, currency }) {
      const isHold = mode === 'holdings';
      const [q, setQ] = useState('');
      const [sort, setSort] = useState({ key: isHold ? 'pnlPct' : 'changePct', dir: -1 });
      // 切换「持仓 / 自选」时重置搜索和排序，免得把上一张表的列名当成排序键
      const modeRef = useRef(mode);
      useEffect(() => {
        if (modeRef.current === mode) return;
        modeRef.current = mode;
        setQ('');
        setSort({ key: mode === 'holdings' ? 'pnlPct' : 'changePct', dir: -1 });
      }, [mode]);

      const cols = isHold ? HOLD_COLS : WATCH_COLS;
      const kw = q.trim().toLowerCase();
      const view = useMemo(() => {
        const list = kw
          ? rows.filter((p) => `${p.name || ''}${p.code || ''}`.toLowerCase().includes(kw))
          : rows.slice();
        if (!sort.key) return list;
        const dir = sort.dir;
        list.sort((a, b) => {
          const va = sortValue(a, sort.key);
          const vb = sortValue(b, sort.key);
          const na = typeof va === 'number' && Number.isFinite(va);
          const nb = typeof vb === 'number' && Number.isFinite(vb);
          if (na && nb) return (va - vb) * dir;
          // 有数值的永远排在没有数值的前面，避免停牌/缺数据的行打乱价格顺序
          if (na) return -1;
          if (nb) return 1;
          if (va == null && vb == null) return 0;
          if (va == null) return 1;
          if (vb == null) return -1;
          return String(va).localeCompare(String(vb), 'zh-CN') * dir;
        });
        return list;
      }, [rows, kw, sort.key, sort.dir]);

      const onSort = useCallback((key) => {
        setSort((cur) => (cur.key === key
          ? { key, dir: -cur.dir }
          : { key, dir: key === 'name' ? 1 : -1 }));
      }, []);

      const sign = CURRENCY_SIGN[currency] || '';

      if (!rows.length) {
        return h('div', { className: 'dst-empty' },
          h('span', { className: 'dst-empty-ico' }, isHold ? '📊' : '⭐'),
          isHold
            ? '还没有持仓。切到「添加」录入股票代码、股数和成本价。'
            : '自选列表是空的，切到「添加」加几只股票。');
      }

      const sum = (f) => view.reduce((acc, p) => {
        const v = f(p);
        return Number.isFinite(Number(v)) && v !== null && v !== undefined ? acc + Number(v) : acc;
      }, 0);
      const upN = view.filter((p) => Number(p.changePct) > 0).length;
      const downN = view.filter((p) => Number(p.changePct) < 0).length;
      const flatN = Math.max(0, view.length - upN - downN);

      const th = (key, label) => h('th', {
        key,
        className: `dst-th-sort${sort.key === key ? ' dst-th-on' : ''}`,
        onClick: () => onSort(key),
        title: `按${label}排序`,
      }, label, sort.key === key
        ? h('span', { className: 'dst-th-arrow' }, sort.dir < 0 ? '▼' : '▲')
        : null);

      const nameCell = (p) => h('td', { key: 'name' },
        h('span', { className: 'dst-name' }, p.name || p.code),
        h('span', { className: 'dst-tag' }, p.code),
        p.index ? h('span', { className: 'dst-tag' }, '指数') : null,
        p.held ? h('span', { className: 'dst-tag' }, '持仓') : null,
      );

      const changeCell = (p) => {
        const lim = limitState(p);
        return h('td', { key: 'changePct', className: dirClass(p.changePct) },
          h(PctBar, { pct: p.changePct },
            h('span', {
              className: lim ? `dst-cell-limit dst-cell-limit-${lim}` : '',
              title: lim ? LIMIT_TEXT[lim] : null,
            }, fmtPct(p.changePct)),
            lim
              ? h('span', { className: `dst-limit dst-limit-${lim}`, style: { marginLeft: '4px' } }, LIMIT_TEXT[lim])
              : null,
          ),
        );
      };

      const cellOf = (p, key) => {
        switch (key) {
          case 'name': return nameCell(p);
          case 'price': return h('td', { key, className: dirClass(p.changePct) }, fmtPrice(p.price, p.code));
          case 'changePct': return changeCell(p);
          case 'shares': return h('td', { key }, h(NumCell, {
            value: p.shares, title: '持股数（股）',
            onCommit: (v) => onSave({ symbol: p.symbol, shares: v }),
          }));
          case 'cost': return h('td', { key }, h(NumCell, {
            value: p.cost, title: '成本价（元/股，记买卖流水会自动更新，也可手改）',
            onCommit: (v) => onSave({ symbol: p.symbol, cost: v }),
          }));
          case 'marketValue':
            return h('td', { key }, p.marketValue != null ? sign + fmtMoney(p.marketValue) : '--');
          case 'pnl': return h('td', { key, className: dirClass(p.pnl) }, p.pnl != null ? fmtSigned(p.pnl) : '--');
          case 'pnlPct': return h('td', { key, className: dirClass(p.pnlPct) }, fmtPct(p.pnlPct));
          case 'dayPnl': return h('td', { key, className: dirClass(p.dayPnl) }, p.dayPnl != null ? fmtSigned(p.dayPnl) : '--');
          case 'open': return h('td', { key }, fmtPrice(p.quote && p.quote.open, p.code));
          case 'high': return h('td', { key }, fmtPrice(p.quote && p.quote.high, p.code));
          case 'low': return h('td', { key }, fmtPrice(p.quote && p.quote.low, p.code));
          case 'turnover':
            return h('td', { key }, p.quote && p.quote.turnover != null ? nf(p.quote.turnover, 2) + '%' : '--');
          case 'volRatio':
            return h('td', { key }, p.quote && p.quote.volRatio != null ? nf(p.quote.volRatio, 2) : '--');
          default: return null;
        }
      };

      const toolbar = h('div', { className: 'dst-tablebar' },
        h('label', { className: 'dst-search' },
          h('span', { 'aria-hidden': 'true' }, '🔍'),
          h('input', {
            placeholder: isHold ? '搜持仓代码 / 名称' : '搜自选代码 / 名称',
            value: q,
            onChange: (e) => setQ(e.target.value),
          }),
          q
            ? h('span', {
                className: 'dst-search-x', title: '清空搜索',
                onClick: () => setQ(''),
              }, '✕')
            : null,
        ),
        h('span', { className: 'dst-spacer' }),
        h('span', { className: 'dst-count' },
          kw ? `${view.length} / ${rows.length} 只` : `${rows.length} 只`),
      );

      // 汇总行：持仓只有一行（或搜索后只剩一行）时，合计就是把上面那行抄一遍，
      // 纯重复——这时直接不画汇总条，多行时才值得合计。
      const foot = isHold
        ? (view.length > 1
          ? [
              h('span', { key: 'n' }, '持仓 ', h('b', null, String(view.length)), ' 只'),
              h('span', { key: 'mv' }, '市值 ', h('b', null, sign + fmtMoney(sum((p) => p.marketValue)))),
              h('span', { key: 'pn', className: dirClass(sum((p) => p.pnl)) },
                '盈亏 ', h('b', null, fmtSigned(sum((p) => p.pnl)))),
              h('span', { key: 'dp', className: dirClass(sum((p) => p.dayPnl)) },
                '当日 ', h('b', null, fmtSigned(sum((p) => p.dayPnl)))),
            ]
          : [])
        : [
            h('span', { key: 'n' }, '共 ', h('b', null, String(view.length)), ' 只'),
            h('span', { key: 'u', className: 'dst-up' }, '涨 ', h('b', null, String(upN))),
            h('span', { key: 'd', className: 'dst-down' }, '跌 ', h('b', null, String(downN))),
            h('span', { key: 'f' }, '平 ', h('b', null, String(flatN))),
          ];

      return h('div', { className: 'dst-quote' },
        toolbar,
        h('div', { className: 'dst-tablewrap' },
          h('table', { className: 'dst-table' },
            h('thead', null, h('tr', null,
              cols.map(([key, label]) => th(key, label)),
              h('th', { key: 'x' }, ''),
            )),
            h('tbody', null,
              view.length
                ? view.map((p) => h('tr', {
                    key: p.symbol,
                    className: selected === p.symbol ? 'dst-rowsel' : '',
                    onClick: () => onSelect(p.symbol),
                  },
                    cols.map(([key]) => cellOf(p, key)),
                    h('td', { key: 'x' },
                      h('button', {
                        className: p.onStrip === false ? 'dst-btn dst-pin-off' : 'dst-btn',
                        title: p.onStrip === false
                          ? '钉回行情条（现在只在列表里）'
                          : '从行情条上拿掉（列表里保留，条会变短）',
                        onClick: (e) => {
                          e.stopPropagation();
                          // 切换目标 = 「现在是不是灰的」：灰（false）→ true 钉回；亮/未定义 → false 下条
                          onSave({ symbol: p.symbol, onStrip: p.onStrip === false });
                        },
                      }, '📌'),
                      // 自选页专属：还没持仓的标的可以一键转持仓（默认 100 股，之后在持仓页改股数/成本）
                      mode === 'watch' && !(p.held || p.shares > 0) && typeof onHold === 'function'
                        ? h('button', {
                            className: 'dst-btn',
                            title: '加入持仓（先按 100 股记，转到「持仓」页后再改股数和成本价）',
                            onClick: (e) => { e.stopPropagation(); onHold(p.symbol); },
                          }, '＋持仓')
                        : null,
                      h('button', {
                        className: 'dst-btn',
                        title: isHold ? '从持仓里移除' : '移出自选',
                        onClick: (e) => { e.stopPropagation(); onRemove(p.symbol); },
                      }, '✕'),
                    ),
                  ))
                : h('tr', null, h('td', { colSpan: cols.length + 1 },
                    h('div', { className: 'dst-empty' }, `没有匹配「${q}」的股票`))),
            ),
          ),
        ),
        foot.length ? h('div', { className: 'dst-tablefoot' }, foot) : null,
      );
    }

    /* ============================================================ *
     * 设置
     * ============================================================ */

    function SettingsTab({ settings, patchSettings, state, error, onNudge, onNudgeLeft, onSimCashChanged }) {
      const set = (patch) => patchSettings(patch);
      // 一键补齐示例的结果提示（成功/失败都要说清楚，别让按钮看起来没反应）
      const [seedMsg, setSeedMsg] = useState(null);
      const [seeding, setSeeding] = useState(false);
      const seedExamples = async () => {
        if (seeding) return;
        setSeeding(true);
        setSeedMsg(null);
        try {
          const d = await post('/examples', {});
          if (!d || d.ok === false) throw new Error((d && d.error) || '补齐失败');
          const n = Array.isArray(d.added) ? d.added.length : 0;
          setSeedMsg(n ? `已加入 ${n} 只示例` : '示例已经在自选里了');
        } catch (err) {
          setSeedMsg(`补齐失败：${err && err.message ? err.message : err}`);
        } finally {
          setSeeding(false);
        }
      };
      const nudgeLeft = typeof onNudgeLeft === 'function' ? onNudgeLeft : (d) => set({
        leftOffset: Math.max(0, (Number(settings.leftOffset) || 0) + d), leftPct: null,
      });
      const toggle = (key) => () => set({ [key]: !settings[key] });

      const row = (label, control, hint) =>
        h('div', { className: 'dst-row' },
          h('span', { className: 'dst-field', style: { minWidth: '110px' } }, label),
          control,
          hint ? h('span', { className: 'dst-note' }, hint) : null,
        );

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        row('刷新间隔',
          h('select', {
            className: 'dst-input', value: String(settings.refreshMs),
            onChange: (e) => set({ refreshMs: Number(e.target.value) }),
          },
            [2000, 3000, 5000, 10000, 15000, 30000, 60000].map((ms) =>
              h('option', { key: ms, value: String(ms) }, ms < 1000 ? ms + 'ms' : ms / 1000 + ' 秒')),
          ),
          '越短越实时，也越频繁请求行情接口'),

        row('AI 自动跟踪',
          h('button', {
            className: `dst-btn ${settings.autoTrackEnabled !== false ? 'dst-on' : ''}`,
            onClick: () => set({ autoTrackEnabled: settings.autoTrackEnabled === false }),
          }, settings.autoTrackEnabled !== false ? '已开启' : '已关闭'),
          '只跟持仓；15:05 完整复盘并更新预警，其余时间点是简报'),

        row('跟踪时间点',
          h('input', {
            className: 'dst-input',
            value: settings.autoTrackTimes || '',
            placeholder: '09:35,10:30,11:30,13:35,14:30,15:05',
            style: { width: '280px' },
            onChange: (e) => set({ autoTrackTimes: e.target.value }),
          }),
          '逗号分隔，格式 HH:MM；改动下一轮 20 秒内生效'),

        row('盘前计划',
          h('button', {
            className: `dst-btn ${settings.autoPlanEnabled ? 'dst-on' : ''}`,
            onClick: () => set({ autoPlanEnabled: settings.autoPlanEnabled !== true }),
          }, settings.autoPlanEnabled ? '已开启' : '已关闭'),
          '开盘前把持仓跑一遍深度分析，计划里的关键价位自动设成价格预警'),

        row('盘前时间',
          h('input', {
            className: 'dst-input',
            value: settings.autoPlanTime || '09:20',
            placeholder: '09:20',
            style: { width: '120px' },
            onChange: (e) => set({ autoPlanTime: e.target.value }),
          }),
          '格式 HH:MM；只跑持仓，结果进 AI 历史并弹通知'),

        row('状态栏位置',
          h('div', { className: 'dst-row' },
            h('button', { className: 'dst-btn-ghost', onClick: () => onNudge(-24) }, '↑ 上移'),
            h('button', { className: 'dst-btn-ghost', onClick: () => onNudge(24) }, '↓ 下移'),
            h('button', { className: 'dst-btn-ghost', onClick: () => nudgeLeft(-24) }, '← 左移'),
            h('button', { className: 'dst-btn-ghost', onClick: () => nudgeLeft(24) }, '→ 右移'),
            h('button', { className: 'dst-btn-ghost', onClick: () => set({ topOffset: 0, leftOffset: 10, topPct: null, leftPct: null }) }, '复位'),
            h('span', { className: 'dst-field' },
              (settings.leftPct != null || settings.topPct != null)
                ? `按窗口比例 左${settings.leftPct == null ? 0 : settings.leftPct}% 上${settings.topPct == null ? 0 : settings.topPct}%`
                : `偏移 上${settings.topOffset || 0}px 左${settings.leftOffset == null ? 10 : settings.leftOffset}px`),
          ),
          '也可以直接按住行情条左侧的 ⋮⋮ 把手拖；双击把手复位。拖动后位置按窗口百分比记住，换显示器/改窗口宽度相对位置不变'),

        row('跑马灯',
          h('button', { className: `dst-btn ${settings.scroll ? 'dst-on' : ''}`, onClick: toggle('scroll') },
            settings.scroll ? '已开启' : '已关闭'),
          '自选多了以后横向匀速滚动，鼠标移上去暂停'),

        row('空闲透明',
          h('button', {
            className: `dst-btn ${settings.barTransparent !== false ? 'dst-on' : ''}`,
            onClick: () => set({ barTransparent: settings.barTransparent === false }),
            title: '空闲时行情条不带边框和底色，行情数据裸在标题栏上',
          }, settings.barTransparent !== false ? '已开启' : '已关闭'),
          '自选很多、底下透出标题栏文字看着乱的话，关掉它——空闲时也保留面板底色和边框'),

        row('停靠会话视图',
          h('button', {
            className: `dst-btn ${settings.barDocked ? 'dst-on' : ''}`,
            onClick: () => set({ barDocked: settings.barDocked !== true }),
            title: '嵌入会话视图（对话/轨迹/上下文）标签行行尾，跟随窗口缩放',
          }, settings.barDocked ? '已停靠' : '自由拖动'),
          '停靠后条嵌进会话视图标签行、缩放窗口不跑位；按住条左侧的 ⋮⋮ 把手拖动会自动解除停靠'),

        row('价格闪烁',
          h('button', { className: `dst-btn ${settings.flash ? 'dst-on' : ''}`, onClick: toggle('flash') },
            settings.flash ? '已开启' : '已关闭'),
          '价格变动时短暂高亮'),

        row('显示大盘指数',
          h('button', { className: `dst-btn ${settings.showIndex ? 'dst-on' : ''}`, onClick: toggle('showIndex') },
            settings.showIndex ? '显示' : '隐藏')),

        row('示例自选',
          h('button', {
            className: 'dst-btn',
            disabled: seeding,
            title: '加三根大盘指数 + 三只不同类别的 ETF（宽基/商品/海外），已有的不会重复加',
            onClick: seedExamples,
          }, seeding ? '补齐中…' : '一键补齐示例'),
          seedMsg || '刚装好不知道加什么？先补几个：沪深300ETF、黄金ETF、纳指ETF'),

        row('显示自选',
          h('button', { className: `dst-btn ${settings.showWatch ? 'dst-on' : ''}`, onClick: toggle('showWatch') },
            settings.showWatch ? '显示' : '隐藏')),

        row('显示持仓',
          h('button', { className: `dst-btn ${settings.showHoldings ? 'dst-on' : ''}`, onClick: toggle('showHoldings') },
            settings.showHoldings ? '显示' : '隐藏')),

        h('div', { className: 'dst-group-title' }, '组件开关（关掉的就不渲染）'),

        row('持仓汇总',
          h('button', { className: `dst-btn ${settings.showTotals ? 'dst-on' : ''}`, onClick: toggle('showTotals') },
            settings.showTotals ? '显示' : '隐藏'),
          '行情条右侧的总盈亏 + 市值徽标'),

        row('分时图',
          h('button', { className: `dst-btn ${settings.showTrend ? 'dst-on' : ''}`, onClick: toggle('showTrend') },
            settings.showTrend ? '显示' : '隐藏'),
          '展开面板后图表区的当日走势'),

        row('K线图',
          h('button', { className: `dst-btn ${settings.showKline ? 'dst-on' : ''}`, onClick: toggle('showKline') },
            settings.showKline ? '显示' : '隐藏'),
          '分时和K线都关掉，图表区就整块不出现'),

        row('默认K线',
          h('div', { className: 'dst-row' },
            h('select', {
              className: 'dst-input', value: settings.period,
              onChange: (e) => set({ period: e.target.value }),
            }, PERIODS.map(([v, l]) => h('option', { key: v, value: v }, l))),
            h('select', {
              className: 'dst-input', value: settings.adjust,
              onChange: (e) => set({ adjust: e.target.value }),
            }, ADJUSTS.map(([v, l]) => h('option', { key: v, value: v }, l))),
          )),

        row('K线根数',
          h('select', {
            className: 'dst-input', value: String(settings.klineCount),
            onChange: (e) => set({ klineCount: Number(e.target.value) }),
          }, [60, 120, 250, 500, 800].map((n) => h('option', { key: n, value: String(n) }, String(n) + ' 根')))),

        row('默认图型',
          h('div', { className: 'dst-row' },
            h('div', { className: 'dst-seg' },
              [['trend', '分时'], ['kline', 'K线']].map(([v, l]) =>
                h('button', {
                  key: v,
                  className: settings.chart === v ? 'dst-on' : '',
                  onClick: () => set({ chart: v }),
                }, l)),
            ),
            settings.chart === 'trend'
              ? h('div', { className: 'dst-seg' },
                  [1, 3, 5].map((d) =>
                    h('button', {
                      key: d,
                      className: Number(settings.trendDays) === d ? 'dst-on' : '',
                      onClick: () => set({ trendDays: d }),
                    }, `${d}日`)),
                )
              : null,
          ),
          '分时看当日走势，K线看历史形态。两种都开着才出现切换按钮'),

        row('显示五档盘口',
          h('button', { className: `dst-btn ${settings.showOrderBook ? 'dst-on' : ''}`, onClick: toggle('showOrderBook') },
            settings.showOrderBook ? '显示' : '隐藏'),
          'K线/分时下方显示买卖五档'),

        h('div', { className: 'dst-group-title' }, '标签页开关（关掉就藏起来）'),

        row('流水标签页',
          h('button', { className: `dst-btn ${settings.showTrades ? 'dst-on' : ''}`, onClick: toggle('showTrades') },
            settings.showTrades ? '显示' : '隐藏'),
          '交易流水只用来算已实现盈亏，不影响持仓'),

        row('预警标签页',
          h('button', { className: `dst-btn ${settings.showAlerts ? 'dst-on' : ''}`, onClick: toggle('showAlerts') },
            settings.showAlerts ? '显示' : '隐藏'),
          '价格/涨跌幅到线就在这里管理和查看'),

        row('AI 分析标签页',
          h('button', { className: `dst-btn ${settings.showAi ? 'dst-on' : ''}`, onClick: toggle('showAi') },
            settings.showAi ? '显示' : '隐藏'),
          '用 DSH 里配置好的模型做复盘，消耗你自己的额度'),

        row('模拟盘标签页',
          h('button', { className: `dst-btn ${settings.showSim ? 'dst-on' : ''}`, onClick: toggle('showSim') },
            settings.showSim ? '显示' : '隐藏'),
          '纸交易：独立账户记买卖，不影响真实持仓与流水'),

        row('模拟盘初始资金',
          h('input', {
            className: 'dst-input dst-num', style: { width: '110px' },
            value: settings.simCash == null ? '' : String(settings.simCash),
            placeholder: '100000',
            onChange: (e) => {
              const v = Number(e.target.value);
              if (e.target.value === '' || (Number.isFinite(v) && v >= 0)) {
                set({ simCash: e.target.value === '' ? 100000 : Math.round(v) });
                if (onSimCashChanged) onSimCashChanged(); // 模拟盘账户条读 /sim/state 快照，改完要重拉
              }
            },
          }),
          '模拟账户的起始现金，改完对之后的成交生效（已有成交不清空）'),

        row('日历标签页',
          h('button', { className: `dst-btn ${settings.showCalendar ? 'dst-on' : ''}`, onClick: toggle('showCalendar') },
            settings.showCalendar ? '显示' : '隐藏'),
          '除权除息 / 业绩预告 / 限售解禁，支持整个清单或单只查询'),

        row('预警弹窗提示',
          h('button', { className: `dst-btn ${settings.alertToast ? 'dst-on' : ''}`, onClick: toggle('alertToast') },
            settings.alertToast ? '已开启' : '已关闭'),
          '价格触及预警线时在右下角弹出提示'),

        h('div', { style: { height: '1px', background: 'var(--dst-border)', margin: '4px 0' } }),
        error ? h('div', { className: 'dst-note dst-err' },
          `⚠ ${error}`,
          h('br'),
          '改完宿主代码（lib/index.js / lib/providers.js）需要重启 DSH 才会生效，只刷新页面不够。',
        ) : null,
        h('div', { className: 'dst-note' },
          `数据源：东方财富（主）/ 腾讯（备）　行情状态：${state && state.market ? state.market.label : '--'}`,
          h('br'),
          `存储文件：${state && state.storePath ? state.storePath : '--'}`,
          h('br'),
          `更新时间：${state && state.serverTime ? fmtTime(state.serverTime) : '--'}${state && state.quotesStale ? '（行情可能已过期）' : ''}`,
        ),

        h('div', { className: 'dst-star' },
          h('span', { className: 'dst-note' }, '如果觉得还不错，'),
          h('button', {
            type: 'button',
            className: 'dst-star-link',
            title: '打开 GitHub 仓库：https://github.com/NoCandles/dsh-stock-bar',
            onClick: () => {
              window.open('https://github.com/NoCandles/dsh-stock-bar', '_blank', 'noopener,noreferrer');
            },
          }, '去 GitHub 点个 ⭐ Star 吧'),
        ),
      );
    }
