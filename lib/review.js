/**
 * dsh-ui-restore · 设计评审门（designHash + reviewer）
 *
 * 目标：让「设计评审」从「文件存在」升级成「代码可验证」——
 *
 * - `designPackageHash(designDir)` 对设计包内所有文件按相对路径排序后，
 *   拼接「路径 + 长度 + 字节」做 SHA-256；`review/` 目录不参与，符号链接不跟随，
 *   路径必须位于工作区内（不读工作区外文件）。
 * - `validateDesignReview({ runDir, designDir })` 读取 `<run>/review/design-review.json`，
 *   要求 `verdict` ∈ pass / needs_revision / reject，且 `designHash` 与当前设计包一致；
 *   `reviewer`（sessionId / cwd / at）可选。任何缺失/非法/不匹配都只返回 valid:false，
 *   不抛错——报告要能显示「评审无效」，而不是整体失败。
 *
 * 重要边界：哈希一致只证明评审针对的是当前设计包（防伪造/防过期），
 * **不等于评审正确**。评审质量仍要人看 findings。
 *
 * @module dsh-ui-restore/review
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

import { assertWorkspacePath } from './paths.js';

/** 设计评审 verdict 允许值（与任务契约一致；`blocked` 不是评审结论）。 */
export const DESIGN_REVIEW_VERDICTS = ['pass', 'needs_revision', 'reject'];

/** 评审产物目录名：设计包内的同名目录不参与哈希。 */
export const DESIGN_REVIEW_DIR = 'review';
export const DESIGN_REVIEW_FILE = 'design-review.json';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function firstLine(error) {
  return String(error?.message ?? error ?? '').split('\n')[0];
}

function toPosixPath(value) {
  return String(value).split(sep).join('/');
}

/** 比较函数：按相对路径的码点排序，保证跨平台、跨轮次稳定。 */
function compareByPath(a, b) {
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  return 0;
}

/**
 * 递归收集设计包文件（绝对路径）。
 * - 不跟随符号链接（避免把工作区外文件读进哈希，也避免环）；
 * - 只排除设计包顶层的 `review/`（评审产物不属于设计依据）。
 */
function collectDesignFiles(root) {
  const files = [];
  const walk = (dir, depth) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth === 0 && entry.name === DESIGN_REVIEW_DIR) continue;
        walk(absolute, depth + 1);
      } else if (entry.isFile()) {
        files.push(absolute);
      }
    }
  };
  walk(root, 0);
  return files;
}

/**
 * 读取设计包并计算稳定哈希。
 *
 * @param {string} designDir 设计包目录（相对工作区或工作区内绝对路径）
 * @param {{ cwd?: string }} [options] 工作区根目录（缺省 process.cwd()）
 * @returns {{ dir: string, designHash: string, fileCount: number, files: { path: string, size: number }[] }}
 */
export function readDesignPackage(designDir, options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const dir = assertWorkspacePath(cwd, designDir, 'designDir 设计包目录');
  let stat;
  try {
    stat = statSync(dir);
  } catch (error) {
    throw new Error(`设计包目录不存在或不可读：${dir}（${error.code ?? firstLine(error)}）`);
  }
  if (!stat.isDirectory()) throw new Error(`设计包路径不是目录：${dir}`);

  const files = collectDesignFiles(dir)
    .map((absolute) => {
      const path = toPosixPath(relative(dir, absolute));
      let bytes;
      try {
        bytes = readFileSync(absolute);
      } catch (error) {
        throw new Error(`无法读取设计包文件：${absolute}（${error.code ?? firstLine(error)}）`);
      }
      return { path, size: bytes.length, bytes };
    })
    .sort(compareByPath);

  const hash = createHash('sha256');
  for (const file of files) {
    // 长度前缀 + 路径 + 原始字节：避免「路径/内容边界」拼接歧义。
    hash.update(`${file.path}\n${file.size}\n`, 'utf8');
    hash.update(file.bytes);
    hash.update('\n', 'utf8');
  }

  return {
    dir,
    designHash: hash.digest('hex'),
    fileCount: files.length,
    files: files.map(({ path, size }) => ({ path, size })),
  };
}

/**
 * 设计包哈希（十六进制小写 SHA-256）。
 *
 * @param {string} designDir 设计包目录
 * @param {{ cwd?: string }} [options]
 * @returns {string}
 */
export function designPackageHash(designDir, options = {}) {
  return readDesignPackage(designDir, options).designHash;
}

