# 失败案例：全站搜索框验收 77.29%（对齐错位 + 结果页 H5 变短）

- 日期：2026-12-03
- 状态：❌ failed（5 天后定位并修正，hb-shop-h5 改动未提交）
- 项目：newlili（新丽丽）· `hb-shop-h5`
- 档案：`h5-search-scene` · 合格线 97% · 375×812@1x
- 运行：`D:\work\project\newlili\output\ui-restore\h5-search-scene`（`bar-r1` / `report-r1` / `search-r1`）
- 一句话：搜索页其实没做错（属性 21/21 全过），77.29% 是**截图裁切起点错开 1px（画布内整体下移 1 行）+ 字体渲染**造成的；真正"变小"的是结果页 H5 搜索条，固定 440rpx（220px）没理由地套在小程序胶囊避让逻辑上。

## 目标与范围

- 对象：hb-shop-h5 全站搜索框组件 `src/components/search-scene-bar/index.vue`——场景下拉 + 关键词 + 搜索按钮，首页/本地生活还带扫码。
- 同一组件被 4 处复用，页面状态各不相同：

  | 宿主 | 扫码 | 宽度策略 | 说明 |
  | --- | --- | --- | --- |
  | 首页 `pages/home/components/HomeMainContent.vue` | 有 | 内容自适应 | 只读入口，带功能调整通知引导浮层 |
  | 本地生活 `pages/home/components/localLife/index.vue` | 有 | 城市区内容自适应（278px 变体，已确认） | 城市/定位区占位 |
  | 搜索页 `pages/search/index.vue` | 无 | 左右 21rpx → 条宽 354px | 设计稿对应的页面，进页自动聚焦 |
  | 结果页 `pages/search/result/index.vue` | 无 | **原固定 440rpx** | 小程序需避让胶囊，H5 无胶囊 |

- 本轮验收对象：设计稿「搜索页更新」= 搜索页搜索条 + 三种交互态。
- 合格线 97%；验收应覆盖「组件 + 各宿主页面状态」，而不是只截一张搜索页。

## 期望

- 搜索页搜索条像素还原 ≥ 97%，三种交互态（默认 / 面板 / 已选场景）逐态对齐；
- 共用组件在首页、本地生活、搜索页、结果页以及 H5/小程序两端都不出现「变短/遮挡」；
- 报告能在 DSH 预览器/HTTP 环境里打开，图片与判定可复核。

## 实际做了什么

- 从 `design.jpg` 裁出搜索条作设计源 `design-bar.png`（**355×37**，JPEG 画布）；
- 抓搜索页（375×812，H5 dev server）后裁出 355×37 截图，用 `ui_diff` 逐像素比对；
- 用 ui-spec（4 元素 / 21 属性 + box bbox）跑 `ui_probe`；
- 先出 `report-r1`（mode 冲突、无差异数据），再重跑 `bar-r1` 得到 77.29%。

## 输入与设计源

- Paper 文件「新优化修改」/ 画板「搜索页更新」（**OJ-0**），375×812，含三种状态：
  1. 默认（场景=全部，面板收起）；
  2. 场景面板展开（全部/自营专区/京东专区/脱贫专区/京东京造/本地生活）；
  3. 已选场景（场景=本地生活）。
- 设计源导出：
  - 整板：[`v1-design.jpg`](../assets/v1-design.jpg)（375×812，JPEG）；
  - 搜索条裁切：[`v1-design-bar.png`](../assets/v1-design-bar.png)（**355×37，JPEG 裁切画布**）；
  - 干净三态 PNG：[`v1-interaction-1-default.png`](../assets/v1-interaction-1-default.png)、[`v1-interaction-2-panel.png`](../assets/v1-interaction-2-panel.png)、[`v1-interaction-3-scene.png`](../assets/v1-interaction-3-scene.png)（Paper 导出，纯色边框 `#F23F3E`）。
- ui-spec：4 个元素 / 21 条属性，`.scene-bar__box` 带 `bbox: {width:354, height:36}`。设计值：

  | 元素 | 设计值 |
  | --- | --- |
  | `.scene-bar__box` | 高 36、边框 1px `#F23F3E`、圆角 6、白底 |
  | `.scene-bar__scene` | 12px / 500 / 行高 16 / `#333333` |
  | `.scene-bar__divider` | 1×20、`#DDDDDD` |
  | `.scene-bar__submit` | 13px / 行高 16 / 白字 / `#F23F3E` / 圆角 5 / padding 6×16 |

- **尺寸口径（关键）**：干净的 `interaction-1-default.png` 逐像素量到搜索条是 **354×36**（左边框 x=11、右边框 x=364、上边框 y=10、下边框 y=45）。`design-bar.png` 的 355×37 是裁切画布：元素左右边缘落在 0.5 和 354.5（宽 354），行 36 只有 `rgb(255,235,236)` ≈ 8% 抗锯齿。**355×37 不是元素尺寸。**

