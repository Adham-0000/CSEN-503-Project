const { buildEnvelope, ProtocolError, LIMITS, PROTOCOL_VERSION } = require('./envelope');
const { crc32, formatCrcHex } = require('./crc32');

/**
 * Protocol 3: Custom Binary Application-Layer Wire Protocol (`binary`)
 *
 * Network Byte Order (Big-Endian) Frame Layout:
 * ┌──────────┬─────────┬─────────┬──────────┬──────────────┬───────────┬─────────────────────┬───────────┐
 * │ Magic(2) │ Ver(1)  │ Flags(1)│ Opcode(1)│ Timestamp(8) │ [Seq(4)]  │ Length-Prefixed TLVs│ CRC-32(4) │
 * │ 0x43 0x53│  0x01   │ bitmask │  uint8   │   uint64 BE  │ uint32 BE │ id,from,to,room,body│ uint32 BE │
 * └──────────┴─────────┴─────────┴──────────┴──────────────┴───────────┴─────────────────────┴───────────┘
 *
 * Flags bitmask:
 *   bit 0 (0x01): hasSeq  — 4-byte uint32 BE sequence number present
 *   bit 1 (0x02): hasTo   — length-prefixed `to` field present
 *   bit 2 (0x04): hasRoom — length-prefixed `room` field present
 *   bit 3 (0x08): hasMeta — length-prefixed JSON `meta` field present
 *   bit 4 (0x10): hasCrc  — trailing 4-byte IEEE 802.3 CRC-32 checksum present (always set)
 */

const BINARY_MAGIC_0 = 0x43; // 'C'
const BINARY_MAGIC_1 = 0x53; // 'S'
const HEADER_FIXED_BYTES = 13; // 2 magic + 1 ver + 1 flags + 1 opcode + 8 ts
const CRC_BYTES = 4;

const FLAG_HAS_SEQ = 0x01;
const FLAG_HAS_TO = 0x02;
const FLAG_HAS_ROOM = 0x04;
const FLAG_HAS_META = 0x08;
const FLAG_HAS_CRC = 0x10;

const TYPE_TO_OPCODE = {
  auth: 0x01,
  register: 0x02,
  auth_ok: 0x03,
  msg: 0x04,
  group_msg: 0x05,
  create_group: 0x13,
  add_group_member: 0x14,
  list_groups: 0x15,
  remove_group_member: 0x16,
  join_room: 0x06,
  leave_room: 0x07,
  room_list: 0x08,
  history_req: 0x09,
  history_res: 0x0a,
  ack: 0x0b,
  presence: 0x0c,
  set_protocol: 0x0d,
  protocol_ack: 0x0e,
  ping: 0x0f,
  pong: 0x10,
  sync: 0x11,
  error: 0x12
};

const OPCODE_TO_TYPE = Object.fromEntries(
  Object.entries(TYPE_TO_OPCODE).map(([type, code]) => [code, type])
);

/**
 * Checks whether a Buffer begins with the CSEN 503 binary magic header (`0x43 0x53`).
 */
function isBinaryFrame(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= HEADER_FIXED_BYTES + CRC_BYTES &&
    buf[0] === BINARY_MAGIC_0 &&
    buf[1] === BINARY_MAGIC_1
  );
}

/**
 * Encodes a canonical envelope into a compact big-endian binary Buffer with CRC-32 trailer.
 */
