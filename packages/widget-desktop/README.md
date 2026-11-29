# @ghm/widget-desktop

Tauri 2 tray app for gh-maintainer. It loads the status-server widget in a
420×640 window and shows the overall state as a coloured tray icon. It also
fires native notifications.

| Tray colour | Meaning (first match wins) |
|---|---|
| Red | An open finding with severity `critical`/`high`, or the last run ended `error`/`aborted` |
| Amber | Approvals are waiting |
| Blue | A run is in progress |
| Green | Idle |
| Grey | Disconnected: before the first successful `/state`, and after a failed connection until the next success (tooltip "gh-maintainer: disconnected") |

Notifications fire on `approval.requested` (except sticky-rejected ones with
`data.ignored`) and on `finding.new` with severity `critical`/`high`. An
approval notifies only when it is newly opened: the agent re-requests pending
PRs on every run, and those re-requests stay silent. An approval that was
rejected or closed and is then requested again notifies again.

The tray menu has **Show**, **Always on top** (checkable), **Change server…**
and **Quit**. Closing the window hides it to the tray. On Linux, clicking the tray
icon only opens the menu (AppIndicator limitation), so use **Show** there.

## Layout

- `tray-core/` holds all the testable logic, with no Tauri dependency: the
  tray colour, the state reducer (mirrors widget-web for approvals, findings
  and run status), notification text, the SSE parser and server-URL handling.
  It builds and tests on any machine.
- `src-tauri/` is the Tauri shell: window, tray, store, notifications and the
  background `/state` + `/stream` task (reqwest with rustls).
- `ui/` is the bundled first-launch settings page that asks for the server URL.

## Server URL and basic auth

On first launch the window shows the settings page. Enter the status-server
base URL. It must point at the root (`https://ghm.example.com`, not
`https://host/ghm`), because the widget uses root-absolute paths such as
`/state`. The app stores it as `serverUrl` in `settings.json` (tauri-plugin-store,
in the app data directory, e.g. `~/.local/share/dev.pierrejochem.gh-maintainer/`
on Linux).

The UI routes sit behind ingress basic auth, so put the credentials in the URL:

```
https://user:pass@ghm.example.com
```

Percent-encode special characters in the user or password (`@` → `%40`,
`:` → `%3A`, `/` → `%2F`).

How the credentials are used:

- **Background task (tray and notifications):** reqwest calls the clean URL
  and sends the credentials as an `Authorization: Basic` header.
- **Webview:** it first loads `https://user:pass@host/state` so that the
  webview caches the basic-auth credentials for the origin. Then it navigates
  to the clean `https://host/`. The widget page itself must not be loaded from
  a URL with credentials, because Chromium-based webviews (WebView2) refuse
  `fetch()`/`EventSource` on URLs that contain credentials, and the widget's
  relative requests would inherit them. If a webview does not cache the
  credentials this way, it shows its own login prompt (or a 401 page).
- The app never logs the URL with its credentials; logs show only the
  redacted base URL.
- `settings.json` holds the password in plain text, readable by your user
  account. Use a dedicated basic-auth user for the widget.

To change the URL, pick **Change server…** in the tray menu. This removes
`serverUrl` from the store, stops the background stream (the icon turns grey)
and shows the settings page again.

## Links and navigation

The main window only ever shows the bundled settings page or the configured
server origin. PR and finding links in the widget (`target=_blank`) and any
navigation to another `http:`/`https:` origin open in the system browser
(tauri-plugin-opener, called from Rust). Every other scheme (`javascript:`,
`file:`, `data:`, …) is dropped. The opener plugin grants no JavaScript
permission, and the remote widget page still has no IPC access.

## Build

Prerequisites: Rust (stable), Node 24 with corepack, plus the Tauri system
libraries. On Debian/Ubuntu:

```sh
sudo apt install libwebkit2gtk-4.1-dev libsoup-3.0-dev libjavascriptcoregtk-4.1-dev \
  libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev \
  build-essential pkg-config libssl-dev file
```

