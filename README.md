# CSEN 503 — Real-Time Client-Server Messaging System

A real-time WebSocket messaging system built with **Node.js** and **`ws`** for local Wi-Fi networks (laptop server + mobile web clients). Supports multi-client concurrent chat, offline catch-up sync, live server/protocol telemetry, scoped message deduplication, and **three interoperable application-layer wire protocols** (`json`, `pipe`, and custom big-endian `binary` with IEEE 802.3 CRC-32 checksums).

---

## Quick Start

```bash
npm install better-sqlite3
npm install
npm start
```

- **Laptop (Local UI & Protocol Lab):** `http://localhost:4000`
- **Phones on the same Wi-Fi:** `http://<your-laptop-ipv4>:4000` (printed automatically in the server terminal on startup)
- **Custom port (PowerShell):** `$env:PORT=4000; npm start`

### Tests & Benchmarks

```bash
npm test        # Runs 18 unit + end-to-end WebSocket tests
npm run bench   # Prints a 3-way JSON vs Pipe vs Binary benchmark table
```

---

## Live Endpoints

| Endpoint | Description |
| --- | --- |
| `GET /` | Real-time Chat & Group Messaging Mobile Web UI |
| `GET /dashboard` | Live auto-updating Server Metrics & 3-Protocol Telemetry Dashboard |
| `GET /metrics` | Live server connection counts, messages routed, and byte/message rates (JSON) |
| `GET /protocol/stats` | Per-protocol frame counts, byte averages, switches, dedup stats, and validation errors |
| `GET /protocol/compare?body=...&iterations=500` | Side-by-side JSON vs Pipe vs Binary payload size, timings, and round-trip parity check |

---

## Project Structure

```text
CSEN-503-Project/
├── src/
│   ├── server.js                  # HTTP server, WebSocket lifecycle, routing, protocol/telemetry hooks
│   ├── registry.js                # Active user sockets, offline message queues, sequence counters
│   ├── metrics.js                 # Live connection and throughput tracking
│   ├── protocol.js                # Backward-compatible facade for src/protocol/
│   └── protocol/
│       ├── envelope.js            # Canonical v1 envelope schema, message types, ProtocolError
│       ├── jsonProtocol.js        # Protocol 1: JSON wire framing
│       ├── pipeProtocol.js        # Protocol 2: Compact pipe-delimited wire framing
│       ├── binaryProtocol.js      # Protocol 3: Big-endian binary TLV framing + CRC-32
│       ├── crc32.js               # 256-entry precomputed IEEE 802.3 CRC-32 checksum
│       ├── validator.js           # Strict schema, identifier, size, and field validation
│       ├── dedup.js               # Scoped LRU + TTL message deduplication engine
│       ├── comparison.js          # ProtocolTelemetry & 3-way compareEnvelope() benchmark hook
│       └── index.js               # Auto-detecting decodeIncomingFrame() & encodeOutgoingFrame()
├── public/
│   ├── index.html                 # Verification UI & 3-Protocol Network Lab
│   └── protocol-client.js         # Zero-dependency browser protocol client (window.CSEN503Protocol)
├── scripts/
│   └── benchmark.js               # CLI benchmark runner (npm run bench)
├── tests/
│   └── protocol.test.js           # Unit + E2E WebSocket tests (npm test)
└── docs/
    └── PROTOCOL_SPEC.md           # Wire format specification & Member 3 / Member 4 integration guide
```

---

## Application-Layer Protocols

All three protocols decode into the exact same canonical envelope (`v, type, id, from, to, room, ts, seq, body, meta`), enabling cross-protocol messaging and live mid-session switching (`set_protocol`):

1. **Protocol 1 (`json`):** Self-describing UTF-8 JSON object frames.
2. **Protocol 2 (`pipe`):** Compact `MSG|type|id|from|to|room|ts|body[|seq[|meta]]` framing with minimal fast-path delimiter escaping (~38–50% smaller than JSON on typical chat messages).
3. **Protocol 3 (`binary`):** Custom big-endian binary frames (`0x43 0x53` magic, version, bitmask flags, 1-byte opcodes, `uint64 BE` timestamp, length-prefixed UTF-8 TLV fields, and trailing 4-byte **IEEE 802.3 CRC-32** integrity checksum).

See [docs/PROTOCOL_SPEC.md](docs/PROTOCOL_SPEC.md) for full wire layouts and integration snippets.

---

## Team Roles

- **Member 1:** Core server, socket lifecycle, offline message queue/sync, and live server metrics
- **Member 2:** Application-layer wire protocols (`json`, `pipe`, `binary` + CRC-32), validation, deduplication, protocol switching, and benchmark hooks
- **Member 3:** Mobile Web UI, distinct per-user chat logs, auto-reconnect UX, and local Wi-Fi/LAN setup guide
- **Member 4:** Two additional features, performance experiments, and the 3-page PDF report
