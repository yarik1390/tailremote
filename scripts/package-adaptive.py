"""Package a clean, committed Windows x64 build. Never bundle local settings.

The viewer in web/ is bundled with a pinned esbuild into a staging directory.
Source files are never modified. Use --stage-web DIR to write the same bundled
viewer from the tracked working-tree files for a local preview.
"""
import argparse
import gzip
import hashlib
from html.parser import HTMLParser
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import zipfile

ESBUILD_VERSION = "0.28.2"
# SHA-256 of @esbuild/win32-x64 0.28.2 esbuild.exe.
ESBUILD_SHA256 = "c7bee37877d0aa6a046e52783fa0a2cf1a9ce5579d68bb3083bda99d4bff18ef"
# The viewer already uses Array.prototype.at.
BROWSER_TARGETS = "es2022,chrome92,edge92,firefox90,safari15.4,ios15.4"
ENTRY_SCRIPT = "app.js"
PACKAGE_PREFIX = "TailRemote-Adaptive/"
# Names accepted by scripts/Update-Adaptive.ps1 and windows/installer/AdaptiveSetup.cs.
SHIPPED_ASSET_NAME = re.compile(r"[a-zA-Z0-9_-]+\.(?:js|css|png|svg|webp|webmanifest)")
TEXT_SUFFIXES = (".js", ".mjs", ".cjs", ".css", ".html", ".json", ".svg", ".webmanifest", ".txt")


class PackagingError(Exception):
    pass


def run(command, cwd, timeout=120):
    try:
        result = subprocess.run(command, cwd=cwd, capture_output=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise PackagingError(f"{command[0]} could not run: {error}") from error
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).decode("utf-8", "replace").strip()
        raise PackagingError(f"{Path(str(command[0])).name} failed with {result.returncode}: {detail}")
    return result


def git(root, *command):
    return run(["git", *command], root).stdout


def verify_esbuild():
    configured = os.environ.get("ESBUILD_PATH", "").strip()
    if not configured:
        raise PackagingError(f"Set ESBUILD_PATH to the pinned esbuild {ESBUILD_VERSION} executable")
    esbuild = Path(configured).resolve()
    if not esbuild.is_file():
        raise PackagingError(f"ESBUILD_PATH is not a file: {esbuild}")
    digest = hashlib.sha256(esbuild.read_bytes()).hexdigest()
    if digest != ESBUILD_SHA256:
        raise PackagingError(f"esbuild SHA-256 {digest} does not match the pinned {ESBUILD_VERSION} binary")
    version = run([esbuild, "--version"], esbuild.parent).stdout.decode("ascii", "replace").strip()
    if version != ESBUILD_VERSION:
        raise PackagingError(f"Expected esbuild {ESBUILD_VERSION}, found {version!r}")
    return esbuild


def web_relative_name(path):
    name = path[len("web/"):]
    parts = name.split("/")
    if not path.startswith("web/") or any(part in ("", ".", "..") for part in parts) or "\\" in name or ":" in name:
        raise PackagingError(f"Unsafe web path {path!r}")
    return name


def read_committed_web(root, commit):
    """Return web/ blobs from the commit, rejecting anything except regular files."""
    listing = git(root, "ls-tree", "-r", "-z", commit, "--", "web").decode("utf-8")
    sources = {}
    for entry in filter(None, listing.split("\0")):
        meta, path = entry.split("\t", 1)
        mode, kind, blob = meta.split()
        if kind != "blob" or mode not in ("100644", "100755"):
            raise PackagingError(f"web entry is not a regular file: {path} ({mode} {kind})")
        sources[web_relative_name(path)] = git(root, "cat-file", "blob", blob)
    return sources


def read_working_web(root):
    """Return the tracked web/ files as they are on disk."""
    listing = git(root, "ls-files", "--stage", "-z", "--", "web").decode("utf-8")
    sources = {}
    for entry in filter(None, listing.split("\0")):
        meta, path = entry.split("\t", 1)
        mode, _, stage = meta.split()
        name = web_relative_name(path)
        file = root / path
        if (mode not in ("100644", "100755") or stage != "0" or not file.is_file() or file.resolve() != file):
            raise PackagingError(f"Tracked web file is missing, unmerged or not a regular file: {path}")
        sources[name] = file.read_bytes()
    return sources


