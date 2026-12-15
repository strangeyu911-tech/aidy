"""Prepare an isolated Cloudflare upload from the browser-verified public ZIP."""
import hashlib
import json
import tempfile
from pathlib import Path
from zipfile import ZipFile
from prepare_release import ROOT, SITE, STUDIO, check
from package_site import ASSETS


def stage():
    setup, source = check(SITE)
    tmp = ROOT / "tmp"
    tmp.mkdir(exist_ok=True)
    out = Path(tempfile.mkdtemp(prefix="aidy-edge-", dir=tmp))
    public = out / "public"
    (public / "_parts").mkdir(parents=True)
    files = {}
    with ZipFile(SITE.parent / "Aidy-site.zip") as archive:
        if sorted(archive.namelist()) != sorted(ASSETS + [setup, source]):
            raise ValueError("Unexpected deployment files")
        for name in archive.namelist():
            data = archive.read(name)
            if data != (SITE / name).read_bytes():
                raise ValueError("Rebuild the public ZIP before deployment: " + name)
            if name not in (setup, "Aidy.mp4"):
                (public / name).write_bytes(data)
                continue
            digest = hashlib.sha256(data).hexdigest()
            step = 8 * 1024 * 1024
            parts = []
            for offset in range(0, len(data), step):
                part = f"_parts/{digest[:16]}-{offset // step}.bin"
                (public / part).write_bytes(data[offset:offset + step])
                parts.append("/" + part)
            mime = "video/mp4" if name.endswith(".mp4") else "application/octet-stream"
            files["/" + name] = dict(sha256=digest, step=step, size=len(data), parts=parts, type=mime)
    (out / "chunks.json").write_text(json.dumps(files), "utf8")
    (out / "edge.mjs").write_bytes((STUDIO / "edge.mjs").read_bytes())
    config = {
        "name": "aidy-showcase",
        "main": "edge.mjs",
        "compatibility_date": "2026-10-01",
        "workers_dev": False,
        "preview_urls": False,
        "routes": [{"pattern": "aidy.strangeyu.xyz", "custom_domain": True}],
        "assets": {"directory": "./public", "binding": "ASSETS", "run_worker_first": ["/_parts/*"]},
    }
    (out / "wrangler.json").write_text(json.dumps(config, indent=2), "utf8")
    print(out)


if __name__ == "__main__":
    stage()
