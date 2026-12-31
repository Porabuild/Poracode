#import "../../backend/darwin/ax.h"
#include "expect.h"

// The production fallback should see the exact CoreGraphics set exposed
// to the client. Never query real windows from this fixture.
static NSArray *rows;
static CFArrayRef copy_rows(CGWindowListOption options, CGWindowID target) {
    EXPECT(options == (kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements));
    EXPECT(target == kCGNullWindowID);
    return (CFArrayRef)CFRetain((CFArrayRef)rows);
}
#define CGWindowListCopyWindowInfo copy_rows
#import "../../backend/darwin/ax_window.m"
#undef CGWindowListCopyWindowInfo

bool cu_add(CuTree *tree, uint32_t parent, void *owned) {
    (void)tree;
    (void)parent;
    (void)owned;
    abort();
}
int32_t pc_cu_cancelled(uint64_t id) {
    (void)id;
    abort();
}

static NSDictionary *window(int pid, int width, double opacity, NSString *title) {
    NSDictionary *bounds =
        [(NSDictionary *)CGRectCreateDictionaryRepresentation(CGRectMake(0, 0, width, 200)) autorelease];
    return @{
        (id)kCGWindowNumber : @7,
        (id)kCGWindowLayer : @0,
        (id)kCGWindowBounds : bounds,
        (id)kCGWindowOwnerPID : @(pid),
        (id)kCGWindowOwnerName : @"Editor",
        (id)kCGWindowName : title,
        (id)kCGWindowAlpha : @(opacity)
    };
}

static void titles(void) {
    AXUIElementRef a = (AXUIElementRef)(uintptr_t)1, b = (AXUIElementRef)(uintptr_t)2;
    TitleMatches found = {0};
    consider(&found, a, @"Editor", @"Preview");
    consider(&found, a, @"Editor", nil);
    EXPECT(!unambiguous(found.count, true));
    consider(&found, b, @"Editor", @"Editor");
    EXPECT(unambiguous(found.count, true) && found.candidate == b);
    EXPECT(!unambiguous(found.count, false));
    consider(&found, a, @"Editor", @"Editor");
    EXPECT(!unambiguous(found.count, true));
    found = (TitleMatches){0};
    consider(&found, a, @"", nil);
    EXPECT(unambiguous(found.count, true) && found.candidate == a);
    consider(&found, b, @"", @"Editor");
    EXPECT(!unambiguous(found.count, true));
}

int main(void) {
    @autoreleasepool {
        titles();
        CuWindow w = {.id = 7, .pid = 42};
        NSDictionary *editor = window(42, 500, 1, @"Editor");
        rows = @[];
        EXPECT(!only_window(&w));
        rows = @[ editor, window(37, 500, 1, @"Editor") ];
        EXPECT(only_window(&w));
        // A sole remaining window for this PID may be a different one.
        CuWindow replaced = w;
        replaced.id++;
        EXPECT(!only_window(&replaced));
        rows = @[ editor, window(42, 500, 1, @"Second") ];
        EXPECT(!only_window(&w));
        rows = @[ editor, window(42, 1, 1, @"Helper") ];
        EXPECT(only_window(&w));
        rows = @[ editor, window(42, 500, 0, @"Transparent") ];
        EXPECT(only_window(&w));
        rows = @[ editor, window(42, 500, 1, @"Poracode Computer Use Overlay") ];
        EXPECT(only_window(&w));
        rows = @[ editor, window(42, 500, 1, @"Poracode Computer Use Overlay 2") ];
        EXPECT(!only_window(&w));
        rows = nil;
        puts("AX fallback uses the visible CoreGraphics window set");
    }
}
