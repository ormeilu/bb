import { randomUUID } from "node:crypto";
import {
  BrowserWindow,
  session,
  type BrowserWindowConstructorOptions,
  type Session,
  type WebContents,
} from "electron";
import { httpsSite, type BrowserVaultLogin } from "./bitwarden.js";

const fillWorld = 18439;

export interface ProtectedVaultWindow {
  window: BrowserWindow;
  origin: string;
}

export function createVaultWindow(options?: BrowserWindowConstructorOptions): {
  window: BrowserWindow;
  partition: Session;
} {
  const partition = session.fromPartition(`bb-browser-vault-${randomUUID()}`, {
    cache: false,
  });
  partition.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  partition.setPermissionCheckHandler(() => false);
  partition.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  partition.on("will-download", (event) => event.preventDefault());
  const window = new BrowserWindow({
    show: false,
    autoHideMenuBar: true,
    ...options,
    webPreferences: {
      session: partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      spellcheck: false,
    },
  });
  window.setContentProtection(true);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.on("page-title-updated", (event) => event.preventDefault());
  window.once("closed", () => {
    void partition
      .closeAllConnections()
      .catch(() => undefined)
      .then(() => partition.clearStorageData())
      .catch(() => undefined);
  });
  return { window, partition };
}

export function createProtectedVaultWindow(target: URL): ProtectedVaultWindow {
  const origin = target.origin;
  const { window, partition } = createVaultWindow({
    title: "Browser Vault",
    width: 1080,
    height: 800,
  });
  partition.webRequest.onBeforeRequest((request, callback) => {
    callback({
      cancel:
        httpsSite(request.url)?.origin !== origin ||
        request.resourceType === "subFrame",
    });
  });
  const contents = window.webContents;
  contents.on("will-navigate", (event) => {
    if (httpsSite(event.url)?.origin !== origin) event.preventDefault();
  });
  contents.on("will-frame-navigate", (event) => {
    if (!event.isMainFrame || httpsSite(event.url)?.origin !== origin)
      event.preventDefault();
  });
  contents.on("will-redirect", (event) => {
    if (httpsSite(event.url)?.origin !== origin) event.preventDefault();
  });
  return { window, origin };
}

interface FillArgs {
  origin: string;
  nonce: string;
  login: BrowserVaultLogin | null;
}

function applyLogin({ origin, nonce, login }: FillArgs): boolean {
  const scope = globalThis as typeof globalThis & {
    bbBrowserVaultDocument?: {
      nonce: string;
      document: Document;
      username: HTMLInputElement;
      password: HTMLInputElement;
    };
  };
  if (
    self !== top ||
    location.origin !== origin ||
    document.readyState === "loading"
  )
    return false;
  function oneField(selector: string): HTMLInputElement | undefined {
    const fields = Array.from(
      document.querySelectorAll<HTMLInputElement>(selector),
    ).filter(
      (field) =>
        !field.disabled &&
        !field.readOnly &&
        field.getClientRects().length > 0 &&
        getComputedStyle(field).visibility === "visible",
    );
    return fields.length === 1 ? fields[0] : undefined;
  }
  const username = oneField(
    'input[autocomplete~="username"]:is([type="text"], [type="email"], :not([type]))',
  );
  const password = oneField(
    'input[type="password"][autocomplete~="current-password"]',
  );
  if (!username || !password || password.value !== "" || username.value !== "")
    return false;
  const form = password.form;
  if (
    !form ||
    username.form !== form ||
    form.method !== "post" ||
    new URL(form.action, location.href).origin !== origin
  )
    return false;

  if (login === null) {
    scope.bbBrowserVaultDocument = { nonce, document, username, password };
    return true;
  }
  const pinned = scope.bbBrowserVaultDocument;
  delete scope.bbBrowserVaultDocument;
  if (
    !pinned ||
    pinned.nonce !== nonce ||
    pinned.document !== document ||
    pinned.username !== username ||
    pinned.password !== password
  )
    return false;
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  if (!setValue) return false;
  setValue.call(username, login.username);
  setValue.call(password, login.password);
  for (const field of [username, password]) {
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  }
  return username.value === login.username && password.value === login.password;
}

async function invoke(contents: WebContents, args: FillArgs): Promise<boolean> {
  const result: unknown = await contents.executeJavaScriptInIsolatedWorld(
    fillWorld,
    [{ code: `(${applyLogin.toString()})(${JSON.stringify(args)})` }],
  );
  return result === true;
}

export async function pinLoginForm(
  protectedWindow: ProtectedVaultWindow,
): Promise<{
  current(): boolean;
  fill(login: BrowserVaultLogin): Promise<boolean>;
} | null> {
  const { window, origin } = protectedWindow;
  if (window.isDestroyed()) return null;
  const contents = window.webContents;
  const frame = contents.mainFrame;
  const href = contents.getURL();
  const nonce = randomUUID();
  let navigated = false;
  contents.once("did-start-navigation", () => {
    navigated = true;
  });
  contents.once("did-navigate-in-page", () => {
    navigated = true;
  });
  const current = () =>
    !navigated &&
    !contents.isDestroyed() &&
    contents.mainFrame === frame &&
    contents.getURL() === href &&
    httpsSite(href)?.origin === origin;
  if (
    !current() ||
    !(await invoke(contents, { origin, nonce, login: null })) ||
    !current()
  )
    return null;
  return {
    current,
    async fill(login) {
      if (!current()) return false;
      return (await invoke(contents, { origin, nonce, login })) && current();
    },
  };
}
