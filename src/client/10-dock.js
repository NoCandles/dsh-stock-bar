/* ==== src/client/10-dock.js —— 由 scripts/build-client.mjs 拼接，改这里而不是 lib/client.js ==== */
    /* ---------- 顶栏停靠栈（与「每日一关」插件共用的约定） ----------
     * DSH 没有 topbar slot，顶部 40px 是 Windows 标题栏拖拽区。
     * 谁都不许各写各的 right:Npx 抢坐标：大家把自己那一小块 portal 进同一个
     * `#dsh-topbar-dock` flex 容器，用 `order` 排队（本插件 40 → 左，每日一关 90 → 右），
     * 别人装多少顶栏组件都不会重叠。容器按引用计数创建/销毁，插件卸载后不留垃圾节点。 */
    const TOPBAR_DOCK_ID = 'dsh-topbar-dock';

    function acquireTopbarDock() {
      if (typeof document === 'undefined' || !document.body) return null;
      let el = document.getElementById(TOPBAR_DOCK_ID);
      if (!el) {
        el = document.createElement('div');
        el.id = TOPBAR_DOCK_ID;
        el.setAttribute('data-dsh-topbar-dock', '');
        document.body.appendChild(el);
      }
      el.__dshTopbarCount = (el.__dshTopbarCount || 0) + 1;
      return el;
    }

    function releaseTopbarDock(el) {
      if (!el) return;
      el.__dshTopbarCount = Math.max(0, (el.__dshTopbarCount || 1) - 1);
      if (el.__dshTopbarCount === 0 && el.parentNode) el.parentNode.removeChild(el);
    }

    /* 把子节点 portal 进停靠栈；容器不存在 / 无 createPortal 时原地渲染 */
    function TopbarSlot(props) {
      const [host, setHost] = useState(null);
      useEffect(() => {
        const el = acquireTopbarDock();
        if (el) setHost(el);
        return () => releaseTopbarDock(el);
      }, []);
      if (!host || !createPortal) return props.children;
      return createPortal(props.children, host);
    }

    /* 弹窗外壳：把内容 portal 到 document.body。
       侧栏容器只要带 transform / filter / contain，它就是 position:fixed 的包含块，
       弹窗会退化成「贴着侧栏、上下都被裁掉」（2026-12-11 用户「显示不全」）。
       挂到 body 之后 inset:0 才是真正整窗口，既不会被裁也不会盖不住。
       v1.16.3（2026-12-14 用户「点弹窗的时候还是会闪一下」）：host 在 render 里就建好
       （useMemo），layout effect 里同步 append 到 body —— 第一帧就是 body 下的整窗口 portal。
       以前用 useState(null) 先原地渲染一帧：那时还挂在 .dst-panel（带 transform）里，
       position:fixed 相对面板、被 overflow 裁剪，下一帧才挪到窗口中央，看起来就是闪一下。
       注意：无 createPortal（离线测试替身 / SSR）仍退回原地渲染 children。 */
    function Modal(props) {
      const host = useMemo(() => {
        if (!createPortal || typeof document === 'undefined' || !document.body) return null;
        const el = document.createElement('div');
        el.className = 'dst-modal-host dst-theme';
        return el;
      }, []);
      useLayoutEffect(() => {
        if (!host) return undefined;
        document.body.appendChild(host);
        return () => { if (host.parentNode) host.parentNode.removeChild(host); };
      }, [host]);
      if (!host) return props.children;
      return createPortal(props.children, host);
    }

    /* ============================================================ *
     * 常量与工具
     * ============================================================ */

    const API = '/api/stock-bar';
    const PERIODS = [
      ['1m', '1分'], ['5m', '5分'], ['15m', '15分'], ['30m', '30分'],
      ['60m', '60分'], ['day', '日K'], ['week', '周K'], ['month', '月K'],
    ];
    const ADJUSTS = [['pre', '前复权'], ['none', '不复权'], ['post', '后复权']];

