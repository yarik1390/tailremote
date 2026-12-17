"""Tests for scripts/package-adaptive.py using isolated temporary Git repositories.

Set ESBUILD_PATH to the pinned esbuild executable and run python tests/package_adaptive.py.
"""
from contextlib import contextmanager
import gzip
import hashlib
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

REPO = Path(__file__).resolve().parents[1]
CSC = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
VERSION = "2.1.0.10"
PREFIX = "TailRemote-Adaptive/"

spec = importlib.util.spec_from_file_location("package_adaptive", REPO / "scripts/package-adaptive.py")
package_adaptive = importlib.util.module_from_spec(spec)
spec.loader.exec_module(package_adaptive)
PackagingError = package_adaptive.PackagingError

INDEX_HTML = """<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <link rel="manifest" href="/viewer.webmanifest" />
    <link rel="icon" type="image/svg+xml" href="/icon.svg" />
    <link rel="apple-touch-icon" href="/icon-180.png" />
    <script>
      window.__bootstrap = "inline  bootstrap";
    </script>
    <link rel="stylesheet" href="/style.css" />
    <link rel="modulepreload" href="/app.js" />
    <link rel="modulepreload" href="/helper.js" />
    <link rel="modulepreload" href="/labels.js" />
    <script type="module" src="/app.js"></script>
  </head>
  <body><img src="/icon.svg" alt="" /></body>
</html>
"""
APP_JS = """import { greet } from './helper.js';
import { labels } from './labels.js';
// removed by the minifier
const title = greet(labels.label_1) ?? 'fallback';
document.title = title;
"""
HELPER_JS = "export function greet(value) {\n  return 'Viewer ' + value;\n}\n"
LABELS_JS = "export const labels = {\n" + "".join(
    f"  label_{n}: 'Remote desktop label number {n} with shared words',\n" for n in range(200)) + "};\n"
STYLE_CSS = "".join(f".rule-{n} {{ margin: 0px; color: #ffffff; padding: {n}px 4px; }}\n" for n in range(200))
MANIFEST = '{"id": "/", "icons": [{"src": "/icon.svg"}, {"src": "/icon-180.png"}]}\n'
WEB_FILES = {
    "index.html": INDEX_HTML, "app.js": APP_JS, "helper.js": HELPER_JS, "labels.js": LABELS_JS,
    "style.css": STYLE_CSS, "viewer.webmanifest": MANIFEST, "icon.svg": "<svg/>\n",
    "unused.js": "export const unused = 1;\n", "notes.txt": "not served\n",
}
RELEASE_FILES = {"LICENSE": "license\n", "THIRD_PARTY_LICENSES.md": "third party\n", "ADAPTIVE.md": "docs\n"}
GIT_ENVIRONMENT = {
    "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "test@example.invalid", "GIT_AUTHOR_DATE": "2026-01-02T03:04:05Z",
    "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "test@example.invalid", "GIT_COMMITTER_DATE": "2026-01-02T03:04:05Z",
}


def git(root, *command):
    result = subprocess.run(["git", *command], cwd=root, check=True, capture_output=True,
                            env={**os.environ, **GIT_ENVIRONMENT})
    return result.stdout.decode()


def compile_executable(path, source):
    source_file = path.with_suffix(".cs")
    source_file.write_text(source, encoding="ascii")
    subprocess.run([CSC, "/nologo", "/target:exe", f"/out:{path}", source_file], check=True, capture_output=True)


def tree_digest(root):
    return {str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in sorted(root.rglob("*")) if path.is_file() and ".git" not in path.parts}


@contextmanager
def esbuild_path(value):
    previous = os.environ.get("ESBUILD_PATH")
    os.environ["ESBUILD_PATH"] = str(value)
    try:
        yield
    finally:
        if previous is None:
            os.environ.pop("ESBUILD_PATH", None)
        else:
            os.environ["ESBUILD_PATH"] = previous


