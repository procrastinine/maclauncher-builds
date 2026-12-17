// xcrun for nxnative preparation: the macOS Metal compiler and linker only. Without MCL_APPLE_METAL_TOOLCHAIN_ROOT every
// request goes to the system xcrun for the macOS SDK. With it, metal and metallib come from that Apple Metal toolchain:
// -f names this program's libexec copies, which run the toolchain's tool with the target SDK version runtime.json
// declares, and --show-sdk-path names a placeholder that those copies remove from the arguments.
#import <Foundation/Foundation.h>
#include <errno.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int fail(NSString *message) {
    fprintf(stderr, "nxnative Metal: %s\n", message.UTF8String); return 1;
}

static NSString *managedRoot(void) {
    NSString *root = NSProcessInfo.processInfo.environment[@"MCL_APPLE_METAL_TOOLCHAIN_ROOT"];
    return root.length ? root : nil;
}

static NSString *runtimeRoot(void) {
    char executable[PATH_MAX]; uint32_t size = sizeof(executable);
    if (_NSGetExecutablePath(executable, &size)) return nil;
    return [[[NSString stringWithUTF8String:executable].stringByResolvingSymlinksInPath stringByDeletingLastPathComponent] stringByDeletingLastPathComponent];
}

static NSString *placeholderSDK(void) {
    return [runtimeRoot() stringByAppendingPathComponent:@"libexec/MacOSX.sdk"];
}

static NSString *targetSDKVersion(void) {
    NSData *bytes = [NSData dataWithContentsOfFile:[runtimeRoot() stringByAppendingPathComponent:@"runtime.json"]];
    NSDictionary *runtime = bytes ? [NSJSONSerialization JSONObjectWithData:bytes options:0 error:NULL] : nil;
    if (![runtime isKindOfClass:NSDictionary.class]) return nil;
    NSDictionary *requirements = runtime[@"requirements"];
    if (![requirements isKindOfClass:NSDictionary.class]) return nil;
    NSDictionary *compiler = requirements[@"metalCompiler"];
    if (![compiler isKindOfClass:NSDictionary.class]) return nil;
    NSString *version = compiler[@"targetSDKVersion"];
    NSCharacterSet *digits = [NSCharacterSet characterSetWithCharactersInString:@"0123456789."];
    if (![version isKindOfClass:NSString.class] || !version.length || [version rangeOfCharacterFromSet:digits.invertedSet].location != NSNotFound) return nil;
    return version;
}

static NSString *managedTool(NSString *tool) {
    NSString *root = managedRoot();
    if (!root.isAbsolutePath || [root rangeOfCharacterFromSet:NSCharacterSet.newlineCharacterSet].location != NSNotFound) return nil;
    root = root.stringByResolvingSymlinksInPath;
    NSDictionary *info = [NSDictionary dictionaryWithContentsOfFile:[root stringByAppendingPathComponent:@"ToolchainInfo.plist"]];
    NSString *identifier = info[@"Identifier"];
    if (![identifier isKindOfClass:NSString.class] || ![identifier hasPrefix:@"com.apple.dt.toolchain.Metal."]) return nil;
    NSString *file = [root stringByAppendingPathComponent:[@"usr/bin" stringByAppendingPathComponent:tool]];
    if (![file.stringByResolvingSymlinksInPath hasPrefix:[root stringByAppendingString:@"/"]] || ![NSFileManager.defaultManager isExecutableFileAtPath:file]) return nil;
    return file;
}

static int execute(NSString *file, NSArray<NSString *> *arguments) {
    char **forwarded = calloc(arguments.count + 2, sizeof(char *));
    if (!forwarded) return fail(@"Cannot allocate Metal compiler arguments.");
    forwarded[0] = strdup(file.fileSystemRepresentation);
    for (NSUInteger index = 0; index < arguments.count; ++index) forwarded[index + 1] = strdup(arguments[index].UTF8String);
    execv(forwarded[0], forwarded);
    return fail([NSString stringWithFormat:@"Cannot execute %@: %s", file, strerror(errno)]);
}

static int forward(NSArray<NSString *> *arguments) {
    return execute(@"/usr/bin/xcrun", [@[@"-sdk", @"macosx"] arrayByAddingObjectsFromArray:arguments]);
}

// metal or metallib of the managed toolchain, with the placeholder SDK removed and the target SDK version added
static int managed(NSString *tool, NSArray<NSString *> *input) {
    NSString *file = managedTool(tool);
    if (!file) return fail(@"The selected Apple Metal toolchain is unavailable or invalid.");
    NSMutableArray<NSString *> *arguments = [NSMutableArray array];
    BOOL sysroot = NO, target = NO, minimum = NO;
    for (NSUInteger index = 0; index < input.count; ++index) {
        NSString *argument = input[index];
        if ([argument isEqual:@"-isysroot"] && index + 1 < input.count && [input[index + 1] isEqual:placeholderSDK()]) { ++index; continue; }
        if ([argument isEqual:[@"-isysroot" stringByAppendingString:placeholderSDK()]]) continue;
        if ([argument hasPrefix:@"-isysroot"] || [argument hasPrefix:@"--sysroot"]) sysroot = YES;
        if ([argument isEqual:@"-target"] || [argument hasPrefix:@"--target"]) target = YES;
        if ([argument hasPrefix:@"-mmacosx-version-min="] || [argument hasPrefix:@"-mmacos-version-min="]) minimum = YES;
        [arguments addObject:argument];
    }
    BOOL query = input.count == 1 && [input[0] isEqual:@"--version"];
    if ([tool isEqual:@"metal"] && !query && !sysroot) {
        NSString *root = NSProcessInfo.processInfo.environment[@"SDKROOT"];
        BOOL sdk = root.length && ([NSFileManager.defaultManager fileExistsAtPath:[root stringByAppendingPathComponent:@"SDKSettings.json"]] ||
                                   [NSFileManager.defaultManager fileExistsAtPath:[root stringByAppendingPathComponent:@"SDKSettings.plist"]]);
        if (!sdk) {
            NSString *version = targetSDKVersion();
            if (!version) return fail(@"The selected native tools do not declare a Metal target SDK.");
            NSMutableArray<NSString *> *added = [NSMutableArray arrayWithObjects:@"-Xclang", [@"-target-sdk-version=" stringByAppendingString:version], nil];
            if (!target && !minimum && !NSProcessInfo.processInfo.environment[@"MACOSX_DEPLOYMENT_TARGET"].length)
                [added addObjectsFromArray:@[@"-target", [@"air64-apple-macosx" stringByAppendingString:version]]];
            [arguments insertObjects:added atIndexes:[NSIndexSet indexSetWithIndexesInRange:NSMakeRange(0, added.count)]];
        }
    }
    return execute(file, arguments);
}

