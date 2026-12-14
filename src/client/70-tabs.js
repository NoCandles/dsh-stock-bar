/* ==== src/client/70-tabs.js —— 由 scripts/build-client.mjs 拼接，改这里而不是 lib/client.js ==== */
    /* ============================================================ *
     * 财报 / 除权日历
     * 默认看整个清单的未来事件（分红除权、业绩预告、限售解禁）；
     * 也可以输入单只代码看它的完整历史（近一年）。
     * ============================================================ */

    function CalendarTab({ selected }) {
      const [symbolInput, setSymbolInput] = useState(selected || '');
      const [query, setQuery] = useState('');
      const [days, setDays] = useState(90);
      const [data, setData] = useState(null);
      const [busy, setBusy] = useState(false);
      const [err, setErr] = useState(null);

      useEffect(() => {
        let alive = true;
        setBusy(true);
        const q = query
          ? `/calendar?symbol=${encodeURIComponent(query)}&days=${days}`
          : `/calendar?days=${days}`;
        api(q)
          .then((d) => { if (alive) { setData(d); setErr(null); } })
          .catch((e) => { if (alive) { setErr(e && e.message ? e.message : String(e)); } })
          .finally(() => { if (alive) setBusy(false); });
        return () => { alive = false; };
      }, [query, days]);

      const renderEvents = (events) => (events || []).map((ev, i) => h('div', {
        key: `${ev.date}-${i}`,
        className: 'dst-cal-ev',
        title: ev.note || '',
      },
        h('span', { className: 'dst-cal-date' }, ev.date),
        h('span', { className: `dst-cal-kind dst-cal-${ev.kind}` },
          ev.kind === 'dividend' ? '除权除息' : ev.kind === 'forecast' ? '业绩预告' : '解禁'),
        h('span', { className: 'dst-cal-title' }, ev.title),
      ));

      const single = data && data.symbol;
      const rows = (!single && data && data.items) || [];

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { className: 'dst-form' },
          h('input', {
            className: 'dst-input dst-search', placeholder: '单只代码（留空看整个清单）',
            value: symbolInput, onChange: (e) => setSymbolInput(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') setQuery(symbolInput.trim()); },
          }),
          h('select', {
            className: 'dst-input', value: String(days),
            onChange: (e) => setDays(Number(e.target.value) || 90),
            title: '往后看多少天',
          },
            [30, 90, 180, 365].map((d) => h('option', { key: d, value: String(d) }, `未来 ${d} 天`)),
          ),
          h('button', {
            className: 'dst-btn-primary', disabled: busy,
            onClick: () => setQuery(symbolInput.trim()),
          }, busy ? '查询中…' : '查询'),
        ),

        err ? h('div', { className: 'dst-err' }, err) : null,

        single
          ? h('div', { className: 'dst-sub' },
              `${data.name || single}（${single}）：分红 ${((data.dividends) || []).length} 条 · 业绩预告 ${((data.forecasts) || []).length} 条 · 解禁 ${((data.lockups) || []).length} 条`,
              data.cached ? '（缓存）' : null)
          : null,

        single
          ? (renderEvents(data.events).length
              ? renderEvents(data.events)
              : h('div', { className: 'dst-empty' }, '这只标的在所选时间范围内没有除权除息 / 业绩预告 / 解禁安排。'))
          : (!rows.length
              ? h('div', { className: 'dst-empty' }, '清单里的标的暂时查不到日历数据（仅支持 A 股，需行情源可用）。')
              : rows.map((it) => h('div', { key: it.symbol, className: 'dst-cal-item' },
                  h('div', { className: 'dst-cal-head' },
                    h('b', null, it.name || it.symbol),
                    h('span', { className: 'dst-sub' }, it.symbol),
                    it.error ? h('span', { className: 'dst-sub' }, ` · ${it.error}`) : null,
                  ),
                  (it.events || []).length
                    ? renderEvents(it.events)
                    : h('div', { className: 'dst-sub dst-cal-none' }, '近期无安排'),
                ))),

        h('div', { className: 'dst-note' },
          '数据来自东方财富（分红送配 / 业绩预告 / 限售解禁），结果缓存 6 小时；只覆盖 A 股。',
        ),
      );
    }

    function TradesTab({ trades, items, onReload, onApply }) {
      const [side, setSide] = useState('buy');
      const [symbol, setSymbol] = useState('');
      const [price, setPrice] = useState('');
      const [shares, setShares] = useState('');
      const [fee, setFee] = useState('');
      const [date, setDate] = useState('');
      const [busy, setBusy] = useState(false);
      const [err, setErr] = useState(null);
      const [notice, setNotice] = useState(null);
      // 按标的分类看：null = 全部，否则只显示这只票的流水
      const [filter, setFilter] = useState(null);

      const data = trades.data;
      const list = (data && data.trades) || [];
      const real = (data && data.realized) || { total: 0, fees: 0, tradeCount: 0 };
      const bySymbol = (data && data.bySymbol) || {};
      const quotes = (data && data.quotes) || {};

      // 出现过的标的（按首现顺序），给筛选胶囊用
      const symList = [];
      for (const t of list) {
        if (!symList.some((s) => s.symbol === t.symbol)) {
          symList.push({ symbol: t.symbol, name: t.name || t.symbol });
        }
      }
      const view = filter ? list.filter((t) => t.symbol === filter) : list;

      const submit = async () => {
        setErr(null);
        setNotice(null);
        if (!symbol.trim()) { setErr('请填写股票代码或名称'); return; }
        if (!(Number(price) > 0)) { setErr('成交价必须大于 0'); return; }
        if (!(Number(shares) > 0)) { setErr('股数必须大于 0'); return; }
        setBusy(true);
        try {
          await trades.addTrade({
            symbol: symbol.trim(),
            side,
            price: Number(price),
            shares: Number(shares),
            fee: fee === '' ? 0 : Number(fee),
            date: date || undefined,
          });
          setNotice(`已记一笔${side === 'buy' ? '买入' : '卖出'}：${symbol.trim()}`);
          setPrice('');
          setShares('');
          setFee('');
        } catch (e) {
          setErr(e && e.message ? e.message : String(e));
        } finally {
          setBusy(false);
        }
      };

      const apply = async () => {
        setErr(null);
        try {
          const r = await onApply();
          setNotice(`已按流水同步持仓，更新了 ${r && r.changed != null ? r.changed : 0} 只`);
        } catch (e) {
          setErr(e && e.message ? e.message : String(e));
        }
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { className: 'dst-sum' },
          h('span', null, '已实现盈亏 ', h('b', { className: dirClass(real.total) }, fmtSigned(real.total))),
          h('span', null, '手续费 ', h('b', null, nf(real.fees))),
          h('span', null, '流水 ', h('b', null, `${real.tradeCount} 笔`)),
        ),

        h('div', { className: 'dst-form' },
          h('div', { className: 'dst-seg' },
            [['buy', '买入'], ['sell', '卖出']].map(([v, l]) =>
              h('button', { key: v, className: side === v ? 'dst-on' : '', onClick: () => setSide(v) }, l)),
          ),
          h(SymbolPick, { items, symbol, setSymbol, onEnter: submit }),
          h('input', {
            className: 'dst-input dst-num', placeholder: '成交价', value: price,
            onChange: (e) => setPrice(e.target.value),
          }),
          h('input', {
            className: 'dst-input dst-num', placeholder: '股数', value: shares,
            onChange: (e) => setShares(e.target.value),
          }),
          h('input', {
            className: 'dst-input dst-num', placeholder: '手续费', value: fee,
            onChange: (e) => setFee(e.target.value),
          }),
          h('input', {
            className: 'dst-input', type: 'date', value: date, title: '成交日期，留空为今天',
            onChange: (e) => setDate(e.target.value),
          }),
          h('button', { className: 'dst-btn-primary', onClick: submit, disabled: busy }, busy ? '记录中…' : '记一笔'),
        ),

        err ? h('div', { className: 'dst-err' }, err) : null,
        notice ? h('div', { className: 'dst-note' }, notice) : null,

        h('div', { className: 'dst-row' },
          h('button', {
            className: 'dst-btn-ghost', onClick: apply,
            title: '把每只票的流水整本重放一遍，覆盖清单里的股数与成本价。流水没记全的票别点——会把手输的持仓覆盖成流水推出来的数。',
          }, '按流水重算持仓'),
          h('button', {
            className: 'dst-btn-ghost',
            onClick: async () => {
              if (typeof confirm === 'function' && !confirm('确定清空全部交易流水？')) return;
              await trades.clearTrades();
            },
          }, '清空流水'),
          h('span', { className: 'dst-spacer' }),
          h('button', { className: 'dst-btn-ghost', onClick: () => trades.reload() },
            trades.busy ? '刷新中…' : '刷新'),
        ),

        trades.error ? h('div', { className: 'dst-err' }, trades.error) : null,

        symList.length > 1
          ? h('div', { className: 'dst-symfilter' },
              h('button', {
                className: `dst-sf ${filter == null ? 'dst-on' : ''}`,
                title: '显示所有标的的流水',
                onClick: () => setFilter(null),
              }, '全部'),
              symList.map((s) => h('button', {
                key: s.symbol,
                className: `dst-sf ${filter === s.symbol ? 'dst-on' : ''}`,
                title: `只看 ${s.name} 的流水`,
                onClick: () => setFilter(filter === s.symbol ? null : s.symbol),
              }, s.name)),
            )
          : null,

        !list.length
          ? h('div', { className: 'dst-empty' }, '还没有交易流水。记一笔买入试试。')
          : !view.length
            ? h('div', { className: 'dst-empty' }, '这只标的还没有流水，点「全部」看所有记录。')
            : h('table', { className: 'dst-table' },
              h('thead', null, h('tr', null,
                ['日期', '方向', '名称', '价格', '股数', '费用', '金额', '现价', ''].map((t, i) =>
                  h('th', { key: i }, t)),
              )),
              h('tbody', null,
                view.map((t) => {
                  const q = quotes[t.symbol];
                  return h('tr', { key: t.id },
                    h('td', null, t.date),
                    h('td', { className: t.side === 'buy' ? 'dst-up' : 'dst-down' },
                      t.side === 'buy' ? '买入' : '卖出'),
                    h('td', null, t.name || t.symbol),
                    h('td', { className: 'dst-num' }, fmtPrice(t.price, t.code || String(t.symbol || '').replace(/^[a-z]+/, ''))),
                    h('td', { className: 'dst-num' }, nf(t.shares, 0)),
                    h('td', { className: 'dst-num' }, t.fee ? nf(t.fee) : '—'),
                    h('td', { className: 'dst-num' }, fmtMoney(t.price * t.shares)),
                    h('td', { className: 'dst-num' }, q ? fmtPrice(q.price, t.code || String(t.symbol || '').replace(/^[a-z]+/, '')) : '—'),
                    h('td', null,
                      h('button', {
                        className: 'dst-btn', title: '删除这笔',
                        onClick: () => trades.removeTrade(t.id),
                      }, '✕'),
                    ),
                  );
                }),
              ),
            ),

        Object.keys(bySymbol).length
          ? h('div', { className: 'dst-sub' },
              '按标的：',
              Object.keys(bySymbol).map((sym) => {
                const s = bySymbol[sym];
                return h('span', { key: sym, className: 'dst-pill' },
                  `${s.name || sym} ${nf(s.qty, 0)}股 均价${fmtPrice(s.avgCost, s.code)} 已实现${fmtSigned(s.realized)}`);
              }),
            )
          : null,

        h('div', { className: 'dst-note' },
          '已实现盈亏按加权平均成本法算：卖出时用「卖出价 − 当时均价」× 股数，并扣掉手续费。',
          h('br'),
          '记一笔买卖，清单里的持股数和成本价就自动跟着变（买入=加权均价，卖出的盈亏摊到剩下的股上）；成本价也可以直接在表格里手改。',
        ),
      );
    }

    /* ============================================================ *
     * 价格预警
     * ============================================================ */

    function AlertsTab({ ticker }) {
      const state = ticker.state || {};
      const alerts = state.alerts || [];
      const items = (state.items || []).filter((i) => !i.index);

      const [symbol, setSymbol] = useState('');
      const [kind, setKind] = useState('price');
      const [op, setOp] = useState('>=');
      const [value, setValue] = useState('');
      const [busy, setBusy] = useState(false);
      const [err, setErr] = useState(null);
      const [showHistory, setShowHistory] = useState(false);
      // 按标的分类看：null = 全部，否则只显示这只票的预警和触发记录
      const [filter, setFilter] = useState(null);

      const viewAlerts = filter ? alerts.filter((a) => a.symbol === filter) : alerts;
      const allEvents = state.alertEvents || [];
      const viewEvents = filter ? allEvents.filter((ev) => ev.symbol === filter) : allEvents;
      // 出现过（预警或触发记录里）的标的，给筛选胶囊用
      const symList = [];
      for (const a of alerts.concat(allEvents)) {
        if (!symList.some((s) => s.symbol === a.symbol)) {
          symList.push({ symbol: a.symbol, name: a.name || a.symbol });
        }
      }

      // 清空触发历史：清完立刻重拉一次 state，别等下一轮轮询
      const clearHistory = async () => {
        setErr(null);
        try {
          await post('/alerts/history/clear', {});
          await ticker.load(true);
        } catch (e) {
          setErr(e && e.message ? e.message : String(e));
        }
      };

      const submit = async () => {
        setErr(null);
        if (!symbol.trim()) { setErr('请填写股票代码或名称'); return; }
        if (!Number.isFinite(Number(value))) { setErr('预警阈值必须是数字'); return; }
        setBusy(true);
        try {
          await ticker.saveAlert({ symbol: symbol.trim(), kind, op, value: Number(value) });
          setValue('');
        } catch (e) {
          setErr(e && e.message ? e.message : String(e));
        } finally {
          setBusy(false);
        }
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { className: 'dst-form' },
          h('input', {
            className: 'dst-input dst-search', placeholder: '代码 / 名称 / 拼音', value: symbol,
            onChange: (e) => setSymbol(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') submit(); },
            list: 'dst-alert-symbols',
          }),
          items.length
            ? h('datalist', { id: 'dst-alert-symbols' },
                items.map((i) => h('option', { key: i.symbol, value: i.symbol }, `${i.name} ${i.symbol}`)))
            : null,
          h('div', { className: 'dst-seg' },
            [['price', '价格'], ['pct', '涨跌幅']].map(([v, l]) =>
              h('button', { key: v, className: kind === v ? 'dst-on' : '', onClick: () => setKind(v) }, l)),
          ),
          h('div', { className: 'dst-seg' },
            [['>=', '≥'], ['<=', '≤']].map(([v, l]) =>
              h('button', { key: v, className: op === v ? 'dst-on' : '', onClick: () => setOp(v) }, l)),
          ),
          h('input', {
            className: 'dst-input dst-num', placeholder: kind === 'pct' ? '阈值 %' : '阈值',
            value, onChange: (e) => setValue(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') submit(); },
          }),
          h('button', { className: 'dst-btn-primary', onClick: submit, disabled: busy },
            busy ? '保存中…' : '加预警'),
        ),

        err ? h('div', { className: 'dst-err' }, err) : null,
        ticker.error ? h('div', { className: 'dst-err' }, ticker.error) : null,

        symList.length > 1
          ? h('div', { className: 'dst-symfilter' },
              h('button', {
                className: `dst-sf ${filter == null ? 'dst-on' : ''}`,
                title: '显示所有标的的预警',
                onClick: () => setFilter(null),
              }, '全部'),
              symList.map((s) => h('button', {
                key: s.symbol,
                className: `dst-sf ${filter === s.symbol ? 'dst-on' : ''}`,
                title: `只看 ${s.name} 的预警`,
                onClick: () => setFilter(filter === s.symbol ? null : s.symbol),
              }, s.name)),
            )
          : null,

        !alerts.length
          ? h('div', { className: 'dst-empty' }, '还没有预警。比如：贵州茅台 价格 ≥ 1400，或 涨跌幅 ≤ -3 提醒抄底。')
          : !viewAlerts.length
            ? h('div', { className: 'dst-empty' }, '这只标的还没有预警，点「全部」看所有记录。')
            : h('table', { className: 'dst-table' },
              h('thead', null, h('tr', null,
                ['名称', '条件', '当前', '状态', ''].map((t, i) => h('th', { key: i }, t)),
              )),
              h('tbody', null,
                viewAlerts.map((a) => h('tr', {
                  key: a.id,
                  className: a.hit ? 'dst-hit-row' : '',
                },
                  h('td', null, a.name || a.symbol),
                  h('td', null, `${a.kind === 'pct' ? '涨跌幅' : '价格'} ${a.op} ${a.value}${a.kind === 'pct' ? '%' : ''}`),
                  h('td', { className: 'dst-num' }, a.current == null ? '—' : a.kind === 'pct' ? fmtPct(a.current) : fmtPrice(a.current, a.code)),
                  h('td', null,
                    h('span', { className: `dst-pill ${a.hit ? 'dst-hit' : a.enabled === false ? '' : 'dst-on'}` },
                      a.hit ? '已触发' : a.enabled === false ? '已停用' : '监控中'),
                  ),
                  h('td', null,
                    a.hit
                      ? h('button', { className: 'dst-btn', title: '知道了，重新监控', onClick: () => ticker.ackAlert(a.id) }, '✓')
                      : null,
                    h('button', {
                      className: 'dst-btn',
                      title: a.enabled === false ? '启用' : '停用',
                      onClick: () => ticker.saveAlert({ id: a.id, enabled: a.enabled === false }),
                    }, a.enabled === false ? '○' : '●'),
                    h('button', { className: 'dst-btn', title: '删除', onClick: () => ticker.removeAlert(a.id) }, '✕'),
                  ),
                )),
              ),
            ),

        h('div', { className: 'dst-note' },
          '预警在后台每轮行情刷新时判定；触发后右下角弹提示，点「✓」重新武装。',
        ),

        // 触发历史：只记「什么时候、哪只、什么条件、当时价」，落盘保存，重启不丢
        (() => {
          const events = viewEvents;
          return h('div', { className: 'dst-history' },
            h('div', { className: 'dst-history-head' },
              h('button', {
                className: 'dst-btn',
                title: '展开/收起触发记录',
                onClick: () => setShowHistory((v) => !v),
              }, `${showHistory ? '收起历史' : '触发历史'}${events.length ? ` (${events.length})` : ''}`),
              showHistory && events.length
                ? h('button', { className: 'dst-btn', title: '清空所有触发记录', onClick: clearHistory }, '清空')
                : null,
            ),
            showHistory
              ? events.length
                ? h('table', { className: 'dst-table dst-history-table' },
                    h('thead', null, h('tr', null,
                      ['时间', '名称', '条件', '触发价'].map((t, i) => h('th', { key: i }, t)),
                    )),
                    h('tbody', null,
                      events.map((ev) => h('tr', { key: ev.id || `${ev.symbol}-${ev.at}` },
                        h('td', { className: 'dst-dim' }, fmtWhen(ev.at) || '—'),
                        h('td', null, ev.name || ev.symbol),
                        h('td', null,
                          `${ev.kind === 'pct' ? '涨跌幅' : '价格'} ${ev.op} ${ev.value}${ev.kind === 'pct' ? '%' : ''}`),
                        h('td', { className: 'dst-num' },
                          ev.current == null ? '—' : ev.kind === 'pct' ? fmtPct(ev.current) : fmtPrice(ev.current, ev.code)),
                      )),
                    ),
                  )
                : h('div', { className: 'dst-empty' }, '还没有触发记录。')
              : null,
          );
        })(),
      );
    }

    /* ============================================================ *
     * 主组件
     * ============================================================ */

    /* ---------------- AI 分析 ----------------
     * 数据包在宿主侧组装（那边拿到的都是现算的数字），这里只负责：选模型、发起、
     * 把 NDJSON 增量拼成正文。模型调用走 DSH 自己的模型服务，插件不碰密钥。
     */

    const AI_KLINE_TOGGLES = [
      ['aiKline', '日K'],
      ['aiDay3', '3日K'],
      ['aiDay5', '5日K'],
      ['aiWeek', '周K'],
      ['aiMonth', '月K'],
    ];
    const AI_EXTRA_TOGGLES = [
      ['aiBook', '盘口'],
      ['aiTrades', '流水'],
      ['aiIndex', '大盘'],
      ['aiFlow', '资金流'],
      ['aiHoldings', '成分股'],
      ['aiShare', '份额'],
      ['aiSector', '板块'],
      ['aiFund', '基本面'],
    ];
    /** 日K/分时/盘口这些默认开；后面补的周期（3/5日、周、月）显式 true 才喂 */
    const AI_OPT_IN = ['aiDay3', 'aiDay5', 'aiWeek', 'aiMonth'];
    const aiToggleOn = (key, settings) =>
      AI_OPT_IN.includes(key) ? settings[key] === true : settings[key] !== false;

    /** 读取模型目录（宿主把 dsh-llm 的提供方与模型转发出来） */
    function useModels(active) {
      const [data, setData] = useState(null);
      const [error, setError] = useState(null);
      const [loading, setLoading] = useState(false);
      const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
          const res = await fetch(`${API}/ai/models`, { redirect: 'error' });
          if (!res.ok) throw new Error(`宿主返回 HTTP ${res.status}`);
          const json = await res.json();
          if (!json || json.ok === false) throw new Error((json && json.error) || '读不到模型目录');
          setData(json);
        } catch (err) {
          setError(err && err.message ? err.message : String(err));
        } finally {
          setLoading(false);
        }
      }, []);
      useEffect(() => { if (active && data === null && !loading) load(); }, [active, data, loading, load]);
      return { data, error, loading, reload: load };
    }

    /* 分析状态放在模块级单例里：切走标签/侧栏重挂组件时，正文和进行中的流都还在。
       组件卸载只退订、不 abort —— 以前切到「持仓」再回来会打断并丢掉分析，就是因为这一步。 */
    const analysisStore = (() => {
      const empty = () => ({
        phase: 'idle', text: '', reasoning: '', meta: null, usage: null,
        elapsed: 0, error: null, symbol: null, provider: '', model: '', finish: null,
        code: null, cancelled: false, at: null, historyId: null,
        plan: null, pack: '', alertCount: 0, promptVersion: '',
      });
      let st = empty();
      const listeners = new Set();
      let ctrl = null;
      const emit = () => {
        for (const fn of [...listeners]) {
          try { fn(st); } catch { /* 单个订阅者出错不影响其他订阅者 */ }
        }
      };
      const patch = (next) => {
        st = typeof next === 'function' ? next(st) : { ...st, ...next };
        emit();
      };
      const cancel = () => { if (ctrl) ctrl.abort(); };
      const reset = () => { patch(empty()); };
      /** 回看一条历史记录：只换展示，不调模型 */
      const showHistory = (rec) => {
        if (!rec) return;
        patch({
          ...empty(),
          phase: 'done',
          text: String(rec.text || ''),
          meta: { chars: rec.chars || 0, has: Array.isArray(rec.has) ? rec.has : [] },
          usage: rec.usage || null,
          elapsed: rec.elapsedMs || 0,
          symbol: rec.symbol || null,
          provider: rec.provider || '',
          model: rec.model || '',
          finish: rec.finish || 'stop',
          at: rec.at || null,
          historyId: rec.id || null,
          plan: rec.plan || null,
          pack: rec.pack || '',
          alertCount: Array.isArray(rec.alerts) ? rec.alerts.length : (Number(rec.alertCount) || 0),
          promptVersion: rec.promptVersion || '',
          chats: Array.isArray(rec.chats) ? rec.chats : [],
        });
      };
      const run = async (body) => {
        if (ctrl) ctrl.abort();
        const c = new AbortController();
        ctrl = c;
        const t0 = Date.now();
        patch({ ...empty(), phase: 'running', symbol: body.symbol, provider: body.provider, model: body.model });
        try {
          await streamAnalyze(body, (evt) => {
            if (evt.type === 'meta') {
              patch((s) => ({ ...s, meta: evt.meta || null, provider: evt.provider || s.provider, model: evt.model || s.model }));
            } else if (evt.type === 'delta') {
              patch((s) => ({ ...s, text: s.text + (evt.text || '') }));
            } else if (evt.type === 'reasoning') {
              patch((s) => ({ ...s, reasoning: s.reasoning + (evt.text || '') }));
            } else if (evt.type === 'done') {
              patch((s) => ({
                ...s,
                phase: 'done',
                text: typeof evt.text === 'string' && evt.text ? evt.text : s.text,
                usage: evt.usage || null,
                elapsed: evt.elapsedMs || (Date.now() - t0),
                finish: evt.finish || null,
                code: evt.code || null,
                error: evt.error || null,
                at: evt.at || Date.now(),
                historyId: evt.recordId || null,
                plan: evt.plan || null,
                alertCount: Number(evt.alerts) || 0,
                promptVersion: evt.promptVersion || '',
              }));
            } else if (evt.type === 'error') {
              patch((s) => ({ ...s, phase: 'error', error: evt.error || '分析失败' }));
            }
          }, c.signal);
          patch((s) => (s.phase === 'running'
            ? { ...s, phase: s.text ? 'done' : 'error', error: s.text ? null : (s.error || '连接中断') }
            : s));
        } catch (err) {
          if (err && err.name === 'AbortError') {
            // 用户主动取消：保留半截结论并说明，不当作错误
            patch((s) => ({ ...s, phase: s.text ? 'done' : 'idle', elapsed: Date.now() - t0, cancelled: true }));
            return;
          }
          patch((s) => ({ ...s, phase: 'error', error: (err && err.message) || String(err) }));
        } finally {
          if (ctrl === c) ctrl = null;
        }
      };
      return {
        get state() { return st; },
        subscribe(fn) {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
        run, cancel, reset, showHistory,
      };
    })();

    /** 订阅模块级分析状态；卸载只退订，不打断正在跑的流 */
    function useAnalysis() {
      const [st, setSt] = useState(analysisStore.state);
      useEffect(() => analysisStore.subscribe(setSt), []);
      return {
        st,
        run: analysisStore.run,
        cancel: analysisStore.cancel,
        reset: analysisStore.reset,
        showHistory: analysisStore.showHistory,
      };
    }

    /** 模块级追问状态：切标签/切栏不丢。挂 analysisId，历史回看时用 chats 回填 */
    const chatStore = (() => {
      const fresh = () => ({
        open: false, analysisId: null, quote: '', messages: [],
        phase: 'idle', error: null, streaming: '', usage: null,
      });
      let st = fresh();
      const listeners = new Set();
      let ctrl = null;
      const emit = () => { for (const fn of listeners) { try { fn(st); } catch { /* ignore */ } } };
      const set = (patch) => {
        st = Object.assign({}, st, typeof patch === 'function' ? patch(st) : patch);
        emit();
      };
      const reset = () => {
        if (ctrl) { try { ctrl.abort(); } catch { /* ignore */ } ctrl = null; }
        st = fresh();
        emit();
      };
      const open = (quote) => set({ open: true, quote: String(quote || '').slice(0, 600) });
      const close = () => set({ open: false });
      const bind = (analysisId, chats) => {
        const msgs = Array.isArray(chats)
          ? chats.map((m) => ({ role: m.role, content: String(m.content || ''), quote: String(m.quote || '') }))
          : [];
        set({ analysisId: analysisId || null, messages: msgs, streaming: '', phase: 'idle', error: null, quote: '' });
      };
      const clearQuote = () => set({ quote: '' });
      const cancel = () => {
        if (ctrl) { try { ctrl.abort(); } catch { /* ignore */ } }
        ctrl = null;
        set({ phase: 'idle', streaming: '' });
      };
      const send = async (question, opts = {}) => {
        const q = String(question || '').trim();
        if (!q) return;
        if (!st.analysisId) {
          set({ open: true, error: '这次分析还没存进历史，等复盘跑完再追问' });
          return;
        }
        if (st.phase === 'running') return;
        const analysisId = st.analysisId;
        const quote = st.quote;
        const history = st.messages.map((m) => ({ role: m.role, content: m.content }));
        set((cur) => ({
          open: true, phase: 'running', error: null, streaming: '',
          messages: [...cur.messages, { role: 'user', content: q, quote: cur.quote }],
        }));
        ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        try {
          await streamChat(
            { analysisId, question: q, quote, history, provider: opts.provider, model: opts.model },
            (evt) => {
              if (!evt || !evt.type) return;
              if (evt.type === 'delta') set((cur) => ({ streaming: cur.streaming + (evt.text || '') }));
              else if (evt.type === 'error') set({ error: evt.error || '追问失败' });
              else if (evt.type === 'done') {
                set((cur) => {
                  const text = String(evt.text || cur.streaming || '');
                  const msgs = cur.messages.slice();
                  if (text.trim()) msgs.push({ role: 'assistant', content: text, quote: '' });
                  return {
                    phase: 'idle', streaming: '', error: evt.error || null, messages: msgs,
                    usage: evt.usage || cur.usage, quote: '',
                  };
                });
              }
            },
            ctrl ? ctrl.signal : undefined,
          );
        } catch (err) {
          if (err && err.name === 'AbortError') set({ phase: 'idle', streaming: '' });
          else set({ phase: 'idle', streaming: '', error: err && err.message ? err.message : String(err) });
        } finally {
          ctrl = null;
        }
      };
      const subscribe = (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
      return {
        get state() { return st; },
        subscribe, reset, open, close, bind, send, cancel, clearQuote,
      };
    })();

    function useChat() {
      const [st, setSt] = useState(chatStore.state);
      useEffect(() => chatStore.subscribe(setSt), []);
      return {
        st,
        open: chatStore.open,
        close: chatStore.close,
        bind: chatStore.bind,
        send: chatStore.send,
        cancel: chatStore.cancel,
        reset: chatStore.reset,
        clearQuote: chatStore.clearQuote,
      };
    }

    /** 历史分析列表（摘要）。reload() 用于分析完成后、删除记录后刷新；
     *  symbol 传了就只看这只标的的记录（传 null 看全部） */
    function useHistory(active, symbol = null) {
      const [items, setItems] = useState([]);
      const [error, setError] = useState(null);
      const [tick, setTick] = useState(0);
      const load = useCallback(async () => {
        try {
          const q = symbol ? `&symbol=${encodeURIComponent(symbol)}` : '';
          const res = await fetch(`${API}/ai/history?limit=20${q}`, { redirect: 'error' });
          if (!res.ok) throw new Error(`宿主返回 HTTP ${res.status}`);
          const json = await res.json();
          if (!json || json.ok === false) throw new Error((json && json.error) || '读不到历史记录');
          setItems(Array.isArray(json.items) ? json.items : []);
          setError(null);
        } catch (err) {
          setError(err && err.message ? err.message : String(err));
        }
      }, [symbol]);
      useEffect(() => { if (active) load(); }, [active, tick, load]);
      const reload = useCallback(() => setTick((n) => n + 1), []);
      return { items, error, reload, load };
    }

    /** 逐行读 NDJSON 的接口（分析 / 追问共用） */
    async function streamNdjson(path, body, onEvent, signal) {
      const res = await fetch(`${API}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
        redirect: 'error',
      });
      if (!res.ok) throw new Error(`宿主返回 HTTP ${res.status}`);
      const ctype = res.headers.get('Content-Type') || '';
      if (!/ndjson/.test(ctype)) {
        // 宿主在流开始前就拒绝了（缺参数、没挂模型服务等），这里是结构化 JSON
        const data = await res.json().catch(() => null);
        throw new Error((data && data.error) || '宿主没有返回分析流');
      }
      if (!res.body || typeof res.body.getReader !== 'function') {
        // 不支持流式读取时退化成一次性解析
        const raw = await res.text();
        for (const line of raw.split('\n')) {
          const t = line.trim();
          if (!t) continue;
          try { onEvent(JSON.parse(t)); } catch { /* 忽略半行 */ }
        }
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try { onEvent(JSON.parse(line)); } catch { /* 忽略半行 */ }
        }
      }
      buf += decoder.decode();
      const tail = buf.trim();
      if (tail) { try { onEvent(JSON.parse(tail)); } catch { /* 忽略 */ } }
    }

    function streamAnalyze(body, onEvent, signal) {
      return streamNdjson('/ai/analyze', body, onEvent, signal);
    }

    function streamChat(body, onEvent, signal) {
      return streamNdjson('/ai/chat', body, onEvent, signal);
    }

    /** 行内 **加粗** -> span（不引第三方 Markdown 库） */
    function inlineRich(text, keyBase) {
      const out = [];
      const re = /\*\*([^*]+)\*\*/g;
      let last = 0;
      let m;
      let i = 0;
      while ((m = re.exec(text)) !== null) {
        if (m.index > last) out.push(text.slice(last, m.index));
        out.push(h('span', { key: `${keyBase}-b${i++}`, className: 'dst-ai-strong' }, m[1]));
        last = m.index + m[0].length;
      }
      if (last < text.length) out.push(text.slice(last));
      return out;
    }

    /** 去掉正文末尾给机器看的 json 代码块；结构化数据已经渲染成卡片 */
    function stripPlan(text) {
      return String(text || '')
        .replace(/```(?:json)?\s*\{[\s\S]*?"(?:levels|stance)"[\s\S]*?```/gi, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }

    /** 极简 Markdown 渲染：### 小标题 / - 列表 / **加粗** / 空行分段 */
    function renderRich(text) {
      const nodes = [];
      let listBuf = [];
      let listKey = 0;
      const flush = (k) => {
        if (!listBuf.length) return;
        const items = listBuf;
        listBuf = [];
        nodes.push(h('ul', { key: `ul-${k}`, className: 'dst-ai-ul' },
          items.map((li, i) => h('li', { key: i }, inlineRich(li, `li-${k}-${i}`)))));
      };
      String(text || '').split('\n').forEach((raw, i) => {
        const line = raw.replace(/\s+$/, '');
        const head = /^#{1,6}\s*(.+)$/.exec(line);
        if (head) {
          flush(`${listKey++}`);
          nodes.push(h('div', { key: `h-${i}`, className: 'dst-ai-h' }, inlineRich(head[1], `h-${i}`)));
          return;
        }
        const item = /^\s*(?:[-*·]|\d+[.、)])\s+(.+)$/.exec(line);
        if (item) { listBuf.push(item[1]); return; }
        flush(`${listKey++}`);
        if (!line.trim()) return;
        nodes.push(h('p', { key: `p-${i}`, className: 'dst-ai-p' }, inlineRich(line, `p-${i}`)));
      });
      flush(`${listKey++}`);
      return nodes;
    }

