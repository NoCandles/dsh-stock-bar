#!/usr/bin/env node
/**
 * dsh-stock-bar / scripts/build-client.mjs —— 把 src/client/*.js 拼回 lib/client.js
 *
 * 为什么是「拼接」而不是打包器：
 *   这个包是零依赖的，client 半边必须是一个自包含的
 *   `window.__ModuleLoader__.load({ id, factory })` 文件，运行时只从宿主拿
 *   react / react-dom。所以不需要模块图，也不需要引入 esbuild —— 把拆开的
 *   片段按文件名顺序原样拼回去，语义与单文件完全一致（同一个 factory 作用域，
 *   函数声明照旧提升，const 的求值顺序不变）。
 *
 * 约定：
 *   - src/client/ 下的文件名以两位序号开头（00-、10-、20-…），按字典序拼接
 *   - 每个片段都是「原样切下来的行」，不要改缩进：它们都活在 factory 里，
 *     顶格写会跑到 factory 外面去
 *   - 生成出来的 lib/client.js 不要手改，改完 src/client/ 跑一次本脚本
 *
 * 用法：
 *   node scripts/build-client.mjs           # 生成 lib/client.js
 *   node scripts/build-client.mjs --check   # 只校对：lib/client.js 是否与片段一致
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'src', 'client');
const target = path.join(root, 'lib', 'client.js');

/** 生成文件的首行标记；--check 时会把它剥掉再比对。 */
export const BANNER = '// 本文件由 `node scripts/build-client.mjs` 从 src/client/*.js 拼成，不要直接改这里。\n';

function readParts() {
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.js')).sort();
  if (!files.length) throw new Error(`src/client 下没有片段：${srcDir}`);
  return files.map((f) => ({ file: f, text: fs.readFileSync(path.join(srcDir, f), 'utf8') }));
}

function build() {
  const parts = readParts();
  const body = parts.map((p) => p.text).join('');
  return { text: BANNER + body, parts };
}

const { text, parts } = build();
const check = process.argv.includes('--check');

if (check) {
  if (!fs.existsSync(target)) {
    console.error(`✗ ${path.relative(root, target)} 不存在`);
    process.exit(1);
  }
  const now = fs.readFileSync(target, 'utf8');
  const stripped = now.startsWith(BANNER) ? now.slice(BANNER.length) : now;
  if (stripped !== text.slice(BANNER.length)) {
    console.error(`✗ ${path.relative(root, target)} 与 src/client/ 不一致，重跑 \`node scripts/build-client.mjs\``);
    process.exit(1);
  }
  console.log(`✓ lib/client.js 与 ${parts.length} 个片段一致`);
} else {
  fs.writeFileSync(target, text);
  const lines = text.split('\n').length;
  console.log(`✓ 拼好 lib/client.js：${parts.length} 个片段 / ${lines} 行 / ${text.length} B`);
}
