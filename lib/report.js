/**
 * dsh-ui-restore · 验收报告（Markdown + 单文件 HTML）
 *
 * 报告只消费本地文件：
 * - run 目录（meta.json + 约定命名的 PNG / diff.json / probe.json）
 * - 或本次各工具产物路径
 *
 * HTML 是单文件静态页：没有 <script>、没有外链、没有 CDN；report.html 的三张图
 * 用同目录相对路径引用，页面本体可由鼠标双击直接打开，窗口变窄时自适应。
 * 另出一份 report.inline.html：图片以 data:image/*;base64 内联，整份报告无任何文件
 * 依赖，供 DSH 预览器、HTTP 静态服务等「相对路径可能失效」的场景直接打开。
 * 报告写盘后会解析 md/html 里引用的图片做存在性校验（缺失 / 0 字节进 warnings 与 meta）。
 *
 * @module dsh-ui-restore/report
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  DEFAULT_RUN_ROOT,
  PACKAGE,
  PLUGIN_ROOT,
  TOOL_NAME,
  TOOL_VERSION,
  assertWorkspacePath,
  ensureDir,
  isWithinWorkspace,
  materializeImage,
  mergeMeta,
  readJsonFile,
  readMeta,
  relOrAbs,
  stamp,
  writeJsonFile,
} from './paths.js';
import { readPngSize } from './diff.js';
import { discoverBaselineCompares } from './baseline.js';
import { validateDesignReview } from './review.js';

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2, pass: 3 };

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 读取报告文案（zh 默认，en 备用）；文件缺失时用 zh 的兜底常量。 */
export function loadLocale(locale = 'zh') {
  const file = join(PLUGIN_ROOT, 'locale', `${locale}.json`);
  const fallback = join(PLUGIN_ROOT, 'locale', 'zh.json');
  for (const candidate of [file, fallback]) {
    if (existsSync(candidate)) {
      try {
        return readJsonFile(candidate, '报告文案');
      } catch {
        // 落到下一个候选
      }
    }
  }
  return { title: 'UI 还原验收报告', labels: {}, nav: {}, severity: {}, mode: {}, fixHints: {}, footer: '' };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeMd(value) {
  return String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');
}

// ---------------------------------------------------------------- 报告图片引用 / 自包含内联
//
// h5-search-scene 复盘的教训：report.html 在 file:// 下能显示图片，但被 DSH 预览器 /
// HTTP 静态服务以别的 URL 前缀打开时，相对路径会失效，用户只看到「截图加载不了」。
// 两道防线：
// 1) report.inline.html 把图片转成 data:image/*;base64 内联，整份报告零文件依赖；
// 2) 写盘后解析 md/html 里引用的图片，缺失或 0 字节不静默——进 warnings 与 meta。

const IMAGE_REF_EXT = /\.(?:png|jpe?g|webp|gif|svg)(?:[?#].*)?$/i;

function isLocalImageRef(ref) {
  if (typeof ref !== 'string' || ref === '') return false;
  // data: / http(s): / file: / //host / /absolute 都不是「报告目录里的相对图片」。
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('//') || ref.startsWith('/')) return false;
  return IMAGE_REF_EXT.test(ref);
}

function decodeRef(ref) {
  try {
    return decodeURIComponent(ref);
  } catch {
    return ref;
  }
}

/** 收集 HTML / Markdown 文本里引用的本地图片相对路径（同一引用跨文件合并来源）。 */
export function collectReportImageRefs(files = []) {
  const map = new Map();
  const remember = (raw, source) => {
    const ref = decodeRef(String(raw ?? '').trim());
    if (!isLocalImageRef(ref)) return;
    if (!map.has(ref)) map.set(ref, new Set());
    map.get(ref).add(source);
  };
  for (const file of files) {
    const source = typeof file?.name === 'string' && file.name !== '' ? file.name : 'report';
    const text = String(file?.text ?? '');
    if (/\.html?$/i.test(source)) {
      for (const match of text.matchAll(/\b(?:src|href)\s*=\s*"([^"]*)"/gi)) remember(match[1], source);
    } else if (/\.md$/i.test(source)) {
      for (const match of text.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) remember(match[1], source);
      for (const match of text.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)\)/g)) remember(match[1], source);
    }
  }
  return [...map.entries()].map(([ref, sources]) => ({ ref, sources: [...sources] }));
}

/**
 * 资产存在性校验：报告目录下逐条检查引用的图片是否存在、是否 0 字节。
 * 只检查本地相对引用（跨源 / data: / 绝对 URL 由浏览器解析，这里不臆断）。
 */
export function validateReportAssets(outDir, files = []) {
  const checked = [];
  for (const entry of collectReportImageRefs(files)) {
    const absolute = resolve(outDir, entry.ref);
    let bytes;
    try {
      bytes = statSync(absolute).size;
    } catch {
      bytes = undefined;
    }
    checked.push({
      ...entry,
      path: relOrAbs(outDir, absolute),
      exists: bytes !== undefined,
      bytes: bytes ?? 0,
    });
  }
  return {
    checked,
    missing: checked.filter((entry) => entry.exists !== true),
    empty: checked.filter((entry) => entry.exists === true && entry.bytes === 0),
  };
}

function assetWarning(entry, kind, english) {
  const sources = (entry.sources ?? []).join(' / ');
  if (kind === 'empty') {
    return english
      ? `Report references an empty image asset (0 bytes): ${entry.ref} (${sources}); previewers will show a broken image.`
      : `报告引用的图片资产为空（0 字节）：${entry.ref}（${sources}）；预览器会显示破图，请重新生成。`;
  }
  return english
    ? `Report references a missing image asset: ${entry.ref} (${sources}); previewers will show a broken image.`
    : `报告引用的图片资产缺失：${entry.ref}（${sources}）；预览器会显示破图，请重新生成报告。`;
}

/** 按文件头判断图片 MIME；PNG / JPEG / GIF / WebP，无法识别时按 PNG 处理。 */
function sniffImageMime(buffer) {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 6 && buffer.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return 'image/png';
}

/** 图片文件 → data URI；读不到或 0 字节时返回 undefined（调用方渲染占位并告警）。 */
export function imageToDataUri(file) {
  if (!file || !existsSync(file)) return undefined;
  try {
    const buffer = readFileSync(file);
    if (buffer.length === 0) return undefined;
    return `data:${sniffImageMime(buffer)};base64,${buffer.toString('base64')}`;
  } catch {
    return undefined;
  }
}

/** 证据身份行：谁（会话/调用）在什么时间验了哪两张图（SHA-256）。 */
function evidenceRows(model, locale) {
  const labels = locale.labels ?? {};
  const evidence = isPlainObject(model.evidence) ? model.evidence : undefined;
  if (!evidence) return [];
  const rows = [];
  const cwd = evidence.session?.cwd;
  const sessionId = evidence.session?.id;
  if (typeof cwd === 'string' && cwd !== '') rows.push([labels.workspace ?? 'Session cwd', cwd]);
  if (typeof sessionId === 'string' && sessionId !== '') rows.push([labels.sessionId ?? 'Session ID', sessionId]);
  if (typeof evidence.call?.id === 'string' && evidence.call.id !== '') {
    rows.push([labels.callId ?? 'Call ID', evidence.call.id]);
  }
  if (evidence.call?.startedAt) {
    rows.push([labels.callTime ?? 'Tool call time', `${timestampText(evidence.call.startedAt)} · ${evidence.call.startedAt}`]);
  }
  const shaRows = [
    ['design', labels.designSha ?? 'Design SHA-256'],
    ['shot', labels.shotSha ?? 'Screenshot SHA-256'],
  ];
  for (const [key, label] of shaRows) {
    const entry = evidence.inputs?.[key];
    if (typeof entry?.sha256 === 'string' && entry.sha256 !== '') {
      rows.push([label, entry.path ? `${entry.sha256} · ${entry.path}` : entry.sha256]);
    }
  }
  return rows;
}

/** 阈值锁死证据行：调用声明值、实际生效值与来源必须同时可见。 */
function thresholdRows(model, locale) {
  const labels = locale.labels ?? {};
  const record = isPlainObject(model.thresholds) ? model.thresholds : undefined;
  if (!record) return [];
  const rows = [];
  if (record.declared !== null && record.declared !== undefined) {
    rows.push([labels.thresholdDeclared ?? 'Declared threshold (ignored)', pct(record.declared)]);
  }
  if (typeof record.source === 'string' && record.source !== '') {
    rows.push([labels.thresholdSource ?? 'Threshold source', record.source]);
  }
  return rows;
}

function renderWarnings(warnings, locale) {
  if (!Array.isArray(warnings) || warnings.length === 0) return '';
  const label = locale.labels?.warnings ?? 'Warnings';
  return `<h3>${escapeHtml(label)}</h3>
<ul class="known-issues">${warnings.map((warning) => `<li>⚠ ${escapeHtml(warning)}</li>`).join('')}</ul>`;
}

/** 耗时记录：capture / diff / probe / report 四段，只展示实际存在的段。 */
const TIMING_ROWS = [
  ['capture', 'captureTime'],
  ['diff', 'diffTime'],
  ['probe', 'probeTime'],
  ['report', 'reportTime'],
];

function timingRows(model, locale) {
  const labels = locale.labels ?? {};
  const timings = isPlainObject(model.timings) ? model.timings : {};
  const rows = [];
  for (const [key, labelKey] of TIMING_ROWS) {
    const entry = timings[key];
    if (!entry || !Number.isFinite(Number(entry.ms))) continue;
    const duration = `${fmt(entry.ms, 1)} ${labels.duration ?? 'ms'}`;
    rows.push([labels[labelKey] ?? key, entry.at ? `${duration} · ${timestampText(entry.at)}` : duration]);
  }
  return rows;
}

