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
import { createOnePasswordVault } from "../../src/browser-vault/onepassword.js";
import { createVaultPicker } from "../../src/browser-vault/prompt.js";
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
  const target = `${origin}/login?state=fixture-callback`;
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
  const open = createBrowserVault(
    [
      vault,
      createOnePasswordVault({
        command: join(artifacts, "mock-op"),
        account: "fixture",
      }),
    ],
    createVaultPicker,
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
      uris?: { uri: string | null; match?: number }[];
      stale?: boolean;
      syncError?: boolean;
      error?: boolean;
      delay?: number;
      status?: "unauthenticated" | "locked";
    } = {},
  ) {
    await writeFile(tracePath, "");
    await writeFile(
      join(configDir, "fixture.json"),
      JSON.stringify({
        ...sample,
        origin,
        uris: [{ uri: target }],
        error: false,
        delay: 0,
        status: "locked",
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
  function pickerWindow() {
    return BrowserWindow.getAllWindows().find(
      (candidate) =>
        candidate.getParentWindow() === window && candidate.isVisible(),
    );
  }
  async function waitForStep(step: string) {
    const script = `document.querySelector("form")?.dataset.step === ${JSON.stringify(step)}`;
    await until(
      async () =>
        (await pickerWindow()?.webContents.executeJavaScript(script)) === true,
    );
    const picker = pickerWindow();
    assert(picker);
    return picker;
  }
  async function submitStep(step: string, value?: number | string) {
    const picker = await waitForStep(step);
    await picker.webContents.executeJavaScript(`
      (() => {
        const form = document.querySelector("form");
        const input = form.querySelector("select, input");
        if (input) input.value = ${JSON.stringify(value ?? "")};
        form.requestSubmit();
      })()
    `);
  }
  async function assertError(
    step: "retry" | "error",
    message: string,
    response = "cancel",
  ) {
    const picker = await waitForStep(step);
    const visible = await picker.webContents.executeJavaScript(
      `document.getElementById("status").textContent.includes(${JSON.stringify(message)})`,
    );
    assert.equal(visible, true);
    await picker.webContents.executeJavaScript(
      `document.querySelector('[data-action="${response}"]').click()`,
    );
    return picker;
  }
  async function chooseBitwarden(password = sample.master) {
    await submitStep("provider", 0);
    await submitStep("unlock", password);
  }
  try {
    await configure({
      stale: true,
      uris: [
        { uri: "https://different.invalid" },
        { uri: null },
        { uri: `${origin}/cabinet/personal`, match: 3 },
        { uri: target, match: 5 },
      ],
    });
    console.log(
      "Browser Vault smoke: verify provider choice and retry after a failed unlock",
    );
    const fill = invokeVault();
    const picker = await waitForStep("provider");
    const providerNames = await picker.webContents.executeJavaScript(
      'Array.from(document.querySelectorAll("option"), option => option.textContent)',
    );
    assert.deepEqual(providerNames, ["Bitwarden", "1Password"]);
    const setupInstructions = await picker.webContents.executeJavaScript(`
      (() => {
        const details = document.querySelector("#cli-setup");
        details.querySelector("summary").click();
        const select = document.querySelector("select");
        const bitwarden = details.open && details.textContent.includes("bw login");
        select.value = "1";
        select.dispatchEvent(new Event("change"));
        const onePassword = details.textContent.includes("Integrate with 1Password CLI");
        return { bitwarden, onePassword };
      })()
    `);
    assert.deepEqual(setupInstructions, { bitwarden: true, onePassword: true });
    await chooseBitwarden("wrong-password-for-fixture");
    const retry = await assertError(
      "retry",
      "Bitwarden could not unlock",
      "submit",
    );
    assert.equal(retry.id, picker.id);
    await chooseBitwarden();
    const discovery = await Promise.race([
      waitForStep("entries").then(() => true),
      waitForStep("retry").then(() => false),
    ]);
    assert(
      discovery,
      "Bitwarden could not find a saved login on this origin after sync",
    );
    assert.equal(
      await readFile(tracePath, "utf8"),
      "status\nunlock\nstatus\nunlock\nlist\nsync\nlist\n",
    );
    const entries = await waitForStep("entries");
    assert.deepEqual(
      await entries.webContents.executeJavaScript(
        'Array.from(document.querySelectorAll("option"), option => option.textContent)',
      ),
      ["Fixture Bitwarden login"],
    );
    await submitStep("entries", 0);
    assert.equal(await fill, "filled");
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

    console.log("Browser Vault smoke: fill from 1Password");
    await configure();
    const onePassword = invokeVault();
    await submitStep("provider", 1);
    await submitStep("entries", 0);
    assert.equal(await onePassword, "filled");
    assert.equal(
      await active?.window.webContents.executeJavaScript(
        `document.querySelector('input[type="password"]').value === ${JSON.stringify(sample.password)}`,
      ),
      true,
    );
    active?.window.destroy();

    console.log("Browser Vault smoke: check mismatched origin");
    await configure({
      uris: [{ uri: "https://127.0.0.1:1/" }, { uri: target, match: 5 }],
    });
    const mismatch = invokeVault();
    await chooseBitwarden();
    await assertError("retry", "No Bitwarden login matches");
    assert.equal(await mismatch, "vault_failed");
    assert.equal((await readFile(tracePath, "utf8")).includes("get"), false);

    await configure({ stale: true, syncError: true });
    const syncFailure = invokeVault();
    await chooseBitwarden();
    await assertError("retry", "Bitwarden could not sync");
    assert.equal(await syncFailure, "vault_failed");
    assert.equal(
      await readFile(tracePath, "utf8"),
      "status\nunlock\nlist\nsync\n",
    );

    await configure();
    const moved = invokeVault();
    await submitStep("provider", 0);
    await waitForStep("unlock");
    await active?.window.loadURL(`${origin}/moved`);
    await submitStep("unlock", sample.master);
    await assertError("error", "The login page changed");
    assert.equal(await moved, "site_changed");
    assert.equal((await readFile(tracePath, "utf8")).length, 0);

    await configure({ delay: 1000 });
    const inFlight = invokeVault();
    await chooseBitwarden();
    await submitStep("entries", 0);
    await until(async () =>
      (await readFile(tracePath, "utf8")).includes("get"),
    );
    await active?.window.loadURL(`${origin}/moved-again`);
    await assertError("error", "The login page changed");
    assert.equal(await inFlight, "site_changed");
    assert.equal(active?.window.isDestroyed(), true);

    await configure({ error: true });
    const failed = invokeVault();
    await chooseBitwarden();
    await submitStep("entries", 0);
    await assertError("retry", "Bitwarden could not read the selected login");
    assert.equal(await failed, "vault_failed");
    assert.equal(active?.window.isDestroyed(), true);

    await configure({ error: true });
    const denyOnePassword = invokeVault();
    await submitStep("provider", 1);
    await assertError("retry", "1Password could not list logins");
    assert.equal(await denyOnePassword, "vault_failed");

    await configure({ status: "unauthenticated" });
    const signedOut = invokeVault();
    await chooseBitwarden();
    await assertError("retry", "Bitwarden CLI is signed out in this profile");
    assert.equal(await signedOut, "vault_failed");
    assert.equal(await readFile(tracePath, "utf8"), "status\n");
    console.log(
      "Browser Vault smoke passed: provider setup, sync and path-specific saved URI, both providers, retry in the same dialog, private POST, isolated cookies, blocked automation, origin and navigation guards, sanitized bw failures.",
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
