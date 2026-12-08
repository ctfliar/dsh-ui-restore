# 使用 dsh-ui-restore

目标：把「前端 UI 还原」跑成一个可复现的闭环——画师按设计源实现，验收者用截图、像素差异、
样式/几何探针量化判定，最后产出一份能交给人的报告。

## 1. 快速开始

1. 按 `docs/INSTALL.md` 安装，重开会话；
2. 新会话的预设选 **「UI 还原-队长」**（`ui-restore`）；没有预设列表时用默认预设，直接按
   `skills/ui-restore/SKILL.md` 开工；
3. 在项目里建一份档案：`<工作区>/ui-restore-profiles/<id>.json`（示例见第 2 节）；
4. 要**无参考自主设计**（没有设计稿，让 agent 先设计再实现）：先让队长派 **「UI 还原-设计」**
   （`ui-restore-designer`）出设计包，并把档案 `design.mode` 写成 `"from-scratch"`（见 3.5 节）；
5. 告诉队长：要还原的页面/路由、项目档案 id、允许改动的目录。剩下按闭环推进。

最小验证（不需要浏览器）：

```bash
node scripts/selftest.mjs
```

## 2. 项目档案怎么写

档案是零依赖 JSON，只描述验收夹具；插件只读它，**不执行** rules 命令，也不连接任何服务。
完整字段见 `profiles/_schema.md`，下面是一份可直接改的完整示例：

```json
{
  "id": "orders-list",
  "label": "订单列表页",
  "baseUrl": "http://localhost:5173",
  "devices": [
    { "id": "desktop", "width": 1440, "height": 900, "dpr": 1 },
    { "id": "mobile", "width": 375, "height": 812, "dpr": 2 }
  ],
  "thresholds": { "score": 0.97, "maxRounds": 3 },
  "rules": [
    { "cwd": ".", "command": "npm run validate", "required": true },
    { "cwd": ".", "command": "npm run lint:styles", "required": false }
  ],
  "tokens": { "files": ["src/styles/tokens.css"], "prefix": "--" },
  "baseline": { "pages": ["src/views/orders/index.vue"] },
  "designSource": {
    "kind": "mcp",
    "mcpServer": "paper",
    "artboard": "订单列表 / 桌面档",
    "note": "从 Paper 直读生成 ui-spec；截图只做渲染兜底"
  },
  "design": {
    "mode": "reference",
    "brief": "",
    "styleRefs": [],
    "outputs": ["spec", "mock"]
  },
  "styleBaseline": "design/style-baseline.png",
  "api": {
    "source": "project",
    "env": "test",
    "enabled": true,
    "allow": ["http://127.0.0.1:8080"],
    "authEnv": "ORDERS_TEST_TOKEN"
  },
  "knownIssues": ["窄屏下分页器换行（产品已确认，不记缺陷）"],
  "notes": "dev server：npm run dev；页面地址：/orders"
}
```

无参考、要设计师自主设计时：`designSource.kind` 保持 `"none"`（不会同时有 Paper/设计图），把 `design` 段改成：

```json
{
  "design": {
    "mode": "from-scratch",
    "brief": "订单列表页：顶部筛选栏 + 高密度表格 + 批量操作，含 loading/empty/error",
    "styleRefs": ["src/views/dashboard/index.vue", "src/styles/tokens.css"],
    "outputs": ["spec", "mock"]
  }
}
```

要点：

- `devices[0]` 是截图/探针的缺省视口；移动端页面把手机档放第一位。
- `thresholds.score` 是还原度合格线；`ui_diff` 的默认允许差异率 = `1 - score`。判定阈值由插件锁死，
  调用参数不能覆盖（见 2B 节）。
  没有 profile 时使用缺省档案 `thresholds.score = 0.95`（即允许差异率 0.05）；0.4.x 及更早的无档案默认是
  0.01，升级后请按项目实际补 profile 或显式调高 `score`，不要依赖默认值。
- `rules[].required = true` 的命令由画师/接线者/验收者在各自会话里跑；规则不过不进截图环节。
- `designSource.kind` 只能是 `none` / `image` / `mcp`；非法值直接报错。
- `design.mode` 默认 `reference`（有设计源，或走无素材模式）；只有用户明确要求「没有设计稿，你来设计」
  时才写 `from-scratch`。`brief` 写页面目标与关键区块，`styleRefs` 只放可读路径/URL，
  `outputs` 取 `spec` / `mock`（可加 `paper`：表示用户同意由 Paper 出图，且会话里得有 Paper 写工具）。
  设计师的产出落 `<run>/design/`；**不得编造品牌色**，新增取值写进 `design.json` 的 `assumptions`。
- `styleBaseline` 是可选的风格基线图片路径（PNG/JPEG，相对工作区）。`ui_diff` **未传 `design`** 时，
  用它作为风格参考只算风格指标（style-only），不产生像素差异与 `pass`；路径非法/不存在时告警并忽略。
  有 `design` 时 `styleBaseline` 只记录不参与判定。
- `api` 是交给接线者与验收者的接线约定：`source` 取 `project` / `openapi` / `capture` / `none`，
  `env` 取 `test` / `prod-readonly`，`allow` 是允许访问的 host/path 前缀，`authEnv` 只写环境变量名。
  插件不联网、不读凭据；只做视觉还原时留默认值即可。
- 未知字段只告警、不报错，方便先跑通再补。

## 2B. 安全边界与判定可信

0.5.0 起，下面几条由插件代码强制，验收前先了解边界：

- **路径边界**：工具参数里的 `path` / `out` / `run` / `shot` / `design` / `diffPath` / `diffJson` / `probePath`
  必须是工作区内路径。相对路径按工作区解析；绝对路径指向工作区外、或用 `../` 跳出工作区会直接报错，
  **不读也不写**（不会把验收产物静默写到项目外）。设计图与截图建议统一放进 `<runRoot>/<页面>-r1/`。
  例外是**只读输入**：档案 profile JSON 与 `ui_probe` 的 `expected` JSON 可以由调用方提供工作区外路径，
  它们只被读取、不会被写回；输出路径仍受上述边界约束。
- **阈值锁死**：`ui_diff` 的 `threshold` / `tolerance` 调用参数只用于留证，不参与判定；判定阈值取档案
  `thresholds.score`（`threshold = 1 - score`），像素容差取插件配置 `tolerance`。调用参数若提供，
  会被忽略并在结果里返回 warning；`declared`（声明值）与 `effective`（生效值）同时写进
  `diff.json.thresholds` 与 `meta.json.thresholds`。`ui_report` 的合格线同理，记录在
  `meta.json.thresholds.report`。`pass` 语义不变：仍按档案阈值判定。
- **证据身份**：`diff.json.evidence` 与 `meta.json.evidence` 记录本次会话 cwd、会话 id（exec 可取时）、
  工具调用 id 与时间、design / shot 的 SHA-256；`report.md` 与 `report.html` 的夹具区会展开这些证据，
  以及阈值来源和「声明阈值（已忽略）」。谁在什么时间验了哪两张图，可追溯。
