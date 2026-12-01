import type { BrowserWindow } from "electron";
import { z } from "zod";
import { createVaultWindow } from "./protected-window.js";

const response = z.union([
  z.null(),
  z.int().nonnegative(),
  z
    .string()
    .min(1)
    .max(8192)
    .refine((value) => !value.includes("\u0000")),
]);
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'">
<meta name="color-scheme" content="light dark">
<title>Browser Vault</title>
<style>
  body { font: menu; margin: 24px; }
  form, label { display: grid; gap: 8px; }
  form { gap: 16px; }
  input, select, button { font: inherit; padding: 8px; }
  output, details { overflow-wrap: anywhere; }
  .actions { display: flex; justify-content: flex-end; gap: 8px; }
</style></head>
<body>
<h1>Browser Vault</h1>
<p>Private login for <output id="origin"></output></p>
<p id="status" role="status"></p>
<form></form>
</body></html>`;

type VaultScreen =
  | {
      kind: "provider" | "entries";
      message: string;
      options: string[];
      submit: string;
      setup?: string[];
    }
  | { kind: "unlock"; message: string }
  | { kind: "retry"; message: string; setup: string }
  | { kind: "error" | "busy"; message: string };

function renderScreen(
  origin: string,
  screen: VaultScreen,
): Promise<string | number | null> {
  const form = document.querySelector("form")!;
  const status = document.getElementById("status")!;
  document.getElementById("origin")!.textContent = origin;
  status.setAttribute(
    "role",
    screen.kind === "error" || screen.kind === "retry" ? "alert" : "status",
  );
  status.textContent = screen.message;
  form.dataset.step = screen.kind;
  form.replaceChildren();
  form.onsubmit = null;
  if (screen.kind === "busy") return Promise.resolve(null);

  const label = document.createElement("label");
  const actions = document.createElement("div");
  actions.className = "actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.dataset.action = "cancel";
  cancel.textContent = screen.kind === "error" ? "Close" : "Cancel";
  actions.append(cancel);
  const submit = document.createElement("button");
  submit.dataset.action = "submit";
  let read: () => string | number | null = () => null;
  const setup = document.createElement("details");
  setup.id = "cli-setup";
  const summary = document.createElement("summary");
  summary.textContent = "CLI setup";
  const instructions = document.createElement("p");
  setup.append(summary, instructions);
  if (screen.kind === "provider" || screen.kind === "entries") {
    const select = document.createElement("select");
    select.required = true;
    select.replaceChildren(
      ...screen.options.map((name, index) => {
        const option = document.createElement("option");
        option.value = String(index);
        option.textContent = name;
        return option;
      }),
    );
    label.append(
      screen.kind === "provider" ? "Password manager" : "Saved login",
      select,
    );
    form.append(label);
    if (screen.setup) {
      const updateInstructions = () => {
        instructions.textContent = screen.setup?.[Number(select.value)] ?? "";
      };
      select.onchange = updateInstructions;
      updateInstructions();
      form.append(setup);
    }
    submit.textContent = screen.submit;
    read = () => Number(select.value);
  } else if (screen.kind === "unlock") {
    const input = document.createElement("input");
    input.name = "masterPassword";
    input.type = "password";
    input.autocomplete = "off";
    input.required = true;
    input.maxLength = 8192;
    label.append("Bitwarden vault master password", input);
    form.append(label);
    submit.textContent = "Unlock";
    read = () => input.value;
  } else if (screen.kind === "retry") {
    submit.textContent = "Try again";
    instructions.textContent = screen.setup;
    form.append(setup);
    read = () => 0;
  }
  if (screen.kind !== "error") actions.append(submit);
  form.append(actions);
  const focus =
    form.querySelector<HTMLElement>("input, select") ??
    (screen.kind === "error" ? cancel : submit);
  focus.focus();
  return new Promise((resolve) => {
    const finish = (value: string | number | null) => {
      form.reset();
      form.onsubmit = null;
      form.replaceChildren();
      resolve(value);
    };
    form.onsubmit = (event) => {
      event.preventDefault();
      finish(read());
    };
    cancel.onclick = () => finish(null);
  });
}

export async function createVaultPicker(parent: BrowserWindow, origin: string) {
  const { window, partition } = createVaultWindow({
    title: "Browser Vault",
    parent,
    modal: true,
    width: 485,
    height: 380,
  });
  const lifetime = new AbortController();
  const closed = new Promise<null>((resolve) => {
    window.once("closed", () => {
      lifetime.abort();
      resolve(null);
    });
  });
  partition.webRequest.onBeforeRequest((request, callback) => {
    callback({ cancel: !request.url.startsWith("data:text/html,") });
  });
  const contents = window.webContents;
  contents.on("will-navigate", (event) => event.preventDefault());
  try {
    await window.loadURL(`data:text/html,${encodeURIComponent(html)}`);
  } catch (error) {
    if (!window.isDestroyed()) window.destroy();
    throw error;
  }

  return {
    signal: lifetime.signal,
    async show(screen: VaultScreen): Promise<string | number | null> {
      if (lifetime.signal.aborted) return null;
      const script = `(${renderScreen.toString()})(${JSON.stringify(origin)}, ${JSON.stringify(screen)})`;
      const value: Promise<unknown> = contents.executeJavaScript(script);
      if (!window.isVisible()) window.show();
      try {
        return response.parse(await Promise.race([value, closed]));
      } catch {
        if (lifetime.signal.aborted) return null;
        throw new Error("The Browser Vault dialog could not display this step");
      }
    },
    close() {
      if (!window.isDestroyed()) window.destroy();
    },
  };
}

export type BrowserVaultPicker = Awaited<ReturnType<typeof createVaultPicker>>;
