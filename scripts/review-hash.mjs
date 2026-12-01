#!/usr/bin/env node
/**
 * dsh-ui-restore · 设计包哈希（设计评审前置步骤）
 *
 *   node scripts/review-hash.mjs --run <run>              # 读取 <run>/design
 *   node scripts/review-hash.mjs --design <dir> [--json]
 *
 * 输出设计包哈希与文件数。验收者先跑本脚本，再把 designHash 写进
 * `<run>/review/design-review.json`；之后 `ui_report` 会用同一个哈希校验评审是否
 * 绑定当前设计包（改一个字节就对不上）。
 *
 * 所有路径都必须位于工作区（默认 process.cwd()，可用 --cwd 指定）内。
 *
 * 退出码：0 成功；1 参数或执行错误。
 */
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { assertWorkspacePath, toPosix } from '../lib/paths.js';
import { readDesignPackage } from '../lib/review.js';

const USAGE = `用法：
  node scripts/review-hash.mjs --run <run>              # 读取 <run>/design
  node scripts/review-hash.mjs --design <dir> [--json]

选项：
  --run <dir>        run 目录（设计包默认取 <run>/design）
  --design <dir>     直接指定设计包目录（优先于 --run）
  --cwd <dir>        工作区根目录（缺省 process.cwd()；参数路径都相对它解析，且不得越出）
  --json             输出机器可读 JSON（designDir / designHash / fileCount / files / reviewPath）
  --help             显示本帮助

说明：
  - 哈希覆盖设计包内所有文件（按相对路径排序，拼接「路径 + 长度 + 字节」做 SHA-256），
    排除设计包顶层的 review/ 目录，不跟随符号链接，不读取工作区外文件。
  - 验收者把输出的 designHash 写进 <run>/review/design-review.json；
    ui_report 会校验评审 verdict 与 designHash，并在报告里单列「设计评审」段。
  - 哈希一致只证明评审针对当前设计包（防伪造/防过期），不等于评审正确。`;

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
    if (key === 'help' || key === 'json') {
      options[key] = true;
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined) throw new Error(`选项 --${key} 缺少数值`);
    options[key] = String(next);
    index += 1;
  }
  return { positionals, options };
}

function pathFor(cwd, file) {
  return toPosix(relative(cwd, file)) || '.';
}

/**
 * 计算设计包哈希（纯函数，便于自测直接调用）。
 *
 * @param {{ cwd?: string, design?: string, run?: string }} params
 * @returns {{
 *   cwd: string,
 *   designDir: string,
 *   designHash: string,
 *   fileCount: number,
 *   files: { path: string, size: number }[],
 *   reviewPath?: string
 * }}
 */
export function computeReviewHash({ cwd, design, run } = {}) {
  const root = resolve(cwd ?? process.cwd());
  const runDir = run ? assertWorkspacePath(root, run, 'run 运行目录') : undefined;
  const designDir = design
    ? assertWorkspacePath(root, design, 'design 设计包目录')
    : runDir
      ? join(runDir, 'design')
      : undefined;
  if (!designDir) throw new Error('缺少 --design 或 --run（--run 时读取 <run>/design）');
  if (!existsSync(designDir)) throw new Error(`设计包目录不存在：${designDir}`);
  const pkg = readDesignPackage(designDir, { cwd: root });
  return {
    cwd: root,
    designDir,
    designHash: pkg.designHash,
    fileCount: pkg.fileCount,
    files: pkg.files,
    reviewPath: runDir ? join(runDir, 'review', 'design-review.json') : undefined,
  };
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
  const { positionals, options } = parsed;
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length > 0) {
    console.error(`错误：未知参数「${positionals.join(' ')}」\n\n${USAGE}`);
    return 1;
  }

  try {
    const result = computeReviewHash({
      cwd: options.cwd,
      design: options.design,
      run: options.run,
    });
    if (options.json) {
      console.log(JSON.stringify({
        cwd: toPosix(result.cwd),
        designDir: pathFor(result.cwd, result.designDir),
        designHash: result.designHash,
        fileCount: result.fileCount,
        files: result.files,
        ...(result.reviewPath ? { reviewPath: pathFor(result.cwd, result.reviewPath) } : {}),
      }, null, 2));
      return 0;
    }
    console.log(`设计包: ${pathFor(result.cwd, result.designDir)}`);
    console.log(`文件数: ${result.fileCount}`);
    console.log(`designHash: ${result.designHash}`);
    if (result.reviewPath) {
      console.log(`评审文件: ${pathFor(result.cwd, result.reviewPath)}`);
      console.log(`  写入 designHash 后用 ui_report 校验；哈希一致只防伪造/过期，不代表评审正确。`);
    }
    return 0;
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