function encodeBinaryFrame(envelope) {
  const canonical =
    envelope && envelope.v === 1 && typeof envelope.type === 'string' && typeof envelope.id === 'string'
      ? envelope
      : buildEnvelope(envelope, envelope?.from ?? null);

  const opcode = TYPE_TO_OPCODE[canonical.type];
  if (opcode === undefined) {
    throw new ProtocolError('ERR_UNKNOWN_TYPE', `No binary opcode for message type "${canonical.type}"`);
  }

  const hasSeq = canonical.seq !== undefined && canonical.seq !== null;
  const hasTo = Boolean(canonical.to);
  const hasRoom = Boolean(canonical.room);

  let metaJson = '';
  let hasMeta = false;
  if (canonical.meta && typeof canonical.meta === 'object') {
    for (const _ in canonical.meta) {
      hasMeta = true;
      break;
    }
    if (hasMeta) {
      metaJson = JSON.stringify(canonical.meta);
    }
  }

  let flags = FLAG_HAS_CRC;
  if (hasSeq) flags |= FLAG_HAS_SEQ;
  if (hasTo) flags |= FLAG_HAS_TO;
  if (hasRoom) flags |= FLAG_HAS_ROOM;
  if (hasMeta) flags |= FLAG_HAS_META;

  const idBuf = Buffer.from(canonical.id || '', 'utf8');
  const fromBuf = Buffer.from(canonical.from || '', 'utf8');
  const toBuf = hasTo ? Buffer.from(canonical.to, 'utf8') : null;
  const roomBuf = hasRoom ? Buffer.from(canonical.room, 'utf8') : null;
  const bodyBuf = Buffer.from(canonical.body ?? '', 'utf8');
  const metaBuf = hasMeta ? Buffer.from(metaJson, 'utf8') : null;

  let totalBytes =
    HEADER_FIXED_BYTES +
    (hasSeq ? 4 : 0) +
    1 + idBuf.length +
    1 + fromBuf.length +
    (hasTo ? 1 + toBuf.length : 0) +
    (hasRoom ? 1 + roomBuf.length : 0) +
    2 + bodyBuf.length +
    (hasMeta ? 2 + metaBuf.length : 0) +
    CRC_BYTES;

  if (totalBytes > LIMITS.MAX_FRAME_BYTES) {
    throw new ProtocolError('ERR_FRAME_TOO_LARGE', `Binary frame (${totalBytes} B) exceeds ${LIMITS.MAX_FRAME_BYTES} B`);
  }

  const out = Buffer.allocUnsafe(totalBytes);
  let offset = 0;

  // Fixed 13-byte header
  out[offset++] = BINARY_MAGIC_0;
  out[offset++] = BINARY_MAGIC_1;
  out[offset++] = PROTOCOL_VERSION;
  out[offset++] = flags;
  out[offset++] = opcode;
  out.writeBigUInt64BE(BigInt(Math.max(0, Math.trunc(canonical.ts || Date.now()))), offset);
  offset += 8;

  if (hasSeq) {
    out.writeUInt32BE(canonical.seq >>> 0, offset);
    offset += 4;
  }

  // Compact length-prefixed UTF-8 fields (1-byte length for identifiers <= 255 B, 2-byte for body/meta)
  out[offset++] = idBuf.length;
  idBuf.copy(out, offset);
  offset += idBuf.length;

  out[offset++] = fromBuf.length;
  fromBuf.copy(out, offset);
  offset += fromBuf.length;

  if (hasTo) {
    out[offset++] = toBuf.length;
    toBuf.copy(out, offset);
    offset += toBuf.length;
  }

  if (hasRoom) {
    out[offset++] = roomBuf.length;
    roomBuf.copy(out, offset);
    offset += roomBuf.length;
  }

  out.writeUInt16BE(bodyBuf.length, offset);
  offset += 2;
  bodyBuf.copy(out, offset);
  offset += bodyBuf.length;

  if (hasMeta) {
    out.writeUInt16BE(metaBuf.length, offset);
    offset += 2;
    metaBuf.copy(out, offset);
    offset += metaBuf.length;
  }

  // Trailing 4-byte IEEE 802.3 CRC-32 checksum over header + payload
  const checksum = crc32(out, 0, offset);
  out.writeUInt32BE(checksum, offset);

  return out;
}

/**
 * Decodes and CRC-32 verifies a CSEN 503 binary Buffer into a canonical envelope.
 */
