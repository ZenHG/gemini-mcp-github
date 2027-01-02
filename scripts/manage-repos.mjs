#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Manage ALLOWED_REPOS / DEFAULT_REPO in the gitignored wrangler.local.jsonc without touching Worker secrets.
// Usage: npm run repo:list | npm run repo:add -- owner/repo [--deploy] | npm run repo:remove -- owner/repo [--deploy]
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { parseJsonc, withIpv4NodeOptions } from "./deploy-oneclick.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function applyRepoMutation(rootDir, cmd, target) {
  const baseCfgPath = path.join(rootDir, "wrangler.jsonc");
  const localCfgPath = path.join(rootDir, "wrangler.local.jsonc");
  const sourcePath = existsSync(localCfgPath) ? localCfgPath : baseCfgPath;
  const cfg = parseJsonc(readFileSync(sourcePath, "utf8"));
  cfg.vars = { ...(cfg.vars || {}) };
  const allowed = String(cfg.vars.ALLOWED_REPOS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const def = String(cfg.vars.DEFAULT_REPO || "").trim();

  if (cmd === "list" || !cmd) {
    return { changed: false, seeded: sourcePath === baseCfgPath, allowed, defaultRepo: def, cfg };
  }
  if (cmd !== "add" && cmd !== "remove") {
    throw new Error("Usage: node scripts/manage-repos.mjs <list|add|remove> [owner/repo] [--deploy]");
  }
  if (!target || !REPO_RE.test(target) || target.includes("..")) {
    throw new Error(`Invalid repo "${target || ""}". Expected owner/repo (allowed chars: A-Za-z0-9_.-).`);
  }

  let next = [...allowed];
  if (cmd === "add") {
    if (next.some((r) => r.toLowerCase() === target.toLowerCase())) {
      return { changed: false, alreadyPresent: true, allowed: next, defaultRepo: def, cfg };
    }
    next.push(target);
  } else {
    const before = next.length;
    next = next.filter((r) => r.toLowerCase() !== target.toLowerCase());
    if (next.length === before) {
      throw new Error(`${target} is not in ALLOWED_REPOS.`);
    }
  }

  let nextDef = def;
  if (cmd === "add" && !nextDef) nextDef = target;
  if (nextDef && !next.some((r) => r.toLowerCase() === nextDef.toLowerCase())) nextDef = next[0] || "";

  const nextCfg = {
    ...cfg,
    keep_vars: true,
    vars: {
      ...cfg.vars,
      ALLOWED_REPOS: next.join(","),
      DEFAULT_REPO: nextDef
    }
  };
  writeFileSync(localCfgPath, JSON.stringify(nextCfg, null, 2) + "\n", "utf8");
  return { changed: true, allowed: next, defaultRepo: nextDef, cfg: nextCfg };
}

function deployNow() {
  const localBin = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
  const useLocal = existsSync(localBin);
  const cmd = useLocal ? process.execPath : process.platform === "win32" ? "npx.cmd" : "npx";
  const args = useLocal
    ? [localBin, "deploy", "--config", "wrangler.local.jsonc"]
    : ["wrangler", "deploy", "--config", "wrangler.local.jsonc"];
  const env = { ...process.env, NODE_OPTIONS: withIpv4NodeOptions(process.env.NODE_OPTIONS) };
  const res = spawnSync(cmd, args, { cwd: ROOT, env, stdio: "inherit", shell: !useLocal && process.platform === "win32" });
  process.exit(res.status ?? 1);
}

function maybeDeploy(flag) {
  if (flag) return deployNow();
  if (!process.stdin.isTTY) return;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const timer = setTimeout(() => {
    rl.close();
    console.log("\nNo answer in 3s — skipped deploy (run `npx wrangler deploy --config wrangler.local.jsonc` later).");
  }, 3000);
  rl.question("Deploy now? (y/N, 3s timeout): ", (ans) => {
    clearTimeout(timer);
    rl.close();
    if (/^y(es)?$/i.test(ans.trim())) deployNow();
  });
}

function main() {
  const [cmd, target, ...rest] = process.argv.slice(2);
  const doDeploy = rest.includes("--deploy");
  const res = applyRepoMutation(ROOT, cmd, target);

  if (cmd === "list" || !cmd) {
    console.log(`config:         ${res.seeded ? "wrangler.jsonc (no wrangler.local.jsonc yet)" : "wrangler.local.jsonc (gitignored)"}`);
    console.log(`ALLOWED_REPOS: ${res.allowed.length ? res.allowed.join(", ") : "(empty — falls back to legacy GITHUB_OWNER/GITHUB_REPO)"}`);
    console.log(`DEFAULT_REPO:  ${res.defaultRepo || "(first allowed repo)"}`);
    return;
  }
  if (res.alreadyPresent) {
    console.log(`${target} already in ALLOWED_REPOS.`);
    return;
  }
  console.log("Wrote wrangler.local.jsonc (gitignored; Worker secrets and OAuth vars preserved).");
  console.log(`ALLOWED_REPOS: ${res.allowed.join(", ") || "(empty)"}`);
  console.log(`DEFAULT_REPO:  ${res.defaultRepo || "(unset)"}`);
  maybeDeploy(doDeploy);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
