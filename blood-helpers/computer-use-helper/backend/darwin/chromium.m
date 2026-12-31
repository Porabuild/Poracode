#import "ax.h"
#include <sys/stat.h>
#include <errno.h>

static bool has_reporter(NSString *dir) {
    NSString *name = [dir stringByAppendingPathComponent:@"Helpers/chrome_crashpad_handler"];
    return [NSFileManager.defaultManager fileExistsAtPath:name];
}

// 1/0 are authoritative. -1 has no bundle; -2 means read failed, so it
// should be retried if the bundle becomes accessible again.
int32_t cu_browser(const char *app) {
    @autoreleasepool {
        NSString *root = [[NSString stringWithUTF8String:app] stringByAppendingPathComponent:@"Contents"];
        struct stat st;
        if (!root || stat(root.fileSystemRepresentation, &st)) return errno == ENOENT ? -1 : -2;
        if (!S_ISDIR(st.st_mode)) return -1;
        NSString *folder = [root stringByAppendingPathComponent:@"Frameworks"];
        NSFileManager *fm = NSFileManager.defaultManager;
        NSError *error = nil;
        NSArray *items = [fm contentsOfDirectoryAtPath:folder error:&error];
        if (!items) return error.code == NSFileReadNoSuchFileError ? 0 : -2;
        for (NSString *name in items) {
            if ([name hasSuffix:@"Helper (Renderer).app"]) return 1;
            if (![name hasSuffix:@".framework"]) continue;
            NSString *bundle = [folder stringByAppendingPathComponent:name];
            if (has_reporter(bundle)) return 1;
            NSString *versions = [bundle stringByAppendingPathComponent:@"Versions"];
            for (NSString *version in [fm contentsOfDirectoryAtPath:versions error:NULL])
                if (has_reporter([versions stringByAppendingPathComponent:version])) return 1;
        }
        return 0;
    }
}

int32_t cu_web_access(uint32_t pid) {
    if (!pid || !AXIsProcessTrusted()) return 0;
    AXUIElementRef app = AXUIElementCreateApplication((pid_t)pid);
    if (!app) return 0;
    AXUIElementSetMessagingTimeout(app, 1.0);
    AXError manual = AXUIElementSetAttributeValue(app, CFSTR("AXManualAccessibility"), kCFBooleanTrue);
    AXError enhanced = AXUIElementSetAttributeValue(app, CFSTR("AXEnhancedUserInterface"), kCFBooleanTrue);
    CFRelease(app);
    return manual == kAXErrorSuccess || enhanced == kAXErrorSuccess;
}
