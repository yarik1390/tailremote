#pragma once
#include <windows.h>
#include <algorithm>
#include <climits>
#include <cstddef>
#include <cwchar>
#include <string>

namespace tv::transfer_detail {

struct ClipboardTextResult {
    std::string text;
    bool oversized = false;
};

inline ClipboardTextResult decodeClipboardText(const wchar_t* data, std::size_t bufferBytes,
                                                std::size_t maxUtf8Bytes) {
    if (!data) return {};

    const std::size_t available = bufferBytes / sizeof(wchar_t);
    // Each UTF-16 code unit needs at least one UTF-8 byte. Leave room to find
    // the terminator after exactly that many code units.
    const std::size_t maxUnits = (std::min)(maxUtf8Bytes, static_cast<std::size_t>(INT_MAX));
    const auto* end = std::wmemchr(data, L'\0', (std::min)(available, maxUnits + 1));
    if (!end) return {.oversized = available > maxUnits};
    if (end == data) return {};

    const int units = static_cast<int>(end - data);
    const int bytes = WideCharToMultiByte(CP_UTF8, 0, data, units, nullptr, 0, nullptr, nullptr);
    if (bytes <= 0) return {};
    if (static_cast<std::size_t>(bytes) > maxUtf8Bytes) return {.oversized = true};

    ClipboardTextResult result;
    result.text.resize(static_cast<std::size_t>(bytes));
    if (WideCharToMultiByte(CP_UTF8, 0, data, units, result.text.data(), bytes, nullptr, nullptr) != bytes)
        return {};
    return result;
}

} // namespace tv::transfer_detail
