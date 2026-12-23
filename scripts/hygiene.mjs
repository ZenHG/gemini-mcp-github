// Open-source hygiene gate: run in CI and pre-commit. Usage: node scripts/hygiene.mjs
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
process.chdir(root);

const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);

// 1) Local-dev artifacts / private docs must never be tracked
const forbiddenPath = [
  /(^|\/)(\.workbuddy-ai|\.workbuddy|\.shots|\.wrangler|node_modules|dist|refs|memory)(\/|$)/,
  /(^|\/)(密钥记录|MEMORY)(\.|$)/,
  /(^|\/)(\.env|\.dev\.vars)$/,
  /\.log$/i,
  /\.local\.md$/i
];
// Screenshots are allowed only in docs/screenshots/ (must be redacted before commit)
const mediaPath = /\.(png|jpe?g|webp|gif|mp4|mov)$/i;
const allowedMedia = /^docs\/screenshots\/[a-z0-9._-]+\.(png|jpe?g)$/i;

// 2) Generic leak patterns (allowed placeholders are whitelisted)
const workersHost = /(^|[^A-Za-z0-9_\-\u4e00-\u9fa5<])?([a-z0-9][a-z0-9-]*)\.workers\.dev/g;
const rules = [
  { name: "personal email", re: /[A-Za-z0-9._%+-]+@(?:gmail|qq|163|126|outlook|hotmail|icloud|yahoo)\.[A-Za-z.]+/i },
  { name: "local machine path", re: /[A-Za-z]:\\Users\\|\/Users\/[A-Za-z0-9._-]+\/|\/home\/[A-Za-z0-9._-]+\// },
  { name: "GitHub token", re: /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/ },
  { name: "private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ }
];
const allowedWorkersSub = new Set(["example", "xxx"]);

// 3) Optional local deny list (gitignored, never published): .hygiene-deny.local
const localDeny = existsSync(".hygiene-deny.local")
  ? readFileSync(".hygiene-deny.local", "utf8").split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith("#"))
  : [];

const errors = [];
for (const f of files) {
  if (forbiddenPath.some(re => re.test(f))) errors.push(`${f}: local/private artifact must not be tracked`);
  if (mediaPath.test(f) && !allowedMedia.test(f)) errors.push(`${f}: media outside docs/screenshots/ must not be tracked`);
}

const isText = f => !/\.(png|jpe?g|webp|gif|ico|woff2?)$/i.test(f);
for (const f of files.filter(isText)) {
  const lines = readFileSync(f, "utf8").split(/\r?\n/);
  lines.forEach((line, i) => {
    const at = `${f}:${i + 1}`;
    for (const r of rules) if (r.re.test(line)) errors.push(`${at}: ${r.name}`);
    for (const m of line.matchAll(workersHost)) {
      if (!allowedWorkersSub.has(m[2])) errors.push(`${at}: real workers.dev hostname (${m[2][0]}***)`);
    }
    for (const term of localDeny) {
      if (line.toLowerCase().includes(term.toLowerCase())) errors.push(`${at}: private identifier (${term[0]}***)`);
    }
  });
}

// 4) .gitignore must keep local dev dirs out
const ignore = readFileSync(".gitignore", "utf8");
for (const need of [".workbuddy-ai/", ".workbuddy/", ".hygiene-deny.local"]) {
  if (!ignore.includes(need)) errors.push(`.gitignore: missing "${need}"`);
}

// 5) Commit authors must use noreply email
const authors = execFileSync("git", ["log", "--all", "--format=%ae%n%ce"], { encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
for (const e of new Set(authors)) {
  if (/@(gmail|qq|163|126|outlook|hotmail|icloud|yahoo)\./i.test(e)) errors.push(`git history: personal commit email (${e})`);
}

if (errors.length) {
  console.error(errors.join("\n"));
  console.error(`\nHygiene failed: ${errors.length} issue(s).`);
  process.exit(1);
}
console.log(`Hygiene passed (${files.length} files, ${localDeny.length} local deny term(s)).`);
