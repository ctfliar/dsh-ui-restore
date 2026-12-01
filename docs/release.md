# 发布（tag → GitHub Actions → npm）

0.8.0 起，正式发布走 **git tag 触发的 GitHub Actions 工作流**：`.github/workflows/release.yml`。
本地 `scripts/release.mjs` 保留为预检 / 应急工具。**同一版本重复触发是安全的**：CI 发布前会检查
npm 上是否已有该版本，已发布则输出「已发布，跳过」并以成功结束；未配置 `NPM_TOKEN` 时只 warning
并跳过发布（见第 5–7 节）。

## 1. 两条发布路径

| 路径 | 入口 | 做什么 | 适用 |
| --- | --- | --- | --- |
| CI 发布（推荐） | push `v*` tag → `.github/workflows/release.yml` | 校验 tag 与版本一致 → 检查 npm 是否已有该版本 → lint/语法 → selftest → `npm pack --dry-run` → `npm publish --provenance --access public`；**已发布 / 无 `NPM_TOKEN` 时安全跳过（exit 0）** | 正式版本；需要 npm provenance |
| 本地发布（预检/应急） | `npm run release:dry` / `npm run release:patch` / `release:minor` → `scripts/release.mjs` | 检查工作区、版本、engines、npm 登录态；`--apply` 时 `npm version` + `npm publish`，**不 push 远端** | 没配 CI、或 CI 不可用时的应急发布；不产生 provenance；发布后推 tag 也安全（CI 幂等跳过） |

CI 发布不会改 `package.json` 版本、不会创建 tag：**版本号和 tag 必须由发布者在本地先准备好并 push**。
本地脚本会改版本并打 tag，但不会 push；之后把 tag push 到远端会再触发一次 CI，CI 检测到该版本
已在 npm 上后安全跳过（幂等），不会红。推荐流程仍是二选一：

- 用 `npm run release:dry` 做预检（工作区、版本、engines、npm 登录态）；
- 手动 bump 版本 / 更新 `CHANGELOG.md`（发布者职责）并提交；
- 打 tag 并 push，交给 CI 发布。

## 2. 前置条件

- GitHub 仓库为**公开仓库**（npm provenance 目前只支持公开仓库 + 公开包）。
- npm 账号对 `dsh-ui-restore` 有发布权限；包名未被他人占用。
- CI 发布需要配置 `NPM_TOKEN`（第 3 节）；未配置时工作流只 warning 并跳过发布，按第 7 节手动发布。
- 仓库可访问 Actions；`release.yml` 在默认分支上存在（`workflow_dispatch` 只读取默认分支的工作流文件）。
- `package-lock.json` 已提交（CI 统一 `npm ci`）。
- 发布版本的 `package.json` 已提交，且与 tag 完全一致（`v0.8.0` ↔ `0.8.0`）。

## 3. 配置 `NPM_TOKEN`

1. 登录 npm → **Access Tokens** → **Generate New Token**。
2. 选择 **Granular Access Token**（推荐）：
   - **Permissions**：`Read and write`（至少覆盖 `dsh-ui-restore` 的 publish）；
   - **Packages and scopes**：选择 `dsh-ui-restore`（或对应 scope），不要给全账号权限；
   - **Bypass 2FA**：开启（CI 环境无法输入一次性验证码）；
   - 设置合理过期时间（例如 90 天），到期前轮换。
3. GitHub 仓库 → **Settings → Secrets and variables → Actions → New repository secret**：
   - Name：`NPM_TOKEN`
   - Secret：粘贴上一步的 token（只显示一次）。
4. 不需要把 token 写进 `.npmrc`：`actions/setup-node` 的 `registry-url` 会生成
   `//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}`，工作流在 publish 步骤注入
   `NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}`。

> 也可以用 classic **Automation token**（legacy）；但 granular token 权限更小、可单独回收，推荐使用。
> token 只应作为仓库 secret 存在，不要提交、不要写进文档或日志。

## 4. provenance（构建来源证明）

`npm publish --provenance` 会用 GitHub Actions 的 OIDC 身份生成一份签名证明，把
「这个 tarball 由哪个仓库、哪个 commit、哪次 workflow 构建」绑定到 npm 包上。npm 包页面会出现
**Provenance** 区块，安装者可核对来源。

工作流里对应的硬性配置：

```yaml
permissions:
  contents: write
  id-token: write   # provenance / OIDC 必需
```

发布命令：

```bash
npm publish --provenance --access public
```

要求与边界：

- npm CLI 需支持 provenance（Node 20 自带的 npm 已满足；`engines.node` 为 `>=20.10.0`）；
- 源仓库与包都必须公开；
- 在本仓库，只有 GitHub Actions 里（拿到 OIDC token）才能生成 provenance；本地 `npm publish` 不会带 provenance；
- provenance 只证明「构建来源」，不替代代码审查、测试或 npm 账号安全。