## 实际结果

| 项 | 结果 |
| --- | --- |
| 还原度 | **77.29%**（合格线 97.00%，`pass=false`） |
| 差异像素 | 2983 / 13135（22.71%） |
| 属性契约 | **21 / 21 全过**（0 fail、0 selectorMiss） |
| 风格分 | **0.8071**（只作证据；色板距离 0.2926 主要来自 JPEG 参考图的压缩噪声——参考内容色板 24% `#f33e3c` 混着 `#a55f61`/`#a26061` 等边框色阶） |
| 差异区域 | #1 整条 355×37 占 1543px（51.7%）；#2 关键词文字 613px；#3 按钮文字 291px；#4 按钮 280px；#5 场景文字 226px |
| 报告 | `report-r1` 先出过一份 **mode 冲突**报告：`ui_report` 收到 `mode=none`，与档案 `designSource=image` 冲突，被按档案记成 design，还原度 `—`；随后 `bar-r1` 才重跑出 77.29% |

- 搜索页搜索条实测（`bar-r1/probe.json`）：`.scene-bar__box` x=11 y=55 **354×36**；分隔线 x=67、20 高；按钮 x=302、58 宽——与设计同位置、同尺寸（≤0.5px）。**搜索页没有宽度缺陷。**
- 三图对照（设计 / 截图 / 差异）：

  ![设计裁切](../assets/v1-design-bar.png)

  ![截图](../assets/v1-bar-r1-shot.png)

  ![差异热力图](../assets/v1-bar-r1-diff.png)

  左右对照：[`v1-bar-r1-side-by-side.png`](../assets/v1-bar-r1-side-by-side.png)。差异图上能直接看到：红框上下边各错 1 行、文字整体下移并带字体渲染差。

## 根因

### 1. 主因：截图裁切与设计元素没对齐（下移 1px）

- `diff.json` 的 bbox：设计 `(0,0) 355×36`、截图 `(1,1) 354×36`——**截图里的搜索条整体下移 1px（水平方向差半像素）**。
- 逐像素复核：设计画布从元素上边框开始（边框在**行 0 / 行 35**，行 36 是 8% 抗锯齿）；截图画布在元素上方多带 1 行（行 0 是白底、边框在**行 1 / 行 36**）——两张 355×37 画布的裁切起点差 1 行，元素在截图里整体下移 1px。列方向差半像素（设计左框跨 0/1，截图在列 1）。
- 后果：整圈边框（差异区域 #1，1543px，占全部差异 51.7%）被判为差异，文字再整体下移 1px，字体抗锯齿差被放大 → 77.29%。
- 证据链自证：**属性 21/21 全过**。CSS 宽度、高度、圆角、颜色都对，说明不是样式错，是**取景/对齐错**。

### 2. 把裁切画布当成元素尺寸（355×37 口径）

- `design-bar.png` 是 JPEG 画布：355×37 含半像素与一行 8% 抗锯齿；元素真实是 354×36。
- 把 355×37 当契约，会让 diff 画布与元素天然错开（横向半像素、纵向一行抗锯齿），还容易把排查引向"宽度差 1px"这种伪缺陷——实际上搜索页 CSS 就是设计值（左右 21rpx → 354px）。

### 3. 真缺陷：结果页 H5 搜索条"无理由变短"

- `result/index.vue` 的 `.result-nav__bar` 固定 `width: 440rpx`（375 视口 = **220px**）。这段短款宽度是为**小程序右上角微信胶囊**留位（配合 `navBarMaxWidth` 胶囊反算）。
- H5/浏览器/DSH 预览**没有胶囊**，却照样吃 440rpx → 搜索框比整行短 101px，输入区只有 149px（整行时 250px）。用户看到的"搜索框变短"就是这里。
- 宽度对照（375×812）：

  | 页面/端 | 搜索条宽 | 输入区宽 | 来源 |
  | --- | --- | --- | --- |
  | 设计（搜索页） | 354 | 225 | `interaction-1-default.png`（t2 实测） |
  | 搜索页 H5 | 354 | —（未单独量） | probe rects |
  | 首页 H5 | 354 | 193（扫码占 32，比设计窄 32） | 既有功能，见 knownIssues |
  | 本地生活 H5 | 278 | 93 | 已确认的宿主变体 |
  | 结果页 H5（修复前） | **220**（440rpx） | **149** | `result/index.vue` |
  | 结果页 H5（修复后） | **321**（整行） | **250** | `375 - 24rpx×2(12×2) - 44rpx(22) - 16rpx(8)` |
  | 结果页小程序 | 440rpx + 胶囊 maxWidth | — | 保持 |

  修复 diff（+23/−1）见 [`v1-resultbar-h5-fill.diff`](../assets/v1-resultbar-h5-fill.diff)：H5 条件编译 `fill=true` → `.result-nav__bar--fill { flex:1; width:auto }`，小程序分支保持 `flex:none; width:440rpx`。

