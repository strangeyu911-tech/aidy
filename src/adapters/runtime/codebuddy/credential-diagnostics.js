"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The managed CLI decides whether it can reach the user's account long before
// Aidy sees an error, and it records that decision in its own log — five fields
// that together separate "this account is signed out" from "this process is
// structurally locked out of the credential". Aidy kept none of them, so every
// incident of this class meant manually digging through ~/.codebuddy/logs to
// answer a question the CLI had already answered in writing.
//
// Recognised shapes, copied verbatim from a real 2026-09-24 incident log:
//
//   [CredentialBootstrap] CBC receiver {"eventAtMs":...,"route":"standalone",
//     "policy":"unset","readyConfig":"disabled","receiverOutcome":"not-applicable",
//     "runtimeStatus":"disabled","wholeFileProtectionReady":false,"cbcPid":16884,...}
//   [AuthDoInitProbe] stage=afterRestore ... hasSession=true hasAccessToken=true
//   [AuthDoInitProbe] stage=fastPathBeforeEmit ... uid=<uuid> hasAccessToken=true
//   [AtRestEncryption] unavailable adapter=credential-fields
//     resource=auth/workbuddy-desktop.info operation=read category=missing-key
//   [ExternalLinkAuthenticationProvider] SignError: Failed to refresh session:
//     account list is empty
//
// The `uid` value is never copied out — only the fact that one was printed.
const BOOTSTRAP_MARKER = "[CredentialBootstrap] CBC receiver";
const ENCRYPTION_MARKER = "[AtRestEncryption] unavailable";
const AUTH_FIELD = "hasAccessToken";
const SESSION_FIELD = "hasSession";
const ACCOUNT_LIST_EMPTY = "account list is empty";
const UNAUTHORIZED_PATTERN = /(?:status code\s*401\b|\b401\b[^\n]{0,40}Unauthorized)/i;
const UID_FIELD_PATTERN = /\buid=[0-9a-fA-F][0-9a-fA-F-]{7,}/;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._:-]{1,40}$/;

const DEFAULT_MAX_FILES = 5;
const DEFAULT_MAX_BYTES_PER_FILE = 512 * 1024;

const VERDICT_LOCKED = "gateway_credential_locked";
const VERDICT_ABSENT = "credential_absent";
const VERDICT_REJECTED = "signin_rejected";
const VERDICT_UNKNOWN = "unknown";

function defaultLogRoot() {
  return path.join(os.homedir(), ".codebuddy", "logs");
}

/**
 * Parse one block of CLI log text (or captured stdout/stderr). Pure: same text
 * in, same evidence out, no I/O and no clock.
 *
 * Repeated fields resolve to the *last* occurrence, because the CLI appends and
 * a later line supersedes an earlier one — the transition from
 * `hasAccessToken=true` to `false` is exactly what has to be observed.
 */
function parseCredentialEvidence(text) {
  const source = typeof text === "string" ? text : "";
  const evidence = {
    markers: 0,
    bootstrap: null,
    hasAccessToken: null,
    hasSession: null,
    identityObserved: false,
    encryption: null,
    upstream: null,
  };
  if (!source) return evidence;

  for (const line of source.split(/\r?\n/)) {
    if (!line) continue;

    if (line.includes(BOOTSTRAP_MARKER)) {
      const bootstrap = parseBootstrapPayload(line);
      if (bootstrap) {
        evidence.bootstrap = bootstrap;
        evidence.markers += 1;
      }
    }

    if (line.includes(ENCRYPTION_MARKER)) {
      const encryption = parseEncryptionFields(line);
      if (encryption) {
        evidence.encryption = encryption;
        evidence.markers += 1;
      }
    }

    // Field lines carry no marker of their own beyond the field names, so they
    // are matched wherever they appear instead of behind a prefix test.
    const auth = matchBooleanField(line, AUTH_FIELD);
    if (auth !== null) {
      evidence.hasAccessToken = auth;
      evidence.markers += 1;
    }
    const session = matchBooleanField(line, SESSION_FIELD);
    if (session !== null) evidence.hasSession = session;

    if (UID_FIELD_PATTERN.test(line)) evidence.identityObserved = true;

    if (line.includes(ACCOUNT_LIST_EMPTY) || UNAUTHORIZED_PATTERN.test(line)) {
      evidence.upstream = { accountListEmpty: line.includes(ACCOUNT_LIST_EMPTY), unauthorized: UNAUTHORIZED_PATTERN.test(line) };
      evidence.markers += 1;
    }
  }

  return evidence;
}

