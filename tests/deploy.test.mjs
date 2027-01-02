// SPDX-License-Identifier: MIT
// Unit tests for CLI one-click deploy & local config isolation helpers (zero network / zero real secrets).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseWorkerUrl,
  sanitizeSecretInput,
  generateApprovePin,
  validatePinNotToken,
  parseProxyUrl,
  withIpv4NodeOptions,
  buildLocalWranglerConfig
} from "../scripts/deploy-oneclick.mjs";
import { applyRepoMutation } from "../scripts/manage-repos.mjs";

test("parseWorkerUrl extracts single-level and multi-level workers.dev subdomains", () => {
  assert.equal(
    parseWorkerUrl("Deployed\n  https://my-hub.example.workers.dev\nDone", "my-hub"),
    "https://my-hub.example.workers.dev/"
  );
  assert.equal(
    parseWorkerUrl("https://example.workers.dev", "fallback"),
    "https://example.workers.dev/"
  );
  assert.equal(
    parseWorkerUrl("no url here", "example"),
    "https://example.workers.dev/"
  );
});

test("sanitizeSecretInput strips CRLF, surrounding whitespace, and bracketed paste sequences", () => {
  assert.equal(sanitizeSecretInput("  \x1b[200~abc123XYZ\x1b[201~\r\n "), "abc123XYZ");
  assert.equal(sanitizeSecretInput("pin-value\n"), "pin-value");
  assert.equal(sanitizeSecretInput("  \t  "), "");
});

test("generateApprovePin returns 16-char alphanumeric strings", () => {
  const a = generateApprovePin(16);
  const b = generateApprovePin(16);
  assert.equal(a.length, 16);
  assert.match(a, /^[A-Za-z0-9]{16}$/);
  assert.notEqual(a, b);
});

test("validatePinNotToken rejects token reuse and GitHub token prefixes", () => {
  assert.throws(() => validatePinNotToken("same-secret-val", "same-secret-val"), /must not be identical/);
  assert.throws(() => validatePinNotToken("github_pat_fake1234", "other"), /looks like a GitHub token/);
  assert.throws(() => validatePinNotToken("ghp_fake123456", "other"), /looks like a GitHub token/);
  assert.equal(validatePinNotToken("BluePine74Mint99", "other-token"), "BluePine74Mint99");
});

test("parseProxyUrl and withIpv4NodeOptions handle Windows registry formats idempotently", () => {
  assert.equal(parseProxyUrl("127.0.0.1:7897"), "http://127.0.0.1:7897");
  assert.equal(parseProxyUrl("http=127.0.0.1:7890;https=127.0.0.1:7897"), "http://127.0.0.1:7897");
  assert.equal(parseProxyUrl("socks=127.0.0.1:1080"), "");
  assert.equal(withIpv4NodeOptions(""), "--dns-result-order=ipv4first");
  assert.equal(
    withIpv4NodeOptions("--max-old-space-size=512"),
    "--max-old-space-size=512 --dns-result-order=ipv4first"
  );
  assert.equal(
    withIpv4NodeOptions("--dns-result-order=ipv4first"),
    "--dns-result-order=ipv4first"
  );
});

test("applyRepoMutation writes only wrangler.local.jsonc and preserves OAuth vars without touching wrangler.jsonc", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-test-"));
  try {
    const baseText = JSON.stringify(
      {
        name: "gemini-mcp-github",
        main: "./worker.js",
        compatibility_date: "2026-12-18",
        keep_vars: true,
        vars: { OAUTH_CLIENT_ID: "my-repo-gemini", ALLOWED_REPOS: "", DEFAULT_REPO: "" }
      },
      null,
      2
    ) + "\n";
    writeFileSync(path.join(dir, "wrangler.jsonc"), baseText, "utf8");

    const seededLocal = buildLocalWranglerConfig(
      JSON.parse(baseText),
      null,
      {
        name: "custom-hub",
        repos: ["acme/repo-a"],
        defaultRepo: "acme/repo-a",
        clientId: "custom-client",
        disableRegister: true
      }
    );
    writeFileSync(path.join(dir, "wrangler.local.jsonc"), JSON.stringify(seededLocal, null, 2) + "\n", "utf8");

    const addRes = applyRepoMutation(dir, "add", "acme/repo-b");
    assert.equal(addRes.changed, true);
    assert.deepEqual(addRes.allowed, ["acme/repo-a", "acme/repo-b"]);

    const updatedLocal = JSON.parse(readFileSync(path.join(dir, "wrangler.local.jsonc"), "utf8"));
    assert.equal(updatedLocal.name, "custom-hub");
    assert.equal(updatedLocal.vars.OAUTH_CLIENT_ID, "custom-client");
    assert.equal(updatedLocal.vars.OAUTH_DISABLE_REGISTER, "true");
    assert.equal(updatedLocal.vars.ALLOWED_REPOS, "acme/repo-a,acme/repo-b");
    assert.equal(updatedLocal.vars.DEFAULT_REPO, "acme/repo-a");

    // Tracked base wrangler.jsonc must remain byte-for-byte identical
    assert.equal(readFileSync(path.join(dir, "wrangler.jsonc"), "utf8"), baseText);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
