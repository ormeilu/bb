import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { delimiter } from "node:path";
import { debuglog, promisify } from "node:util";

const exec = promisify(execFile);

export interface BrowserVaultLogin {
  username: string;
  password: string;
}

export interface BrowserVaultEntry {
  label: string;
  read(signal: AbortSignal): Promise<BrowserVaultLogin | null>;
}

export interface BrowserPasswordVault {
  name: string;
  setup: string;
  requiresPassword: boolean;
  list(
    target: URL,
    masterPassword: string | null,
    signal: AbortSignal,
  ): Promise<BrowserVaultEntry[]>;
}

export function httpsSite(value: string): URL | null {
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password
    ? url
    : null;
}

export class VaultFailure extends Error {}

export function createVaultCli(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd = homedir(),
) {
  const baseEnv = {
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
    NO_COLOR: "1",
    ...env,
  };

  return async (
    args: string[],
    signal: AbortSignal,
    credential: NodeJS.ProcessEnv = {},
  ): Promise<string> => {
    if (debuglog("child_process").enabled)
      throw new Error("Vault CLI tracing is enabled");
    signal.throwIfAborted();
    const child = exec(command, args, {
      cwd,
      env: { ...baseEnv, ...credential },
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      signal,
      timeout: 25_000,
      windowsHide: true,
    });
    child.child.stdin?.end();
    return (await child).stdout;
  };
}

export function safeLoginLabel(
  value: string | undefined,
  fallback: string,
): string {
  return (
    value
      ?.replace(/[\p{Cc}\p{Cf}]/gu, "")
      .trim()
      .slice(0, 200) || fallback
  );
}