/**
 * Read the freshest CLI logs and return merged evidence. Never throws and never
 * blocks for long: only `*.log` files from today (and yesterday, for the
 * midnight boundary), at most `maxFiles` of them, and only the tail of each.
 */
function readCredentialEvidence({
  logRoot = defaultLogRoot(),
  workspaceRoot = "",
  now = Date.now(),
  fsImpl = fs,
  maxFiles = DEFAULT_MAX_FILES,
  maxBytesPerFile = DEFAULT_MAX_BYTES_PER_FILE,
  pids = [],
} = {}) {
  const empty = { ...parseCredentialEvidence(""), filesRead: 0, filesConsidered: 0 };
  let entries;
  try {
    entries = collectLogFiles({ logRoot, workspaceRoot, now, fsImpl });
  } catch {
    return empty;
  }
  const pidFilter = new Set((Array.isArray(pids) ? pids : []).map((value) => Number(value)).filter((value) => Number.isSafeInteger(value) && value > 0));
  const selected = entries.slice(0, Math.max(1, Number(maxFiles) || DEFAULT_MAX_FILES));
  const candidates = [];
  let filesRead = 0;
  for (const entry of selected) {
    const text = readFileTail(fsImpl, entry.filePath, entry.size, maxBytesPerFile);
    if (!text) continue;
    filesRead += 1;
    const parsed = parseCredentialEvidence(text);
    if (!parsed.markers) continue;
    // A mismatch on the process ids means this file describes a *different*
    // managed CLI; its credential state says nothing about this one.
    if (pidFilter.size && parsed.bootstrap && !pidFilter.has(parsed.bootstrap.cbcPid) && !pidFilter.has(parsed.bootstrap.parentPid)) {
      continue;
    }
    candidates.push({ parsed, hasBootstrap: Boolean(parsed.bootstrap), rank: entry.rank, mtimeMs: entry.mtimeMs });
  }
  if (!candidates.length) return { ...empty, filesRead, filesConsidered: entries.length };

  // One file, one process, one answer. Splicing `route` from one process onto
  // `hasAccessToken` from another produces combinations that never existed —
  // observed live: `route=standalone` merged with `hasAccessToken=true`, read
  // back as a rejected sign-in for a gateway that in fact had a token.
  //
  // A process that went through credential bootstrap logs `CBC receiver`, so a
  // file that has it is far more likely to be the one that failed; the
  // workspace name and then recency break the remaining ties.
  candidates.sort((left, right) => (Number(right.hasBootstrap) - Number(left.hasBootstrap))
    || (left.rank - right.rank)
    || (right.mtimeMs - left.mtimeMs));
  return { ...candidates[0].parsed, filesRead, filesConsidered: entries.length };
}

/**
 * Turn raw evidence into the one line an operator needs. `blocked` is true only
 * when the evidence positively explains the failure; absent evidence stays
 * "unknown" rather than guessing.
 */
