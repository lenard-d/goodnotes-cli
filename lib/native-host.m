#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <mach-o/dyld.h>
#include <dlfcn.h>
#include <unistd.h>

static NSString *job;
static NSDictionary *request;
static void *values;
static NSUInteger stage;
static NSDate *stageStarted;
static NSDate *deadline;
static BOOL importSubmitted;
static void (*originalPresent)(UIViewController *, SEL, UIViewController *, BOOL, void (^)(void));
static void (*originalEnqueue)(NSOperationQueue *, SEL, NSOperation *);

static void fail(NSString *message) {
    fprintf(stderr, "GN CLI native failure: %s\n", message.UTF8String);
    [message writeToFile:[job stringByAppendingPathComponent:@"failure.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    stage = NSUIntegerMax;
}

static void advance(NSUInteger next) {
    stage = next;
    stageStarted = NSDate.date;
    if (stage == NSUIntegerMax) fputs("GN CLI native action submitted\n", stderr);
    else fprintf(stderr, "GN CLI native stage %lu\n", (unsigned long)stage);
}

static void collectControllers(UIViewController *controller, NSMutableSet *result) {
    if (!controller || [result containsObject:controller]) return;
    [result addObject:controller];
    for (UIViewController *child in controller.childViewControllers) collectControllers(child, result);
    collectControllers(controller.presentedViewController, result);
}

static NSSet *visibleControllers(void) {
    NSMutableSet *result = [NSMutableSet new];
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (![scene isKindOfClass:UIWindowScene.class]) continue;
        for (UIWindow *window in ((UIWindowScene *)scene).windows) {
            if (window.isKeyWindow && !window.hidden) collectControllers(window.rootViewController, result);
        }
    }
    return [result filteredSetUsingPredicate:[NSPredicate predicateWithBlock:^BOOL(UIViewController *controller, NSDictionary *bindings) {
        (void)bindings;
        return controller.viewIfLoaded.window != nil && !controller.viewIfLoaded.hidden;
    }]];
}

static UIViewController *uniqueController(NSArray<NSString *> *names) {
    UIViewController *result = nil;
    for (UIViewController *controller in visibleControllers()) {
        if (![names containsObject:NSStringFromClass(controller.class)]) continue;
        if (result) return nil;
        result = controller;
    }
    return result;
}

static void collectViews(UIView *view, NSMutableArray *result) {
    if (!view || view.hidden || !view.window || view.alpha == 0) return;
    [result addObject:view];
    for (UIView *child in view.subviews) collectViews(child, result);
}

static BOOL hasText(UIView *view, NSString *text) {
    NSMutableArray *views = [NSMutableArray new];
    collectViews(view, views);
    for (UIView *item in views) {
        if ([item.accessibilityLabel isEqualToString:text]) return YES;
        if ([item isKindOfClass:UILabel.class] && [((UILabel *)item).text isEqualToString:text]) return YES;
        if ([item isKindOfClass:UIButton.class] && [((UIButton *)item).currentTitle isEqualToString:text]) return YES;
    }
    return NO;
}

static BOOL selectExportAll(void) {
    UIViewController *controller = uniqueController(@[@"GN6App.ActionController"]);
    NSMutableArray<UICollectionViewCell *> *matches = [NSMutableArray new];
    NSMutableArray<UICollectionView *> *collections = [NSMutableArray new];
    NSMutableArray *views = [NSMutableArray new];
    collectViews(controller.viewIfLoaded, views);
    for (UIView *view in views) {
        if (![view isKindOfClass:UICollectionView.class]) continue;
        UICollectionView *collection = (UICollectionView *)view;
        for (UICollectionViewCell *cell in collection.visibleCells) {
            if (!hasText(cell, @"Export All")) continue;
            [matches addObject:cell]; [collections addObject:collection];
        }
    }
    if (matches.count != 1) return NO;
    UICollectionView *collection = collections.firstObject;
    NSIndexPath *index = [collection indexPathForCell:matches.firstObject];
    id<UICollectionViewDelegate> delegate = collection.delegate;
    if (!index || ![delegate respondsToSelector:@selector(collectionView:didSelectItemAtIndexPath:)]) return NO;
    [delegate collectionView:collection didSelectItemAtIndexPath:index];
    return YES;
}

static BOOL selectPDF(UIViewController *options) {
    NSMutableArray *views = [NSMutableArray new];
    collectViews(options.viewIfLoaded, views);
    NSMutableSet<UIButton *> *matches = [NSMutableSet new];
    for (UIView *view in views) {
        if (![NSStringFromClass(view.class) containsString:@"ExportViewButton"] || !hasText(view, @"PDF")) continue;
        NSMutableArray *children = [NSMutableArray new];
        collectViews(view, children);
        for (UIView *child in children) {
            if (![child isKindOfClass:UIButton.class]) continue;
            UIButton *button = (UIButton *)child;
            if (button.enabled && (button.allControlEvents & UIControlEventTouchUpInside)) [matches addObject:button];
        }
    }
    if (matches.count != 1) return NO;
    [matches.anyObject sendActionsForControlEvents:UIControlEventTouchUpInside];
    return YES;
}

static BOOL openNotebook(void) {
    UIViewController *root = nil;
    for (UIViewController *controller in visibleControllers()) {
        if (![NSStringFromClass(controller.class) hasSuffix:@"GN6AppLibraryUI.GoodNotesRootViewController"]) continue;
        if (root) return NO;
        root = controller;
    }
    SEL action = sel_registerName("openDocument:forEvent:");
    if (!root || ![root respondsToSelector:action]) return NO;
    Class eventClass = NSClassFromString(@"GN6AppServices.OpenDocumentUIEvent");
    Ivar document = class_getInstanceVariable(eventClass, "documentId");
    Ivar page = class_getInstanceVariable(eventClass, "pageId");
    if (!document || !page || ivar_getOffset(document) != 120 || ivar_getOffset(page) != 136 || class_getInstanceSize(eventClass) < 152) {
        fail(@"The native open event layout differs from the verified build."); return NO;
    }
    int32_t (*initialize)(void *, void *, const char *, const char *) = dlsym(values, "gnCLIInitializeOpenEvent");
    if (!initialize) { fail(@"The Swift open event helper is unavailable."); return NO; }
    id event = [eventClass alloc];
    unsigned char *storage = (__bridge void *)event;
    if (!initialize(storage + 120, storage + 136, [request[@"document"] UTF8String], [request[@"page"] UTF8String])) {
        fail(@"Invalid native open event IDs."); return NO;
    }
    struct objc_super superCall = { .receiver = event, .super_class = UIEvent.class };
    id initialized = ((id(*)(struct objc_super *, SEL))objc_msgSendSuper)(&superCall, @selector(init));
    return initialized && [UIApplication.sharedApplication sendAction:action to:root from:nil forEvent:initialized];
}

static void presentImport(UIViewController *controller, SEL selector, UIViewController *presented, BOOL animated, void (^completion)(void)) {
    fprintf(stderr, "GN CLI import presentation %s\n", object_getClassName(presented));
    if ([presented isKindOfClass:UIAlertController.class]) {
        UIAlertController *alert = (UIAlertController *)presented;
        fprintf(stderr, "GN CLI import alert %s: %s\n", alert.title.UTF8String ?: "", alert.message.UTF8String ?: "");
        if ([alert.title isEqualToString:@"Failed to import file"]) {
            fail([NSString stringWithFormat:@"Goodnotes refused the import: %@", alert.message ?: alert.title]); return;
        }
    }
    if ([presented isKindOfClass:UIDocumentPickerViewController.class]) {
        UIDocumentPickerViewController *picker = (UIDocumentPickerViewController *)presented;
        id<UIDocumentPickerDelegate> delegate = picker.delegate;
        if ((id)delegate == controller && [NSStringFromClass(controller.class) hasSuffix:@".FoldersViewController"]) {
            if (importSubmitted || ![delegate respondsToSelector:@selector(documentPicker:didPickDocumentsAtURLs:)]) { fail(@"Unexpected native import picker."); return; }
            NSURL *file = [NSURL fileURLWithPath:request[@"input"]];
            if (![NSFileManager.defaultManager isReadableFileAtPath:file.path]) { fail(@"The staged import file is unavailable."); return; }
            importSubmitted = YES;
            dispatch_async(dispatch_get_main_queue(), ^{
                [delegate documentPicker:picker didPickDocumentsAtURLs:@[file]];
                fputs("GN CLI submitted native import\n", stderr);
            });
            return;
        }
    }
    originalPresent(controller, selector, presented, animated, completion);
}

static void enqueueImport(NSOperationQueue *queue, SEL selector, NSOperation *operation) {
    if ([NSStringFromClass(operation.class) isEqualToString:@"GN6AppServices.ImportFileOperation"]) {
        Ivar folder = class_getInstanceVariable(operation.class, "folderId");
        int32_t (*setFolder)(void *, const char *) = dlsym(values, "gnCLISetImportFolder");
        if (!folder || ivar_getOffset(folder) != 264 || class_getInstanceSize(operation.class) < 280 ||
            !operation.isReady || operation.isExecuting || !setFolder ||
            !setFolder((unsigned char *)(__bridge void *)operation + 264, [request[@"parent"] UTF8String])) {
            [operation cancel]; fail(@"The native import destination layout or value is invalid."); return;
        }
        fputs("GN CLI set native import destination before enqueue\n", stderr);
    }
    originalEnqueue(queue, selector, operation);
}

static BOOL startImport(void) {
    UIViewController *folders = nil;
    for (UIViewController *controller in visibleControllers()) {
        if (![NSStringFromClass(controller.class) hasSuffix:@".FoldersViewController"]) continue;
        if (folders) return NO;
        folders = controller;
    }
    SEL select = sel_registerName("selectImportDocument");
    if (!folders || ![folders respondsToSelector:select]) return NO;
    originalPresent = (void *)method_setImplementation(class_getInstanceMethod(UIViewController.class, @selector(presentViewController:animated:completion:)), (IMP)presentImport);
    originalEnqueue = (void *)method_setImplementation(class_getInstanceMethod(NSOperationQueue.class, @selector(addOperation:)), (IMP)enqueueImport);
    ((void(*)(id,SEL))objc_msgSend)(folders, select);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        for (UIViewController *controller in visibleControllers()) fprintf(stderr, "GN CLI import controller %s\n", object_getClassName(controller));
    });
    return YES;
}

