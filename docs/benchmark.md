# 小基准（smoke benchmark）

`scripts/benchmark.mjs` 是一个**只有 6 页、自带标准答案**的小基准：它不测「页面做得好不好看」，
而是测**验收闭环判得准不准**——在已知该 pass 的页面上会不会误判 fail（假失败），在已知该 fail 的
页面上会不会放行（假通过），顺便记录像素差异分、风格分和耗时。

> **定位：这是 smoke benchmark，不是行业基准。** 夹具只有 6 个、页面刻意简化（纯色块、整数像素、
> 无文本/无阴影/无渐变/无外链），只能说明「闭环没有明显漏判或误判」，不代表真实项目的视觉验收
> 覆盖率，也不适合拿分数和别的工具横向比较。真实项目请以 `<run>/report.html` 的逐页证据为准。

| 层 | 命令 | 浏览器 | 作用 |
| --- | --- | --- | --- |
| 核心自测 | `node scripts/selftest.mjs` | 否 | PNG / 差异 / 契约 / 档案 / 报告纯逻辑回归 |
| 浏览器自测 | `node scripts/selftest.mjs --browser` | 是 | 本机真实浏览器链路 |
| 黄金 E2E | `node scripts/e2e.mjs` | 是 | 一次 launch 多视口 + 报告硬约束 |
| **小基准** | **`node scripts/benchmark.mjs`** | **是** | **6 页已知答案：accuracy / 假通过 / 假失败 / 风格分 / 耗时** |

## 1. 夹具结构

每个夹具是 `benchmarks/<id>/` 下的四个文件：

```text
benchmarks/01-dashboard/
  page.html      被测页面（file:// 打开，无脚本、无外链）
  design.png     设计稿（同页同视口截图，PNG）
  ui-spec.json   契约（getComputedStyle 逐属性对比）
  label.json     { "expected": "pass" | "fail", "reason": "..." }
```

| 夹具 | 预期 | 内容 | 主要检查点 |
| --- | --- | --- | --- |
| `01-dashboard` | pass | 顶栏 + 4 张统计卡片 + 面板色块 | 背景色、尺寸、1px 边框色 |
| `02-list` | pass | 工具栏 + 4 行列表（圆点 + 徽标） | 行宽高、间距、徽标配色 |
| `03-grid` | pass | 6 个色块 + 底部条 | flex 布局、gap、padding、色板 |
| `04-form` | pass | 表单卡片 + 3 行字段 + 提交块 | 卡片宽度、输入框边框、按钮尺寸 |
| `05-color-fail` | fail | `01` 的几何不变，顶栏/Logo/色条/面板/按钮**配色整体改写**；`design.png` 仍是 `01` 原版 | 预期 diff 与探针都判 fail |
| `06-layout-fail` | fail | `02` 的工具栏 40→48、行高 36→48、行距 8→12，并**删除第 4 行**（`badge-idle` 缺失）；`design.png` 仍是 `02` 原版 | 预期 diff 与探针都判 fail |

pass 组的 `design.png` 由**同一页、同一视口、同一 DPR** 的真实截图生成（本地生成结果与运行时截图
逐字节一致）；fail 组复用对应 pass 组的 `design.png`，所以「页面变了、设计稿没变」。

### 为什么页面里没有文字

不同平台/浏览器版本的字体栅格化会产生 1px 级抗锯齿差异，足以把「合格页」误判成 fail。为了让
这个基准在 Windows 本地与 Linux CI 上都能稳定复现，夹具只使用**纯色块 + 整数像素布局**，显式
`margin: 0`、固定宽高、固定 `gap`，不依赖字体、阴影、渐变、圆角或图片。要扩夹具时请沿用这个
约定，否则 pass 组很容易出现假失败。

## 2. 判定与指标口径

单页实际判定：

```text
actual = diff.pass && probe.summary.failed === 0 && probe.selectorMisses.length === 0
         ? "pass"
         : "fail"
```

