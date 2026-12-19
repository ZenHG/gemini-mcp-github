# Gemini MCP for GitHub Private Repos

[English](README.en.md) · [简体中文](README.md) · [Security Policy](SECURITY.md)

[![CI](https://github.com/ZenHG/gemini-mcp-github/actions/workflows/check.yml/badge.svg)](https://github.com/ZenHG/gemini-mcp-github/actions/workflows/check.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ZenHG/gemini-mcp-github)

Connect **Gemini Web (Developer Mode)** directly to a **private GitHub repository**—read files, inspect commits, edit code on feature branches, and open Pull Requests without ever touching `master`, `main`, or your default branch.

Zero external dependencies, zero databases/KV, free to self-host on a single **Cloudflare Worker** acting as both a Streamable HTTP MCP server and a PKCE-enforced OAuth 2.0 authorization server.

```text
Gemini Web ──(MCP + Short-Lived Token)──▶ Cloudflare Worker ──(Fine-Grained PAT)──▶ Private GitHub Repo
```

**Your GitHub PAT never enters Gemini.** It stays encrypted inside Cloudflare Worker Secrets.

## Repository Contents

| File | Description |
| --- | --- |
| `worker.js` | Single-file Cloudflare Worker (MCP Streamable HTTP + OAuth 2.0 PKCE + Approval PIN + Write Guardrails) |
| `wrangler.jsonc` / `.dev.vars.example` | 1-click Cloudflare Workers deployment config & secret template |
| `tests/worker.test.mjs` | Zero-dependency Node 20 security & OAuth unit test suite (`node --test`) |
| `SECURITY.md` | Threat model, security boundaries, and vulnerability reporting |
| `00-完整教程.md` | Full beginner walkthrough in Chinese (with 6 self-tests & troubleshooting table) |
| `02-AI指令.md` | Copy-paste setup runbook for AI assistants (Chinese) |

## Quick Start

### Option A: 1-Click Deploy (Cloudflare Workers)

1. Create a **Fine-Grained GitHub PAT** scoped to **one repository only**:
   - Read-only: `Contents: Read-only`
   - Read & PR write: `Contents: Read and write` + `Pull requests: Read and write`

2. Click **Deploy to Cloudflare** at the top of this page and fill in:
   - Plaintext vars: `GITHUB_OWNER`, `GITHUB_REPO`, `OAUTH_CLIENT_ID` (default `my-repo-gemini`)
   - Encrypted secrets: `GITHUB_TOKEN`, `MCP_AUTH_TOKEN` (40+ chars), `OAUTH_APPROVE_PIN` (12–16 alphanumeric chars), `OAUTH_SIGNING_SECRET` (40+ chars)

3. Open **Gemini Web Developer Mode** (`https://gemini.google.com/devmode?hl=en`) → **Change app** → **Create new**:
   - **MCP Server URL**: `https://<your-worker>.workers.dev/` (trailing slash required)
   - **Client ID**: matches `OAUTH_CLIENT_ID` (leave Client Secret blank)
   - Check the bottom risk-acceptance box, click **Next → Connect**, and enter your `OAUTH_APPROVE_PIN` on the consent page.

4. Once connected, add a plaintext variable `OAUTH_DISABLE_REGISTER=true` in Cloudflare to lock down `/register` (`POST /register` returns `403`).

### Option B: Zero-Git Single-File Paste

Prefer not to link your GitHub account to Cloudflare? Create an empty Worker in the Cloudflare Dashboard, paste `worker.js`, edit `OWNER` and `REPO` at lines 6–7 (or set `GITHUB_OWNER` / `GITHUB_REPO` env vars), add the 5 variables above, and deploy.

## Prerequisites

- A GitHub account with a target repository
- A free Cloudflare account (no credit card required)
- A **personal Gmail account** with **Gemini Developer Mode** access, English UI (`?hl=en` works without changing account settings), and **Gemini Apps Activity** enabled (`https://myactivity.google.com/product/gemini`)
- If using **Gemini Tasks mode**, also enable *Settings → Task settings → Network access for remote computer*

## 5-Layer Defense-in-Depth Security Model

1. **Single-Repo Lock**: Target `owner/repo` is pinned server-side; the Worker cannot reach any other repository.
2. **Hard Write Guardrails**: Pushing to `master`, `main`, the repo's `default_branch`, `.git` (case-insensitive), or `.github/workflows` is rejected server-side; optional `FORBIDDEN_WRITE_PATHS` and `ALLOWED_BRANCH_PREFIXES` provide tighter scoping.
3. **Least-Privilege PAT**: Fine-grained token scoped strictly to one repository.
4. **Owner Approval PIN**: OAuth `/authorize` requires a high-entropy `OAUTH_APPROVE_PIN` (recommended 12–16 alphanumeric chars) verified via constant-time SHA-256 comparison (`403` on mismatch).
5. **Short-Lived Signed Tokens**: HMAC-SHA256 stateless tokens (1-hour access token, 30-day sliding refresh window), mandatory PKCE S256, redirect URI host allowlist, and post-setup `/register` kill switch.

## Available MCP Tool Operations (`repo`)

| `op` | Capability |
| --- | --- |
| `list` | List directory entries or full recursive file tree (`recursive: true`) |
| `batch_read` | Read 1–25 UTF-8 text files with optional line ranges (streams with a 512 KiB per-file cap; skips binary files) |
| `commits` | List recent commits or inspect a single commit diff by `sha` |
| `ship_pr` | Atomically create/update a non-protected branch, write/delete files in 1 commit, and open/update a Pull Request |

## Known Limitations

- **Client Compatibility**: Standard MCP Streamable HTTP + OAuth 2.0 (PKCE S256) + direct static `Bearer` (`MCP_AUTH_TOKEN`). The OAuth flow has been verified end-to-end on **Gemini Web**; other clients supporting custom headers can connect via static Bearer.
- **GitHub Only**: GitLab / Gitea are not supported.
- **UTF-8 Plain Text Only**: `batch_read` enforces a 512 KiB streaming cap per file and skips binaries; `ship_pr` writes text only.
- **One Worker per Repo**: Deploy a separate Worker for each repository.
- **Stateless Auth Code**: Without KV storage, OAuth authorization codes are stateless signed tickets (2-minute TTL). See [SECURITY.md](SECURITY.md) for the full threat model.

## License

[MIT](LICENSE)
