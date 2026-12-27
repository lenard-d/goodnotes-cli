// The first byte holds globalVersion. The remaining bytes record each accepted write.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int marker, version;
static char value;
void *rocksdb_options_create(void) { return &marker; }
void rocksdb_options_set_create_if_missing(void *p, unsigned char n) {}
void rocksdb_options_set_error_if_exists(void *p, unsigned char n) {}
void rocksdb_options_destroy(void *p) {}
void *rocksdb_open(const void *p, const char *path, char **error) { return fopen(path, "r+b"); }
void rocksdb_close(void *db) { fclose(db); }
void *rocksdb_writeoptions_create(void) { return &marker; }
void rocksdb_writeoptions_set_sync(void *p, unsigned char n) {}
void rocksdb_writeoptions_destroy(void *p) {}
void *rocksdb_writebatch_create(void) { return &marker; }
void rocksdb_writebatch_put(void *p, const char *key, size_t k, const char *value, size_t v) { marker = value[0]; }
void rocksdb_writebatch_destroy(void *p) {}
void rocksdb_write(void *db, const void *p, void *batch, char **error) {
    const char *delay = getenv("FAKE_ROCKS_DELAY");
    if (delay) sleep((unsigned)atoi(delay));
    rewind(db);
    fputc(11, db);
    fseek(db, 0, SEEK_END);
    fputc(marker, db);
}
void rocksdb_free(void *p) { free(p); }
void *rocksdb_readoptions_create(void) { return &marker; }
void rocksdb_readoptions_destroy(void *p) {}
void *rocksdb_create_iterator(void *db, const void *p) { return db; }
void rocksdb_iter_seek(void *p, const char *key, size_t length) { version = fgetc(p); }
unsigned char rocksdb_iter_valid(const void *p) { return version != EOF && version != 255; }
const char *rocksdb_iter_key(const void *p, size_t *length) { *length = 13; return "globalVersion"; }
const char *rocksdb_iter_value(const void *p, size_t *length) { *length = 1; value = version; return &value; }
void rocksdb_iter_get_error(const void *p, char **error) { if (version == 255) *error = strdup("read failed"); }
void rocksdb_iter_destroy(void *p) {}
