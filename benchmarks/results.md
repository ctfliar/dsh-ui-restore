# 小基准结果（smoke benchmark）

> 生成时间：2026-11-30T03:34:55.904Z
> 定位：**这是 smoke benchmark（冒烟级小基准），不是行业基准：夹具只有 6 个、页面刻意简化，只验证验收闭环在已知答案上判得准不准，不代表真实项目的视觉验收覆盖率。**

复跑：`node scripts/benchmark.mjs`（CI 在 golden e2e 之后跑同一条命令）。

## 汇总

| 指标 | 值 |
| --- | --- |
| 夹具数 | 6（预期 pass 4 / fail 2） |
| 准确率 | 6/6（100.0%） |
| 假通过（预期 fail → 实际 pass） | 0 |
| 假失败（预期 pass → 实际 fail） | 0 |
| diff 通过 / 探针通过 | 4/6 · 4/6 |
| 平均风格分 | 0.9347（pass 组 1.0000 / fail 组 0.8039） |
| 总耗时 | 12106ms（一次 launch 11442ms，浏览器 msedge） |
| 环境 | Node v24.18.0 · win32 x64 |

## 逐页结果

| 夹具 | 预期 | 实际 | diff score | 差异率 | 探针 | 风格分 | 耗时 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `01-dashboard` | pass | pass | 1.0000 | 0.0% | 17/17 | 1.0000 | 1929ms | ✅ 与预期一致 |
| `02-list` | pass | pass | 1.0000 | 0.0% | 23/23 | 1.0000 | 1810ms | ✅ 与预期一致 |
| `03-grid` | pass | pass | 1.0000 | 0.0% | 12/12 | 1.0000 | 1796ms | ✅ 与预期一致 |
| `04-form` | pass | pass | 1.0000 | 0.0% | 17/17 | 1.0000 | 1756ms | ✅ 与预期一致 |
| `05-color-fail` | fail | fail | 0.7529 | 24.7% | 12/17 | 0.6367 | 1748ms | ✅ 与预期一致 |
| `06-layout-fail` | fail | fail | 0.8621 | 13.8% | 20/22 · 缺失 1 | 0.9712 | 1749ms | ✅ 与预期一致 |

## 夹具说明

- `01-dashboard`（预期 pass）：design.png 由同一页同视口截图生成；纯色块整数布局，diff 与 ui-spec 探针应全部通过。
- `02-list`（预期 pass）：design.png 由同一页同视口截图生成；纯色块整数布局，diff 与 ui-spec 探针应全部通过。
- `03-grid`（预期 pass）：design.png 由同一页同视口截图生成；纯色块整数布局，diff 与 ui-spec 探针应全部通过。
- `04-form`（预期 pass）：design.png 由同一页同视口截图生成；纯色块整数布局，diff 与 ui-spec 探针应全部通过。
- `05-color-fail`（预期 fail）：variant 把顶栏、Logo、卡片色条、面板与主按钮改成红色/黄色系，design 与契约仍是原版；diff 与探针都应判 fail。
- `06-layout-fail`（预期 fail）：variant 加高工具栏（40→48）与行高（36→48）、放大行间距（8→12）并删除第 4 行（badge-idle 元素缺失），design 与契约仍是原版；diff 与探针都应判 fail。

## 产物

- 逐页截图 / 热力图 / 左右对照 / diff / probe 快照：`output/benchmark/20261130-113443`（`output/` 不入库）
- 机器可读结果：`benchmarks/results.json`

> 夹具页面刻意只用纯色块与整数像素布局，不用文本、阴影、渐变和外链字体，
> 以免不同机器的字体栅格化把「合格页」误判成 fail。

