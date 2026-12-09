# HomeCall push relay

A locked iPhone or iPad rings for a HomeCall call because the home server sends it a VoIP push through
Apple's push service (APNs). APNs accepts only pushes signed with the app developer's APNs key. Alex's own
server holds that key (push mode `direct`). A server hosted by someone else must never receive that key, so
those servers push through this relay instead (push mode `relay`). The relay runs as a Cloudflare Worker and
holds the key. For deployment instructions, see [DEPLOY.md](DEPLOY.md).

```
app (iPhone/iPad)                    relay (Worker, holds the key)           home server (self-hosted)
  │── POST /v1/register {token} ───────▶│ seals the token into a handle            │
  │◀─ {handle} ─────────────────────────│                                          │
  │── PUT /api/push {handle} ──────────────────────────────────────────────────────▶│ stores the handle
  │                                     │                                          │
  │                                     │◀── POST /v1/push {handle, push} ─────────│ incoming call
  │◀═ VoIP push (APNs) ═════════════════│ opens the handle, checks, signs, sends   │
```

The server tells the app which mode it uses in `welcome.push` (`docs/protocol.md`, section 10).

## API

All request and response bodies are JSON. Every non-200 response includes a `reason` field.

| Request | Body | Responses |
|---|---|---|
| `POST /v1/register` | `{token, environment}`; `token`: the APNs device token in hex; `environment`: `sandbox` or `production`; optional `topic` from the relay's list (default `com.example.homecall.voip`) | 200 `{handle}`; 400 invalid; 429 too many requests |
| `POST /v1/push` | `{handle, push}`; `push`: exactly `{callId, callerId, mode, ringUntil}` (`CallPush` in `shared/protocol.ts`) | 200 `{apnsId}` (sent); 410 handle is gone (`Unregistered`, `BadDeviceToken`, `Revoked`, `BadHandle`) — forget it; 400 invalid; 429 too many requests; 502 APNs rejected the request or did not respond (`reason`, `apnsStatus`) |
| `POST /v1/revoke` | `{handle}` | 200; 410 not a valid handle |
| `GET /v1/health` | | 200 `{ok, app, version}` |

## Design

- **Handles.** A handle is `v1.` followed by the token, its environment, its topic, and when it was issued,
  encrypted with AES-256-GCM under a key derived via HKDF from the relay's secret `RELAY_SECRET`. Each
  registration produces a new handle. Without the secret, nobody can read the token from a handle or forge one
  that decrypts.
- **Token ID.** The relay keys rate limits and revocation by an HMAC of the token under a second key derived
  from `RELAY_SECRET` via HKDF. This gives one stable ID per device token across all of its handles without
  revealing anything about the token.
- **Only the newest handle works.** Registering a token again revokes all handles previously issued for it.
  Because the app registers every time it connects to its server, any handle it has stopped using (for example,
  one given to a server it has left or leaked from a backup) stops working.
- **When APNs says a token is gone.** If APNs responds with 410 or 400 `BadDeviceToken`, the relay revokes all
  handles for that token and responds with 410, and the server forgets the handle. The app registers its new
  token the next time it connects.
