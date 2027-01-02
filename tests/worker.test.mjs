// SPDX-License-Identifier: MIT
// T4 及下方新增守卫用 mock 环境运行，不依赖真实 PAT；真机只读 PAT 跳过 T4 的口径见 00-完整教程.md §6.4。
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";

const BASE_ENV = {
  GITHUB_OWNER: "acme",
  GITHUB_REPO: "secret-repo",
  GITHUB_TOKEN: "mock_github_token_not_real",
  MCP_AUTH_TOKEN: "static-bearer-token-1234567890",
  OAUTH_CLIENT_ID: "my-repo-gemini",
  OAUTH_APPROVE_PIN: "BluePine74Mint",
  OAUTH_SIGNING_SECRET: "hmac-signing-secret-1234567890"
};

function mcpReq(body, token = BASE_ENV.MCP_AUTH_TOKEN) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request("https://example.workers.dev/", {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });
}

async function sha256B64Url(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

test("T1: unauthenticated MCP request returns 401 with resource_metadata", async () => {
  const res = await worker.fetch(mcpReq({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ""), BASE_ENV);
  assert.equal(res.status, 401);
  assert.match(res.headers.get("WWW-Authenticate") || "", /resource_metadata=/);
});

test("T2: authenticated tools/list resolves env GITHUB_OWNER/GITHUB_REPO", async () => {
  const res = await worker.fetch(mcpReq({ jsonrpc: "2.0", id: 1, method: "tools/list" }), BASE_ENV);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.result.tools[0].name, "repo");
  assert.match(data.result.tools[0].description, /acme\/secret-repo/);
});

test("Fail-closed when OWNER/REPO placeholders are not replaced", async () => {
  const envNoRepo = { ...BASE_ENV };
  delete envNoRepo.GITHUB_OWNER;
  delete envNoRepo.GITHUB_REPO;

  const authRes = await worker.fetch(
    new Request(
      "https://example.workers.dev/authorize?client_id=my-repo-gemini&redirect_uri=https://gemini.google.com/cb&code_challenge=abc&code_challenge_method=S256"
    ),
    envNoRepo
  );
  assert.equal(authRes.status, 503);

  const toolRes = await worker.fetch(
    mcpReq({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "repo", arguments: { op: "list" } } }),
    envNoRepo
  );
  const json = await toolRes.json();
  assert.equal(json.result.isError, true);
  assert.match(json.result.content[0].text, /Worker misconfigured/);
});

