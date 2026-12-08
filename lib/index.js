/**
 * dsh-ui-restore · DeepSeek Harness 插件入口
 *
 * 注册四个 Host 工具，构成「实现 → 截图 → 量化验收 → 报告」的闭环：
 *
 * - ui_capture  用 playwright-core 起浏览器截图（chromium → chrome → msedge）
 * - ui_diff     设计稿 vs 截图：等比对齐 + 逐像素 + 差异区域 + 热力图
 * - ui_probe    样式探针：无 expected 做体检；有 expected 按 ui-spec 逐属性比对
 * - ui_report   产出 report.md 与单文件 report.html（无外链、无 CDN、无 JS），
 *               并额外生成自包含 report.inline.html（图片 data URI 内联，供预览器/HTTP 场景）
 *
 * 插件不连接任何 MCP、不访问外部服务；工具只返回本地文件路径，图片由模型用
 * read_image 自行查看。
 *
 * @module dsh-ui-restore
 */
import Schema from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { capturePage } from './browser.js';
import { diffImages, readPngSize } from './diff.js';
import { runProbe } from './probe.js';
import { readSpecSource } from './spec.js';
import { DEFAULT_PROFILE, loadProfile, primaryDevice } from './profile.js';
import { buildReport } from './report.js';
import { analyzeStyle, compareStyleAnalyses } from './style.js';
import { registerBundledSkill } from './skill.js';
import {
  TOOL_VERSION,
  appendHistory,
  assertFile,
  assertWorkspacePath,
  defaultRunDir,
  ensureDir,
  mergeMeta,
  profileSummary,
  readMeta,
  resolveRunDir,
  sha256Buffer,
  sha256File,
  writeJsonFile,
} from './paths.js';

export const name = 'ui-restore';
export const inject = ['tools'];

const DEFAULT_CONFIG = {
  runRoot: 'output/ui-restore',
  profileDir: 'ui-restore-profiles',
  channels: ['chromium', 'chrome', 'msedge'],
  navigationTimeoutMs: 30000,
  launchTimeoutMs: 30000,
  settleMs: 250,
  tolerance: 24,
  locale: 'zh',
  freezeAnimations: true,
  reportTitle: undefined,
};

export const Config = Schema.object({
  runRoot: Schema.string().default(DEFAULT_CONFIG.runRoot).description('运行产物目录（相对工作区）'),
  profileDir: Schema.string().default(DEFAULT_CONFIG.profileDir).description('项目档案目录（相对工作区）'),
  channels: Schema.array(Schema.string()).default(DEFAULT_CONFIG.channels).description('浏览器 channel 尝试顺序'),
  executablePath: Schema.string().description('浏览器二进制绝对路径（优先于 channel）'),
  navigationTimeoutMs: Schema.number().default(DEFAULT_CONFIG.navigationTimeoutMs),
  launchTimeoutMs: Schema.number().default(DEFAULT_CONFIG.launchTimeoutMs),
  settleMs: Schema.number().default(DEFAULT_CONFIG.settleMs),
  tolerance: Schema.number().default(DEFAULT_CONFIG.tolerance).description('ui_diff 默认像素容差（0-255）'),
  locale: Schema.string().default(DEFAULT_CONFIG.locale).description('报告语言：zh | en'),
  freezeAnimations: Schema.boolean().default(DEFAULT_CONFIG.freezeAnimations),
  reportTitle: Schema.string().description('报告标题'),
});

function normalizeConfig(raw) {
  const config = { ...DEFAULT_CONFIG, ...raw };
  config.channels = Array.isArray(config.channels) && config.channels.length > 0
    ? config.channels.filter((channel) => typeof channel === 'string' && channel !== '')
    : [...DEFAULT_CONFIG.channels];
  if (config.channels.length === 0) config.channels = [...DEFAULT_CONFIG.channels];
  return config;
}

