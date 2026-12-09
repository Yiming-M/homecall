# Keys and secrets of a HomeCall host

This page lists each secret a HomeCall host uses, where it lives and who creates it. Nothing here
needs to leave the host Mac, and none of it belongs in a git repository.

| Secret | Used for | Created by | Stored at |
|---|---|---|---|
| **TURN secret** | Shared HMAC secret between the server and its coturn instance for short-lived TURN credentials (`docs/protocol.md`, *TURN credentials*) | `scripts/homecall install` (`openssl rand -hex 24`) when it creates `.env` | `HOMECALL_TURN_SECRET` in `.env` (mode 600); the server also writes it to `data/turnserver.conf` (mode 600) when starting coturn |
| **Admin key** | Lets the local CLI call `/api/admin/*` (pairing codes, device list, status). Refused for proxied requests | The server, on first start (32 random bytes) | `data/admin.key` (mode 600) |
| **Device key hashes** | Verifying paired devices (SHA-256 of each device's key; the keys themselves stay on the devices) | The server, at pairing | `data/devices.json` (mode 600) |
| **APNs key** (optional) | Sending VoIP pushes directly, without the push relay, to an app **you** build and sign | You, in the Apple Developer portal | A `.p8` file outside the checkout, such as `~/.homecall-secrets/AuthKey_<KEYID>.p8` (directory mode 700, file mode 600) |

`data/` is created with mode 700. To start over, stop HomeCall and delete `data/`; every device must
then pair again.

## Using your own APNs key

You only need this if you build and sign your own client app under your own Apple Developer account
(the HomeCall app's source is not public). An APNs key can wake only apps signed by the same team, so
it cannot wake the App Store app; that app is woken through the push relay.

1. In the Apple Developer portal, create a key with **Apple Push Notifications service (APNs)**
   enabled. Choose the environment that matches your builds: **Sandbox** for builds installed from
   Xcode, or **Production** for TestFlight and App Store builds. Download the `.p8` file (Apple lets
   you download it only once).
2. Move it out of `Downloads`:

   ```bash
   mkdir -p ~/.homecall-secrets && chmod 700 ~/.homecall-secrets
   mv ~/Downloads/AuthKey_<KEYID>.p8 ~/.homecall-secrets/ && chmod 600 ~/.homecall-secrets/AuthKey_<KEYID>.p8
   ```

3. Add the lines below to `.env`, then restart (`scripts/homecall restart`). Use the full path to the key (`~`
   is not expanded), and set `HOMECALL_APNS_ENV` to `production` for a Production key. Put any comments on their
   own lines, not after a value.

   ```
   HOMECALL_APNS_KEY_FILE=/Users/<you>/.homecall-secrets/AuthKey_<KEYID>.p8
   HOMECALL_APNS_KEY_ID=<KEYID>
   HOMECALL_APNS_TEAM_ID=<your Team ID>
   HOMECALL_APNS_ENV=sandbox
   HOMECALL_APNS_TOPIC=<your bundle ID>.voip
   ```

A development build (installed from Xcode) gets a Sandbox push token, while a TestFlight or App Store
build gets a Production token. A token sent to the wrong environment fails with `BadDeviceToken`, so
HomeCall sends pushes only to devices whose token matches the configured key's environment.

## Rotating

- **TURN secret:** set a new random value in `.env` and restart. Nothing else needs to change.
- **Admin key:** delete `data/admin.key` and restart; the server creates a new one.
- **A device key:** remove the device (*Device Settings*, or `scripts/homecall revoke <id>`) and pair
  it again.
- **APNs key:** create the new key, update `.env` to point to it, restart, verify that a call to a
  locked device still rings, and then revoke the old key in the portal.
