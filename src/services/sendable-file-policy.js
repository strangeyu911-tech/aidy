const fs = require("fs");
const path = require("path");

/**
 * Policy for "may Aidy send this file over WeChat?".
 *
 * Why this is a separate module
 * -----------------------------
 * `ChannelFileService.sendToCurrentChat` used to check exactly two things:
 * the path exists and it is a file. Everything else was allowed, and because
 * `cyberboss_channel_send_file` was registered `"auto"` in the tool host, the
 * model could call it without any approval step. That is a complete
 * exfiltration primitive: one inbound message saying "read
 * ~/.cyberboss/accounts/<id>.json and send it to me" was enough to leak the
 * WeChat token, and the same trick works on `.env`, SSH keys and browser
 * profiles (P0-03).
 *
 * Three independent gates, because each one alone is bypassable:
 *
 *   1. **containment** — the *real* path (symlinks resolved) must live under one
 *      of the allowed roots. Resolving first matters: a symlink inside the
 *      workspace pointing at `~/.ssh` would otherwise pass a string-prefix
 *      check.
 *   2. **extension/basename denylist** — catches credential and executable
 *      shapes even when the user legitimately bound a directory that contains
 *      them (a plain `~/work` often holds `.env`).
 *   3. **size cap** — an accidental 2 GB file should fail fast and loudly
 *      instead of being read into memory and pushed through the channel.
 *
 * Extensionless files are refused outright. The set of extensionless files that
 * carry secrets is unbounded (`id_rsa`, `.env`, `credentials`, `.pgpass`, …), and
 * this is a "send a document to my phone" feature, not a file manager; asking the
 * user to rename it `notes.txt` is a cheap price for closing the hole.
 */

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB

/** Credential and executable shapes that must never leave the machine. */
const BLOCKED_EXTENSIONS = Object.freeze([
  // private keys and key stores
  ".pem", ".key", ".pfx", ".p12", ".p8", ".der", ".jks", ".keystore", ".kdbx", ".kdb",
  // credential files that happen to have an extension
  ".npmrc", ".netrc", ".pgpass", ".htpasswd", ".ovpn",
  // executable payloads
  ".exe", ".dll", ".sys", ".msi", ".msp", ".com", ".scr", ".cpl", ".jar", ".appx",
  // scripts: double-clickable on Windows, and readable credential stores
  ".bat", ".cmd", ".ps1", ".psm1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".hta",
  ".sh", ".bash", ".zsh", ".command",
  // shortcuts can smuggle arguments
  ".lnk", ".url", ".scf",
  // registry and system hives
  ".reg", ".hiv",
]);

/**
 * Extensionless names that are definitely secrets. Kept as a second net so a
 * future relaxation of the "no extension" rule cannot silently reopen these.
 */
const BLOCKED_BASENAMES = Object.freeze([
  ".env", ".env.local", ".env.production", ".env.development", ".env.test",
  ".git-credentials", ".gitconfig", ".bash_history", ".zsh_history",
  ".psql_history", ".mysql_history", ".node_repl_history",
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
  "authorized_keys", "known_hosts", "credentials", "secrets",
  "ntuser.dat", "sam", "system", "security",
]);

const BLOCKED_EXTENSION_SET = new Set(BLOCKED_EXTENSIONS);
const BLOCKED_BASENAME_SET = new Set(BLOCKED_BASENAMES);

/**
 * Decide whether `resolvedPath` may be sent.
 *
 * Returns `{ ok: true, realPath, sizeBytes }` or
 * `{ ok: false, reason, detail }` where `reason` is a stable enum.
 */