test("T4: ship_pr blocks master, MAIN, and non-standard default branch", async () => {
  for (const branch of ["master", "MAIN"]) {
    const res = await worker.fetch(
      mcpReq({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "repo",
          arguments: { op: "ship_pr", branch, message: "test", files: [{ path: "a.txt", content: "1" }] }
        }
      }),
      BASE_ENV
    );
    const json = await res.json();
    assert.equal(json.result.isError, true);
    assert.match(json.result.content[0].text, /Write blocked by Worker guardrail/);
  }

  // Non-standard default branch ("trunk") must also be blocked even when base is explicitly set to another branch
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/repos/acme/secret-repo")) {
      return new Response(JSON.stringify({ default_branch: "trunk" }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  try {
    const res = await worker.fetch(
      mcpReq({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "repo",
          arguments: {
            op: "ship_pr",
            branch: "trunk",
            base: "other-branch",
            message: "bypass attempt",
            files: [{ path: "a.txt", content: "1" }]
          }
        }
      }),
      BASE_ENV
    );
    const json = await res.json();
    assert.equal(json.result.isError, true);
    assert.match(json.result.content[0].text, /pushing to default branch "trunk" is forbidden/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("T4b: trunk default branch blocks trunk/main/master and allows feature branches", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/repos/acme/secret-repo")) {
      return new Response(JSON.stringify({ default_branch: "trunk" }), { status: 200 });
    }
    return new Response(JSON.stringify({ message: "mock github endpoint" }), { status: 404 });
  };
  try {
    for (const branch of ["trunk", "main", "master"]) {
      const res = await worker.fetch(
        mcpReq({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "repo",
            arguments: { op: "ship_pr", branch, message: "test", files: [{ path: "a.txt", content: "1" }] }
          }
        }),
        BASE_ENV
      );
      const json = await res.json();
      assert.equal(json.result.isError, true, `branch "${branch}" must be blocked`);
      assert.match(json.result.content[0].text, /Write blocked by Worker guardrail/);
    }
    const res = await worker.fetch(
      mcpReq({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "repo",
          arguments: { op: "ship_pr", branch: "feat/x", message: "test", files: [{ path: "a.txt", content: "1" }] }
        }
      }),
      BASE_ENV
    );
    const json = await res.json();
    assert.doesNotMatch(json.result.content[0].text, /Write blocked by Worker guardrail/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Path guardrails block .GIT, backslashes, traversal, and .github/workflows", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
  try {
    const badPaths = [
      ".GIT/config",
      ".git/hooks/pre-commit",
      "../escape.txt",
      "foo\\bar.txt",
      ".github/workflows",
      ".github/workflows/ci.yml"
    ];
    for (const badPath of badPaths) {
      const res = await worker.fetch(
        mcpReq({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "repo",
            arguments: { op: "ship_pr", branch: "feat/test", message: "m", files: [{ path: badPath, content: "x" }] }
          }
        }),
        BASE_ENV
      );
      const json = await res.json();
      assert.equal(json.result.isError, true, `Expected path to be blocked: ${badPath}`);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("batch_read aborts chunked payloads > 512 KiB and skips binary NUL files", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("huge.txt")) {
      const chunk = new Uint8Array(200 * 1024).fill(65);
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(chunk);
          ctrl.enqueue(chunk);
          ctrl.enqueue(chunk); // 600 KiB total, no Content-Length header
          ctrl.close();
        }
      });
      return new Response(stream, { status: 200 });
    }
    if (u.includes("bin.dat")) {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]), { status: 200 });
    }
    return new Response("line1\nline2", { status: 200 });
  };
  try {
    const res = await worker.fetch(
      mcpReq({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "repo", arguments: { op: "batch_read", paths: ["huge.txt", "bin.dat", "ok.txt"] } }
      }),
      BASE_ENV
    );
    const json = await res.json();
    const text = json.result.content[0].text;
    assert.match(text, /huge\.txt \| SKIPPED/);
    assert.match(text, /bin\.dat \| SKIPPED \(binary file detected\)/);
    assert.match(text, /ok\.txt \| lines 1-2 of 2/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("T5/T6: OAuth PKCE flow succeeds with valid PIN, rejects wrong PIN, and locks /register", async () => {
  const verifier = "verifier-1234567890-abcdefghijklmnopqrstuvwxyz-123456";
  const challenge = await sha256B64Url(verifier);
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/test";

  // Wrong PIN -> 403 + security headers
  const badForm = new URLSearchParams({
    client_id: BASE_ENV.OAUTH_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    pin: "wrong-pin"
  });
  const badRes = await worker.fetch(
    new Request("https://example.workers.dev/authorize", { method: "POST", body: badForm }),
    BASE_ENV
  );
  assert.equal(badRes.status, 403);
  assert.equal(badRes.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(badRes.headers.get("X-Content-Type-Options"), "nosniff");

  // Valid PIN -> 302 with code
  badForm.set("pin", BASE_ENV.OAUTH_APPROVE_PIN);
  const okAuthRes = await worker.fetch(
    new Request("https://example.workers.dev/authorize", { method: "POST", body: badForm }),
    BASE_ENV
  );
  assert.equal(okAuthRes.status, 302);
  const loc = new URL(okAuthRes.headers.get("Location"));
  const code = loc.searchParams.get("code");
  assert.ok(code && code.length > 50);

  // Exchange code + PKCE verifier -> 200 access_token
  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: BASE_ENV.OAUTH_CLIENT_ID,
    code,
    code_verifier: verifier
  });
  const tokenRes = await worker.fetch(
    new Request("https://example.workers.dev/token", { method: "POST", body: tokenForm }),
    BASE_ENV
  );
  assert.equal(tokenRes.status, 200);
  const tokenJson = await tokenRes.json();
  assert.ok(tokenJson.access_token);

  // Access token works on MCP endpoint
  const mcpRes = await worker.fetch(
    mcpReq({ jsonrpc: "2.0", id: 7, method: "ping" }, tokenJson.access_token),
    BASE_ENV
  );
  assert.equal(mcpRes.status, 200);

  // OAUTH_DISABLE_REGISTER=true blocks /register & strips metadata
  const lockedEnv = { ...BASE_ENV, OAUTH_DISABLE_REGISTER: "true" };
  const regRes = await worker.fetch(
    new Request("https://example.workers.dev/register", { method: "POST", body: "{}" }),
    lockedEnv
  );
  assert.equal(regRes.status, 403);
  const metaRes = await worker.fetch(
    new Request("https://example.workers.dev/.well-known/oauth-authorization-server"),
    lockedEnv
  );
  const metaJson = await metaRes.json();
  assert.equal(metaJson.registration_endpoint, undefined);
});

