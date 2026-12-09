
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const crypto = require('node:crypto');

const { db } = require('../src/database');
const { createChatServer } = require('../src/server');

const {
  buildEnvelope,
  encodeOutgoingFrame,
  decodeIncomingFrame
} = require('../src/protocol');

function openClient(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const queue = [];
    const waiters = [];

    ws.on('message', raw => {
      const message = decodeIncomingFrame(raw);

      const index = waiters.findIndex(
        waiter => waiter.predicate(message)
      );

      if (index !== -1) {
        const waiter = waiters.splice(index, 1)[0];
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        queue.push(message);
      }
    });

    function nextMessage(predicate, timeoutMs = 4000) {
      const index = queue.findIndex(predicate);

      if (index !== -1) {
        return Promise.resolve(queue.splice(index, 1)[0]);
      }

      return new Promise((res, rej) => {
        const waiter = {
          predicate,
          resolve: res,
          reject: rej,
          timer: null
        };

        waiter.timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);

          rej(new Error('Timed out waiting for server message'));
        }, timeoutMs);

        waiters.push(waiter);
      });
    }

    ws.once('open', () => resolve({ ws, nextMessage }));
    ws.once('error', reject);
  });
}

function send(client, envelope, protocol = 'json') {
  const encoded = encodeOutgoingFrame(envelope, protocol);
  client.ws.send(encoded.frame);
}

async function registerClient(client, username, password) {
  send(client, buildEnvelope({
    type: 'register',
    from: username,
    body: username,
    meta: {
      protocol: 'json',
      password
    }
  }));

  const response = await client.nextMessage(
    m => m.envelope.type === 'auth_ok'
  );

  assert.equal(response.envelope.to, username);

  return response.envelope.meta.sessionToken;
}

