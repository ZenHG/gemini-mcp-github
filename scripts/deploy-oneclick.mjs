#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Terminal-only one-click deploy for gemini-mcp-github (no browser automation).
// Usage: npm run deploy:oneclick -- [--name my-mcp] [--repos "owner/a,owner/b"] [--default-repo owner/b] [--client-id my-repo-gemini] [--custom-pin] [--skip-lock] [--non-interactive]
// Personal deployment settings are written only to the gitignored wrangler.local.jsonc, never to tracked files.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, unlinkSync, chmodSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BASE_CONFIG = path.join(ROOT, "wrangler.jsonc");
const LOCAL_CONFIG = path.join(ROOT, "wrangler.local.jsonc");
const PIN_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const TOKEN_PREFIX_RE = /^(github_pat_|gh[pousr]_)/i;

export function parseJsonc(text) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === "\\") { out += text[++i] ?? ""; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    if (c === "/" && text[i + 1] === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; continue; }
    if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += c;
  }
  return JSON.parse(out);
}

function readConfig(file) {
  if (!existsSync(file)) return null;
  try { return parseJsonc(readFileSync(file, "utf8")); } catch { return null; }
}

export function withIpv4NodeOptions(existing = "") {
  const flag = "--dns-result-order=ipv4first";
  const cur = String(existing || "").trim();
  if (!cur) return flag;
  if (cur.includes("--dns-result-order=")) return cur;
  return `${cur} ${flag}`;
}

export function parseProxyUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  let picked = s;
  if (s.includes("=")) {
    const map = {};
    for (const part of s.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) map[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
    }
    picked = map.https || map.http || "";
  }
  if (!picked || /^socks/i.test(picked)) return "";
  const normalized = /^https?:\/\//i.test(picked) ? picked : `http://${picked}`;
  try {
    const u = new URL(normalized);
    if (!u.hostname || !u.port) return "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

export function sanitizeSecretInput(raw) {
  return String(raw ?? "")
    .replace(/\x1b\[20[01]~/g, "")
    .replace(/\x1b\[[0-9;]*[A-Za-z~]/g, "")
    .replace(/[\r\n\u0000-\u001f\u007f]/g, "")
    .trim();
}

export function generateApprovePin(length = 16) {
  const n = Math.max(12, Math.min(32, Number(length) || 16));
  const maxValid = Math.floor(256 / PIN_ALPHABET.length) * PIN_ALPHABET.length;
  let out = "";
  while (out.length < n) {
    const bytes = randomBytes(n * 2);
    for (const b of bytes) {
      if (b < maxValid) {
        out += PIN_ALPHABET[b % PIN_ALPHABET.length];
        if (out.length === n) break;
      }
    }
  }
  return out;
}

export function validatePinNotToken(pin, githubToken = "") {
  const cleanPin = sanitizeSecretInput(pin);
  const cleanTok = sanitizeSecretInput(githubToken);
  if (!cleanPin) throw new Error("OAUTH_APPROVE_PIN must not be empty.");
  if (cleanTok && cleanPin === cleanTok) {
    throw new Error("OAUTH_APPROVE_PIN must not be identical to GITHUB_TOKEN. Use a separate approval PIN.");
  }
  if (TOKEN_PREFIX_RE.test(cleanPin)) {
    throw new Error("OAUTH_APPROVE_PIN looks like a GitHub token (github_pat_/ghp_). Use a separate approval PIN.");
  }
  return cleanPin;
}

export function parseWorkerUrl(output, fallbackName) {
  const m = String(output || "").match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
  if (m) return `${m[0].toLowerCase()}/`;
  return "";
}

export function buildLocalWranglerConfig(baseCfg, existingLocalCfg, { name, repos, defaultRepo, clientId, disableRegister }) {
  const base = baseCfg || {};
  const existing = existingLocalCfg || {};
  const vars = {
    ...(base.vars || {}),
    ...(existing.vars || {}),
    OAUTH_CLIENT_ID: clientId,
    ALLOWED_REPOS: repos.join(","),
    DEFAULT_REPO: defaultRepo
  };
  if (disableRegister === true) vars.OAUTH_DISABLE_REGISTER = "true";
  else if (disableRegister === false) delete vars.OAUTH_DISABLE_REGISTER;
  return {
    $schema: "node_modules/wrangler/config-schema.json",
    main: "./worker.js",
    compatibility_date: base.compatibility_date || "2026-12-18",
    ...existing,
    name,
    keep_vars: true,
    vars
  };
}

function parseArgs(argv) {
  const out = {
    name: "",
    repos: "",
    defaultRepo: "",
    clientId: "",
    customPin: false,
    skipLock: false,
    nonInteractive: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--name") out.name = argv[++i] || "";
    else if (a === "--repos") out.repos = argv[++i] || "";
    else if (a === "--default-repo") out.defaultRepo = argv[++i] || "";
    else if (a === "--client-id") out.clientId = argv[++i] || "";
    else if (a === "--custom-pin") out.customPin = true;
    else if (a === "--skip-lock") out.skipLock = true;
    else if (a === "--non-interactive") out.nonInteractive = true;
    else if (a === "-h" || a === "--help") {
      console.log(
        'Usage: npm run deploy:oneclick -- [--name <worker>] [--repos "owner/a,owner/b"] [--default-repo owner/b] [--client-id my-repo-gemini] [--custom-pin] [--skip-lock] [--non-interactive]'
      );
      process.exit(0);
    }
  }
  return out;
}

function buildNetEnv(baseEnv, proxyUrl) {
  const env = { ...baseEnv, NODE_OPTIONS: withIpv4NodeOptions(baseEnv.NODE_OPTIONS) };
  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.http_proxy = proxyUrl;
    env.https_proxy = proxyUrl;
  } else {
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
  }
  return env;
}

function detectWindowsProxy() {
  if (process.platform !== "win32") return "";
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
  const en = spawnSync("reg", ["query", key, "/v", "ProxyEnable"], { encoding: "utf8", timeout: 3000 });
  if (en.status !== 0 || !/0x1\b/i.test(en.stdout || "")) return "";
  const srv = spawnSync("reg", ["query", key, "/v", "ProxyServer"], { encoding: "utf8", timeout: 3000 });
  if (srv.status !== 0) return "";
  const m = String(srv.stdout || "").match(/ProxyServer\s+REG_\w+\s+(.+)/i);
  return m ? parseProxyUrl(m[1]) : "";
}

function probeDirectCloudflareApi(timeoutMs = 4000) {
  return new Promise((resolve) => {
    const req = https.request(
      "https://api.cloudflare.com/client/v4",
      { method: "HEAD", family: 4, timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(res.statusCode > 0);
      }
    );
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
    req.end();
  });
}

function probeProxyCloudflareApi(proxyUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(proxyUrl); } catch { return resolve(false); }
    const req = http.request({
      host: u.hostname,
      port: Number(u.port),
      method: "CONNECT",
      path: "api.cloudflare.com:443",
      timeout: timeoutMs
    });
    req.on("connect", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode === 200);
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
    req.end();
  });
}

