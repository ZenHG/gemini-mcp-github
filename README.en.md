# Gemini MCP for GitHub Private Repos

[English](README.en.md) · [简体中文](README.md) · [Security Policy](SECURITY.md)

[![CI](https://github.com/ZenHG/gemini-mcp-github/actions/workflows/check.yml/badge.svg)](https://github.com/ZenHG/gemini-mcp-github/actions/workflows/check.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/)

Connect **Gemini Web (Developer Mode)** directly to a **private GitHub repository**—read files, inspect commits, edit code on feature branches, and open Pull Requests without ever touching `master`, `main`, or your default branch.

Zero external dependencies, zero databases/KV, free to self-host on a single **Cloudflare Worker** acting as both a Streamable HTTP MCP server and a PKCE-enforced OAuth 2.0 authorization server.

Why it exists: turn your existing Gemini Web subscription quota into a real read/edit/PR coding workflow with zero extra API costs.

```text
Gemini Web ──(MCP + Short-Lived Token)──▶ Cloudflare Worker ──(Fine-Grained PAT)──▶ Private GitHub Repo
```

**Your GitHub PAT never enters Gemini.** It stays encrypted inside Cloudflare Worker Secrets.

## Repository Contents

| File | Description |
| --- | --- |
| `worker.js` | Single-file Cloudflare Worker (MCP Streamable HTTP + OAuth 2.0 PKCE + Approval PIN + Write Guardrails + single-Worker multi-repo whitelist routing). Set top `OWNER` / `REPO`, or `ALLOWED_REPOS` / `DEFAULT_REPO` (falls back to `GITHUB_OWNER` / `GITHUB_REPO` when unset; env wins) |
| `wrangler.jsonc` / `.dev.vars.example` | 1-click Cloudflare Workers deployment config & secret template (personal settings go into gitignored `wrangler.local.jsonc`) |
| `scripts/deploy-oneclick.mjs` | Terminal one-click deploy (`npm run deploy:oneclick`): device login, atomic secrets upload, `/health` smoke check |
| `scripts/manage-repos.mjs` | Whitelist hot-update CLI (`npm run repo:add` / `repo:remove` / `repo:list`); edits only `wrangler.local.jsonc`, never touches secrets |
| `tests/worker.test.mjs` | Zero-dependency Node 20 security & OAuth unit test suite (`node --test`) |
| `scripts/hygiene.mjs` | Open-source hygiene gate (`npm run hygiene`): blocks real `*.workers.dev` hostnames, local machine paths, personal emails, tokens, and accidentally tracked/staged local-dev artifacts |
| `.githooks/pre-commit` / `.github/workflows/check.yml` | Local pre-commit hook & CI checks |
| `README.en.md` / `README.md` | English / 简体中文 |
| `SECURITY.md` / `LICENSE` | Threat model, vulnerability reporting & MIT license |
| `00-完整教程.md` | Full beginner walkthrough in Chinese (with 6 self-tests & troubleshooting table) |
| `01-口播稿.md` | Video narration script (Chinese) |
| `02-AI指令.md` | Copy-paste setup runbook for AI assistants (Chinese) |
| `docs/screenshots/*.jpg` | 7 redacted UI screenshots |

## Quick Start

### Option A: Terminal One-Click Deploy — `npm run deploy:oneclick` (Recommended, no browser automation)

1. With Node 20+ installed, run from the repo root:
   ```bash
   npm install
   npm run deploy:oneclick -- --name my-mcp --repos "acme/repo-a,acme/repo-b" --default-repo acme/repo-a
   ```
   - Runs `wrangler whoami`; if not logged in and no `CLOUDFLARE_API_TOKEN`, starts `wrangler login --device` (one device-code confirmation)
   - Prompts hidden input for `GITHUB_TOKEN` and `OAUTH_APPROVE_PIN`; auto-generates `MCP_AUTH_TOKEN` / `OAUTH_SIGNING_SECRET` when omitted
   - Writes personal parameters to the gitignored `wrangler.local.jsonc` (never pollutes the repo), then runs `wrangler deploy --config wrangler.local.jsonc --secrets-file <0600 tmp json>` to create/update the Worker and upload all secrets atomically; the temp file is overwritten and deleted in `finally`
   - Runs a `/health` smoke check and prints a ready-to-paste Gemini MCP endpoint
   - Non-interactive: `--non-interactive` with env vars `GITHUB_TOKEN`, `OAUTH_APPROVE_PIN`, `ALLOWED_REPOS`, etc.
   - If `gh` CLI is installed and logged in, each whitelisted repo is checked for accessibility

2. Open **Gemini Web Developer Mode** ([https://gemini.google.com/devmode?hl=en](https://gemini.google.com/devmode?hl=en)) → **Choose an app** → **Connect to an MCP server** (older UI: **Change app** → **Create new**):
   - **MCP Server URL**: `https://<your-worker>.workers.dev/` (trailing slash required)
   - **Client ID**: matches `OAUTH_CLIENT_ID` (default `my-repo-gemini`; leave Client Secret blank) → click **Next**
   - On the **Connect this MCP server** page, tick the bottom risk-acceptance box, then click **Connect**
   - (If a Google account linking page appears) scroll to the bottom → **Agree and continue** → enter your `OAUTH_APPROVE_PIN` on the consent page → **Verify & Authorize**
   - Confirm **Save your custom app** (App name → **Connect**)

3. Once connected, add `OAUTH_DISABLE_REGISTER=true` (in `wrangler.local.jsonc` `vars` then redeploy, or via the dashboard; `keep_vars: true` preserves it across deploys) to lock down `/register` (`POST /register` returns `403`).

### Option B: Official Web Deploy Button (click **Deploy to Cloudflare** at the top of this page)

1. Click **Deploy to Cloudflare** at the top of this page and fill the encrypted secrets (`GITHUB_TOKEN`, `MCP_AUTH_TOKEN`, `OAUTH_APPROVE_PIN`, `OAUTH_SIGNING_SECRET`; for single-repo also `GITHUB_OWNER` + `GITHUB_REPO`, or use `ALLOWED_REPOS` + `DEFAULT_REPO` for multi-repo). `OAUTH_CLIENT_ID` is preconfigured as `my-repo-gemini` (and `keep_vars: true` preserves post-setup dashboard variables like `OAUTH_DISABLE_REGISTER=true`).
2. Complete Gemini connection as in Option A steps 2–3.

> **Option B field notes (verified since v2.3.1; docs synced to v3.0.0 — the legacy browser-automation walkthrough is now a fallback/historical option)**
> - The authorization chain is long by design: GitHub login → Authorize (Cloudflare Workers and Pages) → install the GitHub App (choose All repositories) → possibly a 6-digit GitHub Confirm access code. If the Authorize button appears unclickable, refresh or try another browser.
> - After the GitHub App install you may land on a "select a repository / create a Worker" page—that means the redirect lost context. **Return to this page and click Deploy to Cloudflare again** to get back to the setup form.
> - In the form: pick your Git account → tick "Create dedicated Git repository" → any project name (it becomes the new private repo name) → fill the encrypted fields → Deploy. Cloudflare creates a new private repo and pushes the template; your existing repo is untouched.
> - If the build log shows a failed bot build `Uploading template.`, don't panic: the follow-up empty-commit build usually succeeds—go by the latest `Ready` build; otherwise click Retry build.
> - After deploy, check Worker → Settings → Variables and Secrets: encrypted secrets + plaintext `OAUTH_CLIENT_ID=my-repo-gemini` (plus `ALLOWED_REPOS`, `DEFAULT_REPO` for multi-repo).
> - Variables added manually in the dashboard (e.g. `OAUTH_DISABLE_REGISTER=true`) trigger an immediate deploy, and `keep_vars: true` in `wrangler.jsonc` keeps them from being wiped by later auto builds on git push.

### Option C: Zero-Git Single-File Paste (beginners / without granting GitHub access to Cloudflare)

1. **GitHub** → create a fine-grained PAT scoped to your whitelisted repositories, with `Contents` + `Pull requests` = Read and write
2. **Cloudflare** → create an empty Worker, paste `worker.js`, edit `OWNER` / `REPO` at lines 8–9 (or set `ALLOWED_REPOS` / `DEFAULT_REPO` / `GITHUB_OWNER` / `GITHUB_REPO` env vars), then set `GITHUB_TOKEN`, `MCP_AUTH_TOKEN`, `OAUTH_APPROVE_PIN`, `OAUTH_SIGNING_SECRET` and `OAUTH_CLIENT_ID`, and deploy
3. **Gemini** → add the remote MCP in Developer Mode, enter the Worker URL, tick the risk checkbox, and enter the approval PIN

> Options A and B require authorizing GitHub for Cloudflare via the Deploy button (which also creates a new template repo). Choose Option C if you prefer not to; the Gemini steps are the same as Option A steps 2–3 (including Client ID and Save your custom app).

### Single Worker, Multi-Repo Whitelist

- `ALLOWED_REPOS`: comma-separated whitelist, e.g. `"acme/repo-a,acme/repo-b"`. If unset, the Worker falls back to the legacy `GITHUB_OWNER` + `GITHUB_REPO` single-repo config (zero-change upgrade).
- `DEFAULT_REPO`: target when `repo` is omitted (must be in the whitelist); defaults to the first whitelist entry.
- Calls may pass `repo: "acme/repo-a"` or a unique short name like `repo: "repo-a"`. Out-of-whitelist repos, path traversal (`../`), `?`, `#`, and URL-encoded input are rejected with the allowed list and never hit the GitHub API.
- Call `op: "repos"` in a new session to get `{ default_repo, allowed_repos }`.
- Personal whitelist and Worker name live only in the gitignored `wrangler.local.jsonc`, never in tracked files.
- Hot-update the whitelist without touching existing secrets:
  ```bash
  npm run repo:add -- acme/repo-c        # add --deploy to deploy immediately; interactive mode deploys if you type `y` within 3s
  npm run repo:remove -- acme/repo-a
  npm run repo:list
  ```

## Screenshots (Redacted)

<table>
<tr><td width="50%"><b>1. Cloudflare 1-Click Deploy: 6 encrypted fields</b><br>All values are masked as dots; <code>OAUTH_CLIENT_ID</code> defaults to <code>my-repo-gemini</code><br><img src="docs/screenshots/01-deploy-form.jpg" alt="Cloudflare deploy secrets form" width="100%"></td><td width="50%"><b>2. Worker → Settings → Variables and Secrets</b><br>6 encrypted secrets + plaintext <code>OAUTH_CLIENT_ID</code><br><img src="docs/screenshots/02-worker-vars.jpg" alt="Worker variables and secrets" width="100%"></td></tr>
<tr><td><b>3. Gemini Developer Mode: Connect to an MCP server</b><br>Enter the Worker URL (with trailing slash) and Client ID; leave Client secret blank<br><img src="docs/screenshots/03-gemini-connect-form.jpg" alt="Connect to an MCP server form" width="100%"></td><td><b>4. Connect this MCP server: tick the risk checkbox</b><br>The Connect button stays disabled until checked<br><img src="docs/screenshots/04-gemini-trust-checkbox.jpg" alt="Connect this MCP server trust page" width="100%"></td></tr>
<tr><td><b>5. Consent page: Owner Approval PIN</b><br>Enter the PIN configured in Cloudflare → Verify &amp; Authorize<br><img src="docs/screenshots/05-owner-approval-pin.jpg" alt="Owner Approval PIN page" width="100%"></td><td><b>6. Save your custom app</b><br>Confirm the app name and the <code>repo</code> tool → Connect<br><img src="docs/screenshots/06-save-custom-app.jpg" alt="Save your custom app" width="100%"></td></tr>
<tr><td><b>7. Connected</b><br>The Authentication panel shows Connected / Account linked<br><img src="docs/screenshots/07-connected.jpg" alt="Connected state" width="100%"></td><td></td></tr>
</table>

> Account names, sidebars, Worker names, repo names, URLs and emails in these screenshots are fully blacked out; no real identifiers are kept in this public repo.

## Prerequisites

- A GitHub account with a target repository
- A free Cloudflare account (no credit card required)
- You can access and sign in to [gemini.google.com](https://gemini.google.com), and your account has the Developer Mode entry
- A **personal Gmail account** with **Gemini Developer Mode** access and **Gemini Apps Activity** enabled ([https://myactivity.google.com/product/gemini](https://myactivity.google.com/product/gemini)). An English UI is a **Gemini client/account troubleshooting tip**, not a Worker server-side or OAuth consent-page hard requirement; the Worker consent page independently switches `lang="zh"` / `lang="en"` via `Accept-Language` (`?hl=en` works without changing account settings)
- If using **Gemini Tasks mode**, also enable *Settings → Task settings → Network access for remote computer*

> Developer Mode is rolled out gradually; if the entry is still missing, wait or try another account (tutorial §6.1).

## 5-Layer Defense-in-Depth Security Model

1. **Repo Whitelist Lock**: Only repos in `ALLOWED_REPOS` are reachable; out-of-whitelist and traversal requests are rejected before any GitHub API call (falls back to the legacy single-repo config — top-level `OWNER` / `REPO` overridden by `GITHUB_OWNER` / `GITHUB_REPO` env vars, env wins — when unset).
2. **Hard Write Guardrails**: Pushing to `master`, `main`, the repo's `default_branch`, `.git` (case-insensitive), or `.github/workflows` is rejected server-side; only non-protected branches + PRs are writable; the `ALLOWED_BRANCH_PREFIXES` env var and `FORBIDDEN_WRITE_PATHS` in `worker.js` tighten scoping further.
3. **Least-Privilege PAT**: Fine-grained token scoped only to whitelisted repositories, with just read + write files + open PR permissions.
4. **Owner Approval PIN**: OAuth `/authorize` requires a high-entropy `OAUTH_APPROVE_PIN` (recommended 12–16 alphanumeric chars) verified via constant-time SHA-256 comparison (`403` on mismatch).
5. **Short-Lived Signed Tokens**: HMAC-SHA256 stateless tokens (1-hour access token, 30-day sliding refresh window), mandatory PKCE S256, redirect URI host allowlist, and post-setup `/register` kill switch.

## Why not GitHub's Official Remote MCP?

| Dimension | GitHub Official Remote MCP (`api.githubcopilot.com/mcp/`) | This Repo (`gemini-mcp-github`) |
|---|---|---|
| **Web OAuth connectivity** | No OAuth Dynamic Client Registration (DCR); GitHub OAuth Apps require a `client_secret`, which suits IDE/CLI clients with static Bearer headers | Built-in standard OAuth 2.0 (DCR + mandatory PKCE + public-client compatible), ready out of the box for Gemini Web |
| **Web quota leverage** | Fine-grained tools (reading, branching, committing, and opening a PR take multiple rounds with larger schema overhead) | Single aggregated `repo` tool: `batch_read` reads 25 files per call, `ship_pr` commits multiple files atomically and opens a PR—collapsing many rounds into 1–2 |
| **Safety floor when delegating** | Relies on repository Rulesets and the `/readonly` path; designed as a general multi-repo ecosystem | Server-side repo whitelist lock + writes blocked to `main` / `master` / default branch and `.github/workflows`, safe enough to let the web client edit code |
| **Best fit** | IDE workflows (VS Code / Cursor / Claude Code) or managing Issues / Actions / multiple repos | Squeezing maximum value from a Gemini Web subscription at zero extra API cost while safely reading/PR-ing whitelisted private repos |

## Available MCP Tool Operations (`repo`)

| `op` | Capability |
| --- | --- |
| `list` | List directory entries or full recursive file tree (`recursive: true`) |
| `batch_read` | Read 1–25 UTF-8 text files with optional line ranges (streams with a 512 KiB per-file cap; skips binary files) |
| `commits` | List recent commits or inspect a single commit diff by `sha` |
| `ship_pr` | Atomically create/update a non-protected branch, write/delete files in 1 commit, and open/update a Pull Request |
| `repos` | Read-only: return `{ default_repo, allowed_repos }` |

All ops accept an optional `repo` (whitelisted `owner/repo` or unique short name) and annotate responses with the routed `owner/repo`.

## Known Limitations

- **Client Compatibility**: Standard MCP Streamable HTTP + OAuth 2.0 (PKCE S256) + direct static `Bearer` (`MCP_AUTH_TOKEN`). The OAuth flow has been verified end-to-end on **Gemini Web**; other clients supporting custom headers can connect via static Bearer.
- **GitHub Only**: GitLab / Gitea are not supported.
- **UTF-8 Plain Text Only**: `batch_read` enforces a 512 KiB streaming cap per file and skips binaries; `ship_pr` writes text only.
- **Whitelist Scope**: One Worker serves multiple repos via `ALLOWED_REPOS`; repos outside the whitelist are always rejected.
- **Stateless Auth Code**: Without KV storage, OAuth authorization codes are stateless signed tickets (2-minute TTL), theoretically replayable within the TTL; acceptable for self-hosting with PKCE + PIN. See [SECURITY.md](SECURITY.md) for the full threat model.

## Network & De-identification

- `*.workers.dev` is frequently DNS-polluted in mainland China. **Open the first OAuth consent page in your own browser** (where you enter the approval PIN), so that browser needs access to the domain — add `*.workers.dev` to your proxy rules, or bind a custom domain as in tutorial §3.4. **After authorization**, day-to-day MCP requests originate from Gemini's cloud and no longer traverse your local network.
- This repo contains no real accounts, tokens, or domains: `worker.js` is a de-identified template enforced by CI, and all UI screenshots are redacted.

## Common Gemini Web Gotchas

- Hidden low-contrast risk checkbox at the bottom of the Gemini connection modal (Next/Connect stays grey until checked).
- Browser autofill overwriting Client ID / Client Secret fields (`Ctrl+A` clear first).
- `error 13` or `Auth-required` after rotating secrets/redeploying: Gemini caches stale tokens — go to [https://gemini.google.com/customize/connectors](https://gemini.google.com/customize/connectors) → **Custom apps** → **...** on the app → **Disconnect** (unbind only; the app stays for reconnecting) or **Delete** (remove the app record), then recreate; don't edit worker code.
- Missing Developer Mode entry: try [https://gemini.google.com/devmode?hl=en](https://gemini.google.com/devmode?hl=en) first, and verify personal `@gmail.com` + 18+ + Gemini Apps Activity enabled.
- Gemini Tasks mode failing to reach your Worker: enable *Settings → Task settings → Network access for remote computer*.

## Retiring an Old MCP (3-Step Cleanup)

Canonical entry: [https://gemini.google.com/customize/connectors](https://gemini.google.com/customize/connectors) → **Custom apps** → **...** on the old app → **Disconnect** (unbind only; keeps the app) / **Delete** (removes the app record).

When retiring an old deployment (switching to a new Worker or shutting down), complete all three steps — unbinding the frontend alone leaves the Worker and PAT alive:

1. **Frontend unbind** — open the entry above → **Custom apps** → old app → **...** → **Disconnect**; pick **Delete** if you won't reconnect
2. **Destroy the old Cloudflare Worker** — Cloudflare dashboard → Workers & Pages → select the old Worker → Settings → Delete, or `npx wrangler delete --name <old-worker-name>`. The old hostname and its Secrets go with it
3. **Destroy the old PAT** — GitHub → Settings → Developer settings → Fine-grained tokens → select the old token → Delete

> Reconnecting only (keeping the Worker and PAT): do step 1 only (**Disconnect / Delete**), then reconnect via **Quick Start**.

## Local Development & Hygiene

- `npm run check && npm test && npm run hygiene` matches CI. The hygiene gate blocks real `*.workers.dev` hostnames (case-insensitive), local machine paths (drive letters / `/Users` / `/root` / UNC), personal emails, tokens, and tracked or staged local artifacts (`.workbuddy*`, `.shots`, `.hygiene-deny.local`, `wrangler.local.jsonc`, `*.log`, `*.local.md`, `*.key|pem|pid`).
- It also reads optional local-only deny terms from `.hygiene-deny.local` (gitignored, never stage it) so your private project names never need to be published.
- `npm run hooks` enables the bundled pre-commit hook (`.githooks/pre-commit`) once per clone; every commit is scanned before it is created.

## License

[MIT](LICENSE)