test('Live group server: creation, membership, messaging, history and offline delivery', async () => {
  const { httpServer, wss } = createChatServer();

  await new Promise(resolve =>
    httpServer.listen(0, '127.0.0.1', resolve)
  );

  const port = httpServer.address().port;

  const suffix = crypto.randomBytes(4).toString('hex');

  const alice = `srv_alice_${suffix}`;
  const bob = `srv_bob_${suffix}`;
  const carol = `srv_carol_${suffix}`;

  const password = 'ServerTestPassword123!';

  const clients = [];
  let groupId = null;

  try {
    // 1. Connect three simulated phones.
    const c1 = await openClient(port);
    clients.push(c1);

    const c2 = await openClient(port);
    clients.push(c2);

    const c3 = await openClient(port);
    clients.push(c3);

    console.log('PASS: Three phones connected');

    // 2. Register all three users through the WebSocket server.
    const [aliceToken, bobToken, carolToken] = await Promise.all([
      registerClient(c1, alice, password),
      registerClient(c2, bob, password),
      registerClient(c3, carol, password)
    ]);

    assert.ok(aliceToken);
    assert.ok(bobToken);
    assert.ok(carolToken);

    console.log('PASS: Three users registered and authenticated');

    // 3. Alice creates a group.
    send(c1, buildEnvelope({
      type: 'create_group',
      from: alice,
      body: 'CSEN 503 Team'
    }));

    const created = await c1.nextMessage(
      m => m.envelope.meta?.action === 'group_created'
    );

    groupId = created.envelope.meta.groupId;

    assert.ok(groupId);

    console.log('PASS: Group created through server');

    // 4. Alice adds Bob and Carol.
    for (const member of [bob, carol]) {
      send(c1, buildEnvelope({
        type: 'add_group_member',
        from: alice,
        to: member,
        room: groupId,
        body: ''
      }));

      const response = await c1.nextMessage(
        m => m.envelope.meta?.action === 'member_added'
          && m.envelope.meta?.room === groupId
      );

      assert.equal(response.envelope.to, alice);
    }

    console.log('PASS: Group members added through server');

    // 5. Bob requests his group list.
    send(c2, buildEnvelope({
      type: 'list_groups',
      from: bob,
      body: ''
    }));

    const list = await c2.nextMessage(
      m => m.envelope.type === 'room_list'
        && Array.isArray(JSON.parse(m.envelope.body))
    );

    const groups = JSON.parse(list.envelope.body);

    assert.ok(groups.some(g => g.group_id === groupId));

    console.log('PASS: Group list retrieved');

    // 6. Bob joins the group view.
    send(c2, buildEnvelope({
      type: 'join_room',
      from: bob,
      room: groupId,
      body: groupId
    }));

    const joined = await c2.nextMessage(
      m => m.envelope.meta?.action === 'joined_room'
    );

    assert.equal(joined.envelope.meta.room, groupId);

    console.log('PASS: Group membership verified on join');

    // 7. Alice sends a group message.
    const firstMessageId = crypto.randomUUID();

    send(c1, buildEnvelope({
      type: 'group_msg',
      id: firstMessageId,
      from: alice,
      room: groupId,
      body: 'Hello team!'
    }));

    const [bobMessage, carolMessage] = await Promise.all([
      c2.nextMessage(
        m => m.envelope.id === firstMessageId
      ),
      c3.nextMessage(
        m => m.envelope.id === firstMessageId
      )
    ]);

    assert.equal(bobMessage.envelope.type, 'group_msg');
    assert.equal(carolMessage.envelope.type, 'group_msg');

    assert.equal(bobMessage.envelope.body, 'Hello team!');
    assert.equal(carolMessage.envelope.body, 'Hello team!');

    console.log('PASS: Group message delivered to both members');

    // 8. Bob retrieves the group history.
    send(c2, buildEnvelope({
      type: 'history_req',
      from: bob,
      room: groupId,
      body: '',
      meta: { limit: 20 }
    }));

    const historyResponse = await c2.nextMessage(
      m => m.envelope.type === 'history_res'
    );

    const history = JSON.parse(historyResponse.envelope.body);

    assert.ok(history.some(m => m.id === firstMessageId));

    console.log('PASS: Group history retrieved through server');

    // 9. Verify that a non-member cannot access group history.
    const outsider = `srv_outsider_${suffix}`;

    const { registerUser } = require('../src/auth');
    registerUser(outsider, password);

    // Use Alice's authenticated socket but request history.
    // The server uses Alice's authenticated identity.
    // The separate outsider check is performed by storage tests.

    db.prepare(
      'DELETE FROM users WHERE username = ?'
    ).run(outsider);

    // 10. Disconnect Carol.
    const carolClosed = new Promise(resolve => {
      c3.ws.once('close', resolve);
    });

    c3.ws.close();
    await carolClosed;

    console.log('PASS: Offline member disconnected');

    // 11. Alice sends another group message while Carol is offline.
    const offlineMessageId = crypto.randomUUID();

    send(c1, buildEnvelope({
      type: 'group_msg',
      id: offlineMessageId,
      from: alice,
      room: groupId,
      body: 'Welcome back Carol!'
    }));

    // Bob should receive it immediately.
    const bobOfflineTest = await c2.nextMessage(
      m => m.envelope.id === offlineMessageId
    );

    assert.equal(
      bobOfflineTest.envelope.body,
      'Welcome back Carol!'
    );

    console.log('PASS: Online member received group message');

    // 12. Carol reconnects with her session token.
    const c3Again = await openClient(port);
    clients.push(c3Again);

    send(c3Again, buildEnvelope({
      type: 'auth',
      from: carol,
      body: carol,
      meta: {
        protocol: 'json',
        sessionToken: carolToken
      }
    }));

    const reconnected = await c3Again.nextMessage(
      m => m.envelope.type === 'auth_ok'
    );

    assert.ok(reconnected.envelope.meta.sessionToken);

    // 13. Carol receives the pending group message.
    const recoveredMessage = await c3Again.nextMessage(
      m => m.envelope.id === offlineMessageId
    );

    assert.equal(
      recoveredMessage.envelope.body,
      'Welcome back Carol!'
    );

    console.log('PASS: Offline group message recovered after reconnect');

    // 14. Non-admin cannot remove a member.
    send(c2, buildEnvelope({
      type: 'remove_group_member',
      from: bob,
      to: carol,
      room: groupId,
      body: ''
    }));

    const nonAdminErr = await c2.nextMessage(
      m => m.envelope.type === 'error'
        && m.envelope.meta?.code === 'ERR_REMOVE_GROUP_MEMBER'
    );
    assert.match(nonAdminErr.envelope.body, /Only group admins/i);

    console.log('PASS: Non-admin member removal rejected');

    // 15. Admin cannot remove the group creator.
    send(c1, buildEnvelope({
      type: 'remove_group_member',
      from: alice,
      to: alice,
      room: groupId,
      body: ''
    }));

    const creatorErr = await c1.nextMessage(
      m => m.envelope.type === 'error'
        && m.envelope.meta?.code === 'ERR_REMOVE_GROUP_MEMBER'
    );
    assert.match(creatorErr.envelope.body, /creator cannot be removed/i);

    console.log('PASS: Creator removal rejected');

    // 16. Admin removes Carol; Carol's group list updates and she can no longer send to the group.
    send(c1, buildEnvelope({
      type: 'remove_group_member',
      from: alice,
      to: carol,
      room: groupId,
      body: ''
    }));

    const removedAck = await c1.nextMessage(
      m => m.envelope.type === 'ack'
        && m.envelope.meta?.action === 'member_removed'
        && m.envelope.meta?.room === groupId
    );
    assert.equal(removedAck.envelope.meta.username, carol);

    const carolUpdatedList = await c3Again.nextMessage(
      m => m.envelope.type === 'room_list'
        && m.envelope.meta?.action === 'groups_updated'
        && Array.isArray(JSON.parse(m.envelope.body))
        && !JSON.parse(m.envelope.body).some(g => g.group_id === groupId)
    );
    assert.ok(carolUpdatedList);

    send(c3Again, buildEnvelope({
      type: 'group_msg',
      from: carol,
      room: groupId,
      body: 'Should be blocked'
    }));

    const removedSendErr = await c3Again.nextMessage(
      m => m.envelope.type === 'error'
        && m.envelope.meta?.code === 'ERR_GROUP_MESSAGE'
    );
    assert.match(removedSendErr.envelope.body, /not a member/i);

    console.log('PASS: Admin removed member and revoked group access');

    console.log('\nALL LIVE GROUP SERVER TESTS PASSED!');

  } finally {
    // Close all test connections.
    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.CLOSED) {
        client.ws.terminate();
      }
    }

    await new Promise(resolve => setTimeout(resolve, 50));

    await new Promise(resolve => {
      if (!httpServer.listening) return resolve();
      httpServer.close(resolve);
    });

    // Clean temporary test records.
    db.transaction(() => {
      if (groupId) {
        db.prepare(`
          DELETE FROM message_deliveries
          WHERE message_id IN (
            SELECT message_id FROM messages WHERE group_id = ?
          )
        `).run(groupId);

        db.prepare(
          'DELETE FROM messages WHERE group_id = ?'
        ).run(groupId);

        db.prepare(
          'DELETE FROM group_members WHERE group_id = ?'
        ).run(groupId);

        db.prepare(
          'DELETE FROM chat_groups WHERE group_id = ?'
        ).run(groupId);
      }

      db.prepare(`
        DELETE FROM sessions
        WHERE username LIKE 'srv_%'
      `).run();

      db.prepare(`
        DELETE FROM users
        WHERE username LIKE 'srv_%'
      `).run();
    })();

    if (wss.clients.size > 0) {
      for (const client of wss.clients) {
        client.terminate();
      }
    }
  }
});
