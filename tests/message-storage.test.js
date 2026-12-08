
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { db } = require('../src/database');
const { registerUser } = require('../src/auth');

const {
  savePrivateMessage,
  saveGroupMessage,
  getPrivateHistory,
  getGroupHistory,
  getPendingDeliveries,
  markMessageDelivered
} = require('../src/messageStorage');

const suffix = crypto.randomBytes(4).toString('hex');

const user1 = `alice_${suffix}`;
const user2 = `bob_${suffix}`;
const user3 = `carol_${suffix}`;
const groupId = `group_${suffix}`;

const insertedMessageIds = [];

try {
  // Create three test accounts.
  registerUser(user1, 'TestPassword123!');
  registerUser(user2, 'TestPassword123!');
  registerUser(user3, 'TestPassword123!');

  console.log('PASS: Three users registered');

  // Create a test group.
  db.prepare(`
    INSERT INTO chat_groups (
      group_id, group_name, created_by, created_at
    )
    VALUES (?, ?, ?, ?)
  `).run(groupId, 'Test Group', user1, Date.now());

  const addMember = db.prepare(`
    INSERT INTO group_members (
      group_id, username, role, joined_at
    )
    VALUES (?, ?, ?, ?)
  `);

  addMember.run(groupId, user1, 'admin', Date.now());
  addMember.run(groupId, user2, 'member', Date.now());
  addMember.run(groupId, user3, 'member', Date.now());

  console.log('PASS: Three-member group created');

  // Test private message storage.
  const privateMessage = {
    type: 'msg',
    id: crypto.randomUUID(),
    from: user1,
    to: user2,
    ts: Date.now(),
    seq: 1,
    body: 'Hello from Alice!'
  };

  insertedMessageIds.push(privateMessage.id);

  const privateResult = savePrivateMessage(privateMessage);

  assert.equal(privateResult.saved, true);

  console.log('PASS: Private message saved');

  // Test duplicate prevention.
  const duplicateResult = savePrivateMessage(privateMessage);

  assert.equal(duplicateResult.duplicate, true);

  console.log('PASS: Duplicate message rejected');

  // Retrieve conversation from the receiver's account.
  const privateHistory = getPrivateHistory(user2, user1);

  assert.equal(privateHistory.length, 1);
  assert.equal(privateHistory[0].body, 'Hello from Alice!');

  console.log('PASS: Private history retrieved');

  // Check pending delivery.
  const pending = getPendingDeliveries(user2);

  assert.ok(pending.some(m => m.id === privateMessage.id));

  console.log('PASS: Pending delivery retrieved');

  // Mark message delivered.
  assert.equal(
    markMessageDelivered(privateMessage.id, user2),
    true
  );

  assert.equal(
    getPendingDeliveries(user2).some(
      m => m.id === privateMessage.id
    ),
    false
  );

  console.log('PASS: Delivery status updated');

  // Test group message.
  const groupMessage = {
    type: 'group_msg',
    id: crypto.randomUUID(),
    from: user1,
    room: groupId,
    ts: Date.now(),
    seq: 2,
    body: 'Hello everyone!'
  };

  insertedMessageIds.push(groupMessage.id);

  const groupResult = saveGroupMessage(groupMessage);

  assert.equal(groupResult.saved, true);
  assert.equal(groupResult.recipients, 2);

  console.log('PASS: Group message saved');

  // Retrieve group history.
  const groupHistory = getGroupHistory(groupId, user2);

  assert.equal(groupHistory.length, 1);
  assert.equal(groupHistory[0].body, 'Hello everyone!');

  console.log('PASS: Group history retrieved');

  // Both other users should have a pending group message.
  for (const recipient of [user2, user3]) {
    const messages = getPendingDeliveries(recipient);

    assert.ok(
      messages.some(m => m.id === groupMessage.id)
    );
  }

  console.log('PASS: Group delivery records created');

  // Non-members cannot read group history.
  assert.throws(
    () => getGroupHistory('unknown-group', user2),
    /not a member/
  );

  console.log('PASS: Group history access restricted');

  console.log('\nALL MESSAGE STORAGE TESTS PASSED!');

} finally {
  // Clean up the temporary test data.
  for (const id of insertedMessageIds) {
    db.prepare(
      'DELETE FROM message_deliveries WHERE message_id = ?'
    ).run(id);

    db.prepare(
      'DELETE FROM messages WHERE message_id = ?'
    ).run(id);
  }

  db.prepare(
    'DELETE FROM chat_groups WHERE group_id = ?'
  ).run(groupId);

  db.prepare(
    'DELETE FROM users WHERE username IN (?, ?, ?)'
  ).run(user1, user2, user3);

  db.close();
}
