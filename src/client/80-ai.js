/* ==== src/client/80-ai.js —— 由 scripts/build-client.mjs 拼接，改这里而不是 lib/client.js ==== */
    function AiTab({ ticker, selected }) {
      const state = ticker.state || null;
      const settings = (state && state.settings) || {};
      const patchSettings = ticker.patchSettings;
      const items = (state && state.items) || [];
      const target = selected || (items[0] && items[0].symbol) || null;
      const targetItem = items.find((it) => it.symbol === target) || null;

      const models = useModels(true);
      const analysis = useAnalysis();
      // 历史记录按当前选中的标的过滤；点「全部」才看所有标的的记录
      const [histAll, setHistAll] = useState(false);
      const history = useHistory(true, histAll ? null : target);
      const chat = useChat();
      const [extra, setExtra] = useState('');
      const [ask, setAsk] = useState('');
      const [bubble, setBubble] = useState(null);
      const [wide, setWide] = useState(false);
      const [split, setSplit] = useState(() => {
        const v = Number(settings.aiChatSplit);
        return v >= 0.25 && v <= 0.75 ? v : 0.5;
      });
      const outRef = useRef(null);
      const boxRef = useRef(null);
      const [copied, setCopied] = useState(false);
      const [viewErr, setViewErr] = useState(null);
      // 一轮分析结束时宿主已经落了历史记录，这里刷新一下列表
      const finishedAt = analysis.st.at;
      useEffect(() => { if (finishedAt) history.reload(); }, [finishedAt]);
      // 切换自选/标的时，如果面板里还是上一只的分析，直接清掉（历史记录里仍能找回）
      useEffect(() => {
        const cur = analysis.st;
        if (cur.symbol && target && cur.symbol !== target) { analysis.reset(); chat.reset(); }
      }, [target]);
      // 复盘落库后，把追问挂到这条记录上（历史回看时 openHistory 里会 bind 对话）
      useEffect(() => {
        const id = analysis.st.historyId;
        if (id && chat.st.analysisId !== id) chat.bind(id, analysis.st.chats || []);
      }, [analysis.st.historyId]);
      // 宽度够就右栏常驻，窄了就在面板里叠成抽屉（侧边栏 tab 通常走抽屉）
      // 注意量的是外层容器：量正文列的话，一拖分隔条/一开对话列宽就变，会宽窄反复横跳
      useEffect(() => {
        const el = boxRef.current;
        if (!el || typeof el.clientWidth !== 'number') return undefined;
        const read = () => {
          try {
            const w = el.clientWidth;
            // 留 60px 回差：滚动条出现/消失那几像素不会让宽窄来回切换
            setWide((cur) => (cur ? w >= 560 : w >= 620));
          } catch { /* ignore */ }
        };
        read();
        if (typeof ResizeObserver === 'function') {
          const ro = new ResizeObserver(read);
          try { ro.observe(el); } catch { /* ignore */ }
          return () => { try { ro.disconnect(); } catch { /* ignore */ } };
        }
        return undefined;
      }, [analysis.st.text, analysis.st.phase]);
      // 设置里拖过的比例落地后同步回来（重载/别处改设置时以 settings 为准）
      useEffect(() => {
        const v = Number(settings.aiChatSplit);
        if (v >= 0.25 && v <= 0.75) setSplit(v);
      }, [settings.aiChatSplit]);
      // 拖动中间分隔条调整左右比例；松手才写回设置，避免拖动过程刷爆 storage
      const startDrag = (e) => {
        try { e.preventDefault(); } catch { /* ignore */ }
        const el = boxRef.current;
        if (!el || typeof el.getBoundingClientRect !== 'function') return;
        let rect;
        try { rect = el.getBoundingClientRect(); } catch { return; }
        if (!rect || !rect.width) return;
        const latest = { v: split };
        const move = (ev) => {
          const x = ev && typeof ev.clientX === 'number' ? ev.clientX : 0;
          const r = Math.min(0.75, Math.max(0.25, (x - rect.left) / rect.width));
          latest.v = r;
          setSplit(r);
        };
        const up = () => {
          try {
            document.removeEventListener('mousemove', move);
            document.removeEventListener('mouseup', up);
            document.body.style.userSelect = '';
          } catch { /* ignore */ }
          try { patchSettings({ aiChatSplit: Math.round(latest.v * 1000) / 1000 }); } catch { /* ignore */ }
        };
        try {
          document.addEventListener('mousemove', move);
          document.addEventListener('mouseup', up);
          document.body.style.userSelect = 'none';
        } catch { /* ignore */ }
      };

      const list = (models.data && models.data.models) || [];
      const providerMeta = (models.data && models.data.providers) || [];
      const providerName = (id) => {
        const hit = providerMeta.find((p) => p.id === id);
        return (hit && hit.name) || id || '未知提供方';
      };
      // 父子两级：父 = 供应商，子 = 该供应商下的模型（DSH 自己的模型选择器就是这个层级）
      const groups = [];
      for (const m of list) {
        let g = groups.find((x) => x.provider === m.provider);
        if (!g) { g = { provider: m.provider, name: providerName(m.provider), models: [] }; groups.push(g); }
        g.models.push(m);
      }
      const fallback = (models.data && models.data.current) || null;
      const wantProvider = settings.aiProvider || (fallback && fallback.provider) || '';
      const wantModel = settings.aiModel || (fallback && fallback.model) || '';
      const knownGroup = groups.find(
        (g) => g.provider === wantProvider && g.models.some((m) => m.id === wantModel),
      );
      const gEff = knownGroup || groups[0] || null;
      const effProvider = gEff ? gEff.provider : wantProvider;
      const children = gEff ? gEff.models : [];
      const effModel = children.some((m) => m.id === wantModel)
        ? wantModel
        : (children[0] ? children[0].id : wantModel);
      const activeModel = children.find((m) => m.id === effModel) || null;
      const style = settings.aiStyle === 'detail' ? 'detail' : 'short';

      const pickProvider = (id) => {
        const g = groups.find((x) => x.provider === id);
        if (!g || !g.models.length) return;
        // 换供应商时：如果它也有同 id 的模型就沿用，否则落到它的第一个模型
        const same = g.models.find((m) => m.id === effModel);
        patchSettings({ aiProvider: g.provider, aiModel: (same || g.models[0]).id });
      };
      const pickModel = (id) => {
        const hit = children.find((m) => m.id === id);
        if (!hit) return;
        patchSettings({ aiProvider: effProvider, aiModel: hit.id });
      };

      const running = analysis.st.phase === 'running';
      const st = analysis.st;
      // 正文去掉机器可读的 json 块；结构化数据走下面的卡片
      const displayText = stripPlan(st.text);

      const start = () => {
        if (!target) return;
        const periods = [];
        if (settings.aiKline !== false) periods.push('day');
        if (settings.aiDay3 === true) periods.push('day3');
        if (settings.aiDay5 === true) periods.push('day5');
        if (settings.aiWeek === true) periods.push('week');
        if (settings.aiMonth === true) periods.push('month');
        if (!periods.length) periods.push('day');
        analysis.run({
          symbol: target,
          provider: effProvider,
          model: effModel,
          style,
          extra,
          periods,
          trendDays: Number(settings.aiTrendDays) || 1,
          count: 120,
          include: {
            kline: periods.length > 0,
            trend: settings.aiTrend !== false,
            book: settings.aiBook !== false,
            trades: settings.aiTrades !== false,
            indexes: settings.aiIndex !== false,
            flow: settings.aiFlow !== false,
            holdings: settings.aiHoldings !== false,
            share: settings.aiShare !== false,
            sector: settings.aiSector !== false,
            fund: settings.aiFund !== false,
          },
        });
      };

      const openHistory = async (id) => {
        setViewErr(null);
        try {
          const res = await fetch(`${API}/ai/history/get?id=${encodeURIComponent(id)}`, { redirect: 'error' });
          const json = await res.json().catch(() => null);
          if (!res.ok || !json || json.ok === false) {
            throw new Error((json && json.error) || `宿主返回 HTTP ${res.status}`);
          }
          analysis.showHistory(json.item);
          chat.bind(json.item.id, json.item.chats);
        } catch (err) {
          setViewErr(`打开历史记录失败：${err && err.message ? err.message : err}`);
        }
      };

      const removeHistory = async (id) => {
        try {
          const res = await fetch(`${API}/ai/history/remove`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id }),
            redirect: 'error',
          });
          const json = await res.json().catch(() => null);
          if (!res.ok || !json || json.ok === false) {
            throw new Error((json && json.error) || `宿主返回 HTTP ${res.status}`);
          }
          if (analysis.st.historyId === id) analysis.reset();
          history.reload();
        } catch (err) {
          setViewErr(`删除历史记录失败：${err && err.message ? err.message : err}`);
        }
      };

      const copy = () => {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(displayText);
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          }
        } catch { /* 剪贴板不可用就算了 */ }
      };

      const usage = st.usage
        ? `输入 ${st.usage.inputTokens || 0} / 输出 ${st.usage.outputTokens || 0} tokens`
        : '';

      const fmtWhen = (ts) => {
        if (!ts) return '';
        try {
          return new Date(ts).toLocaleString('zh-CN', {
            timeZone: 'Asia/Shanghai', hour12: false,
            month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
          });
        } catch { return ''; }
      };

      // 划选正文：记下选中的那段字，浮出「问 AI」条
      const onSelect = () => {
        try {
          const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
          const txt = sel ? String(sel).replace(/\s+/g, ' ').trim() : '';
          const root = outRef.current;
          const node = sel && sel.anchorNode ? sel.anchorNode : null;
          if (!txt || !root || !node || (root.contains && !root.contains(node))) { setBubble(null); return; }
          setBubble(txt.slice(0, 600));
        } catch { setBubble(null); }
      };
      const clearSelection = () => {
        try {
          const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
          if (sel && typeof sel.removeAllRanges === 'function') sel.removeAllRanges();
        } catch { /* ignore */ }
      };
      const askSelected = () => {
        if (!bubble) return;
        chat.open(bubble);
        setBubble(null);
        clearSelection();
      };
      const sendAsk = () => {
        const q = ask.trim();
        if (!q) return;
        setAsk('');
        chat.send(q, { provider: effProvider, model: effModel });
      };

      const chatPanel = chat.st.open
        ? h('div', { className: 'dst-ai-chat' },
            h('div', { className: 'dst-ai-chathead' },
              h('b', null, '追问'),
              h('span', { className: 'dst-muted' },
                chat.st.analysisId
                  ? (wide ? '右栏 · 基于这次分析的数据包' : '基于这次分析的数据包')
                  : '等复盘完成'),
              h('button', { className: 'dst-pill dst-on', onClick: () => chat.close() }, '收起')),
            chat.st.quote
              ? h('div', { className: 'dst-ai-quote' },
                  h('span', null, chat.st.quote),
                  h('button', { className: 'dst-pill', onClick: () => chat.clearQuote() }, '✕'))
              : null,
            h('div', { className: 'dst-ai-msgs' },
              ...chat.st.messages.map((m, i) => h('div', {
                key: i,
                className: `dst-ai-msg ${m.role === 'user' ? 'dst-ai-msg-user' : 'dst-ai-msg-ai'}`,
              },
                m.quote ? h('div', { className: 'dst-ai-msgquote' }, m.quote) : null,
                h('div', null, m.content))),
              chat.st.streaming
                ? h('div', { className: 'dst-ai-msg dst-ai-msg-ai' },
                    chat.st.streaming, h('span', { className: 'dst-ai-cursor' }))
                : null,
              chat.st.phase === 'running' && !chat.st.streaming
                ? h('div', { className: 'dst-ai-empty' }, '正在查数据包…')
                : null,
              !chat.st.messages.length && !chat.st.streaming && chat.st.phase !== 'running'
                ? h('div', { className: 'dst-ai-empty' },
                    chat.st.analysisId
                      ? '在左边正文里划一段，点「问 AI」，或在下面直接提问。'
                      : '复盘跑完后就能就其中的段落追问。')
                : null),
            chat.st.error ? h('div', { className: 'dst-ai-warn' }, chat.st.error) : null,
            h('div', { className: 'dst-ai-chatbar' },
              h('input', {
                className: 'dst-ai-extra',
                placeholder: chat.st.analysisId ? '追问这句（Enter 发送）' : '等复盘完成后再追问',
                value: ask,
                disabled: !chat.st.analysisId || chat.st.phase === 'running',
                onChange: (e) => setAsk(e.target.value),
                onKeyDown: (e) => { if (e.key === 'Enter' && chat.st.phase !== 'running') sendAsk(); },
              }),
              chat.st.phase === 'running'
                ? h('button', { className: 'dst-btn', onClick: () => chat.cancel() }, '停止')
                : h('button', {
                    className: 'dst-btn dst-btn-primary',
                    disabled: !chat.st.analysisId || !ask.trim(),
                    onClick: sendAsk,
                  }, '发送')),
          )
        : null;

      if (!models.data && models.error) {
        return h('div', null,
          h('div', { className: 'dst-ai-err' },
            `读不到模型目录：${models.error}`,
            h('div', { className: 'dst-ai-warn' },
              '如果刚更新过宿主代码，需要完全退出 DSH 再打开（只刷新页面不够）。')),
          h('div', { style: { marginTop: '8px' } },
            h('button', { className: 'dst-btn', onClick: () => models.reload() }, '重试')));
      }
      if (!models.data) {
        return h('div', { className: 'dst-ai-empty' }, models.loading ? '正在读取可用模型…' : '准备中…');
      }
      if (!list.length) {
        return h('div', null,
          h('div', { className: 'dst-ai-empty' }, '宿主里没有任何可用的模型。'),
          (models.data.failures || []).length
            ? h('div', { className: 'dst-ai-warn' },
                ...models.data.failures.map((f, i) => h('div', { key: i }, `${f.provider}: ${f.error}`)))
            : null);
      }

      return h('div', null,
        h('div', { className: 'dst-ai-bar' },
          h('span', { className: 'dst-muted' }, '分析对象'),
          h('b', null, targetItem ? `${targetItem.name}(${targetItem.code})` : '—— 先在表格里点一只'),
          h('span', { className: 'dst-muted' }, '供应商'),
          h('select', {
            value: effProvider,
            disabled: running || !groups.length,
            onChange: (e) => pickProvider(e.target.value),
          }, groups.map((g) => h('option', { key: g.provider, value: g.provider },
            `${g.name}（${g.models.length} 个模型）`))),
          h('span', { className: 'dst-muted' }, '模型'),
          h('select', {
            value: effModel,
            disabled: running || !children.length,
            onChange: (e) => pickModel(e.target.value),
          }, children.map((m) => h('option', { key: m.id, value: m.id },
            `${m.name || m.id}${m.description ? ` — ${m.description}` : ''}`))),
          activeModel && activeModel.description
            ? h('span', { className: 'dst-muted dst-ai-mdesc', title: activeModel.description }, activeModel.id)
            : null,
          h('span', { className: 'dst-muted' }, '风格'),
          h('span', { className: 'dst-seg' },
            h('button', {
              className: style === 'short' ? 'dst-on' : '',
              disabled: running,
              onClick: () => patchSettings({ aiStyle: 'short' }),
            }, '简版'),
            h('button', {
              className: style === 'detail' ? 'dst-on' : '',
              disabled: running,
              onClick: () => patchSettings({ aiStyle: 'detail' }),
            }, '详细')),
        ),

        h('div', { className: 'dst-ai-bar' },
          h('span', { className: 'dst-muted' }, '喂给模型'),
          ...AI_KLINE_TOGGLES.map(([key, label]) => h('label', { key, className: 'dst-ai-toggle' },
            h('input', {
              type: 'checkbox',
              checked: aiToggleOn(key, settings),
              disabled: running,
              onChange: (e) => patchSettings({ [key]: e.target.checked }),
            }),
            label)),
          h('label', { key: 'aiTrend', className: 'dst-ai-toggle' },
            h('input', {
              type: 'checkbox',
              checked: settings.aiTrend !== false,
              disabled: running,
              onChange: (e) => patchSettings({ aiTrend: e.target.checked }),
            }),
            '分时'),
          h('select', {
            className: 'dst-ai-days',
            value: String(settings.aiTrendDays || 1),
            disabled: running || settings.aiTrend === false,
            title: '分时数据取几天',
            onChange: (e) => patchSettings({ aiTrendDays: Number(e.target.value) }),
          }, [1, 3, 5].map((d) => h('option', { key: d, value: String(d) }, `${d}日`))),
          ...AI_EXTRA_TOGGLES.map(([key, label]) => h('label', { key, className: 'dst-ai-toggle' },
            h('input', {
              type: 'checkbox',
              checked: settings[key] !== false,
              disabled: running,
              onChange: (e) => patchSettings({ [key]: e.target.checked }),
            }),
            label)),
          h('label', {
            key: 'aiAutoAlert',
            className: 'dst-ai-toggle',
            title: '把 AI 给的关键价位自动设成价格预警（支撑/失效=跌破提醒，压力=涨到提醒）',
          },
            h('input', {
              type: 'checkbox',
              checked: settings.aiAutoAlert !== false,
              disabled: running,
              onChange: (e) => patchSettings({ aiAutoAlert: e.target.checked }),
            }),
            '自动设预警'),
        ),

        h('div', { className: 'dst-ai-bar' },
          h('input', {
            type: 'text',
            className: 'dst-ai-extra',
            placeholder: '额外要求（可选），例如：只看量能，别谈基本面',
            value: extra,
            disabled: running,
            onChange: (e) => setExtra(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter' && !running) start(); },
          }),
          running
            ? h('button', { className: 'dst-btn', onClick: () => analysis.cancel() }, '停止')
            : h('button', {
                className: 'dst-btn dst-btn-primary',
                disabled: !target,
                onClick: start,
              }, st.text || st.error ? '重新分析' : '开始分析'),
        ),

        st.phase === 'idle' && !st.text
          ? h('div', { className: 'dst-ai-empty' },
              '用本地行情数据 + 你自己的持仓成本，让模型做一次复盘。',
              h('br'),
              '数据包在宿主侧现算（日K/3日K/5日K/周K/月K指标、分时 1/3/5 日、盘口、流水），模型只看到这些数字。')
          : null,

        (st.text || running)
          ? h('div', {
              className: `dst-ai-out${chat.st.open ? ' dst-ai-chatopen' : ''}${wide ? ' dst-ai-wide' : ''}`,
              ref: boxRef,
            },
              h('div', {
                className: 'dst-ai-read',
                ref: outRef,
                onMouseUp: onSelect,
                style: wide && chat.st.open
                  ? { flexBasis: `${(split * 100).toFixed(1)}%`, flexGrow: 0, flexShrink: 1 }
                  : undefined,
              },
              bubble
                ? h('div', { className: 'dst-ai-selbubble' },
                    h('span', null, `选中 ${bubble.length} 字：${bubble.slice(0, 40)}${bubble.length > 40 ? '…' : ''}`),
                    h('button', { className: 'dst-btn dst-btn-primary', onClick: askSelected }, '问 AI'),
                    h('button', { className: 'dst-btn', onClick: () => setBubble(null) }, '取消'))
                : null,
              h('div', { className: 'dst-ai-meta' },
                st.model ? h('span', { className: 'dst-pill' }, `${st.model}`) : null,
                st.historyId ? h('span', { className: 'dst-pill' }, '历史记录') : null,
                st.meta && st.meta.chars ? h('span', null, `数据 ${st.meta.chars} 字`) : null,
                st.elapsed ? h('span', null, `${(st.elapsed / 1000).toFixed(1)}s`) : null,
                usage ? h('span', null, usage) : null,
                st.finish && st.finish !== 'stop' ? h('span', { className: 'dst-pill dst-hit' }, st.finish) : null,
                st.cancelled ? h('span', { className: 'dst-pill' }, '已停止（以下是半截结果）') : null,
                st.text ? h('span', {
                  className: 'dst-pill dst-on',
                  style: { cursor: 'pointer' },
                  title: settings.aiCollapsed ? '展开分析正文' : '收起分析正文',
                  onClick: () => patchSettings({ aiCollapsed: !settings.aiCollapsed }),
                }, settings.aiCollapsed ? '展开' : '收起') : null,
                st.text ? h('span', {
                  className: 'dst-pill dst-on',
                  style: { cursor: 'pointer', marginLeft: 'auto' },
                  onClick: copy,
                }, copied ? '已复制' : '复制') : null,
              ),
              ...(st.meta && st.meta.has && st.meta.has.length
                ? [h('div', { key: 'has', className: 'dst-ai-meta' },
                    h('span', null, '已喂：'),
                    ...st.meta.has.map((x, i) => h('span', { key: i, className: 'dst-pill' }, x)))]
                : []),
              st.plan
                ? h('div', { key: 'plan', className: 'dst-ai-plan' },
                    h('div', { className: 'dst-ai-planhead' },
                      st.plan.stance
                        ? h('span', {
                            className: `dst-pill ${/多/.test(st.plan.stance) ? 'dst-up' : /空/.test(st.plan.stance) ? 'dst-down' : ''}`,
                          }, st.plan.stance)
                        : null,
                      st.plan.confidence != null
                        ? h('span', { className: 'dst-muted' }, `置信度 ${st.plan.confidence}`)
                        : null,
                      st.plan.action ? h('b', null, st.plan.action) : null,
                      st.plan.positionPct != null
                        ? h('span', { className: 'dst-muted' }, `仓位 ${st.plan.positionPct}%`)
                        : null,
                    ),
                    st.plan.levels && st.plan.levels.length
                      ? h('div', { className: 'dst-ai-levels' },
                          st.plan.levels.map((lv, i) => h('div', { key: i, className: 'dst-ai-level' },
                            h('span', null, lv.label),
                            h('b', null, `¥${Number(lv.price).toFixed(isEtfCode(targetItem && targetItem.code) ? 3 : 2)}`),
                            h('span', { className: 'dst-muted' }, lv.op === '>=' ? '涨到提醒' : '跌破提醒'),
                          )))
                      : null,
                    h('div', { className: 'dst-ai-planfoot' },
                      st.alertCount
                        ? `${st.historyId ? '当时' : ''}自动设置了 ${st.alertCount} 条价格预警（可在「预警」页调整）`
                        : '未新建预警（价位与已有预警重复，或自动设预警已关闭）'),
                  )
                : null,
              st.phase === 'done' && st.text && !st.plan && !st.cancelled && !st.historyId && settings.aiAutoAlert !== false
                ? h('div', { key: 'noplan', className: 'dst-ai-warn' },
                    '模型这次没给出结构化价位，没有自动设预警；可以再分析一次，或到「预警」页手动加。')
                : null,
              h('div', { className: `dst-ai-body${settings.aiCollapsed ? ' dst-ai-bodyfold' : ''}` },
                h('div', { className: 'dst-ai-bodyinner' },
                  renderRich(displayText),
                  running ? h('span', { className: 'dst-ai-cursor' }) : null)),
              settings.aiCollapsed && st.text
                ? h('div', { className: 'dst-ai-foldhint' },
                    `正文已收起 · ${displayText.replace(/\s+/g, ' ').slice(0, 60)}…`)
                : null,
              st.pack
                ? h('details', { key: 'snap', className: 'dst-ai-snap' },
                    h('summary', null, `当时给模型的数据（${st.pack.length} 字）${st.promptVersion ? ` · ${st.promptVersion}` : ''}`),
                    h('pre', null, st.pack))
                : null,
              !chat.st.open && st.text
                ? h('button', {
                    key: 'askentry',
                    className: 'dst-ai-askentry',
                    onClick: () => chat.open(''),
                  },
                    h('span', null, '💬 就这次分析继续问…'),
                    h('span', { style: { marginLeft: 'auto', opacity: 0.7 } }, '划选正文可以直接问这段'))
                : null,
              ),
              wide && chat.st.open
                ? h('div', { key: 'split', className: 'dst-ai-splitbar', title: '拖动调整左右宽度', onMouseDown: startDrag })
                : null,
              chatPanel,
            )
          : null,

        st.error
          ? h('div', { className: 'dst-ai-err' },
              `分析失败：${st.error}`,
              st.code ? h('div', { className: 'dst-ai-warn' }, `错误码 ${st.code}`) : null,
              /401|403|宿主/.test(st.error)
                ? h('div', { className: 'dst-ai-warn' }, '如果刚更新过宿主代码，需要完全退出 DSH 再打开。')
                : null)
          : null,

        st.reasoning
          ? h('details', { className: 'dst-ai-think' },
              h('summary', null, `模型的思考过程（${st.reasoning.length} 字）`),
              h('div', null, st.reasoning))
          : null,

        h('details', { className: 'dst-ai-hist' },
          h('summary', null,
            `历史分析（${history.items.length}）`,
            h('span', { className: 'dst-muted' },
              histAll ? ' · 全部标的' : targetItem ? ` · ${targetItem.name || target}` : '')),
          h('div', { className: 'dst-ai-histmode' },
            h('button', {
              className: histAll ? 'dst-btn' : 'dst-btn dst-on',
              title: '只看当前选中标的的分析记录',
              onClick: () => setHistAll(false),
            }, '只看当前'),
            h('button', {
              className: histAll ? 'dst-btn dst-on' : 'dst-btn',
              title: '看所有标的的分析记录',
              onClick: () => setHistAll(true),
            }, '全部'),
            !histAll && target
              ? h('span', { className: 'dst-muted' }, '切换上面的标的，这里会跟着换')
              : null),
          history.error
            ? h('div', { className: 'dst-ai-warn' }, `读不到历史记录：${history.error}`)
            : null,
          viewErr ? h('div', { className: 'dst-ai-warn' }, viewErr) : null,
          history.items.length
            ? history.items.map((it) => h('div', { key: it.id, className: 'dst-ai-histrow' },
                h('div', {
                  className: 'dst-ai-histmain',
                  title: '点击回看这条分析',
                  onClick: () => openHistory(it.id),
                },
                  h('span', { className: 'dst-ai-histwhen' }, fmtWhen(it.at)),
                  it.kind === 'auto'
                    ? h('span', {
                      className: 'dst-pill',
                      title: it.trigger === 'preplan' ? '盘前计划生成' : '自动跟踪生成',
                    }, it.trigger === 'preplan' ? '盘前计划' : `自动 ${it.trigger || ''}`)
                    : null,
                  h('b', null, `${it.name || it.symbol}`),
                  h('span', { className: 'dst-muted' }, it.model || ''),
                  it.stance
                    ? h('span', { className: 'dst-pill' },
                        `${it.stance}${it.confidence != null ? ` ${it.confidence}` : ''}`)
                    : null,
                  h('span', { className: 'dst-pill' }, `数据 ${it.chars || 0} 字`),
                  h('div', { className: 'dst-ai-histsnip' }, it.snippet || ''),
                ),
                h('button', {
                  className: 'dst-btn',
                  title: '删除这条记录',
                  onClick: () => removeHistory(it.id),
                }, '✕'),
              ))
            : h('div', { className: 'dst-ai-empty' },
                histAll || !target
                  ? '还没有历史记录。每次分析完成后会自动存一条（最多保留 50 条）。'
                  : `「${targetItem ? targetItem.name : target}」还没有分析记录。点上面的「全部」可以看其它标的的记录。`),
          history.items.length
            ? h('div', { className: 'dst-ai-histfoot' },
                h('button', {
                  className: 'dst-btn',
                  onClick: async () => {
                    try {
                      await fetch(`${API}/ai/history/clear`, { method: 'POST', redirect: 'error' });
                      if (analysis.st.historyId) analysis.reset();
                      history.reload();
                    } catch (err) {
                      setViewErr(`清空历史失败：${err && err.message ? err.message : err}`);
                    }
                  },
                }, '清空历史'))
            : null,
        ),

        h('div', { className: 'dst-ai-warn' },
          'AI 拿到的只有你这份行情数据包的副本；结论不构成投资建议，请自己核对价位。'),
      );
    }

    const ALL_TABS = [
      ['holdings', '持仓'],
      ['watch', '自选'],
      ['add', '添加'],
      ['ai', 'AI 分析'],
      ['sim', '模拟盘'],
      ['calendar', '日历'],
      ['trades', '流水'],
      ['alerts', '预警'],
      ['settings', '设置'],
    ];

    /** 标签页/组件开关都放在 settings 里，用户在「设置 → 显示」里勾 */
    function visibleTabs(settings) {
      const s = settings || {};
      return ALL_TABS.filter(([key]) => {
        if (key === 'holdings') return s.showHoldings !== false;
        if (key === 'watch') return s.showWatch !== false;
        if (key === 'ai') return s.showAi !== false;
        if (key === 'sim') return s.showSim !== false;
        if (key === 'calendar') return s.showCalendar !== false;
        if (key === 'trades') return s.showTrades !== false;
        if (key === 'alerts') return s.showAlerts !== false;
        return true; // 添加 / 设置 始终在，否则用户没法把别的开关打开
      });
    }

