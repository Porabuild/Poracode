#import "../../backend/darwin/windows.m"
#import "../../backend/darwin/chromium.m"
#include "expect.h"
#include <sys/stat.h>

extern void pc_cu_windows_free(uint64_t);
extern uint64_t pc_cu_bundle_path(const uint8_t *, size_t, uint8_t *, size_t);

static void directory(NSString *path) {
    EXPECT([NSFileManager.defaultManager createDirectoryAtPath:path
                                   withIntermediateDirectories:YES
                                                    attributes:nil
                                                         error:NULL]);
}

int main(void) {
    @autoreleasepool {
        directory(@"apps/Tools");
        // Use POSIX mkdir to create each spelling exactly. NSString's
        // filesystem representation decomposes the accented character.
        EXPECT(!mkdir("apps/Tools/Éditeur.app", 0700));
        EXPECT(!mkdir("apps/Tools/E\xcc\x81" "diteur 2.app", 0700));
        directory(@"apps/Tools/Éditeur.app/Contents/Frameworks/Child.app");
        directory(@"apps/.Hidden/Private.app");
        directory(@"apps/Other.app/Contents");
        CuList *rows = calloc(1, sizeof(*rows));
        applications(rows, @"apps", 0, 0);
        EXPECT(rows->count == 3);
        bool composed = false, decomposed = false, ordinary = false;
        for (size_t j = 0; j < rows->count; ++j) {
            composed |= !strcmp(rows->rows[j].name, "Éditeur");
            decomposed |= !strcmp(rows->rows[j].name, "E\xcc\x81" "diteur 2");
            ordinary |= !strcmp(rows->rows[j].name, "Other");
        }
        EXPECT(composed && decomposed && ordinary);
        pc_cu_windows_free((uintptr_t)rows);
        // This fixture runs under a private temporary directory. Resolve a
        // bundle alias without starting an application.
        EXPECT(symlink("Other.app", "apps/Alias.app") == 0);
        const char *alias = [[NSFileManager.defaultManager.currentDirectoryPath
            stringByAppendingPathComponent:@"apps/Alias.app/"] fileSystemRepresentation];
        char canonical[PATH_MAX];
        uint8_t bytes[PATH_MAX];
        EXPECT(realpath("apps/Other.app", canonical));
        size_t n = pc_cu_bundle_path((const uint8_t *)alias, strlen(alias), bytes, sizeof(bytes));
        EXPECT(n == strlen(canonical) && !memcmp(canonical, bytes, n));
        EXPECT(!pc_cu_bundle_path((const uint8_t *)alias, strlen(alias), bytes, n - 1));
        EXPECT(cu_browser("apps/Other.app") == 0);
        EXPECT(cu_browser("Plain executable") == -1);
        directory(@"Arc Welder.app/Contents/Frameworks/Ordinary.framework");
        EXPECT(cu_browser("Arc Welder.app") == 0);
        NSString *base = @"Rebranded.app/Contents/Frameworks/Shell.framework/Versions/A/Helpers";
        directory(base);
        EXPECT(cu_browser("Rebranded.app") == 0);
        NSString *reporter = [base stringByAppendingPathComponent:@"chrome_crashpad_handler"];
        EXPECT([NSFileManager.defaultManager createFileAtPath:reporter
                                                     contents:[NSData data]
                                                   attributes:nil]);
        EXPECT(cu_browser("Rebranded.app") == 1);
        directory(@"Editor.app/Contents/Frameworks/Editor Helper (Renderer).app");
        EXPECT(cu_browser("Editor.app") == 1);
        directory(@"changing.app/Contents");
        EXPECT([NSFileManager.defaultManager createFileAtPath:@"changing.app/Contents/Frameworks"
                                                     contents:[NSData data]
                                                   attributes:nil]);
        EXPECT(cu_browser("changing.app") == -2);
        EXPECT([NSFileManager.defaultManager removeItemAtPath:@"changing.app/Contents/Frameworks"
                                                        error:NULL]);
        directory(@"changing.app/Contents/Frameworks/Editor Helper (Renderer).app");
        EXPECT(cu_browser("changing.app") == 1);
        // Exercise per-enumeration PID caching under ASan/UBSan: negative cache
        // entries must preserve each window's own owner fallback, and live PID
        // entries must reuse the cached bundle/executable metadata.
        CuList *winRows = calloc(1, sizeof(*winRows));
        NSMutableDictionary<NSNumber *, NSArray<NSString *> *> *pidCache = [NSMutableDictionary dictionary];
        NSDictionary *bounds = @{ @"X": @0, @"Y": @0, @"Width": @100, @"Height": @100 };
        entry(winRows, @{
            (__bridge id)kCGWindowLayer: @0, (__bridge id)kCGWindowAlpha: @1.0,
            (__bridge id)kCGWindowNumber: @101, (__bridge id)kCGWindowOwnerPID: @0,
            (__bridge id)kCGWindowBounds: bounds, (__bridge id)kCGWindowOwnerName: @"OwnerA",
            (__bridge id)kCGWindowName: @"WinA", (__bridge id)kCGWindowIsOnscreen: @YES
        }, pidCache);
        entry(winRows, @{
            (__bridge id)kCGWindowLayer: @0, (__bridge id)kCGWindowAlpha: @1.0,
            (__bridge id)kCGWindowNumber: @102, (__bridge id)kCGWindowOwnerPID: @0,
            (__bridge id)kCGWindowBounds: bounds, (__bridge id)kCGWindowOwnerName: @"OwnerB",
            (__bridge id)kCGWindowName: @"WinB", (__bridge id)kCGWindowIsOnscreen: @YES
        }, pidCache);
        EXPECT(pidCache.count == 1 && winRows->count == 2);
        EXPECT(!strcmp(winRows->rows[0].app, "OwnerA") && !strcmp(winRows->rows[0].name, "OwnerA"));
        EXPECT(!strcmp(winRows->rows[1].app, "OwnerB") && !strcmp(winRows->rows[1].name, "OwnerB"));
        NSNumber *selfPid = @(getpid());
        entry(winRows, @{
            (__bridge id)kCGWindowLayer: @0, (__bridge id)kCGWindowAlpha: @1.0,
            (__bridge id)kCGWindowNumber: @103, (__bridge id)kCGWindowOwnerPID: selfPid,
            (__bridge id)kCGWindowBounds: bounds, (__bridge id)kCGWindowOwnerName: @"SelfA",
            (__bridge id)kCGWindowName: @"WinC", (__bridge id)kCGWindowIsOnscreen: @YES
        }, pidCache);
        entry(winRows, @{
            (__bridge id)kCGWindowLayer: @0, (__bridge id)kCGWindowAlpha: @1.0,
            (__bridge id)kCGWindowNumber: @104, (__bridge id)kCGWindowOwnerPID: selfPid,
            (__bridge id)kCGWindowBounds: bounds, (__bridge id)kCGWindowOwnerName: @"SelfB",
            (__bridge id)kCGWindowName: @"WinD", (__bridge id)kCGWindowIsOnscreen: @YES
        }, pidCache);
        EXPECT(pidCache.count == 2 && winRows->count == 4);
        EXPECT(!strcmp(winRows->rows[2].app, winRows->rows[3].app) ||
               (!strcmp(winRows->rows[2].app, "SelfA") && !strcmp(winRows->rows[3].app, "SelfB")));
        pc_cu_windows_free((uintptr_t)winRows);
        puts("isolated catalog and Chromium bundle inspection passed");
    }
}
