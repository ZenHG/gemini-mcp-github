# Security Policy / 安全政策

## Reporting a Vulnerability / 报告安全漏洞

Please **do not** open a public GitHub Issue for security vulnerabilities.
请**不要**通过公开 Issue 提交安全漏洞。

Use **GitHub Private Vulnerability Reporting** directly in this repository:
请直接通过本仓库的 GitHub 私密漏洞报告入口提交：

- https://github.com/ZenHG/gemini-mcp-github/security/advisories/new

## Security Architecture & Known Tradeoffs / 安全架构与已知取舍

### Enforced Server-Side Guardrails
- **Repository whitelist isolation**: All GitHub API requests are pinned to repos in `ALLOWED_REPOS` (or the legacy `GITHUB_OWNER` / `GITHUB_REPO` target when unset).
- **Protected branches**: Direct writes to `master`, `main`, and the repository's live `default_branch` are rejected by `worker.js`.
- **Protected paths**: Writes to `.github/workflows`, `.git` (case-insensitive), traversal segments (`..`), backslashes, and control characters are blocked.
- **OAuth 2.0 hardening**: Mandatory PKCE `S256`, HTTPS redirect host allowlist, constant-time PIN comparison (`OAUTH_APPROVE_PIN`), fail-closed startup when secrets or repo target are missing, and `/register` lockdown via `OAUTH_DISABLE_REGISTER=true`.
- **Memory & payload bounds**: `batch_read` limits calls to 25 files, streams responses with a hard 512 KiB per-file abort, and skips binary files containing `0x00`.

### Intentional Architecture Tradeoffs (Zero-KV Design)
1. **Stateless authorization codes**: Because this template uses zero external storage (no Cloudflare KV/D1), OAuth `code` values are HMAC-signed stateless tickets valid for 2 minutes rather than single-use database records. Risk is mitigated by mandatory PKCE `S256`, high-entropy `OAUTH_APPROVE_PIN` (12–16 alphanumeric chars), and redirect URI allowlisting.
2. **Rate limiting**: Workers are stateless; for additional brute-force resistance on `/authorize`, configure a Cloudflare WAF Rate Limiting rule on `/authorize` (available on the free plan).
3. **Public OAuth client compatibility**: `/register` never returns `OAUTH_CLIENT_SECRET`, and `/token` permits public-client PKCE flows when `client_secret` is omitted. Do not rely on `OAUTH_CLIENT_SECRET` as the primary defense.
