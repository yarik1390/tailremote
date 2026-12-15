#include "../host/media/EncoderSelection.h"

using tv::encoderTuning;
using tv::requiresFpsReopen;
using tv::shouldDeferCapture;

// Encoder choice must not affect the HEVC defaults or the software path.
static_assert(encoderTuning(true, true, 1920, 1080, 60, 3000000).gopFrames == 7200);
static_assert(encoderTuning(true, true, 1920, 1080, 60, 3000000).minQP == 20);
static_assert(encoderTuning(false, false, 1920, 1080, 60, 3000000).gopFrames == 240);
static_assert(encoderTuning(false, false, 1920, 1080, 60, 3000000).minQP == 20);

constexpr auto desktop = encoderTuning(true, false, 1920, 1080, 60, 3000000);
static_assert(desktop.minQP == 17 && desktop.gopFrames == 480);
static_assert(encoderTuning(true, false, 1080, 1920, 90, 3000000).gopFrames == 720);
static_assert(encoderTuning(true, false, 2560, 1440, 120, 10000000).minQP == 17);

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
static_assert(encoderTuning(true, true, 1920, 1080, 30, 3000000).gopFrames == 7200);
static_assert(saver.minQP == 20 && saver.gopFrames == 120);
static_assert(custom.minQP == 20 && custom.gopFrames == 240);
static_assert(encoderTuning(true, false, 720, 1280, 60, 8000000).minQP == 20);
static_assert(text.checkVideoQueue);
static_assert(encoderTuning(true, false, 1440, 2560, 30, 5000000).checkVideoQueue);
static_assert(!desktop.checkVideoQueue && !phone.checkVideoQueue && !saver.checkVideoQueue);
static_assert(!encoderTuning(true, true, 1920, 1080, 30, 3000000).checkVideoQueue);
static_assert(!encoderTuning(false, false, 1920, 1080, 30, 3000000).checkVideoQueue);
static_assert(!encoderTuning(true, false, 1920, 1080, 30, 2999999).checkVideoQueue);
static_assert(text.dynamicCbr && encoderTuning(true, false, 1440, 2560, 30, 5000000).dynamicCbr);
static_assert(!desktop.dynamicCbr && !phone.dynamicCbr && !saver.dynamicCbr && !custom.dynamicCbr);
static_assert(!encoderTuning(true, true, 1920, 1080, 30, 3000000).dynamicCbr);
static_assert(!encoderTuning(false, false, 1920, 1080, 30, 3000000).dynamicCbr);
static_assert(!encoderTuning(true, false, 1920, 1080, 30, 2999999).dynamicCbr);

// A manual 60 to 30 fps edit at full size should get the same rate
// control as opening at 30. Avoid a new keyframe for a congestion cut.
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
static_assert(!shouldDeferCapture(0, 1000000, 10));
static_assert(!shouldDeferCapture(5, 1000000, 10));
static_assert(shouldDeferCapture(6, 1000000, 10));
static_assert(shouldDeferCapture(5, 300000, 999));
static_assert(!shouldDeferCapture(4, 300000, 10));
static_assert(!shouldDeferCapture(15, 3000000, 10));
static_assert(shouldDeferCapture(16, 3000000, 10));
static_assert(shouldDeferCapture(49, 100000000, 10));
static_assert(!shouldDeferCapture(1024, 300000, 1000));

int main() { return 0; }