function decodeBinaryFrame(rawBuffer, fallbackSender = null) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);

  if (buf.length > LIMITS.MAX_FRAME_BYTES) {
    throw new ProtocolError('ERR_FRAME_TOO_LARGE', `Binary frame exceeds ${LIMITS.MAX_FRAME_BYTES} bytes`);
  }

  if (buf.length < HEADER_FIXED_BYTES + CRC_BYTES) {
    throw new ProtocolError('ERR_BINARY_TRUNCATED', `Binary frame too short (${buf.length} bytes)`);
  }

  if (buf[0] !== BINARY_MAGIC_0 || buf[1] !== BINARY_MAGIC_1) {
    throw new ProtocolError('ERR_BINARY_MAGIC', 'Invalid binary frame magic header (expected 0x43 0x53)');
  }

  const version = buf[2];
  if (version !== PROTOCOL_VERSION) {
    throw new ProtocolError('ERR_BINARY_VERSION', `Unsupported binary protocol version: ${version}`);
  }

  const flags = buf[3];
  const opcode = buf[4];
  const type = OPCODE_TO_TYPE[opcode];
  if (!type) {
    throw new ProtocolError('ERR_BINARY_OPCODE', `Unknown binary opcode: 0x${opcode.toString(16)}`);
  }

  const hasCrc = (flags & FLAG_HAS_CRC) !== 0;
  const payloadEnd = hasCrc ? buf.length - CRC_BYTES : buf.length;

  if (hasCrc) {
    const expectedCrc = buf.readUInt32BE(payloadEnd);
    const actualCrc = crc32(buf, 0, payloadEnd);
    if (expectedCrc !== actualCrc) {
      throw new ProtocolError(
        'ERR_CHECKSUM_MISMATCH',
        `CRC-32 mismatch: expected ${formatCrcHex(expectedCrc)}, computed ${formatCrcHex(actualCrc)} (frame corrupted in transit)`,
        { expected: formatCrcHex(expectedCrc), actual: formatCrcHex(actualCrc) }
      );
    }
  }

  let offset = 5;
  const ts = Number(buf.readBigUInt64BE(offset));
  offset += 8;

  const ensureBytes = (n) => {
    if (offset + n > payloadEnd) {
      throw new ProtocolError('ERR_BINARY_TRUNCATED', 'Unexpected end of binary frame');
    }
  };

  let seq = null;
  if ((flags & FLAG_HAS_SEQ) !== 0) {
    ensureBytes(4);
    seq = buf.readUInt32BE(offset);
    offset += 4;
  }

  const readShortString = () => {
    ensureBytes(1);
    const len = buf[offset++];
    ensureBytes(len);
    const str = buf.toString('utf8', offset, offset + len);
    offset += len;
    return str;
  };

  const readMediumString = () => {
    ensureBytes(2);
    const len = buf.readUInt16BE(offset);
    offset += 2;
    ensureBytes(len);
    const str = buf.toString('utf8', offset, offset + len);
    offset += len;
    return str;
  };

  const id = readShortString();
  const from = readShortString();
  const to = (flags & FLAG_HAS_TO) !== 0 ? readShortString() : null;
  const room = (flags & FLAG_HAS_ROOM) !== 0 ? readShortString() : null;
  const body = readMediumString();

  let meta = {};
  if ((flags & FLAG_HAS_META) !== 0) {
    const rawMeta = readMediumString();
    try {
      const parsed = JSON.parse(rawMeta);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('meta must be a JSON object');
      }
      meta = parsed;
    } catch (err) {
      throw new ProtocolError('ERR_BINARY_META', `Invalid binary meta JSON: ${err.message}`);
    }
  }

  return buildEnvelope(
    {
      type,
      id,
      from: from || null,
      to: to || null,
      room: room || null,
      ts,
      seq,
      body,
      meta
    },
    fallbackSender
  );
}

/**
 * Formats a binary Buffer as spaced uppercase hex bytes (e.g. "43 53 01 13 ...").
 */
function formatHexDump(buf, maxBytes = 64) {
  const slice = buf.subarray(0, Math.min(buf.length, maxBytes));
  const hex = Array.from(slice, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
  return buf.length > maxBytes ? `${hex} ... (+${buf.length - maxBytes} B)` : hex;
}

module.exports = {
  BINARY_MAGIC_0,
  BINARY_MAGIC_1,
  TYPE_TO_OPCODE,
  OPCODE_TO_TYPE,
  isBinaryFrame,
  encodeBinaryFrame,
  decodeBinaryFrame,
  formatHexDump
};
