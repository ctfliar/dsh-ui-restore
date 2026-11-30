/**
 * dsh-ui-restore · 基线管理
 *
 * 「和上次比」是 UI 回归里最常用的动作：先把一次验收通过的截图存成基线，
 * 之后每轮截图都与基线做像素 diff。基线不是设计稿：设计图 diff 回答「像不像
 * 设计」，基线 diff 回答「有没有把已经做对的地方改坏」。
 *
 * 目录约定（全部位于 run 目录内，所有路径都经过 assertWorkspacePath）：
 *
 *   <run>/baseline/<id>/
 *     shot.png              基线截图
 *     meta.json             基线元数据（哈希、视口、档案哈希、合格线、备注）
 *     design.png            可选：保存基线时一并归档的设计稿
 *     compare.json          最近一次 compare 的结果
 *     compare-diff.png      差异热力图
 *     compare-side-by-side.png  基线 | 当前 左右对照
 *     history/<stamp>/      重新 save 时旧基线文件的副本（只复制，不删除）
 *
 * 不删除旧基线：同一 id 再次 save 前，先把当前基线文件复制到 history/<stamp>/，
 * 再覆盖 shot.png / meta.json。旧 compare.json 会保留，但报告只在
 * compare.baselineShotSha256 与 meta.shotSha256 一致时才采信它；重新 compare
 * 会覆盖成最新结果。
 *
 * @module dsh-ui-restore/baseline
 */