async function probeCloudflareNetwork(baseEnv) {
  const envProxy = parseProxyUrl(
    baseEnv.HTTPS_PROXY || baseEnv.https_proxy || baseEnv.HTTP_PROXY || baseEnv.http_proxy || ""
  );
  const sysProxy = envProxy || detectWindowsProxy();

  const directOk = await probeDirectCloudflareApi(4000);
  if (directOk) {
    console.log("[net] Cloudflare API: direct IPv4 OK");
    return { env: buildNetEnv(baseEnv, ""), mode: "direct", proxyUrl: sysProxy };
  }
  if (sysProxy) {
    const proxyOk = await probeProxyCloudflareApi(sysProxy, 4000);
    if (proxyOk) {
      console.log(`[net] Cloudflare API: proxy ${sysProxy} OK`);
      return { env: buildNetEnv(baseEnv, sysProxy), mode: "proxy", proxyUrl: sysProxy };
    }
  }
  console.log("[net] Cloudflare API probe inconclusive — continuing with IPv4-first settings.");
  return { env: buildNetEnv(baseEnv, envProxy), mode: envProxy ? "proxy" : "direct", proxyUrl: sysProxy };
}

function wrangler(args, { capture = false, stdio = "inherit", env = process.env } = {}) {
  const localBin = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
  const useLocal = existsSync(localBin);
  const cmd = useLocal ? process.execPath : process.platform === "win32" ? "npx.cmd" : "npx";
  const fullArgs = useLocal ? [localBin, ...args] : ["wrangler", ...args];
  return spawnSync(cmd, fullArgs, {
    cwd: ROOT,
    env,
    stdio: capture ? ["ignore", "pipe", "pipe"] : stdio,
    encoding: "utf8",
    shell: !useLocal && process.platform === "win32",
    timeout: 15 * 60 * 1000
  });
}

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function askHidden(promptText) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin });
      rl.once("line", (l) => { rl.close(); resolve(sanitizeSecretInput(l)); });
      return;
    }
    process.stdout.write(promptText);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let buf = "";
    const done = (val) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stdout.write("\n");
      resolve(sanitizeSecretInput(val));
    };
    const onData = (chunk) => {
      if (chunk.includes("\u0003")) {
        stdin.setRawMode(false);
        process.stdout.write("\n");
        process.exit(130);
      }
      if (chunk === "\r" || chunk === "\n") return done(buf);
      if (chunk === "\u007f" || chunk === "\b") {
        if (buf) { buf = buf.slice(0, -1); process.stdout.write("\b \b"); }
        return;
      }
      const hasNewline = /[\r\n]/.test(chunk);
      const clean = sanitizeSecretInput(chunk);
      if (clean) {
        buf += clean;
        process.stdout.write("*".repeat(clean.length));
      }
      if (hasNewline && buf.length > 0) return done(buf);
    };
    stdin.on("data", onData);
  });
}

