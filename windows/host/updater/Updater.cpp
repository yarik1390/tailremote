#include "Updater.h"
#include "HttpClient.h"
#include "Json.h"
#include "WinFs.h"
#include <array>
#include <charconv>
#include <optional>
#include <string_view>
#include <utility>

namespace tv::updater {
namespace {
constexpr wchar_t releases[] = L"https://api.github.com/repos/yarik1390/tailremote/releases?per_page=100";
constexpr char downloads[] = "https://github.com/yarik1390/tailremote/releases/download/";
using Version = std::array<unsigned, 4>;

std::optional<Version> parse(std::string_view text, bool product) {
    Version version{};
    for (size_t i = 0; i < version.size(); ++i) {
        const auto first = text.data();
        if (text.empty()) return {};
        auto [end, error] = std::from_chars(first, first + text.size(), version[i]);
        if (error != std::errc{} || (end - first > 1 && *first == '0')) return {};
        text.remove_prefix(end - first);
        if (i == 3) break;
        std::string_view sep = product && i == 2 ? "-adaptive." : ".";
        if (!text.starts_with(sep)) return {};
        text.remove_prefix(sep.size());
    }
    if (!text.empty()) return {};
    return version;
}

// Prefer the Windows service installer only for an existing service installation.
bool installedService() {
    wchar_t exe[MAX_PATH]{}, pf[MAX_PATH]{};
    const DWORD n = GetModuleFileNameW(nullptr, exe, MAX_PATH);
    const DWORD m = GetEnvironmentVariableW(L"ProgramFiles", pf, MAX_PATH);
    return n && n < MAX_PATH && m && m < MAX_PATH &&
           _wcsicmp(exe, fs::join(pf, L"TailRemote\\TailRemote.exe").c_str()) == 0;
}
} // namespace

std::string currentVersion() { return TV_PRODUCT_VERSION; }

CheckResult selectRelease(const std::string& body, const std::string& current, bool installed) {
    CheckResult result;
    result.currentVersion = current;
    auto best = parse(current, true);
    if (!best) {
        result.error = "This build has no Adaptive preview version.";
        return result;
    }
    auto doc = JsonDoc::parse(body);
    auto list = doc.root();
    if (!list.isArray()) {
        result.error = "Invalid GitHub release list.";
        return result;
    }
    JsonVal selected;
    std::string version;
    bool malformed = false, duplicate = false;
    list.forEachArray([&](JsonVal release) {
        if (!release["draft"].isBool() || !release["tag_name"].isString()) {
            malformed = true;
            return;
        }
        auto tag = release.str("tag_name");
        if (release.boolean("draft") || !tag.starts_with("adaptive-")) return;
        auto number = tag.substr(9);
        auto candidate = parse(number, false);
        if (!candidate || *candidate < *best) return;
        if (*candidate == *best) {
            if (!version.empty()) duplicate = true;
            return;
        }
        duplicate = false;
        best = candidate;
        selected = release;
        version = number;
    });
    if (malformed) {
        result.error = "Incomplete GitHub release metadata.";
        return result;
    }
    if (duplicate) {
        result.error = "Ambiguous GitHub release metadata.";
        return result;
    }
    if (version.empty()) {
        result.ok = true;
        return result;
    }

    auto base = "TailRemote-Adaptive-" + version + "-win64";
    JsonVal zip, setup;
    unsigned zipCount = 0, setupCount = 0;
    selected["assets"].forEachArray([&](JsonVal asset) {
        const auto name = asset.str("name");
        if (name == base + ".zip") { zip = asset; ++zipCount; }
        if (name == base + "-Setup.exe") { setup = asset; ++setupCount; }
    });
    const bool useSetup = installed && setupCount;
    auto asset = useSetup ? setup : zip;
    const auto filename = base + (useSetup ? "-Setup.exe" : ".zip");
    const auto url = downloads + selected.str("tag_name") + "/" + filename;
    const auto digest = asset.str("digest");
    if ((useSetup ? setupCount : zipCount) != 1 || asset.str("browser_download_url") != url ||
        !digest.starts_with("sha256:") || digest.size() != 71 ||
        digest.find_first_not_of("0123456789abcdef", 7) != std::string::npos) {
        result.error = "Missing or unverifiable Windows download for Adaptive " + version + ".";
        return result;
    }
    version.replace(version.rfind('.'), 1, "-adaptive.");
    auto notes = selected.str("body");
    // Keep untrusted release text bounded and separate from the download instructions.
    if (notes.size() > 4096 || notes.find('\0') != std::string::npos) notes.clear();
    result.info = {version, filename, url, digest.substr(7), useSetup, std::move(notes)};
    result.ok = result.updateAvailable = true;
    return result;
}

CheckResult checkForUpdates() {
    std::string body, error;
    if (!http::getString(releases, body, error, L"TailRemote-Adaptive/1.0",
                         L"Accept: application/vnd.github+json\r\nCache-Control: no-cache\r\n")) {
        CheckResult result;
        result.currentVersion = currentVersion();
        result.error = "GitHub Releases: " + error;
        if (error == "HTTP 403" || error == "HTTP 429") result.error += ". Try again later.";
        return result;
    }
    return selectRelease(body, currentVersion(), installedService());
}
} // namespace tv::updater
