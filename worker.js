// SPDX-License-Identifier: MIT
// worker.js —— 单工具聚合 GitHub MCP 模板（1 次授权 · 锁死单仓库 · 物理禁写 master/main/默认分支）
// ⚠️ 部署前请修改下面 OWNER / REPO 两个常量，或在 Cloudflare 环境变量中设置 GITHUB_OWNER / GITHUB_REPO（env 优先）。
// PROTECTED_BRANCHES 是静态第一层；opShipPr 还会实时读取 default_branch 做第二层禁推，二者互补。
// 鉴权：MCP 端点支持直连 Bearer（MCP_AUTH_TOKEN）或 OAuth 2.0 签发的短效签名 access_token；
// OAuth 2.0（授权码 + 强制 PKCE S256 + 主人审批口令 OAUTH_APPROVE_PIN + redirect_uri 白名单），供 Gemini 网页版连接。

const OWNER = "<YOUR_GITHUB_USER>"; // ← 必改：你的 GitHub 用户名
const REPO = "<YOUR_REPO>"; // ← 必改：你的私有仓库名
const PROTECTED_BRANCHES = new Set(["master", "main"]);
const MAX_BATCH_READ = 25; // 适配 Cloudflare Workers 免费版单次 50 subrequests 限制
// 全模块共用的 UTF-8 编码器：batch_read 体积判定、safeEqual / HMAC / b64url 都走它。
// 声明放在顶部（而不是 OAuth 段），让「用它的函数在下方」这条顺序一眼可见。
const enc = new TextEncoder();

// 可选：绝对不许 AI 改写的文件（仓库内相对路径，大小写不敏感）。
// 留空 = 只靠分支守卫保护。想保护某些关键文件就把路径填进来，例如：
//   "config/prod.env",
//   "docs/LEGAL.md"
// ⚠️ 这里必须走归一化（trim + 去首尾斜杠 + toLowerCase），因为 validateWritePath
// 查的是 toLowerCase() 后的路径；Set 里直接写大写会永远匹配不上，守卫静默失效。
const FORBIDDEN_WRITE_PATHS = new Set(
  [
  ].map((p) => String(p).trim().replace(/^\/+|\/+$/g, "").toLowerCase())
);

const MAX_READ_BYTES = 512 * 1024; // 单文件读取上限 512 KiB，防大文件/二进制撑爆上下文与 Worker 内存

const DEFAULT_ALLOWED_REDIRECT_HOSTS = [
  "gemini.google.com",
  "aistudio.google.com",
  ".google.com",
  ".googleusercontent.com",
  ".googleapis.com"
];

const REPO_PART_RE = /^[A-Za-z0-9_.-]+$/;
const WORKER_VERSION = "3.0.0";

