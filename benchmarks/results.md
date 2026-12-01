# 小基准结果（smoke benchmark）

> 生成时间：2026-12-01T13:27:05.070Z
> 定位：**这是 smoke benchmark（冒烟级小基准），不是行业基准：夹具 12 个、页面刻意简化，只验证验收闭环在已知答案上判得准不准，不代表真实项目的视觉验收覆盖率。**

复跑：`node scripts/benchmark.mjs`（CI 在 golden e2e 之后跑同一条命令）。

## 汇总

| 指标 | 值 |
| --- | --- |
| 夹具数 | 12（预期 pass 7 / fail 5） |
| 准确率 | 12/12（100.0%） |
| 假通过（预期 fail → 实际 pass） | 0 |
| 假失败（预期 pass → 实际 fail） | 0 |
| diff 通过 / 探针通过 | 7/12 · 7/12 |
| 平均风格分 | 0.9331（pass 组 1.0000 / fail 组 0.8394） |
| style on/off 耗时 | on 439.82ms · off 245.89ms（省 44.1%） |
| 总耗时 | 24739ms（一次 launch 22200ms，浏览器 msedge） |
| 环境 | Node v24.18.0 · win32 x64 |

## 逐页结果

| 夹具 | 预期 | 实际 | diff score | 差异率 | 探针 | 风格分 | 耗时 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `01-dashboard` | pass | pass | 1.0000 | 0.0% | 17/17 | 1.0000 | 1977ms | ✅ 与预期一致 |
| `02-list` | pass | pass | 1.0000 | 0.0% | 23/23 | 1.0000 | 1806ms | ✅ 与预期一致 |
| `03-grid` | pass | pass | 1.0000 | 0.0% | 12/12 | 1.0000 | 1806ms | ✅ 与预期一致 |
| `04-form` | pass | pass | 1.0000 | 0.0% | 17/17 | 1.0000 | 1770ms | ✅ 与预期一致 |
| `05-color-fail` | fail | fail | 0.7529 | 24.7% | 12/17 | 0.6367 | 1766ms | ✅ 与预期一致 |
| `06-layout-fail` | fail | fail | 0.8621 | 13.8% | 20/22 · 缺失 1 | 0.9712 | 1754ms | ✅ 与预期一致 |
| `07-nav-shell` | pass | pass | 1.0000 | 0.0% | 26/26 | 1.0000 | 1784ms | ✅ 与预期一致 |
| `08-table` | pass | pass | 1.0000 | 0.0% | 27/27 | 1.0000 | 1750ms | ✅ 与预期一致 |
| `09-modal-form` | pass | pass | 1.0000 | 0.0% | 29/29 | 1.0000 | 1775ms | ✅ 与预期一致 |
| `10-nav-spacing-fail` | fail | fail | 0.9276 | 7.2% | 19/26 | 0.9923 | 1810ms | ✅ 与预期一致 |
| `11-table-missing-fail` | fail | fail | 0.8822 | 11.8% | 23/26 · 缺失 1 | 0.9254 | 1801ms | ✅ 与预期一致 |
| `12-modal-color-fail` | fail | fail | 0.6066 | 39.3% | 23/29 | 0.6716 | 1752ms | ✅ 与预期一致 |

## 风格指标开关（style on/off）

> 单机一次运行估算（同一进程内重复取中位数），不是统计基准；数字随机器负载波动，只用于证明 style=false 确实省时且不改变 pass/score/准确率。
> 每条路径重复 3 次取中位数；style=on = 像素 diff + 风格指标，style=off = 只跑像素 diff。

