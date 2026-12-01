import assert from "node:assert/strict";
import { randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain } from "electron";
import { createBitwardenVault } from "../../src/browser-vault/bitwarden.js";
import {
  createProtectedVaultWindow,
  type ProtectedVaultWindow,
} from "../../src/browser-vault/protected-window.js";
import { promptForBitwardenLogin } from "../../src/browser-vault/prompt.js";
import { createBrowserVault } from "../../src/browser-vault/service.js";
import { createDesktopBrowserBroker } from "../../src/desktop-browser-broker.js";
import { registerDesktopBrowserIpc } from "../../src/desktop-browser-main-ipc.js";
import { createDesktopBrowserViewManager } from "../../src/desktop-browser-view.js";
import { BB_DESKTOP_GET_INFO_CHANNEL } from "../../src/desktop-update-ipc.js";
import { BB_DESKTOP_GET_WINDOW_STATE_CHANNEL } from "../../src/desktop-window-command-ipc.js";

const sample = {
  token: "smoke-session-canary",
  master: "smoke-master-canary",
  itemId: "ac46edcf-2bd8-41dd-bc96-2b47888143ea",
  username: "test@example.invalid",
  password: "smoke-password-canary'<>&",
};
const form = `<!doctype html>
<title>Fixture login</title>
<form action="/session" method="post">
<label>Email<input type="email" name="username" autocomplete="username" required></label>
<label>Password<input type="password" name="password" autocomplete="current-password" required></label>
<button>Sign in</button>
</form>`;

async function until(check: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error("Fixture timed out");
}

