
const { db } = require('./database');

// Only allow known communication protocols.
function validateProtocol(protocol) {
  const allowed = ['json', 'pipe', 'binary'];

  if (!allowed.includes(protocol)) {
    throw new Error('Unsupported message protocol');
  }
}

// Validate common message information.
function validateMessage(envelope) {
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Invalid message');
  }

  if (
    typeof envelope.id !== 'string' ||
    !envelope.id.trim() ||
    envelope.id.length > 128
  ) {
    throw new Error('Invalid message ID');
  }

  if (
    typeof envelope.from !== 'string' ||
    typeof envelope.body !== 'string' ||
    !envelope.from.trim()
  ) {
    throw new Error('Invalid sender or message body');
  }

  if (Buffer.byteLength(envelope.body, 'utf8') > 16384) {
    throw new Error('Message is too large');
  }

  return {
    id: envelope.id,
    sender: envelope.from,
    body: envelope.body,
    timestamp:
      Number.isFinite(envelope.ts) && envelope.ts > 0
        ? envelope.ts
        : Date.now(),
    sequence:
      Number.isInteger(envelope.seq) && envelope.seq >= 0
        ? envelope.seq
        : null
  };
}

// Store a message in the database.
const insertMessage = db.prepare(`
  INSERT OR IGNORE INTO messages (
    message_id,
    kind,
    sender,
    recipient,
    group_id,
    body,
    created_at,
    seq,
    protocol
  )
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const insertDelivery = db.prepare(`
  INSERT OR IGNORE INTO message_deliveries (
    message_id,
    recipient,
    status,
    queued_at
  )
  VALUES (?, ?, 'pending', ?)
`);

// Save a private message.
function savePrivateMessage(envelope, protocol = 'json') {
  const message = validateMessage(envelope);
  validateProtocol(protocol);

  const recipient = envelope.to;

  if (
    typeof recipient !== 'string' ||
    !recipient.trim() ||
    recipient === message.sender
  ) {
    throw new Error('Invalid private message recipient');
  }

  return db.transaction(() => {
    const result = insertMessage.run(
      message.id,
      'private',
      message.sender,
      recipient,
      null,
      message.body,
      message.timestamp,
      message.sequence,
      protocol
    );

    if (result.changes === 0) {
      return {
        saved: false,
        duplicate: true
      };
    }

    insertDelivery.run(
      message.id,
      recipient,
      Date.now()
    );

    return {
      saved: true,
      duplicate: false
    };
  })();
}

// Save a group message and create delivery records
// for every group member except the sender.
function saveGroupMessage(envelope, protocol = 'json') {
  const message = validateMessage(envelope);
  validateProtocol(protocol);

  const groupId = envelope.room;

  if (typeof groupId !== 'string' || !groupId.trim()) {
    throw new Error('Group ID is required');
  }

  return db.transaction(() => {
    const isMember = db.prepare(`
      SELECT 1
      FROM group_members
      WHERE group_id = ? AND username = ?
    `).get(groupId, message.sender);

    if (!isMember) {
      throw new Error('Sender is not a member of this group');
    }

    const result = insertMessage.run(
      message.id,
      'group',
      message.sender,
      null,
      groupId,
      message.body,
      message.timestamp,
      message.sequence,
      protocol
    );

    if (result.changes === 0) {
      return {
        saved: false,
        duplicate: true,
        recipients: 0
      };
    }

    const members = db.prepare(`
      SELECT username
      FROM group_members
      WHERE group_id = ? AND username != ?
    `).all(groupId, message.sender);

    const now = Date.now();

    for (const member of members) {
      insertDelivery.run(
        message.id,
        member.username,
        now
      );
    }

    return {
      saved: true,
      duplicate: false,
      recipients: members.length
    };
  })();
}

// Convert a database record into the project's
// existing canonical message envelope.
function rowToEnvelope(row) {
  return {
    v: 1,
    type: row.kind === 'group' ? 'group_msg' : 'msg',
    id: row.message_id,
    from: row.sender,
    to: row.recipient || null,
    room: row.group_id || null,
    ts: row.created_at,
    seq: row.seq,
    body: row.body,
    meta: {}
  };
}

function validateLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1) {
    return 100;
  }

  return Math.min(limit, 500);
}

// Retrieve a private conversation.
function getPrivateHistory(username, peer, limit = 100) {
  const safeLimit = validateLimit(limit);

  const rows = db.prepare(`
    SELECT *
    FROM messages
    WHERE kind = 'private'
      AND (
        (sender = ? AND recipient = ?)
        OR
        (sender = ? AND recipient = ?)
      )
    ORDER BY created_at ASC, seq ASC, message_id ASC
    LIMIT ?
  `).all(username, peer, peer, username, safeLimit);

  return rows.map(rowToEnvelope);
}

// Retrieve all private messages involving a user (for cross-device inbox sync).
function getAllPrivateHistory(username, limit = 500) {
  const safeLimit = validateLimit(limit);

  const rows = db.prepare(`
    SELECT *
    FROM (
      SELECT *
      FROM messages
      WHERE kind = 'private'
        AND (sender = ? OR recipient = ?)
      ORDER BY created_at DESC, seq DESC, message_id DESC
      LIMIT ?
    )
    ORDER BY created_at ASC, seq ASC, message_id ASC
  `).all(username, username, safeLimit);

  return rows.map(rowToEnvelope);
}

// Retrieve group history.
// Only actual group members can access it.
function getGroupHistory(groupId, username, limit = 100) {
  const safeLimit = validateLimit(limit);

  const membership = db.prepare(`
    SELECT 1
    FROM group_members
    WHERE group_id = ? AND username = ?
  `).get(groupId, username);

  if (!membership) {
    throw new Error('You are not a member of this group');
  }

  const rows = db.prepare(`
    SELECT *
    FROM messages
    WHERE kind = 'group' AND group_id = ?
    ORDER BY created_at ASC, seq ASC, message_id ASC
    LIMIT ?
  `).all(groupId, safeLimit);

  return rows.map(rowToEnvelope);
}

// Retrieve messages waiting for a user.
function getPendingDeliveries(username, limit = 100) {
  const safeLimit = validateLimit(limit);

  const rows = db.prepare(`
    SELECT m.*
    FROM message_deliveries d
    JOIN messages m ON m.message_id = d.message_id
    WHERE d.recipient = ?
      AND d.status = 'pending'
    ORDER BY d.queued_at ASC, m.message_id ASC
    LIMIT ?
  `).all(username, safeLimit);

  return rows.map(rowToEnvelope);
}

// Mark a message as delivered.
function markMessageDelivered(messageId, recipient) {
  const result = db.prepare(`
    UPDATE message_deliveries
    SET status = 'delivered',
        delivered_at = ?
    WHERE message_id = ?
      AND recipient = ?
      AND status = 'pending'
  `).run(Date.now(), messageId, recipient);

  return result.changes > 0;
}

module.exports = {
  savePrivateMessage,
  saveGroupMessage,
  getPrivateHistory,
  getAllPrivateHistory,
  getGroupHistory,
  getPendingDeliveries,
  markMessageDelivered
};
