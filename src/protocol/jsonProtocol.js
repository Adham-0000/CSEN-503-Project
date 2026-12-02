const { buildEnvelope, ProtocolError, LIMITS } = require('./envelope');

/**
 * Protocol 1: JSON Application-Layer Wire Protocol
 *
 * Wire format: UTF-8 JSON object string.
 * Example:
 * {"v":1,"type":"msg","id":"...","from":"phone1","to":"phone2","room":null,"ts":1730000000000,"body":"Hello!","meta":{},"seq":4}
 */

/**
 * Serializes a canonical envelope into a JSON wire frame.
 */
function encodeJsonFrame(envelope) {
  const canonical =
    envelope && envelope.v === 1 && typeof envelope.type === 'string' && typeof envelope.id === 'string'
      ? envelope
      : buildEnvelope(envelope, envelope?.from ?? null);
  return JSON.stringify(canonical);
}

/**
 * Parses a JSON wire frame into a canonical envelope.
 */
function decodeJsonFrame(rawText, fallbackSender = null) {
  const text = typeof rawText === 'string' ? rawText : String(rawText ?? '');
  if (text.length > LIMITS.MAX_FRAME_BYTES / 4 && Buffer.byteLength(text, 'utf8') > LIMITS.MAX_FRAME_BYTES) {
    throw new ProtocolError('ERR_FRAME_TOO_LARGE', `JSON frame exceeds ${LIMITS.MAX_FRAME_BYTES} bytes`);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ProtocolError('ERR_JSON_SYNTAX', `Invalid JSON syntax: ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProtocolError('ERR_INVALID_OBJECT', 'JSON frame must decode to a plain object');
  }

  return buildEnvelope(parsed, fallbackSender);
}

module.exports = {
  encodeJsonFrame,
  decodeJsonFrame
};
