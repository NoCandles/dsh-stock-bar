/* ==== src/client/20-css.js —— 由 scripts/build-client.mjs 拼接，改这里而不是 lib/client.js ==== */
    const CSS = `
/* 主题变量单独一份：顶栏（.dst-root）和侧边栏页（.dst-side）共用，
   这样在 dsh-better-sidebar 里打开时颜色也跟 DSH 皮肤一致 */
.dst-theme{--dst-up:#e5484d;--dst-down:#0f9d6e;--dst-flat:var(--dsw-alias-label-tertiary,#8b949e);
  /* --dst-bg 跟主题走，但它可能是半透明的图层色；凡是需要「不透明」的地方
     （面板、表格）都用 --dst-base 垫底，再把 --dst-bg 叠上去一层渐变。
     这样皮肤换了照样跟色，但底下的正文永远不会透过来。 */
  --dst-base:#ffffff;
  /* 盖在 K 线上的浮层（均线读数）用的半透明底垫：太实会挡住 K 线，太透会看不清字 */
  --dst-base-a:rgba(255,255,255,.82);
  --dst-bg:var(--dsw-alias-bg-layer-2,#ffffff);--dst-fg:var(--dsw-alias-label-primary,#1f2328);
  --dst-dim:var(--dsw-alias-label-tertiary,#8b949e);
  --dst-border:var(--dsw-alias-border-l3,rgba(0,0,0,.12));
  --dst-hover:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));
  --dst-sel:var(--dsw-alias-interactive-bg-active,rgba(0,0,0,.08));
  /* 成本线用品牌色：红绿已经被涨跌占用了，再借就会看混 */
  --dst-cost:var(--dsw-alias-brand-primary,#6b5ce7);
  --dst-cost-bg:rgba(107,92,231,.12);
  --dst-limit-up-bg:rgba(229,72,77,.13);
  --dst-limit-down-bg:rgba(15,157,110,.13);
  font-family:var(--dsw-font,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif);
  font-variant-numeric:tabular-nums;font-size:12px;line-height:1.35;color:var(--dst-fg);box-sizing:border-box}
.dst-root{position:fixed;left:0;right:0;z-index:1200;pointer-events:none}
body[data-ds-dark-theme] .dst-theme{--dst-up:#ff6b6b;--dst-down:#2fd08a;
  --dst-cost-bg:rgba(107,92,231,.22);
  --dst-limit-up-bg:rgba(255,107,107,.17);
  --dst-limit-down-bg:rgba(47,208,138,.17);
  --dst-base:#1b1d22;
  --dst-base-a:rgba(27,29,34,.84);
  --dst-bg:var(--dsw-alias-bg-layer-2,#1c1f24);--dst-fg:var(--dsw-alias-label-primary,#e6e6e6);
  --dst-border:var(--dsw-alias-border-l3,rgba(255,255,255,.14));
  --dst-hover:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));
  --dst-sel:var(--dsw-alias-interactive-bg-active,rgba(255,255,255,.12))}
.dst-root *{box-sizing:border-box}
/* 顶栏停靠栈容器（与「每日一关」插件的约定，两边样式必须一致；先到者创建，后来者复用） */
#dsh-topbar-dock{position:fixed;z-index:1200;
  display:flex;align-items:center;gap:8px;
  right:150px;   /* 给 Windows 最小化/最大化/关闭按钮让位 */
  top:calc((var(--dsh-windows-titlebar-height, var(--dsh-frame-top-clearance, 40px)) - 28px) / 2);
  pointer-events:none;   /* 容器本身不吃点击，只有里面的胶囊吃 */
  height:28px}
#dsh-topbar-dock > *{pointer-events:auto}
/* 折叠态：注册进共享顶栏停靠栈（见文件顶部 acquireTopbarDock）。
   它现在是容器里的一个 flex 项，位置由 flex 队列 + order 决定，不再自己算 top/right，
   所以别的插件也往顶栏放东西时不会重叠。
   默认半透明，鼠标凑近才变实——不用它的时候几乎看不见，也就不挡任何东西。 */
.dst-dock{position:relative;order:40;display:flex;align-items:center;gap:6px;height:28px;
  padding:0 10px;border-radius:999px;border:1px solid var(--dst-border);background:var(--dst-bg);
  box-shadow:0 1px 6px rgba(0,0,0,.14);cursor:pointer;pointer-events:auto;
  opacity:.55;transition:opacity .16s ease,box-shadow .16s ease;
  -webkit-app-region:no-drag;user-select:none;white-space:nowrap;max-width:40vw;overflow:hidden}
.dst-dock:hover,.dst-dock:focus-visible{opacity:1;box-shadow:0 2px 10px rgba(0,0,0,.22)}
.dst-dock .dst-dock-icon{font-size:13px;line-height:1}
.dst-dock .dst-dock-x{opacity:.5;font-size:11px;padding:0 2px}
.dst-dock:hover .dst-dock-x{opacity:.9}
/* 涨停/跌停：胶囊底色 + 一个小角标 */
.dst-chip-up{background:var(--dst-limit-up-bg)!important;border-color:var(--dst-up)!important}
.dst-chip-down{background:var(--dst-limit-down-bg)!important;border-color:var(--dst-down)!important}
.dst-limit{font-size:10px;line-height:14px;padding:0 4px;border-radius:4px;color:#fff;font-weight:600;letter-spacing:.02em}
.dst-limit-up{background:var(--dst-up)}
.dst-limit-down{background:var(--dst-down)}
.dst-cell-limit{font-weight:700;border-radius:4px;padding:0 4px}
.dst-cell-limit-up{background:var(--dst-limit-up-bg)}
.dst-cell-limit-down{background:var(--dst-limit-down-bg)}
/* 持仓成本摘要：图表上方那一行 */
.dst-cost-line{display:flex;align-items:center;gap:10px;flex-wrap:wrap;
  margin:-2px 0 6px;padding:5px 8px;border-radius:6px;
  background:var(--dst-cost-bg);border-left:3px solid var(--dst-cost);font-size:12px}
.dst-cost-line .dst-cost-k{color:var(--dst-dim)}
.dst-cost-line b{font-weight:600}
.dst-up{color:var(--dst-up)}
.dst-down{color:var(--dst-down)}
.dst-flat{color:var(--dst-flat)}

/* ---------- 顶部条 ---------- */
/* 关键改动：不再拉满整行铺成一条压住应用内容的横带。
   现在是左上角一张圆角浮卡，宽度跟着内容走（fit-content），只盖住它真正显示的那一块；
   卡片本身 pointer-events:none，只有里面的胶囊/按钮吃鼠标，空白处直接穿透到底下的界面。
   沉浸式：空闲时不要边框和底色（「周围的眩晕」），行情数据直接裸在标题栏上；
   拖动把手/品牌块/时段时钟/操作按钮一起退场，只留标的和价格；鼠标进来、
   面板展开或拖动中才把面板底、边框和可以操作的东西亮出来。 */
.dst-bar{pointer-events:none;position:relative;z-index:1200;display:flex;align-items:center;gap:6px;height:32px;
  padding:0 6px 0 4px;margin:6px 10px 0;width:fit-content;max-width:calc(100vw - 20px);
  background-color:transparent;background-image:none;
  border:1px solid transparent;border-radius:10px;overflow:hidden;
  box-shadow:none;
  /* 别让 Electron 把行情条当成窗口拖窗区，否则拖它会变成拖整个窗口 */
  -webkit-app-region:no-drag;
  transition:background-color .16s ease,box-shadow .16s ease}
.dst-bar:hover,.dst-bar:focus-within,.dst-bar.dst-open,.dst-bar.dst-dragging{
  background-color:var(--dst-base);background-image:linear-gradient(var(--dst-bg),var(--dst-bg));
  border-color:var(--dst-border);box-shadow:0 8px 26px rgba(0,0,0,.20)}
/* 空闲透明开关（设置里的「空闲透明」）：关掉时空闲也保留面板底和边框——
   标的很多、底下透出宿主标题栏文字看着乱的时候用 */
.dst-bar.dst-solid{background-color:var(--dst-base);background-image:linear-gradient(var(--dst-bg),var(--dst-bg));
  border-color:var(--dst-border);box-shadow:0 4px 16px rgba(0,0,0,.12)}
.dst-bar > *{pointer-events:auto}
/* 稳定命中区：条内部有空隙、空闲时左端还有折掉宽度的元素，鼠标扫过去
   :hover 会一闪一闪（悬停→元素尺寸变化→指针落在空隙→失去悬停→…循环）。
   铺一层看不见的 ::before 盖住整个条（含 4px 外沿），悬停状态就不会抖。 */
.dst-bar::before{content:'';position:absolute;left:-4px;top:-4px;right:-4px;bottom:-4px;
  pointer-events:auto;z-index:-1}
.dst-bar.dst-dragging{opacity:1;box-shadow:0 10px 30px rgba(0,0,0,.28);cursor:grabbing;
  transition:none;user-select:none}
.dst-bar.dst-dragging *{pointer-events:none}
/* 拖动把手：⋮⋮，按住它整条跟着走（做小但别小到点不着，18px 见方）。
   沉浸态：把手整个收起（宽度也折掉，空闲的条左缘干干净净），悬停/拖动中再滑出来。 */
.dst-drag{flex:none;display:flex;align-items:center;justify-content:center;cursor:grab;user-select:none;
  color:var(--dst-dim);font-size:12px;letter-spacing:0;line-height:1;
  height:22px;border-radius:5px;text-align:center;
  -webkit-app-region:no-drag;touch-action:none;
  min-width:0;max-width:0;padding:0;opacity:0;overflow:hidden;
  transition:opacity .15s ease,max-width .18s ease,padding .18s ease}
.dst-bar:hover .dst-drag,.dst-bar:focus-within .dst-drag,
.dst-bar.dst-open .dst-drag,.dst-bar.dst-dragging .dst-drag{
  opacity:1;min-width:18px;max-width:24px;padding:0 3px}
.dst-drag:hover{color:var(--dst-fg);background:var(--dst-hover)}
.dst-bar.dst-dragging .dst-drag{cursor:grabbing;color:var(--dst-fg)}
.dst-brand{display:flex;align-items:center;gap:5px;flex:none;font-weight:600;
  padding-right:8px;border-right:1px solid var(--dst-border);cursor:pointer;user-select:none}
.dst-brand:hover{color:var(--dsw-alias-brand-primary,#3b82f6)}
.dst-dot{width:6px;height:6px;border-radius:50%;background:var(--dst-flat);flex:none}
.dst-dot.dst-live{background:var(--dst-down);box-shadow:0 0 0 3px rgba(47,208,138,.18)}
.dst-session{color:var(--dst-dim);font-size:11px;flex:none}
/* 沉浸态：时段时钟、品牌块（📈 行情）连宽度一起折掉（只在 .dst-bar 里生效，
   侧边栏头不受影响）——空闲时行情数据贴在条的最左端，拖到哪里都一样 */
.dst-bar .dst-session{opacity:0;max-width:0;overflow:hidden;transition:opacity .15s ease,max-width .18s ease}
.dst-bar .dst-brand{opacity:0;max-width:0;overflow:hidden;padding-right:0;border-right-color:transparent;
  transition:opacity .15s ease,max-width .18s ease,padding .18s ease}
.dst-bar:hover .dst-session,.dst-bar:focus-within .dst-session,
.dst-bar.dst-open .dst-session,.dst-bar.dst-dragging .dst-session{opacity:1;max-width:140px}
.dst-bar:hover .dst-brand,.dst-bar:focus-within .dst-brand,
.dst-bar.dst-open .dst-brand,.dst-bar.dst-dragging .dst-brand{opacity:1;max-width:140px;padding-right:8px;border-right-color:var(--dst-border)}
.dst-track{flex:1;min-width:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;
  display:flex;align-items:center;gap:2px;white-space:nowrap;cursor:grab}
.dst-track:active{cursor:grabbing}
.dst-track::-webkit-scrollbar{display:none}
.dst-chip{display:inline-flex;align-items:center;gap:5px;flex:none;cursor:pointer;
  padding:1px 7px;border-radius:5px;border:1px solid transparent;transition:background .12s}
.dst-chip:hover{background:var(--dst-hover)}
.dst-chip.dst-active{background:var(--dst-sel);border-color:var(--dst-border)}
.dst-chip[draggable="true"]{cursor:grab}
.dst-chip[draggable="true"]:active{cursor:grabbing}
.dst-chip.dst-dragging{opacity:.4;outline:1px dashed var(--dst-dim)}
.dst-chip.dst-drop-before{box-shadow:-3px 0 0 0 var(--dst-up);filter:brightness(1.18)}
.dst-chip.dst-drop-after{box-shadow:3px 0 0 0 var(--dst-up);filter:brightness(1.18)}
.dst-chip-name{font-weight:500;max-width:7.5em;overflow:hidden;text-overflow:ellipsis}
.dst-chip-code{color:var(--dst-dim);font-size:11px}
.dst-chip-price{font-weight:600;transition:background .5s}
.dst-flash-up{background:rgba(229,72,77,.22);border-radius:3px}
.dst-flash-down{background:rgba(15,157,110,.22);border-radius:3px}
.dst-actions{display:flex;align-items:center;gap:2px;flex:none;
  padding-left:8px;border-left:1px solid var(--dst-border)}
/* 沉浸态：右侧操作按钮（刷新/展开/折叠）也折掉宽度，悬停才亮出「可以操作」 */
.dst-bar .dst-actions{opacity:0;max-width:0;padding-left:0;border-left-color:transparent;overflow:hidden;
  transition:opacity .15s ease,max-width .18s ease,padding .18s ease}
.dst-bar:hover .dst-actions,.dst-bar:focus-within .dst-actions,
.dst-bar.dst-open .dst-actions,.dst-bar.dst-dragging .dst-actions{opacity:1;max-width:200px;padding-left:8px;border-left-color:var(--dst-border)}
.dst-btn{pointer-events:auto;cursor:pointer;border:1px solid transparent;background:none;
  color:var(--dst-fg);font:inherit;font-size:12px;border-radius:5px;padding:2px 6px;line-height:1.4}
.dst-btn:hover{background:var(--dst-hover)}
.dst-btn.dst-on{background:var(--dst-sel);border-color:var(--dst-border)}
.dst-total{display:flex;align-items:center;gap:6px;flex:none;padding:0 8px;
  border-left:1px solid var(--dst-border);cursor:pointer}
.dst-total-label{color:var(--dst-dim);font-size:11px}

/* ---------- 面板 ---------- */
/* 面板是「浮窗」不是「横带」：居中、限宽、圆角、独立不透明底，
   绝不受顶栏那条的 opacity 影响（之前整棵 .dst-root 带 opacity，
   一调透明度就连面板里的表格一起变透，正文从底下透上来）。 */
.dst-panel{pointer-events:auto;position:fixed;left:50%;transform:translateX(-50%);z-index:1201;
  width:min(1180px,calc(100vw - 20px));
  max-height:min(74vh,760px);display:flex;flex-direction:column;
  background-color:var(--dst-base);
  background-image:linear-gradient(var(--dst-bg),var(--dst-bg));
  border:1px solid var(--dst-border);border-radius:12px;
  box-shadow:0 18px 60px rgba(0,0,0,.34);overflow:hidden;
  opacity:1;animation:dst-popin .14s ease-out}
@keyframes dst-popin{
  from{opacity:0;transform:translateX(-50%) translateY(-8px)}
  to{opacity:1;transform:translateX(-50%) translateY(0)}}

/* 模拟盘里的三个弹窗（引擎设置 / 持仓明细 / K线）共用这层：居中卡片 + 整窗口的点击层。
   **不压暗背景**（2026-12-14 用户「不要这个遮罩层」）——行情条、持仓表都还看得见，
   点卡片外面依然是关闭，只是不再盖一层黑。 */
.dst-peek-scrim{position:fixed;inset:0;z-index:1300;background:none;
  display:flex;align-items:flex-start;justify-content:center;overflow:auto;pointer-events:auto}
.dst-peek{width:min(860px,calc(100vw - 32px));max-height:min(76vh,680px);overflow:auto;
  background-color:var(--dst-base);background-image:linear-gradient(var(--dst-bg),var(--dst-bg));
  border:1px solid var(--dst-border);border-radius:12px;margin:auto;
  box-shadow:0 18px 60px rgba(0,0,0,.4);padding:12px}
/* 弹出层不做入场动画（v1.16.3，2026-12-14）：用户要的是「点了就出现」，
   opacity 0→1 的淡入 + 上移同样会被看成「闪一下」，所以整段 keyframes 删掉，别再加回来。 */
.dst-link{color:var(--dst-accent,#4c8dff);text-decoration:none;border-bottom:1px dashed currentColor}
.dst-link:hover{filter:brightness(1.2)}
.dst-panel-head{display:flex;align-items:center;gap:8px;padding:7px 10px;flex:none;
  border-bottom:1px solid var(--dst-border);
  background-color:var(--dst-base);
  background-image:linear-gradient(var(--dst-bg),var(--dst-bg))}
.dst-panel-title{display:flex;align-items:center;gap:6px;font-weight:600;font-size:12.5px}
.dst-panel-close{margin-left:auto;flex:none}
.dst-tabs{display:flex;align-items:center;gap:4px;padding:6px 8px;
  border-bottom:1px solid var(--dst-border);flex:none;overflow-x:auto;scrollbar-width:none;
  background-color:var(--dst-base);
  background-image:linear-gradient(var(--dst-bg),var(--dst-bg))}
.dst-tabs::-webkit-scrollbar{display:none}
.dst-tab{cursor:pointer;border:none;background:none;color:var(--dst-dim);font:inherit;
  font-size:12px;padding:4px 10px;border-radius:6px}
.dst-tab:hover{background:var(--dst-hover)}
.dst-tab.dst-on{color:var(--dst-fg);background:var(--dst-sel);font-weight:600}
.dst-spacer{flex:1}
.dst-body{overflow:auto;padding:8px;display:flex;flex-direction:column;gap:8px}

/* ---------- 表格 ---------- */
/* 表格外面套一层圆角容器：表头粘顶、条纹隔行、选中行左侧一道品牌色竖条，
   数字列统一等宽数字对齐，长列表更容易扫读。 */
.dst-tablewrap{border:1px solid var(--dst-border);border-bottom:none;
  border-radius:10px 10px 0 0;overflow:auto;
  background-color:var(--dst-base);
  background-image:linear-gradient(var(--dst-bg),var(--dst-bg))}
.dst-table{width:100%;border-collapse:separate;border-spacing:0;font-size:12px}
/* 表头不做 sticky：侧边栏/面板的滚动容器带 padding，sticky 会钉在 padding
   内缘，滚过的行从「钉位与裁剪边之间的缝」里露出来，看着像表头上面重复了一行。
   页面级滚动里钉表头本来也没意义（多张表叠着，钉谁都不对）。 */
.dst-table th{text-align:right;color:var(--dst-dim);font-weight:500;font-size:11px;
  padding:6px 8px;border-bottom:1px solid var(--dst-border);
  background-color:var(--dst-base);
  background-image:linear-gradient(var(--dst-bg),var(--dst-bg));
  white-space:nowrap;user-select:none}
.dst-table th.dst-th-sort{cursor:pointer}
.dst-table th.dst-th-sort:hover{color:var(--dst-fg)}
.dst-th-arrow{margin-left:3px;font-size:9px;opacity:.75}
.dst-table th:first-child,.dst-table td:first-child{text-align:left}
.dst-table td{padding:6px 8px;border-bottom:1px solid var(--dst-border);text-align:right;
  white-space:nowrap;font-variant-numeric:tabular-nums}
.dst-table tbody tr:last-child td{border-bottom:none}
.dst-table tbody tr{cursor:pointer}
.dst-table tbody tr:nth-child(even){background:rgba(127,127,127,.06)}
.dst-table tbody tr:hover{background:var(--dst-hover)}
.dst-why{max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
text-align:left!important;color:var(--dst-dim)}
/* 通道标签：量化 / AI / 规则 / 手工 ---------------------------------------------------
   四个引擎共用一本账，光看「理由」文字分不清是谁下的单，所以每行钉一个小标签。
   颜色只用来区分通道，不表达涨跌，所以刻意避开红绿（红绿在这个面板里是涨跌语义）。 */
.dst-ch{display:inline-block;font-size:10px;line-height:1.5;padding:0 4px;border-radius:4px;
  white-space:nowrap;border:1px solid currentColor;opacity:.9}
.dst-ch-quant{color:#3b82f6}
.dst-ch-ai{color:#a855f7}
.dst-ch-rule{color:#f59e0b}
.dst-ch-manual{color:var(--dst-dim)}
.dst-ch-unknown{color:var(--dst-dim);opacity:.6}
/* 通道列：只放一个两字标签，宽度收到最窄，别抢名字和理由的空间 */
.dst-table th.dst-ch-cell,.dst-table td.dst-ch-cell{text-align:left!important;width:1%;white-space:nowrap}
.dst-table tbody tr.dst-rowsel{background:var(--dst-sel);box-shadow:inset 2px 0 0 var(--dst-cost)}
/* 合计行 / 等式行：不压暗、不参与 tbody 的 hover，用一条上边线跟数据行分开 */
.dst-table tfoot td{padding:6px 8px;text-align:right;white-space:nowrap;
  font-variant-numeric:tabular-nums;border-top:1px solid var(--dst-border);font-weight:600}
.dst-table tfoot td:first-child{text-align:left;font-weight:500}
.dst-table tfoot tr:first-child td{padding-bottom:3px}
.dst-table tfoot tr+tr td{border-top:none;padding-top:0;font-weight:400;font-size:11px}
.dst-name{font-weight:500}
/* 行情条钉子：灰掉 = 不上条，只留在列表里 */
.dst-pin-off{opacity:.35;filter:grayscale(1)}
/* 标的筛选行：预警 / 流水这类跨标的的列表按股票分类看 */
.dst-symfilter{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
.dst-symfilter .dst-sf{cursor:pointer;border:1px solid transparent;background:none;
  color:var(--dst-dim);font:inherit;font-size:11px;border-radius:999px;padding:2px 8px;line-height:1.4}
.dst-symfilter .dst-sf:hover{background:var(--dst-hover);color:var(--dst-fg)}
.dst-symfilter .dst-sf.dst-on{background:var(--dst-sel);border-color:var(--dst-border);color:var(--dst-fg)}
.dst-tag{color:var(--dst-dim);font-size:10px;margin-left:5px;padding:3px 6px;
  border:1px solid var(--dst-border);border-radius:4px;line-height:1;display:inline-block;
  white-space:nowrap;flex:none;vertical-align:middle}
/* 涨跌幅底下的量级条：细 3px 走右侧增长，颜色继承单元格的涨跌色，
   比在数字底下铺色块更清楚——数字不会被染色糊住，强弱量级照样一眼可比。 */
.dst-pctbar{position:relative;display:inline-block;min-width:58px;padding-bottom:4px;
  text-align:right}
.dst-pctbar::before{content:'';position:absolute;left:0;right:0;bottom:0;height:3px;
  border-radius:2px;background:currentColor;opacity:.12}
.dst-pctbar i{position:absolute;right:0;bottom:0;height:3px;border-radius:2px;
  background:currentColor;opacity:.6;pointer-events:none}
.dst-pctbar > span{position:relative}
/* 表格工具条：搜索 + 计数 */
.dst-tablebar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:0 2px 6px}
.dst-search{display:flex;align-items:center;gap:5px;flex:0 1 220px;min-width:120px;
  padding:3px 8px;border:1px solid var(--dst-border);border-radius:8px}
.dst-search input{border:none;background:transparent;color:inherit;font:inherit;
  outline:none;padding:1px 0;width:100%;min-width:0}
.dst-search-x{cursor:pointer;color:var(--dst-dim);font-size:11px;padding:0 2px}
.dst-search-x:hover{color:var(--dst-fg)}
.dst-count{color:var(--dst-dim);font-size:11px;white-space:nowrap}
/* 表格底部汇总行 */
.dst-quote{display:flex;flex-direction:column;min-width:0}
.dst-tablefoot{display:flex;gap:16px;flex-wrap:wrap;padding:7px 10px;
  border:1px solid var(--dst-border);border-top:none;border-radius:0 0 10px 10px;
  font-size:11px;color:var(--dst-dim);
  background-color:var(--dst-base);
  background-image:linear-gradient(var(--dst-bg),var(--dst-bg))}
.dst-tablefoot b{font-weight:600;color:var(--dst-fg)}
.dst-empty{color:var(--dst-dim);text-align:center;padding:28px 12px;font-size:12px;line-height:1.9}
.dst-empty-ico{font-size:22px;display:block;margin-bottom:6px;opacity:.65}

/* ---------- K线 ---------- */
.dst-kline{position:relative;border:1px solid var(--dst-border);border-radius:8px;
  overflow:hidden;flex:none;
  background-color:var(--dst-base);
  background-image:linear-gradient(var(--dst-bg),var(--dst-bg))}
.dst-kline canvas{display:block;width:100%;cursor:crosshair}
.dst-kline-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;
  padding:6px 8px;border-bottom:1px solid var(--dst-border)}
.dst-kline-title{font-weight:600}
.dst-zoom-hint{font-size:11px;white-space:nowrap;cursor:help}
.dst-kline-sel{position:absolute;top:0;bottom:0;z-index:3;pointer-events:none;
  background:rgba(59,157,255,.16);border-left:1px solid rgba(59,157,255,.75);
  border-right:1px solid rgba(59,157,255,.75)}
/* 时间轴总览条：整条 = 已加载的全部K线，蓝色窗口 = 当前放大到的区间。
   不放大时窗口铺满整条（等于「全部」）；窗口两端的手柄可以直接拖，改颗粒度。
   点窗口外面、按「全部」、或双击图表都回到全部。
   排两行：第一行只有「日期 — 轨道 — 日期」，第二行放当前区间和「全部」按钮，
   这样窄面板里日期变长（带年份）也不会把右边那截挤出去。
   轨道做高一点（20px）、手柄加宽到 12px 并上下探出轨道 —— 12px 高的轨道配 8px 手柄
   太细，手指/鼠标容易点偏，一点偏就变成「点空白回到全部」，把刚框好的区间弄丢。 */
.dst-timeline{display:flex;flex-direction:column;gap:4px;padding:7px 8px 3px;font-size:11px}
.dst-timeline-row{display:flex;align-items:center;gap:8px;min-width:0}
.dst-timeline-cap{color:var(--dst-dim);font-variant-numeric:tabular-nums;white-space:nowrap;flex:none}
.dst-timeline-track{position:relative;flex:1 1 120px;min-width:60px;height:20px;border-radius:10px;
  background:var(--dst-hover);cursor:pointer}
.dst-timeline-win{position:absolute;top:0;bottom:0;border-radius:10px;box-sizing:border-box;
  background:rgba(59,157,255,.34);border:1px solid rgba(59,157,255,.8);cursor:grab}
.dst-timeline-win:active{cursor:grabbing}
.dst-timeline-win.dst-full{background:rgba(59,157,255,.16);border-color:rgba(59,157,255,.42)}
/* 窗口两端的手柄：拖它们改范围（颗粒度），中间是平移。
   12px 宽、上下各探出 5px（整体 30px 高），比窗边那 1px 的边框好抓得多 */
.dst-timeline-grip{position:absolute;top:-5px;bottom:-5px;width:12px;border-radius:4px;
  background:rgba(59,157,255,.55);cursor:ew-resize}
.dst-timeline-grip:hover{background:rgba(59,157,255,.95)}
.dst-timeline-grip.dst-l{left:-6px}
.dst-timeline-grip.dst-r{right:-6px}
/* 当前区间那行：文字太长就省略，别把「全部」按钮挤出去 */
.dst-timeline-now{color:var(--dst-fg);flex:1 1 auto;min-width:0;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}
.dst-timeline-all{flex:none;cursor:pointer;border:1px solid var(--dst-border);background:none;
  color:var(--dst-dim);font:inherit;font-size:11px;padding:1px 7px;border-radius:5px}
.dst-timeline-all:hover{background:var(--dst-hover);color:var(--dst-fg)}
.dst-timeline-all[disabled]{cursor:default;opacity:.45}
.dst-seg{display:flex;gap:2px;flex-wrap:wrap}
.dst-seg button{cursor:pointer;border:1px solid transparent;background:none;color:var(--dst-dim);
  font:inherit;font-size:11px;padding:2px 7px;border-radius:5px}
.dst-seg button:hover{background:var(--dst-hover)}
.dst-seg button.dst-on{color:var(--dst-fg);background:var(--dst-sel);border-color:var(--dst-border);font-weight:600}
.dst-tip{position:absolute;pointer-events:none;background:var(--dsw-alias-tooltip-bg,rgba(20,22,26,.92));
  color:var(--dsw-alias-toast-label,#f5f5f5);border-radius:6px;padding:5px 8px;font-size:11px;
  line-height:1.5;white-space:nowrap;z-index:5;box-shadow:0 4px 14px rgba(0,0,0,.3)}
/* 图例：默认是画布下面那行（分时图用）；
   .dst-legend-float 是浮在画布左上角的版本（K 线均线读数用），
   半透明底垫保证线从底下过也读得清。 */
.dst-legend{display:flex;gap:10px;font-size:11px;color:var(--dst-dim);flex-wrap:wrap;
  padding:4px 8px;align-items:center}
.dst-legend-float{position:absolute;left:7px;top:5px;z-index:2;gap:9px;
  padding:2px 6px;border-radius:6px;pointer-events:none;
  background:var(--dst-base-a);box-shadow:0 1px 3px rgba(0,0,0,.06);
  max-width:calc(100% - 62px)}
.dst-kline-plot{position:relative}
.dst-legend i{display:inline-block;width:8px;height:2px;vertical-align:middle;margin-right:3px}
.dst-legend-item{white-space:nowrap}
.dst-legend-val{font-weight:600;font-variant-numeric:tabular-nums;margin-left:3px}
.dst-legend-when{opacity:.8}

/* ---------- 表单 ---------- */
.dst-form{display:flex;gap:6px;align-items:center;flex-wrap:wrap;
  padding:8px;border:1px solid var(--dst-border);border-radius:8px;background:var(--dsw-alias-bg-layer-1,transparent)}
.dst-input{color:var(--dst-fg);background:var(--dsw-alias-bg-base,transparent);
  border:1px solid var(--dst-border);border-radius:6px;padding:4px 8px;font:inherit;font-size:12px;min-width:0}
.dst-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#3b82f6)}
.dst-input.dst-num{width:88px;text-align:right}
/* 副图指标选择器：带一个小标签，否则只显示 MACD 没人知道这是什么 */
.dst-sub-pick{display:inline-flex;align-items:center;gap:6px}
.dst-sub-pick>span{font-size:11px;color:var(--dst-dim)}
.dst-input.dst-search{width:210px}
.dst-btn-primary{cursor:pointer;border:1px solid transparent;font:inherit;font-size:12px;
  border-radius:6px;padding:4px 12px;background:var(--dsw-alias-button-primary-fill,#2563eb);
  color:var(--dsw-alias-label-primary-foreground,#fff)}
.dst-btn-primary:hover{background:var(--dsw-alias-button-primary-hover,#1d4ed8)}
.dst-btn-ghost{cursor:pointer;border:1px solid var(--dst-border);background:none;color:var(--dst-fg);
  font:inherit;font-size:12px;border-radius:6px;padding:4px 10px}
.dst-btn-ghost:hover{background:var(--dst-hover)}
.dst-hits{position:absolute;z-index:6;margin-top:2px;background:var(--dst-bg);
  border:1px solid var(--dst-border);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.22);
  max-height:250px;overflow:auto;min-width:260px}
.dst-hit{display:flex;gap:8px;align-items:center;padding:6px 10px;cursor:pointer}
.dst-hit:hover{background:var(--dst-hover)}
.dst-hit-code{color:var(--dst-dim);font-size:11px;min-width:56px}
.dst-err{color:var(--dsw-alias-state-error-primary,#e5484d);font-size:11px}
.dst-err-badge{
  flex:none;cursor:pointer;font-size:11px;line-height:16px;padding:0 6px;border-radius:8px;
  color:var(--dsw-alias-state-error-primary,#e5484d);
  border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 45%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 12%,transparent);
}
.dst-err-badge:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 22%,transparent)}
.dst-warn{color:var(--dsw-alias-state-warn-label,#b45309);font-size:11px}
.dst-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dst-field{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--dst-dim)}
.dst-note{color:var(--dst-dim);font-size:11px;line-height:1.6}
/* 设置页最底部的 Star 入口：一句话，点它用系统浏览器打开 GitHub 仓库 */
.dst-star{display:flex;align-items:center;justify-content:center;gap:3px;flex-wrap:wrap;
  margin-top:2px;padding-top:12px;border-top:1px solid var(--dst-border)}
.dst-star-link{cursor:pointer;border:none;border-bottom:1px dashed currentColor;background:none;padding:0;
  font:inherit;font-size:11.5px;line-height:1.6;color:var(--dst-accent,#4c8dff)}
.dst-star-link:hover{filter:brightness(1.2)}
.dst-muted{color:var(--dst-dim)}
.dst-table tbody tr.dst-hit-row{background:color-mix(in srgb,var(--dst-up) 12%,transparent)}
/* 取不到实时行情、按成本暂估的行：整行压暗，避免被误读成真实盈亏 */
.dst-table tbody tr.dst-stale td{opacity:.62}

/* ---------- 五档盘口 ---------- */
.dst-book{border:1px solid var(--dst-border);border-radius:8px;background:var(--dsw-alias-bg-layer-1,transparent);
  padding:8px;font-size:11px;font-variant-numeric:tabular-nums}
.dst-book-head,.dst-book-foot{display:flex;align-items:center;gap:8px;color:var(--dst-dim);
  padding:2px 4px;font-size:11px}
.dst-book-head{font-weight:600;color:var(--dst-fg);margin-bottom:4px}
.dst-book-foot{margin-top:4px;border-top:1px solid var(--dst-border);padding-top:5px}
.dst-book-sides{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.dst-book-col{display:flex;flex-direction:column;gap:1px}
.dst-book-row{position:relative;display:grid;grid-template-columns:34px 1fr auto;gap:6px;
  align-items:center;padding:2px 4px;border-radius:4px;overflow:hidden}
.dst-book-lv{color:var(--dst-dim)}
.dst-book-bar{position:absolute;right:0;top:0;bottom:0;z-index:0;border-radius:4px;opacity:.16}
.dst-book-ask .dst-book-bar{background:var(--dst-up)}
.dst-book-bid .dst-book-bar{background:var(--dst-down)}
.dst-book-ask .dst-book-px{color:var(--dst-up)}
.dst-book-bid .dst-book-px{color:var(--dst-down)}
.dst-book-px,.dst-book-vol{position:relative;z-index:1}
.dst-book-vol{color:var(--dst-dim);text-align:right}

/* ---------- 预警提示 ---------- */
.dst-toasts{position:fixed;right:16px;bottom:16px;z-index:1300;display:flex;flex-direction:column;
  gap:8px;max-width:min(340px,calc(100vw - 32px));pointer-events:auto}
.dst-toast{display:flex;gap:8px;align-items:flex-start;padding:9px 10px;border-radius:10px;
  background:var(--dsw-alias-bg-layer-2,#fff);border:1px solid var(--dst-border);
  box-shadow:0 10px 28px rgba(0,0,0,.24);font-size:12px;color:var(--dst-fg)}
.dst-toast-icon{font-size:14px;line-height:1.2}
.dst-toast-body{flex:1;min-width:0;line-height:1.5}
.dst-toast-x{cursor:pointer;border:none;background:none;color:var(--dst-dim);font:inherit;padding:0 2px}
.dst-toast-x:hover{color:var(--dst-fg)}
.dst-toast-advice{margin-top:3px;padding:3px 6px;border-radius:4px;font-size:11px;
  background:rgba(255,196,0,.14);color:var(--dst-warn,#b8860b);line-height:1.45}
.dst-notice{cursor:pointer;border-left:3px solid var(--dst-accent,#4a8cff)}
.dst-notice:hover{border-color:var(--dst-accent,#4a8cff);box-shadow:0 12px 32px rgba(0,0,0,.3)}
.dst-notice .dst-toast-body b{font-size:11px;color:var(--dst-accent,#4a8cff)}
.dst-notice-hint{margin-top:2px;font-size:10px;color:var(--dst-dim)}

/* ---------- 流水 / 预警列表 ---------- */
.dst-sub{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:6px 2px;font-size:11px;color:var(--dst-dim)}
.dst-sub b{color:var(--dst-fg)}
/* 设置页里的分组小标题，用来把「组件开关」和「标签页开关」分开 */
.dst-group-title{font-size:11px;font-weight:600;color:var(--dst-dim);letter-spacing:.4px;
  padding:2px 0 0;border-top:1px solid var(--dst-border);margin-top:2px}
.dst-sum{display:flex;gap:14px;flex-wrap:wrap;padding:6px 8px;border:1px solid var(--dst-border);
  border-radius:8px;font-size:11px;color:var(--dst-dim);background:var(--dsw-alias-bg-layer-1,transparent)}
.dst-sum b{font-variant-numeric:tabular-nums}
.dst-seg{display:inline-flex;border:1px solid var(--dst-border);border-radius:6px;overflow:hidden}
.dst-seg button{cursor:pointer;border:none;background:none;color:var(--dst-dim);font:inherit;
  font-size:11px;padding:3px 9px}
.dst-seg button+button{border-left:1px solid var(--dst-border)}
.dst-seg button.dst-on{background:var(--dst-sel);color:var(--dst-fg)}
.dst-pill{display:inline-block;padding:1px 6px;border-radius:999px;font-size:10px;
  border:1px solid var(--dst-border);color:var(--dst-dim)}
.dst-pill.dst-on{color:var(--dsw-alias-label-primary-foreground,#fff);
  background:var(--dsw-alias-button-primary-fill,#2563eb);border-color:transparent}
.dst-pill.dst-hit{color:var(--dsw-alias-label-primary-foreground,#fff);background:var(--dst-up);border-color:transparent}
.dst-tabs-scroll{overflow-x:auto}

/* ---------- 模拟盘：概览 / 区块 / 折叠区 ---------- */
.dst-sim{display:flex;flex-direction:column;gap:8px}
/* 账户条：三个数排成一行，标签和数字同行；原来竖排两行的大卡片占了半屏，
   一屏里能看见的持仓反而被挤到下面（2026-12-11 用户「不够简洁」） */
.dst-hero{display:flex;gap:18px;flex-wrap:wrap;align-items:baseline;padding:7px 11px;
  border:1px solid var(--dst-border);border-radius:8px;background:var(--dsw-alias-bg-layer-1,transparent)}
.dst-hero-cell{display:flex;flex-direction:row;align-items:baseline;gap:6px;min-width:0}
.dst-hero-k{font-size:11px;color:var(--dst-dim);line-height:1.5;white-space:nowrap}
.dst-hero-v{font-size:15px;font-weight:600;line-height:1.45;font-variant-numeric:tabular-nums;letter-spacing:-.2px}
.dst-hero-v em{font-size:11px;font-weight:500;font-style:normal;margin-left:5px}
.dst-block{display:flex;flex-direction:column;gap:6px}
.dst-block-h{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dst-block-t{font-size:12px;font-weight:600;color:var(--dst-fg)}
.dst-block-n{font-size:11px;color:var(--dst-dim)}
.dst-fold{border:1px solid var(--dst-border);border-radius:8px;
  background:var(--dsw-alias-bg-layer-1,transparent)}
.dst-fold>summary{cursor:pointer;padding:7px 10px;font-size:12px;display:flex;align-items:center;gap:8px;
  list-style:none;user-select:none}
.dst-fold>summary::-webkit-details-marker{display:none}
.dst-fold>summary::before{content:'▸';color:var(--dst-dim);font-size:10px;flex:none}
.dst-fold[open]>summary::before{content:'▾'}
.dst-fold-t{font-weight:600;color:var(--dst-fg)}
.dst-fold-hint{color:var(--dst-dim);font-size:11px;margin-left:auto;white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis;max-width:62%}
.dst-fold-body{display:flex;flex-direction:column;gap:8px;padding:0 10px 10px}
.dst-fold-sub{border:none;background:none}
.dst-fold-sub>summary{padding:2px 0}
.dst-fold-sub>.dst-fold-body{padding:0}
/* 折叠区：四张折叠卡收成一张卡，行间用细分隔线；行高一致、悬停有反馈。
   原来一张卡一个边框，四张叠在一起像四个孤立的按钮，底下一片散。 */
.dst-folds{border:1px solid var(--dst-border);border-radius:8px;overflow:hidden;
  background:var(--dsw-alias-bg-layer-1,transparent)}
.dst-folds>.dst-fold{border:none;border-radius:0}
.dst-folds>.dst-fold+.dst-fold{border-top:1px solid var(--dst-border)}
.dst-folds>.dst-fold>summary:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06))}
.dst-folds>.dst-fold[open]>summary{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.05))}
/* 折叠行右侧的数字/状态做成小胶囊，比一行灰字更容易扫 */
.dst-folds .dst-fold-hint{flex:none;margin-left:auto;font-size:11px;line-height:1.6;padding:0 6px;
  border-radius:999px;color:var(--dst-dim);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.09));
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:60%}
/* 量化运行状态条：一句话回答「它到底有没有在干活」。
   不再自带边框卡片——它跟着账户条走，只当那一行下面的第二行小字，少一个方框 */
.dst-run{display:flex;align-items:center;gap:7px;flex-wrap:wrap;padding:0 2px;
  border:none;border-radius:0;font-size:11px;color:var(--dst-dim);background:none}
.dst-run-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dst-dim)}
.dst-run b{font-size:12px;font-weight:600;color:var(--dst-fg);flex:none}
.dst-run-sep{color:var(--dst-border)}
.dst-run-more{margin-left:auto;white-space:nowrap}
.dst-run-on .dst-run-dot{background:#2ea043;box-shadow:0 0 0 3px rgba(46,160,67,.16)}
.dst-run-wait .dst-run-dot{background:#d29922;box-shadow:0 0 0 3px rgba(210,153,34,.16)}
.dst-run-off .dst-run-dot{background:var(--dst-dim)}
.dst-run-off b{color:var(--dst-dim);font-weight:500}
.dst-sim-foot{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
/* 量化面板：排名行 + 因子条 + 风控体检 + 回测结果。
   颜色只用主题语义色（红涨绿跌），排名行用左侧细条标出「在买入名单里」。 */
.dst-quant{display:flex;flex-direction:column;gap:6px}
.dst-qrank{display:flex;flex-direction:column;gap:2px;margin-top:2px}
.dst-qrow{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:4px 6px;border-radius:6px;
  border:1px solid transparent;cursor:pointer}
.dst-qrow:hover{background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.08))}
.dst-qrow-top{border-left:3px solid var(--dst-up);padding-left:5px}
.dst-qrank-n{font-size:11px;color:var(--dst-dim);min-width:16px;text-align:right;
  font-variant-numeric:tabular-nums}
.dst-qname{font-size:12px;font-weight:600;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dst-qscore{font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;color:var(--dst-up)}
/* 品类小标签：比名字小一号、灰底，一眼能和票名分开；不占位时整行不塌 */
.dst-qtip{font-size:10px;line-height:1.4;padding:0 4px;border-radius:4px;color:var(--dst-dim);
  border:1px solid var(--dst-border);white-space:nowrap;max-width:96px;overflow:hidden;text-overflow:ellipsis}
/* 排名行最右边的现价：靠 margin-left:auto 顶到行尾，和分数分开，不跟名称挤 */
.dst-qclose{margin-left:auto;font-size:11px;color:var(--dst-dim);
  font-variant-numeric:tabular-nums;white-space:nowrap}
.dst-qdetail{flex:1 1 100%;display:flex;flex-direction:column;gap:3px;margin-top:4px;
  padding-top:4px;border-top:1px dashed var(--dst-border)}
.dst-qbar{display:flex;align-items:center;gap:6px;font-size:11px}
/* 标签要放得下「20日涨幅 / 距20日高 / RSI 适配」这种 5~6 个字，44px 会把字吃掉 */
.dst-qbar-l{width:58px;color:var(--dst-dim);flex:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dst-qbar-t{flex:1 1 auto;height:4px;border-radius:2px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.14));
  overflow:hidden;min-width:40px}
.dst-qbar-f{display:block;height:100%;background:var(--dst-up);opacity:.75}
/* 数值列固定宽度 + 不换行 + 溢出裁掉：原始浮点（97.86519036515）会把整行撑出卡片 */
.dst-qbar-v{width:66px;text-align:right;color:var(--dst-dim);font-variant-numeric:tabular-nums;
  flex:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dst-qrisk{display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--dst-dim);
  padding:5px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06))}
.dst-qbt{display:grid;grid-template-columns:repeat(auto-fit,minmax(88px,1fr));gap:4px 10px;
  padding:6px 8px;border:1px solid var(--dst-border);border-radius:8px;font-size:11px}
.dst-qbt-row{display:flex;flex-direction:column;gap:1px}
.dst-qbt-row>span:last-child{font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}
/* 量化面板里的数字输入框：窄一点，一行放得下 4 个参数，不然 520px 宽会挤成两行 */
.dst-quant .dst-input.dst-num{width:56px}
/* 下单引擎单选：三块并排，选中的那块实心高亮 —— 这是唯一会真动账户的开关，必须一眼看出 */
.dst-eng{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.dst-eng-b{display:flex;align-items:center;justify-content:center;gap:5px;padding:7px 6px;cursor:pointer;
  border:1px solid var(--dst-border);border-radius:8px;background:transparent;color:inherit;font-size:12px;
  transition:background .12s,border-color .12s}
.dst-eng-b:hover{border-color:var(--dst-accent,#4c8dff)}
.dst-eng-on{border-color:var(--dst-accent,#4c8dff);background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.1));font-weight:600}
.dst-eng-t{white-space:nowrap}
/* 同上：这里文字是白字，背景若退回 currentColor 就变成白底白字，「当前」小胶囊直接看不见 */
.dst-eng-tag{font-size:10px;padding:1px 5px;border-radius:99px;background:var(--dst-accent,#4c8dff);
  color:var(--dsw-alias-bg-base,#fff);font-weight:500}
/* 每块引擎右上角的齿轮：这台引擎的参数全收进弹窗，行上只留「选哪个」 */
.dst-eng-w{position:relative;display:flex}
.dst-eng-w>.dst-eng-b{flex:1 1 auto;min-width:0}
.dst-eng-cfg{position:absolute;top:-7px;right:-7px;z-index:2;width:19px;height:19px;padding:0;
  display:flex;align-items:center;justify-content:center;cursor:pointer;
  font-size:11px;line-height:1;border-radius:99px;
  border:1px solid var(--dst-border);background-color:var(--dst-base);
  background-image:linear-gradient(var(--dst-bg),var(--dst-bg));color:var(--dst-dim);
  box-shadow:0 0 0 2px var(--dst-bg)}
.dst-eng-cfg:hover{color:var(--dst-fg);border-color:var(--dst-accent,#4c8dff)}
/* 「自身已开启」= 实心圆点。--dst-accent 全局没定义过，写 currentColor 会取到刚设的白字，
   白底白圈 = 看着像缺口（2026-12-11 用户「量化的设置按钮没看到」），必须写死兜底色 */
.dst-eng-cfg.dst-on{color:var(--dsw-alias-bg-base,#fff);background-image:none;
  background-color:var(--dst-accent,#4c8dff);border-color:var(--dst-accent,#4c8dff)}
/* 引擎设置弹窗：复用 K线弹窗的遮罩/卡片，只把内边距交给头部和正文自己管 */
.dst-cfg{width:min(760px,calc(100vw - 32px));max-height:min(92vh,860px);padding:0;
  overflow:hidden;display:flex;flex-direction:column}
.dst-cfg-head{display:flex;align-items:center;gap:8px;padding:8px 10px;flex:none;
  border-bottom:1px solid var(--dst-border)}
.dst-cfg-title{font-weight:600;font-size:12.5px;white-space:nowrap}
.dst-cfg-body{padding:10px;overflow:auto;display:flex;flex-direction:column;gap:8px;min-height:0;
  overscroll-behavior:contain;scrollbar-gutter:stable}
/* 正文是 flex 列，子项默认 flex-shrink:1 —— 内容比卡片高时，子项是被「压扁」而不是出滚动条，
   表现就是下半截显示不全、还没有滚动条可拉。子项一律不许缩，超了就滚。 */
.dst-cfg-body>*{flex:0 0 auto}
.dst-cfg-sw{display:flex;align-items:center;gap:6px;padding:6px 8px;border-radius:8px;
  border:1px dashed var(--dst-border);font-size:12px;white-space:nowrap}
/* AI 给量化的意见：单独一块，不能和「成交记录」混在一起看 */
.dst-advice{margin-top:5px;padding:6px 8px;border:1px dashed var(--dst-border);border-radius:8px;
  display:flex;flex-direction:column;gap:3px}
.dst-advice-h{display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--dst-dim)}
/* 已实现亏在哪只：一行淡字，亏的在前，超过 3 只收成「等 N 只」 */
.dst-sim-why{display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:11px;color:var(--dst-dim);padding:0 2px}
.dst-why-g{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.dst-why-item{font:inherit;background:none;border:none;padding:0;color:inherit;cursor:pointer}
.dst-why-item:hover b{text-decoration:underline}
.dst-why-item b{font-variant-numeric:tabular-nums;margin-left:2px}
/* 持仓行可点：点开在行下面展开这只票的买入/卖出/合计收益 */
.dst-row-click{cursor:pointer}
.dst-row-click:hover{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.03))}
.dst-row-click.dst-open{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.03))}
.dst-caret{display:inline-block;width:10px;margin-right:4px;color:var(--dst-dim);font-size:9px}
/* 点开一只票的弹窗：固定高度，头部与合计钉住，只有成交流水在里面滚 */
.dst-sp{width:min(520px,calc(100vw - 32px));padding:0;display:flex;flex-direction:column;
  height:min(560px,calc(100vh - 64px));max-height:min(80vh,700px)}
.dst-sp-head{display:flex;align-items:center;gap:8px;padding:9px 12px;flex:none;
  border-bottom:1px solid var(--dst-border)}
.dst-sp-name{font-weight:600;font-size:13px}
.dst-sp-code{font-size:11px;color:var(--dst-dim);font-variant-numeric:tabular-nums}
.dst-sp-body{display:flex;flex-direction:column;gap:8px;padding:10px 12px;overflow:hidden;min-height:0}
.dst-sp-list{flex:1 1 auto;min-height:0;overflow:auto}
.dst-sp-list .dst-table thead th{position:sticky;top:0;z-index:1;
  background:var(--dsw-alias-bg-base,#fff)}
.dst-sp-list .dst-table th,.dst-sp-list .dst-table td{padding-top:4px;padding-bottom:4px}
.dst-sp-quote{display:flex;align-items:baseline;gap:8px;font-size:11px;flex-wrap:wrap}
.dst-sp-px{font-size:19px;font-weight:600;font-variant-numeric:tabular-nums;line-height:1.1}
.dst-sp-chg{font-size:12px;font-variant-numeric:tabular-nums;font-weight:600}
.dst-sp-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px 8px;font-size:11.5px}
.dst-sp-kv{display:flex;align-items:baseline;justify-content:space-between;gap:8px;
  padding:5px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.03))}
.dst-sp-kv i{font-style:normal;color:var(--dst-dim)}
.dst-sp-kv b{font-variant-numeric:tabular-nums;font-weight:600}
.dst-sp-total{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;font-size:12px;
  padding:6px 8px;border-radius:6px;border:1px solid var(--dst-border)}
.dst-sp-total b{font-size:15px;font-variant-numeric:tabular-nums}
.dst-sp-total .dst-muted{font-size:11px}
/* 弹窗里只留一个结论：合计收益写大，涨幅跟色跟在后面 */
.dst-sp-total-lg{padding:9px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.03));
  border:none;font-size:12px}
.dst-sp-total-lg b{font-size:22px;line-height:1.15}
.dst-sp-pct{font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}
.dst-sp-sec{font-size:11px;color:var(--dst-dim);margin-top:2px}
/* 窄侧栏里 7~9 列的表格必然超出面板宽度：给表格一个自己的横向滚动条，
   而不是把整块内容撑宽（否则面板会出现整条横向滚动、标题栏跟着飘） */
.dst-tscroll{overflow-x:auto;max-width:100%;overscroll-behavior-x:contain}

/* ---------- AI 分析 ---------- */
.dst-ai-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:6px 2px}
.dst-ai-bar select,.dst-ai-bar input[type=text]{font:inherit;font-size:11px;padding:3px 6px;
  border:1px solid var(--dst-border);border-radius:6px;background:var(--dsw-alias-bg-layer-2,#fff);
  color:var(--dst-fg);max-width:240px}
.dst-ai-bar input[type=text].dst-ai-extra{flex:1;min-width:140px;max-width:none}
.dst-ai-toggle{display:inline-flex;gap:4px;align-items:center;font-size:11px;color:var(--dst-dim);cursor:pointer}
.dst-ai-out{margin-top:8px;border:1px solid var(--dst-border);border-radius:8px;padding:10px 12px;
  background:var(--dsw-alias-bg-layer-1,transparent);font-size:12px;line-height:1.72;color:var(--dst-fg);
  max-height:52vh;overflow:auto;white-space:normal;position:relative}
.dst-ai-out.dst-ai-chatopen{display:flex;gap:10px;align-items:stretch}
.dst-ai-out.dst-ai-chatopen.dst-ai-wide{height:56vh;max-height:56vh;overflow:hidden}
.dst-ai-read{flex:1 1 0;min-width:0;position:relative}
.dst-ai-out.dst-ai-chatopen.dst-ai-wide .dst-ai-read{overflow:auto;padding-right:2px}
.dst-ai-selbubble{position:sticky;top:0;z-index:2;display:flex;gap:8px;align-items:center;flex-wrap:wrap;
  margin:0 0 6px;padding:6px 8px;border-radius:8px;font-size:10px;color:var(--dst-fg);
  background:color-mix(in srgb, var(--dsw-alias-brand-primary,#2563eb) 10%, var(--dst-bg));
  border:1px solid color-mix(in srgb, var(--dsw-alias-brand-primary,#2563eb) 30%, transparent)}
.dst-ai-splitbar{flex:0 0 10px;align-self:stretch;cursor:col-resize;position:relative;border-radius:6px}
.dst-ai-splitbar::before{content:'';position:absolute;left:50%;top:0;bottom:0;width:2px;transform:translateX(-50%);
  border-radius:2px;background:var(--dst-border);transition:background .15s}
.dst-ai-splitbar:hover::before{background:var(--dsw-alias-brand-primary,#2563eb)}
.dst-ai-chat{flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:6px;font-size:11px;
  border-left:1px solid var(--dst-border);padding-left:10px;align-self:stretch;max-height:none}
.dst-ai-out:not(.dst-ai-wide) .dst-ai-chat{position:absolute;right:8px;top:8px;bottom:8px;width:min(88%,320px);
  background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dst-border);border-radius:8px;
  padding:8px 10px;box-shadow:0 6px 24px rgba(0,0,0,.18);max-height:none;z-index:3}
.dst-ai-askentry{display:flex;align-items:center;gap:6px;width:100%;margin-top:10px;padding:7px 10px;
  position:sticky;bottom:-4px;z-index:1;cursor:pointer;text-align:left;font:inherit;font-size:11px;
  color:var(--dst-dim);border:1px dashed var(--dst-border);border-radius:8px;background:transparent;
  backdrop-filter:blur(6px)}
.dst-ai-askentry:hover{color:var(--dst-fg);border-color:var(--dsw-alias-brand-primary,#2563eb)}
.dst-ai-chathead{display:flex;gap:8px;align-items:center;font-size:11px}
.dst-ai-chathead .dst-pill{margin-left:auto;cursor:pointer}
.dst-ai-quote{display:flex;gap:6px;align-items:flex-start;padding:6px 8px;border-radius:6px;font-size:10px;
  color:var(--dst-dim);background:color-mix(in srgb,var(--dst-fg) 5%,transparent);max-height:84px;overflow:auto}
.dst-ai-quote span{flex:1;min-width:0}
.dst-ai-quote button{cursor:pointer;flex:none}
.dst-ai-msgs{flex:1 1 auto;overflow:auto;display:flex;flex-direction:column;gap:6px;min-height:40px}
.dst-ai-msg{max-width:100%;padding:6px 8px;border-radius:8px;font-size:11px;line-height:1.6;
  white-space:pre-wrap;word-break:break-word}
.dst-ai-msg-user{align-self:flex-end;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 12%,transparent)}
.dst-ai-msg-ai{align-self:flex-start;background:color-mix(in srgb,var(--dst-fg) 4%,transparent)}
.dst-ai-msgquote{margin-bottom:4px;padding:3px 6px;border-left:2px solid var(--dst-border);
  color:var(--dst-dim);font-size:10px;max-height:64px;overflow:auto}
.dst-ai-chatbar{display:flex;gap:6px;align-items:center}
.dst-ai-chatbar input{flex:1;min-width:0}
.dst-ai-h{font-weight:600;margin:10px 0 4px;font-size:12px;color:var(--dsw-alias-brand-primary,var(--dst-fg))}
.dst-ai-h:first-child{margin-top:0}
.dst-ai-p{margin:3px 0}
.dst-ai-ul{margin:3px 0;padding-left:18px}
.dst-ai-ul li{margin:2px 0}
.dst-ai-strong{color:var(--dst-fg);font-weight:600}
.dst-ai-up{color:var(--dst-up)}
.dst-ai-down{color:var(--dst-down)}
.dst-ai-cursor{display:inline-block;width:7px;height:13px;vertical-align:-2px;margin-left:2px;
  background:var(--dsw-alias-brand-primary,#2563eb);animation:dst-blink .9s steps(2,start) infinite}
@keyframes dst-blink{to{visibility:hidden}}
.dst-ai-meta{display:flex;gap:6px;flex-wrap:wrap;align-items:center;font-size:10px;color:var(--dst-dim);padding:2px 0 6px}
.dst-ai-body{display:grid;grid-template-rows:1fr;transition:grid-template-rows .18s ease}
.dst-ai-bodyfold{grid-template-rows:0fr}
.dst-ai-bodyinner{overflow:hidden;min-height:0}
.dst-ai-foldhint{padding:2px 0 4px;font-size:10px;color:var(--dst-dim);white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis}
.dst-ai-plan{margin:2px 0 8px;padding:8px 10px;border:1px solid var(--dst-border);border-radius:8px;
  background:color-mix(in srgb, var(--dst-fg) 3%, transparent);font-size:11px}
.dst-ai-planhead{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.dst-ai-planhead b{font-size:12px}
.dst-ai-levels{display:grid;grid-template-columns:1fr auto auto;gap:2px 10px;margin-top:6px;
  font-variant-numeric:tabular-nums}
.dst-ai-level{display:contents}
.dst-ai-level span:first-child{color:var(--dst-dim)}
.dst-ai-level b{text-align:right}
.dst-ai-level span:last-child{font-size:10px;color:var(--dst-dim)}
.dst-ai-planfoot{margin-top:6px;font-size:10px;color:var(--dst-dim)}
.dst-ai-snap{margin-top:8px;font-size:10px;color:var(--dst-dim)}
.dst-ai-snap summary{cursor:pointer}
.dst-ai-snap pre{margin:4px 0 0;max-height:200px;overflow:auto;white-space:pre-wrap;
  background:var(--dst-bg);border:1px solid var(--dst-border);border-radius:6px;padding:6px;font-size:10px}
.dst-ai-warn{margin-top:6px;font-size:10px;color:var(--dst-dim);line-height:1.5}
.dst-ai-err{margin-top:8px;padding:8px 10px;border-radius:8px;font-size:11px;line-height:1.6;
  color:var(--dsw-alias-state-error-primary,#c0392b);
  border:1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary,#c0392b) 40%, transparent);
  background:color-mix(in srgb, var(--dsw-alias-state-error-primary,#c0392b) 8%, transparent)}
.dst-ai-think{margin-top:6px;font-size:11px;color:var(--dst-dim)}
.dst-ai-think summary{cursor:pointer}
.dst-ai-think div{margin-top:4px;white-space:pre-wrap;opacity:.85;max-height:120px;overflow:auto}
.dst-ai-empty{padding:18px 4px;font-size:12px;color:var(--dst-dim);text-align:center;line-height:1.8}
.dst-ai-bar select.dst-ai-days{max-width:64px}
.dst-ai-hist{margin-top:10px;border-top:1px solid var(--dst-border);padding-top:8px}
.dst-ai-histmode{display:flex;gap:4px;align-items:center;margin:6px 0 2px}
.dst-ai-histmode .dst-muted{font-size:11px}
.dst-ai-hist summary{cursor:pointer;font-size:11px;color:var(--dst-dim);user-select:none}
.dst-ai-histrow{display:flex;gap:8px;align-items:flex-start;padding:5px 4px;
  border-bottom:1px dashed var(--dst-border)}
.dst-ai-histmain{flex:1;min-width:0;cursor:pointer;display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.dst-ai-histmain b{font-size:12px}
.dst-ai-histwhen{font-size:10px;color:var(--dst-dim);font-variant-numeric:tabular-nums}
.dst-ai-histsnip{flex-basis:100%;font-size:10px;color:var(--dst-dim);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dst-ai-histfoot{padding:6px 4px 2px;text-align:right}

/* ---------- 侧边栏页（装了 dsh-better-sidebar 时打开） ---------- */
/* 侧边栏里没有 fixed 定位的余地：根节点要占满 tab 内容区（height:100%），
   头/标签栏不滚，正文自己滚。 */
.dst-side{position:relative;display:flex;flex-direction:column;height:100%;min-height:0;
  width:100%;min-width:0;background:var(--dsw-alias-bg-layer-1,var(--dst-bg));
  color:var(--dst-fg);overflow:hidden}
.dst-side *{box-sizing:border-box}
.dst-side-head{display:flex;align-items:center;gap:8px;flex:none;flex-wrap:wrap;
  padding:6px 10px;border-bottom:1px solid var(--dst-border);background:var(--dst-bg)}
.dst-side-title{font-size:13px;font-weight:600}
.dst-side-head .dst-spacer{flex:1}
.dst-side .dst-tabs{flex:none;flex-wrap:nowrap;overflow-x:auto;padding:5px 8px;
  background:var(--dst-bg);border-bottom:1px solid var(--dst-border);scrollbar-width:none}
.dst-side .dst-tabs::-webkit-scrollbar{display:none}
.dst-side .dst-tab{white-space:nowrap;padding:3px 9px}
/* 侧边栏比顶栏面板窄，标签栏右边那行统计放不下，收进标题行即可 */
.dst-side .dst-tabs .dst-note{display:none}
.dst-side-body{flex:1;min-height:0;overflow:auto;padding:10px;gap:10px}
.dst-side .dst-toasts{position:absolute;right:12px;bottom:12px;max-width:calc(100% - 24px)}
/* ETF 信息行（IOPV / 溢价 / 净值） */
.dst-etf-line{gap:10px;font-size:12px;color:var(--dst-dim)}
/* 财报 / 除权日历 */
.dst-cal-item{border:1px solid var(--dst-border);border-radius:6px;padding:6px 8px;display:flex;flex-direction:column;gap:3px}
.dst-cal-head{display:flex;align-items:baseline;gap:8px}
.dst-cal-head b{font-size:12px}
.dst-cal-ev{display:flex;align-items:baseline;gap:8px;font-size:12px;line-height:1.5}
.dst-cal-date{color:var(--dst-dim);font-variant-numeric:tabular-nums;white-space:nowrap}
.dst-cal-kind{font-size:10px;padding:1px 5px;border-radius:3px;border:1px solid var(--dst-border);color:var(--dst-fg);white-space:nowrap}
.dst-cal-dividend{color:var(--dst-up);border-color:color-mix(in srgb,var(--dst-up) 45%,transparent)}
.dst-cal-forecast{color:var(--dst-cost);border-color:color-mix(in srgb,var(--dst-cost) 45%,transparent)}
.dst-cal-lockup{color:var(--dst-dim)}
.dst-cal-title{color:var(--dst-fg)}
.dst-cal-none{padding-left:2px}
`;
