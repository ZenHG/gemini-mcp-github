---
name: Bug report
about: Report a reproducible bug (NEVER paste secrets)
title: "[Bug] "
labels: bug
---

> ⚠️ **请勿粘贴任何密钥或个人敏感信息 / DO NOT PASTE SECRETS**
> 不要贴出以下任意一项（截图前请先打码）：
> - GitHub Personal Access Token（`github_pat_...`、`ghp_...`）
> - `MCP_AUTH_TOKEN`、`OAUTH_SIGNING_SECRET`、`OAUTH_CLIENT_SECRET`
> - `OAUTH_APPROVE_PIN`（审批口令）
> - `GITHUB_TOKEN`、`.dev.vars` 内容、真实邮箱
>
> 如果已经贴出，请立刻到 GitHub / Cloudflare 后台**吊销并轮换**对应密钥。
> 安全漏洞请不要开公开 Issue，改用 [私密漏洞报告](https://github.com/ZenHG/gemini-mcp-github/security/advisories/new)。

## 环境 / Environment
- 部署方式：终端一键部署（npm run deploy:oneclick）/ Cloudflare 单文件粘贴 / Deploy to Cloudflare 按钮 / wrangler 本地部署
- 客户端：Gemini 网页版 / 其他 MCP 客户端（请注明）
- Worker 版本或 commit：

## 复现步骤 / Steps to reproduce
1.
2.
3.

## 期望行为 / Expected behavior


## 实际行为 / Actual behavior


## 报错信息 / Error output
> 请先删除令牌、口令、邮箱等敏感内容。

```text

```

## 已做的排查 / What I already tried
- [ ] 已对照 `00-完整教程.md` 的自测章节
- [ ] 已确认 `GITHUB_OWNER` / `GITHUB_REPO`（或顶部 `OWNER` / `REPO`）不是占位符
- [ ] 已确认 4 个密钥变量已配置
