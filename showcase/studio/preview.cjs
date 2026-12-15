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
    await capture("preview");
    await p.click("[data-mode=dark]");
    await capture("night");
    await p.click("[data-mode=light]");
    await p.setViewportSize({ width: 1200, height: 630 });
    await p.addStyleTag({
      content: `
 header,.actions,.eyebrow,.studio{display:none}
 .opening{height:630px;display:flex;align-items:center;padding:0 75px}
 .hero{padding:0;text-align:left}
 .hero h1{font-size:89px;line-height:1.17;margin:30px 0;padding:0}
 h1 span{display:block;width:fit-content}
 .hero p{font-size:23px}
 .brand{font-size:41px;gap:14px;letter-spacing:-1.6px}
 .brand img{width:68px;height:68px}
 .companion{position:absolute;right:4%;width:39%;height:auto;top:12%;filter:drop-shadow(0 26px 22px #54369126)}
 `,
    });
    await p.evaluate(async () => {
      const hero = document.querySelector(".hero");
      hero.prepend(document.querySelector("header .brand").cloneNode(true));
      const cat = document.querySelector(".banner img").cloneNode(true);
      cat.className = "companion";
      hero.append(cat);
      await cat.decode();
    });
    await capture("site/share");
  } finally {
    await browser.close();
  }
})();
