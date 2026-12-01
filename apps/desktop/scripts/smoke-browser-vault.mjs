import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const artifacts = await mkdtemp(join(tmpdir(), "bb-browser-vault-smoke-"));
try {
  const profile = join(artifacts, "electron-profile");
  const vaultDir = join(artifacts, "bw-data");
  await Promise.all([mkdir(profile), mkdir(vaultDir)]);
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-keyout",
      join(artifacts, "key.pem"),
      "-out",
      join(artifacts, "cert.pem"),
    ],
    { stdio: "ignore" },
  );
  const bw = join(artifacts, "mock-bw");
  await writeFile(
    bw,
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.BITWARDENCLI_APPDATA_DIR;
const fixture = JSON.parse(fs.readFileSync(path.join(dir, "fixture.json"), "utf8"));
const args = process.argv.slice(2);
const verb = args[0];
fs.appendFileSync(path.join(dir, "trace.txt"), verb + "\\n");
if (!args.includes("--raw") || !args.includes("--nointeraction") ||
    args.some(arg => [fixture.token, fixture.master, fixture.password].includes(arg))) process.exit(2);
if (verb === "status") {
  if (process.env.BW_SESSION || process.env.BB_BROWSER_VAULT_UNLOCK) process.exit(2);
  process.stdout.write(JSON.stringify({ status: fixture.status }));
} else if (verb === "unlock") {
  if (args[1] !== "--passwordenv" || process.env[args[2]] !== fixture.master || process.env.BW_SESSION) {
    process.stderr.write(process.env[args[2]] || "");
    process.exit(3);
  }
  process.stdout.write(fixture.token);
} else {
  if (process.env.BW_SESSION !== fixture.token || process.env.BB_BROWSER_VAULT_UNLOCK) process.exit(4);
  const item = {
    id: fixture.itemId, type: 1, name: "Fixture Bitwarden login",
    login: { username: fixture.username, password: fixture.password, uris: fixture.uris }
  };
  if (verb === "sync") {
    if (fixture.syncError) {
      process.stderr.write(fixture.token + fixture.password);
      process.exit(1);
    }
    fs.writeFileSync(path.join(dir, "fixture.json"), JSON.stringify({ ...fixture, stale: false }));
  } else if (verb === "list") {
    if (args[1] !== "items") process.exit(5);
    const candidates = args[2] === "--url" && args[3] === fixture.origin
      ? fixture.uris.some(({ uri, match }) => match === 3 && uri === fixture.origin + "/")
      : args[2] === "--search" && args[3] === new URL(fixture.origin).hostname;
    if (fixture.stale || !candidates) {
      process.stdout.write("[]");
      process.exit(0);
    }
    process.stdout.write(JSON.stringify([item, {
      ...item, name: "Cross-origin item",
      login: { ...item.login, uris: [{ uri: "https://other.invalid" }] }
    }]));
  } else if (verb === "get") {
    if (args[1] !== "item" || args[2] !== fixture.itemId) process.exit(6);
    if (fixture.error) {
      process.stderr.write(fixture.token + fixture.password);
      process.exit(1);
    }
    setTimeout(() => process.stdout.write(JSON.stringify(item)), fixture.delay);
  } else process.exit(7);
}
`,
    { mode: 0o700 },
  );
  await writeFile(
    join(artifacts, "mock-op"),
    `#!${process.execPath}
const fs = require("node:fs");
const fixture = JSON.parse(fs.readFileSync(${JSON.stringify(join(vaultDir, "fixture.json"))}, "utf8"));
const args = process.argv.slice(2);
if (args[0] !== "item" || !args.includes("--format") || !args.includes("json") ||
    process.env.OP_ACCOUNT !== "fixture" || process.env.BW_SESSION || process.env.OP_SERVICE_ACCOUNT_TOKEN ||
    args.some(arg => [fixture.token, fixture.master, fixture.password].includes(arg))) process.exit(2);
const item = {
  id: "fixturelogin", category: "LOGIN", title: "Fixture 1Password login",
  vault: { id: "fixturevault", name: "Test vault" },
  urls: fixture.uris.map(({uri}) => ({href: uri}))
};
if (args[1] === "list") {
  if (fixture.error) {
    process.stderr.write(fixture.password);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify([item]));
} else if (args[1] === "get" && args[2] === item.id && args.includes("--reveal") && args.includes(item.vault.id)) {
  process.stdout.write(JSON.stringify({ ...item, fields: [
    { purpose: "USERNAME", value: fixture.username },
    { purpose: "PASSWORD", value: fixture.password }
  ] }));
} else process.exit(3);
`,
    { mode: 0o700 },
  );
  const entry = join(artifacts, "entry.cjs");
  const preload = join(artifacts, "preload.cjs");
  await Promise.all(
    [
      [join(desktop, "test/fixtures/browser-vault-smoke.ts"), entry],
      [join(desktop, "src/preload.ts"), preload],
    ].map(([source, outfile]) =>
      build({
        entryPoints: [source],
        outfile,
        bundle: true,
        platform: "node",
        format: "cjs",
        conditions: ["source"],
        define: { "process.env.BB_DESKTOP_VERSION": JSON.stringify("0.0.0") },
        external: ["electron"],
        legalComments: "none",
      }),
    ),
  );
  const child = spawn(
    require("electron"),
    [...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), entry, artifacts],
    {
      env: { PATH: process.env.PATH, HOME: artifacts, TMPDIR: artifacts },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const chunks = [];
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => chunks.push(chunk));
  }
  const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
  const [code, signal] = await once(child, "close").finally(() =>
    clearTimeout(timer),
  );
  const output = Buffer.concat(chunks).toString("utf8");
  if (/smoke-(?:password|session|master)-canary/u.test(output)) {
    throw new Error(
      "Browser Vault smoke found a credential in Electron output",
    );
  }
  if (output.trim()) process.stdout.write(output);
  if (code !== 0)
    throw new Error(`Browser Vault smoke exited ${signal ?? code}`);
} finally {
  await rm(artifacts, { recursive: true, force: true });
}
