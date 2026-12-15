"""Package a clean, committed Windows x64 build. Never bundle local settings."""
import argparse
import gzip
import hashlib
import io
from pathlib import Path
import re
import subprocess
import zipfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("build", type=Path, help="Release directory from windows/build.ps1")
parser.add_argument("output", type=Path)
parser.add_argument("version", help="e.g. 2.1.0.4")
args = parser.parse_args()
match = re.fullmatch(r"(\d+\.\d+\.\d+)\.(\d+)", args.version)
if not match:
    parser.error("Expected four numeric version components")
product = f"{match[1]}-adaptive.{match[2]}"


def git(*command):
    return subprocess.check_output(["git", *command], cwd=root)


if git("status", "--porcelain"):
    parser.error("Commit or move local changes before packaging")
commit = git("rev-parse", "HEAD").decode().strip()
prefix = "TailRemote-Adaptive/"
source = git("archive", "--format=zip", "--prefix=" + prefix, commit)
actual = subprocess.check_output([
    "powershell.exe", "-NoProfile", "-Command",
    "(Get-Item -LiteralPath 'TailRemote.exe').VersionInfo.ProductVersion"
], cwd=args.build, text=True).strip()
if actual != product:
    parser.error(f"Build version {actual!r} does not match {product!r}")
files = {name: (args.build / name).read_bytes() for name in ("TailRemote.exe", "tailremote.com")}
with zipfile.ZipFile(io.BytesIO(source)) as archive:
    for name in archive.namelist():
        relative = name[len(prefix):]
        if relative.lower().endswith("trusted-peers.txt"):
            parser.error("Viewer credentials must stay out of version control")
        if relative.startswith("web/") and not name.endswith("/"):
            target = "Web/" + relative[4:]
            data = (args.build / target).read_bytes()
            if data != (root / relative).read_bytes():
                parser.error(f"Stale web file {relative}")
            files[target] = data
            if target.endswith((".js", ".css")):
                compressed = gzip.compress(data, compresslevel=9, mtime=0)
                if len(compressed) < len(data):
                    digest = hashlib.sha256(data).hexdigest()
                    files[f"{target}.{digest}.gz"] = compressed

for name in ("LICENSE", "THIRD_PARTY_LICENSES.md", "ADAPTIVE.md"):
    files[name] = (root / name).read_bytes()
files["Update-Adaptive.ps1"] = (root / "scripts/Update-Adaptive.ps1").read_bytes()
files["trusted-peers.txt"] = (
    b"# Tailscale addresses of trusted VIEWERS only. One exact address per line.\r\n"
    b"# An empty list denies remote tailnet access. See ADAPTIVE.md for setup.\r\n"
)
files["Source.zip"] = source
files["BUILD.txt"] = (
    f"TailRemote Adaptive {product}\r\nWindows x64, unsigned portable build\r\n"
    f"Source commit {commit}\r\n"
).encode()
args.output.mkdir(parents=True, exist_ok=True)
package = args.output / f"TailRemote-Adaptive-{args.version}-win64.zip"
with zipfile.ZipFile(package, "x", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
    for key, data in files.items():
        archive.writestr(prefix + key, data)
with zipfile.ZipFile(package) as archive:
    if archive.testzip() or any(archive.read(prefix + key) != data for key, data in files.items()):
        raise RuntimeError("Archive verification failed")
digest = hashlib.sha256(package.read_bytes()).hexdigest()
line = f"{digest}  {package.name}\n"
package.with_suffix(".sha256").write_text(line, encoding="ascii")
print(line, end="")
