#include "../host/media/EncoderSelection.h"
#include "../host/rtc/StillFramePolicy.h"

using tv::encoderTuning;
using tv::requiresFpsReopen;
using tv::shouldDeferCapture;
using tv::VideoCodec;

// Higher-rate HEVC retains its quantizer and refresh interval. The
// software path must not use a hardware-specific rate-control policy.
static_assert(encoderTuning(true, true, 1920, 1080, 60, 3000000).gopFrames == 7200);
static_assert(encoderTuning(true, true, 1920, 1080, 60, 3000000).minQP == 20);
static_assert(encoderTuning(false, false, 1920, 1080, 60, 3000000).gopFrames == 240);
static_assert(encoderTuning(false, false, 1920, 1080, 60, 3000000).minQP == 20);

constexpr auto desktop = encoderTuning(true, false, 1920, 1080, 60, 3000000);
static_assert(desktop.minQP == 17 && desktop.gopFrames == 3600);
static_assert(desktop.dynamicCbr && desktop.checkVideoQueue);
constexpr bool tunedDesktop(int w, int h, int fps, int bitrate) {
    const auto avc = encoderTuning(true, false, w, h, fps, bitrate);
    const auto hevc = encoderTuning(true, true, w, h, fps, bitrate);
    return avc.dynamicCbr && avc.checkVideoQueue && avc.minQP == 17 && avc.gopFrames == fps * 60 &&
           hevc.dynamicCbr && hevc.checkVideoQueue && hevc.minQP == 20 && hevc.gopFrames == 7200;
}
static_assert(tunedDesktop(1600, 900, 60, 3000000));
static_assert(tunedDesktop(1080, 1920, 90, 3000000));
static_assert(tunedDesktop(2560, 1440, 120, 10000000));
constexpr bool untunedDesktop(bool nvenc, int w, int h, int fps, int bitrate) {
    const auto avc = encoderTuning(nvenc, false, w, h, fps, bitrate);
    const auto hevc = encoderTuning(nvenc, true, w, h, fps, bitrate);
    return !avc.dynamicCbr && !avc.checkVideoQueue && avc.minQP == 20 && avc.gopFrames == fps * 4 &&
           !hevc.dynamicCbr && !hevc.checkVideoQueue && hevc.minQP == 20 && hevc.gopFrames == 7200;
}
static_assert(untunedDesktop(true, 1600, 900, 59, 3000000));
static_assert(untunedDesktop(true, 898, 1600, 60, 3000000));
static_assert(untunedDesktop(true, 1920, 1080, 60, 2999999));
static_assert(untunedDesktop(false, 2560, 1440, 120, 10000000));

// Keep the short interval and original quantizer on lower-budget streams.
constexpr auto phone = encoderTuning(true, false, 1280, 720, 30, 5000000);
constexpr auto text = encoderTuning(true, false, 1920, 1080, 30, 3000000);
constexpr auto saver = encoderTuning(true, false, 1920, 1080, 30, 2000000);
constexpr auto custom = encoderTuning(true, false, 1920, 1080, 60, 2000000);
static_assert(phone.minQP == 20 && phone.gopFrames == 120);
static_assert(text.minQP == 17 && text.gopFrames == 1800);
static_assert(encoderTuning(true, false, 900, 1600, 30, 3000000).gopFrames == 1800);
static_assert(encoderTuning(true, false, 1600, 898, 30, 3000000).minQP == 20);
static_assert(encoderTuning(true, false, 1920, 1080, 30, 2999999).minQP == 20);
static_assert(encoderTuning(false, false, 1920, 1080, 30, 3000000).gopFrames == 120);
static_assert(saver.minQP == 20 && saver.gopFrames == 120);
static_assert(custom.minQP == 20 && custom.gopFrames == 240);
static_assert(encoderTuning(true, false, 720, 1280, 60, 8000000).minQP == 20);
static_assert(text.checkVideoQueue);
static_assert(encoderTuning(true, false, 1440, 2560, 30, 5000000).checkVideoQueue);
static_assert(!phone.checkVideoQueue && !saver.checkVideoQueue && !custom.checkVideoQueue);
static_assert(!encoderTuning(false, false, 1920, 1080, 30, 3000000).checkVideoQueue);
static_assert(!encoderTuning(true, false, 1920, 1080, 30, 2999999).checkVideoQueue);
static_assert(text.dynamicCbr && encoderTuning(true, false, 1440, 2560, 30, 5000000).dynamicCbr);
static_assert(!phone.dynamicCbr && !saver.dynamicCbr && !custom.dynamicCbr);
static_assert(!encoderTuning(false, false, 1920, 1080, 30, 3000000).dynamicCbr);
static_assert(!encoderTuning(true, false, 1920, 1080, 30, 2999999).dynamicCbr);