`libgtk-3-dev` pulls in the cairo, pango, gdk-pixbuf and atk dev packages.
`libxdo-dev`, `libssl-dev` and `file` come from Tauri's official Linux
prerequisites (menu accelerators, tooling and bundling). The app itself uses
rustls, not OpenSSL, with the system trust store (`rustls-tls-native-roots`):
install the gh-maintainer private CA system-wide first (docs/RUNBOOK.md §8).

Then:

```sh
corepack pnpm install
cd packages/widget-desktop
corepack pnpm test                  # cargo test in tray-core (no system libs needed)
corepack pnpm tauri dev             # run it
corepack pnpm tauri build --debug   # or: tauri build (release bundles)
```

From the repo root, `corepack pnpm test:rust` runs the tray-core tests. The
root `corepack pnpm test` (vitest) does not include this package.

Do not set `CARGO_TARGET_DIR` or `--target-dir`; `~/.cargo/config.toml`
already routes builds to tmpfs (`/tmp/cargo-target`).

### Without the system libraries

On a machine without the libraries above, `cargo check` in `src-tauri` fails
early in a `-sys` build script, for example:

```
error: failed to run custom build command for `gdk-sys v0.18.2`
  > PKG_CONFIG_ALLOW_SYSTEM_CFLAGS=1 pkg-config --libs --cflags gdk-3.0 'gdk-3.0 >= 3.22'
    Package gdk-3.0 was not found in the pkg-config search path.
  The system library `gdk-3.0` required by crate `gdk-sys` was not found.
```

Install the packages listed above. pkg-config names that must resolve:
`webkit2gtk-4.1`, `javascriptcoregtk-4.1`, `libsoup-3.0`, `gtk+-3.0`
(`gdk-3.0`, `cairo`, `pango`, `gdk-pixbuf-2.0`), `ayatana-appindicator3-0.1`,
`librsvg-2.0` and (for linking) `libxdo`.

## Install

### Prebuilt packages

The Release workflow builds the app on Linux, macOS and Windows:

| OS | Package |
|---|---|
| Debian/Ubuntu | `gh-maintainer_<version>_amd64.deb` |
| Any Linux | `gh-maintainer_<version>_amd64.AppImage` |
| macOS (Intel + Apple Silicon) | `gh-maintainer_<version>_universal.dmg` |
| Windows | `gh-maintainer_<version>_x64_en-US.msi` or `gh-maintainer_<version>_x64-setup.exe` |

- **Tagged releases (`vX.Y.Z`):** attached to the
  [GitHub release](https://github.com/pierrejochem/gh-maintainer/releases), with the
  tag's version.
- **Every push to main:** the `desktop-linux`, `desktop-macos` and
  `desktop-windows` artifacts of the
  [Release run](https://github.com/pierrejochem/gh-maintainer/actions/workflows/release.yml)
  (kept 30 days, version from `tauri.conf.json`).

The packages are not code-signed:

- **macOS:** Gatekeeper reports the app as damaged or from an unidentified
  developer. After copying it to Applications, run
  `xattr -dr com.apple.quarantine /Applications/gh-maintainer.app`.
- **Windows:** SmartScreen warns on first start; choose *More info → Run anyway*.
- **Debian/Ubuntu:** `apt` reads the `.deb` as root when it sits in your home
  directory (harmless notice); copy it to `/tmp` first to avoid that.

### Local build

After `corepack pnpm tauri build`, the bundles are in
`/tmp/cargo-target/release/bundle/` (the tmpfs target dir):

- **Debian/Ubuntu:** `sudo apt install ./deb/gh-maintainer_0.1.0_amd64.deb`
- **Any Linux:** `chmod +x appimage/gh-maintainer_0.1.0_amd64.AppImage` and run it.

To start the app at login on Linux, add a desktop entry for `gh-maintainer`
to `~/.config/autostart/`.

## Icons

`src-tauri/icons/tray-{grey,green,blue,amber,red}.png` are 32×32 RGBA circles
embedded in the binary. `icon.png` (128×128) and `icon.ico` are the app
icon.
