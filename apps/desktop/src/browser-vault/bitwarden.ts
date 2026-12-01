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
      .array(z.object({ uri: z.string(), match: z.number().nullish() }))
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
      match !== uriMatchNever && httpsSite(uri)?.origin === origin,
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
    requiresPassword: true,
    async list(target, masterPassword, signal) {
      if (!isAbsolute(dataDir) || (command !== "bw" && !isAbsolute(command))) {
        throw new VaultFailure(
          "Set absolute paths to the Bitwarden CLI and its profile in BB.",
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
          "Bitwarden CLI is signed out in this profile. Select the CLI profile you use for Bitwarden or sign in to that profile first.",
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
      try {
        const items = itemListSchema.parse(
          JSON.parse(
            await run(
              ["list", "items", "--url", target.origin],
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
      } catch {
        throw new VaultFailure(
          "Bitwarden could not list logins for this site. Unlock the vault and try again.",
        );
      }
    },
  };
}