### 4. 验证方法：ui-spec 缺项 + knownIssues 当豁免

- ui-spec 只断言了 `.scene-bar__box` 的**宽高**（354×36），**没有位置（x/y）**；几何断言实现也只比 `bbox.width/height`（`lib/probe.js`），所以整体 1px 这种位移不可能被抓到。
- 缺输入区宽度（`scene-bar__input`）、缺扫码图标的存在/缺席断言、缺页面状态断言（首页浮层、结果页 H5/MP 分支）。`geometry: []` 容易被误读成"没有几何问题"——实际它**只收失败项**。
- knownIssues 被用来放行差异：档案第 3 条原文写「设计稿为 macOS PingFang SC 渲染，Windows 浏览器回退字体，文字区域像素差异属渲染环境差异……」——把文字像素差异预先豁免。仓库自己的规则是「`knownIssues`：只写产品确认过的。**写进去等于放行，别拿来凑合格。**」（`profiles/_schema.md`）。详见 [`v1-known-issues-waiver.md`](../assets/v1-known-issues-waiver.md)。
- 同一 run 的档案快照还不一致：`bar-r1/diff.json` 里只有 2 条 knownIssues，`meta.json`/报告写 3 条（字体那条只出现在 2026-12-08 重写后的 meta/报告里）——证据链本身不可复核。

### 5. 页面/状态错配（次因，不是 77.29% 的来源）

- 设计是**搜索页**（标题「搜索」、无扫码、无浮层）；run 目录里还留着一张**首页**截图：带「功能调整通知」红色引导浮层、盖住半个搜索条，右侧还有扫码图标（[`v1-report-r1-home.png`](../assets/v1-report-r1-home.png)）。
- 复盘时一度把「首页 vs 搜索页」当成主因。准确说法：本次 diff 抓的确实是搜索页（URL `.../m/pages/search/index`），页面错配没有直接造成 77.29%；它造成的是**证据混淆**——首页截图里的扫码/浮层差异正好被 knownIssues 解释掉，讨论就停在「已知差异」上，没继续追 1px 对齐。
- 结论：先对齐页面/状态，是避免这种混淆的前置条件，但仍要按元素 bbox 对齐才能抓到 1px。

### 6. 报告本身不可复核：mode 冲突 + 相对路径图片失效

- mode 冲突：`report-r1` 的报告头部写着「⚠ ui_report 收到 mode=none，与档案 designSource=image 冲突」，还原度 `—`、无差异区域——同一轮验收出现两份口径不同的报告。
- 图片失效：`report.html` 用同目录相对路径引图（`src="shot.png"`），在 DSH 预览器 / HTTP 静态服务下三张图全部加载失败（t1 复现：`naturalWidth=0`）；本地 `file://` 双击才正常。证据链在交付环境里直接断了。
- 后来 t1 的修复：默认多产出自包含 `report.inline.html`（图片 base64 内联），并对报告引用的图片做存在性/0 字节校验；用本 run 复验：HTTP 下 `report.html` 三图 `naturalWidth=0`，`report.inline.html` 三图 `naturalWidth=355`。

## 教训

1. **属性全过 ≠ 还原达标**：21/21 只说明 CSS 契约对；像素分靠对齐。
2. **1px 整体位移先查取景，不要改 CSS**：先看设计/截图元素的 bbox 起点是否一致，再决定是不是样式问题。
3. **设计源用纯净 PNG（Paper 交互态导出），不要用 JPEG 截图裁切**；要用裁切就必须记录裁切原点和画布与元素的关系。
4. **组件级契约必须含 bbox 宽高 + 位置**；只写宽高抓不到位移，`geometry: []` 也不能当"没问题"。
5. **同一组件的每个宿主页面状态都要单独验**：首页（扫码+浮层）、搜索页、结果页、H5/小程序分支的宽度策略都不同。
6. **knownIssues 只写产品确认项**，不要写"字体/渲染环境差异"这类无法证伪的豁免；像素差异要么修，要么把元素移出比较范围并写明原因。
7. **报告优先 inline**：预览器/HTTP 环境打开 `report.inline.html`；`report.html` 只用于本地同目录/归档。
8. **先对齐页面/状态再比像素**：搜索页设计稿不要拿首页截图对照。

## 检查清单（可直接复用）

