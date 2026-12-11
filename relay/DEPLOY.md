# Deploying the push relay

These steps deploy your own copy of the relay to a Cloudflare account. Run them on a Mac, from the repository's
`relay/` directory. None of these commands prints a secret: each secret is read from a file straight into
`wrangler secret put`. For what the relay is and why it is built this way, see [README.md](README.md).

Keep the relay's secrets outside the repository, in a folder that only you can read. The commands below refer
to this folder as `$RELAY_SECRETS`. Set the variable in each new Terminal window before running the commands:

```sh
RELAY_SECRETS=<folder>              # for example a folder in your home folder; never inside the repository
```

Names used below:

| Name | What | Where it lives |
|---|---|---|
| `RELAY_SECRET` | Secret: 32 random bytes used to seal every handle | `$RELAY_SECRETS/relay-secret.txt` and the Worker |
| `APNS_KEY_P8` | Secret: the relay's production APNs key (`.p8`) | `$RELAY_SECRETS/AuthKey_<KEYID>.p8` and the Worker |
| `APNS_SANDBOX_KEY_P8` | Secret (optional): a sandbox key used only to test development builds through the relay | `$RELAY_SECRETS/AuthKey_<SANDBOXKEYID>.p8` and the Worker |
| `APNS_KEY_ID`, `APNS_SANDBOX_KEY_ID` | Not secret: the APNs Key IDs | `wrangler.toml` |
| `APNS_TEAM_ID` | Not secret: the Team ID of the team that signs the app (`ABCDE12345`) | `wrangler.toml` |
| `APNS_TOPICS` | Not secret: the app's VoIP topic, which is its bundle ID followed by `.voip` (`com.example.homecall.voip`) | `wrangler.toml` |

`APNS_TEAM_ID` and `APNS_TOPICS` must match the app the relay pushes to. If you build and sign the app with a
different team or bundle ID, update them in `wrangler.toml` before step 4.

## 1. Create the relay's APNs key (Apple Developer portal)

Use a **dedicated key for the relay**, separate from the key the home server uses (`docs/keys.md`), so revoking
one never stops the other. Make it **topic-specific** so it can push only to HomeCall and not to any other app
in the team.

1. Open <https://developer.apple.com/account/resources/authkeys/list> (*Certificates, Identifiers &
   Profiles › Keys*) and click **+**.
2. Enter **Key Name**: `HomeCall Push Relay Production`.
3. Check **Apple Push Notifications service (APNs)** and click **Configure**.
4. Set **Environment** to `Production` and **Key Restriction** to `Topic Specific`, and choose the app's App ID
   (for example `com.example.homecall`). Click **Save**, then **Continue**, then **Register**.
5. Click **Download**. Apple lets you download the file only once. Note the **Key ID** (10 characters).
6. Move the key out of Downloads:

   ```sh
   mkdir -p "$RELAY_SECRETS" && chmod 700 "$RELAY_SECRETS"
   mv ~/Downloads/AuthKey_*.p8 "$RELAY_SECRETS/" && chmod 600 "$RELAY_SECRETS"/AuthKey_*.p8
   ```

Optional (only needed to test development builds installed from Xcode through the relay): repeat the steps
above with **Key Name** `HomeCall Push Relay Sandbox` and **Environment** `Sandbox`. App Store and TestFlight
builds use production only.

If step 6 later reports `TopicDisallowed`, the key does not cover the VoIP topic. Revoke that key in the portal
and create a new one as in step 1, with **Key Restriction** `Team Scoped (All Topics)` and **Environment**
`Production`. Then repeat steps 4, 5 and 6 with the new Key ID.

## 2. Make the relay secret

This command writes 32 random bytes to a file that only you can read, without printing the secret:

```sh
( umask 077 && node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))" > "$RELAY_SECRETS/relay-secret.txt" )
```

Keep this file. Every handle the relay issues is sealed with this secret, so replacing it requires every app
to register again (see *Rotation*).

## 3. Sign in to Cloudflare and install

```sh
cd <repository>/relay              # <repository>: where you checked out HomeCall
npm ci
npx wrangler login                  # opens the browser: allow access to your Cloudflare account
```

## 4. Set the Key IDs and deploy

Replace `KEYID12345` with the Key ID from step 1 and `KEYID67890` with the sandbox Key ID. If you did not
create a sandbox key, leave out both `SANDBOX_KEY_ID` lines. Run steps 4 and 5 in the same Terminal window
because step 5 uses `$KEY_ID` and `$SANDBOX_KEY_ID`:

