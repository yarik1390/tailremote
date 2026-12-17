"""Build the interactive Windows service upgrade from the Adaptive portable ZIP."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("archive", type=Path)
parser.add_argument("--private-migration", nargs=3, metavar=("MACHINE", "ORIGINAL_SHA256", "PEER_FILE"),
                    help="Local only. Never publish or distribute a migration executable.")
args = parser.parse_args()
archive = args.archive.resolve()
match = re.fullmatch(r"TailRemote-Adaptive-(\d+\.\d+\.\d+)\.(\d+)-win64\.zip", archive.name, re.ASCII)
if not match:
    parser.error("Expected the Adaptive Windows archive")
version = f"{match[1]}.{match[2]}"
product = f"{match[1]}-adaptive.{match[2]}"
digest = hashlib.sha256(archive.read_bytes()).hexdigest()
expected = f"{digest}  {archive.name}".encode("ascii")
try:
    with archive.with_suffix(".sha256").open("rb") as checksum:
        line = checksum.read(len(expected) + 3)
except OSError:
    parser.error("Archive digest mismatch. Check the matching .sha256 file.")
if line not in (expected, expected + b"\n", expected + b"\r\n"):
    parser.error("Archive digest mismatch")
compiler = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
machine = original = ""
resources = []
suffix = "-Setup.exe"
if args.private_migration:
    machine, original, peer_file = args.private_migration
    if not re.fullmatch(r"[a-zA-Z0-9-]{1,15}", machine) or not re.fullmatch(r"[0-9a-f]{64}", original):
        parser.error("Invalid machine or original digest")
    peers = Path(peer_file).resolve()
    if not 0 < peers.stat().st_size <= 8192:
        parser.error("Invalid viewer list size")
    resources.append(f"/resource:{peers},migration")
    suffix = f"-{machine}-PRIVATE.exe"

output = archive.with_name(archive.stem + suffix)
output_checksum = output.with_suffix(".sha256")
if os.path.lexists(output) or os.path.lexists(output_checksum):
    parser.error("Output or its checksum already exists")
with tempfile.TemporaryDirectory() as d:
    source = Path(d) / "Package.cs"
    source.write_text(f'''using System.Reflection;
[assembly: AssemblyTitle("TailRemote Adaptive Setup")]
[assembly: AssemblyProduct("TailRemote Adaptive")]
[assembly: AssemblyFileVersion("{version}")]
[assembly: AssemblyInformationalVersion("{product}")]

internal static class Package {{
    public const string Product = "{product}";
    public const string Digest = "{digest}";
    public const string Machine = "{machine}";
    public const string Original = "{original}";
}}''', encoding="ascii")
    exe = Path(d) / output.name
    subprocess.run([compiler, "/nologo", "/target:winexe", "/platform:x64", "/optimize+",
                    "/r:System.IO.Compression.dll", "/r:System.IO.Compression.FileSystem.dll",
                    "/r:System.ServiceProcess.dll", "/r:System.Web.Extensions.dll",
                    f"/resource:{archive},payload", *resources, f"/out:{exe}",
                    f"/win32manifest:{root / 'windows/installer/app.manifest'}",
                    f"/win32icon:{root / 'windows/Packaging/TailRemote.ico'}",
                    source, root / "windows/installer/AdaptiveSetup.cs"], check=True)
    test = subprocess.run([exe, "--self-test"], capture_output=True, timeout=60)
    if test.returncode:
        detail = test.stderr.decode("utf-8", "replace").strip()
        parser.error(f"Setup self-test failed ({test.returncode}): {detail}")
    data = exe.read_bytes()
    line = hashlib.sha256(data).hexdigest() + "  " + output.name + "\n"
    # As in package-adaptive.py, publish complete files on the same volume.
    # On Windows rename fails if a concurrent build has taken either name.
    with tempfile.TemporaryDirectory(prefix=".adaptive-", dir=output.parent) as stage:
        partial = Path(stage) / output.name
        partial_checksum = Path(stage) / output_checksum.name
        partial.write_bytes(data)
        partial_checksum.write_bytes(line.encode("ascii"))
        partial.rename(output)
        try:
            partial_checksum.rename(output_checksum)
        except OSError:
            output.unlink()
            raise
print(line, end="")
