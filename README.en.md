# dsh-stock-bar

[中文](README.md) · **English**

[![release](https://img.shields.io/github/v/release/NoCandles/dsh-stock-bar?color=2fd08a)](https://github.com/NoCandles/dsh-stock-bar/releases)
[![license](https://img.shields.io/github/license/NoCandles/dsh-stock-bar?color=6b5ce7)](LICENSE)

A stock ticker strip pinned to the top of the DSH window: quotes, holdings, charts, AI review.

<p align="center">
  <img src="assets/screenshot-bar.png" alt="Top ticker strip" width="49%">
  <img src="assets/screenshot-portfolio.png" alt="Holdings panel" width="49%">
</p>
<p align="center">
  <img src="assets/screenshot-kline.png" alt="Candles and sub-pane" width="49%">
  <img src="assets/screenshot-ai.png" alt="AI review" width="49%">
</p>

## Features

- **Four-layer quant (ranked selection)** — tick "enable" on the paper-trading page and a "quant" block appears: ① **Signal**: eight factors (trend / MA alignment / 5-day move / 20-day move / volume ratio / distance from the 20-day high / RSI fit / low volatility) are **cross-sectionally ranked into percentiles** first, then blended by weight into a 0–100 score (since v1.16.12 each of the eight weights is editable in the panel's factor-weights section within its own bounds, with a restore-defaults button); only the top K above the minimum score get bought, and a holding is only replaced once it falls out of the hold buffer or below the exit score; ② **Portfolio**: target weights by score with per-symbol and total-exposure caps, rebalanced only every N trading days (so it does not churn commissions daily); ③ **Risk**: stop-loss and trailing stop checked daily, while drawdown circuit-breaker / trades-per-day / cash floor decide "can I buy anything today" (a breaker day sells but does not buy), stop-loss exempt from the minimum holding days; **intraday gate (v1.16.8)**: risk sells are also gated by time and volume — before `exitStartTime` (default 10:30) it is the opening observation window and no quant order is placed (buys, sells and rebalancing all wait); after it a cut still needs live volume ratio ≥ `exitVolRatioMin` (default 1: sell into heavy volume, wait out light volume, missing volume data never blocks) — and from `exitForceTime` (default 14:30) risk exits fall back to the tranche rules regardless of volume; blocked names say why they have not sold yet and cannot be liquidated by the rebalance step; **direction filter + market temperature (v1.16.9)**: a risk sell is confirmed only by a heavy-volume **decline** — while the stock is up or flat on the day (live change ≥ 0) it is held regardless of volume ("up on heavy volume: do not sell") until the 14:30 fallback; the gate also reads a market-temperature snapshot (advancers/decliners of the Shanghai and Shenzhen main markets, the three major indices' moves and average volume ratio): **broad rally on heavy volume** (all indices up, advancers ≥ 65%) / **broad sell-off on heavy volume** (all down, advancers ≤ 35%) / mixed; in a broad heavy-volume sell-off the market itself is the volume confirmation, so a shrinking-volume decline is still cut, while in a broad rally only stocks actually falling on heavy volume are sold; the quant panel shows a "大盘温度：…" line under the intraday-gate description; ④ **Execution**: target weights vs current holdings produce concrete share counts (board lots, commissions, minimum trade size), and the same parameters can be **backtested** on historical daily candles (total return / CAGR / max drawdown / Sharpe / volatility / win rate / final equity), so a parameter change can be validated immediately. **The quant layer only produces a plan and never places an order** — real fills still go through the paper-trading path. **More parameters (v1.16.11, quant-desk parity)**: default factor weights are trend 23 / MA alignment 10 / 5-day move 15 / 20-day move 10 / volume ratio 10 / distance from the 20-day high 10 / RSI fit 10 / low volatility 15; the panel adds minimum sample size `minUniverseSize` (default 5 — below it only risk exits run), factor coverage `minFactorCoverage` (default 0.6), rebalance mode fixed / smart (cooldown `smartCooldownDays` 3 trading days + score gap `smartScoreGap` 8, the trigger day sells only), clear-on-limit `exitFinalClear` (default on); the backtest enforces limit-up / limit-down (`limitPct`, default 10%) so a limit-up buy or limit-down sell does not fill; defaults also match topK 10, minScore 70, exitScore 50, stop-loss -5%, cut 30% / step 8% / 3 times, rebalance every 5 days, hold buffer 2, min hold 3 days, rebalance band 5%, min trade amount 1000 CNY.
- **Ticker strip** — live price and change for watchlist and holdings, scrolling marquee (mouse wheel works too), limit-up/down badges, collapses into a small pill in the title bar; **immersive when idle** — the whole strip fades out and the drag grip/clock/buttons retreat, hover brings everything back solid; **each symbol can opt out of the strip individually** — hit the 📌 pin in the table to keep it in the list but off the strip (so the strip stops growing), pin it back anytime; the `⋮⋮` grip on the left **drags the whole strip anywhere** (position is remembered as a percentage of the window, so it stays put across monitors and resizes; double-click the grip to reset; dragging to the edges is allowed too — only 120px of the strip needs to stay inside the window); **⚓ dock to the session view** embeds the strip at the end of the chat/trace/context tab row (stepping clear of the trailing "⋯" button), vertically centered against the tab text (it tracks the host's tab row live), so it never drifts when the window resizes or the sidebar opens/closes (with the right sidebar open the center column narrows and the strip no longer fits after the tab row, so it wraps to the line below and spans the column width instead of running over the sidebar); on any other page it folds itself back into the top-right pill and re-docks automatically when you return to the conversation view; grabbing the grip undocks it (the tab row is tracked by resize + ResizeObserver + MutationObserver events — no polling while idle; the MutationObserver only watches the session header and the resident main panel, not the whole conversation DOM, so streaming output no longer wakes the strip; during the right-sidebar open/close animation re-renders are throttled to one every 120ms with a final pass once the animation settles, so it no longer stutters)
- **Charts** — intraday (1/3/5 day, with a top-left read-out for price and average price; the x-axis is a **fixed trading-session axis**: ticks at 9:30/10:30/11:30|13:00/14:00/15:00 with the lunch break folded into one tick, the line only extends to the current time and the rest of the day stays blank; the right axis labels **price first, change-percentage underneath**, and the **y-axis auto-fits the day's actual range** (like Eastmoney's app, so even a ±1% day shows its trend clearly) **but never beyond the price limit** — on a limit-up day the axis is exactly ±10.00% (20% for ChiNext/STAR, 30% for BJSE; ETFs round to their 0.001 tick; indexes and HK/US names are not capped)) and candlesticks (day/week/month/minute) with MA5/10/20/30/60 (price read-outs in the chart's top-left corner plus matching tags on the right axis, both following the crosshair), volume, crosshair, and a cost line (**K-line only** — the intraday chart does not draw it, and the cost no longer stretches the intraday y-axis); the sub-pane switches between **MACD / KDJ / RSI** with read-outs following the crosshair; **drag left-to-right on the candles to zoom into that slice of the timeline** — the overview bar under the chart (both ends labelled with the full year) shows the full range and the current window, **drag the window's edges to change the granularity or its middle to pan** (pixel-accurate, widened to avoid mis-clicks), click outside it or hit “All” to reset (moving the cursor only overlays the hover layer — grid, volume, candles and MAs are painted once and cached, never redrawn as a whole)
- **Order book** — 5 levels each side + bid/ask imbalance (a percentage; hover for the formula, both sides' totals and the difference)
- **ETF premium/discount** — the detail area shows IOPV / premium rate / latest NAV per unit for ETFs (Tencent quote fields, premium color-coded red/green; a missing value shows "unavailable" instead of an error)
- **Paper trading** — an isolated virtual account that never touches real positions: FIFO average cost, rolling cash, total/realized P&L and fees; selling more than held or buying with insufficient cash is blocked with concrete numbers; initial cash configurable in settings (default 100k). **AI auto-trading**: click "run one AI round", or enable auto mode (intraday polling every N minutes / multiple fixed times) — the AI buys/sells inside the simulated account based on your watchlist quotes (out-of-list symbols must resolve to a real quote; every decision is logged with its rejection reason). **Strategy trading**: local rule engine watches prices every 20 s (zero AI cost, instant triggers) — 9 condition types: P&L/price thresholds, **MA golden/death cross**, **volume spike** (≥ M× the N-day average), **N-day high breakout**, **trailing stop** (sell when price falls X% from your holding-period high), with up to 3 AND-combined conditions per rule (e.g. "volume spike + 20-day-high breakout before buying"); with execution mode "ask AI first", the AI is called **exactly at the trigger moment** with the trigger context, so it participates when prices are right instead of every single tick; 8 one-click presets (stop-loss / take-profit / golden-cross buy / death-cross exit …)
- **Calendar** — dividends/splits, earnings preannouncements and share unlock events for your top-12 holdings (or any single symbol) within the next 30/90/180/365 days (Eastmoney datacenter, cached 6h)
- **Portfolio AI diagnosis** — run the AI analysis on the whole portfolio: concentration (top-3 share / HHI), sector distribution, β and correlation vs CSI 300, ledger discipline — a five-step verdict, never concrete trade calls; history is archived as "Portfolio" for review and follow-ups
- **Redundant data sources** — Eastmoney first for quotes / candles / intraday, automatic Tencent fallback (`fqkline` for day/week/month with adjustments, `mkline` for minute candles, `minute/query` for intraday); `/health` reports which source K-lines actually used, and it switches back automatically once the primary recovers
- **Holdings** — shares, cost price, market value, floating and daily P&L (split per currency); an **equity curve** records the portfolio value once a day (plotted as floating P&L %, with period return and max drawdown)
- **Ledger** — trade history, realized P&L; recording a buy/sell automatically updates the position's shares and cost (weighted average on buys, gains/losses diluted into the remaining shares, same as brokers); cost stays hand-editable
- **Alerts** — price or percentage thresholds with a toast; duplicate conditions merge on save and the same alert re-fires at most once an hour; **every trigger is kept in a history table** (time / name / condition / price, clearable); both the alerts and trades pages can be filtered per symbol
- **AI review** — uses the models already configured in DSH (provider → model picker), streamed output; the data pack also includes **sector attribution** (industry/concept boards of the day with main inflow and breadth, plus the stock's excess vs its primary board; ETFs borrow their top holding's boards) and a **fundamentals snapshot** (PE/PB/ROE/margins/YoY, latest reported quarter)
- **Sidebar page** — the same panel also opens as a "股票" tab in the right sidebar, sharing holdings and settings with the top strip; polling pauses while the tab is hidden. It works in DSH's own right sidebar ("＋ New tab → 股票", or from the sidebar's getting-started list); with [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) installed both entry points coexist

## Install

**Search `dsh-stock-bar` in the DSH plugin market**.

Or install from this repo:

```bash
dsh plugin --profile desktop add github:NoCandles/dsh-stock-bar
```

Then add `dsh-stock-bar` to `dsh.profile.bundles` in `<profile>/package.json` (`dsh plugin` only forwards args to pnpm and does not edit that field — a bundle that is not listed is never loaded), and **quit DSH completely and relaunch** — a page refresh is not enough.

Uninstall:

```bash
dsh plugin --profile desktop remove dsh-stock-bar
```

## Usage

Click any symbol in the top strip to open the panel: Holdings / Watchlist / Add / AI review / Trades / Alerts / Settings. Share counts and cost prices are edited inline in the table; table headers sort, there is a code/name search box, and a summary row sits at the bottom.

A "股票" tab also appears in the right sidebar (same components as the top strip; polling pauses while the tab is hidden): open it from DSH's own sidebar via "＋ New tab → 股票". `dsh-better-sidebar` keeps working too, both entry points side by side.

## Self-checks

```bash
node scripts/verify.mjs           # host, 486 assertions offline (online run has more, not run this round)
node scripts/verify-client.mjs    # client rendering, 1209 assertions
node scripts/verify-live.mjs      # real HTTP end-to-end, 239 assertions (needs local DSH, not run this round)
node scripts/verify-analysis.mjs  # AI data pack, 187 assertions
node scripts/verify-quant.mjs     # quant kernel (pure functions, offline), 374 assertions
```

2256 assertions offline (486 + 1209 + 187 + 374; excluding the DSH-dependent verify-live.mjs script and the online part), none of them need DSH or any API key.

## Notes

- Quotes come from public Eastmoney and Tencent endpoints — **not investment advice**
- The strip lives inside the DSH window; it is not a desktop-wide always-on-top overlay
- The expanded strip is a self-sizing floating card that lets clicks through its empty background; collapse it with "—" and click the pill to expand again (no hover-to-expand, which used to make the UI vanish as soon as the mouse moved)
- The client half lives in `src/client/*.js` (12 parts): edit there, run `node scripts/build-client.mjs` to assemble `lib/client.js`, then refresh the page. `lib/client.js` is generated — don't edit it. Editing `lib/index.js` (host) needs a DSH restart

Routes, internals and known limitations: [docs/notes.md](docs/notes.md) (Chinese). Changelog: [CHANGELOG.md](CHANGELOG.md).

## License

MIT
