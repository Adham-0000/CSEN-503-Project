
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

// Create a folder for the database automatically.
const dataDirectory = path.join(__dirname, '..', 'data');

fs.mkdirSync(dataDirectory, { recursive: true });

// Database file location.
const DB_PATH = process.env.DB_PATH || path.join(dataDirectory, 'chat.sqlite');

// Open or create the SQLite database.
const db = new Database(DB_PATH);

// Database configuration.
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

// Create all required tables.
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    username TEXT PRIMARY KEY COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    FOREIGN KEY (username)
      REFERENCES users(username) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS chat_groups (
    group_id TEXT PRIMARY KEY,
    group_name TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (created_by)
      REFERENCES users(username)
  );

  CREATE TABLE IF NOT EXISTS group_members (
    group_id TEXT NOT NULL,
    username TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member'
      CHECK (role IN ('admin', 'member')),
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, username),
    FOREIGN KEY (group_id)
      REFERENCES chat_groups(group_id) ON DELETE CASCADE,
    FOREIGN KEY (username)
      REFERENCES users(username) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS messages (
    message_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('private', 'group')),
    sender TEXT NOT NULL,
    recipient TEXT,
    group_id TEXT,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seq INTEGER,
    protocol TEXT NOT NULL DEFAULT 'json'
      CHECK (protocol IN ('json', 'pipe', 'binary')),

    FOREIGN KEY (sender)
      REFERENCES users(username),
    FOREIGN KEY (recipient)
      REFERENCES users(username),
    FOREIGN KEY (group_id)
      REFERENCES chat_groups(group_id),

    CHECK (
      (kind = 'private'
        AND recipient IS NOT NULL
        AND group_id IS NULL)
      OR
      (kind = 'group'
        AND recipient IS NULL
        AND group_id IS NOT NULL)
    )
  );

  CREATE TABLE IF NOT EXISTS message_deliveries (
    message_id TEXT NOT NULL,
    recipient TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'delivered')),
    queued_at INTEGER NOT NULL,
    delivered_at INTEGER,
    PRIMARY KEY (message_id, recipient),
    FOREIGN KEY (message_id)
      REFERENCES messages(message_id) ON DELETE CASCADE,
    FOREIGN KEY (recipient)
      REFERENCES users(username)
  );

  CREATE INDEX IF NOT EXISTS idx_messages_private_sender
    ON messages(sender, recipient, created_at);

  CREATE INDEX IF NOT EXISTS idx_messages_private_recipient
    ON messages(recipient, sender, created_at);

  CREATE INDEX IF NOT EXISTS idx_messages_group
    ON messages(group_id, created_at);

  CREATE INDEX IF NOT EXISTS idx_deliveries_pending
    ON message_deliveries(recipient, status);
`);

console.log('Database initialized successfully!');
console.log('Database location:', DB_PATH);

module.exports = { db, DB_PATH };
