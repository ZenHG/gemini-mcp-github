// SPDX-License-Identifier: MIT
// Open-source hygiene gate: run in CI and pre-commit. Usage: node scripts/hygiene.mjs
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
process.chdir(root);

const gitList = (args) => execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
const files = [...new Set([
  ...gitList(["ls-files", "-z"]),
  ...gitList(["diff", "--cached", "--name-only", "-z"]),
  ...gitList(["ls-files", "--others", "--exclude-standard", "-z"])
])];
const staged = new Set(gitList(["diff", "--cached", "--name-only", "-z"]));

// 1) Local-dev artifacts / private docs must never be tracked or staged
const forbiddenPath = [
  /(^|\/)(\.workbuddy[^/]*|\.shots|\.wrangler|node_modules|dist|refs|memory|\.npmrc|credentials\.json)(\/|$)/i,
  /(^|\/)(密钥记录|MEMORY)(\.|$)/,
  /(^|\/)\.env(?!\.example$)(\.[^/]*)?$/i,
  /(^|\/)\.dev\.vars(?!\.example$)(\.[^/]*)?$/i,
  /(^|\/)(\.hygiene-deny\.local|byok\.json|wrangler\.local\.jsonc)$/i,
  /\.log$/i,
  /\.local\.md$/i,
  /\.(key|pem|pid)$/i
];
// Screenshots are allowed only in docs/screenshots/ (must be redacted before commit)
const mediaPath = /\.(png|jpe?g|webp|gif|mp4|mov)$/i;
const allowedMedia = /^docs\/screenshots\/[a-z0-9._-]+\.(png|jpe?g)$/i;

// 2) Generic leak patterns (allowed placeholders are whitelisted)
const workersHost = /(?:[a-z0-9-]+\.)+workers\.dev/gi;
const emailRe = /[A-Za-z0-9._%+-]+@(?:gmail|googlemail|qq|163|126|outlook|hotmail|icloud|yahoo|aol|foxmail|sina|sohu|139|aliyun|live|proton(?:mail)?|yandex)\.[A-Za-z.]+/i;
const rules = [
  { name: "personal email", re: emailRe },
  { name: "local machine path", re: /(?<![A-Za-z0-9])[A-Za-z]:[\\/]|\/(?:Users|home|root)\/[A-Za-z0-9._-]+|(?:^|[\s"'=(:`])~[\\/][A-Za-z0-9._-]|\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9._-]+/i },
  { name: "GitHub token", re: /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/ },
  { name: "private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "personal deploy link", re: /deploy\.workers\.cloudflare\.com\/[^"'\s)]*\burl=/i }
];
const allowedWorkersSub = new Set(["example", "xxx"]);

// 3) Optional local deny list (gitignored, never published): .hygiene-deny.local
const localDeny = existsSync(".hygiene-deny.local")
  ? readFileSync(".hygiene-deny.local", "utf8").split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith("#"))
  : [];

const errors = [];
for (const f of files) {
  if (forbiddenPath.some(re => re.test(f))) errors.push(`${f}: local/private artifact must not be tracked or staged`);
  if (mediaPath.test(f) && !allowedMedia.test(f)) errors.push(`${f}: media outside docs/screenshots/ must not be tracked`);
}
if (staged.has(".hygiene-deny.local")) errors.push(".hygiene-deny.local: private deny list must never be staged");

const isText = f => !/\.(png|jpe?g|webp|gif|ico|woff2?)$/i.test(f);
for (const f of files.filter(isText)) {
  const lines = readFileSync(f, "utf8").split(/\r?\n/);
  lines.forEach((line, i) => {
    const at = `${f}:${i + 1}`;
    for (const r of rules) {
      if (f === "scripts/hygiene.mjs" && (r.name === "local machine path" || r.name === "personal deploy link")) continue;
      if (r.re.test(line)) errors.push(`${at}: ${r.name}`);
    }
    for (const m of line.matchAll(workersHost)) {
      const sub = m[0].toLowerCase().split(".").slice(-3)[0];
      if (!allowedWorkersSub.has(sub)) errors.push(`${at}: real workers.dev hostname (${sub[0]}***)`);
    }
    for (const term of localDeny) {
      if (line.toLowerCase().includes(term.toLowerCase())) errors.push(`${at}: private identifier (${term[0]}***)`);
    }
  });
}

// 4) .gitignore must keep local dev dirs out
const ignore = readFileSync(".gitignore", "utf8");
for (const need of [".workbuddy-ai/", ".workbuddy/", ".hygiene-deny.local", "wrangler.local.jsonc", ".shots/", ".wrangler/", "dist/", "refs/", ".env", ".dev.vars", "*.log", "*.local.md", "*.key", "*.pem", "*.pid", "byok.json", "memory/", ".npmrc", "credentials.json"]) {
  if (!ignore.includes(need)) errors.push(`.gitignore: missing "${need}"`);
}

// 5) Commit authors must use noreply email
const authors = execFileSync("git", ["log", "--all", "--format=%ae%n%ce"], { encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
for (const e of new Set(authors)) {
  if (emailRe.test(e)) errors.push(`git history: personal commit email (${e})`);
}

if (errors.length) {
  console.error(errors.join("\n"));
  console.error(`\nHygiene failed: ${errors.length} issue(s).`);
  process.exit(1);
}
console.log(`Hygiene passed (${files.length} files, ${localDeny.length} local deny term(s)).`);
