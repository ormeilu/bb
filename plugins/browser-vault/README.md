# Browser Vault

Enable Browser Vault in Plugins. In the desktop Browser, open the site's HTTPS login form and choose **Fill from a password manager**. Choose **Bitwarden** or **1Password** in the local dialog, unlock if prompted, then choose the saved login. BB fills the username and password in a private window. Sign in there and close that window when you finish. If unlocking or reading a login fails, the same dialog explains the problem and lets you retry or switch password managers.

Browser Vault supports a top-level POST form with one visible `autocomplete="username"` input and one `autocomplete="current-password"` password input. Its action must have the same HTTPS origin. A redirect before the form is ready can stay on that origin. The selected record must contain the same scheme, host, and port on at least one saved URI. Bitwarden entries marked Never are excluded.

Expand **CLI setup** in the private dialog for the selected provider’s instructions. Bitwarden shows the local CLI profile BB is using. 1Password integration is enabled in the 1Password desktop app.

## Bitwarden

Install Bitwarden Password Manager CLI (`bw`). Use a trusted terminal to log in to the CLI profile once, following the [Bitwarden CLI instructions](https://bitwarden.com/help/cli/). A signed-in, locked profile is ready. BB asks for the vault master password in the private dialog. The next screen lists site-matching records by name.

- `BB_BROWSER_VAULT_BITWARDEN_CLI` is the absolute path to the `bw` executable. Without it BB looks for `bw` on the desktop process's PATH and standard system and Homebrew paths.
- `BB_BROWSER_VAULT_BITWARDEN_DATA_DIR` is the absolute path to an already configured Bitwarden CLI data directory. Point it at the directory used for your own `BITWARDENCLI_APPDATA_DIR`, or at the default directory listed in the [Bitwarden CLI configuration docs](https://bitwarden.com/help/cli/#configuration-options). BB passes that path as `BITWARDENCLI_APPDATA_DIR` to the subprocess.
- Without the data-directory setting, the default is `browser-vault-bitwarden` within Electron's user-data directory. For a fresh CLI profile, set `BITWARDENCLI_APPDATA_DIR` to that directory in your terminal before running `bw login`.

BB checks the profile status, unlocks with `bw unlock --passwordenv`, and searches `bw list items --search` by the site’s hostname. BB checks the exact HTTPS origin itself, so a saved URI can include a different path on that origin. If the local CLI vault has no eligible login, BB runs `bw sync` once and searches again. The trusted desktop process shows only the titles of matching logins. It rereads the selected item by ID and rechecks its saved URIs before filling.

## 1Password

Install 1Password CLI (`op`) and turn on **Integrate with 1Password CLI** in the 1Password desktop app. Approve access in the 1Password app if it prompts. BB uses the desktop integration to list login titles and read the selected login. [1Password CLI integration](https://www.1password.dev/cli/app-integration)

- `BB_BROWSER_VAULT_ONEPASSWORD_CLI` can set an absolute path to `op`.
- `BB_BROWSER_VAULT_ONEPASSWORD_ACCOUNT` can select an account by ID or shorthand if several are available.

## Privacy boundary

The vault master password and Bitwarden session go to separate CLI processes. BB checks the live document before reading the selected item and verifies the saved origin and document again before filling. The plugin receives only a status. The private window uses its own in-memory Chromium partition outside the ordinary Browser tab registry. It accepts navigation and requests only to the same HTTPS origin, blocks frames and popups, and stays outside Browser Automation, page evaluation and capture APIs after sign-in. Closing the window clears its partition. Browser Vault requires Electron to run with remote debugging and network or renderer tracing switched off.

The workflow is user-operated. Agent tools and the CLI have no private-fill entry point. An agent-requested login would require an explicit user-approved native request contract and a separate review of which browsing capabilities the agent receives after sign-in.
