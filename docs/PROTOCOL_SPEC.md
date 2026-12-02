# Application-Layer Protocol Specification & Integration Guide (Member 2)

This document describes the application-layer wire protocols, message encapsulation, validation rules, deduplication engine, and comparison hooks implemented for the **CSEN 503 Real-Time Messaging System**.

---

## 1. Architecture Overview

All protocol logic lives under `src/protocol/` and is re-exported cleanly through `src/protocol.js` (Node.js) and `public/protocol-client.js` (Browser / Mobile UI):

| File | Responsibility |
| --- | --- |
| `src/protocol/envelope.js` | Canonical envelope schema (`v: 1`), constants, `ProtocolError`, `generateMessageId()`, `buildEnvelope()` |
| `src/protocol/jsonProtocol.js` | **Protocol 1 (`json`)** — JSON serialization & parsing |
| `src/protocol/pipeProtocol.js` | **Protocol 2 (`pipe`)** — Compact pipe-delimited framing with fast-path delimiter escaping |
| `src/protocol/binaryProtocol.js` | **Protocol 3 (`binary`)** — Custom big-endian binary frames (opcodes, bitmask flags, TLV fields, CRC-32) |
| `src/protocol/crc32.js` | 256-entry precomputed IEEE 802.3 CRC-32 integrity checksum |
| `src/protocol/validator.js` | Strict schema, identifier, timestamp, sequence, and payload-size validation |
| `src/protocol/dedup.js` | `MessageDeduplicator` — scoped `(recipient, messageId)` bounded LRU + TTL deduplication |
| `src/protocol/comparison.js` | `ProtocolTelemetry` (live stats) & `compareEnvelope()` (JSON vs Pipe benchmark hook) |
| `src/protocol/index.js` | Unified `decodeIncomingFrame()` (auto-detect) and `encodeOutgoingFrame()` |
| `public/protocol-client.js` | Zero-dependency browser mirror (`window.CSEN503Protocol`) for Member 3's Mobile Web UI |

---

## 2. Canonical Message Envelope

Both protocols encode and decode into the exact same lossless canonical object:

```json
{
  "v": 1,
  "type": "msg",
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "from": "phone1",
  "to": "phone2",
  "room": null,
  "ts": 1764680000000,
  "seq": 12,
  "body": "Hello from Phone 1!",
  "meta": {}
}
```

Supported `type` values: `auth`, `register`, `auth_ok`, `msg`, `group_msg`, `ack`, `presence`, `set_protocol`, `protocol_ack`, `ping`, `pong`, `sync`, `error`.

---

## 3. The Two Application-Layer Protocols

### Protocol 1: JSON (`json`)
- **Format**: Standard UTF-8 JSON object string over WebSocket text frames.
- **Pros**: Self-describing, native `JSON.parse`/`JSON.stringify`, easy debugging, extensible `meta` object.
- **Cons**: Repeated field keys, quotes, braces, and `null` fields add ~40–65 bytes of overhead per message.

### Protocol 2: Pipe-Delimited (`pipe`)
- **Format**:
  ```
  MSG|<type>|<id>|<from>|<to>|<room>|<ts>|<body>[|<seq>[|<meta>]]
  ```
- **Smart Minimal Escaping**: Only `%`, `|`, `\r`, and `\n` are percent-encoded (`%25`, `%7C`, `%0D`, `%0A`). Normal spaces and UTF-8 text stay unescaped, preventing 3x URL-encoding bloat while remaining 100% compatible with `decodeURIComponent`.
- **Optional Trailing Fields**: `seq` and `meta` are omitted when unused, making typical chat frames **~30–45% smaller** than JSON.
- **Fast Path**: Zero-regex fast paths skip escaping/unescaping when no special characters or `%` sequences exist.

### Protocol 3: Custom Binary Frame (`binary`)
- **Format** (Big-Endian / Network Byte Order over WebSocket Binary Frames):
  ```
  [Magic: 0x43 0x53 (2B)] [Ver: 0x01 (1B)] [Flags (1B)] [Opcode (1B)] [Timestamp uint64 BE (8B)]
  [Optional Seq uint32 BE (4B)] [Length-Prefixed UTF-8 Fields: id, from, to?, room?, body, meta?]
  [IEEE 802.3 CRC-32 Trailer uint32 BE (4B)]
  ```
