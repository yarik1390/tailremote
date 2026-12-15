#pragma once
#include <functional>
#include <string>

namespace tv::updater {

// Only the optional virtual display driver uses the upstream manifest.
inline constexpr const wchar_t* kManifestUrl = L"https://updates.tailremote.com/latest.json";

struct UpdateInfo {
    std::string version, filename, url, sha256;
    bool isSetup = false;
};

struct CheckResult {
    bool ok = false;
    bool updateAvailable = false;
    std::string currentVersion;
    std::string error;
    UpdateInfo info;
};

enum class ApplyStage { Downloading, Verifying };
struct ApplyResult {
    bool ok = false;
    std::string error;
    std::wstring folder;
};

std::string currentVersion();
CheckResult checkForUpdates();
CheckResult selectRelease(const std::string& body, const std::string& current, bool installed);
ApplyResult downloadVerified(const UpdateInfo& info,
                             const std::function<void(ApplyStage, double)>& progress);
std::string computeFileSha256(const std::wstring& filePath);
bool isAuthenticodeSigned(const std::wstring& filePath);

} // namespace tv::updater
