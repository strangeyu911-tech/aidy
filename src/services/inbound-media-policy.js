const net = require("net");
const path = require("path");

/**
 * Policy for media that arrives from a chat channel.
 *
 * `media-receive.js` used to take `attachment.directUrls[i]` — a field parsed
 * straight out of the inbound message payload — and hand it to `fetch()`. Three
 * separate problems came out of that single line:
 *
 *   1. **Blind SSRF with a disk oracle.** Whoever can message the account chose
 *      the URL. `http://127.0.0.1:<port>/` turned Aidy into a local port scanner
 *      whose error text came back to the attacker as a chat message;
 *      `http://169.254.169.254/latest/meta-data/` was written to
 *      `stateDir/inbox/<day>/` and then quoted into the runtime turn, so the
 *      response body was readable in the reply.
 *   2. **Redirects were followed.** Even an allow-listed CDN URL could 302 to
 *      loopback, so checking the URL alone was not enough.
 *   3. **The response was unbounded and executed by extension.** `arrayBuffer()`
 *      buffered the whole body in memory, and a file named `report.pdf.exe` was
 *      written with its original extension — one double-click from code
 *      execution, with the model's own "saved attachments" line pointing at it.
 *
 * The three controls below are deliberately independent, because each one alone
 * is bypassable:
 *
 *   - **origin allow-list** — the configured CDN origin, plus a closed set of
 *     WeChat/Tencent-owned media host suffixes. A suffix list is safe here
 *     precisely because it is a *closed* list of vendor domains: an attacker
 *     cannot host content on `*.weixin.qq.com`.
 *   - **no redirects** — `redirect: "manual"` in the caller, 3xx rejected here.
 *   - **destination check** — private/loopback/link-local/multicast literals and
 *     reserved names are refused even if someone allow-lists them, because a
 *     misconfigured allow-list should fail closed, not open.
 *
 * Known limitation, deliberately out of Phase 0 scope: the hostname is not
 * resolved and pinned before connecting, so DNS rebinding is not covered. A
 * `dns.lookup` pre-check would be a TOCTOU window rather than a fix; the real
 * answer is a shared HTTP client that pins the resolved address at connect time
 * (Phase 2.2). With the closed vendor suffix list in place, an attacker cannot
 * introduce a hostname that resolves anywhere interesting to begin with.
 */

/**
 * WeChat/Tencent media hosts. Matched as suffixes on a dot boundary, so
 * `weixin.qq.com.evil.com` does not match.
 */
const VENDOR_HOST_SUFFIXES = Object.freeze([
  ".weixin.qq.com",
  ".weixinbridge.com",
  ".qpic.cn",
  ".qlogo.cn",
]);

/**
 * Names that resolve to "this machine or this network" by convention. The
 * single-label rule below catches the rest of the intranet.
 */
const RESERVED_HOSTNAMES = Object.freeze([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "instance-data",
]);

const RESERVED_HOST_SUFFIXES = Object.freeze([
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".intranet",
  ".home.arpa",
]);

const ALLOWED_PROTOCOLS = Object.freeze(["http:", "https:"]);

/**
 * Extensions where a double-click is code execution, an installer, a shortcut
 * to something else. Renamed to `.bin` rather than deleted: the bytes are still
 * there for the model to read, and the stem still says what it was.
 *
 * Macro-enabled Office formats are deliberately *not* here — see
 * `MACRO_EXTENSIONS` below. A `.docm` with no macro project in it is an ordinary
 * document, and renaming it would be friction with no security gain.
 */
const DANGEROUS_EXTENSIONS = Object.freeze([
  // Executables and loadable code
  "exe", "com", "scr", "pif", "dll", "ocx", "sys", "drv", "cpl", "xll", "gadget",
  // Installers and patches
  "msi", "msp", "mst", "msu", "appx", "appxbundle", "msix",
  // Scripts understood by the Windows script hosts
  "bat", "cmd", "ps1", "psm1", "psd1", "vbs", "vbe", "js", "jse", "wsf", "wsh",
  "hta", "scf", "msc", "chm", "reg", "inf", "ins", "isp", "svb", "ws",
  // Indirections and containers Windows mounts for you
  "lnk", "url", "appref-ms", "application", "iso", "img", "vhd", "vhdx", "vmdk",
]);

/**
 * Office formats that *may* carry a VBA project (`docm`, `xlsm`, `pptm`, …).
 * Listed for documentation only: whether a given file actually carries one is
 * decided by `containsOfficeMacro()` on the bytes, because renaming a macro-free
 * `.docm` is friction with no security gain, and a `.docx` with a smuggled
 * project is still a smuggled project.
 */
