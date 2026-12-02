/**
 * Application-Layer Protocol Facade (Member 2)
 *
 * Re-exports the modular protocol implementation from `./protocol/index.js`
 * while preserving 100% compatibility with existing `require('./protocol')` imports.
 */
module.exports = require('./protocol/index');