function normalizeRepoTarget(raw) {
  const s = String(raw ?? "").trim();
  if (!s || /[\s?#%\\]/.test(s) || s.includes("..")) return null;
  const parts = s.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!REPO_PART_RE.test(owner) || !REPO_PART_RE.test(repo)) return null;
  if (owner === "." || repo === ".") return null;
  return { owner, repo, full: `${owner}/${repo}` };
}

// 白名单解析：优先 ALLOWED_REPOS；未配置时回退旧 GITHUB_OWNER + GITHUB_REPO 单仓配置（100% 向后兼容）
function getWhitelistConfig(env) {
  const entries = [];
  const rawAllowed = String(env?.ALLOWED_REPOS || "").trim();
  if (rawAllowed) {
    for (const piece of rawAllowed.split(",")) {
      const t = piece.trim();
      if (!t) continue;
      const n = normalizeRepoTarget(t);
      if (!n) {
        throw new Error(
          `Worker misconfigured: invalid ALLOWED_REPOS entry "${t}". Expected comma-separated owner/repo list.`
        );
      }
      if (!entries.some((e) => e.full.toLowerCase() === n.full.toLowerCase())) entries.push(n);
    }
  }
  if (entries.length === 0) {
    const owner = String(env?.GITHUB_OWNER || OWNER).trim();
    const repo = String(env?.GITHUB_REPO || REPO).trim();
    if (
      !owner ||
      !repo ||
      owner === "<YOUR_GITHUB_USER>" ||
      repo === "<YOUR_REPO>" ||
      /[\s/<>\\]/.test(owner) ||
      /[\s/<>\\]/.test(repo)
    ) {
      throw new Error(
        "Worker misconfigured: configure GITHUB_OWNER and GITHUB_REPO env vars (or replace OWNER / REPO constants at the top of worker.js)."
      );
    }
    entries.push({ owner, repo, full: `${owner}/${repo}` });
  }
  let defaultTarget = entries[0];
  const rawDefault = String(env?.DEFAULT_REPO || "").trim();
  if (rawDefault) {
    const n = normalizeRepoTarget(rawDefault);
    const hit = n && entries.find((e) => e.full.toLowerCase() === n.full.toLowerCase());
    if (!hit) {
      throw new Error(
        `Worker misconfigured: DEFAULT_REPO "${rawDefault}" is not in ALLOWED_REPOS [${entries.map((e) => e.full).join(", ")}].`
      );
    }
    defaultTarget = hit;
  }
  return { entries, defaultTarget };
}

function repoRejected(requested, cfg, code, reason) {
  const err = new Error(
    JSON.stringify({
      error: code,
      message: reason,
      requested: String(requested ?? ""),
      default_repo: cfg.defaultTarget.full,
      allowed_repos: cfg.entries.map((e) => e.full)
    })
  );
  err.code = code;
  return err;
}

// 严格白名单路由：未传 repo 用 DEFAULT_REPO（或白名单首项）；越权/非法一律拒绝，不发任何 GitHub 请求
export function resolveTargetRepo(requestedRepo, env) {
  const cfg = getWhitelistConfig(env);
  const req = requestedRepo == null ? "" : String(requestedRepo).trim();
  if (!req) return { owner: cfg.defaultTarget.owner, repo: cfg.defaultTarget.repo };

  if (/[\s?#%\\]/.test(req) || req.includes("..")) {
    throw repoRejected(req, cfg, "invalid_repo", `Invalid repo "${req}": query strings, fragments, URL encoding, backslashes and path traversal are forbidden.`);
  }
  if (req.includes("/")) {
    const n = normalizeRepoTarget(req);
    if (!n) {
      throw repoRejected(req, cfg, "invalid_repo", `Invalid repo "${req}": expected "owner/repo" using only [A-Za-z0-9_.-].`);
    }
    const hit = cfg.entries.find((e) => e.full.toLowerCase() === n.full.toLowerCase());
    if (!hit) {
      throw repoRejected(req, cfg, "repo_not_allowed", `Repo "${req}" is not in the whitelist. Allowed repos: [${cfg.entries.map((e) => e.full).join(", ")}]. Default: ${cfg.defaultTarget.full}.`);
    }
    return { owner: hit.owner, repo: hit.repo };
  }
  if (!REPO_PART_RE.test(req) || req === "." || req === "..") {
    throw repoRejected(req, cfg, "invalid_repo", `Invalid repo "${req}".`);
  }
  const matches = cfg.entries.filter((e) => e.repo.toLowerCase() === req.toLowerCase());
  if (matches.length === 0) {
    throw repoRejected(req, cfg, "repo_not_allowed", `Repo "${req}" is not in the whitelist. Allowed repos: [${cfg.entries.map((e) => e.full).join(", ")}]. Default: ${cfg.defaultTarget.full}.`);
  }
  if (matches.length > 1) {
    throw repoRejected(req, cfg, "ambiguous_repo", `Short repo name "${req}" is ambiguous: matches [${matches.map((e) => e.full).join(", ")}]. Pass full "owner/repo".`);
  }
  return { owner: matches[0].owner, repo: matches[0].repo };
}

function getRepoTarget(env) {
  return resolveTargetRepo("", env);
}

function whitelistSummary(env) {
  try {
    const cfg = getWhitelistConfig(env);
    return { allowed: cfg.entries.map((e) => e.full), defaultRepo: cfg.defaultTarget.full };
  } catch {
    return { allowed: [], defaultRepo: "" };
  }
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version"
};

function getTools(env) {
  const { allowed, defaultRepo } = whitelistSummary(env);
  const allowedText = allowed.length ? allowed.join(", ") : "(not configured)";
  const defaultText = defaultRepo || "(not configured)";
  return [
  {
    name: "repo",
    description:
      `Unified MCP tool routed by a strict repo whitelist. Allowed repos: [${allowedText}]; default: ${defaultText}. Supports: ` +
      "repos (list allowed repos & default), list (directory/tree listing), batch_read (read 1..25 plain-text files with optional line ranges), " +
      "commits (list recent commits or inspect a single commit diff), and " +
      "ship_pr (atomically create/update a non-master/main branch, push/delete multiple files in 1 commit, and open/update a Pull Request).",
    inputSchema: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["repos", "list", "batch_read", "commits", "ship_pr"],
          description: "Operation to perform."
        },
        repo: {
          type: "string",
          description: `[all ops] Optional target repo. Allowed: [${allowedText}]. Short repo name is accepted only when unique. Default: ${defaultText}.`
        },
        // --- list ---
        path: {
          type: "string",
          description: "[list / commits] Relative repo path (empty for root)."
        },
        recursive: {
          type: "boolean",
          description: "[list] If true, recursively list all files under path in 1 API call."
        },
        ref: {
          type: "string",
          description: "[list / batch_read / commits] Optional branch, tag, or commit SHA."
        },
        // --- batch_read ---
        paths: {
          type: "array",
          items: { type: "string" },
          description: "[batch_read] Shorthand array of file paths to read (max 25)."
        },
        items: {
          type: "array",
          description: "[batch_read] Fine-grained file reads with per-file 1-based line ranges (max 25).",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              start_line: { type: "integer", minimum: 1 },
              end_line: { type: "integer", minimum: 1 }
            },
            required: ["path"]
          }
        },
        start_line: {
          type: "integer",
          minimum: 1,
          description: "[batch_read] Default 1-based start line applied when item omits start_line."
        },
        end_line: {
          type: "integer",
          minimum: 1,
          description: "[batch_read] Default 1-based inclusive end line applied when item omits end_line."
        },
        // --- commits ---
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 30,
          description: "[commits] Number of recent commits to list (default 10)."
        },
        sha: {
          type: "string",
          description: "[commits] Specific commit SHA to inspect file stats (and optional diff patch)."
        },
        include_patch: {
          type: "boolean",
          description: "[commits] When sha is set, include unified diff patches for changed files."
        },
        // --- ship_pr ---
        branch: {
          type: "string",
          description: "[ship_pr] Target working branch name (master/main strictly forbidden)."
        },
        base: {
          type: "string",
          description: "[ship_pr] Base branch to branch from and target with PR (defaults to the repo's default branch)."
        },
        message: {
          type: "string",
          description: "[ship_pr] Git commit message."
        },
        files: {
          type: "array",
          description: "[ship_pr] UTF-8 text files to create or overwrite atomically in 1 commit.",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              content: { type: "string" }
            },
            required: ["path", "content"]
          }
        },
        delete_paths: {
          type: "array",
          items: { type: "string" },
          description: "[ship_pr] Optional relative file paths to delete in the same commit."
        },
        create_pr: {
          type: "boolean",
          description: "[ship_pr] Whether to open/update a PR after pushing (default: true)."
        },
        pr_title: {
          type: "string",
          description: "[ship_pr] PR title (defaults to commit message first line)."
        },
        pr_body: {
          type: "string",
          description: "[ship_pr] PR description in Markdown."
        },
        draft: {
          type: "boolean",
          description: "[ship_pr] Create new PR as draft (default: false)."
        }
      },
      required: ["op"]
    }
  }
  ];
}

function jsonResp(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS, ...extraHeaders }
  });
}

