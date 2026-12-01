import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  createVaultCli,
  httpsSite,
  safeLoginLabel,
  VaultFailure,
  type BrowserPasswordVault,
} from "./vault.js";

const itemId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/iu);
const itemSummary = z.object({
  id: itemId,
  title: z.string().optional(),
  category: z.literal("LOGIN"),
  vault: z.object({ id: itemId, name: z.string().optional() }),
  urls: z.array(z.object({ href: z.string() })).nullish(),
});
const itemDetails = itemSummary.extend({
  fields: z.array(
    z.object({
      purpose: z.string().optional(),
      id: z.string().optional(),
      value: z.string().min(1).max(8192).optional(),
    }),
  ),
});
const itemList = z.array(z.unknown());

function matchesOrigin(
  item: z.infer<typeof itemSummary>,
  origin: string,
): boolean {
  return (
    item.urls?.some(({ href }) => httpsSite(href)?.origin === origin) === true
  );
}

export function createOnePasswordVault({
  command,
  account,
}: {
  command: string;
  account?: string;
}): BrowserPasswordVault {
  const cli = createVaultCli(command, {
    OP_BIOMETRIC_UNLOCK_ENABLED: "true",
    OP_CACHE: "false",
    ...(account ? { OP_ACCOUNT: account } : {}),
  });
  const run = (args: string[], signal: AbortSignal) =>
    cli([...args, "--format", "json"], signal);
  return {
    name: "1Password",
    setup:
      "Install op. In the 1Password desktop app, open Settings → Developer and turn on Integrate with 1Password CLI. Open Browser Vault again and approve the prompt in 1Password.",
    requiresPassword: false,
    async list(target, _password, signal) {
      if (command !== "op" && !isAbsolute(command)) {
        throw new VaultFailure(
          "Set BB_BROWSER_VAULT_ONEPASSWORD_CLI to the absolute path to op before launching BB.",
        );
      }
      async function readItem(id: string, vault: string, signal: AbortSignal) {
        try {
          const item = itemDetails.parse(
            JSON.parse(
              await run(
                ["item", "get", id, "--vault", vault, "--reveal"],
                signal,
              ),
            ),
          );
          if (
            item.id !== id ||
            item.vault.id !== vault ||
            !matchesOrigin(item, target.origin)
          )
            return null;
          const username = item.fields.find(
            (field) => field.purpose === "USERNAME" || field.id === "username",
          )?.value;
          const password = item.fields.find(
            (field) => field.purpose === "PASSWORD" || field.id === "password",
          )?.value;
          if (!username || !password) {
            throw new VaultFailure(
              "The selected 1Password login needs both a username and a password.",
            );
          }
          return { username, password };
        } catch (error) {
          if (error instanceof VaultFailure) throw error;
          throw new VaultFailure(
            "1Password could not read the selected login. Check the desktop app and approve CLI access.",
          );
        }
      }
      try {
        const items = itemList.parse(
          JSON.parse(
            await run(["item", "list", "--categories", "Login"], signal),
          ),
        );
        return items.flatMap((raw) => {
          const { success, data } = itemSummary.safeParse(raw);
          if (!success || !matchesOrigin(data, target.origin)) return [];
          const { id, vault, title } = data;
          const label = [
            safeLoginLabel(title, "1Password login"),
            safeLoginLabel(vault.name, ""),
          ]
            .filter(Boolean)
            .join(" · ");
          return [
            {
              label,
              read: (signal: AbortSignal) => readItem(id, vault.id, signal),
            },
          ];
        });
      } catch {
        throw new VaultFailure(
          "1Password could not list logins. Enable 1Password CLI integration in its desktop app and approve access.",
        );
      }
    },
  };
}