function renderTimingsSection(model, locale) {
  const rows = timingRows(model, locale);
  const nav = locale.nav ?? {};
  if (rows.length === 0) return '';
  const items = rows.map(([key, value]) => `<div class="fixture-row"><dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('');
  return `<h2 id="timings">${escapeHtml(nav.timings ?? 'Run info')}</h2>
<dl class="fixture">${items}</dl>`;
}

/** 风格基线：只记录参考图身份与用途，不参与像素 pass 判定。 */
function styleBaselineRows(model, locale) {
  const labels = locale.labels ?? {};
  const baseline = isPlainObject(model.styleBaseline) ? model.styleBaseline : undefined;
  if (!baseline || typeof baseline.path !== 'string' || baseline.path === '') return [];
  const parts = [baseline.path];
  if (typeof baseline.sha256 === 'string' && baseline.sha256 !== '') parts.push(`${baseline.sha256.slice(0, 16)}…`);
  if (baseline.used === true) parts.push(labels.styleBaselineUsed ?? 'style reference only');
  return [[labels.styleBaseline ?? 'Style baseline', parts.join(' · ')]];
}

function fillTemplate(template, values = {}) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

/** 显式 mode 与档案设计源冲突时的提示（英文兜底，可在 locale.labels.modeConflict 覆盖）。 */
const MODE_CONFLICT_TEMPLATE = 'ui_report received mode={requested}, which conflicts with profile designSource={kind}; the report records {effective} from the profile.';

function fmt(value, digits = 4) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const number = Number(value);
  if (Number.isInteger(number)) return String(number);
  return String(Number(number.toFixed(digits)));
}

function pct(value, digits = 2) {
  if (!Number.isFinite(Number(value))) return '—';
  return `${(Number(value) * 100).toFixed(digits)}%`;
}

function timestampText(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function severityRank(severity) {
  return SEVERITY_ORDER[severity] ?? 9;
}

function sortChecks(checks) {
  return [...checks].sort((a, b) => {
    const rank = severityRank(a.severity) - severityRank(b.severity);
    if (rank !== 0) return rank;
    return Math.abs(Number(b.delta) || 0) - Math.abs(Number(a.delta) || 0);
  });
}

function sortIssues(issues) {
  return [...issues].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
}

function scoreTone(score, threshold) {
  if (!Number.isFinite(Number(score))) return 'unknown';
  if (Number(score) >= Number(threshold)) return 'good';
  if (Number(score) >= Number(threshold) - 0.05) return 'warn';
  return 'bad';
}

function readJsonIfExists(file, label) {
  if (!file || !existsSync(file)) return undefined;
  return readJsonFile(file, label);
}

/** 从 run 目录里按约定找产物。 */
function discoverRunArtifacts(runDir, meta, workspace = runDir) {
  const find = (...names) => {
    for (const name of names) {
      const file = join(runDir, name);
      if (existsSync(file)) return file;
    }
    return undefined;
  };
  const fromMeta = (key) => {
    const value = meta.artifacts?.[key];
    if (typeof value !== 'string' || value === '') return undefined;
    const file = resolve(runDir, value);
    // run 元数据可能被手改：只接受仍在工作区内的产物，避免把工作区外文件带进报告。
    if (!isWithinWorkspace(workspace, file)) return undefined;
    return existsSync(file) ? file : undefined;
  };
  return {
    design: fromMeta('design') ?? find('design.png', 'design.jpg', 'design.jpeg'),
    shot: fromMeta('shot') ?? find('shot.png', 'shot.jpg', 'shot.jpeg'),
    diff: fromMeta('diff') ?? find('diff.png'),
    sideBySide: fromMeta('sideBySide') ?? find('side-by-side.png'),
    diffJson: fromMeta('diffJson') ?? find('diff.json'),
    probeJson: fromMeta('probeJson') ?? find('probe.json'),
  };
}

/**
 * 生成修复清单：差异区域 + 属性差异 + 审计问题，按优先级排序。
 */
export function buildFixList(model, locale) {
  const hints = locale.fixHints ?? {};
  const templates = locale.fixTemplates ?? {};
  const fixes = [];
  const checks = sortChecks((model.probe?.checks ?? []).filter((check) => !check.pass));
  for (const check of checks) {
    if (check.severity === 'low' && fixes.length >= 12) continue;
    const ruleKind = guessRuleKind(check.property);
    fixes.push({
      priority: check.severity,
      source: 'ui_probe',
      target: `${check.selector} · ${check.property}`,
      action: fillTemplate(templates.checkAction ?? '{hint} Expected {expected}, actual {actual}{delta}', {
        hint: hints[ruleKind] ?? hints.region ?? '',
        expected: check.expected,
        actual: check.actual,
        delta: check.deltaText ? ` (${check.deltaText})` : '',
      }).trim(),
    });
  }
  const regionList = [...(model.regions ?? [])].sort(
    (a, b) => severityRank(a.severity) - severityRank(b.severity) || b.pixels - a.pixels,
  );
  const regionLimit = 5;
  for (const region of regionList.slice(0, regionLimit)) {
    fixes.push({
      priority: region.severity,
      source: 'ui_diff',
      target: fillTemplate(templates.regionTarget ?? 'Region #{index} ({x},{y} {width}×{height})', {
        index: region.index,
        x: region.x,
        y: region.y,
        width: region.width,
        height: region.height,
      }),
      action: fillTemplate(templates.regionAction ?? '{hint} This region differs by {pixels} px ({ratio}).', {
        hint: hints.region ?? '',
        pixels: region.pixels,
        ratio: pct(region.ratio),
      }).trim(),
    });
  }
  if (regionList.length > regionLimit) {
    fixes.push({
      priority: 'low',
      source: 'ui_diff',
      target: fillTemplate(templates.regionMoreTarget ?? '{count} more regions', { count: regionList.length - regionLimit }),
      action: templates.regionMoreAction
        ?? 'Check the smaller regions against the region table first; if the diff looks like a global shift, fix the layout root cause instead of nudging blocks.',
    });
  }
  const issueList = sortIssues(model.probe?.issues ?? []);
  for (const issue of issueList.slice(0, 10)) {
    fixes.push({
      priority: issue.severity,
      source: 'ui_probe',
      target: issue.selector,
      action: `${hints[issue.kind] ?? ''} ${issue.detail}`.trim(),
    });
  }
  if (issueList.length > 10) {
    fixes.push({
      priority: 'low',
      source: 'ui_probe',
      target: fillTemplate(templates.issueMoreTarget ?? '{count} more probe findings', { count: issueList.length - 10 }),
      action: templates.issueMoreAction ?? 'Work through the probe findings table, highest severity first.',
    });
  }
  return fixes.slice(0, 24);
}

const LENGTH_LIKE = new Set([
  'fontSize', 'lineHeight', 'letterSpacing', 'width', 'height', 'minWidth', 'minHeight',
  'maxWidth', 'maxHeight', 'gap', 'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight',
  'marginTop', 'marginBottom', 'marginLeft', 'marginRight', 'borderRadius', 'borderTopLeftRadius',
  'borderTopRightRadius', 'borderBottomLeftRadius', 'borderBottomRightRadius', 'borderTopWidth',
  'borderLeftWidth', 'verticalAlign',
]);
const COLOR_LIKE = new Set(['color', 'backgroundColor', 'borderColor', 'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor', 'outlineColor']);

function guessRuleKind(property) {
  if (COLOR_LIKE.has(property)) return 'color';
  if (LENGTH_LIKE.has(property)) return 'length';
  if (property === 'boxShadow' || property === 'textShadow') return 'shadow';
  if (property === 'fontFamily') return 'font';
  if (property === 'opacity' || property === 'fontWeight' || property === 'zIndex') return 'number';
  return 'keyword';
}

/** 内联 SVG 分数曲线（不依赖 JS 与外部资源）。 */
export function renderScoreChart(history, threshold, locale) {
  const points = (history ?? [])
    .map((entry, index) => ({ round: Number.isFinite(entry.round) ? entry.round : index + 1, score: Number(entry.score) }))
    .filter((entry) => Number.isFinite(entry.score));
  const width = 760;
  const height = 240;
  const padding = { top: 24, right: 28, bottom: 40, left: 56 };
  const innerWidth = width - padding.left - padding.right;
  const innerHeight = height - padding.top - padding.bottom;

  if (points.length === 0) {
    return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(locale.labels?.score ?? 'score')}">
  <text x="${width / 2}" y="${height / 2}" text-anchor="middle" class="chart-empty">${escapeHtml(locale.labels?.empty ?? 'no data')}</text>
</svg>`;
  }

  const values = points.map((point) => point.score);
  const low = Math.max(0, Math.min(...values, threshold) - 0.03);
  const high = 1;
  const span = Math.max(0.02, high - low);
  const xFor = (index) => (points.length === 1 ? padding.left + innerWidth / 2 : padding.left + (innerWidth * index) / (points.length - 1));
  const yFor = (value) => padding.top + innerHeight - ((Math.max(low, Math.min(high, value)) - low) / span) * innerHeight;

  const polyline = points.map((point, index) => `${xFor(index).toFixed(1)},${yFor(point.score).toFixed(1)}`).join(' ');
  const dots = points.map((point, index) => {
    const x = xFor(index).toFixed(1);
    const y = yFor(point.score).toFixed(1);
    const tone = scoreTone(point.score, threshold);
    return `<g><circle cx="${x}" cy="${y}" r="4" class="dot ${tone}"/><text x="${x}" y="${Number(y) - 10}" text-anchor="middle" class="dot-label">${fmt(point.score, 3)}</text><text x="${x}" y="${height - 14}" text-anchor="middle" class="axis-label">R${point.round}</text></g>`;
  }).join('');
  const thresholdY = yFor(threshold);
  const ticks = [low, (low + high) / 2, high].map((value) => {
    const y = yFor(value).toFixed(1);
    return `<line x1="${padding.left}" y1="${y}" x2="${width - padding.right}" y2="${y}" class="grid"/><text x="${padding.left - 10}" y="${Number(y) + 4}" text-anchor="end" class="axis-label">${(value * 100).toFixed(0)}%</text>`;
  }).join('');

  return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(locale.labels?.score ?? 'score')}">
  ${ticks}
  <line x1="${padding.left}" y1="${thresholdY.toFixed(1)}" x2="${width - padding.right}" y2="${thresholdY.toFixed(1)}" class="threshold"/>
  <text x="${width - padding.right}" y="${(thresholdY - 6).toFixed(1)}" text-anchor="end" class="threshold-label">${escapeHtml(locale.labels?.threshold ?? 'pass line')} ${pct(threshold)}</text>
  <polyline points="${polyline}" class="line"/>
  ${dots}
</svg>`;
}

function severityBadge(severity, locale) {
  const text = locale.severity?.[severity] ?? severity;
  return `<span class="badge sev-${escapeHtml(severity)}">${escapeHtml(text)}</span>`;
}

function imagePanel(title, key, model, emptyText, inlineImages) {
  const file = model.images?.[key];
  const meta = model.imageSizes?.[key];
  if (!file) {
    return `<figure class="panel"><figcaption>${escapeHtml(title)}<span class="muted">${escapeHtml(emptyText)}</span></figcaption><div class="placeholder">${escapeHtml(emptyText)}</div></figure>`;
  }
  const dimension = meta ? `${meta.width ?? ''}×${meta.height ?? ''}` : '';
  const caption = `<figcaption>${escapeHtml(title)}<span class="muted">${escapeHtml(dimension)} · ${escapeHtml(file)}</span></figcaption>`;
  // 自包含副本：图片是 data URI，不引用磁盘文件，也不留相对路径链接。
  if (inlineImages) {
    const dataUri = inlineImages[key];
    if (!dataUri) {
      const missing = model.locale === 'en'
        ? `Image asset missing, cannot inline: ${file}`
        : `图片资产缺失，无法内联：${file}`;
      return `<figure class="panel">${caption}<div class="placeholder">${escapeHtml(missing)}</div></figure>`;
    }
    return `<figure class="panel">${caption}<img src="${dataUri}" alt="${escapeHtml(title)}" /></figure>`;
  }
  return `<figure class="panel">
  ${caption}
  <a href="${escapeHtml(file)}" title="${escapeHtml(file)}"><img src="${escapeHtml(file)}" alt="${escapeHtml(title)}" /></a>
</figure>`;
}

function renderRegionsTable(regions, locale) {
  const labels = locale.labels ?? {};
  if (!regions || regions.length === 0) {
    return `<p class="muted">${escapeHtml(labels.empty ?? 'no data')}</p>`;
  }
  const rows = [...regions]
    .sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || b.pixels - a.pixels)
    .map((region) => `<tr data-severity="${escapeHtml(region.severity)}">
      <td>#${region.index}</td>
      <td>${region.x}, ${region.y}</td>
      <td>${region.width}×${region.height}</td>
      <td>${region.pixels}</td>
      <td>${pct(region.ratio)}</td>
      <td>${severityBadge(region.severity, locale)}</td>
    </tr>`)
    .join('');
  return `<table class="data sortable" data-sort="severity">
  <thead><tr><th data-sort-key="index">${escapeHtml(labels.id ?? '#')}</th><th data-sort-key="x">${escapeHtml(labels.regions ?? 'Region')} X,Y</th><th data-sort-key="size">${escapeHtml(labels.width ?? 'W')}×${escapeHtml(labels.height ?? 'H')}</th><th data-sort-key="pixels">${escapeHtml(labels.pixels ?? 'Pixels')}</th><th data-sort-key="ratio">${escapeHtml(labels.area ?? 'Share')}</th><th data-sort-key="severity">${escapeHtml(labels.severity ?? 'Severity')}</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`;
}

function renderChecksTable(checks, locale) {
  const labels = locale.labels ?? {};
  const list = sortChecks(checks ?? []);
  if (list.length === 0) return `<p class="muted">${escapeHtml(labels.empty ?? 'no data')}</p>`;
  const rows = list.map((check) => `<tr class="${check.pass ? 'pass-row' : 'fail-row'}" data-severity="${escapeHtml(check.severity)}">
      <td><code>${escapeHtml(check.selector)}</code>${check.label ? `<span class="muted"> ${escapeHtml(check.label)}</span>` : ''}</td>
      <td><code>${escapeHtml(check.property)}</code></td>
      <td>${escapeHtml(check.expected)}</td>
      <td>${escapeHtml(check.actual === '' ? (labels.emptyValue ?? '(empty)') : check.actual)}</td>
      <td>${escapeHtml(check.deltaText || (check.delta ? String(check.delta) : '—'))}</td>
      <td>${check.pass ? `<span class="badge pass">${escapeHtml(labels.pass ?? 'pass')}</span>` : severityBadge(check.severity, locale)}</td>
    </tr>`).join('');
  return `<table class="data sortable" data-sort="severity">
  <thead><tr><th data-sort-key="selector">${escapeHtml(labels.selector ?? 'Selector')}</th><th data-sort-key="property">${escapeHtml(labels.property ?? 'Property')}</th><th data-sort-key="expected">${escapeHtml(labels.expected ?? 'Expected')}</th><th data-sort-key="actual">${escapeHtml(labels.actual ?? 'Actual')}</th><th data-sort-key="delta">${escapeHtml(labels.delta ?? 'Delta')}</th><th data-sort-key="severity">${escapeHtml(labels.result ?? 'Result')}</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`;
}

function distributionRow(title, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const text = entries.slice(0, 8).map((entry) => `${entry.value}×${entry.count}`).join(' · ');
  return `<div class="fixture-row"><dt>${escapeHtml(title)}</dt><dd>${escapeHtml(text)}</dd></div>`;
}

function renderIssuesTable(issues, locale) {
  const labels = locale.labels ?? {};
  const list = sortIssues(issues ?? []);
  if (list.length === 0) return `<p class="muted">${escapeHtml(labels.empty ?? 'no data')}</p>`;
  const rows = list.map((issue) => `<tr data-severity="${escapeHtml(issue.severity)}">
      <td>${escapeHtml(issue.kind)}</td>
      <td><code>${escapeHtml(issue.selector)}</code></td>
      <td>${escapeHtml(issue.detail)}</td>
      <td>${severityBadge(issue.severity, locale)}</td>
    </tr>`).join('');
  return `<table class="data sortable" data-sort="severity">
  <thead><tr><th data-sort-key="kind">${escapeHtml(labels.kind ?? 'Kind')}</th><th data-sort-key="selector">${escapeHtml(labels.selector ?? 'Selector')}</th><th data-sort-key="detail">${escapeHtml(labels.detail ?? 'Detail')}</th><th data-sort-key="severity">${escapeHtml(labels.severity ?? 'Severity')}</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`;
}

function renderFixes(fixes, locale) {  if (!fixes || fixes.length === 0) return `<p class="muted">${escapeHtml(locale.labels?.empty ?? 'no data')}</p>`;
  const items = fixes.map((fix) => `<li>
    ${severityBadge(fix.priority, locale)}
    <strong>${escapeHtml(fix.target)}</strong>
    <span class="muted">[${escapeHtml(fix.source)}]</span>
    <div>${escapeHtml(fix.action)}</div>
  </li>`).join('');
  return `<ol class="fixes">${items}</ol>`;
}

function renderFixture(model, locale) {
  const labels = locale.labels ?? {};
  const profile = model.profile ?? {};
  const designSource = profile.designSource ?? { kind: 'none' };
  const designRef = [designSource.mcpServer, designSource.artboard, designSource.path, designSource.note]
    .filter((value) => typeof value === 'string' && value !== '')
    .join(' · ');
  const rows = [
    [labels.tool ?? 'Tool', `${TOOL_NAME}@${TOOL_VERSION}`],
    [labels.node ?? 'Node', model.node ?? '—'],
    [labels.generatedAt ?? 'Generated', timestampText(model.generatedAt)],
    [labels.profile ?? 'Profile', profile.id ? `${profile.id}（${profile.label ?? ''}）` : '—'],
    [labels.profilePath ?? 'Profile path', profile.path ?? '—'],
    [labels.designKind ?? 'Design source', designSource.kind ?? 'none'],
    [labels.designRef ?? 'Design reference', designRef || '—'],
    ...evidenceRows(model, locale),
    ...styleBaselineRows(model, locale),
    // 本次实际视口、档案设备档、差异画布是三件事，分开列出，避免 1280 与 1440 混写。
    [labels.viewportActual ?? 'Run viewport (capture/probe)', model.viewport
      ? `${model.viewport.width ?? '—'}×${model.viewport.height ?? '—'} @${model.viewport.dpr ?? 1}x`
      : '—'],
    [labels.profileDevice ?? 'Profile device', profile.device
      ? `${profile.device.id} · ${profile.device.width}×${profile.device.height} @${profile.device.dpr ?? 1}x`
      : '—'],
    ...(model.canvas ? [[labels.diffCanvas ?? 'Diff canvas', `${model.canvas.width}×${model.canvas.height}`]] : []),
    [labels.threshold ?? 'Pass line', pct(model.threshold)],
    ...thresholdRows(model, locale),
    [labels.tolerance ?? 'Pixel tolerance', String(model.tolerance ?? '—')],
    [labels.scale ?? 'Scale', fmt(model.scale, 3)],
    [labels.url ?? 'URL', model.url ?? '—'],
    [labels.knownIssues ?? 'Known issues', String((profile.knownIssues ?? []).length)],
    [labels.notes ?? 'Notes', profile.notes || '—'],
  ];
  const items = rows.map(([key, value]) => `<div class="fixture-row"><dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('');
  const artifacts = Object.entries(model.artifacts ?? {})
    .map(([key, value]) => `<div class="fixture-row"><dt>${escapeHtml(key)}</dt><dd><code>${escapeHtml(value)}</code></dd></div>`)
    .join('');
  const known = (profile.knownIssues ?? []).length > 0
    ? `<ul class="known-issues">${profile.knownIssues.map((issue) => `<li>${escapeHtml(issue)}</li>`).join('')}</ul>`
    : '';
  return `<dl class="fixture">${items}</dl>${known}
  ${renderWarnings(model.warnings, locale)}
  <h3>${escapeHtml(locale.labels?.artifact ?? 'Artifacts')}</h3>
  <dl class="fixture">${artifacts}</dl>`;
}

