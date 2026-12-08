#import <CloudKit/CloudKit.h>
#import <Foundation/Foundation.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>
#import <stdio.h>

@interface GNCLICloudDatabase : NSObject
@property CKDatabaseScope databaseScope;
@end

@implementation GNCLICloudDatabase
- (void)addOperation:(CKDatabaseOperation *)operation {
    if ([operation isKindOfClass:CKQueryOperation.class]) {
        #pragma clang diagnostic push
        #pragma clang diagnostic ignored "-Wdeprecated-declarations"
        void (^completion)(CKQueryCursor *, NSError *) = ((CKQueryOperation *)operation).queryCompletionBlock;
        #pragma clang diagnostic pop
        if (completion) dispatch_async(dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{
            completion(nil, [NSError errorWithDomain:CKErrorDomain code:CKErrorNetworkUnavailable userInfo:nil]);
        });
    }
}
@end

@interface GNCLICloudContainer : NSObject
@property (copy) NSString *containerIdentifier;
@property (strong) GNCLICloudDatabase *privateCloudDatabase;
@property (strong) GNCLICloudDatabase *publicCloudDatabase;
@property (strong) GNCLICloudDatabase *sharedCloudDatabase;
@end

@implementation GNCLICloudContainer
- (GNCLICloudDatabase *)databaseWithDatabaseScope:(CKDatabaseScope)scope {
    switch (scope) {
        case CKDatabaseScopePrivate: return self.privateCloudDatabase;
        case CKDatabaseScopeShared: return self.sharedCloudDatabase;
        default: return self.publicCloudDatabase;
    }
}
- (void)accountStatusWithCompletionHandler:(void (^)(CKAccountStatus, NSError *))completion {
    if (completion) dispatch_async(dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{ completion(CKAccountStatusNoAccount, nil); });
}
- (void)fetchUserRecordIDWithCompletionHandler:(void (^)(CKRecordID *, NSError *))completion {
    if (completion) dispatch_async(dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{
        completion(nil, [NSError errorWithDomain:CKErrorDomain code:CKErrorNotAuthenticated userInfo:nil]);
    });
}
- (void)addOperation:(CKDatabaseOperation *)operation {
    [self.publicCloudDatabase addOperation:operation];
}
@end

static id localContainer(id receiver, SEL selector, NSString *identifier) {
    (void)receiver;
    (void)selector;
    GNCLICloudContainer *container = [GNCLICloudContainer new];
    container.containerIdentifier = identifier;
    container.privateCloudDatabase = [GNCLICloudDatabase new];
    container.publicCloudDatabase = [GNCLICloudDatabase new];
    container.sharedCloudDatabase = [GNCLICloudDatabase new];
    container.privateCloudDatabase.databaseScope = CKDatabaseScopePrivate;
    container.publicCloudDatabase.databaseScope = CKDatabaseScopePublic;
    container.sharedCloudDatabase.databaseScope = CKDatabaseScopeShared;
    return container;
}

static id defaultContainer(id receiver, SEL selector) {
    return localContainer(receiver, selector, @"local.codex.goodnotes.lab.cli");
}

static WKNavigation *skipWebPage(WKWebView *view, SEL selector, NSURL *file, NSURL *access) {
    (void)view; (void)selector; (void)file; (void)access;
    return nil;
}

__attribute__((constructor)) static void installOfflineHooks(void) {
    @autoreleasepool {
        if (![[NSBundle mainBundle].bundleIdentifier hasPrefix:@"local.codex.goodnotes.lab.cli."]) _Exit(83);
        method_setImplementation(class_getClassMethod(CKContainer.class, @selector(containerWithIdentifier:)), (IMP)localContainer);
        method_setImplementation(class_getClassMethod(CKContainer.class, @selector(defaultContainer)), (IMP)defaultContainer);
        method_setImplementation(class_getInstanceMethod(WKWebView.class, @selector(loadFileURL:allowingReadAccessToURL:)), (IMP)skipWebPage);
        fputs("GN CLI offline hooks ready\n", stderr);
    }
}
