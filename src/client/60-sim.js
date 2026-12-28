/* ==== src/client/60-sim.js —— 由 scripts/build-client.mjs 拼接，改这里而不是 lib/client.js ==== */
    /* ============================================================ *
     * 交易流水（加权平均成本法）
     * ============================================================ */

    /* ============================================================ *
     * 模拟盘（纸交易）
     * 记一笔买卖完全不动真实持仓与流水：服务端用 simTrades 单独算
     * 现金/FIFO 持仓/已实现盈亏。买卖都不允许做空、买入不许超钱。
     * ============================================================ */

    /* 标的选择器：默认从清单（自选 + 持仓）下拉里选，不用手打代码；
       选「其他…手动输入」才切回原来的搜索框（清单里没有的票用）。 */
    function SymbolPick({ items, symbol, setSymbol, onEnter }) {
      const [manual, setManual] = useState(false);
      const list = items || [];
      const known = list.some((it) => it.symbol === symbol);
      const onKey = (e) => { if (e.key === 'Enter' && onEnter) onEnter(); };
      if (manual || !list.length) {
        return h('div', { style: { display: 'flex', gap: '4px' } },
          h('input', {
            className: 'dst-input dst-search',
            placeholder: list.length ? '代码 / 名称 / 拼音' : '代码 / 名称 / 拼音（清单里还没有标的）',
            value: symbol, onChange: (e) => setSymbol(e.target.value), onKeyDown: onKey,
          }),
          list.length
            ? h('button', { className: 'dst-btn', title: '改从清单里选', onClick: () => { setManual(false); setSymbol(''); } }, '清单')
            : null,
        );
      }
      return h('select', {
        className: 'dst-input', value: known ? symbol : '',
        onChange: (e) => {
          const v = e.target.value;
          if (v === '__manual') { setManual(true); setSymbol(''); } else setSymbol(v);
        },
        onKeyDown: onKey,
        title: '从清单（自选 + 持仓）里选标的',
      },
        h('option', { value: '' }, list.length ? '从清单里选标的…' : '清单里还没有标的'),
        list.map((it) => h('option', { key: it.symbol, value: it.symbol }, `${it.name}（${it.code}）`)),
        h('option', { value: '__manual' }, '其他…手动输入'),
      );
    }

    /* 模拟盘里的折叠区：默认收起，标题行带一行摘要（条数/金额）。用原生 <details>：
       不要额外 state，键盘可达，内容始终在 DOM 里（查找、打印都能命中）。 */
    function SimFold({ title, hint, id, children, onToggle }) {
      return h('details', { className: 'dst-fold', id, onToggle },
        h('summary', { className: 'dst-fold-h' },
          h('span', { className: 'dst-fold-t' }, title),
          hint ? h('span', { className: 'dst-fold-hint' }, hint) : null,
        ),
        h('div', { className: 'dst-fold-body' }, children),
      );
    }

    /* 量化面板：四层（信号→组合→风控→执行）的参数与体检。
       它和「策略规则」是两个独立引擎，共用模拟盘账本。
       面板只做三件事：给出当前排名（为什么买）、给出风控体检（还能买多少）、给出历史体检（这套参数过去行不行）。 */
    function QuantPanel({ quant, patchSettings, items }) {
      const [busy, setBusy] = useState(false);
      const [bt, setBt] = useState(null);
      const [btBusy, setBtBusy] = useState(false);
      const [err, setErr] = useState(null);
      const [openRank, setOpenRank] = useState(null);

      const data = quant.data || null;
      const cfg = (data && data.simQuant) || (data && data.cfg) || {};
      const risk = (data && data.risk) || null;
      const scored = (data && data.scored) || [];
      const exits = (data && data.exits) || [];
      const exitWaits = (data && data.exitWaits) || [];
      /* 日内闸门体检（v1.16.8）：{now, phase:'watch'|'confirm'|'force', start, force, volMin} */
      const intraday = (data && data.intraday) || null;
      const uni = (data && data.universe) || null;
      const deduped = (data && data.deduped) || [];
      const budget = (data && data.budget) || null;
      const factors = (data && data.factors) || {};
      /* 因子权重（v1.16.12）：每个因子的可调上下限与默认值都由宿主 /quant/state 给，客户端不另写一套 */
      const weights = (cfg && cfg.weights && typeof cfg.weights === 'object') ? cfg.weights : {};
      const wBounds = (data && data.weightBounds && typeof data.weightBounds === 'object') ? data.weightBounds : {};
      const wDefaults = (data && data.defaultWeights && typeof data.defaultWeights === 'object') ? data.defaultWeights : {};
      const weightKeys = Object.keys(wBounds);
      /* 权重存在 cfg.weights 里，不能直接走 commitNum（那只改 cfg 顶层键）；
         失焦/回车提交整个 weights 对象（{...cfg, weights} 不丢其余参数）。 */
      const commitWeight = (k, raw) => {
        const text = String(raw == null ? '' : raw).trim();
        const v = text === '' ? null : Number(text);
        setDraft((d) => { const n = { ...d }; delete n['w.' + k]; return n; });
        if (v != null && !Number.isFinite(v)) return;
        const cur = weights[k] == null ? null : Number(weights[k]);
        if (v === cur) return;
        setCfg({ weights: { ...weights, [k]: v } });
      };
      /* 调仓日提示：宿主 /quant/state 的 rebalance（交易日计数 + 脏 lastRun 不算数） */
      const rb = (data && data.rebalance && typeof data.rebalance === 'object') ? data.rebalance : null;
      const qrDay = (k) => (/^\d{8}$/.test(String(k || '')) ? `${String(k).slice(4, 6)}-${String(k).slice(6, 8)}` : '');
      const rbNote = (() => {
        if (!rb) return null;
        const every = rb.every || cfg.rebalanceEvery || 5;
        const smart = cfg.rebalanceMode === 'smart';
        if (rb.due) {
          if (rb.early) return `智能提前调仓：${rb.reason || '评分差触发'}；今天只卖不买，新买入等固定调仓日`;
          if (rb.stale) return `已到调仓日：上次记的 ${qrDay(rb.stale)} 其实没成交，不算数；下个成交时段会自动调仓（每 ${every} 个交易日）`;
          if (rb.lastRun) return `已到调仓日：距上次 ${qrDay(rb.lastRun)} 已 ${rb.days == null ? every : rb.days} 个交易日，下个成交时段自动调仓`;
          return `还没调过仓：下个成交时段自动建仓/调仓（每 ${every} 个交易日）`;
        }
        const smartTip = smart && rb.reason ? `；智能：${rb.reason}` : '';
        return `每 ${every} 个交易日调一次：上次 ${qrDay(rb.lastRun)}，下次调仓 ${qrDay(rb.next)}（已过 ${rb.days} 个交易日）；非调仓日只盯止损/追踪止盈${smartTip}`;
      })();

      /* 写参数：只改传进来的那几个键，其余保持原样（不能整体覆盖，否则 lastRun 等会被抹掉） */
      const setCfg = async (patch) => {
        setErr(null);
        try {
          await patchSettings({ simQuant: { ...cfg, ...patch } });
          quant.reload();
        } catch (e) { setErr((e && e.message) || String(e)); }
      };

      /* 数字输入的编辑草稿：输入过程中不提交，失焦/回车才落到宿主。
         提交后清掉草稿，让输入框回到服务端的真值（服务端可能钳位/取整）。 */
      const [draft, setDraft] = useState({});
      const commitNum = (k, raw) => {
        const text = String(raw == null ? '' : raw).trim();
        const v = text === '' ? null : Number(text);
        if (v != null && !Number.isFinite(v)) { setDraft((d) => { const n = { ...d }; delete n[k]; return n; }); return; }
        const cur = cfg[k] == null ? null : Number(cfg[k]);
        setDraft((d) => { const n = { ...d }; delete n[k]; return n; });
        if (v === cur) return;
        setCfg({ [k]: v });
      };
      /* 时点输入（HH:MM）：和数字一样，失焦/回车才提交；服务端会归一化/钳位，提交后清草稿回填真值 */
      const commitClock = (k, raw) => {
        const text = String(raw == null ? '' : raw).trim();
        const cur = cfg[k] == null ? '' : String(cfg[k]);
        setDraft((d) => { const n = { ...d }; delete n[k]; return n; });
        if (text === cur) return;
        setCfg({ [k]: text });
      };
      const clock = (k, label, tip) => h('label', {
        style: { display: 'flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' },
        title: tip,
      },
        h('span', { className: 'dst-note' }, label),
        h('input', {
          type: 'text', className: 'dst-input dst-num', title: tip, placeholder: 'HH:MM', maxLength: 5,
          value: draft[k] != null ? draft[k] : (cfg[k] == null ? '' : String(cfg[k])),
          onChange: (e) => setDraft((d) => ({ ...d, [k]: e.target.value })),
          onBlur: (e) => commitClock(k, e.target.value),
          onKeyDown: (e) => {
            if (e.key === 'Enter') { e.preventDefault(); commitClock(k, e.currentTarget.value); e.currentTarget.blur(); }
            if (e.key === 'Escape') { setDraft((d) => { const n = { ...d }; delete n[k]; return n; }); e.currentTarget.blur(); }
          },
        }),
      );

      const runBacktest = async () => {
        setBtBusy(true); setErr(null);
        /* 先清掉上一次的结果再跑：失败时如果留着旧指标，
           用户会以为「新参数跑出来还是这个数」，比不显示危险得多。 */
        setBt(null);
        try {
          const r = await post('/quant/backtest', { cfg });
          if (r && r.ok === false) throw new Error(r.error || '回测失败');
          setBt(r);
        } catch (e) { setErr((e && e.message) || String(e)); }
        finally { setBtBusy(false); }
      };

      const num = (k, label, tip, step = 1) => h('label', {
        style: { display: 'flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' },
        title: tip,
      },
        h('span', { className: 'dst-note' }, label),
        h('input', {
          type: 'number', className: 'dst-input dst-num', step, title: tip,
          /* 输入期间只改草稿，失焦/回车才提交。
             直接 onChange 提交的话，输「25」会先按 2 存一次、再按 25 存一次，
             两次 PATCH 还会互相覆盖，光标也会被服务端回填的值打断。 */
          value: draft[k] != null ? draft[k] : (cfg[k] == null ? '' : String(cfg[k])),
          onChange: (e) => setDraft((d) => ({ ...d, [k]: e.target.value })),
          onBlur: (e) => commitNum(k, e.target.value),
          onKeyDown: (e) => {
            if (e.key === 'Enter') { e.preventDefault(); commitNum(k, e.currentTarget.value); e.currentTarget.blur(); }
            if (e.key === 'Escape') { setDraft((d) => { const n = { ...d }; delete n[k]; return n; }); e.currentTarget.blur(); }
          },
        }),
      );

      /* 加载失败不能只丢一行字：那样「重算排名」按钮也一起没了，
         用户只能关掉折叠块再展开才能重试。这里保留一个重试入口。 */
      if (quant.err) {
        return h('div', { className: 'dst-quant' },
          h('div', { className: 'dst-note dst-up' }, `量化数据加载失败：${quant.err}`),
          h('div', { className: 'dst-form', style: { alignItems: 'center', marginTop: '6px' } },
            h('button', {
              className: 'dst-btn', disabled: busy,
              title: '重新取一遍候选池日 K 并重算排名',
              onClick: async () => { setBusy(true); try { await quant.reload(); } finally { setBusy(false); } },
            }, busy ? '重试中…' : '重算排名'),
            h('span', { className: 'dst-note' }, '本次失败通常是行情接口抖动，稍后重试即可'),
          ),
        );
      }

      return h('div', { className: 'dst-quant' },
        h('div', { className: 'dst-form', style: { alignItems: 'center' } },
          h('label', {
            style: { display: 'flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap' },
            title: '开启后每个调仓日按「全体排序 → 只买前 K 名 → 风控给多少买多少」自动交易；非调仓日只跑止损/追踪止盈',
          },
            h('input', {
              type: 'checkbox', checked: cfg.enabled === true, title: '量化交易开关',
              onChange: (e) => setCfg({ enabled: e.target.checked }),
            }),
            '启用',
          ),
          h('button', {
            className: 'dst-btn', disabled: busy,
            title: '立刻按当前参数算一遍排名和下单计划（只是算，不成交）',
            onClick: async () => { setBusy(true); try { await quant.reload(); } finally { setBusy(false); } },
          }, busy ? '计算中…' : '重算排名'),
          h('span', { className: 'dst-note' },
            /* 池子要说清来源：只报一个数字时，用户会以为「候选 31 只」是自己自选里的 31 只。
               missing 也报出来——取不到 K 的标的会静默不参与排名，不说就等于偷偷缩池。 */
            uni
              ? (uni.scope === 'watch'
                  ? `候选 ${uni.used}/${uni.total} 只（自选 + 持仓）`
                  : `候选 ${uni.used} 只（随机抽 ${uni.poolPicked || 0}/${uni.poolSize || 0} + 自选 + 持仓）${uni.missing && uni.missing.length ? ` · 缺 K ${uni.missing.length}` : ''}`)
              : ''),
        ),

        /* 选股范围：两档，直接决定「这些分数是在什么池子里比的」。
           单独一行是因为它比别的参数更能改变结论，塞进按钮中间会被当成装饰。 */
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px', fontSize: '11px', flexWrap: 'wrap' } },
          h('span', { className: 'dst-note' }, '范围'),
          h('div', { className: 'dst-seg' },
            h('button', {
              className: (cfg.scope === 'watch' ? 'dst-on' : ''),
              title: '只在自己盯的票里挑。池子小的时候排名≈自选排序，横截面没有说服力。',
              onClick: () => setCfg({ scope: 'watch' }),
            }, '自选'),
            h('button', {
              className: (cfg.scope === 'watch' ? '' : 'dst-on'),
              title: `从内置 ${uni && uni.poolSize ? uni.poolSize : 31} 只主流 ETF 里按日期随机抽一批（换日换一批，当天固定）。\n这样能扫到自己没盯过的品种，排名也才有横截面意义。`,
              onClick: () => setCfg({ scope: 'random' }),
            }, '随机'),
          ),
          cfg.scope === 'watch'
            ? null
            : h('label', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
                h('span', { className: 'dst-note' }, '抽'),
                h('input', {
                  className: 'dst-input dst-num', type: 'number', value: cfg.randomPick == null ? 14 : cfg.randomPick,
                  min: 3, max: 40, step: 1, title: '随机模式下从内置池抽几只',
                  onChange: (e) => setCfg({ randomPick: Math.max(3, Math.min(40, Math.round(Number(e.target.value) || 14))) }),
                }),
                h('span', { className: 'dst-note' }, '只'),
              ),
          h('label', {
            style: { display: 'flex', alignItems: 'center', gap: '4px', marginLeft: 'auto' },
            title: '同一种底层资产只留一只：黄金ETF华安和黄金ETF工银只进一个，\n否则看着是两只票、实际是同一个仓位翻倍。',
          },
            h('input', {
              type: 'checkbox', checked: cfg.dedupeTag !== false, title: '同类只留一只',
              onChange: (e) => setCfg({ dedupeTag: e.target.checked }),
            }),
            h('span', { className: 'dst-note' }, '同类只留一只'),
          ),
        ),

        err ? h('div', { className: 'dst-note dst-up' }, err) : null,

        /* ---- 第一层：信号（打分） ---- */
        h('div', { className: 'dst-block-h', style: { marginTop: '8px' } },
          h('span', { className: 'dst-block-t' }, '① 信号'),
          h('span', { className: 'dst-block-n' }, '八因子横截面排名 → 加权总分；分数只表示「在候选池里相对谁强」'),
        ),
        h('div', { className: 'dst-form', style: { alignItems: 'center' } },
          num('topK', '买前', '只买总分排名前 K 名', 1),
          '名 ｜',
          num('minScore', '最低分', '低于这个分数不买，宁缺毋滥（实测 65 以上会长期空仓）', 1),
          num('holdBuffer', '保持区', '已持有的票掉到第 topK+保持区 名以内不清仓，避免每天换仓', 1),
          num('exitScore', '掉队线', '调仓日低于这个分数触发风控减仓（分批卖，不再清仓；0 关闭）；非调仓日只盯止损/追踪止盈', 1),
        ),
        h('div', { className: 'dst-form', style: { alignItems: 'center' } },
          num('minUniverseSize', '最少样本', '有有效分数的候选少于这个数量时，不按排名调仓（样本太小排名不可信，这一轮只做风控退出）', 1),
          h('span', { className: 'dst-note' }, '只 ｜'),
          num('minFactorCoverage', '因子覆盖', '一只票至少要有这个比例的因子算出有效值才参与打分（0.6 = 60%）；缺 K 太多不算分，不硬凑', 0.05),
          h('span', { className: 'dst-note' }, '（0~1）'),
        ),
        scored.length
          ? h('div', { className: 'dst-qrank' },
              scored.slice(0, 8).map((s) => h('div', {
                key: s.symbol,
                className: 'dst-qrow' + (s.rank <= (cfg.topK || 10) ? ' dst-qrow-top' : ''),
                title: s.explain || '',
                onClick: () => setOpenRank(openRank === s.symbol ? null : s.symbol),
              },
                h('span', { className: 'dst-qrank-n' }, `${s.rank}.`),
                h('span', { className: 'dst-qname' }, s.name),
                /* 同类票直接标出来：光看名字「黄金ETF华安 / 黄金ETF工银」很像两只，
                   标了品类才知道它们其实是同一个仓位 */
                s.tag ? h('span', { className: 'dst-qtip', title: `品类：${s.tag}（同类只进一只）` }, s.tag) : null,
                h('span', { className: 'dst-qscore' }, `${s.score}`),
                h('span', { className: 'dst-qclose', title: '最新价' }, fmtPrice(s.close, s.symbol)),
                openRank === s.symbol
                  ? h('div', { className: 'dst-qdetail' },
                      h('div', { className: 'dst-note' }, s.explain),
                      Object.entries(s.parts || {})
                        .sort((a, b) => b[1].contrib - a[1].contrib)
                        .map(([k, v]) => h('div', { key: k, className: 'dst-qbar' },
                          h('span', { className: 'dst-qbar-l' },
                            (factors[k] && factors[k].label) || k),
                          h('span', { className: 'dst-qbar-t' },
                            h('span', {
                              className: 'dst-qbar-f',
                              style: { width: `${Math.max(2, Math.min(100, v.rank * 100))}%` },
                            })),
                          h('span', { className: 'dst-qbar-v' },
                            fmtFactorValue(v.value, (factors[k] && factors[k].unit) || '')),
                        )),
                    )
                  : null,
              )))
            : h('div', { className: 'dst-note' }, '还没有打分结果（宿主没取到日 K，或候选池为空）'),

        /* ---- 因子权重（v1.16.12）：8 个因子各自在确认的上下限内可调 ---- */
        weightKeys.length && Object.keys(wBounds).length
          ? h('div', { className: 'dst-qweights' },
              h('div', { className: 'dst-block-h', style: { marginTop: '8px' } },
                h('span', { className: 'dst-block-t' }, '因子权重'),
                h('span', { className: 'dst-block-n' }, '每项只能填右边标注范围内的数；合计不必凑 100，打分时内部归一化'),
              ),
              h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px 14px', alignItems: 'center' } },
                weightKeys.map((k) => {
                  const bd = Array.isArray(wBounds[k]) ? wBounds[k] : [0, 100];
                  const def = wDefaults[k] == null ? '' : wDefaults[k];
                  const tip = `${(factors[k] && factors[k].hint) || k}｜可调范围 ${bd[0]}~${bd[1]}，默认 ${def}`;
                  const cur = weights[k] == null ? (def === '' ? '' : String(def)) : String(weights[k]);
                  return h('label', { key: k, style: { display: 'flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' }, title: tip },
                    h('span', { className: 'dst-note' }, (factors[k] && factors[k].label) || k),
                    h('input', {
                      type: 'number', className: 'dst-input dst-num', min: bd[0], max: bd[1], step: 1, title: tip,
                      value: draft['w.' + k] != null ? draft['w.' + k] : cur,
                      onChange: (e) => setDraft((d) => ({ ...d, ['w.' + k]: e.target.value })),
                      onBlur: (e) => commitWeight(k, e.target.value),
                      onKeyDown: (e) => {
                        if (e.key === 'Enter') { e.preventDefault(); commitWeight(k, e.currentTarget.value); e.currentTarget.blur(); }
                        if (e.key === 'Escape') { setDraft((d) => { const n = { ...d }; delete n['w.' + k]; return n; }); e.currentTarget.blur(); }
                      },
                    }),
                    h('span', { className: 'dst-note' }, `${bd[0]}~${bd[1]}`),
                  );
                }),
                Object.keys(wDefaults).length
                  ? h('button', {
                      className: 'dst-btn',
                      title: '把 8 个因子权重恢复为默认值（仍可在范围内再改）',
                      onClick: () => setCfg({ weights: { ...wDefaults } }),
                    }, '恢复默认权重')
                  : null,
              ),
            )
          : null,

        /* ---- 第二层：组合（仓位） ---- */
        h('div', { className: 'dst-block-h', style: { marginTop: '8px' } },
          h('span', { className: 'dst-block-t' }, '② 组合'),
          h('span', { className: 'dst-block-n' }, '按分数决定谁进、买多少；分数越高仓位越重，单票有上限'),
        ),
        h('div', { className: 'dst-form', style: { alignItems: 'center' } },
          num('maxSinglePct', '单票上限', '单只最多占总资产 %,ETF 分散度低，一般 20~30', 5),
          h('span', { className: 'dst-note' }, '% ｜'),
          num('maxInvestPct', '总仓位上限', '所有持仓合计最多占总资产 %（留现金才有回撤空间）', 5),
          h('span', { className: 'dst-note' }, '% ｜'),
          num('rebalanceEvery', '调仓间隔', '每几个交易日调一次仓；越频繁越贴最新排名，但手续费也越多', 1),
          h('span', { className: 'dst-note' }, '日'),
        ),
        /* 调仓节律：固定周期 vs 智能提前（评分差够大才提前，提前当天只卖不买） */
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px', fontSize: '11px', flexWrap: 'wrap' } },
          h('span', { className: 'dst-note' }, '调仓模式'),
          h('div', { className: 'dst-seg' },
            h('button', {
              className: cfg.rebalanceMode === 'smart' ? '' : 'dst-on',
              title: '按交易日计数，每「调仓间隔」个交易日调一次仓（原规则）',
              onClick: () => setCfg({ rebalanceMode: 'fixed' }),
            }, '固定周期'),
            h('button', {
              className: cfg.rebalanceMode === 'smart' ? 'dst-on' : '',
              title: '固定周期没到，但未持有的强势候选评分比最弱持仓高出 ≥ 分差、且已过冷静期 → 允许提前调仓（提前调仓当天只卖不买，新买入仍等固定调仓日）',
              onClick: () => setCfg({ rebalanceMode: 'smart' }),
            }, '智能提前'),
          ),
        ),
        cfg.rebalanceMode === 'smart'
          ? h('div', { className: 'dst-form', style: { alignItems: 'center' } },
              num('smartCooldownDays', '冷静期', '距上次真实调仓至少隔几个交易日，才允许因评分差提前调仓', 1),
              h('span', { className: 'dst-note' }, '日 ｜'),
              num('smartScoreGap', '分差', '未持有的强势候选（前 topK 且分数 ≥ 最低分）比最弱持仓高出多少分才提前调仓；差得少算「其实差不多」，不折腾', 1),
              h('span', { className: 'dst-note' }, '分'),
            )
          : null,
        rbNote
          ? h('div', { className: 'dst-note', style: { marginTop: '3px' } }, rbNote)
          : null,

        /* 被同类去重挡掉的票必须露出来：不然用户看到「第 2 名没进目标」会以为算法有 bug */
        (deduped && deduped.length)
          ? h('div', { className: 'dst-note', style: { marginTop: '3px' } },
              `同类去重挡掉 ${deduped.length} 只：` +
              deduped.map((d) => `${d.name}（${d.tag}）`).join('、'))
          : null,

        /* 目标仓位够不到上限时要说清是谁卡住的：
           单票硬顶 × 持有只数 就是硬天花板，静默少给仓位会被当成「参数没生效」 */
        (budget && budget.binding === 'maxSinglePct')
          ? h('div', { className: 'dst-note', style: { marginTop: '3px' } },
              `目标仓位 ${budget.investTargetPct}% 够不到：单票上限 ${cfg.maxSinglePct}% × 最多 ${cfg.topK} 只 = ` +
              `${budget.singleCapPct}%。想上更高仓位就提高单票上限或增加持有只数。`)
          : null,
        (budget && budget.binding === 'sample')
          ? h('div', { className: 'dst-note', style: { marginTop: '3px' } },
              `候选样本不足：有有效分数的只有 ${budget.sampleSize == null ? '—' : budget.sampleSize} 只（门槛 ${cfg.minUniverseSize} 只）` +
              ' → 这一轮只做风控退出，不按排名开新仓/调仓（样本太小，排名没有说服力）')
          : null,

        /* ---- 第三层：风控 ---- */
        h('div', { className: 'dst-block-h', style: { marginTop: '8px' } },
          h('span', { className: 'dst-block-t' }, '③ 风控'),
          h('span', { className: 'dst-block-n' }, risk && risk.halted
            ? `已熔断：${(risk.reasons || []).join('；') || '暂停买入'}`
            : '止损/追踪止盈每天查；回撤熔断 + 单日笔数 + 仓位上限决定「今天还能不能买」'),
        ),
        risk
          ? h('div', { className: 'dst-qrisk' },
              h('span', null, `总资产 ${risk.totalAssets}`),
              h('span', null, `仓位 ${risk.investedPct}%`),
              h('span', null, `回撤 ${risk.drawdownPct}%`),
              h('span', { className: risk.halted ? 'dst-up' : '' },
                risk.halted ? '今天不再买入' : `可动用 ${risk.investable}`),
            )
          : null,
        h('div', { className: 'dst-form', style: { alignItems: 'center' } },
          /* 标签压到两个字：520px 侧栏里四个数字框要挤一行，长标签会直接挤到第二行 */
          num('stopLossPct', '止损', '亏损到这个 % 触发风控减仓（负数是亏）；每次按「减仓」比例卖，卖到次数上限后清掉剩余', 1),
          h('span', { className: 'dst-note' }, '% ｜'),
          num('trailPct', '追止', '从持仓最高价回落超过这个 % 触发风控减仓（分批卖）', 1),
          h('span', { className: 'dst-note' }, '% ｜'),
          num('maxDrawdownPct', '熔断', '组合从高点回撤到这个 % 当天只卖不买', 1),
          h('span', { className: 'dst-note' }, '% ｜'),
          num('maxBuysPerDay', '日限', '一天最多开几笔（防连续触发刷手续费）', 1),
          h('span', { className: 'dst-note' }, '笔'),
        ),
        h('div', { className: 'dst-form', style: { alignItems: 'center' } },
          num('exitCutPct', '减仓', '触发止损/追止/掉队时，每次只卖「可卖股数」的这个比例（%）；卖到次数上限或不足一手时，信号仍成立就清掉全部可卖（含零股）', 5),
          h('span', { className: 'dst-note' }, '% ｜'),
          num('exitStepPct', '步长', '同一只减过一次后，价格要比上次减仓价再跌这个 % 才减下一批（防阴跌天天砍）', 1),
          h('span', { className: 'dst-note' }, '% ｜'),
          num('exitMaxTimes', '次数', '同一只最多自动减几次；最后一次（或不足一手时）信号仍成立就直接清仓；关掉右边「到次数清仓」则到上限后留底仓', 1),
          h('span', { className: 'dst-note' }, '次'),
          h('label', {
            style: { display: 'flex', alignItems: 'center', gap: '4px' },
            title: '减到次数上限 / 剩余不足一手时，若止损·追止·掉队信号仍成立就直接清掉全部可卖股数（含零股），不再留底仓——否则「减仓」永远减不干净，止损形同虚设',
          },
            h('input', {
              type: 'checkbox', checked: cfg.exitFinalClear !== false, title: '到次数清仓',
              onChange: (e) => setCfg({ exitFinalClear: e.target.checked }),
            }),
            h('span', { className: 'dst-note' }, '到次数清仓'),
          ),
        ),
        /* 日内闸门（v1.16.8）：什么时候卖、什么量才卖 —— 止损不是任何时刻都卖，也不是缩量也卖 */
        h('div', { className: 'dst-form', style: { alignItems: 'center' } },
          clock('exitStartTime', '观察至', '几点之前量化不下任何单（买、卖都等）：开盘低开的止损，要过这个时候再看还成不成立，别砍在开盘最低点'),
          h('span', { className: 'dst-note' }, '｜'),
          num('exitVolRatioMin', '量比', '观察期过后，风控减仓要「当日下跌 + 量比 ≥ 这个数」才卖（放量下跌才卖；放量上涨/缩量先等，14:30 后尾盘兜底；0 = 不看量）', 0.1),
          h('span', { className: 'dst-note' }, '｜'),
          clock('exitForceTime', '兜底', '尾盘兜底：到这个点仍触发风控就按分批规则减，不再看方向/量比（防止缩量阴跌或上涨中途一整天不卖）'),
        ),
        intraday
          ? h('div', { className: 'dst-note', style: { marginTop: '3px' } },
              `日内闸门（现在 ${intraday.now}）：` +
              (intraday.phase === 'watch' ? `${intraday.start} 前开盘观察期，量化不下单；` : '') +
              (intraday.volMin > 0
                ? `风控减仓要今日下跌且量比 ≥ ${intraday.volMin}，放量上涨不卖、缩量先等、${intraday.force} 后尾盘兜底`
                : '风控减仓要今日下跌（量比不设下限），放量上涨不卖、触发了就按分批规则减'))
          : null,
        /* 大盘温度（v1.16.9）：环境标签 + 全市场涨跌家数 + 三大指数涨跌幅 */
        intraday && intraday.market && intraday.market.ok
          ? (() => {
              const m = intraday.market;
              const idx = Array.isArray(m.indices) ? m.indices : [];
              const hint = m.regime === 'surge'
                ? '普涨放量：放量上涨的持仓不卖，等尾盘兜底'
                : m.regime === 'panic'
                  ? '普跌放量：大盘本身即确认，个股缩量也可减'
                  : '';
              return h('div', { className: 'dst-note', style: { marginTop: '2px' } },
                `大盘温度：${m.label}` +
                (m.breadthPct != null ? ` · 涨 ${m.up} / 跌 ${m.down}（上涨占比 ${m.breadthPct}%）` : '') +
                (idx.length ? ' · ' + idx.map((i) => `${i.name} ${fmtPct(i.changePct)}`).join(' ') : '') +
                (hint ? `｜${hint}` : ''));
            })()
          : null,
        exits.length
          ? h('div', { className: 'dst-note', style: { marginTop: '4px' } },
              `今天该卖：${exits.map((e) => `${e.name} ${e.shares} 股${e.final ? '（清仓）' : '（分批减仓）'}（${e.why}）`).join('、')}` +
              '；当天只减不加，拿回的现金不会再被买回去')
          : null,
        exitWaits.length
          ? h('div', { className: 'dst-note', style: { marginTop: '4px' } },
              `还没卖：${exitWaits.map((w) => `${w.name}（${w.why} → ${w.blocked}）`).join('、')}`)
          : null,

        /* ---- 第四层：执行（历史体检） ---- */
        h('div', { className: 'dst-block-h', style: { marginTop: '8px' } },
          h('span', { className: 'dst-block-t' }, '④ 执行'),
          h('span', { className: 'dst-block-n' }, '同一套参数在历史日 K 上跑一遍；这是唯一能验证「改参数有没有变好」的东西'),
        ),
        h('div', { className: 'dst-form', style: { alignItems: 'center' } },
          h('button', { className: 'dst-btn', disabled: btBusy, onClick: runBacktest },
            btBusy ? '回测中…' : '用当前参数跑回测'),
          num('limitPct', '涨跌停', '回测涨跌停闸门：开盘一字涨停买不进、一字跌停卖不出的日子直接跳过，不假设能成交（主板 10%、创业板/科创板 20%、ETF 10%、ST 5%，0 = 不看涨跌停）', 1),
          h('span', { className: 'dst-note' }, '% ｜'),
          bt
            ? h('span', { className: 'dst-note' },
                `${bt.days} 交易日 · 成交 ${(bt.metrics && bt.metrics.trades) || 0} 笔 · ${bt.from}→${bt.to}`)
            : h('span', { className: 'dst-note' }, '约需 1~3 秒（本地取数 + 逐日重算）'),
        ),
        bt && bt.metrics
          ? (() => {
              const m = bt.metrics;
              const row = (label, v, cls) => h('div', { className: 'dst-qbt-row' },
                h('span', { className: 'dst-note' }, label),
                h('span', { className: cls || '' }, v));
              return h('div', { className: 'dst-qbt' },
                row('总收益', `${m.totalReturn > 0 ? '+' : ''}${m.totalReturn}%`,
                  m.totalReturn >= 0 ? 'dst-up' : 'dst-down'),
                row('年化', `${m.annualized}%`),
                row('最大回撤', `-${m.maxDrawdown}%`, 'dst-down'),
                row('夏普', `${m.sharpe}`),
                row('波动率', `${m.volatility}%`),
                row('胜率', `${m.winRate}%`,
                  m.winRate >= 50 ? 'dst-up' : ''),
                row('期末权益', `${m.finalEquity}`),
                h('div', { className: 'dst-note', style: { gridColumn: '1 / -1', marginTop: '2px' } },
                  `${m.wins} 赢 / ${m.losses} 亏，共 ${m.closes} 次平仓`),
                h('div', { className: 'dst-note', style: { gridColumn: '1 / -1', marginTop: '2px' } },
                  '对照：同一批标的等权买入并持有 —— 收益通常更高，但回撤会大得多。量化买的是「同样的钱亏得更少」。'),
              );
            })()
          : null,
      );
    }

    function SimTab({ sim, items, settings, patchSettings, market }) {
      const [side, setSide] = useState('buy');
      const [symbol, setSymbol] = useState('');
      const [price, setPrice] = useState('');
      const [shares, setShares] = useState('');
      const [fee, setFee] = useState('');
      const [date, setDate] = useState('');
      const [busy, setBusy] = useState(false);
      const [err, setErr] = useState(null);
      const [notice, setNotice] = useState(null);
      const [aiBusy, setAiBusy] = useState(false);
      const [aiMsg, setAiMsg] = useState(null);
      /* K线弹窗：点决策/持仓记录里的标的打开；再点同一个关、点别的换；✕ 关闭 */
      const [klinePeek, setKlinePeek] = useState(null); // {symbol, name} | null
      const [klinePeekData, setKlinePeekData] = useState(null);
      const [klinePeekErr, setKlinePeekErr] = useState(null);
      const toggleKlinePeek = (sym, name) => {
        setKlinePeek((prev) => (prev && prev.symbol === sym ? null : { symbol: sym, name: name || '' }));
      };
      useEffect(() => {
        if (!klinePeek) return;
        let dead = false;
        setKlinePeekData(null);
        setKlinePeekErr(null);
        api(`/kline?symbol=${encodeURIComponent(klinePeek.symbol)}&period=day&adjust=pre&count=120`)
          .then((d) => { if (!dead) setKlinePeekData(d); })
          .catch((e) => { if (!dead) setKlinePeekErr((e && e.message) || String(e)); });
        return () => { dead = true; };
      }, [klinePeek && klinePeek.symbol]);
      const itemsByName = useMemo(() => {
        const m = {};
        for (const it of items || []) m[it.symbol] = it.name;
        return m;
      }, [items]);
      const peekName = (d) => d.name || (itemsByName[d.symbol] || '').slice(0, 40) || d.symbol;

      const data = sim.data;
      const acc = (data && data.account) || null;
      const list = (data && data.trades) || [];
      const quotes = (data && data.quotes) || {};
      const positions = (acc && acc.positions) || [];
      const decisions = (data && data.decisions) || [];
      /* 已实现按标的：优先用宿主算好的 acc.realizedBySymbol；老版本宿主（未重启 DSH）
         不返回这个字段，就在客户端按成交流水重算一遍，保证刷新页面就能看到，
         不用等宿主进程重启。算法与 store.computeRealized 保持一致（移动加权成本）。 */
      const realizedBySymbol = useMemo(() => {
        if (acc && Array.isArray(acc.realizedBySymbol)) return acc.realizedBySymbol;
        const bySym = new Map();
        for (const t of list) {
          const symbol = String(t.symbol || '');
          if (!symbol || !(Number(t.price) > 0) || !(Number(t.shares) > 0)) continue;
          let s = bySym.get(symbol);
          if (!s) {
            s = {
              symbol, name: t.name || symbol,
              code: t.code || symbol.replace(/^[a-z]+/, ''),
              qty: 0, avgCost: 0, realized: 0,
              buyShares: 0, sellShares: 0, buyAmount: 0, sellAmount: 0, fees: 0, tradeCount: 0,
            };
            bySym.set(symbol, s);
          }
          const price = Number(t.price);
          const shares = Number(t.shares);
          const fee = Number(t.fee) || 0;
          s.tradeCount += 1;
          s.fees += fee;
          if (t.name && s.name === symbol) s.name = t.name;
          if (t.side === 'sell') {
            s.sellShares += shares;
            s.sellAmount += price * shares;
            s.realized += (price - s.avgCost) * shares - fee;
            s.qty = Math.max(0, Math.round((s.qty - shares) * 1e6) / 1e6);
            if (s.qty === 0) s.avgCost = 0;
          } else {
            s.buyShares += shares;
            s.buyAmount += price * shares;
            const totalCost = s.avgCost * s.qty + price * shares + fee;
            s.qty = Math.round((s.qty + shares) * 1e6) / 1e6;
            s.avgCost = s.qty > 0 ? totalCost / s.qty : 0;
          }
        }
        return [...bySym.values()].sort((a, b) => a.realized - b.realized);
      }, [acc, list]);
      /* 按标的筛选：模拟成交与 AI 决策共用一组 pill。成交的决策两张表都会出现
         （上表记钱、下表记为什么），筛选后一眼就能只盯一只票的完整脉络 */
      const [simFilter, setSimFilter] = useState(null);
      /* 持仓表里点开的那一只：弹窗给这只票的买卖/收益/流水，一次只看一只 */
      const [openSym, setOpenSym] = useState(null);
      const realMap = useMemo(() => {
        const m = new Map();
        for (const x of realizedBySymbol) {
          if (x.symbol) m.set(x.symbol, x);
          if (x.code) m.set(String(x.code), x);
        }
        return m;
      }, [realizedBySymbol]);
      /* 一只持仓的「合计盈亏」：手上浮亏/浮盈 + 这只票历史上卖出兑现的部分。
         弹窗、持仓表的行、行合计都用这一个口径，不许各算各的。 */
      const rowTotal = (p) => {
        const rz = realMap.get(p.symbol) || realMap.get(String(p.code)) || null;
        const realized = rz && Number.isFinite(Number(rz.realized)) ? Number(rz.realized) : 0;
        const sum = (Number(p.pnl) || 0) + realized;
        const cost = (Number(p.avgCost) || 0) * (Number(p.shares) || 0);
        return { sum, realized, pct: cost > 0 ? (sum / cost) * 100 : (p.pnlPct == null ? null : p.pnlPct) };
      };
      const simSymList = useMemo(() => {
        const m = new Map();
        for (const t of list) if (t.symbol && !m.has(t.symbol)) m.set(t.symbol, t.name || t.symbol);
        for (const d of decisions) if (d.symbol && !m.has(d.symbol)) m.set(d.symbol, d.name || itemsByName[d.symbol] || d.symbol);
        return [...m.entries()].map(([symbol, name]) => ({ symbol, name: String(name).slice(0, 8) }));
      }, [list, decisions, itemsByName]);
      const simTradeView = simFilter == null ? list : list.filter((t) => t.symbol === simFilter);
      /* 通道：一本账上有四个引擎在写，流水里只有 engine 字段能区分。
         老流水（engine 字段加进来之前记的）没有它，只能靠 note 前缀反推：
         「量化：」「AI：」是宿主写的固定前缀，规则写的是条件原文，手工没前缀。
         猜错最坏结果是标签错一个词，不会影响金额/持仓——那些都是宿主按笔算的。 */
      const CH_LABEL = { quant: '量化', ai: 'AI', rule: '规则', manual: '手工' };
      const CH_TIP = {
        quant: '量化引擎下的单：排序选股 → 按目标权重买卖，参数在下方「量化」面板里',
        ai: 'AI 决策下的单：模型自己判断买卖',
        rule: '策略规则引擎下的单：本地秒级盯价，单条件触发',
        manual: '你手动补记的一笔',
      };
      const chOfTrade = (t) => {
        const e = String((t && t.engine) || '').toLowerCase();
        if (CH_LABEL[e]) return e;
        const note = String((t && t.note) || '');
        if (/^量化/.test(note)) return 'quant';
        if (/^AI/.test(note)) return 'ai';
        return 'manual';
      };
      /* 决策记录的 trigger 和流水的 engine 不是一套词：strategy 就是规则引擎；
         auto / manual 都是「跑一轮 AI 决策」，区别只在谁按的按钮。 */
      const chOfDec = (d) => {
        const g = String((d && d.trigger) || '').toLowerCase();
        if (g === 'quant') return 'quant';
        if (g === 'strategy' || g === 'rule') return 'rule';
        return 'ai';   // auto / manual / 更老的无 trigger 记录：那时只有 AI 一条通道
      };
      const chTag = (k) => h('span', { className: `dst-ch dst-ch-${k}`, title: CH_TIP[k] || '' },
        CH_LABEL[k] || '—');
      const [decFilter, setDecFilter] = useState(null);
      const simDecView = (simFilter == null ? decisions : decisions.filter((d) => d.symbol === simFilter))
        .filter((d) => decFilter == null || chOfDec(d) === decFilter);
      /* 成交的一句话理由：新成交宿主已把原因写进流水 note；老流水没带，就从决策记录
         反查同标的/同方向/同价/同股数的那条已成交决策（用户反馈「成交了就显示成交，
         看不出来买入的原因」）。 */
      const reasonOf = (t) => t.note
        || (decisions.find((d) => d.executed && d.symbol === t.symbol && d.side === t.side
          && d.price === t.price && d.shares === t.shares) || {}).reason
        || '';
      const simAuto = !!(data && data.simAuto);
      /* 唯一下单引擎。历史教训：三条通道各记各的额度，AI 一天 8 笔把额度吃满，
         量化只能看着 0 笔成交——三个都「开着」其实只有一个在真正下单。 */
      const simEngine = (data && data.simEngine) || 'quant';
      const ENGINE_OPTS = [
        { v: 'quant', t: '量化', d: '排序选股 → 只买前 K 名，纪律最强、最不情绪化' },
        { v: 'rule', t: '策略规则', d: '本地秒级盯价，单条件触发；适合明确的止损线' },
        { v: 'ai', t: 'AI 决策', d: '让模型自己判断；灵活但最贵，也最容易冲动' },
      ];
      const setEngine = async (v) => {
        await post('/sim/engine', { engine: v });
        sim.reload();
      };
      const simAutoEvery = Math.max(0, Number((data && data.simAutoEvery) || 0));
      const simAutoTimes = (data && data.simAutoTimes) || '15:05';
      const simFloorPct = Math.min(50, Math.max(0, Number((data && data.simCashFloorPct) ?? 10)));
      const strat = (data && data.simStrategy) || { enabled: false, rules: [] };
      /* 量化：/quant/state 要拉 40 只日 K，默认不拉；面板展开时才算 */
      const [quantOpen, setQuantOpen] = useState(false);
      const quant = useQuant(quantOpen);
      const quantCfg = (quant.data && quant.data.simQuant) || (data && data.simQuant) || {};
      /* 哪台引擎的设置弹窗开着（null=都没开）。三台引擎的参数不再铺在「自动交易」里，
         一律点各自右上角的齿轮进弹窗改 —— 这一屏只回答「用哪个引擎」。 */
      const [engCfg, setEngCfg] = useState(null);
      /* 齿轮上那个小圆点：只表示「这台引擎自己开着/配过」，不代表它真能下单 */
      const engineOn = (v) => (v === 'ai' ? simAuto
        : v === 'rule' ? strat.enabled === true
          : !!(quantCfg && quantCfg.enabled));
      /* 引擎设置弹窗的外壳：遮罩 + 卡片 + 标题栏，点空白/✕ 关。正文由调用处给 */
      const cfgModal = (title, current, body) => h(Modal, null, h('div', {
        className: 'dst-peek-scrim', title: '点击空白处关闭',
        onClick: () => setEngCfg(null),
      },
        h('div', { className: 'dst-peek dst-cfg', onClick: (e) => e.stopPropagation() },
          h('div', { className: 'dst-cfg-head' },
            h('span', { className: 'dst-cfg-title' }, title),
            current
              ? h('span', { className: 'dst-eng-tag' }, '当前下单引擎')
              : h('span', { className: 'dst-block-n' }, '不是当前下单引擎'),
            h('span', { className: 'dst-spacer' }),
            h('button', { className: 'dst-btn', title: '关闭', onClick: () => setEngCfg(null) }, '✕'),
          ),
          h('div', { className: 'dst-cfg-body' }, body),
        ),
      ));
      const setAuto = async (patch) => {
        await patchSettings(patch);
        sim.reload(); // AI 自动决策的开关/间隔/时点都显示 /sim/state 的快照，写完必须重拉
      };
      const setStrat = async (next) => {
        await patchSettings({ simStrategy: next });
        sim.reload(); // 界面读的是 /sim/state 的 data，写完设置必须重拉才会重渲染
      };
      const updRule = (id, patch) => setStrat({
        ...strat,
        rules: strat.rules.map((r) => (r.id === id ? { ...r, ...patch } : r)),
      });
      const ruleConds = (r) => (r.conds && r.conds.length
        ? r.conds
        : (r.cond ? [{ cond: r.cond, value: r.value, value2: r.value2 }] : [{ cond: 'pnlBelow', value: -5 }]));
      const updCond = (id, i, patch) => setStrat({
        ...strat,
        rules: strat.rules.map((r) => (r.id === id
          ? { ...r, conds: ruleConds(r).map((c, j) => (j === i ? { ...c, ...patch } : c)) }
          : r)),
      });
      const addCond = (id) => setStrat({
        ...strat,
        rules: strat.rules.map((r) => (r.id === id
          ? { ...r, conds: [...ruleConds(r).slice(0, 2), { cond: 'volSpike', value: 2, value2: 5 }] }
          : r)),
      });
      const delCond = (id, i) => setStrat({
        ...strat,
        rules: strat.rules.map((r) => (r.id === id && ruleConds(r).length > 1
          ? { ...r, conds: ruleConds(r).filter((_, j) => j !== i) }
          : r)),
      });
      const addRule = (preset) => setStrat({
        ...strat,
        rules: [...strat.rules, {
          id: `st${Date.now()}`, enabled: true, symbol: '*', side: 'sell',
          mode: 'direct', pct: 100,
          conds: [{ cond: 'pnlBelow', value: -5, value2: 5 }],
          ...(preset || {}),
        }],
      });

      /* 一键预设：常用策略模板，点一下直接加一条（用户不用自己想参数） */
      const firstStock = (items || []).find((it) => !it.index);
      const STRAT_PRESETS = [
        { label: '止损：亏 5% 全卖', rule: { side: 'sell', conds: [{ cond: 'pnlBelow', value: -5, value2: 5 }] },
          tip: '任一持仓亏损达到 5%，立即全部卖出止损（最常用的保命规则）' },
        { label: '止盈：赚 15% 卖一半', rule: { side: 'sell', pct: 50, conds: [{ cond: 'pnlAbove', value: 15, value2: 5 }] },
          tip: '任一持仓盈利达到 15%，卖出一半落袋为安，剩下的继续拿着' },
        { label: '大赚 30% 清仓', rule: { side: 'sell', conds: [{ cond: 'pnlAbove', value: 30, value2: 5 }] },
          tip: '盈利达到 30% 全部卖出，收益落袋' },
        { label: '追踪止盈：从高点回落 8% 卖', rule: { side: 'sell', conds: [{ cond: 'trailDown', value: 8, value2: 5 }] },
          tip: '涨上去后只要从持有期最高价回落 8% 就卖——涨得再多也拿得住，回撤一出现立刻落袋（经典趋势跟踪出场）' },
        { label: '金叉 + 已收K放量 才买', rule: { side: 'buy', pct: 30, symbol: firstStock ? firstStock.symbol : '*', conds: [{ cond: 'maGolden', value: 5, value2: 10 }, { cond: 'volUp', value: 1.2, value2: 5 }] },
          tip: firstStock ? `短期均线上穿长期均线 + 最后一根走完的日线放量（≥前5日均量1.2倍）才买：金叉单看均线假信号太多，加量能确认。默认标的 ${firstStock.name || firstStock.code}` : '金叉买入需先在规则里选一只具体标的' },
        { label: '放量 + 突破 20 日高点 才买', rule: { side: 'buy', pct: 30, symbol: firstStock ? firstStock.symbol : '*', conds: [{ cond: 'volSpike', value: 2, value2: 5 }, { cond: 'highBreak', value: 0, value2: 20 }] },
          tip: '两个条件同时满足才买：今天放量（≥5日均量2倍）且价格创 20 日新高（强势确认，避免假突破）。默认取清单第一只，可换' },
        { label: '死叉减半：MA5 下穿 MA10', rule: { side: 'sell', pct: 50, conds: [{ cond: 'maDead', value: 5, value2: 10 }] },
          tip: '短期均线下穿长期均线（趋势走坏）卖出一半：死叉在震荡市假信号很多，一次清光容易被反复打脸，留一半等趋势自己走出来' },
        { label: '跌破 5% 先问 AI', rule: { side: 'sell', mode: 'ai', conds: [{ cond: 'pnlBelow', value: -5, value2: 5 }] },
          tip: '亏损 5% 时不直接卖，而是把触发上下文交给 AI 判断该不该卖（每次触发花一次 AI 调用）' },
      ];

      /* 条件下拉与参数框元数据 */
      const COND_OPTS = [
        ['pnlBelow', '盈亏 ≤ 阈值%'], ['pnlAbove', '盈亏 ≥ 阈值%'],
        ['priceBelow', '价格 ≤ 阈值'], ['priceAbove', '价格 ≥ 阈值'],
        ['maGolden', 'MA 金叉（快线上穿慢线）'], ['maDead', 'MA 死叉（快线下穿慢线）'],
        ['volSpike', '放量·盘中（量 ≥ N日均量×M倍）'], ['volUp', '放量·已收K（量 ≥ 前N日均量×M倍）'],
        ['highBreak', '突破 N 日最高价'],
        ['trailDown', '从最高点回落 X%（追踪止盈）'],
      ];
      const COND_FIELDS = { // value/value2 的占位说明；null=该输入不显示
        pnlBelow: { v: '阈值%', v2: null }, pnlAbove: { v: '阈值%', v2: null },
        priceBelow: { v: '价格', v2: null }, priceAbove: { v: '价格', v2: null },
        maGolden: { v: '快线', v2: '慢线' }, maDead: { v: '快线', v2: '慢线' },
        volSpike: { v: '倍数', v2: 'N日' }, volUp: { v: '倍数', v2: 'N日' },
        highBreak: { v: null, v2: 'N日' },
        trailDown: { v: '回落%', v2: null },
      };

      /* 让 AI 跑一轮模拟盘决策：宿主组数据包 → LLM 出 JSON → 自动成交 */
      const runAuto = async () => {
        setAiMsg(null);
        setAiBusy(true);
        try {
          const r = await post('/sim/auto', {});
          setAiMsg(r && r.ok
            ? `AI 决策完成：${r.executed} 笔成交 / ${r.total} 条决策。${r.comment || ''}`
            : `AI 决策失败：${r && r.error ? r.error : '未知错误'}`);
          await sim.reload();
        } catch (e) {
          setAiMsg(`AI 决策失败：${e && e.message ? e.message : String(e)}`);
        } finally {
          setAiBusy(false);
        }
      };

      /* 让 AI 看一遍量化的排序，只产出「意见」：调权 + 最多 2 只否决。
         AI 不再直接下单 —— 下单永远由量化那一层根据目标权重决定。 */
      const [advice, setAdvice] = useState((data && data.simQuant && data.simQuant.overlay)
        && data.simQuant.overlay.enabled ? data.simQuant.overlay : null);
      const [adviceBusy, setAdviceBusy] = useState(false);
      const runAdvice = async () => {
        setAiMsg(null);
        setAdviceBusy(true);
        try {
          const r = await post('/quant/advice', {});
          if (!r || r.ok === false) throw new Error((r && r.error) || 'AI 分析失败');
          const ov = r.overlay || null;
          setAdvice(ov);
          await patchSettings({ simQuant: { ...((data && data.simQuant) || {}), overlay: ov } });
          sim.reload();
          setAiMsg('AI 意见已生效（仅今日）：它只影响量化怎么排，不替量化扣扳机。');
        } catch (e) {
          setAiMsg(`AI 分析失败：${e && e.message ? e.message : String(e)}`);
        } finally {
          setAdviceBusy(false);
        }
      };
      const clearAdvice = async () => {
        try {
          await post('/quant/overlay', { clear: true });
          setAdvice(null);
          sim.reload();
          setAiMsg('已清除 AI 意见，量化回到你自己设的权重。');
        } catch (e) {
          setAiMsg(`清除失败：${e && e.message ? e.message : String(e)}`);
        }
      };

      /* 复盘：三指标（胜率 / 相对沪深300超额 / 分档单调性）+ 决策回放。
         两样都按需拉：复盘要读日 K，不能跟着量化面板一起刷。 */
      const [review, setReview] = useState(null);
      const [replay, setReplay] = useState(null);
      const [reviewBusy, setReviewBusy] = useState(false);
      const [reviewErr, setReviewErr] = useState(null);
      const loadReview = async () => {
        setReviewBusy(true); setReviewErr(null);
        try {
          const r = await api('/quant/review');
          if (!r || r.ok === false) throw new Error((r && r.error) || '复盘失败');
          setReview(r);
        } catch (e) {
          setReviewErr(e && e.message ? e.message : String(e));
        } finally {
          setReviewBusy(false);
        }
      };
      const loadReplay = async () => {
        setReviewBusy(true); setReviewErr(null);
        try {
          const r = await api('/quant/overlay?history=1');
          if (!r || r.ok === false) throw new Error((r && r.error) || '回放失败');
          setReplay(Array.isArray(r.history) ? r.history : []);
        } catch (e) {
          setReviewErr(e && e.message ? e.message : String(e));
        } finally {
          setReviewBusy(false);
        }
      };

      const submit = async () => {
        setErr(null);
        setNotice(null);
        if (!symbol.trim()) { setErr('请填写代码或名称'); return; }
        if (!(Number(price) > 0)) { setErr('成交价必须大于 0'); return; }
        if (!(Number(shares) > 0)) { setErr('股数必须大于 0'); return; }
        setBusy(true);
        try {
          await sim.addSim({
            symbol: symbol.trim(),
            side,
            price: Number(price),
            shares: Number(shares),
            fee: fee === '' ? 0 : Number(fee),
            date: date || undefined,
          });
          setNotice(`模拟${side === 'buy' ? '买入' : '卖出'}成功：${symbol.trim()}`);
          setPrice('');
          setShares('');
          setFee('');
        } catch (e) {
          setErr(e && e.message ? e.message : String(e));
        } finally {
          setBusy(false);
        }
      };

      /* ---------- 量化到底有没有在干活 ----------
         2026-12-11 用户：「量化我也看不出来到底有没有在执行，只知道是开启了」。
         事实是：量化每 20 秒 tick 一次，但非交易时段/集合竞价直接 return、
         非调仓日只查止损、下单权被别的引擎占着就只出建议——「已启用」三个字
         什么都不能说明。所以这里把能验证的四件事摊开：能不能下单、今天该不该
         调仓、今天实际出了几条决策/成交、最近一条决策是几点。 */
      const shKeyOf = (ts) => new Date((ts == null ? Date.now() : ts) + 8 * 3600e3)
        .toISOString().slice(0, 10).replace(/-/g, '');
      const clockOf = (ts) => new Date(Number(ts) + 8 * 3600e3).toISOString().slice(11, 16);
      const todayK = shKeyOf();
      const qSet = (data && data.simQuant) || {};
      const qLastRun = String(qSet.lastRun || '');
      /* 调仓日以宿主为准（/sim/state 的 quantRebalance）：宿主按交易日数，还会把「上一版空调仓日」
         留下的脏 lastRun 作废。老宿主没这个字段时才本地兜底——兜底也改成数周一~周五。 */
      const qRb = (data && data.quantRebalance && typeof data.quantRebalance === 'object') ? data.quantRebalance : null;
      const qEvery = Math.max(1, Math.round(Number((qRb && qRb.every) || qSet.rebalanceEvery) || 5));
      const qDecToday = decisions.filter((d) => chOfDec(d) === 'quant' && shKeyOf(d.at) === todayK);
      const qTradeToday = list.filter((t) => chOfTrade(t) === 'quant'
        && String(t.date || '').replace(/-/g, '').slice(0, 8) === todayK);
      const qLastDec = decisions.find((d) => chOfDec(d) === 'quant') || null;
      const mktOpen = ['morning', 'afternoon'].includes(String((market && market.session) || ''));
      const mmdd = (k) => (/^\d{8}$/.test(String(k || '')) ? `${String(k).slice(4, 6)}-${String(k).slice(6, 8)}` : '');
      /* 本地兜底：从 lastRun 次日起到 todayK 含今天，有几个周一~周五 */
      const qWeekdaysSince = (() => {
        if (!/^\d{8}$/.test(qLastRun)) return null;
        const a = Date.UTC(+qLastRun.slice(0, 4), +qLastRun.slice(4, 6) - 1, +qLastRun.slice(6, 8));
        const b = Date.UTC(+todayK.slice(0, 4), +todayK.slice(4, 6) - 1, +todayK.slice(6, 8));
        if (!(b > a)) return 0;
        let n = 0;
        for (let t = a + 86400000; t <= b; t += 86400000) { const w = new Date(t).getUTCDay(); if (w >= 1 && w <= 5) n++; }
        return n;
      })();
      const qRanToday = qLastRun === todayK;
      const qRebalanceDay = qRb ? qRb.due === true : (qWeekdaysSince == null ? true : qWeekdaysSince >= qEvery);
      const qNextRun = qRb && /^\d{8}$/.test(String(qRb.next || '')) ? String(qRb.next) : '';
      const qCountFrom = qRb && /^\d{8}$/.test(String(qRb.lastRun || '')) ? String(qRb.lastRun) : qLastRun;
      const engName = (ENGINE_OPTS.find((o) => o.v === simEngine) || {}).t || simEngine;
      const qRun = (() => {
        if (qSet.enabled !== true) {
          return { tone: 'off', head: '量化未启用', tail: '在下面「量化」里打开后，按排名自动调仓' };
        }
        if (simEngine !== 'quant') {
          return { tone: 'wait', head: '量化没在下单', tail: `下单权在「${engName}」，量化只出建议` };
        }
        if (qRanToday) {
          return { tone: 'on', head: '今天已调过仓', tail: `今日成交 ${qTradeToday.length} 笔 · 决策 ${qDecToday.length} 条${qNextRun ? ` · 下次调仓 ${mmdd(qNextRun)}` : ''}` };
        }
        if (!mktOpen) {
          return { tone: 'wait', head: '待命', tail: `${(market && market.label) || '非交易时段'}，开盘后每 20 秒扫一次` };
        }
        if (!qRebalanceDay) {
          const smart = qSet.rebalanceMode === 'smart';
          const sm = (smart && qRb && qRb.reason) ? `；智能：${qRb.reason}` : '';
          return { tone: 'wait', head: smart ? '今天不是固定调仓日' : '今天不是调仓日', tail: `上次 ${mmdd(qCountFrom)}，每 ${qEvery} 个交易日调一次${qNextRun ? ` · 下次调仓 ${mmdd(qNextRun)}` : ''}${sm}；止损/追踪止盈照常盯` };
        }
        return {
          tone: 'on', head: '今天调仓日，正在盯',
          tail: qDecToday.length
            ? `已出 ${qDecToday.length} 条决策`
            : (qRb && qRb.stale ? `上次记的 ${mmdd(qRb.stale)} 没成交、不算数；这一次等信号` : '还没触发买卖，等信号'),
        };
      })();
      /* 折叠行上的短标签：只当一个状态点用，别把状态条那整句再抄一遍 */
      const qChip = qSet.enabled !== true ? '未启用'
        : (simEngine !== 'quant' ? '只出建议'
          : (qRanToday ? '今天已调仓'
            : (!mktOpen ? '待命' : (qRebalanceDay ? '运行中' : '非调仓日'))));
      const runBar = h('div', {
        className: `dst-run dst-run-${qRun.tone}`,
        title: '量化的判定顺序：开关 → 下单权 → 是否调仓日 → 成交时段。四关都过才会真的下单。',
      },
        h('span', { className: 'dst-run-dot' }),
        h('b', null, qRun.head),
        h('span', { className: 'dst-run-sep' }, '·'),
        h('span', null, qRun.tail),
        qLastDec && qSet.enabled === true
          ? h('span', { className: 'dst-run-more' }, `最近决策 ${clockOf(qLastDec.at)}`)
          : null,
      );

      return h('div', { className: 'dst-sim' },
        /* ---------- 账户概览：只留三个数，一行排开 ---------- */
        acc
          ? h('div', { className: 'dst-hero' },
              h('div', { className: 'dst-hero-cell' },
                h('span', { className: 'dst-hero-k' }, '总资产'),
                h('span', { className: 'dst-hero-v' }, fmtMoney(acc.totalAssets))),
              /* 总盈亏是账户级的唯一出口，拆解（浮动 / 已实现）收进 title；
                 表格下面不再重复第二行同样的数字 */
              (() => {
                const floatPnl = positions.reduce((a, p) => a + (p.pnl || 0), 0);
                const r4 = (x) => Math.round(x * 100) / 100;
                const anyStale = positions.some((p) => p.priceStale);
                return h('div', {
                  className: 'dst-hero-cell',
                  title: `总盈亏 = 持仓浮动 ${fmtSigned(r4(floatPnl))} ＋ 已实现 ${
                    acc.realized == null ? '—' : fmtSigned(r4(Number(acc.realized)))}${anyStale ? '（含 * 暂估）' : ''}`,
                },
                  h('span', { className: 'dst-hero-k' }, '总盈亏'),
                  h('span', { className: `dst-hero-v ${dirClass(acc.totalPnl)}` },
                    fmtSigned(acc.totalPnl),
                    acc.totalPnlPct == null
                      ? null
                      : h('em', null, `${acc.totalPnlPct > 0 ? '+' : ''}${Number(acc.totalPnlPct).toFixed(2)}%`)));
              })(),
              h('div', { className: 'dst-hero-cell' },
                h('span', { className: 'dst-hero-k' }, '现金'),
                h('span', { className: 'dst-hero-v' }, fmtMoney(acc.cash))),
            )
          : null,

        /* 引擎运行状态：账户条下面一行小字，不再单独占一个带边框的条 */
        runBar,

        acc && acc.staleCount > 0
          ? h('div', { className: 'dst-note' },
              `有 ${acc.staleCount} 只持仓取不到实时行情（停牌 / 代码不存在 / 上游超时），`
              + '带 * 的那一行市值与盈亏按成本价暂估，不代表真实盈亏。')
          : null,

        sim.error ? h('div', { className: 'dst-err' }, sim.error) : null,

        /* ---------- 持仓：最常看的东西放最上面 ---------- */
        h('div', { className: 'dst-block' },
          h('div', { className: 'dst-block-h' },
            h('span', { className: 'dst-block-t' }, '持仓'),
            h('span', { className: 'dst-block-n' },
              positions.length ? `${positions.length} 只 · 点开看明细` : '空'),
            h('span', { className: 'dst-spacer' }),
            h('button', { className: 'dst-btn', onClick: () => sim.reload() },
              sim.busy ? '刷新中…' : '刷新'),
          ),
          !positions.length
            ? h('div', { className: 'dst-empty' }, '模拟盘还没有持仓。用初始资金记一笔买入试试。')
            : h('div', { className: 'dst-tscroll' }, h('table', { className: 'dst-table' },
                /* 列序按「一眼要看的东西优先」：盈亏、盈亏% 紧跟名称。窄侧栏里
                   后面的成本/现价/股数/市值 可以横向滚动，但赚亏永远第一屏可见。 */
                h('thead', null, h('tr', null,
                  ['名称', '盈亏', '盈亏%', '成本', '现价', '股数', '市值'].map((t, i) =>
                    h('th', {
                      key: i,
                      title: i === 1 ? '合计盈亏 = 手上浮动 + 这只票卖出兑现的部分'
                        : i === 2 ? '合计盈亏 ÷ 持仓成本' : undefined,
                    }, t)),
                )),
                h('tbody', null,
                  positions.map((p) => {
                    const open = openSym === p.symbol;
                    /* 「盈亏」这一格只给合计 = 浮动 + 已实现。原来看浮动、合计还得自己
                       在别处再找一个数（-12 的浮动背后可能已经亏掉 -970），两行更乱。
                       盈亏% 跟着合计算，分子分母同源，横向一读就对上。 */
                    const { sum: sumPnl, pct: sumPct, realized: sumRz } = rowTotal(p);
                    return h('tr', {
                      key: p.symbol,
                      className: `${p.priceStale ? 'dst-stale ' : ''}dst-row-click${open ? ' dst-open' : ''}`,
                      title: '点开看这只票的合计收益与成交记录',
                      onClick: () => setOpenSym((prev) => (prev === p.symbol ? null : p.symbol)),
                    },
                      h('td', null,
                        h('span', { className: 'dst-caret' }, open ? '▾' : '▸'),
                        p.name || p.symbol),
                      h('td', { className: `dst-num ${dirClass(sumPnl)}`,
                        title: sumRz
                          ? `合计 = 浮动 ${fmtSigned(p.pnl)} ＋ 已实现 ${fmtSigned(sumRz)}`
                          : '盈亏 = 现价 − 成本（这只票没有卖出兑现）' },
                        fmtSigned(sumPnl)),
                      h('td', { className: `dst-num ${dirClass(sumPct)}`,
                        title: sumPct == null ? undefined : '合计盈亏 ÷ 持仓成本' },
                        sumPct == null ? '—' : `${sumPct > 0 ? '+' : ''}${sumPct.toFixed(2)}%`),
                      h('td', { className: 'dst-num' }, fmtPrice(p.avgCost, p.code)),
                      h('td', {
                        className: 'dst-num',
                        title: p.priceStale ? '取不到实时行情（停牌/代码不存在/上游超时），市值与盈亏按成本价暂估' : undefined,
                      }, p.priceStale
                        ? h('span', { className: 'dst-muted' }, `${fmtPrice(p.price, p.code)}*`)
                        : fmtPrice(p.price, p.code)),
                      h('td', { className: 'dst-num' }, nf(p.shares, 0)),
                      h('td', { className: 'dst-num' }, fmtMoney(p.marketValue)),
                    );
                  }),
                ),
                /* 合计行：逐行已经是「合计盈亏」（浮动 + 已实现），这一行就是把它们加起来，
                   跟底部「总盈亏」同一个数——不会再出现「表里 169、下面 720」的对不上。
                   已清仓、只留已实现的那几只不在表里，所以表内合计可能略小于账户总盈亏。 */
                h('tfoot', null,
                  (() => {
                    const sumPnl = positions.reduce((a, p) => a + rowTotal(p).sum, 0);
                    const costSum = positions.reduce((a, p) => a + (p.avgCost || 0) * (p.shares || 0), 0);
                    const sumPct = costSum > 0 ? (sumPnl / costSum) * 100 : null;
                    const anyStale = positions.some((p) => p.priceStale);
                    return h('tr', { key: 'sum', title: anyStale
                      ? '带 * 的行按成本价暂估，合计里也含这部分暂估'
                      : '只汇总表内这几只（合计盈亏）：已清仓的那些票的已实现不在这张表里，账户总的看下面一行' },
                      h('td', null, '合计 ', h('span', { className: 'dst-muted' }, `${positions.length} 只`)),
                      h('td', { className: `dst-num ${dirClass(sumPnl)}` }, fmtSigned(sumPnl)),
                      h('td', { className: `dst-num ${dirClass(sumPct)}` },
                        sumPct == null ? '—' : `${sumPct > 0 ? '+' : ''}${sumPct.toFixed(2)}%`),
                      h('td', null, ''),
                      h('td', null, ''),
                      h('td', { className: 'dst-num' }, nf(positions.reduce((a, p) => a + (p.shares || 0), 0), 0)),
                      h('td', { className: 'dst-num' }, fmtMoney(positions.reduce((a, p) => a + (p.marketValue || 0), 0))),
                    );
                  })(),
                ),
              )),
          /* 点开的那一只 → 弹窗里说清楚（见下方 StockPeek），表格本身只留一行 */
          /* 总盈亏已经提到顶部账户条（表格在横向滚动容器里，尾巴本来就看不到；
             单独再摆一行又跟顶部重复一遍，2026-12-11 去掉了这一行） */
          /* 只在表里没有的票（已清仓）还需要点名：它们兑现的钱已经算进「总盈亏」，
             但持仓表里没有行，不点名就成了没人认领的窟窿。还拿着的票不在这重复，
             表格那一行已经是合计口径。 */
          (() => {
            const rows = (realizedBySymbol || [])
              .filter((x) => !x.qty || Number(x.qty) <= 0)
              .map((x) => ({ ...x, realized: Math.round((x.realized || 0) * 100) / 100 }))
              .filter((x) => Math.abs(x.realized) >= 0.01);
            if (!rows.length) return null;
            const losses = rows.filter((x) => x.realized < 0);
            const gains = rows.filter((x) => x.realized > 0);
            const CAP = 3;
            const item = (x) => h('button', { key: x.symbol, className: 'dst-why-item',
              title: '已清仓，点开看这只的成交记录',
              onClick: () => setOpenSym(x.symbol) },
              x.name || x.symbol, ' ',
              h('b', { className: dirClass(x.realized) }, fmtSigned(x.realized)),
            );
            const group = (label, arr) => (arr.length
              ? h('span', { className: 'dst-why-g' }, label, ' ',
                  arr.slice(0, CAP).map(item),
                  arr.length > CAP ? h('span', { className: 'dst-muted' }, ` 等 ${arr.length} 只`) : null)
              : null);
            return h('div', { className: 'dst-sim-why' },
              h('span', { className: 'dst-muted' }, '已清仓：'),
              group('亏', losses),
              group('赚', gains),
            );
          })(),
        ),

        /* ---------- 记录与自动化：四张折叠卡收进一张卡 ----------
           记一笔也收进折叠：主界面只留「账户 → 持仓 → 可展开的记录」三层，
           不常用的手动记账不再常驻占一块。 */
        h('div', { className: 'dst-folds' },

        h(SimFold, {
          title: '记一笔',
          hint: '手动记账',
        },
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
            h('button', { className: 'dst-btn-primary', onClick: submit, disabled: busy },
              busy ? '记录中…' : '模拟成交'),
          ),
          h('div', { className: 'dst-note' }, '按你填的成交价记账，手续费留空按 0；只动模拟盘'),
          err ? h('div', { className: 'dst-err' }, err) : null,
          notice ? h('div', { className: 'dst-note' }, notice) : null,
        ),

        h(SimFold, {
          title: '成交流水',
          hint: list.length ? `${list.length} 笔${qTradeToday.length ? ` · 今日 ${qTradeToday.length}` : ''}` : '还没有成交',
        },
          simSymList.length > 1
            ? h('div', { className: 'dst-symfilter' },
                h('button', {
                  className: `dst-sf ${simFilter == null ? 'dst-on' : ''}`,
                  title: '显示所有标的的模拟成交与决策记录',
                  onClick: () => setSimFilter(null),
                }, '全部'),
                simSymList.map((s) => h('button', {
                  key: s.symbol,
                  className: `dst-sf ${simFilter === s.symbol ? 'dst-on' : ''}`,
                  title: `只看 ${s.name} 的模拟成交与决策记录`,
                  onClick: () => setSimFilter(simFilter === s.symbol ? null : s.symbol),
                }, s.name)),
              )
            : null,
          !list.length
            ? h('div', { className: 'dst-empty' }, '还没有模拟成交记录。')
            : !simTradeView.length
              ? h('div', { className: 'dst-empty' }, '这只标的还没有模拟成交，点「全部」看所有记录。')
              : h('div', { className: 'dst-tscroll' }, h('table', { className: 'dst-table' },
                  h('thead', null, h('tr', null,
                    [['日期'], ['方向'], ['通道', 'dst-ch-cell'], ['名称'], ['价格'], ['股数'],
                      ['费用'], ['金额'], ['理由'], ['']].map(([t, c], i) =>
                      h('th', { key: i, className: c }, t)),
                  )),
                  h('tbody', null,
                    simTradeView.map((t) => h('tr', { key: t.id },
                      h('td', null, t.date),
                      h('td', { className: t.side === 'buy' ? 'dst-up' : 'dst-down' },
                        t.side === 'buy' ? '买入' : '卖出'),
                      h('td', { className: 'dst-ch-cell' }, chTag(chOfTrade(t))),
                      h('td', null, t.name || t.symbol),
                      h('td', { className: 'dst-num' }, fmtPrice(t.price, t.code || String(t.symbol || '').replace(/^[a-z]+/, ''))),
                      h('td', { className: 'dst-num' }, nf(t.shares, 0)),
                      h('td', { className: 'dst-num' }, t.fee ? nf(t.fee) : '—'),
                      h('td', { className: 'dst-num' }, fmtMoney(t.price * t.shares)),
                      h('td', { className: 'dst-why', title: reasonOf(t) }, reasonOf(t) || '—'),
                      h('td', null,
                        h('button', {
                          className: 'dst-btn', title: '删除这笔模拟成交',
                          onClick: () => sim.removeSim(t.id),
                        }, '✕'),
                      ),
                    )),
                  ),
                )),
        ),

        /* ---------- 决策记录（量化 / AI / 规则都往这里写） ---------- */
        decisions.length
          ? h(SimFold, { title: '决策记录', hint: `${decisions.length} 条` },
              h('div', { className: 'dst-note' },
                '量化、AI、策略规则每次决策都在这里（含没成交的）；观望/跳过/失败这类没成交的每只标的只留最新一条，总量最多 200 条。'
                + '成交的一句话理由已写进上方流水「理由」列，这里保留完整决策过程。 ',
                h('button', {
                  className: 'dst-btn', title: '清空决策记录（成交流水与模拟持仓不受影响）',
                  onClick: async () => {
                    if (typeof confirm === 'function' && !confirm('确定清空决策记录？成交流水不受影响。')) return;
                    await sim.clearDecisions();
                  },
                }, '清空记录'),
              ),
              /* 通道筛选：三个引擎写同一张表，不筛就只能一行行读理由认人 */
              h('div', { className: 'dst-symfilter' },
                [[null, '全部'], ['quant', '量化'], ['ai', 'AI'], ['rule', '规则']].map(([k, l]) =>
                  h('button', {
                    key: String(k),
                    className: `dst-sf ${decFilter === k ? 'dst-on' : ''}`,
                    title: k == null ? '显示所有通道的决策' : `只看${l}通道的决策`,
                    onClick: () => setDecFilter(decFilter === k ? null : k),
                  }, l)),
              ),
              !simDecView.length
                ? h('div', { className: 'dst-empty' },
                    (simFilter != null || decFilter != null) ? '这个筛选条件下没有决策记录。' : '还没有决策记录。')
                : null,
              simDecView.length
                ? h('div', { className: 'dst-tscroll' }, h('table', { className: 'dst-table' },
                    h('thead', null, h('tr', null,
                      [['时间'], ['通道', 'dst-ch-cell'], ['动作'], ['标的'], ['股数'], ['价格'], ['结果']].map(([t, c], i) =>
                        h('th', { key: i, className: c }, t)),
                    )),
                    h('tbody', null,
                      simDecView.map((d) => h('tr', {
                        key: d.id,
                        title: `${d.reason || ''}${d.comment ? `；${d.comment}` : ''}${d.model ? `（${d.provider} ${d.model}）` : ''}`,
                      },
                        h('td', null, fmtWhen(d.at)),
                        h('td', { className: 'dst-ch-cell' }, chTag(chOfDec(d))),
                        h('td', { className: d.action === 'buy' ? 'dst-up' : d.action === 'sell' ? 'dst-down' : '' },
                          d.action === 'buy' ? '买入' : d.action === 'sell' ? '卖出' : d.action === 'hold' ? '观望' : '跳过'),
                        h('td', null,
                          d.symbol && d.symbol !== '（未给）'
                            ? h('a', {
                                className: 'dst-link',
                                title: `查看 ${peekName(d)} 的日K线`,
                                style: { cursor: 'pointer' },
                                onClick: (e) => { e.stopPropagation(); toggleKlinePeek(d.symbol, d.name); },
                              }, peekName(d))
                            : '—'),
                        h('td', { className: 'dst-num' }, d.shares ? nf(d.shares, 0) : '—'),
                        h('td', { className: 'dst-num' }, d.price ? fmtPrice(d.price, d.code) : '—'),
                        h('td', null, d.executed
                          ? h('span', { className: 'dst-up' }, '已成交')
                          : (d.error || (d.action === 'hold' ? (d.reason || '观望') : '跳过'))),
                      )),
                    ),
                  ))
                : null,
            )
          : null,

        /* ---------- 自动交易（设置类，放最后，默认收起） ---------- */
        h(SimFold, {
          title: '自动交易',
          hint: `${engName} · 规则 ${strat.rules.length} 条${strat.enabled ? ' · 运行中' : ''}`,
        },
          /* 引擎选择放最上面：这是唯一会真正动账户的开关，先想清楚再调参数 */
          h('div', { className: 'dst-block-h' },
            h('span', { className: 'dst-block-t' }, '下单引擎（单选）'),
            h('span', { className: 'dst-block-n' }, '同一时间只有一个引擎能下单；参数点每块右上角 ⚙ 进去改'),
          ),
          h('div', { className: 'dst-eng' },
            ENGINE_OPTS.map((o) => h('div', { key: o.v, className: 'dst-eng-w' },
              h('button', {
                className: 'dst-eng-b' + (simEngine === o.v ? ' dst-eng-on' : ''),
                title: o.d,
                onClick: () => setEngine(o.v),
              },
                h('span', { className: 'dst-eng-t' }, o.t),
                simEngine === o.v ? h('span', { className: 'dst-eng-tag' }, '当前') : null,
              ),
              /* 齿轮：这台引擎的全部参数收进弹窗，行上不再铺一堆开关让人以为三个都能同时开 */
              h('button', {
                className: 'dst-eng-cfg' + (engineOn(o.v) ? ' dst-on' : ''),
                title: `${o.t}的设置${engineOn(o.v) ? '（自身已开启）' : ''}`,
                onClick: (e) => {
                  e.stopPropagation();
                  /* 量化面板要拉 40 只日 K：点开齿轮才拉，平时不拉 */
                  if (o.v === 'quant') setQuantOpen(true);
                  setEngCfg(o.v);
                },
              }, '⚙'),
            )),
          ),
          h('div', { className: 'dst-note', style: { marginTop: '2px' } },
            (ENGINE_OPTS.find((o) => o.v === simEngine) || {}).d || ''),

          /* AI 参数全部进齿轮弹窗：主界面不再有第二个「启用」，跟引擎单选打架 */
          engCfg === 'ai' ? cfgModal('AI 决策 · 设置', simEngine === 'ai', [
          h('div', { className: 'dst-block-h' },
            h('span', { className: 'dst-block-t' }, 'AI 自动决策'),
            h('span', { className: 'dst-block-n' }, simEngine === 'ai'
              ? '按间隔 / 固定时点让 AI 跑一轮，买卖自动成交，不动真实持仓'
              : '已降级为分析工具：AI 只给量化提意见（调权/否决），不直接下单'),
          ),
          h('div', { className: 'dst-form', style: { alignItems: 'center' } },
            h('label', {
              style: { display: 'flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap' },
              title: simEngine === 'ai'
                ? '开启后按下面的间隔/时点自动让 AI 跑一轮模拟盘决策（买入/卖出自动成交）'
                : '当前下单引擎不是 AI：即使开启，AI 也只会跑决策记录、不会成交',
            },
              h('input', {
                type: 'checkbox', checked: simAuto, title: 'AI 自动决策开关',
                onChange: (e) => setAuto({ simAuto: e.target.checked }),
              }),
              '启用',
            ),
            h('input', {
              className: 'dst-input dst-num', type: 'number', min: 0, max: 120, value: simAutoEvery,
              title: '盘中每隔 N 分钟让 AI 决策一轮（0=不轮询，只用固定时点/手动；频繁轮询会多花 AI 费用）',
              onChange: (e) => setAuto({ simAutoEvery: e.target.value }),
            }),
            h('span', { style: { whiteSpace: 'nowrap' } }, '分钟/轮'),
            h('input', {
              className: 'dst-input', value: simAutoTimes,
              title: '固定决策时点，逗号分隔（如 09:40,14:50,15:05）；非交易时段的点只出计划、不下单',
              onChange: (e) => setAuto({ simAutoTimes: e.target.value }),
            }),
            h('input', {
              className: 'dst-input dst-num', type: 'number', min: 0, max: 50, value: simFloorPct,
              title: '现金地板（占总资产 %）：任何自动买入之后账户至少留这么多现金，0=不设地板',
              onChange: (e) => setAuto({ simCashFloorPct: e.target.value }),
            }),
            h('span', { style: { whiteSpace: 'nowrap' }, title: '现金地板（占总资产 %）' }, '% 地板'),
            simEngine === 'ai'
              ? h('button', { className: 'dst-btn-primary', onClick: runAuto, disabled: aiBusy },
                  aiBusy ? 'AI 思考中…' : '让 AI 跑一轮决策')
              : h('button', { className: 'dst-btn', onClick: runAdvice, disabled: adviceBusy },
                  adviceBusy ? 'AI 分析中…' : '让 AI 给量化提意见'),
          ),
          aiMsg ? h('div', { className: 'dst-note' }, aiMsg) : null,
          advice ? h('div', { className: 'dst-advice' },
            h('div', { className: 'dst-advice-h' },
              h('span', null, 'AI 的量化意见（当日有效）'),
              h('button', { className: 'dst-btn', title: '清掉这份意见，量化回到你自己设的权重', onClick: clearAdvice }, '清除'),
            ),
            advice.note ? h('div', { className: 'dst-note' }, advice.note) : null,
            Object.keys(advice.weightBias || {}).length
              ? h('div', { className: 'dst-note' },
                  `调权：${Object.entries(advice.weightBias).map(([k, v]) => `${k} ×${v}`).join('、')}`)
              : null,
            (advice.veto || []).length
              ? h('div', { className: 'dst-note dst-down' },
                  `否决买入：${advice.veto.map((sym) => {
                    const hit = (advice.vetoReasons || []).find((v) => v && v.symbol === sym);
                    return hit && hit.reason ? `${sym}（${hit.reason}）` : sym;
                  }).join('、')}`)
              : null,
            h('div', { className: 'dst-note' }, '硬约束：权重乘数只在 0.8~1.2、最多否决 2 只、隔天自动失效；AI 不能替你卖出'),
          ) : null,
          /* 复盘：AI 的意见到底准不准，用三指标说话；点「决策回放」看当时否决的理由 */
          h('div', { className: 'dst-advice' },
            h('div', { className: 'dst-advice-h' },
              h('span', null, '次日复盘'),
              h('button', {
                className: 'dst-btn', onClick: loadReplay, disabled: reviewBusy,
                title: '看过去几天的 AI 意见：选了什么、否决了谁、为什么',
              }, '决策回放'),
              h('button', {
                className: 'dst-btn', onClick: loadReview, disabled: reviewBusy,
                title: '拿当时选中的票对上涨跌：胜率 / 相对沪深300超额 / 分档单调性',
              }, reviewBusy ? '算…' : '算三指标'),
            ),
            reviewErr ? h('div', { className: 'dst-note dst-down' }, reviewErr) : null,
            review && review.summary ? h('div', null,
              h('div', { className: 'dst-note' },
                `${review.dayCount} 天 / ${review.sampleCount} 笔样本 → 胜率 ${review.summary.winRate}%`
                + `（${review.summary.wins}/${review.summary.count}）`),
              h('div', { className: 'dst-note' },
                `次日等权均收益 ${review.summary.avgRet > 0 ? '+' : ''}${review.summary.avgRet}%`
                + (review.summary.excess == null
                  ? ''
                  : `，相对沪深300 ${review.summary.excess > 0 ? '+' : ''}${review.summary.excess}pp`)),
              review.summary.quintiles && review.summary.quintiles.length
                ? h('div', { className: 'dst-note' },
                    `分档（分数高→低）${review.summary.quintiles.map((q) => (q.avgRet > 0 ? '+' : '') + q.avgRet + '%').join(' / ')}`
                    + `（${review.summary.monotonic ? '单调 ✓' : '不单调 ✗'}`
                    + (review.summary.rankCorr == null ? '' : `，名次相关 ${review.summary.rankCorr}`) + '）')
                : null,
              h('div', { className: 'dst-note' }, '口径：决策时的价格 → 之后第一根收盘；还没走到次日的样本计入 pending'),
            ) : null,
            replay ? (replay.length
              ? h('div', null, replay.slice(0, 10).map((e) => h('div', { className: 'dst-note', key: e.day },
                  `${e.day}：选 ${Array.isArray(e.picks) ? e.picks.length : 0} 只`
                  + (e.note ? ` · ${e.note}` : '')
                  + ((e.vetoReasons || []).length
                    ? ` · 否决 ${e.vetoReasons.map((v) => `${v.symbol}（${v.reason}）`).join('、')}`
                    : ''),
                )))
              : h('div', { className: 'dst-note' }, '还没有回放记录：让 AI 提意见并跑一轮量化，当天就会记一条'))
              : null,
          ),
          ]) : null,

          /* 策略规则的参数同样进齿轮弹窗 */
          engCfg === 'rule' ? cfgModal('策略规则 · 设置', simEngine === 'rule', [
          h('div', { className: 'dst-block-h' },
            h('span', { className: 'dst-block-t' }, '策略规则'),
            h('span', { className: 'dst-block-n' }, simEngine === 'rule'
              ? '本地规则盯价，秒级触发；「先问 AI」在触发那一刻才调 AI'
              : '不是当前下单引擎：规则只出记录，不会成交'),
          ),
          h('div', { className: 'dst-form', style: { alignItems: 'center' } },
            h('label', {
              style: { display: 'flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap' },
              title: '开启后每个交易时段按下面的规则自动盯价触发（不动真实持仓）',
            },
              h('input', {
                type: 'checkbox', checked: strat.enabled === true, title: '策略交易开关',
                onChange: (e) => setStrat({ ...strat, enabled: e.target.checked }),
              }),
              '启用',
            ),
            h('button', { className: 'dst-btn', onClick: () => addRule() }, '添加规则'),
          ),
          /* 一键预设收进二级折叠：只是建规则的快捷方式，不需要常驻一屏 */
          h('details', { className: 'dst-fold dst-fold-sub' },
            h('summary', { className: 'dst-fold-h' },
              h('span', { className: 'dst-fold-t' }, '常用策略模板'),
              h('span', { className: 'dst-fold-hint' }, `${STRAT_PRESETS.length} 个`),
            ),
            h('div', { className: 'dst-fold-body' },
              h('div', { className: 'dst-form', style: { alignItems: 'center' } },
                STRAT_PRESETS.map((p) => h('button', {
                  className: 'dst-btn', title: p.tip,
                  onClick: () => addRule(p.rule),
                }, p.label)),
              ),
            ),
          ),
          strat.rules.length
            ? h('div', { className: 'dst-form' },
                strat.rules.map((r) => h('div', {
                  key: r.id, style: { display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap' },
                },
                  h('select', {
                    className: 'dst-input', value: r.symbol, title: '规则标的',
                    onChange: (e) => updRule(r.id, { symbol: e.target.value }),
                  },
                    h('option', { value: '*' }, '全部持仓'),
                    items.filter((it) => !it.index).map((it) =>
                      h('option', { key: it.symbol, value: it.symbol }, `${it.name}（${it.code}）`)),
                    (r.symbol !== '*' && !items.some((it) => it.symbol === r.symbol))
                      ? h('option', { value: r.symbol }, r.symbol) : null,
                  ),
                  h('select', {
                    className: 'dst-input', value: r.side, title: '规则方向',
                    onChange: (e) => updRule(r.id, { side: e.target.value }),
                  },
                    h('option', { value: 'sell' }, '卖出'),
                    h('option', { value: 'buy' }, '买入'),
                  ),
                  /* 条件组：最多 3 个 AND；每个条件 = 类型下拉 + 参数框 */
                  ...ruleConds(r).map((c, ci) => {
                    const f = COND_FIELDS[c.cond] || { v: '阈值', v2: null };
                    return [
                      h('select', {
                        key: `c${ci}`, className: 'dst-input', value: c.cond, title: ci === 0 ? '规则条件' : '追加条件（与前面条件同时满足才触发）',
                        onChange: (e) => updCond(r.id, ci, { cond: e.target.value }),
                      },
                        COND_OPTS.map(([v, l]) => h('option', { key: v, value: v }, l)),
                      ),
                      f.v ? h('input', {
                        key: `v${ci}`, className: 'dst-input dst-num', value: String(c.value == null ? '' : c.value),
                        title: `${f.v}（条件 ${ci + 1}）`,
                        onChange: (e) => updCond(r.id, ci, { value: Number(e.target.value) || 0 }),
                      }) : null,
                      f.v2 ? h('input', {
                        key: `v2-${ci}`, className: 'dst-input dst-num', value: String(c.value2 == null ? '' : c.value2),
                        title: `${f.v2}（条件 ${ci + 1}）`,
                        onChange: (e) => updCond(r.id, ci, { value2: Number(e.target.value) || 1 }),
                      }) : null,
                      ruleConds(r).length > 1 ? h('button', {
                        key: `x${ci}`, className: 'dst-btn', title: '删除这个条件',
                        onClick: () => delCond(r.id, ci),
                      }, '－') : null,
                    ];
                  }),
                  ruleConds(r).length < 3
                    ? h('button', { className: 'dst-btn', title: '再加一个条件（AND，全部满足才触发）', onClick: () => addCond(r.id) }, '＋条件')
                    : null,
                  h('input', {
                    className: 'dst-input dst-num', value: String(r.pct), title: '成交比例%（卖出＝占持仓；买入＝占总资产）',
                    onChange: (e) => updRule(r.id, { pct: Number(e.target.value) || 100 }),
                  }),
                  h('select', {
                    className: 'dst-input', value: r.mode, title: '执行模式',
                    onChange: (e) => updRule(r.id, { mode: e.target.value }),
                  },
                    h('option', { value: 'direct' }, '直接成交'),
                    h('option', { value: 'ai' }, '先问 AI'),
                  ),
                  h('input', {
                    type: 'checkbox', checked: r.enabled !== false, title: '启用这条规则',
                    onChange: (e) => updRule(r.id, { enabled: e.target.checked }),
                  }),
                  h('button', {
                    className: 'dst-btn', title: '删除这条规则',
                    onClick: () => setStrat({ ...strat, rules: strat.rules.filter((x) => x.id !== r.id) }),
                  }, '✕'),
                )),
              )
            : h('div', { className: 'dst-empty', style: { padding: '10px 0' } },
                '还没有策略规则。点「添加规则」建一条，比如：全部持仓 盈亏 ≤ -5% 卖出 100% 直接成交（止损）。'),
          ]) : null,
        ),

        /* ---------- 量化（四层）：参数进齿轮弹窗，点齿轮才拉 /quant/state ---------- */
        engCfg === 'quant'
          ? cfgModal(`量化（排序选股）· ${qChip}`, simEngine === 'quant', [
              quant.err ? h('div', { className: 'dst-note dst-down' }, `量化面板加载失败：${quant.err}`) : null,
              h(QuantPanel, { quant, patchSettings, items }),
            ])
          : null,

        ),

        /* ---------- 底部：一句话边界说明 + 清空（小字，不抢戏） ---------- */
        h('div', { className: 'dst-sim-foot' },
          h('span', { className: 'dst-note', style: { flex: '1 1 200px' } },
            '独立账户，不影响真实持仓与流水；初始资金在「设置」里改。'),
          h('button', {
            className: 'dst-btn-ghost',
            style: { fontSize: '11px', padding: '2px 9px' },
            onClick: async () => {
              if (typeof confirm === 'function' && !confirm('确定清空模拟盘的全部记录？真实持仓不受影响。')) return;
              await sim.clearSim();
            },
          }, '清空模拟盘'),
        ),

        /* 持仓明细弹窗：点持仓行（或下面「已实现亏在哪只」里的名字）打开。
           这只票的现价/成本/买卖/已实现/合计收益/成交流水全在这一个弹窗里，
           表格那边就只剩一行，窄侧栏也不用横向拖。 */
        openSym
          ? (() => {
              const p = positions.find((x) => x.symbol === openSym) || null;
              const r = realMap.get(openSym) || (p && p.code ? realMap.get(p.code) : null) || null;
              const name = (p && p.name) || (r && r.name) || openSym;
              const code = (p && p.code) || (r && r.code) || String(openSym).replace(/^[a-z]+/, '');
              /* 流水按时间倒序：最近的排最上面，和「成交流水」表、决策记录一个口径。
                 宿主返回的是最新在前，但老宿主/老数据可能不是，所以显式排一遍：
                 ①日期新的在前 ②同一天按记录时间（createdAt / at）新的在前
                 ③时间都一样就按数组原顺序（宿主已是最新在前，跟成交流水表完全一致）。 */
              const tradeTime = (t) => Math.max(Number(t && t.createdAt) || 0, Number(t && t.at) || 0);
              const trades = list
                .map((t, i) => ({ t, i }))
                .filter((x) => x.t.symbol === openSym)
                .sort((a, b) => {
                  const da = String(a.t.date || ''), db = String(b.t.date || '');
                  if (da !== db) return da < db ? 1 : -1;
                  const ta = tradeTime(a.t), tb = tradeTime(b.t);
                  if (ta !== tb) return tb - ta;
                  return a.i - b.i;
                })
                .map((x) => x.t);
              const realized = r ? Number(r.realized) || 0 : 0;
              const floatPnl = p ? Number(p.pnl) || 0 : 0;
              const total = floatPnl + realized;
              /* 弹窗只回答一个问题：这只票到底赚了/亏了多少。浮动、已实现、买卖金额、
                 手续费全都不铺开——要拆开看就点开流水自己算，一眼看的只有结果。 */
              const totalPct = (() => {
                if (p) {
                  const cost = (Number(p.avgCost) || 0) * (Number(p.shares) || 0);
                  if (cost > 0) return (total / cost) * 100;
                }
                const buys = Number(r && r.buyAmount) || 0;
                return buys > 0 ? (total / buys) * 100 : null;
              })();
              return h(Modal, null, h('div', {
                className: 'dst-peek-scrim', title: '点击空白处关闭',
                onClick: () => setOpenSym(null),
              },
                h('div', { className: 'dst-peek dst-sp', onClick: (e) => e.stopPropagation() },
                  h('div', { className: 'dst-sp-head' },
                    h('span', { className: 'dst-sp-name' }, name),
                    h('span', { className: 'dst-sp-code' }, code),
                    h('span', { className: 'dst-spacer' }),
                    h('button', {
                      className: 'dst-btn', title: '关闭',
                      onClick: () => setOpenSym(null),
                    }, '✕'),
                  ),
                  h('div', { className: 'dst-sp-body' },
                    /* 行情一行：现价最大，涨跌幅跟色 */
                    p
                      ? h('div', { className: 'dst-sp-quote' },
                          h('span', { className: `dst-sp-px ${dirClass(p.pnl)}` }, fmtPrice(p.price, p.code)),
                          h('span', { className: `dst-sp-chg ${dirClass(p.pnlPct)}` },
                            p.pnlPct == null ? '—' : `${p.pnlPct > 0 ? '+' : ''}${Number(p.pnlPct).toFixed(2)}%`),
                          h('span', { className: 'dst-spacer' }),
                          h('span', { className: 'dst-muted' },
                            `成本 ${fmtPrice(p.avgCost, p.code)} · ${nf(p.shares, 0)} 股 · 市值 ${fmtMoney(p.marketValue)}`),
                        )
                      : h('div', { className: 'dst-sp-quote dst-muted' }, '已清仓，当前没有持仓'),
                    h('div', { className: 'dst-sp-total dst-sp-total-lg' },
                      h('span', null, '合计收益'),
                      h('b', { className: dirClass(total) }, fmtSigned(total)),
                      totalPct == null
                        ? null
                        : h('span', { className: `dst-sp-pct ${dirClass(totalPct)}` },
                            `${totalPct > 0 ? '+' : ''}${totalPct.toFixed(2)}%`),
                    ),
                    h('div', { className: 'dst-sp-sec' },
                      `模拟成交 ${trades.length} 笔`),
                    !trades.length
                      ? h('div', { className: 'dst-empty' }, '这只票还没有模拟成交记录。')
                      : h('div', { className: 'dst-sp-list' }, h('table', { className: 'dst-table' },
                          h('thead', null, h('tr', null,
                            ['日期', '方向', '价格', '股数', '金额'].map((t, i) =>
                              h('th', { key: i, className: i > 1 ? 'dst-num' : '' }, t)),
                          )),
                          h('tbody', null,
                            trades.map((t) => h('tr', { key: t.id },
                              h('td', null, t.date),
                              h('td', { className: t.side === 'buy' ? 'dst-up' : 'dst-down' },
                                t.side === 'buy' ? '买入' : '卖出'),
                              h('td', { className: 'dst-num' }, fmtPrice(t.price, code)),
                              h('td', { className: 'dst-num' }, nf(t.shares, 0)),
                              h('td', { className: 'dst-num' }, nf(Number(t.price) * Number(t.shares), 2)),
                            )),
                          ),
                        )),
                  ),
                ),
              ));
            })()
          : null,

        /* K线弹窗：点决策记录里的标的打开；再点同一个关、点别的换、✕ 关闭 */
        klinePeek
          ? h(Modal, null, h('div', {
              className: 'dst-peek-scrim', title: '点击空白处关闭',
              onClick: () => setKlinePeek(null),
            },
              h('div', { className: 'dst-peek', onClick: (e) => e.stopPropagation() },
                h('div', { className: 'dst-kline-head', style: { marginBottom: '8px' } },
                  h('span', { className: 'dst-kline-title' },
                    `K线 · ${klinePeek.name || itemsByName[klinePeek.symbol] || klinePeek.symbol}`),
                  h('span', { className: 'dst-note' }, '日K · 前复权 · 近 120 根'),
                  h('span', { className: 'dst-spacer' }),
                  h('button', {
                    className: 'dst-btn', title: '关闭K线弹窗',
                    onClick: () => setKlinePeek(null),
                  }, '✕'),
                ),
                klinePeekErr
                  ? h('div', { className: 'dst-empty dst-err' }, `K线加载失败：${klinePeekErr}`)
                  : (!klinePeekData
                      ? h('div', { className: 'dst-empty' }, 'K线加载中…')
                      : (!(klinePeekData.candles && klinePeekData.candles.length))
                        ? h('div', { className: 'dst-empty' }, '暂无K线数据')
                        : h(KLineChart, {
                            candles: klinePeekData.candles,
                            height: 320,
                            sub: 'none',
                            // 弹窗里的 K 线也要按标的定小数位（ETF 三位）；symbol→code 直接截掉市场前缀
                            code: String(klinePeek.symbol || '').replace(/^[a-z]+/, ''),
                            title: `K线 · ${klinePeek.name || itemsByName[klinePeek.symbol] || klinePeek.symbol}`,
                          })),
              )))
          : null,
      );
    }