def local_asset(reference, sources, origin):
    """Return the web/ file a root-relative reference points to, or None for data: URLs."""
    if reference is None or reference.startswith("data:"):
        return None
    if not reference.startswith("/") or reference.startswith("//"):
        raise PackagingError(f"{origin} has an unsupported reference {reference!r}")
    name = reference[1:].split("?", 1)[0].split("#", 1)[0]
    if name not in sources:
        raise PackagingError(f"{origin} references {reference!r}, which is not a tracked web file")
    return name


class ViewerHTML(HTMLParser):
    """Record served assets and the positions of obsolete preload tags."""
    def __init__(self, html, sources):
        super().__init__()
        self.html = html
        self.sources = sources
        self.preloads = []
        self.stylesheets = set()
        self.assets = set()
        self.entry_scripts = 0
        self.bootstraps = 0
        self.line_offsets = [0, *(match.end() for match in re.finditer("\n", html))]
        self.feed(html)
        self.close()
        if self.entry_scripts != 1 or self.bootstraps != 1:
            raise PackagingError("index.html must have a single module entry and a literal <script> bootstrap")

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == "script":
            self.check_script(attrs)
        elif tag == "link":
            self.check_link(attrs)
        elif tag == "img":
            name = local_asset(attrs.get("src"), self.sources, "index.html image")
            if name is not None:
                self.assets.add(name)

    def check_script(self, attrs):
        if "src" not in attrs:
            # HostRoutes.cpp finds this literal opening tag to inject the CSP nonce.
            line, column = self.getpos()
            offset = self.line_offsets[line - 1] + column
            if self.get_starttag_text() != "<script>" or self.html.find("<script>") != offset:
                raise PackagingError("The first literal <script> in index.html must open the inline bootstrap")
            self.bootstraps += 1
            return
        if (local_asset(attrs["src"], self.sources, "index.html script") != ENTRY_SCRIPT or
                attrs.get("type") != "module"):
            raise PackagingError(f"index.html may load only {ENTRY_SCRIPT} as a module script")
        self.entry_scripts += 1

    def check_link(self, attrs):
        relations = (attrs.get("rel") or "").lower().split()
        name = local_asset(attrs.get("href"), self.sources, "index.html link")
        if "modulepreload" in relations:
            if name is None or not name.endswith(".js"):
                raise PackagingError("modulepreload must point to a tracked script")
            if name != ENTRY_SCRIPT:
                self.mark_preload_for_removal()
            return
        if name is None:
            return
        (self.stylesheets if "stylesheet" in relations else self.assets).add(name)
        if "manifest" in relations:
            try:
                for icon in json.loads(self.sources[name]).get("icons", []):
                    target = local_asset(icon["src"], self.sources, f"{name} icon")
                    if target is not None:
                        self.assets.add(target)
            except (ValueError, AttributeError, KeyError, TypeError) as error:
                raise PackagingError(f"{name} is not a valid manifest: {error}") from error

    def mark_preload_for_removal(self):
        line, column = self.getpos()
        line_start = self.line_offsets[line - 1]
        start = line_start + column
        end = start + len(self.get_starttag_text())
        line_end = self.html.find("\n", end)
        line_end = len(self.html) if line_end < 0 else line_end + 1
        if not self.html[line_start:start].strip() and not self.html[end:line_end].strip():
            start, end = line_start, line_end
        self.preloads.append((start, end))

    def bundled_html(self):
        html = self.html
        for start, end in reversed(self.preloads):
            html = html[:start] + html[end:]
        return html.encode("utf-8")


def run_esbuild(esbuild, cwd, arguments):
    result = run([esbuild, *arguments, "--log-level=warning", "--color=false", "--tsconfig-raw={}"], cwd)
    if result.stderr.strip():
        raise PackagingError("esbuild reported:\n" + result.stderr.decode("utf-8", "replace"))


