# 项目：newlili（新丽丽）

- 工作区：`D:\work\project\newlili`
- 产物目录：`D:\work\project\newlili\output\ui-restore\`
- 案例目录：`D:\work\project\deepseek-harness-first-agent\dsh-ui-restore\docs\knowledge\projects\newlili\`
  （**物理在插件仓库**；newlili 下不建任何插件入口，任务结束后由队长按「UI 记一下」回写）
- 当前状态：已有 1 条失败案例（h5-search-scene），结果页 H5 修复待运行时复验

## 输入

| 项 | 内容 |
| --- | --- |
| 设计源 | Paper 文件「新优化修改」→ 画板「搜索页更新 (OJ-0)」；搜索页三态 |
| 页面范围 | hb-shop-h5 全站搜索框：首页 / 搜索页 `/pages/search/index` / 结果页 `/pages/search/result/index` |
| 品牌/设计系统 | 主色 `#F23F3E`；搜索条 354×36（元素）、圆角 6、输入区 225（设计） |

## 案例索引

| 日期 | 案例 | 状态 | 一句话 |
| --- | --- | --- | --- |
| 2026-12-03 | [h5-search-scene 搜索框](cases/2026-12-03-h5-search-scene-failed.md) | ❌ failed | 77.29%；主因截图裁切错位 1px + 字体；结果页 H5 固定 220px 是真缺陷 |

## 资产

`assets/`：`v1-*` 12 个证据（设计/截图/差异/对照/三态/报告 + 指标、豁免、修复 diff）。
