# CSEN 503 Chat Server

Real-time chat over WebSockets for devices on the same Wi-Fi network, using Node.js and `ws`. Clients can send messages in JSON or pipe format, pick up missed messages after reconnecting, and view live connection and traffic stats.

## Run


**
npm install
$env:PORT=4000; npm start
**


Open `http://localhost:4000` on the laptop, `http://<your-ipv4>:4000` on phones on the same Wi-Fi, and `http://localhost:4000/metrics` for stats.

## Files

* `src/server.js` — HTTP server, WebSocket connections, routing, and offline catch-up
* `src/registry.js` — connected users, offline message queues, and duplicate filtering
* `src/protocol.js` — JSON and pipe frame encoding/decoding
* `src/metrics.js` — connection counts and message/byte rates
* `public/index.html` — simple browser test page

## Roles

* **Member 1:** Server, connection lifecycle, offline sync, deduplication, and metrics
* **Member 2:** Wire protocols and frame parsing
* **Member 3:** Mobile UI and Wi-Fi testing
* **Member 4:** Extra features, benchmarks, and the 3-page PDF