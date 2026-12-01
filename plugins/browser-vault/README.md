# Browser Vault

Browser Vault adds a Bitwarden action to the desktop Browser toolbar. Enable Browser Vault in Plugins, open the site's HTTPS login form, and choose **Fill from Bitwarden**. Enter the Bitwarden Password Manager login item UUID and your vault master password in the local dialog. BB fills the username and password in a private window. Sign in there and close that window when you finish.

The first version supports a top-level POST form with one visible `autocomplete="username"` input and one `autocomplete="current-password"` password input. Its action must have the same HTTPS origin. A redirect before the form is ready can stay on that origin. The matching Bitwarden record must contain that same scheme, host, and port on at least one saved URI with a match rule other than Never.

## Bitwarden CLI setup

Install Bitwarden Password Manager CLI (`bw`). Use a trusted terminal to log in to the CLI profile once, following the [Bitwarden CLI instructions](https://bitwarden.com/help/cli/). Obtain the login item's UUID in Bitwarden. The desktop launcher reads these optional settings at startup.

- `BB_BROWSER_VAULT_BITWARDEN_CLI` is the absolute path to the `bw` executable. Without it BB looks for `bw` on the desktop process's PATH and standard system and Homebrew paths.
- `BB_BROWSER_VAULT_BITWARDEN_DATA_DIR` is the absolute path to an already configured Bitwarden CLI data directory. Point it at the directory used for your own `BITWARDENCLI_APPDATA_DIR`, or at the default directory listed in the [Bitwarden CLI configuration docs](https://bitwarden.com/help/cli/#configuration-options). BB passes that path as `BITWARDENCLI_APPDATA_DIR` to the subprocess.
- Without the data-directory setting, the default is `browser-vault-bitwarden` within Electron's user-data directory. For a fresh CLI profile, set `BITWARDENCLI_APPDATA_DIR` to that directory in your terminal before running `bw login`. Enter the vault master password in BB when filling.

BB invokes `bw unlock --passwordenv` and then reads one login item by UUID with the resulting `BW_SESSION`. The two credentials are passed in different child environments. BB checks the live document before the read and matches the saved URIs against the target before applying values. It reports a status to the plugin. The private window has its own in-memory Chromium partition outside the ordinary Browser tab registry. It accepts navigation and requests only to the same HTTPS origin, blocks frames and popups, and stays outside Browser Automation, page evaluation and capture APIs after sign-in. Closing it clears that partition. Browser Vault requires Electron to run with remote debugging and network or renderer tracing switched off.

The vault is a user-operated desktop surface. Agent tools and the CLI have no private-fill entry point. Expanding this to agent-requested login would require an explicit user-approved native request contract and a separate review of the authorized browsing capabilities returned after sign-in.