- **设计评审可验证（0.8.0）**：`design.mode = from-scratch` 时，`ui_report` 会读取
  `<run>/review/design-review.json`，校验 `verdict`（`pass` / `needs_revision` / `reject`）与
  `designHash` 是否等于当前 `<run>/design/` 设计包的哈希（算法见 `lib/review.js`），并把评审摘要
  写进工具返回与 `meta.json.review`；报告单列「设计评审」段，缺失/非法/哈希不匹配会显著标
  「设计评审无效」。但它仍然是**证据门，不是写代码的拦截器**：插件不会阻止画师提前动工，也不改变
  像素 `pass` 判定；队长必须在派实现前人工确认评审 `pass`。哈希一致只证明评审针对当前设计包
  （防伪造/防过期），**不等于评审正确**——评审质量仍要人看 findings。

## 3. 五种设计源

### 3.1 Paper 直读（主路径，不需要截图）

会话里能调用 Paper MCP 的只读工具时优先用它：

1. 按 `docs/paper-mcp.md` 挂好 Paper MCP；
2. `get_basic_info` 选 artboard（记 id/width/height）→ `get_children` 从 artboard 逐层 BFS
   采集节点（默认 `--max-depth 3`、`--max-nodes 200`）→ `get_computed_styles` 分批
   （每批 ≤ 50 个 nodeIds）取样式。`get_tree_summary` 只返回文本概览，**不用于取节点**；
3. 生成 `ui-spec.json`（可手工，或跑
   `node scripts/paper-to-ui-spec.mjs --file <fileId> --artboard <nodeId> --out ui-spec.json --max-depth 3 --url "$PAPER_MCP_URL"`）；
4. 验收用 `ui_probe({ profile, expected: "ui-spec.json", url, run })`。

注意：`get_tokens` 可能返回空数组（设计稿没用 token），不要假设有 token；除 `get_basic_info` 外，
其余 `get_*` 必须显式传 `fileId`（`get_basic_info` 可以空参调用）；写类工具在验收流程里禁用。详细步骤见
`skills/ui-restore/SKILL.md` 第 3A 节。

### 3.2 设计图

档案写 `designSource.kind = "image"`、`designSource.path = "design/orders.png"`。
验收用 `ui_diff({ design, shot, profile, run })` 做像素比对；`ui_probe` 审计模式补规范问题。
截图与设计图比例不一致时 `ui_diff` 会等比缩放，并在结果里标 `sizeMismatch`。

**支持格式（0.5.0 起）**：`ui_diff` 的 `design` / `shot` 输入与 `analyzeStyle` / `compareStyles`
按**文件头**识别 **PNG** 与 **JPEG**（`.jpg` / `.jpeg`），不看扩展名；两者可以混用
（如 JPEG 设计图 + PNG 截图）。**输出固定为 PNG**：`diff.png`、`side-by-side.png` 与
`ui_capture` 截图都不会因为输入是 JPEG 而变成 JPEG。证据里的图片尺寸也按文件头读取
（PNG 走 IHDR、JPEG 走 SOF 段），`diff.json.design.size` / `shot.size` 对 JPEG 同样可用。

JPEG 解码走 jpeg-js（纯 JS，随包依赖），支持单帧 8 位 baseline / progressive。
**不支持 WebP / GIF / BMP / TIFF / AVIF / HEIC / SVG**：遇到会在解码前直接报
「不支持 X 图片：dsh-ui-restore 只支持 PNG 与 JPEG」并提示先转换，不会静默按 PNG 处理，
也不会拿扩展名猜格式。

JPEG 的限制（写进验收报告，别当没发生）：

- **有损压缩噪声**：JPEG 设计图 vs 截图会带入压缩误差。同一页面 PNG 转 JPEG 实测：
  q92 基本无差、q85 约 0.02%、q75 约 0.15%（照片类内容误差更大）。
  合格线仍只取档案 `thresholds.score`、容差仍只取插件 `tolerance`——不要为了 JPEG 放宽参数
  （调用参数本来也会被忽略并告警）；差异区域出现零星小块时先看热力图确认是不是压缩噪声。
- **EXIF 方向**：带旋转/翻转信息的照片不会自动转正；设计图请先转正，或直接导出 PNG。
- **非常规 JPEG**：12 位精度、算术编码、多帧/动画、损坏文件会在读尺寸或解码阶段报错，
  请先用图片工具转成 8 位单帧 JPEG 或 PNG。CMYK 变体不保证颜色一致。
- **PNG 侧限制不变**：8 位、非隔行；16 位 / 隔行 PNG 请先转换。
- **风格指标**：JPEG 只是解码后的像素，风格分照常计算；有损误差会轻微拉低
  `style.score` 与 `paletteDistance`，判读时按 §3.2 的分档并结合 `style.notes`。

`ui_diff` 还会新增一份**风格证据** `style`（不影响像素判定）：

| 字段 | 含义 |
| --- | --- |
| `style.score` | 风格分 0~1：色板距离 0.55 + 明度差 0.10 + 饱和差 0.15 + 边缘密度差 0.10 + 填充率差 0.10，加权归一后取 `1 - penalty` |
| `style.deltas` | `paletteDistance` / `luma` / `sat` / `edgeDensity` / `fillRatio`；后四项为相对差 `\|a-b\| / max(a, b, floor)`，避免 0.007 级绝对差被权重压没 |
| `style.reference` / `style.output` | 两张图各自的风格分析：`background`（占比最高的背景色）、`palette`（全图前 8 主色，白底会占头部）、`contentPalette`（剔除背景后内容像素的前 16 色，用于色板比较）、`colorCount`、`meanLuma`、`meanSat`、`flatRatio`、`edgeDensity`、`fillRatio`、`bbox` |
| `style.notes` | 可读说明，带方向（偏亮/偏暗、偏艳/偏灰、边缘偏多/偏少、留白偏多/偏少） |

色板距离的口径（避免大面积白底稀释色相）：

- 先取占比最高的颜色为**背景色**，背景单独比较（背景 Lab 差 / 40，权重 0.35）；
- 剔除与背景相近的像素后，内容像素取前 16 主色（占比在内容主色内归一），在 **CIELAB** 空间做双向 EMD 质量匹配（权重 0.65）；ΔL 权重只有 0.2，突出色相/彩度；
- 距离超过 `maxMatchDistance` 的颜色对不匹配，剩余质量按「未匹配色质量」计入惩罚；因此红蓝互换、灰底换暖底不会被「最近色匹配」稀释。

风格分解读（只作证据，不是 pass 判据）：

| 风格分 | 含义 | 建议 |
| --- | --- | --- |
| ≥ 0.95 | 与参考风格很接近 | 仍按像素与探针判定 |
| 0.90–0.95 | 可用，存在轻微色板/明暗差异 | 看 `style.notes` 决定是否核对 |
| 0.80–0.90 | 风格差异明显 | 核对背景色、主色板与饱和度 |
| < 0.80 | 风格回归明显 | 优先查色板/灰度/纹理，不要只改像素细节 |

