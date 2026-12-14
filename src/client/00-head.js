/**
 * dsh-stock-bar / lib/client.js  —— Client(浏览器)半边
 *
 * 顶部状态栏行情条：注册进 frame 级 `shell.overlay` 槽位，自己在 CSS 里把它钉在
 * 窗口最顶端（类似 Windows 任务栏 / 桌面歌词那种常驻条）。
 *
 * 数据来自本插件 Host 半边的同源路由 /api/stock-bar/*。
 * 遵循 DSH Client 插件规范：
 *   - 只使用 window.__ModuleLoader__.load({ id, factory }) 包裹，id 必须等于包名
 *   - React 由 require('react') 从宿主模块表取得，不打包第二份 React
 *   - 不使用 @deepseek-ai/* 客户端包（无类型检查，抛错会打空整个槽位）
 *   - 样式只用主题 token（--dsw-alias-*）+ 自带回退色；红涨绿跌为业务语义色
 *   - 所有副作用（样式、定时器、监听）都在 apply 内建立
 */
window.__ModuleLoader__.load({
  id: 'dsh-stock-bar',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback, useMemo } = React;
    /* 布局副作用：真 React 有 useLayoutEffect（弹出层首帧就上树，不会先原地画一帧再跳位）；
       离线测试替身没有，退回 useEffect。 */
    const useLayoutEffect = React.useLayoutEffect || useEffect;

    // 顶栏停靠栈需要把胶囊 portal 到共享容器里；离线 SSR 测试拿不到 DOM 时降级为原地渲染
    let ReactDOM = null;
    try { ReactDOM = require('react-dom'); } catch { /* 没有 react-dom 就降级 */ }
    const createPortal = ReactDOM && typeof ReactDOM.createPortal === 'function'
      ? ReactDOM.createPortal : null;

