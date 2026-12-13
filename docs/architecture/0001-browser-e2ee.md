# ADR 0001: Browser end-to-end encryption and message transport

- Status: Accepted and in progress
- Date: 2026-12-11

## Context

SA Chat currently has real account registration, contact lookup, direct-conversation
records, authenticated WebSockets, and opaque ciphertext-envelope storage. It has no
browser encryption protocol. Message submission is intentionally disabled in both
the client and API. Enabling it with plaintext or a home-grown protocol would make
the product's E2EE claim misleading.

The initial requested stack uses a custom FastAPI/WebSocket relay. A maintained
browser E2EE library must match that transport or bring its own protocol and server.
The maintained Matrix JavaScript SDK supports browser clients and Rust/WASM-backed
encryption, but its client-server protocol expects a Matrix homeserver to handle
account/device keys, sync, room state, and event delivery. Integrating it therefore
changes the messaging architecture; it is not a drop-in cipher for the current
FastAPI relay.

The audited vodozemac report is dated 2022 and covers the cryptographic library,
not this application, its browser integration, or the full Matrix SDK. The Matrix
Rust SDK release history also shows that security fixes continue to be necessary.
An independently unaudited, newer Signal-style browser package is not an acceptable
shortcut for a production security claim.

## Decision recommendation

Adopt Matrix as SA Chat's E2EE messaging protocol and transport, using pinned
`matrix-js-sdk` and `matrix-encrypt-attachment` packages with the Rust/WASM crypto
backend and a self-hosted Synapse homeserver. Keep the React + TypeScript frontend. Retain FastAPI for
application-specific functions that Matrix does not replace (for example encrypted
blob upload coordination or future product APIs), but do not relay Matrix message
plaintext or build a second competing message transport.

Matrix owns chat identities and device sessions in the new client. New users register
with a Synapse-issued invitation token. The old FastAPI account system is not linked;
its users must create Matrix accounts, and existing opaque message envelopes remain
in the disabled legacy relay. Direct chats use encrypted rooms, and media uploads use
Matrix's encrypted attachment format so Synapse receives ciphertext.

## Consequences

- Add a Matrix homeserver and separate PostgreSQL database/configuration to deployment.
- Replace the current custom conversation/message APIs and WebSocket protocol for
  chat delivery with Matrix client-server APIs and sync.
- Design account import/migration policy, registration operations, user discovery, device recovery,
  verification, and encrypted attachment handling before enabling sends.
- The first implementation now encrypts direct rooms, text, and attachments and
  blocks sending when a room lacks encryption state. Device verification is not yet
  implemented, so this is not a production security sign-off.
- Before production, finish device verification, cross-signing/recovery UX, crypto
  persistence review, integration/security review, and an independent application
  audit. Until then, the UI must keep the unverified-device warning visible.
- Pin SDK and homeserver versions, monitor advisories, and schedule upgrades. The
  published vodozemac audit is useful assurance evidence, not a certification of
  this application or a substitute for a current independent review.

## Sources

- Matrix JavaScript SDK: https://github.com/matrix-org/matrix-js-sdk
- Matrix Rust crypto WASM: https://github.com/matrix-org/matrix-sdk-crypto-wasm
- Matrix Rust SDK release history and security fixes:
  https://github.com/matrix-org/matrix-rust-sdk/releases
- Least Authority vodozemac audit (30 March 2022):
  https://matrix.org/media/Least%20Authority%20-%20Matrix%20vodozemac%20Final%20Audit%20Report.pdf
- OpenE2EE Signal-style SDK assurance statement:
  https://docs.open-e2ee.dev/learn/threat-model
