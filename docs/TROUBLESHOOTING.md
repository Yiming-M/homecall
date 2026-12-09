# HomeCall troubleshooting

Start with `scripts/homecall status`. It checks the backend, ringer, receiver, audio devices,
TURN and HTTPS in one go. Logs are in `data/homecall.log` (`scripts/homecall logs`).

Every pairing and every revocation leaves one line in the log, with the time (UTC), the device id,
name, role and platform (`none` for devices paired before 0.7.0), and for a revocation who did it
(another device, or `admin CLI` for `scripts/homecall revoke`). Tokens and pairing codes are never
logged:

```text
[pair] 2026-11-29T18:02:11.204Z paired 3f9c0d2a7b61e845 "Alex's iPhone" role=caller platform=ios
[pair] 2026-11-29T18:40:57.918Z revoked 3f9c0d2a7b61e845 "Alex's iPhone" role=caller platform=ios by device 81d2c6aa04f9b3e7 "Alex's iPad"
[pair] 2026-11-29T18:41:30.006Z revoked 5b0e7f13c2d49a86 "Old laptop" role=caller platform=none by admin CLI
```

## The iPhone says "Offline" / the page doesn't load

1. Check that Tailscale is connected on the iPhone (Tailscale app → Connected) and that the
   iPhone is listed in `tailscale status` on the Mac mini.
2. `scripts/homecall status` should show *Backend: running* and the HTTPS line. If HTTPS is
   missing, run `scripts/homecall serve-on`.
3. `curl https://$(scripts/homecall url | cut -d/ -f3)/api/health` on the Mac mini should print `{"ok":true…}`.
4. "This device isn’t paired": the token was revoked or `data/` was reset. Pair again with `scripts/homecall pair`.

## The host Mac stops answering after a while (it went to sleep)

A sleeping Mac neither rings nor answers over Tailscale; devices then show it as unreachable until
someone wakes it.

1. *Device Settings › host Mac tab › Prevent … from sleeping* must be on (the default). The note under
   it says whether HomeCall holds the assertion; `pmset -g assertions | grep HomeCall` on the Mac lists
   `PreventUserIdleSystemSleep` and `PreventSystemSleep`.
2. *HomeCall cannot keep … awake: Native helper not built*: run `npm run build:native` (or
   `scripts/homecall install`) and restart.
3. A MacBook: closing the lid still sleeps it unless it is on power **and** has an external display; on
   battery it also sleeps when the lid closes or the battery runs low. The panel warns about both. Keep
   it on power with the lid open, or in clamshell mode with a display.
4. Something else forced sleep: the Apple menu's *Sleep*, a power cut, a restart for an update. After a
   restart someone has to log in (see *After a reboot HomeCall is gone*).

## It rings, but nobody hears it

- Check which device rings: Home Mac mini settings → **Ring on**. *Same as speaker* follows the
  macOS default output, which can be a USB microphone's headphone jack or a monitor instead of the
  built-in speaker. Choose the speaker you want under Speaker or under Ring on.
- **Test ringtone** in settings plays 4 s and reports the device it used.
- If *Make sure it's heard* is off and the output is muted or at 0 %, the ring is silent by design.
- HDMI/DisplayPort outputs (e.g. the HDMI Monitor monitor) have no software volume. Use the monitor's volume.

## A MacBook / iPhone doesn't ring when another device calls it

Devices other than the Mac mini ring **inside the HomeCall page**. Look at the caller's Devices list:

| Shown as | Meaning | Fix on the device being called |
|---|---|---|
| *HomeCall open · will ring* | page open, sound enabled | — |
| *Open · sound not enabled yet, may ring silently* | page open, no tap yet | tap **Enable** under Devices once per page load |
| *In the background · may not ring* | iPhone/iPad Safari not in front | bring HomeCall to the foreground |
| *HomeCall not open (or asleep)* | no connection | open the page; wake the Mac / unlock the iPhone |

- The incoming screen still appears without **Enable**, only silently. Answering works.
- Locked iPhone, background Safari, closed tab or sleeping Mac: **not supported** (no Web Push, no helper).
- The iPhone ring follows the iPhone's ringer/volume. If the Ring/Silent switch is set to silent,
  iOS may mute web audio.
