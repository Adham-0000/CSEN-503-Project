const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const {
  PROTOCOL_VERSION,
  ProtocolError,
  generateMessageId,
  buildEnvelope,
  validateEnvelope,
  assertValidEnvelope,
  encodeJsonFrame,
  decodeJsonFrame,
  encodePipeFrame,
  decodePipeFrame,
  encodeBinaryFrame,
  decodeBinaryFrame,
  decodeIncomingFrame,
  encodeOutgoingFrame,
  MessageDeduplicator,
  ProtocolTelemetry,
  compareEnvelope
} = require('../src/protocol');
const { createChatServer } = require('../src/server');
const { registerUser } = require('../src/auth');
const activeClients = new Set();

test('Protocol 1 (JSON): lossless encode/decode preserving seq and meta', () => {
  const input = buildEnvelope({
    type: 'msg',
    id: generateMessageId(),
    from: 'phone1',
    to: 'phone2',
    room: 'team-alpha',
    ts: 1764680000000,
    seq: 7,
    body: 'Hello JSON! 🚀 Line 1\nLine 2 | pipe',
    meta: { encrypted: false, priority: 'high' }
  });

  const wire = encodeJsonFrame(input);
  const decoded = decodeJsonFrame(wire);

  assert.equal(decoded.v, PROTOCOL_VERSION);
  assert.deepEqual(decoded, input);
});

test('Protocol 2 (Pipe): lossless encode/decode with pipes, percents, newlines, unicode, seq, and meta', () => {
  const input = buildEnvelope({
    type: 'msg',
    id: generateMessageId(),
    from: 'phone1',
    to: 'phone2',
    room: null,
    ts: 1764680000123,
    seq: 42,
    body: '100% ready | pipe | test\nSecond line\r\nThird line 🚀 أهلاً',
    meta: { tag: 'a|b%c', num: 3 }
  });

  const wire = encodePipeFrame(input);
  assert.ok(wire.startsWith('MSG|msg|'));

  const decoded = decodePipeFrame(wire);
  assert.deepEqual(decoded, input);
});

test('Protocol 2 (Pipe): backward compatible with legacy 8-field encodeURIComponent frames', () => {
  const legacy = 'MSG|msg|legacy-id-1234|phone1|phone2||1764680000000|Hello%20from%20legacy%20client!';
  const { protocol, envelope } = decodeIncomingFrame(Buffer.from(legacy, 'utf8'));
  assert.equal(protocol, 'pipe');
  assert.equal(envelope.id, 'legacy-id-1234');
  assert.equal(envelope.from, 'phone1');
  assert.equal(envelope.to, 'phone2');
  assert.equal(envelope.body, 'Hello from legacy client!');
});

test('Auto-detection: decodeIncomingFrame handles both JSON and Pipe Buffers cleanly', () => {
  const env = buildEnvelope({ type: 'msg', from: 'alice', to: 'bob', body: 'Auto-detect me' });

  const jsonOut = encodeOutgoingFrame(env, 'json');
  const jsonIn = decodeIncomingFrame(Buffer.from(jsonOut.frame, 'utf8'));
  assert.equal(jsonIn.protocol, 'json');
  assert.equal(jsonIn.envelope.body, 'Auto-detect me');

  const pipeOut = encodeOutgoingFrame(env, 'pipe');
  const pipeIn = decodeIncomingFrame(Buffer.from(pipeOut.frame, 'utf8'));
  assert.equal(pipeIn.protocol, 'pipe');
  assert.equal(pipeIn.envelope.body, 'Auto-detect me');
  assert.ok(pipeOut.byteLength < jsonOut.byteLength, 'Pipe frame should be smaller than JSON frame');
});

