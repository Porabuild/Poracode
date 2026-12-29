#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include "visible.h"
#include <spawn.h>
#include <sys/wait.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>

static void applications(CuList *out, NSString *folder, int depth, uint64_t token) {
    if (depth > 4 || out->count >= 4096) return;
    NSFileManager *fm = NSFileManager.defaultManager;
    for (NSString *item in [fm contentsOfDirectoryAtPath:folder error:NULL]) {
        if (pc_cu_cancelled(token) || out->count >= 4096) return;
        NSString *path = [folder stringByAppendingPathComponent:item];
        if ([item.pathExtension isEqualToString:@"app"]) {
            cu_append(out, NULL, path.UTF8String, item.stringByDeletingPathExtension.UTF8String, "");
        } else if (![item hasPrefix:@"."]) {
            BOOL dir = NO;
            if ([fm fileExistsAtPath:path isDirectory:&dir] && dir) applications(out, path, depth + 1, token);
        }
    }
}

static void entry(CuList *out, NSDictionary *row,
                  NSMutableDictionary<NSNumber *, NSArray<NSString *> *> *cache) {
    CuWindow w;
    if (!cu_visible_window(row, &w)) return;
    NSString *owner = cu_window_text(row[(id)kCGWindowOwnerName]);
    NSString *title = cu_window_text(row[(id)kCGWindowName]);
    NSNumber *key = @(w.pid);
    NSArray<NSString *> *meta = cache[key];
    if (!meta) {
        NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)w.pid];
        NSString *resolvedPath = app.bundleURL.path ?: app.executableURL.path;
        NSString *resolvedName = app.localizedName;
        meta = @[resolvedPath ?: @"", resolvedName ?: @""];
        cache[key] = meta;
    }
    NSString *path = meta[0];
    NSString *name = meta[1];
    cu_append(out, &w, (path.length ? path : owner).UTF8String, (name.length ? name : owner).UTF8String,
              title.UTF8String);
}

void cu_enumerate(CuList *out, bool catalog, int64_t target, uint64_t token) {
    (void)target;
    @autoreleasepool {
        if (catalog) {
            applications(out, @"/Applications", 0, token);
            applications(out, @"/System/Applications", 0, token);
            NSString *home = NSProcessInfo.processInfo.environment[@"HOME"];
            if (home.length)
                applications(out, [home stringByAppendingPathComponent:@"Applications"], 0, token);
            return;
        }
        CFArrayRef rows = CGWindowListCopyWindowInfo(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
        if (!rows) return;
        NSMutableDictionary<NSNumber *, NSArray<NSString *> *> *cache = [NSMutableDictionary dictionary];
        for (NSDictionary *row in (__bridge NSArray *)rows) {
            if (pc_cu_cancelled(token)) break;
            entry(out, row, cache);
        }
        CFRelease(rows);
    }
}

// /usr/bin/open -g preserves the frontmost application. Never route a failed
// non-activating launch through an activating fallback.
int32_t cu_launch(const char *app, bool foreground, uint64_t token) {
    if (pc_cu_cancelled(token)) return -1;
    char *args[5] = {"/usr/bin/open"};
    int at = 1;
    if (!foreground) args[at++] = "-g";
    if (app[0] != '/') args[at++] = "-a";
    args[at] = (char *)app;
    posix_spawn_file_actions_t files;
    if (posix_spawn_file_actions_init(&files)) return -1;
    int error = 0;
    for (int fd = 0; fd < 3 && !error; fd++)
        error = posix_spawn_file_actions_addopen(&files, fd, "/dev/null", fd ? O_WRONLY : O_RDONLY, 0);
    extern char **environ;
    pid_t pid;
    if (!error) error = posix_spawn(&pid, args[0], &files, NULL, args, environ);
    posix_spawn_file_actions_destroy(&files);
    if (error) return -1;
    int status;
    while (waitpid(pid, &status, 0) < 0)
        if (errno != EINTR) return -1;
    return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : -1;
}
