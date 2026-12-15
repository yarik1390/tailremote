#include "rtc/QualityRevision.h"

#include <cstdio>
#include <cstdlib>

namespace {
using namespace tv;

#define CHECK(condition)                                                           \
    do {                                                                           \
        if (!(condition)) {                                                        \
            std::fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #condition); \
            std::exit(1);                                                          \
        }                                                                          \
    } while (0)

void testParsing() {
    QualityRevision revision = 42;
    const auto legacy = JsonDoc::parse(R"({"fps":60})");
    CHECK(parseQualityRevision(legacy.root(), revision));
    CHECK(!revision);

    const auto first = JsonDoc::parse(R"({"qualityRevision":1})");
    CHECK(parseQualityRevision(first.root(), revision));
    CHECK(revision == 1);

    const auto last = JsonDoc::parse(R"({"qualityRevision":9007199254740991})");
    CHECK(parseQualityRevision(last.root(), revision));
    CHECK(revision == 9007199254740991LL);

    for (const char* invalid : {
             "null", "true", "\"1\"", "[]", "{}", "0", "-1", "1.5", "1.0", "1e0",
             "9007199254740992", "18446744073709551615", "18446744073709551616",
         }) {
        const auto doc = JsonDoc::parse(std::string(R"({"qualityRevision":)") + invalid + "}");
        CHECK(doc);
        CHECK(!parseQualityRevision(doc.root(), revision));
    }
}

void testOrdering() {
    QualityRevisionOrder order;
    CHECK(order.accept(std::nullopt, true));   // Legacy stream before the first revision.
    CHECK(order.accept(std::nullopt, true));   // Legacy display before the first revision.
    CHECK(order.accept(4, true));              // Stream.
    CHECK(!order.accept(3, true));             // Late display.
    CHECK(!order.accept(4, true));             // Duplicate revision on the display route.
    CHECK(order.accept(7, true));              // Newer display. Revisions may skip numbers.
    CHECK(!order.accept(6, true));             // Late stream.
    CHECK(!order.accept(7, false));            // Duplicate revision even for a cursor-only write.
    CHECK(!order.accept(std::nullopt, true));  // Legacy quality after the first revision.
    CHECK(order.accept(std::nullopt, false));  // Legacy cursor-only update.
    CHECK(!order.accept(7, true));             // Cursor-only update did not reset the revision.
    CHECK(order.accept(9007199254740991LL, true));

    QualityRevisionOrder nextSession;
    CHECK(nextSession.accept(std::nullopt, true));
    CHECK(nextSession.accept(1, true));
}
} // namespace

int main() {
    testParsing();
    testOrdering();
}
