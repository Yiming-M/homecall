# Changelog

All notable changes to HomeCall are listed here. Versions follow [Semantic Versioning](https://semver.org).

## 1.0.1 — 2026-12-14

This is a fix for HomeCall Host. The server is unchanged (1.0.0).

- Voice Intercom now connects even when the receiver window is closed. Previously, the host Mac played the chime,
  but the caller stayed on *Connecting…* and the voice never came through. Calls that ring were not affected.

## 1.0.0 — 2026-12-09, first public release

HomeCall had a private history before publication; this is the first public release.

- Call the host Mac from iPhone, iPad and Mac browsers over Tailscale. It rings through its speaker
  using a native macOS player, even when no browser window is in front.
- Two-way audio and video over WebRTC, direct over Tailscale with a TURN relay (coturn) as fallback.
- Voice Intercom: a chime plays, then your voice comes through the host Mac's speaker while its
  microphone and camera stay off.
- Calls between any paired devices, with a live directory showing which devices can ring right now.
- Control the host Mac's output, input, volume and mute (Core Audio) and view its cameras from any
  paired device.
- Keep the host Mac awake for calls using power assertions (no `pmset` changes), with MacBook lid
  and battery warnings.
- Devices pair with single-use codes and receive per-device keys stored as hashes. The host Mac can
  remove any device, the app any other calling device, and a web page itself.
- VoIP push wakes the HomeCall app for iPhone and iPad through the push relay. A client you sign
  yourself can use your own APNs key instead.
- 11 languages: English, Simplified and Traditional Chinese, Japanese, Korean, Spanish, French,
  German, Portuguese (Brazil), Italian and Russian.
