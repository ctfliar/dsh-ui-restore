#!/usr/bin/env node
/**
 * dsh-ui-restore · 基线命令行
 *
 *   node scripts/baseline.mjs save    --name <id> --shot <png> --run <dir> [--design <png>] [--note <text>]
 *   node scripts/baseline.mjs compare --name <id> --shot <png> --run <dir>
 *   node scripts/baseline.mjs list    --run <dir>
 *
 * 所有路径都必须位于工作区（默认 process.cwd()，可用 --cwd 指定）内；
 * 基线产物写在 <run>/baseline/<id>/，不会删除旧基线（重新 save 会先归档到 history/）。
 *
 * 退出码：
 *   0  save / list 成功；compare 通过
 *   2  compare 完成但分数低于基线合格线（drift）
 *   1  参数或执行错误
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  compareBaseline,
  listBaselines,
  saveBaseline,
} from '../lib/baseline.js';
import { relOrAbs, toPosix, assertWorkspacePath } from '../lib/paths.js';

const USAGE = `用法：
  node scripts/baseline.mjs save    --name <id> --shot <png> --run <dir> [--design <png>] [--note <text>]
  node scripts/baseline.mjs compare --name <id> --shot <png> --run <dir>
  node scripts/baseline.mjs list    --run <dir>

公共选项：
  --cwd <dir>   工作区根目录（缺省 process.cwd()；参数路径都相对它解析，且不得越出）
  --help        显示本帮助

说明：
  - save 把截图复制到 <run>/baseline/<id>/shot.png，并写 meta.json（哈希、视口、档案哈希、合格线、备注）。
  - compare 用基线截图与当前截图做像素 diff，写 compare.json 与 compare-diff.png / compare-side-by-side.png。
  - 同一 id 再次 save 时，旧文件先复制到 <run>/baseline/<id>/history/<stamp>/，不删除。
  - compare 退出码 0 = 通过，2 = 低于合格线（drift），1 = 参数或执行错误。`;

/** 解析 argv；支持 --key value 与 --key=value。 */
export function parseArgs(argv = []) {
  const options = {};
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = String(argv[index]);
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const equal = token.indexOf('=');
    if (equal > 2) {
      options[token.slice(2, equal)] = token.slice(equal + 1);
      continue;
    }
    const key = token.slice(2);
    if (key === 'help') {
      options.help = true;
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined) throw new Error(`选项 --${key} 缺少数值`);
    options[key] = String(next);
    index += 1;
  }
  return { command: positionals[0], positionals: positionals.slice(1), options };
}

function requireOption(options, key, label) {
  const value = options[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`缺少 ${label}（--${key}）`);
  }
  return value;
}

