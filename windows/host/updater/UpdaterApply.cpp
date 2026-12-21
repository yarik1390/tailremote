#include "Updater.h"
#include "HttpClient.h"
#include "ProtectedFs.h"
#include <windows.h>
#include <bcrypt.h>
#include <wincrypt.h>
#include <softpub.h>
#include <wintrust.h>
#include <shlobj.h>
#include <vector>

namespace tv::updater {
namespace {
std::wstring trimWide(std::wstring_view s) {
    size_t start = 0;
    while (start < s.size() && (s[start] == L' ' || s[start] == L'\t' || s[start] == L'\r' || s[start] == L'\n')) {
        ++start;
    }
    size_t end = s.size();
    while (end > start && (s[end - 1] == L' ' || s[end - 1] == L'\t' || s[end - 1] == L'\r' || s[end - 1] == L'\n')) {
        --end;
    }
    return std::wstring(s.substr(start, end - start));
}

bool wideEqualsIgnoreCase(const std::wstring& a, const std::wstring& b) {
    return !a.empty() && !b.empty() && _wcsicmp(a.c_str(), b.c_str()) == 0;
}

std::wstring certNameString(PCCERT_CONTEXT cert, DWORD type, void* typePara) {
    if (!cert) return {};
    const DWORD len = CertGetNameStringW(cert, type, 0, typePara, nullptr, 0);
    if (len <= 1) return {};
    std::wstring out(len, L'\0');
    const DWORD written = CertGetNameStringW(cert, type, 0, typePara, out.data(), len);
    if (written <= 1) return {};
    out.resize(written - 1);
    return trimWide(out);
}
} // namespace

std::string computeFileSha256(const std::wstring& filePath) {
    HANDLE f = CreateFileW(filePath.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                           FILE_ATTRIBUTE_NORMAL | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (f == INVALID_HANDLE_VALUE) return {};

    BCRYPT_ALG_HANDLE hAlg = nullptr;
    BCRYPT_HASH_HANDLE hHash = nullptr;
    if (BCryptOpenAlgorithmProvider(&hAlg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) != 0) {
        CloseHandle(f);
        return {};
    }

    DWORD hashObjSize = 0, cbData = 0, hashLen = 0;
    bool ok = (BCryptGetProperty(hAlg, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&hashObjSize), sizeof(hashObjSize), &cbData, 0) == 0) &&
              (BCryptGetProperty(hAlg, BCRYPT_HASH_LENGTH, reinterpret_cast<PUCHAR>(&hashLen), sizeof(hashLen), &cbData, 0) == 0);
    std::vector<uint8_t> hashObj(hashObjSize);
    std::vector<uint8_t> digest(hashLen);

    if (ok && BCryptCreateHash(hAlg, &hHash, hashObj.data(), hashObjSize, nullptr, 0, 0) == 0) {
        char buf[65536];
        for (;;) {
            DWORD got = 0;
            if (!ReadFile(f, buf, sizeof(buf), &got, nullptr)) {
                ok = false;
                break;
            }
            if (got == 0) break;
            if (BCryptHashData(hHash, reinterpret_cast<PUCHAR>(buf), got, 0) != 0) {
                ok = false;
                break;
            }
        }
        if (ok) ok = (BCryptFinishHash(hHash, digest.data(), hashLen, 0) == 0);
    } else {
        ok = false;
    }
    CloseHandle(f);

    if (hHash) BCryptDestroyHash(hHash);
    if (hAlg) BCryptCloseAlgorithmProvider(hAlg, 0);
    if (!ok || digest.size() != 32) return {};

    static constexpr char hex[] = "0123456789abcdef";
    std::string out;
    out.reserve(64);
    for (uint8_t b : digest) {
        out.push_back(hex[b >> 4]);
        out.push_back(hex[b & 0x0f]);
    }
    return out;
}

long verifyAuthenticodeSignature(const std::wstring& filePath) {
    auto verifyWithFlags = [&](DWORD provFlags) -> LONG {
        WINTRUST_FILE_INFO fileInfo{};
        fileInfo.cbStruct = sizeof(fileInfo);
        fileInfo.pcwszFilePath = filePath.c_str();

        WINTRUST_DATA wt{};
        wt.cbStruct = sizeof(wt);
        wt.dwUIChoice = WTD_UI_NONE;
        wt.fdwRevocationChecks = WTD_REVOKE_NONE;
        wt.dwUnionChoice = WTD_CHOICE_FILE;
        wt.pFile = &fileInfo;
        wt.dwStateAction = WTD_STATEACTION_VERIFY;
        wt.dwProvFlags = provFlags;

        GUID action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
        LONG status = WinVerifyTrust(static_cast<HWND>(INVALID_HANDLE_VALUE), &action, &wt);

        wt.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrust(static_cast<HWND>(INVALID_HANDLE_VALUE), &action, &wt);
        return status;
    };

    // Verify signature without WTD_SAFER_FLAG; try cache-only first, then allow AIA/root retrieval.
    LONG status = verifyWithFlags(WTD_CACHE_ONLY_URL_RETRIEVAL);
    if (status == CERT_E_UNTRUSTEDROOT || status == CERT_E_CHAINING) {
        status = verifyWithFlags(0);
    }
    return status;
}

bool isAuthenticodeSigned(const std::wstring& filePath) {
    return verifyAuthenticodeSignature(filePath) == ERROR_SUCCESS;
}

SignerIdentity queryAuthenticodeSigner(const std::wstring& filePath) {
    SignerIdentity id;
    if (filePath.empty() || fs::isReparsePoint(filePath)) return id;

    HCERTSTORE hStore = nullptr;
    HCRYPTMSG hMsg = nullptr;
    if (!CryptQueryObject(CERT_QUERY_OBJECT_FILE, filePath.c_str(),
                          CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED,
                          CERT_QUERY_FORMAT_FLAG_BINARY, 0, nullptr, nullptr, nullptr,
                          &hStore, &hMsg, nullptr)) {
        return id;
    }

    DWORD signerInfoSize = 0;
    if (CryptMsgGetParam(hMsg, CMSG_SIGNER_INFO_PARAM, 0, nullptr, &signerInfoSize) &&
        signerInfoSize > 0 && signerInfoSize <= 1024 * 1024) {
        std::vector<uint8_t> buf(signerInfoSize);
        if (CryptMsgGetParam(hMsg, CMSG_SIGNER_INFO_PARAM, 0, buf.data(), &signerInfoSize)) {
            const auto* signerInfo = reinterpret_cast<const CMSG_SIGNER_INFO*>(buf.data());
            CERT_INFO certInfo{};
            certInfo.Issuer = signerInfo->Issuer;
            certInfo.SerialNumber = signerInfo->SerialNumber;
            PCCERT_CONTEXT cert = CertFindCertificateInStore(
                hStore, X509_ASN_ENCODING | PKCS_7_ASN_ENCODING, 0, CERT_FIND_SUBJECT_CERT, &certInfo, nullptr);
            if (cert) {
                id.organization = certNameString(cert, CERT_NAME_ATTR_TYPE, const_cast<char*>(szOID_ORGANIZATION_NAME));
                id.commonName = certNameString(cert, CERT_NAME_ATTR_TYPE, const_cast<char*>(szOID_COMMON_NAME));
                id.displayName = certNameString(cert, CERT_NAME_SIMPLE_DISPLAY_TYPE, nullptr);
                CertFreeCertificateContext(cert);
            }
        }
    }

    if (hStore) CertCloseStore(hStore, 0);
    if (hMsg) CryptMsgClose(hMsg);
    return id;
}

bool isTrustedUpdatePublisher(const SignerIdentity& candidate, const SignerIdentity& installedSelf) {
    const std::wstring candOrg = trimWide(candidate.organization);
    const std::wstring candCn = trimWide(candidate.commonName);
    const std::wstring candDisplay = trimWide(candidate.displayName);
    if (candOrg.empty() && candCn.empty() && candDisplay.empty()) return false;

    static constexpr const wchar_t* kOfficialPublishers[] = {
        L"SignPath Foundation",
        L"Red Dawn Digital LLC",
    };
    for (const wchar_t* official : kOfficialPublishers) {
        const std::wstring expected(official);
        if (wideEqualsIgnoreCase(candOrg, expected) ||
            wideEqualsIgnoreCase(candCn, expected) ||
            wideEqualsIgnoreCase(candDisplay, expected)) {
            return true;
        }
    }

    const std::wstring selfOrg = trimWide(installedSelf.organization);
    const std::wstring selfCn = trimWide(installedSelf.commonName);
    const std::wstring selfDisplay = trimWide(installedSelf.displayName);
    if (wideEqualsIgnoreCase(candOrg, selfOrg)) return true;
    if (wideEqualsIgnoreCase(candCn, selfCn)) return true;
    if (selfOrg.empty() && selfCn.empty() && wideEqualsIgnoreCase(candDisplay, selfDisplay)) return true;
    return false;
}

bool isExecutablePayloadPath(const std::wstring& filePath) {
    const std::wstring ext = fs::extension(filePath);
    return _wcsicmp(ext.c_str(), L".exe") == 0 ||
           _wcsicmp(ext.c_str(), L".com") == 0 ||
           _wcsicmp(ext.c_str(), L".dll") == 0;
}

bool verifyTrustedUpdateBinary(const std::wstring& filePath, const SignerIdentity& installedSelf) {
    if (filePath.empty() || fs::isReparsePoint(filePath) || !fs::isRegularFile(filePath)) return false;
    if (verifyAuthenticodeSignature(filePath) != ERROR_SUCCESS) return false;
    return isTrustedUpdatePublisher(queryAuthenticodeSigner(filePath), installedSelf);
}

ApplyResult downloadVerified(const UpdateInfo& info,
                             const std::function<void(ApplyStage, double)>& progress) {
    ApplyResult result;
    PWSTR downloads = nullptr;
    GUID id{};
    if (FAILED(CoCreateGuid(&id)) ||
        FAILED(SHGetKnownFolderPath(FOLDERID_Downloads, KF_FLAG_DEFAULT, nullptr, &downloads))) {
        result.error = "Unable to locate Downloads.";
        return result;
    }
    wchar_t unique[40]{};
    StringFromGUID2(id, unique, 40);
    result.folder = fs::join(downloads, std::wstring(L"TailRemote-") + unique);
    CoTaskMemFree(downloads);
    if (fs::isPathOrAncestorReparsePoint(result.folder) || !CreateDirectoryW(result.folder.c_str(), nullptr)) {
        result.error = "Unable to create a new folder in Downloads.";
        return result;
    }
    const auto pending = fs::join(result.folder, L"release.download");
    const auto finalPath = fs::join(result.folder, std::wstring(info.filename.begin(), info.filename.end()));
    auto fail = [&](const char* reason) {
        result.error = reason;
        DeleteFileW(pending.c_str());
        RemoveDirectoryW(result.folder.c_str());
        return result;
    };
    std::string error;
    if (!http::downloadFile(std::wstring(info.url.begin(), info.url.end()), pending, error,
                            L"TailRemote-Adaptive/1.0", 64ULL * 1024 * 1024, 10000, 30000,
                            [&](uint64_t amount, uint64_t total) {
                                if (total && progress) progress(ApplyStage::Downloading, double(amount) / total);
                            })) return fail(error.c_str());
    if (progress) progress(ApplyStage::Verifying, 1);
    if (fs::isPathOrAncestorReparsePoint(pending) || !fs::isRegularFile(pending))
        return fail("Downloaded update file is invalid.");
    if (info.sha256.size() != 64 || computeFileSha256(pending) != info.sha256)
        return fail("SHA-256 mismatch. The download was discarded.");

    // Keep Windows' internet-file protections for both archives and installers.
    HANDLE zone = CreateFileW((pending + L":Zone.Identifier").c_str(), GENERIC_WRITE, 0,
                              nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (zone == INVALID_HANDLE_VALUE) return fail("Could not mark the download as an internet file.");
    const char marker[] = "[ZoneTransfer]\r\nZoneId=3\r\n";
    DWORD bytes = 0;
    bool tagged = WriteFile(zone, marker, sizeof(marker)-1, &bytes, nullptr) && bytes == sizeof(marker)-1;
    CloseHandle(zone);
    if (!tagged || !MoveFileW(pending.c_str(), finalPath.c_str()))
        return fail("Unable to save the verified download.");
    result.ok = true;
    return result;
}
} // namespace tv::updater
