const crypto = require('crypto');

class ConnectionRegistry {
  constructor(maxSeenIds = 5000) {
    this.userSockets = new Map();
    this.socketToUser = new Map();
    this.offlineQueues = new Map();
    this.seenMessageIds = new Set();
    this.seenOrder = [];
    this.maxSeenIds = maxSeenIds;
    this.seqCounter = 0;
  }

  generateMessageId() {
    return crypto.randomUUID();
  }

  nextSequence() {
    this.seqCounter += 1;
    return this.seqCounter;
  }

  hasSeenMessage(msgId) {
    if (!msgId) return false;
    return this.seenMessageIds.has(msgId);
  }

  markMessageSeen(msgId) {
    if (!msgId || this.seenMessageIds.has(msgId)) return;
    this.seenMessageIds.add(msgId);
    this.seenOrder.push(msgId);

    while (this.seenOrder.length > this.maxSeenIds) {
      const oldest = this.seenOrder.shift();
      this.seenMessageIds.delete(oldest);
    }
  }

  bindUserSocket(userId, socket) {
    if (!this.userSockets.has(userId)) {
      this.userSockets.set(userId, new Set());
    }
    this.userSockets.get(userId).add(socket);
    this.socketToUser.set(socket, userId);

    if (!this.offlineQueues.has(userId)) {
      this.offlineQueues.set(userId, []);
    }
  }

  unbindSocket(socket) {
    const userId = this.socketToUser.get(socket);
    if (!userId) return null;

    this.socketToUser.delete(socket);
    const sockets = this.userSockets.get(userId);
    if (sockets) {
      sockets.delete(socket);
      if (sockets.size === 0) {
        this.userSockets.delete(userId);
      }
    }
    return userId;
  }

  getUserIdBySocket(socket) {
    return this.socketToUser.get(socket) || null;
  }

  getSocketsForUser(userId) {
    const sockets = this.userSockets.get(userId);
    if (!sockets) return [];
    return Array.from(sockets).filter((s) => s.readyState === 1);
  }

  isUserOnline(userId) {
    return this.getSocketsForUser(userId).length > 0;
  }

  getOnlineUsers() {
    const online = [];
    for (const [userId, sockets] of this.userSockets.entries()) {
      const openCount = Array.from(sockets).filter((s) => s.readyState === 1).length;
      if (openCount > 0) {
        online.push(userId);
      }
    }
    return online;
  }

  enqueueOfflineMessage(targetUserId, messageEnvelope) {
    if (!this.offlineQueues.has(targetUserId)) {
      this.offlineQueues.set(targetUserId, []);
    }
    const queue = this.offlineQueues.get(targetUserId);
    queue.push({
      ...messageEnvelope,
      seq: messageEnvelope.seq ?? this.nextSequence(),
      queuedAt: Date.now()
    });
    return queue.length;
  }

  flushOfflineQueue(targetUserId) {
    const queue = this.offlineQueues.get(targetUserId);
    if (!queue || queue.length === 0) return [];
    const pending = [...queue];
    this.offlineQueues.set(targetUserId, []);
    return pending;
  }

  getOfflineQueueLength(targetUserId) {
    const queue = this.offlineQueues.get(targetUserId);
    return queue ? queue.length : 0;
  }
}

module.exports = { ConnectionRegistry };