/** 审计运行的显式声明：只做了审计探针，没有可对照的设计稿 / ui-spec（T6-L1）。 */
function auditDisclosure(model, locale) {
  return locale.labels?.auditDisclosure
    ?? (model.locale === 'en'
      ? 'No design comparison in this audit run; only audit probes ran (ui_probe without expected), so there is no design image or ui-spec to compare against.'
      : '本次未做设计比对（审计运行）；本次只跑了审计探针（ui_probe 不带 expected），没有可对照的设计稿或 ui-spec。');
}

/** 风格指标的行数据（参考 / 产出 / 差异）；没有 style 数据时返回空数组。 */
function styleRows(style, locale) {
  const labels = locale.labels ?? {};
  const deltas = style?.deltas ?? {};
  const reference = style?.reference ?? {};
  const output = style?.output ?? {};
  const absolute = (a, b) => (Number.isFinite(Number(a)) && Number.isFinite(Number(b))
    ? Math.abs(Number(a) - Number(b))
    : undefined);
  return [
    { key: 'paletteDistance', label: labels.stylePaletteDistance ?? '色板距离', reference: '—', output: '—', delta: fmt(deltas.paletteDistance) },
    { key: 'luma', label: labels.styleLuma ?? '明度', reference: fmt(reference.meanLuma), output: fmt(output.meanLuma), delta: fmt(deltas.luma) },
    { key: 'sat', label: labels.styleSat ?? '饱和度', reference: fmt(reference.meanSat), output: fmt(output.meanSat), delta: fmt(deltas.sat) },
    { key: 'edgeDensity', label: labels.styleEdge ?? '边缘密度', reference: fmt(reference.edgeDensity), output: fmt(output.edgeDensity), delta: fmt(deltas.edgeDensity) },
    { key: 'fillRatio', label: labels.styleFill ?? '填充率', reference: fmt(reference.fillRatio), output: fmt(output.fillRatio), delta: fmt(deltas.fillRatio) },
    { key: 'flatRatio', label: labels.styleFlat ?? '主色覆盖率', reference: fmt(reference.flatRatio), output: fmt(output.flatRatio), delta: fmt(absolute(reference.flatRatio, output.flatRatio)) },
    { key: 'colorCount', label: labels.styleColorCount ?? '颜色数', reference: fmt(reference.colorCount), output: fmt(output.colorCount), delta: fmt(absolute(reference.colorCount, output.colorCount)) },
  ];
}

function stylePaletteText(palette) {
  return (palette ?? [])
    .map((entry) => `${entry.color} ${pct(entry.ratio)}`)
    .join(' · ');
}

function renderStyleTable(style, locale) {
  const labels = locale.labels ?? {};
  const rows = styleRows(style, locale).map((row) => `<tr>
      <td>${escapeHtml(row.label)}</td>
      <td>${escapeHtml(row.reference)}</td>
      <td>${escapeHtml(row.output)}</td>
      <td>${escapeHtml(row.delta)}</td>
    </tr>`).join('');
  return `<table class="data" data-sort="none">
  <thead><tr><th>${escapeHtml(labels.styleMetric ?? '指标')}</th><th>${escapeHtml(labels.styleReference ?? '参考')}</th><th>${escapeHtml(labels.styleOutput ?? '产出')}</th><th>${escapeHtml(labels.styleDelta ?? '差异')}</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`;
}

function renderStylePalette(title, palette) {
  if (!Array.isArray(palette) || palette.length === 0) return '';
  const chips = palette.map((entry) => `<span class="swatch" style="background:${escapeHtml(entry.color)}" title="${escapeHtml(entry.color)}"></span><code>${escapeHtml(entry.color)}</code> <span class="muted">${pct(entry.ratio)}</span>`).join(' &nbsp; ');
  return `<p class="palette-line"><span class="muted">${escapeHtml(title)}</span> ${chips}</p>`;
}

/** 报告「风格指标」段：只展示证据，不输出 pass/fail；没有数据时整段省略。 */
function renderStyleSection(style, locale) {
  if (!style || !style.reference || !style.output) return '';
  const labels = locale.labels ?? {};
  const notes = (style.notes ?? []).map((note) => `<li>${escapeHtml(note)}</li>`).join('');
  const referencePalette = (style.reference.contentPalette ?? style.reference.palette ?? []).slice(0, 8);
  const outputPalette = (style.output.contentPalette ?? style.output.palette ?? []).slice(0, 8);
  return `<h2 id="style">${escapeHtml(locale.nav?.style ?? '风格指标')}</h2>
<p class="note">${escapeHtml(labels.styleHint ?? '风格指标只作证据，不参与 pass/fail 判定。')}</p>
<div class="cards">
  <div class="card"><div class="card-label">${escapeHtml(labels.styleScore ?? '风格分')}</div><div class="card-value">${escapeHtml(fmt(style.score))}</div><div class="card-sub">${escapeHtml(labels.stylePaletteDistance ?? '色板距离')} ${escapeHtml(fmt(style.deltas?.paletteDistance))}</div></div>
  <div class="card"><div class="card-label">${escapeHtml(labels.stylePaletteDistance ?? '色板距离')}</div><div class="card-value">${escapeHtml(fmt(style.deltas?.paletteDistance))}</div><div class="card-sub">${escapeHtml(`${labels.styleReference ?? '参考'} ${referencePalette.length} · ${labels.styleOutput ?? '产出'} ${outputPalette.length}`)}</div></div>
</div>
${renderStyleTable(style, locale)}
${renderStylePalette(labels.styleReference ?? '参考色板', referencePalette)}
${renderStylePalette(labels.styleOutput ?? '产出色板', outputPalette)}
${notes ? `<ul class="style-notes">${notes}</ul>` : ''}`;
}

function markdownStyleLines(style, locale) {
  const labels = locale.labels ?? {};
  const lines = [];
  lines.push(`## ${locale.nav?.style ?? '风格指标'}`, '');
  lines.push(`> ${labels.styleHint ?? '风格指标只作证据，不参与 pass/fail 判定。'}`, '');
  lines.push(`- ${labels.styleScore ?? '风格分'}: **${fmt(style.score)}**`);
  lines.push('');
  lines.push(`| ${labels.styleMetric ?? '指标'} | ${labels.styleReference ?? '参考'} | ${labels.styleOutput ?? '产出'} | ${labels.styleDelta ?? '差异'} |`);
  lines.push('| --- | --- | --- | --- |');
  for (const row of styleRows(style, locale)) {
    lines.push(`| ${escapeMd(row.label)} | ${escapeMd(row.reference)} | ${escapeMd(row.output)} | ${escapeMd(row.delta)} |`);
  }
  lines.push('');
  const referencePalette = stylePaletteText((style.reference?.contentPalette ?? style.reference?.palette ?? []).slice(0, 10));
  const outputPalette = stylePaletteText((style.output?.contentPalette ?? style.output?.palette ?? []).slice(0, 10));
  if (referencePalette) lines.push(`- ${labels.styleReference ?? '参考色板'}: ${referencePalette}`);
  if (outputPalette) lines.push(`- ${labels.styleOutput ?? '产出色板'}: ${outputPalette}`);
  if ((style.notes ?? []).length > 0) {
    lines.push('', ...style.notes.map((note) => `- ${note}`));
  }
  lines.push('');
  return lines;
}

/**
 * 基线段文案：优先 locale 里的 key；当前 locale 文件不带这些 key 时按模型语言兜底，
 * 保证英文报告不出现硬编码中文。
 */
function baselineLabels(locale, model) {
  const english = String(model?.locale ?? 'zh').toLowerCase().startsWith('en');
  const labels = locale.labels ?? {};
  const nav = locale.nav ?? {};
  return {
    nav: nav.baseline ?? (english ? 'Baseline comparison' : '基线对比'),
    hint: labels.baselineHint
      ?? (english
        ? 'Compared against saved baseline screenshots; the pass line was frozen when each baseline was saved.'
        : '与保存的基线截图比较；合格线在建基线时冻结，用来发现“已经做对的地方被改坏”。'),
    name: labels.baselineName ?? (english ? 'Baseline' : '基线名'),
    savedAt: labels.baselineSavedAt ?? (english ? 'Baseline saved' : '基线时间'),
    comparedAt: labels.baselineComparedAt ?? (english ? 'Compared at' : '对比时间'),
    score: labels.baselineScore ?? (english ? 'Score' : '分数'),
    result: labels.baselineResult ?? (english ? 'Result' : '结果'),
  };
}

function baselineBadge(pass, locale) {
  const labels = locale.labels ?? {};
  return pass
    ? `<span class="badge pass">${escapeHtml(labels.pass ?? '通过')}</span>`
    : `<span class="badge sev-high">${escapeHtml(labels.fail ?? '未通过')}</span>`;
}

/** 报告「基线对比」段：没有可采信的 compare.json 时整段省略。 */
function renderBaselineSection(baselines, locale, model) {
  if (!Array.isArray(baselines) || baselines.length === 0) return '';
  const text = baselineLabels(locale, model);
  const rows = baselines.map((entry) => `<tr class="${entry.pass === true ? 'pass-row' : 'fail-row'}">
      <td><code>${escapeHtml(entry.name)}</code></td>
      <td>${escapeHtml(timestampText(entry.baselineCreatedAt))}</td>
      <td>${escapeHtml(timestampText(entry.compareAt))}</td>
      <td>${escapeHtml(pct(entry.score))}</td>
      <td>${entry.pass === null ? '—' : baselineBadge(entry.pass, locale)}</td>
    </tr>`).join('');
  return `<h2 id="baseline">${escapeHtml(text.nav)}</h2>
<p class="note">${escapeHtml(text.hint)}</p>
<table class="data" data-sort="none">
  <thead><tr><th>${escapeHtml(text.name)}</th><th>${escapeHtml(text.savedAt)}</th><th>${escapeHtml(text.comparedAt)}</th><th>${escapeHtml(text.score)}</th><th>${escapeHtml(text.result)}</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`;
}