function summarizeCredentialEvidence(evidence) {
  const source = evidence && typeof evidence === "object" ? evidence : {};
  const bootstrap = source.bootstrap || null;
  const authAbsent = source.hasAccessToken === false;
  const standalone = bootstrap?.route === "standalone";
  const protectionIncomplete = bootstrap?.wholeFileProtectionReady === false;
  const encryptionBlocked = Boolean(source.encryption?.category);

  let verdict = VERDICT_UNKNOWN;
  if (authAbsent && (standalone || protectionIncomplete || encryptionBlocked)) {
    verdict = VERDICT_LOCKED;
  } else if (authAbsent) {
    verdict = VERDICT_ABSENT;
  } else if (source.hasAccessToken !== true && (source.upstream?.accountListEmpty || source.upstream?.unauthorized)) {
    // A 401 seen while a token was present is history — it happened before the
    // state this evidence ends in, so it cannot explain a current failure.
    verdict = VERDICT_REJECTED;
  }

  return Object.freeze({
    verdict,
    blocked: verdict !== VERDICT_UNKNOWN,
    // Kept as text, not as a boolean key, on purpose: ComponentLogger redacts
    // every key matching /token/, so a `hasAccessToken` key would be logged as
    // "[REDACTED]" — turning the single decisive field into a blank. The value
    // still carries the original spelling so the log stays greppable.
    summary: buildSummary(source, verdict),
    route: normalizeToken(bootstrap?.route),
    policy: normalizeToken(bootstrap?.policy),
    receiverOutcome: normalizeToken(bootstrap?.receiverOutcome),
    wholeFileProtectionReady: typeof bootstrap?.wholeFileProtectionReady === "boolean" ? bootstrap.wholeFileProtectionReady : null,
    authPresent: typeof source.hasAccessToken === "boolean" ? source.hasAccessToken : null,
    hasSession: typeof source.hasSession === "boolean" ? source.hasSession : null,
    identityObserved: source.identityObserved === true,
    encryptionCategory: normalizeToken(source.encryption?.category),
    upstream: normalizeToken(describeUpstream(source.upstream)),
    markers: Number(source.markers) || 0,
    filesRead: Number(source.filesRead) || 0,
    filesConsidered: Number(source.filesConsidered) || 0,
  });
}

function buildSummary(evidence, verdict) {
  const bootstrap = evidence.bootstrap || {};
  const parts = [];
  if (bootstrap.route) parts.push(`route=${bootstrap.route}`);
  if (bootstrap.policy) parts.push(`policy=${bootstrap.policy}`);
  if (bootstrap.receiverOutcome) parts.push(`receiverOutcome=${bootstrap.receiverOutcome}`);
  if (typeof bootstrap.wholeFileProtectionReady === "boolean") parts.push(`wholeFileProtectionReady=${bootstrap.wholeFileProtectionReady}`);
  if (typeof evidence.hasAccessToken === "boolean") parts.push(`${AUTH_FIELD}=${evidence.hasAccessToken}`);
  if (typeof evidence.hasSession === "boolean") parts.push(`${SESSION_FIELD}=${evidence.hasSession}`);
  if (evidence.encryption?.category) parts.push(`encryption=${evidence.encryption.category}`);
  if (evidence.upstream?.accountListEmpty) parts.push("upstream=account list is empty");
  if (!parts.length) parts.push("no recognised credential lines");
  return `${verdict}: ${parts.join(" ")}`;
}

function describeUpstream(upstream) {
  if (!upstream) return "";
  if (upstream.accountListEmpty) return "account_list_empty";
  if (upstream.unauthorized) return "unauthorized_401";
  return "";
}

