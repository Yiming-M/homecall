# Protocol samples

One JSON file per example message of the HomeCall protocol (see `docs/protocol.md`):

- `client/` — WebSocket messages a client sends, at least one per type.
- `server/` — WebSocket messages the server sends, at least one per type.
- `http/` — request and response bodies of the HTTP endpoints changed in protocols 1 and 2.
- `push/` — the VoIP push payload for an incoming call (protocol 2).

A file is named `<type>.json` or `<type>.<variant>.json`, where `<type>` is the message's `t`.
Tokens, ids, addresses and SDP are made up.

`npm test` checks them: client samples must pass the server's input schema
(`server/src/schemas.ts`) unchanged, and server samples must pass the strict schema in
`server/test/server-messages.ts`, which the server's real output is checked against too. The native
app's tests decode the same files.