const MACRO_EXTENSIONS = Object.freeze([
  "docm", "dotm", "xlsm", "xltm", "xlam", "xla", "pptm", "potm", "ppam",
]);

const DANGEROUS_EXTENSION_SET = new Set(DANGEROUS_EXTENSIONS);

/** Plain-text zip member name; stored uncompressed, so a byte scan finds it. */
const OFFICE_MACRO_MARKER = Buffer.from("vbaProject.bin", "latin1");

const DEFAULT_MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;

/**
 * Normalize a configured base URL into an origin (`scheme://host[:port]`).
 * Returns "" for anything unusable, so a typo silently grants nothing.
 */
function normalizeOrigin(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "";
  try {
    return new URL(text).origin;
  } catch {
    return "";
  }
}

/** Strip the brackets WHATWG keeps around IPv6 literals in `hostname`. */
function unbracket(hostname) {
  const text = String(hostname || "");
  return text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
}

function isPrivateIpv4(address) {
  const parts = String(address).split(".").map((part) => Number(part));
  if (parts.length !== 4) return true;
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true; // "this network", includes 0.0.0.0
  if (a === 10) return true;
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function isPrivateIpv6(address) {
  const text = String(address).toLowerCase();
  // An IPv4-mapped address is judged by the v4 address it carries. WHATWG
  // normalizes `::ffff:127.0.0.1` to `::ffff:7f00:1`, so both spellings appear.
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) return isPrivateIpv4(dotted[1]);
  const packed = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(text);
  if (packed) {
    const high = Number.parseInt(packed[1], 16);
    const low = Number.parseInt(packed[2], 16);
    return isPrivateIpv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }
  if (text === "::" || text === "::1") return true;
  const firstGroup = Number.parseInt(text.split(":")[0], 16);
  if (!Number.isInteger(firstGroup)) return false;
  if ((firstGroup & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  if ((firstGroup & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((firstGroup & 0xff00) === 0xff00) return true; // multicast ff00::/8
  return false;
}

function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return isPrivateIpv4(address);
  if (family === 6) return isPrivateIpv6(address);
  return false;
}

function isReservedHostname(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host) return true;
  if (RESERVED_HOSTNAMES.includes(host)) return true;
  if (RESERVED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  // A name with no dot is an intranet short name (`http://nas/`), never a CDN.
  if (!host.includes(".") && !host.includes(":")) return true;
  return false;
}

function matchesVendorSuffix(hostname, suffixes) {
  const host = String(hostname || "").toLowerCase();
  return suffixes.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
}

/**
 * Build the allow-list once per message instead of per candidate URL.
 *
 * `extraOrigins` exists so a deployment pointing at a private CDN mirror can add
 * its origin explicitly. It is an operator decision, not something an inbound
 * message can influence.
 */
function buildMediaOriginPolicy({ cdnBaseUrl = "", extraOrigins = [], vendorSuffixes } = {}) {
  const allowedOrigins = new Set();
  const cdnOrigin = normalizeOrigin(cdnBaseUrl);
  if (cdnOrigin) allowedOrigins.add(cdnOrigin);
  for (const candidate of Array.isArray(extraOrigins) ? extraOrigins : []) {
    const origin = normalizeOrigin(candidate);
    if (origin) allowedOrigins.add(origin);
  }
  return {
    allowedOrigins,
    vendorSuffixes: Array.isArray(vendorSuffixes) && vendorSuffixes.length
      ? vendorSuffixes
      : VENDOR_HOST_SUFFIXES,
  };
}

/**
 * Decide whether a download URL may be fetched.
 *
 * Returns `{ ok: true, url }` or `{ ok: false, reason, detail }`. `reason` is a
 * stable enum; `detail` is user-facing and deliberately carries only the host —
 * never the full URL, which is attacker-controlled text that would end up in a
 * chat message.
 */
function evaluateDownloadUrl(rawUrl, policy = {}) {
  const text = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!text) {
    return { ok: false, reason: "missing_url", detail: "附件没有下载地址" };
  }

  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: "malformed_url", detail: "附件的下载地址格式不正确" };
  }

  if (!ALLOWED_PROTOCOLS.includes(url.protocol)) {
    return { ok: false, reason: "blocked_protocol", detail: `不支持的下载协议：${url.protocol}` };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "url_credentials", detail: "下载地址里不允许带账号密码" };
  }

  const hostname = unbracket(url.hostname);
  if (!hostname) {
    return { ok: false, reason: "malformed_url", detail: "附件的下载地址格式不正确" };
  }

  if (net.isIP(hostname)) {
    if (isPrivateAddress(hostname)) {
      return {
        ok: false,
        reason: "private_network",
        detail: `拒绝访问内网地址：${hostname}`,
      };
    }
  } else if (isReservedHostname(hostname)) {
    return {
      ok: false,
      reason: "reserved_host",
      detail: `拒绝访问本机或内网主机名：${hostname}`,
    };
  }

  const allowedOrigins = policy.allowedOrigins instanceof Set ? policy.allowedOrigins : new Set();
  if (allowedOrigins.has(url.origin)) {
    return { ok: true, url };
  }

  const matchesVendor = url.port === "" && matchesVendorSuffix(hostname, policy.vendorSuffixes || VENDOR_HOST_SUFFIXES);
  if (matchesVendor) {
    return { ok: true, url };
  }

  return {
    ok: false,
    reason: "origin_not_allowed",
    detail: `附件来源不在允许名单内：${hostname}`,
  };
}

