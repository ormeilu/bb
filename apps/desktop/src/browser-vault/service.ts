import { app, type BrowserWindow } from "electron";
import type { BbDesktopBrowserVaultState } from "@bb/desktop-contract";
import { z } from "zod";
import { httpsSite, type BrowserPasswordVault } from "./bitwarden.js";
import {
  createProtectedVaultWindow,
  pinLoginForm,
} from "./protected-window.js";
import { promptForBitwardenLogin } from "./prompt.js";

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

export function createBrowserVault(
  vault: BrowserPasswordVault,
  prompt = promptForBitwardenLogin,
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
    let window: BrowserWindow | null = null;
    let leaveOpen = false;
    try {
      const protectedWindow = createWindow(url);
      window = protectedWindow.window;
      window.once("closed", onClosed);
      const loadFailure = new Promise<never>((_, reject) => {
        const signal = AbortSignal.any([
          abort.signal,
          AbortSignal.timeout(15_000),
        ]);
        signal.addEventListener(
          "abort",
          () => reject(new Error("Private page load cancelled")),
          { once: true },
        );
      });
      try {
        await Promise.race([window.loadURL(url.href), loadFailure]);
      } catch {
        return "site_changed";
      }
      const page = await pinLoginForm(protectedWindow);
      if (!page) return "no_password_field";
      const selection = await prompt(parent, url.origin);
      if (!selection || !z.uuid().safeParse(selection.itemId).success)
        return "cancelled";
      if (!page.current()) return "site_changed";

      const token = await vault.unlock(selection.masterPassword, abort.signal);
      if (!page.current()) return "site_changed";
      const login = await vault.resolve(
        selection.itemId,
        token,
        url.origin,
        abort.signal,
      );
      if (login === null) return "origin_mismatch";
      abort.signal.throwIfAborted();
      if (!page.current() || !(await page.fill(login))) return "site_changed";

      window.show();
      leaveOpen = true;
      return "filled";
    } catch {
      return abort.signal.aborted ? "cancelled" : "vault_failed";
    } finally {
      parent.removeListener("closed", onClosed);
      abort.abort();
      if (!leaveOpen && window && !window.isDestroyed()) window.destroy();
      active = false;
    }
  };
}
