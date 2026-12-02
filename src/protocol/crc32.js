/**
 * Fast IEEE 802.3 CRC-32 Checksum (256-entry precomputed lookup table)
 *
 * Used by Protocol 3 (Binary) to detect frame corruption / bit-flips
 * at the application-layer framing boundary.
 */
const CRC32_TABLE = new Uint32Array(256);

for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * Computes unsigned 32-bit IEEE 802.3 CRC-32 over a Buffer or Uint8Array slice.
 */
function crc32(bytes, start = 0, end = bytes.length) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function formatCrcHex(value) {
  return '0x' + (value >>> 0).toString(16).padStart(8, '0').toUpperCase();
}

module.exports = {
  crc32,
  formatCrcHex
};