static void tick(void) {
    if (stage == NSUIntegerMax) return;
    if ([deadline timeIntervalSinceNow] <= 0) { fail(@"The native operation timed out."); return; }
    NSTimeInterval elapsed = -stageStarted.timeIntervalSinceNow;
    if (stage == 0 && elapsed > 10 && elapsed < 10.25) {
        for (UIViewController *controller in visibleControllers()) fprintf(stderr, "GN CLI visible controller %s\n", object_getClassName(controller));
    }
    if (stage == 0 && access([[job stringByAppendingPathComponent:@"ready"] fileSystemRepresentation], F_OK) == 0) {
        if ([request[@"operation"] isEqualToString:@"import"]) {
            if (startImport()) { advance(NSUIntegerMax); return; }
        } else if (openNotebook()) advance(1);
    } else if (stage == 1 && elapsed >= 2) {
        UIViewController *editor = uniqueController(@[@"GN6App.MultipleDocumentViewController"]);
        SEL share = sel_registerName("shareAndExport");
        if (editor && [editor respondsToSelector:share]) { ((void(*)(id,SEL))objc_msgSend)(editor, share); advance(2); }
    } else if (stage == 2 && elapsed >= 2) {
        if (selectExportAll()) advance(3);
    } else if (stage == 3 && elapsed >= 2) {
        UIViewController *options = uniqueController(@[@"GN6App.ExportOptionsViewController", @"GN6App.ExportOptionsViewControllerV2"]);
        if (options && selectPDF(options)) advance(4);
    } else if (stage == 4 && elapsed >= 1) {
        UIViewController *options = uniqueController(@[@"GN6App.ExportOptionsViewController", @"GN6App.ExportOptionsViewControllerV2"]);
        SEL submit = sel_registerName("didTapExportButton");
        if (options && [options respondsToSelector:submit]) {
            ((void(*)(id,SEL))objc_msgSend)(options, submit);
            fputs("GN CLI submitted native PDF export\n", stderr);
            advance(NSUIntegerMax); return;
        }
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 4), dispatch_get_main_queue(), ^{ tick(); });
}