selftest 用真实资产回归校准这组阈值：v2 自比 ≥0.99、v1 vs v2 ≤0.90 且低于同版本跨页、
v2 灰度化 ≤0.85、v2 红蓝互换 ≤0.90。

风格指标只作证据：`pass` 仍只由 `diffRatio <= threshold` 决定，`style` 不参与判定，
也不改动既有字段；阈值与权重集中在 `lib/style.js` 的 `STYLE_CONSTANTS`。
完整的 `style` 会同时写进 `diff.json` 与 `meta.json`，`ui_report` 据此渲染「风格指标」段。
需要更快时可用 `ui_diff.style = false` 跳过风格指标（见 §3.2.2）；截图与像素 diff 不受影响。
需要脚本化复用时可直接调用纯函数 `analyzeStyle(imageBuffer)` / `compareStyles(refBuffer, outBuffer)`
（不启动浏览器；PNG/JPEG 统一走 `lib/image.js` 的 `decodeImage`，PNG 解码器与 JPEG 解码依赖见该模块头部说明）。

### 3.2.1 风格基线（无设计图时的 style-only）

没有设计图、但有一张「风格参考图」时，在档案里写：

```json
{ "styleBaseline": "design/style-baseline.png" }
```

然后省略 `design` 调用：

```json
{ "shot": "<run>/shot.png", "profile": "<档案 id>", "run": "<runRoot>/<页面>-r1" }
```

- `ui_diff` 用 `styleBaseline` 作为风格参考，只算 `style`（色板/明度/饱和/边缘/填充）；
  **不产生像素 `score` / `diffRatio` / 区域 / `pass`**，`diff.json` 标 `styleOnly: true`。
- 这是**风格证据**，不能当达标判定：还原度判定仍要有 `design`（或按 §3.4/§3.5 走探针与设计包）。
- `styleBaseline` 非法（工作区外、不存在、不是字符串）时：`ui_diff` 记 warning 并忽略；
  若同时没有 `design`，会报清晰错误，不会静默产出结论。
- 报告「夹具声明」会写风格基线路径 + SHA-256，并注明「仅作风格参考，不参与像素判定」。

### 3.2.2 风格指标开关（`ui_diff.style`，0.7.0）

风格指标默认计算，但可以在调用时显式关掉；它是**性能开关**，不是判定开关：

```json
{ "design": "<设计图 PNG/JPEG>", "shot": "<run>/shot.png", "profile": "<档案 id>", "run": "<runRoot>/<页面>-r1", "style": false }
```

- `style: true`（默认）：像素 diff + 风格指标都算，`diff.json` / `meta.json` 写 `style`，报告展示「风格指标」段。
- `style: false`：跳过 `analyzeStyle` / `compareStyleAnalyses`；`diff.json` / `meta.json` 不写 `style`，改标 `styleSkipped: true`。同一 run 目录复跑时会**清除上一轮遗留的 `style`**（`diff.json` 每次整文件覆盖，`meta.json` 合并时显式删除旧 `style`），报告不会把旧风格证据当成本轮。
- **不变**：截图、像素 diff、`score` / `diffRatio` / 差异区域 / `pass` 全部照旧。benchmark 用同页 style on/off 对照验证 `pass` / `score` 完全一致，两边准确率都是 6/6（见 `benchmarks/results.md`）。
- 省掉的只是风格分析这一段（本机 benchmark 合计约 37%，单机数字仅供参考），**不是截图或像素比对**。**不要为了性能关闭截图或像素比对**，也不要跳过 `ui_diff` 或放宽阈值。
- 非布尔值会告警并回退默认 `true`；没有 `design` 时 `style=false` 会直接报错——此时风格指标就是唯一产物，不能跳过（见 §3.2.1）。

### 3.3 线上 URL（把线上/参考页当基准）

没有设计图、但有可访问的线上页面或已验收的参考页时：

1. 用 `ui_capture` 截线上页/参考页，产物作为基准图；
2. 再截本地实现，`ui_diff` 对比基准图与实现图；
3. 档案用 `designSource.kind = "none"`，把参考 URL 写进 `baseline.pages`，并在报告里注明
   「本次以线上页为基准」。

注意：基准页与实现页要用**同一设备档、同一数据量、同一交互状态**（三同），否则差异里会混入
数据与状态噪声。

### 3.4 无素材

只有项目规范和现有页面时走无素材模式：

1. 规则门禁：跑档案 `rules` 里 `required` 的命令；
2. 基准页：挑「三同」基准页截一张，作为参照；
3. 审计探针：`ui_probe` 审计模式检查溢出、硬编码色、字号/间距分布、缺 alt、焦点、空态；
4. 规范契约：把设计规范写成 ui-spec（字号、主色、控件高度、圆角等），走契约模式；尺寸/重叠/裁剪类的硬指标用 `expect` 几何断言（见 §3.6）。

### 3.5 无参考：设计师自主设计（`design.mode = "from-scratch"`）

没有设计稿、也没有可对标的参考页，但用户明确要求「你来设计」时，用设计模式——
**先出设计包，再照着设计包实现与验收**。它和 3.4 无素材模式的区别：3.4 不产出新设计，
3.5 会产出一套自产的设计依据。

前提：用户明确同意自主设计，并且档案里写 `design.mode = "from-scratch"`（默认 `reference`，
谁都不许私自改成 `from-scratch` 来「补一个设计源」）。流程：

1. **队长派设计师**：「UI 还原-设计」（`ui-restore-designer`）。交接 `design` 段、页面范围、
   真实数据形态、风格参考与 run 目录。
2. **设计师先读项目风格**：`tokens.files` 的 token 文件、现有页面里的同类组件、品牌资产
   （logo/品牌色/字体）、`design.styleRefs` 给的参考。**颜色字号只能引用现成取值，不得编造品牌色**；
   确需新增就写进 `design.json` 的 `assumptions` 并在 `design.md` 标「待确认」。
3. **设计师产出设计包**，全部落 `<run>/design/`，不写进项目源码目录：

   | 产物 | 内容 |
   | --- | --- |
   | `design.json` | 风格档案：色彩、字号阶梯、间距刻度、圆角/阴影、组件清单、假设 |
   | `ui-spec.json` | 机器可读样式契约（selector + 属性期望值），schema 同插件 `schemas/ui-spec.schema.json` |
   | `mock.html` | 可截图的自包含静态 mock（单文件、内联样式、无外链、无脚本） |
   | `mock.png` | mock 整屏截图，视口与 DPR 和档案 `devices[0]` 一致 |
   | `design.md` | 人读版说明：页面结构、状态、交互、假设与未定项 |
   | `paper.png`（可选） | 用户同意 + 会话有 Paper 写工具时，由 Paper 出图的画板截图 |

   页面要连真实接口时，设计师另给一份数据契约（写进 `design.md` 或单独的 `api-requirements.json`）：
   需要哪些字段、动作与状态（loading / empty / error / 分页 / 重试）。只写需求，不编造接口路径与响应；
   接线者按这份契约接接口，接口来源仍以档案 `api` 段为准。