发布后可用以下方式核对：

```bash
npm view dsh-ui-restore@<version> version dist.integrity
npm audit signatures        # 在安装该包的项目里，校验 registry 签名 / provenance
```

## 5. 标准发布流程

以 0.8.0 为例：

```bash
# 1) 预检（不改文件、不发布）
npm run release:dry

# 2) 发布者更新版本与 CHANGELOG，提交
#    package.json: "version": "0.8.0"
#    CHANGELOG.md: 0.8.0 条目
git add package.json package-lock.json CHANGELOG.md
git commit -m "release: v0.8.0"

# 3) 打 tag 并 push（tag 与 package.json 版本必须一致）
git tag v0.8.0
git push origin main
git push origin v0.8.0

# 4) GitHub Actions → Release 工作流自动执行；
#    成功后 npm 上出现 dsh-ui-restore@0.8.0 与 provenance。
```

`release.yml` 的步骤顺序：

1. **Checkout**：push tag 时检出 `github.ref`；`workflow_dispatch` 时检出输入的 tag。
2. **Setup Node.js 20 + registry-url + npm cache**。
3. **Resolve release tag**：push 用 `GITHUB_REF_NAME`，手动触发用 `github.event.inputs.tag`。
4. **Verify tag matches package version**：tag 必须匹配 `^v<major>.<minor>.<patch>`，且等于
   `v` + `package.json.version`；不一致直接失败。
5. **Check if version is already published**：`npm view dsh-ui-restore@<version> version` 成功 →
   `status=published`，打印「已发布，跳过」；明确 E404 → `status=unpublished`；网络/鉴权等非 404
   错误 → `status=unknown` 并输出 warning「无法确认是否已发布，跳过发布以确保幂等」。
6. **Check NPM_TOKEN**：存在 → `available=true`；缺失 → `available=false` 并输出 warning（不失败）。
7. **Decide whether to publish**：仅 `status=unpublished && available=true` 时 `publish=true`，否则
   `publish=false` 并输出「跳过发布」notice。
8. **Install dependencies**（仅 `publish=true`）：`npm ci`。
9. **Lint + syntax check**（仅 `publish=true`）：`npm run lint`、`npm run check`。
10. **Selftest (core, no browser)**（仅 `publish=true`）：`npm run selftest`。
11. **`npm pack --dry-run`**（仅 `publish=true`）：核对 `files` 白名单。
12. **`npm publish --provenance --access public`**（仅 `publish=true`）：注入 `NODE_AUTH_TOKEN`。

已发布、无法确认发布状态或缺少 token 时，第 8–12 步显示 skipped，job 以成功结束；
tag/版本一致性校验始终执行。本地 `npm run release:minor` 已发布 0.8.0 后再 push `v0.8.0` tag 是
安全的：第 5 步会发现版本已存在，不会再次 `npm publish`，因此不会出现 `E403 cannot publish over`。

发布工作流不跑浏览器 job（浏览器门禁在 `ci.yml` 的 `browser` / `e2e` job）。发布前应确认目标
commit 的 CI 全绿（tag 应打在已通过 CI 的 `main` commit 上）；release job 内部的 lint/selftest
只是最后一道兜底。

## 6. 失败与重试

- **CI 失败但还没执行到 publish**：在 Actions 里 **Re-run failed jobs**；或
  **Run workflow** 选择 `Release`，输入同一个 tag（例如 `v0.8.0`）。
- **publish 之后在后续步骤失败**（当前 publish 是最后一步，通常不会发生）：重新运行即可；
  第 5 步会检测到版本已发布并跳过，不会因「版本已存在」再次失败。
- **npm 已存在该版本**：工作流幂等跳过并成功结束；npm registry 不允许覆盖已发布版本的内容，
  若需要换内容只能升版本号重新发布。
- **未配置 NPM_TOKEN**：工作流输出 warning 并跳过发布（成功结束）；配置 secret 后重新运行，
  或按第 7 节在本地手动发布（无 provenance）。
- **`npm view` 网络/鉴权等非 404 错误**：无法确认版本是否已发布时，输出 warning 并跳过发布
  （成功结束），避免把不确定状态当未发布而误发布；修复网络或 token 后重新运行。
- **401 / 403**：检查 `NPM_TOKEN` 是否过期、是否有该包 publish 权限、是否开启 Bypass 2FA。
- **provenance 报错**：确认仓库公开、`id-token: write` 未被组织策略禁用、`npm publish` 在
  GitHub Actions 内执行（本地没有 OIDC）。
- **tag 与版本不一致**：删除本地 tag 后修正版本再重新打（`git tag -d v0.8.0` 只删本地；远端 tag
  需谨慎处理，已推送的 tag 不要静默改写）。

## 7. 与本地 `scripts/release.mjs` 的关系

`scripts/release.mjs` 是 0.7.0 及以前的本地发布工具：

