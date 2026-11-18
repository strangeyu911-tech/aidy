/**
 * Tests for the attachment transport (audit item 0.10, DNS-rebinding half).
 *
 * `fetch` cannot answer DNS rebinding: it resolves the hostname inside a socket it
 * does not expose, so any pre-flight check is a TOCTOU window rather than a fix.
 * `node:http(s)` accepts a `lookup` hook whose return value is the address the
 * socket actually connects to — no second resolution.
 *
 * The first half tests that hook directly (no network). The second half runs the
 * real request path against a real local HTTP server, which is the only way to
 * prove the streaming ceiling, the redirect refusal, and the gzip handling are
 * wired the way the code claims.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const zlib = require("zlib");

const { createSafeLookup, requestMedia } = require("../src/services/media-http-client");

function callLookup(lookup, hostname = "cdn.weixin.qq.com", options = {}) {
  return new Promise((resolve) => {
    lookup(hostname, options, (error, address, family) => resolve({ error, address, family }));
  });
}

/** A resolver that answers with a fixed value (array, object, or Error). */
function fixedResolver(answer) {
  return (hostname, options, callback) => {
    if (answer instanceof Error) {
      callback(answer);
      return;
    }
    callback(null, answer);
  };
}

// ---------------------------------------------------------------------------
// Address pinning
// ---------------------------------------------------------------------------

test("a public address is handed to the socket unchanged", async () => {
  const lookup = createSafeLookup({
    resolve: fixedResolver([{ address: "93.184.216.34", family: 4 }]),
  });
  const { error, address, family } = await callLookup(lookup);
  assert.equal(error, null);
  assert.equal(address, "93.184.216.34");
  assert.equal(family, 4);
});

test("a private address aborts the connection", async () => {
  const privateAnswers = [
    [{ address: "127.0.0.1", family: 4 }],
    [{ address: "10.0.0.7", family: 4 }],
    [{ address: "169.254.169.254", family: 4 }],
    [{ address: "::1", family: 6 }],
    [{ address: "fe80::1", family: 6 }],
  ];
  for (const answer of privateAnswers) {
    const lookup = createSafeLookup({ resolve: fixedResolver(answer) });
    const { error, address } = await callLookup(lookup);
    assert.ok(error, `${JSON.stringify(answer)} must be refused`);
    assert.equal(error.code, "MEDIA_PRIVATE_ADDRESS");
    assert.equal(address, undefined, "no address may be returned alongside a refusal");
  }
});

test("one private answer poisons the whole resolution", async () => {
  // The classic rebinding shape: a public A record and a private AAAA record. If
  // only the first answer were checked, the second could be the one connected to.
  const lookup = createSafeLookup({
    resolve: fixedResolver([
      { address: "93.184.216.34", family: 4 },
      { address: "fd00::1", family: 6 },
    ]),
  });
  const { error } = await callLookup(lookup);
  assert.ok(error);
  assert.equal(error.code, "MEDIA_PRIVATE_ADDRESS");
});

test("all: true is answered with the full, checked list", async () => {
  const lookup = createSafeLookup({
    resolve: fixedResolver([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:4700::1111", family: 6 },
    ]),
  });
  const { error, address } = await callLookup(lookup, "cdn.weixin.qq.com", { all: true });
  assert.equal(error, null);
  assert.deepEqual(address, [
    { address: "93.184.216.34", family: 4 },
    { address: "2606:4700::1111", family: 6 },
  ]);
});

test("a resolution failure is passed through, never replaced", async () => {
  const original = Object.assign(new Error("getaddrinfo ENOTFOUND nope"), { code: "ENOTFOUND" });
  const lookup = createSafeLookup({ resolve: fixedResolver(original) });
  const { error, address } = await callLookup(lookup, "nope.invalid");
  assert.equal(error, original);
  assert.equal(address, undefined);
});

test("an empty resolution is a failure, not a silent allow", async () => {
  const lookup = createSafeLookup({ resolve: fixedResolver([]) });
  const { error } = await callLookup(lookup);
  assert.ok(error);
  assert.equal(error.code, "ENOTFOUND");
});

test("the denial hook observes the refusal and cannot turn it into an allow", async () => {
  const seen = [];
  const lookup = createSafeLookup({
    resolve: fixedResolver([{ address: "127.0.0.1", family: 4 }]),
    onDenied: (info) => {
      seen.push(info);
      throw new Error("logging blew up");
    },
  });
  const { error } = await callLookup(lookup, "rebind.example.com");
  assert.ok(error, "a throwing hook must not swallow the refusal");
  assert.equal(error.code, "MEDIA_PRIVATE_ADDRESS");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].hostname, "rebind.example.com");
  assert.equal(seen[0].address, "127.0.0.1");
});

// ---------------------------------------------------------------------------
// Transport, against a real local server
// ---------------------------------------------------------------------------

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.on("clientError", (_error, socket) => socket.destroy());
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        server,
        url: new URL(`http://127.0.0.1:${port}/file.bin`),
        close: () => {
          server.closeAllConnections?.();
          server.close();
        },
      });
    });
  });
}