function markdownBaselineLines(baselines, locale, model) {
  const text = baselineLabels(locale, model);
  const lines = [];
  lines.push(`## ${text.nav}`, '');
  lines.push(`> ${text.hint}`, '');
  lines.push(`| ${text.name} | ${text.savedAt} | ${text.comparedAt} | ${text.score} | ${text.result} |`);
  lines.push('| --- | --- | --- | --- | --- |');
  for (const entry of baselines) {
    const result = entry.pass === null ? '—' : entry.pass ? (locale.labels?.pass ?? '通过') : (locale.labels?.fail ?? '未通过');
    lines.push(`| ${escapeMd(entry.name)} | ${escapeMd(timestampText(entry.baselineCreatedAt))} | ${escapeMd(timestampText(entry.compareAt))} | ${escapeMd(pct(entry.score))} | ${result} |`);
  }
  lines.push('');
  return lines;
}


// ---------------------------------------------------------------- 设计评审段（designHash 门）
//
// 评审门只做「可验证」：评审文件是否绑定当前设计包、verdict 是否合法、reviewer 是否可读。
// 它不改变像素 pass 语义，也不替人判断评审质量——哈希一致 ≠ 评审正确，只防伪造/过期。

/** 设计评审段文案：locale 可覆盖；没有对应 key 时按报告语言兜底。 */
function reviewText(locale, model) {
  const english = String(model?.locale ?? 'zh').toLowerCase().startsWith('en');
  const labels = locale.labels ?? {};
  const nav = locale.nav ?? {};
  return {
    nav: nav.review ?? (english ? 'Design review' : '设计评审'),
    verdict: labels.reviewVerdict ?? (english ? 'Verdict' : '评审结论'),
    hashState: labels.reviewHashState ?? (english ? 'Design package hash' : '设计包哈希'),
    match: labels.reviewHashMatch ?? (english ? 'consistent with the current design package' : '与当前设计包一致'),
    mismatch: labels.reviewHashMismatch ?? (english ? 'differs from the current design package' : '与当前设计包不一致'),
    designHash: labels.reviewDesignHash ?? (english ? 'designHash recorded in review' : '评审记录的 designHash'),
    actualHash: labels.reviewActualHash ?? (english ? 'Current design package hash' : '当前设计包哈希'),
    reviewer: labels.reviewReviewer ?? (english ? 'Reviewer' : '评审者'),
    reviewedAt: labels.reviewReviewedAt ?? (english ? 'Reviewed at' : '评审时间'),
    file: labels.reviewFile ?? (english ? 'Review file' : '评审文件'),
    fileCount: labels.reviewFileCount ?? (english ? 'Design files hashed' : '参与哈希的设计文件数'),
    findings: labels.reviewFindings ?? (english ? 'Review findings' : '评审 findings 条数'),
    invalid: labels.reviewInvalid ?? (english ? 'DESIGN REVIEW INVALID' : '设计评审无效'),
    invalidBadge: labels.reviewInvalidBadge ?? (english ? 'invalid' : '无效'),
    notPass: labels.reviewNotPass ?? (english
      ? 'The design review verdict is not pass; the design gate is not satisfied. This does not change the pixel pass line.'
      : '设计评审结论不是 pass：设计评审门未通过。这不改变本报告的像素 pass 判定。'),
    disclaimer: labels.reviewDisclaimer ?? (english
      ? 'A matching hash only proves this review was written against the current design package (anti-tamper / anti-stale). It does not prove the review itself is correct; read the findings.'
      : '哈希一致只证明评审针对当前设计包（防伪造/防过期），不等于评审正确；评审质量仍要人看 findings。'),
  };
}

/** 设计评审摘要：给报告的模型字段，工具返回与 meta 共用同一份结构。 */
function summarizeDesignReview(validation, runDir) {
  const review = isPlainObject(validation?.review) ? validation.review : {};
  const reviewer = isPlainObject(validation?.reviewer) ? validation.reviewer : undefined;
  return {
    valid: validation?.valid === true,
    reason: typeof validation?.reason === 'string' ? validation.reason : '',
    verdict: typeof validation?.verdict === 'string' ? validation.verdict : '',
    designHash: typeof validation?.designHash === 'string' ? validation.designHash : undefined,
    actualHash: typeof validation?.actualHash === 'string' ? validation.actualHash : undefined,
    reviewer,
    reviewedAt: typeof validation?.reviewedAt === 'string' ? validation.reviewedAt : undefined,
    reviewPath: typeof validation?.reviewPath === 'string' ? relOrAbs(runDir, validation.reviewPath) : undefined,
    fileCount: Number.isFinite(Number(validation?.fileCount)) ? Number(validation.fileCount) : undefined,
    findings: Array.isArray(review.findings) ? review.findings.length : undefined,
  };
}

/** 只有评审文件存在时才返回摘要；没有评审文件时整段省略。 */
function discoverDesignReview(runDir, cwd) {
  if (!runDir) return undefined;
  const reviewFile = join(runDir, 'review', 'design-review.json');
  if (!existsSync(reviewFile)) return undefined;
  const validation = validateDesignReview({
    runDir,
    designDir: join(runDir, 'design'),
    cwd,
  });
  return summarizeDesignReview(validation, runDir);
}

function reviewHashMatches(review) {
  return typeof review?.designHash === 'string'
    && typeof review?.actualHash === 'string'
    && review.designHash === review.actualHash;
}

/** HTML 徽标：valid:false 一律红色；valid 时按 verdict 上色。 */
function reviewVerdictBadge(review, locale, model) {
  const text = reviewText(locale, model);
  if (review.valid !== true) {
    return `<span class="badge sev-high">${escapeHtml(text.invalidBadge)}</span>`;
  }
  if (review.verdict === 'pass') return '<span class="badge pass">pass</span>';
  if (review.verdict === 'needs_revision') return '<span class="badge sev-medium">needs_revision</span>';
  return `<span class="badge sev-high">${escapeHtml(review.verdict || 'reject')}</span>`;
}

/** 报告「设计评审」段（HTML）：没有评审文件时整段省略；无效评审显著提示。 */
function renderReviewSection(review, locale, model) {
  if (!review) return '';
  const text = reviewText(locale, model);
  const matches = reviewHashMatches(review);
  const reviewer = isPlainObject(review.reviewer) ? review.reviewer : {};
  const reviewerText = [reviewer.sessionId, reviewer.cwd]
    .filter((value) => typeof value === 'string' && value !== '')
    .join(' · ') || '—';
  const rows = [
    [text.verdict, `${reviewVerdictBadge(review, locale, model)}${review.verdict ? ` <code>${escapeHtml(review.verdict)}</code>` : ''}`],
    [text.hashState, `<span class="${matches ? 'hash-ok' : 'hash-bad'}">${escapeHtml(matches ? text.match : text.mismatch)}</span>`],
    [text.designHash, `<code>${escapeHtml(review.designHash ?? '—')}</code>`],
    [text.actualHash, `<code>${escapeHtml(review.actualHash ?? '—')}</code>`],
    [text.reviewer, escapeHtml(reviewerText)],
    [text.reviewedAt, escapeHtml(review.reviewedAt ? timestampText(review.reviewedAt) : '—')],
    [text.file, `<code>${escapeHtml(review.reviewPath ?? '—')}</code>`],
    [text.fileCount, String(review.fileCount ?? '—')],
    [text.findings, String(review.findings ?? '—')],
  ];
  const alert = review.valid !== true
    ? `<p class="alert">⚠ ${escapeHtml(text.invalid)}：${escapeHtml(review.reason || '—')}</p>`
    : review.verdict !== 'pass'
      ? `<p class="alert">⚠ ${escapeHtml(text.notPass)}</p>`
      : '';
  const items = rows.map(([key, value]) => `<div class="fixture-row"><dt>${escapeHtml(key)}</dt><dd>${value}</dd></div>`).join('');
  return `<h2 id="review">${escapeHtml(text.nav)}</h2>
${alert}
<dl class="fixture">${items}</dl>
<p class="note">${escapeHtml(text.disclaimer)}</p>`;
}

/** 报告「设计评审」段（Markdown）：与 HTML 展示同一份证据。 */
function markdownReviewLines(review, locale, model) {
  const text = reviewText(locale, model);
  const matches = reviewHashMatches(review);
  const reviewer = isPlainObject(review.reviewer) ? review.reviewer : {};
  const reviewerText = [reviewer.sessionId, reviewer.cwd]
    .filter((value) => typeof value === 'string' && value !== '')
    .join(' · ') || '—';
  const lines = [`## ${text.nav}`, ''];
  if (review.valid !== true) lines.push(`> ⚠ **${text.invalid}**：${escapeMd(review.reason || '—')}`, '');
  else if (review.verdict !== 'pass') lines.push(`> ⚠ ${text.notPass}`, '');
  lines.push(`- ${text.verdict}: **${review.verdict || '—'}**`);
  lines.push(`- ${text.hashState}: **${matches ? text.match : text.mismatch}**`);
  if (review.designHash) lines.push(`- ${text.designHash}: \`${review.designHash}\``);
  if (review.actualHash) lines.push(`- ${text.actualHash}: \`${review.actualHash}\``);
  lines.push(`- ${text.reviewer}: ${escapeMd(reviewerText)}`);
  lines.push(`- ${text.reviewedAt}: ${review.reviewedAt ? timestampText(review.reviewedAt) : '—'}`);
  lines.push(`- ${text.file}: \`${review.reviewPath ?? '—'}\``);
  lines.push(`- ${text.fileCount}: ${review.fileCount ?? '—'}`);
  lines.push(`- ${text.findings}: ${review.findings ?? '—'}`);
  lines.push('', `> ${text.disclaimer}`, '');
  return lines;
}


