#pragma once
#include "Json.h"
#include <cstdint>
#include <optional>

namespace tv {
using QualityRevision = std::optional<int64_t>;

inline bool parseQualityRevision(JsonVal body, QualityRevision& revision) {
    const auto value = body["qualityRevision"];
    if (!value) {
        revision.reset();
        return true;
    }
    if (!value.isInt()) return false;
    const auto number = value.i64();
    if (number < 1 || number > 9007199254740991LL) return false;
    revision = number;
    return true;
}

// Check under the same lock that protects application of the request.
class QualityRevisionOrder {
public:
    bool accept(QualityRevision revision, bool writesQuality) {
        if (!revision) return !writesQuality || latest_ == 0;
        if (*revision <= latest_) return false;
        // A newer intent supersedes earlier requests even if applying it fails.
        latest_ = *revision;
        return true;
    }

private:
    int64_t latest_ = 0;
};
} // namespace tv
