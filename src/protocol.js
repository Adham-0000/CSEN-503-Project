const crypto = require('crypto');

const SUPPORTED_PROTOCOLS = new Set(['json', 'pipe']);

function normalizeProtocol(proto) {
  if (typeof proto === 'string') {
    const lower = proto.toLowerCase().trim();
    if (SUPPORTED_PROTOCOLS.has(lower)) {
      return lower;
    }
  }
  return 'json';
}

function encodePipeField(value) {
  return encodeURIComponent(String(value ?? ''));
}

function decodePipeField(value) {
  try {
    return decodeURIComponent(String(value ?? ''));
  } catch {
    return String(value ?? '');
  }
}

function buildEnvelope(raw, fallbackSender = null) {
  const type = typeof raw.type === 'string' && raw.type.trim() ? raw.type.trim() : 'msg';
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : crypto.randomUUID();
  const from = typeof raw.from === 'string' && raw.from.trim() ? raw.from.trim() : fallbackSender;
  const to = typeof raw.to === 'string' && raw.to.trim() ? raw.to.trim() : null;
  const room = typeof raw.room === 'string' && raw.room.trim() ? raw.room.trim() : null;
  const ts = typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : Date.now();
  const body = raw.body !== undefined ? String(raw.body) : '';
  const meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};

  return {
    type,
    id,
    from,
    to,
    room,
    ts,
    body,
    meta
  };
}

function encodeJsonFrame(envelope) {
  return JSON.stringify(envelope);
}

function decodeJsonFrame(rawText, fallbackSender = null) {
  const parsed = JSON.parse(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JSON message envelope');
  }
  return buildEnvelope(parsed, fallbackSender);
}

function encodePipeFrame(envelope) {
  const fields = [
    'MSG',
    encodePipeField(envelope.type || 'msg'),
    encodePipeField(envelope.id || ''),
    encodePipeField(envelope.from || ''),
    encodePipeField(envelope.to || ''),
    encodePipeField(envelope.room || ''),
    encodePipeField(String(envelope.ts ?? Date.now())),
    encodePipeField(envelope.body ?? '')
  ];
  return fields.join('|');
}

function decodePipeFrame(rawText, fallbackSender = null) {
  const parts = String(rawText).split('|');
  if (parts.length < 8 || parts[0] !== 'MSG') {
    throw new Error('Invalid pipe-delimited frame');
  }

  const type = decodePipeField(parts[1]);
  const id = decodePipeField(parts[2]);
  const from = decodePipeField(parts[3]);
  const to = decodePipeField(parts[4]);
  const room = decodePipeField(parts[5]);
  const tsNum = Number(decodePipeField(parts[6]));
  const body = decodePipeField(parts.slice(7).join('|'));

  return buildEnvelope(
    {
      type,
      id,
      from,
      to: to || null,
      room: room || null,
      ts: Number.isFinite(tsNum) ? tsNum : Date.now(),
      body
    },
    fallbackSender
  );
}

function decodeIncomingFrame(rawBufferOrString, fallbackSender = null, preferredProtocol = null) {
  const text = Buffer.isBuffer(rawBufferOrString)
    ? rawBufferOrString.toString('utf8').trim()
    : String(rawBufferOrString).trim();

  if (!text) {
    throw new Error('Empty frame');
  }

  if (text.startsWith('MSG|')) {
    return {
      protocol: 'pipe',
      envelope: decodePipeFrame(text, fallbackSender),
      byteLength: Buffer.byteLength(text, 'utf8')
    };
  }

  if (text.startsWith('{')) {
    return {
      protocol: 'json',
      envelope: decodeJsonFrame(text, fallbackSender),
      byteLength: Buffer.byteLength(text, 'utf8')
    };
  }

  const activeProto = preferredProtocol ? normalizeProtocol(preferredProtocol) : 'json';
  if (activeProto === 'pipe') {
    return {
      protocol: 'pipe',
      envelope: decodePipeFrame(text, fallbackSender),
      byteLength: Buffer.byteLength(text, 'utf8')
    };
  }

  return {
    protocol: 'json',
    envelope: decodeJsonFrame(text, fallbackSender),
    byteLength: Buffer.byteLength(text, 'utf8')
  };
}

function encodeOutgoingFrame(envelope, protocol = 'json') {
  const normalized = normalizeProtocol(protocol);
  const encoded = normalized === 'pipe' ? encodePipeFrame(envelope) : encodeJsonFrame(envelope);
  return {
    protocol: normalized,
    frame: encoded,
    byteLength: Buffer.byteLength(encoded, 'utf8')
  };
}

module.exports = {
  SUPPORTED_PROTOCOLS,
  normalizeProtocol,
  buildEnvelope,
  encodeJsonFrame,
  decodeJsonFrame,
  encodePipeFrame,
  decodePipeFrame,
  decodeIncomingFrame,
  encodeOutgoingFrame
};