4. **验收者独立设计评审（必做门）**：画师动工前，验收者只读评审设计包——清单齐全、ui-spec 对
   `mock.html` 可执行且 `selectorMisses = 0`、loading/empty/error 有触发与表现、可访问性
   （对比度/焦点/标签/alt）、颜色字号来自 token 或 `assumptions` 已声明、示意数据自洽、
   `mock.png` 与 `devices[0]` 同视口且无横向溢出。先跑 `node scripts/review-hash.mjs --run <run>`
   拿到 `designHash`，再写 `<run>/review/design-review.json`（`verdict` + `designHash` +
   可选 `reviewer` + `findings[]`，最多 3 条关键项）。`verdict` 只允许 `pass` / `needs_revision` /
   `reject`：`pass` 才冻结设计并派画师，`needs_revision` 回设计师改一版后复审；需要用户取舍时写
   `reject` 并在 findings 说明，不要把流程用词 `blocked` 当成评审结论。
   **评审不通过不得开始实现**——不许边实现边改设计；评审者不得改设计包，只写评审产物。
   评审后设计包只要改了一个字节，`ui_report` 就会把评审标成「哈希不匹配/无效」，必须重新评审。
   模型没有图像输入时，评审用结构化证据（契约/审计/像素结构），并在结论里写明
   「图像未人眼复核」；有图像输入时再看 `mock.png`。哈希一致只防伪造/过期，**不等于评审正确**。
5. **确认后冻结设计**：评审 `pass` 即冻结；之后只改实现，不改设计包。要改风格必须显式说明并重新评审。
6. **画师实现**：`mock.png` 是像素基准，`ui-spec.json` 是属性契约；selector 映射由画师声明。
7. **验收者按同一套设计包判定**：`ui_diff({ design: "<run>/design/mock.png", shot })`、
   `ui_probe({ expected: "<run>/design/ui-spec.json" })`；报告「设计源」写「设计包（自产 mock）」。

Paper 出图是可选项：**用户明确同意 + 会话里有 Paper MCP 写工具**两条都满足才做，否则只出
`mock.html` + `mock.png` + `ui-spec.json`，并在报告里写清没有 Paper 出图。
Paper 写类工具在普通验收流程里仍然禁用（见 3.1），设计模式只是允许「新建设计产物」这一次写操作。

### 3.5.1 设计评审文件（designHash 绑定，0.8.0）

设计评审门不再只看「文件在不在」：评审文件必须绑定当前设计包。验收者先跑哈希脚本：

```bash
node scripts/review-hash.mjs --run output/ui-restore/run-20261130-101500
# 设计包: output/ui-restore/run-20261130-101500/design
# 文件数: 5
# designHash: 9f2c...（64 位十六进制）
# 评审文件: output/ui-restore/run-20261130-101500/review/design-review.json
```

再写 `<run>/review/design-review.json`：

```json
{
  "verdict": "pass",
  "designHash": "9f2c...（完整 64 位，来自上面命令，不要手写缩写）",
  "reviewer": {
    "sessionId": "<验收者会话 id>",
    "cwd": "D:/work/project/your-app",
    "at": "2026-11-30T10:15:00.000Z"
  },
  "findings": []
}
```

- 哈希覆盖 `design/` 内所有文件：按相对路径排序，拼接「路径 + 长度 + 字节」做 SHA-256；
  排除设计包顶层的 `review/`，不跟随符号链接，**不读取工作区外文件**。设计包改一个字节哈希就变。
- `ui_report` 发现该文件时校验 `verdict` / `designHash` / 可选 `reviewer`（`sessionId`、`cwd`、`at`），
  把评审摘要写进工具返回与 `meta.json.review`，并在 `report.md` / `report.html` 单列「设计评审」段
  （verdict、哈希一致/不匹配、reviewer、评审时间、参与哈希文件数）。
- **不改变 `pass` 语义**：评审无效只说明「设计评审门证据不成立」，不改变像素 `pass`/合格线；
  但队长不能把「像素 pass 但评审 invalid」的轮次当作设计评审通过。
- 没有 `<run>/review/design-review.json` 时报告不显示该段（向后兼容）。
- **哈希一致 ≠ 评审正确，只防伪造/过期**：它证明「这份评审写的就是当前设计包」，不证明评审结论对；
  评审质量仍要看 findings、契约执行与人工复核。

### 3.6 几何断言（ui-spec 的 `expect`，0.7.0）

契约模式除了逐属性比对 `getComputedStyle`，还可以在 `elements[].expect` 里声明几何断言。它们在页面上下文用真实布局计算（`getBoundingClientRect` + `getComputedStyle` + 祖先 `overflow`），**不截图也能抓住元素重叠、被裁剪、跑出视口、尺寸不符、不可见**这类布局问题。

| 字段 | 类型 | 检查内容 | 容差 / 判失败 |
| --- | --- | --- | --- |
| `bbox` | `{ width, height, tolerance? }` | `getBoundingClientRect()` 的宽高 | `width` / `height` 为非负数字（px），`tolerance` 缺省 `1`；任一方向偏差 > tolerance 判失败 |
| `withinViewport` | `true` | 元素矩形是否完整落在视口 `0,0–innerWidth,innerHeight` | 允许 0.5px 误差；任一边越界判失败 |
| `noOverlap` | 选择器字符串或非空字符串数组 | 与每个目标元素（`querySelector` 第一个匹配）的矩形是否相交 | 相交面积 > 0.01px² 判失败；目标选择器不存在也判失败 |
| `notClipped` | `true` | 是否被 `overflow: hidden/auto/scroll/clip/overlay` 的祖先裁剪 | 允许 0.5px 误差；任一裁剪祖先的可视区装不下元素就失败 |
| `visible` | `true` | `display` / `visibility` / 自身或祖先 `opacity` / 矩形面积 | `display:none`、`visibility:hidden/collapse`、`opacity<=0`、宽或高为 0 都判失败 |

- 所有字段可选；没声明的字段不检查，`expect` 整体缺省时逐属性检查语义完全不变。
- `expect` 进入 ui-spec 校验：未知字段、类型错误、`bbox` 缺宽高、`noOverlap` 为空等会在**起浏览器之前**直接报 `ui-spec 非法`，不会静默跳过。
- 示例（与 `examples/static-demo/ui-spec.json` 一致）：

```json
{
  "selector": ".sidebar",
  "label": "侧栏",
  "properties": { "width": "200px" },
  "expect": {
    "bbox": { "width": 200, "height": 900, "tolerance": 1 },
    "withinViewport": true,
    "visible": true
  }
}
```

失败格式：`ui_probe` 契约模式的返回体带一份几何摘要

```json
{
  "geometry": {
    "checked": 3,
    "failed": 1,
    "failures": [
      {
        "selector": ".sidebar",
        "label": "侧栏",
        "check": "bbox",
        "expected": "width 200px × height 900px（容差 ±1px）",
        "actual": "width 200px × height 860px",
        "reason": "高度 860px 与期望 900px 相差 -40px"
      }
    ]
  }
}
```

