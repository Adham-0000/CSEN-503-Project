#!/usr/bin/env node
/**
 * CSEN 503 Protocol Benchmark Runner (Member 2)
 *
 * Compares Protocol 1 (JSON), Protocol 2 (Pipe-Delimited), and Protocol 3 (Custom Binary + CRC-32)
 * across realistic messaging payloads. Run with: `npm run bench`
 */
const { compareEnvelope } = require('../src/protocol');

const ITERATIONS = Number(process.argv[2]) || 2000;

const SCENARIOS = [
  {
    name: '1. Short Chat ("Hi")',
    envelope: { type: 'msg', from: 'phone1', to: 'phone2', seq: 1, body: 'Hi' }
  },
  {
    name: '2. Typical Chat (45 chars)',
    envelope: {
      type: 'msg',
      from: 'phone1',
      to: 'phone2',
      seq: 42,
      body: 'Hey! Are you ready for the CSEN 503 live demo?'
    }
  },
  {
    name: '3. Special Chars + Encrypted Meta',
    envelope: {
      type: 'group_msg',
      from: 'phone1',
      room: 'team-alpha',
      seq: 128,
      body: '100% ready | pipes | newlines\nUnicode 🚀 أهلاً',
      meta: { encrypted: true, alg: 'AES-GCM', iv: 'a1b2c3d4e5f6' }
    }
  },
  {
    name: '4. Large Payload (2 KB)',
    envelope: {
      type: 'msg',
      from: 'phone1',
      to: 'phone2',
      seq: 999,
      body: 'CSEN503_DATA_BLOCK '.repeat(108)
    }
  }
];

console.log(`\nCSEN 503 Application-Layer Protocol Benchmark (${ITERATIONS} iterations/scenario)\n`);

const rows = SCENARIOS.map((sc) => {
  const r = compareEnvelope(sc.envelope, ITERATIONS);
  return {
    Scenario: sc.name,
    'JSON (B)': r.json.byteLength,
    'Pipe (B)': `${r.pipe.byteLength} (-${r.pipe.byteSavingsPctVsJson}%)`,
    'Binary (B)': `${r.binary.byteLength} (-${r.binary.byteSavingsPctVsJson}%)`,
    'JSON (µs)': `${(r.json.avgEncodeMs * 1000).toFixed(1)}/${(r.json.avgDecodeMs * 1000).toFixed(1)}`,
    'Pipe (µs)': `${(r.pipe.avgEncodeMs * 1000).toFixed(1)}/${(r.pipe.avgDecodeMs * 1000).toFixed(1)}`,
    'Bin (µs)': `${(r.binary.avgEncodeMs * 1000).toFixed(1)}/${(r.binary.avgDecodeMs * 1000).toFixed(1)}`,
    Parity: r.roundTripEqual ? 'PASS' : 'FAIL'
  };
});

console.table(rows);
console.log('Notes:');
console.log('  - Timings shown as avgEncode / avgDecode in microseconds (µs).');
console.log('  - Binary protocol includes a 4-byte IEEE 802.3 CRC-32 integrity checksum on every frame.\n');