function cleanPath(p = "", allowEmpty = false) {
  const trimmed = String(p ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) {
    if (allowEmpty) return "";
    throw new Error("Path must not be empty.");
  }
  if (/[\x00-\x1f\x7f\\]/.test(trimmed)) {
    throw new Error(`Forbidden or invalid path: "${p}"`);
  }
  const segs = trimmed.split("/");
  if (segs.some((s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git")) {
    throw new Error(`Forbidden or invalid path: "${p}"`);
  }
  return trimmed;
}

function validateWritePath(p) {
  const clean = cleanPath(p);
  const lower = clean.toLowerCase();
  if (lower === ".github/workflows" || lower.startsWith(".github/workflows/")) {
    throw new Error(`Write blocked by Worker guardrail: modifying GitHub Actions workflow "${clean}" is forbidden.`);
  }
  if (FORBIDDEN_WRITE_PATHS.has(lower)) {
    throw new Error(`Write blocked by Worker guardrail: protected path "${clean}" cannot be modified.`);
  }
  return clean;
}

function validateBranchName(branch, { forbidProtected = false, env = null } = {}) {
  const b = String(branch ?? "").trim();
  if (!b) throw new Error("Branch name is required.");
  if (
    b.startsWith("/") ||
    b.endsWith("/") ||
    b.startsWith("refs/") ||
    b.includes("..") ||
    b.includes("//") ||
    /[\s~^:?*\[\\]/.test(b) ||
    b.toUpperCase() === "HEAD"
  ) {
    throw new Error(`Invalid branch name: "${branch}"`);
  }
  if (forbidProtected && PROTECTED_BRANCHES.has(b.toLowerCase())) {
    throw new Error(`Write blocked by Worker guardrail: pushing to protected branch "${b}" is forbidden.`);
  }
  if (forbidProtected && env?.ALLOWED_BRANCH_PREFIXES) {
    const prefixes = String(env.ALLOWED_BRANCH_PREFIXES)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (prefixes.length > 0 && !prefixes.some((pre) => b.startsWith(pre))) {
      throw new Error(
        `Write blocked by Worker guardrail: branch "${b}" must start with one of [${prefixes.join(", ")}].`
      );
    }
  }
  return b;
}

function encodePathSegments(str) {
  return str.split("/").map(encodeURIComponent).join("/");
}

function ghHeaders(env, accept = "application/vnd.github+json") {
  if (!env.GITHUB_TOKEN) {
    throw new Error("Worker secret GITHUB_TOKEN is not configured.");
  }
  return {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: accept,
    "User-Agent": "unified-github-mcp",
    "X-GitHub-Api-Version": "2022-11-28"
  };
}

async function ghJson(url, env, options = {}) {
  const headers = { ...ghHeaders(env), ...(options.headers || {}) };
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(url, { ...options, headers });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GitHub API ${res.status} (${options.method || "GET"} ${url}): ${errText.slice(0, 600)}`);
  }
  return res.json();
}

// 精确匹配分支 HEAD SHA，避免 GitHub /git/ref 在存在同名分支前缀时返回数组导致误判
async function getBranchHeadSha(branch, env, target) {
  const { owner, repo } = target;
  const url = `https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${encodePathSegments(branch)}`;
  const res = await fetch(url, { headers: ghHeaders(env) });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status} reading ref "${branch}": ${(await res.text()).slice(0, 400)}`);
  }
  const data = await res.json();
  const targetRef = `refs/heads/${branch}`;
  if (Array.isArray(data)) {
    const exact = data.find((r) => r.ref === targetRef);
    return exact?.object?.sha || null;
  }
  return data.ref === targetRef ? data.object?.sha || null : null;
}

// 仓库默认分支探测：未显式传 base 时用，避免硬编码 "master" 在 main 仓库上直接撞 404。
async function getDefaultBranch(env, target) {
  const { owner, repo } = target;
  const repoMeta = await ghJson(`https://api.github.com/repos/${owner}/${repo}`, env);
  return validateBranchName(repoMeta?.default_branch || "main", { forbidProtected: false });
}

// ---------- op: list ----------
async function opList(args, env) {
  const { owner, repo } = resolveTargetRepo(args?.repo, env);
  const dirPath = cleanPath(args?.path || "", true);
  const ref = args?.ref ? String(args.ref).trim() : "";

  if (args?.recursive) {
    const treeRef = ref || "HEAD";
    const url = `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(treeRef)}?recursive=1`;
    const data = await ghJson(url, env);
    const prefix = dirPath ? `${dirPath}/` : "";
    const matched = (data.tree || []).filter((e) => !prefix || e.path.startsWith(prefix));
    const lines = matched.map((e) =>
      `${e.type === "tree" ? "[DIR] " : "[FILE]"} ${e.path}${e.size != null ? ` (${e.size} B)` : ""}`
    );
    const truncNote = data.truncated ? "\n[WARNING] Tree output truncated by GitHub API." : "";
    return `# list (recursive) ${owner}/${repo} ${dirPath || "/"} @ ${treeRef} | ${matched.length} entries\n\n${lines.join("\n")}${truncNote}`;
  }

  const encoded = dirPath ? encodePathSegments(dirPath) : "";
  const url = new URL(`https://api.github.com/repos/${owner}/${repo}/contents/${encoded}`);
  if (ref) url.searchParams.set("ref", ref);
  const data = await ghJson(url.toString(), env);
  if (!Array.isArray(data)) {
    throw new Error(`Path "${dirPath}" is a file, not a directory.`);
  }
  const lines = data.map((item) =>
    `${item.type === "dir" ? "[DIR] " : "[FILE]"} ${item.path} (${item.size} B)`
  );
  return `# list ${owner}/${repo} ${dirPath || "/"}${ref ? ` @ ${ref}` : ""} | ${data.length} entries\n\n${lines.join("\n")}`;
}

// 流式读取响应体，超过上限立即 cancel，防止 chunked 大文件撑爆 Worker 内存
async function readTextWithLimit(res, maxBytes) {
  if (!res.body) {
    const raw = await res.text();
    const byteLen = enc.encode(raw).byteLength;
    if (byteLen > maxBytes) return { exceeded: true, binary: false, byteLen, raw: "" };
    if (raw.includes("\u0000")) return { exceeded: false, binary: true, byteLen, raw: "" };
    return { exceeded: false, binary: false, byteLen, raw };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.includes(0)) {
        await reader.cancel();
        return { exceeded: false, binary: true, byteLen: totalBytes + value.byteLength, raw: "" };
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return { exceeded: true, binary: false, byteLen: totalBytes, raw: "" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  if (merged.includes(0)) {
    return { exceeded: false, binary: true, byteLen: totalBytes, raw: "" };
  }
  return { exceeded: false, binary: false, byteLen: totalBytes, raw: new TextDecoder().decode(merged) };
}

// ---------- op: batch_read ----------
async function opBatchRead(args, env) {
  const { owner, repo } = resolveTargetRepo(args?.repo, env);
  const ref = args?.ref ? String(args.ref).trim() : "";
  const defaultStart = Number(args?.start_line) || 1;
  const defaultEnd = Number(args?.end_line) || 0;

  let requests = [];
  if (Array.isArray(args?.items) && args.items.length > 0) {
    requests = args.items.map((it) => ({
      path: cleanPath(it?.path),
      start_line: Number(it?.start_line) || defaultStart,
      end_line: Number(it?.end_line) || defaultEnd
    }));
  } else if (Array.isArray(args?.paths) && args.paths.length > 0) {
    requests = args.paths.map((p) => ({
      path: cleanPath(p),
      start_line: defaultStart,
      end_line: defaultEnd
    }));
  } else if (args?.path) {
    requests = [{ path: cleanPath(args.path), start_line: defaultStart, end_line: defaultEnd }];
  } else {
    throw new Error("batch_read requires 'items', 'paths', or 'path'.");
  }

  if (requests.length > MAX_BATCH_READ) {
    throw new Error(`batch_read supports at most ${MAX_BATCH_READ} files per call (received ${requests.length}).`);
  }

  const blocks = await Promise.all(
    requests.map(async (req) => {
      try {
        const url = new URL(`https://api.github.com/repos/${owner}/${repo}/contents/${encodePathSegments(req.path)}`);
        if (ref) url.searchParams.set("ref", ref);
        const res = await fetch(url.toString(), {
          headers: ghHeaders(env, "application/vnd.github.raw+json")
        });
        if (!res.ok) {
          return `# ${req.path} | ERROR ${res.status}\n${(await res.text()).slice(0, 300)}`;
        }
        // 体积预检：Content-Length 有时缺失（chunked），所以下面读入后还有一道硬兜底。
        const contentLength = Number(res.headers.get("content-length") || 0);
        if (contentLength > MAX_READ_BYTES) {
          await res.body?.cancel();
          return `# ${req.path} | SKIPPED (file size ${contentLength} B exceeds ${MAX_READ_BYTES} B limit)`;
        }
        const readRes = await readTextWithLimit(res, MAX_READ_BYTES);
        if (readRes.exceeded) {
          return `# ${req.path} | SKIPPED (file size >${MAX_READ_BYTES} B exceeds ${MAX_READ_BYTES} B limit)`;
        }
        if (readRes.binary) {
          return `# ${req.path} | SKIPPED (binary file detected)`;
        }
        const raw = readRes.raw;
        const lines = raw.split(/\r?\n/);
        const total = lines.length;
        const start = Math.max(1, req.start_line || 1);
        const end = req.end_line > 0 ? Math.min(total, req.end_line) : total;
        const sha = (res.headers.get("etag") || "").replace(/^W\/|"/g, "");
        const header = `# ${req.path} | lines ${start}-${end} of ${total}${sha ? ` | sha: ${sha}` : ""}`;
        return `${header}\n\n${lines.slice(start - 1, end).join("\n")}`;
      } catch (err) {
        return `# ${req.path} | ERROR\n${String(err.message || err)}`;
      }
    })
  );

  return `# repo: ${owner}/${repo}\n\n${blocks.join("\n\n============================================================\n\n")}`;
}

// ---------- op: commits ----------
async function opCommits(args, env) {
  const { owner, repo } = resolveTargetRepo(args?.repo, env);
  if (args?.sha) {
    const sha = String(args.sha).trim();
    const url = `https://api.github.com/repos/${owner}/${repo}/commits/${encodeURIComponent(sha)}`;
    const c = await ghJson(url, env);
    const files = (c.files || []).map((f) => {
      const meta = `- [${f.status}] ${f.filename} (+${f.additions}/-${f.deletions})`;
      if (args?.include_patch && f.patch) {
        return `${meta}\n\`\`\`diff\n${f.patch}\n\`\`\``;
      }
      return meta;
    });
    return [
      `# commit ${owner}/${repo} ${c.sha}`,
      `Author: ${c.commit?.author?.name} <${c.commit?.author?.email}> (${c.commit?.author?.date})`,
      `Message:\n${c.commit?.message || ""}`,
      `Stats: +${c.stats?.additions ?? 0} / -${c.stats?.deletions ?? 0} (${c.files?.length ?? 0} files)`,
      "",
      ...files
    ].join("\n");
  }

  const limit = Math.min(30, Math.max(1, Number(args?.limit) || 10));
  const url = new URL(`https://api.github.com/repos/${owner}/${repo}/commits`);
  url.searchParams.set("per_page", String(limit));
  if (args?.ref) url.searchParams.set("sha", String(args.ref).trim());
  if (args?.path) url.searchParams.set("path", cleanPath(args.path));

  const list = await ghJson(url.toString(), env);
  const lines = list.map((c) => {
    const shortSha = (c.sha || "").slice(0, 8);
    const date = c.commit?.author?.date || "";
    const firstLine = (c.commit?.message || "").split(/\r?\n/)[0];
    return `${shortSha} | ${date} | ${firstLine}`;
  });
  return `# commits ${owner}/${repo} (${lines.length})\n\n${lines.join("\n")}`;
}

// ---------- op: ship_pr（原子建分支 + 单 Commit 推/删多文件 + 创建或更新 PR）----------
async function opShipPr(args, env) {
  const target = resolveTargetRepo(args?.repo, env);
  const { owner, repo } = target;
  const branch = validateBranchName(args?.branch, { forbidProtected: true, env });
  const defaultBranch = await getDefaultBranch(env, target);
  if (branch.toLowerCase() === defaultBranch.toLowerCase()) {
    throw new Error(`Write blocked by Worker guardrail: pushing to default branch "${branch}" is forbidden.`);
  }
  const base = args?.base
    ? validateBranchName(args.base, { forbidProtected: false })
    : defaultBranch;
  if (branch.toLowerCase() === base.toLowerCase()) {
    throw new Error(`Target branch "${branch}" must differ from base branch "${base}".`);
  }

  const message = String(args?.message || "").trim();
  if (!message) throw new Error("ship_pr requires a non-empty commit 'message'.");

  const files = Array.isArray(args?.files) ? args.files : [];
  const deletePaths = Array.isArray(args?.delete_paths) ? args.delete_paths : [];
  if (files.length === 0 && deletePaths.length === 0) {
    throw new Error("ship_pr requires at least one entry in 'files' or 'delete_paths'.");
  }

  // 1. 构造单次 Git Tree 变更项（保留 .sh 可执行权限 100755，拦截 CI 工作流与 FORBIDDEN_WRITE_PATHS 里的路径）
  const treeEntries = [];
  const seen = new Set();
  for (const f of files) {
    const p = validateWritePath(f?.path);
    if (typeof f?.content !== "string") {
      throw new Error(`File "${p}" must provide string 'content'.`);
    }
    if (seen.has(p)) throw new Error(`Duplicate file path in request: "${p}"`);
    seen.add(p);
    const mode = p.endsWith(".sh") ? "100755" : "100644";
    treeEntries.push({ path: p, mode, type: "blob", content: f.content });
  }
  for (const dp of deletePaths) {
    const p = validateWritePath(dp);
    if (seen.has(p)) throw new Error(`Path "${p}" appears in both files and delete_paths.`);
    seen.add(p);
    treeEntries.push({ path: p, mode: "100644", type: "blob", sha: null });
  }

  // 2. 定位父提交（优先目标分支，不存在则基于 base 分支）
  let branchExisted = true;
  let parentCommitSha = await getBranchHeadSha(branch, env, target);
  if (!parentCommitSha) {
    branchExisted = false;
    parentCommitSha = await getBranchHeadSha(base, env, target);
    if (!parentCommitSha) {
      throw new Error(`Base branch "${base}" does not exist.`);
    }
  }

  // 3. 获取父提交的 Tree SHA -> 创建新 Tree -> 创建新 Commit
  const parentCommit = await ghJson(
    `https://api.github.com/repos/${owner}/${repo}/git/commits/${parentCommitSha}`,
    env
  );
  const newTree = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/trees`, env, {
    method: "POST",
    body: JSON.stringify({ base_tree: parentCommit.tree.sha, tree: treeEntries })
  });
  const newCommit = await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/commits`, env, {
    method: "POST",
    body: JSON.stringify({ message, tree: newTree.sha, parents: [parentCommitSha] })
  });

  // 4. 原子创建或快进更新目标分支（仅在新 Commit 成功后写入 ref，杜绝空分支残留）
  if (!branchExisted) {
    await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/refs`, env, {
      method: "POST",
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: newCommit.sha })
    });
  } else {
    await ghJson(
      `https://api.github.com/repos/${owner}/${repo}/git/refs/heads/${encodePathSegments(branch)}`,
      env,
      { method: "PATCH", body: JSON.stringify({ sha: newCommit.sha, force: false }) }
    );
  }

  // 5. 自动创建或复用/更新 Pull Request
  const shouldCreatePr = args?.create_pr !== false;
  let prSummary = "PR: skipped (create_pr=false)";
  if (shouldCreatePr) {
    const pullsUrl = new URL(`https://api.github.com/repos/${owner}/${repo}/pulls`);
    pullsUrl.searchParams.set("state", "open");
    pullsUrl.searchParams.set("head", `${owner}:${branch}`);
    pullsUrl.searchParams.set("base", base);
    const openPrs = await ghJson(pullsUrl.toString(), env);

    if (openPrs.length > 0) {
      let pr = openPrs[0];
      if (args?.pr_title || args?.pr_body !== undefined) {
        const patchBody = {};
        if (args.pr_title) patchBody.title = String(args.pr_title);
        if (args.pr_body !== undefined) patchBody.body = String(args.pr_body);
        pr = await ghJson(`https://api.github.com/repos/${owner}/${repo}/pulls/${pr.number}`, env, {
          method: "PATCH",
          body: JSON.stringify(patchBody)
        });
        prSummary = `PR: updated #${pr.number} -> ${pr.html_url}`;
      } else {
        prSummary = `PR: existing #${pr.number} -> ${pr.html_url}`;
      }
    } else {
      const prTitle = String(args?.pr_title || message.split(/\r?\n/)[0]).trim();
      const pr = await ghJson(`https://api.github.com/repos/${owner}/${repo}/pulls`, env, {
        method: "POST",
        body: JSON.stringify({
          title: prTitle,
          body: String(args?.pr_body || ""),
          head: branch,
          base,
          draft: Boolean(args?.draft)
        })
      });
      prSummary = `PR: created #${pr.number} -> ${pr.html_url}`;
    }
  }

  return [
    `# ship_pr OK (${owner}/${repo})`,
    `Branch: ${branch} (${branchExisted ? "updated" : `created from ${base}`})`,
    `Commit: ${newCommit.sha}`,
    `Changes: ${files.length} written, ${deletePaths.length} deleted`,
    prSummary
  ].join("\n");
}

async function handleToolCall(name, args, env) {
  if (name !== "repo") {
    throw new Error(`Unknown tool: ${name}`);
  }
  switch (args?.op) {
    case "repos": {
      const cfg = getWhitelistConfig(env);
      return JSON.stringify(
        { default_repo: cfg.defaultTarget.full, allowed_repos: cfg.entries.map((e) => e.full) },
        null,
        2
      );
    }
    case "list":
      return opList(args, env);
    case "batch_read":
      return opBatchRead(args, env);
    case "commits":
      return opCommits(args, env);
    case "ship_pr":
      return opShipPr(args, env);
    default:
      throw new Error(`Unsupported op "${args?.op}". Expected one of: repos, list, batch_read, commits, ship_pr.`);
  }
}

// ───────────── OAuth 2.0（授权码 + 强制 PKCE S256 + 主人 PIN 审批），给 Gemini 网页版用 ─────────────

function b64urlFromBytes(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const base = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const padded = base + "=".repeat((4 - (base.length % 4)) % 4);
  const s = atob(padded);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b))
  ]);
  const ba = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(ba, bb);
  }
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

