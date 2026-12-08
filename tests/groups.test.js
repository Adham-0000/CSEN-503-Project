
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { db } = require('../src/database');
const { registerUser } = require('../src/auth');

const {
  createGroup,
  addGroupMember,
  removeGroupMember,
  isGroupMember,
  getGroupMembers,
  getUserGroups
} = require('../src/groups');

const suffix = crypto.randomBytes(4).toString('hex');

const alice = `alice_${suffix}`;
const bob = `bob_${suffix}`;
const carol = `carol_${suffix}`;
const david = `david_${suffix}`;

let groupId;

try {
  // Create four temporary accounts.
  for (const username of [alice, bob, carol, david]) {
    registerUser(username, 'TestPassword123!');
  }

  console.log('PASS: Four test users registered');

  // Create a group with three members.
  const group = createGroup(
    alice,
    'Computer Networks',
    [bob, carol]
  );

  groupId = group.groupId;

  assert.equal(group.members.length, 3);

  console.log('PASS: Three-member group created');

  // Check group roles.
  const groupInfo = getGroupMembers(groupId, alice);

  assert.equal(groupInfo.members.length, 3);
  assert.equal(
    groupInfo.members.find(m => m.username === alice).role,
    'admin'
  );

  console.log('PASS: Group members and admin role retrieved');

  // Add a fourth member.
  assert.equal(addGroupMember(groupId, alice, david), true);

  assert.equal(isGroupMember(groupId, david), true);

  console.log('PASS: New member added');

  // Prevent duplicate members.
  assert.throws(
    () => addGroupMember(groupId, alice, bob),
    /already a group member/
  );

  console.log('PASS: Duplicate membership rejected');

  // Only admins can add members.
  assert.throws(
    () => addGroupMember(groupId, bob, david),
    /Only group admins/
  );

  console.log('PASS: Admin permission enforced');

  // Non-members cannot access group membership.
 assert.throws(
  () => getGroupMembers(groupId, 'unknown_user'),
  /not a member of this group/
);
  console.log('PASS: Invalid user rejected');

  // List groups for a member.
  const bobGroups = getUserGroups(bob);

  assert.equal(
    bobGroups.some(g => g.group_id === groupId),
    true
  );

  console.log('PASS: User groups retrieved');

  // Remove a member.
  assert.equal(removeGroupMember(groupId, alice, david), true);

  assert.equal(isGroupMember(groupId, david), false);

  console.log('PASS: Group member removed');

  console.log('\nALL GROUP MANAGEMENT TESTS PASSED!');

} finally {
  // Clean temporary test data.
  if (groupId) {
    db.prepare(
      'DELETE FROM group_members WHERE group_id = ?'
    ).run(groupId);

    db.prepare(
      'DELETE FROM chat_groups WHERE group_id = ?'
    ).run(groupId);
  }

  db.prepare(`
    DELETE FROM users
    WHERE username IN (?, ?, ?, ?)
  `).run(alice, bob, carol, david);

  db.close();
}