test("a 200 response is buffered with its content type", async (t) => {
  const payload = Buffer.from("hello attachment");
  const { url, close } = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "application/pdf", "content-length": String(payload.length) });
    res.end(payload);
  });
  t.after(close);

  const result = await requestMedia({ url, maxBytes: 1024 });
  assert.deepEqual(result.bytes, payload);
  assert.equal(result.contentType, "application/pdf");
  assert.equal(result.status, 200);
});

test("a redirect is refused instead of followed", async (t) => {
  const target = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("you should never read this");
  });
  const { url, close } = await startServer((req, res) => {
    res.writeHead(302, { location: target.url.href });
    res.end();
  });
  t.after(close);
  t.after(target.close);

  await assert.rejects(
    () => requestMedia({ url, maxBytes: 1024 }),
    (error) => {
      assert.equal(error.code, "MEDIA_REDIRECT");
      return true;
    }
  );
});

test("an error status is surfaced with its code", async (t) => {
  const { url, close } = await startServer((req, res) => {
    res.writeHead(503, { "content-type": "text/plain" });
    res.end("nope");
  });
  t.after(close);

  await assert.rejects(
    () => requestMedia({ url, maxBytes: 1024 }),
    (error) => {
      assert.equal(error.code, "MEDIA_HTTP_STATUS");
      assert.equal(error.status, 503);
      assert.match(error.message, /503/);
      return true;
    }
  );
});

test("a declared oversize body is refused before the body is read", async (t) => {
  let markClosed;
  const closed = new Promise((resolve) => { markClosed = resolve; });
  const { url, close } = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "999999" });
    res.write("x");
    res.on("close", () => markClosed());
  });
  t.after(close);

  await assert.rejects(
    () => requestMedia({ url, maxBytes: 4096 }),
    (error) => {
      assert.equal(error.code, "MEDIA_TOO_LARGE");
      return true;
    }
  );

  // The server-side `close` arrives on its own tick, so waiting for it is the
  // assertion: a dropped connection produces it, a drained one would not.
  await Promise.race([
    closed,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("the client never dropped the connection")), 2000)),
  ]);
});

test("an undeclared oversize body is cut off mid-stream", async (t) => {
  const chunk = Buffer.alloc(8192, 7);
  const { url, close } = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    const timer = setInterval(() => {
      if (!res.write(chunk)) return;
    }, 1);
    res.on("close", () => clearInterval(timer));
  });
  t.after(close);

  await assert.rejects(
    () => requestMedia({ url, maxBytes: 20_000 }),
    (error) => {
      assert.equal(error.code, "MEDIA_TOO_LARGE");
      return true;
    }
  );
});

test("a gzip body is decoded and the ceiling applies to the expanded size", async (t) => {
  const plaintext = Buffer.alloc(50_000, 65); // 50 KB of 'A', compresses to ~100 bytes
  const compressed = zlib.gzipSync(plaintext);
  const { url, close } = await startServer((req, res) => {
    res.writeHead(200, {
      "content-type": "text/plain",
      "content-encoding": "gzip",
      "content-length": String(compressed.length),
    });
    res.end(compressed);
  });
  t.after(close);

  // Under the expanded size: readable.
  const result = await requestMedia({ url, maxBytes: 100_000 });
  assert.equal(result.bytes.length, plaintext.length);

  // Over the expanded size, even though the wire body was tiny.
  await assert.rejects(
    () => requestMedia({ url, maxBytes: 10_000 }),
    (error) => {
      assert.equal(error.code, "MEDIA_TOO_LARGE");
      return true;
    }
  );
});

test("a server that never answers times out instead of hanging forever", async (t) => {
  const { url, close } = await startServer(() => {
    // Intentionally never responds.
  });
  t.after(close);

  await assert.rejects(
    () => requestMedia({ url, maxBytes: 1024, timeoutMs: 80 }),
    (error) => {
      assert.equal(error.code, "MEDIA_TIMEOUT");
      return true;
    }
  );
});

test("the socket really consults the pinned lookup", async (t) => {
  // This is the load-bearing test for the whole module: if `lookup` were merely
  // defined but not wired into the request, the hostname would be resolved by the
  // system resolver instead. The assertion is on the error code, because the two
  // outcomes are distinguishable: a wired lookup refuses with
  // MEDIA_PRIVATE_ADDRESS, an unwired one fails to resolve `pinned.example.com`
  // with ENOTFOUND.
  const payload = Buffer.from("pinned");
  const local = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "content-length": String(payload.length) });
    res.end(payload);
  });
  t.after(local.close);

  const url = new URL(`http://pinned.example.com:${local.url.port}/file.bin`);
  const seen = [];
  const lookup = createSafeLookup({
    resolve: (hostname, options, callback) => {
      seen.push(hostname);
      callback(null, [{ address: "127.0.0.1", family: 4 }]);
    },
  });

  await assert.rejects(
    () => requestMedia({ url, maxBytes: 1024, lookup }),
    (error) => {
      assert.equal(error.code, "MEDIA_PRIVATE_ADDRESS", "the lookup result must be judged before connecting");
      return true;
    }
  );
  assert.deepEqual(seen, ["pinned.example.com"], "the hook must receive the hostname actually requested");
});