async function hmacKey(secret, usages = ["sign"]) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, usages);
}

async function signPayload(payload, secret) {
  const body = b64urlFromBytes(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret, ["sign"]), enc.encode(body));
  return `${body}.${b64urlFromBytes(sig)}`;
}

async function verifyPayload(token, secret) {
  if (!secret) return null;
  const parts = String(token || "").split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [body, sig] = parts;
  let sigBytes;
  try {
    sigBytes = b64urlDecode(sig);
  } catch {
    return null;
  }
  const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret, ["verify"]), sigBytes, enc.encode(body));
  if (!ok) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

async function s256(verifier) {
  return b64urlFromBytes(await crypto.subtle.digest("SHA-256", enc.encode(verifier)));
}

// 隔离所有凭据职责：绝不将 MCP_AUTH_TOKEN 回退为 OAuth client_secret
function oauthCfg(env) {
  return {
    id: env.OAUTH_CLIENT_ID || "local-mcp-client",
    clientSecret: env.OAUTH_CLIENT_SECRET || "",
    signingSecret: env.OAUTH_SIGNING_SECRET || env.MCP_AUTH_TOKEN || "",
    approvePin: env.OAUTH_APPROVE_PIN || "",
    disableRegister: String(env.OAUTH_DISABLE_REGISTER || "").toLowerCase() === "true"
  };
}

