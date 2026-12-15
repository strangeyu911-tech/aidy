"""Stage a newly built Windows installer and matching source from a clean checkout."""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

STUDIO = Path(__file__).resolve().parent
ROOT = STUDIO.parents[1]
SITE = STUDIO.parent / "site"
MANIFEST = STUDIO / "release.json"
LICENSE = "LICENSE.txt"
INPUTS = ["src", "bin", "native", "templates", "assets", "package.json", "package-lock.json",
          "scripts", "LICENSE"]
SOURCE_PATHS = INPUTS + ["README.md", "README.zh-CN.md", "README.en.md", "INSTALL.md",
                          "docs/skills", "test"]


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT).decode().strip()


def sha(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def current(commit):
    if git("status", "--porcelain", "--", *INPUTS) or git("diff", "--name-only", commit, "HEAD", "--", *INPUTS):
        raise ValueError("Build inputs changed. Commit the desktop changes and rebuild the website installer.")


def check(folder, release=None):
    if release is None:
        release = json.loads(MANIFEST.read_text("utf8"))
    current(release["commit"])
    version = release["version"]
    setup, source = f"Aidy-Setup-v{version}.exe", f"Aidy-v{version}-source.zip"
    if (sha(folder / setup) != release["sha256"] or (folder / setup).stat().st_size != release["bytes"]
            or sha(folder / source) != release["sourceSha256"]):
        raise ValueError("Download does not match verified build")
    html = (folder / "index.html").read_text("utf8")
    for label in (f'href="{setup}"', f'href="{source}"', f"v{version} 测试版", f'EXE · {round(release["bytes"]/1e6)} MB'):
        if html.count(label) != 1:
            raise ValueError("Invalid download section: " + label)
    prefix = f"Aidy-v{version}/"
    with ZipFile(folder / source) as archive:
        if archive.comment != release["commit"].encode() or archive.testzip() is not None:
            raise ValueError("Incorrect source archive")
        if archive.read(prefix + "LICENSE") != (folder / LICENSE).read_bytes():
            raise ValueError("Source license mismatch")
        if archive.read(prefix + "showcase/Aidy.ico") != (STUDIO.parent / "Aidy.ico").read_bytes():
            raise ValueError("Website icon changed since the release")
        for item in ("README.md", "package-lock.json", "package.json", "src/desktop/main.js", "BUILD-WINDOWS.txt"):
            archive.getinfo(prefix + item)
    print("Verified", setup, release["sha256"], "source", release["commit"])
    return setup, source


def verify_payload(dist, setup, version, tmp):
    # Check the actual compressed payload, not just the builder's output directory.
    seven = shutil.which("7z") or shutil.which("7za") or next(
        (Path(os.environ["LOCALAPPDATA"]) / "electron-builder/Cache").glob("7zip*/7zip-win-x64*/bin/7za.exe"))
    payload = tmp / "win-unpacked"
    # 7za can read the embedded 7z stream directly. The NSIS stub surrounds it.
    subprocess.run([seven, "x", "-t7z", str(setup), f"-o{payload}"], check=True, stdout=subprocess.DEVNULL)
    unpacked = dist / "win-unpacked"
    for file in payload.rglob("*"):
        if file.is_file() and sha(file) != sha(unpacked / file.relative_to(payload)):
            raise ValueError("Installer differs from builder output: " + file.name)
    subprocess.run(["node", STUDIO / "check_payload.cjs", payload / "resources/app.asar", version],
                   cwd=ROOT, check=True)
    portable = dist / f"Aidy-{version}-x64.exe"
    shutil.copyfile(portable, tmp / portable.name)
    subprocess.run(["node", "scripts/verify-api-first-artifacts.js"], cwd=ROOT, check=True,
                   env={**os.environ, "CYBERBOSS_ARTIFACT_DIST_DIR": str(tmp)})


def stage(dist, version):
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:-beta\.\d+)?", version):
        raise ValueError("Use a numeric x.y.z or x.y.z-beta.n release version")
    commit = git("rev-parse", "HEAD")
    current(commit)
    setup, source = f"Aidy-Setup-v{version}.exe", f"Aidy-v{version}-source.zip"
    prefix = f"Aidy-v{version}/"
    with tempfile.TemporaryDirectory(dir=SITE.parent) as tmp:
        folder = Path(tmp)
        shutil.copyfile(dist / setup, folder / setup)
        verify_payload(dist, folder / setup, version, folder)
        subprocess.run(["git", "archive", "--format=zip", "--prefix=" + prefix, "-o", folder / source,
                        commit, "--", *SOURCE_PATHS], cwd=ROOT, check=True)
        with ZipFile(folder / source, "a", ZIP_DEFLATED) as src:
            (folder / LICENSE).write_bytes(src.read(prefix + "LICENSE"))
            src.write(STUDIO.parent / "Aidy.ico", prefix + "showcase/Aidy.ico")
            src.write(SITE / "aidy.svg", prefix + "showcase/site/aidy.svg")
            src.write(STUDIO / "icon.cjs", prefix + "showcase/studio/icon.cjs")
            src.writestr(prefix + "BUILD-WINDOWS.txt",
                         f"Aidy v{version} | Windows x64 | {commit}\n"
                         "The website build overrides the base package version and Windows icon.\n"
                         "On Windows with Node 24, from this directory:\n"
                         "npm.cmd ci\nnode ./node_modules/electron-builder/out/cli/cli.js --win nsis "
                         f"--publish never --x64 -c.extraMetadata.version={version} -c.win.icon=showcase/Aidy.ico\n")
        release = dict(version=version, commit=commit, bytes=(folder / setup).stat().st_size,
                       sha256=sha(folder / setup), sourceSha256=sha(folder / source))
        html = (SITE / "index.html").read_text("utf8")
        html = re.sub(r'v[\d.]+(?:-beta\.\d+)? 测试版', f"v{version} 测试版", html)
        html = re.sub(r'Aidy-Setup-v[\w.-]+\.exe', setup, html)
        html = re.sub(r'Aidy-v[\w.-]+-source\.zip', source, html)
        html = re.sub(r'EXE · \d+ MB', f'EXE · {round(release["bytes"]/1e6)} MB', html)
        (folder / "index.html").write_text(html, "utf8", newline="\n")
        (folder / MANIFEST.name).write_text(json.dumps(release, indent=2) + "\n", "utf8")
        check(folder, release)
        for name in (setup, source, LICENSE, "index.html"):
            (folder / name).replace(SITE / name)
        (folder / MANIFEST.name).replace(MANIFEST)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dist", type=Path, help="Isolated electron-builder output directory")
    parser.add_argument("version", help="Version used by electron-builder")
    args = parser.parse_args()
    stage(args.dist.resolve(), args.version)