__attribute__((constructor)) static void startNativeHost(void) {
    const char *path = getenv("GN_CLI_JOB");
    if (!path) return;
    job = [NSString stringWithUTF8String:path];
    request = [NSJSONSerialization JSONObjectWithData:[NSData dataWithContentsOfFile:[job stringByAppendingPathComponent:@"request.json"]] options:0 error:nil];
    if (![@[@"export-pdf", @"import"] containsObject:request[@"operation"]]) { fail(@"Unknown native operation."); return; }
    NSString *runtime = NSProcessInfo.processInfo.environment[@"GN_CLI_RUNTIME"];
    values = dlopen([[runtime stringByAppendingPathComponent:@"values.dylib"] fileSystemRepresentation], RTLD_NOW | RTLD_LOCAL);
    if (!values) { fail([NSString stringWithFormat:@"Cannot load the Swift value helper: %s", dlerror()]); return; }
    int32_t (*validate)(uint64_t, uint64_t, const char *) = dlsym(values, "gnCLIValidateIdentityLiteral");
    if (!validate) { fail(@"The Swift identity validator is unavailable."); return; }
    intptr_t slide = 0;
    BOOL foundExecutable = NO;
    for (uint32_t index = 0; index < _dyld_image_count(); index++) {
        if (_dyld_get_image_header(index)->filetype != MH_EXECUTE) continue;
        if (foundExecutable) { fail(@"More than one main executable is loaded."); return; }
        slide = _dyld_get_image_vmaddr_slide(index); foundExecutable = YES;
    }
    if (!foundExecutable) { fail(@"The main executable is unavailable."); return; }
    uint64_t pointer = strtoull([request[@"literalAddress"] UTF8String], NULL, 10) + (uint64_t)slide - 32;
    if (!validate(strtoull([request[@"firstWord"] UTF8String], NULL, 10), pointer | 0x8000000000000000ULL, [request[@"identity"] UTF8String])) {
        fail(@"The offline identity literal failed its runtime check."); return;
    }
    [NSUserDefaults.standardUserDefaults setObject:@[@"en"] forKey:@"AppleLanguages"];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (UIApplication.sharedApplication.connectedScenes.count == 0) [UIApplication.sharedApplication requestSceneSessionActivation:nil userActivity:nil options:nil errorHandler:^(NSError *error) { (void)error; }];
    });
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (UIApplication.sharedApplication.connectedScenes.count != 0) return;
        Class nativeApp = NSClassFromString(@"NSApplication");
        id app = ((id(*)(id,SEL))objc_msgSend)(nativeApp, sel_registerName("sharedApplication"));
        id delegate = ((id(*)(id,SEL))objc_msgSend)(app, sel_registerName("delegate"));
        SEL create = sel_registerName("_createNewSceneInForegroundWithCompletionHandler:");
        if ([delegate respondsToSelector:create]) ((void(*)(id,SEL,id))objc_msgSend)(delegate, create, ^{});
    });
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        deadline = [NSDate dateWithTimeIntervalSinceNow:120]; advance(0); tick();
    });
}