- `checked`：本次实际检查的几何项数量（`noOverlap` 每个目标各算一项；selector 缺失的元素不计）；`failed`：失败条数；`failures[]` 每项固定带 `selector` / `check` / `expected` / `actual` / `reason`，有 `label` 时一并带出。
- **完整证据**在 `<run>/probe.json` 的 `geometry[]`（只收失败项），每条结构同上；元素矩形另见 `rects`。
  `probe.json` 的 `geometry` 是**数组**，没有 `geometry.failed` 字段；`checked` / `failed` 计数只出现在 `ui_probe` 的工具返回摘要里。
- 几何结果**不进入** `checks` / `summary` / `selectorMisses`，也不改变 `ui_diff` 的 `pass`。它是独立证据：验收要单独看 `geometry.failed`（见 §5 判定硬门槛），findings 引用 `probe.json → geometry[i]`；`ui_report` 目前不单列几何段，不要把属性 summary 当成几何结论。

**和截图的边界（不要混用职责）**

| 想抓的问题 | 首选证据 | 说明 |
| --- | --- | --- |
| 元素重叠 / 被裁剪 / 跑出视口 / 尺寸不符 / 显隐 | 几何断言（`expect`） | 结构化、可重复、不用截图就能定位；截图只能「看出来」，难以稳定量化 |
| 颜色 / 字号 / 间距 / 圆角 / 显示属性 | 逐属性契约（`properties`） | `getComputedStyle` 精确比对，几何断言不替代 |
| 设计稿像素还原、字体渲染/字形差、图片裁切与质量、阴影、渐变、纹理、动效终态 | 截图 + `ui_diff` | 计算样式与几何都看不到最终渲染结果，必须靠截图/像素差异 |

**优先级不是替代**：能结构化（属性 + 几何）就先结构化，定位快、误报低；但**截图仍是视觉/渲染类的最终证据，不得为了省时间删减**。不要用「几何全过」代替「与设计稿一致」，也不要为了性能跳过截图或像素比对——`ui_diff` 的 `style=false` 只省风格指标（见 §3.2.2），截图与像素 diff 照跑。

## 4. 一轮闭环的动作序列

页面没有设计稿、走设计模式时，先在实现前加一个设计阶段（设计评审 `pass` 并冻结后再进下面的主表）：

| 步骤 | 谁 | 动作 | 产物 |
| --- | --- | --- | --- |
| D1 | 队长 | 确认 `design.mode = from-scratch`，派设计师（交接 brief / styleRefs / outputs / 页面范围） | 交接消息 |
| D2 | 设计师 | 读项目风格 → 写 `design.json` → 出 `mock.html`/`mock.png` → 抽 `ui-spec.json` → 写 `design.md` | `<run>/design/` 设计包 |
| D3 | 验收者 | 只读评审设计包：契约可执行、三态、可访问性、品牌色、数据自洽、mock 渲染；先跑 `review-hash`，再写评审 | `<run>/review/design-review.json`（verdict + designHash + reviewer + findings） |
| D4 | 画师 | 按 `mock.png`（像素）与 `ui-spec.json`（属性）实现，声明 selector 映射 | 页面代码 |
| D5 | 验收者 | `ui_diff` 对 `mock.png`、`ui_probe` 对 `ui-spec.json`，按「设计层 + 设计评审层」门槛判定 | verdict + 报告 |

设计包冻结后，按主表推进：

| 步骤 | 谁 | 动作 | 产物 |
| --- | --- | --- | --- |
| 0 | 画师 | 跑档案 `rules` 的 `required` 命令 | 命令输出 / 退出码 |
| 1 | 画师 | `ui_capture` 截当前实现 | `<run>/shot.png` |
| 2 | 验收者 | `ui_probe`：有 ui-spec 走契约（逐属性 + `expect` 几何断言），否则审计 | `<run>/probe.json`（几何失败另见 `geometry[]`） |
| 3 | 验收者 | 有设计源时 `ui_diff`（Paper 直读可省略） | `<run>/diff.json` + 热力图 |
| 4 | 验收者 | 按门槛判定：`pass` / `needs_revision` / `blocked` | findings |
| 5 | 画师 | 只修 inScope，不改期望值/阈值 | 新截图 |
| 6 | 验收者 | `ui_report` 生成报告 | `<run>/report.md` + `report.html` |

同一页面的所有轮次复用**同一个 run 目录**，分数历史会自动累积。复跑时 `diff.json` 整文件覆盖、
`meta.json` 浅合并：本次运行有的字段会覆盖旧值；`ui_diff.style=false` 会**清除上一轮的 `style`**
并改标 `styleSkipped: true`，反之 `style=true` 会清掉上一轮的 `styleSkipped`，因此 `meta.json`
始终描述本轮可展示的证据，报告不会回显旧风格指标。

页面要连真实接口时，视觉收敛后再加一个接线阶段：

| 步骤 | 谁 | 动作 | 产物 |
| --- | --- | --- | --- |
| A1 | 队长 | 交接档案 `api` 段、页面入口、inScope、测试环境与登录方式 | 交接消息 |
| A2 | 接线者 | 反推数据需求 → 找真实接口 → 在 inScope 内实现数据层与状态 | 代码 + `<run>/api-map.json` |
| A3 | 接线者 | 接口缺失 / 无测试环境 / 登录态不可用 → `blocked` 并列缺失清单 | blocked 说明 |
| A4 | 验收者 | 按「接口层」门槛判定；接线改了布局就回 Step 1 重截 | verdict |

接口层门槛：`api-map.json` 存在、页面没有 mock 假数据冒充、loading/empty/error/分页/重试覆盖、
请求入参与 api-map 一致；`api.env = prod-readonly` 时只允许 GET。

## 5. 阈值与轮次

- `score`：还原度（1 - 差异率）合格线，默认 0.95；`ui_diff` 的 `threshold = 1 - score`。
  阈值只从档案取：调用参数 `threshold` / `tolerance` 被忽略并告警，`declared` / `effective`
  见 `diff.json.thresholds`、`meta.json.thresholds`；容差来自插件配置 `tolerance`。
- 证据身份：`diff.json.evidence` / `meta.json.evidence` / 报告夹具区记录会话 cwd、会话 id、
  调用时间与 design / shot 的 SHA-256；判定与报告应引用这些字段。
- 风格分（`ui_diff` 的 `style.score`）只作证据，不进入合格线、不改变 `pass`。参考分档：≥0.95 很接近 /
  0.90–0.95 可用 / 0.80–0.90 差异明显 / <0.80 回归明显（见 §3.2）；用于发现「像素够像但风格不像」的回归。
