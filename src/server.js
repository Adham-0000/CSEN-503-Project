const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');
const { MetricsTracker } = require('./metrics');
const { ConnectionRegistry } = require('./registry');
const {
  normalizeProtocol,
  buildEnvelope,
  decodeIncomingFrame,
  encodeOutgoingFrame
} = require('./protocol');

const PORT = Number(process.env.PORT) || 4000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const metrics = new MetricsTracker();
const registry = new ConnectionRegistry();
const socketProtocols = new WeakMap();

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

function sendFrameToSocket(socket, envelope, protocolOverride = null) {
  if (!socket || socket.readyState !== 1) return false;
  const preferred = protocolOverride || socketProtocols.get(socket) || 'json';
  const { frame, byteLength } = encodeOutgoingFrame(envelope, preferred);
  try {
    socket.send(frame, (err) => {
      if (!err) {
        metrics.recordTraffic(byteLength, envelope.type === 'msg');
      }
    });
    return true;
  } catch (err) {
    console.error('Socket send error:', err.message);
    return false;
  }
}

function sendFrameToUser(targetUserId, envelope) {
  if (registry.hasSeenMessage(envelope.id)) {
    return { delivered: false, queued: false, duplicate: true };
  }
  registry.markMessageSeen(envelope.id);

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
    sendFrameToSocket(socket, item);
  }
}

function serveStaticFile(req, res) {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(metrics.getSnapshot(), null, 2));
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
  metrics.onConnect();
  socketProtocols.set(socket, 'json');

  socket.on('message', (rawData) => {
    try {
      const currentUser = registry.getUserIdBySocket(socket);
      const currentProto = socketProtocols.get(socket) || 'json';
      const { protocol, envelope, byteLength } = decodeIncomingFrame(
        rawData,
        currentUser,
        currentProto
      );

      metrics.recordTraffic(byteLength, envelope.type === 'msg');

      if (envelope.type === 'auth' || envelope.type === 'register') {
        const userId = (envelope.from || envelope.body || '').trim();
        if (!userId) {
          sendFrameToSocket(
            socket,
            buildEnvelope({ type: 'error', from: 'server', body: 'Missing userId' }),
            'json'
          );
          return;
        }
        const chosenProto = normalizeProtocol(envelope.meta?.protocol || protocol);
        socketProtocols.set(socket, chosenProto);
        registry.bindUserSocket(userId, socket);

        sendFrameToSocket(
          socket,
          buildEnvelope({
            type: 'auth_ok',
            from: 'server',
            to: userId,
            body: `Connected as ${userId} using ${chosenProto}`
          }),
          chosenProto
        );

        flushPendingForUser(userId, socket);
        broadcastPresence();
        return;
      }

      if (envelope.type === 'set_protocol') {
        const nextProto = normalizeProtocol(envelope.body || envelope.meta?.protocol);
        socketProtocols.set(socket, nextProto);
        sendFrameToSocket(
          socket,
          buildEnvelope({
            type: 'protocol_ack',
            from: 'server',
            to: currentUser,
            body: nextProto
          }),
          'json'
        );
        return;
      }

      if (!currentUser) {
        sendFrameToSocket(
          socket,
          buildEnvelope({ type: 'error', from: 'server', body: 'Authenticate first' }),
          'json'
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
            body: JSON.stringify({ id: outgoing.id, ...result })
          })
        );
      }
    } catch (err) {
      console.error('Inbound message error:', err.message, '| raw:', String(rawData).slice(0, 120));
      sendFrameToSocket(
        socket,
        buildEnvelope({ type: 'error', from: 'server', body: 'Malformed message frame' }),
        'json'
      );
    }
  });

  socket.on('close', () => {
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

setInterval(() => {
  const snap = metrics.getSnapshot();
  console.log(
    `[METRICS] active=${snap.activeConnections} total=${snap.totalConnections} msgs=${snap.messagesRouted} rate=${snap.msgPerSec}msg/s ${snap.bytesPerSec}B/s`
  );
}, 5000);

httpServer.listen(PORT, '0.0.0.0', () => {
  const ips = getLocalLanAddresses();
  console.log(`Server running on port ${PORT}`);
  for (const ip of ips) {
    console.log(`LAN URL: http://${ip}:${PORT}`);
  }
});