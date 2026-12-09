# HomeCall protocol (version 3)

This is the contract between the HomeCall server (the Node backend on the host Mac) and its clients:
the web app in this repository, and the native iOS/iPadOS app that is built from this document. It
covers the HTTP API, the WebSocket signalling channel, the call state machine, pairing, TURN, the
directory and presence, and the compatibility rules.

Sources of truth, in this order: the code (`server/src/`), the shared types (`shared/protocol.ts`),
the client message schema (`server/src/schemas.ts`), and the samples (`shared/samples/`). If this
document disagrees with them, the document has a bug; fix it.

- [1. Basics](#1-basics)
- [2. Versions and compatibility](#2-versions-and-compatibility)
- [3. HTTP API](#3-http-api)
- [4. WebSocket](#4-websocket)
- [5. Calls](#5-calls)
- [6. Pairing, authentication and devices](#6-pairing-authentication-and-devices)
- [7. ICE configuration and TURN credentials](#7-ice-configuration-and-turn-credentials)
- [8. Directory and presence](#8-directory-and-presence)
- [9. The receiver (role `home`)](#9-the-receiver-role-home)
- [10. Push wake-up](#10-push-wake-up)
- [11. Samples and tests](#11-samples-and-tests)
- [12. The host Mac's name and keep-awake](#12-the-host-macs-name-and-keep-awake)

---

## 1. Basics

| | |
|---|---|
| Server | One Node process per instance, listening on loopback only (`HOMECALL_HOST`, default `127.0.0.1`; `HOMECALL_PORT`, production 47800) |
| Client access | HTTPS through Tailscale Serve, tailnet only: production `https://<mac-mini>.<tailnet>.ts.net:7443`, staging `:7444`. The receiver page on the host Mac uses `http://127.0.0.1:<port>` |
| HTTP API | `/api/...`, JSON in and out (UTF-8) |
| Signalling | One WebSocket per client at `/ws` on the same origin (`wss://` through Serve) |
| Media | WebRTC, peer to peer over Tailscale, or relayed by the instance's coturn on the host Mac's Tailscale address |
| Times | Milliseconds since the Unix epoch (server clock), unless a field name ends in `Sec` |

Terms used below:

- **Device**: a paired client. It has a device id (16 hex characters), a name, a role and a token.
- **Role**: `caller` (iPhone, iPad, MacBook, …) or `home` (the receiver page on the host Mac).
- **Participant key**: who takes part in a call. It is the device id, except that **every** `home`
  device is the single participant `home` (the host Mac).
- **Connection**: one open WebSocket. A device may have several (two tabs, a reconnect in flight).
- **Server-authoritative**: the server owns every call's state. Clients ask (`call.start`,
  `call.answer`, …) and then follow what `state` says.

## 2. Versions and compatibility

### Version numbers

| Constant | Value | Where |
|---|---|---|
| `PROTOCOL_VERSION` | 3 | `shared/protocol.ts`: the version this server and web build speak. 1: versioned `hello`, close codes, platform, native presence (server 0.7.0). 2: push wake-up, [section 10](#10-push-wake-up) (server 0.8.0). 3: the host Mac's name and keep-awake, [section 12](#12-the-host-macs-name-and-keep-awake) (server 0.9.0) |
| `MIN_PROTOCOL_VERSION` | 1 | `shared/protocol.ts`: the oldest client version the server accepts |

The protocol version is an integer and is separate from the app version strings (server `0.6.1`,
native app `1.0.0`, …).

- The server advertises them in `GET /api/health` (`protocol`, `minProtocol`), which needs no
  pairing, and in `welcome.protocol`.
- A client states its version in `hello.protocol`. **A `hello` without `protocol` counts as
  protocol 1.** Web pages from 0.6.1 and earlier, including ones cached in a browser, send no
  version and keep working.

### The window

The server accepts every client protocol from `MIN_PROTOCOL_VERSION` up:

| Client sends | Server does |
|---|---|
| `protocol` < `MIN_PROTOCOL_VERSION` | sends `error` `upgrade_required` (`key: err.upgradeRequired`), closes with **4426**, logs one line. The device stays paired |
| `MIN_PROTOCOL_VERSION` ≤ `protocol` ≤ `PROTOCOL_VERSION` | normal session |
| `protocol` > `PROTOCOL_VERSION` (an app newer than the server) | normal session. The server speaks its own version; `welcome.protocol` tells the client which one. A client that cannot work with it shows its own message ("the host Mac needs an update") and must not drop its pairing |

There is one server and it is updated first, so the usual case is an older app talking to a newer
server. The protocol 3 server keeps `MIN_PROTOCOL_VERSION` at 1: protocol 1 clients (app 1.0.0, web
pages up to 0.7.x) pair, connect and call as before and only see the new directory status `push`,
which they treat as `online` (`server/test/push.test.ts`, *protocol 1 clients*; and
`run-native-call.mjs` with `HC_PROBE_PACKAGE` pointing at the 1.0.0 code). Protocol 1 and 2 clients
(app 1.1.0) ignore protocol 3's new fields (`settings.hostName`, `settings.keepAwake`, `home.power`)
and keep showing their own name for the host Mac (`server/test/app.test.ts`, *protocol 1 and 2
clients*; `run-native-call.mjs` with `HC_PROBE_PACKAGE` pointing at the 1.1.0 code). Before pairing, a client can compare its version with `/api/health` and refuse early instead
of pairing and then getting 4426.

When to change the numbers:

- Raise `PROTOCOL_VERSION` when the server adds something a client may want to rely on: a message
  type, a field, an enum value with new behaviour. Clients that need the feature check
  `welcome.protocol` before using it.
- Raise `MIN_PROTOCOL_VERSION` only when the server stops supporting something older clients need.
  That breaks those clients: they get 4426 until they are updated (a TestFlight build), so it needs a
  release note and the maintainer's approval. Web pages are reloaded from the server, so for them a reload is
  the update.

### Rules for clients

A client **must**:

1. **Ignore message types it does not know.** The server may send new ones at any time.
2. **Ignore fields it does not know**, at every level (`welcome.home`, `CallInfo`, …).
3. **Tolerate enum values it does not know**, without failing to decode the whole message.
   Values most likely to grow, with the fallback to use:

   | Field | Fallback for an unknown value |
   |---|---|
   | `DirectoryEntry.status` | treat like `online`: callable, may not ring |
   | `DirectoryEntry.kind` | `other` |
   | `CallInfo.endReason` | show `CallInfo.endMessage` (English) |
   | `CallInfo.phase` | if `endedAt` is set treat the call as over, else as in progress |
   | `error.code` | show `error.message` (or its `key`, if known) |
   | `HomeState.turn.state`, `RingStatus.state` | show as unknown |
   | i18n `key` in `error`, `detailKey`, `ReceiverResult.key` | show the English text that comes with it |

   In Swift, decode such enums as a `String`-backed type with an `unknown(String)` case (or keep
   the raw string), not as a plain `Codable` enum, which fails on an unknown value.
4. Treat only close code **4401** (and the `auth.revoked` message just before it) as "the pairing
   is gone". Every other close is a reason to reconnect or to show a message, never to delete the
   token (see [Close codes](#close-codes)).

### Rules for the server

Rules 1, 2 and 4 are current behaviour, pinned by tests; rule 3 is for changing the protocol.

1. **Unknown fields in client messages are ignored** (zod's default object parsing drops them).
   This applies to WebSocket messages and to HTTP bodies, except `PATCH /api/settings`, which is
   strict on purpose.
2. **An unknown message type, or a malformed message, gets `error` `bad_message` and the
   connection stays open.** Before `hello` the hello timeout still applies.
3. A client field is never made required once clients exist without it; new client fields are
   optional, and their absence keeps the old behaviour (as `hello.protocol` and `pair.platform` do).
4. Server-side enums are strict: a client value the server does not know (for example an unknown
   `platform`) fails validation. This is safe because the server is updated before the apps. A new
   value for a client-sent enum therefore comes with a `PROTOCOL_VERSION` bump, and a client sends it
   only to a server whose `/api/health` `protocol` is high enough.

## 3. HTTP API

### Conventions

- Bodies are JSON; send `Content-Type: application/json`. A body over **64 KiB** gets 413
  `too_large`; invalid JSON 400 `bad_json`; a schema violation 400 `invalid` (the message lists the
  failing paths).
- Errors have the form `{ "error": "<code>", "message": "<English text>", "key"?: "<i18n key>" }`
  with a 4xx/5xx status. An unexpected exception is 500 `{ "error": "internal", "message": … }`.
  An unknown `/api` path is 404 `not_found`.
- Every API response has `Cache-Control: no-store`.
- **Device authentication:** `Authorization: Bearer <device token>`. A missing, unknown or revoked
  token gets 401 `unauthorized` (`key: err.unauthorized`). The web client shows this as an error and
  does not delete its token; it does that only on WebSocket close 4401. Native clients should do
  the same.
- **Tailscale login gate:** if `HOMECALL_ALLOWED_TS_LOGINS` is set, a proxied request (one with
  `X-Forwarded-For` or `Tailscale-User-Login`) whose `Tailscale-User-Login` is not in the list gets
  403 `forbidden` (`err.tsUserNotAllowed`). `/api/health` is exempt. Unset by default.
- **Admin authentication:** `X-HomeCall-Admin: <contents of data/admin.key>`, and the request must
  not be proxied. Only for the CLI on the host Mac (`scripts/homecall`); never for apps.

### Endpoints

| Method and path | Auth | Purpose |
|---|---|---|
| `GET /api/health` | none | Liveness, server version, protocol versions |
| `POST /api/pair` | pairing code | Exchange a one-time code for a device token |
| `GET /api/session` | device | Snapshot of the same data as `welcome` |
| `GET /api/ice` | device | WebRTC ICE servers, including fresh TURN credentials |
| `GET /api/settings` | device | host Mac settings |
| `PATCH /api/settings` | device | Change host Mac settings |
| `POST /api/pairing-codes` | device | New pairing code for another `caller` device |
| `GET /api/devices` | device | Paired devices |
| `DELETE /api/devices/<id>` | device | Revoke a device (any device, including yourself) |
| `PUT /api/push` | device | Register this app's VoIP push token (protocol 2), or in relay mode the push relay's handle for it |
| `DELETE /api/push` | device | Remove it |
| `POST /api/home/refresh` | device | Re-read the host Mac's audio devices and cameras |
| `POST /api/home/audio/default` | device | Set the macOS default output/input/system-output device |
| `POST /api/home/audio/volume` | device | Set an output device's volume |
| `POST /api/home/audio/mute` | device | Mute/unmute an output device |
| `POST /api/home/receiver/select` | device | Ask the receiver page to switch a browser device |
| `POST /api/home/ring-test` | device | Play the ringtone on the host Mac for a few seconds |
| `POST /api/home/ring-stop` | device | Stop a test ring |
| `POST /api/admin/pair` | admin | New pairing code with a role |
| `GET /api/admin/devices` | admin | Paired devices, full records (no token hashes) |
| `DELETE /api/admin/devices/<id>` | admin | Revoke a device |
| `GET /api/admin/status` | admin | Everything at once, for `scripts/homecall status` |

Any other path is served from the web build (`web/dist`); unknown paths without an extension get
`index.html` (the routes `/` and `/home`).

#### `GET /api/health`

```json
{ "ok": true, "app": "HomeCall", "version": "0.9.0", "protocol": 3, "minProtocol": 1 }
```

`version` is the server's app version. `protocol` and `minProtocol` are new in protocol 1; a 0.6.1
server sends only the first three fields, so a client that finds no `protocol` is talking to a
server from before versioning.

#### `POST /api/pair`

Request (sample `shared/samples/http/pair.request.json`):

```json
{ "code": "K7M2-Q9XR", "name": "Alex's iPhone", "platform": "ios" }
```

| Field | Rules |
|---|---|
| `code` | 4–20 characters. Case and anything other than A–Z/0–9 are ignored, so `k7m2-q9xr` works |
| `name` | 1–60 characters, trimmed. Shown to other devices |
| `platform` | optional: `ios` (iPhone), `ipados` (iPad), `macos`, `web`. New in protocol 1. Stored with the device and used for its icon (see [Directory](#8-directory-and-presence)). Native apps send it; the web app sends `web` |

The server also stores the request's `User-Agent` (first 300 characters).

Response 200 (sample `pair.response.json`):

```json
{ "token": "<43 characters>", "device": { "id": "3f9a1c2e7b604d18", "name": "Alex's iPhone", "role": "caller" } }
```

The role comes from the code, not from the request. A client that expected another role (the web
receiver page wants `home`) must reject the result. Errors: 400 `pair_failed` with
`key: err.pairInvalid` (unknown, used or expired code) or `err.pairTooMany` (rate limit), 400
`invalid`.

Store the token in the platform's secure storage; it is shown only once. Native apps: Keychain with
an accessibility that allows reading while the device is locked after the first unlock.

#### `GET /api/session`

`{ "me": Me, "home": HomeState, "call": CallInfo | null, "side": "caller" | "callee" | null, "directory": DirectoryEntry[] }`
— the same view as `welcome` and `state` (types in [WebSocket](#4-websocket)). Clients normally use
the WebSocket instead.

#### `GET /api/ice`

Returns `IceConfig`, see [section 7](#7-ice-configuration-and-turn-credentials). Fetch it for every
call; the credentials expire.

#### `GET /api/settings`, `PATCH /api/settings`

`Settings`:

| Field | Type | PATCH rule | Meaning |
|---|---|---|---|
| `ringVolume` | number | 0–1 | ringtone volume on the host Mac |
| `ensureAudible` | boolean | | temporarily unmute / raise the output while ringing and in calls with home |
| `ringDevice` | string | 1–300 chars; `system` or the UID of a connected output device | where the host Mac rings |
| `ringTimeoutSec` | integer | 10–120 | how long a call rings before `no-answer` |
| `dnd` | boolean | | Do Not Disturb: calls to home are refused |
| `autoOpenReceiver` | boolean | | open the receiver page when a call to home rings |
| `hostName` | string | trimmed, 0–40 characters, no control characters; `""` = not set | protocol 3: the host Mac's name, shown on every device. Not set, clients show their own language's word for "host Mac" |
| `keepAwake` | boolean | | protocol 3: keep the host Mac awake while HomeCall runs (default on); see [section 12](#12-the-host-macs-name-and-keep-awake) |

PATCH takes any subset and is **strict**: an unknown field is 400 `invalid`. An unknown
`ringDevice` is 400 `not_found` (`err.outputGone`). Response: the full new `Settings`. Every device
also sees the change in `state.home.settings`.

#### `POST /api/pairing-codes`

Body ignored. Response `{ "code": "K7M2Q9XR", "expiresAt": 1795700600000 }`. The code is for the
`caller` role and valid for 10 minutes.

#### `GET /api/devices`, `DELETE /api/devices/<id>`

`GET` response: `{ "devices": [{ "id", "name", "role", "createdAt", "lastSeenAt", "you" }] }`, where
`you` marks the calling device. `DELETE` revokes the device: 200 `{ "ok": true }`, or 404
`{ "ok": false }` if there is no such device. Any paired device may revoke any other.

#### `PUT /api/push`, `DELETE /api/push`

New in protocol 2. The native app registers its VoIP push token (samples `http/push.request.json`,
`http/push.response.json`):

```json
{ "token": "<APNs device token, hex>", "environment": "sandbox" }
```

| Field | Rules |
|---|---|
| `token` | hex, 64–200 characters, an even number (32 bytes today; Apple says not to rely on the length). Stored in lower case |
| `environment` | `sandbox` (builds installed from Xcode) or `production` (TestFlight, App Store) |

A server in push mode `relay` (section 10) accepts the push relay's handle instead of the token (new in 1.0.0;
sample: `http/push.relay.request.json`):

```json
{ "handle": "v1.<sealed by the relay>", "environment": "production" }
```

| Field | Rules |
|---|---|
| `handle` | `v1.` followed by 40–600 base64url characters, as returned by the relay (`relay/README.md`). Opaque to the server |

Response `{ "ok": true, "active": <boolean> }`: `active` indicates whether this instance will push to the
registration (in direct mode, a token for the environment its APNs key is for; in relay mode with a relay URL configured, a handle).Only `caller` devices can register (400 `invalid`
otherwise). The token is stored with the device record and replaces the previous one. The same token on
another device record (the phone was paired again without revoking the old pairing) is removed there.
`DELETE /api/push` removes the device's token; response `{ "ok": true }`. Clients should register
again after every `welcome`: the server drops a token APNs rejects (section 10).

#### `/api/home/*`

These control the host Mac and are used by the web settings panel named after it. The native app's
first version links to the web panel instead, so they are summarised:

| Endpoint | Body | Response |
|---|---|---|
| `POST /api/home/refresh` | — | `NativeSnapshot` (500 if the native helper is missing) |
| `POST /api/home/audio/default` | `{ "scope": "output" \| "input" \| "system", "uid" }` | `{ "native": <helper result>, "receiver": ReceiverResult \| null }`, 200 if `native.ok`, else 502 |
| `POST /api/home/audio/volume` | `{ "uid", "value": 0–1 }` | helper result `{ "ok", "requested", "actual" }`, 200/502 |
| `POST /api/home/audio/mute` | `{ "uid", "muted": boolean }` | helper result, 200/502 |
| `POST /api/home/receiver/select` | `{ "kind": "audioinput" \| "audiooutput" \| "videoinput", "label": string \| null }` | `ReceiverResult` (409 `receiver_offline` if no receiver page) |
| `POST /api/home/ring-test` | `{ "seconds": 1–10 }` (default 4) | `RingStatus`, 200 if ringing else 502; 409 `busy` during a call with home |
| `POST /api/home/ring-stop` | — | `RingStatus` |

Errors from the device checks: 404 `not_found` (unknown UID), 400 `not_eligible`, 400
`unsupported` (no software volume/mute), 409 `dry_run` (`err.nativeDryRun`, test instances).

#### Admin endpoints

| Endpoint | Body | Response |
|---|---|---|
| `POST /api/admin/pair` | `{ "role": "caller" \| "home" }` (default `caller`) | `{ "code", "expiresAt" }` |
| `GET /api/admin/devices` | — | `{ "devices": [<device record without tokenHash>] }` (see [Device records](#device-records)); of the push token only `push: { environment, updatedAt }` |
| `DELETE /api/admin/devices/<id>` | — | `{ "ok" }`, 200/404 |
| `GET /api/admin/status` | — | `{ "home", "call", "calls", "directory", "connections", "push" }`; `push` is `{ enabled, environment, topic, error }` (`error`: why a configured APNs key is not used) |

A missing or wrong admin key, or a proxied request, is 403 `forbidden`.

## 4. WebSocket

### Connecting

1. Open `wss://<host>/ws` (any other path is refused). The Tailscale login gate applies to the
   upgrade too: a refused login gets the socket destroyed, with no close code.
2. Send **`hello` as the first message, within 5 s** (`HELLO_TIMEOUT_MS` in `server/src/app.ts`).
3. The server answers `welcome` and from then on sends `state` whenever anything changes.

```
client                                   server
  │── WebSocket upgrade /ws ───────────────▶│
  │── hello {token, protocol, client} ─────▶│  version check → token check
  │◀──────────────────────────── welcome ───│  me, home, call, side, directory, protocol
  │◀────────────────────────────── state ───│  on every change (debounced 25 ms)
  │── ping {at} ───────────────────────────▶│
  │◀──────────────────────────── pong {at} ─│
```

Order of checks on `hello`: version first (below the minimum → 4426), then the token (unknown or
revoked → `error` `unauthorized`, close 4401). A first message that is not `hello` closes the
connection with 4408 at once. A malformed first message (including a `hello` that fails
validation) gets `error` `bad_message`, and the connection is closed with 4408 when the 5 s are up.
A second `hello` on an authenticated connection is ignored.

Each message is one JSON object in a text frame, with its type in `t`. The server accepts messages
up to **512 KiB**; a larger one closes the connection (code 1009, from the `ws` library).

### Heartbeat and timeouts

| What | Value | Where |
|---|---|---|
| Hello timeout | 5 s → close 4408 | `HELLO_TIMEOUT_MS`, `server/src/app.ts` |
| Server WebSocket ping | every 15 s. A connection that has not answered the previous ping is terminated, so a dead connection is noticed after 15–30 s | `heartbeat` interval, `server/src/app.ts` |
| Client application ping | web: every 10 s, and once right after `welcome`; `pong` echoes `at` (used to show latency) | `web/src/lib/client.ts` |
| `state` debounce | 25 ms | `broadcast`, `server/src/app.ts` |
| Reconnect backoff (web) | `min(500 ms × 2^n, 5 s)`, reset after a successful open; immediate when the page becomes visible or the network comes back | `web/src/lib/client.ts` |

The server's heartbeat uses WebSocket **ping frames**; the client must answer them with pong frames
(RFC 6455 §5.5.2). Browsers do this automatically. The native app does not use
`URLSessionWebSocketTask` (it cannot set the TLS server name when connecting to the Tailscale IP); it
uses `NWConnection` with `NWProtocolWebSocket` and `autoReplyPing = true`, which answers them
(checked by `test/native/run-native-call.mjs`: one connection stays up for 40 s). The application
`ping` message is optional and does not keep a connection alive by itself.

### Close codes

| Code | Name (`CloseCode` in `shared/protocol.ts`) | Sent when | Client does |
|---|---|---|---|
| 1000 | — | the client closed it | — |
| 1006 | — | (no close frame: network loss, heartbeat termination) | reconnect |
| 1009 | — | message over 512 KiB | fix the client; reconnect |
| 1012 | — | the server is shutting down or restarting; active calls end with `server-restart` first | reconnect |
| **4000** | `replaced` | another receiver page connected (role `home` only); `receiver.replaced` comes first | **do not reconnect automatically**; offer "use this window" |
| **4401** | `unauthorized` | the token is unknown, or the device was revoked (`auth.revoked` comes first) | **delete the token** and show pairing |
| **4408** | `helloTimeout` | no valid `hello` within 5 s, or the first message was not `hello` | reconnect (with backoff). Keep the token |
| **4426** | `upgradeRequired` | `hello.protocol` < `MIN_PROTOCOL_VERSION`; `error` `upgrade_required` comes first | **do not reconnect**; ask for an update (web: reload the page). Keep the token |

Before protocol 1 the server used 4401 also for "hello required" and "hello timeout". Now **4401
means only "not paired or revoked"**, so a slow start (an app suspended right after connecting) can
never unpair a device.

### Client → server messages

All types are in `ClientMessage` (`shared/protocol.ts`) and validated by `clientMessageSchema`
(`server/src/schemas.ts`). "Bound" means the connection carries that side of the call (see
[Bindings](#bindings-and-resume)). Messages from connections that are not allowed to send them are
ignored silently unless an error is listed.

| `t` | Fields | Who | Server does |
|---|---|---|---|
| `hello` | `token` (10–200), `resumeCallId?` (string 4–64 or null), `protocol?` (integer ≥ 0), `client?` `{ platform, appVersion? (1–32) }` | first message | authenticates; re-attaches to calls (see [Bindings](#bindings-and-resume)); sends `welcome` |
| `ping` | `at` (number) | anyone | `pong` with the same `at` |
| `presence` | browser form `{ visible, audioUnlocked, ios }` or native form `{ visible, canRing, ringsInBackground }` | any device | updates the directory (see [Presence](#presence)) |
| `call.start` | `mode`: `video` \| `audio` \| `intercom`; `target?`: device id or `home` (default `home`) | any device; for role `home` only the active receiver | starts a call or refuses with `error` (see [Starting a call](#starting-a-call)). Success has no direct reply: the next `state` carries the call |
| `call.answer` | `callId` | a connection of the callee device while ringing (for home: the active receiver) | binds this connection as callee, phase → `connecting`, sends `call.accepted` to the caller |
| `call.decline` | `callId` | a connection of the callee device | while ringing: ends with `declined` |
| `call.end` | `callId` | the bound caller or callee, or any callee connection while ringing | ends the call (`cancelled`, `declined`, `hangup-caller` or `hangup-callee`) |
| `rtc.offer` | `callId`, `sdp` (≤ 200 000), `restart?` | bound caller only | forwards to the bound callee, with blocked candidates removed; `error` `peer_offline` if the callee is not connected |
| `rtc.answer` | `callId`, `sdp` | bound callee only | forwards to the bound caller; `peer_offline` likewise |
| `rtc.ice` | `callId`, `candidate` `{ candidate (≤ 2048), sdpMid?, sdpMLineIndex?, usernameFragment? }` | bound side | forwards to the peer unless the address is in a blocked range; dropped if the peer is not connected |
| `rtc.state` | `callId`, `state` (RTCPeerConnectionState, ≤ 20 chars), `path?` (`PathInfo` or null) | bound side | updates `call.rtc`, the phase and timers (see [Calls](#5-calls)); the caller's `path` is stored in `call.path`. Ignored while ringing |
| `rtc.restart-request` | `callId` | bound callee | forwarded to the caller, which should re-offer with an ICE restart |
| `media.state` | `callId`, `audio`, `video` (booleans: is this side sending) | bound side | updates `call.media.<side>` |
| `receiver.status` | `status`: `ReceiverStatus` without `connected` and `updatedAt` | active receiver | becomes `home.receiver` |
| `receiver.result` | `requestId`, `ok`, `message?`, `key?`, `params?`, `selected?` | active receiver | answers a pending `receiver.select` |

### Server → client messages

All types are in `ServerMessage` (`shared/protocol.ts`). Each has at least one sample in
`shared/samples/server/`.

| `t` | Fields | Sent to | When |
|---|---|---|---|
| `welcome` | `protocol`, `me` `{ deviceId, name, role }`, `home`, `call`, `side`, `directory`, `serverTime`, `push?` `{ mode, relay? }` (1.0.0: how the server sends pushes, section 10) | the connection | after a valid `hello` |
| `state` | `home`, `call`, `side`, `directory` | every authenticated connection | after any change (debounced 25 ms); each device gets its own view |
| `pong` | `at` | the connection | reply to `ping` |
| `error` | `code`, `message` (English), `key?`, `params?` | the connection | a refused request, see [Error codes](#error-codes) |
| `call.accepted` | `callId` | the bound caller | the callee answered, or an intercom started: **send the offer now** |
| `rtc.offer` | `callId`, `sdp`, `restart?` | the bound callee | relayed from the caller |
| `rtc.answer` | `callId`, `sdp` | the bound caller | relayed from the callee |
| `rtc.ice` | `callId`, `candidate` | the bound peer | relayed |
| `rtc.restart-request` | `callId` | the bound caller | relayed from the callee |
| `receiver.select` | `requestId`, `kind`, `label` (or null for the default) | the active receiver | a device asked to switch a receiver device; reply with `receiver.result` within 6 s |
| `receiver.replaced` | — | the old receiver | another receiver connected; close 4000 follows |
| `auth.revoked` | — | every connection of a revoked device | close 4401 follows |

**The view in `welcome` and `state`:**

- `home` (`HomeState`): `backend` `{ online: true, version, startedAt, hostname }`, `ringer`
  `{ available, error }`, `turn` `{ state, host, error }`, `native` (Core Audio devices and cameras,
  or null), `nativeError`, `receiver` (`ReceiverStatus`), `ring` (`RingStatus`), `settings`, and
  (protocol 3) `power` (`PowerState`, [section 12](#12-the-host-macs-name-and-keep-awake)). Every
  device gets the whole object.
- `call` (`CallInfo` or null): the call this device takes part in. It is the active call if there is
  one, otherwise the device's most recent call that ended in the last 15 s (so clients can show why
  it ended), otherwise null. A device never sees calls it is not part of.
- `side`: `caller` or `callee` for `call`, else null.
- `directory`: every other paired endpoint (see [Directory](#directory)).

`CallInfo` fields: `id`, `mode`, `phase`, `callerId`, `callerName`, `calleeId`, `calleeName`
(participant keys and display names; `home` and the host Mac's name, or `Host Mac`, for the host Mac), `createdAt`,
`answeredAt`, `connectedAt`, `endedAt` (null until they happen), `endReason`, `endMessage` (English;
clients show `end.*` texts by `endReason` instead), `rtc` `{ caller, callee }` (last reported
RTCPeerConnection states, `new` at first), `media` `{ caller: { audio, video }, callee: {…} }`,
`path` (the caller's last `PathInfo`, or null).

`PathInfo`: `localType`, `remoteType` (`host`, `srflx`, `prflx`, `relay`), `protocol`,
`localAddress`, `remoteAddress` (never logged by the server), `network` (`tailscale`, `lan`,
`zerotier`, `relay`, `other`), `rttMs`.

### Error codes

`error.code` values, with the `key` the server sends (texts in `web/src/i18n/en.ts`):

| `code` | `key` | Cause |
|---|---|---|
| `bad_message` | — | not JSON, unknown `t`, or a field fails validation |
| `unauthorized` | `err.unauthorized` | `hello` with an unknown or revoked token (close 4401 follows) |
| `upgrade_required` | `err.upgradeRequired` | `hello.protocol` too old (close 4426 follows) |
| `forbidden` | `err.selfCall`, `err.intercomHomeOnly`, `err.useReceiver` | calling yourself; intercom to a device; `call.start` from a home device that is not the active receiver |
| `busy` | `err.selfBusy`, or `end.busy` + `params` | you are already in a call; the target is |
| `do-not-disturb` | `end.doNotDisturb` + `params` | calling home with Do Not Disturb on |
| `unavailable` | `end.unavailable` + `params` | the target device has no connection |
| `receiver-unavailable` | `end.receiverUnavailable` + `params` | intercom while the receiver page is not ready |
| `not_found` | `err.targetNotPaired` | the target is not a paired caller device |
| `peer_offline` | `err.peerOffline` | `rtc.offer`/`rtc.answer` while the other side has no bound connection |

`params` for the `end.*` refusals are `{ "name": <callee name>, "target": <callee key> }`. When
`target` is `home`, clients replace `{name}` with their localized name for home
(`web/src/i18n/server.ts`).

## 5. Calls

The state machine is `CallManager` in `server/src/calls.ts`; `server/src/app.ts` connects it to
connections and the ringer.

### Rules

- **One active call per participant.** Calls between different participants run in parallel (the
  iPhone can call the iPad while the MacBook calls home).
- **Only the two participants** see a call, its signalling and its state.
- **The caller always sends the offer; the callee only answers.** The caller offers after
  `call.accepted`. Both sides create `sendrecv` audio and video transceivers up front, so tracks are
  added, swapped and removed with `replaceTrack()` and never need renegotiation.
- **`mode` is how a call started, not what it carries now.** In any call but an intercom, either side may
  turn its camera on or off at any time: it attaches or removes the video track and sends `media.state`,
  and the other side shows the picture whenever `call.media.<side>.video` is true. That is how an audio
  call turns into a video call (as in FaceTime) and back; `mode` stays as it was, and nothing in the
  protocol changes. The web app (0.8.0 and later, and the receiver page) and the native app (1.3.0) show
  an incoming picture in an audio call; app 1.0.0–1.1.x show it only in video calls (the call goes on with
  audio, they show the name instead of the picture).
- **Busy** is checked on both sides at `call.start`; there is no call waiting.
- **Do Not Disturb** (`settings.dnd`) applies only to calls to home. Other devices always have
  `dnd: false`.
- **Intercom** (`mode: intercom`) is only to home and needs a ready receiver page. It does not ring:
  the call starts in `connecting`, `call.accepted` goes to the caller at once, and the host Mac plays
  a chime. The host Mac's microphone and camera stay off.

### Phases

```
                call.start (audio/video)              call.start (intercom)
                         │                                    │
                         ▼                                    │
   ┌──────────────── ringing ──────────────┐                  │
   │ decline / caller ends / ring timeout /│ call.answer      │
   │ grace expired                         ▼                  ▼
   │                                   connecting ◀───────────┘
   │                                       │  both rtc "connected"
   │                                       ▼
   │                                   connected ◀──────┐ both rtc "connected" again,
   │                                       │            │ or the participant returns
   │            rtc disconnected/failed,   ▼            │
   │            or a bound side leaves   reconnecting ──┘
   │                                       │
   ▼                                       ▼ (timeouts, hang-up from any phase)
 ended / failed  ◀─────────────────────────┘
```

`ended` and `failed` are final; which one depends on the reason:

| `endReason` | Phase | Cause |
|---|---|---|
| `hangup-caller` | ended | the caller ended an answered call |
| `hangup-callee` | ended | the callee ended an answered call |
| `declined` | ended | the callee declined (or ended) while ringing |
| `cancelled` | ended | the caller ended while ringing, or the caller's connection did not come back during ringing |
| `no-answer` | ended | the ring timeout passed |
| `busy`, `do-not-disturb` | — | only as `call.start` refusals |
| `media-timeout` | failed | no media connection within the connect timeout after answering |
| `connection-lost` | failed | media or signalling did not recover within the reconnect grace |
| `receiver-unavailable` | — | only as a `call.start` refusal |
| `unavailable` | failed | the callee's last connection closed during ringing and it did not come back; also a `call.start` refusal |
| `server-restart` | ended | the server shut down during the call |
| `error` | failed | reserved |

An ended call stays in memory, and in `state.call`, for 15 s, then disappears.

### Timers

| Timer | Default | Setting | Starts | Ends the call as |
|---|---|---|---|---|
| Ring timeout | 45 s | `settings.ringTimeoutSec` (10–120), initial value `HOMECALL_RING_TIMEOUT` | `call.start` (audio/video) | `no-answer` |
| Ring grace | 15 s | `HOMECALL_RING_GRACE` (`ringGraceSec`) | during ringing: the caller's bound connection closes, or the callee device's **last** connection closes (not for home) | `cancelled` (caller) / `unavailable` (callee) |
| Connect timeout | 30 s | `HOMECALL_CONNECT_TIMEOUT` (`connectTimeoutSec`) | answer (intercom: start) | `media-timeout` |
| Media reconnect grace | 30 s | `HOMECALL_RECONNECT_GRACE` (`reconnectGraceSec`) | a side reports `disconnected` or `failed` while `connected` | `connection-lost` |
| Signalling reconnect grace | 30 s | same | after answering: a bound connection closes | `connection-lost` |
| Push wait | 10 s | `HOMECALL_PUSH_WAIT` (`pushWaitSec`) | a VoIP push for the call is sent ([section 10](#10-push-wake-up)); cleared when the callee device shows up | `unavailable` |
| Keep ended | 15 s | `keepEndedMs` in `calls.ts` | the call ends | (forgotten) |
| Receiver request | 6 s | `askReceiver` in `app.ts` | `receiver.select` sent | `ReceiverResult` `{ ok: false, key: err.receiverTimeout }` |

The connect timeout and the media grace are cleared when both sides report `connected`. A grace
timer for a side is cleared when that side comes back (next section). The host Mac as callee has
no ring grace: it rings natively whether or not its page is open.

### Bindings and resume

The server routes signalling only between the two **bound** connections of a call:

- The caller's connection is bound at `call.start`.
- The callee's connection is bound at `call.answer`. Every connection of the callee device sees the
  ringing call; once one answers, the others see the phase change and stop ringing. For home, the
  active receiver is bound.

After a reconnect, `hello.resumeCallId` re-attaches the connection:

| Situation at `hello` | Effect |
|---|---|
| caller, `resumeCallId` = the active call | re-bound as caller; ring/reconnect grace cleared |
| callee, call still ringing | any connection of the device counts as back: ring grace cleared (no binding yet) |
| callee, call answered, `resumeCallId` = the call (or role `home`) | re-bound as callee; reconnect grace cleared |

So a client that carries a call must remember its `callId` and send it as `resumeCallId` on every
reconnect until the call is over (the web keeps it in `sessionStorage`). That includes a call it has
hung up whose end the server has not shown yet (next list).

When `welcome` arrives, reconcile:

- The client thinks it is in a call but `welcome.call` is a different call or null: the call is
  gone (for example the server restarted). End it locally (the web shows `end.interrupted`).
- Same call, still carried here: send `media.state` and `rtc.state` again. Whatever was sent while
  the old connection was dying is lost; without this the server keeps an old video flag (the other
  side shows the person icon instead of the picture) or waits for a `connected` it never got and ends
  a working call as `media-timeout`.
- Same call, and the media connection is not `connected`: start an ICE restart (below).
- A call this client hung up and `welcome.call` still shows it open: send `call.end` again. Hang-up
  ends the call in the client at once, whatever the connection is doing; the server ends it when a
  `call.end` arrives. Until `state` shows the call over (or no longer shows it), the client does not
  take the call up again (it ignores its `rtc.offer`).
- Hung up while dialing, before any `state` showed the call: when the call shows up (caller side,
  open), send `call.end` for it.

### Starting a call

`call.start` checks, in this order, and refuses with `error` on the first failure: calling yourself
(`forbidden`); intercom to a device (`forbidden`); you are in a call (`busy`); the target is in a call
(`busy`); target is home with DND (`do-not-disturb`); the target device is not reachable
(`unavailable`; home is always reachable); intercom without a ready receiver
(`receiver-unavailable`). A target that is not a paired caller device is `not_found` before that.

"Reachable" means **at least one connection**, whatever its presence says (a page that is open but
cannot ring is still rung, and the caller sees it as *online* in the directory), **or a push token
this instance can push to** (protocol 2, [section 10](#10-push-wake-up)).

Calls to home also start the host Mac's native ringtone (or the chime for intercom) and, with
`autoOpenReceiver` on and no receiver connected, open the receiver page in Chrome with a one-time
pairing code. Calls to other devices never ring the host Mac; those devices ring themselves when
`state` shows `call.phase = ringing` and `side = callee`.

### Media connection and ICE restart

1. Caller gets `call.accepted` → fetches `/api/ice` (if not yet) → creates the peer connection with
   audio and video transceivers → sends `rtc.offer`.
2. Callee gets `rtc.offer` → creates its peer connection (adopting the transceivers from the offer)
   → sends `rtc.answer`. ICE candidates go both ways as `rtc.ice` (trickle); candidates that arrive
   before the remote description are queued.
3. Both sides report every `connectionState` change with `rtc.state`. The caller includes `path`,
   and sends `rtc.state` again (same state, new `path`) when the selected candidate pair changes; the
   web caller checks every 2 s.
4. Both `connected` → phase `connected`.

ICE restart, as the web client does it (`web/src/lib/rtc.ts`):

- **Only the caller restarts:** it sends a new offer with an ICE restart and `restart: true`. If its
  previous offer was never answered, it rolls that back first.
- The callee asks for one with `rtc.restart-request`.
- When: `disconnected` for 3 s, `failed` at once, or signalling reconnected (a later `welcome`)
  while the media connection is not `connected`.
- At most 6 restarts in a row; the count resets when the connection is `connected` again.
- A callee that gets an offer with `restart: true` for its current call applies it to the existing
  peer connection and answers. An offer without `restart` replaces the peer connection (a caller
  that reloaded mid-call starts over).

Media settings that are the clients' own business (no server involvement, no protocol version): the web app
(0.9.0) and the native app (1.3.0) put H.264 first in their video codec preferences, and
ask the other side's Opus encoder for in-band FEC and 40 kbit/s (`maxaveragebitrate=40000` in the SDP they send).
Older clients keep their defaults (VP8, 32 kbit/s), and every combination still negotiates.

The server removes ICE candidates whose address is in a blocked range (`HOMECALL_ICE_BLOCK_CIDRS`,
by default the ZeroTier subnets found on the host Mac), both from `rtc.ice` and from the
`a=candidate:` lines of `rtc.offer`/`rtc.answer`, so media does not mix networks.

## 6. Pairing, authentication and devices

### Pairing codes

- 8 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (no 0/O, 1/I/L), single use, valid 10 minutes,
  held in memory only (a server restart drops them).
- Each code has a role. `POST /api/pairing-codes` (any paired device) always makes `caller` codes;
  `scripts/homecall pair [home]` (admin API) can make either. The server also makes `home` codes for
  itself when it opens the receiver page (`/home#pair=<code>`).
- Rate limit: after 20 failed attempts within 10 minutes (counted over all clients), `pair` refuses
  everything with `err.pairTooMany` until older failures age out.

### Tokens

`POST /api/pair` returns a token of 32 random bytes in base64url (43 characters). The server keeps
only its SHA-256 hash. The token is used as the `Bearer` token and in `hello.token`. Tokens do not
expire; they end when the device is revoked.

### Device records

`<data>/devices.json` (mode 600), `{ "devices": [PairedDevice] }`:

| Field | Meaning |
|---|---|
| `id` | 16 hex characters, new for every pairing (re-pairing the same phone makes a new device) |
| `name` | as sent at pairing (default `Host Mac receiver` or `Caller`) |
| `role` | `caller` or `home`, from the code |
| `tokenHash` | SHA-256 of the token, hex |
| `createdAt`, `lastSeenAt` | `lastSeenAt` updates on every token check and is saved at most once a minute |
| `userAgent` | the pairing request's `User-Agent`, or null |
| `platform` | new in protocol 1, **optional**: `ios`, `ipados`, `macos` or `web` as sent at pairing. Absent for devices paired without it, which includes every device paired before protocol 1 (all web). Files from 0.6.1 load unchanged; no migration |
| `push` | new in protocol 2, **optional**: `{ token, environment, updatedAt }`, the app's VoIP push token from `PUT /api/push`, or `{ handle, environment, updatedAt }` with the push relay's handle (relay mode). Never logged and never listed (the admin API shows only `environment` and `updatedAt`); deleted with the record on revocation, by `DELETE /api/push`, and when APNs answers 410 or `BadDeviceToken` |

### Revocation

`DELETE /api/devices/<id>` (any paired device), `DELETE /api/admin/devices/<id>`, or
`scripts/homecall revoke <id>`. The record is deleted; each open connection of the device gets
`auth.revoked` and close 4401; its calls end through the normal disconnect rules; its token gets 401
from then on. A revoked device has to pair again with a new code.

## 7. ICE configuration and TURN credentials

`GET /api/ice` returns `IceConfig`:

```json
{
  "iceServers": [
    { "urls": ["stun:100.64.0.10:3478"] },
    { "urls": ["turn:100.64.0.10:3478?transport=udp", "turn:100.64.0.10:3478?transport=tcp"],
      "username": "1795743200:3f9a1c2e7b604d18", "credential": "<base64>" }
  ],
  "iceTransportPolicy": "all",
  "turn": { "enabled": true, "host": "100.64.0.10", "ttlSec": 43200 }
}
```

- TURN is offered only while the instance's coturn is `running` and a secret is configured.
  Otherwise `iceServers` is `[]` and `turn.enabled` is false; calls then work only where a direct
  path exists.
- Credentials follow coturn's `use-auth-secret` scheme: `username` = `<expiry in Unix seconds>:<device id>`,
  `credential` = base64(HMAC-SHA1(`HOMECALL_TURN_SECRET`, `username`)). They are valid for
  `HOMECALL_TURN_TTL` seconds (default 12 h) from the request.
- `host` is the host Mac's Tailscale IPv4 address (`HOMECALL_TURN_HOST`, or detected at start). The
  relay listens only there and relays only to tailnet addresses (100.64.0.0/10). No TLS listener;
  Tailscale already encrypts the transport.
- `iceTransportPolicy` is `relay` when `HOMECALL_ICE_POLICY=relay` (diagnostics), else `all`.
- Each instance has its own TURN port and secret (production 3478 with relay ports 49160–49200).

## 8. Directory and presence

### Directory

`directory` lists every paired endpoint **except the receiving device itself**, computed separately
for each device (`directoryFor` in `server/src/app.ts`). `DirectoryEntry`: `id`, `name`, `kind`,
`status`, `detail` (English), `detailKey` (i18n key for `detail`), `inCall`, `dnd`.

**Home** (first entry, not shown to home itself): `id: home`, `name`: the host Mac's name (`settings.hostName`), or `Host Mac` when none is set, `kind: home`,
`dnd: settings.dnd`, `inCall` if home is in an active call.

| Condition | `status` | `detailKey` |
|---|---|---|
| receiver connected, activated and sound unlocked | `ready` | `dir.homeReady` |
| otherwise, native ringer unavailable | `ring-only` | `dir.homeUnavailable` |
| otherwise, `autoOpenReceiver` on | `ring-only` | `dir.homeRingOnly` |
| otherwise | `ring-only` | `dir.homeRingNoAutoOpen` |

**Other devices**: every paired device with role `caller`. `inCall` if it is in an active call;
`dnd` is always false.

| Condition | `status` | `detailKey` |
|---|---|---|
| a connection whose presence can ring | `ready` | `dir.ready` |
| none can ring (or no connection), and a push token this instance can push to (protocol 2) | `push` | `dir.push` |
| connected, none can ring, the first connection's presence is "in the background" | `online` | `dir.background` |
| connected, none can ring, otherwise (including no presence yet) | `online` | `dir.noSound` |
| no connection | `offline` | `dir.offline` |

Order: `ready` first, then `push`/`online`/`ring-only`, then `offline`; by name within each group.
Clients from before protocol 2 treat `push` like `online` (callable), the rule for unknown values.

**`kind`**: `home` for home. For a device with a stored `platform`: `ios` → `iphone`, `ipados` →
`ipad`, `macos` → `mac`. For `web` or no platform, the old rule on `name + User-Agent`
(case-insensitive): contains `ipad` → `ipad`, else `iphone` → `iphone`, else `mac` → `mac`, else
`other`.

The web client disables the call buttons for `offline`, `inCall` and `dnd` entries, and shows `push`
with the green dot of `ready` (the device will ring).

### Presence

A connection reports with `presence` whether it can ring right now. Send it after `welcome` and on
every change. There are two forms; the server tells them apart by `canRing`.

**Browser form** (the web client; unchanged):

```json
{ "t": "presence", "visible": true, "audioUnlocked": true, "ios": true }
```

- can ring = `audioUnlocked && (visible || !ios)` (iOS Safari cannot play sound in the background;
  desktop browsers can)
- "in the background" = `ios && !visible`

**Native form** (new in protocol 1; capabilities instead of browser facts):

```json
{ "t": "presence", "visible": true, "canRing": true, "ringsInBackground": false }
```

| Field | Meaning |
|---|---|
| `visible` | the app is in the foreground |
| `canRing` | an incoming call that reaches this connection now will alert the user (for the iOS app: it can report the call to CallKit) |
| `ringsInBackground` | the device can still ring for a call when the app is in the background, suspended or not running, that is, push wake-up (section 10) is set up and working |

- can ring = `canRing`; "in the background" = `!visible`.
- `ringsInBackground` is **informational** (stored, not used for decisions): whether a device rings
  without a connection is decided by its push token (section 10). The app sends `true` once the server
  has said it will push to its token (`PUT /api/push` → `active`).
- If both forms' fields are present, the native form wins. A `presence` with neither complete set
  (for example `canRing` without `ringsInBackground`) is `bad_message`.

What the native app sends: `canRing: true, visible: true` while in the foreground; `canRing: false,
visible: false` when it goes to the background (the system suspends it soon after, and the connection
dies within 15–30 s); `ringsInBackground` as above. In the background the device is then `push` (with
a token) or `online`, and once the connection is gone `push` or `offline`.

## 9. The receiver (role `home`)

The receiver is the page `/home` in Chrome on the host Mac (`http://127.0.0.1:<port>/home`). It
carries the host Mac's side of calls; the server rings the host Mac natively.

- **One active receiver.** A new `home` connection replaces the previous one: the old one gets
  `receiver.replaced` and close 4000, and must not reconnect by itself (two windows would keep
  replacing each other).
- It reports `receiver.status` (activated, sound unlocked, browser devices and permissions,
  selection, capturing). The server adds `connected` and `updatedAt` and publishes it as
  `home.receiver`. Ready = connected, activated and sound unlocked.
- It answers calls to home, can call other devices, and handles `receiver.select` (match a device by
  its label, reply with `receiver.result`).
- It pairs itself: when the server opens it (incoming call with `autoOpenReceiver`, or 20 s after
  start without a receiver, `HOMECALL_OPEN_RECEIVER_ON_START`) the URL carries a one-time `home`
  code in the fragment. A page with a saved token ignores it.
- A `home` connection that is not the active receiver cannot start, answer or carry calls.

The native app does not take this role in its first version.

## 10. Push wake-up

New in protocol 2 (roadmap M3). A locked iPhone or iPad, or one whose app is not running, still rings:
the server sends a VoIP push through Apple's push service (APNs), iOS wakes the app, and the app reports
the call to CallKit at once. Apple's rules (PushKit documentation) shape the flow: report the call
immediately, connect to the server **in parallel**, learn about cancellation over that connection, and
**never send a second push** to cancel.

```
caller                server                       APNs            callee app (iOS)
  │                      │                            │                    │
  │─ call.start ────────▶│ call → ringing             │                    │
  │                      │ device has a push token:   │                    │
  │                      │─ VoIP push ───────────────▶│─ wake ────────────▶│ reportNewIncomingCall
  │                      │  {callId, callerId, mode,  │                    │  (CallKit rings)
  │                      │   ringUntil}               │                    │
  │                      │  start "push wait" (10 s)  │                    │─ new connection /ws
  │                      │◀───────────── hello {token, protocol} ──────────│
  │                      │─ welcome {call, side} ────────────────────────▶│ reconcile:
  │                      │  (push wait cleared)       │                    │  call still ringing?
  │                      │                            │                    │  else end CallKit call
  │ (a) caller hangs up: │                            │                    │
  │─ call.end ──────────▶│ ended (cancelled)          │                    │
  │                      │─ state {call ended} ──────────────────────────▶│ reportCall(endedAt:, .remoteEnded)
  │                      │                            │                    │
  │ (b) user answers:    │                            │                    │ CXAnswerCallAction:
  │                      │◀───────────── call.answer ──────────────────────│  fulfilled once the call has
  │◀─ call.accepted ─────│                            │                    │  arrived and call.answer is sent
  │─ rtc.offer … ───────▶│─ rtc.offer … ─────────────────────────────────▶│
  │                      │                            │                    │
  │ (c) the device does not show up within the push wait:                  │
  │◀─ state {failed: unavailable}                     │                    │ app: no welcome in 10 s →
  │                      │                            │                    │  CallKit call ends .failed
```

### Push modes (1.0.0)

A server sends pushes in one of two ways (`server/src/push.ts`):

- **`direct`**: the server pushes using its own APNs key (`HOMECALL_APNS_*`, as below). The app registers its
  token with the server. Alex's own instances use this mode.
- **`relay`**: the server pushes through HomeCall's push relay (`relay/`, a Cloudflare Worker run by HomeCall's developer
  that holds the APNs key). The app registers its token **with the relay**, receives an opaque handle (the
  token sealed under the relay's secret), and registers that handle with the server. The server never sees the
  token. To push, the server sends `POST <relay>/v1/push {handle, push}` with the same `CallPush` payload; the
  relay validates the payload against a fixed schema, applies rate limits, and sends it to APNs. A 410 response
  from the relay means the handle is gone, just like an APNs 410. For the design and threat model, see
  `relay/README.md`.

`HOMECALL_PUSH_MODE` selects the mode: `direct` by default when `HOMECALL_APNS_KEY_FILE` is set, and `relay`
otherwise. `HOMECALL_PUSH_RELAY_URL` sets the relay URL (defaulting to `DEFAULT_PUSH_RELAY_URL`, read from
`shared/push-relay.json`, which is empty until the relay is deployed, so no pushes are sent until then). The URL
must use `https`, or `http` on loopback for tests.

`welcome.push` tells the app which mode the server uses: `{ "mode": "direct" }`,
`{ "mode": "relay", "relay": "<url>" }`, or `{ "mode": "off" }` (no pushes: direct mode without a key, or relay
mode without a relay URL). Release builds use the relay built into the app and ignore the `relay` field (see
*App* below). Servers up to 0.9.0 do not send `welcome.push`, in which case the app registers its token as
before. Protocol 3 clients that do not support relay mode register a token, which a relay-mode server stores
but does not push to (`active: false`).

### Server

| Topic | Rule |
|---|---|
| Registration | `PUT /api/push` (section 3) stores the token or handle with the device record. A device counts as *pushable* when this instance can send to the registration: direct, an APNs key for the token's environment; relay, a handle |
| When to push | for **every** incoming call to a pushable device, whether or not it seems connected (a locked phone's dead connection is noticed only after 15–30 s). One push per call. Calls to home never push |
| Payload | `CallPush` in `shared/protocol.ts`, sample `shared/samples/push/call.json`: `callId`, `callerId` (participant key), `mode`, `ringUntil` (ms, server clock: `createdAt` + ring timeout). **No names**: they would pass through Apple; the app looks the caller up in its cached directory (roadmap decision 7) |
| APNs request | HTTP/2 `POST /3/device/<token>` to `api.push.apple.com` (production) or `api.sandbox.push.apple.com` (sandbox), token authentication (ES256 JWT, `kid` = key ID, `iss` = team ID, renewed every 40 minutes), headers `apns-push-type: voip`, `apns-topic: com.example.homecall.voip`, `apns-priority: 10`, `apns-expiration: 0` (deliver now or never). One connection, reused; replaced after 5 minutes unused, and a request that fails with its connection before APNs answers is sent once more on a new one |
| Cancel, timeout, answer | only over the WebSocket, as `state`. **No second push** |
| Reachability | a pushable device is reachable for `call.start` without a connection (section 5) |
| Push wait | starts when the push is sent (`HOMECALL_PUSH_WAIT`, 10 s: M0.5 measured 0.1–0.3 s from push to server, at worst 1.4 s). Cleared when the callee device shows up: a new connection of it sends `hello`, or an existing one sends anything (the server pings its existing connections when it pushes, so a live one answers at once and a dead one does not). On expiry the call ends as `unavailable`, so the caller does not wait for the 45 s ring timeout |
| APNs error | 410, or 400 `BadDeviceToken`: the token is removed (directory: `offline` again). Any failure (also a network error or no answer within 10 s) while the device has no connection ends the call as `unavailable` at once; the caller first gets a `state` with the call ringing |
| Ring grace | unchanged once the device has connected |
| Directory | status `push` (section 8) |
| Logging | one line per push: `[push] <callId> <caller> → <callee> (<environment>[, relay]): <APNs or relay status and reason, or apns-id>`, plus `(token removed)`. Never the token, the handle or the payload |
| Configuration | `HOMECALL_APNS_KEY_FILE` (path of the `.p8`), `HOMECALL_APNS_KEY_ID`, `HOMECALL_APNS_TEAM_ID`, `HOMECALL_APNS_ENV` (`sandbox` or `production`: what the key is for), `HOMECALL_APNS_TOPIC` (default above), `HOMECALL_APNS_URL` (tests: a fake APNs server). No key file: no pushes, tokens are only stored. An incomplete configuration turns push off with a log line and `push.error` in the admin status. Keys: `docs/keys.md` |

### App (iOS, `apple/HomeCall`)

| Topic | Rule |
|---|---|
| Token | PushKit (`PKPushRegistry`, VoIP) is set up at launch. The token is registered after every `welcome` from a protocol 2 server, with the build's environment (the provisioning profile's `aps-environment`; TestFlight and App Store builds have no profile: production) |
| Relay mode | when `welcome.push.mode` is `relay`: after every `welcome`, the app sends the token to the relay (`POST /v1/register`) and sends the returned handle to `PUT /api/push`. Release builds use only the relay built into the app (`VoIPPush.relay`), so a server cannot collect tokens by naming its own relay; Debug builds use the relay the server names for testing. When no relay is built in (until the relay is deployed), Diagnostics shows *Off · {home} can’t send push notifications to this build* |
| CallKit UUID | derived from the call id (`CallPush.uuid`), so the push and `state` report a call once. A push for a call already reported is reported again, which CallKit refuses as a duplicate; that satisfies PushKit |
| On a push | report the call at once (name from the cached directory, else "HomeCall"; the server's name replaces it when `state` arrives) and replace the WebSocket connection (`SignalingClient.restart`), unless `state` has already shown the call |
| Reconcile | the next `welcome` (or a `state` with the call) settles it: ringing → an ordinary incoming call; over or absent → the CallKit call ends (`.remoteEnded`, `.unanswered`, `.declinedElsewhere` or `.failed` from `endReason`) |
| Answer before the call has arrived | `CXAnswerCallAction` is held; once the call shows ringing, the app sends `call.answer` and then fulfils the action. Not arrived within 10 s of the push: the action fails and the call ends `.failed` |
| Decline before it has arrived | `call.decline` is sent when the call shows up |
| No connection in 10 s | the CallKit call ends `.failed`; a local notification says the host Mac could not be reached |
| Ring deadline | the call ends `.unanswered` at `ringUntil` (+1 s) if the server has not ended it (a connection that died while ringing) |
| Pushes it cannot take | another call in progress here, past `ringUntil`, not paired: reported and ended at once (iOS requires a report for every VoIP push) |
| Before the first unlock | the Keychain and the app's files cannot be read, so the app reads and deletes nothing, reports the call, ends it (`.failed`) and posts "Missed call … unlock it to call back" (with the name only for home: the cached directory is not readable either). M0.5: the phone has no network before the first unlock |
| CallKit refuses the call | error 3 (a Focus): not a crash; the app shows the call itself if it is open, and otherwise posts a missed-call notification about the Focus |
| Presence | `ringsInBackground: true` once `PUT /api/push` answered `active` |
| Diagnostics | Settings › Diagnostics: host Mac reachable (with version and time), push registration, last push received, missed-call notifications allowed |

### Tests

Relay mode: `relay/test/relay.test.ts` (the relay, with APNs mocked), `server/test/push-relay.test.ts` (the
server with the real relay code on a local HTTP server), and `node test/native/run-native-push.mjs --relay`
(the relay under `wrangler dev`, the backend in relay mode, and `homecall-probe` registering through the
relay), and `node test/native/run-sim-call.mjs --relay` (the app in the simulator registering its PushKit token
through the relay).

`server/test/push.test.ts` (fake APNs server, a key generated by the test) covers registration, payload and headers, the provider token's signature, the wait,
answer and decline before the call has arrived, cancel without a second push, a push for a call `state`
already showed, and 410. Test instances never get a real key (`docs/keys.md`). What needs a device
(lock screen, CallKit, Focus, first unlock, TestFlight's production environment) is tested by hand.

## 11. Samples and tests

`shared/samples/` has one JSON file per example message: `client/` and `server/` for the WebSocket
(at least one per type), `http/` for the request and response bodies protocols 1 and 2 changed, `push/`
for the VoIP push payload. Files are named `<t>.json` or `<t>.<variant>.json`.

`npm test` pins the contract:

| Test (in `server/test/app.test.ts` unless noted) | Checks |
|---|---|
| *health and welcome report the protocol; a hello without a version (0.6.1 web page) still works* | `/api/health` and `welcome.protocol`; legacy hello |
| *accepts protocol versions from the minimum up, newer ones too; an older client gets 4426 and keeps its pairing* | the version window; unknown fields ignored |
| *4401 only for an unknown or revoked device; a missing or late hello gets 4408* | close codes |
| *unknown message types and fields: bad_message for the unknown type, the connection stays open* | server compatibility rules |
| *pairing stores the platform; the directory kind prefers it over the device name and User-Agent* | platform at pairing |
| *native presence: canRing decides "ready"; …* | native presence form |
| *every server message type occurs, and all of them match the shared schema* | real server output against the strict schema in `server/test/server-messages.ts`; every connection in the file is checked too |
| *shared/samples …* | client samples pass `clientMessageSchema` unchanged; server samples pass the strict server schema; every type has a sample |
| `server/test/push.test.ts` | push wake-up against a fake APNs server ([section 10](#10-push-wake-up)); the push and `http/push.*` samples |
| `server/test/auth-ice.test.ts`: *stores the platform sent at pairing; a devices.json from before protocol 1 loads as is* | device records |
| `web/test/client.test.ts` | the web client's `hello`, and its reaction to 4401, 4426, 4408, 1012, 1006 |

`npm run test:e2e:reconnect` (`test/e2e/run-reconnect.mjs`) checks the reconcile rules in
[Bindings and resume](#bindings-and-resume) with two real web pages: each page's signalling goes
through a relay that can make the socket go dead from a chosen message on, close it, refuse
reconnects or delay what the server sends.

When the protocol changes, update in one go: `shared/protocol.ts`, `server/src/schemas.ts` (client
messages), `server/test/server-messages.ts` (server messages), the samples, this document, and the
native app's models. The tests fail if the server's output and the samples drift apart.

## 12. The host Mac's name and keep-awake

New in protocol 3 (server 0.9.0, app 1.3.0). The Mac that runs HomeCall is *the host Mac*: a Mac mini,
or a MacBook.

### Name

`settings.hostName` is the name its owner gives it in the web settings panel (`PATCH /api/settings`,
section 3). `""` means not set.

| Who | Shows |
|---|---|
| Clients (protocol 3) | `settings.hostName` wherever they name the host Mac (directory row, call screen, CallKit, missed-call notifications, diagnostics, errors); not set, their own language's word for "host Mac" (`home.generic` in `web/src/i18n`: *Host Mac*, *主机 Mac*, …). Texts reach it through the `{home}` placeholder |
| The server | the name, or `Host Mac`, in the home directory entry's `name`, in `CallInfo.callerName`/`calleeName` for `home`, and in log lines |
| Older clients | their own fixed text (they never read `name` for `home`) |

The app keeps the last name it saw, for pushed calls and missed-call notifications before it has
connected (but not before the first unlock after a restart, when its stored data cannot be read).

### Keep-awake

`settings.keepAwake` (default **on**, for every host): while it is on, the server's native helper
(`native/bin/homecall-audio power`) holds two power assertions named
`HomeCall (port <port>): keep this Mac awake for calls`: `PreventUserIdleSystemSleep` (no idle sleep,
also on battery) and `PreventSystemSleep` (no system sleep, on AC power only). The display may still
sleep. Nothing changes the system's settings (no `pmset`, no sudo). Switching it off releases them;
so does stopping the server, and if the server dies the helper sees its stdin close and exits, and
macOS drops the assertions of an ended process. `pmset -g assertions` lists them.

Limits, said in the panel and the README: a MacBook still sleeps when its lid is closed, unless it is
on power with an external display; on battery it still sleeps when the lid closes or the battery runs
low; the Apple menu's *Sleep* still works.

`home.power` (`PowerState` in `shared/protocol.ts`), refreshed by the helper every 2 s:

| Field | Meaning |
|---|---|
| `laptop` | has an internal battery or a lid; null = unknown (no helper) |
| `source` | `ac`, `battery`, `ups`, or null |
| `batteryPercent` | internal battery charge, or null |
| `lidClosed` | null without a lid; true = running with the lid closed (power and an external display) |
| `lidSleeps` | null without a lid; true = closing the lid now would put it to sleep |
| `assertion` | `held`, `released` (switch off), or `failed` (`error` says why, e.g. the helper is not built) |
| `error` | why the assertion failed, or null |

The web panel shows the power source and lid, and warns when the switch is off, on battery, when
closing the lid would sleep the Mac, and when the assertion failed.

### Tests

`server/test/app.test.ts` (*host Mac name and keep-awake*): validation, persistence, `hostName` in
`settings`, the directory and the call parties, the switch driving the helper, protocol 1 and 2
clients. `server/test/power.test.ts`: the real helper against `pmset -g assertions`, including a
server killed with SIGKILL. `npm run test:e2e:host`: pages in two languages, the rename, the switch
against `pmset`, shutdown, and a fake helper for a MacBook on battery, with the lid open or closed, and
a failing assertion. `swift test` (*hostName*), `run-native-call.mjs` (the probe sees the name and a
rename), `run-sim-call.mjs` (the app shows the name, and a rename made on the web page).
