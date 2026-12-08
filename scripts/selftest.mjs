#!/usr/bin/env node
/**
 * dsh-ui-restore 自测
 *
 * 默认跑「核心集」：PNG/JPEG 图像解码（decodeImage 统一入口与不支持格式报错）、
 * 像素差异与定位、ui-spec 校验与比较、档案默认值、
 * 报告生成（含静态 HTML 的硬约束），以及用假 launcher/page 注入覆盖浏览器层
 * （capturePage / withPage / runProbe），全部不需要浏览器。
 *
 * 加 --browser 跑「浏览器集」：真实截图、同图自比、改一处后定位、探针两种模式、
 * 报告在真实浏览器里打开并检查三图与差异表。
 *
 * 产物默认写在系统临时目录（<tmp>/dsh-ui-restore-selftest-*），不污染工作区；
 * 用 --out <dir> 指定目录，用 --keep 保留临时目录（默认也保留，方便取证）。
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import jpeg from 'jpeg-js';

import { decodePng, diffImages, encodePng, readPngSize } from '../lib/diff.js';
import { decodeImage, readImageSize, sniffImageFormat } from '../lib/image.js';
import { analyzeStyle, compareStyleAnalyses, compareStyles } from '../lib/style.js';
import { UiSpecError, compareElementStyles, readSpecSource, validateSpec } from '../lib/spec.js';
import { DEFAULT_PROFILE, loadProfile, normalizeProfile } from '../lib/profile.js';
import { buildReport } from '../lib/report.js';
import {
  compareBaseline,
  discoverBaselineCompares,
  listBaselines,
  profileHashOf,
  saveBaseline,
} from '../lib/baseline.js';
import { auditExpressionSource, buildAuditResult, buildSpecResult, runProbe } from '../lib/probe.js';
import { capturePage, launchBrowser, withPage } from '../lib/browser.js';
import { ensureDir, assertWorkspacePath, mergeMeta, profileSummary, readMeta, sha256File, writeJsonFile } from '../lib/paths.js';
import { designPackageHash, readDesignPackage, validateDesignReview } from '../lib/review.js';
import { computeReviewHash, runCli as reviewHashCli } from '../scripts/review-hash.mjs';
import { SKILL_FILE, readBundledSkill, registerBundledSkill } from '../lib/skill.js';
import {
  ENDPOINT_ENV,
  collectTreeNodes,
  convert as convertPaper,
  extractToolPayload,
  filterStyles,
  main as paperMain,
  parseArgs as parsePaperArgs,
  parseMcpBody,
  resolveEndpoint,
  toUiSpecPropertyName,
} from '../scripts/paper-to-ui-spec.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const withBrowser = argv.includes('--browser') || process.env.DSH_UI_RESTORE_SELFTEST_BROWSER === '1';
const outIndex = argv.indexOf('--out');
const baseDir = outIndex >= 0 && argv[outIndex + 1]
  ? resolve(process.cwd(), argv[outIndex + 1])
  : mkdtempSync(join(tmpdir(), 'dsh-ui-restore-selftest-'));

const results = [];
let passed = 0;
let failed = 0;
let skipped = 0;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`);
}

function assertClose(actual, expected, epsilon, message) {
  if (!(Math.abs(actual - expected) <= epsilon)) {
    throw new Error(`${message}（期望 ${expected} ± ${epsilon}，实际 ${actual}）`);
  }
}

function assertThrows(fn, pattern, message) {
  let error;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  if (!error) throw new Error(`${message}：没有抛错`);
  if (pattern && !pattern.test(String(error.message))) {
    throw new Error(`${message}：错误信息不匹配 ${pattern}；实际：${error.message}`);
  }
  return error;
}

/**
 * 轻量 XML 良构检查（不自带 XML 解析器）：标签配对、单一根元素、文本与属性里的 & 必须已转义。
 * JUnit 是结构很浅的 XML，这个检查足够抓住「手写字符串漏转义/漏闭合」这类回归。
 */
function assertXmlWellFormed(xml, label) {
  const source = String(xml);
  assert(/^<\?xml\s[^>]*\?>/.test(source.trim()), `${label} 应以 XML 声明开头`);
  const stack = [];
  let roots = 0;
  let lastIndex = 0;
  const tagPattern = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/?([A-Za-z_][\w:.-]*)(?:\s[^<>]*?)?\/?>/g;
  let match;
  const entityCheck = (text, where) => {
    assert(!/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(text), `${label} ${where}含未转义 &：${text.slice(0, 80)}`);
  };
  while ((match = tagPattern.exec(source)) !== null) {
    entityCheck(source.slice(lastIndex, match.index), '文本');
    lastIndex = tagPattern.lastIndex;
    const raw = match[0];
    if (raw.startsWith('<!--') || raw.startsWith('<![CDATA[') || raw.startsWith('<?')) continue;
    entityCheck(raw, '标签/属性');
    const name = match[1];
    if (raw.startsWith('</')) {
      const open = stack.pop();
      assertEqual(open, name, `${label} 标签未闭合：</${name}> 对 <${open}>`);
    } else if (!raw.endsWith('/>')) {
      if (stack.length === 0) roots += 1;
      stack.push(name);
    } else if (stack.length === 0) {
      roots += 1;
    }
  }
  entityCheck(source.slice(lastIndex), '尾部文本');
  assertEqual(stack.length, 0, `${label} 有未闭合标签：${stack.join(', ')}`);
  assertEqual(roots, 1, `${label} 应只有一个根元素，实际 ${roots}`);
}

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    results.push({ name, status: 'PASS' });
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    results.push({ name, status: 'FAIL', error: error.message });
    console.log(`FAIL  ${name}`);
    console.log(`      ${String(error.message).split('\n').join('\n      ')}`);
  }
}

function skip(name, reason) {
  skipped += 1;
  results.push({ name, status: 'SKIP', reason });
  console.log(`SKIP  ${name}（${reason}）`);
}

// ---------------------------------------------------------------- 夹具工具

function canvas(width, height, fill = [255, 255, 255, 255]) {
  const rgba = new Uint8Array(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    rgba[index * 4] = fill[0];
    rgba[index * 4 + 1] = fill[1];
    rgba[index * 4 + 2] = fill[2];
    rgba[index * 4 + 3] = fill[3];
  }
  return rgba;
}

function fillRect(rgba, width, rect, color) {
  const { x, y, w, h } = rect;
  for (let py = y; py < y + h; py += 1) {
    for (let px = x; px < x + w; px += 1) {
      const target = (py * width + px) * 4;
      rgba[target] = color[0];
      rgba[target + 1] = color[1];
      rgba[target + 2] = color[2];
      rgba[target + 3] = color[3] ?? 255;
    }
  }
}

function makeDemoPng({ width = 200, height = 120, rect = { x: 20, y: 20, w: 60, h: 30 }, color = [37, 99, 235, 255] } = {}) {
  const rgba = canvas(width, height);
  if (rect) fillRect(rgba, width, rect, color);
  return encodePng({ width, height, rgba });
}

function writePng(file, buffer) {
  writeFileSync(file, buffer);
  return file;
}

const pngBytes = (file) => readFileSync(file);

// ---------------------------------------------------------------- 假浏览器（核心集）

/**
 * 注入式假浏览器：launcher → fake browser → fake page。
 * 让浏览器层（capturePage / withPage / runProbe）的核心逻辑在无浏览器环境也能测。
 * 这正是 t8 的教训：`channel is not defined` 只有真实浏览器才暴露。
 */
function createFakeBrowser(options = {}) {
  const state = {
    launchCalls: 0,
    closed: 0,
    newPageCalls: 0,
    contexts: [],
    gotoCalls: [],
    screenshotCalls: [],
    evaluateCalls: [],
  };
  const shotSize = options.shotSize ?? { width: 400, height: 300 };
  const fill = options.fill ?? [240, 240, 240, 255];
  const page = {
    url: () => options.pageUrl ?? 'file:///fake/index.html',
    title: async () => options.title ?? 'fake page',
    goto: async (target) => {
      state.gotoCalls.push(target);
      return { status: () => 200 };
    },
    waitForLoadState: async () => {},
    emulateMedia: async () => {},
    addStyleTag: async () => {},
    waitForTimeout: async () => {},
    screenshot: async ({ path, fullPage } = {}) => {
      state.screenshotCalls.push({ path, fullPage: fullPage === true, mode: 'page' });
      writeFileSync(path, encodePng({ width: shotSize.width, height: shotSize.height, rgba: canvas(shotSize.width, shotSize.height, fill) }));
    },
    locator: (selector) => ({
      first: () => ({
        count: async () => (options.selectorMissing === true ? 0 : 1),
        screenshot: async ({ path }) => {
          state.screenshotCalls.push({ path, selector, mode: 'element' });
          const size = options.elementSize ?? { width: 100, height: 40 };
          writeFileSync(path, encodePng({ width: size.width, height: size.height, rgba: canvas(size.width, size.height, fill) }));
        },
      }),
    }),
    evaluate: async (fn, arg) => {
      state.evaluateCalls.push({ fnName: fn?.name ?? '', arg });
      return typeof options.evaluate === 'function' ? options.evaluate(arg) : options.evaluate;
    },
  };
  const launcher = async () => {
    state.launchCalls += 1;
    const browser = {
      newContext: async (contextOptions) => {
        state.contexts.push(contextOptions);
        return {
          newPage: async () => {
            state.newPageCalls += 1;
            return page;
          },
          close: async () => {},
        };
      },
      close: async () => {
        state.closed += 1;
      },
    };
    return { browser, channel: options.channel ?? 'fake-channel' };
  };
  return { launcher, page, state };
}


// ---------------------------------------------------------------- 工具入口 harness

/**
 * 把 lib/ 复制到临时目录并注入最小 @deepseek-ai 桩，让「没有 DSH 依赖、没有浏览器」
 * 的构建区也能直接调用 apply() 注册出来的 execute。
 * 这条路径正是 t3 指出的缺口：以前 selftest 只直调 runProbe，绕过了工具入口。
 */
async function loadToolEntryHarness() {
  const dir = join(baseDir, 'tool-entry-harness');
  const libDir = join(dir, 'lib');
  cpSync(fileURLToPath(new URL('../lib', import.meta.url)), libDir, { recursive: true });
  // 技能自动注册会按 PLUGIN_ROOT 读 skills/，所以复制时要带包内技能目录。
  cpSync(fileURLToPath(new URL('../skills', import.meta.url)), join(dir, 'skills'), { recursive: true });
  // 报告的标签来自 locale/；复制后工具入口 harness 的报告输出与真实插件一致。
  cpSync(fileURLToPath(new URL('../locale', import.meta.url)), join(dir, 'locale'), { recursive: true });
  // image.js 静态 import jpeg-js（JPEG 支持）：临时目录里也要能解析到它，
  // 所以按真实安装的样子复制一份（纯 JS、无子依赖）。
  const requireFromHere = createRequire(import.meta.url);
  cpSync(dirname(requireFromHere.resolve('jpeg-js/package.json')), join(dir, 'node_modules', 'jpeg-js'), { recursive: true });
  writeModuleStub(
    join(dir, 'node_modules', '@deepseek-ai', 'schemastery'),
    'index.mjs',
    'const chain = () => { const node = {}; node.default = () => node; node.description = () => node; node.required = () => node; return node; };\n'
    + 'export default { object: chain, string: chain, number: chain, array: chain, boolean: chain };\n',
  );
  writeModuleStub(
    join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools'),
    'index.mjs',
    'export const defineTool = (options) => options;\n',
  );
  return import(pathToFileURL(join(libDir, 'index.js')).href);
}

function writeModuleStub(dir, entry, body) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'selftest-stub', type: 'module', exports: { '.': `./${entry}` } }), 'utf8');
  writeFileSync(join(dir, entry), body, 'utf8');
}

let toolEntryHarnessPromise;

function getToolEntryHarness() {
  toolEntryHarnessPromise ??= loadToolEntryHarness();
  return toolEntryHarnessPromise;
}

/** 用一组固定计算样式伪造一次契约探针，验证工具入口的编排（不启动浏览器）。 */
function fakeSpecProbeResult(options) {
  const spec = options.spec;
  const checks = [];
  for (const element of spec.elements) {
    for (const [property, expected] of Object.entries(element.properties)) {
      checks.push({
        selector: element.selector,
        label: element.label ?? '',
        property,
        expected: String(expected),
        actual: String(expected),
        delta: 0,
        deltaText: '',
        severity: 'pass',
        pass: true,
      });
    }
  }
  return {
    mode: 'spec',
    url: options.url,
    title: 'fake',
    viewport: { width: options.width, height: options.height, dpr: options.dpr },
    spec: {
      name: spec.name ?? '',
      path: options.specPath ?? '',
      elements: spec.elements.length,
      tolerance: spec.tolerance,
    },
    checks,
    selectorMisses: [],
    rects: {},
    summary: { total: checks.length, passed: checks.length, failed: 0, high: 0, medium: 0, low: 0, selectorMisses: 0 },
  };
}

// ---------------------------------------------------------------- 核心集