function renderHtml(model, locale, options = {}) {
  const labels = locale.labels ?? {};
  const nav = locale.nav ?? {};
  // inline 模式：图片走 data URI，报告中不出现任何相对路径引用（自包含副本）。
  const inlineImages = isPlainObject(options.inlineImages) ? options.inlineImages : undefined;
  const inlineMode = options.inline === true || inlineImages !== undefined;
  const english = String(model.locale ?? 'zh').toLowerCase().startsWith('en');
  const modeText = locale.mode?.[model.mode] ?? model.mode;
  const tone = scoreTone(model.score, model.threshold);
  const scoreText = Number.isFinite(Number(model.score)) ? `${(Number(model.score) * 100).toFixed(2)}%` : '—';
  const rounds = (model.history ?? []).length || (Number.isFinite(Number(model.score)) ? 1 : 0);
  const checkSummary = model.probe?.summary ?? {};
  const regionSummary = (model.regions ?? []).reduce((acc, region) => {
    acc[region.severity] = (acc[region.severity] ?? 0) + 1;
    return acc;
  }, {});

  const card = (label, value, extra = '', valueClass = '') => `<div class="card"><div class="card-label">${escapeHtml(label)}</div><div class="card-value ${valueClass}">${value}</div>${extra}</div>`;
  const probeLine = (() => {
    const probe = model.probe;
    if (!probe) return labels.empty ?? '';
    if (probe.mode === 'spec') {
      const s = probe.summary ?? {};
      const misses = s.selectorMisses
        ? fillTemplate(labels.probeMissSuffix ?? ' · selector misses {count}', { count: s.selectorMisses })
        : '';
      return fillTemplate(labels.probeSpec ?? 'Spec mode · {total} checks · {passed} passed · {failed} failed (high {high} / medium {medium} / low {low}){misses}', {
        total: s.total ?? 0,
        passed: s.passed ?? 0,
        failed: s.failed ?? 0,
        high: s.high ?? 0,
        medium: s.medium ?? 0,
        low: s.low ?? 0,
        misses,
      });
    }
    const s = probe.summary ?? {};
    return fillTemplate(labels.probeAudit ?? 'Audit mode · {total} findings (high {high} / medium {medium} / low {low})', {
      total: s.total ?? 0,
      high: s.high ?? 0,
      medium: s.medium ?? 0,
      low: s.low ?? 0,
    });
  })();

  return `<!doctype html>
<html lang="${model.locale === 'en' ? 'en' : 'zh-CN'}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(model.title)}</title>
<style>
:root{
  --bg:#f6f8fb; --panel:#ffffff; --ink:#0f172a; --muted:#64748b; --line:#e2e8f0;
  --good:#15803d; --warn:#b45309; --bad:#b91c1c; --brand:#2563eb;
  --high:#b91c1c; --medium:#b45309; --low:#475569; --pass:#15803d;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--ink)}
body{font:14px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--brand)}
.wrap{max-width:1180px;margin:0 auto;padding:28px 20px 64px}
header.top{display:flex;flex-wrap:wrap;gap:16px;align-items:flex-end;justify-content:space-between;border-bottom:1px solid var(--line);padding-bottom:18px;margin-bottom:22px}
h1{font-size:22px;margin:0 0 6px}
h2{font-size:16px;margin:34px 0 12px;padding-top:6px;border-top:1px solid var(--line)}
h3{font-size:13px;margin:18px 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.muted{color:var(--muted)}
.sub{color:var(--muted);font-size:13px}
nav.toc{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0 4px}
nav.toc a{font-size:12px;text-decoration:none;border:1px solid var(--line);background:var(--panel);border-radius:999px;padding:4px 10px;color:var(--ink)}
nav.toc a:hover{border-color:var(--brand);color:var(--brand)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.card-label{font-size:12px;color:var(--muted);letter-spacing:.02em}
.card-value{font-size:20px;font-weight:600;margin-top:4px;word-break:break-all}
.card-value.good{color:var(--good)} .card-value.warn{color:var(--warn)} .card-value.bad{color:var(--bad)}
.card-sub{font-size:12px;color:var(--muted);margin-top:4px}
.chart{width:100%;height:auto;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:6px 4px}
.chart .grid{stroke:#eef2f7;stroke-width:1}
.chart .axis-label{fill:#94a3b8;font-size:11px}
.chart .line{fill:none;stroke:#2563eb;stroke-width:2.5;stroke-linejoin:round;stroke-linecap:round}
.chart .dot.good{fill:#15803d} .chart .dot.warn{fill:#b45309} .chart .dot.bad{fill:#b91c1c} .chart .dot.unknown{fill:#64748b}
.chart .dot-label{fill:#334155;font-size:11px;font-weight:600}
.chart .threshold{stroke:#b91c1c;stroke-width:1.5;stroke-dasharray:6 5;opacity:.7}
.chart .threshold-label{fill:#b91c1c;font-size:11px}
.chart .chart-empty{fill:#94a3b8;font-size:13px}
.panels{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px}
.panel{margin:0;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px}
.panel figcaption{font-size:12px;color:var(--muted);display:flex;justify-content:space-between;gap:8px;margin-bottom:8px}
.panel img{width:100%;height:auto;display:block;border-radius:6px;background:#f8fafc;border:1px solid #eef2f7}
.panel a{display:block}
.placeholder{min-height:160px;display:flex;align-items:center;justify-content:center;border:1px dashed var(--line);border-radius:6px;color:var(--muted);font-size:12px;text-align:center;padding:16px;background:#fbfcfe}
table.data{width:100%;border-collapse:collapse;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden;font-size:13px}
table.data th,table.data td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
table.data th{background:#f8fafc;font-weight:600;font-size:12px;color:#475569;white-space:nowrap}
table.data tr:last-child td{border-bottom:none}
table.data tr.fail-row td{background:#fffdfd}
table.data code{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:#f1f5f9;padding:1px 4px;border-radius:4px}
.badge{display:inline-block;font-size:11px;line-height:1.7;border-radius:999px;padding:0 8px;border:1px solid transparent;white-space:nowrap}
.badge.sev-high{background:#fef2f2;color:var(--high);border-color:#fecaca}
.badge.sev-medium{background:#fffbeb;color:var(--medium);border-color:#fde68a}
.badge.sev-low{background:#f1f5f9;color:var(--low);border-color:#e2e8f0}
.badge.pass{background:#f0fdf4;color:var(--pass);border-color:#bbf7d0}
ol.fixes{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 18px 14px 34px;margin:0}
ol.fixes li{margin:8px 0}
ol.fixes strong{font-weight:600}
dl.fixture{display:block;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin:0}
.fixture-row{display:grid;grid-template-columns:max-content 1fr;gap:2px 18px;padding:2px 0}
dl.fixture dt{color:var(--muted);font-size:12px}
dl.fixture dd{margin:0;word-break:break-all}
ul.known-issues{margin:10px 0 0;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 16px 12px 30px}
footer{margin-top:40px;padding-top:14px;border-top:1px solid var(--line);color:var(--muted);font-size:12px;display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between}
.note{font-size:12px;color:var(--muted);margin:6px 0 12px}
.alert{margin:10px 0 12px;padding:10px 14px;border:1px solid #fecaca;background:#fef2f2;color:var(--bad);border-radius:8px;font-size:13px}
.hash-ok{color:var(--good);font-weight:600}
.hash-bad{color:var(--bad);font-weight:600}
.palette-line{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin:10px 0;font-size:12px}
.swatch{display:inline-block;width:12px;height:12px;border-radius:3px;border:1px solid rgba(15,23,42,.18);vertical-align:-1px;margin-right:4px}
ul.style-notes{margin:10px 0 0;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 16px 12px 30px;font-size:12px;color:#334155}
ul.style-notes li{margin:4px 0}
@media (max-width:640px){
  .wrap{padding:18px 12px 40px}
  h1{font-size:18px}
  .card-value{font-size:17px}
  table.data{display:block;overflow-x:auto;white-space:nowrap}
  dl.fixture{grid-template-columns:1fr}
}
@media print{
  body{background:#fff}
  nav.toc{display:none}
  .panel img{max-height:320px;object-fit:contain}
}
</style>
</head>
<body>
<div class="wrap">
<header class="top">
  <div>
    <h1>${escapeHtml(model.title)}</h1>
    <div class="sub">${escapeHtml(labels.generatedAt ?? 'Generated')}: ${timestampText(model.generatedAt)} · ${escapeHtml(TOOL_NAME)}@${escapeHtml(TOOL_VERSION)} · ${escapeHtml(labels.mode ?? 'Mode')}: ${escapeHtml(modeText)}</div>
    ${inlineMode ? `<div class="sub">${escapeHtml(labels.inlineNote ?? (english ? 'Self-contained copy: images are embedded as data URIs, so it opens in previewers / HTTP contexts without extra files.' : '自包含副本：图片以 data URI 内联，可在预览器 / HTTP 环境直接打开，不依赖同目录图片。'))}</div>` : ''}
  </div>
  <div class="sub">${escapeHtml(labels.url ?? 'URL')}: <span>${escapeHtml(model.url ?? '—')}</span></div>
</header>

<nav class="toc">
  <a href="#overview">${escapeHtml(nav.overview ?? 'Overview')}</a>
  ${model.review ? `<a href="#review">${escapeHtml(reviewText(locale, model).nav)}</a>` : ''}
  <a href="#timings">${escapeHtml(nav.timings ?? 'Run info')}</a>
  <a href="#score">${escapeHtml(nav.score ?? 'Score')}</a>
  <a href="#images">${escapeHtml(nav.images ?? 'Images')}</a>
  ${model.style ? `<a href="#style">${escapeHtml(nav.style ?? 'Style metrics')}</a>` : ''}
  ${model.baselines?.length ? `<a href="#baseline">${escapeHtml(baselineLabels(locale, model).nav)}</a>` : ''}
  <a href="#regions">${escapeHtml(nav.regions ?? 'Regions')}</a>
  <a href="#checks">${escapeHtml(nav.checks ?? 'Checks')}</a>
  <a href="#issues">${escapeHtml(nav.issues ?? 'Issues')}</a>
  <a href="#fixes">${escapeHtml(nav.fixes ?? 'Fixes')}</a>
  <a href="#fixture">${escapeHtml(nav.fixture ?? 'Fixture')}</a>
</nav>

<h2 id="overview">${escapeHtml(nav.overview ?? 'Overview')}</h2>
<div class="cards">
  ${card(labels.score ?? 'Fidelity', escapeHtml(scoreText), `<div class="card-sub">${escapeHtml(labels.threshold ?? 'Pass line')} ${pct(model.threshold)} · ${escapeHtml(labels.diffRatio ?? 'Diff ratio')} ${pct(model.diffRatio)}</div>`, tone)}
  ${card(labels.rounds ?? 'Rounds', String(rounds), `<div class="card-sub">${escapeHtml(labels.history ?? 'Round scores')}: ${escapeHtml((model.history ?? []).map((entry) => fmt(entry.score, 3)).join(' → ') || '—')}</div>`)}
  ${card(labels.mode ?? 'Mode', escapeHtml(modeText), `<div class="card-sub">${escapeHtml(labels.designKind ?? 'Design source')}: ${escapeHtml(model.profile?.designSource?.kind ?? 'none')}</div>`)}
  ${card(labels.regions ?? 'Regions', String((model.regions ?? []).length), `<div class="card-sub">${escapeHtml(labels.severity ?? 'Severity')}: ${escapeHtml(locale.severity?.high ?? 'High')} ${regionSummary.high ?? 0} · ${escapeHtml(locale.severity?.medium ?? 'Medium')} ${regionSummary.medium ?? 0} · ${escapeHtml(locale.severity?.low ?? 'Low')} ${regionSummary.low ?? 0}</div>`)}
  ${card(labels.checks ?? 'Property diffs', `${checkSummary.failed ?? 0} / ${checkSummary.total ?? 0}`, `<div class="card-sub">${escapeHtml(labels.profile ?? 'Profile')}: ${escapeHtml(model.profile?.id ?? '—')} · ${escapeHtml(labels.viewport ?? 'Viewport')}: ${model.viewport?.width ?? '—'}×${model.viewport?.height ?? '—'} @${model.viewport?.dpr ?? 1}x</div>`)}
</div>
${model.modeConflict ? `<p class="note">${escapeHtml(fillTemplate(labels.modeConflict ?? MODE_CONFLICT_TEMPLATE, model.modeConflict))}</p>` : ''}
${renderReviewSection(model.review, locale, model)}
${renderTimingsSection(model, locale)}
${model.styleOnly ? `<p class="note">${escapeHtml(labels.styleOnlyNote ?? '')}</p>` : ''}

<h2 id="score">${escapeHtml(nav.score ?? 'Score')}</h2>
<p class="note">${escapeHtml(labels.history ?? 'Round scores')}: ${escapeHtml((model.history ?? []).map((entry) => `R${entry.round ?? '?'}=${fmt(entry.score, 3)}`).join(' · ') || '—')}</p>
${renderScoreChart(model.history, model.threshold, locale)}

<h2 id="images">${escapeHtml(nav.images ?? 'Images')}</h2>
${model.mode === 'none'
    ? `<p class="note">${escapeHtml(labels.noDesign ?? '')}</p>`
    : ''}
<div class="panels">
  ${imagePanel(labels.design ?? 'Design', 'design', model, model.mode === 'none' ? labels.noDesign ?? '' : labels.empty ?? '', inlineImages)}
  ${imagePanel(labels.shot ?? 'Screenshot', 'shot', model, labels.noShot ?? '', inlineImages)}
  ${imagePanel(labels.diff ?? 'Heatmap', 'diff', model, labels.noDiff ?? '', inlineImages)}
</div>
${model.images?.sideBySide
    ? (inlineMode
      ? `<p class="note">${escapeHtml(labels.sideBySide ?? 'Side by side')}: <code>${escapeHtml(model.images.sideBySide)}</code></p>`
      : `<p class="note">${escapeHtml(labels.sideBySide ?? 'Side by side')}: <a href="${escapeHtml(model.images.sideBySide)}">${escapeHtml(model.images.sideBySide)}</a></p>`)
    : ''}

${renderStyleSection(model.style, locale)}
${renderBaselineSection(model.baselines, locale, model)}

<h2 id="regions">${escapeHtml(nav.regions ?? 'Regions')}</h2>
<p class="note">${escapeHtml(labels.staticSortHint ?? '')}${model.sizeMismatch?.mismatch ? ` · ${escapeHtml(labels.sizeMismatch ?? 'Size mismatch')}: ${model.sizeMismatch.design.width}×${model.sizeMismatch.design.height} vs ${model.sizeMismatch.shot.width}×${model.sizeMismatch.shot.height}` : ''}</p>
${renderRegionsTable(model.regions, locale)}

<h2 id="checks">${escapeHtml(nav.checks ?? 'Checks')}</h2>
<p class="note">${escapeHtml(probeLine)}</p>
${model.probe?.mode === 'audit' ? `<p class="note">${escapeHtml(auditDisclosure(model, locale))}</p>` : ''}
${model.probe?.mode === 'audit'
    ? `<p class="note">${escapeHtml(labels.auditHint ?? '')}</p>`
    : renderChecksTable(model.probe?.mode === 'spec' ? model.probe.checks : [], locale)}
${(model.probe?.selectorMisses ?? []).length > 0
    ? `<h3>${escapeHtml(labels.selector ?? 'Selector')} miss</h3><ul>${model.probe.selectorMisses.map((miss) => `<li><code>${escapeHtml(miss.selector)}</code> ${escapeHtml(miss.label ?? '')}${miss.invalid ? escapeHtml(labels.invalidSelector ?? ' (invalid selector syntax)') : escapeHtml(labels.missingSelector ?? ' (no matching element on the page)')}</li>`).join('')}</ul>`
    : ''}

<h2 id="issues">${escapeHtml(nav.issues ?? 'Issues')}</h2>
${model.probe?.mode === 'spec'
    ? `<p class="note">${escapeHtml(labels.specHint ?? '')}</p>`
    : renderIssuesTable(model.probe?.mode === 'audit' ? model.probe.issues : [], locale)}
${model.probe?.mode === 'audit'
    ? `<h3>${escapeHtml(labels.detail ?? '')}</h3>
<dl class="fixture">
  <div class="fixture-row"><dt>${escapeHtml(labels.severity ?? 'Severity')}</dt><dd>${escapeHtml(locale.severity?.high ?? 'High')} ${model.probe.summary?.high ?? 0} · ${escapeHtml(locale.severity?.medium ?? 'Medium')} ${model.probe.summary?.medium ?? 0} · ${escapeHtml(locale.severity?.low ?? 'Low')} ${model.probe.summary?.low ?? 0}</dd></div>
  <div class="fixture-row"><dt>${escapeHtml(labels.detail ?? 'Detail')}</dt><dd>${escapeHtml(fillTemplate(labels.auditDetail ?? '{elements} elements scanned, overflow {overflow}, missing alt {alt}, focus risks {focus}, suspicious empty states {empty}, inline hard-coded colors {hardcoded}', {
    elements: model.probe.audit?.elementsScanned ?? '—',
    overflow: model.probe.audit?.overflow ?? 0,
    alt: model.probe.audit?.imagesWithoutAlt ?? 0,
    focus: model.probe.audit?.focusRisks ?? 0,
    empty: model.probe.audit?.emptyStates ?? 0,
    hardcoded: model.probe.audit?.hardcodedColors ?? 0,
  }))}</dd></div>
  ${distributionRow(labels.fontSizes ?? 'Font sizes', model.probe.audit?.fontSizes)}
  ${distributionRow(labels.spacing ?? 'Spacing', model.probe.audit?.spacing)}
  ${distributionRow(labels.colors ?? 'Colors', model.probe.audit?.palette)}
</dl>`
    : ''}

<h2 id="fixes">${escapeHtml(nav.fixes ?? 'Fixes')}</h2>
${renderFixes(model.fixes, locale)}

<h2 id="fixture">${escapeHtml(nav.fixture ?? 'Fixture')}</h2>
${renderFixture(model, locale)}

<footer>
  <span>${escapeHtml(locale.footer ?? '')}</span>
  <span>${escapeHtml(TOOL_NAME)}@${escapeHtml(TOOL_VERSION)}</span>
</footer>
</div>
</body>
</html>
`;
}