/**
 * 校验 run 目录里的设计评审文件是否绑定当前设计包。
 *
 * @param {{ runDir: string, designDir?: string, cwd?: string }} params
 * @returns {{
 *   valid: boolean,
 *   reason: string,
 *   designHash?: string,
 *   actualHash?: string,
 *   review?: object,
 *   reviewPath?: string,
 *   verdict?: string,
 *   reviewer?: { sessionId?: string, cwd?: string, at?: string },
 *   reviewedAt?: string,
 *   fileCount?: number
 * }}
 */
export function validateDesignReview({ runDir, designDir, cwd } = {}) {
  const workspace = resolve(cwd ?? process.cwd());
  const result = {
    valid: false,
    reason: '',
    designHash: undefined,
    actualHash: undefined,
    review: undefined,
    reviewPath: undefined,
    verdict: undefined,
    reviewer: undefined,
    reviewedAt: undefined,
    fileCount: 0,
  };

  if (typeof runDir !== 'string' || runDir.trim() === '') {
    result.reason = '缺少 run 目录，无法定位设计评审文件';
    return result;
  }

  let run;
  try {
    run = assertWorkspacePath(workspace, runDir, 'run 运行目录');
  } catch (error) {
    result.reason = firstLine(error);
    return result;
  }

  const reviewPath = join(run, DESIGN_REVIEW_DIR, DESIGN_REVIEW_FILE);
  result.reviewPath = reviewPath;

  let raw;
  try {
    raw = readFileSync(reviewPath, 'utf8');
  } catch (error) {
    result.reason = error?.code === 'ENOENT'
      ? `设计评审文件不存在：${reviewPath}`
      : `无法读取设计评审文件：${reviewPath}（${error.code ?? firstLine(error)}）`;
    return result;
  }

  let review;
  try {
    review = JSON.parse(raw);
  } catch (error) {
    result.reason = `设计评审文件不是合法 JSON：${reviewPath}（${firstLine(error)}）`;
    return result;
  }
  if (!isPlainObject(review)) {
    result.reason = '设计评审文件必须是 JSON 对象';
    return result;
  }
  result.review = review;

  if (typeof review.verdict === 'string' && review.verdict.trim() !== '') {
    result.verdict = review.verdict.trim();
  }

  // verdict：只允许契约里的三种取值；`blocked` 等流程用词不是评审结论。
  if (!DESIGN_REVIEW_VERDICTS.includes(result.verdict)) {
    result.reason = `verdict 必须是 ${DESIGN_REVIEW_VERDICTS.join(' / ')}，实际 ${JSON.stringify(review.verdict)}`;
    return result;
  }

  // reviewer 可选；给了就必须是对象，字段只能是非空字符串（at 还必须是可解析时间）。
  if (review.reviewer !== undefined) {
    if (!isPlainObject(review.reviewer)) {
      result.reason = 'reviewer 必须是对象（sessionId / cwd / at）';
      return result;
    }
    const reviewer = {};
    for (const key of ['sessionId', 'cwd', 'at']) {
      const value = review.reviewer[key];
      if (value === undefined) continue;
      if (typeof value !== 'string' || value.trim() === '') {
        result.reason = `reviewer.${key} 必须是非空字符串`;
        return result;
      }
      reviewer[key] = value.trim();
    }
    if (reviewer.at && Number.isNaN(Date.parse(reviewer.at))) {
      result.reason = `reviewer.at 不是合法时间：${reviewer.at}`;
      return result;
    }
    result.reviewer = reviewer;
    result.reviewedAt = reviewer.at ?? (typeof review.at === 'string' ? review.at : undefined);
  } else if (typeof review.at === 'string' && review.at.trim() !== '') {
    result.reviewedAt = review.at.trim();
  }

  // 当前设计包哈希：设计包被改动一个字节，这里就会对不上。
  let pkg;
  try {
    pkg = readDesignPackage(designDir ?? join(run, 'design'), { cwd: workspace });
  } catch (error) {
    result.reason = `无法计算当前设计包哈希：${firstLine(error)}`;
    return result;
  }
  result.actualHash = pkg.designHash;
  result.fileCount = pkg.fileCount;
  if (pkg.fileCount === 0) {
    result.reason = `设计包目录为空（没有任何设计文件）：${pkg.dir}`;
    return result;
  }

  if (typeof review.designHash !== 'string' || review.designHash.trim() === '') {
    result.reason = '缺少 designHash：先运行 node scripts/review-hash.mjs --run <run>，把输出哈希写进评审文件';
    return result;
  }
  result.designHash = review.designHash.trim();
  if (result.designHash !== result.actualHash) {
    result.reason = [
      '设计包哈希不匹配：',
      `评审记录 ${result.designHash}，当前设计包 ${result.actualHash}。`,
      '设计包在评审后被改动，或评审针对的是另一版；请重新评审并写入新的 designHash。',
    ].join('');
    return result;
  }

  result.valid = true;
  result.reason = '';
  return result;
}
