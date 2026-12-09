const { VALID_MESSAGE_TYPES, LIMITS, ProtocolError } = require('./envelope');

const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9._:@-]{1,64}$/;
const SAFE_MESSAGE_ID_RE = /^[A-Za-z0-9._:-]{4,128}$/;

/**
 * Validates a userId or roomId identifier.
 */
function isValidIdentifier(value, maxLength = LIMITS.MAX_USER_ID_LENGTH) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return false;
  return SAFE_IDENTIFIER_RE.test(trimmed);
}

/**
 * Validates a message ID format and length.
 */
function isValidMessageId(id) {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  return trimmed.length >= 4 && trimmed.length <= LIMITS.MAX_ID_LENGTH && SAFE_MESSAGE_ID_RE.test(trimmed);
}

/**
 * Validates a canonical envelope against application-layer rules.
 *
 * @param {object} envelope - Normalized envelope object
 * @param {object} [options]
 * @param {boolean} [options.requireRecipientForMsg=true] - Require `to` or `room` on `msg`
 * @returns {{ valid: boolean, errors: Array<{ field: string, code: string, message: string }> }}
 */
function validateEnvelope(envelope, options = {}) {
  const { requireRecipientForMsg = true } = options;
  const errors = [];

  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return {
      valid: false,
      errors: [{ field: 'envelope', code: 'ERR_INVALID_OBJECT', message: 'Envelope must be an object' }]
    };
  }

  if (typeof envelope.type !== 'string' || !VALID_MESSAGE_TYPES.has(envelope.type)) {
    errors.push({
      field: 'type',
      code: 'ERR_UNKNOWN_TYPE',
      message: `Unsupported message type: "${envelope.type}"`
    });
  }

  if (!isValidMessageId(envelope.id)) {
    errors.push({
      field: 'id',
      code: 'ERR_INVALID_ID',
      message: 'Message id must be 4-128 safe characters (alphanumeric, ., _, :, -)'
    });
  }

  if (envelope.from !== null && envelope.from !== undefined && !isValidIdentifier(envelope.from)) {
    errors.push({
      field: 'from',
      code: 'ERR_INVALID_USER_ID',
      message: `Invalid sender identifier: "${envelope.from}"`
    });
  }

  if (envelope.to !== null && envelope.to !== undefined && !isValidIdentifier(envelope.to)) {
    errors.push({
      field: 'to',
      code: 'ERR_INVALID_USER_ID',
      message: `Invalid recipient identifier: "${envelope.to}"`
    });
  }

  if (
    envelope.room !== null &&
    envelope.room !== undefined &&
    !isValidIdentifier(envelope.room, LIMITS.MAX_ROOM_ID_LENGTH)
  ) {
    errors.push({
      field: 'room',
      code: 'ERR_INVALID_ROOM_ID',
      message: `Invalid room identifier: "${envelope.room}"`
    });
  }

  if (typeof envelope.ts !== 'number' || !Number.isFinite(envelope.ts) || envelope.ts <= 0) {
    errors.push({
      field: 'ts',
      code: 'ERR_INVALID_TIMESTAMP',
      message: 'Timestamp must be a positive finite Unix epoch in milliseconds'
    });
  }

  if (envelope.seq !== undefined && envelope.seq !== null) {
    if (typeof envelope.seq !== 'number' || !Number.isInteger(envelope.seq) || envelope.seq < 0) {
      errors.push({
        field: 'seq',
        code: 'ERR_INVALID_SEQ',
        message: 'Sequence number must be a non-negative integer'
      });
    }
  }

  if (typeof envelope.body !== 'string') {
    errors.push({
      field: 'body',
      code: 'ERR_INVALID_BODY',
      message: 'Message body must be a string'
    });
  } else if (envelope.body.length > LIMITS.MAX_BODY_BYTES / 4) {
    const bodyBytes = Buffer.byteLength(envelope.body, 'utf8');
    if (bodyBytes > LIMITS.MAX_BODY_BYTES) {
      errors.push({
        field: 'body',
        code: 'ERR_BODY_TOO_LARGE',
        message: `Message body (${bodyBytes} bytes) exceeds ${LIMITS.MAX_BODY_BYTES}-byte limit`
      });
    }
  }

  if (envelope.meta !== undefined && (typeof envelope.meta !== 'object' || envelope.meta === null || Array.isArray(envelope.meta))) {
    errors.push({
      field: 'meta',
      code: 'ERR_INVALID_META',
      message: 'Envelope meta must be a plain object'
    });
  }

  if (envelope.type === 'msg' && requireRecipientForMsg) {
    if (!envelope.to && !envelope.room) {
      errors.push({
        field: 'to',
        code: 'ERR_MISSING_RECIPIENT',
        message: 'Direct or room message requires a "to" or "room" field'
      });
    }
    if (!envelope.body || !envelope.body.trim()) {
      errors.push({
        field: 'body',
        code: 'ERR_EMPTY_BODY',
        message: 'Chat message body cannot be empty'
      });
    }
  }

  if (envelope.type === 'group_msg') {
    if (!envelope.room) {
      errors.push({
        field: 'room',
        code: 'ERR_MISSING_ROOM',
        message: 'Group message ("group_msg") requires a "room" identifier'
      });
    }
    if (!envelope.body || !envelope.body.trim()) {
      errors.push({
        field: 'body',
        code: 'ERR_EMPTY_BODY',
        message: 'Group message body cannot be empty'
      });
    }
  }

  if (envelope.type === 'join_room' || envelope.type === 'leave_room') {
    if (!envelope.room) {
      errors.push({
        field: 'room',
        code: 'ERR_MISSING_ROOM',
        message: `"${envelope.type}" requires a "room" identifier`
      });
    }
  }

  // Validate group creation requests.
  if (envelope.type === 'create_group') {
    if (
      typeof envelope.body !== 'string' ||
      !envelope.body.trim()
    ) {
      errors.push({
        field: 'body',
        code: 'ERR_EMPTY_GROUP_NAME',
        message: 'Group name cannot be empty'
      });
    } else if (envelope.body.trim().length > 64) {
      errors.push({
        field: 'body',
        code: 'ERR_GROUP_NAME_TOO_LONG',
        message: 'Group name cannot exceed 64 characters'
      });
    }
  }

  // Validate adding a member to a group.
  if (envelope.type === 'add_group_member') {
    if (!envelope.room) {
      errors.push({
        field: 'room',
        code: 'ERR_MISSING_ROOM',
        message: 'Adding a member requires a group ID'
      });
    }

    if (!envelope.to) {
      errors.push({
        field: 'to',
        code: 'ERR_MISSING_MEMBER',
        message: 'Adding a member requires a username in the to field'
      });
    }
  }

  // Validate removing a member from a group.
  if (envelope.type === 'remove_group_member') {
    if (!envelope.room) {
      errors.push({
        field: 'room',
        code: 'ERR_MISSING_ROOM',
        message: 'Removing a member requires a group ID'
      });
    }

    if (!envelope.to) {
      errors.push({
        field: 'to',
        code: 'ERR_MISSING_MEMBER',
        message: 'Removing a member requires a username in the to field'
      });
    }
  }

  // Listing groups requires no additional fields.
  // The authenticated sender identifies whose groups to retrieve.

  return {
    valid: errors.length === 0,
    errors
  };
}

/**
 * Throws a structured ProtocolError if the envelope fails validation.
 */
function assertValidEnvelope(envelope, options = {}) {
  const result = validateEnvelope(envelope, options);
  if (!result.valid) {
    const primary = result.errors[0];
    throw new ProtocolError(primary.code, primary.message, result.errors);
  }
  return envelope;
}

module.exports = {
  isValidIdentifier,
  isValidMessageId,
  validateEnvelope,
  assertValidEnvelope
};
