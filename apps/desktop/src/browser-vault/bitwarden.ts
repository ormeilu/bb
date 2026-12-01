import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter } from "node:path";
import { debuglog, promisify } from "node:util";
import { z } from "zod";

const exec = promisify(execFile);
const loginItemType = 1;
const uriMatchNever = 5;
const unlockVariable = "BB_BROWSER_VAULT_UNLOCK";
const itemSchema = z.object({
  id: z.uuid(),
  type: z.literal(loginItemType),
  login: z.object({
    username: z.string().min(1).max(8192),
    password: z.string().min(1).max(8192),
    uris: z
      .array(
        z.object({
          uri: z.string(),
          match: z.number().nullish(),
        }),
      )
      .min(1),
  }),
});

export function httpsSite(value: string): URL | null {
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password
    ? url
    : null;
}

function firstLine(stdout: string): string {
  return stdout.replace(/\r?\n$/u, "");
}

export interface BrowserVaultLogin {
  username: string;
  password: string;
}

export interface BrowserPasswordVault {
  unlock(masterPassword: string, signal: AbortSignal): Promise<string>;
  resolve(
    itemId: string,
    token: string,
    origin: string,
    signal: AbortSignal,
  ): Promise<BrowserVaultLogin | null>;
}

export function createBitwardenVault({
  command,
  dataDir,
}: {
  command: string;
  dataDir: string;
}): BrowserPasswordVault {
  const env = {
    PATH: [
      process.env.PATH,
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ]
      .filter(Boolean)
      .join(delimiter),
    HOME: homedir(),
    SystemRoot: process.env.SystemRoot,
    BITWARDENCLI_APPDATA_DIR: dataDir,
    NO_COLOR: "1",
  };

  async function run(
    args: string[],
    credential: { name: string; value: string },
    signal: AbortSignal,
  ): Promise<string> {
    if (debuglog("child_process").enabled)
      throw new Error("Vault CLI tracing is enabled");
    signal.throwIfAborted();
    try {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const process = exec(command, [...args, "--raw", "--nointeraction"], {
        cwd: dataDir,
        env: { ...env, [credential.name]: credential.value },
        encoding: "utf8",
        maxBuffer: 128 * 1024,
        signal,
        timeout: 15_000,
        windowsHide: true,
      });
      process.child.stdin?.end();
      const { stdout } = await process;
      return stdout;
    } catch {
      throw new Error("Bitwarden CLI could not complete the request");
    }
  }

  return {
    async unlock(masterPassword, signal) {
      const token = firstLine(
        await run(
          ["unlock", "--passwordenv", unlockVariable],
          { name: unlockVariable, value: masterPassword },
          signal,
        ),
      );
      if (!/^[!-~]{1,8192}$/u.test(token))
        throw new Error("Invalid Bitwarden session");
      return token;
    },
    async resolve(itemId, token, origin, signal) {
      const raw = await run(
        ["get", "item", itemId],
        { name: "BW_SESSION", value: token },
        signal,
      );
      const item = itemSchema.parse(JSON.parse(raw));
      if (
        item.id.toLowerCase() !== itemId.toLowerCase() ||
        !item.login.uris.some(
          ({ uri, match }) =>
            match !== uriMatchNever && httpsSite(uri)?.origin === origin,
        )
      )
        return null;
      const { username, password } = item.login;
      return { username, password };
    },
  };
}