function timestampText(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function pct(value, digits = 2) {
  if (!Number.isFinite(Number(value))) return '—';
  return `${(Number(value) * 100).toFixed(digits)}%`;
}

function signed(value, digits = 2) {
  if (!Number.isFinite(Number(value))) return '—';
  const number = Number(value);
  return `${number > 0 ? '+' : ''}${(number * 100).toFixed(digits)}%`;
}

function cwdOf(options) {
  return resolve(options.cwd ?? process.cwd());
}

function shortHash(hash) {
  return typeof hash === 'string' && hash.length > 16 ? `${hash.slice(0, 16)}…` : hash ?? '—';
}

function pathFor(cwd, file) {
  return toPosix(relOrAbs(cwd, file));
}

function runSave(options) {
  const cwd = cwdOf(options);
  const result = saveBaseline({
    cwd,
    run: requireOption(options, 'run', 'run 目录'),
    name: requireOption(options, 'name', '基线名'),
    shot: requireOption(options, 'shot', '截图路径'),
    design: options.design,
    note: options.note,
  });
  const { meta } = result;
  console.log(`已保存基线「${result.name}」`);
  console.log(`  目录: ${pathFor(cwd, result.dir)}`);
  console.log(`  截图: ${meta.shot} · SHA-256 ${shortHash(meta.shotSha256)}`);
  console.log(`  视口: ${meta.viewport.width}×${meta.viewport.height} @${meta.viewport.dpr}x（${meta.viewport.source}）`);
  console.log(`  档案: ${meta.profileId ?? '未记录'} · hash ${shortHash(meta.profileHash)}`);
  console.log(`  合格线: ${pct(meta.threshold)}（${meta.thresholdSource}）· 像素容差 ${meta.tolerance}`);
  if (meta.design) {
    console.log(`  设计稿: ${meta.design.path} · SHA-256 ${shortHash(meta.design.sha256)}（源 ${meta.design.sourcePath}）`);
  }
  if (typeof meta.note === 'string' && meta.note !== '') console.log(`  备注: ${meta.note}`);
  if (result.historyDir) {
    console.log(`  历史: ${pathFor(cwd, result.historyDir)}（归档旧文件 ${result.archivedFiles.length} 个，旧基线未删除）`);
  }
  console.log(`  meta: ${pathFor(cwd, result.metaPath)}`);
  return 0;
}

function runCompare(options) {
  const cwd = cwdOf(options);
  const result = compareBaseline({
    cwd,
    run: requireOption(options, 'run', 'run 目录'),
    name: requireOption(options, 'name', '基线名'),
    shot: requireOption(options, 'shot', '截图路径'),
  });
  const { compare } = result;
  const regionCount = Array.isArray(compare.regions) ? compare.regions.length : 0;
  console.log(`基线对比「${result.name}」`);
  console.log(`  基线时间: ${timestampText(compare.baseline.createdAt)} · 基线截图 SHA-256 ${shortHash(compare.baseline.shotSha256)}`);
  console.log(`  当前截图: ${compare.shot.path} · SHA-256 ${shortHash(compare.shotSha256)}`);
  console.log(`  分数: ${pct(compare.score)} · 差异率 ${pct(compare.diffRatio, 4)} · 差异像素 ${compare.mismatchPixels}/${compare.totalPixels}`);
  console.log(`  合格线: ${pct(compare.threshold)}（${compare.baseline.thresholdSource ?? 'baseline'}）→ ${compare.pass ? '通过' : '未通过（drift）'}`);
  console.log(`  差异区域: ${regionCount}${compare.sizeMismatch?.mismatch ? ' · 尺寸不一致（按基线画布对齐）' : ''}`);
  if (compare.deltas?.score !== null && compare.deltas?.score !== undefined) {
    console.log(`  较上次: 分数 ${signed(compare.deltas.score)} · 差异率 ${signed(compare.deltas.diffRatio, 4)}`);
  } else {
    console.log('  较上次: —（首次对比或基线已更新）');
  }
  console.log(`  产物: ${pathFor(cwd, result.comparePath)}`);
  console.log(`        ${pathFor(cwd, result.heatmapPath)}`);
  console.log(`        ${pathFor(cwd, result.sideBySidePath)}`);
  return result.pass ? 0 : 2;
}

function runList(options) {
  const cwd = cwdOf(options);
  const run = requireOption(options, 'run', 'run 目录');
  const runDir = assertWorkspacePath(cwd, run, 'run 运行目录');
  if (!existsSync(runDir)) throw new Error(`run 目录不存在：${runDir}`);
  const entries = listBaselines({ cwd, run });
  console.log(`基线列表：${pathFor(cwd, runDir)}/baseline`);
  if (entries.length === 0) {
    console.log('  （没有基线；先用 baseline save 保存一个）');
    return 0;
  }
  for (const entry of entries) {
    console.log(`- ${entry.name}`);
    console.log(`    保存: ${timestampText(entry.createdAt)} · 视口 ${entry.viewport?.width ?? '—'}×${entry.viewport?.height ?? '—'} @${entry.viewport?.dpr ?? 1}x · 合格线 ${pct(entry.threshold)}`);
    if (entry.compareState === 'missing') {
      console.log('    对比: —（还没有 compare）');
    } else if (entry.compareState === 'stale') {
      console.log('    对比: 基线已更新，compare.json 已过期；请重新 compare');
    } else if (entry.compareState === 'invalid') {
      console.log(`    对比: compare.json 无法读取（${entry.compareError}）`);
    } else {
      console.log(`    对比: ${timestampText(entry.compareAt)} · 分数 ${pct(entry.score)} · ${entry.pass ? '通过' : '未通过'} · 较上次 ${entry.deltaScore === null ? '—' : signed(entry.deltaScore)}`);
    }
    if (entry.note) console.log(`    备注: ${entry.note}`);
  }
  return 0;
}

/**
 * CLI 入口（便于测试单独调用）。
 * @param {string[]} argv 不含 node 与脚本路径
 * @returns {number} 退出码
 */
export function runCli(argv = []) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    console.error(`错误：${error.message}`);
    return 1;
  }
  const { command, options } = parsed;
  if (options.help || command === undefined || command === 'help') {
    console.log(USAGE);
    return command === undefined && !options.help ? 1 : 0;
  }
  try {
    if (command === 'save') return runSave(options);
    if (command === 'compare') return runCompare(options);
    if (command === 'list') return runList(options);
    console.error(`错误：未知命令「${command}」\n\n${USAGE}`);
    return 1;
  } catch (error) {
    console.error(`错误：${error.message}`);
    return 1;
  }
}

const invokedDirectly = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === pathToFileURL(fileURLToPath(import.meta.url)).href;

if (invokedDirectly) {
  process.exitCode = runCli(process.argv.slice(2));
}