test('Validation: rejects malformed frames and invalid envelopes with structured ProtocolError codes', () => {
  assert.throws(() => decodeIncomingFrame(''), (err) => err instanceof ProtocolError && err.code === 'ERR_EMPTY_FRAME');
  assert.throws(() => decodeJsonFrame('{bad json'), (err) => err instanceof ProtocolError && err.code === 'ERR_JSON_SYNTAX');
  assert.throws(() => decodePipeFrame('BAD|msg|1234|a|b||123|hi'), (err) => err instanceof ProtocolError && err.code === 'ERR_PIPE_HEADER');
  assert.throws(() => decodePipeFrame('MSG|msg|1234|a'), (err) => err instanceof ProtocolError && err.code === 'ERR_PIPE_FIELDS');

  const badType = buildEnvelope({ type: 'hack_type', from: 'alice', to: 'bob', body: 'hi' });
  const resType = validateEnvelope(badType);
  assert.equal(resType.valid, false);
  assert.equal(resType.errors[0].code, 'ERR_UNKNOWN_TYPE');

  const missingTo = buildEnvelope({ type: 'msg', from: 'alice', body: 'no recipient' });
  assert.throws(
    () => assertValidEnvelope(missingTo, { requireRecipientForMsg: true }),
    (err) => err instanceof ProtocolError && err.code === 'ERR_MISSING_RECIPIENT'
  );

  const hugeBody = buildEnvelope({ type: 'msg', from: 'alice', to: 'bob', body: 'x'.repeat(20000) });
  assert.throws(
    () => assertValidEnvelope(hugeBody),
    (err) => err instanceof ProtocolError && err.code === 'ERR_BODY_TOO_LARGE'
  );
});

test('Deduplication: blocks duplicates per scope, allows distinct scopes, and enforces LRU bound', () => {
  const dedup = new MessageDeduplicator({ maxEntries: 3, ttlMs: 60000 });

  assert.equal(dedup.checkAndRecord('msg-0001', 'bob').isDuplicate, false);
  assert.equal(dedup.checkAndRecord('msg-0001', 'bob').isDuplicate, true);
  assert.equal(dedup.checkAndRecord('msg-0001', 'charlie').isDuplicate, false);

  dedup.checkAndRecord('msg-0002', 'bob');
  dedup.checkAndRecord('msg-0003', 'bob'); // triggers eviction of oldest ('bob::msg-0001')

  const stats = dedup.getStats();
  assert.equal(stats.duplicatesBlocked, 1);
  assert.equal(stats.evicted, 1);
  assert.equal(stats.activeTrackedIds, 3);
});

test('Comparison hook & telemetry: reports accurate JSON vs Pipe byte savings and lossless parity', () => {
  const report = compareEnvelope(
    { type: 'msg', from: 'phone1', to: 'phone2', seq: 5, body: 'Hello from CSEN 503!' },
    300
  );

  assert.equal(report.roundTripEqual, true);
  assert.ok(['binary', 'pipe'].includes(report.summary.smallerProtocol));
  assert.ok(report.pipe.byteLength < report.json.byteLength);
  assert.ok(report.binary.byteLength < report.json.byteLength);
  assert.ok(report.summary.byteSavings > 0);
  assert.ok(report.summary.byteSavingsPct > 15);

  const telemetry = new ProtocolTelemetry();
  telemetry.recordInbound('json', 140, 0.05);
  telemetry.recordOutbound('pipe', 90, 0.03);
  telemetry.recordSwitch();
  telemetry.recordValidationError('ERR_PIPE_FIELDS');

  const snap = telemetry.getSnapshot();
  assert.equal(snap.protocolSwitches, 1);
  assert.equal(snap.validationErrors.total, 1);
  assert.equal(snap.protocols.json.totalFrames, 1);
  assert.equal(snap.protocols.pipe.totalFrames, 1);
});

// Helper for live WebSocket integration test
function openClient(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    activeClients.add(ws);

ws.once('close', () => {
  activeClients.delete(ws);
});
    const queue = [];
    const waiters = [];

    ws.on('message', (raw) => {
      const decoded = decodeIncomingFrame(raw);
      if (waiters.length > 0) {
        waiters.shift()(decoded);
      } else {
        queue.push(decoded);
      }
    });

    const nextMessage = (predicate = () => true, timeoutMs = 2000) =>
      new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('Timed out waiting for WS frame')), timeoutMs);
        const check = () => {
          const idx = queue.findIndex(predicate);
          if (idx !== -1) {
            clearTimeout(timer);
            res(queue.splice(idx, 1)[0]);
            return;
          }
          waiters.push((item) => {
            if (predicate(item)) {
              clearTimeout(timer);
              res(item);
            } else {
              queue.push(item);
              check();
            }
          });
        };
        check();
      });

    ws.once('open', () => resolve({ ws, nextMessage }));
    ws.once('error', reject);
  });
}
function terminateTestClients() {
  for (const client of activeClients) {
    try {
      client.terminate();
    } catch (error) {
      console.error('Client cleanup error:', error.message);
    }
  }

  activeClients.clear();
}