```bash
npm login
npm run release:dry      # 预检：工作区 / 版本 / engines / npm 登录态
npm run release:patch    # 或 release:minor；bump + npm publish --tag latest
```

- `--apply` 前会拒绝：脏工作区、目标版本未变、`engines.dsh` 与当前 DSH 冲突、npm 未登录；
- 会执行 `npm version`（本地 commit + tag）和 `npm publish`，**但不会 push 任何 git 远端**；
- 不会传 `--provenance`，发布物没有构建来源证明。

因此：

- **正常发版**：只用它做 `release:dry` 预检；版本、tag、push 按第 5 节手动完成，让 CI 发布。
- **本地发布后推 tag（安全）**：应急用 `release:patch` / `release:minor` 本地发布后，把 tag push 到
  远端会触发 CI，但第 5 步检测到 npm 上已有该版本，输出「已发布，跳过」并以成功结束，不会红；
  同一版本仍不要再手动 `npm publish`。
- **无 token 时手动发布**：GitHub 没配 `NPM_TOKEN`（或 CI 不可用）而 npm 上还没有该版本时，
  工作流只 warning 跳过；在本地用有发布权限的账号执行：

  ```bash
  npm login
  npm publish --access public    # 本地发布不带 provenance
  ```

  配好 `NPM_TOKEN` 后，后续版本走 tag 触发即可重新获得 provenance。
- 两条路径都要求工作区干净、版本已更新；不要用 `--force` 绕过 npm 的版本不可变规则。
- 幂等只保证「不会重复发布」，不校验 npm 上已有 tarball 与当前 tag 内容是否一致；发布过的版本
  内容不可变，tag 应指向实际发布的 commit。

## 8. 发布后检查

```bash
npm view dsh-ui-restore@<version> version dist.integrity dist.tarball
npm view dsh-ui-restore versions --json
npm install dsh-ui-restore@<version> --dry-run
```

再打开 npm 包页面确认：

- 版本号、发布时间正确；
- **Provenance** 区块显示 GitHub Actions / 对应仓库与 commit；
- `files` 白名单内容齐全（`lib/`、`schemas/`、`profiles/`、`skills/`、`docs/*.md`、`scripts/` 等）。

插件安装 / 升级验证见 [INSTALL.md](INSTALL.md)。

## 9. 安全与维护

- `NPM_TOKEN` 只放在 GitHub Actions secret；不要出现在 README、issue、日志或提交里；
- 定期轮换 token；人员变动时立即吊销；
- 建议保护 `v*` tag（只允许发布者创建）并限制谁能运行 Release workflow；
- `id-token: write` 只加在发布工作流，CI 工作流保持 `contents: read` 最小权限；
- 未配置 `NPM_TOKEN` 时工作流只 warning 跳过发布、不失败；补配置后重跑即可（已发布版本会被幂等跳过）；
- 不要把 `NPM_TOKEN` 传给 `pull_request` 触发的 job（本工作流只响应 tag / 手动触发，不会在 PR 上运行）。

## 10. 排错速查

| 现象 | 常见原因 | 处理 |
| --- | --- | --- |
| `tag vX.Y.Z 与 package.json 版本 ... 不一致` | 版本没提交、tag 打错 | 修正版本并重新打 tag |
| `未配置 NPM_TOKEN`（warning，工作流成功但未发布） | secret 缺失或名字拼错 | 配置 `NPM_TOKEN`（第 3 节）后重跑，或按第 7 节本地发布 |
| `E401 Unauthorized` | token 过期 / 无效 | 重新生成并更新 secret |
| `E403 Forbidden` / `cannot publish over` | 无权限，或检查后版本被并发抢先发布 | 检查包权限；已存在版本通常会被幂等跳过；换内容需升版本 |
| `npm view ... E404` | 该版本尚未发布（预期的未发布分支） | 无需处理，工作流会继续 lint/publish |
| `npm view` 网络/鉴权等非 404 错误 | 无法确认版本是否已发布 | warning「无法确认是否已发布，跳过发布以确保幂等」，工作流成功结束；修复后重跑 |
| `provenance` / OIDC 错误 | 仓库私有、`id-token` 未开、非 Actions 环境 | 公开仓库 + `id-token: write` + 在 CI 发布 |
| `npm ci` 失败 | lockfile 与 package.json 不同步 | 本地 `npm install` 后提交 lockfile |
| 工作流没触发 | tag 不匹配 `v*`、工作流不在默认分支 | 检查 tag 名与默认分支上的 `release.yml` |

## 11. 相关文件

- `.github/workflows/release.yml`：tag 发布工作流（本文档描述的对象）
- `.github/workflows/ci.yml`：lint / coverage / 浏览器自测 / e2e + 小基准
- `scripts/release.mjs`：本地预检与应急发布
- [USAGE.md](USAGE.md)：完整使用说明；[e2e.md](e2e.md)：CI job 与测试分层
