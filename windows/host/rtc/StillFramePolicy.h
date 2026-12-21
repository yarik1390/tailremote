#pragma once

#include <chrono>
#include <iterator>

namespace tv {

inline constexpr int kSettleIntervalsMs[] = {35, 50, 70, 95, 120, 150};
inline constexpr int kSettleFrames = std::size(kSettleIntervalsMs);

inline constexpr std::chrono::milliseconds stillFrameInterval(int remaining) {
    return std::chrono::milliseconds(remaining > 0 && remaining <= kSettleFrames
        ? kSettleIntervalsMs[kSettleFrames - remaining] : 250);
}

// An immediate timeout must not sleep past a pending refinement.
// Once due, retain the normal backoff so congestion cannot cause a spin.
inline constexpr auto settleRetryAt(std::chrono::steady_clock::time_point now,
                                    std::chrono::steady_clock::time_point retry,
                                    std::chrono::steady_clock::time_point deadline) {
    return now < deadline && deadline < retry ? deadline : retry;
}

} // namespace tv