- `maxRounds`：允许的最大轮次，默认 3；由队长执行，插件只透出。
- 判定硬门槛：合格线达标 + 探针 high 归零 + 几何断言无失败（`ui_probe` 返回体 `geometry.failed = 0`，或逐条写明可接受理由并留证）+ selector miss 已补齐/说明 + 高严重度差异区域逐项对照。
- 设计层门槛（仅 `design.mode = from-scratch`）：设计包齐全（`design.json` / `ui-spec.json` /
  `mock.png` / `design.md`）、实现与 `mock.png` 达标、mock 与实现同设备档、报告如实写「设计源 = 设计包」。
- 设计评审层（仅 `design.mode = from-scratch`）：`<run>/review/design-review.json` 存在、
  `verdict = pass`，且 `ui_report` 报告「设计评审」段显示**与当前设计包一致**
  （`meta.review.valid = true`）；评审 findings 已闭环；画师不得在评审通过前动工；
  报告写清评审结论与「图像是否人眼复核」。评审无效/哈希不匹配时，即使像素 `pass` 也不能视为设计评审通过。
- **评审门的边界**：`ui_report` 会校验 `designHash` 与 `verdict` 并把结果写进报告与
  `meta.json.review`，能发现「伪造的/过期的/针对旧设计包的」评审；但它**不阻止画师提前动工**，
  也**不判断评审质量**。哈希一致 ≠ 评审正确，只防伪造与过期。
- 收敛即停；连续两轮提升很小或超过 `maxRounds` 视为停滞，剩余差异分「必改 / 可接受 / 需产品确认」
  交人决策。

## 5B. 观测性、日志与 i18n

- **耗时**：`ui_capture` / `ui_diff` / `ui_probe` / `ui_report` 各自计时，写入
  `meta.json.timings`（`capture` / `diff` / `probe` / `report`，每条含 `ms` 与 `at`）；
  `diff.json` / `probe.json` 也带各自耗时。报告有独立「运行信息」段展示已有耗时。
  耗时只作观测，不参与 pass 判定。
- **日志**：插件挂载时若 `ctx.logger` 可用，会记录版本、locale、runRoot/profileDir、
  浏览器 channel 顺序或 `executablePath`；降级（未配置 executablePath、skills service 缺失）
  也会记录。`ctx.logger` 不可用或日志调用抛错时完全静默，不影响工具挂载。
- **i18n**：报告文案来自 `locale/zh.json` 与 `locale/en.json`，两语言 key 集合必须一致；
  `meta.title` / `meta.description` 供插件页展示（不声明 `meta.detail`，README 作为回退）。

## 5C. 基线管理（和上次比）

「设计图 diff」和「基线 diff」回答的是两个问题：

| 比什么 | 命令/工具 | 回答的问题 | 判定 |
| --- | --- | --- | --- |
| 设计图 vs 截图 | `ui_diff` / `ui_probe` | 像不像设计稿 / 契约 | 决定本轮还原是否 `pass` |
| 基线截图 vs 当前截图 | `scripts/baseline.mjs compare` | 有没有把上一版已经做对的地方改坏（回归） | 用建基线时冻结的合格线单独判定 |

基线不是设计稿的替代品，也不是档案里的 `styleBaseline`（那是风格参考图）；它只是一张
「上次验收通过的截图 + 元数据」，用来做回归对比。两者可以同时使用，报告会分别输出
「差异区域」与「基线对比」两段。

### 5C.1 命令

```bash
# 1) 首次验收通过后保存基线（可同时归档设计稿，便于追溯）
node scripts/baseline.mjs save \
  --name landing \
  --shot output/ui-restore/run-20261130-101500/shot.png \
  --run  output/ui-restore/run-20261130-101500 \
  --design output/ui-restore/run-20261130-101500/design.png \
  --note "首版验收通过"

# 2) 后续每轮截图与基线比（输出分数、pass/drift、热力图与左右对照）
node scripts/baseline.mjs compare \
  --name landing \
  --shot output/ui-restore/run-20261130-101500/shot-v2.png \
  --run  output/ui-restore/run-20261130-101500

# 3) 查看基线列表、最近分数与 compare 状态
node scripts/baseline.mjs list --run output/ui-restore/run-20261130-101500
```

`--cwd <dir>` 可指定工作区根目录（缺省 `process.cwd()`）。所有路径（run / shot / design）
都经过工作区边界校验，越界直接报错、不读写。

### 5C.2 产物与状态

```text
<run>/baseline/<id>/
  shot.png                  基线截图
  design.png                可选：save 时一并归档的设计稿
  meta.json                 基线元数据
  compare.json              最近一次 compare 结果
  compare-diff.png          差异热力图
  compare-side-by-side.png  基线 | 当前 左右对照
  history/<stamp>/          重新 save 时旧基线文件的副本
```

- `meta.json`：`name` / `createdAt` / `shotSha256` / `viewport` / `profileHash` / `note`，
  以及归档的 `design.path` / `design.sha256`、冻结的 `threshold` / `tolerance` 与 `history`。
  视口、档案哈希与合格线在 `save` 时从同一 run 的 `meta.json` 读取；`profileHash` 是档案内容
  规范化后的 SHA-256，用来确认基线与当前档案是同一套。
- `compare.json`：`score` / `pass` / `diffRatio` / `deltas`（较上次分数、视口、截图尺寸）/
  `createdAt` / `shotSha256` / `baselineShotSha256` / 差异区域 / 耗时。
- **不删除旧基线**：同一 `--name` 再次 `save` 时，旧文件先复制到 `history/<stamp>/`，再覆盖
  `shot.png` / `meta.json`。旧 `compare.json` 会保留但标成 `stale`（基线哈希已变），
  `list` 会提示，报告不会采信过期结果；重新 `compare` 即覆盖为最新结果。
- `compare` 退出码：`0` 通过，`2` 低于基线合格线（drift），`1` 参数/执行错误；便于接 CI。
- `ui_report` 读取同一 `<run>/baseline/*/compare.json`，在 Markdown 与 HTML 增加
  「基线对比」段（基线名 / 保存时间 / 对比时间 / 分数 / 是否通过）；没有可采信的对比结果时
  整段省略。

### 5C.3 什么时候更新基线

1. **首次验收通过**时保存；没有通过前不要建基线，否则会把缺陷固化成「正确」。
2. 普通迭代只 `compare`，不要为了让分数好看而更新基线；drift 先看热力图定位回归。
3. **有意改版 / 设计变更 / 产品确认差异可接受**后，再重新 `save` 覆盖基线，并在 `--note`
   写清原因（旧版本已自动归档，可追溯）。
4. 基线截图与当前截图建议同设备档、同 DPR；尺寸不同时 `compare` 会按基线画布等比对齐，
   并在 `sizeMismatch` / `deltas.shotSize` 里标出，不要把缩放差异当成真实回归。

## 5D. CI 导出：SARIF 与 JUnit（0.6.0）

`ui_report` 默认仍只写 `report.md` + `report.html`（外加自包含副本 `report.inline.html`，见 §6）。要接 CI，用可选参数 `formats` **追加**机器可读报告：

```json
{ "run": "output/ui-restore/run-20261130-101500", "formats": ["sarif", "junit"] }
```

