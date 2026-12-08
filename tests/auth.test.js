
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { db } = require('../src/database');

const {
  registerUser,
  loginUser,
  authenticateSession,
  logoutUser
} = require('../src/auth');

const username =
  'member4_test_' + crypto.randomBytes(4).toString('hex');

const password = 'TestPassword123!';

try {
  // Test 1: Registration.
  const registered = registerUser(username, password);

  assert.equal(registered.username, username);
  console.log('PASS: User registration');

  // Test 2: Password is hashed, not stored as plain text.
  const savedUser = db.prepare(
    'SELECT password_hash FROM users WHERE username = ?'
  ).get(username);

  assert.ok(savedUser.password_hash.startsWith('scrypt$'));
  assert.notEqual(savedUser.password_hash, password);

  console.log('PASS: Password hashing');

  // Test 3: Duplicate username rejected.
  assert.throws(
    () => registerUser(username, password),
    /already exists/
  );

  console.log('PASS: Duplicate registration rejected');

  // Test 4: Incorrect password rejected.
  assert.throws(
    () => loginUser(username, 'WrongPassword123!'),
    /Invalid username or password/
  );

  console.log('PASS: Incorrect password rejected');

  // Test 5: Successful login.
  const login = loginUser(username, password);

  assert.ok(login.token);
  console.log('PASS: Login successful');

  // Test 6: Session verification.
  const session = authenticateSession(login.token);

  assert.equal(session.username, username);
  console.log('PASS: Session verification');

  // Test 7: Logout.
  assert.equal(logoutUser(login.token), true);
  assert.equal(authenticateSession(login.token), null);

  console.log('PASS: Logout and session revocation');

  console.log('\nALL AUTHENTICATION TESTS PASSED!');

} finally {
  // Remove temporary test account.
  db.prepare(
    'DELETE FROM users WHERE username = ?'
  ).run(username);

  db.close();
}