- `diff`：`lib/diff.js`，设计稿与截图都按 `320×240 @1x` 对齐，`tolerance=24`、`threshold=0.01`
  （差异像素占比 ≤ 1% 才算像素级通过）；
- `probe`：`lib/probe.js` 契约模式，逐元素逐属性比较 `getComputedStyle`；有 selector 缺失直接算 fail；
- `style`：`lib/style.js` 风格分（色板/明度/饱和/边缘密度/填充率），**只作证据统计**，不参与判定。

汇总指标：

| 指标 | 定义 |
| --- | --- |
| accuracy | 实际判定与 `label.expected` 一致的夹具数 / 总数 |
| false-pass（假通过） | `label.expected = fail` 但实际 `pass`：放行了不合格页面，最危险 |
| false-fail（假失败） | `label.expected = pass` 但实际 `fail`：误伤合格页面 |
| 平均风格分 | 6 页 `compareStyleAnalyses(design, shot).score` 的平均值，另给 pass / fail 分组均值 |
| 耗时 | 进程总耗时 + 一次 launch 的 session 耗时；逐页捕获 + 探针耗时单独记录 |

## 3. 本地运行

### 3.1 前置

```bash
npm install
```

浏览器按 `executablePath → chromium → chrome → msedge` 顺序自动尝试（与 E2E 相同）。
Linux 建议 `npx playwright-core install --with-deps chromium`。

### 3.2 命令

```bash
node scripts/benchmark.mjs               # 判定不一致时退出码非 0（CI 用这条）
node scripts/benchmark.mjs --allow-fail  # 只报告不失败（本地调参/试验夹具用）
node scripts/benchmark.mjs --channels chrome,msedge
```

环境变量：

```bash
DSH_UI_RESTORE_CHANNELS=chrome,msedge node scripts/benchmark.mjs
DSH_UI_RESTORE_EXECUTABLE="/path/to/chrome" node scripts/benchmark.mjs
```

一次 `withBrowserSession` 启动浏览器，顺序执行 12 个任务（6 页 × capture + probe），脚本内部断言
**只 launch 一次**。任一夹具缺失 `page.html` / `design.png` / `ui-spec.json` / `label.json`、
label 非法、截图尺寸不符或判定与 label 不一致，都会以非 0 退出。

### 3.3 产物

| 路径 | 说明 |
| --- | --- |
| `benchmarks/results.md` | 人读结果（汇总 + 逐页表 + 夹具说明），每次运行覆盖 |
| `benchmarks/results.json` | 机器可读结果（环境、配置、summary、逐页 diff/probe/style 明细） |
| `output/benchmark/<时间戳>/` | 逐页 `*-shot.png`、`*-diff.png`、`*-side-by-side.png`、`*-diff.json`、`*-probe.json`；`output/` 已在 `.gitignore` |

预期输出（耗时视机器而定）：

```text
dsh-ui-restore 小基准（smoke benchmark）
夹具：6 个 · benchmarks
产物：output/benchmark/20261130-111424
浏览器 channel 顺序：chromium → chrome → msedge
定位：这是 smoke benchmark（冒烟级小基准），不是行业基准……

PASS  01-dashboard  预期 pass · 实际 pass · diff=1.0000 · 探针=17/17 · 风格=1.0000 · 1924ms
PASS  02-list  预期 pass · 实际 pass · diff=1.0000 · 探针=23/23 · 风格=1.0000 · 1896ms
PASS  03-grid  预期 pass · 实际 pass · diff=1.0000 · 探针=12/12 · 风格=1.0000 · 1874ms
PASS  04-form  预期 pass · 实际 pass · diff=1.0000 · 探针=17/17 · 风格=1.0000 · 1876ms
PASS  05-color-fail  预期 fail · 实际 fail · diff=0.7529 · 探针=12/17 · 风格=0.6367 · 1871ms
PASS  06-layout-fail  预期 fail · 实际 fail · diff=0.8621 · 探针=20/22（缺失 1） · 风格=0.9712 · 1842ms

准确率：6/6（100.0%）
假通过：0 · 假失败：0
平均风格分：0.9347（pass 组 1.0000 / fail 组 0.8039）
耗时：12969ms（一次 launch 12170ms · channel=msedge）
```