def bundle_web(sources, esbuild):
    """Return the files the host serves, keyed by file name. Inputs are not modified."""
    for required in ("index.html", ENTRY_SCRIPT):
        if required not in sources:
            raise PackagingError(f"Tracked web files do not include {required}")
    try:
        html = sources["index.html"].decode("utf-8")
    except UnicodeDecodeError as error:
        raise PackagingError(f"index.html is not UTF-8: {error}") from error
    viewer = ViewerHTML(html, sources)
    shipped = {"index.html": viewer.bundled_html()}
    for name in sorted(viewer.assets | viewer.stylesheets):
        if not SHIPPED_ASSET_NAME.fullmatch(name):
            raise PackagingError(f"{name} is not accepted by the Windows updater")
    for name in sorted(viewer.assets):
        shipped[name] = sources[name]
    with tempfile.TemporaryDirectory(prefix="tailremote-bundle-") as directory:
        stage = Path(directory)
        source_dir, output_dir = stage / "src", stage / "out"
        output_dir.mkdir()
        for name, data in sources.items():
            target = source_dir / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as file:
                file.write(data)
        for name in [ENTRY_SCRIPT, *sorted(viewer.stylesheets)]:
            metafile = stage / "meta.json"
            run_esbuild(esbuild, source_dir, [
                f"./{name}", "--bundle", "--format=esm", "--platform=browser",
                f"--target={BROWSER_TARGETS}", "--charset=utf8", "--minify",
                "--log-override:unsupported-dynamic-import=warning",
                f"--outfile={output_dir / name}", f"--metafile={metafile}",
            ])
            meta = json.loads(metafile.read_bytes())
            unknown = meta["inputs"].keys() - sources.keys()
            if unknown or name not in meta["inputs"] or len(meta["outputs"]) != 1:
                raise PackagingError(f"Unexpected inputs or outputs for {name}: {sorted(unknown) or list(meta['outputs'])}")
            imports = next(iter(meta["outputs"].values()))["imports"]
            for entry in imports:
                if name == ENTRY_SCRIPT or not entry["path"].startswith(("data:", "#")):
                    raise PackagingError(f"Bundled {name} has a runtime dependency on {entry['path']!r}")
            shipped[name] = (output_dir / name).read_bytes()

    if len(shipped["index.html"]) > 512 * 1024:
        raise PackagingError("index.html exceeds the Windows host's 512 KiB limit")
    for name, data in shipped.items():
        if not data:
            raise PackagingError(f"Staged file {name} is empty")
        # TailHTTP uses the digest and sidecar only for scripts/styles up to 1 MiB.
        if name.endswith((".js", ".css")) and len(data) > 1024 * 1024:
            raise PackagingError(f"{name} exceeds the Windows host's 1 MiB cache limit")
    return shipped


def add_gzip_sidecars(files):
    """Add <name>.<sha256 of the final bytes>.gz beside every script and stylesheet that shrinks."""
    result = dict(files)
    for name, data in files.items():
        if not name.endswith((".js", ".css")):
            continue
        buffer = io.BytesIO()
        with gzip.GzipFile(filename="", mode="wb", fileobj=buffer, compresslevel=9, mtime=0) as stream:
            stream.write(data)
        compressed = buffer.getvalue()
        if len(compressed) < len(data):
            result[f"{name}.{hashlib.sha256(data).hexdigest()}.gz"] = compressed
    return result


def stage_web(root, destination, esbuild):
    destination = Path(destination).resolve()
    web = (root / "web").resolve()
    if destination == web or web in destination.parents:
        raise PackagingError("Stage the preview outside the source web directory")
    if destination.exists() and (not destination.is_dir() or any(destination.iterdir())):
        raise PackagingError(f"{destination} must be new or empty")
    files = add_gzip_sidecars(bundle_web(read_working_web(root), esbuild))
    destination.mkdir(parents=True, exist_ok=True)
    for name, data in files.items():
        (destination / name).write_bytes(data)
    return files


def read_product_version(build):
    result = run([
        "powershell.exe", "-NoProfile", "-Command",
        "(Get-Item -LiteralPath 'TailRemote.exe').VersionInfo.ProductVersion"
    ], build)
    return result.stdout.decode("utf-8", "replace").strip()


def reject_stale_build(root, build, sources):
    working = read_working_web(root)
    if working.keys() != sources.keys():
        raise PackagingError("The tracked web files differ from the release commit")
    for name, committed in sources.items():
        built = build / "Web" / name
        if not built.is_file():
            raise PackagingError(f"Stale build: Web/{name} is missing")
        checkout = working[name]
        # Windows checkouts may use CRLF, while Git stores the release source with LF.
        matches_commit = checkout == committed or (
            name.endswith(TEXT_SUFFIXES) and checkout.replace(b"\r\n", b"\n") == committed)
        if not matches_commit or built.read_bytes() != checkout:
            raise PackagingError(f"Stale web file web/{name}")


def write_zip(path, files, timestamp):
    date_time = time.gmtime(timestamp)[:6]
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for key in sorted(files):
            entry = zipfile.ZipInfo(PACKAGE_PREFIX + key, date_time)
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, files[key], compresslevel=9)
    with zipfile.ZipFile(path) as archive:
        if archive.testzip() or any(archive.read(PACKAGE_PREFIX + key) != data for key, data in files.items()):
            raise PackagingError("Archive verification failed")