test("JSON body to /authorize and /token returns 400 (not 500)", async () => {
  const authRes = await worker.fetch(
    new Request("https://example.workers.dev/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: BASE_ENV.OAUTH_CLIENT_ID })
    }),
    BASE_ENV
  );
  assert.equal(authRes.status, 400);

  const tokenRes = await worker.fetch(
    new Request("https://example.workers.dev/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code" })
    }),
    BASE_ENV
  );
  assert.equal(tokenRes.status, 400);
  assert.equal(tokenRes.headers.get("Cache-Control"), "no-store");
  const tokenJson = await tokenRes.json();
  assert.equal(tokenJson.error, "invalid_request");
});

test("Consent page adapts to Accept-Language (en vs zh)", async () => {
  const verifier = "verifier-1234567890-abcdefghijklmnopqrstuvwxyz-123456";
  const challenge = await sha256B64Url(verifier);
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/test";
  const authGetUrl = `https://example.workers.dev/authorize?client_id=${BASE_ENV.OAUTH_CLIENT_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`;

  // English: GET + wrong-PIN POST
  const enGet = await worker.fetch(
    new Request(authGetUrl, { headers: { "Accept-Language": "en-US,en;q=0.9" } }),
    BASE_ENV
  );
  const enHtml = await enGet.text();
  assert.match(enHtml, /<html lang="en">/);
  assert.match(enHtml, /Authorize Gemini to access secret-repo/);
  assert.match(enHtml, /Owner Approval PIN/);
  assert.doesNotMatch(enHtml, /[\u4e00-\u9fff]/);

  const enForm = new URLSearchParams({
    client_id: BASE_ENV.OAUTH_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    pin: "wrong-pin"
  });
  const enPost = await worker.fetch(
    new Request("https://example.workers.dev/authorize", {
      method: "POST",
      headers: { "Accept-Language": "en-US,en;q=0.9" },
      body: enForm
    }),
    BASE_ENV
  );
  const enPostHtml = await enPost.text();
  assert.equal(enPost.status, 403);
  assert.match(enPostHtml, /Invalid approval PIN\. Authorization denied\./);
  assert.doesNotMatch(enPostHtml, /[\u4e00-\u9fff]/);

  // Chinese: GET + wrong-PIN POST
  const zhGet = await worker.fetch(
    new Request(authGetUrl, { headers: { "Accept-Language": "zh-CN,zh;q=0.9" } }),
    BASE_ENV
  );
  const zhHtml = await zhGet.text();
  assert.match(zhHtml, /<html lang="zh">/);
  assert.match(zhHtml, /授权 Gemini 读写 secret-repo 仓库/);

  const zhPost = await worker.fetch(
    new Request("https://example.workers.dev/authorize", {
      method: "POST",
      headers: { "Accept-Language": "zh-CN,zh;q=0.9" },
      body: enForm
    }),
    BASE_ENV
  );
  const zhPostHtml = await zhPost.text();
  assert.equal(zhPost.status, 403);
  assert.match(zhPostHtml, /审批口令错误，授权已拒绝。/);
});

