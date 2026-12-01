import { mkdir } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  createVaultCli,
  httpsSite,
  safeLoginLabel,
  VaultFailure,
  type BrowserPasswordVault,
} from "./vault.js";

const loginItemType = 1;
const uriMatchNever = 5;
const unlockVariable = "BB_BROWSER_VAULT_UNLOCK";
const itemSchema = z.object({
  id: z.uuid(),
  type: z.literal(loginItemType),
  name: z.string().optional(),
  login: z.object({
    username: z.string().min(1).max(8192),
    password: z.string().min(1).max(8192),
    uris: z
      .array(
        z.object({ uri: z.string().nullish(), match: z.number().nullish() }),
      )
      .min(1),
  }),
});
const statusSchema = z.object({
  status: z.enum(["unauthenticated", "locked", "unlocked"]),
});
const itemListSchema = z.array(z.unknown());

function matchesOrigin(
  item: z.infer<typeof itemSchema>,
  origin: string,
): boolean {
  return item.login.uris.some(
    ({ uri, match }) =>
      match !== uriMatchNever && !!uri && httpsSite(uri)?.origin === origin,
  );
}

export function createBitwardenVault({
  command,
  dataDir,
}: {
  command: string;
  dataDir: string;
}): BrowserPasswordVault {
  const cli = createVaultCli(
    command,
    { BITWARDENCLI_APPDATA_DIR: dataDir },
    dataDir,
  );
  const run = (
    args: string[],
    signal: AbortSignal,
    credential?: NodeJS.ProcessEnv,
  ) => cli([...args, "--raw", "--nointeraction"], signal, credential);
  return {
    name: "Bitwarden",
    setup: `BB uses the Bitwarden CLI profile at ${dataDir}. To sign in to that profile, set BITWARDENCLI_APPDATA_DIR to this directory in Terminal and run bw login. To use a different profile, launch BB with BB_BROWSER_VAULT_BITWARDEN_DATA_DIR set to its path.`,
    requiresPassword: true,
    async list(target, masterPassword, signal) {
      if (!isAbsolute(dataDir) || (command !== "bw" && !isAbsolute(command))) {
        throw new VaultFailure(
          "Use absolute paths for BB_BROWSER_VAULT_BITWARDEN_CLI and BB_BROWSER_VAULT_BITWARDEN_DATA_DIR when launching BB.",
        );
      }
      let status;
      try {
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        status = statusSchema.parse(
          JSON.parse(await run(["status"], signal)),
        ).status;
      } catch {
        throw new VaultFailure(
          "BB could not start Bitwarden CLI. Check the bw executable and its profile path.",
        );
      }
      if (status === "unauthenticated") {
        throw new VaultFailure(
          "Bitwarden CLI is signed out in this profile. See CLI setup below to sign in or point BB at your existing profile.",
        );
      }
      if (masterPassword === null) return [];
      let token;
      try {
        token = (
          await run(["unlock", "--passwordenv", unlockVariable], signal, {
            [unlockVariable]: masterPassword,
          })
        ).replace(/\r?\n$/u, "");
        if (!/^[!-~]{1,8192}$/u.test(token)) throw new Error();
      } catch {
        throw new VaultFailure(
          "Bitwarden could not unlock. Check the vault master password and try again.",
        );
      }
      const session = { BW_SESSION: token };
      async function readItem(id: string, signal: AbortSignal) {
        try {
          const item = itemSchema.parse(
            JSON.parse(await run(["get", "item", id], signal, session)),
          );
          if (
            item.id.toLowerCase() !== id.toLowerCase() ||
            !matchesOrigin(item, target.origin)
          )
            return null;
          return {
            username: item.login.username,
            password: item.login.password,
          };
        } catch {
          throw new VaultFailure(
            "Bitwarden could not read the selected login. Unlock the vault and try again.",
          );
        }
      }
      async function listMatching() {
        const items = itemListSchema.parse(
          JSON.parse(
            await run(
              ["list", "items", "--search", target.hostname],
              signal,
              session,
            ),
          ),
        );
        return items.flatMap((raw) => {
          const { success, data } = itemSchema.safeParse(raw);
          if (!success || !matchesOrigin(data, target.origin)) return [];
          const { id, name, login } = data;
          const label = safeLoginLabel(
            name?.includes(login.password) ? undefined : name,
            "Bitwarden login",
          );
          return [
            { label, read: (signal: AbortSignal) => readItem(id, signal) },
          ];
        });
      }
      try {
        const cached = await listMatching();
        if (cached.length) return cached;
        try {
          await run(["sync"], signal, session);
        } catch {
          throw new VaultFailure(
            "No matching login was found in the local Bitwarden vault, and Bitwarden could not sync. Check your connection and try again.",
          );
        }
        return await listMatching();
      } catch (error) {
        if (error instanceof VaultFailure) throw error;
        throw new VaultFailure(
          "Bitwarden could not list logins for this site. Unlock the vault and try again.",
        );
      }
    },
  };
}