产物与既有报告同目录：

| formats 项 | 产物 | 用途 |
| --- | --- | --- |
| `markdown`（默认） | `report.md` | 给人和 agent 引用；**始终生成** |
| `html`（默认） | `report.html` | 单文件、无 JS、无外链；**始终生成** |
| （始终附带） | `report.inline.html` | 自包含副本：图片 `data:image/*;base64` 内联；**始终生成**，供 DSH 预览器 / HTTP 场景，见 §6 |
| `sarif` | `report.sarif.json` | SARIF 2.1.0，接 GitHub code scanning 等静态分析入口 |
| `junit` | `report.junit.xml` | JUnit XML，接 CI 测试报告面板 |

- **默认行为不变**：不传 `formats` 时不会多出 `report.sarif.json` / `report.junit.xml`；
  `markdown` / `html` 是既有产物，始终生成，`formats` 只决定是否追加 CI 导出。
  自包含 `report.inline.html` 与图片资产校验不受 `formats` 影响，每次都会执行。
- `formats` 必须是数组；未知项（例如拼错的 `pdf`）直接报错，不会静默忽略。
- **SARIF**：`version: "2.1.0"`。每个失败的 probe 属性一条 `result`（`ruleId = ui-restore/probe-check`）、
  每个 `selectorMisses` 一条（`ui-restore/selector-miss`）、每个审计问题按 `kind` 一条
  （`ui-restore/audit-<kind>`，如 `ui-restore/audit-overflow`）；`high` 映射为 `error`，
  `medium` / `low` 映射为 `warning`。`locations` 优先用页面 URL（`file://` / `http(s)`），
  没有 URL 时退到截图或报告路径，选择器写进 `logicalLocations`。没有问题时 `results` 是空数组。
  为保持离线可读，不写 `$schema` 外链。
- **JUnit**：一个 `testsuite`，`name` 带 run id（默认取 run 目录名，如 `dsh-ui-restore run-20261130-101500`）。
  每个 probe 属性、`selectorMiss`、审计问题、diff 判定各一个 `testcase`；失败项给
  `<failure message="...">`，style-only 或没有 diff 分数时给 `<skipped>`。所有文本按 XML 实体转义。
- 这些导出只搬运既有证据，**不改变 `pass` / 阈值判定**，也不改变 `summary`；工具返回会多出
  `sarifPath` / `junitPath`（未请求时没有这两个字段）。请求时也会写进
  `meta.json.artifacts.reportSarif` / `reportJunit`。

### 5D.1 GitHub Code Scanning

先由验收步骤产出 `report.sarif.json`（`formats` 含 `sarif`），再上传：

```yaml
- name: Upload SARIF
  uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: output/ui-restore/run-20261130-101500/report.sarif.json
    category: dsh-ui-restore
```

结果会按 `ruleId` 归组展示。注意：`locations` 是**页面 URI**，不是仓库源码行；code scanning 会展示
规则、消息与所在页面，但不保证把某条样式差异映射到仓库里的具体行号。需要仓库行号时，应在业务侧
另外建立 selector → 源码位置的映射，不要指望视觉报告猜出来。

### 5D.2 JUnit 测试报告

```yaml
# 前提：验收步骤用 formats=["junit"]（或同时含 sarif）产出 report.junit.xml
- name: Publish UI restoration test report
  uses: mikepenz/action-junit-report@v4
  with:
    report_paths: output/ui-restore/run-20261130-101500/report.junit.xml
```

GitLab CI 可直接把文件放进 `artifacts:reports:junit`，其他 CI 用各自的 JUnit 插件或
`report.junit.xml` 归档即可。失败计数包含失败的 probe 属性、`selectorMiss`、审计问题与
diff 低于合格线四项；这些数字用于 CI 可视化，最终判定仍以报告正文与队长的 verdict 为准。

## 6. 怎么读 report.html

`ui_report` 每次产出两份 HTML，章节与判定完全一致，只是图片的取法不同：

| 文件 | 图片引用方式 | 适用场景 |
| --- | --- | --- |
| `report.html` | 同目录相对路径（`src="shot.png"`），图片单独存放 | 本地双击、和 run 目录一起归档；文件小、图片可单独复用 |
| `report.inline.html` | `data:image/*;base64` 内联，整份报告零文件依赖 | **DSH 预览器、HTTP 静态服务、把单个 HTML 转发给别人**等相对路径可能失效的场景 |

> h5-search-scene 复盘的教训：`report.html` 在 `file://` 下能加载图片，但在预览器/HTTP 里
> 换个 URL 前缀就只剩破图。现在默认多生成 `report.inline.html`，遇到「截图加载不了」先换成它。
> `report.html` 的行为不变（仍相对引用、仍不内联 base64），既有消费方不受影响。

报告写盘后还会**校验引用的图片资产**：解析 `report.md` / `report.html` 里的图片引用，
逐条检查报告目录下是否存在、是否 0 字节；缺失或空文件会写进

- 工具返回的 `warnings`（英文报告用英文告警）；
- `report.md` / `report.html` 的 Warnings 段（判定与分数不变，只是不能静默当没发生）；
- `meta.json → reportAssets`：`{ checked, missing, empty, html, markdown, inlineHtml, at }`，
  `missing` / `empty` 里的每项带 `ref`、`path`、`bytes` 与来源文件 `sources`。

`report.html` 是单文件、无 JavaScript、无外链，可直接双击打开：

| 区块 | 看什么 |
| --- | --- |
| 概览卡片 | 还原度、合格线、模式、轮次、问题计数 |
| 设计评审 | 评审 verdict、`designHash` 与当前设计包是否一致、reviewer（sessionId / cwd）、评审时间、参与哈希的文件数；没有评审文件时整段省略；无效评审会显著标红 |
| 运行信息 | capture / diff / probe / report 各段耗时（毫秒）与时间；只展示本次实际发生的段 |
| 分数曲线 | 每轮 score 的变化，是否在收敛 |
| 三图对照 | 设计图 / 截图 / 差异热力图（无设计源时显示占位说明）；`report.inline.html` 里是内联图，图注仍写原文件名 |
| 自包含副本 | `report.inline.html`：图片 base64 内联、无相对路径；预览器/HTTP 场景直接打开它 |
| 资产校验 | 引用图片缺失 / 0 字节时进 Warnings 段与 `meta.reportAssets`；出现告警先重新生成报告或补齐图片 |
| 风格指标 | 参考 vs 产出的风格分、色板距离（背景色 + 内容色板）、明度/饱和、边缘密度、填充率、背景与内容主色板、说明；没有 style 数据时整段省略 |
| 风格基线 | 档案 `styleBaseline` 的路径、SHA-256 与用途（仅风格参考，不参与像素判定） |
| 基线对比 | 基线名、保存 / 对比时间、分数与是否通过（来自 `<run>/baseline/*/compare.json`）；没有可采信的对比结果时整段省略 |
| 差异区域 | 按 severity → 面积排序的连通域，含坐标、尺寸、像素占比 |
| 属性差异 | 契约模式的逐属性 `expected / actual / delta / severity` 表；几何断言失败不在本表，见 `probe.json → geometry[]` |
| 探测发现 | 审计问题与字号/间距/颜色分布 |
| 修复清单 | 按优先级收敛到关键项 |
| 证据身份 | 会话 cwd / 会话 id / 调用 id 与时间 / design 与 shot 的 SHA-256 |
| 夹具声明 | 本次视口 / 档案设备档 / 差异画布、设计源、阈值声明值与来源（含「声明阈值（已忽略）」）、已知问题 |
| CI 导出（可选） | `report.sarif.json` / `report.junit.xml`，只有 `formats` 显式请求时生成；用法见 §5D |