static int tool(NSString *name, NSArray<NSString *> *arguments) {
    if (![name isEqual:@"metal"] && ![name isEqual:@"metallib"]) return fail([@"Unsupported tool: " stringByAppendingString:name]);
    return managedRoot() ? managed(name, arguments) : forward([@[name] arrayByAddingObjectsFromArray:arguments]);
}

static BOOL systemFinds(NSString *name) {
    NSTask *task = [NSTask new]; NSPipe *output = [NSPipe pipe];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/xcrun"]; task.arguments = @[@"-sdk", @"macosx", @"-f", name];
    task.standardOutput = output; task.standardError = [NSFileHandle fileHandleWithNullDevice];
    if (![task launchAndReturnError:NULL]) return NO;
    NSData *bytes = [output.fileHandleForReading readDataToEndOfFile];
    [task waitUntilExit];
    NSString *file = [[[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    return !task.terminationStatus && file.length && [NSFileManager.defaultManager isExecutableFileAtPath:file];
}

static int check(void) {
    for (NSString *name in @[@"metal", @"metallib"]) {
        if (managedRoot() ? !managedTool(name) : !systemFinds(name))
            return fail(managedRoot() ? @"The selected Apple Metal toolchain is unavailable or invalid." : @"The Apple Metal compiler is unavailable.");
        if (managedRoot() && ![NSFileManager.defaultManager isExecutableFileAtPath:[runtimeRoot() stringByAppendingPathComponent:[@"libexec" stringByAppendingPathComponent:name]]])
            return fail(@"The native tools lack their Metal tool entry points.");
    }
    if (managedRoot() && !targetSDKVersion()) return fail(@"The selected native tools do not declare a Metal target SDK.");
    return 0;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        NSArray<NSString *> *all = NSProcessInfo.processInfo.arguments;
        NSString *name = [NSString stringWithUTF8String:argv[0]].lastPathComponent;
        if ([name isEqual:@"metal"] || [name isEqual:@"metallib"]) return tool(name, [all subarrayWithRange:NSMakeRange(1, all.count - 1)]);
        if (argc == 2 && !strcmp(argv[1], "--check-native-metal")) return check();
        NSUInteger position = 1;
        while (position < all.count) {
            if ([all[position] isEqual:@"--kill-cache"]) { ++position; continue; }
            if (([all[position] isEqual:@"-sdk"] || [all[position] isEqual:@"--sdk"]) && position + 1 < all.count) {
                if (![all[position + 1] isEqual:@"macosx"]) return fail(@"This runtime prepares macOS Metal libraries only.");
                position += 2; continue;
            }
            break;
        }
        NSArray<NSString *> *rest = [all subarrayWithRange:NSMakeRange(position, all.count - position)];
        if (!rest.count) return fail(@"Specify metal or metallib.");
        NSString *first = rest[0];
        if ([first isEqual:@"-f"] || [first isEqual:@"-find"] || [first isEqual:@"--find"]) {
            if (rest.count != 2 || (![rest[1] isEqual:@"metal"] && ![rest[1] isEqual:@"metallib"])) return fail(@"Only metal and metallib can be found.");
            if (!managedRoot()) return forward(rest);
            NSString *entry = [runtimeRoot() stringByAppendingPathComponent:[@"libexec" stringByAppendingPathComponent:rest[1]]];
            if (!managedTool(rest[1]) || ![NSFileManager.defaultManager isExecutableFileAtPath:entry]) return fail(@"The selected Apple Metal toolchain is unavailable or invalid.");
            puts(entry.fileSystemRepresentation); return 0;
        }
        if ([first isEqual:@"--show-sdk-path"] || [first isEqual:@"--show-sdk-version"] || [first isEqual:@"--show-sdk-build-version"]) {
            if (rest.count != 1) return fail(@"Unsupported SDK query.");
            if (!managedRoot()) return forward(rest);
            NSString *version = targetSDKVersion();
            if (!version) return fail(@"The selected native tools do not declare a Metal target SDK.");
            puts(([first isEqual:@"--show-sdk-path"] ? placeholderSDK() : [first isEqual:@"--show-sdk-version"] ? version : [@"metal-toolchain-" stringByAppendingString:version]).UTF8String);
            return 0;
        }
        return tool(first, [rest subarrayWithRange:NSMakeRange(1, rest.count - 1)]);
    }
}
