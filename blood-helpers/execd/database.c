// Prepared statements are scoped by the Blood caller. The only paths opened
// read-only use SQLite's immutable URI mode, avoiding recovery or sidecars
// before the store and root identity have been checked.
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#endif
#include <sqlite3.h>
#include <stdint.h>
#include <string.h>
#include <stdlib.h>
#include <limits.h>

static char *immutable(const char *path) {
    sqlite3_vfs *vfs = sqlite3_vfs_find(NULL);
    if (!vfs || vfs->mxPathname <= 0) return NULL;
    int n = vfs->mxPathname + 1;
    char *full = calloc(n, 1);
    if (!full) return NULL;
    int rc = vfs->xFullPathname(vfs, path, n, full);
    if ((rc & 255) != SQLITE_OK) { free(full); return NULL; }
    char *s = full;
#ifdef _WIN32
    for (char *p = s; *p; ++p) if (*p == '\\') *p = '/';
    if (!strncmp(s, "//?/UNC/", 8)) { s += 6; *s = '/'; }
    else if (!strncmp(s, "//?/", 4)) s += 4;
#endif
    char *result = malloc(strlen(s) * 3 + 32);
    if (!result) { free(full); return NULL; }
    char *p = result;
    memcpy(p, "file://", 7);
    p += 7;
    if (*s != '/') *p++ = '/';
    for (; *s; ++s) {
        if (*s == '%' || *s == '?' || *s == '#') {
            static const char digits[] = "0123456789abcdef";
            *p++ = '%';
            *p++ = digits[(*s >> 4) & 15];
            *p++ = digits[*s & 15];
        } else *p++ = *s;
    }
    strcpy(p, "?immutable=1");
    free(full);
    return result;
}

int64_t pc_db_open(const char *path, uint8_t readonly) {
    if (sqlite3_initialize() != SQLITE_OK || sqlite3_libversion_number() != SQLITE_VERSION_NUMBER) return 0;
    sqlite3 *db = NULL;
    char *uri = readonly ? immutable(path) : NULL;
    if (readonly && !uri) return 0;
    int flags = readonly ? SQLITE_OPEN_READONLY | SQLITE_OPEN_URI : SQLITE_OPEN_READWRITE;
    int rc = sqlite3_open_v2(readonly ? uri : path, &db, flags | SQLITE_OPEN_PRIVATECACHE, NULL);
    free(uri);
    if (rc != SQLITE_OK || sqlite3_busy_timeout(db, 5000) != SQLITE_OK ||
        sqlite3_db_config(db, SQLITE_DBCONFIG_DEFENSIVE, 1, NULL) != SQLITE_OK ||
        sqlite3_db_config(db, SQLITE_DBCONFIG_TRUSTED_SCHEMA, 0, NULL) != SQLITE_OK) {
        if (db) sqlite3_close(db);
        return 0;
    }
    return (int64_t)(intptr_t)db;
}

void pc_db_close(sqlite3 *db) { if (db) sqlite3_close_v2(db); }
int32_t pc_db_batch(sqlite3 *db, const char *sql) { return sqlite3_exec(db, sql, NULL, NULL, NULL); }
int32_t pc_db_busy(sqlite3 *db, int32_t timeout) { return sqlite3_busy_timeout(db, timeout); }
int32_t pc_db_changed(sqlite3 *db) { return sqlite3_changes(db); }

int64_t pc_db_prepare(sqlite3 *db, const char *sql, uint64_t count) {
    sqlite3_stmt *s = NULL;
    const char *tail;
    if (sqlite3_prepare_v2(db, sql, -1, &s, &tail) != SQLITE_OK || !s) return 0;
    if (*tail || (uint64_t)sqlite3_bind_parameter_count(s) != count) { sqlite3_finalize(s); return 0; }
    return (int64_t)(intptr_t)s;
}
void pc_db_end(sqlite3_stmt *s) { sqlite3_finalize(s); }
int32_t pc_db_bind_int(sqlite3_stmt *s, int32_t i, int64_t n) { return sqlite3_bind_int64(s, i, n); }
int32_t pc_db_bind_text(sqlite3_stmt *s, int32_t i, const uint8_t *text, size_t n) {
    if (n > INT_MAX) return SQLITE_TOOBIG;
    return sqlite3_bind_text(s, i, text ? (const char *)text : "", (int)n, SQLITE_TRANSIENT);
}
int32_t pc_db_step(sqlite3_stmt *s) { return sqlite3_step(s); }
int32_t pc_db_count(sqlite3_stmt *s) { return sqlite3_column_count(s); }
int32_t pc_db_type(sqlite3_stmt *s, int32_t i) { return sqlite3_column_type(s, i); }
int64_t pc_db_int(sqlite3_stmt *s, int32_t i) { return sqlite3_column_int64(s, i); }
int32_t pc_db_size(sqlite3_stmt *s, int32_t i) { return sqlite3_column_bytes(s, i); }
int32_t pc_db_read(sqlite3_stmt *s, int32_t i, uint8_t *out, size_t n) {
    const unsigned char *text = sqlite3_column_text(s, i);
    if (!text || n != (size_t)sqlite3_column_bytes(s, i)) return 0;
    if (n) memcpy(out, text, n);
    return 1;
}
