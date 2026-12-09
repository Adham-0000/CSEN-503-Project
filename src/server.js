const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { URL } = require('url');
const { WebSocketServer } = require('ws');
const { MetricsTracker } = require('./metrics');
const { ConnectionRegistry } = require('./registry');
const { db } = require('./database');
const {
  registerUser,
  loginUser,
  authenticateSession
} = require('./auth');
const {
  savePrivateMessage,
  saveGroupMessage,
  getPrivateHistory,
  getAllPrivateHistory,
  getGroupHistory,
  getPendingDeliveries,
  markMessageDelivered
} = require('./messageStorage');
const {
  createGroup,
  addGroupMember,
  removeGroupMember,
  isGroupMember,
  getGroupMembers,
  getUserGroups
} = require('./groups');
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

function resolveCanonicalUsername(username) {
  if (typeof username !== 'string' || !username.trim()) return username;
  try {
    const row = db.prepare('SELECT username FROM users WHERE username = ?').get(username.trim());
    return row ? row.username : username.trim();
  } catch (_) {
    return username.trim();
  }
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
          metrics.recordTraffic(byteLength, envelope.type === 'msg' || envelope.type === 'group_msg');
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

   return {
  delivered: false,
  queued: true,
  duplicate: false,
  persistent: true
};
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

// Send the latest group list to every active connection
// belonging to a particular user.
function sendGroupListToUser(username) {
  const sockets = registry.getSocketsForUser(username);

  if (!sockets || sockets.length === 0) return;

  let groups;

  try {
    groups = getUserGroups(username);
  } catch (error) {
    console.error('Could not retrieve groups for', username, error.message);
    return;
  }

  const update = buildEnvelope({
    type: 'room_list',
    from: 'server',
    to: username,
    body: JSON.stringify(groups),
    meta: {
      action: 'groups_updated',
      count: groups.length
    }
  });

  for (const socket of sockets) {
    sendFrameToSocket(socket, update);
  }
}

// Notify every current member when a group's membership changes.

function broadcastGroupUpdates(groupId, requester) {
  try {
    const groupInfo = getGroupMembers(groupId, requester);

    for (const member of groupInfo.members) {
      sendGroupListToUser(member.username);
    }
  } catch (error) {
    console.error(
      'Group update broadcast failed:',
      error.message
    );
  }
}

 
function flushPendingForUser(userId, socket) {
  // Keep compatibility with any messages in the old memory queue.
  const memoryQueued = registry.flushOfflineQueue(userId);

  // Retrieve permanently stored messages.
  const persistedQueued = getPendingDeliveries(userId, 500);

  // Prevent duplicate delivery if a message exists in both queues.
  const seen = new Set();

  for (const item of [...memoryQueued, ...persistedQueued]) {
    if (!item || !item.id || seen.has(item.id)) continue;

    seen.add(item.id);

    const sent = sendFrameToSocket(socket, item);

    if (!sent) continue;

    // Mark the persistent delivery as completed.
    markMessageDelivered(item.id, userId);

    // Notify the original sender.
    if (item.from) {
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

      for (const senderSocket of senderSockets) {
        sendFrameToSocket(senderSocket, deliveryAck);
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

    const relativePath =
      urlPath === '/'
        ? 'index.html'
        : urlPath === '/dashboard'
          ? 'dashboard.html'
          : urlPath.replace(/^\/+/, '');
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

        
        // Registration and secure authentication.
        if (envelope.type === 'auth' || envelope.type === 'register') {
          const userId = (envelope.from || '').trim();

          if (!isValidIdentifier(userId)) {
            sendFrameToSocket(
              socket,
              buildEnvelope({
                type: 'error',
                from: 'server',
                body: 'Invalid username',
                meta: { code: 'ERR_INVALID_USER_ID' }
              }),
              protocol
            );
            return;
          }

          const requestedProto = envelope.meta?.protocol || protocol;
          const chosenProto = normalizeProtocol(requestedProto);

          try {
            let authResult;

            // A registration creates the account and logs the user in.
            if (envelope.type === 'register') {
              registerUser(userId, envelope.meta?.password);
              authResult = loginUser(
                userId,
                envelope.meta?.password
              );
            }

            // An existing session can reconnect without sending
            // the password again.
            else if (
              typeof envelope.meta?.sessionToken === 'string' &&
              envelope.meta.sessionToken.length > 0
            ) {
              const session = authenticateSession(
                envelope.meta.sessionToken
              );

              if (
                !session ||
                session.username.toLowerCase() !== userId.toLowerCase()
              ) {
                throw new Error('Invalid or expired session');
              }

              authResult = {
                user: { username: session.username },
                token: envelope.meta.sessionToken,
                expiresAt: session.expiresAt
              };
            }

            // Otherwise, verify username and password.
            else {
              authResult = loginUser(
                userId,
                envelope.meta?.password
              );
            }

            const authenticatedUser = authResult.user.username;

            socketProtocols.set(socket, chosenProto);
            registry.bindUserSocket(authenticatedUser, socket);

            // Confirm successful authentication.
            sendFrameToSocket(
              socket,
              buildEnvelope({
                type: 'auth_ok',
                from: 'server',
                to: authenticatedUser,
                body: `Connected as ${authenticatedUser}`,
                meta: {
                  protocol: chosenProto,
                  sessionToken: authResult.token,
                  expiresAt: authResult.expiresAt,
                  supportedProtocols: Array.from(SUPPORTED_PROTOCOLS)
                }
              }),
              chosenProto
            );

            flushPendingForUser(authenticatedUser, socket);
            broadcastPresence();

          } catch (authError) {
            sendFrameToSocket(
              socket,
              buildEnvelope({
                type: 'error',
                from: 'server',
                to: userId,
                body: authError.message,
                meta: { code: 'ERR_AUTH_FAILED' }
              }),
              chosenProto
            );
          }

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

   
        // Helper for sending feature-related errors to the client.
        function sendFeatureError(error, code = 'ERR_GROUP_OPERATION') {
          sendFrameToSocket(
            socket,
            buildEnvelope({
              type: 'error',
              from: 'server',
              to: currentUser,
              body: error.message || 'Operation failed',
              meta: { code }
            }),
            currentProto
          );
        }

        // 1. CREATE GROUP
        
if (envelope.type === 'create_group') {
  try {
    const group = createGroup(
      currentUser,
      envelope.body
    );

    sendFrameToSocket(
      socket,
      buildEnvelope({
        type: 'ack',
        from: 'server',
        to: currentUser,
        body: JSON.stringify({
          action: 'group_created',
          group
        }),
        meta: {
          action: 'group_created',
          groupId: group.groupId,
          groupName: group.groupName
        }
      }),
      currentProto
    );

    // Update the group list in real time.
    broadcastGroupUpdates(group.groupId, currentUser);

  } catch (error) {
    sendFeatureError(error, 'ERR_CREATE_GROUP');
  }

  return;
}


        // 2. ADD GROUP MEMBER
        
if (envelope.type === 'add_group_member') {
  try {
    const targetUser = resolveCanonicalUsername(envelope.to);
    addGroupMember(
      envelope.room,
      currentUser,
      targetUser
    );

    sendFrameToSocket(
      socket,
      buildEnvelope({
        type: 'ack',
        from: 'server',
        to: currentUser,
        body: JSON.stringify({
          action: 'member_added',
          room: envelope.room,
          username: targetUser
        }),
        meta: {
          action: 'member_added',
          room: envelope.room
        }
      }),
      currentProto
    );

    // Update all current group members.
    broadcastGroupUpdates(envelope.room, currentUser);

  } catch (error) {
    sendFeatureError(error, 'ERR_ADD_GROUP_MEMBER');
  }

  return;
}

        // 2b. REMOVE GROUP MEMBER
if (envelope.type === 'remove_group_member') {
  try {
    const targetUser = resolveCanonicalUsername(envelope.to);
    const removed = removeGroupMember(
      envelope.room,
      currentUser,
      targetUser
    );

    if (!removed) {
      throw new Error(`User "${targetUser}" is not a member of this group`);
    }

    sendFrameToSocket(
      socket,
      buildEnvelope({
        type: 'ack',
        from: 'server',
        to: currentUser,
        body: JSON.stringify({
          action: 'member_removed',
          room: envelope.room,
          username: targetUser
        }),
        meta: {
          action: 'member_removed',
          room: envelope.room,
          username: targetUser
        }
      }),
      currentProto
    );

    // Update all remaining group members and notify the removed user.
    broadcastGroupUpdates(envelope.room, currentUser);
    sendGroupListToUser(targetUser);

  } catch (error) {
    sendFeatureError(error, 'ERR_REMOVE_GROUP_MEMBER');
  }

  return;
}


        // 3. LIST USER GROUPS
        if (envelope.type === 'list_groups') {
          try {
            const groups = getUserGroups(currentUser);

            sendFrameToSocket(
              socket,
              buildEnvelope({
                type: 'room_list',
                from: 'server',
                to: currentUser,
                body: JSON.stringify(groups),
                meta: {
                  count: groups.length
                }
              }),
              currentProto
            );
          } catch (error) {
            sendFeatureError(error, 'ERR_LIST_GROUPS');
          }

          return;
        }

        // 4. JOIN GROUP ROOM
        if (envelope.type === 'join_room') {
          try {
            // This also verifies that the requester is a member.
            const group = getGroupMembers(
              envelope.room,
              currentUser
            );

            sendFrameToSocket(
              socket,
              buildEnvelope({
                type: 'room_list',
                from: 'server',
                to: currentUser,
                body: JSON.stringify(group),
                meta: {
                  action: 'joined_room',
                  room: envelope.room
                }
              }),
              currentProto
            );
          } catch (error) {
            sendFeatureError(error, 'ERR_JOIN_GROUP');
          }

          return;
        }

        // 5. LEAVE GROUP ROOM VIEW
        if (envelope.type === 'leave_room') {
          try {
            if (!isGroupMember(envelope.room, currentUser)) {
              throw new Error('You are not a member of this group');
            }

            sendFrameToSocket(
              socket,
              buildEnvelope({
                type: 'ack',
                from: 'server',
                to: currentUser,
                body: JSON.stringify({
                  action: 'left_room_view',
                  room: envelope.room
                }),
                meta: {
                  action: 'left_room_view',
                  room: envelope.room
                }
              }),
              currentProto
            );
          } catch (error) {
            sendFeatureError(error, 'ERR_LEAVE_GROUP');
          }

          return;
        }

        // 6. GROUP MESSAGE
        if (envelope.type === 'group_msg') {
          try {
            const outgoing = buildEnvelope(
              {
                ...envelope,
                type: 'group_msg',
                from: currentUser,
                seq: registry.nextSequence()
              },
              currentUser
            );

            // Check group membership and save the message first.
            const stored = saveGroupMessage(
              outgoing,
              protocol
            );

            const group = getGroupMembers(
              envelope.room,
              currentUser
            );

            let deliveredCount = 0;
            let queuedCount = 0;

            if (stored.duplicate) {
              // Update the existing duplicate metrics.
              for (const member of group.members) {
                if (member.username !== currentUser) {
                  deduplicator.checkAndRecord(
                    outgoing.id,
                    member.username
                  );
                }
              }
            } else {
              // Send the message to every other group member.
              for (const member of group.members) {
                if (member.username === currentUser) continue;

                const result = sendFrameToUser(
                  member.username,
                  outgoing
                );

                if (result.delivered) {
                  deliveredCount += 1;

                  markMessageDelivered(
                    outgoing.id,
                    member.username
                  );
                } else if (result.queued) {
                  queuedCount += 1;
                }
              }
            }

            // Tell the sender what happened.
            sendFrameToSocket(
              socket,
              buildEnvelope({
                type: 'ack',
                from: 'server',
                to: currentUser,
                body: JSON.stringify({
                  id: outgoing.id,
                  room: envelope.room,
                  deliveredCount,
                  queuedCount,
                  duplicate: stored.duplicate
                }),
                meta: {
                  msgId: outgoing.id,
                  room: envelope.room,
                  deliveredCount,
                  queuedCount,
                  duplicate: stored.duplicate
                }
              }),
              currentProto
            );
          } catch (error) {
            sendFeatureError(error, 'ERR_GROUP_MESSAGE');
          }

          return;
        }

        // 7. CONVERSATION HISTORY
        if (envelope.type === 'history_req') {
          try {
            const requestedLimit = envelope.meta?.limit;
            const limit = Number.isInteger(requestedLimit)
              ? requestedLimit
              : 100;

            let messages;
            let scope;
            let peer = null;
            let room = null;

            if (envelope.room) {
              // Group history requires group membership.
              room = envelope.room;

              messages = getGroupHistory(
                room,
                currentUser,
                limit
              );

              scope = 'group';
            } else if (envelope.to) {
              // Private conversation history.
              peer = envelope.to;

              messages = getPrivateHistory(
                currentUser,
                peer,
                limit
              );

              scope = 'private';
            } else if (envelope.meta?.scope === 'all_private') {
              // Full private inbox history for cross-device login sync.
              messages = getAllPrivateHistory(currentUser, limit);
              scope = 'all_private';
            } else {
              throw new Error(
                'History request requires a peer or group ID'
              );
            }

            sendFrameToSocket(
              socket,
              buildEnvelope({
                type: 'history_res',
                from: 'server',
                to: currentUser,
                body: JSON.stringify(messages),
                meta: {
                  scope,
                  peer,
                  room,
                  count: messages.length
                }
              }),
              currentProto
            );
          } catch (error) {
            sendFeatureError(error, 'ERR_HISTORY_REQUEST');
          }

          return;
        }
     
if (envelope.type === 'msg' && envelope.to) {
  const canonicalRecipient = resolveCanonicalUsername(envelope.to);
  const outgoing = buildEnvelope(
    {
      ...envelope,
      from: currentUser,
      to: canonicalRecipient,
      seq: registry.nextSequence()
    },
    currentUser
  );

  let stored;

  try {
    // Save the message before acknowledging acceptance.
    stored = savePrivateMessage(outgoing, protocol);
  } catch (storageError) {
    sendFrameToSocket(
      socket,
      buildEnvelope({
        type: 'error',
        from: 'server',
        to: currentUser,
        body: 'Message could not be saved',
        meta: { code: 'ERR_MESSAGE_STORAGE' }
      }),
      currentProto
    );
    return;
  }

  let result;

 if (stored.duplicate) {
  // Record the duplicate in the existing server metrics.
  deduplicator.checkAndRecord(outgoing.id, canonicalRecipient);

  result = {
    delivered: false,
    queued: false,
    duplicate: true
  };

  } else {
    result = sendFrameToUser(canonicalRecipient, outgoing);

    // Update the database if the recipient is online.
    if (result.delivered) {
      markMessageDelivered(outgoing.id, canonicalRecipient);
    }
  }

  // Acknowledge the sender.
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
    }),
    currentProto
  );

  return;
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
    console.log(`Metrics Dashboard: http://localhost:${DEFAULT_PORT}/dashboard`);
    for (const ip of ips) {
      console.log(`LAN URL: http://${ip}:${DEFAULT_PORT}`);
    }
  });
}

module.exports = { createChatServer, getLocalLanAddresses };