function textRender(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

function workspaceCwd(exec) {
  return exec?.agent?.session?.header?.cwd ?? process.cwd();
}

function loadProfileSafe(source, { cwd, profileDir }) {
  if (!source) return null;
  return loadProfile(source, { cwd, profileDir });
}

function profileMode(profileResult) {
  const kind = profileResult?.profile?.designSource?.kind;
  return kind && kind !== 'none' ? 'design' : 'none';
}

function viewportOf(args, device) {
  return {
    width: Number.isFinite(args.width) ? args.width : device.width,
    height: Number.isFinite(args.height) ? args.height : device.height,
    dpr: Number.isFinite(args.dpr) && args.dpr > 0 ? args.dpr : device.dpr ?? 1,
  };
}

/** 约定：run 目录里的产物存相对文件名，外部路径存绝对路径。 */
function artifactPath(runDir, file) {
  if (!runDir) return file;
  const absolute = resolve(file);
  return dirname(absolute) === resolve(runDir) ? basename(absolute) : absolute;
}

function sizeOfFile(file) {
  if (!file || !existsSync(file)) return undefined;
  try {
    const size = readPngSize(readFileSync(file));
    return { width: size.width, height: size.height };
  } catch {
    return undefined;
  }
}

/**
 * 几何断言可见性：按 spec 里声明的 expect 统计检查数，再叠加 probe 收上来的失败项。
 * 只用于 ui_probe 的工具返回摘要；probe.json 结构不变，判定语义也不变。
 */
function geometrySummary(spec, result) {
  const failures = (Array.isArray(result?.geometry) ? result.geometry : []).map((item) => ({
    selector: item.selector,
    ...(item.label ? { label: item.label } : {}),
    check: item.check,
    expected: item.expected,
    actual: item.actual,
    reason: item.reason,
  }));
  const missed = new Set((result?.selectorMisses ?? []).map((entry) => entry.selector));
  let checked = 0;
  for (const element of spec?.elements ?? []) {
    if (missed.has(element.selector)) continue;
    const expect = element?.expect;
    if (!expect || typeof expect !== 'object') continue;
    if (expect.bbox) checked += 1;
    if (expect.withinViewport === true) checked += 1;
    if (expect.noOverlap) checked += Array.isArray(expect.noOverlap) ? expect.noOverlap.length : 1;
    if (expect.notClipped === true) checked += 1;
    if (expect.visible === true) checked += 1;
  }
  return { checked, failed: failures.length, failures };
}

/**
 * 证据身份：记录「谁（会话）在什么时间（工具调用）验了哪两张图（SHA-256）」。
 * 只读取 exec 上已有的公开身份，不访问任何外部服务。
 */
function sessionIdentity(exec, cwd) {
  const session = exec?.agent?.session;
  return {
    cwd: resolve(cwd ?? process.cwd()),
    sessionId: String(exec?.agent?.id ?? session?.header?.id ?? session?.id ?? ''),
    callId: exec?.callId ? String(exec.callId) : '',
  };
}

function buildEvidence(exec, cwd, startedAt, inputs = {}) {
  const identity = sessionIdentity(exec, cwd);
  const evidence = {
    session: { cwd: identity.cwd, id: identity.sessionId },
    call: {
      id: identity.callId,
      startedAt,
      finishedAt: new Date().toISOString(),
    },
    tool: { name, version: TOOL_VERSION },
  };
  const entries = {};
  for (const [key, entry] of Object.entries(inputs)) {
    if (!entry || typeof entry !== 'object') continue;
    const normalized = {};
    if (typeof entry.path === 'string' && entry.path !== '') normalized.path = entry.path;
    if (typeof entry.sha256 === 'string' && entry.sha256 !== '') normalized.sha256 = entry.sha256;
    if (entry.size !== undefined) normalized.size = entry.size;
    if (Object.keys(normalized).length > 0) entries[key] = normalized;
  }
  if (Object.keys(entries).length > 0) evidence.inputs = entries;
  return evidence;
}

/** 阈值/容差锁死：只从档案与插件配置取，调用参数一律忽略并留证。 */
function lockedThresholds(profileResult, args, config) {  const warnings = [];
  const profileScore = Number.isFinite(profileResult?.profile?.thresholds?.score)
    ? Number(profileResult.profile.thresholds.score)
    : Number(DEFAULT_PROFILE.thresholds.score);
  const threshold = Number((1 - profileScore).toFixed(4));
  const tolerance = Number.isFinite(config.tolerance) ? Number(config.tolerance) : 24;
  const declared = {
    threshold: Number.isFinite(args?.threshold) ? Number(args.threshold) : null,
    tolerance: Number.isFinite(args?.tolerance) ? Number(args.tolerance) : null,
  };
  if (declared.threshold !== null) {
    warnings.push(
      `ui_diff 忽略调用参数 threshold=${declared.threshold}：判定阈值只从档案取（effective=${threshold} = 1 - thresholds.score ${profileScore}）。`,
    );
  }
  if (declared.tolerance !== null) {
    warnings.push(
      `ui_diff 忽略调用参数 tolerance=${declared.tolerance}：像素容差只从插件配置取（effective=${tolerance}）。`,
    );
  }
  return {
    score: profileScore,
    threshold,
    tolerance,
    declared,
    effective: { score: profileScore, threshold, tolerance },
    source: {
      score: profileResult?.profile ? `profile:${profileResult.profile.id}.thresholds.score` : 'profile:default.thresholds.score',
      threshold: profileResult?.profile ? `profile:${profileResult.profile.id}.thresholds.score` : 'profile:default.thresholds.score',
      tolerance: 'config.tolerance',
    },
    warnings,
  };
}

/** 工具入口计时：返回从此刻开始的高精度时钟。 */
function startClock() {
  return { at: new Date().toISOString(), hr: process.hrtime.bigint() };
}

/** 毫秒（保留 2 位小数），只作观测，不参与任何判定。 */
function clockMs(clock) {
  return Math.max(0, Number((Number(process.hrtime.bigint() - clock.hr) / 1e6).toFixed(2)));
}

function timingOf(clock) {
  return { ms: clockMs(clock), at: clock.at };
}

/** 把某段耗时合并进 run 元数据；没有 run 目录时返回 undefined（不写）。 */
function mergeTimings(runDir, tool, timing) {
  if (!runDir) return undefined;
  return { ...readMeta(runDir).timings, [tool]: timing };
}

/** 风格基线：只在无 design 时使用；非法路径 warning 并忽略，不阻断像素路径。 */
function resolveStyleBaseline(profileResult, cwd, warnings) {
  const raw = profileResult?.profile?.styleBaseline;
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  try {
    const absolute = assertWorkspacePath(cwd, raw, 'styleBaseline 风格基线路径');
    assertFile(absolute, '风格基线');
    return absolute;
  } catch (error) {
    warnings.push(`已忽略档案 styleBaseline「${raw}」：${String(error.message).split('\n')[0]}`);
    return undefined;
  }
}

/**
 * 同一 run 目录复跑时同步风格证据字段。mergeMeta 只做浅合并、无法删除键：
 * - style=false：清掉上一轮遗留的 style；
 * - style=true：清掉上一轮遗留的 styleSkipped（否则报告会误以为本轮也跳过了风格指标）。
 * diff.json 每次整文件覆盖，天然不含旧字段，无需处理。
 */
function syncMetaStyleState(runDir, styleEnabled) {
  const meta = readMeta(runDir);
  const staleKey = styleEnabled ? 'styleSkipped' : 'style';
  if (!Object.prototype.hasOwnProperty.call(meta, staleKey)) return;
  const next = { ...meta, updatedAt: new Date().toISOString() };
  delete next[staleKey];
  writeJsonFile(join(runDir, 'meta.json'), next);
}


/** 可选日志：ctx.logger 不存在或调用失败时完全静默，绝不影响工具挂载。 */
function pluginLogger(ctx) {
  const raw = ctx?.logger;
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'object' && typeof raw !== 'function') return undefined;
  const write = (level, message) => {
    try {
      if (typeof raw?.[level] === 'function') {
        raw[level](message);
        return;
      }
      if (typeof raw === 'function' && level === 'info') raw(message);
    } catch {
      // 日志失败不能影响插件启动或工具执行。
    }
  };
  return {
    info: (message) => write('info', message),
    warn: (message) => write('warn', message),
    debug: (message) => write('debug', message),
  };
}

