# HomeCall

**Private video calls and intercom for your home, over your own Tailscale network.**

[简体中文](README.zh-CN.md)

HomeCall turns a Mac at home (the *host Mac*) into a family intercom. From an iPhone, iPad or another
Mac, you can call home and the host Mac rings through its speaker, even when no browser window is in
front. Someone at home answers, and you talk with audio and video. **Voice Intercom** plays a chime,
then sends your voice straight out of the host Mac's speaker while its microphone and camera stay off.
Any paired device can also call any other paired device.

Everything runs on your Mac and your devices. Calls, video and signalling never leave your
[Tailscale](https://tailscale.com) network (your *tailnet*): there is no HomeCall cloud, no account and
nothing exposed to the internet. The one exception is waking up the iPhone and iPad app, described in
[Push: the relay or your own APNs key](#push-the-relay-or-your-own-apns-key).

- Works in Safari and Chrome on iPhone, iPad and Mac, with nothing to install on those devices.
- The HomeCall app for iPhone, iPad and Mac (App Store) rings even when the device is locked.
- Control the host Mac's speaker, microphone, volume and mute from any paired device, and keep it
  awake for calls.
- 11 languages: English, 简体中文, 繁體中文, 日本語, 한국어, Español, Français, Deutsch, Português (Brasil),
  Italiano, Русский.

## What you need

- A Mac that stays at home and powered on. A Mac mini is ideal; a MacBook works if it stays plugged in.
- [Tailscale](https://tailscale.com/download) on the host Mac and on every device that calls it, all
  signed in to the same tailnet. The free Personal plan is enough.
- *HTTPS certificates* turned on for your tailnet (Tailscale admin console → **DNS** → **HTTPS
  Certificates**). Browsers allow microphone and camera access only on HTTPS pages.
- Google Chrome on the host Mac (recommended) for the page that handles calls at home.

## Install on the host Mac

### With Homebrew (recommended)

```bash
brew install --cask yiming-m/homecall/homecall-host
```

Open **HomeCall Host** from Applications. It runs the HomeCall server in the background, starts at
login and shows the address to open on your other devices.

A notarized `.dmg` is also on the [Releases](../../releases) page if you prefer not to use Homebrew.

### From source

You need Node.js 22.18 or later (`brew install node`) and the Xcode Command Line Tools
(`xcode-select --install`). `coturn` (`brew install coturn`) is optional; it relays calls when two
devices can't reach each other directly.

```bash
git clone https://github.com/Yiming-M/homecall.git && cd homecall
scripts/homecall install        # installs dependencies, builds the native helper and the web app, creates .env
scripts/homecall start          # runs the server in the background (logs: scripts/homecall logs)
scripts/homecall serve-on       # tailnet-only HTTPS through Tailscale Serve, port 7443
scripts/homecall autostart-on   # start at login and restart after a crash
scripts/homecall url            # the address for your devices, e.g. https://your-mac.your-tailnet.ts.net:7443
```

The server listens on `127.0.0.1` only. Tailscale Serve gives it HTTPS with a valid certificate, and only
devices on your tailnet can reach it. Tailscale **Funnel** is never used. Settings are in `.env`; see
`.env.example` for every option.

### The receiver page at home

Calls to the host Mac ring through its speaker on their own. To talk, the host Mac also needs the
**receiver page** open in a browser:

```bash
scripts/homecall open-receiver  # opens http://127.0.0.1:47800/home as a Chrome app window, already paired
```

Click **Activate receiver** once to allow sound and the microphone, then leave the window open in the
background. If it isn't open when a call comes in, HomeCall opens it automatically.

## Pair your devices

Each device pairs once with a one-time code (8 characters, valid for 10 minutes).

1. Get a code: run `scripts/homecall pair` on the host Mac, click **Show pairing code** on the receiver
   page, or use *Device Settings › Pair another iPhone, iPad or Mac* on a device that is already paired.
2. On the new device, connect Tailscale, then open the host Mac's address (`scripts/homecall url`).
3. Enter the code and a name for the device, then tap **Pair**.

Each device gets its own key; the host Mac stores only a hash of it. A web page can remove its own
device (*Device Settings › Remove this device*); the app lists every device under *Paired devices*
and can remove any of them. On the host Mac, use `scripts/homecall devices` and
`scripts/homecall revoke <id>`.

### The web app

Open the host Mac's address in Safari or Chrome. On iPhone and iPad, use **Share → Add to Home Screen**
to open it full-screen like an app. In the browser, a device rings only while HomeCall is open and in
front: tap **Enable** once so it can play sound. A locked iPhone or a closed tab does not ring.

### The app for iPhone, iPad and Mac

**HomeCall - Private Intercom** on the App Store is one purchase for iPhone, iPad and Mac. It rings like
a phone call, even when the device is locked, and works with Siri ("Call ‹device› with HomeCall"). Open
it, enter the host Mac's address and a pairing code, and you're done. The app needs the same host Mac and
Tailscale setup as the web app; it is a client, not a server.

## Push: the relay or your own APNs key

A locked iPhone or iPad can only be woken by Apple Push Notification service (APNs), and only with a key
from the developer who signed the app. So for the App Store app:

- **The HomeCall push relay (default).** The app registers its push token with the relay and gives your
  host Mac only a sealed handle, which only the relay can open. When a device with the app is called, your
  host Mac asks the relay to send a wake-up push through APNs. The relay sees only what that requires: the
  device's push token, a random call ID, the caller's device ID (a random 16-character ID, or `home`), the
  kind of call (video, audio or intercom), and the time. It never sees names, audio, video or signalling,
  and it logs no tokens, handles or payloads; Cloudflare, which runs it, records each request's source IP
  address. The app and your host Mac reach the relay over the internet; everything else stays on your
  tailnet. A host Mac without an APNs key uses the relay automatically (`HOMECALL_PUSH_MODE=relay`).
- **Your own APNs key.** If you build and sign your own client app under your own Apple Developer
  account, the host Mac can send pushes to it directly with your key and no relay is involved. The
  protocol is in [docs/protocol.md](docs/protocol.md); the HomeCall app's source is not public. Set
  `HOMECALL_APNS_KEY_FILE`, `HOMECALL_APNS_KEY_ID`, `HOMECALL_APNS_TEAM_ID`, `HOMECALL_APNS_ENV` and
  `HOMECALL_APNS_TOPIC` (your bundle ID followed by `.voip`) in `.env`; see
  [docs/keys.md](docs/keys.md). An APNs key wakes only apps signed by the same team, so it cannot
  wake the App Store app.
- **No push.** Web browsers do not receive pushes. Without the relay or a key, the app rings only while
  it is open.

## Troubleshooting

Start with `scripts/homecall status` on the host Mac: it checks the server, ringing, the receiver page,
audio devices, the TURN relay and HTTPS in one go. View logs with `scripts/homecall logs`.

- **A device says it is offline.** Check that Tailscale is connected on that device and that the host
  Mac is awake. Then run `scripts/homecall status`; it should show the HTTPS line. If not, run
  `scripts/homecall serve-on`.
- **"This device isn't paired (or was removed)."** Its pairing was removed or the data folder was reset.
  Pair it again.
- **It rings at home but nobody hears it.** Check *Device Settings › host Mac › Ringtone speaker*;
  *Same as speaker* follows the macOS output, which may be a monitor or a headset. **Test ringtone**
  tells you which device it used.
- **Calls stay on "Connecting…".** Check that the receiver page is open and activated. The call screen
  shows the connection path (*Direct · Tailscale* or *Relayed via host Mac (TURN)*). Install coturn for
  the relay fallback, and run `scripts/homecall allow-turn` once so the macOS firewall lets it through.
- **The host Mac stops answering after a while.** It went to sleep. Keep *Prevent host Mac from
  sleeping* on (the default). A MacBook still sleeps when its lid is closed, unless it is plugged in
  with an external display.
- **The iPhone app doesn't ring when locked.** Open the app once after installing or updating it so it
  can register for wake-ups, and make sure the host Mac can reach the internet (for the relay).

See [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) for more. The client–server protocol is in
[docs/protocol.md](docs/protocol.md).

## Security

- HTTPS is available on your tailnet only; the server binds to `127.0.0.1`. Tailscale Funnel is never
  used, and no ports are opened.
- Devices pair with single-use codes and receive a random 256-bit key; the server stores only its
  SHA-256 hash. Only the two devices in a call receive its signalling.
- People at home always know when a call happens: the ringtone plays for every call to the host Mac, and
  the receiver page shows **Microphone live** and **Camera live** while they are on. Intercom never
  turns on the host Mac's microphone or camera.
- Nothing is recorded. The server stores only paired-device key hashes and settings in `data/`.

Please report security problems privately, as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm test             # unit and HTTP/WebSocket integration tests
npm run typecheck
npm run test:e2e     # real server and two headless Chrome instances, real WebRTC
```

The end-to-end tests start their own server on a free port with native changes turned off, so they do not
touch a running HomeCall instance or your audio settings. Translations live in `web/src/i18n/`; `en.ts`
is the source.

## License

The HomeCall server, web app, host app and push relay are licensed under the GNU Affero General Public
License v3.0 (AGPL-3.0); see [LICENSE](LICENSE). The HomeCall app for iPhone, iPad and Mac is not part
of this repository.