- **Why It Matters**: Zero delimiter escaping, 1-byte message type opcodes, 8-byte binary timestamps, bitmask-driven optional fields, and end-to-end **CRC-32 corruption detection** (`ERR_CHECKSUM_MISMATCH` on any single-bit flip).
- **Run CLI Benchmark**: `npm run bench` prints a full 3-way (`JSON` vs `Pipe` vs `Binary`) size & microsecond latency table across 4 payload scenarios.

---

## 4. Quick Integration for Member 3 (Mobile Web UI)

Include `/protocol-client.js` in your HTML page and use `window.CSEN503Protocol`:

```html
<script src="/protocol-client.js"></script>
<script>
  const Proto = window.CSEN503Protocol;
  const dedup = new Proto.ClientDeduplicator(2000);
  let activeProto = 'json';

  // 1. Build & validate a chat message
  const env = Proto.buildEnvelope({ type: 'msg', from: 'phone1', to: 'phone2', body: 'Hi!' });
  const { valid, errors } = Proto.validateClientMessage(env);

  // 2. Encode & send in the active protocol ('json' or 'pipe')
  const { frame, byteLength } = Proto.encodeFrame(env, activeProto);
  ws.send(frame);

  // 3. Auto-detect & decode any incoming server frame
  ws.onmessage = (event) => {
    const { envelope, protocol, byteLength } = Proto.decodeFrame(event.data);
    if (envelope.type === 'msg' && dedup.checkAndRecord(envelope.id)) return; // Zero duplicates
    // Render envelope...
  };

  // 4. Switch protocol live without reconnecting
  const switchEnv = Proto.buildEnvelope({ type: 'set_protocol', from: 'phone1', body: 'pipe' });
  ws.send(Proto.encodeFrame(switchEnv, activeProto).frame);
</script>
```

---

## 5. Quick Integration for Member 4 (Extra Features, Benchmarks & 3-Page PDF)

- **HTTP Endpoints**:
  - `GET /protocol/stats` — Live per-protocol frame counts, total/avg/min/max bytes, encode/decode ms, protocol switches, validation errors, and deduplication stats.
  - `GET /protocol/compare?body=...&iterations=500` — Side-by-side JSON vs Pipe payload size, byte savings %, encode/decode latency, and lossless round-trip verification.
  - `GET /metrics` — Core server connection and throughput stats (Member 1).
- **Direct Node.js Benchmark Hook**:
  ```js
  const { compareEnvelope } = require('./src/protocol');
  const report = compareEnvelope({ type: 'msg', from: 'phone1', to: 'phone2', body: 'Benchmark payload' }, 1000);
  console.log(report.summary); // { smallerProtocol: 'pipe', byteSavings: ..., byteSavingsPct: ... }
  ```
- **Group Chat / Persistent History / Encryption Ready**:
  - Supported extra-feature message types are already built into `VALID_MESSAGE_TYPES` and validated automatically:
    - **Group Chat**: `group_msg`, `join_room`, `leave_room`, `room_list` (using the canonical `room` field).
    - **Persistent History & Sessions**: `history_req`, `history_res`, and `meta.sessionToken` on `auth`/`register`.
    - **Symmetric Encryption**: `meta` is preserved losslessly across both `json` and `pipe` frames (e.g., `meta: { encrypted: true, alg: 'AES-GCM', iv: '...' }`).
  - Browser clients can use 1-line helpers on `window.CSEN503Protocol`: `createDirectMessage()`, `createGroupMessage()`, `createRoomAction()`, `createHistoryRequest()`, `createProtocolSwitch()`.

---

## 6. Validation & Deduplication Guarantees

- **Strict Validation (`ProtocolError`)**: Rejects empty frames (`ERR_EMPTY_FRAME`), invalid JSON (`ERR_JSON_SYNTAX`), bad pipe headers/fields (`ERR_PIPE_HEADER`, `ERR_PIPE_FIELDS`), unknown message types (`ERR_UNKNOWN_TYPE`), invalid user/message IDs (`ERR_INVALID_USER_ID`, `ERR_INVALID_ID`), missing recipients (`ERR_MISSING_RECIPIENT`), and oversized payloads > 16 KB (`ERR_BODY_TOO_LARGE`). Malformed frames return a structured `error` envelope without disrupting other clients.
- **Zero Duplication**: Every message carries a UUID `id`. Both the server (`MessageDeduplicator`, scoped by `(targetUserId, messageId)` with 5,000-entry LRU + 10-minute TTL) and the client (`ClientDeduplicator`) reject duplicate deliveries while returning an explicit `ack` with `duplicate: true`.
