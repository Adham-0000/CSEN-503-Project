const {
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOLS,
  VALID_MESSAGE_TYPES,
  LIMITS,
  ProtocolError,
  isSupportedProtocol,
  normalizeProtocol,
  generateMessageId,
  buildEnvelope
} = require('./envelope');
const {
  isValidIdentifier,
  isValidMessageId,
  validateEnvelope,
  assertValidEnvelope
} = require('./validator');
const { encodeJsonFrame, decodeJsonFrame } = require('./jsonProtocol');
const {
  PIPE_MAGIC,
  encodePipeField,
  decodePipeField,
  encodePipeFrame,
  decodePipeFrame
} = require('./pipeProtocol');
const {
  BINARY_MAGIC_0,
  BINARY_MAGIC_1,
  TYPE_TO_OPCODE,
  OPCODE_TO_TYPE,
  isBinaryFrame,
  encodeBinaryFrame,
  decodeBinaryFrame,
  formatHexDump
} = require('./binaryProtocol');
const { crc32, formatCrcHex } = require('./crc32');
const { MessageDeduplicator } = require('./dedup');
const { ProtocolTelemetry, compareEnvelope } = require('./comparison');

/**
 * Auto-detects protocol ('binary', 'pipe', or 'json') and decodes an incoming
 * WebSocket frame (Buffer or string) into a canonical envelope with timing and byte metrics.
 */
function decodeIncomingFrame(rawBufferOrString, fallbackSender = null, preferredProtocol = null) {
  const startNs = process.hrtime.bigint();

  // Fast path: Binary frame detected via magic bytes 0x43 0x53 ('CS')
  if (Buffer.isBuffer(rawBufferOrString) && isBinaryFrame(rawBufferOrString)) {
    const envelope = decodeBinaryFrame(rawBufferOrString, fallbackSender);
    const decodeMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    return {
      protocol: 'binary',
      envelope,
      byteLength: rawBufferOrString.length,
      decodeMs: Math.round(decodeMs * 10000) / 10000
    };
  }

  const text = Buffer.isBuffer(rawBufferOrString)
    ? rawBufferOrString.toString('utf8').trim()
    : String(rawBufferOrString ?? '').trim();

  if (!text) {
    throw new ProtocolError('ERR_EMPTY_FRAME', 'Received empty WebSocket frame');
  }

  let protocol;
  let envelope;

  if (text.startsWith(`${PIPE_MAGIC}|`)) {
    protocol = 'pipe';
    envelope = decodePipeFrame(text, fallbackSender);
  } else if (text.startsWith('{')) {
    protocol = 'json';
    envelope = decodeJsonFrame(text, fallbackSender);
  } else {
    const activeProto = preferredProtocol ? normalizeProtocol(preferredProtocol) : 'json';
    protocol = activeProto;
    if (activeProto === 'binary' && Buffer.isBuffer(rawBufferOrString)) {
      envelope = decodeBinaryFrame(rawBufferOrString, fallbackSender);
    } else if (activeProto === 'pipe') {
      envelope = decodePipeFrame(text, fallbackSender);
    } else {
      envelope = decodeJsonFrame(text, fallbackSender);
    }
  }

  const decodeMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  const byteLength = Buffer.isBuffer(rawBufferOrString)
    ? rawBufferOrString.length
    : Buffer.byteLength(text, 'utf8');

  return {
    protocol,
    envelope,
    byteLength,
    decodeMs: Math.round(decodeMs * 10000) / 10000
  };
}

/**
 * Encodes a canonical envelope using the selected protocol ('json', 'pipe', or 'binary')
 * and returns the encoded wire frame (string or Buffer) plus byte-length and timing metrics.
 */
function encodeOutgoingFrame(envelope, protocol = 'json') {
  const startNs = process.hrtime.bigint();
  const normalized = normalizeProtocol(protocol);

  let frame;
  let byteLength;
  if (normalized === 'binary') {
    frame = encodeBinaryFrame(envelope);
    byteLength = frame.length;
  } else if (normalized === 'pipe') {
    frame = encodePipeFrame(envelope);
    byteLength = Buffer.byteLength(frame, 'utf8');
  } else {
    frame = encodeJsonFrame(envelope);
    byteLength = Buffer.byteLength(frame, 'utf8');
  }

  const encodeMs = Number(process.hrtime.bigint() - startNs) / 1e6;

  return {
    protocol: normalized,
    frame,
    byteLength,
    encodeMs: Math.round(encodeMs * 10000) / 10000
  };
}

module.exports = {
  // Constants & errors
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOLS,
  VALID_MESSAGE_TYPES,
  LIMITS,
  PIPE_MAGIC,
  BINARY_MAGIC_0,
  BINARY_MAGIC_1,
  TYPE_TO_OPCODE,
  OPCODE_TO_TYPE,
  ProtocolError,

  // Protocol helpers
  isSupportedProtocol,
  normalizeProtocol,
  generateMessageId,
  buildEnvelope,
  crc32,
  formatCrcHex,

  // Validation helpers
  isValidIdentifier,
  isValidMessageId,
  validateEnvelope,
  assertValidEnvelope,

  // Protocol 1 (JSON), Protocol 2 (Pipe), Protocol 3 (Binary)
  encodeJsonFrame,
  decodeJsonFrame,
  encodePipeField,
  decodePipeField,
  encodePipeFrame,
  decodePipeFrame,
  isBinaryFrame,
  encodeBinaryFrame,
  decodeBinaryFrame,
  formatHexDump,

  // Unified framing hooks
  decodeIncomingFrame,
  encodeOutgoingFrame,

  // Deduplication & Comparison hooks
  MessageDeduplicator,
  ProtocolTelemetry,
  compareEnvelope
};