def package_release(root, build, output, version):
    match = re.fullmatch(r"(\d+\.\d+\.\d+)\.(\d+)", version)
    if not match:
        raise PackagingError("Expected four numeric version components")
    product = f"{match[1]}-adaptive.{match[2]}"
    build = build.resolve()
    output = output.resolve()
    if output == build or build in output.parents:
        raise PackagingError("Place the release output outside the build directory")
    if git(root, "--no-optional-locks", "status", "--porcelain", "--untracked-files=all"):
        raise PackagingError("Commit or move local changes before packaging")
    esbuild = verify_esbuild()
    commit = git(root, "rev-parse", "HEAD").decode().strip()
    tracked = git(root, "ls-tree", "-r", "--name-only", "-z", commit).decode("utf-8").split("\0")
    if any(name.lower().endswith("trusted-peers.txt") for name in tracked):
        raise PackagingError("Viewer credentials must stay out of version control")
    sources = read_committed_web(root, commit)
    actual = read_product_version(build)
    if actual != product:
        raise PackagingError(f"Build version {actual!r} does not match {product!r}")
    reject_stale_build(root, build, sources)

    files = {name: (build / name).read_bytes() for name in ("TailRemote.exe", "tailremote.com")}
    for name, data in add_gzip_sidecars(bundle_web(sources, esbuild)).items():
        files[f"Web/{name}"] = data
    for name in ("LICENSE", "THIRD_PARTY_LICENSES.md", "ADAPTIVE.md", "scripts/Update-Adaptive.ps1"):
        files[Path(name).name] = git(root, "show", f"{commit}:{name}")
    files["trusted-peers.txt"] = (
        b"# Tailscale addresses of trusted VIEWERS only. One exact address per line.\r\n"
        b"# An empty list denies remote tailnet access. See ADAPTIVE.md for setup.\r\n"
    )
    files["Source.zip"] = git(root, "archive", "--format=zip", "--prefix=" + PACKAGE_PREFIX, commit)
    files["BUILD.txt"] = (
        f"TailRemote Adaptive {product}\r\nWindows x64, unsigned portable build\r\n"
        f"Source commit {commit}\r\n"
    ).encode()

    if len(files) > 256 or sum(map(len, files.values())) > 128 * 1024 * 1024:
        raise PackagingError("Release exceeds the Windows updater's archive limits")
    timestamp = int(git(root, "show", "-s", "--format=%ct", commit).decode().strip())
    output.mkdir(parents=True, exist_ok=True)
    package = output / f"TailRemote-Adaptive-{version}-win64.zip"
    checksum = package.with_suffix(".sha256")
    if package.exists() or checksum.exists():
        raise PackagingError(f"{package} or its checksum already exists")
    with tempfile.TemporaryDirectory(prefix=".adaptive-", dir=output) as directory:
        partial = Path(directory) / package.name
        write_zip(partial, files, timestamp)
        line = f"{hashlib.sha256(partial.read_bytes()).hexdigest()}  {package.name}\n"
        partial_checksum = partial.with_suffix(".sha256")
        partial_checksum.write_bytes(line.encode("ascii"))
        # On Windows rename publishes the archive without overwriting an existing release.
        partial.rename(package)
        try:
            partial_checksum.rename(checksum)
        except OSError:
            package.unlink()
            raise
    return line


def main():
    root = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build", nargs="?", type=Path, help="Release directory from windows/build.ps1")
    parser.add_argument("output", nargs="?", type=Path)
    parser.add_argument("version", nargs="?", help="e.g. 2.1.0.4")
    parser.add_argument("--stage-web", type=Path, metavar="DIR",
                        help="Write the bundled viewer from the tracked working-tree web files to a new or empty DIR")
    args = parser.parse_args()
    positional = (args.build, args.output, args.version)
    if (args.stage_web and any(positional)) or (not args.stage_web and not all(positional)):
        parser.error("Use either --stage-web DIR or: build output version")
    try:
        if args.stage_web:
            files = stage_web(root, args.stage_web, verify_esbuild())
            for name in sorted(files):
                print(f"{len(files[name]):>8}  {name}")
        else:
            print(package_release(root, args.build, args.output, args.version), end="")
    except (OSError, PackagingError, subprocess.SubprocessError) as error:
        sys.exit(f"error: {error}")


if __name__ == "__main__":
    main()
