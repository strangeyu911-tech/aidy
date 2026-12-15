"""Package only the public site and browser-test the extracted archive on loopback."""
import subprocess
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

from prepare_release import LICENSE, check

BASE = Path(__file__).resolve().parents[1]
SITE = BASE / "site"
ASSETS = """index.html style.css site.js story.txt aidy.svg aidy.png me.png
twilight.webp companion.webp desktop.png report.png poster.jpg share.jpg Aidy.mp4 OFL.txt""".split() + [LICENSE]


class Preview(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path != "/Aidy.mp4" or not self.headers.get("Range", "").startswith("bytes="):
            return super().do_GET()
        size = self.video.stat().st_size
        first, _, last = self.headers["Range"][6:].partition("-")
        start = int(first or 0)
        end = min(size - 1, int(last or size - 1))
        self.send_response(206)
        self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        try:
            with self.video.open("rb") as stream:
                stream.seek(start)
                self.wfile.write(stream.read(end - start + 1))
        except (ConnectionResetError, BrokenPipeError, ConnectionAbortedError):
            pass  # Browser abandoned a range after seeking or closing the player.


def package():
    downloads = check(SITE)
    assets = ASSETS + list(downloads)
    with tempfile.TemporaryDirectory(dir=BASE) as stage:
        bundle = Path(stage) / "Aidy-site.zip"
        dest = Path(stage) / "preview"
        with ZipFile(bundle, "w", ZIP_DEFLATED) as archive:
            for name in assets:
                archive.write(SITE / name, name, ZIP_STORED if name in downloads else ZIP_DEFLATED)
        with ZipFile(bundle) as archive:
            if archive.testzip() is not None:
                raise ValueError("Archive integrity check failed")
            archive.extractall(dest)
        check(dest)
        for name in ASSETS:
            if (dest / name).read_bytes() != (SITE / name).read_bytes():
                raise ValueError(name)
        Preview.video = dest / "Aidy.mp4"
        handler = partial(Preview, directory=str(dest))
        with ThreadingHTTPServer(("127.0.0.1", 0), handler) as http:
            threading.Thread(target=http.serve_forever, daemon=True).start()
            try:
                url = f"http://127.0.0.1:{http.server_port}/"
                subprocess.run(["node", BASE / "studio" / "verify.cjs", url], check=True)
            finally:
                http.shutdown()
        bundle.replace(BASE / bundle.name)
        print("Verified and saved", BASE / bundle.name)


if __name__ == "__main__":
    package()