// ---------- v3.0 multi-repo whitelist routing ----------
import { resolveTargetRepo } from "../worker.js";

const MULTI_ENV = {
  ...BASE_ENV,
  ALLOWED_REPOS: "acme/app-one, acme/app-two, other-org/app-one",
  DEFAULT_REPO: "acme/app-two"
};

test("resolveTargetRepo: default falls back to DEFAULT_REPO or first whitelist entry", () => {
  assert.deepEqual(resolveTargetRepo(undefined, MULTI_ENV), { owner: "acme", repo: "app-two" });
  assert.deepEqual(resolveTargetRepo("", MULTI_ENV), { owner: "acme", repo: "app-two" });
  const noDefault = { ...MULTI_ENV };
  delete noDefault.DEFAULT_REPO;
  assert.deepEqual(resolveTargetRepo(undefined, noDefault), { owner: "acme", repo: "app-one" });
});

test("resolveTargetRepo: legacy single-repo GITHUB_OWNER/GITHUB_REPO stays compatible", () => {
  assert.deepEqual(resolveTargetRepo(undefined, BASE_ENV), { owner: "acme", repo: "secret-repo" });
  assert.deepEqual(resolveTargetRepo("secret-repo", BASE_ENV), { owner: "acme", repo: "secret-repo" });
  assert.deepEqual(resolveTargetRepo("ACME/Secret-Repo", BASE_ENV), { owner: "acme", repo: "secret-repo" });
  assert.throws(() => resolveTargetRepo("acme/other", BASE_ENV), /repo_not_allowed/);
});

test("resolveTargetRepo: accepts full owner/repo and unique short name, rejects ambiguous short name", () => {
  assert.deepEqual(resolveTargetRepo("acme/app-one", MULTI_ENV), { owner: "acme", repo: "app-one" });
  assert.deepEqual(resolveTargetRepo("ACME/APP-TWO", MULTI_ENV), { owner: "acme", repo: "app-two" });
  assert.deepEqual(resolveTargetRepo("app-two", MULTI_ENV), { owner: "acme", repo: "app-two" });
  assert.throws(
    () => resolveTargetRepo("app-one", MULTI_ENV),
    (err) => /ambiguous_repo/.test(err.message) && /acme\/app-one/.test(err.message) && /other-org\/app-one/.test(err.message)
  );
});