function isAllowedRedirectUri(rawUri, env) {
  let u;
  try {
    u = new URL(String(rawUri || ""));
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  const list = env.OAUTH_ALLOWED_REDIRECT_HOSTS
    ? String(env.OAUTH_ALLOWED_REDIRECT_HOSTS)
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : DEFAULT_ALLOWED_REDIRECT_HOSTS;
  return list.some((rule) =>
    rule.startsWith(".") ? host.endsWith(rule) && host.length > rule.length : host === rule
  );
}

function metaBase(origin, env) {
  const cfg = oauthCfg(env);
  const meta = {
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: cfg.clientSecret
      ? ["client_secret_basic", "client_secret_post", "none"]
      : ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["mcp"]
  };
  if (!cfg.disableRegister) {
    meta.registration_endpoint = `${origin}/register`;
  }
  return meta;
}

function escapeHtml(s = "") {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function isZhRequest(request) {
  const first = String(request.headers.get("Accept-Language") || "").split(",")[0];
  return /^\s*zh\b/i.test(first);
}

function consentPage(params, { owner, repo }, errorMsg = "", isZh = false) {
  const hidden = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "response_type"]
    .filter((k) => params.get(k) !== null)
    .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params.get(k))}">`)
    .join("\n");
  const errHtml = errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : "";
  const client = escapeHtml(params.get("client_id") || "unknown");
  const redirect = escapeHtml(params.get("redirect_uri") || "");
  const scope = `${escapeHtml(owner)}/${escapeHtml(repo)}`;
  const t = isZh
    ? {
        lang: "zh",
        title: `授权访问 ${escapeHtml(repo)}`,
        h1: `授权 Gemini 读写 ${escapeHtml(repo)} 仓库`,
        desc: `客户端：<code>${client}</code><br>
回调地址：<code>${redirect}</code><br>
权限范围仅限 <code>${scope}</code>，master / main 写入由 Worker 物理禁止。</p>`,
        label: "主人审批口令（OAUTH_APPROVE_PIN）",
        ph: "输入 Cloudflare 配置的审批口令",
        deny: "拒绝",
        ok: "验证并授权"
      }
    : {
        lang: "en",
        title: `Authorize access to ${escapeHtml(repo)}`,
        h1: `Authorize Gemini to access ${escapeHtml(repo)}`,
        desc: `Client: <code>${client}</code><br>
Redirect URI: <code>${redirect}</code><br>
Scope is pinned to <code>${scope}</code>; pushes to main / master / default branch and .github/workflows are blocked server-side.</p>`,
        label: "Owner Approval PIN (OAUTH_APPROVE_PIN)",
        ph: "Enter the approval PIN configured in Cloudflare",
        deny: "Deny",
        ok: "Verify & Authorize"
      };
  return `<!doctype html><html lang="${t.lang}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t.title}</title>
<style>
body{font:16px/1.6 -apple-system,Segoe UI,Roboto,sans-serif;background:#0f1115;color:#e6e8ee;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.card{background:#171a21;border:1px solid #2a2f3a;border-radius:14px;padding:28px 30px;max-width:520px;box-shadow:0 12px 40px rgba(0,0,0,.5)}
h1{font-size:19px;margin:0 0 10px}
p{color:#a9b0bf;font-size:14px;margin:0 0 14px}
code{background:#0f1115;border:1px solid #2a2f3a;border-radius:6px;padding:2px 6px;font-size:13px;word-break:break-all}
label{display:block;font-size:13px;color:#c8cfdd;margin:14px 0 6px}
input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:9px;border:1px solid #353c4b;background:#0f1115;color:#fff;font-size:15px}
.err{background:#3a1620;border:1px solid #a8324e;color:#ffd0db;border-radius:8px;padding:9px 12px;font-size:13px;margin:12px 0}
.row{display:flex;gap:10px;margin-top:20px}
button{flex:1;padding:11px 14px;border-radius:9px;border:1px solid #2a2f3a;font-size:15px;cursor:pointer}
.ok{background:#2f6bff;border-color:#2f6bff;color:#fff;font-weight:600}
.no{background:transparent;color:#a9b0bf}
</style>
<div class="card">
<h1>${t.h1}</h1>
<p>${t.desc}
${errHtml}
<form method="POST" action="/authorize">
${hidden}
<label for="pin">${t.label}</label>
<input id="pin" name="pin" type="password" autocomplete="off" placeholder="${t.ph}">
<div class="row"><button class="no" name="deny" value="1">${t.deny}</button><button class="ok" name="approve" value="1">${t.ok}</button></div>
</form>
</div></html>`;
}

