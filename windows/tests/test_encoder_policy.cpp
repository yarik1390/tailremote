#include "../host/media/EncoderSelection.h"

using tv::encoderTuning;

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
constexpr auto saver = encoderTuning(true, false, 1920, 1080, 30, 3000000);
constexpr auto custom = encoderTuning(true, false, 1920, 1080, 60, 2000000);
static_assert(phone.minQP == 20 && phone.gopFrames == 120);
static_assert(saver.minQP == 20 && saver.gopFrames == 120);
static_assert(custom.minQP == 20 && custom.gopFrames == 240);
static_assert(encoderTuning(true, false, 720, 1280, 60, 8000000).minQP == 20);

int main() { return 0; }