const TEST_PASSWORD = 'ProtocolTestPassword123!';

function sendTestAuth(client, username, protocol) {
  // Create the test account if it does not already exist.
  try {
    registerUser(username, TEST_PASSWORD);
  } catch (error) {
    if (error.message !== 'Username already exists') {
      throw error;
    }
  }

  // Create an authentication message with a password.
  const envelope = buildEnvelope({
    type: 'auth',
  
    from: username,
    body: username,
    meta: {
      protocol,
      password: TEST_PASSWORD
    }
  });

  const encoded = encodeOutgoingFrame(envelope, protocol);

  client.ws.send(encoded.frame);
}


test('End-to-end server: cross-protocol messaging, live switch, dedup, offline sync, and HTTP endpoints', async () => {
  const { httpServer } = createChatServer();
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();

  try {
    const c1 = await openClient(port);
    const c2 = await openClient(port);

    // 1. Authenticate phone1 on JSON, phone2 on PIPE
    sendTestAuth(c1, 'phone1', 'json');
    const auth1 = await c1.nextMessage((m) => m.envelope.type === 'auth_ok');
    assert.equal(auth1.protocol, 'json');

    sendTestAuth(c2, 'phone2', 'pipe');
    const auth2 = await c2.nextMessage((m) => m.envelope.type === 'auth_ok');
    assert.equal(auth2.protocol, 'pipe');

    // 2. Cross-protocol message: phone1 sends JSON -> server delivers PIPE to phone2
    const msgId = generateMessageId();
    const chatEnv = buildEnvelope({ type: 'msg', id: msgId, from: 'phone1', to: 'phone2', body: 'Cross-proto | hello!' });
    c1.ws.send(encodeOutgoingFrame(chatEnv, 'json').frame);

    const deliveredTo2 = await c2.nextMessage((m) => m.envelope.type === 'msg');
    assert.equal(deliveredTo2.protocol, 'pipe');
    assert.equal(deliveredTo2.envelope.body, 'Cross-proto | hello!');
    assert.equal(deliveredTo2.envelope.id, msgId);
    assert.ok(typeof deliveredTo2.envelope.seq === 'number');

    const ack1 = await c1.nextMessage((m) => m.envelope.type === 'ack');
    assert.equal(JSON.parse(ack1.envelope.body).delivered, true);

    // 3. Deduplication: phone1 resends exact same msgId -> server blocks duplicate
    c1.ws.send(encodeOutgoingFrame(chatEnv, 'json').frame);
    const dupAck = await c1.nextMessage((m) => m.envelope.type === 'ack');
    assert.equal(JSON.parse(dupAck.envelope.body).duplicate, true);

    // 4. Live protocol switch: phone1 switches from JSON to PIPE mid-session
    c1.ws.send(encodeOutgoingFrame(buildEnvelope({ type: 'set_protocol', from: 'phone1', body: 'pipe' }), 'json').frame);
    const switchAck = await c1.nextMessage((m) => m.envelope.type === 'protocol_ack');
    assert.equal(switchAck.protocol, 'pipe');
    assert.equal(switchAck.envelope.meta.protocol, 'pipe');

    // 5. Malformed frame rejected gracefully without disrupting phone2
    c1.ws.send('MSG|broken');
    const errFrame = await c1.nextMessage((m) => m.envelope.type === 'error');
    assert.equal(errFrame.envelope.meta.code, 'ERR_PIPE_FIELDS');

    // 6. Offline sync: phone2 disconnects, phone1 sends message, phone2 reconnects and receives it immediately
    c2.ws.close();
    await new Promise((r) => setTimeout(r, 50));

    const offlineEnv = buildEnvelope({ type: 'msg', from: 'phone1', to: 'phone2', body: 'Caught up after reconnect!' });
    c1.ws.send(encodeOutgoingFrame(offlineEnv, 'pipe').frame);
    const queuedAck = await c1.nextMessage((m) => m.envelope.type === 'ack');
    assert.equal(JSON.parse(queuedAck.envelope.body).queued, true);

    const c2Reconnected = await openClient(port);
    sendTestAuth(c2Reconnected, 'phone2', 'pipe');
    const syncedMsg = await c2Reconnected.nextMessage((m) => m.envelope.type === 'msg');
    assert.equal(syncedMsg.envelope.body, 'Caught up after reconnect!');

    // 7. HTTP endpoints (/protocol/stats, /protocol/compare, /metrics)
    const statsRes = await fetch(`http://127.0.0.1:${port}/protocol/stats`);
    assert.equal(statsRes.status, 200);
    const statsJson = await statsRes.json();
    assert.equal(statsJson.protocolSwitches, 1);
    assert.equal(statsJson.deduplication.duplicatesBlocked, 1);
    assert.ok(statsJson.validationErrors.total >= 1);

    const cmpRes = await fetch(`http://127.0.0.1:${port}/protocol/compare?body=TestPayload&iterations=100`);
    assert.equal(cmpRes.status, 200);
    const cmpJson = await cmpRes.json();
    assert.equal(cmpJson.roundTripEqual, true);

    c1.ws.close();
    c2Reconnected.ws.close();
  } finally {
    terminateTestClients();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test('Extra-feature readiness: group_msg, join_room, history_req, and encrypted meta across JSON and Pipe', () => {
  const groupEnv = buildEnvelope({
    type: 'group_msg',
    from: 'phone1',
    room: 'csen503-team',
    body: 'Encrypted group payload',
    meta: { encrypted: true, alg: 'AES-GCM', iv: 'a1b2c3d4' }
  });
  assert.equal(validateEnvelope(groupEnv).valid, true);

  const pipeWire = encodePipeFrame(groupEnv);
  const pipeDecoded = decodePipeFrame(pipeWire);
  assert.deepEqual(pipeDecoded, groupEnv);

  const badGroup = buildEnvelope({ type: 'group_msg', from: 'phone1', body: 'missing room' });
  const badRes = validateEnvelope(badGroup);
  assert.equal(badRes.valid, false);
  assert.equal(badRes.errors[0].code, 'ERR_MISSING_ROOM');

  const joinEnv = buildEnvelope({ type: 'join_room', from: 'phone2', room: 'csen503-team', body: 'csen503-team' });
  assert.equal(validateEnvelope(joinEnv).valid, true);

  const histEnv = buildEnvelope({
    type: 'history_req',
    from: 'phone2',
    to: 'phone1',
    meta: { limit: 50, sinceTs: 0, sessionToken: 'tok_abc123' }
  });
  assert.equal(validateEnvelope(histEnv).valid, true);
  assert.deepEqual(decodePipeFrame(encodePipeFrame(histEnv)), histEnv);
});

test('Member 1 + Member 2 combined flow: 3 simultaneous clients, graceful disconnect, ping/pong, and live metrics', async () => {
  const { httpServer } = createChatServer();
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();

  try {
    const p1 = await openClient(port);
    const p2 = await openClient(port);
    const p3 = await openClient(port);

    // Connect 3 clients simultaneously on mixed protocols
    sendTestAuth(p1, 'phone1', 'json');
    sendTestAuth(p2, 'phone2', 'pipe');
    sendTestAuth(p3, 'phone3', 'json');

    await Promise.all([
      p1.nextMessage((m) => m.envelope.type === 'auth_ok'),
      p2.nextMessage((m) => m.envelope.type === 'auth_ok'),
      p3.nextMessage((m) => m.envelope.type === 'auth_ok')
    ]);

    // Verify presence broadcast includes all 3 online users
    const pres = await p1.nextMessage(
      (m) => m.envelope.type === 'presence' && (m.envelope.meta?.onlineUsers || []).length === 3
    );
    assert.deepEqual(pres.envelope.meta.onlineUsers.sort(), ['phone1', 'phone2', 'phone3']);

    // Verify unsupported protocol switch is rejected cleanly
    p1.ws.send(encodeOutgoingFrame(buildEnvelope({ type: 'set_protocol', from: 'phone1', body: 'xml' }), 'json').frame);
    const unsupportedErr = await p1.nextMessage((m) => m.envelope.type === 'error');
    assert.equal(unsupportedErr.envelope.meta.code, 'ERR_UNSUPPORTED_PROTOCOL');

    // Verify ping/pong RTT hook over pipe protocol
    p2.ws.send(encodeOutgoingFrame(buildEnvelope({ type: 'ping', from: 'phone2', body: 'ping', ts: Date.now() }), 'pipe').frame);
    const pong = await p2.nextMessage((m) => m.envelope.type === 'pong');
    assert.equal(pong.protocol, 'pipe');
    assert.equal(pong.envelope.meta.protocol, 'pipe');

    // Abruptly terminate phone3 and verify phone1 <-> phone2 keep working smoothly
    p3.ws.terminate();
    await new Promise((r) => setTimeout(r, 60));

    p2.ws.send(encodeOutgoingFrame(buildEnvelope({ type: 'msg', from: 'phone2', to: 'phone1', body: 'Still alive!' }), 'pipe').frame);
    const msgAtP1 = await p1.nextMessage((m) => m.envelope.type === 'msg');
    assert.equal(msgAtP1.protocol, 'json');
    assert.equal(msgAtP1.envelope.body, 'Still alive!');

    // Verify Member 1 /metrics and Member 2 /protocol/stats agree
    const [mRes, pRes] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/metrics`),
      fetch(`http://127.0.0.1:${port}/protocol/stats`)
    ]);
    const mData = await mRes.json();
    const pData = await pRes.json();

    assert.equal(mData.activeConnections, 2);
    assert.equal(mData.totalConnections, 3);
    assert.equal(mData.totalDisconnections, 1);
    assert.ok(pData.protocols.json.totalFrames > 0);
    assert.ok(pData.protocols.pipe.totalFrames > 0);

    p1.ws.close();
    p2.ws.close();
  } finally {
    terminateTestClients();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test('Protocol 3 (Binary + CRC-32): lossless round-trip and single-bit corruption detection', () => {
  const input = buildEnvelope({
    type: 'group_msg',
    id: generateMessageId(),
    from: 'phone1',
    to: 'phone2',
    room: 'csen503-lab',
    ts: 1764680000999,
    seq: 1024,
    body: 'Binary frame with | pipes, %20, \nnewlines & 🚀 أهلاً',
    meta: { encrypted: true, alg: 'AES-GCM', iv: 'deadbeef' }
  });

  const wireBuf = encodeBinaryFrame(input);
  assert.ok(Buffer.isBuffer(wireBuf));
  assert.equal(wireBuf[0], 0x43); // 'C'
  assert.equal(wireBuf[1], 0x53); // 'S'

  const decoded = decodeBinaryFrame(wireBuf);
  assert.deepEqual(decoded, input);

  // Flip 1 single bit in the payload and verify CRC-32 catches it immediately
  const corrupted = Buffer.from(wireBuf);
  corrupted[corrupted.length - 6] ^= 0x01;
  assert.throws(
    () => decodeBinaryFrame(corrupted),
    (err) => err instanceof ProtocolError && err.code === 'ERR_CHECKSUM_MISMATCH'
  );
});

test('End-to-end 3-protocol live WebSocket: JSON <-> Binary <-> Pipe and live CRC-32 bit-flip rejection', async () => {
  const { httpServer } = createChatServer();
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();

  try {
    const cJson = await openClient(port);
    const cBin = await openClient(port);
sendTestAuth(cJson, 'alice', 'json');
    sendTestAuth(cBin, 'bob', 'binary');
    

    const authJson = await cJson.nextMessage((m) => m.envelope.type === 'auth_ok');
    const authBin = await cBin.nextMessage((m) => m.envelope.type === 'auth_ok');
    assert.equal(authJson.protocol, 'json');
    assert.equal(authBin.protocol, 'binary');

    // Cross-protocol: alice sends JSON -> bob receives native Binary frame
    const msg = buildEnvelope({ type: 'msg', from: 'alice', to: 'bob', body: 'Hello Binary World! 🚀' });
    cJson.ws.send(encodeOutgoingFrame(msg, 'json').frame);

    const atBob = await cBin.nextMessage((m) => m.envelope.type === 'msg');
    assert.equal(atBob.protocol, 'binary');
    assert.equal(atBob.envelope.body, 'Hello Binary World! 🚀');

    // Corrupted binary frame (1 bit flipped) -> server rejects with ERR_CHECKSUM_MISMATCH
    const badBin = encodeBinaryFrame(buildEnvelope({ type: 'msg', from: 'bob', to: 'alice', body: 'Corrupt me' }));
    badBin[badBin.length - 6] ^= 0x01;
    cBin.ws.send(badBin);

    const crcErr = await cBin.nextMessage((m) => m.envelope.type === 'error');
    assert.equal(crcErr.protocol, 'binary');
    assert.equal(crcErr.envelope.meta.code, 'ERR_CHECKSUM_MISMATCH');

    cJson.ws.close();
    cBin.ws.close();
  } finally {
    terminateTestClients();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test('V1 Rubric Encapsulation & Burst: Arabic, quotes, braces, pipe, backslash, literal \\n/\\t, multiline across all 3 protocols', async () => {
  // Exact TA V1 rubric torture payload
  const tortureText =
    'مرحبا بالعالم! "double" \'single\' {braces} | pipe | \\ backslash \\ literal \\n and \\t\nLine 2\n\tIndented Line 3';

  for (const proto of ['json', 'pipe', 'binary']) {
    const env = buildEnvelope({ type: 'msg', from: 'phone1', to: 'phone2', seq: 9, body: tortureText });
    const out = encodeOutgoingFrame(env, proto);
    const decoded = decodeIncomingFrame(out.frame);
    assert.equal(decoded.protocol, proto);
    assert.equal(decoded.envelope.body, tortureText, `Mismatch on protocol=${proto}`);
  }

  // Rapid burst of 15 numbered messages over live WebSocket: zero loss, zero duplication, zero merging/splitting
  const { httpServer } = createChatServer();
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();

  try {
    const sender = await openClient(port);
    const receiver = await openClient(port);

   sendTestAuth(sender, 'pA', 'pipe');
   sendTestAuth(receiver, 'pB', 'binary');
    await sender.nextMessage((m) => m.envelope.type === 'auth_ok');
    await receiver.nextMessage((m) => m.envelope.type === 'auth_ok');

    const count = 15;
    for (let i = 1; i <= count; i += 1) {
      const env = buildEnvelope({
        type: 'msg',
        from: 'pA',
        to: 'pB',
        body: i === 7 ? tortureText : `Burst #${i}`
      });
      sender.ws.send(encodeOutgoingFrame(env, 'pipe').frame);
    }

    const received = [];
    for (let i = 1; i <= count; i += 1) {
      const m = await receiver.nextMessage((x) => x.envelope.type === 'msg');
      received.push(m.envelope.body);
    }

    assert.equal(received.length, count);
    assert.equal(received[0], 'Burst #1');
    assert.equal(received[6], tortureText);
    assert.equal(received[14], 'Burst #15');
    assert.equal(new Set(received).size, count, 'No duplicates or merged frames');

    sender.ws.close();
    receiver.ws.close();
  } finally {
    terminateTestClients();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test('Group management commands: JSON, Pipe and Binary compatibility', () => {
  const commands = [
    buildEnvelope({
      type: 'create_group',
      from: 'phone1',
      body: 'Computer Networks'
    }),

    buildEnvelope({
      type: 'add_group_member',
      from: 'phone1',
      to: 'phone2',
      room: 'group123',
      body: ''
    }),

    buildEnvelope({
      type: 'remove_group_member',
      from: 'phone1',
      to: 'phone2',
      room: 'group123',
      body: ''
    }),

    buildEnvelope({
      type: 'list_groups',
      from: 'phone1',
      body: ''
    })
  ];

  // Test every command using all three protocols.
  for (const command of commands) {
    assert.equal(
      validateEnvelope(command).valid,
      true,
      `Invalid command: ${command.type}`
    );

    for (const protocol of ['json', 'pipe', 'binary']) {
      const encoded = encodeOutgoingFrame(command, protocol);
      const decoded = decodeIncomingFrame(encoded.frame);

      assert.equal(decoded.protocol, protocol);

      assert.deepEqual(
        decoded.envelope,
        command,
        `${command.type} failed using ${protocol}`
      );
    }
  }

  // Invalid group creation must be rejected.
  const invalidGroup = buildEnvelope({
    type: 'create_group',
    from: 'phone1',
    body: ''
  });

  assert.equal(validateEnvelope(invalidGroup).valid, false);

  // Adding a member without a group ID must be rejected.
  const invalidMember = buildEnvelope({
    type: 'add_group_member',
    from: 'phone1',
    body: ''
  });

  assert.equal(validateEnvelope(invalidMember).valid, false);

  // Removing a member without a group ID or target username must be rejected.
  const invalidRemove = buildEnvelope({
    type: 'remove_group_member',
    from: 'phone1',
    body: ''
  });

  assert.equal(validateEnvelope(invalidRemove).valid, false);

  console.log('PASS: Group commands work across all three protocols');
  console.log('PASS: Invalid group commands rejected');
});