const CONSENT_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
};

async function handleAuthorizeGet(request, env) {
  let target;
  try {
    target = getRepoTarget(env);
  } catch (err) {
    return new Response(err.message, { status: 503 });
  }
  const cfg = oauthCfg(env);
  if (!cfg.approvePin || !cfg.signingSecret) {
    return new Response("OAuth not ready: configure OAUTH_APPROVE_PIN and OAUTH_SIGNING_SECRET in Cloudflare.", {
      status: 503
    });
  }
  const params = new URL(request.url).searchParams;
  const redirect = params.get("redirect_uri");
  const clientId = params.get("client_id");
  const codeChallenge = params.get("code_challenge");
  const method = params.get("code_challenge_method");
  if (!redirect || !clientId) return new Response("missing redirect_uri or client_id", { status: 400 });
  if (!(await safeEqual(clientId, cfg.id))) return new Response("invalid client_id", { status: 401 });
  if (!isAllowedRedirectUri(redirect, env)) return new Response("disallowed redirect_uri", { status: 400 });
  if (!codeChallenge || method !== "S256") {
    return new Response("PKCE S256 code_challenge is required", { status: 400 });
  }
  return new Response(consentPage(params, target, "", isZhRequest(request)), { headers: CONSENT_HEADERS });
}

async function handleAuthorizePost(request, env) {
  let target;
  try {
    target = getRepoTarget(env);
  } catch (err) {
    return new Response(err.message, { status: 503 });
  }
  const cfg = oauthCfg(env);
  if (!cfg.approvePin || !cfg.signingSecret) {
    return new Response("OAuth not ready: configure OAUTH_APPROVE_PIN and OAUTH_SIGNING_SECRET in Cloudflare.", {
      status: 503
    });
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    return new Response("Bad Request: expected form data", { status: 400 });
  }
  const redirect = String(form.get("redirect_uri") || "");
  const clientId = String(form.get("client_id") || "");
  const state = form.get("state") ? String(form.get("state")) : "";
  const codeChallenge = String(form.get("code_challenge") || "");
  const method = String(form.get("code_challenge_method") || "");

  if (!redirect || !clientId) return new Response("missing redirect_uri or client_id", { status: 400 });
  if (!(await safeEqual(clientId, cfg.id))) return new Response("invalid client_id", { status: 401 });
  if (!isAllowedRedirectUri(redirect, env)) return new Response("disallowed redirect_uri", { status: 400 });
  if (!codeChallenge || method !== "S256") {
    return new Response("PKCE S256 code_challenge is required", { status: 400 });
  }

  const redirectUrl = new URL(redirect);
  if (form.get("deny")) {
    redirectUrl.searchParams.set("error", "access_denied");
    if (state) redirectUrl.searchParams.set("state", state);
    return Response.redirect(redirectUrl.toString(), 302);
  }

  const submittedPin = String(form.get("pin") || "");
  if (!(await safeEqual(submittedPin, cfg.approvePin))) {
    const params = new URLSearchParams();
    for (const k of ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "response_type"]) {
      const v = form.get(k);
      if (v !== null) params.set(k, String(v));
    }
    const isZh = isZhRequest(request);
    return new Response(
      consentPage(
        params,
        target,
        isZh ? "审批口令错误，授权已拒绝。" : "Invalid approval PIN. Authorization denied.",
        isZh
      ),
      {
        status: 403,
        headers: CONSENT_HEADERS
      }
    );
  }

  const code = await signPayload(
    {
      typ: "code",
      cid: cfg.id,
      ru: redirect,
      cc: codeChallenge,
      cm: "S256",
      exp: Date.now() + 2 * 60 * 1000
    },
    cfg.signingSecret
  );
  redirectUrl.searchParams.set("code", code);
  if (state) redirectUrl.searchParams.set("state", state);
  return Response.redirect(redirectUrl.toString(), 302);
}

