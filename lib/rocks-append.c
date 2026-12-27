#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

// Exit code for a failure that certainly happened before the write. After the write starts, the exit code is 1.
#define NOT_WRITTEN 3

#define LOAD(name, result, ...) \
    result (*name)(__VA_ARGS__) = dlsym(library, "rocksdb_" #name); \
    if (!name) { fprintf(stderr, "Missing RocksDB symbol: %s\n", #name); return NOT_WRITTEN; }

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    void *library = dlopen(argv[1], RTLD_NOW);
    if (!library) {
        fprintf(stderr, "%s\n", dlerror());
        return NOT_WRITTEN;
    }
    LOAD(options_create, void *, void);
    LOAD(options_set_create_if_missing, void, void *, unsigned char);
    LOAD(options_set_error_if_exists, void, void *, unsigned char);
    LOAD(options_destroy, void, void *);
    LOAD(open, void *, const void *, const char *, char **);
    LOAD(close, void, void *);
    LOAD(writeoptions_create, void *, void);
    LOAD(writeoptions_set_sync, void, void *, unsigned char);
    LOAD(writeoptions_destroy, void, void *);
    LOAD(writebatch_create, void *, void);
    LOAD(writebatch_put, void, void *, const char *, size_t, const char *, size_t);
    LOAD(writebatch_destroy, void, void *);
    LOAD(write, void, void *, const void *, void *, char **);
    LOAD(free, void, void *);

    void *batch = writebatch_create();
    uint32_t lengths[2];
    char key[256];
    char value[8192];
    int count = 0;
    for (;;) {
        size_t received = fread(lengths, 1, sizeof(lengths), stdin);
        if (received == 0 && feof(stdin)) break;
        if (received != sizeof(lengths) || !lengths[0] || !lengths[1] ||
            lengths[0] > sizeof(key) || lengths[1] > sizeof(value) ||
            fread(key, 1, lengths[0], stdin) != lengths[0] ||
            fread(value, 1, lengths[1], stdin) != lengths[1]) {
            fprintf(stderr, "Invalid lab record\n");
            writebatch_destroy(batch);
            return NOT_WRITTEN;
        }
        writebatch_put(batch, key, lengths[0], value, lengths[1]);
        count++;
    }
    if (!count) {
        writebatch_destroy(batch);
        return NOT_WRITTEN;
    }

    void *options = options_create();
    options_set_create_if_missing(options, 0);
    options_set_error_if_exists(options, 0);
    char *error = NULL;
    void *database = open(options, argv[2], &error);
    options_destroy(options);
    if (!database) {
        fprintf(stderr, "%s\n", error ? error : "Cannot create lab database");
        if (error) free(error);
        writebatch_destroy(batch);
        return NOT_WRITTEN;
    }
    void *write_options = writeoptions_create();
    writeoptions_set_sync(write_options, 1);
    write(database, write_options, batch, &error);
    writebatch_destroy(batch);
    writeoptions_destroy(write_options);
    close(database);
    const int status = error ? 1 : 0;
    if (error) {
        fprintf(stderr, "%s\n", error);
        free(error);
    }
    dlclose(library);
    return status;
}