```sh
KEY_ID=KEYID12345
sed -i '' "s/^APNS_KEY_ID = .*/APNS_KEY_ID = \"$KEY_ID\"/" wrangler.toml
SANDBOX_KEY_ID=KEYID67890
sed -i '' "s/^APNS_SANDBOX_KEY_ID = .*/APNS_SANDBOX_KEY_ID = \"$SANDBOX_KEY_ID\"/" wrangler.toml
npx wrangler deploy
```

On the first deploy, wrangler may prompt you for your account's `workers.dev` subdomain. The name you choose
becomes part of the relay's address. When the deploy finishes, wrangler prints the address:
`https://homecall-push.<subdomain>.workers.dev`. Until step 5 is complete, the Worker responds to every request
with an error. Nothing uses it yet.

## 5. Store the secrets

Each `secret put` command reads its file, stores the value in the Worker without printing it, and deploys a new
version.

```sh
npx wrangler secret put RELAY_SECRET < "$RELAY_SECRETS/relay-secret.txt"
npx wrangler secret put APNS_KEY_P8 < "$RELAY_SECRETS/AuthKey_$KEY_ID.p8"
# Optional, sandbox:
npx wrangler secret put APNS_SANDBOX_KEY_P8 < "$RELAY_SECRETS/AuthKey_$SANDBOX_KEY_ID.p8"
npx wrangler secret list            # names only: RELAY_SECRET, APNS_KEY_P8 (, APNS_SANDBOX_KEY_P8)
```

## 6. Check the deployed relay

```sh
node check.mjs https://homecall-push.<subdomain>.workers.dev
```

Expected output:

```
✅ health: HomeCall push relay 0.1.0
✅ production: reached APNs over HTTP/2, and APNs accepted the key
✅ sandbox: reached APNs over HTTP/2, and APNs accepted the key     (⚠️ without a sandbox key: fine)
```

`check.mjs` registers a made-up device token and sends a test call push to it. APNs checks the key before the
token, so a `BadDeviceToken` response proves that the Worker reaches APNs over HTTP/2 and that APNs accepts the
key, Key ID, and Team ID. No device receives anything. Any other response comes with a hint.

To watch requests as they arrive (route and result only, never tokens):

```sh
npx wrangler tail
```

Commit the Key IDs in `wrangler.toml`. They are not secret.

## 7. Point HomeCall at the relay (a release, not part of this deploy)

The relay's address is built into both the server and the app. Changing it later requires a new app version, so
**choose the final address first**:

- **workers.dev** (free, no extra setup): `https://homecall-push.<subdomain>.workers.dev`. This address
  includes the account's subdomain.
- **A custom domain** (requires a domain on Cloudflare): go to *Workers & Pages › homecall-push › Settings ›
  Domains & Routes › Add › Custom domain*, for example `push.<your domain>`. This is recommended if you have a
  domain, because the address then never depends on the Cloudflare account.

Then set it in one place, `shared/push-relay.json` (`{ "url": "https://…" }`), so the change ships with the next
server and app release. Both read that file:

- the server (`DEFAULT_PUSH_RELAY_URL` in `server/src/config.ts`): servers without an APNs key push through this
  address;
- the iPhone and iPad app (`VoIPPush.relay`; the file is bundled into the app): Release builds send the token only
  to this address.

## Cost

The Workers **Free** plan is enough to start. It requires no payment card, and nothing is billed. Its daily
limits reset at 00:00 UTC:

| Limit (Free) | Per day | One push uses | One registration uses |
|---|---|---|---|
| Worker requests | 100,000 | 1 | 1 |
| Durable Object requests | 100,000 | 2 | 3 |
| Durable Object rows written | 100,000 | 2 | 3 |

That works out to about 50,000 pushes or 33,000 registrations per day. Because the app registers each time it
connects to its server, registrations make up most of the usage: roughly 3,000 daily active app users at 10
connections per day. Once a limit is reached, Cloudflare rejects requests instead of billing. Pushes then fail
until midnight UTC, and a call to a locked phone ends as *not available*. The **Workers Paid** plan costs US$5
a month and includes 10 million Worker requests, 1 million Durable Object requests (then US$0.15 per million),
and 50 million rows written per month.

## Rotation

- **APNs key** (if lost, leaked, or revoked by Apple): revoke it in the portal, create a new one (step 1), set
  the new Key ID and deploy (step 4), and then store the new key (step 5, `APNS_KEY_P8`). Existing handles stay
  valid.
- **`RELAY_SECRET`**: generate a new secret (step 2), then run `npx wrangler secret put RELAY_SECRET < …`
  (step 5). Every existing handle stops working. Servers receive `410 BadHandle` and forget their stored
  handles, and each app registers again the next time it connects to its server. Until then, a locked phone
  does not ring.
- **Turn the relay off**: run `npx wrangler delete`. Servers in relay mode stop sending pushes, while
  everything else keeps working.
