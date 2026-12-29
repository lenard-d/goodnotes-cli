#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define LOAD(name, result, ...) \
    result (*name)(__VA_ARGS__) = dlsym(library, "rocksdb_" #name); \
    if (!name) { fprintf(stderr, "Missing RocksDB symbol: %s\n", #name); return LOAD_FAILED; }

// Exit code for a refusal that certainly happened before the write.
#define NOT_WRITTEN 3

// Compares the stored globalVersion with the expected bytes in lowercase hex.
#define LOAD_FAILED 0
static int version_matches(void *library, void *database, const char *expected) {
    LOAD(readoptions_create, void *, void);
    LOAD(readoptions_destroy, void, void *);
    LOAD(create_iterator, void *, void *, const void *);
    LOAD(iter_seek, void, void *, const char *, size_t);
    LOAD(iter_valid, unsigned char, const void *);
    LOAD(iter_key, const char *, const void *, size_t *);
    LOAD(iter_value, const char *, const void *, size_t *);
    LOAD(iter_get_error, void, const void *, char **);
    LOAD(iter_destroy, void, void *);
    LOAD(free, void, void *);
    static const char name[] = "globalVersion";
    const size_t name_length = sizeof(name) - 1;
    void *read_options = readoptions_create();
    void *iterator = create_iterator(database, read_options);
    int matches = 0;
    iter_seek(iterator, name, name_length);
    if (iter_valid(iterator)) {
        size_t key_length, value_length;
        const char *key = iter_key(iterator, &key_length);
        const char *value = iter_value(iterator, &value_length);
        matches = key_length == name_length && memcmp(key, name, name_length) == 0 &&
            value_length > 0 && strlen(expected) == 2 * value_length;
        for (size_t i = 0; matches && i < value_length; i++) {
            char hex[3];
            snprintf(hex, sizeof(hex), "%02x", (unsigned char)value[i]);
            matches = memcmp(hex, expected + 2 * i, 2) == 0;
        }
    }
    char *error = NULL;
    iter_get_error(iterator, &error);
    if (error) {
        fprintf(stderr, "%s\n", error);
        free(error);
        matches = 0;
    }
    iter_destroy(iterator);
    readoptions_destroy(read_options);
    return matches;
}
#undef LOAD_FAILED
#define LOAD_FAILED NOT_WRITTEN

int main(int argc, char **argv) {
    if (argc != 3 && argc != 4) return 2;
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
    // The input starts with the number of records and must end after the last one. If the sender dies during
    // the transfer, its pipe closes like a normal end, so only this number shows that records are missing.
    uint32_t count = 0;
    if (fread(&count, sizeof(count), 1, stdin) != 1 || !count) {
        fprintf(stderr, "The batch has no record count. Nothing was written.\n");
        writebatch_destroy(batch);
        return NOT_WRITTEN;
    }
    for (uint32_t i = 0; i < count; i++) {
        if (fread(lengths, 1, sizeof(lengths), stdin) != sizeof(lengths) || !lengths[0] || !lengths[1] ||
            lengths[0] > sizeof(key) || lengths[1] > sizeof(value) ||
            fread(key, 1, lengths[0], stdin) != lengths[0] ||
            fread(value, 1, lengths[1], stdin) != lengths[1]) {
            fprintf(stderr, "The batch is incomplete or invalid. Nothing was written.\n");
            writebatch_destroy(batch);
            return NOT_WRITTEN;
        }
        writebatch_put(batch, key, lengths[0], value, lengths[1]);
    }
    if (fgetc(stdin) != EOF || ferror(stdin)) {
        fprintf(stderr, "The batch has unexpected data after its last record. Nothing was written.\n");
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
    // Opening the database takes the RocksDB writer lock. A direct writer must still see the
    // version it planned from, otherwise its keys would replace another writer's events.
    // The isolated lab calls this tool without an expected version.
    if (argc == 4 && !version_matches(library, database, argv[3])) {
        fprintf(stderr, "The event version changed or is unreadable. Nothing was written.\n");
        writebatch_destroy(batch);
        close(database);
        dlclose(library);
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
