# HomeCall Host

HomeCall Host is a free menu bar app for the Mac that runs HomeCall. It replaces the manual setup
(`scripts/homecall`, a LaunchAgent and a Chrome tab on the receiver page) with one app:

- **Runs the server.** HomeCall Host starts the HomeCall server when it opens and stops it when you quit.
  If the server stops unexpectedly, HomeCall Host restarts it after 5 seconds. *Settings › Open at login*
  starts the app when you log in.
- **Menu bar status.** The menu shows whether the server is running or stopped, the server and app
  versions, the Tailscale HTTPS address, how many devices are online and the current call. It also has
  buttons to show the receiver, pair a device, open the web app in your browser and open the log.
- **Built-in receiver.** The receiver page (`/home`) runs inside the app, so no browser tab is needed.
  It rings, answers and talks back like the Chrome page. Closing the window only hides it; the app keeps
  receiving calls. When a call rings, the window comes forward.
- **Host settings.** You can change the name of the host Mac and *Prevent … from sleeping*, the same
  settings as in *Device Settings › host Mac tab*.
- **Pairing.** HomeCall Host generates a one-time code (8 characters, works once, expires after 10
  minutes, the same as `scripts/homecall pair`) and a QR code for
  `homecall://pair?server=<https address>&code=<code>`. The HomeCall app for iPhone, iPad and Mac opens
  that link; in a browser, open the address and type the code.
- **Tailscale.** HomeCall Host checks that Tailscale is installed and connected, and that Tailscale Serve
  sends `https://<this Mac>.<tailnet>.ts.net:7443` to the server. If Tailscale Serve doesn't,
  **Turn On HTTPS** runs `tailscale serve --bg --https=7443 http://127.0.0.1:47800` (tailnet only, no
  Funnel). If that address is already used for something else, HomeCall Host leaves it alone and
  says so.

Requirements: macOS 14 or later, Tailscale. Optional: `brew install coturn` for the TURN relay.

## Install

Not published yet. When it is:

```bash
brew install --cask yiming-m/homecall/homecall-host
```

or download `HomeCall-Host-<version>.dmg` from the GitHub release and drag the app to Applications.

## Where things are

| What | Where |
|---|---|
| Server settings (port, data directory, TURN secret) | `~/Library/Application Support/HomeCall Host/homecall.env`, created on first launch (owner-only) |
| Data (paired devices, settings, admin key) | `~/Library/Application Support/HomeCall Host/data` |
| Log | `~/Library/Logs/HomeCall Host/homecall.log` (menu › *Open Logs*) |
| Receiver page storage (its device token) | WebKit's storage for `com.example.homecall.host` |

`defaults write com.example.homecall.host EnvFile <path>` points the app at another env file,
such as one from an existing installation; that file is only read, never changed. Remove this setting with
`defaults delete com.example.homecall.host EnvFile`.

If `HOMECALL_HTTPS_PORT` isn't set in the env file, HomeCall Host uses the port from `HOMECALL_PUBLIC_URL`, or defaults to 7443.

If another HomeCall server already answers on the port (for example, the `scripts/homecall`
LaunchAgent), HomeCall Host doesn't start a second one and says so in the menu.

## Why Node is bundled

The app contains an official Node.js build (`Contents/Helpers/node`, from nodejs.org, checksum
verified) and the server (`Contents/Resources/server`). The other choice was to depend on Homebrew's
`node`. Bundling won because:

- The dmg must work on a Mac without Homebrew. A cask dependency only helps Homebrew users.
- The server needs Node 22.18 or later and is tested with one version. Homebrew upgrades `node` on its
  own schedule, which could break a running host without any HomeCall update.
- Homebrew's `node` links against Homebrew's own libraries (ICU, OpenSSL, libuv), so it can't simply be
  copied into the app. The official build doesn't need them.
- Notarization requires every executable to be signed by us with the hardened runtime. That is easy for a
  bundled binary and impossible for one outside the app.

The cost is size: the app is about 150 MB (about 50 MB as a dmg) for one architecture, and about twice
that as a universal build.

The native helper (`Contents/Helpers/homecall-audio`, built from `native/`) rings, controls Core Audio
and keeps the Mac awake, as it does for `scripts/homecall`.

## Build and run from source

```bash
# From the repository root:
host-app/scripts/prepare-server.sh        # Node + server + web app + helper → host-app/build/server-bundle (+ smoke test)
(cd host-app && xcodegen generate)
xcodebuild -project host-app/HomeCallHost.xcodeproj -scheme HomeCallHost -configuration Debug \
  -derivedDataPath host-app/build/dd -allowProvisioningUpdates build
open "host-app/build/dd/Build/Products/Debug/HomeCall Host.app"
```

Every build copies `host-app/build/server-bundle` into the app, so run `prepare-server.sh` again after changing
the server or the web app. UI strings come from `web/src/i18n` (keys `host.*`, and the shared `hm.*`,
`home.*` and `rx.title`); the generated files in `host-app/HomeCallHost/Resources` are committed.

Test a call into the app's receiver (headless Chrome is the caller; you answer in the app):

```bash
node host-app/test/call-host.mjs --local http://127.0.0.1:47800 --data "$HOME/Library/Application Support/HomeCall Host/data"
```

## Release (prepared, not yet run)

`host-app/scripts/release.sh` stages a universal Node and server, checks the staged server and web app with
`scripts/leak-guard.mjs` (described in its header), archives the app, exports it with Developer ID signing,
checks every executable's signature, notarizes and staples the app, builds the dmg, notarizes and staples it,
and prints the SHA-256 for the cask in the Homebrew tap (`Yiming-M/homebrew-homecall`). The export uses Xcode's
cloud-managed Developer ID certificate (`-allowProvisioningUpdates`), so no certificate is needed in the
keychain; notarization requires a `notarytool` keychain profile (see the script's header).

## Known limits

- Quitting HomeCall Host stops the server. Use *Open at login* so it comes back after a restart.
- If HomeCall Host is force-quit or crashes, the server keeps running until the app opens again; the
  app then stops the old server and starts a new one.
- macOS asks once for microphone access. The menu shows **Allow Microphone…** until you allow it; before
  then, calls ring and connect, but the host Mac can't talk back.
- If a browser receiver page is also open, the most recently opened one takes over. Click
  **Use this window instead** in the app's receiver to take over again.
