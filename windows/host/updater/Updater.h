#pragma once
#include <functional>
#include <string>

namespace tv::updater {

// Only the optional virtual display driver uses the upstream manifest.
inline constexpr const wchar_t* kManifestUrl = L"https://updates.tailremote.com/latest.json";

struct UpdateInfo {
    std::string version, filename, url, sha256;
    bool isSetup = false;
    std::string notes; // Optional GitHub release text for the native confirmation dialog.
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

struct SignerIdentity {
    std::wstring organization;
    std::wstring commonName;
    std::wstring displayName;
};

// Returns the raw WinVerifyTrust status for a file (ERROR_SUCCESS on valid signature).
long verifyAuthenticodeSignature(const std::wstring& filePath);

// Checks whether a PE file has a valid Authenticode signature via WinVerifyTrust.
bool isAuthenticodeSigned(const std::wstring& filePath);

// Extracts the Authenticode signer subject fields from a signed PE file.
SignerIdentity queryAuthenticodeSigner(const std::wstring& filePath);

// Returns true if the candidate signer matches an official release publisher or the installed binary's signer.
bool isTrustedUpdatePublisher(const SignerIdentity& candidate, const SignerIdentity& installedSelf);

// Returns true if the path has an executable payload extension (.exe, .com, .dll).
bool isExecutablePayloadPath(const std::wstring& filePath);

// Verifies WinVerifyTrust signature and publisher pinning for an update binary.
bool verifyTrustedUpdateBinary(const std::wstring& filePath, const SignerIdentity& installedSelf);

} // namespace tv::updater
