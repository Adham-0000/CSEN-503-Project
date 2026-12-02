const { buildEnvelope, ProtocolError, LIMITS } = require('./envelope');

/**
 * Protocol 2: Pipe-Delimited Application-Layer Wire Protocol
 *
 * Wire format (8 required fields + 2 optional trailing fields):
 *   MSG|<type>|<id>|<from>|<to>|<room>|<ts>|<body>[|<seq>[|<meta>]]
 *
 * Escaping strategy:
 *   Only delimiter-sensitive characters (`%`, `|`, `\n`, `\r`) are percent-encoded.
 *   Unlike full `encodeURIComponent`, spaces and UTF-8 characters remain 1-byte/native,
 *   keeping pipe frames consistently ~30-45% smaller than equivalent JSON frames while
 *   remaining 100% compatible with `decodeURIComponent` on legacy clients.
 */

const PIPE_MAGIC = 'MSG';
const NEEDS_ENCODE_RE = /[%\|\r\n]/;
const ENCODE_CHAR_RE = /[%\|\r\n]/g;
const ENCODE_MAP = {
  '%': '%25',
  '|': '%7C',
  '\r': '%0D',
  '\n': '%0A'
};

/**
 * Fast minimal percent-escaping for pipe-delimited fields.
 * Zero-allocation fast path when no delimiter characters are present.
 */
function encodePipeField(value) {
  if (value === null || value === undefined || value === '') return '';
  const str = typeof value === 'string' ? value : String(value);
  if (!NEEDS_ENCODE_RE.test(str)) return str;
  return str.replace(ENCODE_CHAR_RE, (ch) => ENCODE_MAP[ch]);
}

/**
 * Fast decoder supporting both minimal-escaped and full `encodeURIComponent` pipe fields.
 * Zero-allocation fast path when no `%` escape sequences are present.
 */
function decodePipeField(value) {
  if (!value) return '';
  const str = typeof value === 'string' ? value : String(value);
  if (str.indexOf('%') === -1) return str;
  try {
    return decodeURIComponent(str);
  } catch {
    return str
      .replace(/%0A/gi, '\n')
      .replace(/%0D/gi, '\r')
      .replace(/%7C/gi, '|')
      .replace(/%25/g, '%');
  }
}

/**
 * Serializes a canonical envelope into a compact pipe-delimited wire frame.
 * Omits trailing `seq` and `meta` segments when unused to minimize payload size.
 */
function encodePipeFrame(envelope) {
  const canonical =
    envelope && envelope.v === 1 && typeof envelope.type === 'string' && typeof envelope.id === 'string'
      ? envelope
      : buildEnvelope(envelope, envelope?.from ?? null);

  let frame =
    PIPE_MAGIC +
    '|' +
    encodePipeField(canonical.type || 'msg') +
    '|' +
    encodePipeField(canonical.id || '') +
    '|' +
    encodePipeField(canonical.from || '') +
    '|' +
    encodePipeField(canonical.to || '') +
    '|' +
    encodePipeField(canonical.room || '') +
    '|' +
    String(canonical.ts ?? Date.now()) +
    '|' +
    encodePipeField(canonical.body ?? '');

  const hasSeq = canonical.seq !== undefined && canonical.seq !== null;
  const meta = canonical.meta;
  let hasMeta = false;
  if (meta && typeof meta === 'object') {
    for (const _ in meta) {
      hasMeta = true;
      break;
    }
  }

  if (hasSeq || hasMeta) {
    frame += '|' + (hasSeq ? String(canonical.seq) : '');
  }

  if (hasMeta) {
    frame += '|' + encodePipeField(JSON.stringify(meta));
  }

  return frame;
}

/**
 * Parses a pipe-delimited wire frame into a canonical envelope.
 * Supports both 8-field legacy frames and 9/10-field frames with `seq` and `meta`.
 */
function decodePipeFrame(rawText, fallbackSender = null) {
  const text = String(rawText ?? '');
  if (Buffer.byteLength(text, 'utf8') > LIMITS.MAX_FRAME_BYTES) {
    throw new ProtocolError('ERR_FRAME_TOO_LARGE', `Pipe frame exceeds ${LIMITS.MAX_FRAME_BYTES} bytes`);
  }

  const parts = text.split('|');
  if (parts[0] !== PIPE_MAGIC) {
    throw new ProtocolError('ERR_PIPE_HEADER', `Pipe frame must start with "${PIPE_MAGIC}|"`);
  }
  if (parts.length < 8) {
    throw new ProtocolError(
      'ERR_PIPE_FIELDS',
      `Pipe frame requires at least 8 fields, received ${parts.length}`
    );
  }

  const type = decodePipeField(parts[1]);
  const id = decodePipeField(parts[2]);
  const from = decodePipeField(parts[3]);
  const to = decodePipeField(parts[4]);
  const room = decodePipeField(parts[5]);
  const rawTs = decodePipeField(parts[6]);
  const tsNum = Number(rawTs);

  if (!rawTs || !Number.isFinite(tsNum) || tsNum <= 0) {
    throw new ProtocolError('ERR_PIPE_TIMESTAMP', `Invalid pipe timestamp: "${rawTs}"`);
  }

  let body;
  let seq = null;
  let meta = {};

  if (parts.length === 8) {
    body = decodePipeField(parts[7]);
  } else if (parts.length === 9) {
    body = decodePipeField(parts[7]);
    const rawSeq = decodePipeField(parts[8]).trim();
    if (rawSeq !== '') {
      const parsedSeq = Number(rawSeq);
      if (!Number.isInteger(parsedSeq) || parsedSeq < 0) {
        throw new ProtocolError('ERR_PIPE_SEQ', `Invalid pipe sequence number: "${rawSeq}"`);
      }
      seq = parsedSeq;
    }
  } else if (parts.length === 10) {
    body = decodePipeField(parts[7]);
    const rawSeq = decodePipeField(parts[8]).trim();
    if (rawSeq !== '') {
      const parsedSeq = Number(rawSeq);
      if (!Number.isInteger(parsedSeq) || parsedSeq < 0) {
        throw new ProtocolError('ERR_PIPE_SEQ', `Invalid pipe sequence number: "${rawSeq}"`);
      }
      seq = parsedSeq;
    }
    const rawMeta = decodePipeField(parts[9]).trim();
    if (rawMeta !== '') {
      try {
        const parsedMeta = JSON.parse(rawMeta);
        if (!parsedMeta || typeof parsedMeta !== 'object' || Array.isArray(parsedMeta)) {
          throw new Error('meta must be a JSON object');
        }
        meta = parsedMeta;
      } catch (err) {
        throw new ProtocolError('ERR_PIPE_META', `Invalid pipe meta JSON: ${err.message}`);
      }
    }
  } else {
    throw new ProtocolError(
      'ERR_PIPE_FIELDS',
      `Pipe frame has too many unescaped fields (${parts.length}); escape "|" as "%7C"`
    );
  }

  return buildEnvelope(
    {
      type,
      id,
      from: from || null,
      to: to || null,
      room: room || null,
      ts: tsNum,
      seq,
      body,
      meta
    },
    fallbackSender
  );
}

module.exports = {
  PIPE_MAGIC,
  encodePipeField,
  decodePipeField,
  encodePipeFrame,
  decodePipeFrame
};