审计运行没有 expected 时，报告会显式写「本次未做设计比对（审计运行）」，不要把它当成比过设计稿。

## 7. 常见问题

| 问题 | 处理 |
| --- | --- |
| 设计图是 JPEG，还能验收吗 | 能：`ui_diff` 与风格指标都支持 PNG 与 JPEG，可混用（JPEG 设计图 + PNG 截图）；输出仍是 PNG，证据里的尺寸与哈希照常记录 |
| 报「不支持 WebP/GIF 图片」 | 输入不是 PNG/JPEG（按文件头判定，不看扩展名）；先转成 PNG 或 JPEG 再重试，工具不会替你转码 |
| JPEG 设计图比对出现零星差异块 | JPEG 有损压缩的正常噪声（UI 截图 q85 约 0.02%、q75 约 0.15%，照片类内容更大）；看热力图确认没有成片差异，别为了它放宽阈值 |
| 截图尺寸和设计图不一样 | 正常；`ui_diff` 等比缩放并标 `sizeMismatch`。仍建议同设备档截图 |
| 工具报「超出工作区」 | 把设计图/截图/输出目录放进工作区（建议 run 目录）；工作区外的绝对路径会被拒绝，不会写盘 |
| 传 `threshold` / `tolerance` 想放宽判定 | 无效：参数被忽略并告警，`pass` 仍按档案阈值算；要改合格线只能改档案 `thresholds.score` 并写明谁批准 |
| 报告里出现「声明阈值（已忽略）」 | 有人用调用参数尝试覆盖阈值；以「阈值来源」和生效值为准，不要引用声明值下结论 |
| 设计评审没 pass 就开始实现 | 插件不阻止画师动工（证据门，不是拦截器）；队长必须在派画师前人工确认 `<run>/review/design-review.json` 的 `verdict = pass`，并用 `ui_report` 报告确认评审段显示「与当前设计包一致」 |
| 报告「设计评审」段显示无效 / 哈希不匹配 | 评审记录绑定的是旧设计包：重新跑 `node scripts/review-hash.mjs --run <run>`，用新 `designHash` 重写评审文件（必要时重新评审）。不要手写一个能对上的哈希来「修好」它 |
| 报告里没有「设计评审」段 | 没有 `<run>/review/design-review.json`，或没有给 `ui_report` 传 `run`；有评审文件时该段才会出现 |
| 证据里的哈希/会话 id 对不上 | 图被换过或不是同一会话验的；重新截图并重跑 `ui_diff`，不要把旧报告当本轮证据 |
| 差异区域很碎 | 页面有整体位移（padding 改动等）时会出现多条细区域；按面积与 severity 排序看 |
| 风格分低但像素还原度很高 | 风格指标只提示色板/明暗/纹理差异（如参考图有渐变、阴影、纹理，被像素容差吸收），不改变判定；按 `style.notes` 的方向核对对应属性 |
| 几何断言失败，但 `summary.failed` 是 0 | 正常：几何是独立证据，不混进属性 summary。看 `ui_probe` 返回体 `geometry.failed` 或 `probe.json → geometry[]`，逐条修或在 findings 写明可接受理由 |
| 为了快，只跑探针、省掉截图行不行 | 不行。几何 + 属性只覆盖布局与计算样式；像素还原、字体渲染、图片裁切、阴影/纹理、动效终态仍以截图 + `ui_diff` 为最终证据，不得为省时间删减 |
| `ui_diff` 关掉 `style` 能快多少，会影响准确率吗 | `style: false` 只跳过风格分析（本机 benchmark 合计约 37%），`pass` / `score` / 准确率不变；它不关截图，也不跳过像素 diff |
| 基线和设计图 diff 有什么区别 | 设计图 diff 判断「像不像设计」，决定本轮 pass；基线 diff 判断「有没有回归」，用建基线时冻结的合格线单独判定。两者可同时存在，报告分两段输出（见 §5C） |
| `baseline compare` 退出码是 2 | 分数低于基线合格线（drift）：先看 `compare-diff.png` 定位回归；确认是有意改版后再重新 `save`，不要为了退出码 0 而放宽合格线 |
| 重新 `save` 后报告里没有基线段 | 基线已被更新，旧 `compare.json` 被判为 stale 并忽略；重新跑一次 `baseline compare` 即可 |
| 基线目录会被删除吗 | 不会。同一 id 重新 `save` 只把旧文件复制到 `history/<stamp>/` 再覆盖当前文件；清理历史由人决定 |
| 怎么把报告接进 CI | 调 `ui_report` 时传 `formats: ["sarif", "junit"]`，生成 `report.sarif.json`（Code Scanning）与 `report.junit.xml`（测试报告）；默认不生成，见 §5D |
| 传了 `formats` 却没看到 SARIF/JUnit | 检查数组里是否写成 `sarif` / `junit`（拼错会直接报错）；只请求 `sarif` 时不会生成 JUnit，反之亦然 |
| `selectorMisses` 不为 0 | 让画师更新 selector 或给映射说明，不要留给验收者猜 |
| 有 Paper 但不知道选哪个 artboard | `get_basic_info` 列出 `artboards`；按名称/宽高选，记录 id |
| 没有设计稿，能不能直接开做 | 用户要求自主设计时走设计模式（3.5）：先出设计包再实现；只是不需要新设计时走 3.4 无素材，别自己画完顺手当设计源 |
| Paper 的 `get_tokens` 返回 `[]` | 正常；只写节点级样式，不要因此改走截图 |
| 浏览器起不来（`spawn EPERM`） | 受限沙箱禁止起子进程；换非受限会话，或只跑核心集自测 |
| 报告图片打不开 | 先打开同目录的 `report.inline.html`（图片已 base64 内联，不依赖同目录文件）；仍破图就看 Warnings 段 / `meta.json.reportAssets`，确认图片是否缺失或 0 字节后重新生成报告 |
| 预览器 / HTTP 里打开 `report.html` 图片不显示 | 预览器换了 URL 前缀，相对路径失效。用 `ui_report` 同目录产出的 `report.inline.html`，它是自包含的；`report.html` 保持相对路径不变 |

更多：安装与排错见 `docs/INSTALL.md`；设计源细节见 `docs/paper-mcp.md`、`docs/design-sources.md`。
