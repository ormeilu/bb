import type { BrowserWindow } from "electron";
import { z } from "zod";
import { createVaultWindow } from "./protected-window.js";

const form = z.object({
  masterPassword: z
    .string()
    .min(1)
    .max(8192)
    .refine((value) => !value.includes("\u0000")),
  itemId: z.uuid(),
});

export type BrowserVaultSelection = z.infer<typeof form>;

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'">
<meta name="color-scheme" content="light dark">
<title>Browser Vault</title>
<style>
  body { font: menu; margin: 24px; }
  form, label { display: grid; gap: 8px; }
  form { gap: 16px; }
  input, button { font: inherit; padding: 8px; }
  output { overflow-wrap: anywhere; }
</style></head>
<body>
<h1>Fill from Bitwarden</h1>
<p>BB will open a private browser window for <output id="origin"></output>.</p>
<form>
<label>Bitwarden login item ID <input name="item" type="text" required maxlength="36" autocomplete="off"></label>
<label>Vault master password <input name="password" type="password" required maxlength="8192" autocomplete="off"></label>
<button>Unlock and fill</button>
</form>
</body></html>`;

export async function promptForBitwardenLogin(
  parent: BrowserWindow,
  origin: string,
): Promise<BrowserVaultSelection | null> {
  const { window, partition } = createVaultWindow({
    title: "Browser Vault",
    parent,
    modal: true,
    width: 470,
    height: 375,
    resizable: false,
  });
  partition.webRequest.onBeforeRequest((request, callback) => {
    callback({ cancel: !request.url.startsWith("data:text/html,") });
  });
  const contents = window.webContents;
  contents.on("will-navigate", (event) => event.preventDefault());
  try {
    await window.loadURL(`data:text/html,${encodeURIComponent(html)}`);
    const value: Promise<unknown> = contents.executeJavaScript(`
      document.getElementById("origin").textContent = ${JSON.stringify(origin)};
      new Promise(resolve => {
        const form = document.querySelector("form");
        form.addEventListener("submit", event => {
          event.preventDefault();
          const itemId = form.elements.namedItem("item").value.trim();
          const masterPassword = form.elements.namedItem("password").value;
          form.reset();
          resolve({ itemId, masterPassword });
        }, { once: true });
        form.elements.namedItem("item").focus();
      });`);
    window.show();
    const selected = await Promise.race([
      value,
      new Promise<null>((resolve) =>
        window.once("closed", () => resolve(null)),
      ),
    ]);
    const result = form.safeParse(selected);
    return result.success ? result.data : null;
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}