test("resolveTargetRepo: rejects non-whitelisted repos and traversal/injection, never calls GitHub", async () => {
  for (const bad of ["acme/other", "evil/app-one", "../secret", "acme/../secret", "acme/app-one?x=1", "acme/app-one#frag", "acme%2Fapp-one", "acme\\app-one", "acme/app-one/extra", "a b/c"]) {
    assert.throws(() => resolveTargetRepo(bad, MULTI_ENV), /allowed_repos/, `should reject ${bad}`);
  }
  assert.throws(() => resolveTargetRepo("app-one", MULTI_ENV), /ambiguous_repo/);

  const origFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => { called++; throw new Error("must not call GitHub"); };
  try {
    const res = await worker.fetch(
      mcpReq({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "repo", arguments: { op: "list", repo: "evil/app-one" } } }),
      MULTI_ENV
    );
    const json = await res.json();
    assert.equal(json.result.isError, true);
    const payload = JSON.parse(json.result.content[0].text);
    assert.equal(payload.error, "repo_not_allowed");
    assert.deepEqual(payload.allowed_repos, ["acme/app-one", "acme/app-two", "other-org/app-one"]);
    assert.equal(payload.default_repo, "acme/app-two");
    assert.equal(called, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("op repos returns default_repo and allowed_repos", async () => {
  const res = await worker.fetch(
    mcpReq({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "repo", arguments: { op: "repos" } } }),
    MULTI_ENV
  );
  const json = await res.json();
  assert.equal(json.result.isError, false);
  const payload = JSON.parse(json.result.content[0].text);
  assert.equal(payload.default_repo, "acme/app-two");
  assert.deepEqual(payload.allowed_repos, ["acme/app-one", "acme/app-two", "other-org/app-one"]);

  // legacy single-repo config
  const legacyRes = await worker.fetch(
    mcpReq({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "repo", arguments: { op: "repos" } } }),
    BASE_ENV
  );
  const legacyJson = await legacyRes.json();
  const legacyPayload = JSON.parse(legacyJson.result.content[0].text);
  assert.deepEqual(legacyPayload, { default_repo: "acme/secret-repo", allowed_repos: ["acme/secret-repo"] });
});

test("tools/list schema embeds whitelist and exposes optional repo field", async () => {
  const res = await worker.fetch(mcpReq({ jsonrpc: "2.0", id: 23, method: "tools/list" }), MULTI_ENV);
  const data = await res.json();
  const tool = data.result.tools[0];
  assert.match(tool.description, /acme\/app-one, acme\/app-two, other-org\/app-one/);
  assert.match(tool.description, /default: acme\/app-two/);
  assert.ok(tool.inputSchema.properties.repo);
  assert.match(tool.inputSchema.properties.repo.description, /acme\/app-two/);
  assert.ok(tool.inputSchema.properties.op.enum.includes("repos"));
});

test("list / batch_read / commits route to requested whitelisted repo and annotate owner/repo", async () => {
  const origFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    seen.push(u);
    if (u.includes("/contents/") && !u.includes("raw")) return new Response(JSON.stringify([{ type: "file", path: "a.txt", size: 1 }]), { status: 200 });
    if (u.includes("/contents/")) return new Response("hello", { status: 200 });
    if (u.includes("/commits")) return new Response(JSON.stringify([{ sha: "abcdef1234", commit: { author: { date: "2026-01-01" }, message: "init" } }]), { status: 200 });
    throw new Error(`Unexpected fetch: ${u}`);
  };
  try {
    const listRes = await worker.fetch(
      mcpReq({ jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: "repo", arguments: { op: "list", repo: "other-org/app-one" } } }),
      MULTI_ENV
    );
    const listText = (await listRes.json()).result.content[0].text;
    assert.match(listText, /# list other-org\/app-one/);

    const readRes = await worker.fetch(
      mcpReq({ jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "repo", arguments: { op: "batch_read", repo: "app-two", paths: ["a.txt"] } } }),
      MULTI_ENV
    );
    const readText = (await readRes.json()).result.content[0].text;
    assert.match(readText, /^# repo: acme\/app-two/);

    const commitRes = await worker.fetch(
      mcpReq({ jsonrpc: "2.0", id: 32, method: "tools/call", params: { name: "repo", arguments: { op: "commits", repo: "other-org/app-one" } } }),
      MULTI_ENV
    );
    const commitText = (await commitRes.json()).result.content[0].text;
    assert.match(commitText, /# commits other-org\/app-one/);

    assert.ok(seen.some((u) => u.includes("/repos/other-org/app-one/contents")));
    assert.ok(seen.some((u) => u.includes("/repos/acme/app-two/contents/a.txt")));
    assert.ok(seen.some((u) => u.includes("/repos/other-org/app-one/commits")));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("GET /health reports ok without leaking repo names", async () => {
  const res = await worker.fetch(new Request("https://example.workers.dev/health"), MULTI_ENV);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.doesNotMatch(text, /app-one|app-two|secret-repo/);
  const json = JSON.parse(text);
  assert.equal(json.status, "ok");
  assert.equal(json.version, "3.0.0");
});
