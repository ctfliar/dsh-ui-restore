# 证据：h5-search-scene / bar-r1 验收指标（2026-12-03）

- 来源：`D:\work\project\newlili\output\ui-restore\h5-search-scene\bar-r1\{diff.json, probe.json, report.md, meta.json}`（2026-12-03 运行；report.md 于 2026-12-08 由修复后的 `ui_report` 重新渲染，判定与分数未变）
- 设计图 SHA-256：`39836ad8c7e349c6279a96177f5ffdb624722bbe346babe8716716d9a2a19912`
- 截图 SHA-256：`57f631c33f9886b9127b8ce83ccbbddf4dfccc7472966f9e6fcc2c17217c6acb`
- 报告：还原度 **77.29%**（合格线 97.00%），`pass=false`

## 判定与像素

| 项 | 值 |
| --- | --- |
| score | 0.7729（77.29%） |
| diffRatio | 0.2271 |
| 差异像素 / 总像素 | 2983 / 13135 |
| 差异画布 | 355×37（scale 1，无 sizeMismatch） |
| 像素容差 | 24 |
| 阈值来源 | profile:h5-search-scene.thresholds.score |

## 差异区域（diff.json）

| 编号 | X,Y | 宽×高 | 差异像素 | 面积占比 |
| --- | --- | --- | --- | --- |
| #1 | 0, 0 | 355×37 | 1543 | 11.75% |
| #2 | 67, 11 | 74×13 | 613 | 4.67% |
| #3 | 307, 11 | 28×14 | 291 | 2.22% |
| #4 | 292, 3 | 60×30 | 280 | 2.13% |
| #5 | 11, 12 | 25×12 | 226 | 1.72% |
| #6 | 57, 9 | 1×20 | 20 | 0.15% |

## 元素 bbox（diff.json style 段）

| 来源 | x, y | 宽×高 |
| --- | --- | --- |
| 设计（design-bar.png） | 0, 0 | 355×36 |
| 产出（bar-r1/shot.png） | 1, 1 | 354×36 |

> 干净 PNG（`interaction-1-default.png`）逐像素量到元素本身是 **354×36 @ x=11, y=10..45**；`design-bar.png` 的 355×37 是裁切画布（左右各半像素、行 36 仅约 8% 抗锯齿）。设计画布从元素上边框开始（边框在行 0/35），截图画布在元素上方多带 1 行（行 0 是白底、边框在行 1/36）——**元素在截图里整体下移 1px（两张画布裁切起点差 1 行）**。

## 属性契约（probe.json）

- 属性 checks：21 · pass 21 · fail 0；selectorMisses 0
- `geometry: []`（几何断言只收集失败项，空数组表示已声明项通过，不代表没检查）
- 实测矩形：`.scene-bar__box` x=11 y=55 354×36；`.scene-bar__divider` x=67 y=63 1×20；`.scene-bar__submit` x=302 y=59 58×28；`.scene-bar__scene` x=22 y=65 24×16

## 风格指标（只作证据，不参与判定）

- 风格分 0.8071；色板距离 0.2926、明度 Δ0.0067、饱和 Δ+0.1808、边缘密度 Δ0.0175、填充率 Δ0.0243

## 相关图片

- 设计整板：[v1-design.jpg](v1-design.jpg)
- 设计裁切：[v1-design-bar.png](v1-design-bar.png)
- 截图：[v1-bar-r1-shot.png](v1-bar-r1-shot.png)
- 差异热力图：[v1-bar-r1-diff.png](v1-bar-r1-diff.png)
- 左右对照：[v1-bar-r1-side-by-side.png](v1-bar-r1-side-by-side.png)
