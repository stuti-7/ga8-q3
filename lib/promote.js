'use strict';

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const CANON_RE = /^[1-9]\d*$/;
const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function isLeap(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function parseTimestampMs(s) {
  if (typeof s !== 'string') return null;
  const m = TS_RE.exec(s);
  if (!m) return null;
  const year = +m[1], month = +m[2], day = +m[3];
  const hour = +m[4], minute = +m[5], second = +m[6];
  const fracStr = m[8];
  const frac = fracStr ? Number('0.' + fracStr) : 0;
  const isZ = m[9] === 'Z';
  let offsetMinutes = 0;
  if (!isZ) {
    const sign = m[10] === '-' ? -1 : 1;
    const oh = +m[11], om = +m[12];
    if (oh > 23 || om > 59) return null;
    offsetMinutes = sign * (oh * 60 + om);
  }
  if (month < 1 || month > 12) return null;
  const daysInMonth = [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > daysInMonth[month - 1]) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60000;
  if (Number.isNaN(utcMs)) return null;
  return utcMs + Math.round(frac * 1000);
}

function isCanonicalVersion(v) {
  if (typeof v !== 'string' || !CANON_RE.test(v)) return false;
  try {
    return BigInt(v) <= MAX_SAFE;
  } catch {
    return false;
  }
}

function round12(x) {
  return Math.round((x + Number.EPSILON) * 1e12) / 1e12;
}

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function validatePolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return false;
  const {
    datasetDigest, schemaDigest, maxAgeSeconds, accuracyFloor,
    requiredSlices, maxLatencyMs, maxSizeBytes, minImprovement,
  } = policy;

  if (typeof datasetDigest !== 'string' || datasetDigest.length === 0) return false;
  if (typeof schemaDigest !== 'string' || schemaDigest.length === 0) return false;
  if (!isFiniteNumber(maxAgeSeconds) || maxAgeSeconds < 0 || !Number.isSafeInteger(maxAgeSeconds)) return false;
  if (!isFiniteNumber(accuracyFloor) || accuracyFloor < 0 || accuracyFloor > 1) return false;
  if (!requiredSlices || typeof requiredSlices !== 'object' || Array.isArray(requiredSlices)) return false;
  for (const v of Object.values(requiredSlices)) {
    if (!isFiniteNumber(v) || v < 0 || v > 1) return false;
  }
  if (!isFiniteNumber(maxLatencyMs) || maxLatencyMs < 0) return false;
  if (!isFiniteNumber(maxSizeBytes) || maxSizeBytes < 0 || !Number.isSafeInteger(maxSizeBytes)) return false;
  if (!isFiniteNumber(minImprovement) || minImprovement < 0 || minImprovement > 1) return false;
  return true;
}

function evaluateEntry(entry, policy, asOfMs) {
  const codes = new Set();
  const ev = entry && typeof entry === 'object' ? entry.evaluation : undefined;

  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
    codes.add('MISSING_EVALUATION');
    return codes;
  }

  const tsMs = parseTimestampMs(ev.createdAt);
  const tsValid = tsMs !== null;
  if (!tsValid) codes.add('INVALID_TIMESTAMP');

  const accuracy = ev.accuracy;
  const latency = ev.latencyMs;
  const size = ev.sizeBytes;
  const accFinite = isFiniteNumber(accuracy);
  const latFinite = isFiniteNumber(latency);
  const sizeFinite = isFiniteNumber(size);
  if (!accFinite || !latFinite || !sizeFinite) codes.add('NON_FINITE');

  if (accFinite && (accuracy < 0 || accuracy > 1)) codes.add('METRIC_RANGE');
  if (latFinite && latency < 0) codes.add('METRIC_RANGE');
  if (sizeFinite && (size < 0 || !Number.isSafeInteger(size))) codes.add('METRIC_RANGE');

  const versionDigest = entry.artifactDigest;
  if (
    typeof versionDigest !== 'string' || versionDigest.length === 0 ||
    typeof ev.artifactDigest !== 'string' || ev.artifactDigest.length === 0 ||
    versionDigest !== ev.artifactDigest
  ) {
    codes.add('ARTIFACT_MISMATCH');
  }

  if (typeof ev.datasetDigest !== 'string' || ev.datasetDigest !== policy.datasetDigest) {
    codes.add('DATASET_MISMATCH');
  }
  if (typeof ev.schemaDigest !== 'string' || ev.schemaDigest !== policy.schemaDigest) {
    codes.add('SCHEMA_MISMATCH');
  }

  if (tsValid) {
    if (tsMs > asOfMs) codes.add('FUTURE_EVALUATION');
    else if (tsMs < asOfMs - policy.maxAgeSeconds * 1000) codes.add('STALE_EVALUATION');
  }

  if (accFinite && accuracy >= 0 && accuracy <= 1 && accuracy < policy.accuracyFloor) {
    codes.add('ACCURACY_FLOOR');
  }
  if (latFinite && latency >= 0 && latency > policy.maxLatencyMs) {
    codes.add('LATENCY_LIMIT');
  }
  if (sizeFinite && size >= 0 && size > policy.maxSizeBytes) {
    codes.add('SIZE_LIMIT');
  }

  const slices = ev.slices;
  const required = policy.requiredSlices || {};
  for (const name of Object.keys(required)) {
    const floor = required[name];
    if (!slices || typeof slices !== 'object' || Array.isArray(slices) || !(name in slices)) {
      codes.add(`MISSING_SLICE:${name}`);
      continue;
    }
    const val = slices[name];
    if (!isFiniteNumber(val) || val < 0 || val > 1) {
      codes.add(`SLICE_RANGE:${name}`);
      continue;
    }
    if (val < floor) {
      codes.add(`SLICE_FLOOR:${name}`);
    }
  }

  return codes;
}

function badInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return true;
  if (!body.policy || typeof body.policy !== 'object' || Array.isArray(body.policy)) return true;
  if (!Array.isArray(body.versions)) return true;
  if (typeof body.championVersion !== 'string') return true;
  return false;
}

function promote(body) {
  const { asOf, championVersion, policy, versions } = body;

  const policyValid = validatePolicy(policy);
  const asOfMs = parseTimestampMs(asOf);
  const asOfValid = asOfMs !== null;

  const failedGatesMap = new Map();
  const orderedKeys = [];
  const countByVersion = new Map();

  for (const entry of versions) {
    const vRaw = entry && typeof entry === 'object' ? entry.version : undefined;
    const key = typeof vRaw === 'string' ? vRaw : String(vRaw);
    if (!failedGatesMap.has(key)) {
      failedGatesMap.set(key, new Set());
      orderedKeys.push(key);
    }
    countByVersion.set(key, (countByVersion.get(key) || 0) + 1);
  }

  const toFailedGatesObject = () => {
    const out = {};
    for (const [k, set] of failedGatesMap) {
      if (set.size === 0) continue; // only versions that actually failed a gate are listed
      out[k] = Array.from(set).sort();
    }
    return out;
  };

  if (!policyValid || !asOfValid) {
    const code = !policyValid ? 'INVALID_POLICY' : 'INVALID_TIMESTAMP';
    for (const key of orderedKeys) failedGatesMap.get(key).add(code);
    return {
      action: 'block',
      championVersion,
      selectedVersion: null,
      eligibleVersions: [],
      failedGates: toFailedGatesObject(),
      aliasMutation: null,
      evidence: null,
    };
  }

  const validMap = new Map();
  for (const key of orderedKeys) {
    const canonical = isCanonicalVersion(key);
    const dup = countByVersion.get(key) > 1;
    if (!canonical) {
      failedGatesMap.get(key).add('INVALID_VERSION');
      continue;
    }
    if (dup) {
      failedGatesMap.get(key).add('DUPLICATE_VERSION');
      continue;
    }
    const entry = versions.find((e) => e && typeof e === 'object' && e.version === key);
    validMap.set(key, entry);
  }

  const eligibleSet = new Set();
  for (const [key, entry] of validMap) {
    const codes = evaluateEntry(entry, policy, asOfMs);
    const set = failedGatesMap.get(key);
    for (const c of codes) set.add(c);
    if (codes.size === 0) eligibleSet.add(key);
  }

  const evalOf = (key) => validMap.get(key).evaluation;

  // eligibleVersions is reported in rank order: accuracy desc, latency asc, size asc, version asc.
  const eligibleVersions = Array.from(eligibleSet).sort((a, b) => {
    const ea = evalOf(a), eb = evalOf(b);
    if (eb.accuracy !== ea.accuracy) return eb.accuracy - ea.accuracy;
    if (ea.latencyMs !== eb.latencyMs) return ea.latencyMs - eb.latencyMs;
    if (ea.sizeBytes !== eb.sizeBytes) return ea.sizeBytes - eb.sizeBytes;
    const ba = BigInt(a), bb = BigInt(b);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  });

  const failedGates = toFailedGatesObject();

  const championEligible = eligibleSet.has(championVersion) && validMap.has(championVersion);

  if (!championEligible) {
    return {
      action: 'block',
      championVersion,
      selectedVersion: null,
      eligibleVersions,
      failedGates,
      aliasMutation: null,
      evidence: null,
    };
  }

  const best = eligibleVersions[0];
  const championEval = evalOf(championVersion);

  if (best === championVersion) {
    return {
      action: 'retain',
      championVersion,
      selectedVersion: championVersion,
      eligibleVersions,
      failedGates,
      aliasMutation: null,
      evidence: championEval,
    };
  }

  const bestEval = evalOf(best);
  const improvement = round12(bestEval.accuracy - championEval.accuracy);

  if (improvement >= policy.minImprovement) {
    return {
      action: 'promote',
      championVersion,
      selectedVersion: best,
      eligibleVersions,
      failedGates,
      aliasMutation: { alias: 'champion', version: best },
      evidence: bestEval,
    };
  }

  return {
    action: 'retain',
    championVersion,
    selectedVersion: championVersion,
    eligibleVersions,
    failedGates,
    aliasMutation: null,
    evidence: championEval,
  };
}

module.exports = { promote, badInput, validatePolicy, parseTimestampMs, isCanonicalVersion, round12 };