const REGION_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    index: { type: 'integer', required: true },
    x: { type: 'integer', required: true },
    y: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    pixels: { type: 'integer', required: true },
    ratio: { type: 'number', required: true },
    severity: { type: 'string', required: true },
  },
});

const SIZE_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
  },
});

const VIEWPORT_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    width: { type: 'number', required: true },
    height: { type: 'number', required: true },
    dpr: { type: 'number', required: true },
  },
});

const CHECK_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    selector: { type: 'string', required: true },
    label: { type: 'string' },
    property: { type: 'string', required: true },
    expected: { type: 'string', required: true },
    actual: { type: 'string', required: true },
    delta: { type: 'number', required: true },
    deltaText: { type: 'string' },
    severity: { type: 'string', required: true },
    pass: { type: 'boolean', required: true },
  },
});

const ISSUE_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true },
    severity: { type: 'string', required: true },
    selector: { type: 'string', required: true },
    detail: { type: 'string', required: true },
  },
});

const MISS_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    selector: { type: 'string', required: true },
    label: { type: 'string' },
    invalid: { type: 'boolean' },
  },
});

const GEOMETRY_FAILURE_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    selector: { type: 'string', required: true },
    label: { type: 'string' },
    check: { type: 'string', required: true },
    expected: { type: 'string' },
    actual: { type: 'string' },
    reason: { type: 'string' },
  },
});

const GEOMETRY_SUMMARY_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    checked: { type: 'integer', required: true },
    failed: { type: 'integer', required: true },
    failures: { type: 'array', items: GEOMETRY_FAILURE_SCHEMA() },
  },
});

const REVIEW_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    valid: { type: 'boolean', required: true },
    reason: { type: 'string', required: true },
    verdict: { type: 'string' },
    designHash: { type: 'string' },
    actualHash: { type: 'string' },
    reviewer: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string' },
        cwd: { type: 'string' },
        at: { type: 'string' },
      },
    },
    reviewedAt: { type: 'string' },
    reviewPath: { type: 'string' },
    fileCount: { type: 'integer' },
    findings: { type: 'integer' },
  },
});

const PAIR_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    value: { type: 'string', required: true },
    count: { type: 'integer', required: true },
  },
});

const STYLE_PALETTE_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    color: { type: 'string', required: true },
    ratio: { type: 'number', required: true },
  },
});

const STYLE_BBOX_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    x: { type: 'integer', required: true },
    y: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    ratio: { type: 'number', required: true },
  },
});

const STYLE_ANALYSIS_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    background: { ...STYLE_PALETTE_SCHEMA(), required: true },
    palette: { type: 'array', required: true, items: STYLE_PALETTE_SCHEMA() },
    contentPalette: { type: 'array', required: true, items: STYLE_PALETTE_SCHEMA() },
    colorCount: { type: 'integer', required: true },
    meanLuma: { type: 'number', required: true },
    meanSat: { type: 'number', required: true },
    flatRatio: { type: 'number', required: true },
    edgeDensity: { type: 'number', required: true },
    fillRatio: { type: 'number', required: true },
    bbox: { ...STYLE_BBOX_SCHEMA(), required: true },
  },
});

const STYLE_DELTAS_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    paletteDistance: { type: 'number', required: true },
    luma: { type: 'number', required: true },
    sat: { type: 'number', required: true },
    edgeDensity: { type: 'number', required: true },
    fillRatio: { type: 'number', required: true },
  },
});

const STYLE_SCHEMA = () => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    score: { type: 'number', required: true },
    deltas: { ...STYLE_DELTAS_SCHEMA(), required: true },
    notes: { type: 'array', items: { type: 'string' } },
    reference: { ...STYLE_ANALYSIS_SCHEMA(), required: true },
    output: { ...STYLE_ANALYSIS_SCHEMA(), required: true },
  },
});

/**
 * 工具真正调用到的实现。第三个参数只用于测试注入（selftest 用假浏览器实现
 * 跑工具入口级回归，避免依赖真实浏览器）；DSH 加载时只传 ctx/config。
 */
const DEFAULT_DEPS = { capturePage, diffImages, runProbe, buildReport, analyzeStyle, compareStyleAnalyses };

