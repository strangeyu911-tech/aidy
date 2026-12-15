const { chromium } = require("playwright-core");
const { spawn } = require("node:child_process");
const { once } = require("events");
const fs = require("node:fs"),
  path = require("node:path");
const dir = path.resolve(__dirname, "../../tmp/aidy-film");
const dest = path.resolve(__dirname, "../site");
const sample = process.argv.includes("--sample");
(async () => {
  const browser = await chromium.launch({ channel: "chrome", args: ["--disable-accelerated-2d-canvas"] });
  try {
    const page = await browser.newPage();
    await page.route("https://film.test/**", (r) =>
      r.request().resourceType() === "document"
        ? r.fulfill({ contentType: "text/html", body: "<!doctype html>" })
        : r.fulfill({ path: path.join(dest, path.basename(r.request().url())) }),
    );
    await page.goto("https://film.test/studio/");
    await page.addScriptTag({ path: path.join(__dirname, "film.js") });
    await page.evaluate(() => window.ready);
    const frame = (t) => page.evaluate((t) => window.frame(t), t).then((s) => Buffer.from(s, "base64"));
    fs.writeFileSync(path.join(dest, "poster.jpg"), await frame(58));
    if (sample) {
      let i = 0;
      for (const t of [3, 11.5, 14, 21.6, 24.4, 33, 37, 39.9, 44, 49, 54.4, 58]) {
        fs.writeFileSync(path.join(dir, "test" + i++ + ".jpg"), await frame(t));
      }
      return;
    }
    const ff = spawn(
      "ffmpeg",
      [
        "-loglevel",
        "error",
        "-y",
        "-f",
        "image2pipe",
        "-framerate",
        "30",
        "-vcodec",
        "mjpeg",
        "-i",
        "pipe:0",
        "-i",
        path.join(dir, "music.wav"),
        "-vf",
        "scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p",
        "-c:v",
        "libx264",
        "-threads",
        "5",
        "-crf",
        "16",
        "-preset",
        "veryfast",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-movflags",
        "+faststart",
        path.join(dest, "Aidy.mp4"),
      ],
      { windowsHide: true, stdio: ["pipe", "ignore", "inherit"] },
    );
    const done = once(ff, "exit");
    for (let i = 0; i < 1800; i++) {
      if (!ff.stdin.write(await frame(i / 30))) await once(ff.stdin, "drain");
      if (i % 300 === 0) console.log(i);
    }
    ff.stdin.end();
    if ((await done)[0] !== 0) throw Error("Encoding failed");
  } finally {
    await browser.close();
  }
})();
