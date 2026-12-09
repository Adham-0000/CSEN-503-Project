const crypto = require('crypto');

/**
 * Protocol version identifier embedded in canonical envelopes.
 */
const PROTOCOL_VERSION = 1;

/**
 * Supported application-layer wire protocols.
 * - json: Human-readable, self-describing JSON object frames.
 * - pipe: Compact custom pipe-delimited frames (MSG|type|id|from|to|room|ts|body[|seq[|meta]]).
 */
const SUPPORTED_PROTOCOLS = new Set(['json', 'pipe', 'binary']);

/**
 * Allowed application-layer message types.
 */
const VALID_MESSAGE_TYPES = new Set([
  'auth',
  'register',
  'auth_ok',
  'msg',
  'group_msg',
  'create_group',
  'add_group_member',
  'remove_group_member',
  'list_groups',
  'join_room',
  'leave_room',
  'room_list',
  'history_req',
  'history_res',
  'ack',
  'presence',
  'set_protocol',
  'protocol_ack',
  'ping',
  'pong',
  'sync',
  'error'
]);

/**
 * Guardrail limits for frame encapsulation and validation.
 */
const LIMITS = {
  MAX_BODY_BYTES: 16 * 1024, // 16 KB max message body
  MAX_FRAME_BYTES: 32 * 1024, // 32 KB max raw wire frame
  MAX_ID_LENGTH: 128,
  MAX_USER_ID_LENGTH: 64,
  MAX_ROOM_ID_LENGTH: 64
};

/**
 * Structured error thrown when a frame fails parsing or validation.
 */
class ProtocolError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Checks whether a protocol name is explicitly supported.
 */
function isSupportedProtocol(proto) {
  return typeof proto === 'string' && SUPPORTED_PROTOCOLS.has(proto.toLowerCase().trim());
}

/**
 * Normalizes a protocol name, falling back to 'json' if invalid or omitted.
 */
function normalizeProtocol(proto) {
  if (isSupportedProtocol(proto)) {
    return proto.toLowerCase().trim();
  }
  return 'json';
}

/**
 * Generates a unique, traceable message ID using cryptographically strong randomness.
 */
function generateMessageId() {
  return crypto.randomUUID();
}

/**
 * Builds a canonical application-layer message envelope.
 * Preserves sequence numbers (`seq`) and metadata (`meta`) across protocols.
 */
function buildEnvelope(raw = {}, fallbackSender = null) {
  const input = raw && typeof raw === 'object' ? raw : {};

  const type =
    typeof input.type === 'string' && input.type.trim() ? input.type.trim().toLowerCase() : 'msg';
  const id =
    typeof input.id === 'string' && input.id.trim() ? input.id.trim() : generateMessageId();
  const from =
    typeof input.from === 'string' && input.from.trim() ? input.from.trim() : fallbackSender;
  const to = typeof input.to === 'string' && input.to.trim() ? input.to.trim() : null;
  const room = typeof input.room === 'string' && input.room.trim() ? input.room.trim() : null;
  const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : Date.now();
  const seq =
    typeof input.seq === 'number' && Number.isInteger(input.seq) && input.seq >= 0
      ? input.seq
      : null;
  const body = input.body !== undefined && input.body !== null ? String(input.body) : '';
  const meta =
    input.meta && typeof input.meta === 'object' && !Array.isArray(input.meta)
      ? { ...input.meta }
      : {};

  const envelope = {
    v: PROTOCOL_VERSION,
    type,
    id,
    from: from || null,
    to,
    room,
    ts,
    body,
    meta
  };

  if (seq !== null) {
    envelope.seq = seq;
  }

  return envelope;
}

module.exports = {
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOLS,
  VALID_MESSAGE_TYPES,
  LIMITS,
  ProtocolError,
  isSupportedProtocol,
  normalizeProtocol,
  generateMessageId,
  buildEnvelope
};