- Calls between devices never ring the Mac mini, and a call to the Mac mini never rings any other device.

## Call stays on "Connecting…" or fails with "Couldn’t connect audio or video"

1. Is the receiver page open and activated? Settings → Status → *Media receiver* should be green.
2. Look at the path line on the call screen, or `call.path` in `scripts/homecall status`.
3. Force the relay to isolate the problem: set `HOMECALL_ICE_POLICY=relay` in `.env`, then
   `scripts/homecall restart`. If relayed calls work but direct calls don't, the device can't
   reach the Mac mini's Tailscale address directly (common on iOS + cellular). The default
   policy (`all`) falls back to TURN automatically, as long as TURN is *running*.
4. In Chrome on the Mac mini, `chrome://webrtc-internals` shows candidate pairs live.

## TURN shows "error" / "macOS Application Firewall blocks incoming connections to coturn"

The macOS Application Firewall silently drops inbound packets for binaries that are not allowed.
Homebrew's coturn is ad-hoc signed, so it is not allowed automatically. Fix it once with:

```bash
scripts/homecall allow-turn   # sudo socketfilterfw --add/--unblockapp <coturn binary>; asks for your password
```

After `brew upgrade coturn` the binary path changes (`/opt/homebrew/Cellar/coturn/<version>/…`).
Run `allow-turn` again if TURN goes back to *error*. HomeCall re-checks the relay with a real
STUN request every 5 minutes.

## Receiver says "Activate to receive calls" after every reload

Browsers block audio until the page has had a click. Click **Activate receiver** once after each
browser restart. Chrome usually remembers sites you use often. In Safari: *Settings → Websites →
Auto-Play → 127.0.0.1 → Allow All Auto-Play*.

## After a reboot HomeCall is gone / the receiver window doesn't come back

- `scripts/homecall status` → *Backend: running … (launchd)* means autostart is on. If it says
  `pid …` instead, run `scripts/homecall autostart-on`.
- The LaunchAgent starts only after a user logs in. With FileVault the Mac waits at the login screen after a reboot.
- About 20 s after the backend starts, it opens the receiver window if none is connected
  (`[receiver] no receiver page … opening it` in `scripts/homecall logs`). Click **Activate
  receiver** if Chrome asks.

## Device names are missing or show "Microphone 1"

Browsers hide device labels until camera/microphone access is granted. Tap **Allow camera &
microphone** in My Device. On the Mac mini, also check *System Settings → Privacy & Security →
Microphone/Camera* for Chrome.

## I switched the Mac mini speaker but the call audio didn't move

The response under the selector shows two results: the macOS change (verified through Core
Audio) and what the receiver browser did. Chrome supports `setSinkId()` and moves the call
audio. Browsers without it follow the macOS default output, and HomeCall changes that too.
Reloading the receiver page always picks up the current default.

## No volume slider on iPhone/iPad

That's expected. iOS doesn't let web pages change media volume or audio routing. Use the volume
buttons and Control Center (AirPods/speaker).

## A camera connected to the Mac mini doesn't appear

It should appear within about a second (AVFoundation hot-plug and browser `devicechange`). If not:
*Refresh devices* in settings. Make sure Chrome has camera permission (macOS Privacy & Security).
Check `native/bin/homecall-audio list`.

## Backend crashed / port in use

- `scripts/homecall logs`. The service recovers on restart: clients reconnect automatically and
  any interrupted call is shown as ended.
- A leftover coturn from a hard crash is reclaimed through its pid file on the next start.
- Port 47800 busy: set `HOMECALL_PORT` in `.env`, then `scripts/homecall serve-off && scripts/homecall serve-on`.

## Reset everything

```bash
scripts/homecall stop
rm data/devices.json data/settings.json   # unpairs every device, resets settings
scripts/homecall start
```

## Remove HomeCall from Tailscale Serve

```bash
scripts/homecall serve-off       # removes only the :7443 handler; other Serve/Funnel entries are untouched
```