class SetupInputTests(unittest.TestCase):
    """Reject ambiguous inputs before compiling or running an installer."""
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="setup-input-")
        self.addCleanup(folder.cleanup)
        self.archive = Path(folder.name) / f"TailRemote-Adaptive-{VERSION}-win64.zip"
        self.archive.write_bytes(b"fixture")
        self.digest = hashlib.sha256(self.archive.read_bytes()).hexdigest()
        self.checksum = self.archive.with_suffix(".sha256")
        self.checksum.write_text(f"{self.digest}  {self.archive.name}\n", encoding="ascii")
        self.setup = self.archive.with_name(self.archive.stem + "-Setup.exe")

    def assert_rejected(self, reason):
        before = tree_digest(self.archive.parent)
        result = subprocess.run([sys.executable, REPO / "scripts/package-service.py", self.archive],
                                capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn(reason, result.stderr)
        self.assertEqual(tree_digest(self.archive.parent), before)

    def test_setup_requires_one_checksum_for_the_named_archive(self):
        for line in ("", "0" * 64 + "  " + self.archive.name, self.digest,
                     self.digest + "  another.zip", self.digest + "  " + self.archive.name + "\nextra"):
            with self.subTest(line=line):
                self.checksum.write_text(line, encoding="ascii")
                self.assert_rejected("Archive digest mismatch")
        self.checksum.unlink()
        self.assert_rejected("Archive digest mismatch")

    def test_setup_preserves_existing_executable_or_checksum(self):
        for existing in (self.setup, self.setup.with_suffix(".sha256")):
            with self.subTest(existing=existing.name):
                existing.write_bytes(b"previous release")
                self.assert_rejected("already exists")
                existing.unlink()


class PackageAdaptiveTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        package_adaptive.verify_esbuild()
        shared = tempfile.TemporaryDirectory(prefix="package-adaptive-shared-")
        cls.addClassCleanup(shared.cleanup)
        cls.shared = Path(shared.name)
        compile_executable(cls.shared / "TailRemote.exe", """
using System.Reflection;
[assembly: AssemblyInformationalVersion("2.1.0-adaptive.10")]
class Program { static void Main() {} }
""")

    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="package-adaptive-")
        self.addCleanup(directory.cleanup)
        self.temp = Path(directory.name)
        self.root = self.temp / "repo"
        self.output = self.temp / "dist"

    def make_repo(self, web_overrides=None, extra_files=None):
        web = {**WEB_FILES, **(web_overrides or {})}
        files = {f"web/{name}": text for name, text in web.items() if text is not None}
        files.update(RELEASE_FILES)
        files.update(extra_files or {})
        for name, text in files.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(text.encode("utf-8") if isinstance(text, str) else text)
        scripts = self.root / "scripts"
        scripts.mkdir()
        shutil.copy(REPO / "scripts/Update-Adaptive.ps1", scripts / "Update-Adaptive.ps1")
        (self.root / "web/icon-180.png").write_bytes(bytes(range(256)) * 4)
        git(self.root, "init", "-q")
        git(self.root, "config", "core.autocrlf", "false")
        git(self.root, "add", "-A")
        git(self.root, "commit", "-q", "-m", "fixture")

    def make_build(self):
        self.build = self.temp / "build"
        shutil.copytree(self.root / "web", self.build / "Web")
        shutil.copy(self.shared / "TailRemote.exe", self.build / "TailRemote.exe")
        (self.build / "tailremote.com").write_bytes(b"cli")

    def package(self, version=VERSION):
        return package_adaptive.package_release(self.root, self.build, self.output, version)

    def make_release(self):
        self.make_repo()
        self.make_build()
        self.package()
        return self.output / f"TailRemote-Adaptive-{VERSION}-win64.zip"

    def read_zip(self, path):
        with zipfile.ZipFile(path) as archive:
            return {name[len(PREFIX):]: archive.read(name) for name in archive.namelist()}

    def test_release_contains_only_bundled_assets_with_final_byte_sidecars(self):
        entries = self.read_zip(self.make_release())
        web = {name[4:]: data for name, data in entries.items() if name.startswith("Web/")}
        sidecars = {name for name in web if name.endswith(".gz")}
        self.assertEqual(
            set(web) - sidecars,
            {"index.html", "app.js", "style.css", "viewer.webmanifest", "icon.svg", "icon-180.png"})
        self.assertEqual(len(sidecars), 2)
        for sidecar in sidecars:
            final_name, digest, _ = sidecar.rsplit(".", 2)
            self.assertEqual(digest, hashlib.sha256(web[final_name]).hexdigest())
            self.assertEqual(gzip.decompress(web[sidecar]), web[final_name])
        self.assertIn(b"Remote desktop label number 199", web["app.js"])
        self.assertNotIn(b"removed by the minifier", web["app.js"])
        self.assertNotIn(b"./helper.js", web["app.js"])
        self.assertNotIn(b"margin: 0px", web["style.css"])
        self.assertEqual(web["viewer.webmanifest"], MANIFEST.encode())
        self.assertEqual(web["icon-180.png"], bytes(range(256)) * 4)

    def test_html_keeps_inline_bootstrap_and_drops_only_bundled_preloads(self):
        entries = self.read_zip(self.make_release())
        html = entries["Web/index.html"].decode()
        self.assertEqual(html, INDEX_HTML.replace(
            '    <link rel="modulepreload" href="/helper.js" />\n'
            '    <link rel="modulepreload" href="/labels.js" />\n', ""))
        self.assertIn("<script>\n      window.__bootstrap = \"inline  bootstrap\";\n    </script>", html)

    def test_build_is_deterministic_and_leaves_inputs_untouched(self):
        self.make_repo()
        self.make_build()
        before = (tree_digest(self.root), tree_digest(self.build), git(self.root, "status", "--porcelain"))
        self.output = self.temp / "first"
        self.package()
        self.output = self.temp / "second"
        self.package()
        after = (tree_digest(self.root), tree_digest(self.build), git(self.root, "status", "--porcelain"))
        self.assertEqual(before, after)
        name = f"TailRemote-Adaptive-{VERSION}-win64.zip"
        self.assertEqual((self.temp / "first" / name).read_bytes(), (self.temp / "second" / name).read_bytes())
        self.assertEqual(sorted(path.name for path in (self.temp / "first").iterdir()),
                         sorted((name, Path(name).with_suffix(".sha256").name)))
        with self.assertRaisesRegex(PackagingError, "already exists"):
            self.package()

    def test_stale_build_dirty_tree_credentials_and_version_are_rejected(self):
        self.make_repo()
        self.make_build()
        (self.build / "Web/app.js").write_text("stale\n")
        with self.assertRaisesRegex(PackagingError, "Stale web file"):
            self.package()
        shutil.copy(self.root / "web/app.js", self.build / "Web/app.js")
        with self.assertRaisesRegex(PackagingError, "Build version"):
            self.package("2.1.0.11")
        (self.root / "web/app.js").write_text("dirty\n")
        with self.assertRaisesRegex(PackagingError, "local changes"):
            self.package()
        self.assertFalse(self.output.exists() and any(self.output.iterdir()))

    def test_tracked_viewer_credentials_are_rejected(self):
        self.make_repo(extra_files={"windows/trusted-peers.txt": "100.64.0.1\n"})
        self.make_build()
        with self.assertRaisesRegex(PackagingError, "credentials"):
            self.package()

    def test_bundler_failure_has_no_fallback_or_partial_output(self):
        self.make_repo({"helper.js": "export function greet( {\n"})
        self.make_build()
        with self.assertRaisesRegex(PackagingError, r"esbuild\.exe failed"):
            self.package()
        self.assertEqual(list(self.output.glob("*")) if self.output.exists() else [], [])

    def test_dangling_or_external_references_are_rejected(self):
        for description, name, text in (
            ("icon", "index.html", INDEX_HTML.replace("/icon-180.png", "/missing.png")),
            ("preload", "index.html", INDEX_HTML.replace("/labels.js", "/gone.js")),
            ("entry script", "index.html", INDEX_HTML.replace('src="/app.js"', 'src="/helper.js"')),
            ("import", "app.js", "import './absent.js';\n"),
            ("external import", "app.js", "import 'https://example.invalid/fixture.js';\n"),
            ("external CSS", "style.css", "body { background: url(https://example.invalid/fixture.png); }\n"),
        ):
            with self.subTest(reference=description):
                sources = {key: value.encode() for key, value in WEB_FILES.items()}
                sources["icon-180.png"] = b"png"
                sources[name] = text.encode()
                with self.assertRaises(PackagingError):
                    package_adaptive.bundle_web(sources, package_adaptive.verify_esbuild())

    def test_esbuild_must_be_the_pinned_binary(self):
        with esbuild_path(""):
            with self.assertRaisesRegex(PackagingError, "Set ESBUILD_PATH"):
                package_adaptive.verify_esbuild()
        impostor = self.temp / "esbuild.exe"
        compile_executable(impostor, 'class P { static void Main() { System.Console.WriteLine("0.0.1"); } }')
        with esbuild_path(impostor):
            with self.assertRaisesRegex(PackagingError, "pinned"):
                package_adaptive.verify_esbuild()
            digest = hashlib.sha256(impostor.read_bytes()).hexdigest()
            with mock.patch.object(package_adaptive, "ESBUILD_SHA256", digest):
                with self.assertRaisesRegex(PackagingError, "Expected esbuild 0.28.2"):
                    package_adaptive.verify_esbuild()

    def test_preview_uses_working_tree_without_touching_sources(self):
        self.make_repo()
        (self.root / "web/app.js").write_text(APP_JS + "document.title += 'preview-only-marker';\n")
        (self.root / "web/untracked.js").write_text("invalid javascript!\n")
        (self.root / "web/index.html").write_bytes(INDEX_HTML.replace("\n", "\r\n").encode())
        before = tree_digest(self.root)
        preview = self.temp / "preview"
        files = package_adaptive.stage_web(self.root, preview, package_adaptive.verify_esbuild())
        self.assertIn(b"preview-only-marker", (preview / "app.js").read_bytes())
        self.assertIn(b'<script>\r\n      window.__bootstrap = "inline  bootstrap";\r\n    </script>',
                      (preview / "index.html").read_bytes())
        self.assertNotIn("untracked.js", files)
        self.assertEqual({path.name for path in preview.iterdir()}, set(files))
        self.assertEqual(tree_digest(self.root), before)
        with self.assertRaisesRegex(PackagingError, "new or empty"):
            package_adaptive.stage_web(self.root, preview, package_adaptive.verify_esbuild())
        with self.assertRaisesRegex(PackagingError, "outside"):
            package_adaptive.stage_web(self.root, self.root / "web/out", package_adaptive.verify_esbuild())

    def test_setup_refuses_invalid_release_contents_even_with_a_matching_checksum(self):
        package = self.make_release()
        original = self.read_zip(package)
        script_gzip = next(name for name in original if name.startswith("Web/app.js.") and name.endswith(".gz"))
        wrong_name = "Web/style.css." + "0" * 64 + ".gz"
        previous = self.temp / "older.exe"
        compile_executable(previous, """
using System.Reflection;
[assembly: AssemblyInformationalVersion("2.1.0-adaptive.9")]
class Program { static void Main() {} }
""")
        for name, value, reason in (
            ("TailRemote.exe", previous.read_bytes(), "Wrong application version"),
            ("trusted-peers.txt", b"# Test only\n100.64.0.1\n", "empty trusted viewer list"),
            ("BUILD.txt", b"TailRemote Adaptive 2.1.0-adaptive.9\n", "versions do not match"),
            ("Web/style.css", None, "incomplete"),
            ("Web/app.js", b"", "Unexpected file"),
            ("tailremote.com", b"", "Unexpected file"),
            ("BUILD.txt", original["BUILD.txt"] + b" " * 8192, "metadata size"),
            ("Source.zip", None, "incomplete"),
            ("Web/extra.txt", b"unexpected asset", "Unexpected file"),
            ("Web/APP.js", b"duplicate", "Unexpected file"),
            ("Web/app.js", b"changed", "Compressed viewer file"),
            (script_gzip, gzip.compress(b"z" * len(original["Web/app.js"])), "Compressed viewer file"),
            (script_gzip, gzip.compress(original["Web/app.js"] + b"!"), "Compressed viewer file"),
            (script_gzip, b"broken gzip", "Compressed viewer file"),
            (wrong_name, gzip.compress(original["Web/style.css"]), "Compressed viewer file"),
            ("Web/missing.js." + "1" * 64 + ".gz", gzip.compress(b"missing"), "Compressed viewer file"),
            ("Web/", b"", "Unexpected file"),
            ("Web\\extra.css", b"", "Unexpected file"),
            ("local-settings.json", b"{}", "Unexpected file"),
        ):
            with self.subTest(entry=name), tempfile.TemporaryDirectory(dir=self.temp) as folder:
                damaged = Path(folder) / package.name
                installer = damaged.with_name(damaged.stem + "-Setup.exe")
                entries = dict(original)
                if value is None:
                    del entries[name]
                else:
                    entries[name] = value
                # Set the ZIP field directly so Windows does not normalize the
                # deliberately malformed backslash before Setup inspects it.
                with zipfile.ZipFile(damaged, "x") as archive:
                    for entry, content in entries.items():
                        info = zipfile.ZipInfo()
                        info.filename = PREFIX + entry
                        archive.writestr(info, content)
                if "\\" in name:
                    self.assertIn((PREFIX + name).encode("ascii"), damaged.read_bytes())
                digest = hashlib.sha256(damaged.read_bytes()).hexdigest()
                damaged.with_suffix(".sha256").write_text(f"{digest}  {package.name}\n", encoding="ascii")
                # The builder runs only the isolated --self-test. Never contact an installed host.
                setup = subprocess.run([sys.executable, REPO / "scripts/package-service.py", damaged],
                                       capture_output=True, text=True, timeout=90)
                self.assertNotEqual(setup.returncode, 0)
                self.assertIn("Setup self-test failed", setup.stderr)
                self.assertIn(reason, setup.stderr)
                self.assertFalse(installer.exists())
                self.assertFalse(installer.with_suffix(".sha256").exists())

    def test_current_repository_viewer_can_be_staged(self):
        preview = self.temp / "real-preview"
        files = package_adaptive.stage_web(REPO, preview, package_adaptive.verify_esbuild())
        html = (preview / "index.html").read_bytes()
        original = (REPO / "web/index.html").read_bytes()
        self.assertEqual(html.split(b"<script>", 1)[1].split(b"</script>", 1)[0],
                         original.split(b"<script>", 1)[1].split(b"</script>", 1)[0])
        self.assertEqual(html.count(b"modulepreload"), 1)
        self.assertEqual([name for name in files if name.endswith(".js")], ["app.js"])

    def test_updater_and_service_installer_accept_the_zip(self):
        package = self.make_release()
        digest = "sha256:" + hashlib.sha256(package.read_bytes()).hexdigest()
        old = self.temp / "TailRemote-Adaptive-2.1.0.3"
        old.mkdir()
        shutil.copy(REPO / "scripts/Update-Adaptive.ps1", old / "Update-Adaptive.ps1")
        (old / "BUILD.txt").write_text("TailRemote Adaptive 2.1.0-adaptive.3")
        url = f"https://github.com/yarik1390/tailremote/releases/download/adaptive-{VERSION}/{package.name}"
        harness = self.temp / "harness.ps1"
        harness.write_text(f"""
$ErrorActionPreference = 'Stop'
$digest = '{digest}'
$zip = '{package}'
function Invoke-RestMethod($Uri, $Headers, $TimeoutSec) {{
    @(@{{draft=$false; tag_name='adaptive-{VERSION}'; assets=@(@{{name='{package.name}'; digest=$digest; browser_download_url='{url}'}})}})
}}
function Invoke-WebRequest($Uri, $OutFile, $TimeoutSec, [switch]$UseBasicParsing) {{
    Copy-Item -LiteralPath $zip -Destination $OutFile
}}
& '{old / "Update-Adaptive.ps1"}' -Stage
""", encoding="utf-8")
        update = subprocess.run(["pwsh", "-NoProfile", "-File", harness],
                                capture_output=True, text=True)
        self.assertEqual(update.returncode, 0, update.stdout + update.stderr)
        staged = self.temp / f"TailRemote-Adaptive-{VERSION}"
        entries = self.read_zip(package)
        for name, data in entries.items():
            if name.startswith("Web/"):
                self.assertEqual((staged / name).read_bytes(), data)
        setup = subprocess.run([sys.executable, REPO / "scripts/package-service.py", package],
                               capture_output=True, text=True)
        self.assertEqual(setup.returncode, 0, setup.stdout + setup.stderr)
        installer = self.output / f"TailRemote-Adaptive-{VERSION}-win64-Setup.exe"
        self.assertTrue(installer.is_file())
        expected = hashlib.sha256(installer.read_bytes()).hexdigest() + "  " + installer.name + "\n"
        self.assertEqual(installer.with_suffix(".sha256").read_text(encoding="ascii"), expected)
        # Extra arguments must never fall through to the interactive upgrade.
        bad_args = subprocess.run([installer, "--self-test", "--check"], capture_output=True, timeout=15)
        self.assertEqual(bad_args.returncode, 2)
        self.assertIn(b"Open Setup without arguments", bad_args.stderr)
        info = subprocess.run([
            "pwsh", "-NoProfile", "-Command",
            f"$v = (Get-Item -LiteralPath '{installer.name}').VersionInfo; "
            "$v.FileDescription; $v.ProductName; $v.FileVersion; $v.ProductVersion"
        ], cwd=self.output, check=True, capture_output=True, text=True)
        major, preview = VERSION.rsplit(".", 1)
        self.assertEqual(info.stdout.splitlines(), [
            "TailRemote Adaptive Setup", "TailRemote Adaptive", VERSION, f"{major}-adaptive.{preview}"
        ])


if __name__ == "__main__":
    unittest.main(verbosity=2)