export function normalizeRepos(raw) {
  const list = [];
  for (const piece of String(raw || "").split(",")) {
    const t = piece.trim();
    if (!t) continue;
    if (!REPO_RE.test(t) || t.includes("..")) throw new Error(`Invalid repo "${t}". Expected owner/repo.`);
    if (!list.some((x) => x.toLowerCase() === t.toLowerCase())) list.push(t);
  }
  return list;
}

function detectGhUser() {
  const res = spawnSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8", timeout: 4000 });
  return res.status === 0 ? (res.stdout || "").trim() : "";
}

function ghCheck(repos) {
  const gh = spawnSync("gh", ["auth", "status"], { encoding: "utf8", timeout: 4000 });
  if (gh.error || gh.status !== 0) return;
  console.log("[step 2] gh CLI detected — verifying repo access...");
  for (const r of repos) {
    const res = spawnSync("gh", ["api", `repos/${r}`, "--jq", ".full_name"], { encoding: "utf8", timeout: 6000 });
    if (res.status === 0 && res.stdout.trim()) console.log(`  OK   ${r}`);
    else console.log(`  WARN ${r} (not reachable with current gh account; check PAT scope/name)`);
  }
}

function writeLocalConfig(params) {
  const cfg = buildLocalWranglerConfig(readConfig(BASE_CONFIG), readConfig(LOCAL_CONFIG), params);
  writeFileSync(LOCAL_CONFIG, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return cfg;
}

async function ensureCloudflareAuth(netEnv) {
  if (netEnv.CLOUDFLARE_API_TOKEN) {
    console.log("[step 1] CLOUDFLARE_API_TOKEN detected — skipping interactive login.");
    return;
  }
  const who = wrangler(["whoami"], { capture: true, env: netEnv });
  if (who.status === 0) {
    console.log("[step 1] Cloudflare already logged in.");
    return;
  }
  if (!process.stdin.isTTY) throw new Error("Cloudflare login required; run `npx wrangler login --device` interactively or set CLOUDFLARE_API_TOKEN.");
  console.log("[step 1] Not logged in — starting device login (one browser confirmation)...");
  const login = wrangler(["login", "--device"], { env: netEnv });
  if (login.status !== 0) throw new Error("wrangler login --device failed. Run `npx wrangler login --device` manually.");
  const check = wrangler(["whoami"], { capture: true, env: netEnv });
  if (check.status !== 0) throw new Error("wrangler whoami still fails after login.");
}

async function checkEndpointHealth(endpoint) {
  try {
    const r = await fetch(`${endpoint}health`, { signal: AbortSignal.timeout(8000) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, label: `HTTP ${r.status} ${j.status || ""}`.trim() };
  } catch {
    return {
      ok: false,
      label: "skipped locally (workers.dev may be blocked by local network; Gemini Cloud can still connect)"
    };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const localCfg = readConfig(LOCAL_CONFIG);
  const baseCfg = readConfig(BASE_CONFIG) || {};
  const isTty = Boolean(process.stdin.isTTY);
  const interactive = !args.nonInteractive && isTty;

  // Step 1: Automatic IPv4 + proxy/direct network probe & Cloudflare auth
  const net = await probeCloudflareNetwork(process.env);
  await ensureCloudflareAuth(net.env);

  // Step 2: Minimal repo & worker config
  const savedRepos = (localCfg && localCfg.vars && localCfg.vars.ALLOWED_REPOS) || "";
  const savedDefault = (localCfg && localCfg.vars && localCfg.vars.DEFAULT_REPO) || "";
  const savedName = (localCfg && localCfg.name) || baseCfg.name || "gemini-mcp-github";

  let rawRepos = args.repos || process.env.ALLOWED_REPOS || "";
  if (!rawRepos && interactive) {
    const ghUser = !savedRepos ? detectGhUser() : "";
    const promptHint = savedRepos
      ? `Allowed repos [${savedRepos}]: `
      : ghUser
        ? `Allowed repos (comma-separated, e.g. ${ghUser}/my-repo): `
        : "Allowed repos (comma-separated owner/repo): ";
    rawRepos = (await ask(promptHint)) || savedRepos;
  } else if (!rawRepos) {
    rawRepos = savedRepos;
  }
  const repos = normalizeRepos(rawRepos);
  if (repos.length === 0) throw new Error("At least one allowed repo is required (--repos or ALLOWED_REPOS).");

  let rawDefault = args.defaultRepo || process.env.DEFAULT_REPO || "";
  if (!rawDefault) {
    if (repos.length === 1) {
      rawDefault = repos[0];
    } else if (interactive) {
      const defHint = savedDefault && repos.some((r) => r.toLowerCase() === savedDefault.toLowerCase())
        ? savedDefault
        : repos[0];
      rawDefault = (await ask(`Default repo [${defHint}]: `)) || defHint;
    } else {
      rawDefault = savedDefault && repos.some((r) => r.toLowerCase() === savedDefault.toLowerCase())
        ? savedDefault
        : repos[0];
    }
  }
  const defaultRepo = rawDefault.trim();
  if (!repos.some((r) => r.toLowerCase() === defaultRepo.toLowerCase())) {
    throw new Error(`Default repo "${defaultRepo}" must be in allowed repos: ${repos.join(", ")}`);
  }

  let name = args.name || "";
  if (!name) {
    name = interactive ? (await ask(`Worker name [${savedName}]: `)) || savedName : savedName;
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new Error("Worker --name must use only lowercase letters, digits, or hyphens.");
  }
  ghCheck(repos);

  // Step 3: Only GITHUB_TOKEN is required; PIN & internal secrets auto-generated safely
  let githubToken = sanitizeSecretInput(process.env.GITHUB_TOKEN || "");
  if (!githubToken) {
    if (!interactive) throw new Error("GITHUB_TOKEN is required (set env GITHUB_TOKEN or run interactively).");
    githubToken = await askHidden("Paste GITHUB_TOKEN (hidden): ");
    if (!githubToken) throw new Error("GITHUB_TOKEN must not be empty.");
    console.log(`  OK: received GITHUB_TOKEN (${githubToken.length} chars)`);
  }

  let approvePin = sanitizeSecretInput(process.env.OAUTH_APPROVE_PIN || "");
  let pinAutoGenerated = false;
  if (!approvePin) {
    if (args.customPin && interactive) {
      approvePin = await askHidden("Enter custom OAUTH_APPROVE_PIN (12–16 chars, hidden): ");
    } else {
      approvePin = generateApprovePin(16);
      pinAutoGenerated = true;
      console.log("  (auto-generated 16-char OAUTH_APPROVE_PIN — shown once after deploy)");
    }
  }
  approvePin = validatePinNotToken(approvePin, githubToken);

  const clientId =
    args.clientId ||
    process.env.OAUTH_CLIENT_ID ||
    (localCfg && localCfg.vars && localCfg.vars.OAUTH_CLIENT_ID) ||
    (baseCfg.vars && baseCfg.vars.OAUTH_CLIENT_ID) ||
    "my-repo-gemini";

  const mcpAuthToken = sanitizeSecretInput(process.env.MCP_AUTH_TOKEN || "") || randomBytes(24).toString("hex");
  const signingSecret = sanitizeSecretInput(process.env.OAUTH_SIGNING_SECRET || "") || randomBytes(32).toString("hex");

  const writtenCfg = writeLocalConfig({ name, repos, defaultRepo, clientId });
  console.log("[step 3] Saved personal config to wrangler.local.jsonc (gitignored).");

  const secrets = {
    GITHUB_TOKEN: githubToken,
    MCP_AUTH_TOKEN: mcpAuthToken,
    OAUTH_APPROVE_PIN: approvePin,
    OAUTH_SIGNING_SECRET: signingSecret
  };
  const tmpFile = path.join(os.tmpdir(), `gemini-mcp-secrets-${randomBytes(8).toString("hex")}.json`);
  let deployOutput = "";
  try {
    writeFileSync(tmpFile, JSON.stringify(secrets), { mode: 0o600, encoding: "utf8" });
    try { chmodSync(tmpFile, 0o600); } catch { /* best-effort on Windows */ }
    console.log("[step 3] Deploying Worker with atomic secrets file...");
    const res = wrangler(
      ["deploy", "--config", "wrangler.local.jsonc", "--secrets-file", tmpFile],
      { capture: true, env: net.env }
    );
    deployOutput = `${res.stdout || ""}\n${res.stderr || ""}`;
    process.stdout.write(deployOutput);
    if (res.status !== 0) throw new Error("wrangler deploy failed (see output above).");
  } finally {
    try { writeFileSync(tmpFile, randomBytes(256), { mode: 0o600 }); } catch { /* ignore */ }
    try { unlinkSync(tmpFile); } catch { /* ignore */ }
  }

  // Step 4: Smoke check & paste card
  const endpoint = parseWorkerUrl(deployOutput, name);
  if (!endpoint) throw new Error("Could not parse Worker URL from wrangler deploy output; copy it from the Cloudflare dashboard.");
  const health = await checkEndpointHealth(endpoint);

  console.log("\n================ Paste these 3 fields into Gemini ================");
  console.log(`1. MCP Server URL : ${endpoint}`);
  console.log(`2. Client ID      : ${clientId}   (leave Client Secret blank)`);
  if (pinAutoGenerated) {
    console.log(`3. Approval PIN   : ${approvePin}   (shown once; enter on OAuth consent page)`);
  } else {
    console.log("3. Approval PIN   : (using your provided OAUTH_APPROVE_PIN)");
  }
  console.log("------------------------------------------------------------------");
  console.log(`Health check      : ${health.label}`);
  console.log(`Allowed repos     : ${repos.join(", ")}`);
  console.log(`Default repo      : ${defaultRepo}`);
  console.log(`Worker name       : ${name}`);
  console.log("Secrets uploaded to Cloudflare; temporary local file overwritten and deleted.");
  console.log("==================================================================");

  // Step 5: Single-session interactive /register lockdown
  const alreadyLocked = writtenCfg.vars && writtenCfg.vars.OAUTH_DISABLE_REGISTER === "true";
  if (interactive && !args.skipLock && !alreadyLocked) {
    const ans = await ask(
      "\nNow open https://gemini.google.com/devmode?hl=en and finish connecting.\n" +
      'Press [Enter] once connected to lock /register (or type "s" to skip): '
    );
    if (!/^s(kip)?$/i.test(ans)) {
      writeLocalConfig({ name, repos, defaultRepo, clientId, disableRegister: true });
      console.log("[step 5] Locking /register (OAUTH_DISABLE_REGISTER=true)...");
      const lockRes = wrangler(["deploy", "--config", "wrangler.local.jsonc"], { capture: true, env: net.env });
      process.stdout.write(`${lockRes.stdout || ""}\n${lockRes.stderr || ""}`);
      if (lockRes.status !== 0) throw new Error("Failed to deploy /register lockdown.");
      try {
        const regCheck = await fetch(`${endpoint}register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          signal: AbortSignal.timeout(6000)
        });
        console.log(`[step 5] /register lock check: HTTP ${regCheck.status}${regCheck.status === 403 ? " (LOCKED)" : ""}`);
      } catch {
        console.log("[step 5] OAUTH_DISABLE_REGISTER=true deployed (local /register probe skipped).");
      }
      console.log("All done! Your Worker is deployed and /register is locked.");
    } else {
      console.log('Skipped /register lock. To lock later, add "OAUTH_DISABLE_REGISTER": "true" in wrangler.local.jsonc and run `npx wrangler deploy --config wrangler.local.jsonc`.');
    }
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error(`\nDeploy failed: ${err.message}`);
    process.exit(1);
  });
}
