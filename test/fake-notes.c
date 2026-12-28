// Read-only stand-in for RocksDB. The database is a file with key length, value length, key and value per record.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int marker;
static uint32_t lengths[2];
static char *key, *value;
static int valid;
void *rocksdb_options_create(void) { return &marker; }
void rocksdb_options_destroy(void *p) {}
void *rocksdb_readoptions_create(void) { return &marker; }
void rocksdb_readoptions_destroy(void *p) {}
void *rocksdb_open_for_read_only(const void *p, const char *path, unsigned char n, char **error) { return fopen(path, "rb"); }
void rocksdb_close(void *db) { fclose(db); }
void *rocksdb_create_iterator(void *db, const void *p) { return db; }
void rocksdb_iter_next(void *file) {
    free(key); free(value); key = value = NULL;
    valid = fread(lengths, sizeof(lengths), 1, file) == 1;
    if (!valid) return;
    key = malloc(lengths[0]); value = malloc(lengths[1] + 1);
    valid = fread(key, 1, lengths[0], file) == lengths[0] && fread(value, 1, lengths[1], file) == lengths[1];
}
// The records are sorted. The first key that is not below the prefix is the result.
void rocksdb_iter_seek(void *file, const char *prefix, size_t length) {
    rewind(file);
    do rocksdb_iter_next(file); while (valid && strncmp(key, prefix, length) < 0);
}
unsigned char rocksdb_iter_valid(const void *p) { return valid; }
const char *rocksdb_iter_key(const void *p, size_t *length) { *length = lengths[0]; return key; }
const char *rocksdb_iter_value(const void *p, size_t *length) { *length = lengths[1]; return value; }
void rocksdb_iter_get_error(const void *p, char **error) {}
void rocksdb_iter_destroy(void *p) {}
void rocksdb_free(void *p) { free(p); }
