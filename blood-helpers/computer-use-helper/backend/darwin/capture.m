#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <dlfcn.h>
#include "../../capture/frame.h"

extern bool cu_screen_locked(void);
extern bool cu_owner(const CuWindow *);

// A late callback owns this object, never the request's frame buffer. The
// block may safely arrive after a timeout, cancellation or helper shutdown.
@interface CuScreenshot : NSObject {
    NSCondition *_ready;
    BOOL _finished;
    SCWindow *_window;
    CGImageRef _image;
    NSString *_message;
}
- (void)complete:(SCWindow *)window image:(CGImageRef)image error:(NSString *)message;
- (int)wait:(CuFrame *)frame token:(uint64_t)token;
- (SCWindow *)window;
- (CGImageRef)image;
@end

@implementation CuScreenshot
- (instancetype)init {
    if ((self = [super init])) _ready = [[NSCondition alloc] init];
    return self;
}
- (void)dealloc {
    [_ready release];
    [_message release];
    [_window release];
    if (_image) CGImageRelease(_image);
    [super dealloc];
}
- (void)complete:(SCWindow *)window image:(CGImageRef)image error:(NSString *)message {
    [_ready lock];
    _window = [window retain];
    _image = image ? CGImageRetain(image) : NULL;
    _message = [message copy];
    _finished = YES;
    [_ready signal];
    [_ready unlock];
}
- (int)wait:(CuFrame *)frame token:(uint64_t)token {
    NSTimeInterval until = NSProcessInfo.processInfo.systemUptime + 4.0;
    [_ready lock];
    while (!_finished && NSProcessInfo.processInfo.systemUptime < until && !pc_cu_cancelled(token))
        [_ready waitUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
    int status = _finished ? 0 : CU_CALLBACK_TIMEOUT;
    if (pc_cu_cancelled(token)) status = CU_CAPTURE_FAILED;
    if (_message) {
        snprintf(frame->error, sizeof(frame->error), "%s", _message.UTF8String);
        status = CU_CAPTURE_FAILED;
    }
    [_ready unlock];
    return status;
}
- (SCWindow *)window {
    return _window;
}
- (CGImageRef)image {
    return _image;
}
@end

static double mode_scale(size_t pixels, size_t units) {
    return units ? fmin(4., fmax(1., (double)pixels / units)) : 1.;
}

static size_t capture_pixels(int32_t points, double scale) {
    double pixels = round(fmax(points, 1) * scale);
    return (size_t)fmin(UINT32_MAX, fmax(1., pixels));
}

static double backing_scale(CuRect frame) {
    CGPoint center = CGPointMake(frame.x + frame.width / 2., frame.y + frame.height / 2.);
    CGDirectDisplayID display = 0;
    uint32_t count = 0;
    if (CGGetDisplaysWithPoint(center, 1, &display, &count) != kCGErrorSuccess || !count)
        display = CGMainDisplayID();
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display);
    if (!mode) return 1.;
    size_t units = CGDisplayModeGetWidth(mode), pixels = CGDisplayModeGetPixelWidth(mode);
    CGDisplayModeRelease(mode);
    return mode_scale(pixels, units);
}

static bool draw(CuFrame *f, CGImageRef image) {
    size_t width = CGImageGetWidth(image), height = CGImageGetHeight(image);
    if (width > INT32_MAX || height > INT32_MAX || !cu_pixels(f, (int32_t)width, (int32_t)height))
        return false;
    CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
    if (!rgb) return false;
    CGContextRef context =
        CGBitmapContextCreate(f->pixels, width, height, 8, width * 4, rgb,
                              kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
    CGColorSpaceRelease(rgb);
    if (!context) return false;
    CGContextSetBlendMode(context, kCGBlendModeCopy);
    CGContextDrawImage(context, CGRectMake(0, 0, width, height), image);
    CGContextRelease(context);
    return true;
}

static int screenshot(CuFrame *f, const CuWindow *w, uint64_t token) API_AVAILABLE(macos(14.0)) {
    CuScreenshot *query = [[[CuScreenshot alloc] init] autorelease];
    CGWindowID identifier = (CGWindowID)w->id;
    pid_t pid = (pid_t)w->pid;
    [SCShareableContent
        getShareableContentExcludingDesktopWindows:YES
                               onScreenWindowsOnly:NO
                                 completionHandler:^(SCShareableContent *content, NSError *error) {
                                     SCWindow *found = nil;
                                     for (SCWindow *item in content.windows) {
                                         if (item.windowID == identifier &&
                                             item.owningApplication.processID == pid) {
                                             found = item;
                                             break;
                                         }
                                     }
                                     [query complete:found image:nil error:error.localizedDescription];
                                 }];
    int status = [query wait:f token:token];
    if (status) return status;
    if (!query.window) return CU_STALE_WINDOW;
    SCContentFilter *filter =
        [[[SCContentFilter alloc] initWithDesktopIndependentWindow:query.window] autorelease];
    SCStreamConfiguration *config = [[[SCStreamConfiguration alloc] init] autorelease];
    double scale = backing_scale(w->frame);
    config.width = capture_pixels(w->frame.width, scale);
    config.height = capture_pixels(w->frame.height, scale);
    if (config.width > 32768 || config.height > 32768 || config.width * config.height > 67108864)
        return CU_CAPTURE_FAILED;
    config.showsCursor = NO;
    config.ignoreShadowsSingleWindow = YES;
    config.pixelFormat = kCVPixelFormatType_32BGRA;
    CuScreenshot *reply = [[[CuScreenshot alloc] init] autorelease];
    [SCScreenshotManager captureImageWithFilter:filter
                                  configuration:config
                              completionHandler:^(CGImageRef image, NSError *error) {
                                  [reply complete:nil image:image error:error.localizedDescription];
                              }];
    status = [reply wait:f token:token];
    if (status) return status;
    return reply.image && draw(f, reply.image) ? CU_SCK : CU_CAPTURE_FAILED;
}

static int legacy(CuFrame *f, const CuWindow *w) {
    typedef CGImageRef (*Capture)(CGRect, CGWindowListOption, CGWindowID, CGWindowImageOption);
    Capture capture = (Capture)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
    if (!capture) {
        snprintf(
            f->error, sizeof(f->error),
            "This macOS version exposes neither ScreenCaptureKit screenshots nor CGWindowListCreateImage.");
        return CU_CAPTURE_FAILED;
    }
    CGImageRef image = capture(CGRectNull, kCGWindowListOptionIncludingWindow, (CGWindowID)w->id,
                               kCGWindowImageBoundsIgnoreFraming | kCGWindowImageBestResolution);
    if (!image) {
        snprintf(f->error, sizeof(f->error), "CoreGraphics returned no window image.");
        return CU_CAPTURE_FAILED;
    }
    bool ok = draw(f, image);
    CGImageRelease(image);
    return ok ? CU_CG : CU_CAPTURE_FAILED;
}

int32_t cu_grab(CuFrame *f, const CuWindow *w, int32_t method, uint64_t token) {
    @autoreleasepool {
        if (!CGPreflightScreenCaptureAccess()) return CU_CAPTURE_DENIED;
        if (cu_screen_locked() || pc_cu_cancelled(token)) return CU_CAPTURE_FAILED;
        if (!cu_owner(w)) return CU_STALE_WINDOW;
        int result = CU_SCK_MISSING;
        if (method == CU_CG)
            result = legacy(f, w);
        else if (@available(macOS 14.0, *))
            result = screenshot(f, w, token);
        if (result > 0 && !cu_owner(w)) return CU_STALE_WINDOW;
        return result;
    }
}
