#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Security/Security.h>
#include <unistd.h>

static SecRequirementRef team_requirement(NSString *team) {
    NSCharacterSet *permitted =
        [NSCharacterSet characterSetWithCharactersInString:@"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"];
    if (![team isKindOfClass:NSString.class] || team.length != 10 ||
        [team rangeOfCharacterFromSet:permitted.invertedSet].location != NSNotFound)
        return NULL;
    NSString *text =
        [NSString stringWithFormat:@"anchor apple generic and certificate leaf[subject.OU] = \"%@\"", team];
    SecRequirementRef result = NULL;
    if (SecRequirementCreateWithString((CFStringRef)text, kSecCSDefaultFlags, &result) != errSecSuccess)
        return NULL;
    return result;
}

static bool same_team(void) {
    SecCodeRef self = NULL, parent = NULL;
    CFDictionaryRef data = NULL;
    SecRequirementRef requirement = NULL;
    pid_t pid = getppid();
    bool valid = false;
    if (pid <= 1 || SecCodeCopySelf(kSecCSDefaultFlags, &self) != errSecSuccess) return false;
    if (SecCodeCopySigningInformation((SecStaticCodeRef)self, kSecCSSigningInformation, &data) ==
        errSecSuccess) {
        NSString *team = ((__bridge NSDictionary *)data)[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
        requirement = team_requirement(team);
        if (requirement) {
            NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributePid : @(pid)};
            valid = SecCodeCheckValidity(self, kSecCSDefaultFlags, requirement) == errSecSuccess &&
                    SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes,
                                                   kSecCSDefaultFlags, &parent) == errSecSuccess &&
                    SecCodeCheckValidity(parent, kSecCSDefaultFlags, requirement) == errSecSuccess &&
                    getppid() == pid;
        }
    }
    if (requirement) CFRelease(requirement);
    if (data) CFRelease(data);
    if (parent) CFRelease(parent);
    CFRelease(self);
    return valid;
}

bool cu_screen_locked(void) {
    CFDictionaryRef current = CGSessionCopyCurrentDictionary();
    if (!current) return false;
    NSDictionary *session = (__bridge NSDictionary *)current;
    id locked = session[@"CGSSessionScreenIsLocked"];
    id console = session[(__bridge NSString *)kCGSessionOnConsoleKey];
    bool result = ([locked isKindOfClass:NSNumber.class] && [locked boolValue]) ||
                  ([console isKindOfClass:NSNumber.class] && ![console boolValue]);
    CFRelease(current);
    return result;
}

uint32_t pc_cu_probe(void) {
    @autoreleasepool {
        static dispatch_once_t once;
        static bool valid;
        dispatch_once(&once, ^{
            valid = same_team();
        });
        // Neither probe presents the TCC grant prompt.
        return (AXIsProcessTrusted() ? 1 : 0) | (CGPreflightScreenCaptureAccess() ? 2 : 0) |
               (cu_screen_locked() ? 4 : 0) | (valid ? 8 : 0);
    }
}

bool cu_signed(void) {
    return (pc_cu_probe() & 8) != 0;
}
