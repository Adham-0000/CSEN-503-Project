/**
 * CSEN 503 Browser-Side Application-Layer Protocol Module (Member 2)
 *
 * Mirrors `src/protocol/` for browser/mobile clients so Member 3's UI
 * and verification tools share identical framing, validation, ID generation,
 * deduplication, and protocol comparison logic.
 */
(function initCSEN503Protocol(globalObj) {
  const PROTOCOL_VERSION = 1;
  const SUPPORTED_PROTOCOLS = ['json', 'pipe', 'binary'];
  const PIPE_MAGIC = 'MSG';
  const BINARY_MAGIC_0 = 0x43; // 'C'
  const BINARY_MAGIC_1 = 0x53; // 'S'
  const FLAG_HAS_SEQ = 0x01;
  const FLAG_HAS_TO = 0x02;
  const FLAG_HAS_ROOM = 0x04;
  const FLAG_HAS_META = 0x08;
  const FLAG_HAS_CRC = 0x10;
  const MAX_BODY_BYTES = 16 * 1024;
  const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9._:@-]{1,64}$/;

  const TYPE_TO_OPCODE = {
    auth: 0x01, register: 0x02, auth_ok: 0x03, msg: 0x04, group_msg: 0x05,
    join_room: 0x06, leave_room: 0x07, room_list: 0x08, history_req: 0x09,
    history_res: 0x0a, ack: 0x0b, presence: 0x0c, set_protocol: 0x0d,
    protocol_ack: 0x0e, ping: 0x0f, pong: 0x10, sync: 0x11, error: 0x12,
    create_group: 0x13, add_group_member: 0x14, list_groups: 0x15,
    remove_group_member: 0x16
  };
  const OPCODE_TO_TYPE = Object.fromEntries(
    Object.entries(TYPE_TO_OPCODE).map(([k, v]) => [v, k])
  );

  // IEEE 802.3 CRC-32 lookup table
  const CRC32_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    CRC32_TABLE[i] = c >>> 0;
  }

  function crc32(bytes, start = 0, end = bytes.length) {
    let crc = 0xffffffff;
    for (let i = start; i < end; i += 1) {
      crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function formatHexDump(uint8, maxBytes = 64) {
    const arr = uint8 instanceof Uint8Array ? uint8 : new Uint8Array(uint8);
    const len = Math.min(arr.length, maxBytes);
    let out = '';
    for (let i = 0; i < len; i += 1) {
      if (i > 0) out += ' ';
      out += arr[i].toString(16).padStart(2, '0').toUpperCase();
    }
    return arr.length > maxBytes ? `${out} ... (+${arr.length - maxBytes} B)` : out;
  }

  const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  const textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

  function byteLength(str) {
    const text = String(str ?? '');
    if (textEncoder) {
      return textEncoder.encode(text).length;
    }
    return unescape(encodeURIComponent(text)).length;
  }

  function generateMessageId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    const rand = () => Math.random().toString(16).slice(2, 10);
    return `${Date.now().toString(16)}-${rand()}-${rand()}`;
  }

  function normalizeProtocol(proto) {
    if (typeof proto === 'string') {
      const lower = proto.toLowerCase().trim();
      if (SUPPORTED_PROTOCOLS.includes(lower)) return lower;
    }
    return 'json';
  }

  const NEEDS_ENCODE_RE = /[%\|\r\n]/;
  const ENCODE_CHAR_RE = /[%\|\r\n]/g;
  const ENCODE_MAP = { '%': '%25', '|': '%7C', '\r': '%0D', '\n': '%0A' };

  function encodePipeField(value) {
    if (value === null || value === undefined || value === '') return '';
    const str = typeof value === 'string' ? value : String(value);
    if (!NEEDS_ENCODE_RE.test(str)) return str;
    return str.replace(ENCODE_CHAR_RE, (ch) => ENCODE_MAP[ch]);
  }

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

  function buildEnvelope(raw = {}, fallbackSender = null) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const envelope = {
      v: PROTOCOL_VERSION,
      type: typeof input.type === 'string' && input.type.trim() ? input.type.trim().toLowerCase() : 'msg',
      id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : generateMessageId(),
      from: typeof input.from === 'string' && input.from.trim() ? input.from.trim() : fallbackSender,
      to: typeof input.to === 'string' && input.to.trim() ? input.to.trim() : null,
      room: typeof input.room === 'string' && input.room.trim() ? input.room.trim() : null,
      ts: typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : Date.now(),
      body: input.body !== undefined && input.body !== null ? String(input.body) : '',
      meta: input.meta && typeof input.meta === 'object' && !Array.isArray(input.meta) ? { ...input.meta } : {}
    };
    if (typeof input.seq === 'number' && Number.isInteger(input.seq) && input.seq >= 0) {
      envelope.seq = input.seq;
    }
    return envelope;
  }

  function validateClientMessage(envelope) {
    const errors = [];
    if (!envelope.from || !SAFE_IDENTIFIER_RE.test(envelope.from)) {
      errors.push('Sender userId must be 1-64 safe characters (letters, numbers, ., _, -, @)');
    }
    if (envelope.type === 'msg') {
      if (!envelope.to && !envelope.room) {
        errors.push('Recipient (to) or room is required');
      }
      if (envelope.to && !SAFE_IDENTIFIER_RE.test(envelope.to)) {
        errors.push('Recipient userId contains invalid characters');
      }
      if (!envelope.body || !envelope.body.trim()) {
        errors.push('Message body cannot be empty');
      }
      if (byteLength(envelope.body) > MAX_BODY_BYTES) {
        errors.push(`Message body exceeds ${MAX_BODY_BYTES} bytes`);
      }
    }
    if (envelope.type === 'group_msg') {
      if (!envelope.room || !SAFE_IDENTIFIER_RE.test(envelope.room)) {
        errors.push('Group message requires a valid room identifier');
      }
      if (!envelope.body || !envelope.body.trim()) {
        errors.push('Message body cannot be empty');
      }
      if (byteLength(envelope.body) > MAX_BODY_BYTES) {
        errors.push(`Message body exceeds ${MAX_BODY_BYTES} bytes`);
      }
    }
    if ((envelope.type === 'join_room' || envelope.type === 'leave_room') && (!envelope.room || !SAFE_IDENTIFIER_RE.test(envelope.room))) {
      errors.push(`${envelope.type} requires a valid room identifier`);
    }
    return { valid: errors.length === 0, errors };
  }

  // Ergonomic 1-line builders for Member 3 (UI) & Member 4 (Group Chat / History / Encryption)
  function createDirectMessage(from, to, body, meta = {}) {
    return buildEnvelope({ type: 'msg', from, to, body, meta });
  }

  function createGroupMessage(from, room, body, meta = {}) {
    return buildEnvelope({ type: 'group_msg', from, room, body, meta });
  }

  function createRoomAction(type, from, room) {
    return buildEnvelope({ type, from, room, body: room });
  }

  function createHistoryRequest(from, { peer = null, room = null, limit = 50, sinceTs = 0 } = {}) {
    return buildEnvelope({
      type: 'history_req',
      from,
      to: peer,
      room,
      body: '',
      meta: { limit, sinceTs }
    });
  }

  function createProtocolSwitch(from, nextProtocol) {
    const normalized = normalizeProtocol(nextProtocol);
    return buildEnvelope({
      type: 'set_protocol',
      from,
      body: normalized,
      meta: { protocol: normalized }
    });
  }

  function encodeJsonFrame(envelope) {
    return JSON.stringify(buildEnvelope(envelope, envelope?.from ?? null));
  }

  function encodePipeFrame(envelope) {
    const canonical = buildEnvelope(envelope, envelope?.from ?? null);
    const fields = [
      PIPE_MAGIC,
      encodePipeField(canonical.type || 'msg'),
      encodePipeField(canonical.id || ''),
      encodePipeField(canonical.from || ''),
      encodePipeField(canonical.to || ''),
      encodePipeField(canonical.room || ''),
      encodePipeField(String(canonical.ts ?? Date.now())),
      encodePipeField(canonical.body ?? '')
    ];

    const hasSeq = canonical.seq !== undefined && canonical.seq !== null;
    const hasMeta = canonical.meta && Object.keys(canonical.meta).length > 0;

    if (hasSeq || hasMeta) {
      fields.push(hasSeq ? encodePipeField(String(canonical.seq)) : '');
    }
    if (hasMeta) {
      fields.push(encodePipeField(JSON.stringify(canonical.meta)));
    }
    return fields.join('|');
  }

  function encodeBinaryFrame(envelope) {
    const canonical = buildEnvelope(envelope, envelope?.from ?? null);
    const opcode = TYPE_TO_OPCODE[canonical.type];
    if (opcode === undefined) {
      throw new Error(`No binary opcode for type "${canonical.type}"`);
    }

    const hasSeq = canonical.seq !== undefined && canonical.seq !== null;
    const hasTo = Boolean(canonical.to);
    const hasRoom = Boolean(canonical.room);
    const metaKeys = canonical.meta ? Object.keys(canonical.meta) : [];
    const hasMeta = metaKeys.length > 0;

    let flags = FLAG_HAS_CRC;
    if (hasSeq) flags |= FLAG_HAS_SEQ;
    if (hasTo) flags |= FLAG_HAS_TO;
    if (hasRoom) flags |= FLAG_HAS_ROOM;
    if (hasMeta) flags |= FLAG_HAS_META;

    const idBytes = textEncoder.encode(canonical.id || '');
    const fromBytes = textEncoder.encode(canonical.from || '');
    const toBytes = hasTo ? textEncoder.encode(canonical.to) : null;
    const roomBytes = hasRoom ? textEncoder.encode(canonical.room) : null;
    const bodyBytes = textEncoder.encode(canonical.body ?? '');
    const metaBytes = hasMeta ? textEncoder.encode(JSON.stringify(canonical.meta)) : null;

    const totalBytes =
      13 +
      (hasSeq ? 4 : 0) +
      1 + idBytes.length +
      1 + fromBytes.length +
      (hasTo ? 1 + toBytes.length : 0) +
      (hasRoom ? 1 + roomBytes.length : 0) +
      2 + bodyBytes.length +
      (hasMeta ? 2 + metaBytes.length : 0) +
      4;

    const buf = new Uint8Array(totalBytes);
    const view = new DataView(buf.buffer);
    let offset = 0;

    buf[offset++] = BINARY_MAGIC_0;
    buf[offset++] = BINARY_MAGIC_1;
    buf[offset++] = PROTOCOL_VERSION;
    buf[offset++] = flags;
    buf[offset++] = opcode;
    view.setBigUint64(offset, BigInt(Math.max(0, Math.trunc(canonical.ts || Date.now()))), false);
    offset += 8;

    if (hasSeq) {
      view.setUint32(offset, canonical.seq >>> 0, false);
      offset += 4;
    }

    buf[offset++] = idBytes.length;
    buf.set(idBytes, offset);
    offset += idBytes.length;

    buf[offset++] = fromBytes.length;
    buf.set(fromBytes, offset);
    offset += fromBytes.length;

    if (hasTo) {
      buf[offset++] = toBytes.length;
      buf.set(toBytes, offset);
      offset += toBytes.length;
    }

    if (hasRoom) {
      buf[offset++] = roomBytes.length;
      buf.set(roomBytes, offset);
      offset += roomBytes.length;
    }

    view.setUint16(offset, bodyBytes.length, false);
    offset += 2;
    buf.set(bodyBytes, offset);
    offset += bodyBytes.length;

    if (hasMeta) {
      view.setUint16(offset, metaBytes.length, false);
      offset += 2;
      buf.set(metaBytes, offset);
      offset += metaBytes.length;
    }

    view.setUint32(offset, crc32(buf, 0, offset), false);
    return buf;
  }

  function decodeBinaryFrame(arrayBufferOrUint8) {
    const buf =
      arrayBufferOrUint8 instanceof Uint8Array
        ? arrayBufferOrUint8
        : new Uint8Array(arrayBufferOrUint8);
    if (buf.length < 17 || buf[0] !== BINARY_MAGIC_0 || buf[1] !== BINARY_MAGIC_1) {
      throw new Error('Invalid CSEN 503 binary frame header');
    }

    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const flags = buf[3];
    const type = OPCODE_TO_TYPE[buf[4]];
    if (!type) throw new Error(`Unknown binary opcode 0x${buf[4].toString(16)}`);

    const hasCrc = (flags & FLAG_HAS_CRC) !== 0;
    const payloadEnd = hasCrc ? buf.length - 4 : buf.length;
    if (hasCrc) {
      const expected = view.getUint32(payloadEnd, false);
      const actual = crc32(buf, 0, payloadEnd);
      if (expected !== actual) {
        throw new Error(`Binary CRC-32 mismatch (expected 0x${expected.toString(16)}, got 0x${actual.toString(16)})`);
      }
    }

    let offset = 5;
    const ts = Number(view.getBigUint64(offset, false));
    offset += 8;

    let seq = null;
    if (flags & FLAG_HAS_SEQ) {
      seq = view.getUint32(offset, false);
      offset += 4;
    }

    const readShort = () => {
      const len = buf[offset++];
      const str = textDecoder.decode(buf.subarray(offset, offset + len));
      offset += len;
      return str;
    };

    const readMedium = () => {
      const len = view.getUint16(offset, false);
      offset += 2;
      const str = textDecoder.decode(buf.subarray(offset, offset + len));
      offset += len;
      return str;
    };

    const id = readShort();
    const from = readShort() || null;
    const to = flags & FLAG_HAS_TO ? readShort() : null;
    const room = flags & FLAG_HAS_ROOM ? readShort() : null;
    const body = readMedium();
    const meta = flags & FLAG_HAS_META ? JSON.parse(readMedium()) : {};

    return buildEnvelope({ type, id, from, to, room, ts, seq, body, meta });
  }

  function encodeFrame(envelope, protocol = 'json') {
    const t0 = performance.now();
    const normalized = normalizeProtocol(protocol);
    let frame;
    let len;
    let displayRaw;

    if (normalized === 'binary') {
      frame = encodeBinaryFrame(envelope);
      len = frame.byteLength;
      displayRaw = formatHexDump(frame, 64);
    } else if (normalized === 'pipe') {
      frame = encodePipeFrame(envelope);
      len = byteLength(frame);
      displayRaw = frame;
    } else {
      frame = encodeJsonFrame(envelope);
      len = byteLength(frame);
      displayRaw = frame;
    }

    const encodeMs = Number((performance.now() - t0).toFixed(4));
    return {
      protocol: normalized,
      frame,
      displayRaw,
      byteLength: len,
      encodeMs
    };
  }

  function decodeFrame(rawData) {
    const t0 = performance.now();

    if (rawData instanceof ArrayBuffer || rawData instanceof Uint8Array) {
      const bytes = rawData instanceof Uint8Array ? rawData : new Uint8Array(rawData);
      const envelope = decodeBinaryFrame(bytes);
      const decodeMs = Number((performance.now() - t0).toFixed(4));
      return {
        protocol: 'binary',
        envelope,
        raw: formatHexDump(bytes, 64),
        byteLength: bytes.byteLength,
        decodeMs
      };
    }

    const text = String(rawData ?? '').trim();
    if (!text) {
      throw new Error('Empty frame');
    }

    let protocol = 'json';
    let envelope;

    if (text.startsWith(`${PIPE_MAGIC}|`)) {
      protocol = 'pipe';
      const parts = text.split('|');
      if (parts.length < 8) {
        throw new Error(`Invalid pipe frame: expected >=8 fields, got ${parts.length}`);
      }
      const seqRaw = parts.length >= 9 ? decodePipeField(parts[8]).trim() : '';
      const metaRaw = parts.length >= 10 ? decodePipeField(parts[9]).trim() : '';
      let meta = {};
      if (metaRaw) {
        meta = JSON.parse(metaRaw);
      }
      envelope = buildEnvelope({
        type: decodePipeField(parts[1]),
        id: decodePipeField(parts[2]),
        from: decodePipeField(parts[3]) || null,
        to: decodePipeField(parts[4]) || null,
        room: decodePipeField(parts[5]) || null,
        ts: Number(decodePipeField(parts[6])),
        body: decodePipeField(parts[7]),
        seq: seqRaw !== '' ? Number(seqRaw) : null,
        meta
      });
    } else {
      protocol = 'json';
      envelope = buildEnvelope(JSON.parse(text));
    }

    const decodeMs = Number((performance.now() - t0).toFixed(4));
    return {
      protocol,
      envelope,
      raw: text,
      byteLength: byteLength(text),
      decodeMs
    };
  }

  /**
   * Client-side bounded deduplicator to guarantee zero duplicate UI entries.
   */
  class ClientDeduplicator {
    constructor(maxEntries = 2000) {
      this.maxEntries = maxEntries;
      this.seen = new Map();
      this.duplicatesBlocked = 0;
    }

    checkAndRecord(messageId) {
      if (!messageId) return false;
      if (this.seen.has(messageId)) {
        this.duplicatesBlocked += 1;
        return true;
      }
      this.seen.set(messageId, Date.now());
      while (this.seen.size > this.maxEntries) {
        const oldest = this.seen.keys().next().value;
        this.seen.delete(oldest);
      }
      return false;
    }

    clear() {
      this.seen.clear();
      this.duplicatesBlocked = 0;
    }
  }

  function compareLocal(envelope) {
    const canonical = buildEnvelope(envelope);
    const jsonRes = encodeFrame(canonical, 'json');
    const pipeRes = encodeFrame(canonical, 'pipe');
    const saved = jsonRes.byteLength - pipeRes.byteLength;
    const savedPct = jsonRes.byteLength > 0 ? Number(((saved / jsonRes.byteLength) * 100).toFixed(1)) : 0;
    return {
      json: jsonRes,
      pipe: pipeRes,
      byteSavings: saved,
      byteSavingsPct: savedPct
    };
  }

  globalObj.CSEN503Protocol = {
    PROTOCOL_VERSION,
    SUPPORTED_PROTOCOLS,
    PIPE_MAGIC,
    byteLength,
    generateMessageId,
    normalizeProtocol,
    buildEnvelope,
    validateClientMessage,
    createDirectMessage,
    createGroupMessage,
    createRoomAction,
    createHistoryRequest,
    createProtocolSwitch,
    encodeJsonFrame,
    encodePipeFrame,
    encodeBinaryFrame,
    decodeBinaryFrame,
    crc32,
    formatHexDump,
    encodeFrame,
    decodeFrame,
    ClientDeduplicator,
    compareLocal
  };
})(window);
