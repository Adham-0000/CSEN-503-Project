
const crypto = require('node:crypto');
const { db } = require('./database');

// Session lasts 24 hours.
const SESSION_DURATION = 24 * 60 * 60 * 1000;

// Password hashing settings.
const SCRYPT_OPTIONS = {
  N: 16384,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024
};

// Validate usernames.
function validateUsername(username) {
  if (typeof username !== 'string') {
    throw new Error('Username must be text');
  }

  const clean = username.trim();

  if (
    clean.length === 0 ||
    clean.length > 32 ||
    /[\u0000-\u001F\u007F]/.test(clean)
  ) {
    throw new Error('Username must be 1-32 characters');
  }

  return clean;
}

// Validate passwords.
function validatePassword(password) {
  if (
    typeof password !== 'string' ||
    password.length < 8 ||
    password.length > 128
  ) {
    throw new Error('Password must be 8-128 characters');
  }
}

// Hash a password using a random salt.
function hashPassword(password) {
  validatePassword(password);

  const salt = crypto.randomBytes(16);

  const hash = crypto.scryptSync(
    password,
    salt,
    64,
    SCRYPT_OPTIONS
  );

  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

// Compare a password with its stored hash.
function verifyPassword(password, storedHash) {
  try {
    const parts = storedHash.split('$');

    if (
      parts.length !== 3 ||
      parts[0] !== 'scrypt' ||
      !/^[a-f0-9]{32}$/i.test(parts[1]) ||
      !/^[a-f0-9]{128}$/i.test(parts[2])
    ) {
      return false;
    }

    const salt = Buffer.from(parts[1], 'hex');
    const originalHash = Buffer.from(parts[2], 'hex');

    const newHash = crypto.scryptSync(
      password,
      salt,
      64,
      SCRYPT_OPTIONS
    );

    return crypto.timingSafeEqual(originalHash, newHash);
  } catch {
    return false;
  }
}

// Register a new user.
function registerUser(username, password) {
  const cleanUsername = validateUsername(username);
  const passwordHash = hashPassword(password);
  const createdAt = Date.now();

  const existingUser = db.prepare(
    'SELECT username FROM users WHERE username = ?'
  ).get(cleanUsername);

  if (existingUser) {
    throw new Error('Username already exists');
  }

  db.prepare(`
    INSERT INTO users (username, password_hash, created_at)
    VALUES (?, ?, ?)
  `).run(cleanUsername, passwordHash, createdAt);

  return {
    username: cleanUsername,
    createdAt
  };
}

// Generate a session token.
function createSession(username) {
  const token = crypto.randomBytes(32).toString('base64url');

  // Store only the hash of the session token.
  const tokenHash = crypto
    .createHash('sha256')
    .update(token)
    .digest('hex');

  const createdAt = Date.now();
  const expiresAt = createdAt + SESSION_DURATION;

  db.prepare(`
    INSERT INTO sessions (
      token_hash, username, created_at, expires_at
    )
    VALUES (?, ?, ?, ?)
  `).run(tokenHash, username, createdAt, expiresAt);

  return { token, expiresAt };
}

// Log in an existing user.
function loginUser(username, password) {
  const cleanUsername = validateUsername(username);

  if (typeof password !== 'string') {
    throw new Error('Invalid username or password');
  }

  const user = db.prepare(`
    SELECT username, password_hash
    FROM users
    WHERE username = ?
  `).get(cleanUsername);

  if (!user || !verifyPassword(password, user.password_hash)) {
    throw new Error('Invalid username or password');
  }

  const session = createSession(user.username);

  return {
    user: {
      username: user.username
    },
    token: session.token,
    expiresAt: session.expiresAt
  };
}

// Verify a session token.
function authenticateSession(token) {
  if (typeof token !== 'string' || token.length > 200) {
    return null;
  }

  const tokenHash = crypto
    .createHash('sha256')
    .update(token)
    .digest('hex');

  const session = db.prepare(`
    SELECT username, expires_at
    FROM sessions
    WHERE token_hash = ?
      AND revoked_at IS NULL
      AND expires_at > ?
  `).get(tokenHash, Date.now());

  if (!session) {
    return null;
  }

  return {
    username: session.username,
    expiresAt: session.expires_at
  };
}

// Log out a user by revoking their session.
function logoutUser(token) {
  if (typeof token !== 'string') {
    return false;
  }

  const tokenHash = crypto
    .createHash('sha256')
    .update(token)
    .digest('hex');

  const result = db.prepare(`
    UPDATE sessions
    SET revoked_at = ?
    WHERE token_hash = ?
      AND revoked_at IS NULL
  `).run(Date.now(), tokenHash);

  return result.changes > 0;
}

module.exports = {
  registerUser,
  loginUser,
  authenticateSession,
  logoutUser,
  hashPassword,
  verifyPassword
};
