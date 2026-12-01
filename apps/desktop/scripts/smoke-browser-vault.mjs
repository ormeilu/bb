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
if (verb === "unlock") {
  if (args[1] !== "--passwordenv" || process.env[args[2]] !== fixture.master || process.env.BW_SESSION) process.exit(3);
  process.stdout.write(fixture.token);
} else if (verb === "get") {
  if (args[1] !== "item" || args[2] !== fixture.itemId ||
      process.env.BW_SESSION !== fixture.token || process.env.BB_BROWSER_VAULT_UNLOCK) process.exit(4);
  if (fixture.error) {
    process.stderr.write(fixture.token + fixture.password);
    process.exit(1);
  }
  setTimeout(() => process.stdout.write(JSON.stringify({
    id: fixture.itemId, type: 1,
    login: { username: fixture.username, password: fixture.password, uris: fixture.uris }
  })), fixture.delay);
} else process.exit(5);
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