| 夹具 | style=on | style=off | 其中风格指标 | 省时 | pass/score 一致 |
| --- | --- | --- | --- | --- | --- |
| `01-dashboard` | 51.28ms | 39.78ms | 31.35ms | 22.4% | ✅ 一致 |
| `02-list` | 41.52ms | 15.86ms | 24.13ms | 61.8% | ✅ 一致 |
| `03-grid` | 42.84ms | 17.19ms | 26.84ms | 59.9% | ✅ 一致 |
| `04-form` | 35.22ms | 19.14ms | 18.58ms | 45.7% | ✅ 一致 |
| `05-color-fail` | 43.32ms | 22.07ms | 15.70ms | 49.1% | ✅ 一致 |
| `06-layout-fail` | 30.84ms | 23.77ms | 13.24ms | 22.9% | ✅ 一致 |
| `07-nav-shell` | 34.57ms | 17.50ms | 17.52ms | 49.4% | ✅ 一致 |
| `08-table` | 31.92ms | 16.42ms | 14.39ms | 48.6% | ✅ 一致 |
| `09-modal-form` | 31.34ms | 17.46ms | 14.76ms | 44.3% | ✅ 一致 |
| `10-nav-spacing-fail` | 29.94ms | 18.32ms | 13.55ms | 38.8% | ✅ 一致 |
| `11-table-missing-fail` | 32.03ms | 19.57ms | 13.79ms | 38.9% | ✅ 一致 |
| `12-modal-color-fail` | 35.00ms | 18.81ms | 15.44ms | 46.3% | ✅ 一致 |
| **合计** | **439.82ms** | **245.89ms** | **219.29ms** | **44.1%** | **✅ 全部一致** |

- 准确率：style=on 12/12（100.0%） · style=off 12/12（100.0%）；假通过 0→0，假失败 0→0；判定与准确率不变。

## 夹具说明

- `01-dashboard`（预期 pass）：design.png 由同一页同视口截图生成；纯色块整数布局，diff 与 ui-spec 探针应全部通过。
- `02-list`（预期 pass）：design.png 由同一页同视口截图生成；纯色块整数布局，diff 与 ui-spec 探针应全部通过。
- `03-grid`（预期 pass）：design.png 由同一页同视口截图生成；纯色块整数布局，diff 与 ui-spec 探针应全部通过。
- `04-form`（预期 pass）：design.png 由同一页同视口截图生成；纯色块整数布局，diff 与 ui-spec 探针应全部通过。
- `05-color-fail`（预期 fail）：variant 把顶栏、Logo、卡片色条、面板与主按钮改成红色/黄色系，design 与契约仍是原版；diff 与探针都应判 fail。
- `06-layout-fail`（预期 fail）：variant 加高工具栏（40→48）与行高（36→48）、放大行间距（8→12）并删除第 4 行（badge-idle 元素缺失），design 与契约仍是原版；diff 与探针都应判 fail。
- `07-nav-shell`（预期 pass）：导航 + 空态布局：design.png 由同一页同视口截图生成；纯色块整数布局，diff 与 ui-spec 探针应全部通过。
- `08-table`（预期 pass）：表格布局：design.png 由同一页同视口截图生成；纯色块整数布局，diff 与 ui-spec 探针应全部通过。
- `09-modal-form`（预期 pass）：弹窗 + 表单校验态：design.png 由同一页同视口截图生成；纯色块整数布局，diff 与 ui-spec 探针应全部通过。
- `10-nav-spacing-fail`（预期 fail）：variant 把侧栏/内容内边距 12→16、导航项高度 24→28、导航项间距 8→12、空态卡片 224×176→216×152，design 与契约仍是原版；diff 与探针都应判 fail。
- `11-table-missing-fail`（预期 fail）：variant 收窄名称列（88→72）、加高行高（43→47）、压低表头（36→32）并删除第 4 行（cell-status.idle 元素缺失），design 与契约仍是原版；diff 与探针都应判 fail。
- `12-modal-color-fail`（预期 fail）：variant 把遮罩（#0f172a→#7f1d1d）、弹窗标题栏、校验错误边框/说明（#dc2626→#f97316）、错误徽标和提交按钮改成红黄系，design 与契约仍是原版；diff 与探针都应判 fail。

## 产物

- 逐页截图 / 热力图 / 左右对照 / diff / probe 快照：`output/benchmark/20261201-212640`（`output/` 不入库）
- 机器可读结果：`benchmarks/results.json`

> 夹具页面刻意只用纯色块与整数像素布局，不用文本、阴影、渐变和外链字体，
> 以免不同机器的字体栅格化把「合格页」误判成 fail。