function renderMarkdown(model, locale) {
  const labels = locale.labels ?? {};
  const lines = [];
  lines.push(`# ${model.title}`, '');
  lines.push(`- ${labels.generatedAt ?? 'Generated'}: ${timestampText(model.generatedAt)}`);
  lines.push(`- ${labels.url ?? 'URL'}: ${model.url ?? '—'}`);
  lines.push(`- ${labels.mode ?? 'Mode'}: ${locale.mode?.[model.mode] ?? model.mode} · ${labels.designKind ?? 'Design source'}: ${model.profile?.designSource?.kind ?? 'none'}`);
  if (model.modeConflict) lines.push(`- ⚠ ${fillTemplate(labels.modeConflict ?? MODE_CONFLICT_TEMPLATE, model.modeConflict)}`);
  lines.push(`- ${labels.score ?? 'Score'}: **${Number.isFinite(Number(model.score)) ? `${(Number(model.score) * 100).toFixed(2)}%` : '—'}**（${labels.threshold ?? 'pass line'} ${pct(model.threshold)}）`);
  lines.push(`- ${labels.profile ?? 'Profile'}: ${model.profile?.id ?? '—'} · ${labels.viewport ?? 'Viewport'}: ${model.viewport?.width ?? '—'}×${model.viewport?.height ?? '—'} @${model.viewport?.dpr ?? 1}x`);
  lines.push('');

  const timings = timingRows(model, locale);
  if (timings.length > 0) {
    lines.push(`## ${locale.nav?.timings ?? 'Run info'}`, '');
    for (const [key, value] of timings) lines.push(`- ${key}: ${value}`);
    lines.push('');
  }
  if (model.styleOnly) {
    lines.push(`> ${labels.styleOnlyNote ?? ''}`, '');
  }

  if (model.review) lines.push(...markdownReviewLines(model.review, locale, model));

  lines.push(`## ${locale.nav?.score ?? 'Score'}`, '');
  lines.push((model.history ?? []).map((entry) => `R${entry.round ?? '?'}=${fmt(entry.score, 3)}`).join(' · ') || (labels.empty ?? ''));
  lines.push('');

  lines.push(`## ${locale.nav?.images ?? 'Images'}`, '');
  if (model.images?.design) lines.push(`![${labels.design ?? 'design'}](${model.images.design})`);
  else lines.push(`> ${labels.noDesign ?? ''}`);
  if (model.images?.shot) lines.push('', `![${labels.shot ?? 'shot'}](${model.images.shot})`);
  if (model.images?.diff) lines.push('', `![${labels.diff ?? 'diff'}](${model.images.diff})`);
  if (model.images?.sideBySide) lines.push('', `[${labels.sideBySide ?? 'side by side'}](${model.images.sideBySide})`);
  lines.push('');

  if (model.style) lines.push(...markdownStyleLines(model.style, locale));
  if (model.baselines?.length) lines.push(...markdownBaselineLines(model.baselines, locale, model));

  lines.push(`## ${locale.nav?.regions ?? 'Regions'}`, '');
  if ((model.regions ?? []).length === 0) lines.push(labels.empty ?? '');
  else {
    lines.push(`| ${labels.id ?? '#'} | X,Y | ${labels.width ?? 'W'}×${labels.height ?? 'H'} | ${labels.pixels ?? 'Pixels'} | ${labels.area ?? 'Share'} | ${labels.severity ?? 'Severity'} |`);
    lines.push('| --- | --- | --- | --- | --- | --- |');
    const sortedRegions = [...model.regions].sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || b.pixels - a.pixels);
    for (const region of sortedRegions) {
      lines.push(`| #${region.index} | ${region.x}, ${region.y} | ${region.width}×${region.height} | ${region.pixels} | ${pct(region.ratio)} | ${locale.severity?.[region.severity] ?? region.severity} |`);
    }
  }
  lines.push('');

  lines.push(`## ${locale.nav?.checks ?? 'Checks'}`, '');
  if (model.probe?.mode === 'spec') {
    const s = model.probe.summary ?? {};
    lines.push(`- ${labels.property ?? 'Property'} checks: ${s.total ?? 0} · pass ${s.passed ?? 0} · fail ${s.failed ?? 0}（high ${s.high ?? 0} / medium ${s.medium ?? 0} / low ${s.low ?? 0}）${s.selectorMisses ? ` · selector misses ${s.selectorMisses}` : ''}`);
    lines.push('');
  } else if (model.probe?.mode === 'audit') {
    const s = model.probe.summary ?? {};
    lines.push(`- audit issues: ${s.total ?? 0}（high ${s.high ?? 0} / medium ${s.medium ?? 0} / low ${s.low ?? 0}）`, '');
    lines.push(`- ${auditDisclosure(model, locale)}`, '');
  }
  const checks = model.probe?.mode === 'spec' ? sortChecks(model.probe.checks) : [];
  if (checks.length === 0) lines.push(labels.empty ?? '');
  else {
    lines.push(`| ${labels.selector ?? 'Selector'} | ${labels.property ?? 'Property'} | ${labels.expected ?? 'Expected'} | ${labels.actual ?? 'Actual'} | ${labels.delta ?? 'Delta'} | ${labels.severity ?? 'Severity'} |`);
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const check of checks) {
      lines.push(`| ${escapeMd(check.selector)} | ${check.property} | ${escapeMd(check.expected)} | ${escapeMd(check.actual)} | ${escapeMd(check.deltaText || '—')} | ${check.pass ? (labels.pass ?? 'pass') : locale.severity?.[check.severity] ?? check.severity} |`);
    }
  }
  lines.push('');

  lines.push(`## ${locale.nav?.issues ?? 'Issues'}`, '');
  const issues = model.probe?.mode === 'audit' ? sortIssues(model.probe.issues) : [];
  if (issues.length === 0) lines.push(labels.empty ?? '');
  else {
    lines.push(`| ${labels.kind ?? 'Kind'} | ${labels.selector ?? 'Selector'} | ${labels.detail ?? 'Detail'} | ${labels.severity ?? 'Severity'} |`);
    lines.push('| --- | --- | --- | --- |');
    for (const issue of issues) {
      lines.push(`| ${issue.kind} | ${escapeMd(issue.selector)} | ${escapeMd(issue.detail)} | ${locale.severity?.[issue.severity] ?? issue.severity} |`);
    }
  }
  lines.push('');

  lines.push(`## ${locale.nav?.fixes ?? 'Fixes'}`, '');
  if ((model.fixes ?? []).length === 0) lines.push(labels.empty ?? '');
  else {
    model.fixes.forEach((fix, index) => {
      lines.push(`${index + 1}. [${locale.severity?.[fix.priority] ?? fix.priority}] **${fix.target}**（${fix.source}）— ${fix.action}`);
    });
  }
  lines.push('');

  lines.push(`## ${locale.nav?.fixture ?? 'Fixture'}`, '');
  const profile = model.profile ?? {};
  const designSource = profile.designSource ?? { kind: 'none' };
  lines.push(`- ${labels.tool ?? 'Tool'}: ${TOOL_NAME}@${TOOL_VERSION}`);
  lines.push(`- ${labels.node ?? 'Node'}: ${model.node ?? '—'}`);
  lines.push(`- ${labels.profile ?? 'Profile'}: ${profile.id ?? '—'} (${profile.path ?? labels.builtin ?? 'built-in'})`);
  lines.push(`- ${labels.designRef ?? 'Design reference'}: ${[designSource.mcpServer, designSource.artboard, designSource.path].filter(Boolean).join(' · ') || '—'}`);
  for (const [key, value] of evidenceRows(model, locale)) lines.push(`- ${key}: ${value}`);
  for (const [key, value] of styleBaselineRows(model, locale)) lines.push(`- ${key}: ${value}`);
  lines.push(`- ${labels.viewportActual ?? 'Run viewport (capture/probe)'}: ${model.viewport ? `${model.viewport.width ?? '—'}×${model.viewport.height ?? '—'} @${model.viewport.dpr ?? 1}x` : '—'}`);
  lines.push(`- ${labels.profileDevice ?? 'Profile device'}: ${profile.device ? `${profile.device.id} · ${profile.device.width}×${profile.device.height} @${profile.device.dpr ?? 1}x` : '—'}`);
  if (model.canvas) lines.push(`- ${labels.diffCanvas ?? 'Diff canvas'}: ${model.canvas.width}×${model.canvas.height}`);
  lines.push(`- ${labels.threshold ?? 'Pass line'}: ${pct(model.threshold)}`);
  for (const [key, value] of thresholdRows(model, locale)) lines.push(`- ${key}: ${value}`);
  lines.push(`- ${labels.tolerance ?? 'Tolerance'}: ${model.tolerance ?? '—'} · ${labels.scale ?? 'Scale'}: ${fmt(model.scale, 3)}`);
  lines.push(`- ${labels.knownIssues ?? 'Known issues'}: ${(profile.knownIssues ?? []).length}`);
  if ((profile.notes ?? '') !== '') lines.push(`- ${labels.notes ?? 'Notes'}: ${profile.notes}`);
  if ((model.warnings ?? []).length > 0) {
    lines.push('', `### ${labels.warnings ?? 'Warnings'}`, '');
    for (const warning of model.warnings) lines.push(`- ⚠ ${warning}`);
  }
  lines.push('');
  lines.push('### artifacts', '');
  for (const [key, value] of Object.entries(model.artifacts ?? {})) lines.push(`- ${key}: \`${value}\``);
  lines.push('');
  lines.push(`> ${locale.footer ?? ''}`);
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------- CI 导出（SARIF / JUnit）
//
// 既有产物保持 Markdown + HTML 不变；formats 只负责「追加」CI 需要的机器可读报告：
// - report.sarif.json：SARIF 2.1.0，供 GitHub code scanning 等静态分析入口消费；
// - report.junit.xml：JUnit XML，供 CI 的测试报告面板消费。
// 两者只搬运既有证据，不改变 pass / 阈值判定；默认不请求时一个字节都不多写。

/** 支持的 formats 取值；markdown / html 是既有产物，始终生成。 */
export const REPORT_FORMATS = ['markdown', 'html', 'sarif', 'junit'];
const DEFAULT_REPORT_FORMATS = ['markdown', 'html'];

/** 规范化 formats：缺省为既有 Markdown + HTML；未知项直接报错，避免拼写错误被静默吞掉。 */
export function normalizeReportFormats(formats) {
  if (formats === undefined || formats === null) return [...DEFAULT_REPORT_FORMATS];
  if (!Array.isArray(formats)) {
    throw new Error(`ui_report formats 必须是数组（可用：${REPORT_FORMATS.join(' / ')}）`);
  }
  const normalized = [];
  for (const entry of formats) {
    const value = String(entry ?? '').trim().toLowerCase();
    if (!REPORT_FORMATS.includes(value)) {
      throw new Error(`ui_report 不支持的 formats 项：${JSON.stringify(entry)}（可用：${REPORT_FORMATS.join(' / ')}）`);
    }
    if (!normalized.includes(value)) normalized.push(value);
  }
  return normalized;
}

const SARIF_SCHEMA_VERSION = '2.1.0';

const SARIF_RULE_META = {
  'ui-restore/probe-check': { name: 'ProbeCheck', description: 'Computed-style contract mismatch' },
  'ui-restore/selector-miss': { name: 'SelectorMiss', description: 'Contract selector not found in the page' },
  'ui-restore/audit-overflow': { name: 'AuditOverflow', description: 'Element overflow or horizontal scrolling' },
  'ui-restore/audit-alt': { name: 'AuditImageAlt', description: 'Image without alternative text' },
  'ui-restore/audit-focus': { name: 'AuditFocus', description: 'Interactive element without a visible focus style' },
  'ui-restore/audit-empty': { name: 'AuditEmptyState', description: 'Empty container without an empty-state hint' },
  'ui-restore/audit-hardcoded': { name: 'AuditHardcodedColor', description: 'Inline hardcoded color' },
};

function sarifRuleIdForAudit(kind) {
  const slug = String(kind ?? 'issue')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `ui-restore/audit-${slug || 'issue'}`;
}

