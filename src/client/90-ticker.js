/* ==== src/client/90-ticker.js —— 由 scripts/build-client.mjs 拼接，改这里而不是 lib/client.js ==== */
    function StockTicker(props) {
      // variant='sidebar' 是 dsh-better-sidebar 侧边栏 tab 里的整页版本；默认是顶部行情条
      const variant = props && props.variant === 'sidebar' ? 'sidebar' : 'bar';
      const visible = !(props && props.visible === false);
      // 侧边栏 tab 不可见时暂停轮询；顶栏常驻，一直轮询
      const tickerActive = variant === 'sidebar' ? visible : undefined;
      const { state, error, toasts, dismissToast, load, save, remove, reorder, patchSettings,
        saveAlert, removeAlert, ackAlert } = useTicker(tickerActive);
      const [open, setOpen] = useState(false);
      // 面板是否展开：侧边栏版本一直展开，顶栏版本跟着 open 走
      const showPanel = variant === 'sidebar' ? true : open;
      const [tab, setTab] = useState('holdings');
      const [selected, setSelected] = useState(null);
      const [chromeTop, setChromeTop] = useState(0);
      const [period, setPeriod] = useState('day');
      const [adjust, setAdjust] = useState('pre');
      const [count, setCount] = useState(120);
      const [klineNonce, setKlineNonce] = useState(0);
      const [chart, setChart] = useState('trend');
      const [trendDays, setTrendDays] = useState(1);
      // K线副图指标（none/macd/kdj/rsi）：界面状态跟设置同步，改了顺手存回去
      const [subIndicator, setSubIndicator] = useState('macd');
      const trackRef = useRef(null);
      // 行情条 chip 拖动排序：dragging 中的 symbol 存这里（渲染参数不进 state）
      const chipDrag = useRef(null);
      // 拖的过程中直接改 DOM 的 transform（GPU 合成，不触发 React 重渲染），
      // 否则每个 pointermove 都要重画整棵树，快拖就是一顿一顿的。
      const [dragPos, setDragPos] = useState(null);
      const [dragging, setDragging] = useState(false);
      const dragRef = useRef(null);
      const dragRafRef = useRef(0);
      const barElRef = useRef(null);
      const panelElRef = useRef(null);

      // 交易流水（只在打开该标签页时拉取）
      const trades = useTrades(showPanel && (tab === 'trades' || tab === 'alerts'));
      // 模拟盘（只在打开该标签页时拉取；与真实流水完全隔离）
      const sim = useSim(showPanel && tab === 'sim');

      const settings = (state && state.settings) || {
        refreshMs: 5000, topOffset: 0, leftOffset: 10, opacity: 0.96, scroll: true, flash: true,
        showIndex: true, showWatch: true, showHoldings: true, showTotals: true,
        period: 'day', adjust: 'pre', subIndicator: 'macd', klineCount: 120,
        chart: 'trend', trendDays: 1, showTrend: true, showKline: true,
        showOrderBook: true, showTrades: true, showAlerts: true, showAi: true,
        showSim: true, showCalendar: true, simCash: 100000,
        alertToast: true,
      };
      const tabs = visibleTabs(settings);

      // 跟随开启后从设置同步一次默认值
      const syncedRef = useRef(false);
      useEffect(() => {
        if (syncedRef.current || !state || !state.settings) return;
        syncedRef.current = true;
        setPeriod(state.settings.period || 'day');
        setAdjust(state.settings.adjust || 'pre');
        setCount(state.settings.klineCount || 120);
        setChart(state.settings.chart === 'kline' ? 'kline' : 'trend');
        setTrendDays(Number(state.settings.trendDays) || 1);
        setSubIndicator(SUB_DEFS[state.settings.subIndicator] ? state.settings.subIndicator : 'macd');
      }, [state]);

      // 测量窗口 chrome 高度，避免压住标题栏 / macOS 上的窗口按钮
      useEffect(() => {
        if (variant !== 'bar') return undefined;
        const measure = () => {
          if (typeof document === 'undefined') return;
          const rootEl = document.documentElement;
          const cs = getComputedStyle(rootEl);
          let top = 0;
          const clearance = parseFloat(cs.getPropertyValue('--dsh-frame-top-clearance')) || 0;
          if (clearance > 0) top = Math.max(top, clearance);
          const winBar =
            rootEl.hasAttribute('data-windows-titlebar') ||
            (typeof document.body !== 'undefined' && document.body.hasAttribute('data-windows-titlebar'));
          const captionH = parseFloat(cs.getPropertyValue('--dsh-windows-titlebar-height')) || 0;
          if (winBar) {
            top = Math.max(top, captionH);
          }
          setChromeTop(top);
          // 折叠胶囊的落点不再在这里算：它已经注册进共享顶栏停靠栈
          // （#dsh-topbar-dock，见文件顶部 acquireTopbarDock），位置由 flex 队列决定。
        };
        measure();
        const id = setInterval(measure, 1500);
        return () => clearInterval(id);
      }, []);

      // Esc 收起面板：面板是浮窗，鼠标不用先移回条上也能关掉
      useEffect(() => {
        if (variant !== 'bar' || !open) return undefined;
        if (typeof window === 'undefined') return undefined;
        const onKey = (e) => {
          if (e.key === 'Escape') setOpen(false);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [variant, open]);

      const rows = (state && state.items) || [];
      const strip = (state && state.strip) || [];
      const totals = state && state.totals;

      useMarquee(trackRef, variant === 'bar' && !!settings.scroll && !open, strip.length);

      const positions = useMemo(
        () => rows.filter((r) => !r.index),
        [rows],
      );
      const holdings = useMemo(
        () => positions.filter((r) => r.held || r.shares > 0),
        [positions],
      );

      const selectedPos = useMemo(
        () => rows.find((r) => r.symbol === selected) || null,
        [rows, selected],
      );

      // K 线数据
      const [kline, setKline] = useState(null);
      const [klineErr, setKlineErr] = useState(null);
      useEffect(() => {
        if (!showPanel || !selected) { setKline(null); return undefined; }
        let alive = true;
        api(`/kline?symbol=${encodeURIComponent(selected)}&period=${period}&adjust=${adjust}&count=${count}`)
          .then((d) => { if (alive) { setKline(d); setKlineErr(null); } })
          .catch((e) => { if (alive) { setKlineErr(e && e.message ? e.message : String(e)); } });
        return () => { alive = false; };
      }, [showPanel, selected, period, adjust, count, klineNonce]);

      // 盘中每 30 秒刷新一次 K 线最后一根
      useEffect(() => {
        if (!showPanel || !selected) return undefined;
        const id = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          setKlineNonce((n) => n + 1);
        }, 30000);
        return () => clearInterval(id);
      }, [showPanel, selected]);

      // 自动跟踪完成提醒：轮询历史，发现新的 kind==='auto' 记录就弹右下角通知。
      // 面板开着时 15 秒一轮（用户在看 AI 页，要及时）；面板收起时降到 60 秒
      // ——通知照样弹，只是没必要为了「刚跑完的分析」把后台请求打那么密。
      const [notices, setNotices] = useState([]);
      useEffect(() => {
        if (tickerActive === false) return undefined;
        let alive = true;
        const poll = () => {
          api('/ai/history?limit=8').then((d) => {
            if (!alive || !d || !Array.isArray(d.items)) return;
            if (!autoNoticeSeen.ready) {
              autoNoticeSeen.ready = true;
              autoNoticeSeen.id = d.items[0] ? d.items[0].id : null;
              return;
            }
            const fresh = [];
            for (const it of d.items) {
              if (it.id === autoNoticeSeen.id) break;
              if (it.kind === 'auto' && !autoNoticeSeen.ids.has(it.id)) fresh.push(it);
            }
            if (!fresh.length) return;
            if (d.items[0]) autoNoticeSeen.id = d.items[0].id;
            for (const it of fresh) autoNoticeSeen.ids.add(it.id);
            setNotices((cur) => [...fresh.map((it) => ({
              id: it.id, at: it.at, trigger: it.trigger, symbol: it.symbol,
              name: it.name, snippet: it.snippet,
            })), ...cur].slice(0, 3));
          }).catch(() => {});
        };
        /* 面板收起时 60 秒一轮；页面切到后台（document.hidden）就跳过这一拍，
           等回到前台再补一次 —— 后台标签页没必要为了通知一直打接口。 */
        const tick = () => {
          if (typeof document !== 'undefined' && document.hidden) return;
          poll();
        };
        tick();
        const id = setInterval(tick, showPanel ? 15000 : 60000);
        const onVisible = () => {
          if (typeof document === 'undefined' || document.hidden) return;
          tick();
        };
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('visibilitychange', onVisible);
        }
        return () => {
          alive = false;
          clearInterval(id);
          if (typeof document !== 'undefined' && document.removeEventListener) {
            document.removeEventListener('visibilitychange', onVisible);
          }
        };
      }, [tickerActive, showPanel]);

      const dismissNotice = (id) => setNotices((cur) => cur.filter((n) => n.id !== id));
      const openNotice = async (n) => {
        dismissNotice(n.id);
        setTab('ai');
        if (variant === 'bar') setOpen(true);
        try {
          const d = await api(`/ai/history/get?id=${encodeURIComponent(n.id)}`);
          const item = d && d.item;
          if (!item) return;
          if (item.symbol) setSelected(item.symbol);
          analysisStore.showHistory(item);
          chatStore.bind(item.id, Array.isArray(item.chats) ? item.chats : []);
        } catch { /* 点开失败就留在当前页，历史里还能找到 */ }
      };

      // 组件开关：分时图 / K线图 可以分别关掉；两个都关就整块不渲染
      const showTrend = settings.showTrend !== false;      const showKline = settings.showKline !== false;
      const showChart = showTrend || showKline;
      const chartMode = showTrend && (!showKline || chart === 'trend') ? 'trend' : 'kline';

      // 分时数据（仅分时图模式拉取）
      const [trend, setTrend] = useState(null);
      const [trendErr, setTrendErr] = useState(null);
      const wantTrend = showChart && chartMode === 'trend';
      useEffect(() => {
        if (!showPanel || !selected || !wantTrend) { setTrend(null); return undefined; }
        let alive = true;
        api(`/trends?symbol=${encodeURIComponent(selected)}&days=${trendDays}`)
          .then((d) => { if (alive) { setTrend(d); setTrendErr(null); } })
          .catch((e) => { if (alive) { setTrendErr(e && e.message ? e.message : String(e)); } });
        return () => { alive = false; };
      }, [showPanel, selected, wantTrend, trendDays, klineNonce]);

      // 当前标签页被设置关掉时，退回一个还开着的
      useEffect(() => {
        if (!tabs.some(([key]) => key === tab)) setTab(tabs[0] ? tabs[0][0] : 'settings');
      }, [tabs.map(([k]) => k).join(','), tab]);

      const onSelect = useCallback((symbol) => {
        // 再点一次同一只就收起详情（切换式选中）
        setSelected((cur) => (cur === symbol ? null : symbol));
        setOpen(true);
      }, []);

      const onSave = useCallback(async (patch) => {
        const item = await save(patch);
        return item;
      }, [save]);

      const onRowSave = useCallback(async (patch) => {
        try {
          await save(patch);
        } catch (e) {
          // 单元格保存失败时给出可见反馈
          // eslint-disable-next-line no-console
          console.warn('[stock-bar] 保存失败', e);
        }
      }, [save]);

      /** 面板正文：顶栏展开时和侧边栏页共用同一份 JSX */
      const buildPanelBody = () => ([

                tab === 'add'
                  ? h(AddForm, { onSave, onSaved: (sym) => { setSelected(sym); setTab('holdings'); } })
                  : null,

                tab === 'ai'
                  ? h(AiTab, { ticker: { state, patchSettings }, selected })
                  : null,

                tab === 'settings'
                  ? h(SettingsTab, {
                      settings, patchSettings, state, error,
                      // 微调走像素（更符合「按一下挪一点」的手感），顺手清掉百分比：
                      // 一旦手动微调，就回到像素模式，免得下次改窗口又被比例拽回去
                      onNudge: (d) => patchSettings({ topOffset: (Number(settings.topOffset) || 0) + d, topPct: null }),
                      onNudgeLeft: (d) => patchSettings({
                        leftOffset: Math.max(0, (Number(settings.leftOffset) || 0) + d), leftPct: null,
                      }),
                      // 模拟盘初始资金改完立刻刷新模拟盘快照（账户条读 /sim/state，不重拉会一直显示旧值）
                      onSimCashChanged: () => { if (sim.data) sim.reload(); },
                    })
                  : null,

                tab === 'holdings'
                  ? h(EquityCard, { key: 'equity', refreshKey: (state && state.serverTime) || 0 })
                  : null,

                tab === 'holdings' || tab === 'watch'
                  ? h(QuoteTable, {
                      rows: tab === 'holdings' ? holdings : positions,
                      mode: tab === 'holdings' ? 'holdings' : 'watch',
                      selected, onSelect,
                      onSave: onRowSave,
                      // 移出自选/持仓时，宿主会把这只票的预警一并删掉。有预警就先让用户确认，
                      // 别默默清掉；没有预警不打扰。
                      onRemove: (sym) => {
                        const n = ((state && state.alerts) || []).filter((a) => a.symbol === sym).length;
                        if (n > 0 && typeof confirm === 'function') {
                          const row = positions.find((p) => p.symbol === sym);
                          const label = (row && row.name) || sym;
                          if (!confirm(`「${label}」还有 ${n} 条预警，移出时会一并删除（触发历史保留）。确定吗？`)) return;
                        }
                        remove(sym);
                      },
                      // 自选 → 持仓：按 100 股先记上（成本留 0 之后改），跳回持仓页并选中它
                      onHold: async (sym) => {
                        await onRowSave({ symbol: sym, shares: 100 });
                        setTab('holdings');
                        setSelected(sym);
                      },
                      currency: totals && totals.currency,
                    })
                  : null,

                selectedPos && (tab === 'holdings' || tab === 'watch')
                  ? h('div', null,
                      // 控制行：左边是成本摘要（有持仓才有），右边是图表切换。
                      // 名称/现价/市值/盈亏这些表格行里已经有的信息不再重复；图表标题也不再带股票名。
                      h('div', {
                        className: (selectedPos.held && selectedPos.cost > 0) ? 'dst-cost-line' : 'dst-row',
                        style: { margin: '2px 0 6px' },
                      },
                        selectedPos.held && selectedPos.cost > 0
                          ? [
                              h('span', { className: 'dst-cost-k' }, '成本'),
                              h('b', { className: 'dst-cost-val' }, fmtPrice(selectedPos.cost, selectedPos.code)),
                              h('span', { className: 'dst-cost-k' }, `${selectedPos.shares} 股`),
                              // 浮动盈亏不在这重复——表格那一行和底部汇总条里已经有了
                            ]
                          : null,
                        h('span', { className: 'dst-spacer' }),
                        // 两种图都开着才给切换按钮；只开一种就没得选
                        showTrend && showKline
                          ? h('div', { className: 'dst-seg' },
                              [['trend', '分时'], ['kline', 'K线']].map(([v, l]) => h('button', {
                                key: v, className: chartMode === v ? 'dst-on' : '',
                                onClick: () => setChart(v),
                              }, l)),
                            )
                          : h('span', { className: 'dst-sub' }, showTrend ? '分时' : showKline ? 'K线' : '图表已关闭'),
                        // 一张图都没开时，周期/天数/复权这些按钮点了也没有意义，干脆不显示
                        showChart
                          ? (chartMode === 'kline'
                              ? h('div', { className: 'dst-seg' },
                                  PERIODS.map(([v, l]) => h('button', {
                                    key: v, className: period === v ? 'dst-on' : '',
                                    onClick: () => setPeriod(v),
                                  }, l)),
                                )
                              : h('div', { className: 'dst-seg' },
                                  [1, 3, 5].map((d) => h('button', {
                                    key: d, className: Number(trendDays) === d ? 'dst-on' : '',
                                    onClick: () => setTrendDays(d),
                                  }, `${d}日`)),
                                ))
                          : null,
                        showChart && chartMode === 'kline'
                          ? h('div', { className: 'dst-seg' },
                              ADJUSTS.map(([v, l]) => h('button', {
                                key: v,
                                className: period === '1m' || period === '5m' ? '' : (adjust === v ? 'dst-on' : ''),
                                onClick: () => setAdjust(v),
                              }, l)),
                            )
                          : null,
                        // 副图指标：只有 K 线模式才有意义（分时图没有副图）
                        showChart && chartMode === 'kline'
                          ? h('label', { className: 'dst-sub-pick', title: 'K线副图指标' },
                              h('span', null, '副图'),
                              h('select', {
                                className: 'dst-input',
                                value: subIndicator,
                                onChange: (e) => {
                                  const v = e.target.value;
                                  setSubIndicator(SUB_DEFS[v] ? v : 'none');
                                  patchSettings({ subIndicator: SUB_DEFS[v] ? v : 'none' });
                                },
                              }, SUB_OPTIONS.map(([v, l]) => h('option', { key: v, value: v }, l))),
                            )
                          : null,
                      ),
                      showChart
                        ? h('div', null,
                            chartMode === 'trend'
                              ? (trendErr
                                  ? h('div', { className: 'dst-empty dst-err' }, `分时加载失败：${trendErr}`)
                                  : h(TrendChart, {
                                      data: trend,
                                      height: 320,
                                      cost: selectedPos.held ? selectedPos.cost : null,
                                      shares: selectedPos.held ? selectedPos.shares : 0,
                                      code: selectedPos.code,
                                      name: selectedPos.name,
                                      symbol: selectedPos.symbol,
                                      title: `分时${Number(trendDays) > 1 ? `（${trendDays}日）` : ' · 今日'}`,
                                    }))
                              : (klineErr
                                  ? h('div', { className: 'dst-empty dst-err' }, `K线加载失败：${klineErr}`)
                                  : h('div', null,
                                      // 行情源取不到时服务端会喂磁盘里的旧收盘数据（stale:true），
                                      // 这里必须说明「这不是今天的实时形态」，否则用户会拿旧图做判断
                                      kline && kline.stale
                                        ? h('div', {
                                            className: 'dst-warn',
                                            title: '行情源当前取不到 K 线，显示的是上次成功落盘的收盘数据',
                                          }, `离线数据 · 截至 ${fmtWhen(kline.ts) || '上次成功拉取'}`)
                                        : null,
                                      h(KLineChart, {
                                        candles: (kline && kline.candles) || [],
                                        height: 320,
                                        sub: subIndicator,
                                        cost: selectedPos.held ? selectedPos.cost : null,
                                        shares: selectedPos.held ? selectedPos.shares : 0,
                                        title: `K线 · ${(PERIODS.find((p) => p[0] === period) || [, period])[1]}`,
                                        onNeedMore: count < 800 ? () => setCount((c) => Math.min(800, c + 120)) : null,
                                        code: selectedPos.code,
                                      }))),
                          )
                        : h('div', { className: 'dst-empty' }, '分时图和 K 线图都在「设置 → 显示」里关掉了。'),
                      // ETF 专属信息行：IOPV（基金份额参考净值）/ 溢价率 / 最新单位净值。
                      // quote 里这三个字段只有东财主源 + 腾讯 ETF 合并成功时才有。
                      isEtfCode(selectedPos.code)
                        ? h('div', { className: 'dst-row dst-etf-line' },
                            selectedPos.quote && selectedPos.quote.iopv != null
                              ? [
                                  h('span', { className: 'dst-sub' }, 'IOPV'),
                                  h('b', null, fmtPrice(selectedPos.quote.iopv, selectedPos.code)),
                                  h('span', { className: 'dst-sub' }, '溢价'),
                                  h('b', { className: dirClass(selectedPos.quote.premiumPct) },
                                    selectedPos.quote.premiumPct == null
                                      ? '—'
                                      : `${selectedPos.quote.premiumPct > 0 ? '+' : ''}${Number(selectedPos.quote.premiumPct).toFixed(2)}%`),
                                  selectedPos.quote.nav != null
                                    ? [
                                        h('span', { className: 'dst-sub' }, '净值'),
                                        h('b', null, String(selectedPos.quote.nav)),
                                      ]
                                    : null,
                                ]
                              : h('span', { className: 'dst-sub' }, 'ETF：IOPV / 溢价率暂不可用（行情源未返回）'))
                        : null,
                      settings.showOrderBook === false
                        ? null
                        : h('div', { style: { marginTop: '8px' } },
                            h(OrderBookCard, { symbol: selected, height: 158, code: selectedPos.code })),
                    )
                  : null,

                (tab === 'holdings' || tab === 'watch') && !selected
                  ? h('div', { className: 'dst-note' }, '点击表格中的任意一行看走势，再点一次收起。')
                  : null,

                tab === 'trades'
                  ? h(TradesTab, {
                      trades,
                      items: (state && state.items) || [],
                      onReload: () => trades.reload(),
                      onApply: () => trades.applyTrades(),
                    })
                  : null,

                tab === 'sim'
                  ? h(SimTab, {
                      sim,
                      items: (state && state.items) || [],
                      settings,
                      patchSettings,
                      market: (state && state.market) || null,
                    })
                  : null,

                tab === 'calendar'
                  ? h(CalendarTab, { selected })
                  : null,

                tab === 'alerts'
                  ? h(AlertsTab, {
                      ticker: { state, error, saveAlert, removeAlert, ackAlert },
                    })
                  : null,
      ]);

      const topPx = chromeTop + (Number(settings.topOffset) || 0);

      // 拖动行情条：按住左侧把手拖，松手写回 settings；双击把手复位。
      //
      // 坑（用户 2026-11-17 踩到）：原来用 setPointerCapture 挂在把手上收事件。
      // 指针一滑进窗口标题栏（Electron 的原生拖窗区）或者移出窗口，元素就再也
      // 收不到 pointerup —— 拖动态永远留在那儿（grabbing 光标 + 内部按钮全
      // pointer-events:none），看起来就是「鼠标控制不了了」。
      // 现在改成：事件同时挂到 window 上兜底、不要 pointer capture、并且
      // 一旦发现按键已经松开（e.buttons === 0）立刻收尾。任何一条路走到就还原。
      const viewW = () => (typeof document !== 'undefined' && document.documentElement
        ? document.documentElement.clientWidth : 0) || (typeof window !== 'undefined' ? window.innerWidth : 0) || 1600;
      const viewH = () => (typeof window !== 'undefined' && Number(window.innerHeight)) || 900;

      // 停靠会话视图：把条嵌进「对话 / 轨迹 / 上下文」标签行。优先实时测量
      // DSH 会话视图标签行（data-conversation-tabs，宿主渲染 tab 行时带的
      // 稳定锚点），条贴着行尾放 —— 窗口缩放、全屏切换、侧栏开合都跟着走
      // （用户要求「做到会话视图里面去」，不是固定像素的「靠近」）。
      // 量不到（宿主还没渲染出 tab 行 / 测试环境）时回落到标题栏正下方的
      // 固定停靠点。
      const DOCK_LEFT_PX = 240;
      const DOCK_TOP_EXTRA = 46;
      const titlebarH = () => {
        try {
          if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
            && typeof document !== 'undefined' && document.documentElement) {
            const v = parseFloat(window.getComputedStyle(document.documentElement)
              .getPropertyValue('--dsh-windows-titlebar-height'));
            if (Number.isFinite(v) && v > 0) return v;
          }
        } catch { /* 测试环境没有 getComputedStyle，走兜底 40 */ }
        return 40;
      };
      const tabsRowRect = () => {
        try {
          if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
          const el = document.querySelector('[data-conversation-tabs]');
          if (!el || typeof el.getBoundingClientRect !== 'function') return null;
          const r = el.getBoundingClientRect();
          if (!r || !Number.isFinite(r.top) || !Number.isFinite(r.left) || !Number.isFinite(r.right)) return null;
          // 换页的瞬间，旧页面的 tab 行可能还挂在 DOM 里但已经不可见
          // （display:none / 脱离布局），这时 getBoundingClientRect 全 0 而不是
          // null——不挡住的话条会被摆到左上角、过一帧才收回去，看着就是
          // 「切页先卡一下再缩成胶囊」（用户实测）。宽高都为 0 一律当量不到。
          if (!(r.width > 0) || !(r.height > 0)) return null;
          // 「⋯ 浏览更多插件」按钮是 tab 行的**兄弟节点**（ViewsMoreMenu，
          // 渲染在 data-conversation-tabs 之外），条只贴行尾会正好盖住它
          // （用户实测）。把兄弟节点的右缘并进停靠基准，留出它的宽度。
          let right = r.right;
          try {
            const sib = el.nextElementSibling;
            if (sib && typeof sib.getBoundingClientRect === 'function') {
              const s = sib.getBoundingClientRect();
              if (s && Number.isFinite(s.right) && s.right > right) right = s.right;
            }
          } catch { /* 没有 / 量不到兄弟节点就只用行尾 */ }
          // 右缘上限：tab 行所在列的右边界。打开右侧侧边栏时中央列会变窄，
          // 停靠点跟着 tab 行走，但条的宽度必须夹在这一列里——否则条会横穿
          // 到侧边栏上（用户实测「打开右侧侧边栏就超出」）。
          let parentRight = null;
          try {
            const pEl = el.parentElement;
            if (pEl && typeof pEl.getBoundingClientRect === 'function') {
              const pr = pEl.getBoundingClientRect();
              if (pr && Number.isFinite(pr.right) && pr.right > r.left) parentRight = pr.right;
            }
          } catch { /* 量不到就退回窗口右缘 */ }
          return { top: r.top, left: r.left, right, parentRight, width: right - r.left, height: r.height };
        } catch { return null; }
      };
      // 垂直锚点：优先取行内第一个 tab 按钮（[role="tab"]）。用户要的是
      // 「和文字居中」，但行容器的中心 ≠ 文字中心——tab 按钮带
      // margin-top:-10px 的收缩和 10px/9px 的不对称 padding，行 rect
      // （min-height:25px）的中心会差出几个像素（实测条比文字低 4~5px）。
      // tab 按钮的矩形上下 padding 只差 1px，矩形中心 ≈ 文字中心，
      // 拿它当垂直基准才真正对齐文字。
      const tabBtnRect = () => {
        try {
          if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
          const row = document.querySelector('[data-conversation-tabs]');
          if (!row || typeof row.querySelector !== 'function') return null;
          const btn = row.querySelector('[role="tab"]');
          if (!btn || typeof btn.getBoundingClientRect !== 'function') return null;
          const r = btn.getBoundingClientRect();
          if (!r || !Number.isFinite(r.top) || !Number.isFinite(r.height) || r.height <= 0) return null;
          return r;
        } catch { return null; }
      };

      // 窗口尺寸：位置按百分比存，换显示器 / 改窗口宽度时相对位置不变。
      // （分辨率一变，固定像素位置就会跑到奇奇怪怪的地方去）
      const [viewSize, setViewSize] = useState({ w: 0, h: 0 });
      useEffect(() => {
        if (variant !== 'bar') return undefined;
        if (typeof window === 'undefined' || !window.addEventListener) return undefined;
        const onResize = () => setViewSize({ w: viewW(), h: viewH() });
        onResize();
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
      }, [variant]);

      // 停靠时跟随标签行：标签行的位置会随窗口缩放 / 侧栏开合 / 换页变化。
      // 以前是每 500ms 轮询一次量位置（空闲时也一直在跑，切回会话页最多
      // 还要等半秒才嵌回去）。改成事件驱动：
      //  · window resize          —— 窗口尺寸变了
      //  · ResizeObserver          —— 宿主布局变了（侧栏开合、tab 行换行）
      //                              观察 documentElement + body + 中央面板 + header + tab 行
      //  · MutationObserver        —— 只挂在宿主容器上，不再盯 document.body 整棵子树：
      //                              · 会话 header（标签行所在的小容器）→ 子节点 / 受控属性
      //                              · mainPanel（切全局面板 / 回会话时子节点被换掉、
      //                                data-global-panel 增删）→ 重绑 header 观察器并标脏
      //                              · frame 的少量布局属性（侧栏开合、动画起止）→ 标脏
      // 三者都只做「标脏」，同一帧里多次触发合并成一次重渲染。
      const [dockTick, setDockTick] = useState(0);
      useEffect(() => {
        if (variant !== 'bar' || settings.barDocked !== true) return undefined;
        if (typeof window === 'undefined' || !window.addEventListener) return undefined;
        // 标签行的「指纹」：位置真的变了才重渲染。MutationObserver 挂在
        // document.body 的整个子树上，宿主往对话区打字/流式输出、弹提示、
        // 切标签都会触发——以前一律 setDockTick，等于每来一次 DOM 变更就
        // 把整个行情条（含表格、图表外壳）重渲染一遍，切页时会明显卡一下。
        // 先量一次位置、和上次比，没变就直接返回。
        //
        // 打开 / 收起右侧侧边栏时，中央列是被动画连续撑开或压扁的：200ms 里
        // 每一帧尺寸都不一样，指纹每帧都变 → 每帧整条重渲染一次，就是那个
        // 「卡一下」。所以这里再加一层节流：一帧最多更新一次，且两次真正的
        // 重渲染之间至少隔 DOCK_MIN_GAP ms（期间只记录、不渲染，动画停下来
        // 后再补最后一次，所以最终位置一定准）。
        const DOCK_MIN_GAP = 120;
        const sigOf = (r, b) => {
          const bit = b ? `${Math.round(b.top)}|${Math.round(b.height)}` : '-';
          if (!r) return `none|${bit}`;
          const pr = Number.isFinite(r.parentRight) ? Math.round(r.parentRight) : -1;
          return `${Math.round(r.top)}|${Math.round(r.left)}|${Math.round(r.right)}|${Math.round(r.height)}|${pr}|${bit}`;
        };
        const dockSig = (r0) => sigOf(r0 === undefined ? tabsRowRect() : r0, tabBtnRect());
        let lastSig = dockSig();
        let queued = false;
        let lastCommit = 0;
        let trailing = 0;
        const commit = () => {
          queued = false;
          lastCommit = Date.now();
          setDockTick((v) => v + 1);
        };
        const bump = () => {
          // 一次事件里只量一次标签行（getBoundingClientRect 是强制回流，
          // 侧边栏动画期间这样读两次会明显拖慢主线程）
          const row = tabsRowRect();
          // 标签行整个消失了（切到「插件」等非会话页，或旧页面的 tab 行
          // 还挂在 DOM 里但已不可见）：立刻收成胶囊，不等下一帧。
          if (!row) {
            const sig = dockSig(row);
            if (sig === lastSig) return;
            lastSig = sig;
            if (trailing) { clearTimeout(trailing); trailing = 0; }
            commit();
            return;
          }
          const elapsed = Date.now() - lastCommit;
          if (elapsed < DOCK_MIN_GAP) {
            // 动画进行中：记一笔，等节流窗口过去再统一渲染一次
            queued = true;
            if (!trailing) {
              trailing = setTimeout(() => {
                trailing = 0;
                if (!queued) return;
                queued = false;
                const sig = dockSig();
                if (sig === lastSig) return;
                lastSig = sig;
                commit();
              }, DOCK_MIN_GAP - elapsed);
            }
            return;
          }
          if (queued) return;
          queued = true;
          const run = () => {
            const sig = dockSig();
            if (sig === lastSig) { queued = false; return; }
            lastSig = sig;
            commit();
          };
          if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
          else setTimeout(run, 16);
        };
        window.addEventListener('resize', bump);
        const cleanups = [];
        // 布局变化：宿主侧栏开合、tab 行换行、页头高度变化，最终都会改变
        // 根元素 / body / 中央面板的尺寸，所以先观察这几个 + 后挂上来的 tab 行。
        const ro = { inst: null, seen: [] };
        try {
          if (typeof ResizeObserver === 'function') {
            ro.inst = new ResizeObserver(bump);
            for (const t of [document.documentElement, document.body]) {
              if (!t) continue;
              ro.inst.observe(t);
              ro.seen.push(t);
            }
            cleanups.push(() => ro.inst.disconnect());
          }
        } catch { ro.inst = null; }
        const roWatch = (t) => {
          if (!ro.inst || !t || ro.seen.indexOf(t) >= 0) return;
          ro.seen.push(t);
          try { ro.inst.observe(t); } catch { /* 观察不到就只靠 resize */ }
        };

        // 宿主外壳（AppFrame）：右侧栏列固定带 data-rightbar-col，它前一个兄弟是
        // 中央列，中央列唯一的子节点是 mainPanel。面板切换时 mainPanel 的子节点
        // 会整棵换掉，但 mainPanel 本身一直在（data-global-panel 随之增删）。
        const hostPanel = () => {
          try {
            if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
            const rb = document.querySelector('[data-rightbar-col]');
            const center = rb && rb.previousElementSibling;
            return (center && center.firstElementChild) || null;
          } catch { return null; }
        };
        // 会话 header = 标签行的祖先 <header>（data-conversation-tabs 在它里面）；
        // 没有 tab 行（空白会话 / 切走）时用常驻的 header 锚点 data-conversation-header-leading
        // 找父节点。header 整棵在切到全局面板时会卸载，所以下面还必须观察常驻的 mainPanel。
        const headerIn = (panel) => {
          if (!panel || typeof panel.querySelector !== 'function') return null;
          try {
            const row = panel.querySelector('[data-conversation-tabs]');
            for (let el = row, i = 0; el && i < 16; i += 1) {
              if (String(el.tagName || '').toUpperCase() === 'HEADER') return el;
              el = el.parentElement || el.parentNode || null;
            }
            const lead = panel.querySelector('[data-conversation-header-leading]');
            if (lead && lead.parentElement) return lead.parentElement;
            return panel.querySelector('header[data-window-drag]') || null;
          } catch { return null; }
        };
        let headerEl = null;
        let headerMo = null;
        let panelMo = null;
        let frameMo = null;
        let bootMo = null;
        const watchHeader = (panel) => {
          const next = headerIn(panel);
          if (next === headerEl) return;
          if (headerMo) { try { headerMo.disconnect(); } catch { /* 已断开 */ } headerMo = null; }
          headerEl = next;
          if (!next || typeof MutationObserver !== 'function') return;
          try {
            // 只盯标签行所在的 header 小容器：宿主往对话区流式输出、弹提示都在
            // header 外面，不会再把这里叫醒。属性变化只放行真正影响停靠位置的几个。
            headerMo = new MutationObserver(bump);
            headerMo.observe(next, {
              childList: true, subtree: true,
              attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'],
            });
            roWatch(next);
          } catch { headerMo = null; }
        };
        const attach = () => {
          const panel = hostPanel();
          if (!panel) return false;
          roWatch(panel);
          const row0 = typeof document.querySelector === 'function'
            ? document.querySelector('[data-conversation-tabs]') : null;
          if (row0) roWatch(row0);
          if (typeof MutationObserver === 'function') {
            try {
              // 换页：mainPanel 的直接子节点被换掉、或 data-global-panel 增删。
              // 不订 subtree —— 会话内容怎么变都不归这里管。
              panelMo = new MutationObserver(() => { watchHeader(panel); bump(); });
              panelMo.observe(panel, {
                childList: true,
                attributes: true,
                attributeFilter: ['data-global-panel'],
              });
            } catch { panelMo = null; }
            try {
              // 外壳状态：侧栏 / 右栏开合、拖拽 / 动画起止都反映在 frame 的这几个
              // 属性上。不订 style，动画中间每帧变化的是样式而不是这些属性。
              const center = panel.parentElement;
              const frame = center && center.parentElement;
              if (frame) {
                frameMo = new MutationObserver(bump);
                frameMo.observe(frame, {
                  attributes: true,
                  attributeFilter: ['data-animating', 'data-sidebar-collapsed', 'data-sidebar-drawer',
                    'data-rightbar-collapsed', 'data-rightbar-fullscreen', 'data-dragging'],
                });
              }
            } catch { frameMo = null; }
          }
          watchHeader(panel);
          return true;
        };
        if (!attach()) {
          // 刚挂载还没渲染出宿主外壳（或测试替身里没有这套外壳）：临时在 body
          // 上看 childList（不订属性），外壳一出现立刻换成上面的窄观察器。
          if (typeof MutationObserver === 'function' && document.body) {
            try {
              bootMo = new MutationObserver(() => {
                if (attach()) { bootMo.disconnect(); bootMo = null; }
              });
              bootMo.observe(document.body, { childList: true, subtree: true });
            } catch { bootMo = null; }
          }
        }
        return () => {
          for (const fn of cleanups) fn();
          for (const mo of [bootMo, headerMo, panelMo, frameMo]) {
            if (!mo) continue;
            try { mo.disconnect(); } catch { /* 已断开 */ }
          }
          if (trailing) { clearTimeout(trailing); trailing = 0; }
          window.removeEventListener('resize', bump);
        };
      }, [variant, settings.barDocked]);

      const winW = viewSize.w || viewW();
      const usableH = Math.max(1, (viewSize.h || viewH()) - chromeTop);
      // 老存档只有像素（leftOffset/topOffset）；新存档优先用百分比（leftPct/topPct）
      const savedLeft = settings.leftPct == null
        ? (settings.leftOffset == null ? 10 : Number(settings.leftOffset) || 0)
        : Math.round(winW * (Number(settings.leftPct) || 0) / 100);
      const savedTop = settings.topPct == null
        ? Math.max(0, Number(settings.topOffset) || 0)
        : Math.round(usableH * (Number(settings.topPct) || 0) / 100);
      const barW = barElRef.current && typeof barElRef.current.getBoundingClientRect === 'function'
        ? barElRef.current.getBoundingClientRect().width : 0;
      // 自由拖动的夹取放宽：只要求条留 120px 在视口里（之前要求整条都进视口，
      // 用户拖不到贴边/半出界的位置）。左/右、下都按这个口径。
      const barMaxLeft = Math.max(0, winW - 120);
      const barMaxTop = Math.max(0, usableH - 12);
      // 停靠模式：忽略保存的拖动位置，实时贴着会话视图标签行行尾。
      // dockTick 每 500ms / 窗口 resize 时 +1，触发重渲染以重测标签行位置。
      void dockTick;
      const barDocked = settings.barDocked === true;
      const freeLeft = dragPos ? dragPos.left : Math.max(0, Math.min(barMaxLeft, savedLeft));
      const freeTop = chromeTop + (dragPos ? dragPos.top : Math.max(0, Math.min(barMaxTop, savedTop)));
      const dockRow = barDocked ? tabsRowRect() : null;
      // 垂直居中：条比标签行（min-height 25px）高。垂直基准优先取第一个
      // tab 按钮的矩形（tabBtnRect，矩形中心≈文字中心，见上面注释），
      // 行 rect 只做回退；条自身高度取实测（测不出来用 34px 兜底，夹在
      // 合理区间外视为测不到）。
      // 注意 .dst-bar 自带 margin:6px 10px 0（margin-top 6 / margin-left 10），
      // 而 top/left 落在 dst-root 上、margin 叠加在外——不扣掉的话条会比
      // 目标中心整体低 6px（用户看到的就是「贴在标签行底部、没有居中」）。
      const dockV = barDocked ? (tabBtnRect() || dockRow) : null;
      const BAR_MARGIN_TOP = 6;
      const BAR_MARGIN_LEFT = 10;
      const barHMeas = barElRef.current && typeof barElRef.current.getBoundingClientRect === 'function'
        ? barElRef.current.getBoundingClientRect().height : 0;
      const dockBarH = Number.isFinite(barHMeas) && barHMeas > 16 && barHMeas < 100 ? barHMeas : 34;
      // 停靠点的右边界 = tab 行所在列的右缘（tabsRowRect 里的 parentRight）。
      // 打开右侧侧边栏时中央列变窄，窗口右缘不再是安全边界——按窗口算条会
      // 直接横穿到侧边栏上（用户实测「打开右侧侧边栏就超出」）。
      const dockLimitRight = dockRow && Number.isFinite(dockRow.parentRight)
        ? Math.max(0, Math.min(winW, dockRow.parentRight))
        : winW;
      // 条至少要留这么宽才看得出东西。
      const DOCK_MIN_W = 240;
      // 行尾到列右缘还剩多少地方？放不下条（右侧侧边栏打开后列变窄时基本
      // 没地方）就换成「换行」布局：落到标签行下面一行、按列宽铺开，
      // 宁可占两行也不压到标签、不伸进侧边栏。
      const dockAvail = dockRow
        ? dockLimitRight - (Math.round(dockRow.right + 12) - BAR_MARGIN_LEFT)
        : 0;
      const dockWrap = !!dockRow && dockAvail < DOCK_MIN_W;
      const dockLeft = dockRow
        ? (dockWrap
          ? Math.max(0, Math.round(dockRow.left) + 2)
          : Math.max(0, Math.min(
            winW - 120,
            dockLimitRight - DOCK_MIN_W - 12,
            Math.round(dockRow.right + 12) - BAR_MARGIN_LEFT,
          )))
        : DOCK_LEFT_PX;
      // 换行时顶在标签行下沿（留 4px），否则与 tab 文字垂直居中。
      const dockTop = dockWrap
        ? Math.max(titlebarH(), Math.round(dockRow.top + dockRow.height + 4) - BAR_MARGIN_TOP)
        : dockV
          ? Math.max(titlebarH(), Math.round(dockV.top + dockV.height / 2 - dockBarH / 2) - BAR_MARGIN_TOP)
          : titlebarH() + DOCK_TOP_EXTRA;
      const barLeftPx = barDocked ? dockLeft : freeLeft;
      const barTopPx = barDocked ? dockTop : freeTop;

      // 拖动态的事件解绑器（window 级监听全在这里注销）
      const dragTeardownRef = useRef(null);

      // 拖动中的画面：只动 transform，不动 state。条和面板一起平移（面板开着时也跟着走）
      const paintDrag = () => {
        dragRafRef.current = 0;
        const d = dragRef.current;
        if (!d) return;
        const dx = d.last.left - d.baseLeft;
        const dy = d.last.top - d.baseTop;
        const el = barElRef.current;
        if (el && el.style) {
          el.style.transform = dx || dy ? `translate3d(${dx}px, ${dy}px, 0)` : '';
        }
        const pn = panelElRef.current;
        if (pn && pn.style) {
          // 面板本身用 translateX(-50%) 居中，平移要叠加在它上面
          pn.style.transform = dx || dy
            ? `translate(calc(-50% + ${dx}px), ${dy}px)`
            : '';
        }
      };

      const clearDragPaint = () => {
        const el = barElRef.current;
        if (el && el.style) el.style.transform = '';
        const pn = panelElRef.current;
        if (pn && pn.style) pn.style.transform = '';
      };

      // 收尾：save=true 时把最后位置写进设置。可重入，重复调用是安全的。
      // 存百分比为主，同时把像素也写一份：老宿主不认识新键会丢掉，还能靠像素落位。
      const finishDrag = (save) => {
        const d = dragRef.current;
        dragRef.current = null;
        if (dragRafRef.current && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(dragRafRef.current);
        }
        dragRafRef.current = 0;
        if (dragTeardownRef.current) {
          try { dragTeardownRef.current(); } catch { /* ignore */ }
          dragTeardownRef.current = null;
        }
        setDragging(false);
        if (!save || !d || !d.moved) {
          clearDragPaint();
          setDragPos(null);
          return;
        }
        const left = Math.max(0, Math.round(d.last.left));
        const top = Math.max(0, Math.round(d.last.top));
        clearDragPaint();
        // 先把条定在落点上：设置存回来还要几十毫秒，这期间不能闪回旧位置
        setDragPos({ left, top });
        const w = Math.max(1, viewW());
        const usable = Math.max(1, viewH() - chromeTop);
        const pctPatch = {
          leftOffset: left, topOffset: top,
          leftPct: Math.round((left / w) * 1000) / 10,
          topPct: Math.round((top / usable) * 1000) / 10,
        };
        const done = patchSettings(pctPatch);
        if (done && typeof done.then === 'function') {
          // 存成功 → 设置里已经是新位置，这时才把临时位置摘掉（同一批渲染，不会跳）
          done.then((ok) => { if (ok) setDragPos(null); });
        } else {
          setDragPos(null);
        }
      };

      const moveDrag = (e) => {
        const d = dragRef.current;
        if (!d || !e) return;
        // 收不到 pointerup 时的兜底：按键已经松开就直接收尾并保存
        if (e.buttons === 0) { finishDrag(true); return; }
        const dx = (Number(e.clientX) || 0) - d.x;
        const dy = (Number(e.clientY) || 0) - d.y;
        // 手抖 3px 以内不算拖，免得点一下就被当成拖
        if (!d.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
        if (!d.moved) { d.moved = true; setDragging(true); }
        d.last = {
          left: Math.round(Math.max(0, Math.min(d.maxLeft, d.baseLeft + dx))),
          // 上界 0：不许拖进标题栏（那是原生拖窗区，进去就抓不到鼠标了）
          top: Math.round(Math.max(0, Math.min(d.maxTop, d.baseTop + dy))),
        };
        if (typeof requestAnimationFrame === 'function') {
          if (!dragRafRef.current) dragRafRef.current = requestAnimationFrame(paintDrag);
        } else {
          paintDrag();
        }
        if (e.preventDefault) e.preventDefault();
      };

      const onDragDown = (e) => {
        if (!e || (e.button != null && e.button !== 0)) return;
        // 停靠状态下按住把手 = 想挪位置 → 先解除停靠，再从当前停靠点继续拖
        const wasDocked = settings.barDocked === true;
        const left = wasDocked ? barLeftPx
          : Math.max(0, Math.min(barMaxLeft, savedLeft));
        const top = wasDocked ? Math.max(0, barTopPx - chromeTop)
          : Math.max(0, Math.min(barMaxTop, savedTop));
        if (wasDocked) patchSettings({ barDocked: false });
        // 只要求留 120px 可见（之前要求整条都在视口内，拖不到贴边的位置）
        const maxLeft = Math.max(0, viewW() - 120);
        const maxTop = Math.max(0, viewH() - chromeTop - 12);
        if (dragTeardownRef.current) {
          try { dragTeardownRef.current(); } catch { /* ignore */ }
          dragTeardownRef.current = null;
        }
        clearDragPaint();
        dragRef.current = {
          x: e.clientX, y: e.clientY,
          baseLeft: left, baseTop: top,
          maxLeft, maxTop, moved: false, last: { left, top },
        };
        // window 级监听：指针跑到条外面（含标题栏、窗口外）也能收到移动和松手
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          const onMove = (ev) => moveDrag(ev);
          const onUp = () => finishDrag(true);
          const onCancel = () => finishDrag(false);
          const onBlur = () => finishDrag(true);
          const onDown = () => finishDrag(true);
          const onKey = (ev) => {
            if (ev && (ev.key === 'Escape' || ev.keyCode === 27)) finishDrag(false);
          };
          window.addEventListener('pointermove', onMove, true);
          window.addEventListener('pointerup', onUp, true);
          window.addEventListener('mouseup', onUp, true);
          // 又按了一下（说明上一次的 up 丢了）→ 先把上一次收尾
          window.addEventListener('pointerdown', onDown, true);
          window.addEventListener('pointercancel', onCancel, true);
          window.addEventListener('blur', onBlur, true);
          window.addEventListener('keydown', onKey, true);
          dragTeardownRef.current = () => {
            window.removeEventListener('pointermove', onMove, true);
            window.removeEventListener('pointerup', onUp, true);
            window.removeEventListener('mouseup', onUp, true);
            window.removeEventListener('pointerdown', onDown, true);
            window.removeEventListener('pointercancel', onCancel, true);
            window.removeEventListener('blur', onBlur, true);
            window.removeEventListener('keydown', onKey, true);
          };
        }
        if (e.preventDefault) e.preventDefault();
      };

      // 组件被卸载（比如面板开合把条换掉）时把拖动态收干净，别留监听和 grabbing 光标
      useEffect(() => () => {
        if (dragRafRef.current && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(dragRafRef.current);
        }
        dragRafRef.current = 0;
        if (dragTeardownRef.current) {
          try { dragTeardownRef.current(); } catch { /* ignore */ }
          dragTeardownRef.current = null;
        }
        dragRef.current = null;
      }, []);

      const resetBarPos = () => {
        setDragPos(null);
        // 复位 = 回到自由拖动的默认位置；停靠中双击把手也一并解除停靠
        patchSettings({ leftOffset: 10, topOffset: 0, leftPct: null, topPct: null, barDocked: false });
      };
      // 折叠态 = 只在顶栏停靠栈里留一颗小胶囊，点它才展开（不做悬停自动展开：
      // 悬停展开会让「鼠标移开」把已打开的面板一起卸载掉，点开面板后一移动就消失）。
      // 面板开着时也一律不回到折叠分支，免得设置保存的往返把面板闪没。
      // 停靠但当前页面没有会话视图标签行（比如切到「插件」页）：也收回右上角
      // 折叠胶囊——按回落固定坐标画会把条横在别的页面上（用户实测「乱套」）。
      // 回到会话视图后 500ms 内的 dockTick 会量到 tab 行，自动嵌回标签行。
      const dockAway = variant === 'bar' && barDocked && !dockRow && !open;
      const collapsed = variant === 'bar' && !open && (!!settings.collapsed || dockAway);

      // 折叠态：只留一个小胶囊，点一下展开
      if (collapsed) {
        // 关键：胶囊注册进共享顶栏停靠栈（#dsh-topbar-dock），
        // 与「每日一关」等其它顶栏组件自动排队，不再自己 fixed 抢坐标
        return h('div', { className: 'dst-root dst-theme', style: { top: 0 } },
          h(TopbarSlot, null,
            h('div', {
              className: 'dst-dock',
              title: dockAway
                ? '行情条停靠中：切回会话视图会自动嵌回标签行；点一下展开并解除停靠'
                : '点一下展开行情条',
              onClick: () => (dockAway
                ? patchSettings({ collapsed: false, barDocked: false })
                : patchSettings({ collapsed: false })),
            },
              h('span', { className: 'dst-dock-icon' }, '📈'),
              totals && totals.hasPosition
                ? h('span', { className: dirClass(totals.pnl) }, `${fmtSigned(totals.pnl)} ${fmtPct(totals.pnlPct)}`)
                : h('span', { className: 'dst-flat' }, '行情'),
              h('span', { className: 'dst-dock-x' }, '▾'),
            ),
          ),
          h(Toasts, { key: 'toasts', toasts: settings.alertToast === false ? [] : toasts, onDismiss: dismissToast,
            notices, onOpenNotice: openNotice, onDismissNotice: dismissNotice }),
        );
      }

      const barChildren = [
        // 拖动把手：按住左右上下拖行情条，松手记住位置；双击复位
        // 元素上的这几个回调只是「正常路径」，真正保底的是 window 上的监听
        // （见 onDragDown），所以这里松手一律走 finishDrag(保存)。
        h('div', {
          key: 'drag',
          className: 'dst-drag',
          title: '拖动移动行情条；双击复位',
          onPointerDown: onDragDown,
          onPointerMove: moveDrag,
          onPointerUp: () => finishDrag(true),
          onPointerCancel: () => finishDrag(false),
          onDoubleClick: resetBarPos,
        }, '⋮⋮'),
        h('div', {
          key: 'brand',
          className: 'dst-brand',
          title: open ? '收起面板' : '展开面板（持仓 / 自选 / K线 / 设置）',
          onClick: () => setOpen((v) => !v),
        },
          h('span', null, '📈'),
          h('span', null, '行情'),
          h('span', { className: `dst-dot ${state && state.market && state.market.open ? 'dst-live' : ''}` }),
        ),
        state && state.market
          ? h('span', {
              key: 'se',
              className: 'dst-session',
              title: `上海时间 ${state.market.shanghai}`,
            }, `${state.market.label} ${state.market.shanghai}`)
          : null,
        h('div', { key: 'track', className: 'dst-track', ref: trackRef },
          strip.length
            ? strip.map((p) => h(Chip, {
                key: p.symbol, pos: p, selected: selected === p.symbol,
                onSelect, flash: settings.flash,
                dragHandlers: reorder ? {
                  onDragStart: (e) => {
                    chipDrag.current = { from: p.symbol, dragEl: e.currentTarget, indEl: null };
                    e.currentTarget.classList.add('dst-dragging');
                    try {
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', p.symbol);
                    } catch { /* 老 Electron 不带 dataTransfer 也得能拖 */ }
                  },
                  onDragOver: (e) => {
                    if (!chipDrag.current || chipDrag.current.from === p.symbol) return;
                    e.preventDefault();
                    try { e.dataTransfer.dropEffect = 'move'; } catch { /* 忽略 */ }
                    // 插入位置指示条：落点会插到目标哪一侧，就在哪一侧亮一条竖线
                    const r = e.currentTarget.getBoundingClientRect();
                    const side = e.clientX < r.left + r.width / 2 ? 'dst-drop-before' : 'dst-drop-after';
                    const el = e.currentTarget;
                    if (chipDrag.current.indEl && chipDrag.current.indEl !== el) {
                      chipDrag.current.indEl.classList.remove('dst-drop-before', 'dst-drop-after');
                    }
                    if (el.classList.contains('dst-drop-before') && side !== 'dst-drop-before') {
                      el.classList.remove('dst-drop-before');
                    }
                    if (el.classList.contains('dst-drop-after') && side !== 'dst-drop-after') {
                      el.classList.remove('dst-drop-after');
                    }
                    el.classList.add(side);
                    chipDrag.current.indEl = el;
                  },
                  onDragLeave: (e) => {
                    if (chipDrag.current && chipDrag.current.indEl === e.currentTarget) {
                      e.currentTarget.classList.remove('dst-drop-before', 'dst-drop-after');
                      chipDrag.current.indEl = null;
                    }
                  },
                  onDrop: (e) => {
                    e.preventDefault();
                    const drag = chipDrag.current;
                    const from = drag && drag.from;
                    chipDrag.current = null;
                    if (drag) {
                      if (drag.indEl) drag.indEl.classList.remove('dst-drop-before', 'dst-drop-after');
                      if (drag.dragEl) drag.dragEl.classList.remove('dst-dragging');
                    }
                    if (e.currentTarget.classList) e.currentTarget.classList.remove('dst-dragging');
                    if (!from || from === p.symbol) return;
                    // 落点在目标中点左侧 → 插到它前面；否则插到后面
                    const r = e.currentTarget.getBoundingClientRect();
                    const before = e.clientX < r.left + r.width / 2;
                    const syms = strip.map((x) => x.symbol).filter((s) => s !== from);
                    const at = syms.indexOf(p.symbol);
                    syms.splice(at < 0 ? syms.length : at + (before ? 0 : 1), 0, from);
                    reorder(syms);
                  },
                  onDragEnd: (e) => {
                    const drag = chipDrag.current;
                    chipDrag.current = null;
                    if (drag) {
                      if (drag.indEl) drag.indEl.classList.remove('dst-drop-before', 'dst-drop-after');
                      if (drag.dragEl) drag.dragEl.classList.remove('dst-dragging');
                    }
                    if (e.currentTarget.classList) e.currentTarget.classList.remove('dst-dragging');
                  },
                } : null,
              }))
            : h('span', { className: 'dst-flat' },
                error ? `行情不可用：${error}` : '加载行情中…'),
        ),
        settings.showTotals === false
          ? null
          : h(TotalsBadge, { key: 'tot', totals, currency: totals && totals.currency, onClick: () => { setTab('holdings'); setOpen(true); } }),
        // 有错就必须让用户看见：只在轨道为空时提示的话，一旦拿到过数据，
        // 之后每次轮询失败都会静默地继续显示旧价格。点一下直接跳到设置页看完整原因。
        error ? h('span', {
          key: 'errbadge',
          className: 'dst-err-badge',
          title: error,
          onClick: (e) => { e.stopPropagation(); setTab('settings'); setOpen(true); },
        }, String(error).includes('重启 DSH') ? '⚠ 宿主待重启' : '⚠ 行情异常') : null,
        h('div', { key: 'act', className: 'dst-actions' },
          h('button', {
            className: 'dst-btn', title: '立即刷新行情',
            onClick: () => load(true),
          }, '⟳'),
          h('button', {
            className: `dst-btn ${settings.barDocked === true ? 'dst-on' : ''}`,
            title: settings.barDocked === true
              ? '已嵌入会话视图标签行（跟随窗口缩放）；按住把手拖动或点这里解除'
              : '嵌入会话视图标签行（对话/轨迹/上下文那一行，缩放不跑位）',
            onClick: () => patchSettings({ barDocked: settings.barDocked !== true }),
          }, '⚓'),
          h('button', {
            className: `dst-btn ${open ? 'dst-on' : ''}`, title: open ? '收起面板' : '展开面板',
            onClick: () => setOpen((v) => !v),
          }, open ? '▲' : '▼'),
          h('button', {
            className: 'dst-btn', title: '折叠成小胶囊',
            // 折叠时顺手把面板关上：面板开着就不该再渲染整条，否则「—」按了没反应
            onClick: () => { setOpen(false); patchSettings({ collapsed: true }); },
          }, '—'),
        ),
      ];

      // 面板跟着条走：条被拖到哪里，面板就在它下面 46px 展开
      const panelTop = barTopPx + 46;

      // 侧边栏版本：没有 fixed 顶栏，整个 tab 内容区就是我们的页面
      if (variant === 'sidebar') {
        return h('div', { className: 'dst-side dst-theme' },
          h('div', { className: 'dst-side-head' },
            h('span', { className: 'dst-side-title' }, '📈 股票'),
            state && state.market
              ? h('span', { className: 'dst-session', title: `上海时间 ${state.market.shanghai}` },
                  `${state.market.label} ${state.market.shanghai}`)
              : null,
            h('span', { className: 'dst-spacer' }),
            settings.showTotals === false
              ? null
              : h(TotalsBadge, { totals, currency: totals && totals.currency, onClick: () => setTab('holdings') }),
            error
              ? h('span', {
                  className: 'dst-err-badge',
                  title: error,
                  onClick: (e) => { e.stopPropagation(); setTab('settings'); },
                }, String(error).includes('重启 DSH') ? '⚠ 宿主待重启' : '⚠ 行情异常')
              : null,
            h('button', { className: 'dst-btn', title: '立即刷新行情', onClick: () => load(true) }, '⟳'),
          ),
          h('div', { className: 'dst-tabs' },
            tabs.map(([key, label]) => h('button', {
              key, className: `dst-tab ${tab === key ? 'dst-on' : ''}`,
              onClick: () => setTab(key),
            }, label)),
            h('span', { className: 'dst-spacer' }),
            h('span', { className: 'dst-note' }, `${strip.length} 只在看　${holdings.length} 只持仓`),
          ),
          h('div', { className: 'dst-body dst-side-body' }, buildPanelBody()),
          h(Toasts, { key: 'toasts', toasts: settings.alertToast === false ? [] : toasts, onDismiss: dismissToast,
            notices, onOpenNotice: openNotice, onDismissNotice: dismissNotice }),
        );
      }

      return h('div', { className: 'dst-root dst-theme', style: { top: `${barTopPx}px` } },
        // 透明度只作用在「条」上：面板是给人读数字的地方，永远实心
        h('div', {
          ref: barElRef,
          className: `dst-bar${dragging ? ' dst-dragging' : ''}${open ? ' dst-open' : ''}${settings.barTransparent === false ? ' dst-solid' : ''}`,
          style: {
            opacity: settings.opacity,
            marginLeft: `${barLeftPx}px`,
            // 停靠时条贴着标签行行尾，默认 max-width(100vw-20px) 不够用——
            // 条自身比「到停靠列右缘」的空间长时整条伸出屏外，轨道量不出溢出
            // （scrollWidth==clientWidth），跑马灯就不会滚。按停靠点把宽度
            // 夹到列右缘前（右侧侧边栏打开时列右缘 ≠ 窗口右缘），轨道收窄后
            // 自然溢出，跑马灯恢复滚动。
            maxWidth: barDocked
              ? `${Math.max(DOCK_MIN_W, dockLimitRight - barLeftPx - 12)}px`
              : undefined,
            // 拖的时候交给 GPU 合成，别在每一帧里重排
            willChange: dragging ? 'transform' : undefined,
          },
        }, barChildren),
        open
          ? h(React.Fragment, null,
              // 点面板以外的地方收起：只在面板展开时装一层透明挡板，
              // 不压暗、不拦截滚轮，只是把「点外面」变成关闭手势
              h('div', {
                key: 'scrim',
                style: {
                  position: 'fixed', inset: 0, zIndex: 1199,
                  background: 'transparent', pointerEvents: 'auto',
                },
                onClick: () => setOpen(false),
              }),
              h('div', { ref: panelElRef, className: 'dst-panel', style: { top: `${panelTop}px` } },
                h('div', { className: 'dst-panel-head' },
                  h('span', { className: 'dst-panel-title' },
                    h('span', null, '📈'), h('span', null, '股票行情')),
                  h('span', { className: 'dst-note' }, state && state.market
                    ? `${state.market.label} ${state.market.shanghai}`
                    : ''),
                  h('span', { className: 'dst-spacer' }),
                  h('span', { className: 'dst-note' },
                    `${strip.length} 只在看　${holdings.length} 只持仓`),
                  h('button', {
                    className: 'dst-btn dst-panel-close',
                    title: '收起面板（Esc）',
                    onClick: () => setOpen(false),
                  }, '✕'),
                ),
                h('div', { className: 'dst-tabs' },
                  tabs.map(([key, label]) => h('button', {
                    key, className: `dst-tab ${tab === key ? 'dst-on' : ''}`,
                    onClick: () => setTab(key),
                  }, label)),
                  h('span', { className: 'dst-spacer' }),
                  h('button', {
                    className: 'dst-btn',
                    title: '立即刷新行情',
                    onClick: () => load(true),
                  }, '⟳'),
                ),
                h('div', { className: 'dst-body' }, buildPanelBody()),
              ),
            )
          : null,
        h(Toasts, { key: 'toasts', toasts: settings.alertToast === false ? [] : toasts, onDismiss: dismissToast,
            notices, onOpenNotice: openNotice, onDismissNotice: dismissNotice }),
      );
    }


    /** dsh-better-sidebar 的侧边栏 tab：id 必须带插件前缀，避免和内置 tab 撞名 */