export function apply(ctx, rawConfig, deps = {}) {
  const config = normalizeConfig(rawConfig);
  const impl = { ...DEFAULT_DEPS, ...deps };
  const logger = pluginLogger(ctx);

  // 启动观测：版本、浏览器 channel 策略、观测/技能降级；没有 ctx.logger 时完全静默。
  logger?.info(`dsh-ui-restore@${TOOL_VERSION} 启动：tools=${Object.keys(impl).length}，locale=${config.locale}，runRoot=${config.runRoot}，profileDir=${config.profileDir}`);
  if (config.executablePath) {
    logger?.info(`浏览器：executablePath=${config.executablePath}`);
  } else {
    logger?.info(`浏览器 channel 尝试顺序：${config.channels.join(' → ')}`);
    logger?.debug('浏览器降级策略：未配置 executablePath，按 channel 顺序回退（chromium → chrome → msedge）');
  }

  // 包内 SKILL 自动注册：ctx.inject(['skills']) 是可选项，缺 skills service 时静默跳过。
  if (!registerBundledSkill(ctx)) {
    logger?.warn('技能降级：skills service 或包内 SKILL.md 不可用，跳过 ui-restore 技能注册');
  }

  ctx.tools.register(defineTool({
    name: 'ui_capture',
    description: [
      '用本机 Chromium/Chrome/Edge 截图，返回 PNG 路径与像素尺寸。',
      '缺省视口取 profile.devices[0]（无档案时 1440×900）；给 run 时写入 run 目录的 shot.png。',
      '图片用 read_image 查看；工具不返回图片块。',
    ].join(''),
    parameters: {
      url: { type: 'string', required: true, description: '页面地址；支持 http(s)、file:// 以及工作区内的相对路径' },
      profile: { type: 'string', description: '项目档案 id 或 JSON 路径；用于取设备档、阈值与设计源' },
      width: { type: 'integer', description: '视口宽度（默认取档案 devices[0].width，缺省 1440）' },
      height: { type: 'integer', description: '视口高度（默认取档案 devices[0].height，缺省 900）' },
      dpr: { type: 'number', description: '设备像素比（默认取档案 devices[0].dpr，缺省 1）' },
      fullPage: { type: 'boolean', description: '截整页而不是首屏（默认 false）' },
      selector: { type: 'string', description: '只截该 CSS 选择器匹配的元素' },
      path: { type: 'string', description: '输出 PNG 路径（必须在工作区内）；缺省写入 run 目录 shot.png 或 <runRoot>/run-<时间>/shot.png' },
      run: { type: 'string', description: '本次运行的目录（必须在工作区内；产物与元数据聚合到这里）' },
      waitMs: { type: 'integer', description: '加载后额外等待毫秒数（默认 config.settleMs）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
          dpr: { type: 'number', required: true },
          cssWidth: { type: 'integer' },
          cssHeight: { type: 'integer' },
          fullPage: { type: 'boolean' },
          selector: { type: 'string' },
          url: { type: 'string' },
          title: { type: 'string' },
          channel: { type: 'string' },
          run: { type: 'string' },
          profile: { type: 'string' },
        },
      },
      render: textRender,
    },
    async execute(args, exec) {
      const startedAt = new Date().toISOString();
      const clock = startClock();
      const cwd = workspaceCwd(exec);
      const profileResult = loadProfileSafe(args.profile, { cwd, profileDir: config.profileDir });
      const device = primaryDevice(profileResult?.profile);
      const viewport = viewportOf(args, device);
      const runDir = args.run ? resolveRunDir({ cwd, runRoot: config.runRoot, run: args.run }) : undefined;
      const targetPath = args.path
        ? assertWorkspacePath(cwd, args.path, 'path 截图输出路径')
        : join(runDir ?? defaultRunDir(cwd, config.runRoot), 'shot.png');
      ensureDir(dirname(targetPath));

      const capture = await impl.capturePage({
        config,
        cwd,
        url: args.url,
        width: viewport.width,
        height: viewport.height,
        dpr: viewport.dpr,
        fullPage: args.fullPage === true,
        selector: args.selector,
        path: targetPath,
        waitMs: args.waitMs,
        profileDevice: device?.id,
      });

      if (runDir) {
        const evidence = buildEvidence(exec, cwd, startedAt, {
          shot: { path: capture.path, sha256: sha256File(capture.path) },
        });
        const timing = timingOf(clock);
        mergeMeta(runDir, {
          ...(profileResult ? { mode: profileMode(profileResult), profile: profileSummary(profileResult) } : {}),
          url: capture.url,
          viewport,
          selector: args.selector ?? '',
          evidence,
          timings: mergeTimings(runDir, 'capture', timing),
          artifacts: { shot: artifactPath(runDir, capture.path) },
        });
      }

      return {
        path: capture.path,
        width: capture.width,
        height: capture.height,
        dpr: capture.dpr,
        cssWidth: capture.cssWidth,
        cssHeight: capture.cssHeight,
        fullPage: capture.fullPage,
        selector: capture.selector,
        url: capture.url,
        title: capture.title,
        channel: capture.channel,
        run: runDir ?? '',
        profile: profileResult?.profile?.id ?? '',
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'ui_diff',
    description: [
      '对比设计稿与截图：等比缩放到设计稿画布后逐像素比较，返回还原度 score、差异率、',
      '差异区域列表、热力图与左右对照图路径。判定阈值只从档案 thresholds.score 取（threshold = 1 - score），',
      '像素容差只从插件配置 tolerance 取；调用参数 threshold/tolerance 会被忽略并写入告警与证据。',
      '默认同时计算风格指标（色板/明度/饱和/边缘密度/填充率/风格分），只作证据，不改变 pass 判定；',
      'style=false 可跳过风格指标（省时），像素 diff、截图与 pass 判定完全不变。',
    ].join(''),
    parameters: {
      design: { type: 'string', description: '设计图路径（PNG/JPEG，必须在工作区内）；省略时用档案 styleBaseline 只算风格指标，不做像素判定' },
      shot: { type: 'string', required: true, description: '截图路径（PNG/JPEG，必须在工作区内）' },
      threshold: { type: 'number', description: '已锁死：声明值只用于留证，判定阈值只从档案 thresholds.score 取（忽略并告警）' },
      tolerance: { type: 'number', description: '已锁死：声明值只用于留证，单像素容差只从插件配置取（忽略并告警）' },
      style: { type: 'boolean', description: '是否计算风格指标（默认 true）；false 时跳过 analyzeStyle/compareStyleAnalyses，pass 仍只由像素 diff 决定' },
      profile: { type: 'string', description: '项目档案 id 或 JSON 路径（取阈值与设计源）' },
      run: { type: 'string', description: '本次运行的目录（必须在工作区内）；给定时产物写入 run 目录并追加分数历史' },
      out: { type: 'string', description: '产物目录（必须在工作区内）；未给 run 时默认与截图同目录' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          score: { type: 'number' },
          diffRatio: { type: 'number' },
          regions: { type: 'array', items: REGION_SCHEMA() },
          diffPath: { type: 'string' },
          sideBySidePath: { type: 'string' },
          sizeMismatch: {
            type: 'object',
            additionalProperties: false,
            properties: {
              design: SIZE_SCHEMA(),
              shot: SIZE_SCHEMA(),
              rescaled: SIZE_SCHEMA(),
              offset: {
                type: 'object',
                additionalProperties: false,
                properties: { x: { type: 'integer', required: true }, y: { type: 'integer', required: true } },
              },
              aspectDelta: { type: 'number', required: true },
              mismatch: { type: 'boolean', required: true },
            },
          },
          scale: { type: 'number' },
          canvas: { type: 'object', additionalProperties: false, properties: SIZE_SCHEMA().properties },
          style: STYLE_SCHEMA(),
          styleSkipped: { type: 'boolean', description: 'style=false 时标记本次跳过风格指标' },
          styleOnly: { type: 'boolean' },
          styleBaseline: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', required: true },
              sha256: { type: 'string' },
              size: SIZE_SCHEMA(),
              used: { type: 'boolean' },
            },
          },
          mismatchPixels: { type: 'integer' },
          totalPixels: { type: 'integer' },
          diffJsonPath: { type: 'string' },
          threshold: { type: 'number' },
          tolerance: { type: 'number' },
          pass: { type: 'boolean' },
          run: { type: 'string' },
          profile: { type: 'string' },
          warnings: { type: 'array', items: { type: 'string' } },
        },
      },
      render: textRender,
    },
    async execute(args, exec) {
      const startedAt = new Date().toISOString();
      const clock = startClock();
      const cwd = workspaceCwd(exec);
      const profileResult = loadProfileSafe(args.profile, { cwd, profileDir: config.profileDir });

      // 阈值锁死：threshold/tolerance 只从档案与插件配置取；调用参数只留证。
      const lock = lockedThresholds(profileResult, args, config);
      const warnings = [...lock.warnings];

      // 风格指标开关（默认 true）：false 时跳过 analyzeStyle/compareStyleAnalyses；
      // 非布尔值告警并回退 true，避免「以为关了其实还在算」或相反。
      const styleDeclared = args.style;
      const styleEnabled = styleDeclared === undefined || typeof styleDeclared !== 'boolean' ? true : styleDeclared;
      if (styleDeclared !== undefined && typeof styleDeclared !== 'boolean') {
        warnings.push(
          `ui_diff 忽略调用参数 style=${JSON.stringify(styleDeclared)}：只接受布尔值，已回退默认 true（计算风格指标）。`,
        );
      }

      // 风格基线：无 design 时的唯一参考；非法路径 warning + 忽略。
      const styleBaselinePath = resolveStyleBaseline(profileResult, cwd, warnings);
      const designSupplied = typeof args.design === 'string' && args.design !== '';
      // 路径边界：design / shot / out / run 全部先过工作区断言，越界直接报错、不读不写。
      const designPath = designSupplied ? assertWorkspacePath(cwd, args.design, 'design 设计图路径') : undefined;
      const shotPath = assertWorkspacePath(cwd, args.shot, 'shot 截图路径');
      if (designPath) assertFile(designPath, '设计图');
      assertFile(shotPath, '截图');
      if (!designPath && !styleEnabled) {
        throw new Error([
          'ui_diff 的 style=false 需要 design：没有 design 时唯一产物就是风格指标。',
          '请提供 design 做像素对比，或去掉 style=false（默认 true）以使用档案 styleBaseline。',
          ...warnings,
        ].join('\n'));
      }
      if (!designPath && !styleBaselinePath) {
        throw new Error([
          'ui_diff 需要 design，或档案里配置可用的 styleBaseline。',
          '未提供 design 时只做风格指标（style-only），不会产生像素 pass 判定。',
          ...warnings,
        ].join('\n'));
      }

      const runDir = args.run ? resolveRunDir({ cwd, runRoot: config.runRoot, run: args.run }) : undefined;
      const outDir = args.out
        ? ensureDir(assertWorkspacePath(cwd, args.out, 'out 产物目录'))
        : runDir ?? dirname(shotPath);
      const shotBuffer = readFileSync(shotPath);
      const shotSha256 = sha256Buffer(shotBuffer);
      const baselineSize = styleBaselinePath ? sizeOfFile(styleBaselinePath) : undefined;
      const baselineInfo = styleBaselinePath
        ? {
            path: styleBaselinePath,
            sha256: sha256File(styleBaselinePath),
            ...(baselineSize ? { size: baselineSize } : {}),
          }
        : undefined;

      // 无 design：style-only，只算风格指标，不产生像素差异/阈值/pass。
      if (!designPath) {
        const baselineBuffer = readFileSync(styleBaselinePath);
        const referenceStyle = impl.analyzeStyle(baselineBuffer);
        const outputStyle = impl.analyzeStyle(shotBuffer);
        const styleComparison = impl.compareStyleAnalyses(referenceStyle, outputStyle, { locale: config.locale });
        const style = {
          score: styleComparison.score,
          deltas: styleComparison.deltas,
          notes: styleComparison.notes,
          reference: referenceStyle,
          output: outputStyle,
        };
        const generatedAt = new Date().toISOString();
        const evidence = buildEvidence(exec, cwd, startedAt, {
          styleBaseline: { path: styleBaselinePath, sha256: sha256File(styleBaselinePath) },
          shot: { path: shotPath, sha256: shotSha256 },
        });
        const timings = {
          ...(runDir ? readMeta(runDir).timings ?? {} : {}),
          diff: timingOf(clock),
        };
        const styleBaseline = { ...baselineInfo, used: true };
        const diffJsonPath = join(outDir, 'diff.json');
        writeJsonFile(diffJsonPath, {
          tool: name,
          version: TOOL_VERSION,
          generatedAt,
          mode: 'style-only',
          styleOnly: true,
          evidence,
          styleBaseline,
          shot: { path: shotPath, sha256: shotSha256, size: sizeOfFile(shotPath) },
          style,
          thresholds: { locked: true, mode: 'style-only', score: lock.score, source: lock.source },
          profile: profileSummary(profileResult),
          warnings,
          timings,
        });

        if (runDir) {
          mergeMeta(runDir, {
            ...(profileResult ? { mode: profileMode(profileResult), profile: profileSummary(profileResult) } : {}),
            style,
            styleOnly: true,
            styleBaseline,
            evidence,
            warnings,
            timings,
            artifacts: {
              shot: artifactPath(runDir, shotPath),
              styleBaseline: artifactPath(runDir, styleBaselinePath),
              diffJson: artifactPath(runDir, diffJsonPath),
            },
          });
          // style-only 本身一定计算 style：复跑时必须清掉上一轮 style=false 留下的
          // styleSkipped，否则报告会把本轮真实的风格证据误判为「已跳过」。
          syncMetaStyleState(runDir, true);
        }

        return {
          style,
          styleOnly: true,
          styleBaseline,
          diffJsonPath,
          run: runDir ?? '',
          profile: profileResult?.profile?.id ?? '',
          warnings,
        };
      }

      // 有 design：像素差异 + 风格指标（既有语义）。
      const designBuffer = readFileSync(designPath);
      const designSha256 = sha256Buffer(designBuffer);
      const { threshold, tolerance } = lock;
      const result = impl.diffImages(designBuffer, shotBuffer, { tolerance, threshold });

      // 风格指标只作证据：独立于 diff 判定计算，不参与 pass/threshold 语义。
      // style=false 时整段跳过（不读像素做色板/明度统计），diff/pass 路径不受影响。
      let style;
      if (styleEnabled) {
        const referenceStyle = impl.analyzeStyle(designBuffer);
        const outputStyle = impl.analyzeStyle(shotBuffer);
        const styleComparison = impl.compareStyleAnalyses(referenceStyle, outputStyle, { locale: config.locale });
        style = {
          score: styleComparison.score,
          deltas: styleComparison.deltas,
          notes: styleComparison.notes,
          reference: referenceStyle,
          output: outputStyle,
        };
      }

      const diffPath = join(outDir, 'diff.png');
      const sideBySidePath = join(outDir, 'side-by-side.png');
      writeFileSync(diffPath, result.diffPng);
      writeFileSync(sideBySidePath, result.sideBySidePng);

      const generatedAt = new Date().toISOString();
      const evidence = buildEvidence(exec, cwd, startedAt, {
        design: { path: designPath, sha256: designSha256 },
        shot: { path: shotPath, sha256: shotSha256 },
      });
      const thresholdRecord = {
        score: lock.score,
        diffRatio: threshold,
        declared: lock.declared,
        effective: lock.effective,
        source: lock.source,
        warnings: lock.warnings,
        at: startedAt,
      };
      const timings = {
        ...(runDir ? readMeta(runDir).timings ?? {} : {}),
        diff: timingOf(clock),
      };
      const payload = {
        tool: name,
        version: TOOL_VERSION,
        generatedAt,
        evidence,
        design: { path: designPath, sha256: designSha256, size: sizeOfFile(designPath) },
        shot: { path: shotPath, sha256: shotSha256, size: sizeOfFile(shotPath) },
        ...(baselineInfo ? { styleBaseline: { ...baselineInfo, used: false } } : {}),
        canvas: result.canvas,
        score: result.score,
        diffRatio: result.diffRatio,
        mismatchPixels: result.mismatchPixels,
        totalPixels: result.totalPixels,
        regions: result.regions,
        droppedRegions: result.droppedRegions,
        scale: result.scale,
        sizeMismatch: result.sizeMismatch,
        ...(style ? { style } : { styleSkipped: true }),
        threshold: result.threshold,
        tolerance: result.tolerance,
        thresholds: thresholdRecord,
        pass: result.pass,
        profile: profileSummary(profileResult),
        warnings,
        timings,
      };
      const diffJsonPath = join(outDir, 'diff.json');
      writeJsonFile(diffJsonPath, payload);

      if (runDir) {
        const history = appendHistory(runDir, {
          round: 0,
          score: result.score,
          diffRatio: result.diffRatio,
          pass: result.pass,
          threshold: result.threshold,
        }).map((entry, index) => ({ ...entry, round: index + 1 }));
        mergeMeta(runDir, {
          // 只有知道档案设计源时才改 mode；否则保留 ui_capture 写入的模式。
          ...(profileResult ? { mode: profileMode(profileResult), profile: profileSummary(profileResult) } : {}),
          // 差异画布尺寸单独记录，不能覆盖 capture/probe 写入的「本次视口」。
          canvas: { width: result.canvas.width, height: result.canvas.height },
          ...(style ? { style } : { styleSkipped: true }),
          styleOnly: false,
          profile: profileSummary(profileResult),
          evidence,
          ...(baselineInfo ? { styleBaseline: { ...baselineInfo, used: false } } : {}),
          thresholds: thresholdRecord,
          timings,
          warnings,
          artifacts: {
            design: artifactPath(runDir, designPath),
            shot: artifactPath(runDir, shotPath),
            diff: artifactPath(runDir, diffPath),
            sideBySide: artifactPath(runDir, sideBySidePath),
            diffJson: artifactPath(runDir, diffJsonPath),
          },
          history,
        });
        // 复跑时按本次 style 开关清理 meta 里上一轮遗留的风格证据字段。
        syncMetaStyleState(runDir, styleEnabled);
      }

      return {
        score: result.score,
        diffRatio: result.diffRatio,
        regions: result.regions,
        diffPath,
        sideBySidePath,
        sizeMismatch: result.sizeMismatch,
        scale: result.scale,
        canvas: result.canvas,
        ...(style ? { style } : { styleSkipped: true }),
        ...(baselineInfo ? { styleBaseline: { ...baselineInfo, used: false } } : {}),
        mismatchPixels: result.mismatchPixels,
        totalPixels: result.totalPixels,
        diffJsonPath,
        threshold: result.threshold,
        tolerance: result.tolerance,
        pass: result.pass,
        run: runDir ?? '',
        profile: profileResult?.profile?.id ?? '',
        warnings,
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'ui_probe',
    description: [
      '样式探针。不给 expected：检查横向溢出、硬编码颜色、字号/间距分布、图片缺 alt、',
      '缺可见焦点、可疑空态；给 expected（ui-spec JSON 路径或对象）：按契约逐属性对比',
      'getComputedStyle，返回 {property, expected, actual, delta, severity}，非法字段直接报错。',
      'ui-spec.element.expect 可声明几何断言（bbox/withinViewport/noOverlap/notClipped/visible）；',
      '返回体 geometry 摘要给出 checked/failed 与失败明细，完整证据仍在 probe.json。',
    ].join(''),
    parameters: {
      url: { type: 'string', required: true, description: '页面地址；支持 http(s)、file:// 以及工作区内的相对路径' },
      expected: { type: 'json', description: 'ui-spec：JSON 文件路径、内联 JSON 字符串或对象；省略则走审计模式' },
      profile: { type: 'string', description: '项目档案 id 或 JSON 路径' },
      width: { type: 'integer', description: '视口宽度（默认档案 devices[0] 或 ui-spec.viewport）' },
      height: { type: 'integer', description: '视口高度（默认档案 devices[0] 或 ui-spec.viewport）' },
      dpr: { type: 'number', description: '设备像素比' },
      selector: { type: 'string', description: '审计模式的采集范围（CSS 选择器，默认整页）' },
      run: { type: 'string', description: '本次运行的目录（必须在工作区内）；给定时结果写入 run 目录 probe.json' },
      out: { type: 'string', description: '结果 JSON 路径（必须在工作区内）；缺省 run 目录 probe.json' },
      waitMs: { type: 'integer', description: '加载后额外等待毫秒数' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', required: true },
          url: { type: 'string', required: true },
          path: { type: 'string', required: true },
          viewport: { type: 'object', required: true, additionalProperties: false, properties: VIEWPORT_SCHEMA().properties },
          summary: {
            type: 'object',
            required: true,
            additionalProperties: false,
            properties: {
              total: { type: 'integer' },
              passed: { type: 'integer' },
              failed: { type: 'integer' },
              high: { type: 'integer' },
              medium: { type: 'integer' },
              low: { type: 'integer' },
              selectorMisses: { type: 'integer' },
            },
          },
          checks: { type: 'array', items: CHECK_SCHEMA() },
          issues: { type: 'array', items: ISSUE_SCHEMA() },
          selectorMisses: { type: 'array', items: MISS_SCHEMA() },
          geometry: GEOMETRY_SUMMARY_SCHEMA(),
          audit: {
            type: 'object',
            additionalProperties: false,
            properties: {
              elementsScanned: { type: 'integer' },
              truncated: { type: 'boolean' },
              palette: { type: 'array', items: PAIR_SCHEMA() },
              fontSizes: { type: 'array', items: PAIR_SCHEMA() },
              spacing: { type: 'array', items: PAIR_SCHEMA() },
              imagesWithoutAlt: { type: 'integer' },
              focusRisks: { type: 'integer' },
              emptyStates: { type: 'integer' },
              hardcodedColors: { type: 'integer' },
              overflow: { type: 'integer' },
              horizontalScroll: { type: 'boolean' },
            },
          },
          spec: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string' },
              path: { type: 'string' },
              elements: { type: 'integer' },
            },
          },
          profile: { type: 'string' },
          run: { type: 'string' },
        },
      },
      render: textRender,
    },
    async execute(args, exec) {
      const startedAt = new Date().toISOString();
      const clock = startClock();
      const cwd = workspaceCwd(exec);
      const profileResult = loadProfileSafe(args.profile, { cwd, profileDir: config.profileDir });
      const device = primaryDevice(profileResult?.profile);

      // 只解析一次：来源路径作为独立 specPath 传递，绝不写回 spec 本体。
      let specInput;
      if (args.expected !== undefined && args.expected !== null && args.expected !== '') {
        specInput = readSpecSource(args.expected, { cwd });
      }
      const spec = specInput?.spec;
      const width = Number.isFinite(args.width) ? args.width : spec?.viewport?.width ?? device.width;
      const height = Number.isFinite(args.height) ? args.height : spec?.viewport?.height ?? device.height;
      const dpr = Number.isFinite(args.dpr) && args.dpr > 0 ? args.dpr : spec?.viewport?.dpr ?? device.dpr ?? 1;

      const runDir = args.run ? resolveRunDir({ cwd, runRoot: config.runRoot, run: args.run }) : undefined;
      // 输出路径先过边界断言，再起浏览器：越界时不会产生任何截图/探针副作用。
      const outPath = args.out
        ? assertWorkspacePath(cwd, args.out, 'out 结果路径')
        : join(runDir ?? defaultRunDir(cwd, config.runRoot), 'probe.json');
      const result = await impl.runProbe({
        config,
        cwd,
        url: args.url,
        width,
        height,
        dpr,
        selector: args.selector,
        spec,
        specPath: specInput?.sourcePath,
        waitMs: args.waitMs,
      });

      const timings = {
        ...(runDir ? readMeta(runDir).timings ?? {} : {}),
        probe: timingOf(clock),
      };
      const payload = {
        tool: name,
        version: TOOL_VERSION,
        generatedAt: new Date().toISOString(),
        evidence: buildEvidence(exec, cwd, startedAt, {}),
        profile: profileSummary(profileResult),
        timings,
        ...result,
      };
      writeJsonFile(outPath, payload);

      if (runDir) {
        mergeMeta(runDir, {
          ...(profileResult ? { mode: profileMode(profileResult), profile: profileSummary(profileResult) } : {}),
          url: result.url,
          viewport: result.viewport,
          timings,
          artifacts: { probeJson: artifactPath(runDir, outPath) },
          probeMode: result.mode,
          probeSummary: result.summary,
        });
      }

      const output = {
        mode: result.mode,
        url: result.url,
        path: outPath,
        viewport: result.viewport,
        summary: result.summary,
        profile: profileResult?.profile?.id ?? '',
        run: runDir ?? '',
      };
      if (result.checks) output.checks = result.checks;
      if (result.issues) output.issues = result.issues;
      if (result.selectorMisses) output.selectorMisses = result.selectorMisses;
      if (result.audit) output.audit = result.audit;
      if (result.spec) output.spec = { name: result.spec.name, path: result.spec.path, elements: result.spec.elements };
      // 几何断言摘要：让调用方不用翻 run 目录的 probe.json 就知道几何是否没过。
      if (result.mode === 'spec') output.geometry = geometrySummary(spec, result);
      return output;
    },
  }));

  ctx.tools.register(defineTool({
    name: 'ui_report',
    description: [
      '生成验收报告：report.md（给人和 agent 引用）与 report.html（单文件、无外链、无 CDN、',
      '无 JavaScript，可直接双击打开且自适应宽度）。HTML 含概览卡片、内联 SVG 分数曲线、',
      '设计图/截图/热力图三图并排、风格指标、差异区域、属性差异表、修复清单与夹具声明。',
      '同目录还会生成自包含 report.inline.html：图片以 data:image/*;base64 内联，不依赖同目录',
      '图片文件，用于 DSH 预览器 / HTTP 静态服务等相对路径可能失效的场景；report.html 行为不变。',
      '报告写盘后会校验 md/html 引用的图片资产：缺失或 0 字节写进 warnings 与 meta.reportAssets，',
      '不会静默显示成破图。',
      '可选 formats 追加 CI 导出：sarif（SARIF 2.1.0）与 junit（JUnit XML），写入同一目录；',
      '不传 formats 时行为与既有版本一致，只生成 report.md / report.html（外加自包含副本）。',
      '发现 <run>/review/design-review.json 时按当前设计包哈希校验评审（verdict + designHash + 可选 reviewer），',
      '把评审摘要写进结果与 meta，并在报告增加「设计评审」段；无效评审会显著提示，但不改变 pass 判定。',
      '输入可以是 run 目录，也可以显式指定本次产物路径。合格线只从档案取，调用参数 threshold 会被忽略并留证。',
    ].join(''),
    parameters: {
      run: { type: 'string', description: '本次运行的目录（必须在工作区内）；自动发现 meta.json、shot/design/diff PNG、diff.json、probe.json' },
      design: { type: 'string', description: '设计图路径（PNG/JPEG，必须在工作区内；没有设计图时省略）' },
      shot: { type: 'string', description: '截图路径（PNG/JPEG，必须在工作区内）' },
      diffPath: { type: 'string', description: '差异热力图 PNG 路径（必须在工作区内）' },
      diffJson: { type: 'string', description: 'ui_diff 生成的 diff.json 路径（必须在工作区内）' },
      probePath: { type: 'string', description: 'ui_probe 生成的 probe.json 路径（必须在工作区内）' },
      out: { type: 'string', description: '报告输出目录（必须在工作区内）；缺省为 run 目录或截图所在目录' },
      title: { type: 'string', description: '报告标题' },
      mode: { type: 'string', description: 'design | none（缺省按是否有设计图推断）' },
      profile: { type: 'string', description: '项目档案 id 或 JSON 路径（补充夹具声明与合格线）' },
      locale: { type: 'string', description: '报告语言：zh | en' },
      threshold: { type: 'number', description: '已锁死：声明值只用于留证，合格线只从档案 thresholds.score 取（忽略并告警）' },
      formats: {
        type: 'array',
        items: { type: 'string' },
        description: '追加导出格式：sarif（report.sarif.json，SARIF 2.1.0）与 junit（report.junit.xml）；markdown/html 始终生成，默认 ["markdown","html"]',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          markdownPath: { type: 'string', required: true },
          htmlPath: { type: 'string', required: true },
          inlineHtmlPath: { type: 'string', required: true, description: '自包含 report.inline.html（图片 data URI 内联，供预览器/HTTP 场景）' },
          reportAssets: {
            type: 'object',
            description: '报告引用的图片资产校验计数；缺失/空的具体项见 warnings 与 meta.reportAssets',
            additionalProperties: false,
            properties: {
              checked: { type: 'integer', required: true },
              missing: { type: 'integer', required: true },
              empty: { type: 'integer', required: true },
            },
          },
          sarifPath: { type: 'string', description: '请求 formats 含 sarif 时的 report.sarif.json 路径' },
          junitPath: { type: 'string', description: '请求 formats 含 junit 时的 report.junit.xml 路径' },
          formats: { type: 'array', items: { type: 'string' } },
          outDir: { type: 'string', required: true },
          summary: {
            type: 'object',
            required: true,
            additionalProperties: false,
            properties: {
              score: { type: 'number' },
              diffRatio: { type: 'number' },
              regions: { type: 'integer', required: true },
              rounds: { type: 'integer', required: true },
              mode: { type: 'string', required: true },
              designSource: { type: 'string', required: true },
              fixes: { type: 'integer', required: true },
              pass: { type: 'boolean' },
            },
          },
          warnings: { type: 'array', items: { type: 'string' } },
          review: { ...REVIEW_SCHEMA(), description: '发现 <run>/review/design-review.json 时的校验摘要（valid/reason/designHash/actualHash/reviewer/...）' },
        },
      },
      render: textRender,
    },
    async execute(args, exec) {
      const startedAt = new Date().toISOString();
      const cwd = workspaceCwd(exec);
      const profileResult = loadProfileSafe(args.profile, { cwd, profileDir: config.profileDir });
      // 显式传入的 design / shot 也算本次报告的证据输入：先断言工作区，再算 SHA-256。
      const reportInputs = {};
      if (typeof args.design === 'string' && args.design !== '') {
        const absolute = assertWorkspacePath(cwd, args.design, 'design 设计图路径');
        reportInputs.design = { path: absolute, sha256: sha256File(absolute) };
      }
      if (typeof args.shot === 'string' && args.shot !== '') {
        const absolute = assertWorkspacePath(cwd, args.shot, 'shot 截图路径');
        reportInputs.shot = { path: absolute, sha256: sha256File(absolute) };
      }
      const evidence = Object.keys(reportInputs).length > 0
        ? buildEvidence(exec, cwd, startedAt, reportInputs)
        : undefined;
      const report = impl.buildReport({
        cwd,
        config,
        run: args.run,
        design: args.design,
        shot: args.shot,
        diffPath: args.diffPath,
        diffJson: args.diffJson,
        probePath: args.probePath,
        out: args.out,
        title: args.title,
        mode: args.mode,
        locale: args.locale,
        threshold: args.threshold,
        formats: args.formats,
        evidence,
        startedAtMs: Date.parse(startedAt),
        profile: profileSummary(profileResult),
      });
      const { summary } = report;
      const outputSummary = {
        regions: summary.regions,
        rounds: summary.rounds,
        mode: summary.mode,
        designSource: summary.designSource,
        fixes: summary.fixes,
      };
      if (typeof summary.score === 'number') outputSummary.score = summary.score;
      if (typeof summary.diffRatio === 'number') outputSummary.diffRatio = summary.diffRatio;
      if (typeof summary.pass === 'boolean') outputSummary.pass = summary.pass;
      return {
        markdownPath: report.markdownPath,
        htmlPath: report.htmlPath,
        inlineHtmlPath: report.inlineHtmlPath,
        reportAssets: {
          checked: report.reportAssets.checked.length,
          missing: report.reportAssets.missing.length,
          empty: report.reportAssets.empty.length,
        },
        ...(report.sarifPath ? { sarifPath: report.sarifPath } : {}),
        ...(report.junitPath ? { junitPath: report.junitPath } : {}),
        formats: report.formats,
        outDir: report.outDir,
        summary: outputSummary,
        warnings: report.warnings ?? [],
        ...(report.review ? { review: report.review } : {}),
      };
    },
  }));
}