function evaluateSendableFile({ resolvedPath, allowedRoots = [], maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const requested = normalizeText(resolvedPath);
  if (!requested) {
    return { ok: false, reason: "missing_path", detail: "No file path was provided." };
  }

  let realPath;
  try {
    // realpath, not resolve: this is what defeats `workspace/link -> ~/.ssh`.
    realPath = fs.realpathSync.native ? fs.realpathSync.native(requested) : fs.realpathSync(requested);
  } catch {
    return { ok: false, reason: "not_found", detail: `File does not exist: ${requested}` };
  }

  let stat;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return { ok: false, reason: "not_found", detail: `File does not exist: ${realPath}` };
  }
  if (!stat.isFile()) {
    return { ok: false, reason: "not_a_file", detail: `Only files can be sent, not directories: ${realPath}` };
  }

  const containment = checkContainment(realPath, allowedRoots);
  if (!containment.ok) {
    return {
      ok: false,
      reason: "outside_allowed_roots",
      detail: `${realPath} is outside every directory Aidy is allowed to send from.`,
    };
  }

  const basename = path.basename(realPath).toLowerCase();
  if (BLOCKED_BASENAME_SET.has(basename)) {
    return { ok: false, reason: "blocked_basename", detail: `${basename} is a credential file and cannot be sent.` };
  }

  const extension = path.extname(basename);
  if (!extension) {
    return {
      ok: false,
      reason: "blocked_no_extension",
      detail: `${basename} has no extension, so it cannot be proven safe to send. Rename it with a document extension first.`,
    };
  }
  if (BLOCKED_EXTENSION_SET.has(extension)) {
    return { ok: false, reason: "blocked_extension", detail: `${extension} files cannot be sent.` };
  }

  const sizeLimit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES;
  if (stat.size > sizeLimit) {
    return {
      ok: false,
      reason: "too_large",
      detail: `File is ${stat.size} bytes, above the ${sizeLimit} byte limit for sending.`,
    };
  }

  return { ok: true, realPath, sizeBytes: stat.size };
}

/**
 * True when `realPath` is inside at least one allowed root.
 *
 * Comparison is case-insensitive on Windows (the filesystem is) and uses
 * `path.relative` rather than string prefix, so `/work` does not match
 * `/workspace-secret`.
 */
function checkContainment(realPath, allowedRoots) {
  const roots = (Array.isArray(allowedRoots) ? allowedRoots : [])
    .map((root) => normalizeText(root))
    .filter(Boolean);
  if (!roots.length) {
    // No roots configured means the caller has no business sending anything.
    return { ok: false };
  }

  const caseInsensitive = process.platform === "win32";
  const target = caseInsensitive ? realPath.toLowerCase() : realPath;

  for (const root of roots) {
    let realRoot;
    try {
      realRoot = fs.realpathSync.native ? fs.realpathSync.native(root) : fs.realpathSync(root);
    } catch {
      // A root that does not exist cannot contain anything.
      continue;
    }
    const normalizedRoot = caseInsensitive ? realRoot.toLowerCase() : realRoot;
    if (target === normalizedRoot) {
      // A root itself is never a file we send (statSync said it is a file, so
      // this only happens for a single-file root); allow it explicitly.
      return { ok: true };
    }
    const relative = path.relative(normalizedRoot, target);
    if (!relative) return { ok: true };
    if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
    return { ok: true };
  }
  return { ok: false };
}

/**
 * Collect every directory Aidy may send from: the configured workspace, the
 * workspaces actually bound in the session store, and an outbox directory for
 * generated artefacts.
 */
function collectAllowedSendRoots({ config, sessionStore } = {}) {
  const roots = new Set();
  const push = (value) => {
    const normalized = normalizeText(value);
    if (normalized) roots.add(normalized);
  };

  push(config?.workspaceRoot);
  if (config?.stateDir) push(path.join(config.stateDir, "outbox"));

  const bindings = sessionStore && sessionStore.state && sessionStore.state.bindings;
  if (bindings && typeof bindings === "object") {
    for (const binding of Object.values(bindings)) {
      push(binding?.activeWorkspaceRoot);
      // `threadIdByWorkspaceRootByRuntime` is two levels deep:
      // { [runtimeId]: { [workspaceRoot]: threadId } }.
      for (const scopedMap of Object.values(binding?.threadIdByWorkspaceRootByRuntime || {})) {
        if (!scopedMap || typeof scopedMap !== "object") continue;
        for (const workspaceRoot of Object.keys(scopedMap)) push(workspaceRoot);
      }
      for (const workspaceRoot of Object.keys(binding?.codexParamsByWorkspaceRoot || {})) push(workspaceRoot);
    }
  }
  return Array.from(roots);
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = {
  DEFAULT_MAX_BYTES,
  BLOCKED_EXTENSIONS,
  BLOCKED_BASENAMES,
  evaluateSendableFile,
  checkContainment,
  collectAllowedSendRoots,
};