async function clientFromRequest(request, form, env) {
  let id = form.get("client_id") ? String(form.get("client_id")) : "";
  let secret = form.get("client_secret") ? String(form.get("client_secret")) : "";
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Basic ")) {
    try {
      const decoded = atob(auth.slice(6));
      const sep = decoded.indexOf(":");
      if (sep >= 0) {
        id = decodeURIComponent(decoded.slice(0, sep));
        secret = decodeURIComponent(decoded.slice(sep + 1));
      }
    } catch {
      /* ignore malformed basic auth */
    }
  }

  const cfg = oauthCfg(env);
  if (!cfg.signingSecret) return { ok: false, reason: "server_not_configured" };
  if (!(await safeEqual(id, cfg.id))) return { ok: false, reason: "invalid_client" };
  // 公共客户端模式：未携带 secret 时放行（PKCE + PIN 已构成主防线）；携带则必须正确
  if (cfg.clientSecret && secret) {
    if (!(await safeEqual(secret, cfg.clientSecret))) return { ok: false, reason: "invalid_client" };
  }
  return { ok: true, id: cfg.id };
}

async function handleToken(request, env) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return jsonResp({ error: "invalid_request" }, 400, { "Cache-Control": "no-store" });
  }
  const grant = String(form.get("grant_type") || "");
  const client = await clientFromRequest(request, form, env);
  if (!client.ok) return jsonResp({ error: client.reason }, 401);

  const cfg = oauthCfg(env);
  const noStore = { "Cache-Control": "no-store", Pragma: "no-cache" };

  if (grant === "authorization_code") {
    const payload = await verifyPayload(form.get("code"), cfg.signingSecret);
    if (!payload || payload.typ !== "code" || payload.cid !== client.id) {
      return jsonResp({ error: "invalid_grant" }, 400, noStore);
    }
    const sentRedirect = String(form.get("redirect_uri") || "");
    if (sentRedirect && payload.ru !== sentRedirect) {
      return jsonResp({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, 400, noStore);
    }
    const verifier = String(form.get("code_verifier") || "");
    if (!payload.cc || payload.cm !== "S256" || !verifier) {
      return jsonResp({ error: "invalid_grant", error_description: "PKCE S256 verifier required" }, 400, noStore);
    }
    if (!(await safeEqual(await s256(verifier), payload.cc))) {
      return jsonResp({ error: "invalid_grant", error_description: "PKCE failed" }, 400, noStore);
    }

    const access = await signPayload(
      { typ: "access", cid: client.id, scope: "mcp", exp: Date.now() + 3600 * 1000 },
      cfg.signingSecret
    );
    const refresh = await signPayload(
      { typ: "refresh", cid: client.id, scope: "mcp", exp: Date.now() + 30 * 24 * 3600 * 1000 },
      cfg.signingSecret
    );
    return jsonResp(
      {
        access_token: access,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: refresh,
        scope: "mcp"
      },
      200,
      noStore
    );
  }

  if (grant === "refresh_token") {
    const payload = await verifyPayload(form.get("refresh_token"), cfg.signingSecret);
    if (!payload || payload.typ !== "refresh" || payload.cid !== client.id) {
      return jsonResp({ error: "invalid_grant" }, 400, noStore);
    }
    const access = await signPayload(
      { typ: "access", cid: client.id, scope: "mcp", exp: Date.now() + 3600 * 1000 },
      cfg.signingSecret
    );
    const refresh = await signPayload(
      { typ: "refresh", cid: client.id, scope: "mcp", exp: Date.now() + 30 * 24 * 3600 * 1000 },
      cfg.signingSecret
    );
    return jsonResp(
      {
        access_token: access,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: refresh,
        scope: "mcp"
      },
      200,
      noStore
    );
  }

  return jsonResp({ error: "unsupported_grant_type" }, 400, noStore);
}

