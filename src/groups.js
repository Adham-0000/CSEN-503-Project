
const crypto = require('node:crypto');
const { db } = require('./database');

function validateUsername(username) {
  if (
    typeof username !== 'string' ||
    !/^[A-Za-z0-9._:@-]{1,64}$/.test(username.trim())
  ) {
    throw new Error('Invalid username');
  }

  return username.trim();
}

function validateGroupName(name) {
  if (typeof name !== 'string') {
    throw new Error('Group name must be text');
  }

  const cleanName = name.trim();

  if (!cleanName || cleanName.length > 64) {
    throw new Error('Group name must contain 1-64 characters');
  }

  return cleanName;
}

function ensureUserExists(username) {
  const user = db.prepare(
    'SELECT username FROM users WHERE username = ?'
  ).get(username);

  if (!user) {
    throw new Error(`User "${username}" does not exist`);
  }

  return user.username;
}

function ensureGroupExists(groupId) {
  const group = db.prepare(`
    SELECT group_id, group_name, created_by, created_at
    FROM chat_groups
    WHERE group_id = ?
  `).get(groupId);

  if (!group) {
    throw new Error('Group does not exist');
  }

  return group;
}

function ensureAdmin(groupId, username) {
  const membership = db.prepare(`
    SELECT role
    FROM group_members
    WHERE group_id = ? AND username = ?
  `).get(groupId, username);

  if (!membership || membership.role !== 'admin') {
    throw new Error('Only group admins can perform this action');
  }
}

// Create a group and add its initial members.
function createGroup(creator, groupName, initialMembers = []) {
  const admin = validateUsername(creator);
  const name = validateGroupName(groupName);

  if (!Array.isArray(initialMembers)) {
    throw new Error('Initial members must be an array');
  }

  if (initialMembers.length > 49) {
    throw new Error('A group can contain at most 50 members');
  }

  const members = [
    ...new Set([
      admin,
      ...initialMembers.map(validateUsername)
    ])
  ];

  const groupId = `grp_${crypto.randomUUID()}`;
  const createdAt = Date.now();

  return db.transaction(() => {
    ensureUserExists(admin);

    for (const member of members) {
      ensureUserExists(member);
    }

    db.prepare(`
      INSERT INTO chat_groups (
        group_id,
        group_name,
        created_by,
        created_at
      )
      VALUES (?, ?, ?, ?)
    `).run(groupId, name, admin, createdAt);

    const insertMember = db.prepare(`
      INSERT INTO group_members (
        group_id,
        username,
        role,
        joined_at
      )
      VALUES (?, ?, ?, ?)
    `);

    for (const member of members) {
      insertMember.run(
        groupId,
        member,
        member === admin ? 'admin' : 'member',
        createdAt
      );
    }

    return {
      groupId,
      groupName: name,
      createdBy: admin,
      members
    };
  })();
}

// Add a member (only an admin can do this).
function addGroupMember(groupId, admin, newMember) {
  const cleanAdmin = validateUsername(admin);
  const cleanMemberInput = validateUsername(newMember);

  return db.transaction(() => {
    ensureGroupExists(groupId);
    ensureAdmin(groupId, cleanAdmin);
    const cleanMember = ensureUserExists(cleanMemberInput);

    const alreadyMember = db.prepare(`
      SELECT 1
      FROM group_members
      WHERE group_id = ? AND username = ?
    `).get(groupId, cleanMember);

    if (alreadyMember) {
      throw new Error('User is already a group member');
    }

    db.prepare(`
      INSERT INTO group_members (
        group_id, username, role, joined_at
      )
      VALUES (?, ?, 'member', ?)
    `).run(groupId, cleanMember, Date.now());

    return true;
  })();
}

// Remove a member (only an admin can do this).
function removeGroupMember(groupId, admin, targetMember) {
  const cleanAdmin = validateUsername(admin);
  const cleanTargetInput = validateUsername(targetMember);

  return db.transaction(() => {
    const group = ensureGroupExists(groupId);
    ensureAdmin(groupId, cleanAdmin);

    const targetRow = db.prepare(
      'SELECT username FROM users WHERE username = ?'
    ).get(cleanTargetInput);
    const cleanTarget = targetRow ? targetRow.username : cleanTargetInput;

    if (cleanTarget.toLowerCase() === group.created_by.toLowerCase()) {
      throw new Error('The group creator cannot be removed');
    }

    const result = db.prepare(`
      DELETE FROM group_members
      WHERE group_id = ? AND username = ? COLLATE NOCASE
    `).run(groupId, cleanTarget);

    return result.changes > 0;
  })();
}

// Check whether a user belongs to a group.
function isGroupMember(groupId, username) {
  const cleanUsername = validateUsername(username);

  return Boolean(db.prepare(`
    SELECT 1
    FROM group_members
    WHERE group_id = ? AND username = ?
  `).get(groupId, cleanUsername));
}

// Retrieve a group's information and members.
function getGroupMembers(groupId, requester) {
  const cleanRequester = validateUsername(requester);
  const group = ensureGroupExists(groupId);

  if (!isGroupMember(groupId, cleanRequester)) {
    throw new Error('You are not a member of this group');
  }

  const members = db.prepare(`
    SELECT username, role, joined_at
    FROM group_members
    WHERE group_id = ?
    ORDER BY joined_at ASC, username ASC
  `).all(groupId);

  return {
    ...group,
    members
  };
}

// Retrieve every group belonging to a user.
function getUserGroups(username) {
  const cleanUsername = validateUsername(username);
  ensureUserExists(cleanUsername);

  return db.prepare(`
    SELECT
      g.group_id,
      g.group_name,
      g.created_by,
      g.created_at,
      gm.role,
      (
        SELECT COUNT(*)
        FROM group_members member_count
        WHERE member_count.group_id = g.group_id
      ) AS member_count
    FROM chat_groups g
    JOIN group_members gm
      ON gm.group_id = g.group_id
    WHERE gm.username = ?
    ORDER BY g.created_at DESC
  `).all(cleanUsername);
}

module.exports = {
  createGroup,
  addGroupMember,
  removeGroupMember,
  isGroupMember,
  getGroupMembers,
  getUserGroups
};
