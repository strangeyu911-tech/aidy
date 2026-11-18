const dns = require("dns");
const http = require("http");
const https = require("https");
const net = require("net");
const zlib = require("zlib");

const { describeMaxBytes, isPrivateAddress } = require("./inbound-media-policy");

/**
 * HTTP transport for attachment downloads, with the resolved address pinned.
 *
 * ## Why this exists instead of `fetch`
 *
 * `fetch` follows redirects (now refused by the caller), has no timeout, and —
 * the reason this module exists — resolves the hostname inside a socket it does
 * not expose. That last point is what makes DNS rebinding unanswerable at the
 * `fetch` layer: a pre-flight `dns.lookup` that approves an address proves
 * nothing, because `fetch` resolves *again* when it connects. That second
 * resolution is the attack.
 *
 * `node:http`/`node:https` accept a `lookup` option, and whatever that function
 * returns is the address the socket connects to — there is no second
 * resolution. Checking inside `lookup` therefore closes the window instead of
 * moving it.
 *
 * The rest of the surface is deliberately minimal: no redirects, a socket idle
 * timeout, `Accept-Encoding: identity`, and a byte ceiling applied to the
 * *decoded* stream (so a gzip bomb is bounded by what it expands to, not by
 * what it arrived as).
 */

const DEFAULT_TIMEOUT_MS = 60_000;

const DECODERS = {
  gzip: () => zlib.createGunzip(),
  "x-gzip": () => zlib.createGunzip(),
  deflate: () => zlib.createInflate(),
  br: () => zlib.createBrotliDecompress(),
};

/**
 * Wrap a resolver so that any private address it returns aborts the connection.
 *
 * The resolution is always requested with `all: true` so that a host with both an
 * A and an AAAA record has *both* addresses checked — validating only the first
 * would leave a second, private answer unexamined. The returned address is then
 * the one the socket connects to, so there is no second resolution to subvert.
 *
 * Resolution errors are passed through unchanged: a name that does not resolve
 * would have failed the connection anyway, and substituting an address would be
 * worse than failing.
 */
function createSafeLookup({ resolve = dns.lookup, onDenied } = {}) {
  return function safeLookup(hostname, options, callback) {
    const wantsAll = Boolean(options && options.all);

    const deny = (address) => {
      if (typeof onDenied === "function") {
        try {
          onDenied({ hostname, address });
        } catch {
          // Never let a logging hook turn a refusal into an allow.
        }
      }
      const denial = new Error(`download host resolved to a private address: ${address}`);
      denial.code = "MEDIA_PRIVATE_ADDRESS";
      callback(denial);
    };

    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error);
        return;
      }
      const entries = (Array.isArray(addresses) ? addresses : [addresses])
        .filter((entry) => entry && entry.address);
      if (!entries.length) {
        const empty = new Error(`download host did not resolve: ${hostname}`);
        empty.code = "ENOTFOUND";
        callback(empty);
        return;
      }
      for (const entry of entries) {
        if (isPrivateAddress(entry.address)) {
          deny(entry.address);
          return;
        }
      }
      if (wantsAll) {
        callback(null, entries.map((entry) => ({ address: entry.address, family: entry.family })));
        return;
      }
      callback(null, entries[0].address, entries[0].family);
    });
  };
}

function unbracket(hostname) {
  const text = String(hostname || "");
  return text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
}

function sizeLimitMessage(maxBytes) {
  return `附件超过大小上限（${describeMaxBytes(maxBytes)}）`;
}

function pickDecoder(contentEncoding) {
  const name = String(contentEncoding || "").trim().toLowerCase();
  if (!name || name === "identity") return null;
  const factory = DECODERS[name];
  return factory ? factory() : null;
}

/**
 * Issue the GET and buffer the body under a byte ceiling.
 *
 * Returns `{ bytes, contentType, status }`. Throws an `Error` whose `code` is one
 * of `MEDIA_REDIRECT`, `MEDIA_HTTP_STATUS`, `MEDIA_TOO_LARGE`, `MEDIA_TIMEOUT`,
 * `MEDIA_PRIVATE_ADDRESS` — the caller turns those into user-facing copy.
 */
async function requestMedia({
  url,
  maxBytes,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  lookup,
} = {}) {
  if (!(url instanceof URL)) {
    throw new Error("requestMedia requires a URL instance");
  }
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : Number.POSITIVE_INFINITY;
  const transport = url.protocol === "https:" ? https : http;
  const hostname = unbracket(url.hostname);
  const isLiteralIp = Boolean(net.isIP(hostname));

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const succeed = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const request = transport.request({
      method: "GET",
      hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      headers: {
        Accept: "*/*",
        // Ask for the bytes as they are: a transparently decompressed body would
        // make the size ceiling depend on how the server felt that day.
        "Accept-Encoding": "identity",
      },
      // Ignored for IP literals (there is nothing to resolve), which is fine:
      // the caller already refused private literals.
      lookup: isLiteralIp ? undefined : lookup,
      // Certificate and SNI stay bound to the hostname, not to the address we
      // connect to. Pinning the address must not weaken TLS verification.
      servername: isLiteralIp ? undefined : hostname,
    }, (response) => {
      const status = Number(response.statusCode) || 0;
      const contentType = response.headers["content-type"] || "";

      if (status >= 300 && status < 400) {
        response.resume();
        const error = new Error("附件的下载地址发生了重定向，已拒绝");
        error.code = "MEDIA_REDIRECT";
        fail(error);
        return;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        const error = new Error(`附件下载失败（HTTP ${status}）`);
        error.code = "MEDIA_HTTP_STATUS";
        error.status = status;
        fail(error);
        return;
      }

      const declared = Number(response.headers["content-length"]);
      if (Number.isFinite(declared) && declared > limit) {
        response.destroy();
        const error = new Error(sizeLimitMessage(limit));
        error.code = "MEDIA_TOO_LARGE";
        fail(error);
        return;
      }

      const decoder = pickDecoder(response.headers["content-encoding"]);
      const stream = decoder ? response.pipe(decoder) : response;
      collect(stream, limit)
        .then((bytes) => succeed({ bytes, contentType, status }))
        .catch(fail);
    });

    request.on("error", (error) => {
      // A refusal raised inside `lookup` surfaces here; keep its code intact.
      fail(error);
    });

    request.setTimeout(timeoutMs, () => {
      const error = new Error("附件下载超时");
      error.code = "MEDIA_TIMEOUT";
      request.destroy(error);
    });

    request.end();
  });
}

async function collect(stream, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > limit) {
      const error = new Error(sizeLimitMessage(limit));
      error.code = "MEDIA_TOO_LARGE";
      stream.destroy();
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  createSafeLookup,
  requestMedia,
};
