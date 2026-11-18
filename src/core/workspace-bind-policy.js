const fs = require("fs");
const os = require("os");
const path = require("path");

/**
 * Policy for `/bind <path>` — which directories may become Aidy's workspace.
 *
 * `/bind` is a chat command, so whatever it accepts defines the blast radius of
 * an inbound message. Two independent problems lived in the old check
 * (`app.js:isPathWithinAllowedDirectories`):
 *
 *   1. **The guard was inverted into a no-op.** It consulted
 *      `this?.config?.workspaceRoot`, but it is a module-level function called
 *      without a receiver, so `this` is `undefined` in module code and the
 *      configured workspace was never actually allowed. What remained was
 *      "anything under the home directory or the process cwd".
 *   2. **The home directory is not a safe root.** `~/.cyberboss/accounts/*.json`
 *      holds the live WeChat token, `~/.ssh/id_rsa` holds a private key, and
 *      `~/AppData` holds every other credential on the machine. Binding `~` — or
 *      any ancestor of those — handed all of it to the model.
 *
 * Phase 0 therefore only *tightens*: the allowed set stays "under the home
 * directory or under the process cwd", and a denylist is subtracted from it.
 * Widening the allowed set (to any drive, say) is a product decision, not a
 * security fix, and does not belong in a stop-the-bleeding change.
 *
 * Order matters:
 *
 *   - Aidy's own configured workspace is always allowed, even though it lives
 *     inside the state directory — it is the default and contains no credentials.
 *   - Everything else must be under home or cwd, must not *be* home, must not be
 *     an ancestor of home, and must not touch the state directory or a
 *     denylisted credential/system location.
 *   - Symlinks are resolved first, so a link cannot launder a forbidden target.
 */

/**
 * Paths, relative to the user's home directory, that must never be a workspace.
 * Matched case-insensitively on Windows, on whole path segments.
 */
const DENIED_HOME_RELATIVE = Object.freeze([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".azure",
  ".config",
  ".password-store",
  ".gnupg",
  ".npm",
  ".cache",
  ".cyberboss",
  ".workbuddy",
  ".codebuddy",
  ".codex",
  "appdata",
  "library",
  // The state directory is also handled separately (it may live outside home).
  ".local/share/keyrings",
  ".local/share/cyberboss",
]);

/**
 * Absolute locations that are never a workspace, on any platform.
 */
const DENIED_ABSOLUTE = Object.freeze(
  process.platform === "win32"
    ? [
      "C:\\Windows",
      "C:\\Program Files",
      "C:\\Program Files (x86)",
      "C:\\ProgramData",
      "C:\\Recovery",
      "C:\\$Recycle.Bin",
    ]
    : [
      "/etc",
      "/usr",
      "/bin",
      "/sbin",
      "/lib",
      "/boot",
      "/dev",
      "/proc",
      "/sys",
      "/System",
      "/Library",
      "/private/etc",
      "/private/var",
    ],
);

const CASE_INSENSITIVE = process.platform === "win32";

function normalizeForCompare(value) {
  const resolved = path.resolve(value);
  return CASE_INSENSITIVE ? resolved.toLowerCase() : resolved;
}

/**
 * Expand a leading `~` to the user's home directory.
 *
 * `/bind ~/work` used to fail with "only absolute paths are supported", which is
 * technically true and practically unhelpful: the shell idiom for "my home
 * directory" is `~`, and the command is typed in a chat window with no shell to
 * expand it. Expansion happens before the absolute-path check so the check still
 * means what it says.
 */
function expandHomePath(value, { homeDir } = {}) {
  const input = typeof value === "string" ? value.trim() : "";
  if (!input) return "";
  const home = typeof homeDir === "string" && homeDir.trim() ? homeDir.trim() : os.homedir();
  if (!home) return input;
  if (input === "~") return home;
  if (/^~[\\/]/.test(input)) return path.join(home, input.slice(2));
  return input;
}