import {
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

import { diffImages } from './diff.js';
import { readImageSize } from './image.js';
import {
  TOOL_NAME,
  TOOL_VERSION,
  assertFile,
  assertWorkspacePath,
  ensureDir,
  isWithinWorkspace,
  readJsonFile,
  readMeta,
  relOrAbs,
  sha256Buffer,
  sha256File,
  stamp,
  toPosix,
  writeJsonFile,
} from './paths.js';

export const BASELINE_SCHEMA_VERSION = 1;
export const BASELINE_DIRNAME = 'baseline';
export const DEFAULT_BASELINE_THRESHOLD = 0.95;
export const DEFAULT_BASELINE_TOLERANCE = 24;

/** 基线 id 会直接作为目录名：只允许字母数字开头的安全片段。 */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 重新 save 时归档的已知文件；history/ 目录本身不递归复制。 */
const ARCHIVE_FILES = [
  'shot.png',
  'design.png',
  'design.jpg',
  'design.jpeg',
  'meta.json',
  'compare.json',
  'compare-diff.png',
  'compare-side-by-side.png',
];

/** locale 没带 baselineStale 时的英文兜底（正常报告走 locale/zh.json 与 en.json）。 */
const DEFAULT_STALE_WARNING = 'Baseline "{name}": compare.json is stale after the baseline was re-saved; the report ignored it. Rerun baseline compare.';

function formatTemplate(template, values = {}) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

/** 校验基线 id（目录名），返回去空白后的值。 */
export function assertBaselineName(name) {
  const value = typeof name === 'string' ? name.trim() : '';
  if (value === '') throw new Error('基线名不能为空（--name <id>）');
  if (!NAME_PATTERN.test(value)) {
    throw new Error(`基线名不合法：${JSON.stringify(value)}\n只允许字母/数字开头，后续可含字母、数字、点、下划线、短横线，最长 64 字符。`);
  }
  return value;
}

/** <run>/baseline */
export function baselineRoot(runDir) {
  return join(runDir, BASELINE_DIRNAME);
}

/** <run>/baseline/<id> */
export function baselineDir(runDir, name) {
  return join(baselineRoot(runDir), assertBaselineName(name));
}

function finiteNumber(value) {
  return Number.isFinite(Number(value)) ? Number(value) : undefined;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

/** 档案内容（规范化 JSON）的 SHA-256；用于确认基线与当前档案是同一套。 */
export function profileHashOf(profile) {
  if (!profile || typeof profile !== 'object') return null;
  return sha256Buffer(Buffer.from(JSON.stringify(stableValue(profile)), 'utf8'));
}

/** 读取图片尺寸；失败时给出带文件名的错误。 */
function imageInfo(file, label) {
  try {
    const size = readImageSize(readFileSync(file));
    return { width: size.width, height: size.height, format: size.format };
  } catch (error) {
    throw new Error(`${label}不是可用的 PNG/JPEG：${file}（${error.message}）`);
  }
}

/** 视口：优先 run meta（ui_capture 写入），否则退化为截图像素尺寸。 */
function resolveViewport(meta, shotSize) {
  const viewport = meta?.viewport;
  if (viewport && finiteNumber(viewport.width) !== undefined && finiteNumber(viewport.height) !== undefined) {
    return {
      width: finiteNumber(viewport.width),
      height: finiteNumber(viewport.height),
      dpr: finiteNumber(viewport.dpr) ?? 1,
      source: 'run.meta',
    };
  }
  return {
    width: shotSize.width,
    height: shotSize.height,
    dpr: 1,
    source: 'shot-pixels',
  };
}

/** 合格线只从 run 元数据 / 档案取；基线保存时冻结，compare 时沿用。 */
function resolveThreshold(meta) {
  const profileScore = finiteNumber(meta?.profile?.thresholds?.score);
  if (profileScore !== undefined) {
    return { threshold: profileScore, source: `profile:${meta.profile?.id ?? 'unknown'}.thresholds.score` };
  }
  const metaScore = finiteNumber(meta?.thresholds?.score);
  if (metaScore !== undefined) return { threshold: metaScore, source: 'run.meta.thresholds.score' };
  return { threshold: DEFAULT_BASELINE_THRESHOLD, source: `default.${DEFAULT_BASELINE_THRESHOLD}` };
}

function resolveTolerance(meta) {
  return finiteNumber(meta?.thresholds?.effective?.tolerance) ?? DEFAULT_BASELINE_TOLERANCE;
}

function uniqueDir(base) {
  let candidate = base;
  let index = 2;
  while (existsSync(candidate)) {
    candidate = `${base}-${index}`;
    index += 1;
  }
  return candidate;
}

/** 把当前基线文件复制到 history/<stamp>/；没有可归档文件时返回 undefined。 */
function archiveExistingBaseline(baselinePath) {
  const files = ARCHIVE_FILES.filter((name) => existsSync(join(baselinePath, name)));
  if (files.length === 0) return undefined;
  const dir = uniqueDir(join(baselinePath, 'history', stamp()));
  ensureDir(dir);
  for (const file of files) {
    copyFileSync(join(baselinePath, file), join(dir, file));
  }
  return { dir, files };
}

/**
 * 保存基线：复制截图（可选设计稿），写 meta.json。
 * 同一 id 已存在时先把旧文件复制到 history/<stamp>/，不删除任何旧文件。
 *
 * @param {{
 *   cwd?: string, run: string, name: string, shot: string, design?: string, note?: string
 * }} options
 * @returns {{
 *   name: string, dir: string, shotPath: string, metaPath: string, meta: object,
 *   historyDir?: string, archivedFiles?: string[]
 * }}
 */
export function saveBaseline(options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const name = assertBaselineName(options.name);
  const runDir = ensureDir(assertWorkspacePath(cwd, options.run, 'run 运行目录'));
  const shotPath = assertWorkspacePath(cwd, options.shot, 'shot 截图路径');
  assertFile(shotPath, 'shot 截图');
  const dir = baselineDir(runDir, name);
  ensureDir(dir);

  const designPath = options.design
    ? assertWorkspacePath(cwd, options.design, 'design 设计稿路径')
    : undefined;
  if (designPath) assertFile(designPath, 'design 设计稿');

  const meta = readMeta(runDir);
  const previousMetaPath = join(dir, 'meta.json');
  // 旧 meta 损坏也不能阻止重新保存：归档会原样保留它，新 meta 覆盖当前文件。
  let previousMeta;
  if (existsSync(previousMetaPath)) {
    try {
      previousMeta = readJsonFile(previousMetaPath, '基线元数据');
    } catch {
      previousMeta = undefined;
    }
  }
  // 先验证新截图/设计稿可读，再归档旧基线；避免输入非法时留下无意义的历史副本。
  const shotSize = imageInfo(shotPath, 'shot 截图');
  const archived = archiveExistingBaseline(dir);

  const targetShot = join(dir, 'shot.png');
  copyFileSync(shotPath, targetShot);
  const shotSha256 = sha256File(targetShot);

  let designRecord;
  if (designPath) {
    const rawExt = extname(designPath).toLowerCase();
    const ext = rawExt === '.jpg' || rawExt === '.jpeg' ? '.jpg' : rawExt === '.png' ? '.png' : rawExt || '.png';
    const fileName = `design${ext}`;
    copyFileSync(designPath, join(dir, fileName));
    designRecord = {
      path: fileName,
      sha256: sha256File(designPath),
      sourcePath: relOrAbs(cwd, designPath),
    };
  }

  const { threshold, source: thresholdSource } = resolveThreshold(meta);
  const tolerance = resolveTolerance(meta);
  const profile = meta?.profile && typeof meta.profile === 'object' ? meta.profile : undefined;
  const history = Array.isArray(previousMeta?.history) ? [...previousMeta.history] : [];
  if (archived) {
    history.push({
      at: new Date().toISOString(),
      dir: toPosix(relative(dir, archived.dir)),
      shotSha256: typeof previousMeta?.shotSha256 === 'string' ? previousMeta.shotSha256 : null,
    });
  }

  const record = {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    tool: TOOL_NAME,
    version: TOOL_VERSION,
    name,
    createdAt: new Date().toISOString(),
    shot: 'shot.png',
    shotSha256,
    shotSize: { width: shotSize.width, height: shotSize.height },
    viewport: resolveViewport(meta, shotSize),
    profileHash: profile ? profileHashOf(profile) : null,
    profileId: profile?.id ?? null,
    threshold,
    thresholdSource,
    tolerance,
    note: typeof options.note === 'string' ? options.note : '',
    design: designRecord ?? null,
    designPath: designRecord?.path ?? null,
    designSha256: designRecord?.sha256 ?? null,
    history,
  };
  const metaPath = writeJsonFile(previousMetaPath, record);

  return {
    name,
    dir,
    shotPath: targetShot,
    metaPath,
    meta: record,
    ...(archived ? { historyDir: archived.dir, archivedFiles: archived.files } : {}),
  };
}

/** 从 run meta 取当前视口，供 compare 的 deltas 使用。 */
function currentViewport(runDir, shotSize, fallbackViewport) {
  const meta = readMeta(runDir);
  if (meta?.viewport && finiteNumber(meta.viewport.width) !== undefined && finiteNumber(meta.viewport.height) !== undefined) {
    return resolveViewport(meta, shotSize);
  }
  return fallbackViewport ?? resolveViewport(meta, shotSize);
}

function deltaOf(current, baseline) {
  if (current === undefined || current === null || baseline === undefined || baseline === null) return null;
  if (!Number.isFinite(Number(current)) || !Number.isFinite(Number(baseline))) return null;
  return Number((Number(current) - Number(baseline)).toFixed(4));
}

/**
 * 与基线比较：读基线截图，用 lib/diff.js 做像素 diff，写 compare.json 与两张图。
 *
 * @param {{ cwd?: string, run: string, name: string, shot: string }} options
 * @returns {{
 *   name: string, dir: string, comparePath: string, compare: object,
 *   heatmapPath: string, sideBySidePath: string, pass: boolean
 * }}
 */
export function compareBaseline(options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const runDir = assertWorkspacePath(cwd, options.run, 'run 运行目录');
  if (!existsSync(runDir)) throw new Error(`run 目录不存在：${runDir}`);
  const name = assertBaselineName(options.name);
  const dir = baselineDir(runDir, name);
  const metaPath = join(dir, 'meta.json');
  assertFile(metaPath, '基线元数据');
  const meta = readJsonFile(metaPath, '基线元数据');

  const shotRel = typeof meta.shot === 'string' && meta.shot !== '' ? meta.shot : 'shot.png';
  const baselineShot = resolve(dir, shotRel);
  if (!isWithinWorkspace(dir, baselineShot)) {
    throw new Error(`基线元数据里的截图路径越出基线目录：${shotRel}`);
  }
  assertFile(baselineShot, '基线截图');

  const shotPath = assertWorkspacePath(cwd, options.shot, 'shot 截图路径');
  assertFile(shotPath, 'shot 截图');
  const shotSize = imageInfo(shotPath, 'shot 截图');
  const shotSha256 = sha256File(shotPath);

  const baselineShotSize = meta.shotSize ?? (() => {
    const size = imageInfo(baselineShot, '基线截图');
    return { width: size.width, height: size.height };
  })();
  const baselineViewport = meta.viewport
    && finiteNumber(meta.viewport.width) !== undefined
    && finiteNumber(meta.viewport.height) !== undefined
    ? {
      width: finiteNumber(meta.viewport.width),
      height: finiteNumber(meta.viewport.height),
      dpr: finiteNumber(meta.viewport.dpr) ?? 1,
      source: meta.viewport.source ?? 'run.meta',
    }
    : null;
  const viewport = currentViewport(runDir, shotSize, baselineViewport);
  const threshold = finiteNumber(meta.threshold) ?? DEFAULT_BASELINE_THRESHOLD;
  const tolerance = finiteNumber(meta.tolerance) ?? DEFAULT_BASELINE_TOLERANCE;

  const comparePath = join(dir, 'compare.json');
  let previous;
  if (existsSync(comparePath)) {
    try {
      previous = readJsonFile(comparePath, '基线对比结果');
    } catch {
      previous = undefined;
    }
  }
  const previousMatchesBaseline = previous
    && (typeof previous.baselineShotSha256 !== 'string'
      || previous.baselineShotSha256 === meta.shotSha256);

  const startedAt = Date.now();
  const createdAt = new Date(startedAt).toISOString();
  const result = diffImages(readFileSync(baselineShot), readFileSync(shotPath), {
    tolerance,
    threshold: 1 - threshold,
  });
  const timings = { diff: { ms: Math.max(0, Number((Date.now() - startedAt).toFixed(2))), at: createdAt } };

  const heatmapName = 'compare-diff.png';
  const sideByName = 'compare-side-by-side.png';
  writeFileSync(join(dir, heatmapName), result.diffPng);
  writeFileSync(join(dir, sideByName), result.sideBySidePng);

  const compare = {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    tool: TOOL_NAME,
    version: TOOL_VERSION,
    name,
    createdAt,
    baseline: {
      createdAt: meta.createdAt ?? null,
      shotSha256: meta.shotSha256 ?? null,
      viewport: meta.viewport ?? null,
      threshold,
      thresholdSource: meta.thresholdSource ?? null,
    },
    baselineShotSha256: meta.shotSha256 ?? null,
    shot: {
      path: relOrAbs(cwd, shotPath),
      sha256: shotSha256,
      size: { width: shotSize.width, height: shotSize.height },
      viewport,
    },
    shotSha256,
    score: result.score,
    pass: result.pass,
    threshold,
    diffRatio: result.diffRatio,
    mismatchPixels: result.mismatchPixels,
    totalPixels: result.totalPixels,
    regions: result.regions,
    droppedRegions: result.droppedRegions,
    scale: result.scale,
    sizeMismatch: result.sizeMismatch,
    tolerance,
    deltas: {
      score: previousMatchesBaseline ? deltaOf(result.score, previous.score) : null,
      diffRatio: previousMatchesBaseline ? deltaOf(result.diffRatio, previous.diffRatio) : null,
      viewport: baselineViewport
        ? {
          baseline: baselineViewport,
          current: viewport,
          width: deltaOf(viewport.width, baselineViewport.width),
          height: deltaOf(viewport.height, baselineViewport.height),
          dpr: deltaOf(viewport.dpr, baselineViewport.dpr),
        }
        : null,
      shotSize: baselineShotSize
        ? {
          baseline: { width: baselineShotSize.width, height: baselineShotSize.height },
          current: { width: shotSize.width, height: shotSize.height },
          width: deltaOf(shotSize.width, baselineShotSize.width),
          height: deltaOf(shotSize.height, baselineShotSize.height),
        }
        : null,
    },
    previous: previousMatchesBaseline
      ? { createdAt: previous.createdAt ?? null, score: previous.score ?? null, pass: previous.pass ?? null }
      : null,
    timings,
    artifacts: { heatmap: heatmapName, sideBySide: sideByName },
  };
  writeJsonFile(comparePath, compare);

  return {
    name,
    dir,
    comparePath,
    compare,
    heatmapPath: join(dir, heatmapName),
    sideBySidePath: join(dir, sideByName),
    pass: compare.pass === true,
  };
}

/**
 * 列出 run 里的基线。
 * compare 只有在 baselineShotSha256 与当前 meta.shotSha256 一致时才算 current；
 * 基线重新 save 后旧 compare 会标成 stale（不删除，重新 compare 即覆盖）。
 *
 * @param {{ cwd?: string, run: string }} options
 * @returns {Array<object>}
 */
export function listBaselines(options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const runDir = assertWorkspacePath(cwd, options.run, 'run 运行目录');
  const root = baselineRoot(runDir);
  if (!existsSync(root)) return [];
  const entries = [];
  for (const dirent of readdirSync(root, { withFileTypes: true })) {
    if (!dirent.isDirectory() || !NAME_PATTERN.test(dirent.name)) continue;
    const dir = join(root, dirent.name);
    const metaPath = join(dir, 'meta.json');
    if (!existsSync(metaPath)) continue;
    let meta;
    try {
      meta = readJsonFile(metaPath, '基线元数据');
    } catch {
      continue;
    }
    const comparePath = join(dir, 'compare.json');
    let compare;
    let compareState = 'missing';
    let compareError;
    if (existsSync(comparePath)) {
      try {
        compare = readJsonFile(comparePath, '基线对比结果');
        const currentHash = typeof meta.shotSha256 === 'string' ? meta.shotSha256 : undefined;
        const compareHash = typeof compare.baselineShotSha256 === 'string' ? compare.baselineShotSha256 : undefined;
        compareState = !currentHash || !compareHash || currentHash === compareHash ? 'current' : 'stale';
      } catch (error) {
        compareState = 'invalid';
        compareError = error.message;
      }
    }
    entries.push({
      name: typeof meta.name === 'string' && meta.name !== '' ? meta.name : dirent.name,
      dir,
      createdAt: meta.createdAt ?? null,
      note: typeof meta.note === 'string' ? meta.note : '',
      shotSha256: meta.shotSha256 ?? null,
      viewport: meta.viewport ?? null,
      profileHash: meta.profileHash ?? null,
      threshold: finiteNumber(meta.threshold) ?? DEFAULT_BASELINE_THRESHOLD,
      compareState,
      ...(compareError ? { compareError } : {}),
      compareAt: compare?.createdAt ?? null,
      score: compareState === 'current' && Number.isFinite(Number(compare?.score)) ? Number(compare.score) : null,
      pass: compareState === 'current' && typeof compare?.pass === 'boolean' ? compare.pass : null,
      diffRatio: compareState === 'current' && Number.isFinite(Number(compare?.diffRatio))
        ? Number(compare.diffRatio)
        : null,
      deltaScore: compareState === 'current' && compare?.deltas && Number.isFinite(Number(compare.deltas.score))
        ? Number(compare.deltas.score)
        : null,
    });
  }
  entries.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || a.name.localeCompare(b.name));
  return entries;
}

/**
 * 报告用：发现 <run>/baseline/<id>/compare.json 并把可采信的对比结果整理成段数据。
 * - 基线被重新 save 后（哈希不一致）的旧 compare 视为 stale，不进入报告，并给出告警；
 * - 损坏的 meta/compare 只告警，不影响报告生成。
 *
 * @param {string} runDir 已解析的 run 目录
 * @param {{ locale?: object }} [options] 报告 locale（与报告其余告警使用同一套文案）
 * @returns {{ entries: object[], warnings: string[] }}
 */
export function discoverBaselineCompares(runDir, options = {}) {
  const entries = [];
  const warnings = [];
  const staleTemplate = options?.locale?.labels?.baselineStale ?? DEFAULT_STALE_WARNING;
  const root = baselineRoot(runDir);
  if (!existsSync(root)) return { entries, warnings };
  let dirents;
  try {
    dirents = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    warnings.push(`baseline: cannot list ${root}: ${error.message}`);
    return { entries, warnings };
  }
  for (const dirent of dirents) {
    if (!dirent.isDirectory() || !NAME_PATTERN.test(dirent.name)) continue;
    const dir = join(root, dirent.name);
    const metaPath = join(dir, 'meta.json');
    const comparePath = join(dir, 'compare.json');
    if (!existsSync(metaPath) || !existsSync(comparePath)) continue;
    try {
      const meta = readJsonFile(metaPath, '基线元数据');
      const compare = readJsonFile(comparePath, '基线对比结果');
      const currentHash = typeof meta.shotSha256 === 'string' ? meta.shotSha256 : undefined;
      const compareHash = typeof compare.baselineShotSha256 === 'string' ? compare.baselineShotSha256 : undefined;
      if (currentHash && compareHash && currentHash !== compareHash) {
        warnings.push(formatTemplate(staleTemplate, { name: dirent.name }));
        continue;
      }
      entries.push({
        name: typeof meta.name === 'string' && meta.name !== '' ? meta.name : dirent.name,
        baselineCreatedAt: meta.createdAt ?? null,
        compareAt: compare.createdAt ?? null,
        score: Number.isFinite(Number(compare.score)) ? Number(compare.score) : null,
        pass: typeof compare.pass === 'boolean' ? compare.pass : null,
        threshold: Number.isFinite(Number(compare.threshold)) ? Number(compare.threshold) : finiteNumber(meta.threshold) ?? null,
        diffRatio: Number.isFinite(Number(compare.diffRatio)) ? Number(compare.diffRatio) : null,
        deltaScore: compare?.deltas && Number.isFinite(Number(compare.deltas.score))
          ? Number(compare.deltas.score)
          : null,
      });
    } catch (error) {
      warnings.push(`baseline "${dirent.name}": cannot read meta.json/compare.json: ${error.message}`);
    }
  }
  entries.sort((a, b) => String(a.baselineCreatedAt ?? '').localeCompare(String(b.baselineCreatedAt ?? '')) || a.name.localeCompare(b.name));
  return { entries, warnings };
}
