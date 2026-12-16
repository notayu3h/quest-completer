// Dummy "game" process for macOS.
//
// Discord's process observer only reports applications that own a window, so a
// bare run loop is invisible to it. This lives inside a fake .app bundle named
// after a game Discord detects, shows a small window (which is what makes it
// observable and gives it a window handle), and exits on SIGTERM or -duration.
#import <Cocoa/Cocoa.h>
#import <signal.h>

static double gDuration = 0;
static const char *gTitle = NULL;

static void onSignal(int sig) {
    (void)sig;
    exit(0);
}

@interface DummyGame : NSObject {
  @public
    NSWindow *window;
    NSTextField *clockLabel;
    NSDate *startedAt;
}
@end

@implementation DummyGame

- (void)tick {
    double left = gDuration - [[NSDate date] timeIntervalSinceDate:startedAt];
    if (left <= 0) {
        exit(0);
    }
    int total = (int)left;
    [clockLabel setStringValue:[NSString stringWithFormat:@"%d:%02d left", total / 60, total % 60]];
}

- (void)build:(NSString *)title {
    NSRect frame = NSMakeRect(0, 0, 320, 150);
    window = [[NSWindow alloc] initWithContentRect:frame
                                         styleMask:NSWindowStyleMaskTitled  // not closable: closing it would stop detection
                                           backing:NSBackingStoreBuffered
                                             defer:NO];
    [window setTitle:[title stringByAppendingString:@" — running"]];
    [window setReleasedWhenClosed:NO];
    [window setBackgroundColor:[NSColor colorWithSRGBRed:0.05 green:0.06 blue:0.09 alpha:1.0]];

    NSView *content = [window contentView];

    NSTextField *name = [[NSTextField alloc] initWithFrame:NSMakeRect(24, 84, 272, 26)];
    [name setStringValue:title];
    [name setEditable:NO];
    [name setBordered:NO];
    [name setDrawsBackground:NO];
    [name setTextColor:[NSColor colorWithSRGBRed:0.91 green:0.92 blue:0.95 alpha:1.0]];
    [name setFont:[NSFont systemFontOfSize:17 weight:NSFontWeightSemibold]];
    [content addSubview:name];

    NSTextField *hint = [[NSTextField alloc] initWithFrame:NSMakeRect(24, 62, 272, 18)];
    [hint setStringValue:@"Pretending to be running for Discord"];
    [hint setEditable:NO];
    [hint setBordered:NO];
    [hint setDrawsBackground:NO];
    [hint setTextColor:[NSColor colorWithSRGBRed:0.55 green:0.58 blue:0.65 alpha:1.0]];
    [hint setFont:[NSFont systemFontOfSize:11]];
    [content addSubview:hint];

    clockLabel = [[NSTextField alloc] initWithFrame:NSMakeRect(24, 26, 272, 22)];
    [clockLabel setEditable:NO];
    [clockLabel setBordered:NO];
    [clockLabel setDrawsBackground:NO];
    [clockLabel setTextColor:[NSColor colorWithSRGBRed:0.35 green:0.68 blue:0.36 alpha:1.0]];
    [clockLabel setFont:[NSFont monospacedDigitSystemFontOfSize:13 weight:NSFontWeightMedium]];
    [content addSubview:clockLabel];

    // No traffic lights: minimizing or closing would drop it out of the observer.
    [[window standardWindowButton:NSWindowCloseButton] setHidden:YES];
    [[window standardWindowButton:NSWindowMiniaturizeButton] setHidden:YES];
    [[window standardWindowButton:NSWindowZoomButton] setHidden:YES];

    [window center];
    // orderFrontRegardless shows the window without stealing focus from the app
    // the user is actually in.
    [window orderFrontRegardless];
}

@end

int main(int argc, char *argv[]) {
    @autoreleasepool {
        for (int i = 1; i < argc; i++) {
            if (!strcmp(argv[i], "-duration") && i + 1 < argc) {
                gDuration = atof(argv[++i]);
            } else if (!strcmp(argv[i], "-title") && i + 1 < argc) {
                gTitle = argv[++i];
            }
        }

        signal(SIGTERM, onSignal);
        signal(SIGINT, onSignal);
        signal(SIGHUP, onSignal);

        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];

        DummyGame *game = [[DummyGame alloc] init];
        game->startedAt = [NSDate date];
        [game build:gTitle ? [NSString stringWithUTF8String:gTitle] : @"Game"];

        [NSTimer scheduledTimerWithTimeInterval:1.0
                                        target:game
                                      selector:@selector(tick)
                                      userInfo:nil
                                       repeats:YES];
        if (gDuration > 0) {
            [NSTimer scheduledTimerWithTimeInterval:gDuration
                                             target:game
                                           selector:@selector(tick)
                                           userInfo:nil
                                            repeats:NO];
        }
        [game tick];

        [app run];
    }
    return 0;
}
