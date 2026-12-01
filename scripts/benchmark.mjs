#!/usr/bin/env node
/**
 * dsh-ui-restore · 小基准（smoke benchmark）
 *
 * 用 12 个自带答案的静态夹具量化「验收闭环判得准不准」：
 *   benchmarks/<id>/
 *     page.html     被测页面（纯本地，无外网、无字体、无脚本）
 *     design.png    设计稿（pass 夹具由同一页同视口截图生成；fail 夹具保留原版）
 *     ui-spec.json  契约（getComputedStyle 逐属性对比）
 *     label.json    { expected: "pass" | "fail", reason }
 *
 * 一次 withBrowserSession 启动浏览器，逐页顺序执行 capture → diff(design) → probe(ui-spec)，
 * 然后按 label 计算 accuracy / false-pass / false-fail / 平均风格分 / 耗时，写出：
 *   benchmarks/results.json   机器可读结果
 *   benchmarks/results.md     人读结果
 * 逐页截图、热力图、对照图与 diff/probe 快照写到 output/benchmark/<时间戳>/。
 *
 * 另外做一组「同页 style on/off」耗时对照（ui_diff 的 style 开关）：
 * 同一份设计图/截图分别只跑像素 diff（style=off）与 diff+风格指标（style=on），
 * 重复多次取中位数，断言两次的 pass/score 完全一致、准确率不变；数字是单机估算，
 * 只证明「关掉风格指标确实省时且不改变判定」，不是统计基准。
 *
 * 任一夹具判定与 label 不一致时退出码非 0；`--allow-fail` 只报告不红（本地调参用）。
 *
 * 用法：
 *   node scripts/benchmark.mjs
 *   node scripts/benchmark.mjs --allow-fail
 *   node scripts/benchmark.mjs --channels chrome,msedge
 *
 * 环境变量：
 *   DSH_UI_RESTORE_CHANNELS=chromium,chrome,msedge   覆盖 channel 尝试顺序
 *   DSH_UI_RESTORE_EXECUTABLE=/path/to/chromium      指定浏览器二进制（优先于 channel）
 *
 * 定位：这是 smoke benchmark，不是行业基准。夹具页面刻意简化（纯色块、整数像素、
 * 无文本/无阴影），保证跨机器逐像素可重复；样本量小，只说明「闭环没有明显漏判/误判」，
 * 不代表真实项目的视觉验收覆盖率。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { launchBrowser, withBrowserSession } from '../lib/browser.js';
import { diffImages, readPngSize } from '../lib/diff.js';
import { runProbe } from '../lib/probe.js';
import { analyzeStyle, compareStyleAnalyses } from '../lib/style.js';
import { TOOL_NAME, TOOL_VERSION, ensureDir, stamp } from '../lib/paths.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BENCH_DIR = join(ROOT, 'benchmarks');
const RESULTS_JSON = join(BENCH_DIR, 'results.json');
const RESULTS_MD = join(BENCH_DIR, 'results.md');
const REQUIRED_FILES = ['page.html', 'design.png', 'ui-spec.json', 'label.json'];
const MIN_FIXTURES = 12;
const DIFF_TOLERANCE = 24;
const DIFF_THRESHOLD = 0.01;
const SETTLE_MS = 100;
const POSITIONING = '这是 smoke benchmark（冒烟级小基准），不是行业基准：夹具 12 个、页面刻意简化，'
  + '只验证验收闭环在已知答案上判得准不准，不代表真实项目的视觉验收覆盖率。';
const STYLE_TOGGLE_REPEATS = 3;
const STYLE_TOGGLE_NOTE = '单机一次运行估算（同一进程内重复取中位数），不是统计基准；数字随机器负载波动，'
  + '只用于证明 style=false 确实省时且不改变 pass/score/准确率。';

const argv = process.argv.slice(2);
const allowFail = argv.includes('--allow-fail');

function argValue(flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function parseChannels() {
  const fromArg = argValue('--channels');
  const fromEnv = process.env.DSH_UI_RESTORE_CHANNELS;
  const raw = fromArg ?? fromEnv ?? '';
  const list = raw.split(',').map((entry) => entry.trim()).filter(Boolean);
  return list.length > 0 ? list : ['chromium', 'chrome', 'msedge'];
}

function rel(file) {
  return relative(ROOT, file).split('\\').join('/');
}

function fmtMs(ms) {
  return `${Math.round(ms)}ms`;
}

/** launchBrowser 的 channel 标签形如 channel=msedge，展示时去掉前缀。 */
function channelLabel(channel) {
  const text = String(channel ?? '');
  return text.startsWith('channel=') ? text.slice('channel='.length) : text;
}

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percent(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function timed(fn) {
  const start = process.hrtime.bigint();
  const value = fn();
  return { value, ms: Number(process.hrtime.bigint() - start) / 1e6 };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function fail(message) {
  throw new Error(message);
}

/** 读取夹具清单并做结构与 label 校验；缺失/非法在启动浏览器之前就报错。 */
function loadFixtures() {
  if (!existsSync(BENCH_DIR)) fail(`缺少基准目录：${BENCH_DIR}`);
  const ids = readdirSync(BENCH_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  if (ids.length < MIN_FIXTURES) {
    fail(`benchmarks/ 至少需要 ${MIN_FIXTURES} 个夹具目录，实际 ${ids.length} 个`);
  }

  return ids.map((id) => {
    const dir = join(BENCH_DIR, id);
    for (const file of REQUIRED_FILES) {
      if (!existsSync(join(dir, file))) fail(`夹具 ${id} 缺少 ${file}`);
    }
    let label;
    try {
      label = JSON.parse(readFileSync(join(dir, 'label.json'), 'utf8'));
    } catch (error) {
      fail(`夹具 ${id} 的 label.json 解析失败：${error.message}`);
    }
    if (label?.expected !== 'pass' && label?.expected !== 'fail') {
      fail(`夹具 ${id} 的 label.expected 必须是 "pass" 或 "fail"，实际 ${JSON.stringify(label?.expected)}`);
    }
    if (typeof label?.reason !== 'string' || label.reason.trim() === '') {
      fail(`夹具 ${id} 的 label.reason 必须是非空字符串`);
    }

    let spec;
    try {
      spec = JSON.parse(readFileSync(join(dir, 'ui-spec.json'), 'utf8'));
    } catch (error) {
      fail(`夹具 ${id} 的 ui-spec.json 解析失败：${error.message}`);
    }
    const viewport = spec?.viewport;
    if (!viewport || !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height)) {
      fail(`夹具 ${id} 的 ui-spec.viewport 必须显式声明 width/height`);
    }

    return {
      id,
      dir,
      pagePath: join(dir, 'page.html'),
      pageUrl: pathToFileURL(join(dir, 'page.html')).href,
      designPath: join(dir, 'design.png'),
      specPath: join(dir, 'ui-spec.json'),
      expected: label.expected,
      reason: label.reason.trim(),
      viewport: {
        width: viewport.width,
        height: viewport.height,
        dpr: Number.isFinite(viewport.dpr) && viewport.dpr > 0 ? viewport.dpr : 1,
      },
    };
  });
}

/** 跑单页的 diff + 风格指标（纯 Node，无浏览器）。 */
function evaluateFixture(fixture, shotBuffer, probeResult, artifacts) {
  const designBuffer = readFileSync(fixture.designPath);
  const designSize = readPngSize(designBuffer);
  const shotSize = readPngSize(shotBuffer);
  const expectedWidth = Math.round(fixture.viewport.width * fixture.viewport.dpr);
  const expectedHeight = Math.round(fixture.viewport.height * fixture.viewport.dpr);
  if (shotSize.width !== expectedWidth || shotSize.height !== expectedHeight) {
    fail(`${fixture.id} 截图尺寸 ${shotSize.width}×${shotSize.height}，期望 ${expectedWidth}×${expectedHeight}`);
  }
  if (designSize.width !== shotSize.width || designSize.height !== shotSize.height) {
    fail(`${fixture.id} design.png 尺寸 ${designSize.width}×${designSize.height} 与截图 ${shotSize.width}×${shotSize.height} 不一致`);
  }

  // 同页 style on/off 对照：off 只跑像素 diff；on 额外跑两份 analyzeStyle + compareStyleAnalyses。
  // 每条路径重复多次取中位数，降低单机噪声；每次都比对 pass/score，任何不一致直接让基准失败。
  const diffOptions = { tolerance: DIFF_TOLERANCE, threshold: DIFF_THRESHOLD };
  const offRuns = [];
  const onRuns = [];
  const styleRuns = [];
  let diff;
  let style;
  let styleOnDiff;
  for (let index = 0; index < STYLE_TOGGLE_REPEATS; index += 1) {
    const off = timed(() => diffImages(designBuffer, shotBuffer, diffOptions));
    offRuns.push(off.ms);
    diff = off.value;

    const on = timed(() => {
      const diffResult = diffImages(designBuffer, shotBuffer, diffOptions);
      const styleResult = timed(() => compareStyleAnalyses(
        analyzeStyle(designBuffer),
        analyzeStyle(shotBuffer),
        { locale: 'zh' },
      ));
      return { diffResult, styleResult };
    });
    onRuns.push(on.ms);
    styleRuns.push(on.value.styleResult.ms);
    style = on.value.styleResult.value;
    styleOnDiff = on.value.diffResult;
    if (styleOnDiff.pass !== diff.pass || styleOnDiff.score !== diff.score) {
      fail(`${fixture.id} style on/off 的 pass/score 不一致：on=${styleOnDiff.pass}/${styleOnDiff.score}，off=${diff.pass}/${diff.score}`);
    }
  }
  const offMs = median(offRuns);
  const onMs = median(onRuns);
  const styleMs = median(styleRuns);

  writeFileSync(artifacts.diff, diff.diffPng);
  writeFileSync(artifacts.sideBySide, diff.sideBySidePng);

  const failedChecks = (probeResult.checks ?? [])
    .filter((check) => !check.pass)
    .slice(0, 10)
    .map((check) => ({
      selector: check.selector,
      property: check.property,
      expected: check.expected,
      actual: check.actual,
      severity: check.severity,
    }));
  const probePass = probeResult.summary.failed === 0 && probeResult.selectorMisses.length === 0;
  const actual = diff.pass && probePass ? 'pass' : 'fail';

  return {
    id: fixture.id,
    expected: fixture.expected,
    reason: fixture.reason,
    actual,
    correct: actual === fixture.expected,
    viewport: fixture.viewport,
    diff: {
      score: diff.score,
      diffRatio: diff.diffRatio,
      mismatchPixels: diff.mismatchPixels,
      totalPixels: diff.totalPixels,
      regions: diff.regions.length,
      pass: diff.pass,
      threshold: diff.threshold,
      tolerance: diff.tolerance,
    },
    probe: {
      mode: probeResult.mode,
      total: probeResult.summary.total,
      passed: probeResult.summary.passed,
      failed: probeResult.summary.failed,
      selectorMisses: probeResult.selectorMisses,
      failedChecks,
      pass: probePass,
    },
    style: { score: style.score, deltas: style.deltas },
    styleToggle: {
      repeats: STYLE_TOGGLE_REPEATS,
      onMs: round(onMs, 2),
      offMs: round(offMs, 2),
      styleMs: round(styleMs, 2),
      passOn: styleOnDiff.pass,
      passOff: diff.pass,
      scoreOn: styleOnDiff.score,
      scoreOff: diff.score,
      passEqual: styleOnDiff.pass === diff.pass,
      scoreEqual: styleOnDiff.score === diff.score,
    },
    artifacts: {
      design: rel(fixture.designPath),
      shot: rel(artifacts.shot),
      diff: rel(artifacts.diff),
      sideBySide: rel(artifacts.sideBySide),
    },
  };
}

/**
 * 汇总 style on/off 对照：耗时来自逐页中位数求和；准确率分别用 on/off 的像素 pass
 * 与探针 pass 重算，证明关掉风格指标不会改变判定。
 */
function summarizeStyleToggle(results) {
  const toggles = results.map((result) => result.styleToggle);
  const totalMs = (key) => round(toggles.reduce((sum, toggle) => sum + toggle[key], 0), 2);
  const accuracyOf = (passKey) => {
    const outcomes = results.map((result) => ({
      expected: result.expected,
      actual: result.styleToggle[passKey] && result.probe.pass ? 'pass' : 'fail',
    }));
    const correct = outcomes.filter((entry) => entry.expected === entry.actual).length;
    return {
      correct,
      accuracy: round(correct / outcomes.length),
      accuracyText: `${correct}/${outcomes.length}（${percent(correct / outcomes.length)}）`,
      falsePass: outcomes.filter((entry) => entry.expected === 'fail' && entry.actual === 'pass').length,
      falseFail: outcomes.filter((entry) => entry.expected === 'pass' && entry.actual === 'fail').length,
    };
  };
  const on = accuracyOf('passOn');
  const off = accuracyOf('passOff');
  const onMs = totalMs('onMs');
  const offMs = totalMs('offMs');
  const styleMs = totalMs('styleMs');
  return {
    repeats: STYLE_TOGGLE_REPEATS,
    onMs,
    offMs,
    styleMs,
    savingsMs: round(onMs - offMs, 2),
    savingsText: onMs > 0 ? percent(1 - offMs / onMs) : '0.0%',
    styleShare: onMs > 0 ? round(styleMs / onMs, 4) : 0,
    passEqual: toggles.every((toggle) => toggle.passEqual),
    scoreEqual: toggles.every((toggle) => toggle.scoreEqual),
    accuracyOn: on.accuracyText,
    accuracyOff: off.accuracyText,
    falsePassOn: on.falsePass,
    falsePassOff: off.falsePass,
    falseFailOn: on.falseFail,
    falseFailOff: off.falseFail,
    accuracyUnchanged: on.accuracy === off.accuracy && on.falsePass === off.falsePass && on.falseFail === off.falseFail,
    note: STYLE_TOGGLE_NOTE,
  };
}

function summarize(results, meta) {
  const total = results.length;
  const correct = results.filter((result) => result.correct).length;
  const falsePass = results.filter((result) => result.expected === 'fail' && result.actual === 'pass');
  const falseFail = results.filter((result) => result.expected === 'pass' && result.actual === 'fail');
  const expectedPass = results.filter((result) => result.expected === 'pass');
  const expectedFail = results.filter((result) => result.expected === 'fail');
  const average = (values) => (values.length === 0 ? 0 : round(values.reduce((sum, value) => sum + value, 0) / values.length));

  return {
    fixtures: total,
    expected: { pass: expectedPass.length, fail: expectedFail.length },
    actual: {
      pass: results.filter((result) => result.actual === 'pass').length,
      fail: results.filter((result) => result.actual === 'fail').length,
    },
    correct,
    accuracy: round(correct / total),
    accuracyText: `${correct}/${total}（${percent(correct / total)}）`,
    falsePass: falsePass.length,
    falseFail: falseFail.length,
    diffPass: results.filter((result) => result.diff.pass).length,
    probePass: results.filter((result) => result.probe.pass).length,
    avgStyleScore: average(results.map((result) => result.style.score)),
    avgStyleScorePass: average(expectedPass.map((result) => result.style.score)),
    avgStyleScoreFail: average(expectedFail.map((result) => result.style.score)),
    styleToggle: summarizeStyleToggle(results),
    elapsedMs: meta.elapsedMs,
    sessionMs: meta.sessionMs,
    channel: channelLabel(meta.channel),
    launchCount: meta.launchCount,
  };
}

function buildMarkdown(results, summary, meta) {
  const lines = [];
  lines.push('# 小基准结果（smoke benchmark）');
  lines.push('');
  lines.push(`> 生成时间：${meta.generatedAt}`);
  lines.push(`> 定位：**${POSITIONING}**`);
  lines.push('');
  lines.push('复跑：`node scripts/benchmark.mjs`（CI 在 golden e2e 之后跑同一条命令）。');
  lines.push('');
  lines.push('## 汇总');
  lines.push('');
  lines.push('| 指标 | 值 |');
  lines.push('| --- | --- |');
  lines.push(`| 夹具数 | ${summary.fixtures}（预期 pass ${summary.expected.pass} / fail ${summary.expected.fail}） |`);
  lines.push(`| 准确率 | ${summary.accuracyText} |`);
  lines.push(`| 假通过（预期 fail → 实际 pass） | ${summary.falsePass} |`);
  lines.push(`| 假失败（预期 pass → 实际 fail） | ${summary.falseFail} |`);
  lines.push(`| diff 通过 / 探针通过 | ${summary.diffPass}/${summary.fixtures} · ${summary.probePass}/${summary.fixtures} |`);
  lines.push(`| 平均风格分 | ${summary.avgStyleScore.toFixed(4)}（pass 组 ${summary.avgStyleScorePass.toFixed(4)} / fail 组 ${summary.avgStyleScoreFail.toFixed(4)}） |`);
  lines.push(`| style on/off 耗时 | on ${summary.styleToggle.onMs.toFixed(2)}ms · off ${summary.styleToggle.offMs.toFixed(2)}ms（省 ${summary.styleToggle.savingsText}） |`);
  lines.push(`| 总耗时 | ${fmtMs(summary.elapsedMs)}（一次 launch ${fmtMs(summary.sessionMs)}，浏览器 ${summary.channel || '未知'}） |`);
  lines.push(`| 环境 | Node ${process.version} · ${process.platform} ${process.arch} |`);
  lines.push('');
  lines.push('## 逐页结果');
  lines.push('');
  lines.push('| 夹具 | 预期 | 实际 | diff score | 差异率 | 探针 | 风格分 | 耗时 | 结论 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const result of results) {
    lines.push(
      `| \`${result.id}\` | ${result.expected} | ${result.actual} | ${result.diff.score.toFixed(4)} | ${percent(result.diff.diffRatio)} | `
      + `${result.probe.passed}/${result.probe.total}${result.probe.selectorMisses.length > 0 ? ` · 缺失 ${result.probe.selectorMisses.length}` : ''} | `
      + `${result.style.score.toFixed(4)} | ${fmtMs(result.ms)} | ${result.correct ? '✅ 与预期一致' : '❌ 与预期不一致'} |`,
    );
  }
  lines.push('');
  lines.push('## 风格指标开关（style on/off）');
  lines.push('');
  lines.push(`> ${summary.styleToggle.note}`);
  lines.push(`> 每条路径重复 ${summary.styleToggle.repeats} 次取中位数；style=on = 像素 diff + 风格指标，style=off = 只跑像素 diff。`);
  lines.push('');
  lines.push('| 夹具 | style=on | style=off | 其中风格指标 | 省时 | pass/score 一致 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const result of results) {
    const toggle = result.styleToggle;
    const saving = toggle.onMs > 0 ? percent(1 - toggle.offMs / toggle.onMs) : '0.0%';
    lines.push(
      `| \`${result.id}\` | ${toggle.onMs.toFixed(2)}ms | ${toggle.offMs.toFixed(2)}ms | `
      + `${toggle.styleMs.toFixed(2)}ms | ${saving} | ${toggle.passEqual && toggle.scoreEqual ? '✅ 一致' : '❌ 不一致'} |`,
    );
  }
  lines.push(
    `| **合计** | **${summary.styleToggle.onMs.toFixed(2)}ms** | **${summary.styleToggle.offMs.toFixed(2)}ms** | `
    + `**${summary.styleToggle.styleMs.toFixed(2)}ms** | **${summary.styleToggle.savingsText}** | `
    + `**${summary.styleToggle.passEqual && summary.styleToggle.scoreEqual ? '✅ 全部一致' : '❌ 存在差异'}** |`,
  );
  lines.push('');
  lines.push(`- 准确率：style=on ${summary.styleToggle.accuracyOn} · style=off ${summary.styleToggle.accuracyOff}；`
    + `假通过 ${summary.styleToggle.falsePassOn}→${summary.styleToggle.falsePassOff}，`
    + `假失败 ${summary.styleToggle.falseFailOn}→${summary.styleToggle.falseFailOff}；`
    + `${summary.styleToggle.accuracyUnchanged ? '判定与准确率不变。' : '判定或准确率改变（基准失败）。'}`);
  lines.push('');
  lines.push('## 夹具说明');
  lines.push('');
  for (const result of results) {
    lines.push(`- \`${result.id}\`（预期 ${result.expected}）：${result.reason}`);
  }
  lines.push('');
  lines.push('## 产物');
  lines.push('');
  lines.push(`- 逐页截图 / 热力图 / 左右对照 / diff / probe 快照：\`${rel(meta.outDir)}\`（\`output/\` 不入库）`);
  lines.push('- 机器可读结果：`benchmarks/results.json`');
  lines.push('');
  lines.push('> 夹具页面刻意只用纯色块与整数像素布局，不用文本、阴影、渐变和外链字体，');
  lines.push('> 以免不同机器的字体栅格化把「合格页」误判成 fail。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

async function main() {
  const startedAt = Date.now();
  const fixtures = loadFixtures();
  const outDir = ensureDir(join(ROOT, 'output', 'benchmark', stamp()));

  const config = {
    channels: parseChannels(),
    navigationTimeoutMs: 30000,
    launchTimeoutMs: 30000,
    settleMs: SETTLE_MS,
    tolerance: DIFF_TOLERANCE,
    locale: 'zh',
    freezeAnimations: true,
  };
  if (process.env.DSH_UI_RESTORE_EXECUTABLE) config.executablePath = process.env.DSH_UI_RESTORE_EXECUTABLE;

  console.log('dsh-ui-restore 小基准（smoke benchmark）');
  console.log(`夹具：${fixtures.length} 个 · ${rel(BENCH_DIR)}`);
  console.log(`产物：${rel(outDir)}`);
  console.log(`浏览器 channel 顺序：${config.channels.join(' → ')}${config.executablePath ? `（executablePath=${config.executablePath}）` : ''}`);
  console.log(`定位：${POSITIONING}`);
  console.log('');

  const artifacts = new Map();
  const tasks = [];
  for (const fixture of fixtures) {
    const shot = join(outDir, `${fixture.id}-shot.png`);
    const diff = join(outDir, `${fixture.id}-diff.png`);
    const sideBySide = join(outDir, `${fixture.id}-side-by-side.png`);
    artifacts.set(fixture.id, { shot, diff, sideBySide });
    const { width, height, dpr } = fixture.viewport;
    tasks.push({
      name: `${fixture.id}-capture`,
      run: (session) => session.capture({
        cwd: ROOT,
        url: fixture.pageUrl,
        width,
        height,
        dpr,
        path: shot,
      }),
    });
    tasks.push({
      name: `${fixture.id}-probe`,
      run: (session) => runProbe({
        config,
        cwd: ROOT,
        url: fixture.pageUrl,
        expected: fixture.specPath,
        width,
        height,
        dpr,
        launcher: session.launcher,
      }),
    });
  }

  let launchCount = 0;
  const countingLauncher = async (launchConfig) => {
    launchCount += 1;
    return launchBrowser(launchConfig);
  };
  const session = await withBrowserSession(config, tasks, { launcher: countingLauncher });
  if (launchCount !== 1) fail(`withBrowserSession 应只 launch 一次，实际 ${launchCount} 次`);
  if (session.results.length !== tasks.length) {
    fail(`session 应执行 ${tasks.length} 个任务，实际 ${session.results.length} 个`);
  }

  const results = [];
  for (let index = 0; index < fixtures.length; index += 1) {
    const fixture = fixtures[index];
    const captureTask = session.results[index * 2];
    const probeTask = session.results[index * 2 + 1];
    const shotBuffer = readFileSync(artifacts.get(fixture.id).shot);
    const result = evaluateFixture(fixture, shotBuffer, probeTask.value, artifacts.get(fixture.id));
    result.ms = captureTask.elapsedMs + probeTask.elapsedMs;
    writeFileSync(join(outDir, `${fixture.id}-probe.json`), `${JSON.stringify(probeTask.value, null, 2)}\n`, 'utf8');
    writeFileSync(join(outDir, `${fixture.id}-diff.json`), `${JSON.stringify(result.diff, null, 2)}\n`, 'utf8');
    results.push(result);
    console.log(
      `${result.correct ? 'PASS' : 'FAIL'}  ${fixture.id}  预期 ${result.expected} · 实际 ${result.actual}`
      + ` · diff=${result.diff.score.toFixed(4)} · 探针=${result.probe.passed}/${result.probe.total}`
      + (result.probe.selectorMisses.length > 0 ? `（缺失 ${result.probe.selectorMisses.length}）` : '')
      + ` · 风格=${result.style.score.toFixed(4)} · ${fmtMs(result.ms)}`,
    );
  }

  const generatedAt = new Date().toISOString();
  const summary = summarize(results, {
    elapsedMs: Date.now() - startedAt,
    sessionMs: session.elapsedMs,
    channel: session.channel,
    launchCount,
  });
  const meta = { generatedAt, outDir };
  const toggleSummary = summary.styleToggle;
  if (!toggleSummary.passEqual || !toggleSummary.scoreEqual || !toggleSummary.accuracyUnchanged) {
    fail(
      `style on/off 对照未达标：passEqual=${toggleSummary.passEqual} · scoreEqual=${toggleSummary.scoreEqual}`
      + ` · accuracyUnchanged=${toggleSummary.accuracyUnchanged}（on ${toggleSummary.accuracyOn} / off ${toggleSummary.accuracyOff}）`,
    );
  }
  const payload = {
    tool: TOOL_NAME,
    version: TOOL_VERSION,
    kind: 'smoke-benchmark',
    positioning: POSITIONING,
    generatedAt,
    environment: {
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      browserChannel: channelLabel(session.channel),
      launchCount,
    },
    config: {
      tolerance: DIFF_TOLERANCE,
      threshold: DIFF_THRESHOLD,
      settleMs: SETTLE_MS,
      locale: config.locale,
    },
    summary,
    fixtures: results,
  };
  writeFileSync(RESULTS_JSON, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  writeFileSync(RESULTS_MD, buildMarkdown(results, summary, meta), 'utf8');

  console.log('');
  console.log(`准确率：${summary.accuracyText}`);
  console.log(`假通过：${summary.falsePass} · 假失败：${summary.falseFail}`);
  console.log(`平均风格分：${summary.avgStyleScore.toFixed(4)}（pass 组 ${summary.avgStyleScorePass.toFixed(4)} / fail 组 ${summary.avgStyleScoreFail.toFixed(4)}）`);
  console.log(
    `style on/off：on ${toggleSummary.onMs.toFixed(2)}ms · off ${toggleSummary.offMs.toFixed(2)}ms`
    + `（省 ${toggleSummary.savingsText}，风格指标占 ${percent(toggleSummary.styleShare)}）`
    + ` · pass/score ${toggleSummary.passEqual && toggleSummary.scoreEqual ? '全部一致' : '存在差异'}`
    + ` · 准确率 on ${toggleSummary.accuracyOn} / off ${toggleSummary.accuracyOff}`,
  );
  console.log(`耗时：${fmtMs(summary.elapsedMs)}（一次 launch ${fmtMs(summary.sessionMs)} · channel=${summary.channel || '未知'}）`);
  console.log(`结果：${rel(RESULTS_MD)} · ${rel(RESULTS_JSON)}`);
  console.log(`产物：${rel(outDir)}`);

  const mismatches = results.filter((result) => !result.correct);
  if (mismatches.length > 0) {
    console.error('');
    console.error(`基准未达标：${mismatches.length} 个夹具判定与 label 不一致`);
    for (const result of mismatches) {
      console.error(`- ${result.id}：预期 ${result.expected}，实际 ${result.actual}（${result.reason}）`);
    }
    if (!allowFail) {
      console.error('如需只报告不失败，重跑时加 --allow-fail。');
      process.exitCode = 1;
    } else {
      console.warn('已设置 --allow-fail：本次仅报告，退出码保持 0。');
    }
  }
}

try {
  await main();
} catch (error) {
  console.error('');
  console.error('FAIL  小基准运行失败');
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
}
