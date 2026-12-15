// Build the film artwork and a multi-resolution Windows icon from one SVG.
// No packaged application files are changed.
const { chromium } = require("playwright-core");
const fs = require("node:fs");
const path = require("node:path");
const site = path.resolve(__dirname, "../site");

function ico(images) {
  // ICONDIR followed by one ICONDIRENTRY per embedded, alpha-preserving PNG.
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, i) => {
    const pos = 6 + i * 16;
    header[pos] = header[pos + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, pos + 4);
    header.writeUInt16LE(32, pos + 6);
    header.writeUInt32LE(png.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map(({ png }) => png)]);
}

(async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage({ viewport: { width: 512, height: 512 } });
    const svg = fs.readFileSync(path.join(site, "aidy.svg"), "utf8");
    const images = [];
    for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
      await page.setContent(
        '<!doctype html><style>body{margin:0}svg{display:block;width:' +
          size + 'px;height:' + size + 'px}</style>' + svg,
      );
      const png = await page.screenshot({
        omitBackground: true,
        clip: { x: 0, y: 0, width: size, height: size },
      });
      if (size === 512) fs.writeFileSync(path.join(site, "aidy.png"), png);
      else images.push({ size, png });
    }
    fs.writeFileSync(path.join(site, "..", "Aidy.ico"), ico(images));
  } finally {
    await browser.close();
  }
})();
