# Gemini MCP for GitHub Private Repos

[简体中文](README.md) · [English](README.en.md) · [Security Policy](SECURITY.md)

[![CI](https://github.com/ZenHG/gemini-mcp-github/actions/workflows/check.yml/badge.svg)](https://github.com/ZenHG/gemini-mcp-github/actions/workflows/check.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ZenHG/gemini-mcp-github)

让 **Gemini 网页版**直接读写你的 **GitHub 私有仓库**——读文件、改文件、开 PR，但永远碰不到 `master` / `main`。

不是官方功能。一个 Cloudflare Worker 同时充当 MCP 服务器和 OAuth 2.0 授权服务器，零依赖、免费托管。

```
Gemini 网页版 ──(MCP + 短效令牌)──▶ Cloudflare Worker ──(你的 PAT)──▶ GitHub 私有仓库
```

**PAT 永远不出现在 Gemini 里**，只存在 Cloudflare 的加密变量中。

## 文件

| 文件 | 用途 |
|---|---|
| `00-完整教程.md` | 0 基础完整教程。从建 PAT 到连上 Gemini，含 6 项自测、出错对照表、交付清单 |
| `01-口播稿.md` | 录视频用的口播稿，约 1500 字 / 5–6 分钟 |
| `02-AI指令.md` | 整段复制给任意 AI 助手，让它替你搭完 |
| `worker.js` | 配套代码。**部署前必须改顶部 `OWNER` / `REPO` 两个常量** |

## 三步上手

**方式 A：一键部署（推荐开发者）**
1. 点击顶部 **Deploy to Cloudflare** 按钮，按页面提示填入 `GITHUB_OWNER`、`GITHUB_REPO`、`OAUTH_CLIENT_ID` 及 4 个加密密钥
2. 在 Gemini 开发者模式填入部署后的 Worker 地址（末尾带 `/`），勾选风险框并输入审批口令授权
3. 连通后新增环境变量 `OAUTH_DISABLE_REGISTER=true` 焊死注册口

**方式 B：单文件粘贴（推荐零基础 / 不愿授权 GitHub 给 Cloudflare 的用户）**
1. **GitHub** → 建细粒度 PAT，只勾一个仓库，`Contents` + `Pull requests` = Read and write
2. **Cloudflare** → 新建 Worker，粘贴 `worker.js`，改顶部 `OWNER`/`REPO`（或配环境变量），配 5 个变量
3. **Gemini** → 开发者模式里添加远程 MCP，填 Worker 地址，勾风险复选框，输审批口令

细节看 `00-完整教程.md`，别跳自测。

## 前置条件

- GitHub 账号（仓库私有）
- Cloudflare 账号（免费，不需要信用卡）
- **能正常访问并登录 `gemini.google.com`**，且账号有「开发者模式」入口
- **个人 Gmail 账号 + 英文界面 + Gemini 活动记录已开启** —— 官方对自定义应用的硬条件。活动记录开关在 https://myactivity.google.com/product/gemini 页面顶部点「开启」；界面不是英文时，用 `https://gemini.google.com/devmode?hl=en` 直接打开即可，不必改账号设置
- 用「任务（Tasks）」模式的，还要开 **设置 → 任务设置 → 远程计算机的网络访问权限**（远程计算机默认不联网）

> 「开发者模式」不是全量开放，按账号灰度。个人号 + 英文界面 + 活动记录已开仍没有入口，就是没轮到你这个账号，只能等或换号。详见教程 §6.1 的五条排查。

## 安全模型（五层，不靠 AI 自觉）

1. **仓库锁死** —— 仓库名写死在代码里，这个地址只能碰这一个仓库
2. **分支锁死** —— `master` / `main` 在服务端被拒，只能推新分支 + 开 PR；`.github/workflows/` 另行物理拦截，AI 改不了你的 CI 流水线
3. **权限最小** —— PAT 只给一个仓库，只给读 + 写文件 + 开 PR
4. **审批口令** —— 拿令牌必须在授权页输入只有你知道的 PIN（12–16 位字母+数字），输错 403
5. **令牌短效** —— HMAC 签名，access 1 小时、refresh 30 天滑动窗口；可关闭注册口

## 说明

- `*.workers.dev` 在国内常被 DNS 污染。**首次 OAuth 授权页要由你自己的浏览器打开**（输审批口令那一步），所以浏览器必须能访问这个域名 —— 把 `*.workers.dev` 加进代理规则，或按教程 §3.4 绑自定义域名。**授权完成后**，日常 MCP 请求由 Gemini 云端发起，不再走你本机网络。
- 本仓库不含任何真实账号、令牌或域名。`worker.js` 是去标识化的模板，CI 会检查这一点。
- 许可证：[MIT](LICENSE)。

## 已知限制

- **OAuth 交互只实测过 Gemini 网页版**。协议层是标准 MCP Streamable HTTP + 标准 OAuth 2.0（授权码 + 强制 PKCE S256），
  另提供静态 Bearer（`MCP_AUTH_TOKEN`）直连。所以**任何支持自定义请求头的客户端 / CLI 都能直连**，
  只是非 Gemini 客户端的 OAuth 登录流程没人替你验证过——能用是运气，不能连不等于方案错
- 仅支持 **GitHub**，不支持 GitLab / Gitea
- **只处理 UTF-8 纯文本**：读文件单条上限 512 KiB，二进制（图片 / 音频 / 压缩包）直接跳过；写文件也只接受文本，**不能推送图片等二进制素材**
- 一个 Worker 锁一个仓库；要用第二个仓库需再建一个
- 授权码在 2 分钟有效期内理论可重复兑换（无 KV，`code` 是无状态签名票据）。个人自托管 + PKCE + PIN 前提下可接受，见教程 §9
