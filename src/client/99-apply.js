/* ==== src/client/99-apply.js —— 由 scripts/build-client.mjs 拼接，改这里而不是 lib/client.js ==== */
    const SIDEBAR_TAB_ID = 'dsh-stock-bar:portfolio';

    /** 侧边栏 tab 图标：一根折线，和行情条功能对得上 */
    function sidebarTabIcon(size) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: size || 14,
        height: size || 14,
        'aria-hidden': 'true',
        fill: 'currentColor',
      },
        h('path', { d: 'M1.4 12.2 5.1 8.1l2.7 2.3 4.6-5.6 1.2 1-5.7 6.9-2.8-2.4-3.1 3.5z' }),
        h('path', { d: 'M1 14.2h14v1.2H1z', opacity: '.45' }),
      );
    }

    /**
     * 侧边栏页：复用顶栏那套组件，只把布局换成整页。
     * better-sidebar（第三方）和内置右侧栏（sidebar-right）都用这一个组件。
     */
    function StockSidebarPage(props) {
      const visible = !(props && props.visible === false);
      return h(StockTicker, { variant: 'sidebar', visible });
    }

    /** 内置右侧栏 tab 的 id（注册表主键）与 kind（存进会话布局的那个短名） */
    const NATIVE_TAB_ID = 'dsh-stock-bar:sidebar';
    const NATIVE_TAB_KIND = 'dsh-stock-bar:portfolio';

    /**
     * 内置右侧栏「开始」页入口用的图标。
     * 注意宿主调图标组件时传的是 ({size, className})，跟 better-sidebar 的 icon(size) 不是一套签名。
     */
    function nativeSidebarIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 16;
      return h('svg', {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        className: props && props.className,
        'aria-hidden': 'true',
        fill: 'currentColor',
      },
        h('path', { d: 'M1.4 12.2 5.1 8.1l2.7 2.3 4.6-5.6 1.2 1-5.7 6.9-2.8-2.4-3.1 3.5z' }),
        h('path', { d: 'M1 14.2h14v1.2H1z', opacity: '.45' }),
      );
    }

    /**
     * 内置右侧栏的页内容。
     * 宿主把 useTabInfo 这个 hook 通过 slot 的 hookContext 绑到 props 上，
     * 用它拿 tab.visible 才能做到「切走就停轮询」。老宿主没这个 hook 就按常驻处理。
     */
    function NativeStockPaneBody(props) {
      if (!props || typeof props.useTabInfo !== 'function') {
        return h(StockSidebarPage, { visible: true });
      }
      return h(NativeStockPaneVisible, props);
    }

    function NativeStockPaneVisible(props) {
      const info = props.useTabInfo();
      const visible = !!(info && info.tab && info.tab.visible);
      return h(StockSidebarPage, { visible });
    }

    /**
     * 把股票页注册成 DSH 内置右侧栏的一个 tab。
     * 两件事缺一不可：
     *   1) tabs.register —— 声明这个 tab 类型（kind 决定会话布局里怎么存）；
     *   2) slots.register('sidebar.right.pane.tab') —— 真正的页内容座位。
     * guide 是空侧栏「开始」页里的入口按钮，没有它用户找不到入口。
     */
    function mountNativeSidebarTab(ctx, tabs) {
      const disposeType = tabs.register({
        id: NATIVE_TAB_ID,
        kind: NATIVE_TAB_KIND,
        keepMounted: true,
        title: () => '股票',
        guide: [{
          id: 'dsh-stock-bar:stock',
          order: 60,
          title: () => '股票',
          description: () => '自选与持仓行情、分时 / K 线、五档盘口、交易流水与 AI 复盘',
          icon: nativeSidebarIcon,
        }],
      });
      let disposeBody = () => {};
      if (ctx.slots && typeof ctx.slots.register === 'function') {
        disposeBody = ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: NATIVE_TAB_ID },
          NativeStockPaneBody,
        );
      }
      return () => {
        try { disposeBody(); } catch { /* 座位已随插件卸载 */ }
        try { disposeType(); } catch { /* 类型已注销 */ }
      };
    }

    const inject = ['slots'];

    function apply(ctx) {
      // 样式只在 apply 内注入，并用 data-plugin-css 去重（HMR 重复执行也不会叠加）
      const tagId = 'dsh-stock-bar/ticker.css';
      if (
        typeof document !== 'undefined' &&
        document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) === null
      ) {
        const tag = document.createElement('style');
        tag.dataset.plugin = 'dsh-stock-bar';
        tag.dataset.pluginCss = tagId;
        tag.textContent = CSS;
        document.head.appendChild(tag);
      }

      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          { name: 'shell.overlay', id: 'stock-bar', order: 40 },
          StockTicker,
        ),
      );

      // 可选接入 dsh-better-sidebar：装了它就把股票页注册成侧边栏 tab。
      // 它是软依赖——用 ctx.inject 等这个服务出现；没装插件的机器上回调永远不会执行，
      // 顶栏行情条照旧工作。不能写进静态 inject，否则没装的机器上整个插件会挂起。
      if (typeof ctx.inject === 'function') {
        ctx.effect(() => {
          const seat = ctx.inject(['betterSidebar'], (owner) => {
            const service = (owner && owner.betterSidebar)
              || (owner && typeof owner.get === 'function' ? owner.get('betterSidebar') : undefined);
            if (!service || typeof service.registerTab !== 'function') return;
            owner.effect(
              () =>
                service.registerTab({
                  id: SIDEBAR_TAB_ID,
                  title: '股票',
                  description: '自选与持仓行情、分时/K 线、五档盘口、交易流水与 AI 复盘',
                  icon: sidebarTabIcon,
                  order: 60,
                  single: true,
                  component: StockSidebarPage,
                }),
              'dsh-stock-bar/sidebar-tab',
            );
          });
          // cordis 的 ctx.inject 返回带 dispose() 的 fiber；也兼容直接返回函数的形式
          if (seat && typeof seat.dispose === 'function') return () => seat.dispose();
          if (typeof seat === 'function') return seat;
          return undefined;
        }, 'dsh-stock-bar/sidebar');
      }

      // 接入 DSH 自带的右侧栏（sidebarRight + sidebarRightTabs）。
      // 这两条是并列的：装了 better-sidebar 就两个入口都在，没装就只出现在自带侧栏里。
      // 同理用 ctx.inject 软依赖——不带这两个服务的宿主上回调不会执行，顶栏照旧。
      if (typeof ctx.inject === 'function') {
        ctx.effect(() => {
          const seat = ctx.inject(['sidebarRight', 'sidebarRightTabs'], (owner) => {
            const tabs = owner && typeof owner.get === 'function'
              ? owner.get('sidebarRightTabs')
              : undefined;
            if (!tabs || typeof tabs.register !== 'function') return;
            return owner.effect(
              () => mountNativeSidebarTab(owner, tabs),
              'dsh-stock-bar/native-sidebar-tab',
            );
          });
          if (seat && typeof seat.dispose === 'function') return () => seat.dispose();
          if (typeof seat === 'function') return seat;
          return undefined;
        }, 'dsh-stock-bar/native-sidebar');
      }
    }

    return { inject, apply };
  },
});
