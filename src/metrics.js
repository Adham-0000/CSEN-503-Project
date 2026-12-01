class MetricsTracker {
  constructor() {
    this.activeConnections = 0;
    this.totalConnections = 0;
    this.totalDisconnections = 0;
    this.messagesRouted = 0;
    this.bytesTransferred = 0;
    this.startTime = Date.now();
    this.recentEvents = [];   }

  onConnect() {
    this.activeConnections += 1;
    this.totalConnections += 1;
  }

  onDisconnect() {
    this.activeConnections = Math.max(0, this.activeConnections - 1);
    this.totalDisconnections += 1;
  }

  recordTraffic(bytes, isMessage = true) {
    const now = Date.now();
    this.bytesTransferred += bytes;
    if (isMessage) {
      this.messagesRouted += 1;
    }
    this.recentEvents.push({ ts: now, bytes, isMessage });
    this.pruneOldEvents(now);
  }

  pruneOldEvents(now = Date.now()) {
    const windowMs = 5000; 
    while (this.recentEvents.length > 0 && now - this.recentEvents[0].ts > windowMs) {
      this.recentEvents.shift();
    }
  }

  getSnapshot() {
    const now = Date.now();
    this.pruneOldEvents(now);
    const windowSec = 5;

    let recentMsgs = 0;
    let recentBytes = 0;
    for (const ev of this.recentEvents) {
      recentBytes += ev.bytes;
      if (ev.isMessage) recentMsgs += 1;
    }

    return {
      uptimeSec: Math.floor((now - this.startTime) / 1000),
      activeConnections: this.activeConnections,
      totalConnections: this.totalConnections,
      totalDisconnections: this.totalDisconnections,
      messagesRouted: this.messagesRouted,
      bytesTransferred: this.bytesTransferred,
      msgPerSec: Number((recentMsgs / windowSec).toFixed(2)),
      bytesPerSec: Number((recentBytes / windowSec).toFixed(2))
    };
  }
}

module.exports = { MetricsTracker };