function collectLogFiles({ logRoot, workspaceRoot, now, fsImpl }) {
  const preferredPrefix = workspacePrefix(workspaceRoot);
  const collected = [];
  for (const directory of candidateDateDirectories(logRoot, now)) {
    let names;
    try {
      names = fsImpl.readdirSync(directory);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/\.log$/i.test(name)) continue;
      const filePath = path.join(directory, name);
      let stat;
      try {
        stat = fsImpl.statSync(filePath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      collected.push({
        filePath,
        name,
        size: Number(stat.size) || 0,
        mtimeMs: Number(stat.mtimeMs) || 0,
        rank: preferredPrefix && name.startsWith(preferredPrefix) ? 0 : 1,
      });
    }
  }
  // The workspace-matching file wins because that is the one this runtime wrote;
  // recency breaks ties and covers the case where the workspace moved.
  return collected.sort((left, right) => (left.rank - right.rank) || (right.mtimeMs - left.mtimeMs));
}

function candidateDateDirectories(logRoot, now) {
  const root = normalizePathText(logRoot) || defaultLogRoot();
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const days = [at, at - 24 * 60 * 60_000];
  const seen = new Set();
  const result = [];
  for (const day of days) {
    const name = formatLocalDate(day);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    result.push(path.join(root, name));
  }
  return result;
}

function formatLocalDate(timestamp) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function workspacePrefix(workspaceRoot) {
  const resolved = normalizePathText(workspaceRoot);
  if (!resolved) return "";
  const base = path.basename(resolved.replace(/[\\/]+$/, ""));
  return base && base !== "." && base !== "/" ? `${base}__` : "";
}

function readFileTail(fsImpl, filePath, size, maxBytes) {
  const limit = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_BYTES_PER_FILE);
  const total = Number(size) || 0;
  const start = Math.max(0, total - limit);
  let handle;
  try {
    handle = fsImpl.openSync(filePath, "r");
    const length = Math.max(0, total - start);
    if (!length) return "";
    const buffer = Buffer.alloc(length);
    const read = fsImpl.readSync(handle, buffer, 0, length, start);
    return buffer.slice(0, Number(read) || 0).toString("utf8");
  } catch {
    return "";
  } finally {
    if (handle !== undefined && handle !== null) {
      try { fsImpl.closeSync(handle); } catch { /* closing is best effort */ }
    }
  }
}

function parseBootstrapPayload(line) {
  const start = line.indexOf("{");
  const end = line.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(line.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return Object.freeze({
    route: normalizeToken(parsed.route),
    policy: normalizeToken(parsed.policy),
    readyConfig: normalizeToken(parsed.readyConfig),
    receiverOutcome: normalizeToken(parsed.receiverOutcome),
    runtimeStatus: normalizeToken(parsed.runtimeStatus),
    wholeFileProtectionReady: typeof parsed.wholeFileProtectionReady === "boolean" ? parsed.wholeFileProtectionReady : null,
    cbcPid: positiveIntegerOrNull(parsed.cbcPid),
    parentPid: positiveIntegerOrNull(parsed.parentPid),
  });
}

function parseEncryptionFields(line) {
  const category = matchTokenField(line, "category");
  const adapter = matchTokenField(line, "adapter");
  if (!category && !adapter) return null;
  return Object.freeze({
    category,
    adapter,
    // Only the resource basename is kept: the directory part adds nothing to the
    // diagnosis and would leak the user's home layout into the log.
    resource: path.basename(matchTokenField(line, "resource")),
  });
}

function matchTokenField(line, field) {
  const match = new RegExp(`\\b${field}=([A-Za-z0-9._:/-]{1,120})`).exec(line);
  return match ? match[1] : "";
}

function matchBooleanField(line, field) {
  const match = new RegExp(`\\b${field}=(true|false)\\b`).exec(line);
  return match ? match[1] === "true" : null;
}

function normalizeToken(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return SAFE_TOKEN_PATTERN.test(text) ? text : "";
}

// Paths carry backslashes and drive letters, which SAFE_TOKEN_PATTERN rejects on
// purpose (that pattern guards log *values*). Normalising a path with it silently
// returned "" and made every read fall back to the default log root.
function normalizePathText(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text && !text.includes("\0") ? text : "";
}

function positiveIntegerOrNull(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

module.exports = {
  VERDICT_ABSENT,
  VERDICT_LOCKED,
  VERDICT_REJECTED,
  VERDICT_UNKNOWN,
  defaultLogRoot,
  parseCredentialEvidence,
  readCredentialEvidence,
  summarizeCredentialEvidence,
};
