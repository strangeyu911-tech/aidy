// Serve the installer and video at their ordinary URLs, including resumable downloads.
import files from "./chunks.json";

function interval(value, size) {
  if (!value) return [0, size - 1];
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? [start, end] : null;
}

async function deliver(assets, url, file, start, end, writable) {
  const writer = writable.getWriter();
  try {
    for (let i = Math.floor(start / file.step); i <= Math.floor(end / file.step); i++) {
      const part = await assets.fetch(new URL(file.parts[i], url).href);
      if (!part.ok) throw new Error("Part unavailable");
      let pos = i * file.step;
      for await (const chunk of part.body) {
        const next = pos + chunk.length;
        if (next > start) await writer.write(chunk.subarray(Math.max(start - pos, 0), end + 1 - pos));
        pos = next;
        if (pos > end) break;
      }
    }
    await writer.close();
  } catch (error) {
    await writer.abort(error);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/_parts/")) return new Response(null, { status: 404 });
    const file = files[url.pathname];
    if (!file) return env.ASSETS.fetch(request);
    if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405 });
    const tag = '"' + file.sha256 + '"';
    const headers = new Headers({
      "Content-Type": file.type,
      "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=3600, no-transform",
      ETag: tag
    });
    if (url.pathname.endsWith(".exe")) {
      headers.set("Content-Disposition", 'attachment; filename="' + url.pathname.slice(1) + '"');
    }
    if (request.headers.get("If-None-Match") === tag) return new Response(null, {status:304,headers});
    const match = request.headers.get("If-Range");
    const range = (!match || match === tag) && request.method === "GET" ? request.headers.get("Range") : null;
    const pair = interval(range, file.size);
    if (!pair) return new Response(null, {status:416,headers:{"Content-Range":"bytes */" + file.size}});
    const [start, end] = pair;
    const size = end - start + 1;
    headers.set("Content-Length", String(size));
    if (range) headers.set("Content-Range", "bytes " + start + "-" + end + "/" + file.size);
    if (request.method === "HEAD") return new Response(null, {headers});
    const {readable, writable} = new FixedLengthStream(size);
    deliver(env.ASSETS, request.url, file, start, end, writable).catch(() => {});
    return new Response(readable, {status:range ? 206 : 200, headers});
  }
};
