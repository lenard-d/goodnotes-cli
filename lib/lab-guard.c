#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

__attribute__((constructor)) static void guardLabLaunch(void) {
    const char *fixture = getenv("HOME");
    const char *fixedFixture = getenv("CFFIXED_USER_HOME");
    const char *runtime = getenv("GN_CLI_RUNTIME");
    const char *injected = getenv("DYLD_INSERT_LIBRARIES");
    const char *mode = getenv("GN_CLI_OFFLINE");
    char expected[PATH_MAX];
    char marker[PATH_MAX];
    struct stat metadata;
    if (!fixture || !fixedFixture || !runtime || !injected || !mode ||
        strcmp(fixture, fixedFixture) != 0 || strcmp(mode, "replay") != 0) _exit(79);
    if (snprintf(expected, sizeof(expected), "%s/fixture", runtime) >= (int)sizeof(expected) ||
        strcmp(fixture, expected) != 0) _exit(79);
    if (snprintf(expected, sizeof(expected), "%s/offline.dylib", runtime) >= (int)sizeof(expected) ||
        strcmp(injected, expected) != 0) _exit(79);
    if (snprintf(marker, sizeof(marker), "%s/Library/.goodnotes-cli-lab.json", fixture) >= (int)sizeof(marker) ||
        lstat(marker, &metadata) != 0 || !S_ISREG(metadata.st_mode)) _exit(79);
    fputs("GN CLI startup guard passed\n", stderr);
}