async function main(artifacts: string) {
  app.setPath("userData", join(artifacts, "electron-profile"));
  app.disableHardwareAcceleration();
  app.on("window-all-closed", () => {});
  console.log("Browser Vault smoke: wait for Electron");
  await app.whenReady();
  ipcMain.handle(BB_DESKTOP_GET_INFO_CHANNEL, () => null);
  ipcMain.handle(BB_DESKTOP_GET_WINDOW_STATE_CHANNEL, () => null);
  const rawCertificate = await readFile(join(artifacts, "cert.pem"));
  const fingerprint = new X509Certificate(rawCertificate).fingerprint256;
  let receivedLogin = false;
  const server = createServer(
    {
      key: await readFile(join(artifacts, "key.pem")),
      cert: rawCertificate,
    },
    async (request, response) => {
      if (request.method === "POST" && request.url === "/session") {
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const data = new URLSearchParams(
          Buffer.concat(chunks).toString("utf8"),
        );
        receivedLogin =
          data.get("username") === sample.username &&
          data.get("password") === sample.password;
        response.writeHead(200, {
          "Content-Type": "text/html",
          "Set-Cookie":
            "fixture_session=authenticated; Secure; HttpOnly; SameSite=Strict",
        });
        response.end("Signed in");
      } else {
        response.writeHead(200, { "Content-Type": "text/html" });
        response.end(form);
      }
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const origin = `https://127.0.0.1:${port}`;
  const target = `${origin}/login`;
  console.log("Browser Vault smoke: create native manager");
  const manager = createDesktopBrowserViewManager({
    partition: "browser-vault-smoke-normal",
    dispatchAppCommand: () => {},
    focusHostWebContents: () => {},
    pagePreloadPath: null,
    resolveAppCommand: () => null,
  });
  const broker = createDesktopBrowserBroker({
    manager,
    product: "Browser Vault smoke",
  });
  const window = new BrowserWindow({
    show: true,
    webPreferences: { preload: join(artifacts, "preload.cjs"), sandbox: true },
  });
  console.log("Browser Vault smoke: load fixture app");
  await window.loadURL(
    "data:text/html,<title>Browser Vault smoke host</title>",
  );
  broker.registerWindow(window);
  const { instanceId, generation } = broker.listInstances()[0];
  const scope = { instanceId, generation, threadId: "thr_fixture" };
  const ordinaryTab = "ordinary";
  const configDir = join(artifacts, "bw-data");
  const tracePath = join(configDir, "trace.txt");
  const vault = createBitwardenVault({
    command: join(artifacts, "mock-bw"),
    dataDir: configDir,
  });
  let active: ProtectedVaultWindow | undefined;
  let moveDuringPrompt = false;
  let driveRealPrompt = true;
  const open = createBrowserVault(
    vault,
    async (parent, site) => {
      if (moveDuringPrompt) await active?.window.loadURL(`${origin}/moved`);
      if (driveRealPrompt) {
        driveRealPrompt = false;
        const selection = promptForBitwardenLogin(parent, site);
        const promptWindow = () =>
          BrowserWindow.getAllWindows().find(
            (win) => win.getParentWindow() === parent && win.isVisible(),
          );
        await until(() => promptWindow() !== undefined);
        await promptWindow()?.webContents.executeJavaScript(`
          const form = document.querySelector("form");
          form.elements.namedItem("item").value = ${JSON.stringify(sample.itemId)};
          form.elements.namedItem("password").value = ${JSON.stringify(sample.master)};
          form.requestSubmit();
        `);
        return selection;
      }
      return { itemId: sample.itemId, masterPassword: sample.master };
    },
    (url) => {
      const page = createProtectedVaultWindow(url);
      page.window.webContents.session.setCertificateVerifyProc(
        (request, callback) => {
          callback(
            request.hostname === "127.0.0.1" &&
              new X509Certificate(request.certificate.data).fingerprint256 ===
                fingerprint
              ? 0
              : -3,
          );
        },
      );
      active = page;
      return page;
    },
  );
  registerDesktopBrowserIpc(manager, {
    isApplicationWindow: (id) => id === window.webContents.id,
    open,
  });
  manager.session().setCertificateVerifyProc((request, callback) => {
    callback(
      request.hostname === "127.0.0.1" &&
        new X509Certificate(request.certificate.data).fingerprint256 ===
          fingerprint
        ? 0
        : -3,
    );
  });
  manager.createTab({
    hostWindow: window,
    threadId: scope.threadId,
    tabId: ordinaryTab,
    url: target,
    viewport: { width: 800, height: 500 },
  });
  async function configure(
    options: {
      uris?: { uri: string; match?: number }[];
      error?: boolean;
      delay?: number;
    } = {},
  ) {
    await writeFile(tracePath, "");
    await writeFile(
      join(configDir, "fixture.json"),
      JSON.stringify({
        ...sample,
        uris: [{ uri: target }],
        error: false,
        delay: 0,
        ...options,
      }),
    );
  }
  async function invokeVault() {
    window.show();
    const ordinaryTabs = () =>
      manager.listTabs({
        hostWebContentsId: window.webContents.id,
        threadId: scope.threadId,
      });
    try {
      await until(() =>
        ordinaryTabs().some((tab) => tab.url === target && !tab.isLoading),
      );
    } catch {
      throw new Error(
        `Fixture's ordinary tab did not load: ${JSON.stringify(ordinaryTabs().map(({ url, isLoading, errorText }) => ({ url, isLoading, errorText })))}`,
      );
    }
    return window.webContents.executeJavaScript(
      `window.bbDesktop.browser.openVault(${JSON.stringify(ordinaryTab)})`,
    );
  }
  try {
    await configure({
      uris: [
        { uri: "https://different.invalid" },
        { uri: target },
        { uri: target, match: 5 },
      ],
    });
    console.log("Browser Vault smoke: invoke private fill");
    assert.equal(await invokeVault(), "filled");
    assert.equal(receivedLogin, false);
    assert(active);
    const protectedPage = active.window;
    const forgedId = String(protectedPage.webContents.id);
    assert.equal(broker.listInstances().length, 1);
    const listing = await broker.execute({
      ...scope,
      type: "desktop.browser.list_tabs",
    });
    assert("tabs" in listing);
    assert.deepEqual(
      listing.tabs.map((tab) => tab.tabId),
      [ordinaryTab],
    );
    console.log("Browser Vault smoke: verify broker isolation");
    await assert.rejects(
      broker.execute({
        ...scope,
        type: "desktop.browser.acquire_control",
        tabIds: [forgedId],
        leaseId: randomUUID(),
        expiresAt: Date.now() + 10_000,
        controllerLabel: "agent",
      }),
    );
    await assert.rejects(
      broker.execute({
        ...scope,
        type: "desktop.browser.capture_tab",
        tabId: forgedId,
      }),
    );
    const probe = await manager.evaluate({
      hostWindow: window,
      request: {
        tabId: forgedId,
        expression: "document.title",
        world: "isolated",
        channel: "probe",
      },
    });
    assert.equal(probe.ok, false);
    console.log("Browser Vault smoke: submit the private form");
    const submitted = once(protectedPage.webContents, "did-finish-load");
    await protectedPage.webContents.executeJavaScript(
      "document.querySelector('form').requestSubmit()",
    );
    await Promise.race([
      submitted,
      delay(4_000).then(() => {
        throw new Error("Private form submission timed out");
      }),
    ]);
    assert.equal(receivedLogin, true);
    assert.equal(
      (
        await protectedPage.webContents.session.cookies.get({
          name: "fixture_session",
        })
      ).length,
      1,
    );
    assert.equal(
      (await manager.session().cookies.get({ name: "fixture_session" })).length,
      0,
    );
    protectedPage.destroy();

    console.log("Browser Vault smoke: check mismatched origin");
    await configure({
      uris: [{ uri: "https://127.0.0.1:1/" }, { uri: target, match: 5 }],
    });
    assert.equal(await invokeVault(), "origin_mismatch");
    assert.equal(active?.window.isDestroyed(), true);

    await configure();
    moveDuringPrompt = true;
    assert.equal(await invokeVault(), "site_changed");
    assert.equal((await readFile(tracePath, "utf8")).length, 0);
    moveDuringPrompt = false;

    await configure({ delay: 1000 });
    const inFlight = invokeVault();
    await until(async () =>
      (await readFile(tracePath, "utf8")).includes("get"),
    );
    await active?.window.loadURL(`${origin}/moved-again`);
    assert.equal(await inFlight, "site_changed");
    assert.equal(active?.window.isDestroyed(), true);

    await configure({ error: true });
    assert.equal(await invokeVault(), "vault_failed");
    assert.equal(active?.window.isDestroyed(), true);
    console.log(
      "Browser Vault smoke passed: private fill and POST, isolated cookies, CDP/evaluate/capture refusal, origin and navigation guards, sanitized bw failure.",
    );
  } finally {
    broker.dispose();
    manager.destroyAll();
    for (const win of BrowserWindow.getAllWindows()) win.destroy();
    server.closeAllConnections();
    server.close();
  }
}

const artifacts = process.argv.at(-1);
if (!artifacts) throw new Error("Missing smoke directory");
void main(artifacts).then(
  () => app.quit(),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : "Smoke failed");
    app.exit(1);
  },
);