// Mobile Auto can negotiate HEVC. Keep its long refresh interval and
// apply the same backpressure and live bitrate policy as H.264 at 30 fps.
constexpr auto hevcMobile = encoderTuning(true, true, 2560, 1440, 30, 3000000);
static_assert(hevcMobile.dynamicCbr && hevcMobile.checkVideoQueue);
static_assert(hevcMobile.minQP == 17 && hevcMobile.gopFrames == 7200);
static_assert(encoderTuning(true, true, 1080, 1920, 30, 5000000).dynamicCbr);
static_assert(encoderTuning(true, true, 1600, 900, 30, 3000000).checkVideoQueue);
constexpr bool originalHevc(bool nvenc, int height, int fps, int bitrate) {
    const auto t = encoderTuning(nvenc, true, 1920, height, fps, bitrate);
    return !t.dynamicCbr && !t.checkVideoQueue && t.minQP == 20 &&
           t.gopFrames == std::min(7200, fps * 240);
}
static_assert(originalHevc(true, 898, 30, 3000000));
static_assert(originalHevc(true, 1080, 30, 2999999));
static_assert(originalHevc(true, 1080, 24, 5000000));
static_assert(originalHevc(true, 1080, 60, 2999999));
static_assert(originalHevc(true, 898, 90, 5000000));
static_assert(originalHevc(false, 1080, 120, 5000000));
static_assert(originalHevc(false, 1080, 30, 5000000));

// A manual 60 to 30 fps edit at full size should get the same settings
// as opening at 30. Avoid a new keyframe for a congestion cut.
static_assert(requiresFpsReopen(60, 30, true, 1920, 1080, 3000000));
static_assert(requiresFpsReopen(60, 30, true, 1440, 2560, 5000000));
static_assert(!requiresFpsReopen(60, 30, true, 1920, 1080, 2000000));
static_assert(!requiresFpsReopen(30, 30, true, 1920, 1080, 5000000));
static_assert(!requiresFpsReopen(60, 30, false, 1920, 1080, 5000000));
static_assert(!requiresFpsReopen(60, 30, true, 1280, 720, 5000000));
static_assert(!requiresFpsReopen(120, 60, true, 2560, 1440, 5000000));
static_assert(requiresFpsReopen(30, 60, false, 1280, 720, 2000000));
static_assert(requiresFpsReopen(90, 30, false, 1280, 720, 2000000));

// A large frame can keep the paced video queue occupied for several
// capture intervals. Never defer the first frame or stall indefinitely.
constexpr bool regularQueue(VideoCodec codec, int fps) {
    return !shouldDeferCapture(0, 1000000, 10, codec, fps) &&
           !shouldDeferCapture(5, 1000000, 10, codec, fps) &&
           shouldDeferCapture(6, 1000000, 10, codec, fps) &&
           shouldDeferCapture(5, 300000, 999, codec, fps) &&
           !shouldDeferCapture(4, 300000, 10, codec, fps) &&
           !shouldDeferCapture(15, 3000000, 10, codec, fps) &&
           shouldDeferCapture(16, 3000000, 10, codec, fps) &&
           shouldDeferCapture(49, 100000000, 10, codec, fps) &&
           !shouldDeferCapture(1024, 300000, 1000, codec, fps);
}
static_assert(regularQueue(VideoCodec::H264, 30));
static_assert(regularQueue(VideoCodec::H264, 59));
static_assert(regularQueue(VideoCodec::H265, 30));
static_assert(regularQueue(VideoCodec::H265, 60));
static_assert(regularQueue(VideoCodec::H265, 120));

// Use the current frame rate even if the encoder was opened at a higher rate.
static_assert(!shouldDeferCapture(5, 3000000, 10, VideoCodec::H264, 60));
static_assert(shouldDeferCapture(6, 3000000, 10, VideoCodec::H264, 60));
static_assert(!shouldDeferCapture(2, 300000, 10, VideoCodec::H264, 90));
static_assert(shouldDeferCapture(3, 300000, 999, VideoCodec::H264, 90));
static_assert(!shouldDeferCapture(48, 100000000, 10, VideoCodec::H264, 120));
static_assert(shouldDeferCapture(49, 100000000, 10, VideoCodec::H264, 120));
static_assert(!shouldDeferCapture(1024, 300000, 1000, VideoCodec::H264, 120));

constexpr bool stillFrameSchedule() {
    constexpr int deadlinesMs[] = {35, 85, 155, 250, 370, 520};
    int elapsed = 0;
    for (int remaining = tv::kSettleFrames; remaining > 0; --remaining) {
        elapsed += static_cast<int>(tv::stillFrameInterval(remaining).count());
        if (elapsed != deadlinesMs[tv::kSettleFrames - remaining]) return false;
    }
    return tv::stillFrameInterval(0).count() == 250;
}
static_assert(tv::kSettleFrames == 6 && stillFrameSchedule());

constexpr bool settleRetryTiming() {
    using namespace std::chrono_literals;
    constexpr auto start = std::chrono::steady_clock::time_point{};
    constexpr auto due = start + tv::stillFrameInterval(tv::kSettleFrames);
    return tv::settleRetryAt(start + 10ms, start + 26ms, due) == start + 26ms &&
           tv::settleRetryAt(start + 34ms, start + 50ms, due) == due &&
           tv::settleRetryAt(due, due + 16ms, due) == due + 16ms &&
           tv::settleRetryAt(due + 1ms, due + 17ms, due) == due + 17ms;
}
static_assert(settleRetryTiming());

int main() { return 0; }