function sarifRuleDefinition(id) {
  const meta = SARIF_RULE_META[id];
  return {
    id,
    name: meta?.name ?? 'AuditFinding',
    shortDescription: { text: meta?.description ?? `UI audit finding (${id})` },
    defaultConfiguration: { level: 'warning' },
  };
}

/** SARIF location：优先页面 URI（file:// / http(s)），缺省退到截图或报告路径；选择器进 logicalLocations。 */
function sarifLocation(model, selector) {
  const raw = (typeof model.url === 'string' && model.url.trim() !== '')
    ? model.url.trim()
    : model.images?.shot ?? model.images?.design ?? model.artifacts?.html ?? 'report.html';
  const location = {
    physicalLocation: {
      artifactLocation: {
        uri: toSarifUri(raw),
      },
    },
  };
  if (typeof selector === 'string' && selector !== '') {
    location.logicalLocations = [{ name: selector, kind: 'member' }];
  }
  return location;
}

/** SARIF 的 uri 必须是合法 URI 引用：绝对 URL 交给 URL 规范化，相对路径只转义非法字符。 */
function toSarifUri(value) {
  const text = String(value ?? '').split('\\').join('/');
  try {
    return new URL(text).href;
  } catch {
    return text.replace(/[\s<>"{}|^`]/g, (char) => encodeURIComponent(char));
  }
}

/** SARIF 结果：失败 probe 属性、selectorMiss、审计问题各一条；其余检查项不伪装成代码缺陷。 */
export function buildSarif(model) {
  const results = [];
  const probe = isPlainObject(model.probe) ? model.probe : undefined;

  for (const check of probe?.checks ?? []) {
    if (check?.pass === true) continue;
    const label = check.label ? `${check.label} · ` : '';
    const delta = check.deltaText ? ` (${check.deltaText})` : '';
    results.push({
      ruleId: 'ui-restore/probe-check',
      level: check.severity === 'high' ? 'error' : 'warning',
      message: {
        text: `${label}${check.selector} ${check.property}: expected ${check.expected}, actual ${check.actual}${delta}`,
      },
      locations: [sarifLocation(model, check.selector)],
      properties: {
        source: 'ui_probe',
        selector: check.selector,
        property: check.property,
        expected: check.expected,
        actual: check.actual,
        delta: check.delta,
        severity: check.severity,
      },
    });
  }

  for (const miss of probe?.selectorMisses ?? []) {
    results.push({
      ruleId: 'ui-restore/selector-miss',
      level: miss.invalid === true ? 'error' : 'warning',
      message: {
        text: `Selector not found: ${miss.selector}${miss.label ? ` (${miss.label})` : ''}${miss.invalid === true ? ' [invalid CSS selector]' : ''}`,
      },
      locations: [sarifLocation(model, miss.selector)],
      properties: {
        source: 'ui_probe',
        selector: miss.selector,
        label: miss.label ?? '',
        invalid: miss.invalid === true,
      },
    });
  }

  for (const issue of probe?.issues ?? []) {
    results.push({
      ruleId: sarifRuleIdForAudit(issue.kind),
      level: issue.severity === 'high' ? 'error' : 'warning',
      message: {
        text: issue.detail ?? `${issue.kind} at ${issue.selector}`,
      },
      locations: [sarifLocation(model, issue.selector)],
      properties: {
        source: 'ui_probe',
        kind: issue.kind,
        selector: issue.selector,
        severity: issue.severity,
      },
    });
  }

  const ruleIds = [...new Set(results.map((result) => result.ruleId))];
  const ruleIndex = new Map(ruleIds.map((id, index) => [id, index]));
  for (const result of results) result.ruleIndex = ruleIndex.get(result.ruleId);

  return {
    version: SARIF_SCHEMA_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: TOOL_NAME,
            semanticVersion: TOOL_VERSION,
            rules: ruleIds.map(sarifRuleDefinition),
          },
        },
        results,
        properties: {
          tool: TOOL_NAME,
          runId: model.runId ?? '',
          mode: model.mode,
          generatedAt: model.generatedAt,
          score: Number.isFinite(Number(model.score)) ? Number(model.score) : null,
          threshold: Number.isFinite(Number(model.threshold)) ? Number(model.threshold) : null,
          pass: model.score === undefined ? null : Number(model.score) >= Number(model.threshold),
        },
      },
    ],
  };
}