/** True when `child` equals `parent` or lives underneath it. */
function isWithin(parent, child) {
  const normalizedParent = normalizeForCompare(parent);
  const normalizedChild = normalizeForCompare(child);
  if (normalizedChild === normalizedParent) return true;
  const relative = path.relative(normalizedParent, normalizedChild);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** True when `candidate` is a proper ancestor of `target` (not equal). */
function isAncestorOf(candidate, target) {
  const normalizedCandidate = normalizeForCompare(candidate);
  const normalizedTarget = normalizeForCompare(target);
  if (normalizedCandidate === normalizedTarget) return false;
  const relative = path.relative(normalizedCandidate, normalizedTarget);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function isFilesystemRoot(candidate) {
  const resolved = path.resolve(candidate);
  return path.dirname(resolved) === resolved;
}

/**
 * Decide whether `rawPath` may be bound as the workspace.
 *
 * Returns `{ ok: true, resolvedPath }` or `{ ok: false, reason, detail }`.
 * `reason` is a stable enum so the command handler can pick user-facing copy.
 */
function evaluateWorkspaceBind(rawPath, { config, homeDir } = {}) {
  const input = expandHomePath(rawPath, { homeDir });
  if (!input) {
    return { ok: false, reason: "missing_path", detail: "需要提供一个绝对路径。" };
  }
  if (!path.isAbsolute(input)) {
    return { ok: false, reason: "not_absolute", detail: "/bind 只支持绝对路径。" };
  }

  let realPath;
  try {
    realPath = fs.realpathSync.native ? fs.realpathSync.native(input) : fs.realpathSync(input);
  } catch {
    return { ok: false, reason: "not_found", detail: `目录不存在\n${input}` };
  }

  let stat;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return { ok: false, reason: "not_found", detail: `目录不存在\n${input}` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, reason: "not_a_directory", detail: `这不是一个目录\n${realPath}` };
  }

  if (isFilesystemRoot(realPath)) {
    return { ok: false, reason: "filesystem_root", detail: "不能把整个磁盘或根目录绑定为工作目录。" };
  }

  const home = typeof homeDir === "string" && homeDir.trim()
    ? path.resolve(homeDir.trim())
    : os.homedir();
  if (!home) {
    return { ok: false, reason: "no_home", detail: "无法确定用户目录。" };
  }

  const configuredWorkspace = typeof config?.workspaceRoot === "string" && config.workspaceRoot.trim()
    ? config.workspaceRoot
    : "";
  if (configuredWorkspace && isWithin(configuredWorkspace, realPath)) {
    // Aidy's own workspace lives inside the state directory by default; it is the
    // one place under ~/.cyberboss that is allowed, because it holds no
    // credentials and is where the agent is expected to work.
    return { ok: true, resolvedPath: realPath };
  }

  const allowedRoots = [home, process.cwd()].filter(Boolean);
  if (!allowedRoots.some((root) => isWithin(root, realPath))) {
    return {
      ok: false,
      reason: "outside_allowed_root",
      detail: "这个路径必须位于你的用户目录或当前工作目录之内。",
    };
  }

  if (normalizeForCompare(realPath) === normalizeForCompare(home)) {
    return { ok: false, reason: "home_itself", detail: "不能直接绑定用户主目录，请选一个具体的项目子目录。" };
  }
  if (isAncestorOf(realPath, home)) {
    return { ok: false, reason: "ancestor_of_home", detail: "不能绑定用户主目录的上级目录。" };
  }

  const stateDir = typeof config?.stateDir === "string" && config.stateDir.trim()
    ? config.stateDir
    : path.join(home, ".cyberboss");
  let realStateDir = stateDir;
  try {
    realStateDir = fs.realpathSync.native ? fs.realpathSync.native(stateDir) : fs.realpathSync(stateDir);
  } catch {
    // Not created yet; fall back to the configured path.
  }
  if (isWithin(realStateDir, realPath) || isWithin(realPath, realStateDir)) {
    return {
      ok: false,
      reason: "state_directory",
      detail: "不能绑定艾迪自己的数据目录（里面有登录凭据）。",
    };
  }

  for (const deniedRelative of DENIED_HOME_RELATIVE) {
    const denied = path.join(home, deniedRelative);
    if (isWithin(denied, realPath) || isAncestorOf(realPath, denied)) {
      return {
        ok: false,
        reason: "denied_location",
        detail: `这个位置存放系统或凭据数据，不能作为工作目录：${deniedRelative}`,
      };
    }
  }

  for (const denied of DENIED_ABSOLUTE) {
    if (isWithin(denied, realPath)) {
      return { ok: false, reason: "denied_location", detail: `系统目录不能作为工作目录：${denied}` };
    }
  }

  return { ok: true, resolvedPath: realPath };
}

module.exports = {
  DENIED_HOME_RELATIVE,
  DENIED_ABSOLUTE,
  evaluateWorkspaceBind,
  expandHomePath,
  isWithin,
  isAncestorOf,
  isFilesystemRoot,
};
