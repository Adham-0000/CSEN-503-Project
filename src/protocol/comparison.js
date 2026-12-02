const { buildEnvelope, SUPPORTED_PROTOCOLS } = require('./envelope');
const { encodeJsonFrame, decodeJsonFrame } = require('./jsonProtocol');
const { encodePipeFrame, decodePipeFrame } = require('./pipeProtocol');
const { encodeBinaryFrame, decodeBinaryFrame, formatHexDump } = require('./binaryProtocol');
const { crc32, formatCrcHex } = require('./crc32');

function nowNs() {
  return process.hrtime.bigint();
}

function nsToMs(ns) {
  return Number(ns) / 1e6;
}

function round(num, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(num * factor) / factor;
}

function createEmptyBucket() {
  return {
    inboundFrames: 0,
    outboundFrames: 0,
    inboundBytes: 0,
    outboundBytes: 0,
    totalEncodeMs: 0,
    totalDecodeMs: 0,
    minFrameBytes: null,
    maxFrameBytes: 0
  };
}

/**
 * Tracks live application-layer protocol performance, payload overhead,
 * protocol switches, and validation errors for comparison and debugging.
 */
class ProtocolTelemetry {
  constructor() {
    this.reset();
  }

  reset() {
    this.protocols = {
      json: createEmptyBucket(),
      pipe: createEmptyBucket(),
      binary: createEmptyBucket()
    };
    this.protocolSwitches = 0;
    this.validationErrors = {};
    this.totalValidationErrors = 0;
    this.startedAt = Date.now();
  }

  recordInbound(protocol, byteLength, decodeMs = 0) {
    const bucket = this.protocols[protocol];
    if (!bucket) return;
    bucket.inboundFrames += 1;
    bucket.inboundBytes += byteLength;
    bucket.totalDecodeMs += decodeMs;
    bucket.minFrameBytes =
      bucket.minFrameBytes === null ? byteLength : Math.min(bucket.minFrameBytes, byteLength);
    bucket.maxFrameBytes = Math.max(bucket.maxFrameBytes, byteLength);
  }

  recordOutbound(protocol, byteLength, encodeMs = 0) {
    const bucket = this.protocols[protocol];
    if (!bucket) return;
    bucket.outboundFrames += 1;
    bucket.outboundBytes += byteLength;
    bucket.totalEncodeMs += encodeMs;
    bucket.minFrameBytes =
      bucket.minFrameBytes === null ? byteLength : Math.min(bucket.minFrameBytes, byteLength);
    bucket.maxFrameBytes = Math.max(bucket.maxFrameBytes, byteLength);
  }

  recordSwitch() {
    this.protocolSwitches += 1;
  }

  recordValidationError(code = 'ERR_UNKNOWN') {
    this.totalValidationErrors += 1;
    this.validationErrors[code] = (this.validationErrors[code] || 0) + 1;
  }

  _summarizeBucket(bucket) {
    const totalFrames = bucket.inboundFrames + bucket.outboundFrames;
    const totalBytes = bucket.inboundBytes + bucket.outboundBytes;
    return {
      inboundFrames: bucket.inboundFrames,
      outboundFrames: bucket.outboundFrames,
      totalFrames,
      inboundBytes: bucket.inboundBytes,
      outboundBytes: bucket.outboundBytes,
      totalBytes,
      avgFrameBytes: totalFrames > 0 ? round(totalBytes / totalFrames, 2) : 0,
      minFrameBytes: bucket.minFrameBytes ?? 0,
      maxFrameBytes: bucket.maxFrameBytes,
      avgEncodeMs:
        bucket.outboundFrames > 0 ? round(bucket.totalEncodeMs / bucket.outboundFrames, 4) : 0,
      avgDecodeMs:
        bucket.inboundFrames > 0 ? round(bucket.totalDecodeMs / bucket.inboundFrames, 4) : 0
    };
  }

  getSnapshot(dedupStats = null) {
    const jsonStats = this._summarizeBucket(this.protocols.json);
    const pipeStats = this._summarizeBucket(this.protocols.pipe);
    const binaryStats = this._summarizeBucket(this.protocols.binary);

    let pipeVsJsonPct = null;
    if (jsonStats.avgFrameBytes > 0 && pipeStats.avgFrameBytes > 0) {
      pipeVsJsonPct = round(
        ((jsonStats.avgFrameBytes - pipeStats.avgFrameBytes) / jsonStats.avgFrameBytes) * 100,
        2
      );
    }

    let binaryVsJsonPct = null;
    if (jsonStats.avgFrameBytes > 0 && binaryStats.avgFrameBytes > 0) {
      binaryVsJsonPct = round(
        ((jsonStats.avgFrameBytes - binaryStats.avgFrameBytes) / jsonStats.avgFrameBytes) * 100,
        2
      );
    }

    return {
      supportedProtocols: Array.from(SUPPORTED_PROTOCOLS),
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      protocolSwitches: this.protocolSwitches,
      validationErrors: {
        total: this.totalValidationErrors,
        byCode: { ...this.validationErrors }
      },
      deduplication: dedupStats,
      protocols: {
        json: jsonStats,
        pipe: pipeStats,
        binary: binaryStats
      },
      comparison: {
        pipeVsJsonAvgByteSavingsPct: pipeVsJsonPct,
        binaryVsJsonAvgByteSavingsPct: binaryVsJsonPct
      }
    };
  }
}

