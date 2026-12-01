import { useState } from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  type ExperimentalPluginBrowserToolbarActionProps,
} from "@get-bb/plugin-sdk/app";

const resultMessages = {
  filled: "Login filled in a private window",
  cancelled: "",
  unavailable: "Private Browser Vault is unavailable",
  busy: "An unlock is already in progress",
  no_password_field: "Open the site's supported login form first",
  site_changed: "The login page changed before it could be filled",
  origin_mismatch: "This saved login is saved for a different site",
  vault_failed: "Browser Vault could not unlock or read this login",
} as const;

export function BrowserVaultAction({
  url,
  internal_DO_NOT_USE_openBrowserVault: openBrowserVault,
}: ExperimentalPluginBrowserToolbarActionProps) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  if (!openBrowserVault || !url.startsWith("https://")) return null;

  async function fill() {
    if (!openBrowserVault) return;
    setPending(true);
    setMessage("");
    try {
      setMessage(resultMessages[await openBrowserVault()]);
    } catch {
      setMessage(resultMessages.unavailable);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="relative">
      <button
        type="button"
        aria-label="Fill from a password manager"
        title="Fill from a password manager"
        disabled={pending}
        className="grid size-7 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
        onClick={() => void fill()}
      >
        <Icon name="Lock" className="size-4" />
      </button>
      {message && (
        <div
          role="status"
          className="absolute right-0 top-full z-50 mt-1 w-max max-w-64 rounded border bg-background px-2 py-1 text-xs text-foreground shadow-sm"
        >
          {message}
        </div>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_browserToolbarAction({
    id: "fill-login",
    title: "Browser Vault",
    component: BrowserVaultAction,
  });
});
