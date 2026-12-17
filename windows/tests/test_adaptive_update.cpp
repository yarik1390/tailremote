#include "updater/Updater.h"
#include <cstdio>
#include <string>
using namespace tv::updater;
#define CHECK(test) do { if (!(test)) { std::printf("Failed line %d: %s\n", __LINE__, #test); return 1; } } while (false)

static std::string asset(std::string v, bool setup = false) {
    auto name = "TailRemote-Adaptive-" + v + (setup ? "-win64-Setup.exe" : "-win64.zip");
    return R"({"name":")" + name + R"(","browser_download_url":"https://github.com/yarik1390/tailremote/releases/download/adaptive-)" +
        v + "/" + name + R"(","digest":"sha256:)" + std::string(64, 'a') + R"("})";
}
static std::string release(std::string v, std::string files) {
    return R"({"draft":false,"tag_name":"adaptive-)" + v + R"(","assets":[)" + files + "]}";
}
int main() {
    const std::string v = "2.2.0.10";
    auto zip = asset(v), exe = asset(v, true);
    auto check = [](const std::string& list, bool service = false) {
        return selectRelease("[" + list + "]", "2.1.0-adaptive.5", service);
    };
    CHECK(!selectRelease("{}", "2.1.0-adaptive.5", false).ok);
    CHECK(!selectRelease("[]", "2.1.0", false).ok);
    CHECK(check("").ok && !check("").updateAvailable);
    CHECK(!check("{}").ok);
    CHECK(!check(release("2.1.0.5","")).updateAvailable);
    CHECK(!check(R"({"draft":true,"tag_name":"adaptive-9.0.0.9"})").updateAvailable);
    CHECK(!check(R"({"draft":false,"tag_name":"v9.0.0"})").updateAvailable);
    for (auto bad : {"2.1.0.09","2.1.0.6/extra","2.1.0.8-rc","2.1.0.9999999999999","2.1..9"})
        CHECK(check(release(bad, "")).ok && !check(release(bad, "")).updateAvailable);
    auto list = release(v,zip+","+exe) + "," + release("2.1.0.9",asset("2.1.0.9"));
    auto latest = check(list);
    CHECK(latest.ok && latest.updateAvailable && latest.info.version == "2.2.0-adaptive.10");
    const auto fromNine = selectRelease("[" + list + "]", "2.1.0-adaptive.9", true);
    CHECK(fromNine.ok && fromNine.updateAvailable && fromNine.info.isSetup && fromNine.info.version == latest.info.version);
    CHECK(!selectRelease("[" + list + "]", latest.info.version, true).updateAvailable);
    CHECK(!latest.info.isSetup && latest.info.sha256 == std::string(64,'a'));
    CHECK(check(list,true).info.isSetup);
    CHECK(check(release(v,zip),true).ok);
    CHECK(!check(release(v,zip+","+zip)).ok);
    CHECK(!check(release(v,exe+","+exe),true).ok);
    CHECK(!check(release(v,"")).ok);
    CHECK(!check(release(v,asset("2.1.0.8"))).ok);
    CHECK(!check(release(v,asset(v).replace(zip.find("github.com"),10,"example.org"))).ok);
    CHECK(!check(release(v,asset(v).replace(zip.find("sha256:")+7,1,"z"))).ok);
    CHECK(!check(release(v,asset(v).replace(zip.find("sha256:"),7,"md5:"))).ok);
    std::puts("Adaptive release selection passed.");
}
