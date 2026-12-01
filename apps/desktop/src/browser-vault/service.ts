import { app, dialog, type BrowserWindow } from "electron";
import type { BbDesktopBrowserVaultState } from "@bb/desktop-contract";
import { httpsSite, VaultFailure, type BrowserPasswordVault } from "./vault.js";
import {
  createProtectedVaultWindow,
  pinLoginForm,
} from "./protected-window.js";
import { createVaultPicker, type BrowserVaultPicker } from "./prompt.js";

function privateBrowserAvailable(): boolean {
  return (
    !process.env.ELECTRON_ENABLE_LOGGING &&
    ![
      "remote-debugging-port",
      "remote-debugging-pipe",
      "enable-logging",
      "log-net-log",
    ].some((name) => app.commandLine.hasSwitch(name))
  );
}

async function notifyChanged(
  picker: BrowserVaultPicker,
): Promise<"site_changed"> {
  await picker.show({
    kind: "error",
    message:
      "The login page changed. Close Browser Vault and reopen it from the login form.",
  });
  return "site_changed";
}

export function createBrowserVault(
  vaults: readonly BrowserPasswordVault[],
  createPicker = createVaultPicker,
  createWindow = createProtectedVaultWindow,
): (
  parent: BrowserWindow,
  target: string,
) => Promise<BbDesktopBrowserVaultState> {
  let active = false;
  return async (parent, target) => {
    const url = httpsSite(target);
    if (!url || !privateBrowserAvailable()) return "unavailable";
    if (active) return "busy";
    active = true;
    const abort = new AbortController();
    const onClosed = () => abort.abort();
    parent.once("closed", onClosed);
    let picker: BrowserVaultPicker | null = null;
    let window: BrowserWindow | null = null;
    let leaveOpen = false;
    try {
      picker = await createPicker(parent, url.origin);
      const signal = AbortSignal.any([abort.signal, picker.signal]);
      const protectedWindow = createWindow(url);
      window = protectedWindow.window;
      window.once("closed", onClosed);
      await picker.show({ kind: "busy", message: "Checking the login page…" });
      const loadFailure = new Promise<never>((_, reject) => {
        const loadSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(15_000),
        ]);
        loadSignal.addEventListener(
          "abort",
          () => reject(new Error("Private page load cancelled")),
          { once: true },
        );
      });
      try {
        signal.throwIfAborted();
        await Promise.race([window.loadURL(url.href), loadFailure]);
      } catch {
        if (signal.aborted) return "cancelled";
        await picker.show({
          kind: "error",
          message: "The private window could not open this HTTPS login page.",
        });
        return "site_changed";
      }
      const page = await pinLoginForm(protectedWindow);
      if (!page) {
        await picker.show({
          kind: "error",
          message:
            "Browser Vault could not find a supported username and password form on this page.",
        });
        return "no_password_field";
      }

      while (!signal.aborted) {
        const selection = await picker.show({
          kind: "provider",
          message: "Choose where the login is saved.",
          options: vaults.map(({ name }) => name),
          setup: vaults.map(({ setup }) => setup),
          submit: "Continue",
        });
        const vault =
          typeof selection === "number" ? vaults[selection] : undefined;
        if (!vault) return "cancelled";
        let password: string | null = null;
        if (vault.requiresPassword) {
          const entered = await picker.show({
            kind: "unlock",
            message:
              "Unlock your Bitwarden vault to see saved logins for this site.",
          });
          if (typeof entered !== "string") return "cancelled";
          password = entered;
        }
        try {
          if (!page.current()) return await notifyChanged(picker);
          await picker.show({
            kind: "busy",
            message: vault.requiresPassword
              ? "Finding saved logins…"
              : "Approve CLI access in the 1Password desktop app if prompted.",
          });
          signal.throwIfAborted();
          if (!page.current()) return await notifyChanged(picker);
          const entries = await vault.list(url, password, signal);
          password = null;
          if (!page.current()) return await notifyChanged(picker);
          if (!entries.length) {
            throw new VaultFailure(
              `No ${vault.name} login matches ${url.origin}. In ${vault.name}, check that the record has a username, password, and a website on that exact HTTPS origin.`,
            );
          }
          const chosen = await picker.show({
            kind: "entries",
            message: `Choose a saved ${vault.name} login.`,
            options: entries.map(({ label }) => label),
            submit: "Fill login",
          });
          const entry =
            typeof chosen === "number" ? entries[chosen] : undefined;
          if (!entry) return "cancelled";
          await picker.show({
            kind: "busy",
            message: "Filling the login in the private window…",
          });
          signal.throwIfAborted();
          if (!page.current()) return await notifyChanged(picker);
          const login = await entry.read(signal);
          signal.throwIfAborted();
          if (!page.current()) return await notifyChanged(picker);
          if (!login) {
            throw new VaultFailure(
              "The selected login’s saved website changed. Choose a matching login again.",
            );
          }
          if (!(await page.fill(login))) return await notifyChanged(picker);

          window.show();
          leaveOpen = true;
          return "filled";
        } catch (error) {
          password = null;
          if (signal.aborted) return "cancelled";
          const message =
            error instanceof VaultFailure
              ? error.message
              : "Browser Vault could not read or fill this login.";
          if (
            (await picker.show({
              kind: "retry",
              message,
              setup: vault.setup,
            })) !== 0
          )
            return "vault_failed";
        }
      }
      return "cancelled";
    } catch {
      if (abort.signal.aborted || picker?.signal.aborted) return "cancelled";
      await dialog
        .showMessageBox(parent, {
          type: "error",
          title: "Browser Vault",
          message: "Browser Vault could not complete the private login.",
          buttons: ["Close"],
        })
        .catch(() => undefined);
      return "vault_failed";
    } finally {
      parent.removeListener("closed", onClosed);
      picker?.close();
      abort.abort();
      if (!leaveOpen && window && !window.isDestroyed()) window.destroy();
      active = false;
    }
  };
}