### 3.4 当前结果

最近一次本地运行：**6/6（accuracy 100%）、假通过 0、假失败 0**；逐页数据见
[`benchmarks/results.md`](../benchmarks/results.md)。结果文件带生成时间与浏览器 channel，
换机器/换浏览器后耗时和风格分会有小幅变化，准确率应保持 100%。

## 4. CI 集成

`.github/workflows/ci.yml` 的 `e2e` job 在 Golden E2E **之后**增加一步：

```yaml
- name: Smoke benchmark (6 labeled fixtures)
  run: node scripts/benchmark.mjs
```

`check` job 的语法检查同时 `node --check scripts/benchmark.mjs`。基准失败时：

1. 先看 job 日志里 `FAIL  <夹具>` 行与 `benchmark/results` 摘要；
2. 下载 `benchmark-results` artifact（`benchmarks/results.md|json` + `output/benchmark/` 截图与热力图）；
3. 常见原因是浏览器渲染差异（新增了文本/阴影/渐变）或夹具/契约改动后没有同步 `label.json`。

> `benchmarks/` 夹具不在 npm 包 `files` 白名单里：`npm install dsh-ui-restore` 之后只有
> `scripts/benchmark.mjs`，没有夹具可跑，请在仓库里运行（CI 也是检出仓库后跑）。

## 5. 维护夹具

### 5.1 更新 pass 夹具的 design.png

改了 `page.html` 之后必须用**同一页、同一视口**重新截图，否则 pass 组会立刻变成假失败。
临时脚本（用完删除，不要入库）：

```js
// tmp-regenerate-design.mjs
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { capturePage } from './lib/browser.js';

const dir = resolve(process.argv[2]); // 例如 benchmarks/01-dashboard
const spec = JSON.parse(readFileSync(resolve(dir, 'ui-spec.json'), 'utf8'));
await capturePage({
  config: { channels: ['chromium', 'chrome', 'msedge'], settleMs: 100, locale: 'zh', freezeAnimations: true },
  cwd: process.cwd(),
  url: pathToFileURL(resolve(dir, 'page.html')).href,
  width: spec.viewport.width,
  height: spec.viewport.height,
  dpr: spec.viewport.dpr ?? 1,
  path: resolve(dir, 'design.png'),
});
```

```bash
node tmp-regenerate-design.mjs benchmarks/01-dashboard
```

fail 夹具**不要**用上面的脚本：它的 `design.png` 必须保留原版，通常直接从对应 pass 夹具复制
（`05-color-fail` ← `01-dashboard`，`06-layout-fail` ← `02-list`）。

### 5.2 新增夹具 checklist

1. 新建 `benchmarks/<两位序号>-<说明>/`，包含四个文件；
2. `ui-spec.json` 显式声明 `viewport`（`width` / `height` / `dpr`），属性名用 `getComputedStyle` 驼峰写法；
3. pass 夹具先写 `page.html`，再用 5.1 的脚本生成 `design.png`，然后写 `label.json`；
4. fail 夹具复制一个 pass 夹具的 `design.png` 造变体，`label.reason` 写清「改了什么、为什么该 fail」；
5. 跑 `node scripts/benchmark.mjs`，确认 6/6（或新增后全对）且 `benchmarks/results.md` 已更新；
6. 再跑 `npm run selftest` 与（有浏览器时）`node scripts/e2e.mjs`，确认没有回归。

### 5.3 局限

- 样本小、页面简化：只能抓「闭环绕过了明显错误」这类回归，不衡量真实页面还原质量；
- 阈值固定（`tolerance=24`、`threshold=0.01`）：基准分数变化先怀疑渲染差异，再调阈值；
- fail 夹具只覆盖「配色漂移」与「尺寸/间距/元素缺失」两类，阴影、字体、响应式断点没有覆盖；
- 风格分只记录不判定，`06-layout-fail` 的布局改动对风格分影响很小（0.97），不要用风格分当门禁。
