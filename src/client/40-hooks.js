/* ==== src/client/40-hooks.js —— 由 scripts/build-client.mjs 拼接，改这里而不是 lib/client.js ==== */
    /* ============================================================ *
     * 数据 hook
     * ============================================================ */

    /**
     * 行情状态 hook。active=false 时暂停轮询 —— 侧边栏 tab 不可见时用它省流量/电量；
     * 顶栏常驻，不传参数就是一直轮询。
     */
    function useTicker(active) {
      const paused = active === false;
      const [state, setState] = useState(null);
      const [error, setError] = useState(null);
      const [loading, setLoading] = useState(true);
      const [toasts, setToasts] = useState([]);
      const inFlight = useRef(false);
      const staleHost = useRef(false);
      // 连续失败计数：用于轮询退避。成功一次立刻归零
      const failStreak = useRef(0);
      const lastTryAt = useRef(0);
      const seenFired = useRef(new Set());
      const toastTimers = useRef([]);

      // 预警触发提示：同一条预警（同一个 firedAt）只弹一次
      const noteFired = useCallback((data) => {
        if (!data || !Array.isArray(data.fired) || !data.fired.length) return;
        if (data.settings && data.settings.alertToast === false) return;
        const fresh = [];
        for (const a of data.fired) {
          const key = `${a.id}:${a.firedAt || 0}`;
          if (seenFired.current.has(key)) continue;
          seenFired.current.add(key);
          fresh.push(a);
        }
        if (!fresh.length) return;
        setToasts((prev) => [...prev, ...fresh].slice(-4));
        for (const a of fresh) {
          const key = `${a.id}:${a.firedAt || 0}`;
          const t = setTimeout(() => {
            setToasts((prev) => prev.filter((x) => `${x.id}:${x.firedAt || 0}` !== key));
          }, 9000);
          toastTimers.current.push(t);
        }
      }, []);

      const load = useCallback(async (force) => {
        if (inFlight.current) return;
        inFlight.current = true;
        try {
          const data = await api(`/state${force ? '?fresh=1' : ''}`);
          setState(data);
          noteFired(data);
          failStreak.current = 0;
          // 宿主太旧导致设置项存不下去时，这个提示不能被下一轮成功的轮询擦掉：
          // 轮询成功只说明行情通了，不代表宿主已经重启过。
          if (!staleHost.current) setError(null);
        } catch (err) {
          failStreak.current += 1;
          setError(err && err.message ? err.message : String(err));
        } finally {
          inFlight.current = false;
          setLoading(false);
        }
      }, [noteFired]);

      // 卸载时清掉所有提示定时器，别留下悬挂的 timer
      useEffect(() => () => {
        for (const t of toastTimers.current) clearTimeout(t);
        toastTimers.current = [];
      }, []);

      const refreshMs = state && state.settings ? state.settings.refreshMs : 5000;

      /**
       * 按交易时段自适应轮询间隔。
       * 收盘后行情根本不会变，还每 5 秒打一次接口纯属浪费电和流量；
       * 午休也降一档。集合竞价和盘中维持用户设定的频率。
       */
      const session = (state && state.market && state.market.session) || '';
      const base = Math.max(1000, Number(refreshMs) || 5000);
      const TRADING = { auction: 1, preopen: 1, morning: 1, afternoon: 1 };
      const effectiveMs = TRADING[session]
        ? base
        : session === 'lunch'
          ? Math.max(base, 30000)
          : Math.max(base, 60000);

      useEffect(() => {
        if (!paused) load(false);
      }, [load, paused]);

      // 时段变化只重启定时器，不额外触发一次请求
      useEffect(() => {
        if (paused) return undefined;
        const id = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          /* 连续失败时才退避（第 3 次起：2x → 4x → 8x，60 秒封顶）：
             偶发一次失败立刻重试是对的（网络抖一下就恢复），
             但行情源持续抽风或宿主没起来时，没必要每 5 秒硬砸一次。
             定时器仍按用户设定频率走，只是失败时把这一拍跳过；
             成功一次 failStreak 归零，下一拍立刻恢复原频率。 */
          if (failStreak.current >= 3) {
            const wait = Math.min(effectiveMs * Math.pow(2, failStreak.current - 2), 60000);
            if (Date.now() - lastTryAt.current < wait) return;
          }
          lastTryAt.current = Date.now();
          load(false);
        }, effectiveMs);
        return () => clearInterval(id);
      }, [load, effectiveMs, paused]);

      const applyState = useCallback((payload) => {
        if (payload && payload.settings) setState(payload);
      }, []);

      const save = useCallback(async (item) => {
        const data = await post('/items/save', item);
        if (data.state) setState(data.state);
        return data.item;
      }, []);

      const remove = useCallback(async (symbol) => {
        const data = await post('/items/remove', { symbol });
        if (data.state) setState(data.state);
      }, []);

      /**
       * 行情条拖动排序：先乐观换序（拖完立刻就位，不等网络），
       * 再落库；失败时把原因挂到角标，下一轮轮询会把顺序刷回真实状态。
       * @param {string[]} order 完整的 symbol 顺序
       */
      const reorder = useCallback(async (order) => {
        setState((prev) => {
          if (!prev) return prev;
          const rank = new Map((order || []).map((s, i) => [s, i]));
          const n = rank.size;
          const items = [...(prev.items || [])].sort((a, b) => {
            const ra = rank.has(a.symbol) ? rank.get(a.symbol) : n;
            const rb = rank.has(b.symbol) ? rank.get(b.symbol) : n;
            return ra - rb;
          });
          return { ...prev, items };
        });
        try {
          const data = await post('/items/reorder', { order });
          if (data.state) setState(data.state);
        } catch (err) {
          setError((err && err.message) || String(err));
        }
      }, []);

      const patchSettings = useCallback(async (patch) => {
        try {
          const data = await post('/settings/save', patch);
          // 宿主是旧版本时不认识新设置项（patchSettings 只接受它自己默认表里的键），
          // 会悄悄把这次修改丢掉。与其让用户看到「点了开关又自己弹回去」，不如把原因挂到顶栏角标。
          // 只看"键是不是整个不见了"，不看值——宿主会把 refreshMs 之类的夹到合法区间。
          const saved = (data && data.settings) || {};
          const lost = Object.keys(patch || {}).filter((k) => !(k in saved));
          if (lost.length) {
            const stale = new Error(`${STALE_HOST_HINT}（设置项 ${lost.join('、')} 没被保存）`);
            stale.code = 'STALE_HOST';
            throw stale;
          }
          setError(null);
          staleHost.current = false;
          setState((prev) => (prev ? { ...prev, settings: data.settings } : prev));
          return true;
        } catch (err) {
          // 调用方全是「点一下就走」的用法，抛出去只会变成 unhandled rejection；
          // 统一在这里吞掉，把原因显示到顶栏的 ⚠ 角标（点开就是设置页里的完整说明）。
          if (err && err.code === 'STALE_HOST') staleHost.current = true;
          setError((err && err.message) || String(err));
          return false;
        }
      }, []);

      const dismissToast = useCallback((key) => {
        setToasts((prev) => prev.filter((t) => `${t.id}:${t.firedAt || 0}` !== key));
      }, []);

      const saveAlert = useCallback(async (patch) => {
        const data = await post('/alerts/save', patch);
        if (data.state) setState(data.state);
        return data.alert;
      }, []);

      const removeAlert = useCallback(async (id) => {
        const data = await post('/alerts/remove', { id });
        setState((prev) => (prev ? { ...prev, alerts: (prev.alerts || []).filter((a) => a.id !== id) } : prev));
        return data.removed;
      }, []);

      const ackAlert = useCallback(async (id) => {
        await post('/alerts/ack', { id });
        load(false);
      }, [load]);

      return {
        state, error, loading, toasts, dismissToast,
        load, save, remove, reorder, patchSettings, applyState,
        saveAlert, removeAlert, ackAlert,
      };
    }

    /**
     * 流水不在 /state 的 5 秒轮询里（会长），只在打开"流水"标签时单独取。
     */
    function useTrades(active) {
      const [data, setData] = useState(null);
      const [error, setError] = useState(null);
      const [busy, setBusy] = useState(false);

      const reload = useCallback(async () => {
        setBusy(true);
        try {
          const d = await api('/trades');
          setData(d);
          setError(null);
        } catch (err) {
          setError(err && err.message ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }, []);

      useEffect(() => {
        if (!active) return undefined;
        reload();
        return undefined;
      }, [active, reload]);

      const addTrade = useCallback(async (patch) => {
        const d = await post('/trades/save', patch);
        await reload();
        return d.trade;
      }, [reload]);

      const removeTrade = useCallback(async (id) => {
        await post('/trades/remove', { id });
        await reload();
      }, [reload]);

      const clearTrades = useCallback(async (symbol) => {
        await post('/trades/clear', symbol ? { symbol } : {});
        await reload();
      }, [reload]);

      const applyTrades = useCallback(async () => {
        const d = await post('/trades/apply', {});
        await reload();
        return d;
      }, [reload]);

      return { data, error, busy, reload, addTrade, removeTrade, clearTrades, applyTrades };
    }

    /* 模拟盘（纸交易）：拉取/增删与 useTrades 同一套异步刷新套路，但走 /sim/* 路由，
       完全不碰真实持仓与流水。 */
    /* 量化数据 hook：排名/风控/下单计划全在 /quant/state 一个响应里。
       它比 /sim/state 贵（要拉 40 只日 K），只在量化面板展开时才拉。 */
    function useQuant(active) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState(null);
      const [busy, setBusy] = useState(false);

      const reload = useCallback(async () => {
        setBusy(true);
        try {
          const d = await api('/quant/state');
          setData(d);
          setErr(null);
        } catch (e) {
          setErr(e && e.message ? e.message : String(e));
        } finally {
          setBusy(false);
        }
      }, []);

      useEffect(() => {
        if (!active) return undefined;
        reload();
        return undefined;
      }, [active, reload]);

      return { data, err, busy, reload };
    }

    function useSim(active) {
      const [data, setData] = useState(null);
      const [error, setError] = useState(null);
      const [busy, setBusy] = useState(false);

      const reload = useCallback(async () => {
        setBusy(true);
        try {
          const d = await api('/sim/state');
          setData(d);
          setError(null);
        } catch (err) {
          setError(err && err.message ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }, []);

      useEffect(() => {
        if (!active) return undefined;
        reload();
        return undefined;
      }, [active, reload]);

      const addSim = useCallback(async (patch) => {
        const d = await post('/sim/save', patch);
        await reload();
        return d.trade;
      }, [reload]);

      const removeSim = useCallback(async (id) => {
        await post('/sim/remove', { id });
        await reload();
      }, [reload]);

      const clearSim = useCallback(async (symbol) => {
        await post('/sim/clear', symbol ? { symbol } : {});
        await reload();
      }, [reload]);

      const clearDecisions = useCallback(async () => {
        await post('/sim/decisions/clear', {});
        await reload();
      }, [reload]);

      return { data, error, busy, reload, addSim, removeSim, clearSim, clearDecisions };
    }