function handleRegister(env) {
  const cfg = oauthCfg(env);
  if (cfg.disableRegister) {
    return jsonResp({ error: "registration_disabled" }, 403);
  }
  const resp = {
    client_id: cfg.id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    // 严禁在无鉴权的 /register 响应中回吐静态配置的 OAUTH_CLIENT_SECRET：
    // 动态注册端点默认对匿名开放，回传等于把机密公开发给陌生人。
    // clientFromRequest 已是「公共客户端模式」（未带 secret 放行、带了必须正确），
    // 所以这里统一声明 none 不会影响既有连接；PKCE S256 + PIN 仍是主防线。
    token_endpoint_auth_method: "none"
  };
  return jsonResp(resp, 201, { "Cache-Control": "no-store" });
}

async function isAuthorizedMcpRequest(request, env) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  const bearer = auth.slice(7).trim();
  if (!bearer) return false;

  // 1) 直连静态主密钥（CLI / 脚本直连）
  if (env.MCP_AUTH_TOKEN && (await safeEqual(bearer, env.MCP_AUTH_TOKEN))) {
    return true;
  }
  // 2) OAuth 签发的短效签名 access_token
  const cfg = oauthCfg(env);
  if (cfg.signingSecret) {
    const payload = await verifyPayload(bearer, cfg.signingSecret);
    if (payload && payload.typ === "access" && payload.cid === cfg.id) {
      return true;
    }
  }
  return false;
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      console.error("worker_exception:", err);
      return jsonResp({ error: "worker_exception" }, 500);
    }
  }
};

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const origin = url.origin;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // OAuth 发现文档（RFC 8414 / RFC 9728，含 path-aware 变体）
  if (request.method === "GET" && path.includes(".well-known/oauth-authorization-server")) {
    return jsonResp(metaBase(origin, env));
  }
  if (request.method === "GET" && path.includes(".well-known/oauth-protected-resource")) {
    return jsonResp({ resource: `${origin}/`, authorization_servers: [origin], scopes_supported: ["mcp"] });
  }
  if (request.method === "GET" && path === "/authorize") return handleAuthorizeGet(request, env);
  if (request.method === "POST" && path === "/authorize") return handleAuthorizePost(request, env);
  if (request.method === "POST" && path === "/token") return handleToken(request, env);
  if (request.method === "POST" && path === "/register") return handleRegister(env);

  if (request.method === "GET" && (path === "/health" || path === "/healthz")) {
    let info;
    try {
      const cfg = getWhitelistConfig(env);
      info = { status: "ok", service: "unified-github-mcp", version: WORKER_VERSION, allowed_repo_count: cfg.entries.length };
    } catch {
      info = { status: "misconfigured", service: "unified-github-mcp", version: WORKER_VERSION };
    }
    return jsonResp(info);
  }

  if (request.method !== "POST") {
    return new Response("MCP Streamable HTTP endpoint. Use POST.", { status: 405, headers: CORS_HEADERS });
  }

  if (!(await isAuthorizedMcpRequest(request, env))) {
    return new Response("Unauthorized", {
      status: 401,
      headers: {
        ...CORS_HEADERS,
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`
      }
    });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  const { id, method, params } = body;

  if (id === undefined || method?.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  if (method === "initialize") {
    return jsonResp({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "unified-github-mcp", version: WORKER_VERSION }
      }
    });
  }

  if (method === "ping") {
    return jsonResp({ jsonrpc: "2.0", id, result: {} });
  }

  if (method === "tools/list") {
    return jsonResp({ jsonrpc: "2.0", id, result: { tools: getTools(env) } });
  }

  if (method === "tools/call") {
    try {
      const text = await handleToolCall(params?.name, params?.arguments, env);
      return jsonResp({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text }], isError: false }
      });
    } catch (err) {
      return jsonResp({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: String(err.message || err) }], isError: true }
      });
    }
  }

  return jsonResp({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
}