| # | 检查项 | 为什么 | 怎么验 |
| --- | --- | --- | --- |
| 1 | 设计稿页面/状态与截图一致 | 首页带扫码+浮层，搜索页没有；错配会伪装成设计差异 | 报告「页面」URL、截图顶部导航与设计逐项对；三种交互态分别截 |
| 2 | 设计源是纯净 PNG 且量到元素 bbox | JPEG 裁切画布含半像素/抗锯齿，355×37 ≠ 元素 354×36 | 用 `interaction-*.png` 量边框行列；记录元素 bbox 与裁切原点 |
| 3 | ui-spec 含 bbox 宽高 **和位置** | 只比宽高抓不到 1px 位移 | `expect.bbox` + 截图按元素 bbox 对齐；比对 `rect.x/y` |
| 4 | ui-spec 覆盖输入区、按钮、扫码等状态元素 | 只验外框会漏掉"变短" | 给 `.scene-bar__input` 加宽度断言；扫码用 `visible`/存在性断言 |
| 5 | H5 与小程序分支分别验 | 同一组件两端宽度策略不同（胶囊 vs 无胶囊） | 条件编译双端构建 + 两端各截一张结果页 |
| 6 | 像素差异整体 1px 位移先查裁切 | 50%+ 差异可能只是取景错 | 看 diff.json `style.*.bbox`（x/y/宽/高）；裁切从元素左上角开始 |
| 7 | knownIssues 逐条复核 | 写进去等于放行 | 只保留产品确认项；渲染/字体类不放 |
| 8 | 报告在预览器/HTTP 下能看图 | 相对路径会失效 | 打开 `report.inline.html`；看 `warnings` 与 `meta.reportAssets` |

## 如何被修正

- **结果页 H5 变短（真缺陷）**：t2 改 `hb-shop-h5/src/pages/search/result/index.vue`（+23/−1）——H5 走 `result-nav__bar--fill` 整行铺满（321px），小程序保持 440rpx + 胶囊反算 `maxWidth`；用 uni 官方条件编译在 h5/mp-weixin 双上下文验证分支剥离正确。**未 commit**。
- **报告截图加载不了**：t1 让 `ui_report` 默认产出 `report.inline.html`（base64 内联），并新增图片资产存在性校验（缺失/0 字节 → warnings + 报告 Warnings 段 + `meta.reportAssets`）；用本 run 复现原 bug 并验证修复。
- **本案例**：把上述证据、根因、检查清单入库，INDEX 自动索引。
- **仍未做（下一轮验收前）**：用 `interaction-1-default.png` 按元素 bbox（354×36 @ x=11,y=10）重新裁切截图并重跑像素比对（预期区域 #1 消失，分数以重跑为准）；清理档案里的字体豁免条目；ui-spec 补输入区宽度与扫码存在性，并在验收时核对 `rect.x/y`（当前 bbox 断言只比宽高）；结果页修复后尚未做整页 97% 复验。

## 证据文件

| 文件 | 说明 |
| --- | --- |
| [`v1-design.jpg`](../assets/v1-design.jpg) | Paper 画板「搜索页更新」整板（375×812，三态） |
| [`v1-design-bar.png`](../assets/v1-design-bar.png) | 搜索条裁切画布 355×37（元素实为 354×36） |
| [`v1-interaction-1-default.png`](../assets/v1-interaction-1-default.png) | 干净 PNG：默认态（量得 354×36） |
| [`v1-interaction-2-panel.png`](../assets/v1-interaction-2-panel.png) | 干净 PNG：面板展开 |
| [`v1-interaction-3-scene.png`](../assets/v1-interaction-3-scene.png) | 干净 PNG：已选「本地生活」 |
| [`v1-bar-r1-shot.png`](../assets/v1-bar-r1-shot.png) | 77.29% 那次的截图（边框在行 1/36） |
| [`v1-bar-r1-diff.png`](../assets/v1-bar-r1-diff.png) | 差异热力图（边框+文字） |
| [`v1-bar-r1-side-by-side.png`](../assets/v1-bar-r1-side-by-side.png) | 设计/截图左右对照 |
| [`v1-report-r1-home.png`](../assets/v1-report-r1-home.png) | 首页截图：引导浮层 + 扫码（页面/状态错配证据） |
| [`v1-bar-r1-metrics.md`](../assets/v1-bar-r1-metrics.md) | 该 run 的分数、bbox、差异区域、属性探针完整数据 |
| [`v1-known-issues-waiver.md`](../assets/v1-known-issues-waiver.md) | knownIssues 豁免原文与快照不一致 |
| [`v1-resultbar-h5-fill.diff`](../assets/v1-resultbar-h5-fill.diff) | 结果页 H5 铺满修复 diff（+23/−1） |

原始 run（未入库，仅留路径）：`D:\work\project\newlili\output\ui-restore\h5-search-scene\{bar-r1, report-r1, search-r1}`；设计/截图 SHA-256 与运行时间见 [`v1-bar-r1-metrics.md`](../assets/v1-bar-r1-metrics.md)。
