const { chromium } = require("playwright-core");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
async function checkDownloads(page) {
  const release = require("./release.json");
  const files = [`Aidy-Setup-v${release.version}.exe`, `Aidy-v${release.version}-source.zip`];
  assert.ok((await page.locator("#start").innerText()).includes(`v${release.version} 测试版`));
  assert.equal(await page.locator("#installer").getAttribute("href"), files[0]);
  assert.equal(await page.locator(".release-meta span").innerText(), `EXE · ${Math.round(release.bytes/1e6)} MB`);
  for (const name of files) {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 20000 }),
      page.locator('#start a[download][href="' + name + '"]').click(),
    ]);
    assert.equal(download.suggestedFilename(), name);
    const hash = createHash("sha256");
    for await (const chunk of await download.createReadStream()) hash.update(chunk);
    const expected = name.endsWith(".exe") ? release.sha256 : release.sourceSha256;
    assert.equal(hash.digest("hex"), expected);
    await download.delete();
    console.log("download verified", name);
  }
  const [license] = await Promise.all([
    page.context().waitForEvent("page", {timeout: 12000}),
    page.locator('#start a[href="LICENSE.txt"]').click(),
  ]);
  await license.waitForLoadState();
  assert.match(await license.innerText("body"), /GNU AFFERO GENERAL PUBLIC LICENSE/);
  await license.close();
  console.log("license opened");
}
const dir = path.resolve(__dirname, "../../tmp/aidy-web");
fs.mkdirSync(dir, { recursive: true });
const url = process.argv[2] || pathToFileURL(path.resolve(__dirname, "../site/index.html")).href;
(async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  const errors = [];
  try {
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
      [320, 640],
      [760, 960],
      [820, 1000],
      [931, 750],
      [1024, 768],
      [1366, 768],
    ]) {
      const p = await browser.newPage({
        viewport: { width, height },
        reducedMotion: "reduce",
        colorScheme: "light",
      });
      p.setDefaultTimeout(9000);
      p.on("pageerror", (e) => errors.push(e.message));
      p.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      await p.goto(url);
      await p.evaluate(() => document.fonts.ready);
      assert.match(await p.title(), /^Aidy /);
      assert.equal(await p.locator("header .brand").innerText(), "Aidy");
      assert.equal(await p.locator('link[rel="icon"]').getAttribute("href"), "aidy.svg");
      assert.equal(await p.locator(".film-info a[download]").getAttribute("href"), "Aidy.mp4");
      assert.doesNotMatch(await p.content(), /github\.com|上游|二次开发|二开|CyberBoss|16 个分块/i);
      await p.evaluate(() =>
        Promise.all([...document.images].filter((im) => im.src).map((im) => im.decode())),
      );
      const avatars = await p
        .locator("#chat img")
        .evaluateAll((imgs) => imgs.map((im) => [im.alt, im.getAttribute("src")]));
      assert.deepEqual(avatars, [
        ["我", "me.png"],
        ["Aidy", "aidy.svg"],
      ]);
      async function layout(label) {
        const bad = await p.evaluate(() => {
          const issues = [];
          if (document.documentElement.scrollWidth > innerWidth + 1) issues.push("page overflow");
          for (const el of document.querySelectorAll(
            "header, .hero, .window, .task, .banner, #choices, #pages, .future, #modes,#newTask[open],.toolrow",
          )) {
            if (el.scrollWidth > el.clientWidth + 2) issues.push(el.className || el.id || el.tagName);
          }
          return issues;
        });
        if (bad.length) errors.push([width, label, bad]);
      }
      await layout("home");
      assert.equal(await p.locator("#community").isVisible(), false);
      assert.match(await p.locator(".signature").innerText(), /名字取自 ADHD/);
      assert.equal(await p.locator("footer nav a").count(), 5);
      assert.ok(await p.evaluate(() => [...document.querySelectorAll('a[href^="#"]')]
        .every(link => document.getElementById(link.hash.slice(1)))));
      assert.equal(await p.locator(".wordmark").isVisible(), true);
      const shot = (name) => p.screenshot({ path: path.join(dir, name + width + ".jpg"), quality: 94 });
      await shot("checked");
      await p.locator("#try").click();
      const choices = await p.locator("#choices").boundingBox();
      assert.ok(choices.y > 65 && choices.y + choices.height <= height + 1,
        "Follow-up options are out of view at " + width + ": " + JSON.stringify(choices));
      if ([1440, 390, 320].includes(width)) {
        const click = (s) => p.locator(s).first().click();
        const option = (i) => p.locator("#choices button").nth(i).click();
        const page = (i) => p.locator("#pages button").nth(i).click();
        await option(width === 320 ? 0 : width === 1440 ? 1 : 2);
        await p.waitForSelector("#choices button:nth-of-type(2)");
        assert.equal(
          await p.innerText("#chat time"),
          width === 320 ? "14:05" : width === 1440 ? "14:10" : "14:25",
        );
        await option(1);
        assert.match(await p.innerText("#chat"), /填一个空/);
        assert.equal(await p.locator(".finished").count(), 0);
        await option(0);
        await option(0);
        await option(0);
        assert.equal(await p.locator(".finished").count(), 1);
        await option(0);
        assert.match(await p.innerText(".journal"), /本人确认完成/);
        await layout("records");
        await page(2);
        assert.match(await p.innerText(".diary"), /遇到困难/);
        await page(3);
        assert.equal(await p.locator(".stats b").nth(2).innerText(), "2");
        for (const src of ["report.png", "desktop.png"]) {
          await click('[data-image="' + src + '"]');
          await p.waitForFunction(() => document.querySelector("#zoom img").naturalWidth > 0);
          await p.keyboard.press("Escape");
        }
        await page(0);
        await click("#reset");
        await click("#add");
        await layout("form");
        await p.fill("#task", "读完论文摘要 <b> test");
        await p.selectOption("#delay", "25");
        await click("button[type=submit]");
        await layout("custom");
        await option(0);
        assert.match(await p.innerText("#chat"), /14:25/);
        assert.equal(await p.locator("#chat b").count(), 0);
        await option(0);
        await page(1);
        assert.match(await p.innerText(".journal"), /读完论文摘要/);
        await click("#reset");
        assert.equal(await p.locator(".task").count(), 3);
        await click("#watch");
        await p.waitForFunction(() => document.querySelector("video").currentTime > 0.1);
        await p.evaluate(() => (document.querySelector("video").currentTime = 52));
        await p.waitForFunction(() => document.querySelector("video").currentTime > 52.1);
        await p.keyboard.press("Escape");
        await p.waitForFunction(() => document.querySelector("video").paused);
        for (const group of ["#modes", "#dates"]) {
          for (const b of await p.locator(group + " button").all()) {
            await b.click();
            assert.equal(await b.getAttribute("aria-pressed"), "true");
          }
        }
        await click("[data-mode=dark]");
        await p.reload();
        assert.equal(await p.locator("[name=color-scheme]").getAttribute("content"), "dark");
        await layout("dark");
        await click("[data-mode=system]");
        await click('header a[href="#start"]');
        assert.equal(new URL(p.url()).hash, "#start");
        await p.locator("#start").screenshot({path:path.join(dir, "install-" + width + ".png")});
        if (width === 1440) await checkDownloads(p);
      }
      await p.locator('footer a[href="#faq"]').click();
      assert.equal(new URL(p.url()).hash, "#faq");
      const preview = new URL(url);
      preview.searchParams.set("preview", "community");
      preview.hash = "community";
      await p.goto(preview.href);
      for (const panel of ["#group", "#support"]) {
        const button = p.locator(panel + " summary");
        await button.click();
        assert.ok(await p.locator(panel + " .placeholder").isVisible());
        assert.match(await p.locator(panel + " .scan").innerText(), /当前预览无法/);
      }
      await layout("community");
      await p.locator("#support summary").press("Enter");
      assert.equal(await p.locator("#support .scan").isVisible(), false);
      assert.ok(await p.locator("#group .scan").isVisible());
      await p.locator(".colophon a").click();
      assert.equal(new URL(p.url()).hash, "#home");
      await p.close();
      console.log("checked", width);
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})();
