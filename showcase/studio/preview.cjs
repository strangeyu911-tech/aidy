const { chromium } = require("playwright-core");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const root = path.resolve(__dirname, "..");
(async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const p = await browser.newPage({
      viewport: { width: 1440, height: 1040 },
      colorScheme: "light",
      reducedMotion: "reduce",
    });
    await p.goto(pathToFileURL(path.join(root, "site/index.html")).href);
    await p.evaluate(() => document.fonts.ready);
    await p.evaluate(() =>
      Promise.all([...document.querySelectorAll(".hero img,.window img")].map((im) => im.decode())),
    );
    const capture = (name) => p.screenshot({ path: path.join(root, name + ".jpg"), quality: 95 });
    await p.click("[data-mode=light]");
    await capture("preview");
    await p.click("[data-mode=dark]");
    await capture("night");
    await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await p.locator("footer").screenshot({ path: path.join(root, "footer.jpg"), quality: 94 });
    await p.goto(pathToFileURL(path.join(root, "site/index.html")).href + "?preview=community#community");
    await p.evaluate(() => {
      document.querySelectorAll("#community details").forEach(panel => panel.open = true);
    });
    await p.locator("#community").screenshot({ path: path.join(root, "community.jpg"), quality: 94 });
    await p.setViewportSize({ width: 1200, height: 630 });
    await p.addStyleTag({
      content: `
        header,.actions,.eyebrow,.studio{display:none}
        .hero{min-height:630px}
        .hero-copy{padding:0}
        .hero h1{font-size:81px;line-height:1.17;margin:30px 0}
        .hero p{font-size:20px}
        .brand{font-size:41px;gap:14px;letter-spacing:-1.6px}
        .brand img{width:64px;height:64px}
      `,
    });
    await p.evaluate(async () => {
      const brand = document.querySelector("header .brand").cloneNode(true);
      document.querySelector(".hero-copy").prepend(brand);
      await brand.querySelector("img").decode();
      window.scrollTo(0, 0);
    });
    await capture("site/share");
  } finally {
    await browser.close();
  }
})();