- **Fixed payload.** The relay sends only HomeCall's incoming-call push and builds it from four validated
  fields: `callId` (6–64 characters from `A-Z a-z 0-9 _ -`), `callerId` (`home` or 4–64 characters from the
  same set), `mode` (`video`, `audio`, or `intercom`), and `ringUntil` (milliseconds since 1970 on the
  server's clock, an integer between 2 minutes in the past and 10 minutes in the future). Anything else in the body is rejected. A server cannot use the relay to
  send an alert, a sound, a badge, or text to anyone. Cancelled and missed calls never need a push: the app
  learns about them over its own connection to the server (Apple's rule for VoIP pushes; see
  `docs/protocol.md`, section 10).
- **Rate limits** (fixed windows; see `LIMITS` in `src/relay.ts`). Per source address (per /64 for IPv6): 60
  registrations per 10 minutes and 600 per day; 60 pushes per minute and 2,000 per day. Per device token: 60
  registrations per hour; 10 pushes per minute and 200 per day. The source limit is checked before anything
  else is read. One Durable Object per key stores the counters, so limits hold across all Cloudflare locations.
- **Provider token.** The relay authenticates to APNs with an ES256 JWT signed using Web Crypto. Its `iat` is
  rounded down to a 40-minute boundary, so every Worker instance signs the same `iat`. APNs rejects tokens that
  change more often than every 20 minutes and accepts a token for 60 minutes.
- **Logs.** The relay logs one line per request with the route and response, such as `POST /v1/push 200` or
  `POST /v1/push 429 TooManyRequests`. It never logs a token, handle, payload, or address. Cloudflare's own
  request logs (`[observability]`) also record the source address.

## Threat model

What is protected:

1. **The APNs key.** Whoever holds it can push to every installation of HomeCall. With a team-scoped key, that
   extends to every app in the developer team. The key lives only in the Worker's secrets. DEPLOY.md recommends
   a dedicated, topic-specific key that can push only to HomeCall.
2. **Device tokens.** Together with the key, a token can wake a phone.
3. **Who calls whom, and when.** This metadata passes through the relay, just as it passes through Apple.

| Who | Can | Cannot |
|---|---|---|
| A self-hoster (the home server's owner) | Ring devices that registered with their server, with real-looking calls, within the per-token limits. That is what the server is for. | See any device token (release builds send the token only to the relay built into the app), send any other payload, push to devices that never registered with their server, or keep pushing once the app registers elsewhere. |
| Anyone on the internet | Register a token they already know and get a handle for it, ring that device within the limits, and revoke its server's handle until the app next connects. | Do anything without a valid device token from a HomeCall installation, forge or alter a handle (AES-GCM is authenticated), or get past the per-source limits from one address or /64. |
| Someone with a leaked handle | Ring that device within the per-token limits until the app registers again (on its next connection to its server) or APNs drops the token. | Learn the token or push another payload. |
| Someone with `RELAY_SECRET` | Decrypt handles they have collected and read the tokens inside them. | Push without the APNs key. Rotating the secret voids every handle (see DEPLOY.md, *Rotation*). |
| Cloudflare | See everything the Worker sees, including the key, while it runs. | (You trust the platform, as with any host.) |

What the relay does not do:

- **Prove that the caller is a genuine HomeCall app.** App Attest could do this, but it requires work in the
  app and a second key. The fixed payload and rate limits restrict a fake app to the same few rings a real one
  could make.
- **Know who a server is.** Servers have no accounts. A handle is the permission to push.
- **Store per-device data** other than counters and a revocation time per token ID. Neither holds the token.
- **Read the call.** The relay routes only the push; audio, video, and signalling go between the devices and the
  home server.

If the free plan's daily limits are reached, Cloudflare rejects requests until midnight UTC. Pushes then fail,
and a call to a phone with no connection ends as *not available*, just as it does today when APNs cannot be
reached. See DEPLOY.md, *Cost*.

## Does a Worker reach APNs?

Yes, when deployed. This was checked on 2026-12-09 without a Cloudflare account, so it has not yet been run
from a deployed Worker. `check.mjs` (DEPLOY.md, step 6) is the first real test.

- APNs accepts only HTTP/2. In a local test from a Mac, `curl --http1.1` to `api.sandbox.push.apple.com` gets
  no response at all, while `curl --http2` returns `403 MissingProviderToken`.
- A Worker's `fetch` goes out through Cloudflare's proxy, which speaks HTTP/2 to APNs. The workerd lead
  confirmed this in [cloudflare/workerd#4841](https://github.com/cloudflare/workerd/issues/4841), and others
  report receiving APNs's HTTP/2-only JSON responses from deployed Workers (for example,
  [FiveSheepCo/cloudflare-apns2](https://github.com/FiveSheepCo/cloudflare-apns2)). Certificate (mTLS)
  authentication from Workers has a reported bug, so the relay uses token authentication only.
- Local `workerd` (`wrangler dev`) speaks only HTTP/1.1 and cannot reach APNs. Local runs point
  `APNS_URL_SANDBOX` and `APNS_URL_PRODUCTION` at a fake APNs server instead.
- ES256 with Web Crypto: `crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'})` produces `r || s`, which
  matches the JWS format. `test/relay.test.ts` verifies the signature with both Web Crypto and Node's
  verifier.

If a deployed Worker ever cannot reach APNs, the relay core (`src/relay.ts`, `src/apns.ts`, `src/handle.ts`)
uses only Web APIs and runs unchanged on Deno Deploy or Node. Only `src/worker.ts` is Cloudflare-specific.

## Files

| Path | What |
|---|---|
| `src/relay.ts` | API handler: validation, rate limits, and revocation (runtime-neutral) |
| `src/handle.ts` | Sealing and opening handles, and deriving token IDs |
| `src/apns.ts` | APNs client: provider token and push requests |
| `src/state.ts` | Counters and revocation state (`MemoryState` for tests) |
| `src/worker.ts` | Worker entry point and the `Counter` Durable Object |
| `wrangler.toml` | Worker configuration and non-secret values |
| `check.mjs` | Checks a deployed relay without a device |
| `test/relay.test.ts` | Unit tests with mocked APNs (run by `npm test` at the repository root) |

## Tests

```bash
npm test                                         # at the repository root: relay unit tests, server tests in both modes
(cd relay && npm ci && npm run typecheck)        # the Worker against Cloudflare's runtime types
node test/native/run-native-push.mjs --relay     # end to end: this relay under `wrangler dev`, fake APNs, backend in
                                                 # relay mode, headless Chrome caller, homecall-probe as the app
```