async function coreSuite() {
  await test('PNG 编解码往返一致（含 RGB/RGBA 通道与尺寸）', () => {
    const width = 64;
    const height = 48;
    const rgba = canvas(width, height, [12, 34, 56, 255]);
    for (let index = 0; index < width * height; index += 1) {
      rgba[index * 4] = index % 256;
      rgba[index * 4 + 1] = (index * 7) % 256;
      rgba[index * 4 + 2] = (index * 13) % 256;
    }
    const png = encodePng({ width, height, rgba });
    const size = readPngSize(png);
    assertEqual(size.width, width, 'PNG 宽度');
    assertEqual(size.height, height, 'PNG 高度');
    const decoded = decodePng(png);
    assertEqual(decoded.width, width, '解码宽度');
    assertEqual(decoded.height, height, '解码高度');
    for (let index = 0; index < width * height; index += 1) {
      for (let channel = 0; channel < 4; channel += 1) {
        if (decoded.rgba[index * 4 + channel] !== rgba[index * 4 + channel]) {
          throw new Error(`像素 ${index} 通道 ${channel} 不一致`);
        }
      }
    }
  });

  await test('图像解码：decodeImage 按文件头识别 PNG/JPEG，不支持格式给出可读错误', () => {
    // PNG：与 decodePng 结果一致（统一入口不改变 PNG 语义）。
    const png = makeDemoPng();
    const fromPng = decodeImage(png);
    assertEqual(fromPng.format, 'png', 'PNG 应识别为 png');
    assertEqual(fromPng.width, 200, 'PNG 宽度');
    assertEqual(fromPng.height, 120, 'PNG 高度');
    assertEqual(fromPng.rgba.length, 200 * 120 * 4, 'PNG RGBA 长度');
    assertEqual(sniffImageFormat(png), 'png', 'sniff PNG');
    const pngSize = readImageSize(png);
    assertEqual(pngSize.width, 200, 'readImageSize PNG 宽');
    assertEqual(pngSize.format, 'png', 'readImageSize PNG 格式');

    // JPEG：用包内小夹具（jpeg-js quality 92 生成，白底 + 蓝色块 + 红色块 + 灰色分隔条）。
    const jpgBuffer = readFileSync(join(ROOT, 'scripts', 'fixtures', 'design-96x64.jpg'));
    assertEqual(sniffImageFormat(jpgBuffer), 'jpeg', 'JPEG 文件头识别');
    const decoded = decodeImage(jpgBuffer);
    assertEqual(decoded.format, 'jpeg', 'JPEG 格式标记');
    assertEqual(decoded.width, 96, 'JPEG 宽度');
    assertEqual(decoded.height, 64, 'JPEG 高度');
    assertEqual(decoded.rgba.length, 96 * 64 * 4, 'JPEG RGBA 长度');
    assertEqual(decoded.rgba[3], 255, 'JPEG 没有透明通道，alpha 应为 255');
    const pixel = (x, y) => Array.from(decoded.rgba.subarray((y * 96 + x) * 4, (y * 96 + x) * 4 + 3));
    const white = pixel(2, 2);
    const blue = pixel(20, 16);
    const red = pixel(70, 44);
    for (const [channel, value] of white.entries()) assertClose(value, 255, 3, `JPEG 白底像素通道 ${channel}`);
    assertClose(blue[0], 37, 12, 'JPEG 蓝色块 R');
    assertClose(blue[1], 99, 12, 'JPEG 蓝色块 G');
    assertClose(blue[2], 235, 12, 'JPEG 蓝色块 B');
    assertClose(red[0], 220, 12, 'JPEG 红色块 R');
    assertClose(red[1], 38, 12, 'JPEG 红色块 G');
    assertClose(red[2], 38, 12, 'JPEG 红色块 B');
    assertEqual(readImageSize(jpgBuffer).width, 96, 'readImageSize JPEG 宽');
    assertEqual(readImageSize(jpgBuffer).progressive, false, '夹具是 baseline JPEG');
    // diff.js 的旧导出继续可用，且 readPngSize 已能读 JPEG 头（供证据尺寸用）。
    assertEqual(typeof decodePng, 'function', 'diff.js 仍 re-export decodePng');
    assertEqual(readPngSize(jpgBuffer).width, 96, 'readPngSize 兼容读取 JPEG 尺寸');

    // 不支持/损坏的输入要给人能看懂的原因，而不是底层解码器的「签名不匹配」。
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]);
    assertThrows(() => decodeImage(webp), /不支持 WebP 图片.*只支持 PNG 与 JPEG/, 'WebP 应报清晰错误');
    assertThrows(() => decodeImage(Buffer.from('GIF89a\u0001\u0000\u0001\u0000\u0000\u0000\u0000;', 'latin1')), /不支持 GIF 图片/, 'GIF 应报清晰错误');
    assertThrows(() => decodeImage(Buffer.from('this is not an image')), /无法识别的图像格式.*只支持 PNG 与 JPEG/, '未知格式应报清晰错误');
    assertThrows(() => decodeImage(Buffer.alloc(0)), /图像数据为空/, '空缓冲应报清晰错误');
    assertThrows(() => decodeImage(Buffer.from('<?xml version="1.0"?><svg/>')), /不支持 SVG 设计稿/, 'SVG 应提示先导出位图');
    assertThrows(() => decodeImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), /JPEG 解码失败/, '截断 JPEG 解码应报清晰错误');
    assertThrows(() => readImageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), /JPEG 缺少 SOF 段/, '截断 JPEG 尺寸应报清晰错误');
  });

  await test('JPEG 支持：真实资产转 JPEG 后 decodeImage/风格指标/ui_diff 都可读', () => {
    const png = readFileSync(join(ROOT, 'scripts', 'fixtures', 'style', 'v2-page1.png'));
    const decodedPng = decodePng(png);
    // 用真实页面 PNG 重新压成 JPEG（q85，带真实的有损/色度抽样痕迹），不新增仓库资产。
    const encoded = jpeg.encode({ width: decodedPng.width, height: decodedPng.height, data: Buffer.from(decodedPng.rgba) }, 85);
    const jpgBuffer = encoded.data;
    assertEqual(sniffImageFormat(jpgBuffer), 'jpeg', '生成的 JPEG 应被识别');
    const decodedJpeg = decodeImage(jpgBuffer);
    assertEqual(decodedJpeg.width, decodedPng.width, 'JPEG 宽度应与源 PNG 一致');
    assertEqual(decodedJpeg.height, decodedPng.height, 'JPEG 高度应与源 PNG 一致');
    assertEqual(readImageSize(jpgBuffer).width, decodedPng.width, 'readImageSize 应读 JPEG 尺寸');

    // ui_diff：JPEG vs 自身解码后的 PNG 应完全一致；JPEG vs 源 PNG 只应有有损压缩误差。
    const samePng = encodePng({ width: decodedJpeg.width, height: decodedJpeg.height, rgba: decodedJpeg.rgba });
    const self = diffImages(jpgBuffer, samePng, { tolerance: 24, threshold: 0.01 });
    assertEqual(self.score, 1, 'JPEG vs 自身解码结果应完全一致');
    const againstPng = diffImages(jpgBuffer, png, { tolerance: 24, threshold: 0.01 });
    assert(againstPng.score >= 0.99, `JPEG(q85) vs 源 PNG 的还原度应 ≥0.99，实际 ${againstPng.score}`);
    assertEqual(againstPng.pass, true, 'JPEG vs 源 PNG 应通过默认阈值');

    // 风格指标：JPEG 与源 PNG 的背景/明度/色板应基本一致（有损误差不能改变结论）。
    const jpegStyle = analyzeStyle(jpgBuffer);
    const pngStyle = analyzeStyle(png);
    assertEqual(jpegStyle.background.color, '#ffffff', 'JPEG 背景仍应为白色');
    assertClose(jpegStyle.background.ratio, pngStyle.background.ratio, 0.02, 'JPEG 背景占比应接近源 PNG');
    assertClose(jpegStyle.meanLuma, pngStyle.meanLuma, 0.02, 'JPEG 平均明度应接近源 PNG');
    assert(jpegStyle.contentPalette.length > 0, 'JPEG 内容色板应非空');
    assert(jpegStyle.edgeDensity > 0, 'JPEG 边缘密度应可读');
    const compare = compareStyles(jpgBuffer, png);
    assert(compare.score >= 0.9, `JPEG vs 源 PNG 风格分应 ≥0.9，实际 ${compare.score}`);
    assert(compare.deltas.paletteDistance < 0.2, `JPEG vs 源 PNG 色板距离应很小，实际 ${compare.deltas.paletteDistance}`);
  });

  const designFile = writePng(join(baseDir, 'design.png'), makeDemoPng());

  await test('同一张图自比：score≈1 且没有差异区域', () => {
    const result = diffImages(pngBytes(designFile), pngBytes(designFile), { tolerance: 24, threshold: 0.01 });
    assertEqual(result.score, 1, '自比 score');
    assertEqual(result.diffRatio, 0, '自比 diffRatio');
    assertEqual(result.regions.length, 0, '自比区域数');
    assertEqual(result.pass, true, '自比 pass');
    assertEqual(result.sizeMismatch.mismatch, false, '自比尺寸不一致标记');
  });

  await test('改一处后能定位到该区域（区域包围盒与改动矩形重合）', () => {
    const changed = makeDemoPng({ color: [220, 38, 38, 255] });
    const result = diffImages(pngBytes(designFile), changed, { tolerance: 24, threshold: 0.01 });
    assert(result.score < 0.99, `改一处后 score 应明显下降，实际 ${result.score}`);
    assert(result.regions.length >= 1, '应至少有一个差异区域');
    const region = result.regions[0];
    assertClose(region.x, 20, 2, '区域左上角 x 应落在改动矩形上');
    assertClose(region.y, 20, 2, '区域左上角 y 应落在改动矩形上');
    assertClose(region.width, 60, 3, '区域宽度应接近改动矩形');
    assertClose(region.height, 30, 3, '区域高度应接近改动矩形');
    assertEqual(region.severity, 'high', '60x30 的差异区域应为高严重度');
    const diffSize = readPngSize(result.diffPng);
    assertEqual(diffSize.width, 200, '热力图宽度');
    assertEqual(diffSize.height, 120, '热力图高度');
    const sideSize = readPngSize(result.sideBySidePng);
    assertEqual(sideSize.width, 200 * 2 + 12, '左右对照图宽度含 12px 分隔');
    assertEqual(sideSize.height, 120, '左右对照图高度');
  });

  await test('尺寸不一致：2x 截图等比缩放后仍能对齐，比例不同会标记 sizeMismatch', () => {
    const rgba2x = canvas(400, 240);
    fillRect(rgba2x, 400, { x: 40, y: 40, w: 120, h: 60 }, [37, 99, 235, 255]);
    const shot2x = encodePng({ width: 400, height: 240, rgba: rgba2x });
    const scaled = diffImages(pngBytes(designFile), shot2x, { tolerance: 24, threshold: 0.01 });
    assertEqual(scaled.scale, 0.5, '2x 截图的缩放比应为 0.5');
    assertEqual(scaled.sizeMismatch.rescaled.width, 200, '缩放后宽度');
    assertEqual(scaled.sizeMismatch.rescaled.height, 120, '缩放后高度');
    assert(scaled.score >= 0.99, `等比缩放的同一内容 score 应接近 1，实际 ${scaled.score}`);
    assertEqual(scaled.sizeMismatch.mismatch, false, '等比缩放不应标记尺寸不一致');

    const wide = canvas(400, 120);
    fillRect(wide, 400, { x: 40, y: 20, w: 120, h: 30 }, [37, 99, 235, 255]);
    const wideShot = encodePng({ width: 400, height: 120, rgba: wide });
    const mismatched = diffImages(pngBytes(designFile), wideShot, { tolerance: 24, threshold: 0.01 });
    assertEqual(mismatched.sizeMismatch.mismatch, true, '比例不同应标记尺寸不一致');
    assert(mismatched.sizeMismatch.aspectDelta > 0.5, '比例差应可量化');
    assert(mismatched.score < 0.99, `比例不同 score 应下降，实际 ${mismatched.score}`);
    assert(mismatched.diffRatio > mismatched.threshold, '比例不同应判为超过阈值');
  });

  await test('风格指标：analyzeStyle 输出色板/明度/饱和/边缘密度/填充率与 bbox', () => {
    const png = makeDemoPng();
    const style = analyzeStyle(png);
    assertEqual(style.width, 200, '宽度');
    assertEqual(style.height, 120, '高度');
    assert(style.palette.length >= 2 && style.palette.length <= 8, `主色板应为 2..8 色，实际 ${style.palette.length}`);
    assertEqual(style.palette[0].color, '#ffffff', '白底应为第一主色');
    assertClose(style.palette[0].ratio, 1 - (60 * 30) / (200 * 120), 0.01, '白底占比');
    assertEqual(style.palette[1].color, '#2563eb', '蓝色块应为第二主色');
    assertEqual(style.background.color, '#ffffff', '背景色应单独识别为白色');
    assertClose(style.background.ratio, 1 - (60 * 30) / (200 * 120), 0.01, '背景占比');
    assertEqual(style.contentPalette.length, 1, '内容色板应只剩蓝色块');
    assertEqual(style.contentPalette[0].color, '#2563eb', '内容色板不应包含白底');
    assertEqual(style.contentPalette[0].ratio, 1, '内容色板在内容像素内归一');
    assert(Number.isInteger(style.colorCount) && style.colorCount >= 2, '颜色数应 ≥2');
    assert(style.flatRatio > 0.99, `主色覆盖率应接近 1，实际 ${style.flatRatio}`);
    assert(style.edgeDensity > 0 && style.edgeDensity < 0.1, `边缘密度应较小，实际 ${style.edgeDensity}`);
    assertClose(style.fillRatio, (60 * 30) / (200 * 120), 0.005, '填充率应接近矩形占比');
    assertEqual(style.bbox.x, 20, 'bbox.x');
    assertEqual(style.bbox.y, 20, 'bbox.y');
    assertEqual(style.bbox.width, 60, 'bbox.width');
    assertEqual(style.bbox.height, 30, 'bbox.height');
    assert(style.meanLuma > 0.8 && style.meanLuma <= 1, `白底平均明度应偏高，实际 ${style.meanLuma}`);
    assert(style.meanSat > 0 && style.meanSat < 0.2, `白底平均饱和度应偏低，实际 ${style.meanSat}`);

    const again = analyzeStyle(png);
    assertEqual(JSON.stringify(again), JSON.stringify(style), '同图分析应稳定（纯函数）');
  });

  await test('风格指标：compareStyles 同图高分，不同色板/边缘密度可区分', () => {
    const basePng = makeDemoPng();
    const same = compareStyles(basePng, basePng);
    assertEqual(same.score, 1, '同图风格分应为 1');
    assertEqual(same.deltas.paletteDistance, 0, '同图色板距离为 0');
    assert(same.notes.length >= 1, '应有风格说明');

    const darkRgba = canvas(200, 120, [15, 23, 42, 255]);
    fillRect(darkRgba, 200, { x: 20, y: 20, w: 60, h: 30 }, [249, 115, 22, 255]);
    const darkPng = encodePng({ width: 200, height: 120, rgba: darkRgba });
    const different = compareStyles(basePng, darkPng);
    assert(different.score < 0.8, `不同色板/明度风格分应明显下降，实际 ${different.score}`);
    assert(different.deltas.paletteDistance > 0.5, `色板距离应明显，实际 ${different.deltas.paletteDistance}`);
    assert(different.deltas.luma > 0.5, `明度差应明显，实际 ${different.deltas.luma}`);
    assert(different.notes.some((note) => note.includes('色板')), '应给出色板说明');

    const flatPng = encodePng({ width: 200, height: 120, rgba: canvas(200, 120) });
    const stripedRgba = canvas(200, 120);
    for (let x = 0; x < 200; x += 10) fillRect(stripedRgba, 200, { x, y: 0, w: 5, h: 120 }, [15, 23, 42, 255]);
    const stripedPng = encodePng({ width: 200, height: 120, rgba: stripedRgba });
    const flatStyle = analyzeStyle(flatPng);
    const stripedStyle = analyzeStyle(stripedPng);
    assert(stripedStyle.edgeDensity > flatStyle.edgeDensity + 0.1, `条纹图边缘密度应更高，实际 ${stripedStyle.edgeDensity} vs ${flatStyle.edgeDensity}`);
    assert(stripedStyle.fillRatio > 0.4, `条纹图填充率应明显，实际 ${stripedStyle.fillRatio}`);
    const edgeCompare = compareStyles(flatPng, stripedPng);
    assert(edgeCompare.deltas.edgeDensity > 0.1, `边缘密度差应可量化，实际 ${edgeCompare.deltas.edgeDensity}`);
    assert(edgeCompare.score < same.score, '边缘密度不同也应降低风格分');
    assertEqual(flatStyle.fillRatio, 0, '纯色图没有内容像素');
    assertEqual(flatStyle.bbox.width, 0, '纯色图 bbox 宽应为 0');
    assertEqual(flatStyle.bbox.height, 0, '纯色图 bbox 高应为 0');

    // 灰底 vs 暖底：背景色单独比较，不能被「内容色板相同」稀释。
    const makeBgPng = (background) => {
      const rgba = canvas(200, 120, background);
      fillRect(rgba, 200, { x: 20, y: 20, w: 60, h: 30 }, [37, 99, 235, 255]);
      return encodePng({ width: 200, height: 120, rgba });
    };
    const backgroundCompare = compareStyles(makeBgPng([250, 247, 242, 255]), makeBgPng([128, 128, 128, 255]));
    assert(backgroundCompare.deltas.paletteDistance > 0.3, `灰底 vs 暖底色板距离应显著，实际 ${backgroundCompare.deltas.paletteDistance}`);
    assert(backgroundCompare.score < 0.9, `灰底 vs 暖底风格分应下降，实际 ${backgroundCompare.score}`);
  });

  await test('风格指标区分度：真实资产 v2 自比/灰度/红蓝互换/跨版本排序', () => {
    const fixtureDir = join(ROOT, 'scripts', 'fixtures', 'style');
    const v0 = readFileSync(join(fixtureDir, 'v0-page1.png'));
    const v1 = readFileSync(join(fixtureDir, 'v1-page1.png'));
    const v2p1 = readFileSync(join(fixtureDir, 'v2-page1.png'));
    const v2p2 = readFileSync(join(fixtureDir, 'v2-page2.png'));

    // 真实资产派生：灰度化 / 红蓝通道互换（只改像素，不新增夹具文件）。
    const decoded = decodePng(v2p1);
    const grayRgba = new Uint8Array(decoded.rgba.length);
    const swapRgba = new Uint8Array(decoded.rgba);
    for (let index = 0; index < decoded.width * decoded.height; index += 1) {
      const offset = index * 4;
      const value = Math.round(decoded.rgba[offset] * 0.299 + decoded.rgba[offset + 1] * 0.587 + decoded.rgba[offset + 2] * 0.114);
      grayRgba[offset] = value;
      grayRgba[offset + 1] = value;
      grayRgba[offset + 2] = value;
      grayRgba[offset + 3] = decoded.rgba[offset + 3];
      swapRgba[offset] = decoded.rgba[offset + 2];
      swapRgba[offset + 1] = decoded.rgba[offset + 1];
      swapRgba[offset + 2] = decoded.rgba[offset];
      swapRgba[offset + 3] = decoded.rgba[offset + 3];
    }
    const grayPng = encodePng({ width: decoded.width, height: decoded.height, rgba: grayRgba });
    const swapPng = encodePng({ width: decoded.width, height: decoded.height, rgba: swapRgba });

    const self = compareStyles(v2p1, v2p1);
    const crossPage = compareStyles(v2p1, v2p2);
    const v1v2 = compareStyles(v1, v2p1);
    const v0v2 = compareStyles(v0, v2p1);
    const gray = compareStyles(v2p1, grayPng);
    const swap = compareStyles(v2p1, swapPng);

    // 校准阈值：需求来自 t2 验收（v1/v2 区分度）。
    assert(self.score >= 0.99, `v2 自比应 ≥0.99，实际 ${self.score}`);
    assert(v1v2.score <= 0.90, `v1 vs v2 应 ≤0.90，实际 ${v1v2.score}`);
    assert(v1v2.score < crossPage.score - 0.03, `v1 vs v2 应明显低于同版本跨页（v1v2=${v1v2.score}，cross=${crossPage.score}）`);
    assert(gray.score <= 0.85, `v2 灰度化应 ≤0.85，实际 ${gray.score}`);
    assert(swap.score <= 0.90, `v2 红蓝互换应 ≤0.90，实际 ${swap.score}`);
    assert(v0v2.score <= 0.90 && v0v2.score < v1v2.score, `v0 vs v2 应低于 v1 vs v2（v0v2=${v0v2.score}，v1v2=${v1v2.score}）`);

    // 色板度量的可解释性：不能只靠白底，内容色板必须贡献差异。
    assert(v1v2.deltas.paletteDistance > 0.18, `v1 vs v2 色板距离应显著，实际 ${v1v2.deltas.paletteDistance}`);
    assert(gray.deltas.paletteDistance > 0.2, `灰度化色板距离应显著，实际 ${gray.deltas.paletteDistance}`);
    assert(swap.deltas.paletteDistance > 0.2, `红蓝互换色板距离应显著，实际 ${swap.deltas.paletteDistance}`);
    assert(!v1v2.notes.some((note) => note.includes('配色和参考接近')), 'v1 vs v2 不应误报「配色接近」');
    assert(v1v2.notes.some((note) => note.includes('差异明显')), 'v1 vs v2 应提示色板差异明显');

    const analysis = analyzeStyle(v2p1);
    assertEqual(analysis.background.color, '#ffffff', '真实资产背景应为白色');
    assert(analysis.contentPalette.length > 0 && analysis.contentPalette.length <= 16, '内容色板应有 1..16 色');
    assert(analysis.contentPalette[0].color !== '#ffffff', '内容色板不应被白底占满');
    const whiteShare = analysis.contentPalette
      .filter((entry) => entry.color === '#ffffff' || entry.color === '#fefefe')
      .reduce((sum, entry) => sum + entry.ratio, 0);
    assert(whiteShare < 0.05, `内容色板中纯白占比应接近 0，实际 ${whiteShare}`);
  });

  await test('ui-spec 校验：合法契约通过，非法属性/颜色/顶层字段报错', () => {
    const spec = validateSpec({
      version: 1,
      elements: [{ selector: '.btn', properties: { backgroundColor: '#2563eb', fontSize: '14px', fontWeight: 600 } }],
    });
    assertEqual(spec.elements.length, 1, '合法契约元素数');
    assertEqual(spec.tolerance.length, 0.5, '缺省长度容差');

    let error;
    try {
      validateSpec({ elements: [{ selector: '.btn', properties: { widht: '10px' } }] });
    } catch (caught) {
      error = caught;
    }
    assert(error instanceof UiSpecError, '非法属性应抛 UiSpecError');
    assert(/widht/.test(error.message), `错误信息应包含非法属性名；实际：${error.message}`);
    assert(/不是受支持的属性/.test(error.message), '错误信息应说明属性不受支持');

    assertThrows(() => validateSpec({ elements: [{ selector: '.x', properties: { color: 'not-a-color' } }] }), /not-a-color/, '非法颜色');
    assertThrows(() => validateSpec({ elements: [], extra: true }), /未知字段/, '未知顶层字段');
    assertThrows(() => validateSpec({ elements: [{ selector: '', properties: { color: '#fff' } }] }), /selector/, '空选择器');
  });

  await test('ui-spec 几何断言：schema 定义与 expect 校验（缺省不检查）', () => {
    // schema 自身可解析，且 expect 字段声明与运行时校验一致。
    const schema = JSON.parse(readFileSync(join(ROOT, 'schemas', 'ui-spec.schema.json'), 'utf8'));
    const elementSchema = schema.properties.elements.items;
    assertEqual(elementSchema.additionalProperties, false, '元素不允许未知字段');
    const expectSchema = elementSchema.properties.expect;
    assert(expectSchema, 'schema 应声明 expect');
    assertEqual(expectSchema.additionalProperties, false, 'expect 不允许未知字段');
    for (const key of ['bbox', 'withinViewport', 'noOverlap', 'notClipped', 'visible']) {
      assert(expectSchema.properties[key], `schema 应声明 expect.${key}`);
    }
    assertEqual(JSON.stringify(expectSchema.properties.bbox.required), JSON.stringify(['width', 'height']), 'bbox 必填 width/height');
    assertEqual(expectSchema.properties.bbox.properties.tolerance.default, 1, 'bbox tolerance 默认 1px');
    assertEqual(expectSchema.properties.noOverlap.oneOf.length, 2, 'noOverlap 支持字符串与数组');
    assertEqual(expectSchema.properties.withinViewport.type, 'boolean', 'withinViewport 是布尔');

    const spec = validateSpec({
      elements: [
        {
          selector: '.ok',
          properties: { position: 'absolute' },
          expect: {
            bbox: { width: 120, height: 40 },
            withinViewport: true,
            noOverlap: '.neighbor',
            notClipped: true,
            visible: true,
          },
        },
        { selector: '.plain', properties: { color: '#fff' } },
      ],
    });
    assertEqual(spec.elements[0].expect.bbox.tolerance, 1, 'bbox 容差缺省 1px');
    assertEqual(JSON.stringify(spec.elements[0].expect.noOverlap), JSON.stringify(['.neighbor']), 'noOverlap 归一化为数组');
    assert(!Object.prototype.hasOwnProperty.call(spec.elements[1], 'expect'), '未声明 expect 时不应凭空添加字段');

    assertThrows(
      () => validateSpec({ elements: [{ selector: '.x', properties: { color: '#fff' }, expect: { unknown: true } }] }),
      /expect\.unknown/,
      '未知几何字段',
    );
    assertThrows(
      () => validateSpec({ elements: [{ selector: '.x', properties: { color: '#fff' }, expect: { bbox: { width: 10 } } }] }),
      /bbox\.height/,
      'bbox 缺 height',
    );
    assertThrows(
      () => validateSpec({ elements: [{ selector: '.x', properties: { color: '#fff' }, expect: { bbox: { width: -1, height: 10 } } }] }),
      /bbox\.width/,
      'bbox 负宽度',
    );
    assertThrows(
      () => validateSpec({ elements: [{ selector: '.x', properties: { color: '#fff' }, expect: { visible: 'yes' } }] }),
      /expect\.visible/,
      'visible 非布尔',
    );
    assertThrows(
      () => validateSpec({ elements: [{ selector: '.x', properties: { color: '#fff' }, expect: { noOverlap: [] } }] }),
      /noOverlap/,
      'noOverlap 空数组',
    );
  });

  await test('几何断言：失败项进入 geometry，通过项与未声明项不产生误报', () => {
    const spec = validateSpec({
      elements: [
        { selector: '.ok', label: '正常', properties: { color: '#fff' }, expect: { visible: true, bbox: { width: 120, height: 40 } } },
        { selector: '.bad', label: '越界', properties: { color: '#fff' }, expect: { withinViewport: true, visible: true } },
        { selector: '.plain', label: '未声明几何', properties: { color: '#fff' } },
        { selector: '.missing', label: '缺失', properties: { color: '#fff' }, expect: { visible: true } },
      ],
    });
    const result = buildSpecResult(
      {
        url: 'file:///fake/geometry.html',
        title: 'geometry',
        entries: [
          {
            selector: '.ok',
            found: true,
            styles: { color: 'rgb(255, 255, 255)' },
            rect: { x: 20, y: 20, width: 120, height: 40 },
            geometry: [
              { check: 'bbox', pass: true, expected: 'width 120px × height 40px', actual: 'width 120px × height 40px', reason: '' },
              { check: 'visible', pass: true, expected: '可见', actual: '可见', reason: '' },
            ],
          },
          {
            selector: '.bad',
            found: true,
            styles: { color: 'rgb(255, 255, 255)' },
            rect: { x: 1500, y: 40, width: 120, height: 40 },
            geometry: [
              { check: 'withinViewport', pass: false, expected: '矩形完全位于视口内', actual: 'right 1620', reason: '右侧超出 180px' },
              { check: 'visible', pass: true, expected: '可见', actual: '可见', reason: '' },
            ],
          },
          { selector: '.plain', found: true, styles: { color: 'rgb(255, 255, 255)' }, rect: { x: 0, y: 0, width: 10, height: 10 } },
          { selector: '.missing', found: false, styles: {} },
        ],
      },
      spec,
      { width: 1440, height: 900, dpr: 1 },
    );
    assertEqual(result.checks.length, 3, '命中的元素都应做属性比较（缺失选择器只记 miss）');
    assertEqual(result.summary.failed, 0, '几何失败不改变原有属性检查 summary');
    assertEqual(result.geometry.length, 1, 'geometry 只收失败项');
    const [failure] = result.geometry;
    assertEqual(failure.selector, '.bad', '失败项 selector');
    assertEqual(failure.check, 'withinViewport', '失败项 check');
    assert(failure.expected && failure.actual && failure.reason, '失败项应带 expected/actual/reason');
    assert(!result.geometry.some((item) => item.selector === '.ok' || item.selector === '.plain'), '通过项/未声明项不应出现在 geometry');
    assertEqual(result.selectorMisses.length, 1, '缺少 selector 仍走 selectorMisses');
    assertEqual(result.selectorMisses[0].selector, '.missing', 'selectorMiss 记录选择器');
    assertEqual(result.geometry[0].selector, failure.selector, 'geometry 与 selectorMiss 互不干扰');
  });

  await test('属性比较：expected/actual/delta/severity 正确', () => {
    const checks = compareElementStyles(
      {
        selector: '.btn-primary',
        label: '主操作',
        properties: {
          backgroundColor: '#2563eb',
          fontSize: '20px',
          paddingTop: 16,
          display: 'flex',
          boxShadow: '0 1px 2px rgba(0, 0, 0, 0.2)',
        },
      },
      {
        backgroundColor: 'rgb(220, 38, 38)',
        fontSize: '30px',
        paddingTop: '16px',
        display: 'block',
        boxShadow: '0 1px 2px rgba(0, 0, 0, 0.2)',
      },
      { length: 0.5, number: 0.01, color: 0 },
    );
    const byProperty = Object.fromEntries(checks.map((check) => [check.property, check]));
    assertEqual(byProperty.backgroundColor.pass, false, '颜色应不通过');
    assertEqual(byProperty.backgroundColor.severity, 'high', '颜色差异大应为 high');
    assert(byProperty.backgroundColor.delta > 100, '颜色 delta 应是通道最大差');
    assertEqual(byProperty.fontSize.pass, false, '字号应不通过');
    assertEqual(byProperty.fontSize.severity, 'high', '10px 字号差应为 high');
    assertEqual(byProperty.fontSize.delta, 10, '字号 delta');
    assertEqual(byProperty.paddingTop.pass, true, '相同内边距应通过');
    assertEqual(byProperty.paddingTop.severity, 'pass', '通过项 severity=pass');
    assertEqual(byProperty.display.severity, 'high', '布局关键字不匹配应为 high');
    assertEqual(byProperty.boxShadow.pass, true, '归一化后相同的阴影应通过');
  });

  await test('ui-spec 非法 expected 在启动浏览器前就报错（fail fast）', async () => {
    let error;
    try {
      await runProbe({
        config: {},
        url: 'about:blank',
        expected: { elements: [{ selector: '.x', properties: { widht: 1 } }] },
      });
    } catch (caught) {
      error = caught;
    }
    assert(error instanceof UiSpecError, `应抛 UiSpecError，实际 ${error?.name}: ${error?.message}`);
    assert(/widht/.test(error.message), '错误信息应包含非法字段');
  });

  await test('探针结论：审计原始数据 → 问题分级；契约原始数据 → 属性差异', () => {
    const audit = buildAuditResult({
      title: 'demo',
      url: 'file:///demo.html',
      viewport: { innerWidth: 1000, innerHeight: 800, scrollWidth: 1200, scrollHeight: 900, horizontalScroll: true },
      elementsScanned: 42,
      truncated: false,
      overflow: [{ selector: '.box', tag: 'div', axis: 'x', scrollWidth: 1200, clientWidth: 1000, scrollHeight: 10, clientHeight: 10, overflowX: 200, overflowY: 0 }],
      outsideViewport: [{ selector: '.wide', tag: 'div', left: 0, right: 1200, width: 1200, viewportWidth: 1000 }],
      palette: [{ value: 'rgb(15, 23, 42)', count: 12 }],
      fontSizes: [{ value: '9px', count: 2 }],
      spacing: [],
      hardcodedColors: [{ selector: '.x', inline: 'color:#ff0000' }],
      imagesWithoutAlt: [{ selector: 'img', src: 'asset.svg' }],
      focusRisks: [{ selector: 'button', outline: 'none 3px', boxShadow: 'none' }],
      emptyStates: [{ selector: '.e', width: 300, height: 200, area: 60000 }],
    }, { width: 1000, height: 800, dpr: 1 });
    const kinds = new Set(audit.issues.map((issue) => issue.kind));
    for (const kind of ['overflow', 'alt', 'focus', 'empty', 'hardcoded']) {
      assert(kinds.has(kind), `应产出 ${kind} 类问题`);
    }
    assert(audit.summary.high >= 2, '横向滚动与越出视口应为高严重度');
    assertEqual(audit.audit.fontSizes[0].value, '9px', '字号分布应保留');

    const spec = validateSpec({
      elements: [
        { selector: '.a', properties: { fontSize: '14px' } },
        { selector: '.missing', properties: { color: '#ffffff' } },
      ],
    });
    const specResult = buildSpecResult({
      url: 'file:///demo.html',
      title: 'demo',
      entries: [
        { selector: '.a', found: true, styles: { fontSize: '16px' }, rect: { x: 0, y: 0, width: 10, height: 10 } },
        { selector: '.missing', found: false, styles: {} },
      ],
    }, spec, { width: 1000, height: 800, dpr: 1 });
    assertEqual(specResult.mode, 'spec', '模式应为 spec');
    assertEqual(specResult.summary.failed, 1, '应有一个属性失败');
    assertEqual(specResult.summary.selectorMisses, 1, '应记录一个选择器缺失');
    assertEqual(specResult.checks[0].severity, 'medium', '2px 字号差应为中严重度');
    assertEqual(specResult.checks[0].property, 'fontSize', '属性名');
  });

  await test('ui-spec 来源：路径与对象解析出同一 spec，来源路径只作为独立 sourcePath', () => {
    const specPath = join(ROOT, 'examples', 'static-demo', 'ui-spec.json');
    const viaPath = readSpecSource(specPath, { cwd: ROOT });
    const viaObject = readSpecSource(JSON.parse(readFileSync(specPath, 'utf8')), { cwd: ROOT });
    assertEqual(resolve(viaPath.sourcePath), resolve(specPath), '路径形态应返回 sourcePath');
    assertEqual(viaObject.sourcePath, '', '对象形态不应有 sourcePath');
    assertEqual(JSON.stringify(viaPath.spec), JSON.stringify(viaObject.spec), '两种来源应解析出同一 spec');
    assert(!Object.prototype.hasOwnProperty.call(viaPath.spec, 'path'), 'spec 本体不能带 path（会被二次校验当未知字段）');
  });

  await test('工具入口级：ui_probe 的 expected 路径与对象等价，profile 视口缺省生效', async () => {
    const module = await getToolEntryHarness();
    const calls = [];
    const fakeRunProbe = async (options) => {
      calls.push(options);
      return fakeSpecProbeResult(options);
    };
    const definitions = new Map();
    module.apply(
      { tools: { register: (definition) => definitions.set(definition.name, definition) } },
      { profileDir: 'profiles', runRoot: 'runs' },
      { runProbe: fakeRunProbe },
    );
    const probe = definitions.get('ui_probe');
    assert(probe, 'apply 应注册 ui_probe');
    const exec = { agent: { session: { header: { cwd: baseDir } } } };
    const specPath = join(ROOT, 'examples', 'static-demo', 'ui-spec.json');
    const profilePath = join(ROOT, 'profiles', 'static-demo.json');
    const outDir = join(baseDir, 'tool-entry-out');
    mkdirSync(outDir, { recursive: true });

    const pathResult = await probe.execute(
      { url: 'file:///fake/index.html', expected: specPath, profile: profilePath, out: join(outDir, 'probe-path.json') },
      exec,
    );
    const objectSpec = JSON.parse(readFileSync(specPath, 'utf8'));
    const objectResult = await probe.execute(
      { url: 'file:///fake/index.html', expected: objectSpec, profile: profilePath, out: join(outDir, 'probe-object.json') },
      exec,
    );

    assertEqual(calls.length, 2, '路径与对象两种形态都应进入 runProbe');
    for (const call of calls) {
      assertEqual(call.width, 1440, '缺省宽度应取档案 devices[0]');
      assertEqual(call.height, 900, '缺省高度应取档案 devices[0]');
      assertEqual(call.dpr, 1, '缺省 DPR 应取档案 devices[0]');
      assert(!Object.prototype.hasOwnProperty.call(call.spec, 'path'), '传给 runProbe 的 spec 不应带 path');
      assertEqual(call.expected, undefined, '工具入口应复用已解析 spec，而不是把原始 expected 再传一次');
    }
    assertEqual(resolve(calls[0].specPath), resolve(specPath), '路径形态应把来源路径作为独立 specPath');
    assertEqual(calls[1].specPath, '', '对象形态没有来源路径');

    assertEqual(pathResult.mode, 'spec', '路径形态 mode');
    assertEqual(objectResult.mode, 'spec', '对象形态 mode');
    assertEqual(JSON.stringify(pathResult.viewport), JSON.stringify(objectResult.viewport), '两种形态视口应一致');
    assertEqual(JSON.stringify(pathResult.summary), JSON.stringify(objectResult.summary), '两种形态 summary 应一致');
    assertEqual(JSON.stringify(pathResult.checks), JSON.stringify(objectResult.checks), '两种形态属性检查应一致');
    assertEqual(pathResult.spec.elements, objectResult.spec.elements, '两种形态元素数应一致');
    assertEqual(resolve(pathResult.spec.path), resolve(specPath), '路径形态报告元数据应记录来源');
    assertEqual(objectResult.spec.path, '', '对象形态来源为空');

    // 显式 width 覆盖档案，未给的 height 仍取档案
    await probe.execute(
      { url: 'file:///fake/index.html', expected: specPath, profile: profilePath, width: 800, out: join(outDir, 'probe-width.json') },
      exec,
    );
    assertEqual(calls[2].width, 800, '显式 width 应覆盖档案');
    assertEqual(calls[2].height, 900, '未给 height 时仍取档案');
  });

  await test('工具入口级：ui_probe 返回摘要含几何断言 checked/failed 与失败明细', async () => {
    const module = await getToolEntryHarness();
    const spec = {
      name: 'geometry-summary',
      elements: [
        { selector: '.ok', label: '正常', properties: { color: '#ffffff' }, expect: { visible: true, bbox: { width: 120, height: 40 } } },
        { selector: '.bad', label: '重叠', properties: { color: '#ffffff' }, expect: { visible: true, noOverlap: ['.other'] } },
        { selector: '.plain', properties: { color: '#ffffff' } },
      ],
    };
    const geometryFailure = {
      selector: '.bad',
      label: '重叠',
      check: 'noOverlap',
      expected: '与 .other 的矩形不相交（相交面积 ≤ 0.01px²）',
      actual: '相交 40px × 12px = 480px²',
      reason: '与 .other 重叠 480px²',
    };
    let geometry = [geometryFailure];
    const fakeResult = (options) => ({
      mode: 'spec',
      url: options.url,
      title: 'fake',
      viewport: { width: options.width, height: options.height, dpr: options.dpr },
      spec: { name: spec.name, path: options.specPath ?? '', elements: spec.elements.length },
      checks: [],
      selectorMisses: [],
      rects: {},
      geometry,
      summary: { total: 0, passed: 0, failed: 0, high: 0, medium: 0, low: 0, selectorMisses: 0 },
    });
    const definitions = new Map();
    module.apply(
      { tools: { register: (definition) => definitions.set(definition.name, definition) } },
      { runRoot: 'runs' },
      { runProbe: async (options) => fakeResult(options) },
    );
    const probe = definitions.get('ui_probe');
    const exec = { agent: { session: { header: { cwd: baseDir } } } };
    const outDir = join(baseDir, 'tool-entry-geometry');
    ensureDir(outDir);

    const failed = await probe.execute({
      url: 'file:///fake/geometry.html',
      expected: spec,
      out: join(outDir, 'probe.json'),
    }, exec);
    // .ok：visible + bbox；.bad：visible + noOverlap；.plain 未声明：合计 4 项。
    assertEqual(failed.geometry.checked, 4, 'geometry.checked 应按 spec 声明的几何检查计数');
    assertEqual(failed.geometry.failed, 1, 'geometry.failed 应等于失败项数');
    assertEqual(failed.geometry.failures.length, 1, 'geometry.failures 应带失败明细');
    assertEqual(failed.geometry.failures[0].selector, '.bad', '失败明细 selector');
    assertEqual(failed.geometry.failures[0].check, 'noOverlap', '失败明细 check');
    assert(failed.geometry.failures[0].expected && failed.geometry.failures[0].actual && failed.geometry.failures[0].reason, '失败明细应带 expected/actual/reason');
    assertEqual(failed.summary.failed, 0, '几何失败不改变原有属性检查 summary');

    // probe.json 结构保持 t1 语义：geometry 仍是完整失败数组，而不是工具返回的摘要对象。
    const probeJson = JSON.parse(readFileSync(join(outDir, 'probe.json'), 'utf8'));
    assert(Array.isArray(probeJson.geometry), 'probe.json 的 geometry 应保持数组结构');
    assertEqual(probeJson.geometry.length, 1, 'probe.json 的 geometry 仍收完整失败项');
    assertEqual(probeJson.geometry[0].check, 'noOverlap', 'probe.json 失败项字段不变');

    // 无几何失败：checked 仍有值、failed=0。
    geometry = [];
    const passed = await probe.execute({
      url: 'file:///fake/geometry.html',
      expected: spec,
      out: join(outDir, 'probe-pass.json'),
    }, exec);
    assertEqual(passed.geometry.checked, 4, '无失败时 checked 仍应有值');
    assertEqual(passed.geometry.failed, 0, '无失败时 failed=0');
    assertEqual(passed.geometry.failures.length, 0, '无失败时 failures 为空');
  });

  await test('工具入口级：非法 ui-spec 在起浏览器前报错，且不进入 runProbe', async () => {
    const module = await getToolEntryHarness();
    const calls = [];
    const definitions = new Map();
    module.apply(
      { tools: { register: (definition) => definitions.set(definition.name, definition) } },
      { profileDir: 'profiles', runRoot: 'runs' },
      { runProbe: async (options) => { calls.push(options); return fakeSpecProbeResult(options); } },
    );
    const probe = definitions.get('ui_probe');
    const exec = { agent: { session: { header: { cwd: baseDir } } } };
    const invalidSpec = join(ROOT, 'examples', 'static-demo', 'ui-spec-invalid.json');
    let error;
    try {
      await probe.execute({ url: 'file:///fake/index.html', expected: invalidSpec, profile: join(ROOT, 'profiles', 'static-demo.json') }, exec);
    } catch (caught) {
      error = caught;
    }
    // harness 复制了一份 lib/，UiSpecError 是另一个模块实例，按 name 判断而不是 instanceof。
    assertEqual(error?.name, 'UiSpecError', `应抛 UiSpecError，实际 ${error?.name}: ${error?.message}`);
    for (const token of ['widht', 'not-a-color', 'selector', 'unknownTopLevel']) {
      assert(String(error.message).includes(token), `错误信息应含 ${token}`);
    }
    assertEqual(calls.length, 0, '非法 spec 不应触发浏览器段');
  });

  await test('工具入口级：ui_diff 只写差异画布，不覆盖本次视口', async () => {
    const module = await getToolEntryHarness();
    const runDir = join(baseDir, 'tool-entry-diff-run');
    ensureDir(runDir);
    mergeMeta(runDir, { viewport: { width: 1280, height: 800, dpr: 1 } });
    const designPath = writePng(join(baseDir, 'entry-diff-design.png'), makeDemoPng());
    const shotPath = writePng(join(baseDir, 'entry-diff-shot.png'), makeDemoPng({ color: [220, 38, 38, 255] }));
    const fakeDiff = () => ({
      score: 0.9,
      diffRatio: 0.1,
      regions: [],
      diffPng: pngBytes(designPath),
      sideBySidePng: pngBytes(designPath),
      canvas: { width: 200, height: 120 },
      mismatchPixels: 100,
      totalPixels: 1000,
      sizeMismatch: {
        design: { width: 200, height: 120 },
        shot: { width: 200, height: 120 },
        rescaled: { width: 200, height: 120 },
        offset: { x: 0, y: 0 },
        aspectDelta: 0,
        mismatch: false,
      },
      scale: 1,
      threshold: 0.01,
      tolerance: 24,
      pass: false,
    });
    const definitions = new Map();
    module.apply(
      { tools: { register: (definition) => definitions.set(definition.name, definition) } },
      {},
      { diffImages: fakeDiff },
    );
    const exec = { agent: { session: { header: { cwd: baseDir } } } };
    const output = await definitions.get('ui_diff').execute({ design: designPath, shot: shotPath, run: runDir }, exec);
    const meta = readMeta(runDir);
    assertEqual(output.canvas.width, 200, '输出应带差异画布');
    assertEqual(meta.canvas.width, 200, 'meta 应单独记录差异画布');
    assertEqual(meta.viewport.width, 1280, 'ui_diff 不应覆盖本次视口');
    assertEqual(meta.viewport.height, 800, 'ui_diff 不应覆盖本次视口高度');
  });

  await test('工具入口级：ui_diff 输出 style 证据，ui_report 生成风格指标段', async () => {
    const module = await getToolEntryHarness();
    const runDir = join(baseDir, 'tool-entry-style-run');
    ensureDir(runDir);
    const designPath = writePng(join(runDir, 'design.png'), makeDemoPng());
    const sameShotPath = writePng(join(runDir, 'shot.png'), makeDemoPng());
    const definitions = new Map();
    module.apply(
      { tools: { register: (definition) => definitions.set(definition.name, definition) } },
      {},
      {},
    );
    const exec = { agent: { session: { header: { cwd: baseDir } } } };
    const diffOutput = await definitions.get('ui_diff').execute({ design: designPath, shot: sameShotPath, run: runDir }, exec);
    assert(diffOutput.style, 'ui_diff 输出应含 style 字段');
    assertEqual(diffOutput.style.score, 1, '同图风格分应为 1');
    assertEqual(diffOutput.pass, true, '同图像素判定仍为 pass（style 不改判定）');
    assertEqual(diffOutput.style.reference.palette[0].color, '#ffffff', '参考色板应可读');
    assert(diffOutput.style.deltas && typeof diffOutput.style.deltas.paletteDistance === 'number', '应带 deltas');

    const diffJson = JSON.parse(readFileSync(join(runDir, 'diff.json'), 'utf8'));
    assertEqual(diffJson.style.score, diffOutput.style.score, 'diff.json 应写 style');
    const meta = readMeta(runDir);
    assertEqual(meta.style.score, diffOutput.style.score, 'meta.json 应写 style');

    // 不同色板：风格分应下降，但 pass 仍只由像素差异率决定。
    const changedPng = writePng(join(baseDir, 'style-shot-changed.png'), makeDemoPng({ color: [220, 38, 38, 255] }));
    const changed = await definitions.get('ui_diff').execute({
      design: designPath,
      shot: changedPng,
      out: join(baseDir, 'style-diff-out'),
    }, exec);
    assert(changed.style.score < diffOutput.style.score, `不同色板风格分应下降，实际 ${changed.style.score}`);
    assert(changed.style.deltas.paletteDistance > 0, '不同色板应有色板距离');
    assertEqual(changed.pass, changed.diffRatio <= changed.threshold, 'pass 仍只由 diffRatio/threshold 决定');

    const reportDefinitions = new Map();
    module.apply(
      { tools: { register: (definition) => reportDefinitions.set(definition.name, definition) } },
      {},
      {},
    );
    const report = await reportDefinitions.get('ui_report').execute({ run: runDir }, exec);
    const html = readFileSync(report.htmlPath, 'utf8');
    const markdown = readFileSync(report.markdownPath, 'utf8');
    assert(html.includes('风格指标'), 'HTML 应含风格指标段');
    assert(markdown.includes('风格指标'), 'Markdown 应含风格指标段');
    assert(html.includes('色板距离') && html.includes('边缘密度') && html.includes('填充率'), 'HTML 应含风格指标明细');
    assert(!/<script/i.test(html), '风格指标段不应引入脚本');
    assert(!/src="https?:/i.test(html) && !/href="https?:/i.test(html), '风格指标段不应引入外链');
    assert(!/data:image/i.test(html), '风格指标段不应内嵌 base64');
    assertEqual(report.summary.pass, true, '报告判定仍由像素分数决定');
  });

  await test('工具入口级：ui_diff style 默认计算，style=false 跳过风格指标且 pass 不变', async () => {
    const module = await getToolEntryHarness();
    const onRun = join(baseDir, 'tool-entry-style-toggle-on');
    const offRun = join(baseDir, 'tool-entry-style-toggle-off');
    ensureDir(onRun);
    ensureDir(offRun);
    const designPath = writePng(join(baseDir, 'style-toggle-design.png'), makeDemoPng());
    const shotPath = writePng(join(baseDir, 'style-toggle-shot.png'), makeDemoPng({ color: [220, 38, 38, 255] }));
    let styleCalls = 0;
    let compareCalls = 0;
    const definitions = new Map();
    module.apply(
      { tools: { register: (definition) => definitions.set(definition.name, definition) } },
      {},
      {
        analyzeStyle: (buffer) => {
          styleCalls += 1;
          return analyzeStyle(buffer);
        },
        compareStyleAnalyses: (reference, output, options) => {
          compareCalls += 1;
          return compareStyleAnalyses(reference, output, options);
        },
      },
    );
    const uiDiff = definitions.get('ui_diff');
    const exec = { agent: { session: { header: { cwd: baseDir } } } };

    const on = await uiDiff.execute({ design: designPath, shot: shotPath, run: onRun }, exec);
    assert(on.style, '默认应计算 style 字段');
    assertEqual(on.styleSkipped, undefined, '默认 true 不应出现 styleSkipped');
    assertEqual(styleCalls, 2, '默认应各分析设计图/截图一次');
    assertEqual(compareCalls, 1, '默认应比较一次风格');
    const onJson = JSON.parse(readFileSync(join(onRun, 'diff.json'), 'utf8'));
    assert(onJson.style, '默认 diff.json 应写 style');
    const onMeta = readMeta(onRun);
    assert(onMeta.style, '默认 meta 应写 style');

    const off = await uiDiff.execute({ design: designPath, shot: shotPath, run: offRun, style: false }, exec);
    assertEqual(styleCalls, 2, 'style=false 不应再调用 analyzeStyle');
    assertEqual(compareCalls, 1, 'style=false 不应再调用 compareStyleAnalyses');
    assert(!Object.prototype.hasOwnProperty.call(off, 'style'), 'style=false 返回体不应带 style');
    assertEqual(off.styleSkipped, true, 'style=false 返回体应标记 styleSkipped');
    assertEqual(off.pass, on.pass, 'pass 仍只由像素 diff 决定');
    assertEqual(off.score, on.score, 'score 不受 style 开关影响');
    assertEqual(off.diffRatio, on.diffRatio, 'diffRatio 不受 style 开关影响');
    assertEqual(off.regions.length, on.regions.length, '差异区域不受 style 开关影响');

    const offJson = JSON.parse(readFileSync(join(offRun, 'diff.json'), 'utf8'));
    assert(!Object.prototype.hasOwnProperty.call(offJson, 'style'), 'style=false 的 diff.json 不应带 style');
    assertEqual(offJson.styleSkipped, true, 'diff.json 应记录 style 跳过');
    assertEqual(offJson.pass, onJson.pass, 'diff.json pass 与默认一致');
    assertEqual(offJson.score, onJson.score, 'diff.json score 与默认一致');
    assert(offJson.diffRatio === onJson.diffRatio, 'diff.json diffRatio 与默认一致');
    const offMeta = readMeta(offRun);
    assert(!Object.prototype.hasOwnProperty.call(offMeta, 'style'), 'style=false 的 meta 不应带 style');
    assertEqual(offMeta.styleSkipped, true, 'meta 应记录 style 跳过');

    const report = await definitions.get('ui_report').execute({ run: offRun }, exec);
    const markdown = readFileSync(report.markdownPath, 'utf8');
    const html = readFileSync(report.htmlPath, 'utf8');
    assert(!markdown.includes('风格指标'), 'style=false 的 Markdown 不应出现风格指标段');
    assert(!html.includes('风格指标'), 'style=false 的 HTML 不应出现风格指标段');
    assertEqual(report.summary.pass, off.pass, '报告 pass 仍由像素分数决定');

    // 非布尔：告警并回退 true（避免静默关掉证据）。
    const fallback = await uiDiff.execute({
      design: designPath,
      shot: shotPath,
      out: join(baseDir, 'tool-entry-style-toggle-fallback'),
      style: 'off',
    }, exec);
    assert(fallback.warnings.some((warning) => warning.includes('style=') && warning.includes('回退')), '非布尔 style 应告警');
    assert(fallback.style, '非布尔 style 应回退默认 true');
    assertEqual(styleCalls, 4, '回退 true 后应重新计算风格指标');

    // 无 design + style=false：没有可计算产物，清晰报错。
    let error;
    try {
      await uiDiff.execute({ shot: shotPath, style: false }, exec);
    } catch (caught) {
      error = caught;
    }
    assert(error && /style=false/.test(String(error.message)), '无 design 且 style=false 应报清晰错误');
  });

  await test('工具入口级：同一 run 先 style=true 再 style=false 复跑会清除旧 style', async () => {
    const module = await getToolEntryHarness();
    const runDir = join(baseDir, 'tool-entry-style-rerun');
    ensureDir(runDir);
    const designPath = writePng(join(baseDir, 'style-rerun-design.png'), makeDemoPng());
    const shotPath = writePng(join(baseDir, 'style-rerun-shot.png'), makeDemoPng({ color: [220, 38, 38, 255] }));
    const definitions = new Map();
    module.apply(
      { tools: { register: (definition) => definitions.set(definition.name, definition) } },
      {},
      {},
    );
    const uiDiff = definitions.get('ui_diff');
    const exec = { agent: { session: { header: { cwd: baseDir } } } };

    // 首轮 style=true：把 style 写进同一 run 目录的 meta.json / diff.json。
    const first = await uiDiff.execute({ design: designPath, shot: shotPath, run: runDir }, exec);
    assert(first.style, '首轮 style=true 应写 style');
    const firstMeta = readMeta(runDir);
    assert(firstMeta.style, '首轮 meta 应带 style');
    assertEqual(firstMeta.style.score, first.style.score, '首轮 meta style 与返回体一致');
    const firstJson = JSON.parse(readFileSync(join(runDir, 'diff.json'), 'utf8'));
    assert(firstJson.style, '首轮 diff.json 应带 style');

    // 同一 run 目录复跑 style=false：meta/diff.json 必须与本次运行一致，旧 style 被清除。
    const second = await uiDiff.execute({ design: designPath, shot: shotPath, run: runDir, style: false }, exec);
    assertEqual(second.pass, first.pass, '复跑 style=false 的 pass 应与首轮一致');
    assertEqual(second.score, first.score, '复跑 style=false 的 score 应与首轮一致');
    assert(!Object.prototype.hasOwnProperty.call(second, 'style'), '复跑返回体不应带 style');
    const meta = readMeta(runDir);
    assert(!Object.prototype.hasOwnProperty.call(meta, 'style'), '复跑 style=false 后 meta 不应保留旧 style');
    assertEqual(meta.styleSkipped, true, '复跑 style=false 后 meta 应标 styleSkipped');
    assertEqual(meta.styleOnly, false, '复跑仍应标 styleOnly=false');
    assertEqual(meta.lastScore, first.score, '复跑后最新分应保留');
    assertEqual((meta.history ?? []).length, 2, '同一 run 复跑应累积两轮分数历史');
    const diffJson = JSON.parse(readFileSync(join(runDir, 'diff.json'), 'utf8'));
    assert(!Object.prototype.hasOwnProperty.call(diffJson, 'style'), '复跑 style=false 后 diff.json 不应保留旧 style');
    assertEqual(diffJson.styleSkipped, true, '复跑 style=false 的 diff.json 应标 styleSkipped');
    assertEqual(diffJson.pass, firstJson.pass, '复跑 diff.json 的 pass 与首轮一致');

    // 报告不展示旧风格证据，pass 仍取本次 diff。
    const report = await definitions.get('ui_report').execute({ run: runDir }, exec);
    const markdown = readFileSync(report.markdownPath, 'utf8');
    const html = readFileSync(report.htmlPath, 'utf8');
    assert(!markdown.includes('风格指标'), '复跑 style=false 的 Markdown 不应展示旧风格指标段');
    assert(!html.includes('风格指标'), '复跑 style=false 的 HTML 不应展示旧风格指标段');
    assertEqual(report.summary.pass, second.pass, '复跑报告 pass 与本次一致');

    // 再以 style=true 复跑：旧的 styleSkipped 也要清掉，否则报告会误以为本轮仍跳过风格指标。
    const third = await uiDiff.execute({ design: designPath, shot: shotPath, run: runDir }, exec);
    assert(third.style, 'style=true 复跑应重新计算 style');
    const thirdMeta = readMeta(runDir);
    assert(thirdMeta.style, 'style=true 复跑后 meta 应恢复 style');
    assert(!Object.prototype.hasOwnProperty.call(thirdMeta, 'styleSkipped'), 'style=true 复跑后 meta 应清除旧 styleSkipped');
    assertEqual(thirdMeta.style.score, third.style.score, 'style=true 复跑后 meta style 与返回体一致');
    assertEqual((thirdMeta.history ?? []).length, 3, '同一 run 复跑应累积三轮分数历史');
    const thirdJson = JSON.parse(readFileSync(join(runDir, 'diff.json'), 'utf8'));
    assert(thirdJson.style, 'style=true 复跑后 diff.json 应恢复 style');
    assert(!Object.prototype.hasOwnProperty.call(thirdJson, 'styleSkipped'), 'style=true 复跑后 diff.json 不应带旧 styleSkipped');
    const thirdReport = await definitions.get('ui_report').execute({ run: runDir }, exec);
    const thirdMarkdown = readFileSync(thirdReport.markdownPath, 'utf8');
    assert(thirdMarkdown.includes('风格指标'), 'style=true 复跑后报告应恢复风格指标段');
  });

  await test('工具入口级：ui_diff 支持 JPEG 设计图/截图，产物仍为 PNG 且证据带尺寸/哈希', async () => {
    const module = await getToolEntryHarness();
    const runDir = join(baseDir, 'tool-entry-jpeg-run');
    ensureDir(runDir);
    const jpgBytes = readFileSync(join(ROOT, 'scripts', 'fixtures', 'design-96x64.jpg'));
    const designPath = join(runDir, 'design.jpg');
    writeFileSync(designPath, jpgBytes);
    const decoded = decodeImage(jpgBytes);
    // 截图由同一份解码像素生成 PNG：内容完全一致，score 必须是 1（证明 JPEG 解码真的参与了比较）。
    const shotPath = writePng(join(runDir, 'shot.png'), encodePng({ width: decoded.width, height: decoded.height, rgba: decoded.rgba }));
    const definitions = new Map();
    module.apply({ tools: { register: (definition) => definitions.set(definition.name, definition) } }, {});
    const exec = { agent: { session: { header: { cwd: baseDir } } } };

    const output = await definitions.get('ui_diff').execute({ design: designPath, shot: shotPath, run: runDir }, exec);
    assertEqual(output.score, 1, 'JPEG 设计图 vs 同像素 PNG 截图应完全一致');
    assertEqual(output.pass, true, '应判定通过');
    assertEqual(output.canvas.width, 96, '差异画布应取 JPEG 设计图宽度');
    assert(/\.png$/i.test(output.diffPath), '差异图仍输出 PNG');
    assert(/\.png$/i.test(output.sideBySidePath), '左右对照图仍输出 PNG');
    assertEqual(output.style.reference.width, 96, '风格参考应读 JPEG 设计图尺寸');
    assertEqual(output.style.reference.height, 64, '风格参考应读 JPEG 设计图高度');

    const diffJson = JSON.parse(readFileSync(join(runDir, 'diff.json'), 'utf8'));
    assert(/\.jpg$/i.test(diffJson.design.path), 'diff.json 应记录 JPEG 设计图路径');
    assertEqual(diffJson.design.size.width, 96, 'diff.json 应记录 JPEG 设计图宽度');
    assertEqual(diffJson.design.size.height, 64, 'diff.json 应记录 JPEG 设计图高度');
    assertEqual(diffJson.design.sha256.length, 64, 'diff.json 应记录设计图 SHA-256');
    assertEqual(diffJson.shot.size.width, 96, 'diff.json 应记录截图宽度');
    const meta = readMeta(runDir);
    assertEqual(meta.canvas.width, 96, 'meta.json 应记录 JPEG 画布宽度');
    assertEqual(meta.style.reference.width, 96, 'meta.json 风格参考应读 JPEG');

    // JPEG 设计图要能进报告：三图对照引用 design.jpg，且照片尺寸可读（不因非 PNG 退化成占位）。
    const reportDefinitions = new Map();
    module.apply({ tools: { register: (definition) => reportDefinitions.set(definition.name, definition) } }, {});
    const report = await reportDefinitions.get('ui_report').execute({ run: runDir }, exec);
    const html = readFileSync(report.htmlPath, 'utf8');
    assert(/src="design\.jpg"/.test(html), '报告 HTML 应引用 JPEG 设计图');
    assert(html.includes('96×64') || html.includes('96 × 64'), '报告应能读出 JPEG 设计图尺寸');
    assertEqual(report.summary.pass, true, '报告判定应沿用 ui_diff 的 JPEG 结果');

    // 截图也可以是 JPEG：同文件互比应为满分（out 单独指定，避免覆盖 run 里的证据）。
    const shotJpg = join(runDir, 'shot.jpg');
    writeFileSync(shotJpg, jpgBytes);
    const outDir = join(baseDir, 'tool-entry-jpeg-out');
    const jpgToJpg = await definitions.get('ui_diff').execute({ design: designPath, shot: shotJpg, out: outDir }, exec);
    assertEqual(jpgToJpg.score, 1, 'JPEG 设计图 vs JPEG 截图（同一文件）应为满分');
    assertEqual(jpgToJpg.pass, true, 'JPEG vs JPEG 应通过阈值');
    assertEqual(jpgToJpg.style.score, 1, 'JPEG vs JPEG 风格分应为 1');
    const outDiffJson = JSON.parse(readFileSync(join(outDir, 'diff.json'), 'utf8'));
    assert(/\.jpg$/i.test(outDiffJson.shot.path), 'diff.json 应记录 JPEG 截图路径');
    assertEqual(outDiffJson.shot.size.width, 96, 'diff.json 应记录 JPEG 截图宽度');
  });

  // ---- 安全边界：路径约束 / 阈值锁死 / 证据身份（t1） ----------------------

  await test('工具入口级：工作区外路径被拒绝，越界不读不写', async () => {
    // 断言函数本身：工作区内（含相对路径）放行，绝对/相对越界都抛错。
    assertEqual(
      resolve(assertWorkspacePath(baseDir, 'nested/run-1/shot.png', 'path')),
      resolve(baseDir, 'nested', 'run-1', 'shot.png'),
      '工作区内相对路径应解析到工作区',
    );
    assertThrows(() => assertWorkspacePath(baseDir, join(ROOT, 'x.png'), 'design'), /超出工作区/, '绝对路径越界应拒绝');
    assertThrows(() => assertWorkspacePath(baseDir, '..', 'run'), /超出工作区/, '相对路径越界应拒绝');

    const module = await getToolEntryHarness();
    const calls = { capture: 0, diff: 0, probe: 0 };
    const definitions = new Map();
    module.apply(
      { tools: { register: (definition) => definitions.set(definition.name, definition) } },
      {},
      {
        capturePage: async () => { calls.capture += 1; throw new Error('越界路径不应调用 capturePage'); },
        diffImages: () => { calls.diff += 1; throw new Error('越界路径不应调用 diffImages'); },
        runProbe: async () => { calls.probe += 1; throw new Error('越界路径不应调用 runProbe'); },
      },
    );
    const exec = { agent: { id: 'sess-boundary', session: { header: { cwd: baseDir } } } };
    const expectRejected = async (run, label) => {
      try {
        await run();
      } catch (error) {
        assert(/超出工作区/.test(String(error.message)), `${label} 应报「超出工作区」；实际：${error.message}`);
        return;
      }
      throw new Error(`${label} 应被拒绝，但没有抛错`);
    };

    const insideShot = writePng(join(baseDir, 'boundary-shot.png'), makeDemoPng());
    const outsideDesign = join(ROOT, 'examples', 'static-demo', 'index.html');
    const outsideDir = join(ROOT, 'output-boundary-should-not-exist');

    await expectRejected(
      () => definitions.get('ui_diff').execute({ design: outsideDesign, shot: insideShot, out: outsideDir }, exec),
      'ui_diff 设计稿越界',
    );
    await expectRejected(
      () => definitions.get('ui_diff').execute({ design: insideShot, shot: outsideDesign }, exec),
      'ui_diff 截图越界',
    );
    await expectRejected(
      () => definitions.get('ui_diff').execute({ design: insideShot, shot: insideShot, run: '..' }, exec),
      'ui_diff run 相对越界',
    );
    await expectRejected(
      () => definitions.get('ui_capture').execute({ url: 'file:///fake/index.html', path: join(ROOT, 'shot-should-not-exist.png') }, exec),
      'ui_capture path 越界',
    );
    await expectRejected(
      () => definitions.get('ui_capture').execute({ url: 'file:///fake/index.html', run: ROOT }, exec),
      'ui_capture run 越界',
    );
    await expectRejected(
      () => definitions.get('ui_probe').execute({ url: 'file:///fake/index.html', out: join(ROOT, 'probe-should-not-exist.json') }, exec),
      'ui_probe out 越界',
    );
    await expectRejected(
      () => definitions.get('ui_report').execute({ run: ROOT }, exec),
      'ui_report run 越界',
    );
    await expectRejected(
      () => definitions.get('ui_report').execute({ run: join(baseDir, 'boundary-run'), design: outsideDesign }, exec),
      'ui_report design 越界',
    );

    assertEqual(calls.capture + calls.diff + calls.probe, 0, '越界路径不应触发浏览器/差异/探针实现');
    assert(!existsSync(outsideDir), '越界的 out 目录不应被创建');
    assert(!existsSync(join(ROOT, 'shot-should-not-exist.png')), '越界的截图不应写盘');
    assert(!existsSync(join(ROOT, 'probe-should-not-exist.json')), '越界的探针结果不应写盘');
  });

  await test('工具入口级：阈值锁死——调用参数被忽略，meta/diff.json 记录 declared/effective', async () => {
    const module = await getToolEntryHarness();
    const runDir = join(baseDir, 'tool-entry-lock-run');
    ensureDir(runDir);
    const profileDir = join(baseDir, 'ui-restore-profiles');
    ensureDir(profileDir);
    writeJsonFile(join(profileDir, 'locked.json'), {
      id: 'locked',
      label: '锁定阈值档案',
      devices: [{ id: 'desktop', width: 200, height: 120, dpr: 1 }],
      thresholds: { score: 0.9, maxRounds: 3 },
    });
    const designPath = writePng(join(runDir, 'design.png'), makeDemoPng());
    const shotPath = writePng(join(runDir, 'shot.png'), makeDemoPng({ color: [220, 38, 38, 255] }));

    const diffCalls = [];
    const fakeDiff = (designBuffer, shotBuffer, options) => {
      diffCalls.push({ ...options });
      return {
        score: 0.85,
        diffRatio: 0.15,
        regions: [],
        diffPng: pngBytes(designPath),
        sideBySidePng: pngBytes(designPath),
        canvas: { width: 200, height: 120 },
        mismatchPixels: 150,
        totalPixels: 1000,
        sizeMismatch: {
          design: { width: 200, height: 120 },
          shot: { width: 200, height: 120 },
          rescaled: { width: 200, height: 120 },
          offset: { x: 0, y: 0 },
          aspectDelta: 0,
          mismatch: false,
        },
        scale: 1,
        threshold: options.threshold,
        tolerance: options.tolerance,
        pass: 0.15 <= options.threshold,
      };
    };
    const definitions = new Map();
    module.apply({ tools: { register: (definition) => definitions.set(definition.name, definition) } }, {}, { diffImages: fakeDiff });
    const exec = { agent: { id: 'sess-lock', session: { header: { cwd: baseDir } } } };

    const output = await definitions.get('ui_diff').execute({
      design: designPath,
      shot: shotPath,
      profile: 'locked',
      run: runDir,
      threshold: 0.5,
      tolerance: 99,
    }, exec);
    assertEqual(diffCalls.length, 1, '应调用一次 diff');
    assertClose(diffCalls[0].threshold, 0.1, 1e-9, 'diff 应收到档案阈值 1-0.9');
    assertEqual(diffCalls[0].tolerance, 24, 'diff 应收到插件配置容差 24');
    assertClose(output.threshold, 0.1, 1e-9, '输出 threshold 应为生效值');
    assertEqual(output.tolerance, 24, '输出 tolerance 应为生效值');
    assertEqual(output.pass, false, 'pass 仍按档案阈值判定（0.15 > 0.1）');
    assert(output.warnings.some((warning) => warning.includes('threshold=0.5')), '应告警 threshold 覆盖被忽略');
    assert(output.warnings.some((warning) => warning.includes('tolerance=99')), '应告警 tolerance 覆盖被忽略');

    const diffJson = JSON.parse(readFileSync(join(runDir, 'diff.json'), 'utf8'));
    assertClose(diffJson.threshold, 0.1, 1e-9, 'diff.json threshold 应为生效值');
    assertEqual(diffJson.thresholds.declared.threshold, 0.5, 'diff.json 应记录 declared threshold');
    assertEqual(diffJson.thresholds.declared.tolerance, 99, 'diff.json 应记录 declared tolerance');
    assertClose(diffJson.thresholds.effective.threshold, 0.1, 1e-9, 'diff.json 应记录 effective threshold');
    assertEqual(diffJson.thresholds.effective.tolerance, 24, 'diff.json 应记录 effective tolerance');
    assertClose(diffJson.thresholds.score, 0.9, 1e-9, 'diff.json 应记录档案合格线');
    const meta = readMeta(runDir);
    assertEqual(meta.thresholds.declared.threshold, 0.5, 'meta 应记录 declared threshold');
    assertClose(meta.thresholds.effective.threshold, 0.1, 1e-9, 'meta 应记录 effective threshold');

    const reportOutput = await definitions.get('ui_report').execute({ run: runDir, profile: 'locked', threshold: 0.1 }, exec);
    assertEqual(reportOutput.summary.pass, false, 'ui_report 合格线应取档案 0.9，而不是声明的 0.1');
    assert(reportOutput.warnings.some((warning) => warning.includes('threshold=0.1')), 'ui_report 应告警 threshold 覆盖被忽略');
    const metaAfter = readMeta(runDir);
    assertEqual(metaAfter.thresholds.report.declared, 0.1, 'meta 应记录 ui_report declared');
    assertClose(metaAfter.thresholds.report.effective, 0.9, 1e-9, 'meta 应记录 ui_report effective');
    const markdown = readFileSync(join(reportOutput.outDir, 'report.md'), 'utf8');
    assert(markdown.includes('声明阈值（已忽略）'), '报告应显示声明阈值被忽略');
    assert(markdown.includes('10.00%'), '报告应显示声明阈值 10%');
    assert(markdown.includes('阈值来源'), '报告应显示阈值来源');
  });

  await test('工具入口级：证据身份——diff.json/meta.json/报告记录会话、时间与 SHA-256', async () => {
    const module = await getToolEntryHarness();
    const runDir = join(baseDir, 'tool-entry-evidence-run');
    ensureDir(runDir);
    const designPath = writePng(join(runDir, 'design.png'), makeDemoPng());
    const shotPath = writePng(join(runDir, 'shot.png'), makeDemoPng({ color: [12, 34, 56, 255] }));
    const designSha = sha256File(designPath);
    const shotSha = sha256File(shotPath);
    assert(/^[0-9a-f]{64}$/.test(designSha), '设计稿 SHA-256 应为 64 位十六进制');

    const definitions = new Map();
    module.apply({ tools: { register: (definition) => definitions.set(definition.name, definition) } }, {}, {});
    const exec = { agent: { id: 'session-evidence-1', session: { header: { cwd: baseDir } } }, callId: 'call-evidence-1' };
    await definitions.get('ui_diff').execute({ design: designPath, shot: shotPath, run: runDir }, exec);

    const diffJson = JSON.parse(readFileSync(join(runDir, 'diff.json'), 'utf8'));
    assertEqual(diffJson.evidence.session.id, 'session-evidence-1', 'diff.json 应记录会话 id');
    assertEqual(resolve(diffJson.evidence.session.cwd), resolve(baseDir), 'diff.json 应记录会话 cwd');
    assertEqual(diffJson.evidence.call.id, 'call-evidence-1', 'diff.json 应记录调用 id');
    assert(!Number.isNaN(Date.parse(diffJson.evidence.call.startedAt)), 'diff.json 应记录可解析的调用时间');
    assertEqual(diffJson.evidence.inputs.design.sha256, designSha, 'diff.json 应记录设计稿 SHA-256');
    assertEqual(diffJson.evidence.inputs.shot.sha256, shotSha, 'diff.json 应记录截图 SHA-256');
    assertEqual(diffJson.design.sha256, designSha, 'diff.json design.sha256');
    assertEqual(diffJson.shot.sha256, shotSha, 'diff.json shot.sha256');

    const meta = readMeta(runDir);
    assertEqual(meta.evidence.session.id, 'session-evidence-1', 'meta 应记录会话 id');
    assertEqual(meta.evidence.inputs.design.sha256, designSha, 'meta 应记录设计稿 SHA-256');
    assertEqual(meta.evidence.inputs.shot.sha256, shotSha, 'meta 应记录截图 SHA-256');

    const report = await definitions.get('ui_report').execute({ run: runDir }, exec);
    const html = readFileSync(report.htmlPath, 'utf8');
    const markdown = readFileSync(report.markdownPath, 'utf8');
    for (const token of ['会话工作区', 'session-evidence-1', 'call-evidence-1', '工具调用时间', designSha, shotSha]) {
      assert(html.includes(token), `HTML 证据区应包含 ${token}`);
    }
    assert(markdown.includes(designSha) && markdown.includes(shotSha), 'Markdown 应包含两张图 SHA-256');
    assert(markdown.includes('session-evidence-1'), 'Markdown 应包含会话 id');

    // 显式产物路径模式（无 run）也要带上报告侧的会话与哈希证据。
    const explicit = await definitions.get('ui_report').execute({
      design: designPath,
      shot: shotPath,
      out: join(baseDir, 'tool-entry-evidence-explicit'),
    }, exec);
    const explicitHtml = readFileSync(explicit.htmlPath, 'utf8');
    assert(explicitHtml.includes('session-evidence-1'), '显式路径报告的 HTML 应包含会话 id');
    assert(explicitHtml.includes(designSha) && explicitHtml.includes(shotSha), '显式路径报告应包含两张图 SHA-256');
    assert(explicitHtml.includes('工具调用时间'), '显式路径报告应包含工具调用时间');
  });

  // ---- 观测性 / 风格基线 / i18n（t5） --------------------------------------

  await test('i18n：zh/en key 集合一致，meta 有 title/description 且不声明 meta.detail', () => {
    const flattenKeys = (value, prefix = '') => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return [prefix];
      return Object.keys(value).flatMap((key) => flattenKeys(value[key], prefix === '' ? key : `${prefix}.${key}`)).sort();
    };
    const zh = JSON.parse(readFileSync(join(ROOT, 'locale', 'zh.json'), 'utf8'));
    const en = JSON.parse(readFileSync(join(ROOT, 'locale', 'en.json'), 'utf8'));
    const zhKeys = flattenKeys(zh);
    const enKeys = flattenKeys(en);
    assertEqual(JSON.stringify(zhKeys), JSON.stringify(enKeys), 'zh/en locale key 集合应完全一致');
    for (const locale of [zh, en]) {
      assert(typeof locale.meta?.title === 'string' && locale.meta.title !== '', 'meta.title 应非空');
      assert(typeof locale.meta?.description === 'string' && locale.meta.description !== '', 'meta.description 应非空');
      assert(!Object.prototype.hasOwnProperty.call(locale.meta, 'detail'), 'meta.detail 只能是一行特性图，本插件不得声明');
    }
    assert(zh.meta.title !== en.meta.title, 'zh/en meta.title 应各自本地化');
  });

  await test('i18n：英文报告（含证据/耗时/风格/修复）不出现硬编码中文标签', () => {
    const runDir = join(baseDir, 'i18n-en-run');
    ensureDir(runDir);
    const designPath = writePng(join(runDir, 'design.png'), makeDemoPng());
    const shotPath = writePng(join(runDir, 'shot.png'), makeDemoPng({ color: [220, 38, 38, 255] }));
    writePng(join(runDir, 'diff.png'), pngBytes(designPath));
    writePng(join(runDir, 'side-by-side.png'), pngBytes(designPath));
    const at = '2026-11-28T02:00:00.000Z';
    const analysis = {
      width: 96,
      height: 64,
      background: { color: '#ffffff', ratio: 0.9 },
      palette: [{ color: '#ffffff', ratio: 0.9 }],
      contentPalette: [{ color: '#2563eb', ratio: 0.1 }],
      colorCount: 2,
      meanLuma: 0.8,
      meanSat: 0.2,
      flatRatio: 0.9,
      edgeDensity: 0.05,
      fillRatio: 0.1,
      bbox: { x: 0, y: 0, width: 96, height: 64, ratio: 0.1 },
    };
    writeJsonFile(join(runDir, 'diff.json'), {
      tool: 'dsh-ui-restore',
      version: '0.5.0',
      generatedAt: at,
      score: 0.92,
      diffRatio: 0.08,
      regions: [{ index: 1, x: 4, y: 4, width: 20, height: 10, pixels: 200, ratio: 0.03, severity: 'high' }],
      sizeMismatch: {
        design: { width: 96, height: 64 },
        shot: { width: 96, height: 64 },
        rescaled: { width: 96, height: 64 },
        offset: { x: 0, y: 0 },
        aspectDelta: 0,
        mismatch: false,
      },
      scale: 1,
      threshold: 0.1,
      tolerance: 24,
      thresholds: {
        score: 0.9,
        diffRatio: 0.1,
        declared: { threshold: null, tolerance: null },
        effective: { score: 0.9, threshold: 0.1, tolerance: 24 },
        source: { score: 'profile:demo.thresholds.score', threshold: 'profile:demo.thresholds.score', tolerance: 'config.tolerance' },
        warnings: [],
      },
      style: {
        score: 0.97,
        deltas: { paletteDistance: 0.02, luma: 0.01, sat: 0.01, edgeDensity: 0.1, fillRatio: 0.02 },
        notes: ['palette matches the reference'],
        reference: analysis,
        output: analysis,
      },
      styleBaseline: { path: join(runDir, 'style-baseline.png'), sha256: 'c'.repeat(64), used: true },
      pass: true,
      evidence: {
        session: { cwd: baseDir, id: 'sess-en' },
        call: { id: 'call-en', startedAt: at, finishedAt: at },
        tool: { name: 'ui-restore', version: '0.5.0' },
        inputs: { design: { path: designPath, sha256: 'a'.repeat(64) }, shot: { path: shotPath, sha256: 'b'.repeat(64) } },
      },
      timings: { capture: { ms: 12.5, at }, diff: { ms: 34.5, at } },
      warnings: [],
    });
    writeJsonFile(join(runDir, 'probe.json'), {
      tool: 'dsh-ui-restore',
      version: '0.5.0',
      generatedAt: at,
      mode: 'audit',
      url: 'file:///demo/index.html',
      viewport: { width: 96, height: 64, dpr: 1 },
      summary: { total: 2, high: 1, medium: 1, low: 0 },
      issues: [
        { kind: 'overflow', severity: 'high', selector: 'html', detail: 'horizontal overflow: 320 > 300' },
        { kind: 'alt', severity: 'medium', selector: 'img', detail: 'image misses alt text' },
      ],
      audit: {
        elementsScanned: 20,
        truncated: false,
        palette: [{ value: 'rgb(15, 23, 42)', count: 2 }],
        fontSizes: [{ value: '16px', count: 1 }],
        spacing: [{ value: '8px', count: 1 }],
        imagesWithoutAlt: 1,
        focusRisks: 0,
        emptyStates: 0,
        hardcodedColors: 0,
        overflow: 1,
        horizontalScroll: true,
      },
      timings: { probe: { ms: 8, at } },
    });
    const profile = {
      id: 'demo',
      label: 'Demo',
      designSource: { kind: 'image' },
      device: { id: 'desktop', width: 96, height: 64, dpr: 1 },
      thresholds: { score: 0.9, maxRounds: 3 },
      knownIssues: [],
      notes: 'notes',
    };
    mergeMeta(runDir, {
      mode: 'design',
      url: 'file:///demo/index.html',
      viewport: { width: 96, height: 64, dpr: 1 },
      profile,
      evidence: JSON.parse(readFileSync(join(runDir, 'diff.json'), 'utf8')).evidence,
      timings: { capture: { ms: 12.5, at }, diff: { ms: 34.5, at }, probe: { ms: 8, at } },
    });
    const report = buildReport({ run: runDir, cwd: baseDir, profile, locale: 'en' });
    const html = readFileSync(report.htmlPath, 'utf8');
    const markdown = readFileSync(report.markdownPath, 'utf8');
    const cjk = /[\u4e00-\u9fff]/;
    assert(!cjk.test(html), `英文报告 HTML 不应含硬编码中文标签；首个：${html.match(cjk)?.[0] ?? ''}`);
    assert(!cjk.test(markdown), `英文报告 Markdown 不应含硬编码中文标签；首个：${markdown.match(cjk)?.[0] ?? ''}`);
    for (const token of ['Run info', 'Capture', 'Pixel diff', 'Style probe', 'Report', 'Session cwd', 'Style baseline']) {
      assert(html.includes(token), `英文报告应包含本地化标签 ${token}`);
    }
    assert(html.includes('Declared threshold') === false, '未声明阈值时不应出现声明阈值行');

    // 第二份：契约模式 + 调用方声明 threshold，覆盖 spec 标签、阈值弃用提示与 selector miss。
    writeJsonFile(join(runDir, 'probe.json'), {
      tool: 'dsh-ui-restore',
      version: '0.5.0',
      generatedAt: at,
      mode: 'spec',
      url: 'file:///demo/index.html',
      viewport: { width: 96, height: 64, dpr: 1 },
      spec: { name: 'Demo spec', path: 'ui-spec.json', elements: 1 },
      summary: { total: 1, passed: 0, failed: 1, high: 1, medium: 0, low: 0, selectorMisses: 1 },
      checks: [{
        selector: '.button',
        label: 'Primary',
        property: 'backgroundColor',
        expected: '#2563eb',
        actual: '#ff0000',
        delta: 1,
        deltaText: 'channel delta 1',
        severity: 'high',
        pass: false,
      }],
      selectorMisses: [{ selector: '.missing', label: 'missing', invalid: true }],
    });
    const specReport = buildReport({ run: runDir, cwd: baseDir, profile, locale: 'en', threshold: 0.1 });
    const specHtml = readFileSync(specReport.htmlPath, 'utf8');
    const specMarkdown = readFileSync(specReport.markdownPath, 'utf8');
    assert(!cjk.test(specHtml), `英文契约报告 HTML 不应含硬编码中文标签；首个：${specHtml.match(cjk)?.[0] ?? ''}`);
    assert(!cjk.test(specMarkdown), `英文契约报告 Markdown 不应含硬编码中文标签；首个：${specMarkdown.match(cjk)?.[0] ?? ''}`);
    assert(specHtml.includes('Spec mode'), '英文契约报告应包含 Spec mode');
    assert(specHtml.includes('Declared threshold'), '英文报告应显示声明阈值被忽略');
    assert(specHtml.includes('Threshold source'), '英文报告应显示阈值来源');
    assert(specHtml.includes('invalid selector syntax'), '英文报告应本地化选择器非法说明');
    assert(specMarkdown.includes('Warnings'), '英文 Markdown 应显示阈值弃用告警');
  });

  await test('工具入口级：capture/diff/probe/report 耗时写入 meta 与报告运行信息', async () => {
    const module = await getToolEntryHarness();
    const runDir = join(baseDir, 'tool-entry-timing-run');
    ensureDir(runDir);
    const shotPath = writePng(join(runDir, 'shot.png'), makeDemoPng());
    const designPath = writePng(join(runDir, 'design.png'), makeDemoPng());
    const fakeCapture = async (options) => ({
      path: options.path,
      width: 96,
      height: 64,
      dpr: 1,
      cssWidth: 96,
      cssHeight: 64,
      fullPage: false,
      selector: '',
      url: 'file:///fake/index.html',
      title: 'fake',
      channel: 'fake-channel',
    });
    const fakeDiff = () => ({
      score: 0.95,
      diffRatio: 0.05,
      regions: [],
      diffPng: pngBytes(designPath),
      sideBySidePng: pngBytes(designPath),
      canvas: { width: 96, height: 64 },
      mismatchPixels: 10,
      totalPixels: 200,
      sizeMismatch: {
        design: { width: 96, height: 64 },
        shot: { width: 96, height: 64 },
        rescaled: { width: 96, height: 64 },
        offset: { x: 0, y: 0 },
        aspectDelta: 0,
        mismatch: false,
      },
      scale: 1,
      threshold: 0.01,
      tolerance: 24,
      pass: true,
    });
    const fakeProbe = async (options) => ({
      mode: 'audit',
      url: options.url,
      title: 'fake',
      viewport: { width: 96, height: 64, dpr: 1 },
      summary: { total: 0, high: 0, medium: 0, low: 0, selectorMisses: 0 },
      issues: [],
      selectorMisses: [],
      audit: {
        elementsScanned: 1,
        truncated: false,
        palette: [],
        fontSizes: [],
        spacing: [],
        imagesWithoutAlt: 0,
        focusRisks: 0,
        emptyStates: 0,
        hardcodedColors: 0,
        overflow: 0,
        horizontalScroll: false,
      },
    });
    const definitions = new Map();
    module.apply(
      { tools: { register: (definition) => definitions.set(definition.name, definition) } },
      { locale: 'en' },
      { capturePage: fakeCapture, diffImages: fakeDiff, runProbe: fakeProbe },
    );
    const exec = { agent: { id: 'sess-timing', session: { header: { cwd: baseDir } } }, callId: 'call-timing' };

    await definitions.get('ui_capture').execute({ url: 'file:///fake/index.html', run: runDir }, exec);
    await definitions.get('ui_diff').execute({ design: designPath, shot: shotPath, run: runDir }, exec);
    await definitions.get('ui_probe').execute({ url: 'file:///fake/index.html', run: runDir }, exec);
    const report = await definitions.get('ui_report').execute({ run: runDir }, exec);

    const meta = readMeta(runDir);
    for (const tool of ['capture', 'diff', 'probe', 'report']) {
      assert(Number.isFinite(meta.timings?.[tool]?.ms), `meta.timings.${tool}.ms 应为数字`);
      assert(meta.timings[tool].ms >= 0, `meta.timings.${tool}.ms 应非负`);
      assert(typeof meta.timings[tool].at === 'string', `meta.timings.${tool}.at 应为时间戳`);
    }
    const markdown = readFileSync(join(report.outDir, 'report.md'), 'utf8');
    const html = readFileSync(report.htmlPath, 'utf8');
    assert(markdown.includes('## Run info'), '报告 Markdown 应有运行信息段');
    assert(html.includes('id="timings"'), '报告 HTML 应有运行信息段');
    for (const token of ['Capture', 'Pixel diff', 'Style probe', 'Report']) {
      assert(markdown.includes(token), `运行信息应包含 ${token}`);
    }
    assert(/\bms\b/.test(markdown), '耗时单位应可读');
  });

  await test('工具入口级：ctx.logger 记录启动/channel/降级，缺失或抛错时静默', async () => {
    const module = await getToolEntryHarness();
    const info = [];
    const warn = [];
    const debug = [];
    const makeCtx = (logger) => ({ tools: { register: () => {} }, ...(logger ? { logger } : {}) });

    module.apply(makeCtx({
      info: (message) => info.push(message),
      warn: (message) => warn.push(message),
      debug: (message) => debug.push(message),
    }), {});
    assert(info.some((message) => message.includes('dsh-ui-restore@')), '启动日志应包含工具版本');
    assert(info.some((message) => message.includes('chromium') && message.includes('chrome') && message.includes('msedge')), '启动日志应包含 channel 顺序');
    assert(warn.some((message) => message.includes('技能降级')), '缺 skills service 时应记录技能降级');
    assert(debug.some((message) => message.includes('降级')), '未配置 executablePath 时应记录浏览器降级策略');

    // 没有 logger：不抛错、不产生输出。
    module.apply(makeCtx(undefined), {});
    // logger 自己抛错：必须静默，不能影响插件挂载。
    module.apply(makeCtx({
      info: () => { throw new Error('logger down'); },
      warn: () => { throw new Error('logger down'); },
      debug: () => { throw new Error('logger down'); },
    }), {});
    assert(true, '无 logger / logger 抛错时 apply 不应失败');
  });

  await test('工具入口级：档案 styleBaseline 在无 design 时只算风格指标，非法路径 warning 并忽略', async () => {
    const module = await getToolEntryHarness();
    const runDir = join(baseDir, 'tool-entry-style-baseline-run');
    ensureDir(runDir);
    const profileDir = join(baseDir, 'ui-restore-profiles');
    ensureDir(profileDir);
    const shotPath = writePng(join(runDir, 'shot.png'), makeDemoPng({ color: [220, 38, 38, 255] }));
    writePng(join(runDir, 'style-baseline.png'), makeDemoPng());
    writeJsonFile(join(profileDir, 'style-baseline.json'), {
      id: 'style-baseline',
      label: 'Style baseline',
      devices: [{ id: 'desktop', width: 96, height: 64, dpr: 1 }],
      thresholds: { score: 0.9, maxRounds: 3 },
      styleBaseline: join('tool-entry-style-baseline-run', 'style-baseline.png'),
    });
    writeJsonFile(join(profileDir, 'style-baseline-invalid.json'), {
      id: 'style-baseline-invalid',
      label: 'Style baseline invalid',
      devices: [{ id: 'desktop', width: 96, height: 64, dpr: 1 }],
      thresholds: { score: 0.9, maxRounds: 3 },
      styleBaseline: 'missing-style-baseline.png',
    });

    const definitions = new Map();
    module.apply({ tools: { register: (definition) => definitions.set(definition.name, definition) } }, {}, {});
    const exec = { agent: { id: 'sess-style-baseline', session: { header: { cwd: baseDir } } } };

    const styleOnly = await definitions.get('ui_diff').execute({
      shot: shotPath,
      profile: 'style-baseline',
      run: runDir,
    }, exec);
    assertEqual(styleOnly.styleOnly, true, '无 design + 有效 styleBaseline 应进入 style-only');
    assert(styleOnly.style?.reference && styleOnly.style?.output, 'style-only 应输出参考与产出风格分析');
    assertEqual(styleOnly.styleBaseline.used, true, 'styleBaseline 应标记 used=true');
    assert(styleOnly.score === undefined, 'style-only 不应产生像素 score');
    assert(styleOnly.pass === undefined, 'style-only 不应产生 pass 判定');
    const styleDiffJson = JSON.parse(readFileSync(join(runDir, 'diff.json'), 'utf8'));
    assertEqual(styleDiffJson.styleOnly, true, 'diff.json 应标记 styleOnly');
    assert(styleDiffJson.styleBaseline?.used === true, 'diff.json 应记录 styleBaseline');
    assert(!Object.prototype.hasOwnProperty.call(styleDiffJson, 'pass'), 'style-only diff.json 不应写 pass');
    const styleMeta = readMeta(runDir);
    assertEqual(styleMeta.styleOnly, true, 'meta 应标记 styleOnly');
    assert(styleMeta.styleBaseline?.path, 'meta 应记录 styleBaseline');
    const report = await definitions.get('ui_report').execute({ run: runDir }, exec);
    const markdown = readFileSync(report.markdownPath, 'utf8');
    assert(markdown.includes('风格基线'), '报告应显示风格基线');
    assert(markdown.includes('风格指标'), '报告应显示风格指标段');
    assert(markdown.includes('运行信息'), '报告应显示运行信息段');

    // 非法 styleBaseline + 有 design：warning 并忽略，正常像素判定。
    const designPath = writePng(join(runDir, 'design.png'), makeDemoPng());
    const invalidWithDesign = await definitions.get('ui_diff').execute({
      design: designPath,
      shot: shotPath,
      profile: 'style-baseline-invalid',
      out: join(runDir, 'invalid-baseline-out'),
    }, exec);
    assert(invalidWithDesign.warnings.some((warning) => warning.includes('styleBaseline')), '非法 styleBaseline 应产生 warning');
    assert(Number.isFinite(invalidWithDesign.score), '有 design 时仍应完成像素判定');

    // 非法 styleBaseline + 无 design：清晰报错，不静默。
    let error;
    try {
      await definitions.get('ui_diff').execute({ shot: shotPath, profile: 'style-baseline-invalid' }, exec);
    } catch (caught) {
      error = caught;
    }
    assert(error && /styleBaseline/.test(String(error.message)), '无 design 且 styleBaseline 非法时应报清晰错误');
  });

  await test('工具入口级：同一 run 里 style=false 与 style-only 复跑会互相清理旧标记', async () => {
    const module = await getToolEntryHarness();
    const profileDir = join(baseDir, 'ui-restore-profiles');
    ensureDir(profileDir);
    const forwardRun = join(baseDir, 'tool-entry-style-only-rerun');
    const reverseRun = join(baseDir, 'tool-entry-style-only-rerun-reverse');
    ensureDir(forwardRun);
    ensureDir(reverseRun);
    const designPath = writePng(join(baseDir, 'style-only-rerun-design.png'), makeDemoPng());
    const shotPath = writePng(join(baseDir, 'style-only-rerun-shot.png'), makeDemoPng({ color: [220, 38, 38, 255] }));
    writePng(join(forwardRun, 'style-baseline.png'), makeDemoPng());
    writeJsonFile(join(profileDir, 'style-only-rerun.json'), {
      id: 'style-only-rerun',
      label: 'Style-only rerun',
      devices: [{ id: 'desktop', width: 96, height: 64, dpr: 1 }],
      thresholds: { score: 0.9, maxRounds: 3 },
      styleBaseline: join('tool-entry-style-only-rerun', 'style-baseline.png'),
    });
    const definitions = new Map();
    module.apply(
      { tools: { register: (definition) => definitions.set(definition.name, definition) } },
      {},
      {},
    );
    const uiDiff = definitions.get('ui_diff');
    const exec = { agent: { session: { header: { cwd: baseDir } } } };

    // A) 先 style=false（有 design），再 style-only（无 design + styleBaseline）：
    //    上一轮 styleSkipped 必须被清掉，否则本轮真实风格证据会被报告误判为「已跳过」。
    const offFirst = await uiDiff.execute({ design: designPath, shot: shotPath, run: forwardRun, style: false }, exec);
    assert(!Object.prototype.hasOwnProperty.call(offFirst, 'style'), '首轮 style=false 返回体不应带 style');
    const offMeta = readMeta(forwardRun);
    assert(!Object.prototype.hasOwnProperty.call(offMeta, 'style'), '首轮 style=false meta 不应带 style');
    assertEqual(offMeta.styleSkipped, true, '首轮 style=false meta 应标 styleSkipped');

    const styleOnly = await uiDiff.execute({ shot: shotPath, profile: 'style-only-rerun', run: forwardRun }, exec);
    assertEqual(styleOnly.styleOnly, true, '无 design + styleBaseline 应进入 style-only');
    assert(styleOnly.style, 'style-only 应计算 style');
    const forwardMeta = readMeta(forwardRun);
    assert(!Object.prototype.hasOwnProperty.call(forwardMeta, 'styleSkipped'), 'style-only 复跑应清除上一轮 styleSkipped');
    assert(forwardMeta.style, 'style-only 复跑后 meta 应带 style');
    assertEqual(forwardMeta.styleOnly, true, 'style-only 复跑后 meta 应标 styleOnly');
    const forwardJson = JSON.parse(readFileSync(join(forwardRun, 'diff.json'), 'utf8'));
    assert(forwardJson.style, 'style-only diff.json 应带 style');
    assert(!Object.prototype.hasOwnProperty.call(forwardJson, 'styleSkipped'), 'style-only diff.json 不应带旧 styleSkipped');
    const forwardReport = await definitions.get('ui_report').execute({ run: forwardRun }, exec);
    const forwardMarkdown = readFileSync(forwardReport.markdownPath, 'utf8');
    assert(forwardMarkdown.includes('风格指标'), 'style-only 复跑后报告应出现风格指标段');

    // B) 反之：先 style-only，再 style=false（有 design）：本轮 style 必须被清掉并标 styleSkipped。
    const styleOnlyFirst = await uiDiff.execute({ shot: shotPath, profile: 'style-only-rerun', run: reverseRun }, exec);
    assert(styleOnlyFirst.style, '首轮 style-only 应带 style');
    const reverseFirstMeta = readMeta(reverseRun);
    assert(reverseFirstMeta.style, '首轮 style-only meta 应带 style');
    assert(!Object.prototype.hasOwnProperty.call(reverseFirstMeta, 'styleSkipped'), '首轮 style-only meta 不应带 styleSkipped');

    const offAfter = await uiDiff.execute({ design: designPath, shot: shotPath, run: reverseRun, style: false }, exec);
    assert(!Object.prototype.hasOwnProperty.call(offAfter, 'style'), '复跑 style=false 返回体不应带 style');
    const reverseMeta = readMeta(reverseRun);
    assert(!Object.prototype.hasOwnProperty.call(reverseMeta, 'style'), 'style=false 复跑应清除上一轮 style');
    assertEqual(reverseMeta.styleSkipped, true, 'style=false 复跑后 meta 应标 styleSkipped');
    assertEqual(reverseMeta.styleOnly, false, 'style=false 复跑后 meta 应标 styleOnly=false');
    const reverseJson = JSON.parse(readFileSync(join(reverseRun, 'diff.json'), 'utf8'));
    assert(!Object.prototype.hasOwnProperty.call(reverseJson, 'style'), 'style=false 复跑后 diff.json 不应带旧 style');
    assertEqual(reverseJson.styleSkipped, true, 'style=false 复跑后 diff.json 应标 styleSkipped');
    const reverseReport = await definitions.get('ui_report').execute({ run: reverseRun }, exec);
    const reverseMarkdown = readFileSync(reverseReport.markdownPath, 'utf8');
    assert(!reverseMarkdown.includes('风格指标'), 'style=false 复跑后报告不应出现风格指标段');
  });

  // ---- 假浏览器：浏览器层核心逻辑（B1/B2 回归，不需要 --browser） ----------

  await test('浏览器层注入：capturePage 返回 path/width/height/dpr/channel/cssWidth/cssHeight', async () => {
    const fake = createFakeBrowser({ channel: 'fake-msedge', shotSize: { width: 1440, height: 900 } });
    const target = join(baseDir, 'fake-capture', 'shot.png');
    const capture = await capturePage({
      config: {},
      cwd: baseDir,
      url: 'file:///fake/index.html',
      width: 1440,
      height: 900,
      dpr: 1,
      path: target,
      launcher: fake.launcher,
    });
    assertEqual(capture.channel, 'fake-msedge', 'channel 应来自 launcher（B1 回归：不能再 ReferenceError）');
    assertEqual(capture.width, 1440, '截图像素宽');
    assertEqual(capture.height, 900, '截图像素高');
    assertEqual(capture.dpr, 1, 'DPR');
    assertEqual(capture.cssWidth, 1440, 'CSS 宽度');
    assertEqual(capture.cssHeight, 900, 'CSS 高度');
    assertEqual(capture.fullPage, false, 'fullPage 默认 false');
    assertEqual(capture.selector, '', 'selector 默认空');
    assertEqual(capture.path, resolve(target), '返回绝对路径');
    assert(existsSync(capture.path), '截图文件应真实落盘');
    assertEqual(fake.state.launchCalls, 1, '应只启动一次');
    assertEqual(fake.state.closed, 1, '拿完结果应关闭浏览器');
    assertEqual(fake.state.contexts[0].viewport.width, 1440, 'context 视口宽度');
    assertEqual(fake.state.contexts[0].deviceScaleFactor, 1, 'context DPR');
    assertEqual(fake.state.screenshotCalls[0].fullPage, false, '页面截图的 fullPage');

    // DPR 2：PNG 像素翻倍，CSS 尺寸保持
    const fake2 = createFakeBrowser({ channel: 'fake-2x', shotSize: { width: 2880, height: 1800 } });
    const capture2 = await capturePage({
      config: {},
      cwd: baseDir,
      url: 'file:///fake/index.html',
      width: 1440,
      height: 900,
      dpr: 2,
      fullPage: true,
      path: join(baseDir, 'fake-capture', 'shot-2x.png'),
      launcher: fake2.launcher,
    });
    assertEqual(capture2.width, 2880, '2x 截图像素宽');
    assertEqual(capture2.height, 1800, '2x 截图像素高');
    assertEqual(capture2.dpr, 2, '2x DPR');
    assertEqual(capture2.cssWidth, 1440, '2x CSS 宽度');
    assertEqual(fake2.state.screenshotCalls[0].fullPage, true, 'fullPage 应透传');
    assertEqual(fake2.state.contexts[0].deviceScaleFactor, 2, '2x context DPR');

    // 元素截图分支
    const fake3 = createFakeBrowser({ channel: 'fake-element', elementSize: { width: 120, height: 40 } });
    const capture3 = await capturePage({
      config: {},
      cwd: baseDir,
      url: 'file:///fake/index.html',
      width: 1440,
      height: 900,
      selector: '.btn',
      path: join(baseDir, 'fake-capture', 'element.png'),
      launcher: fake3.launcher,
    });
    assertEqual(capture3.width, 120, '元素截图像素宽');
    assertEqual(capture3.height, 40, '元素截图像素高');
    assertEqual(fake3.state.screenshotCalls[0].mode, 'element', '应走元素截图分支');
    assertEqual(fake3.state.screenshotCalls[0].selector, '.btn', 'selector 应透传');
  });

  await test('浏览器层注入：withPage callback 能拿到 channel 与 context，异常也会关闭浏览器', async () => {
    const fake = createFakeBrowser({ channel: 'fake-chrome' });
    const seen = {};
    await withPage({}, { width: 800, height: 600, dpr: 1 }, async (page, info) => {
      seen.hasPage = Boolean(page);
      seen.channel = info.channel;
      seen.hasContext = Boolean(info.context);
    }, { launcher: fake.launcher });
    assert(seen.hasPage, 'callback 应收到 page');
    assertEqual(seen.channel, 'fake-chrome', 'callback 第二参数应含 channel');
    assert(seen.hasContext, 'callback 第二参数应含 context');
    assertEqual(fake.state.closed, 1, '正常结束应关闭浏览器');

    const failing = createFakeBrowser({ channel: 'fake-fail' });
    let error;
    try {
      await withPage({}, { width: 100, height: 100 }, async () => {
        throw new Error('boom');
      }, { launcher: failing.launcher });
    } catch (caught) {
      error = caught;
    }
    assertEqual(error?.message, 'boom', 'callback 异常应透传');
    assertEqual(failing.state.closed, 1, 'callback 异常也必须关闭浏览器');
  });

  await test('浏览器层注入：runProbe 审计模式在假 page 下返回结构正确', async () => {
    const rawAudit = {
      title: 'audit',
      url: 'file:///fake/audit.html',
      viewport: { innerWidth: 1440, innerHeight: 900, scrollWidth: 1600, scrollHeight: 900, horizontalScroll: true },
      elementsScanned: 12,
      truncated: false,
      overflow: [],
      outsideViewport: [],
      palette: [{ value: 'rgb(15, 23, 42)', count: 3 }],
      fontSizes: [{ value: '9px', count: 2 }],
      spacing: [],
      hardcodedColors: [{ selector: '.x', inline: 'color:#ff0000' }],
      imagesWithoutAlt: [{ selector: 'img', src: 'asset.svg' }],
      focusRisks: [],
      emptyStates: [],
    };
    const fake = createFakeBrowser({ channel: 'fake-audit', evaluate: () => rawAudit });
    const result = await runProbe({
      config: {},
      cwd: baseDir,
      url: 'file:///fake/audit.html',
      width: 1440,
      height: 900,
      dpr: 2,
      launcher: fake.launcher,
    });
    assertEqual(result.mode, 'audit', '审计模式');
    assertEqual(result.viewport.width, 1440, '视口宽');
    assertEqual(result.viewport.height, 900, '视口高');
    assertEqual(result.viewport.dpr, 2, '视口 DPR');
    const kinds = new Set(result.issues.map((issue) => issue.kind));
    assert(kinds.has('overflow'), '应报横向溢出');
    assert(kinds.has('alt'), '应报缺 alt');
    assert(kinds.has('hardcoded'), '应报硬编码颜色');
    assertEqual(result.audit.fontSizes[0].value, '9px', '字号分布应保留');
    assertEqual(fake.state.evaluateCalls[0].fnName, 'pageAudit', '应调用页面内 pageAudit');
    assertEqual(fake.state.evaluateCalls[0].arg.scope, '', '默认整页采集');
    assertEqual(fake.state.closed, 1, '探针结束应关闭浏览器');
  });

  await test('浏览器层注入：runProbe 契约模式在假 page 下返回 checks 与来源路径', async () => {
    const spec = readSpecSource({
      elements: [{ selector: '.a', label: 'A', properties: { fontSize: '14px' } }],
    }).spec;
    const rawStyles = {
      url: 'file:///fake/spec.html',
      title: 'spec',
      entries: [{ selector: '.a', found: true, styles: { fontSize: '14px' }, rect: { x: 0, y: 0, width: 10, height: 10 } }],
    };
    const fake = createFakeBrowser({ channel: 'fake-spec', evaluate: () => rawStyles });
    const result = await runProbe({
      config: {},
      cwd: baseDir,
      url: 'file:///fake/spec.html',
      spec,
      specPath: 'specs/a.ui.json',
      width: 1440,
      height: 900,
      dpr: 1,
      launcher: fake.launcher,
    });
    assertEqual(result.mode, 'spec', '契约模式');
    assertEqual(result.checks.length, 1, '一条属性检查');
    assertEqual(result.checks[0].pass, true, '相同计算样式应通过');
    assertEqual(result.summary.passed, 1, 'summary passed');
    assertEqual(result.spec.path, 'specs/a.ui.json', '来源路径应写入报告元数据');
    assertEqual(fake.state.evaluateCalls[0].fnName, 'pageReadStyles', '应调用页面内 pageReadStyles');
    assertEqual(fake.state.evaluateCalls[0].arg[0].selector, '.a', '选择器应透传');
    assertEqual(fake.state.closed, 1, '探针结束应关闭浏览器');
  });

  await test('浏览器层注入：假 capture → diff → report 全链路无 undefined path（B2 回归）', async () => {
    const runDir = join(baseDir, 'fake-browser-run');
    ensureDir(runDir);
    const designFake = createFakeBrowser({ channel: 'fake-design', shotSize: { width: 200, height: 120 }, fill: [240, 240, 240, 255] });
    const shotFake = createFakeBrowser({ channel: 'fake-shot', shotSize: { width: 200, height: 120 }, fill: [220, 38, 38, 255] });
    const design = await capturePage({
      config: {}, cwd: baseDir, url: 'file:///fake/design.html', width: 200, height: 120, dpr: 1,
      path: join(runDir, 'design.png'), launcher: designFake.launcher,
    });
    const shot = await capturePage({
      config: {}, cwd: baseDir, url: 'file:///fake/shot.html', width: 200, height: 120, dpr: 1,
      path: join(runDir, 'shot.png'), launcher: shotFake.launcher,
    });
    assert(design && shot, 'capturePage 必须返回对象（B2：此前 undefined 会炸在 .path）');
    assertEqual(typeof design.path, 'string', 'design.path 应为字符串');
    assertEqual(typeof shot.path, 'string', 'shot.path 应为字符串');

    const diff = diffImages(readFileSync(design.path), readFileSync(shot.path), { tolerance: 24, threshold: 0.01 });
    writeFileSync(join(runDir, 'diff.png'), diff.diffPng);
    writeFileSync(join(runDir, 'side-by-side.png'), diff.sideBySidePng);
    writeJsonFile(join(runDir, 'diff.json'), {
      tool: 'dsh-ui-restore',
      version: '0.1.0',
      generatedAt: new Date().toISOString(),
      canvas: diff.canvas,
      score: diff.score,
      diffRatio: diff.diffRatio,
      mismatchPixels: diff.mismatchPixels,
      totalPixels: diff.totalPixels,
      regions: diff.regions,
      scale: diff.scale,
      sizeMismatch: diff.sizeMismatch,
      threshold: diff.threshold,
      tolerance: diff.tolerance,
      pass: diff.pass,
    });
    mergeMeta(runDir, {
      mode: 'design',
      url: 'file:///fake/design.html',
      viewport: { width: 200, height: 120, dpr: 1 },
      history: [{ round: 1, score: diff.score }],
    });
    const report = buildReport({ run: runDir, cwd: baseDir, locale: 'zh' });
    assert(existsSync(report.htmlPath), '报告 HTML 应生成');
    const html = readFileSync(report.htmlPath, 'utf8');
    assertEqual((html.match(/<img /g) ?? []).length, 3, '报告应含三张图');
    // B3 回归：HTML 里的 <img src> 必须是同目录相对路径，且文件真实存在于报告目录。
    const imgSources = [...html.matchAll(/<img [^>]*src="([^"]+)"/g)].map((match) => match[1]);
    assertEqual(imgSources.length, 3, 'HTML 应引用三张图');
    for (const source of imgSources) {
      assert(!source.includes('/') && !source.includes('\\'), `报告图片应使用同目录相对路径：${source}`);
      assert(existsSync(join(report.outDir, source)), `报告图片应实际存在于报告目录：${source}`);
    }
    assertEqual(report.summary.regions, diff.regions.length, '区域数应与 diff 一致');
    assertEqual(report.summary.mode, 'design', '模式');
  });

  // ---- 技能自动注册（装上即可被 catalog 发现） -----------------------------

  await test('技能自动注册：包内 SKILL.md 可读、frontmatter 已剥离、无本机绝对路径', () => {
    const skill = readBundledSkill();
    assert(skill, '应读取到 skills/ui-restore/SKILL.md');
    assertEqual(skill.name, 'ui-restore', '技能名');
    assert(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name), '技能名应为 kebab-case');
    assert(skill.description.length > 10, 'description 应非空');
    assert(skill.whenToUse.length > 10, 'whenToUse 应非空');
    assert(skill.content.length > 5000, `SKILL 正文应完整，实际 ${skill.content.length} 字节`);
    assert(skill.content.startsWith('# SKILL'), 'frontmatter 应被剥离，正文以标题开头');
    assertEqual(skill.resourceBase.kind, 'directory', 'resourceBase 类型');
    assertEqual(skill.source, 'runtime', 'source 应为 runtime（registry 必填）');
    assertEqual(resolve(skill.path), resolve(SKILL_FILE), 'path 应指向包内 SKILL.md');
    assert(existsSync(join(skill.resourceBase.path, 'SKILL.md')), 'resourceBase 应指向包内技能目录');
    assertEqual(resolve(skill.resourceBase.path), resolve(SKILL_FILE, '..'), '技能目录应与包内路径一致');

    // 实现不得硬编码本机绝对路径（运行时路径由 import.meta.url 推导即可）。
    const source = readFileSync(new URL('../lib/skill.js', import.meta.url), 'utf8');
    assert(!/['"`][A-Za-z]:[\\/]/.test(source), 'lib/skill.js 不应出现盘符绝对路径字面量');
  });

  await test('技能自动注册：ctx.inject(["skills"]) 注册载荷与 SKILL 一致', () => {
    const skill = readBundledSkill();
    const captured = {};
    const fakeSkillCtx = {
      skills: {
        register: (payload) => {
          captured.registered = payload;
          return () => {};
        },
      },
      effect: (factory) => {
        captured.effectDisposer = typeof factory();
        return () => {};
      },
    };
    const fakeCtx = {
      inject: (deps, callback) => {
        captured.deps = deps;
        callback(fakeSkillCtx);
      },
    };
    assertEqual(registerBundledSkill(fakeCtx), true, '应发起注册');
    assertEqual(JSON.stringify(captured.deps), JSON.stringify(['skills']), '应注入 skills service');
    assert(captured.registered, '应调用 skills.register');
    assertEqual(captured.registered.name, skill.name, '注册名');
    assertEqual(captured.registered.content, skill.content, '注册正文与 SKILL.md 一致');
    assertEqual(captured.registered.resourceBase.path, skill.resourceBase.path, 'resourceBase 一致');
    assertEqual(captured.effectDisposer, 'function', '注册 disposer 应交给 ctx.effect 持有');
    assertEqual(registerBundledSkill({}), false, '没有 inject 的上下文应静默跳过');
  });

  await test('工具入口级：apply() 会注册内置 skill（假 ctx 验证接线）', async () => {
    const module = await getToolEntryHarness();
    const captured = {};
    const fakeCtx = {
      tools: { register: () => () => {} },
      inject: (deps, callback) => {
        captured.deps = deps;
        callback({
          skills: {
            register: (payload) => {
              captured.skill = payload;
              return () => {};
            },
          },
          effect: (factory) => factory(),
        });
      },
    };
    module.apply(fakeCtx, {});
    assertEqual(JSON.stringify(captured.deps), JSON.stringify(['skills']), 'apply 应注入 skills');
    assertEqual(captured.skill?.name, 'ui-restore', 'apply 应注册 ui-restore 技能');
    assert(captured.skill?.content.includes('# SKILL'), '注册正文应来自包内 SKILL.md');
  });

  await test('设计评审门：SKILL / 三个预设 persona / 文档一致声明评审阶段', () => {
    const skill = readBundledSkill();
    for (const marker of ['设计评审', '设计评审层', 'review/design-review.json', 'needs_revision']) {
      assert(skill.content.includes(marker), `SKILL 应包含「${marker}」`);
    }
    const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8');
    for (const marker of ['design-review.json', '设计评审', 'needs_revision']) {
      assert(patch.includes(marker), `cordis.patch.yml 应包含「${marker}」`);
    }
    const reviewMentions = (patch.match(/设计评审/g) ?? []).length;
    assert(reviewMentions >= 3, `队长/设计/验收三个 persona 都应声明设计评审，实际 ${reviewMentions} 处`);
    const usage = readFileSync(join(ROOT, 'docs/USAGE.md'), 'utf8');
    assert(usage.includes('design-review.json'), 'USAGE 应说明设计评审产物');
    assert(skill.content.includes('pass') && skill.content.includes('评审不通过不得派画师'), 'SKILL 应写明评审不通过不得派画师');
  });

  await test('知识库接线：SKILL 与五个预设均声明按案例工作', () => {
    const skill = readBundledSkill();
    for (const marker of ['2B. 项目知识库', '项目知识库', '失败案例', '参考案例']) {
      assert(skill.content.includes(marker), `SKILL 应包含「${marker}」`);
    }
    for (const role of ['队长', '设计师', '画师', '验收者', '接线者']) {
      assert(new RegExp(`### ${role}`).test(skill.content), `SKILL 第 7 节应有「${role}」角色说明`);
    }

    const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8');
    assert(patch.includes('docs/knowledge'), 'cordis.patch.yml 应引用 docs/knowledge');

    // 逐预设切片断言（不看全文计数）：顶层条目以 4 空格缩进开头，
    // 预设内嵌套的插件条目缩进更深，不会被当成片段边界。
    const patchLines = patch.split(/\r?\n/);
    const topLevelIdLine = /^ {4}- id: /;
    const presetBlock = (presetId) => {
      const marker = `- id: preset-${presetId}`;
      const start = patchLines.findIndex((line) => line.trim() === marker);
      assert(start >= 0, `cordis.patch.yml 应声明预设 ${presetId}`);
      let end = patchLines.length;
      for (let cursor = start + 1; cursor < patchLines.length; cursor += 1) {
        if (topLevelIdLine.test(patchLines[cursor])) {
          end = cursor;
          break;
        }
      }
      return {
        text: patchLines.slice(start, end).join('\n'),
        start: start + 1,
        end: end + 1,
      };
    };
    const presetRules = {
      'ui-restore': ['知识库', '参考案例'],
      'ui-restore-painter': ['知识库', '图块/风格模板'],
      'ui-restore-verifier': ['知识库', '结构层', '风格层', '可辨识'],
      'ui-restore-integrator': ['知识库', 'api 段'],
      'ui-restore-designer': ['知识库', '失败案例', '风格自检', '推导'],
    };
    for (const [presetId, markers] of Object.entries(presetRules)) {
      const block = presetBlock(presetId);
      for (const marker of markers) {
        assert(block.text.includes(marker), `预设 ${presetId}（第 ${block.start}~${block.end} 行）的 persona 应包含「${marker}」`);
      }
    }

    const teams = readFileSync(join(ROOT, 'docs', 'teams-integration.md'), 'utf8');
    assert(teams.includes('参考案例'), 'teams-integration 任务模板应含「参考案例」');

    const knowledge = readFileSync(join(ROOT, 'docs', 'knowledge', 'README.md'), 'utf8');
    assert(knowledge.includes('Agent 接线'), 'knowledge README 应含「Agent 接线」说明');
  });

  // ---- Paper 直读（离线夹具，不依赖网络） --------------------------------

  // 真实 Paper 的 tools/call 返回两段 text block：block0 是上下文头，block1 才是业务载荷。
  const PAPER_CONTEXT_HEADER = {
    file: { id: 'file_sample', name: 'Marketing Home' },
    contentHash: { tokens: 'sha256:paper-context' },
  };
  const paperToolResult = (payloads) => ({
    content: [
      { type: 'text', text: JSON.stringify(PAPER_CONTEXT_HEADER) },
      ...(Array.isArray(payloads) ? payloads : [payloads]).map((payload) => ({ type: 'text', text: JSON.stringify(payload) })),
    ],
  });

  // 真实 Paper 形状：get_tree_summary 只有字符串 summary；层级靠 get_children 逐层取。
  const PAPER_CHILDREN = {
    artboard_home: [
      { id: 'n-hero', name: 'Hero', component: 'frame' },
      { id: 'n-cta', name: 'Primary CTA', component: 'button' },
      { id: 'n-card', name: 'Feature card', component: 'frame' },
    ],
    'n-hero': [
      { id: 'n-hero-title', name: 'Hero title', component: 'text' },
      { id: 'n-hero-sub', name: 'Hero subtitle', component: 'text' },
    ],
    'n-cta': [],
    'n-card': [],
  };
  const makePaperClient = (fixture) => {
    const calls = [];
    const styleBatches = [];
    return {
      calls,
      styleBatches,
      async callTool(name, args = {}) {
        calls.push({ name, args });
        if (name === 'get_basic_info') return extractToolPayload(paperToolResult({ fileName: fixture.file.name, artboards: fixture.artboards }), name);
        if (name === 'get_tokens') return extractToolPayload(paperToolResult({ tokens: fixture.tokens }), name);
        if (name === 'get_tree_summary') {
          return extractToolPayload(paperToolResult({ summary: `Frame "${fixture.artboards[0].name}" (${fixture.artboards[0].id}) ${fixture.artboards[0].width}×${fixture.artboards[0].height}\n  Frame Hero ...` }), name);
        }
        if (name === 'get_children') return extractToolPayload(paperToolResult({ children: PAPER_CHILDREN[args.nodeId] ?? [] }), name);
        if (name === 'get_computed_styles') {
          styleBatches.push([...args.nodeIds]);
          const styles = {};
          for (const nodeId of args.nodeIds) {
            const entry = fixture.computedStyles.find((item) => item.nodeId === nodeId);
            if (entry) styles[nodeId] = entry.styles;
          }
          return extractToolPayload(paperToolResult({ styles }), name);
        }
        throw new Error(`unexpected tool ${name}`);
      },
    };
  };

  await test('Paper 多 content block：按业务键选载荷（上下文头 + 业务块）', () => {
    const basic = extractToolPayload(paperToolResult({ fileName: 'Marketing Home', artboards: [{ id: 'a1', name: 'Artboard', width: 100, height: 50 }] }), 'get_basic_info');
    assertEqual(basic.artboards[0].id, 'a1', 'get_basic_info 应选含 artboards 的块');
    const tokens = extractToolPayload(paperToolResult({ tokens: [{ name: 'brand' }] }), 'get_tokens');
    assertEqual(tokens.tokens[0].name, 'brand', 'get_tokens 应选 tokens 块');
    const summary = extractToolPayload(paperToolResult({ summary: { nodes: [{ id: 'n1' }] } }), 'get_tree_summary');
    assertEqual(summary.summary.nodes[0].id, 'n1', 'get_tree_summary 应选 summary 块');
    const children = extractToolPayload(paperToolResult({ children: [{ id: 'c1' }] }), 'get_children');
    assertEqual(children.children[0].id, 'c1', 'get_children 应选 children 块');
    const styles = extractToolPayload(paperToolResult({ styles: { n1: { 'font-size': '12px' } } }), 'get_computed_styles');
    assertEqual(styles.styles.n1['font-size'], '12px', 'get_computed_styles 应选 styles 块');

    let headerOnly;
    try {
      extractToolPayload(paperToolResult([]), 'get_basic_info');
    } catch (error) {
      headerOnly = error;
    }
    assert(headerOnly && headerOnly.message.includes('返回里没有 artboards'), '只有上下文头时应报「返回里没有 artboards」');

    const warnings = [];
    const merged = extractToolPayload(paperToolResult([{ artboards: [{ id: 'a1' }] }, { fileName: 'Marketing Home' }]), 'get_basic_info', warnings);
    assertEqual(merged.artboards[0].id, 'a1', '多业务块应浅合并保留 artboards');
    assertEqual(merged.fileName, 'Marketing Home', '多业务块应浅合并保留 fileName');
    assertEqual(warnings.length, 1, '多业务块应写 warning');
  });

  await test('Paper 直读：JSON-RPC/SSE 解析、工具载荷解包与属性映射', () => {
    const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n';
    const parsed = parseMcpBody(sse, 'text/event-stream');
    assertEqual(parsed.result.ok, true, 'SSE data 行应解析成 JSON-RPC 结果');
    const direct = parseMcpBody('{"jsonrpc":"2.0","id":2,"result":{"value":1}}', 'application/json');
    assertEqual(direct.result.value, 1, '普通 JSON 应直接解析');
    const payload = extractToolPayload({ content: [{ type: 'text', text: JSON.stringify({ artboards: [{ id: 'a1', width: 100, height: 50 }] }) }] });
    assertEqual(payload.artboards[0].id, 'a1', 'content[].text 应解包成 JSON');
    assertEqual(toUiSpecPropertyName('font-size'), 'fontSize', 'kebab-case 应映射到 ui-spec 键');
    assertEqual(toUiSpecPropertyName('not-a-property'), undefined, '白名单外属性应丢弃');
    const styles = filterStyles({ 'font-size': '12px', 'line-height': 16, color: '#C72926', 'unknown-thing': 'x' });
    assertEqual(JSON.stringify(styles), JSON.stringify({ fontSize: '12px', lineHeight: '16px', color: '#c72926' }), '样式应过滤并归一化');
    const { nodes, truncated } = collectTreeNodes({ children: [{ id: 'a' }, { id: 'b', children: [{ id: 'c' }] }] }, 10);
    assertEqual(JSON.stringify(nodes.map((node) => node.id)), JSON.stringify(['a', 'b', 'c']), '应按深度优先收集节点');
    assertEqual(truncated, false, '未超限不应截断');
  });

  await test('Paper 直读：离线夹具（字符串 summary + get_children BFS）→ ui-spec 与 sample 一致', async () => {
    const fixture = JSON.parse(readFileSync(join(ROOT, 'examples', 'paper', 'paper-artboard.sample.json'), 'utf8'));
    const expected = JSON.parse(readFileSync(join(ROOT, 'examples', 'paper', 'ui-spec.sample.json'), 'utf8'));
    const fakeClient = makePaperClient(fixture);
    const result = await convertPaper({ client: fakeClient, fileId: 'file_sample', artboardId: 'artboard_home', maxNodes: 200, maxDepth: 3 });
    assertEqual(JSON.stringify(result.spec), JSON.stringify(expected), '生成的 ui-spec 应与 sample 完全一致');
    assertEqual(result.spec.elements.length, 4, '应有 4 个有样式的元素');
    assertEqual(result.spec.viewport.width, 1440, 'viewport 宽应取 artboard');
    assertEqual(result.warnings.length, 0, '未超限不应有 warning');
    assertEqual(result.stats.childrenCalls, 6, 'BFS 应调用 6 次 get_children（根 + hero + 2 叶子 + 2 文本）');
    assertEqual(result.stats.styleCalls, 1, '4 个节点应只调用 1 次 styles');
    assert(!fakeClient.calls.some((call) => call.name === 'get_tree_summary'), '建 ui-spec 不应依赖 get_tree_summary');
    assertEqual(fakeClient.calls.find((call) => call.name === 'get_children').args.fileId, 'file_sample', 'get_children 必须显式传 fileId');
    assert(fakeClient.styleBatches.every((batch) => batch.length <= 50), '每批 styles ≤ 50 个 nodeIds');
    validateSpec(result.spec);
  });

  await test('Paper 直读：超 max-nodes 截断并 warning；缺端点/artboard 报可读错误', async () => {
    const fixture = JSON.parse(readFileSync(join(ROOT, 'examples', 'paper', 'paper-artboard.sample.json'), 'utf8'));
    const fakeClient = makePaperClient(fixture);
    const truncated = await convertPaper({ client: fakeClient, fileId: 'file_sample', artboardId: 'artboard_home', maxNodes: 4, maxDepth: 3 });
    assertEqual(truncated.spec.elements.length, 2, 'max-nodes=4 时只采到根 + 三个子节点，其中 2 个有样式');
    assertEqual(truncated.stats.truncated, true, 'max-nodes 截断应标记 truncated');
    assert(truncated.warnings.some((warning) => warning.includes('max-nodes')), '截断应写 warning');

    let missingEndpoint;
    try {
      resolveEndpoint({}, {});
    } catch (error) {
      missingEndpoint = error;
    }
    assert(missingEndpoint && missingEndpoint.message.includes(ENDPOINT_ENV), '缺端点错误应包含环境变量名');
    assert(missingEndpoint.message.includes('--url http://<paper-host>:<port>/mcp'), '缺端点错误应给出示例值');
    assertEqual(resolveEndpoint({ url: 'http://paper.example/mcp' }, {}), 'http://paper.example/mcp', '--url 优先');

    let missingArtboard;
    try {
      await convertPaper({ client: fakeClient, fileId: 'file_sample', artboardId: 'nope', maxNodes: 10 });
    } catch (error) {
      missingArtboard = error;
    }
    assert(missingArtboard && missingArtboard.message.includes('artboard 不存在'), '不存在的 artboard 应报可读错误');
    assert(missingArtboard.message.includes('可用 artboard') && missingArtboard.message.includes('artboard_home'), '错误里应列出可用 artboard');

    const args = parsePaperArgs(['--file', 'f', '--artboard', 'a', '--dry-run']);
    assertEqual(args.dryRun, true, '--dry-run 应被解析');
    assertEqual(args.maxNodes, 200, '默认 max-nodes=200');
    assertEqual(args.maxDepth, 3, '默认 max-depth=3');
    assertEqual(parsePaperArgs(['--file', 'f', '--artboard', 'a', '--max-depth', '5']).maxDepth, 5, '--max-depth 应被解析');
    assertEqual(typeof paperMain, 'function', 'CLI 入口应可调用');

    const source = readFileSync(new URL('../scripts/paper-to-ui-spec.mjs', import.meta.url), 'utf8');
    const forbidden = ['127' + '.0.0.1', '299' + '79', 'mcp' + '__paper'];
    assert(!forbidden.some((needle) => source.includes(needle)), '脚本源码不应出现本机地址/端口/工具名');
  });

  await test('Paper 直读：get_computed_styles 每批 ≤ 50 并记录 calls 计数', async () => {
    const children = Array.from({ length: 120 }, (_, index) => ({ id: `n${index}`, name: `Node ${index}`, component: 'text' }));
    const batchSizes = [];
    const fakeClient = {
      async callTool(name, args = {}) {
        if (name === 'get_basic_info') return { fileName: 'Batch Home', artboards: [{ id: 'root', name: 'Batch', width: 100, height: 100 }] };
        if (name === 'get_tokens') return { tokens: [] };
        if (name === 'get_children') return { children: args.nodeId === 'root' ? children : [] };
        if (name === 'get_computed_styles') {
          batchSizes.push(args.nodeIds.length);
          const styles = {};
          for (const nodeId of args.nodeIds) {
            if (nodeId === 'root') continue;
            styles[nodeId] = { 'font-size': '12px' };
          }
          return { styles };
        }
        throw new Error(`unexpected tool ${name}`);
      },
    };
    const result = await convertPaper({ client: fakeClient, fileId: 'f', artboardId: 'root', maxNodes: 200, maxDepth: 1 });
    assertEqual(result.spec.elements.length, 120, '120 个子节点都应生成元素');
    assertEqual(result.stats.styleCalls, 3, '120 个节点应分 3 批（根节点也占一个 id）');
    assertEqual(JSON.stringify(batchSizes), JSON.stringify([50, 50, 21]), '每批 ≤ 50 且按顺序切分');
    assertEqual(result.stats.childrenCalls, 1, 'max-depth=1 只取根节点 children');
    validateSpec(result.spec);
  });

  await test('Paper 直读：get_children 返回空报可读错误；单批 styles 失败只跳过该批', async () => {
    const emptyClient = {
      async callTool(name) {
        if (name === 'get_basic_info') return { fileName: 'Empty', artboards: [{ id: 'root', name: 'Empty', width: 100, height: 100 }] };
        if (name === 'get_tokens') return { tokens: [] };
        if (name === 'get_children') return { children: [] };
        throw new Error(`unexpected tool ${name}`);
      },
    };
    let emptyError;
    try {
      await convertPaper({ client: emptyClient, fileId: 'f', artboardId: 'root', maxNodes: 10, maxDepth: 2 });
    } catch (error) {
      emptyError = error;
    }
    assert(emptyError && emptyError.message.includes('get_children 返回空'), '空 artboard 应报「get_children 返回空」');

    const children = Array.from({ length: 60 }, (_, index) => ({ id: `n${index}`, name: `Node ${index}`, component: 'text' }));
    let styleCall = 0;
    const flakyClient = {
      async callTool(name, args = {}) {
        if (name === 'get_basic_info') return { fileName: 'Flaky', artboards: [{ id: 'root', name: 'Flaky', width: 100, height: 100 }] };
        if (name === 'get_tokens') return { tokens: [] };
        if (name === 'get_children') return { children: args.nodeId === 'root' ? children : [] };
        if (name === 'get_computed_styles') {
          styleCall += 1;
          if (styleCall === 1) throw new Error('paper busy');
          const styles = {};
          for (const nodeId of args.nodeIds) styles[nodeId] = { 'font-size': '12px' };
          return { styles };
        }
        throw new Error(`unexpected tool ${name}`);
      },
    };
    const partial = await convertPaper({ client: flakyClient, fileId: 'f', artboardId: 'root', maxNodes: 100, maxDepth: 1 });
    assertEqual(partial.stats.styleCalls, 2, '61 个节点应分 2 批');
    assert(partial.warnings.some((warning) => warning.includes('第 1 批') && warning.includes('已跳过该批')), '首批失败应写 warning');
    assertEqual(partial.spec.elements.length, 11, '第二批成功的 11 个节点仍应生成元素');
  });

  await test('Paper 值归一化：calc()/var()/auto/百分比跳过并计数，保留合法值', async () => {
    const styles = {
      left: 'calc(50% + 0px)',
      width: 'var(--w)',
      minWidth: '50%',
      height: 'auto',
      fontSize: '50%',
      maxWidth: '10vh',
      borderRadius: 'fit-content',
      backgroundColor: 'var(--bg)',
      borderColor: 'currentColor',
      position: 'calc(1px + 2px)',
      paddingTop: '12px',
      display: 'flex',
      color: '#C72926',
      top: '0',
      letterSpacing: '-0.02em',
      outlineColor: 'rgb(1, 2, 3)',
      unknownThing: 'x',
    };
    const fakeClient = {
      async callTool(name, args = {}) {
        if (name === 'get_basic_info') return { fileName: 'Normalize', artboards: [{ id: 'root', name: 'Normalize', width: 100, height: 100 }] };
        if (name === 'get_tokens') return { tokens: [] };
        if (name === 'get_children') return { children: args.nodeId === 'root' ? [{ id: 'n-bad', name: 'Bad styles', component: 'frame' }] : [] };
        if (name === 'get_computed_styles') return { styles: { 'n-bad': styles } };
        throw new Error(`unexpected tool ${name}`);
      },
    };
    const result = await convertPaper({ client: fakeClient, fileId: 'f', artboardId: 'root', maxNodes: 10, maxDepth: 1 });
    assertEqual(result.spec.elements.length, 1, '应生成 1 个元素');
    assertEqual(JSON.stringify(result.spec.elements[0].properties), JSON.stringify({
      paddingTop: '12px',
      display: 'flex',
      color: '#c72926',
      top: '0px',
      letterSpacing: '-0.02em',
      outlineColor: 'rgb(1, 2, 3)',
    }), '只保留可写进 ui-spec 的值');
    assertEqual(result.stats.collected, 6, 'collected 计数');
    assertEqual(result.stats.skipped, 10, 'skipped 计数');
    assertEqual(result.stats.skippedByProp.left, 1, 'left 计入 skippedByProp');
    assertEqual(result.stats.skippedByProp.position, 1, 'position 计入 skippedByProp');
    assert(!('width' in result.spec.elements[0].properties), 'var(--w) 应被跳过');
    assert(result.warnings.some((warning) => warning.includes('已跳过 10 个') && warning.includes('left×1')), 'warning 应汇总 skipped');
    validateSpec(result.spec);
  });

  await test('项目档案缺字段走默认值；未知档案与非法 designSource 报错', () => {
    const normalized = normalizeProfile({ id: 'sparse' });
    assertEqual(normalized.profile.devices.length, 1, '缺省设备档数量');
    assertEqual(normalized.profile.devices[0].width, 1440, '缺省设备宽度');
    assertEqual(normalized.profile.devices[0].height, 900, '缺省设备高度');
    assertEqual(normalized.profile.devices[0].dpr, 1, '缺省设备 DPR');
    assertEqual(normalized.profile.thresholds.score, DEFAULT_PROFILE.thresholds.score, '缺省合格线');
    assertEqual(normalized.profile.thresholds.maxRounds, DEFAULT_PROFILE.thresholds.maxRounds, '缺省轮次上限');
    assertEqual(normalized.profile.designSource.kind, 'none', '缺省设计源');
    assertEqual(normalized.profile.tokens.files.length, 0, '缺省 token 文件');
    assertEqual(normalized.profile.baseUrl, '', '缺省 baseUrl');

    const loaded = loadProfile('minimal', { cwd: ROOT });
    assertEqual(loaded.profile.id, 'minimal', '载入 minimal 档案');
    assertEqual(loaded.profile.devices[0].width, 1440, 'minimal 档案走默认设备');
    assert(loaded.path.endsWith('profiles/minimal.json') || loaded.path.endsWith('profiles\\minimal.json'), `档案路径：${loaded.path}`);

    assertThrows(() => loadProfile('no-such-profile', { cwd: ROOT }), /找不到项目档案/, '未知档案');
    assertThrows(() => normalizeProfile({ id: 'x', designSource: { kind: 'wysiwyg' } }), /designSource\.kind 非法/, '非法设计源');
  });

  await test('项目档案 api 段：默认关闭；非法值告警并退回安全缺省', () => {
    const sparse = normalizeProfile({ id: 'sparse' });
    assertEqual(sparse.profile.api.source, 'none', '缺省 api.source');
    assertEqual(sparse.profile.api.env, 'test', '缺省 api.env');
    assertEqual(sparse.profile.api.enabled, false, '缺省 api.enabled');
    assertEqual(sparse.profile.api.allow.length, 0, '缺省 api.allow');
    assertEqual(sparse.profile.api.authEnv, '', '缺省 api.authEnv');

    const configured = normalizeProfile({
      id: 'wired',
      api: { source: 'project', env: 'prod-readonly', enabled: true, allow: ['http://127.0.0.1:8080'], authEnv: 'APP_TOKEN' },
    });
    assertEqual(configured.profile.api.source, 'project', 'api.source 生效');
    assertEqual(configured.profile.api.env, 'prod-readonly', 'api.env 生效');
    assertEqual(configured.profile.api.enabled, true, 'api.enabled 生效');
    assertEqual(configured.profile.api.allow[0], 'http://127.0.0.1:8080', 'api.allow 生效');
    assertEqual(configured.profile.api.authEnv, 'APP_TOKEN', 'api.authEnv 生效');
    assertEqual(configured.warnings.length, 0, '合法 api 段不应告警');

    const warnings = [];
    const bad = normalizeProfile({ id: 'bad', api: { source: 'swagger', env: 'staging', allow: 'http://x' } }, { warnings });
    assertEqual(bad.profile.api.source, 'none', '非法 api.source 退回 none');
    assertEqual(bad.profile.api.env, 'test', '非法 api.env 退回 test');
    assertEqual(bad.profile.api.enabled, false, '未显式 enabled 时为 false');
    assertEqual(bad.profile.api.allow.length, 0, '非数组 allow 被忽略');
    assert(warnings.some((warning) => warning.includes('api.source')), 'api.source 告警');
    assert(warnings.some((warning) => warning.includes('api.env')), 'api.env 告警');
    assert(warnings.some((warning) => warning.includes('api.allow')), 'api.allow 告警');
  });

  await test('项目档案 design 段：默认 reference；from-scratch 原样生效；非法值告警回退', () => {
    const sparse = normalizeProfile({ id: 'sparse' });
    assertEqual(sparse.profile.design.mode, 'reference', '缺省 design.mode');
    assertEqual(sparse.profile.design.brief, '', '缺省 design.brief');
    assertEqual(sparse.profile.design.styleRefs.length, 0, '缺省 design.styleRefs');
    assertEqual(JSON.stringify(sparse.profile.design.outputs), JSON.stringify(['spec', 'mock']), '缺省 design.outputs');
    assertEqual(sparse.warnings.length, 0, '缺省 design 段不应告警');

    const configured = normalizeProfile({
      id: 'designed',
      design: {
        mode: 'from-scratch',
        brief: '给运营做一个活动落地页，风格跟随现有后台',
        styleRefs: ['src/views/a.vue', 'src/components/PageHeader.vue'],
        outputs: ['mock', 'paper'],
      },
    });
    assertEqual(configured.profile.design.mode, 'from-scratch', 'design.mode 生效');
    assertEqual(configured.profile.design.brief, '给运营做一个活动落地页，风格跟随现有后台', 'design.brief 生效');
    assertEqual(JSON.stringify(configured.profile.design.styleRefs), JSON.stringify(['src/views/a.vue', 'src/components/PageHeader.vue']), 'design.styleRefs 生效');
    assertEqual(JSON.stringify(configured.profile.design.outputs), JSON.stringify(['mock', 'paper']), 'design.outputs 生效');
    assertEqual(configured.warnings.length, 0, '合法 design 段不应告警');

    const warnings = [];
    const bad = normalizeProfile({
      id: 'bad',
      design: { mode: 'creative', styleRefs: 'src/views/a.vue', outputs: ['spec', 'diorama'] },
    }, { warnings });
    assertEqual(bad.profile.design.mode, 'reference', '非法 design.mode 退回 reference');
    assertEqual(bad.profile.design.styleRefs.length, 0, '非数组 design.styleRefs 被忽略');
    assertEqual(JSON.stringify(bad.profile.design.outputs), JSON.stringify(['spec']), 'design.outputs 非法值被过滤');
    assert(warnings.some((warning) => warning.includes('design.mode')), 'design.mode 告警');
    assert(warnings.some((warning) => warning.includes('design.styleRefs')), 'design.styleRefs 告警');
    assert(warnings.some((warning) => warning.includes('design.outputs')), 'design.outputs 告警');

    const nonArrayWarnings = [];
    const nonArray = normalizeProfile({ id: 'bad-non-array', design: { outputs: 'paper' } }, { warnings: nonArrayWarnings });
    assertEqual(JSON.stringify(nonArray.profile.design.outputs), JSON.stringify(['spec', 'mock']), '非数组 design.outputs 回默认 spec + mock');
    assert(nonArrayWarnings.some((warning) => warning.includes('design.outputs')), '非数组 design.outputs 告警');

    const emptyWarnings = [];
    const empty = normalizeProfile({ id: 'bad-empty', design: { outputs: ['diorama'] } }, { warnings: emptyWarnings });
    assertEqual(JSON.stringify(empty.profile.design.outputs), JSON.stringify(['spec', 'mock']), '全非法 design.outputs 回默认 spec + mock');
    assert(emptyWarnings.some((warning) => warning.includes('design.outputs')), '全非法 design.outputs 告警');

    // styleBaseline：可选字符串；非字符串告警并忽略，合法值去空白保留。
    assertEqual(normalizeProfile({ id: 'no-baseline' }).profile.styleBaseline, '', '缺省 styleBaseline 为空');
    assertEqual(
      normalizeProfile({ id: 'baseline', styleBaseline: ' design/baseline.png ' }).profile.styleBaseline,
      'design/baseline.png',
      'styleBaseline 应去空白保留',
    );
    const baselineWarnings = [];
    const badBaseline = normalizeProfile({ id: 'bad-baseline', styleBaseline: 123 }, { warnings: baselineWarnings });
    assertEqual(badBaseline.profile.styleBaseline, '', '非字符串 styleBaseline 应忽略');
    assert(baselineWarnings.some((warning) => warning.includes('styleBaseline')), '非字符串 styleBaseline 应告警');
  });

  await test('探针页面采集函数语法自检 + 不引用模块作用域变量', () => {
    const sources = auditExpressionSource();
    assertEqual(sources.length, 2, '应导出两个页面采集函数');
    for (const source of sources) {
      // eslint-disable-next-line no-new-func
      const fn = new Function(`return (${source})`)();
      assertEqual(typeof fn, 'function', '页面采集函数应可解析');
    }
    assert(/getComputedStyle/.test(sources.join('\n')), '采集函数应读取计算样式');

    // page.evaluate 只序列化函数体：引用模块级常量会在浏览器里直接 ReferenceError。
    const moduleSource = readFileSync(new URL('../lib/probe.js', import.meta.url), 'utf8');
    const topLevel = [...moduleSource.matchAll(/^(?:export\s+)?(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)]
      .map((match) => match[1])
      .filter((name) => name !== 'pageAudit' && name !== 'pageReadStyles');
    const serialized = sources.join('\n');
    for (const name of topLevel) {
      assert(!new RegExp(`\\b${name}\\b`).test(serialized), `页面采集函数不能引用模块作用域标识符 ${name}`);
    }
  });

  // ---- 报告生成（合成 run：设计图 + 截图 + diff.json + probe.json + meta）

  const reportRun = join(baseDir, 'run-report');
  ensureDir(reportRun);
  const reportDesign = join(reportRun, 'design.png');
  const reportShot = join(reportRun, 'shot.png');
  const changedPng = makeDemoPng({ color: [220, 38, 38, 255] });
  writePng(join(reportRun, 'design.png'), pngBytes(designFile));
  writePng(reportShot, changedPng);
  const realDiff = diffImages(pngBytes(reportDesign), pngBytes(reportShot), { tolerance: 24, threshold: 0.01 });
  const diffPngPath = writePng(join(reportRun, 'diff.png'), realDiff.diffPng);
  writePng(join(reportRun, 'side-by-side.png'), realDiff.sideBySidePng);
  writeJsonFile(join(reportRun, 'diff.json'), {
    tool: 'dsh-ui-restore',
    version: '0.1.0',
    generatedAt: new Date().toISOString(),
    canvas: realDiff.canvas,
    score: realDiff.score,
    diffRatio: realDiff.diffRatio,
    mismatchPixels: realDiff.mismatchPixels,
    totalPixels: realDiff.totalPixels,
    regions: realDiff.regions,
    scale: realDiff.scale,
    sizeMismatch: realDiff.sizeMismatch,
    threshold: realDiff.threshold,
    tolerance: realDiff.tolerance,
    pass: realDiff.pass,
  });
  writeJsonFile(join(reportRun, 'probe.json'), {
    tool: 'dsh-ui-restore',
    version: '0.1.0',
    mode: 'spec',
    url: 'file:///demo/index.html',
    viewport: { width: 1440, height: 900, dpr: 1 },
    spec: { name: 'demo 基线', path: '', elements: 2, tolerance: { length: 0.5, number: 0.01, color: 0 } },
    checks: [
      { selector: '.btn-primary', label: '主操作', property: 'backgroundColor', expected: '#2563eb', actual: 'rgb(220, 38, 38)', delta: 197, deltaText: '通道最大差 197', severity: 'high', pass: false },
      { selector: '.card', label: '卡片', property: 'paddingTop', expected: '16px', actual: '16px', delta: 0, deltaText: '', severity: 'pass', pass: true },
    ],
    selectorMisses: [{ selector: '.missing', label: '缺失元素', invalid: false }],
    summary: { total: 2, passed: 1, failed: 1, high: 1, medium: 0, low: 0, selectorMisses: 1 },
  });
  const demoProfile = loadProfile('static-demo', { cwd: ROOT });
  mergeMeta(reportRun, {
    mode: 'design',
    url: 'file:///demo/index.html',
    viewport: { width: 200, height: 120, dpr: 1 },
    profile: profileSummary(demoProfile),
    artifacts: {
      design: 'design.png',
      shot: 'shot.png',
      diff: 'diff.png',
      sideBySide: 'side-by-side.png',
      diffJson: 'diff.json',
      probeJson: 'probe.json',
    },
    history: [
      { round: 1, score: 0.82 },
      { round: 2, score: realDiff.score },
    ],
  });

  let reportResult;
  await test('ui_report 产出 report.md + report.html（三图、差异表、无外链/无 JS/无 base64）', () => {
    reportResult = buildReport({ run: reportRun, cwd: baseDir, profile: profileSummary(demoProfile), locale: 'zh' });
    assert(existsSync(reportResult.markdownPath), 'report.md 应存在');
    assert(existsSync(reportResult.htmlPath), 'report.html 应存在');
    const html = readFileSync(reportResult.htmlPath, 'utf8');
    const markdown = readFileSync(reportResult.markdownPath, 'utf8');

    assert(/^<!doctype html>/i.test(html.trim()), 'HTML 应以 <!doctype html> 开头');
    assertEqual((html.match(/<img /g) ?? []).length, 3, 'HTML 应有三张图（设计稿/截图/热力图）');
    assert(html.includes('src="design.png"'), '应相对引用 design.png');
    assert(html.includes('src="shot.png"'), '应相对引用 shot.png');
    assert(html.includes('src="diff.png"'), '应相对引用 diff.png');
    assert(!/<script/i.test(html), 'HTML 不应包含任何 <script>');
    assert(!/src="https?:/i.test(html), 'HTML 不应引用外部图片');
    assert(!/href="https?:/i.test(html), 'HTML 不应有外链');
    assert(!/data:image/i.test(html), 'HTML 不应内联 base64 图片');
    assert(html.includes('sev-high'), '属性差异表应带严重度样式');
    assert(html.includes('backgroundColor'), '差异表应包含属性名');
    assert(html.includes('rgb(220, 38, 38)'), '差异表应包含实际值');
    assertEqual((html.match(/<table /g) ?? []).length >= 2, true, '应至少有区域表与差异表');
    assert(markdown.includes('](shot.png)'), 'Markdown 应引用截图');
    assert(/还原度|Fidelity/.test(markdown), 'Markdown 应有还原度分数');
    assertEqual(reportResult.summary.rounds, 2, '报告应读取两轮分数历史');
    assertEqual(reportResult.summary.regions, realDiff.regions.length, '区域数应与 diff 一致');
    assertEqual(reportResult.summary.mode, 'design', '模式应为 design');
    assert(html.includes('static-demo'), '夹具声明应包含档案 id');
    assert(html.includes('已知问题'), '夹具声明应包含已知问题标签');
    assert(html.includes('字体依赖系统字体栈') || markdown.includes('字体依赖系统字体栈'), '夹具声明应展开已知问题内容');
  });

  await test('ui_report 生成自包含 report.inline.html：图片 data:image 内联、无外链/脚本、report.html 不回归', () => {
    assert(existsSync(reportResult.inlineHtmlPath), 'report.inline.html 应存在');
    const inline = readFileSync(reportResult.inlineHtmlPath, 'utf8');
    assert(/^<!doctype html>/i.test(inline.trim()), 'inline HTML 应以 <!doctype html> 开头');
    assertEqual((inline.match(/<img /g) ?? []).length, 3, 'inline HTML 应有三张内联图');
    assertEqual((inline.match(/src="data:image\/png;base64,[A-Za-z0-9+/=]+"/g) ?? []).length, 3, '三张图都应是 data:image/png;base64');
    assert(!/<script/i.test(inline), 'inline HTML 不应包含任何 <script>');
    assert(!/\bsrc="(?!data:image\/)/i.test(inline), 'inline HTML 的 src 只能是 data:image');
    assert(!/\bhref="[^"#]/i.test(inline), 'inline HTML 不应有相对/外部链接');
    assert(!/src="(?:design|shot|diff|side-by-side)\.(?:png|jpe?g)"/i.test(inline), 'inline HTML 不应引用同目录图片文件');
    assert(inline.includes('自包含副本'), 'inline HTML 应声明自己是自包含副本（供预览器/HTTP 场景）');
    assert(inline.includes('· shot.png'), 'inline HTML 图注仍应写出原图片文件名，便于对照');
    // 既有 report.html 不回归：仍用同目录相对路径、仍不内联 base64。
    const html = readFileSync(reportResult.htmlPath, 'utf8');
    assert(html.includes('src="shot.png"'), 'report.html 应继续相对引用 shot.png');
    assert(!/data:image/i.test(html), 'report.html 不应被 inline 副本改成 base64');
    assert(!/<img[^>]+src="report\.inline\.html"/i.test(html), 'report.html 不应把 inline 副本当图片引用');
  });

  await test('ui_report 资产校验：缺失 / 0 字节图片进 warnings、meta.reportAssets 与报告正文', () => {
    const runDir = join(baseDir, 'run-report-assets');
    ensureDir(runDir);
    writePng(join(runDir, 'design.png'), pngBytes(designFile));
    writePng(join(runDir, 'shot.png'), pngBytes(designFile));

    const healthy = buildReport({ run: runDir, cwd: baseDir, locale: 'zh' });
    assertEqual(healthy.reportAssets.missing.length, 0, '图片都在时不应报缺失');
    assertEqual(healthy.reportAssets.empty.length, 0, '图片都在时不应报 0 字节');
    assert(healthy.reportAssets.checked.some((entry) => entry.ref === 'shot.png'), '资产校验应解析到 shot.png 引用');
    assert(existsSync(healthy.inlineHtmlPath), '资产校验不应阻止 inline 报告生成');
    assertEqual(readMeta(runDir).artifacts.reportInlineHtml, 'report.inline.html', 'meta.artifacts 应记录 inline 报告');

    // 0 字节：文件在但内容为空，正文与 meta 都必须留证。
    writeFileSync(join(runDir, 'shot.png'), '');
    const emptyReport = buildReport({ run: runDir, cwd: baseDir, locale: 'zh', shot: join(runDir, 'shot.png') });
    assert(
      emptyReport.warnings.some((warning) => warning.includes('图片资产为空') && warning.includes('shot.png')),
      `0 字节图片应进 warnings，实际 ${JSON.stringify(emptyReport.warnings)}`,
    );
    assertEqual(emptyReport.reportAssets.empty.length, 1, '0 字节图片应进 reportAssets.empty');
    assertEqual(emptyReport.reportAssets.empty[0].ref, 'shot.png', 'empty 记录应指向 shot.png');
    assert(readFileSync(emptyReport.htmlPath, 'utf8').includes('图片资产为空'), '报告正文应显示 0 字节告警');
    const emptyMeta = readMeta(runDir);
    assertEqual(emptyMeta.reportAssets.empty.length, 1, 'meta.reportAssets.empty 应记录 0 字节资产');
    assert(
      emptyMeta.thresholds.report.warnings.some((warning) => warning.includes('图片资产为空')),
      'meta.thresholds.report.warnings 也应带资产告警',
    );

    // 缺失：删除图片后报告仍按显式输入引用它，校验必须抓住破图而不是静默。
    unlinkSync(join(runDir, 'shot.png'));
    const missingReport = buildReport({ run: runDir, cwd: baseDir, locale: 'zh', shot: join(runDir, 'shot.png') });
    assert(
      missingReport.warnings.some((warning) => warning.includes('图片资产缺失') && warning.includes('shot.png')),
      `缺失图片应进 warnings，实际 ${JSON.stringify(missingReport.warnings)}`,
    );
    assertEqual(missingReport.reportAssets.missing.length, 1, '缺失图片应进 reportAssets.missing');
    assertEqual(missingReport.reportAssets.missing[0].ref, 'shot.png', 'missing 记录应指向 shot.png');
    const missingHtml = readFileSync(missingReport.htmlPath, 'utf8');
    assert(missingHtml.includes('图片资产缺失'), '报告正文应显示缺失告警');
    const missingInline = readFileSync(missingReport.inlineHtmlPath, 'utf8');
    assert(!/\bsrc="(?!data:image\/)/i.test(missingInline), 'inline 副本缺图时也不能留相对路径 src');
    assert(missingInline.includes('无法内联'), 'inline 副本缺图时应显示无法内联的占位说明');
    const missingMeta = readMeta(runDir);
    assertEqual(missingMeta.reportAssets.missing.length, 1, 'meta.reportAssets.missing 应记录缺失资产');
    assertEqual(missingMeta.reportAssets.missing[0].sources.join(','), 'report.html,report.md', '缺失记录应带引用来源');
  });

  await test('ui_report formats：可追加 SARIF 2.1.0 与 JUnit XML，默认不生成新文件', () => {
    // 默认行为：不传 formats 时不能多出 report.sarif.json / report.junit.xml，返回也不带路径。
    const defaultOut = join(baseDir, 'report-formats-default');
    const defaults = buildReport({ run: reportRun, cwd: baseDir, profile: profileSummary(demoProfile), locale: 'zh', out: defaultOut });
    assertEqual(defaults.formats.join(','), 'markdown,html', '默认 formats 应为 markdown,html');
    assert(!existsSync(join(defaultOut, 'report.sarif.json')), '默认不应生成 report.sarif.json');
    assert(!existsSync(join(defaultOut, 'report.junit.xml')), '默认不应生成 report.junit.xml');
    assertEqual(defaults.sarifPath, undefined, '默认返回不应带 sarifPath');
    assertEqual(defaults.junitPath, undefined, '默认返回不应带 junitPath');
    assert(existsSync(defaults.markdownPath) && existsSync(defaults.htmlPath), '默认仍应生成 report.md / report.html');

    const outDir = join(baseDir, 'report-formats-ci');
    const report = buildReport({
      run: reportRun,
      cwd: baseDir,
      profile: profileSummary(demoProfile),
      locale: 'zh',
      out: outDir,
      formats: ['sarif', 'junit'],
    });
    assertEqual(report.formats.join(','), 'sarif,junit', 'formats 应回显请求的追加格式');
    assert(existsSync(join(outDir, 'report.md')), '追加格式不应移除既有 report.md');
    assert(existsSync(join(outDir, 'report.html')), '追加格式不应移除既有 report.html');
    assertEqual(basename(report.sarifPath), 'report.sarif.json', 'SARIF 文件名');
    assertEqual(basename(report.junitPath), 'report.junit.xml', 'JUnit 文件名');
    const meta = readMeta(reportRun);
    assertEqual(meta.artifacts.reportSarif, 'report.sarif.json', 'meta.artifacts.reportSarif');
    assertEqual(meta.artifacts.reportJunit, 'report.junit.xml', 'meta.artifacts.reportJunit');

    // SARIF：JSON 可解析、2.1.0 结构、每条问题一个 result、level 与 location 可用。
    const sarifRaw = readFileSync(report.sarifPath, 'utf8');
    const sarif = JSON.parse(sarifRaw);
    assertEqual(sarif.version, '2.1.0', 'SARIF 版本');
    assert(Array.isArray(sarif.runs) && sarif.runs.length === 1, 'SARIF 应有单个 run');
    const sarifRun = sarif.runs[0];
    assertEqual(sarifRun.tool.driver.name, 'dsh-ui-restore', 'SARIF driver 名');
    assertEqual(typeof sarifRun.tool.driver.semanticVersion, 'string', 'SARIF 应带 semanticVersion');
    assert(Array.isArray(sarifRun.results), 'SARIF results 应为数组');
    assertEqual(sarifRun.results.length, 2, '应导出 1 条失败属性 + 1 条 selectorMiss');
    assertEqual(sarifRun.results.filter((result) => result.ruleId === 'ui-restore/probe-check').length, 1, 'probe 失败项一条 result');
    assertEqual(sarifRun.results.filter((result) => result.ruleId === 'ui-restore/selector-miss').length, 1, 'selectorMiss 一条 result');
    for (const result of sarifRun.results) {
      assert(['error', 'warning'].includes(result.level), `SARIF level 应为 error/warning，实际 ${result.level}`);
      assert(typeof result.message?.text === 'string' && result.message.text !== '', 'SARIF result 应有 message.text');
      const uri = result.locations?.[0]?.physicalLocation?.artifactLocation?.uri;
      assert(typeof uri === 'string' && uri !== '', 'SARIF result 应给 artifactLocation.uri');
      assert(typeof result.ruleIndex === 'number', 'SARIF result 应带 ruleIndex');
      assertEqual(sarifRun.tool.driver.rules[result.ruleIndex].id, result.ruleId, 'ruleIndex 应指向对应规则');
    }
    assertEqual(sarifRun.results.find((result) => result.ruleId === 'ui-restore/probe-check').level, 'error', 'high 失败项应为 error');
    assert(sarifRun.results.some((result) => result.message.text.includes('.btn-primary')), 'SARIF message 应带选择器');
    assert(!/<script/i.test(sarifRaw), 'SARIF 不应包含 <script>');
    assert(!/https?:\/\//.test(sarifRaw), '离线 SARIF 不应包含 http(s) 外链');
    assert(!sarifRaw.includes('$schema'), '离线 SARIF 不应写 $schema 外链');

    // JUnit：XML 良构、可解析、suite 名带 run id、每个检查项一个 testcase、失败给 failure。
    const junitRaw = readFileSync(report.junitPath, 'utf8');
    assertXmlWellFormed(junitRaw, 'JUnit XML');
    assert(junitRaw.includes('name="dsh-ui-restore run-report"'), 'JUnit suite 名应带 run id');
    assert(/<testsuites name="dsh-ui-restore" tests="4"/.test(junitRaw), 'JUnit 应有 4 个 testcase（2 probe + 1 miss + 1 diff）');
    const expectedFailures = 2 + (report.summary.pass === false ? 1 : 0);
    assert(junitRaw.includes(`failures="${expectedFailures}"`), `JUnit failures 应为 ${expectedFailures}`);
    assert(junitRaw.includes('classname="ui-restore.probe"'), 'JUnit 应有 probe testcase');
    assert(junitRaw.includes('classname="ui-restore.diff"'), 'JUnit 应有 diff testcase');
    assert(junitRaw.includes('<failure message="'), 'JUnit 失败项应带 failure message');
    assert(junitRaw.includes('selector miss · .missing'), 'JUnit 应覆盖 selectorMiss');
    assert(!/<script/i.test(junitRaw), 'JUnit 不应包含 <script>');
    assert(!/\$schema|https?:\/\//.test(junitRaw), 'JUnit 不应引用外部资源');

    // 无问题：SARIF 空 results，且不凭空造规则。
    const cleanRun = join(baseDir, 'run-report-clean');
    ensureDir(cleanRun);
    writePng(join(cleanRun, 'shot.png'), pngBytes(designFile));
    writeJsonFile(join(cleanRun, 'probe.json'), {
      tool: 'dsh-ui-restore',
      version: '0.1.0',
      mode: 'spec',
      url: 'file:///clean/index.html',
      checks: [
        { selector: '.ok', label: '通过项', property: 'color', expected: 'rgb(0, 0, 0)', actual: 'rgb(0, 0, 0)', delta: 0, deltaText: '', severity: 'pass', pass: true },
      ],
      selectorMisses: [],
      summary: { total: 1, passed: 1, failed: 0, high: 0, medium: 0, low: 0, selectorMisses: 0 },
    });
    const clean = buildReport({ run: cleanRun, cwd: baseDir, out: join(baseDir, 'report-formats-clean'), formats: ['sarif'] });
    const cleanSarif = JSON.parse(readFileSync(clean.sarifPath, 'utf8'));
    assertEqual(cleanSarif.runs[0].results.length, 0, '无问题时 SARIF results 应为空');
    assertEqual(cleanSarif.runs[0].tool.driver.rules.length, 0, '无问题时不应有规则定义');
    assert(!existsSync(join(baseDir, 'report-formats-clean', 'report.junit.xml')), '只请求 sarif 时不应生成 JUnit');

    // XML 转义：expected / actual / URL 里的 < > & " ' 都必须转义后仍然是良构 XML。
    const escapeRun = join(baseDir, 'run-report-escaping');
    ensureDir(escapeRun);
    writePng(join(escapeRun, 'shot.png'), pngBytes(designFile));
    writeJsonFile(join(escapeRun, 'probe.json'), {
      tool: 'dsh-ui-restore',
      version: '0.1.0',
      mode: 'spec',
      url: 'file:///escape/index.html?a=<x>&b="y"',
      checks: [
        { selector: '.x', label: '<b>标签</b>', property: 'content', expected: '<16px & "x">', actual: "it's", delta: 0, deltaText: '', severity: 'high', pass: false },
      ],
      selectorMisses: [],
      summary: { total: 1, passed: 0, failed: 1, high: 1, medium: 0, low: 0, selectorMisses: 0 },
    });
    const escaped = buildReport({ run: escapeRun, cwd: baseDir, out: join(baseDir, 'report-formats-escape'), formats: ['junit'] });
    const escapedXml = readFileSync(escaped.junitPath, 'utf8');
    assertXmlWellFormed(escapedXml, 'JUnit XML（特殊字符）');
    assert(escapedXml.includes('&lt;16px &amp; &quot;x&quot;&gt;'), 'JUnit 应转义尖括号、& 与引号');
    assert(escapedXml.includes('it&#39;s'), 'JUnit 应转义单引号');
    assert(!escapedXml.includes('<16px'), 'JUnit 不应输出未转义的尖括号');
    assert(!/<script/i.test(escapedXml), 'JUnit 特殊字符不应变成脚本');

    // 非法 formats 直接报错，且不产出目录。
    assertThrows(
      () => buildReport({ run: reportRun, cwd: baseDir, out: join(baseDir, 'report-formats-invalid'), formats: ['html', 'pdf'] }),
      /不支持的 formats 项/,
      '非法 formats 应报错',
    );
    assert(!existsSync(join(baseDir, 'report-formats-invalid')), '非法 formats 不应产出报告目录');
  });

  await test('工具入口级：ui_report formats 透传并返回 sarifPath / junitPath', async () => {
    const module = await getToolEntryHarness();
    const definitions = new Map();
    module.apply({ tools: { register: (definition) => definitions.set(definition.name, definition) } }, {}, {});
    const exec = { agent: { session: { header: { cwd: baseDir } } } };
    const outDir = join(baseDir, 'tool-entry-ci-formats');
    const output = await definitions.get('ui_report').execute({ run: reportRun, out: outDir, formats: ['sarif', 'junit'] }, exec);
    assertEqual(output.formats.join(','), 'sarif,junit', '工具入口应回显 formats');
    assert(existsSync(output.sarifPath), '工具输出应带 sarifPath');
    assert(existsSync(output.junitPath), '工具输出应带 junitPath');
    assertEqual(JSON.parse(readFileSync(output.sarifPath, 'utf8')).version, '2.1.0', '工具入口 SARIF 版本');
    assertXmlWellFormed(readFileSync(output.junitPath, 'utf8'), '工具入口 JUnit XML');
    assert(existsSync(join(outDir, 'report.md')) && existsSync(join(outDir, 'report.html')), '既有 Markdown/HTML 仍应生成');

    const defaults = await definitions.get('ui_report').execute({ run: reportRun, out: join(baseDir, 'tool-entry-formats-default') }, exec);
    assertEqual(defaults.sarifPath, undefined, '未传 formats 时工具输出不应带 sarifPath');
    assertEqual(defaults.junitPath, undefined, '未传 formats 时工具输出不应带 junitPath');
  });

  await test('ui_report 无设计稿模式与显式产物路径模式都能生成', () => {
    const explicit = buildReport({
      cwd: baseDir,
      design: reportDesign,
      shot: reportShot,
      diffPath: diffPngPath,
      diffJson: join(reportRun, 'diff.json'),
      probePath: join(reportRun, 'probe.json'),
      out: join(baseDir, 'report-explicit'),
      locale: 'zh',
    });
    assert(existsSync(explicit.htmlPath), '显式路径模式应生成 HTML');
    assert(existsSync(join(baseDir, 'report-explicit', 'design.png')), '设计稿应物化到报告目录');

    const probeOnly = buildReport({
      cwd: baseDir,
      probePath: join(reportRun, 'probe.json'),
      out: join(baseDir, 'report-probe-only'),
      mode: 'none',
      locale: 'zh',
    });
    const html = readFileSync(probeOnly.htmlPath, 'utf8');
    assert(html.includes('无设计稿'), '无设计稿模式应显示说明');
    assertEqual((html.match(/<img /g) ?? []).length, 0, '无图时应使用占位块');
  });

  await test('ui_report 审计模式：问题表与字号/间距/颜色分布都进 HTML', () => {
    const auditRun = join(baseDir, 'run-audit');
    ensureDir(auditRun);
    writePng(join(auditRun, 'shot.png'), pngBytes(designFile));
    writeJsonFile(join(auditRun, 'probe.json'), {
      tool: 'dsh-ui-restore',
      version: '0.1.0',
      mode: 'audit',
      url: 'file:///audit.html',
      viewport: { width: 1440, height: 900, dpr: 1 },
      summary: { total: 5, high: 2, medium: 2, low: 1 },
      issues: [
        { kind: 'overflow', severity: 'high', selector: 'html', detail: '页面出现横向滚动：scrollWidth 1620 > innerWidth 1440' },
        { kind: 'overflow', severity: 'high', selector: '.overflow-box', detail: '元素越出视口 160px' },
        { kind: 'alt', severity: 'medium', selector: 'img', detail: '图片缺少 alt：asset.svg' },
        { kind: 'focus', severity: 'medium', selector: 'button.no-focus', detail: '可交互元素没有可见焦点样式' },
        { kind: 'empty', severity: 'low', selector: '.empty-card', detail: '大块空白容器没有空态提示' },
      ],
      audit: {
        elementsScanned: 29,
        truncated: false,
        palette: [{ value: 'rgb(15, 23, 42)', count: 12 }],
        fontSizes: [{ value: '9px', count: 2 }],
        spacing: [{ value: '16px', count: 3 }],
        imagesWithoutAlt: 1,
        focusRisks: 2,
        emptyStates: 1,
        hardcodedColors: 1,
        overflow: 2,
        horizontalScroll: true,
      },
    });
    const report = buildReport({ run: auditRun, cwd: baseDir, mode: 'none', locale: 'zh' });
    const html = readFileSync(report.htmlPath, 'utf8');
    assert(html.includes('字号分布'), '应展示字号分布');
    assert(html.includes('9px×2'), '字号分布应带次数');
    assert(html.includes('间距分布') && html.includes('16px×3'), '应展示间距分布');
    assert(html.includes('颜色分布') && html.includes('rgb(15, 23, 42)'), '应展示颜色分布');
    assert(html.includes('overflow') && html.includes('button.no-focus'), '问题表应包含问题类型与选择器');
    assert(html.includes('审计模式'), '应说明当前为审计模式');
    // T6-L1：审计运行必须显式声明「本次未做设计比对」，不能让人误以为比对过。
    assert(html.includes('本次未做设计比对（审计运行）'), 'HTML 应显式声明审计运行未做设计比对');
    const auditMd = readFileSync(report.markdownPath, 'utf8');
    assert(auditMd.includes('本次未做设计比对（审计运行）'), 'Markdown 也应显式声明审计运行未做设计比对');
    assertEqual(report.summary.issues.total, 5, '报告摘要应带问题总数');
    assertEqual(report.summary.mode, 'none', '无设计稿模式');
  });

  await test('ui_report 声明一致：mode 以档案 designSource 为准，设备档分列本次视口/档案设备档', () => {
    const runDir = join(baseDir, 'run-declaration');
    ensureDir(runDir);
    writePng(join(runDir, 'shot.png'), pngBytes(designFile));
    mergeMeta(runDir, {
      mode: 'none',
      viewport: { width: 1280, height: 800, dpr: 1 },
      canvas: { width: 1000, height: 700 },
    });
    const profile = profileSummary(loadProfile('static-demo', { cwd: ROOT }));
    const report = buildReport({ run: runDir, cwd: baseDir, mode: 'none', profile, locale: 'zh' });
    assertEqual(report.summary.mode, 'design', '档案 designSource=image 时 mode 应为 design');
    assertEqual(report.summary.designSource, 'image', '设计源应保持档案声明');

    const html = readFileSync(report.htmlPath, 'utf8');
    const markdown = readFileSync(report.markdownPath, 'utf8');
    assert(html.includes('本次视口（截图/探针）'), 'HTML 应有本次视口行');
    assert(html.includes('1280×800'), '本次视口应展示实际尺寸');
    assert(html.includes('档案设备档') && html.includes('1440×900'), '档案设备档应单独展示 1440×900');
    assert(html.includes('差异画布') && html.includes('1000×700'), '差异画布应单独展示');
    assert(!html.includes('desktop · 1280×800'), '不能把档案设备 id 与实际尺寸混写');
    assert(html.includes('冲突'), '显式 mode 与档案冲突时应在报告提示');
    assert(!html.includes('无设计稿模式'), '档案为 image 时不应再输出无设计稿声明');
    assert(markdown.includes('本次视口') && markdown.includes('档案设备档'), 'Markdown 夹具声明应分列视口与设备档');
  });

  await test('ui_report 风格指标段：有数据时 Markdown/HTML 都输出，无数据时省略且无外链/脚本', () => {
    const styleRun = join(baseDir, 'run-report-style');
    ensureDir(styleRun);
    writePng(join(styleRun, 'design.png'), pngBytes(designFile));
    writePng(join(styleRun, 'shot.png'), changedPng);
    const style = {
      ...compareStyles(pngBytes(designFile), changedPng),
      reference: analyzeStyle(pngBytes(designFile)),
      output: analyzeStyle(changedPng),
    };
    writeJsonFile(join(styleRun, 'diff.json'), {
      tool: 'dsh-ui-restore',
      version: '0.1.0',
      generatedAt: new Date().toISOString(),
      score: 0.95,
      diffRatio: 0.05,
      threshold: 0.01,
      tolerance: 24,
      regions: [],
      style,
    });
    const report = buildReport({ run: styleRun, cwd: baseDir, locale: 'zh' });
    const html = readFileSync(report.htmlPath, 'utf8');
    const markdown = readFileSync(report.markdownPath, 'utf8');
    assert(html.includes('风格指标'), 'HTML 应含风格指标段');
    assert(markdown.includes('风格指标'), 'Markdown 应含风格指标段');
    assert(html.includes('色板距离') && html.includes('边缘密度') && html.includes('填充率'), 'HTML 应含风格指标明细');
    assert(markdown.includes('色板距离') && markdown.includes('边缘密度') && markdown.includes('填充率'), 'Markdown 应含风格指标明细');
    assert(html.includes('class="swatch"'), 'HTML 应展示色板色块');
    assert(html.includes('风格指标只作证据'), '应声明风格指标不参与判定');
    assert(!/<script/i.test(html), '风格指标段不应引入脚本');
    assert(!/src="https?:/i.test(html) && !/href="https?:/i.test(html), '风格指标段不应引入外链');
    assert(!/data:image/i.test(html), '风格指标段不应内嵌 base64');
    assert(report.model.style && report.model.style.score === style.score, '报告模型应带 style');

    // 向后兼容：没有 style 数据的报告（审计运行）不显示该段，也不出现锚点。
    const auditOnly = buildReport({
      cwd: baseDir,
      probePath: join(reportRun, 'probe.json'),
      out: join(baseDir, 'report-style-absent'),
      mode: 'none',
      locale: 'zh',
    });
    const auditHtml = readFileSync(auditOnly.htmlPath, 'utf8');
    const auditMarkdown = readFileSync(auditOnly.markdownPath, 'utf8');
    assert(!auditHtml.includes('风格指标'), '无 style 数据时 HTML 不应有风格指标段');
    assert(!auditMarkdown.includes('风格指标'), '无 style 数据时 Markdown 不应有风格指标段');
    assert(!auditHtml.includes('id="style"'), '无 style 数据时不应有 style 锚点');
  });

  await test('基线管理：save/list/compare 的哈希、pass/drift、历史归档与报告段落', () => {
    const runDir = join(baseDir, 'baseline-run');
    ensureDir(runDir);
    const designPath = writePng(join(runDir, 'design.png'), makeDemoPng());
    const shotPath = writePng(join(runDir, 'shot.png'), makeDemoPng());
    const driftPath = writePng(join(runDir, 'shot-drift.png'), makeDemoPng({
      rect: { x: 28, y: 24, w: 110, h: 70 },
      color: [220, 38, 38, 255],
    }));
    const profile = { id: 'baseline-demo', label: 'Baseline demo', thresholds: { score: 0.99 } };
    mergeMeta(runDir, {
      viewport: { width: 200, height: 120, dpr: 1 },
      profile,
      thresholds: { score: 0.99, effective: { score: 0.99, tolerance: 16 } },
    });

    // save：哈希、视口、档案哈希、设计稿副本与备注都落进 meta.json。
    const saved = saveBaseline({
      cwd: baseDir,
      run: runDir,
      name: 'landing',
      shot: shotPath,
      design: designPath,
      note: 'first accepted revision',
    });
    const savedMeta = JSON.parse(readFileSync(saved.metaPath, 'utf8'));
    assertEqual(savedMeta.name, 'landing', 'meta.name');
    assertEqual(savedMeta.shotSha256, sha256File(shotPath), 'meta.shotSha256 应等于截图哈希');
    assertEqual(savedMeta.shot, 'shot.png', 'meta.shot 应指向基线截图');
    assertEqual(savedMeta.viewport.width, 200, 'meta.viewport 应来自 run meta');
    assertEqual(savedMeta.viewport.source, 'run.meta', 'meta.viewport.source');
    assertEqual(savedMeta.profileHash, profileHashOf(profile), 'meta.profileHash 应等于档案规范化哈希');
    assertEqual(savedMeta.profileId, 'baseline-demo', 'meta.profileId');
    assertEqual(savedMeta.threshold, 0.99, '合格线应取自档案');
    assertEqual(savedMeta.tolerance, 16, '像素容差应取自 run meta');
    assertEqual(savedMeta.note, 'first accepted revision', 'meta.note');
    assertEqual(savedMeta.design.path, 'design.png', '设计稿应复制进基线目录');
    assertEqual(savedMeta.design.sha256, sha256File(designPath), '设计稿哈希');
    assert(existsSync(join(saved.dir, 'design.png')), '基线目录应存在 design.png');

    const initialList = listBaselines({ cwd: baseDir, run: runDir });
    assertEqual(initialList.length, 1, '应有 1 个基线');
    assertEqual(initialList[0].compareState, 'missing', '还没 compare 时状态为 missing');
    assertEqual(initialList[0].score, null, '还没 compare 时不应有分数');

    // compare：同图自比 → score 1 / pass；drift 图 → 低于合格线。
    const same = compareBaseline({ cwd: baseDir, run: runDir, name: 'landing', shot: shotPath });
    assertEqual(same.compare.score, 1, '同图自比 score 应为 1');
    assertEqual(same.compare.pass, true, '同图自比应通过');
    assertEqual(same.compare.baselineShotSha256, savedMeta.shotSha256, 'compare 应记录基线截图哈希');
    assertEqual(same.compare.shotSha256, sha256File(shotPath), 'compare 应记录当前截图哈希');
    assertEqual(same.compare.deltas.score, null, '首次 compare 的分数增量应为 null');
    assertEqual(same.compare.deltas.viewport.width, 0, '同视口宽度增量应为 0');
    assert(existsSync(same.heatmapPath), '应写差异热力图');
    assert(existsSync(same.sideBySidePath), '应写左右对照图');
    const afterSameList = listBaselines({ cwd: baseDir, run: runDir });
    assertEqual(afterSameList[0].compareState, 'current', '同图 compare 后状态为 current');
    assertEqual(afterSameList[0].score, 1, 'list 应带当前分数');
    assertEqual(afterSameList[0].pass, true, 'list 应带 pass');

    const drift = compareBaseline({ cwd: baseDir, run: runDir, name: 'landing', shot: driftPath });
    assert(drift.compare.score < 0.99, `drift 图 score 应低于合格线，实际 ${drift.compare.score}`);
    assertEqual(drift.compare.pass, false, 'drift 图应判定未通过');
    assert(drift.compare.diffRatio > 0, 'drift 图差异率应大于 0');
    assert(drift.compare.deltas.score < 0, 'drift 图相对上次的分数增量应为负');
    assert(drift.compare.regions.length > 0, 'drift 图应定位到差异区域');
    assertEqual(drift.compare.previous.score, 1, '应记录上一次 compare 的分数');

    // 重新 save：旧文件进 history，不删除；旧 compare 变成 stale。
    const resaved = saveBaseline({
      cwd: baseDir,
      run: runDir,
      name: 'landing',
      shot: driftPath,
      design: designPath,
      note: 'baseline updated after intentional redesign',
    });
    assert(resaved.historyDir && existsSync(resaved.historyDir), '重新 save 应生成 history 副本');
    assert(resaved.archivedFiles.includes('shot.png'), 'history 应归档旧截图');
    assert(resaved.archivedFiles.includes('meta.json'), 'history 应归档旧 meta');
    assert(resaved.archivedFiles.includes('compare.json'), 'history 应归档旧 compare');
    assertEqual(readFileSync(join(resaved.historyDir, 'shot.png')).equals(readFileSync(shotPath)), true, 'history 里的旧截图内容应保持不变');
    const resavedMeta = JSON.parse(readFileSync(resaved.metaPath, 'utf8'));
    assertEqual(resavedMeta.shotSha256, sha256File(driftPath), '重新 save 后 meta.shotSha256 应更新');
    assertEqual(resavedMeta.history.length, 1, '重新 save 应追加一条 history 记录');
    assertEqual(resavedMeta.note, 'baseline updated after intentional redesign', '重新 save 应更新备注');

    const staleList = listBaselines({ cwd: baseDir, run: runDir });
    assertEqual(staleList[0].compareState, 'stale', '基线更新后旧 compare 应标记 stale');
    assertEqual(staleList[0].score, null, 'stale compare 不应把旧分数当当前分数');
    const staleDiscovery = discoverBaselineCompares(runDir);
    assertEqual(staleDiscovery.entries.length, 0, 'stale compare 不应进入报告');
    assert(staleDiscovery.warnings.some((warning) => warning.includes('stale')), 'stale compare 应产生告警');

    // 重新 compare 后报告出现「基线对比」段，Markdown 与 HTML 都有。
    const fresh = compareBaseline({ cwd: baseDir, run: runDir, name: 'landing', shot: driftPath });
    assertEqual(fresh.compare.score, 1, '更新基线后同图自比应为 1');
    assertEqual(fresh.compare.deltas.score, null, '基线更新后的首次 compare 不计算跨基线增量');
    const discovery = discoverBaselineCompares(runDir);
    assertEqual(discovery.entries.length, 1, 'current compare 应被发现');
    assertEqual(discovery.entries[0].name, 'landing', '发现项应带基线名');
    assertEqual(discovery.entries[0].pass, true, '发现项应带 pass');

    const report = buildReport({ run: runDir, cwd: baseDir, locale: 'zh' });
    const html = readFileSync(report.htmlPath, 'utf8');
    const markdown = readFileSync(report.markdownPath, 'utf8');
    assertEqual(report.model.baselines.length, 1, '报告模型应带 baselines');
    assert(html.includes('基线对比'), 'HTML 应有基线对比段');
    assert(markdown.includes('基线对比'), 'Markdown 应有基线对比段');
    assert(html.includes('id="baseline"'), 'HTML 应有 baseline 锚点');
    assert(html.includes('landing'), 'HTML 应显示基线名');
    assert(html.includes('100.00%') && html.includes('通过'), 'HTML 应显示分数与通过状态');
    assert(markdown.includes('landing') && markdown.includes('100.00%') && markdown.includes('通过'), 'Markdown 应显示基线名、分数与状态');

    // 英文报告不得混入中文兜底文案。
    const english = buildReport({ run: runDir, cwd: baseDir, locale: 'en' });
    const englishHtml = readFileSync(english.htmlPath, 'utf8');
    const englishMarkdown = readFileSync(english.markdownPath, 'utf8');
    const cjk = /[\u4e00-\u9fff]/;
    assert(!cjk.test(englishHtml), `英文基线报告 HTML 不应含中文；首个：${englishHtml.match(cjk)?.[0] ?? ''}`);
    assert(!cjk.test(englishMarkdown), `英文基线报告 Markdown 不应含中文；首个：${englishMarkdown.match(cjk)?.[0] ?? ''}`);
    assert(englishHtml.includes('Baseline comparison'), '英文报告应使用 Baseline comparison');
    assert(englishMarkdown.includes('Baseline comparison'), '英文 Markdown 应使用 Baseline comparison');

    // 没有基线数据的 run：整段省略。
    const plainRun = join(baseDir, 'baseline-absent-run');
    ensureDir(plainRun);
    writePng(join(plainRun, 'shot.png'), makeDemoPng());
    const plain = buildReport({ run: plainRun, cwd: baseDir, locale: 'zh' });
    const plainHtml = readFileSync(plain.htmlPath, 'utf8');
    const plainMarkdown = readFileSync(plain.markdownPath, 'utf8');
    assert(!plainHtml.includes('基线对比'), '无基线数据时 HTML 不应有基线对比段');
    assert(!plainMarkdown.includes('基线对比'), '无基线数据时 Markdown 不应有基线对比段');
    assert(!plainHtml.includes('id="baseline"'), '无基线数据时不应有 baseline 锚点');

    // 工作区边界与基线名校验。
    const outside = join(tmpdir(), `dsh-ui-restore-outside-${Date.now()}.png`);
    assertThrows(
      () => saveBaseline({ cwd: baseDir, run: runDir, name: 'outside', shot: outside }),
      /超出工作区/,
      '工作区外的截图应被拒绝',
    );
    assertThrows(
      () => saveBaseline({ cwd: baseDir, run: join(tmpdir(), 'dsh-ui-restore-outside-run'), name: 'x', shot: shotPath }),
      /超出工作区/,
      '工作区外的 run 目录应被拒绝',
    );
    assertThrows(
      () => saveBaseline({ cwd: baseDir, run: runDir, name: '../evil', shot: shotPath }),
      /基线名不合法/,
      '带路径分隔符的基线名应被拒绝',
    );
  });

  await test('基线 stale 告警：中文报告用中文、英文报告用英文', () => {
    const warningRun = join(baseDir, 'baseline-stale-warning-run');
    ensureDir(warningRun);
    writePng(join(warningRun, 'shot.png'), makeDemoPng());
    const baselinePath = join(warningRun, 'baseline', 'landing');
    ensureDir(baselinePath);
    writeJsonFile(join(baselinePath, 'meta.json'), {
      schemaVersion: 1,
      name: 'landing',
      createdAt: '2026-11-30T03:00:00.000Z',
      shot: 'shot.png',
      shotSha256: 'a'.repeat(64),
      shotSize: { width: 200, height: 120 },
      viewport: { width: 200, height: 120, dpr: 1, source: 'run.meta' },
      threshold: 0.95,
      note: '',
    });
    // baselineShotSha256 与当前 meta.shotSha256 不一致 → stale，报告应忽略 compare 并给出本地化告警。
    writeJsonFile(join(baselinePath, 'compare.json'), {
      schemaVersion: 1,
      name: 'landing',
      createdAt: '2026-11-30T03:01:00.000Z',
      baselineShotSha256: 'b'.repeat(64),
      score: 0.9,
      pass: false,
      threshold: 0.95,
      diffRatio: 0.1,
    });

    const zhReport = buildReport({ run: warningRun, cwd: baseDir, locale: 'zh' });
    const zhHtml = readFileSync(zhReport.htmlPath, 'utf8');
    const zhMarkdown = readFileSync(zhReport.markdownPath, 'utf8');
    assert(zhReport.model.warnings.some((warning) => warning.includes('已过期') && warning.includes('landing')), '中文报告的 stale 告警应为中文并带基线名');
    assert(zhHtml.includes('已过期') && zhMarkdown.includes('已过期'), '中文 Markdown/HTML 应输出中文 stale 告警');
    assert(!zhHtml.includes('is stale after the baseline') && !zhMarkdown.includes('is stale after the baseline'), '中文报告不应出现英文 stale 告警');
    assert(zhReport.model.baselines.length === 0, 'stale compare 不应进入基线对比段');

    const enReport = buildReport({ run: warningRun, cwd: baseDir, locale: 'en' });
    const enHtml = readFileSync(enReport.htmlPath, 'utf8');
    const enMarkdown = readFileSync(enReport.markdownPath, 'utf8');
    assert(enReport.model.warnings.some((warning) => warning.includes('Baseline "landing"') && warning.includes('stale after the baseline')), '英文报告的 stale 告警应为英文');
    assert(enHtml.includes('stale after the baseline') && enMarkdown.includes('stale after the baseline'), '英文 Markdown/HTML 应输出英文 stale 告警');
    const cjk = /[\u4e00-\u9fff]/;
    assert(!cjk.test(enHtml), `英文 stale 告警报告 HTML 不应含中文；首个：${enHtml.match(cjk)?.[0] ?? ''}`);
    assert(!cjk.test(enMarkdown), `英文 stale 告警报告 Markdown 不应含中文；首个：${enMarkdown.match(cjk)?.[0] ?? ''}`);
  });

  // ---- 设计评审门（designHash + reviewer） --------------------------------

  await test('设计包哈希：同目录两次一致、改一字节变化、review/ 不参与、路径不过界', () => {
    const designDir = join(baseDir, 'review-hash-design');
    ensureDir(join(designDir, 'assets'));
    writeFileSync(join(designDir, 'design.json'), JSON.stringify({ id: 'demo', colors: ['#ffffff'] }));
    writeFileSync(join(designDir, 'assets', 'tokens.json'), JSON.stringify({ spacing: [4, 8, 16] }));
    writeFileSync(join(designDir, 'assets', 'bytes.bin'), Buffer.from([0, 1, 2, 255, 10, 13]));

    const first = designPackageHash(designDir, { cwd: baseDir });
    const second = designPackageHash(designDir, { cwd: baseDir });
    assertEqual(first.length, 64, '设计包哈希应为 64 位十六进制');
    assertEqual(first, second, '同一设计包两次哈希必须一致');
    const pkg = readDesignPackage(designDir, { cwd: baseDir });
    assertEqual(pkg.fileCount, 3, '设计包文件数应为 3');
    assertEqual(pkg.files.map((file) => file.path).join(','), 'assets/bytes.bin,assets/tokens.json,design.json', '文件应按相对路径排序');

    // review/ 是评审产物，不属于设计依据：加不加都不改变哈希。
    ensureDir(join(designDir, 'review'));
    writeFileSync(join(designDir, 'review', 'design-review.json'), JSON.stringify({ verdict: 'pass' }));
    assertEqual(designPackageHash(designDir, { cwd: baseDir }), first, 'review/ 目录不应参与设计包哈希');

    // 改一个字节：哈希必须变。
    writeFileSync(join(designDir, 'assets', 'tokens.json'), JSON.stringify({ spacing: [4, 8, 17] }));
    const changed = designPackageHash(designDir, { cwd: baseDir });
    assert(changed !== first, '改一个字节后设计包哈希必须变化');

    // 路径边界：设计包目录必须在工作区内。
    assertThrows(
      () => designPackageHash(join(baseDir, '..'), { cwd: baseDir }),
      /超出工作区/,
      '工作区外的设计包目录应被拒绝',
    );
  });

  await test('设计评审校验：有效 / 哈希不匹配 / 缺失 / 非法 verdict / 非法 JSON', () => {
    const runDir = join(baseDir, 'review-validate-run');
    const designDir = join(runDir, 'design');
    ensureDir(join(runDir, 'review'));
    ensureDir(designDir);
    writeFileSync(join(designDir, 'design.json'), JSON.stringify({ id: 'demo' }));
    writeFileSync(join(designDir, 'mock.html'), '<!doctype html><title>mock</title>');
    const hash = designPackageHash(designDir, { cwd: baseDir });
    const reviewFile = join(runDir, 'review', 'design-review.json');
    const writeReview = (value) => writeFileSync(reviewFile, typeof value === 'string' ? value : JSON.stringify(value));

    writeReview({
      verdict: 'pass',
      designHash: hash,
      reviewer: { sessionId: 'sess-review-1', cwd: 'D:/ws/demo', at: '2026-12-01T10:00:00.000Z' },
      findings: [],
    });
    const valid = validateDesignReview({ runDir, designDir, cwd: baseDir });
    assertEqual(valid.valid, true, '有效评审应通过校验');
    assertEqual(valid.reason, '', '有效评审不应带失败原因');
    assertEqual(valid.designHash, hash, '应回显评审记录的 designHash');
    assertEqual(valid.actualHash, hash, '实际哈希应与评审记录一致');
    assertEqual(valid.verdict, 'pass', '应回显 verdict');
    assertEqual(valid.reviewer?.sessionId, 'sess-review-1', '应回显 reviewer.sessionId');
    assertEqual(valid.reviewedAt, '2026-12-01T10:00:00.000Z', '应回显评审时间');
    assertEqual(valid.fileCount, 2, '应记录参与哈希的文件数');
    assert(valid.review && valid.review.findings.length === 0, '应保留评审原文');

    // 评审后改设计包：哈希不匹配 → invalid，但不抛错。
    writeFileSync(join(designDir, 'design.json'), JSON.stringify({ id: 'demo-tampered' }));
    const mismatch = validateDesignReview({ runDir, designDir, cwd: baseDir });
    assertEqual(mismatch.valid, false, '设计包改动后评审应失效');
    assertEqual(mismatch.designHash, hash, '仍应回显评审记录的旧哈希');
    assert(mismatch.actualHash && mismatch.actualHash !== hash, '实际哈希应随设计包变化');
    assert(/哈希不匹配/.test(mismatch.reason), '原因应指出哈希不匹配');
    writeFileSync(join(designDir, 'design.json'), JSON.stringify({ id: 'demo' }));

    // verdict 只接受 pass / needs_revision / reject。
    writeReview({ verdict: 'blocked', designHash: hash });
    const badVerdict = validateDesignReview({ runDir, designDir, cwd: baseDir });
    assertEqual(badVerdict.valid, false, '非法 verdict 应判 invalid');
    assert(/verdict/.test(badVerdict.reason), '原因应指出 verdict 非法');

    // 缺 designHash：无效，并提示先跑 review-hash。
    writeReview({ verdict: 'pass' });
    const missingHash = validateDesignReview({ runDir, designDir, cwd: baseDir });
    assertEqual(missingHash.valid, false, '缺 designHash 应判 invalid');
    assert(/designHash/.test(missingHash.reason), '原因应指出缺 designHash');

    // 非法 JSON：无效，不抛错。
    writeReview('{not-json');
    const badJson = validateDesignReview({ runDir, designDir, cwd: baseDir });
    assertEqual(badJson.valid, false, '非法 JSON 应判 invalid');
    assert(/JSON/.test(badJson.reason), '原因应指出 JSON 非法');

    // 评审文件缺失：无效，不抛错。
    const missingRun = join(baseDir, 'review-validate-missing');
    ensureDir(join(missingRun, 'design'));
    writeFileSync(join(missingRun, 'design', 'design.json'), '{}');
    const missing = validateDesignReview({
      runDir: missingRun,
      designDir: join(missingRun, 'design'),
      cwd: baseDir,
    });
    assertEqual(missing.valid, false, '缺评审文件应判 invalid');
    assert(/不存在/.test(missing.reason), '原因应指出评审文件不存在');

    // reviewer 字段类型不对：无效。
    writeReview({ verdict: 'pass', designHash: hash, reviewer: 'someone' });
    const badReviewer = validateDesignReview({ runDir, designDir, cwd: baseDir });
    assertEqual(badReviewer.valid, false, 'reviewer 非对象应判 invalid');
    assert(/reviewer/.test(badReviewer.reason), '原因应指出 reviewer 非法');
  });

  await test('review-hash 脚本：输出设计包哈希与文件数，路径过工作区断言', () => {
    const runDir = join(baseDir, 'review-hash-script-run');
    const designDir = join(runDir, 'design');
    ensureDir(designDir);
    writeFileSync(join(designDir, 'design.json'), '{"id":"cli"}');
    writeFileSync(join(designDir, 'ui-spec.json'), '{"version":1}');

    const result = computeReviewHash({ cwd: baseDir, run: 'review-hash-script-run' });
    assertEqual(result.designDir, designDir, '--run 应解析到 <run>/design');
    assertEqual(result.designHash, designPackageHash(designDir, { cwd: baseDir }), '脚本哈希应与库函数一致');
    assertEqual(result.fileCount, 2, '脚本应报告文件数');
    assertEqual(result.reviewPath, join(runDir, 'review', 'design-review.json'), '应给出应写的评审文件路径');

    // CLI 会打印用法/错误；测试里静音，避免污染 selftest 输出。
    const silentCli = (argv) => {
      const log = console.log;
      const error = console.error;
      console.log = () => {};
      console.error = () => {};
      try {
        return reviewHashCli(argv);
      } finally {
        console.log = log;
        console.error = error;
      }
    };
    assertEqual(silentCli(['--help']), 0, '--help 应退出 0');
    assertEqual(silentCli(['--cwd', baseDir, '--design', '..']), 1, '工作区外设计包应退出 1');
    assertEqual(silentCli(['--cwd', baseDir]), 1, '缺 --design/--run 应退出 1');
  });

  await test('ui_report 设计评审段：有评审才显示，改设计包后变 invalid，pass 语义不变', () => {
    const runDir = join(baseDir, 'review-report-run');
    const designDir = join(runDir, 'design');
    ensureDir(designDir);
    writeFileSync(join(designDir, 'design.json'), JSON.stringify({ id: 'report-demo' }));
    writeFileSync(join(designDir, 'ui-spec.json'), JSON.stringify({ version: 1 }));
    writePng(join(runDir, 'design.png'), makeDemoPng());
    writePng(join(runDir, 'shot.png'), makeDemoPng());
    writeJsonFile(join(runDir, 'diff.json'), {
      tool: 'dsh-ui-restore',
      version: '0.1.0',
      generatedAt: new Date().toISOString(),
      score: 0.97,
      diffRatio: 0.03,
      threshold: 0.05,
      tolerance: 24,
      regions: [],
    });

    // 没有评审文件：报告不显示「设计评审」段，也不出现锚点。
    const withoutReview = buildReport({ run: runDir, cwd: baseDir, locale: 'zh' });
    const noReviewHtml = readFileSync(withoutReview.htmlPath, 'utf8');
    const noReviewMarkdown = readFileSync(withoutReview.markdownPath, 'utf8');
    assertEqual(withoutReview.review, undefined, '没有评审文件时不应返回 review');
    assert(!noReviewHtml.includes('设计评审'), '没有评审文件时 HTML 不应有设计评审段');
    assert(!noReviewMarkdown.includes('设计评审'), '没有评审文件时 Markdown 不应有设计评审段');
    assert(!noReviewHtml.includes('id="review"'), '没有评审文件时不应有 review 锚点');

    // 写一份有效评审（designHash 来自当前设计包）。
    const hash = designPackageHash(designDir, { cwd: baseDir });
    ensureDir(join(runDir, 'review'));
    writeJsonFile(join(runDir, 'review', 'design-review.json'), {
      verdict: 'pass',
      designHash: hash,
      reviewer: { sessionId: 'sess-design-review', cwd: 'D:/ws/demo', at: '2026-12-01T10:00:00.000Z' },
      findings: [],
    });
    const validReport = buildReport({ run: runDir, cwd: baseDir, locale: 'zh' });
    const validHtml = readFileSync(validReport.htmlPath, 'utf8');
    const validMarkdown = readFileSync(validReport.markdownPath, 'utf8');
    assertEqual(validReport.review.valid, true, '有效评审应进入报告模型');
    assertEqual(validReport.review.verdict, 'pass', '报告模型应带 verdict');
    assertEqual(validReport.review.reviewPath, 'review/design-review.json', '评审路径应为 run 内相对路径');
    assert(validHtml.includes('设计评审') && validMarkdown.includes('设计评审'), '有效评审应输出设计评审段');
    assert(validHtml.includes('id="review"'), '有效评审应有 review 锚点');
    assert(validHtml.includes('与当前设计包一致') && validMarkdown.includes('与当前设计包一致'), '应显示哈希一致');
    assert(validHtml.includes('sess-design-review') && validMarkdown.includes('sess-design-review'), '应显示 reviewer');
    assert(validHtml.includes('评审时间') && validMarkdown.includes('评审时间'), '应显示评审时间');
    assert(validHtml.includes('不等于评审正确'), '应声明哈希一致不等于评审正确');
    assertEqual(validReport.summary.pass, true, '评审存在与否不改变 pass 判定');

    const beforeMeta = readMeta(runDir);
    assertEqual(beforeMeta.review?.valid, true, 'ui_report 应把评审摘要写进 meta');
    assertEqual(beforeMeta.review?.designHash, hash, 'meta.review 应记录 designHash');

    // 评审后改设计包：报告里的评审变 invalid 且显著提示，pass 仍按像素分数。
    writeFileSync(join(designDir, 'design.json'), JSON.stringify({ id: 'report-demo-tampered' }));
    const invalidReport = buildReport({ run: runDir, cwd: baseDir, locale: 'zh', out: join(runDir, 'report-invalid') });
    const invalidHtml = readFileSync(invalidReport.htmlPath, 'utf8');
    const invalidMarkdown = readFileSync(invalidReport.markdownPath, 'utf8');
    assertEqual(invalidReport.review.valid, false, '改设计包后评审应 invalid');
    assert(/哈希不匹配/.test(invalidReport.review.reason), 'invalid 原因应指出哈希不匹配');
    assert(invalidHtml.includes('设计评审无效') && invalidMarkdown.includes('设计评审无效'), '无效评审应在两种报告里显著提示');
    assert(invalidHtml.includes('与当前设计包不一致') && invalidMarkdown.includes('与当前设计包不一致'), '应显示哈希不一致');
    assertEqual(invalidReport.summary.pass, true, '无效评审不改变 report.summary.pass');
    assertEqual(invalidReport.summary.score, validReport.summary.score, '无效评审不改变像素分数');
    const afterMeta = readMeta(runDir);
    assertEqual(afterMeta.review?.valid, false, 'meta.review 应更新为 invalid');
  });

  await test('工具入口级：ui_report 返回 review 并写入 meta', async () => {
    const module = await getToolEntryHarness();
    const runDir = join(baseDir, 'tool-entry-review-run');
    const designDir = join(runDir, 'design');
    ensureDir(designDir);
    writeFileSync(join(designDir, 'design.json'), JSON.stringify({ id: 'tool-entry-review' }));
    writePng(join(runDir, 'design.png'), makeDemoPng());
    writePng(join(runDir, 'shot.png'), makeDemoPng());
    writeJsonFile(join(runDir, 'diff.json'), {
      score: 0.98,
      diffRatio: 0.02,
      threshold: 0.05,
      tolerance: 24,
      regions: [],
    });
    const hash = designPackageHash(designDir, { cwd: baseDir });
    ensureDir(join(runDir, 'review'));
    writeJsonFile(join(runDir, 'review', 'design-review.json'), {
      verdict: 'pass',
      designHash: hash,
      reviewer: { sessionId: 'sess-tool-review', at: '2026-12-01T10:00:00.000Z' },
      findings: [],
    });

    const definitions = new Map();
    module.apply({ tools: { register: (definition) => definitions.set(definition.name, definition) } }, {});
    const exec = { agent: { session: { header: { cwd: baseDir } } } };
    const output = await definitions.get('ui_report').execute({ run: runDir }, exec);
    assert(output.review, 'ui_report 返回体应带 review');
    assertEqual(output.review.valid, true, '返回体 review.valid');
    assertEqual(output.review.verdict, 'pass', '返回体 review.verdict');
    assertEqual(output.review.designHash, hash, '返回体 review.designHash');
    assertEqual(output.summary.pass, true, 'pass 仍由像素分数决定');
    const meta = readMeta(runDir);
    assertEqual(meta.review?.valid, true, 'meta.review 应写入有效评审');
    assertEqual(meta.review?.reviewer?.sessionId, 'sess-tool-review', 'meta.review 应保留 reviewer');
  });

  await test('run 元数据：meta.json 记录产物、档案与分数历史', () => {
    const meta = readMeta(reportRun);
    assertEqual(meta.tool, 'dsh-ui-restore', 'meta.tool');
    assertEqual(meta.profile.id, 'static-demo', 'meta.profile.id');
    assertEqual(meta.history.length, 2, 'meta.history 轮次');
    assertEqual(meta.artifacts.shot, 'shot.png', 'meta.artifacts.shot');
    assert(meta.artifacts.reportHtml === 'report.html', 'ui_report 应把报告写回 meta.artifacts');
  });
}

// ---------------------------------------------------------------- 浏览器集

async function browserSuite(config) {
  const demo = (file) => join(ROOT, 'examples', 'static-demo', file);
  const browserRun = join(baseDir, 'run-browser');
  let designShot;
  let variantShot;

  await test('ui_capture：截图成功并返回像素尺寸/DPR', async () => {
    designShot = await capturePage({
      config,
      cwd: ROOT,
      url: demo('index.html'),
      width: 1440,
      height: 900,
      dpr: 1,
      path: join(browserRun, 'shot.png'),
    });
    assert(existsSync(designShot.path), '截图文件应存在');
    assertEqual(designShot.width, 1440, '截图像素宽（dpr=1）');
    assertEqual(designShot.height, 900, '截图像素高（dpr=1）');
    assertEqual(designShot.dpr, 1, 'DPR');
    assertEqual(designShot.cssWidth, 1440, 'CSS 宽度');
    const stat = statSync(designShot.path);
    assert(stat.size > 1000, '截图应有实际内容');
  });

  await test('ui_capture：同一页面重复截图，self-diff≈1', async () => {
    const second = join(browserRun, 'shot-self.png');
    await capturePage({ config, cwd: ROOT, url: demo('index.html'), width: 1440, height: 900, dpr: 1, path: second });
    const result = diffImages(readFileSync(designShot.path), readFileSync(second), { tolerance: 24, threshold: 0.01 });
    assert(result.score >= 0.999, `同页面重复截图应几乎一致，实际 ${result.score}`);
    assert(result.regions.length <= 1, `同页面重复截图不应出现大量区域，实际 ${result.regions.length}`);
  });

  await test('ui_diff：改一处后定位到改动区域（真实页面）', async () => {
    variantShot = await capturePage({
      config,
      cwd: ROOT,
      url: demo('variant.html'),
      width: 1440,
      height: 900,
      dpr: 1,
      path: join(browserRun, 'shot-variant.png'),
    });
    const result = diffImages(readFileSync(designShot.path), readFileSync(variantShot.path), { tolerance: 24, threshold: 0.005 });
    assert(result.score < 1, `有缺陷实现 score 应小于 1，实际 ${result.score}`);
    assert(result.regions.length >= 1, '应定位到至少一个差异区域');
    const severe = result.regions.filter((region) => region.severity === 'high');
    assert(severe.length >= 1, '主色错误应产生高严重度区域');
  });

  await test('ui_probe 审计模式：发现溢出/缺 alt/无焦点/硬编码色/可疑空态', async () => {
    const result = await runProbe({ config, cwd: ROOT, url: demo('audit.html'), width: 1440, height: 900, dpr: 1, waitMs: 200 });
    assertEqual(result.mode, 'audit', '模式应为 audit');
    const kinds = new Set((result.issues ?? []).map((issue) => issue.kind));
    assert(kinds.has('overflow'), `应发现溢出，实际 ${[...kinds].join(',')}`);
    assert(kinds.has('alt'), '应发现图片缺 alt');
    assert(kinds.has('focus'), '应发现缺可见焦点');
    assert(kinds.has('hardcoded'), '应发现内联硬编码颜色');
    assert(kinds.has('empty'), '应发现可疑空态');
    assert(result.summary.high >= 1, '应有高严重度问题');
    assert((result.audit?.fontSizes ?? []).some((entry) => entry.value === '9px'), '应统计到 9px 字号');
  });

  await test('ui_probe 契约模式：合法契约全通过，缺陷实现失败且分级', async () => {
    const good = await runProbe({
      config,
      cwd: ROOT,
      url: demo('index.html'),
      expected: demo('ui-spec.json'),
      width: 1440,
      height: 900,
      dpr: 1,
    });
    assertEqual(good.mode, 'spec', '模式应为 spec');
    assertEqual(good.selectorMisses.length, 0, '基准页不应有选择器缺失');
    assertEqual(good.summary.failed, 0, `基准页应全部通过，实际失败项：${JSON.stringify((good.checks ?? []).filter((check) => !check.pass))}`);
    assert(good.summary.passed >= 10, '契约应比较到多个属性');

    const bad = await runProbe({
      config,
      cwd: ROOT,
      url: demo('variant.html'),
      expected: demo('ui-spec.json'),
      width: 1440,
      height: 900,
      dpr: 1,
    });
    assert(bad.summary.failed >= 3, `缺陷实现应有多个失败项，实际 ${bad.summary.failed}`);
    assert(bad.summary.high >= 2, '主色与字号错误应为高严重度');
    const colorCheck = (bad.checks ?? []).find((check) => check.property === 'backgroundColor' && !check.pass);
    assert(colorCheck, '应报告背景色不一致');
    assert(colorCheck.actual.includes('220') || colorCheck.actual.includes('rgb'), '背景色实际值应可读');
  });

  await test('ui_probe 几何断言：重叠/裁剪/越界/隐藏四类失败与四类通过（真实布局）', async () => {
    const fixture = join(ROOT, 'scripts', 'fixtures', 'geometry.html');
    const geometrySpec = {
      version: 1,
      name: '几何断言夹具',
      viewport: { width: 1440, height: 900, dpr: 1 },
      elements: [
        {
          selector: '.ok',
          label: '正常元素',
          properties: { position: 'absolute' },
          expect: { bbox: { width: 120, height: 40 }, withinViewport: true, noOverlap: '.ok-neighbor', notClipped: true, visible: true },
        },
        { selector: '.ok-neighbor', label: '邻居（不重叠）', properties: { position: 'absolute' }, expect: { withinViewport: true, noOverlap: ['.ok'], visible: true } },
        { selector: '.inside-child', label: '裁剪容器内可见子元素', properties: { position: 'absolute' }, expect: { notClipped: true, withinViewport: true, visible: true } },
        { selector: '.clipper', label: '裁剪容器自身', properties: { overflow: 'hidden' }, expect: { notClipped: true, visible: true } },
        { selector: '.overlap-b', label: '重叠元素', properties: { position: 'absolute' }, expect: { noOverlap: '.overlap-a' } },
        { selector: '.clipped-child', label: '被裁剪元素', properties: { position: 'absolute' }, expect: { notClipped: true } },
        { selector: '.offscreen', label: '越界元素', properties: { position: 'absolute' }, expect: { withinViewport: true } },
        { selector: '.wrong-size', label: '尺寸不符元素', properties: { position: 'absolute' }, expect: { bbox: { width: 200, height: 40 } } },
        { selector: '.dangling', label: '重叠目标缺失', properties: { position: 'absolute' }, expect: { noOverlap: '.no-such-target' } },
        { selector: '.ghost-display', label: 'display none', properties: { display: 'none' }, expect: { visible: true } },
        { selector: '.ghost-visibility', label: 'visibility hidden', properties: { visibility: 'hidden' }, expect: { visible: true } },
        { selector: '.ghost-opacity', label: 'opacity 0', properties: { opacity: 0 }, expect: { visible: true } },
        { selector: '.ghost-zero', label: '零面积', properties: { position: 'absolute' }, expect: { visible: true } },
        { selector: '.opacity-child', label: '祖先透明', properties: { position: 'absolute' }, expect: { visible: true } },
        { selector: '.missing-target', label: '不存在的选择器', properties: { position: 'absolute' }, expect: { visible: true } },
      ],
    };
    const result = await runProbe({ config, cwd: ROOT, url: fixture, expected: geometrySpec, width: 1440, height: 900, dpr: 1 });

    assertEqual(result.mode, 'spec', '契约模式');
    assertEqual(result.summary.failed, 0, '夹具样式属性应全部通过（几何失败不污染原有 checks）');
    assertEqual(result.selectorMisses.length, 1, '不存在的选择器仍走 selectorMisses');
    assertEqual(result.selectorMisses[0].selector, '.missing-target', 'selectorMiss 记录选择器');
    assertEqual(result.summary.selectorMisses, 1, 'summary 记录 selectorMisses');
    assertEqual(result.rects['.ok'].width, 120, 'rect 仍按原字段输出');
    assertEqual(result.rects['.ok'].height, 40, 'rect 仍按原字段输出');

    const failures = result.geometry ?? [];
    const byKey = new Map(failures.map((item) => [`${item.selector}|${item.check}`, item]));
    const expectFailure = (selector, check) => {
      const item = byKey.get(`${selector}|${check}`);
      assert(
        item,
        `应报告 ${selector} 的 ${check} 失败；实际 ${JSON.stringify(failures.map((entry) => `${entry.selector}|${entry.check}`))}`,
      );
      for (const field of ['selector', 'check', 'expected', 'actual', 'reason']) {
        assert(typeof item[field] === 'string' && item[field] !== '', `${selector}/${check} 的 ${field} 应是非空字符串`);
      }
      return item;
    };

    // 四类失败（外加 bbox 与重叠目标缺失）。
    const overlap = expectFailure('.overlap-b', 'noOverlap');
    assert(overlap.actual.includes('px²'), `重叠失败 actual 应包含相交面积，实际：${overlap.actual}`);
    expectFailure('.clipped-child', 'notClipped');
    const viewport = expectFailure('.offscreen', 'withinViewport');
    assert(/右侧超出|left|right/.test(viewport.reason), `越界失败 reason 应可读，实际：${viewport.reason}`);
    const displayNone = expectFailure('.ghost-display', 'visible');
    assert(displayNone.actual.includes('display: none'), `display:none 应写进 actual，实际：${displayNone.actual}`);
    const visibility = expectFailure('.ghost-visibility', 'visible');
    assert(visibility.actual.includes('visibility: hidden'), `visibility:hidden 应写进 actual，实际：${visibility.actual}`);
    const opacity = expectFailure('.ghost-opacity', 'visible');
    assert(opacity.actual.includes('opacity: 0'), `opacity:0 应写进 actual，实际：${opacity.actual}`);
    const zeroArea = expectFailure('.ghost-zero', 'visible');
    assert(zeroArea.actual.includes('面积'), `零面积应写进 actual，实际：${zeroArea.actual}`);
    const ancestorOpacity = expectFailure('.opacity-child', 'visible');
    assert(/祖先/.test(ancestorOpacity.actual) && /opacity/.test(ancestorOpacity.actual), `祖先 opacity:0 应写进 actual，实际：${ancestorOpacity.actual}`);
    expectFailure('.wrong-size', 'bbox');
    expectFailure('.dangling', 'noOverlap');

    // 四类通过（bbox/视口/重叠/裁剪/可见）不能误报。
    for (const selector of ['.ok', '.ok-neighbor', '.inside-child', '.clipper']) {
      assert(!failures.some((item) => item.selector === selector), `${selector} 是合格元素，不应有几何失败：${JSON.stringify(failures.filter((item) => item.selector === selector))}`);
    }
    assertEqual(failures.length, 10, `应恰好报告 10 条几何失败，实际 ${failures.length}：${JSON.stringify(failures.map((item) => `${item.selector}|${item.check}`))}`);
  });

  await test('非法 expected 文件（未知属性/非法颜色/空选择器）报错', async () => {
    let error;
    try {
      await runProbe({ config, cwd: ROOT, url: demo('index.html'), expected: demo('ui-spec-invalid.json') });
    } catch (caught) {
      error = caught;
    }
    assert(error instanceof UiSpecError, `应抛 UiSpecError，实际 ${error?.name}: ${error?.message}`);
    assert(/widht/.test(error.message), '应指出未知属性');
    assert(/not-a-color/.test(error.message), '应指出非法颜色');
    assert(/selector/.test(error.message), '应指出空选择器');
    assert(/unknownTopLevel/.test(error.message), '应指出未知顶层字段');
  });

  await test('ui_report 的 HTML 能在真实浏览器打开，并包含三图与差异表', async () => {
    const runDir = browserRun;
    const result = diffImages(readFileSync(designShot.path), readFileSync(variantShot.path), { tolerance: 24, threshold: 0.005 });
    writePng(join(runDir, 'diff.png'), result.diffPng);
    writePng(join(runDir, 'side-by-side.png'), result.sideBySidePng);
    writePng(join(runDir, 'design.png'), readFileSync(designShot.path));
    writeJsonFile(join(runDir, 'diff.json'), {
      tool: 'dsh-ui-restore',
      version: '0.1.0',
      generatedAt: new Date().toISOString(),
      canvas: result.canvas,
      score: result.score,
      diffRatio: result.diffRatio,
      mismatchPixels: result.mismatchPixels,
      totalPixels: result.totalPixels,
      regions: result.regions,
      scale: result.scale,
      sizeMismatch: result.sizeMismatch,
      threshold: result.threshold,
      tolerance: result.tolerance,
      pass: result.pass,
    });
    // B5：报告浏览器用例要同时验证「区域表 + 属性差异表」。只给 diff 数据时报告只有区域表，
    // 因此这里补一份最小契约探针结果（真实走 buildSpecResult，不是手写 HTML 断言）。
    const spec = readSpecSource({
      version: 1,
      elements: [
        { selector: '.page-title', label: '页面标题', properties: { fontSize: '20px', fontWeight: 600 } },
        { selector: '.btn-primary', label: '主操作', properties: { backgroundColor: '#2563eb' } },
      ],
    }).spec;
    const probeResult = buildSpecResult(
      {
        url: 'file:///fake/index.html',
        title: 'fake',
        entries: spec.elements.map((element) => ({
          selector: element.selector,
          found: true,
          styles: Object.fromEntries(
            Object.entries(element.properties).map(([property, value]) => [property, String(value)]),
          ),
          rect: { x: 0, y: 0, width: 10, height: 10 },
        })),
      },
      spec,
      { width: result.canvas.width, height: result.canvas.height, dpr: 1 },
      '',
    );
    writeJsonFile(join(runDir, 'probe.json'), {
      tool: 'dsh-ui-restore',
      version: '0.1.0',
      generatedAt: new Date().toISOString(),
      profile: profileSummary(loadProfile('static-demo', { cwd: ROOT })),
      ...probeResult,
    });
    const report = buildReport({
      run: runDir,
      cwd: baseDir,
      profile: profileSummary(loadProfile('static-demo', { cwd: ROOT })),
      locale: 'zh',
    });

    const launched = await launchBrowser(config);
    try {
      const context = await launched.browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      await page.goto(pathToFileURL(report.htmlPath).href, { waitUntil: 'load' });
      // 报告图片是本地文件、eager 加载；load 事件后仍可能在解码，先等图片真正就绪再断言。
      await page.waitForFunction(
        () => Array.from(document.images).every((image) => image.complete && image.naturalWidth > 0),
        undefined,
        { timeout: 10000 },
      ).catch(() => {});
      const probe = await page.evaluate(() => {
        const images = Array.from(document.images).map((image) => ({
          src: image.getAttribute('src'),
          loaded: image.complete && image.naturalWidth > 0,
          naturalWidth: image.naturalWidth,
        }));
        return {
          title: document.title,
          images,
          tables: document.querySelectorAll('table.data').length,
          rows: document.querySelectorAll('table.data tbody tr').length,
          tableRows: Array.from(document.querySelectorAll('table.data')).map((table) => table.tBodies[0]?.rows.length ?? 0),
          scripts: document.querySelectorAll('script').length,
          headings: Array.from(document.querySelectorAll('h2')).map((node) => node.textContent),
          hasScoreChart: Boolean(document.querySelector('svg.chart')),
          width: document.documentElement.scrollWidth,
        };
      });
      assertEqual(probe.scripts, 0, '页面不应加载任何脚本');
      assert(probe.images.length >= 3, `应有至少三张图，实际 ${probe.images.length}`);
      for (const image of probe.images) {
        assert(image.loaded, `图片应能相对加载：${image.src}`);
      }
      assert(probe.tables >= 2, `应有区域表与属性差异表两张表，实际 ${probe.tables}`);
      assert(
        probe.tableRows.length >= 2 && probe.tableRows.every((count) => count > 0),
        `区域表与属性差异表都应有数据行，实际 ${JSON.stringify(probe.tableRows)}`,
      );
      assert(probe.rows >= 1, '差异表应有数据行');
      assert(probe.headings.includes('属性差异'), '应有「属性差异」分区');
      assert(probe.hasScoreChart, '应渲染内联 SVG 分数曲线');
      assert(probe.width > 0, '页面应有内容宽度');
      assert(probe.headings.length >= 5, '应有多个分区标题');
      await page.setViewportSize({ width: 420, height: 900 });
      const narrow = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
      assert(narrow.scrollWidth <= narrow.innerWidth + 2, `窄屏不应横向溢出（${narrow.scrollWidth} > ${narrow.innerWidth}）`);

      // 自包含副本：file:// 打开时图片是 data URI，必须真实解码（naturalWidth > 0），
      // 不依赖同目录 PNG——这正是 DSH 预览器 / HTTP 场景需要的那份报告。
      assert(existsSync(report.inlineHtmlPath), '浏览器集应生成 report.inline.html');
      await page.goto(pathToFileURL(report.inlineHtmlPath).href, { waitUntil: 'load' });
      await page.waitForFunction(
        () => Array.from(document.images).every((image) => image.complete && image.naturalWidth > 0),
        undefined,
        { timeout: 10000 },
      ).catch(() => {});
      const inlineProbe = await page.evaluate(() => ({
        images: Array.from(document.images).map((image) => ({
          src: image.getAttribute('src') ?? '',
          loaded: image.complete && image.naturalWidth > 0,
          naturalWidth: image.naturalWidth,
        })),
        scripts: document.querySelectorAll('script').length,
        links: Array.from(document.querySelectorAll('a[href]')).map((node) => node.getAttribute('href')),
      }));
      assertEqual(inlineProbe.scripts, 0, 'inline 报告不应加载脚本');
      assert(inlineProbe.images.length >= 3, `inline 报告应有至少三张图，实际 ${inlineProbe.images.length}`);
      for (const image of inlineProbe.images) {
        assert(image.src.startsWith('data:image/'), `inline 报告图片应是 data URI：${image.src.slice(0, 40)}`);
        assert(image.loaded && image.naturalWidth > 0, 'inline 报告图片应能解码（naturalWidth > 0）');
      }
      assert(inlineProbe.links.every((href) => href.startsWith('#')), 'inline 报告不应有非锚点链接');
      await context.close();
    } finally {
      await launched.browser.close().catch(() => {});
    }
  });
}

// ---------------------------------------------------------------- 入口

console.log(`dsh-ui-restore selftest · 产物目录 ${baseDir}`);
if (withBrowser) console.log('模式：核心集 + 浏览器集（--browser）');
else console.log('模式：核心集（加 --browser 跑真实浏览器链路）');
console.log('');

await coreSuite();

if (withBrowser) {
  const config = {
    channels: ['chromium', 'chrome', 'msedge'],
    navigationTimeoutMs: 30000,
    settleMs: 250,
    tolerance: 24,
    locale: 'zh',
    freezeAnimations: true,
  };
  let available = true;
  let reason = '';
  try {
    const probe = await launchBrowser(config);
    await probe.browser.close();
  } catch (error) {
    available = false;
    reason = String(error.message).split('\n')[0];
  }
  if (!available) {
    skip('浏览器集（ui_capture / ui_diff / ui_probe / ui_report）', `没有可用浏览器：${reason}`);
  } else {
    await browserSuite(config);
  }
}

console.log('');
console.log(`结果：${passed} PASS / ${failed} FAIL / ${skipped} SKIP`);
if (results.some((entry) => entry.status === 'FAIL')) {
  console.log('失败用例：');
  for (const entry of results.filter((item) => item.status === 'FAIL')) console.log(`- ${entry.name}: ${entry.error}`);
}
console.log(`产物：${baseDir}`);
process.exit(failed > 0 ? 1 : 0);