/**
 * True when the payload itself is a native executable, regardless of what the
 * message claims the file is called. `invoice.pdf` that starts with `MZ` is an
 * executable wearing a document extension.
 */
function looksLikeExecutable(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) return false;
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) return true; // PE / DOS "MZ"
  if (bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return true; // ELF
  const magic = bytes.readUInt32BE(0);
  // Mach-O 32/64-bit, both endiannesses, plus fat binaries.
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic)) return true;
  return false;
}

/**
 * True when an OOXML container carries a VBA project.
 *
 * A macro-enabled document is a zip whose `vbaProject.bin` member name is stored
 * **uncompressed** in the local file header, so scanning the raw bytes is enough —
 * no zip parser, no decompression, no zip-bomb exposure. This is what lets a
 * `.docm` that contains no macro stay openable while the same extension with a
 * macro project gets defused.
 *
 * Legacy binary formats (.doc/.xls) store their macro stream compressed and are
 * not covered here; they are also not on the dangerous list, because opening one
 * does not run anything by default.
 */
function containsOfficeMacro(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) return false;
  // Zip local file header magic ("PK\x03\x04").
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false;
  return bytes.includes(OFFICE_MACRO_MARKER);
}

/**
 * Strip a dangerous extension in favour of `.bin`, keeping the rest of the name
 * so the file is still identifiable (`report.pdf.exe` → `report.pdf.bin`).
 *
 * `reason` explains the rename and is empty when nothing changed:
 *   - `executable` — the bytes themselves are a native binary
 *   - `extension`  — the extension is on the never-open list
 *   - `macro`      — the container carries an Office macro project
 */
function applyAttachmentExtensionPolicy(fileName, { bytes } = {}) {
  const name = typeof fileName === "string" ? fileName : "";
  if (!name) return { fileName: name, renamedFrom: "", reason: "" };

  const extension = path.extname(name).toLowerCase().replace(/^\./, "");
  const originalExtension = extension ? `.${extension}` : "";

  if (looksLikeExecutable(bytes)) {
    return {
      fileName: `${stripExtension(name)}.bin`,
      renamedFrom: originalExtension,
      reason: "executable",
    };
  }
  if (extension && DANGEROUS_EXTENSION_SET.has(extension)) {
    return {
      fileName: `${stripExtension(name)}.bin`,
      renamedFrom: originalExtension,
      reason: "extension",
    };
  }
  if (containsOfficeMacro(bytes)) {
    return {
      fileName: `${stripExtension(name)}.bin`,
      renamedFrom: originalExtension,
      reason: "macro",
    };
  }
  return { fileName: name, renamedFrom: "", reason: "" };
}

function stripExtension(fileName) {
  const parsed = path.parse(fileName);
  return parsed.name || "attachment";
}

function describeMaxBytes(maxBytes) {
  const mb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
  return `${mb} MB`;
}

module.exports = {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  DANGEROUS_EXTENSIONS,
  MACRO_EXTENSIONS,
  RESERVED_HOSTNAMES,
  VENDOR_HOST_SUFFIXES,
  applyAttachmentExtensionPolicy,
  buildMediaOriginPolicy,
  containsOfficeMacro,
  describeMaxBytes,
  evaluateDownloadUrl,
  isPrivateAddress,
  isReservedHostname,
  looksLikeExecutable,
  normalizeOrigin,
};
