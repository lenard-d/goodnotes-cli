#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define LOAD(name, result, ...) \
    result (*name)(__VA_ARGS__) = dlsym(library, "rocksdb_" #name); \
    if (!name) { fprintf(stderr, "Missing RocksDB symbol: %s\n", #name); return 1; }

int main(int argc, char **argv) {
    if (argc < 4) return 2;
    void *library = dlopen(argv[1], RTLD_NOW);
    if (!library) {
        fprintf(stderr, "%s\n", dlerror());
        return 1;
    }
    LOAD(options_create, void *, void);
    LOAD(options_destroy, void, void *);
    LOAD(readoptions_create, void *, void);
    LOAD(readoptions_destroy, void, void *);
    LOAD(open_for_read_only, void *, const void *, const char *, unsigned char, char **);
    LOAD(close, void, void *);
    LOAD(create_iterator, void *, void *, const void *);
    LOAD(iter_seek, void, void *, const char *, size_t);
    LOAD(iter_valid, unsigned char, const void *);
    LOAD(iter_next, void, void *);
    LOAD(iter_key, const char *, const void *, size_t *);
    LOAD(iter_value, const char *, const void *, size_t *);
    LOAD(iter_get_error, void, const void *, char **);
    LOAD(iter_destroy, void, void *);
    LOAD(free, void, void *);

    char *error = NULL;
    void *options = options_create();
    void *database = open_for_read_only(options, argv[2], 0, &error);
    options_destroy(options);
    if (!database) {
        fprintf(stderr, "%s\n", error ? error : "Cannot open RocksDB");
        if (error) free(error);
        return 1;
    }

    void *read_options = readoptions_create();
    void *iterator = create_iterator(database, read_options);
    int status = 0;
    for (int argument = 3; argument < argc && !status; argument++) {
        const char *prefix = argv[argument];
        size_t prefix_length = strlen(prefix);
        for (iter_seek(iterator, prefix, prefix_length); iter_valid(iterator); iter_next(iterator)) {
            size_t key_length;
            size_t value_length;
            const char *key = iter_key(iterator, &key_length);
            if (key_length < prefix_length || memcmp(key, prefix, prefix_length) != 0) break;
            const char *value = iter_value(iterator, &value_length);
            if (key_length > UINT32_MAX || value_length > UINT32_MAX) {
                status = 1;
                break;
            }
            uint32_t lengths[] = { (uint32_t)key_length, (uint32_t)value_length };
            if (fwrite(lengths, sizeof(lengths), 1, stdout) != 1 ||
                fwrite(key, 1, key_length, stdout) != key_length ||
                fwrite(value, 1, value_length, stdout) != value_length) {
                status = 1;
                break;
            }
        }
        iter_get_error(iterator, &error);
        if (error) {
            fprintf(stderr, "%s\n", error);
            free(error);
            status = 1;
        }
    }
    iter_destroy(iterator);
    readoptions_destroy(read_options);
    close(database);
    dlclose(library);
    return status;
}