/**
 * Benchmarks and compares Protocol 1 (JSON), Protocol 2 (Pipe-Delimited),
 * and Protocol 3 (Custom Binary + CRC-32) on the exact same envelope.
 */
function compareEnvelope(rawEnvelope, iterations = 200) {
  const safeIterations = Math.max(1, Math.min(Number(iterations) || 200, 10000));
  const envelope = buildEnvelope(rawEnvelope, rawEnvelope?.from || 'phone1');

  // --- Protocol 1: JSON ---
  let jsonFrame = '';
  let jsonDecoded = null;
  const jsonEncStart = nowNs();
  for (let i = 0; i < safeIterations; i += 1) {
    jsonFrame = encodeJsonFrame(envelope);
  }
  const jsonEncTotalMs = nsToMs(nowNs() - jsonEncStart);

  const jsonDecStart = nowNs();
  for (let i = 0; i < safeIterations; i += 1) {
    jsonDecoded = decodeJsonFrame(jsonFrame, envelope.from);
  }
  const jsonDecTotalMs = nsToMs(nowNs() - jsonDecStart);

  // --- Protocol 2: Pipe ---
  let pipeFrame = '';
  let pipeDecoded = null;
  const pipeEncStart = nowNs();
  for (let i = 0; i < safeIterations; i += 1) {
    pipeFrame = encodePipeFrame(envelope);
  }
  const pipeEncTotalMs = nsToMs(nowNs() - pipeEncStart);

  const pipeDecStart = nowNs();
  for (let i = 0; i < safeIterations; i += 1) {
    pipeDecoded = decodePipeFrame(pipeFrame, envelope.from);
  }
  const pipeDecTotalMs = nsToMs(nowNs() - pipeDecStart);

  // --- Protocol 3: Binary (Big-Endian + CRC-32) ---
  let binaryBuf = null;
  let binaryDecoded = null;
  const binEncStart = nowNs();
  for (let i = 0; i < safeIterations; i += 1) {
    binaryBuf = encodeBinaryFrame(envelope);
  }
  const binEncTotalMs = nsToMs(nowNs() - binEncStart);

  const binDecStart = nowNs();
  for (let i = 0; i < safeIterations; i += 1) {
    binaryDecoded = decodeBinaryFrame(binaryBuf, envelope.from);
  }
  const binDecTotalMs = nsToMs(nowNs() - binDecStart);

  const jsonBytes = Buffer.byteLength(jsonFrame, 'utf8');
  const pipeBytes = Buffer.byteLength(pipeFrame, 'utf8');
  const binaryBytes = binaryBuf.length;

  const pipeSavings = jsonBytes - pipeBytes;
  const pipeSavingsPct = jsonBytes > 0 ? round((pipeSavings / jsonBytes) * 100, 2) : 0;
  const binarySavings = jsonBytes - binaryBytes;
  const binarySavingsPct = jsonBytes > 0 ? round((binarySavings / jsonBytes) * 100, 2) : 0;

  const jsonCanon = JSON.stringify(jsonDecoded);
  const roundTripEqual =
    jsonCanon === JSON.stringify(pipeDecoded) &&
    jsonCanon === JSON.stringify(binaryDecoded) &&
    jsonDecoded.body === envelope.body &&
    jsonDecoded.id === envelope.id;

  const sizes = [
    { name: 'json', bytes: jsonBytes },
    { name: 'pipe', bytes: pipeBytes },
    { name: 'binary', bytes: binaryBytes }
  ].sort((a, b) => a.bytes - b.bytes);

  const best = sizes[0];
  const bestSavings = jsonBytes - best.bytes;
  const bestSavingsPct = jsonBytes > 0 ? round((bestSavings / jsonBytes) * 100, 2) : 0;
  const frameCrc = crc32(binaryBuf, 0, binaryBuf.length - 4);

  return {
    iterations: safeIterations,
    envelope,
    roundTripEqual,
    json: {
      frame: jsonFrame,
      byteLength: jsonBytes,
      avgEncodeMs: round(jsonEncTotalMs / safeIterations, 5),
      avgDecodeMs: round(jsonDecTotalMs / safeIterations, 5),
      totalMs: round(jsonEncTotalMs + jsonDecTotalMs, 3)
    },
    pipe: {
      frame: pipeFrame,
      byteLength: pipeBytes,
      byteSavingsVsJson: pipeSavings,
      byteSavingsPctVsJson: pipeSavingsPct,
      avgEncodeMs: round(pipeEncTotalMs / safeIterations, 5),
      avgDecodeMs: round(pipeDecTotalMs / safeIterations, 5),
      totalMs: round(pipeEncTotalMs + pipeDecTotalMs, 3)
    },
    binary: {
      hexDump: formatHexDump(binaryBuf, 64),
      crc32: formatCrcHex(frameCrc),
      byteLength: binaryBytes,
      byteSavingsVsJson: binarySavings,
      byteSavingsPctVsJson: binarySavingsPct,
      avgEncodeMs: round(binEncTotalMs / safeIterations, 5),
      avgDecodeMs: round(binDecTotalMs / safeIterations, 5),
      totalMs: round(binEncTotalMs + binDecTotalMs, 3)
    },
    summary: {
      smallerProtocol: best.name,
      byteSavings: bestSavings,
      byteSavingsPct: bestSavingsPct,
      pipeSavingsVsJsonPct: pipeSavingsPct,
      binarySavingsVsJsonPct: binarySavingsPct
    }
  };
}

module.exports = {
  ProtocolTelemetry,
  compareEnvelope
};