function escapeXml(value) {
  return String(value ?? '')
    // XML 1.0 不允许的控制字符先剔除，再按实体转义；顺序不能反，否则会把 &amp; 再转一次。
    // oxlint-disable-next-line eslint/no-control-regex -- 有意匹配 XML 1.0 非法控制字符并剔除，非误用。
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** JUnit 检查项：probe 属性、selectorMiss、审计问题、diff 判定各一个 testcase。 */
export function buildJunitCases(model) {
  const cases = [];
  const probe = isPlainObject(model.probe) ? model.probe : undefined;

  for (const check of probe?.checks ?? []) {
    const failed = check.pass !== true;
    const expected = String(check.expected ?? '');
    const actual = String(check.actual ?? '');
    const delta = check.deltaText ? ` (${check.deltaText})` : '';
    cases.push({
      classname: 'ui-restore.probe',
      name: `${check.selector} · ${check.property}`,
      failed,
      failureType: 'probe-mismatch',
      message: failed ? `expected ${expected}, actual ${actual}${delta}` : '',
      details: [
        `selector: ${check.selector}`,
        check.label ? `label: ${check.label}` : '',
        `property: ${check.property}`,
        `severity: ${check.severity}`,
        `expected: ${expected}`,
        `actual: ${actual}`,
        check.deltaText ? `delta: ${check.deltaText}` : '',
      ].filter(Boolean).join('\n'),
    });
  }

  for (const miss of probe?.selectorMisses ?? []) {
    cases.push({
      classname: 'ui-restore.probe',
      name: `selector miss · ${miss.selector}`,
      failed: true,
      failureType: miss.invalid === true ? 'invalid-selector' : 'selector-miss',
      message: `selector not found: ${miss.selector}${miss.label ? ` (${miss.label})` : ''}${miss.invalid === true ? ' [invalid CSS selector]' : ''}`,
      details: [
        `selector: ${miss.selector}`,
        miss.label ? `label: ${miss.label}` : '',
        `invalid: ${miss.invalid === true}`,
      ].filter(Boolean).join('\n'),
    });
  }

  for (const issue of probe?.issues ?? []) {
    cases.push({
      classname: 'ui-restore.audit',
      name: `${issue.kind} · ${issue.selector}`,
      failed: true,
      failureType: `audit-${issue.kind}`,
      message: issue.detail ?? `${issue.kind} at ${issue.selector}`,
      details: [
        `kind: ${issue.kind}`,
        `severity: ${issue.severity}`,
        `selector: ${issue.selector}`,
      ].join('\n'),
    });
  }

  if (model.styleOnly === true) {
    cases.push({
      classname: 'ui-restore.diff',
      name: 'diff score',
      skipped: true,
      message: 'style-only run: no pixel score',
    });
  } else if (Number.isFinite(Number(model.score))) {
    const failed = Number(model.score) < Number(model.threshold);
    cases.push({
      classname: 'ui-restore.diff',
      name: `diff score ${pct(model.score)} (threshold ${pct(model.threshold)})`,
      failed,
      failureType: 'diff-score',
      message: failed ? `score ${pct(model.score)} below threshold ${pct(model.threshold)}` : '',
      details: [
        `score: ${pct(model.score)}`,
        `threshold: ${pct(model.threshold)}`,
        `regions: ${(model.regions ?? []).length}`,
      ].join('\n'),
    });
  } else {
    cases.push({
      classname: 'ui-restore.diff',
      name: 'diff score',
      skipped: true,
      message: 'no pixel diff in this run',
    });
  }

  return cases;
}

/** JUnit XML：一个 suite（name 带 run id），每个检查项一个 testcase；全部文本走 XML 转义。 */
export function renderJUnit(model) {
  const cases = buildJunitCases(model);
  const failures = cases.filter((entry) => entry.failed === true).length;
  const skipped = cases.filter((entry) => entry.skipped === true).length;
  const seconds = Math.max(0, Number(model.timings?.report?.ms ?? 0) / 1000);
  const time = Number(seconds.toFixed(3));
  const runId = model.runId ?? 'run';
  const suiteName = `dsh-ui-restore ${runId}`;
  const generatedAt = escapeXml(model.generatedAt ?? '');
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="dsh-ui-restore" tests="${cases.length}" failures="${failures}" errors="0" skipped="${skipped}" time="${time}">`,
    `  <testsuite name="${escapeXml(suiteName)}" tests="${cases.length}" failures="${failures}" errors="0" skipped="${skipped}" time="${time}" timestamp="${generatedAt}">`,
  ];
  for (const entry of cases) {
    const attrs = `classname="${escapeXml(entry.classname)}" name="${escapeXml(entry.name)}" time="0"`;
    if (entry.skipped === true) {
      lines.push(`    <testcase ${attrs}><skipped message="${escapeXml(oneLine(entry.message))}" /></testcase>`);
    } else if (entry.failed === true) {
      lines.push(`    <testcase ${attrs}><failure message="${escapeXml(oneLine(entry.message))}" type="${escapeXml(entry.failureType ?? 'assertion')}">${escapeXml(entry.details ?? '')}</failure></testcase>`);
    } else {
      lines.push(`    <testcase ${attrs} />`);
    }
  }
  lines.push('  </testsuite>', '</testsuites>', '');
  return lines.join('\n');
}

/**
 * 生成报告。
 * @param {{
 *   cwd?: string, config?: object, run?: string, design?: string, shot?: string,
 *   diffPath?: string, diffJson?: string, probePath?: string, out?: string,
 *   title?: string, mode?: string, locale?: string, profile?: object, history?: object[],
 *   formats?: string[], runId?: string
 * }} options
 */
export function buildReport(options = {}) {
  const reportStartedAt = Number.isFinite(Number(options.startedAtMs)) ? Number(options.startedAtMs) : Date.now();
  const cwd = options.cwd ?? process.cwd();
  const config = options.config ?? {};
  const modelLocale = options.locale ?? config.locale ?? 'zh';
  const locale = loadLocale(modelLocale);
  const formats = normalizeReportFormats(options.formats);
  const runDir = options.run ? assertWorkspacePath(cwd, options.run, 'run 运行目录') : undefined;
  const meta = runDir && existsSync(runDir) ? readMeta(runDir) : undefined;
  const discovered = runDir ? discoverRunArtifacts(runDir, meta ?? { artifacts: {} }, cwd) : {};
  // 设计评审门：只在 <run>/review/design-review.json 存在时出现；校验失败不抛错，
  // 只让报告显示「无效」，且绝不改变下面的像素 pass 语义。
  const review = runDir ? discoverDesignReview(runDir, cwd) : undefined;

  const designPath = options.design ? assertWorkspacePath(cwd, options.design, 'design 设计稿路径') : discovered.design;
  const shotPath = options.shot ? assertWorkspacePath(cwd, options.shot, 'shot 截图路径') : discovered.shot;
  const diffPath = options.diffPath ? assertWorkspacePath(cwd, options.diffPath, 'diffPath 热力图路径') : discovered.diff;
  const diffJsonPath = options.diffJson ? assertWorkspacePath(cwd, options.diffJson, 'diffJson 差异摘要路径') : discovered.diffJson;
  const probePath = options.probePath ? assertWorkspacePath(cwd, options.probePath, 'probePath 探针结果路径') : discovered.probeJson;

  if (!designPath && !shotPath && !diffPath && !diffJsonPath && !probePath) {
    throw new Error('ui_report 至少需要一个输入：run 目录，或 design / shot / diffPath / probePath 中任意一项');
  }

  const outDir = ensureDir(
    options.out
      ? assertWorkspacePath(cwd, options.out, 'out 报告输出目录')
      : runDir ?? (shotPath ? dirname(shotPath) : assertWorkspacePath(cwd, join(DEFAULT_RUN_ROOT, `report-${stamp()}`), 'out 报告输出目录')),
  );

  // run id 用于 JUnit suite 命名：显式值 > meta 记录 > run/out 目录名（run 目录名本身带时间戳）。
  const runId = (typeof options.runId === 'string' && options.runId.trim() !== '')
    ? options.runId.trim()
    : (typeof meta?.runId === 'string' && meta.runId.trim() !== '')
      ? meta.runId.trim()
      : basename(runDir ?? outDir);
  const wantsSarif = formats.includes('sarif');
  const wantsJunit = formats.includes('junit');
  const sarifPath = wantsSarif ? join(outDir, 'report.sarif.json') : undefined;
  const junitPath = wantsJunit ? join(outDir, 'report.junit.xml') : undefined;

  const diffData = readJsonIfExists(diffJsonPath, '差异摘要');
  const probeData = readJsonIfExists(probePath, '探针结果');
  const shotSize = shotPath ? pngSizeSafe(shotPath) : undefined;  const designSize = designPath ? pngSizeSafe(designPath) : undefined;
  const diffSize = diffPath ? pngSizeSafe(diffPath) : undefined;

  const images = {};
  const imageSizes = {};
  if (designPath) {
    images.design = materializeImage(outDir, designPath, 'design');
    imageSizes.design = designSize;
  }
  if (shotPath) {
    images.shot = materializeImage(outDir, shotPath, 'shot');
    imageSizes.shot = shotSize;
  }
  if (diffPath) {
    images.diff = materializeImage(outDir, diffPath, 'diff');
    imageSizes.diff = diffSize;
  }
  if (discovered.sideBySide) {
    images.sideBySide = materializeImage(outDir, discovered.sideBySide, 'side-by-side');
  }

  const styleOnly = diffData?.styleOnly === true || meta?.styleOnly === true;
  const history = styleOnly
    ? []
    : Array.isArray(options.history) && options.history.length > 0
      ? options.history
      : Array.isArray(meta?.history) && meta.history.length > 0
        ? meta.history
        : diffData && Number.isFinite(Number(diffData.score))
          ? [{ round: 1, score: Number(diffData.score) }]
          : [];

  const score = styleOnly
    ? undefined
    : Number.isFinite(Number(diffData?.score))
      ? Number(diffData.score)
      : Number.isFinite(Number(meta?.lastScore))
        ? Number(meta.lastScore)
        : undefined;

  const profile = options.profile ?? meta?.profile;
  // 阈值锁死：调用参数只留证，合格线只从档案 / run meta / diff.json 证据里取。
  const declaredThreshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : undefined;
  const profileThreshold = Number.isFinite(Number(profile?.thresholds?.score))
    ? Number(profile.thresholds.score)
    : undefined;
  const metaThreshold = Number.isFinite(Number(meta?.thresholds?.score))
    ? Number(meta.thresholds.score)
    : undefined;
  const diffRecordThreshold = Number.isFinite(Number(diffData?.thresholds?.score))
    ? Number(diffData.thresholds.score)
    : undefined;
  const diffRatioThreshold = Number.isFinite(Number(diffData?.threshold))
    ? Number((1 - Number(diffData.threshold)).toFixed(4))
    : undefined;
  const threshold = profileThreshold ?? metaThreshold ?? diffRecordThreshold ?? diffRatioThreshold ?? 0.95;
  const thresholdSource = profileThreshold !== undefined
    ? `profile:${profile?.id ?? 'unknown'}.thresholds.score`
    : metaThreshold !== undefined
      ? 'run.meta.thresholds.score'
      : diffRecordThreshold !== undefined || diffRatioThreshold !== undefined
        ? 'diff.json.thresholds.score'
        : 'default.0.95';
  const warnings = [];
  // 基线对比：只在 run 目录里发现可采信的 <baseline>/<id>/compare.json 时进入报告；
  // 基线重新 save 后旧的 compare 会判 stale，不进入报告并留下告警。
  const baselineDiscovery = runDir
    ? discoverBaselineCompares(runDir, { locale })
    : { entries: [], warnings: [] };
  warnings.push(...baselineDiscovery.warnings);
  // 设计评审无效 / 未通过：进 warnings 让夹具声明也能看到；不影响 summary.pass。
  if (review) {
    const english = String(modelLocale).toLowerCase().startsWith('en');
    if (review.valid !== true) {
      warnings.push(english
        ? `Design review invalid: ${review.reason || 'unknown reason'} (the pixel pass line is unchanged).`
        : `设计评审无效：${review.reason || '原因未知'}（不影响本报告的像素 pass 判定）。`);
    } else if (review.verdict !== 'pass') {
      warnings.push(english
        ? `Design review verdict is ${review.verdict || 'unknown'}, not pass; the design gate is not satisfied.`
        : `设计评审结论为 ${review.verdict || '未知'}，不是 pass；设计评审门未通过。`);
    }
  }
  if (declaredThreshold !== undefined) {
    warnings.push(fillTemplate(
      locale.labels?.thresholdIgnored
        ?? 'ui_report ignored threshold={declared}: the pass line only comes from the profile (effective={effective}).',
      { declared: declaredThreshold, effective: threshold },
    ));
  }
  const thresholds = {
    declared: declaredThreshold ?? null,
    effective: threshold,
    source: thresholdSource,
    warnings,
  };
  // 证据身份：优先保留 run 里 ui_diff 写的「谁在什么时间验的」，再用报告调用方显式提供的
  // design / shot 哈希补齐缺失输入；没有 run 证据时整块用显式证据。
  const runEvidence = isPlainObject(diffData?.evidence)
    ? diffData.evidence
    : isPlainObject(meta?.evidence)
      ? meta.evidence
      : undefined;
  const suppliedEvidence = isPlainObject(options.evidence) ? options.evidence : undefined;
  let evidence = runEvidence;
  if (suppliedEvidence) {
    if (!evidence) evidence = suppliedEvidence;
    else {
      const mergedInputs = { ...suppliedEvidence.inputs, ...evidence.inputs };
      evidence = {
        ...evidence,
        ...(Object.keys(mergedInputs).length > 0 ? { inputs: mergedInputs } : {}),
      };
    }
  }
  // 档案 designSource 是项目级声明，报告模式以它为准；显式 mode 只在没有档案声明时生效。
  const designKind = profile?.designSource?.kind;
  const profileMode = designKind ? (designKind === 'none' ? 'none' : 'design') : undefined;
  const requestedMode = options.mode;
  const mode = profileMode ?? requestedMode ?? meta?.mode ?? (designPath ? 'design' : 'none');
  const modeConflict = requestedMode && profileMode && requestedMode !== profileMode
    ? { requested: requestedMode, kind: designKind, effective: profileMode }
    : undefined;

  // 风格指标只作证据：优先用 diff.json 里的 style，其次用 meta.json 的备份；缺省时整段不渲染。
  // styleSkipped 是 ui_diff style=false 的显式证据：即使同一 run 目录早先记录过 style，也不再展示旧数据。
  const styleSkipped = diffData?.styleSkipped === true || meta?.styleSkipped === true;
  const styleData = styleSkipped
    ? undefined
    : isPlainObject(diffData?.style)
      ? diffData.style
      : isPlainObject(meta?.style)
        ? meta.style
        : undefined;
  const styleBaseline = isPlainObject(diffData?.styleBaseline)
    ? diffData.styleBaseline
    : isPlainObject(meta?.styleBaseline)
      ? meta.styleBaseline
      : undefined;

  const model = {
    title: options.title ?? config.reportTitle ?? locale.title ?? 'UI 还原验收报告',
    generatedAt: new Date().toISOString(),
    locale: modelLocale,
    tool: { name: TOOL_NAME, version: TOOL_VERSION, package: PACKAGE.name },
    node: process.version,
    runId,
    mode,
    modeConflict,
    url: meta?.url ?? probeData?.url ?? diffData?.url ?? '',
    viewport: meta?.viewport ?? probeData?.viewport,
    selector: meta?.selector ?? '',
    profile,
    threshold,
    thresholds,
    evidence,
    warnings,
    styleOnly,
    styleBaseline,
    score,
    diffRatio: diffData?.diffRatio,
    regions: diffData?.regions ?? [],
    sizeMismatch: diffData?.sizeMismatch,
    style: styleData,
    canvas: diffData?.canvas ?? meta?.canvas,
    scale: diffData?.scale,
    tolerance: diffData?.tolerance,
    history,
    baselines: baselineDiscovery.entries,
    review,
    probe: probeData,
    images,
    imageSizes,
    fixes: [],
    artifacts: {},
  };

  model.fixes = buildFixList(model, locale);

  const artifactEntries = {
    design: images.design,
    shot: images.shot,
    diff: images.diff,
    sideBySide: images.sideBySide,
    diffJson: diffJsonPath ? relOrAbs(outDir, diffJsonPath) : undefined,
    probeJson: probePath ? relOrAbs(outDir, probePath) : undefined,
    markdown: 'report.md',
    html: 'report.html',
    inlineHtml: 'report.inline.html',
    sarif: sarifPath ? basename(sarifPath) : undefined,
    junit: junitPath ? basename(junitPath) : undefined,
  };
  model.artifacts = Object.fromEntries(Object.entries(artifactEntries).filter(([, value]) => typeof value === 'string' && value !== ''));

  // 运行信息：capture/diff/probe 来自 meta 与各自 JSON；report 段从工具入口计时，
  // 在写报告前截取（渲染与写盘本身的耗时不计入报告内数字）。
  const timings = {};
  for (const source of [meta?.timings, diffData?.timings, probeData?.timings]) {
    if (isPlainObject(source)) Object.assign(timings, source);
  }
  timings.report = { ms: Math.max(0, Number((Date.now() - reportStartedAt).toFixed(2))), at: model.generatedAt };
  model.timings = timings;

  const htmlPath = join(outDir, 'report.html');
  const markdownPath = join(outDir, 'report.md');
  const inlineHtmlPath = join(outDir, 'report.inline.html');
  let html = renderHtml(model, locale);
  let markdown = renderMarkdown(model, locale);
  writeFileSync(htmlPath, html, 'utf8');
  writeFileSync(markdownPath, markdown, 'utf8');

  // 资产存在性校验：解析刚写出的 report.md / report.html 里引用的图片，缺失或 0 字节
  // 必须进 warnings（不能被预览器静默显示成破图）。引用本身不会被校验改变，所以命中时
  // 只需带 warnings 重渲染一次，报告正文里的 Warnings 段就能看到。
  const reportAssets = validateReportAssets(outDir, [
    { name: basename(htmlPath), text: html },
    { name: basename(markdownPath), text: markdown },
  ]);
  const english = String(modelLocale).toLowerCase().startsWith('en');
  const assetWarnings = [
    ...reportAssets.missing.map((entry) => assetWarning(entry, 'missing', english)),
    ...reportAssets.empty.map((entry) => assetWarning(entry, 'empty', english)),
  ];
  if (assetWarnings.length > 0) {
    warnings.push(...assetWarnings);
    html = renderHtml(model, locale);
    markdown = renderMarkdown(model, locale);
    writeFileSync(htmlPath, html, 'utf8');
    writeFileSync(markdownPath, markdown, 'utf8');
  }

  // 自包含副本：图片全部 data URI 内联，供 DSH 预览器 / HTTP 静态服务直接打开；
  // 原有 report.html 仍走同目录相对路径，行为不变（只是同目录多这一个文件）。
  const inlineImages = {};
  for (const [key, file] of Object.entries(images)) {
    const dataUri = imageToDataUri(join(outDir, file));
    if (dataUri) inlineImages[key] = dataUri;
  }
  writeFileSync(inlineHtmlPath, renderHtml(model, locale, { inline: true, inlineImages }), 'utf8');

  // CI 导出是追加产物：不传 formats 时这里不会写任何新文件，md/html 行为与 0.5.x 一致。
  if (sarifPath) writeFileSync(sarifPath, `${JSON.stringify(buildSarif(model), null, 2)}\n`, 'utf8');
  if (junitPath) writeFileSync(junitPath, renderJUnit(model), 'utf8');

  if (runDir) {
    const previousThresholds = isPlainObject(meta?.thresholds) ? meta.thresholds : {};
    mergeMeta(runDir, {
      mode,
      url: model.url,
      viewport: model.viewport,
      profile: profile ?? undefined,
      thresholds: {
        ...previousThresholds,
        report: {
          declared: thresholds.declared,
          effective: thresholds.effective,
          source: thresholds.source,
          warnings,
          at: model.generatedAt,
        },
      },
      timings: { ...(isPlainObject(meta?.timings) ? meta.timings : {}), ...timings },
      artifacts: {
        reportHtml: basename(htmlPath),
        reportMarkdown: basename(markdownPath),
        reportInlineHtml: basename(inlineHtmlPath),
        ...(sarifPath ? { reportSarif: basename(sarifPath) } : {}),
        ...(junitPath ? { reportJunit: basename(junitPath) } : {}),
      },
      // 资产校验留证：checked 是本次真的解析到的引用，missing / empty 为空才算「图都在」。
      reportAssets: {
        html: basename(htmlPath),
        markdown: basename(markdownPath),
        inlineHtml: basename(inlineHtmlPath),
        checked: reportAssets.checked.map((entry) => entry.ref),
        missing: reportAssets.missing,
        empty: reportAssets.empty,
        at: model.generatedAt,
      },
      lastScore: score ?? null,
      ...(review ? { review } : {}),
    });
    // mergeMeta 只做浅合并、无法删除键：评审文件被移除时清掉上一轮遗留的 review，
    // 否则后续报告/消费者会把旧评审当成本轮证据。
    if (!review) {
      const current = readMeta(runDir);
      if (Object.prototype.hasOwnProperty.call(current, 'review')) {
        delete current.review;
        current.updatedAt = new Date().toISOString();
        writeJsonFile(join(runDir, 'meta.json'), current);
      }
    }
  }

  const summary = {
    score: score ?? null,
    diffRatio: model.diffRatio ?? null,
    regions: model.regions.length,
    rounds: history.length,
    mode,
    designSource: profile?.designSource?.kind ?? 'none',
    checks: probeData?.summary ?? null,
    issues: probeData?.mode === 'audit' ? probeData.summary ?? null : null,
    fixes: model.fixes.length,
    pass: score === undefined ? null : score >= threshold,
    styleOnly,
    timings,
  };

  return {
    htmlPath,
    markdownPath,
    inlineHtmlPath,
    ...(sarifPath ? { sarifPath } : {}),
    ...(junitPath ? { junitPath } : {}),
    formats,
    outDir,
    summary,
    model,
    review,
    warnings,
    thresholds,
    reportAssets,
  };
}

function pngSizeSafe(file) {
  try {
    return readPngSize(readFileSync(file));
  } catch {
    return undefined;
  }
}
