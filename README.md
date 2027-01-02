# Gemini MCP for GitHub Private Repos

[简体中文](README.md) · [English](README.en.md) · [Security Policy](SECURITY.md)

[![CI](https://github.com/ZenHG/gemini-mcp-github/actions/workflows/check.yml/badge.svg)](https://github.com/ZenHG/gemini-mcp-github/actions/workflows/check.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/)

让 **Gemini 网页版**直接读写你的 **GitHub 私有仓库**——读文件、改文件、开 PR，但永远碰不到 `master` / `main`。

不是官方功能。一个 Cloudflare Worker 同时充当 MCP 服务器和 OAuth 2.0 授权服务器，零依赖、免费托管。

核心目的：把已经付费的 Gemini 网页版额度直接变成读仓库、改代码、提 PR 的生产力，零额外 API 费用。

```
Gemini 网页版 ──(MCP + 短效令牌)──▶ Cloudflare Worker ──(你的 PAT)──▶ GitHub 私有仓库
```

**PAT 永远不出现在 Gemini 里**，只存在 Cloudflare 的加密变量中。

## 文件

| 文件 | 用途 |
|---|---|
| `worker.js` | 单文件 Cloudflare Worker（MCP + OAuth 2.0 PKCE + 审批 PIN + 写守卫 + 单 Worker 白名单多仓路由）。部署前改顶部 `OWNER` / `REPO`，或设 `ALLOWED_REPOS` / `DEFAULT_REPO`（未配置时回退 `GITHUB_OWNER` / `GITHUB_REPO`，env 优先） |
| `wrangler.jsonc` / `.dev.vars.example` | 一键部署配置与密钥模板（个人配置写入已忽略的 `wrangler.local.jsonc`，不进版本库） |
| `scripts/deploy-oneclick.mjs` | 终端一键部署（`npm run deploy:oneclick`）：设备码登录 + 原子下发 Secrets + `/health` 自检 |
| `scripts/manage-repos.mjs` | 白名单热更新（`npm run repo:add` / `repo:remove` / `repo:list`），只改 `wrangler.local.jsonc`，不触碰 Secrets |
| `tests/worker.test.mjs` | 零依赖 Node 单测与守卫验证（`node --test`） |
| `scripts/hygiene.mjs` | 开源卫生门禁（`npm run hygiene`）：拦真实 `*.workers.dev`、本机路径、个人邮箱、令牌与本地私有产物 |
| `.githooks/pre-commit` / `.github/workflows/check.yml` | 本地 pre-commit 钩子与 CI |
| `README.md` / `README.en.md` | 简体中文 / English |
| `SECURITY.md` / `LICENSE` | 安全政策与 MIT 许可 |
| `00-完整教程.md` | 0 基础完整教程。从建 PAT 到连上 Gemini，含 6 项自测、出错对照表、交付清单 |
| `01-口播稿.md` | 录视频用的口播稿，约 1500 字 / 5–6 分钟 |
| `02-AI指令.md` | 整段复制给任意 AI 助手，让它替你搭完 |
| `docs/screenshots/*.jpg` | 7 张已涂黑脱敏的界面预览 |

## 三步上手

**方式 A：终端真一键部署 `npm run deploy:oneclick`（推荐，零浏览器自动化）**
1. 本地装好 Node 20+，在仓库根目录执行：
   ```bash
   npm install
   npm run deploy:oneclick -- --name my-mcp --repos "acme/repo-a,acme/repo-b" --default-repo acme/repo-a
   ```
   - 未登录 Cloudflare 且无 `CLOUDFLARE_API_TOKEN` 时自动走 `wrangler login --device`（设备码确认一次）
   - 隐藏输入 `GITHUB_TOKEN`、`OAUTH_APPROVE_PIN`；`MCP_AUTH_TOKEN` / `OAUTH_SIGNING_SECRET` 缺省自动随机生成
   - 个人参数写入 `.gitignore` 已忽略的 `wrangler.local.jsonc`（不污染仓库），再通过 `wrangler deploy --config wrangler.local.jsonc --secrets-file` 一次性完成 Worker 创建/更新与全部密钥下发；临时密钥文件在 `finally` 中覆写并删除
   - 部署后自动请求 `/health` 做冒烟自检，并打印可直接粘贴进 Gemini MCP 配置的 Endpoint
   - 非交互模式：`--non-interactive`，配合环境变量 `GITHUB_TOKEN`、`OAUTH_APPROVE_PIN`、`ALLOWED_REPOS` 等
   - 已装并登录 `gh` CLI 时，会逐个校验白名单仓库可访问性
2. 在 Gemini 开发者模式（[https://gemini.google.com/devmode?hl=en](https://gemini.google.com/devmode?hl=en)）→ **Choose an app** → **Connect to an MCP server**：填 Worker 地址（末尾带 `/`）、Client ID=`my-repo-gemini`（或你配置的 `OAUTH_CLIENT_ID`）、Client secret 留空 → **Next** → 在 **Connect this MCP server** 页勾风险复选框 → **Connect** →（若弹 Google 账号关联页）Agree and continue → 输审批口令 → **Verify & Authorize** → **Save your custom app**（App name 随意）→ **Connect**
3. 连通后新增环境变量 `OAUTH_DISABLE_REGISTER=true` 焊死注册口（可写入 `wrangler.local.jsonc` 的 `vars` 后重新部署，或面板添加；`keep_vars: true` 会保留）

**方式 B：官方网页一键按钮**（点击页面顶部的 **Deploy to Cloudflare** 按钮）
1. 点击顶部 **Deploy to Cloudflare** 按钮，按安装页提示填入加密项（`GITHUB_TOKEN`、`MCP_AUTH_TOKEN`、`OAUTH_APPROVE_PIN`、`OAUTH_SIGNING_SECRET`；单仓再填 `GITHUB_OWNER`、`GITHUB_REPO`，多仓可改填 `ALLOWED_REPOS`、`DEFAULT_REPO`）；`OAUTH_CLIENT_ID` 已默认预填为 `my-repo-gemini`
2. 其余 Gemini 连接步骤同方式 A 第 2–3 步

> **方式 B 实测避坑（v2.3.1 起真机跑通，文档口径同步至 v3.0.0；原浏览器自动化教程已降级为历史/备选方案）**
> - 授权链路长是正常的：GitHub 登录 → Authorize（Cloudflare Workers and Pages）→ 安装 GitHub App（仓库范围选 All repositories）→ 可能要求输入 GitHub 验证码（Confirm access，6 位）。Authorize 按钮若点不动，刷新或换个浏览器重试。
> - 装完 GitHub App 后页面可能跳到「选择存储库 / 创建 Worker」——这是跳转丢了上下文，**回到本页再点一次 Deploy 按钮**即可回到安装表单。
> - 表单操作：Git 账户选你自己 → 勾选「创建专用 Git 存储库」→ 项目名随意（会成为新建私有仓库名）→ 填加密项 → 部署。Cloudflare 会自动新建私有仓库并推送模板，**不会**动你原来的仓库。
> - 部署记录里若出现一条机器人构建 `Uploading template.` 失败，别慌：通常紧接着的空提交构建会成功，以最新一条「就绪」为准；仍失败就点「重试构建」。
> - 部署后到 Worker → 设置 → 变量和密钥核对：应有加密密钥 + 明文变量 `OAUTH_CLIENT_ID=my-repo-gemini`（多仓另有 `ALLOWED_REPOS`、`DEFAULT_REPO`）。
> - 后续在面板手动加的变量（如 `OAUTH_DISABLE_REGISTER=true`）会立刻触发一次部署；`wrangler.jsonc` 里的 `keep_vars: true` 保证之后 git push 触发的自动构建也不会把它覆盖。

**方式 C：手工粘贴单文件（不装 GitHub App、只给白名单细粒度 PAT 的备选）**
1. **GitHub** → 建细粒度 PAT（单仓或多仓白名单仓库），`Contents` + `Pull requests` = Read and write
2. **Cloudflare** → 新建 Worker，粘贴 `worker.js`，改顶部 `OWNER`/`REPO`（或配 `ALLOWED_REPOS` / `DEFAULT_REPO` 环境变量），配变量
3. **Gemini** → 开发者模式里添加远程 MCP，填 Worker 地址，勾风险复选框，输审批口令

> 方式 A / B 经 Deploy 按钮需要把 GitHub 授权给 Cloudflare 并新建模板仓库；不愿授权就选 C。Gemini 连接步骤与方式 A 第 2–3 步相同（含 Client ID 与 Save your custom app）。

### 单 Worker 多仓白名单

- `ALLOWED_REPOS`：逗号分隔白名单，如 `"acme/repo-a,acme/repo-b"`；**不配置时自动回退旧的 `GITHUB_OWNER` + `GITHUB_REPO` 单仓配置**，存量用户零改动升级
- `DEFAULT_REPO`：未传 `repo` 时的默认仓库（须在白名单内）；不配则用白名单第 1 项
- 工具调用可传 `repo: "acme/repo-a"` 或唯一短名 `repo: "repo-a"`；越权、路径穿越（`../`、`?`、`#`、URL 编码）一律拒绝并返回允许列表，不会请求 GitHub API
- 新会话先调 `op: "repos"` 返回 `{ default_repo, allowed_repos }` 自检可用仓库
- 个人白名单与 Worker 名只写入 `.gitignore` 已忽略的 `wrangler.local.jsonc`，绝不提交到仓库
- 热更新白名单（不触碰任何已有 Secrets）：
  ```bash
  npm run repo:add -- acme/repo-c        # 可选 --deploy 立即部署；交互模式 3 秒内输入 `y` 确认也会部署
  npm run repo:remove -- acme/repo-a
  npm run repo:list
  ```

细节看 `00-完整教程.md`，别跳自测。

## 界面预览（截图已涂黑脱敏）

<table>
<tr><td width="50%"><b>1. Cloudflare 一键部署：填写 6 个加密项</b><br>值均以圆点掩码显示；<code>OAUTH_CLIENT_ID</code> 默认 <code>my-repo-gemini</code><br><img src="docs/screenshots/01-deploy-form.jpg" alt="Cloudflare 一键部署密钥表单" width="100%"></td><td width="50%"><b>2. Worker → 设置 → 变量和密钥</b><br>6 个加密密钥 + 明文变量 <code>OAUTH_CLIENT_ID</code><br><img src="docs/screenshots/02-worker-vars.jpg" alt="Worker 变量和密钥" width="100%"></td></tr>
<tr><td><b>3. Gemini 开发者模式：Connect to an MCP server</b><br>填 Worker 地址（末尾带 <code>/</code>）与 Client ID，Client secret 留空<br><img src="docs/screenshots/03-gemini-connect-form.jpg" alt="Connect to an MCP server 表单" width="100%"></td><td><b>4. Connect this MCP server：勾选底部风险确认</b><br>不勾选则 Connect 按钮保持禁用<br><img src="docs/screenshots/04-gemini-trust-checkbox.jpg" alt="Connect this MCP server 风险确认页" width="100%"></td></tr>
<tr><td><b>5. 授权页：Owner Approval PIN</b><br>输入你在 Cloudflare 配置的审批口令 → Verify &amp; Authorize<br><img src="docs/screenshots/05-owner-approval-pin.jpg" alt="Owner Approval PIN 授权页" width="100%"></td><td><b>6. Save your custom app</b><br>确认应用名与可用工具 <code>repo</code> → Connect<br><img src="docs/screenshots/06-save-custom-app.jpg" alt="Save your custom app" width="100%"></td></tr>
<tr><td><b>7. 连通成功</b><br>右侧 Authentication 显示 Connected / Account linked<br><img src="docs/screenshots/07-connected.jpg" alt="Connected 状态" width="100%"></td><td></td></tr>
</table>

> 截图中的账号、侧栏、Worker 名、仓库名、URL、邮箱等均已完全涂黑；公开仓库不保留任何真实标识。

## 前置条件

- GitHub 账号（仓库私有）
- Cloudflare 账号（免费，不需要信用卡）
- **能正常访问并登录 [gemini.google.com](https://gemini.google.com)**，且账号有「开发者模式」入口
- **个人 Gmail 账号 + Gemini 活动记录已开启**；英文界面属 **Gemini 客户端/账号排查建议**（非 Worker 服务端或 OAuth 授权页的硬条件）。活动记录开关在 [https://myactivity.google.com/product/gemini](https://myactivity.google.com/product/gemini) 页面顶部点「开启」；界面不是英文时，用 [https://gemini.google.com/devmode?hl=en](https://gemini.google.com/devmode?hl=en) 直接打开即可，不必改账号设置。Worker 授权页按 `Accept-Language` 独立切换 `lang="zh"` / `lang="en"`
- 用「任务（Tasks）」模式的，还要开 **设置 → 任务设置 → 远程计算机的网络访问权限**（远程计算机默认不联网）

> 「开发者模式」不是全量开放，按账号灰度。个人号 + 英文界面 + 活动记录已开仍没有入口，就是没轮到你这个账号，只能等或换号。详见教程 §6.1 的五条排查。

## 安全模型（五层，不靠 AI 自觉）

1. **仓库白名单锁死** —— 只允许 `ALLOWED_REPOS` 内的仓库，越权/穿越请求在发往 GitHub 前即被拒；未配置时回退旧单仓配置（顶部 `OWNER` / `REPO`，可由 `GITHUB_OWNER` / `GITHUB_REPO` 环境变量覆盖，env 优先）
2. **分支锁死** —— `master` / `main` 静态拒绝，且实时比对仓库 `default_branch` 禁推；只能推非保护分支 + 开 PR；`.github/workflows/` 另行物理拦截，AI 改不了你的 CI 流水线
3. **权限最小** —— PAT 只勾选白名单仓库，只给读 + 写文件 + 开 PR
4. **审批口令** —— 拿令牌必须在授权页输入只有你知道的 PIN（12–16 位字母+数字），输错 403
5. **令牌短效** —— HMAC 签名，access 1 小时、refresh 30 天滑动窗口；可关闭注册口

## 为什么不直接连 GitHub 官方 Remote MCP？

| 维度 | GitHub 官方 Remote MCP (`api.githubcopilot.com/mcp/`) | 本仓库 (`gemini-mcp-github`) |
|---|---|---|
| **网页端 OAuth 连通性** | 不支持 OAuth 动态客户端注册（DCR），GitHub OAuth App 亦要求 `client_secret`，更适合支持静态 Bearer 头的 IDE/CLI | 内置标准 OAuth 2.0（DCR + 强制 PKCE + 公共客户端兼容），专为 Gemini 网页版开箱打通 |
| **网页端额度杠杆** | 工具细粒度拆分（读文件/建分支/提交/开 PR 需多轮调用 + 较高 Schema 占用） | 单工具 `repo` 聚合：`batch_read` 一次 25 文件、`ship_pr` 一次原子多文件提交并开 PR，把多轮压成 1–2 轮 |
| **放权安全底线** | 依赖仓库 Rulesets 与 `/readonly` 路径，偏多仓库通用生态 | 服务端硬锁仓库白名单 + 禁写 `main`/`master`/默认分支与 `.github/workflows`，敢放心交由网页端改码 |
| **适用场景** | VS Code / Cursor / Claude Code 等 IDE 场景，或需要 Issues / Actions / 多仓库管理 | 想零额外 API 成本榨干 Gemini 网页版订阅额度，安全读写白名单内的私有仓库 |

## 可用 MCP 操作（`repo`）

| `op` | 能力 |
|---|---|
| `list` | 列目录条目或递归文件树（`recursive: true`） |
| `batch_read` | 一次读 1–25 个 UTF-8 文本文件，可带行号范围；单文件上限 512 KiB，二进制直接跳过 |
| `commits` | 看最近提交；给 `sha` 可看单次改动 |
| `ship_pr` | 原子建/更新非保护分支，一次提交推/删多个文件，自动开或更新 PR |
| `repos` | 只读：返回 `{ default_repo, allowed_repos }` |

所有操作均可带可选 `repo`（白名单内完整 `owner/repo` 或唯一短名），响应内容会标注实际路由的 `owner/repo`。

## 说明

- `*.workers.dev` 在国内常被 DNS 污染。**首次 OAuth 授权页要由你自己的浏览器打开**（输审批口令那一步），所以浏览器必须能访问这个域名 —— 把 `*.workers.dev` 加进代理规则，或按教程 §3.4 绑自定义域名。**授权完成后**，日常 MCP 请求由 Gemini 云端发起，不再走你本机网络。
- 本仓库不含任何真实账号、令牌或域名。`worker.js` 是去标识化的模板，CI 会检查这一点；界面截图均已涂黑脱敏。
- **开源卫生自动把关**：`npm run hygiene`（CI 同款）拦截真实 `*.workers.dev` 子域（大小写不敏感）、本机路径（盘符 / `/Users` / `/root` / UNC）、个人邮箱、GitHub 令牌，以及 `.workbuddy*` / `.shots` / `.hygiene-deny.local` / `wrangler.local.jsonc` / `*.log` / `*.local.md` / `*.key|pem|pid` 被误提交或暂存；`.gitignore` 已默认排除。想拦住自己项目里的私有名词，把它们逐行写进本地 `.hygiene-deny.local`（已忽略、不上传、禁止暂存），再跑一次 `npm run hooks` 装好 pre-commit 钩子即可。

## 已知限制

- **OAuth 交互只实测过 Gemini 网页版**。协议层是标准 MCP Streamable HTTP + 标准 OAuth 2.0（授权码 + 强制 PKCE S256），
  另提供静态 Bearer（`MCP_AUTH_TOKEN`）直连。所以**任何支持自定义请求头的客户端 / CLI 都能直连**，
  只是非 Gemini 客户端的 OAuth 登录流程没人替你验证过——能用是运气，不能连不等于方案错
- 仅支持 **GitHub**，不支持 GitLab / Gitea
- **只处理 UTF-8 纯文本**：读文件单条上限 512 KiB，二进制（图片 / 音频 / 压缩包）直接跳过；写文件也只接受文本，**不能推送图片等二进制素材**
- 一个 Worker 可服务白名单内多个仓库（`ALLOWED_REPOS`）；白名单外仓库一律拒绝
- 授权码在 2 分钟有效期内理论可重复兑换（无 KV，`code` 是无状态签名票据）。个人自托管 + PKCE + PIN 前提下可接受，见教程 §9

## 常见坑

- Gemini 连接弹窗底部的低对比度风险复选框不勾，Next / Connect 会一直灰着
- 浏览器自动填充会覆盖 Client ID / Client Secret（先 `Ctrl+A` 清空）
- 轮换密钥或重新部署后出现 `error 13` / `Auth-required`：Gemini 缓存了旧令牌。到 [https://gemini.google.com/customize/connectors](https://gemini.google.com/customize/connectors) → **Custom apps** → 该应用右侧 **...** → **Disconnect**（仅解绑，保留可重连）或 **Delete**（彻底删除）后重建，别改 worker 代码
- 找不到开发者模式入口：先试 [https://gemini.google.com/devmode?hl=en](https://gemini.google.com/devmode?hl=en)，再核对个人 `@gmail.com` + 18+ + Gemini 活动记录已开启
- 任务（Tasks）模式连不上 Worker：开启 *设置 → 任务设置 → 远程计算机的网络访问权限*

## 旧 MCP 清理（三段式）

统一入口：[https://gemini.google.com/customize/connectors](https://gemini.google.com/customize/connectors) → **Custom apps** → 旧应用右侧 **...** → **Disconnect**（仅解绑，保留可重连）/ **Delete**（彻底删除应用记录）。

退役旧部署（换新 Worker 或不再使用）时三段都要做完，只解绑前端等于没清理：

1. **前端解绑** —— 打开上面的入口 → **Custom apps** → 旧应用 → **...** → **Disconnect**；不再使用则选 **Delete**
2. **物理销毁旧 Cloudflare Worker** —— Cloudflare 面板 → Workers 和 Pages → 选中旧 Worker → 设置 → 删除；或 `npx wrangler delete --name <旧 Worker 名>`。旧域名与其中的 Secrets 一并消失
3. **销毁旧 PAT** —— GitHub → Settings → Developer settings → Fine-grained tokens → 选中旧令牌 → Delete

> 只是重连（保留 Worker 与 PAT）：只做第 1 段 **Disconnect / Delete**，再按「三步上手」重新连接即可。

## 本地开发与开源卫生

- `npm run check && npm test && npm run hygiene` 与 CI 同款；`npm run hygiene` 还会读取本地 `.hygiene-deny.local` 中的私有名词（已忽略、禁止暂存）
- `npm run hooks` 一次性启用 `.githooks/pre-commit`，每次提交前自动扫描

## 许可证

[MIT](LICENSE)
