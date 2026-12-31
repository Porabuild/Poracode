// Run with a rendered card PNG. Never replace or inspect the user's clipboard.
#import <AppKit/AppKit.h>
#include "../packages/shell_desktop/share_image.c"

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 2) return 2;
        NSData *bytes = [NSData dataWithContentsOfFile:[NSString stringWithUTF8String:argv[1]]];
        NSBitmapImageRep *card = [NSBitmapImageRep imageRepWithData:bytes];
        if (!card || card.pixelsWide != 1200 || card.pixelsHigh <= 0 || card.pixelsHigh > 1024) return 3;
        NSPasteboard *board = [NSPasteboard pasteboardWithUniqueName];
        if (!board) return 4;
        BOOL ok = write_png(board, bytes.bytes, bytes.length) &&
                  [[board dataForType:NSPasteboardTypePNG] isEqualToData:bytes];
        [board releaseGlobally];
        return ok ? 0 : 5;
    }
}
