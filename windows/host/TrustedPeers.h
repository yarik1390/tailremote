#pragma once
#include <string_view>

namespace tv {
// The caller also checks membership in the local Tailscale peer list.
// One complete, exact IP per line. No wildcards, subnets, or partial matches.
inline bool listedPeer(std::string_view lines, std::string_view ip) {
    if (ip.empty() || ip.find_first_not_of("0123456789abcdefABCDEF.:") != ip.npos) return false;
    if (lines.starts_with("\xEF\xBB\xBF")) lines.remove_prefix(3);
    while (!lines.empty()) {
        auto end = lines.find('\n');
        auto row = lines.substr(0, end);
        auto start = row.find_first_not_of(" \t\r");
        if (start != row.npos && row.substr(start, row.find_last_not_of(" \t\r") - start + 1) == ip)
            return true;
        if (end == lines.npos) break;
        lines.remove_prefix(end + 1);
    }
    return false;
}
}
