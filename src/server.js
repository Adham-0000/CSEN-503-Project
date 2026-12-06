const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { URL } = require('url');
const { WebSocketServer } = require('ws');
const { MetricsTracker } = require('./metrics');
const { ConnectionRegistry } = require('./registry');
const {
  SUPPORTED_PROTOCOLS,
  ProtocolError,
  isSupportedProtocol,
  normalizeProtocol,
  buildEnvelope,
  isValidIdentifier,
  assertValidEnvelope,
  decodeIncomingFrame,
  encodeOutgoingFrame,
  MessageDeduplicator,
  ProtocolTelemetry,
  compareEnvelope
} = require('./protocol');

const DEFAULT_PORT = Number(process.env.PORT) || 4000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const HEARTBEAT_INTERVAL_MS = 10000;

function getLocalLanAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        addresses.push(net.address);
      }
    }
  }
  return addresses;
}

function createChatServer() {
  const metrics = new MetricsTracker();
  const registry = new ConnectionRegistry();
  const deduplicator = new MessageDeduplicator({ maxEntries: 5000, ttlMs: 10 * 60 * 1000 });
  const protocolTelemetry = new ProtocolTelemetry();
  const socketProtocols = new WeakMap();

  function sendFrameToSocket(socket, envelope, protocolOverride = null) {
    if (!socket || socket.readyState !== 1) return false;
    const preferred = protocolOverride || socketProtocols.get(socket) || 'json';
    const { protocol, frame, byteLength, encodeMs } = encodeOutgoingFrame(envelope, preferred);
    try {
      socket.send(frame, (err) => {
        if (!err) {
          metrics.recordTraffic(byteLength, envelope.type === 'msg');
          protocolTelemetry.recordOutbound(protocol, byteLength, encodeMs);
        }
      });
      return true;
    } catch (err) {
      console.error('Socket send error:', err.message);
      return false;
    }
  }

  function sendFrameToUser(targetUserId, envelope) {
    const dedupCheck = deduplicator.checkAndRecord(envelope.id, targetUserId);
    if (dedupCheck.isDuplicate || registry.hasSeenMessage(`${targetUserId}::${envelope.id}`)) {
      return {
        delivered: false,
        queued: false,
        duplicate: true,
        dedupSeenCount: dedupCheck.seenCount
      };
    }
    registry.markMessageSeen(`${targetUserId}::${envelope.id}`);

    const sockets = registry.getSocketsForUser(targetUserId);
    let sentCount = 0;
    for (const sock of sockets) {
      if (sendFrameToSocket(sock, envelope)) {
        sentCount += 1;
      }
    }

    if (sentCount > 0) {
      return { delivered: true, queued: false, duplicate: false };
    }

    const queueSize = registry.enqueueOfflineMessage(targetUserId, envelope);
    return { delivered: false, queued: true, queueSize, duplicate: false };
  }

  function broadcastPresence() {
    const onlineUsers = registry.getOnlineUsers();
    const presenceEnvelope = buildEnvelope({
      type: 'presence',
      from: 'server',
      body: JSON.stringify({ onlineUsers }),
      meta: { onlineUsers }
    });

    for (const userId of onlineUsers) {
      for (const sock of registry.getSocketsForUser(userId)) {
        sendFrameToSocket(sock, presenceEnvelope);
      }
    }
  }

 function flushPendingForUser(userId, socket) {
  const queued = registry.flushOfflineQueue(userId);
  for (const item of queued) {
    const sentToRecipient = sendFrameToSocket(socket, item);
    if (sentToRecipient && item.from) {
      const senderSockets = registry.getSocketsForUser(item.from);
      const deliveryAck = buildEnvelope({
        type: 'ack',
        from: 'server',
        to: item.from,
        body: JSON.stringify({
          id: item.id,
          seq: item.seq,
          delivered: true,
          queued: false,
          flushedOnReconnect: true
        }),
        meta: {
          msgId: item.id,
          seq: item.seq,
          delivered: true,
          queued: false
        }
      });
      for (const sSock of senderSockets) {
        sendFrameToSocket(sSock, deliveryAck);
      }
    }
  }
}

  function serveStaticFile(req, res) {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    const urlPath = parsedUrl.pathname;

    if (urlPath === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(metrics.getSnapshot(), null, 2));
      return;
    }

    if (urlPath === '/protocol/stats') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(protocolTelemetry.getSnapshot(deduplicator.getStats()), null, 2));
      return;
    }

    if (urlPath === '/protocol/compare') {
      const sampleBody =
        parsedUrl.searchParams.get('body') || 'Hello from CSEN 503! Testing JSON vs Pipe framing.';
      const from = parsedUrl.searchParams.get('from') || 'phone1';
      const to = parsedUrl.searchParams.get('to') || 'phone2';
      const iterations = Number(parsedUrl.searchParams.get('iterations')) || 200;

      const report = compareEnvelope(
        {
          type: 'msg',
          from,
          to,
          seq: 42,
          body: sampleBody
        },
        iterations
      );
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(report, null, 2));
      return;
    }

    const relativePath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const safePath = path.normalize(path.join(PUBLIC_DIR, relativePath));
    if (!safePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    fs.readFile(safePath, (err, content) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(safePath).toLowerCase();
      const mimeTypes = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8'
      };
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      res.end(content);
    });
  }

  const httpServer = http.createServer(serveStaticFile);
  const wss = new WebSocketServer({ server: httpServer });

  wss.on('connection', (socket) => {
    socket.isAlive = true;
    metrics.onConnect();
    socketProtocols.set(socket, 'json');

    socket.on('pong', () => {
      socket.isAlive = true;
    });

    socket.on('message', (rawData) => {
      socket.isAlive = true;
      try {
        const currentUser = registry.getUserIdBySocket(socket);
        const currentProto = socketProtocols.get(socket) || 'json';
        const { protocol, envelope, byteLength, decodeMs } = decodeIncomingFrame(
          rawData,
          currentUser,
          currentProto
        );

        metrics.recordTraffic(byteLength, envelope.type === 'msg');
        protocolTelemetry.recordInbound(protocol, byteLength, decodeMs);

        // Validate application-layer envelope structure & constraints
        assertValidEnvelope(envelope, {
          requireRecipientForMsg: envelope.type === 'msg'
        });

        if (envelope.type === 'auth' || envelope.type === 'register') {
          const userId = (envelope.from || envelope.body || '').trim();
          if (!isValidIdentifier(userId)) {
            protocolTelemetry.recordValidationError('ERR_INVALID_USER_ID');
            sendFrameToSocket(
              socket,
              buildEnvelope({
                type: 'error',
                from: 'server',
                body: 'Invalid or missing userId (use 1-64 safe characters)',
                meta: { code: 'ERR_INVALID_USER_ID' }
              }),
              protocol
            );
            return;
          }

          const requestedProto = envelope.meta?.protocol || protocol;
          const chosenProto = normalizeProtocol(requestedProto);
          socketProtocols.set(socket, chosenProto);
          registry.bindUserSocket(userId, socket);

          sendFrameToSocket(
            socket,
            buildEnvelope({
              type: 'auth_ok',
              from: 'server',
              to: userId,
              body: `Connected as ${userId} using ${chosenProto}`,
              meta: {
                protocol: chosenProto,
                supportedProtocols: Array.from(SUPPORTED_PROTOCOLS)
              }
            }),
            chosenProto
          );

          flushPendingForUser(userId, socket);
          broadcastPresence();
          return;
        }

        if (envelope.type === 'set_protocol') {
          const requested = (envelope.body || envelope.meta?.protocol || '').trim().toLowerCase();
          if (!isSupportedProtocol(requested)) {
            protocolTelemetry.recordValidationError('ERR_UNSUPPORTED_PROTOCOL');
            sendFrameToSocket(
              socket,
              buildEnvelope({
                type: 'error',
                from: 'server',
                to: currentUser,
                body: `Unsupported protocol "${requested}". Supported: ${Array.from(SUPPORTED_PROTOCOLS).join(', ')}`,
                meta: {
                  code: 'ERR_UNSUPPORTED_PROTOCOL',
                  supportedProtocols: Array.from(SUPPORTED_PROTOCOLS)
                }
              }),
              currentProto
            );
            return;
          }

          const previousProtocol = currentProto;
          socketProtocols.set(socket, requested);
          if (previousProtocol !== requested) {
            protocolTelemetry.recordSwitch();
          }

          sendFrameToSocket(
            socket,
            buildEnvelope({
              type: 'protocol_ack',
              from: 'server',
              to: currentUser,
              body: requested,
              meta: {
                previousProtocol,
                protocol: requested,
                supportedProtocols: Array.from(SUPPORTED_PROTOCOLS)
              }
            }),
            requested
          );
          return;
        }

        if (envelope.type === 'ping') {
          sendFrameToSocket(
            socket,
            buildEnvelope({
              type: 'pong',
              from: 'server',
              to: currentUser,
              body: envelope.body || 'pong',
              meta: {
                echoId: envelope.id,
                clientTs: envelope.ts,
                protocol: currentProto
              }
            }),
            currentProto
          );
          return;
        }

        if (!currentUser) {
          protocolTelemetry.recordValidationError('ERR_UNAUTHENTICATED');
          sendFrameToSocket(
            socket,
            buildEnvelope({
              type: 'error',
              from: 'server',
              body: 'Authenticate first',
              meta: { code: 'ERR_UNAUTHENTICATED' }
            }),
            protocol
          );
          return;
        }

        if (envelope.type === 'msg' && envelope.to) {
          const outgoing = buildEnvelope(
            {
              ...envelope,
              from: currentUser,
              seq: registry.nextSequence()
            },
            currentUser
          );
          const result = sendFrameToUser(envelope.to, outgoing);
          sendFrameToSocket(
            socket,
            buildEnvelope({
              type: 'ack',
              from: 'server',
              to: currentUser,
              body: JSON.stringify({
                id: outgoing.id,
                seq: outgoing.seq,
                protocol,
                byteLength,
                ...result
              }),
              meta: {
                msgId: outgoing.id,
                seq: outgoing.seq,
                protocol,
                byteLength,
                duplicate: Boolean(result.duplicate)
              }
            })
          );
        }
      } catch (err) {
        const errCode = err instanceof ProtocolError ? err.code : 'ERR_MALFORMED_FRAME';
        protocolTelemetry.recordValidationError(errCode);
        console.error(
          `Inbound message error [${errCode}]:`,
          err.message,
          '| raw:',
          String(rawData).slice(0, 120)
        );
        sendFrameToSocket(
          socket,
          buildEnvelope({
            type: 'error',
            from: 'server',
            body: err instanceof ProtocolError ? err.message : 'Malformed message frame',
            meta: {
              code: errCode,
              details: err instanceof ProtocolError ? err.details : null
            }
          }),
          socketProtocols.get(socket) || 'json'
        );
      }
    });

    socket.on('close', () => {
      socket.isAlive = false;
      const disconnectedUser = registry.unbindSocket(socket);
      metrics.onDisconnect();
      if (disconnectedUser) {
        broadcastPresence();
      }
    });

    socket.on('error', (err) => {
      console.error('WebSocket client error:', err.message);
      const affectedUser = registry.unbindSocket(socket);
      if (affectedUser) {
        broadcastPresence();
      }
    });
  });

  const heartbeatTimer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch (err) {
        console.error('Ping error, terminating stale socket:', err.message);
        ws.terminate();
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  wss.on('close', () => {
    clearInterval(heartbeatTimer);
  });

  return {
    httpServer,
    wss,
    metrics,
    registry,
    deduplicator,
    protocolTelemetry
  };
}

if (require.main === module) {
  const { httpServer, metrics, protocolTelemetry } = createChatServer();

  setInterval(() => {
    const snap = metrics.getSnapshot();
    const pSnap = protocolTelemetry.getSnapshot();
    const binCount = pSnap.protocols?.binary?.totalFrames ?? 0;
    console.log(
      `[METRICS] active=${snap.activeConnections} total=${snap.totalConnections} msgs=${snap.messagesRouted} rate=${snap.msgPerSec}msg/s ${snap.bytesPerSec}B/s | json=${pSnap.protocols.json.totalFrames}f pipe=${pSnap.protocols.pipe.totalFrames}f bin=${binCount}f switches=${pSnap.protocolSwitches}`
    );
  }, 5000);

  httpServer.listen(DEFAULT_PORT, '0.0.0.0', () => {
    const ips = getLocalLanAddresses();
    console.log(`Server running on port ${DEFAULT_PORT}`);
    console.log(`Local URL: http://localhost:${DEFAULT_PORT}`);
    for (const ip of ips) {
      console.log(`LAN URL: http://${ip}:${DEFAULT_PORT}`);
    }
  });
}

module.exports = { createChatServer, getLocalLanAddresses };