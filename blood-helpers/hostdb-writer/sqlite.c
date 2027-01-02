// SQLite's C API with the connection rules of the Rust writer: extended result
// codes, a five second busy timeout, and an error record per thread. A handle
// owns a small cache of prepared statements that callers opt into.
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#define PER_THREAD __declspec(thread)
#else
#define PER_THREAD _Thread_local
#endif
#include <sqlite3.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

enum { CACHED = 256, HT_SIZE = 512, HT_MASK = HT_SIZE - 1 };
typedef struct Store Store;
typedef struct Query { Store *store; sqlite3_stmt *stmt; int slot; } Query;
typedef struct {
    sqlite3_stmt *stmt;
    char *sql;
    size_t size;
    uint64_t hash;
    uint64_t used;
    int busy;
    int stale;
    Query q;
} CacheSlot;
struct Store {
    sqlite3 *db;
    uint64_t clock;
    int ht[HT_SIZE]; // 0 = empty, >0 = slot + 1
    CacheSlot kept[CACHED];
};

static uint64_t sql_hash(const char *sql, size_t size) {
    uint64_t h = 14695981039346656037ULL;
    for (size_t i = 0; i < size; ++i) {
        h ^= (uint8_t)sql[i];
        h *= 1099511628211ULL;
    }
    return h ? h : 1;
}

static void ht_rebuild(Store *s) {
    memset(s->ht, 0, sizeof(s->ht));
    for (int i = 0; i < CACHED; ++i) {
        if (!s->kept[i].stmt) continue;
        uint32_t b = (uint32_t)(s->kept[i].hash & HT_MASK);
        while (s->ht[b] != 0) b = (b + 1) & HT_MASK;
        s->ht[b] = i + 1;
    }
}

static void flush_idle_cache(Store *s) {
    int dropped = 0;
    for (int i = 0; i < CACHED; ++i) {
        if (s->kept[i].stmt && !s->kept[i].busy) {
            sqlite3_finalize(s->kept[i].stmt);
            free(s->kept[i].sql);
            s->kept[i].stmt = NULL;
            s->kept[i].sql = NULL;
            s->kept[i].size = 0;
            s->kept[i].hash = 0;
            s->kept[i].used = 0;
            s->kept[i].stale = 0;
            dropped = 1;
        }
    }
    if (dropped) ht_rebuild(s);
}

static int batch_needs_flush(const char *sql, size_t size) {
    for (size_t i = 0; i < size; ++i) {
        unsigned char c = (unsigned char)sql[i];
        if (c == 'v' || c == 'V') {
            if (i + 6 <= size &&
                (sql[i+1] == 'a' || sql[i+1] == 'A') &&
                (sql[i+2] == 'c' || sql[i+2] == 'C') &&
                (sql[i+3] == 'u' || sql[i+3] == 'U') &&
                (sql[i+4] == 'u' || sql[i+4] == 'U') &&
                (sql[i+5] == 'm' || sql[i+5] == 'M')) return 1;
        } else if (c == 'd' || c == 'D') {
            if (i + 4 <= size &&
                (sql[i+1] == 'r' || sql[i+1] == 'R') &&
                (sql[i+2] == 'o' || sql[i+2] == 'O') &&
                (sql[i+3] == 'p' || sql[i+3] == 'P')) return 1;
            if (i + 6 <= size &&
                (sql[i+1] == 'e' || sql[i+1] == 'E') &&
                (sql[i+2] == 't' || sql[i+2] == 'T') &&
                (sql[i+3] == 'a' || sql[i+3] == 'A') &&
                (sql[i+4] == 'c' || sql[i+4] == 'C') &&
                (sql[i+5] == 'h' || sql[i+5] == 'H')) return 1;
        } else if (c == 'a' || c == 'A') {
            if (i + 5 <= size &&
                (sql[i+1] == 'l' || sql[i+1] == 'L') &&
                (sql[i+2] == 't' || sql[i+2] == 'T') &&
                (sql[i+3] == 'e' || sql[i+3] == 'E') &&
                (sql[i+4] == 'r' || sql[i+4] == 'R')) return 1;
        }
    }
    return 0;
}

// `at` is the start of the statement that failed inside a batch.
static PER_THREAD struct { int code, offset, at; char *text; } last;

static int fail(sqlite3 *db, int code, int offset) {
    const char *text = db && sqlite3_errcode(db) == code ? sqlite3_errmsg(db) : sqlite3_errstr(code);
    char *copy = text ? strdup(text) : NULL;
    free(last.text);
    last.text = copy;
    last.code = code;
    last.offset = offset;
    last.at = 0;
    return code;
}

int32_t pc_sq_code(void) { return last.code; }
int32_t pc_sq_offset(void) { return last.offset; }
int32_t pc_sq_start(void) { return last.at; }
// Copy the message when it fits, and return its size.
int32_t pc_sq_error(uint8_t *out, size_t room) {
    size_t n = last.text ? strlen(last.text) : 0;
    if (n && n <= room) memcpy(out, last.text, n);
    return (int32_t)n;
}

int64_t pc_sq_open(const char *path, int32_t flags) {
    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(path, &db, flags | SQLITE_OPEN_EXRESCODE, NULL);
    if (rc == SQLITE_OK) rc = sqlite3_busy_timeout(db, 5000);
    Store *store = rc == SQLITE_OK ? calloc(1, sizeof *store) : NULL;
    if (!store) {
        fail(db, rc == SQLITE_OK ? SQLITE_NOMEM : rc, -1);
        sqlite3_close(db);
        return 0;
    }
    store->db = db;
    return (int64_t)(intptr_t)store;
}

void pc_sq_close(Store *s) {
    if (!s) return;
    for (int i = 0; i < CACHED; ++i) {
        sqlite3_finalize(s->kept[i].stmt);
        free(s->kept[i].sql);
    }
    sqlite3_close_v2(s->db);
    free(s);
}

// Statements run one by one until the first error. Rows are ignored.
int32_t pc_sq_batch(Store *s, const uint8_t *sql, size_t size) {
    const char *at = (const char *)sql, *end = at + size;
    if (size > INT_MAX) return fail(NULL, SQLITE_TOOBIG, -1);
    if (batch_needs_flush(at, size)) flush_idle_cache(s);
    while (at < end) {
        sqlite3_stmt *stmt = NULL;
        const char *tail = NULL;
        int rc = sqlite3_prepare_v3(s->db, at, (int)(end - at), 0, &stmt, &tail);
        if (rc != SQLITE_OK) {
            fail(s->db, rc, sqlite3_error_offset(s->db));
            last.at = (int)(at - (const char *)sql);
            return rc;
        }
        if (stmt) {
            rc = sqlite3_step(stmt);
            if (rc != SQLITE_DONE && rc != SQLITE_ROW) {
                fail(s->db, rc, -1);
                sqlite3_finalize(stmt);
                return rc;
            }
            sqlite3_finalize(stmt);
        }
        if (!tail || tail <= at) break;
        at = tail;
    }
    return SQLITE_OK;
}

// Status 1 is a comment or nothing, 2 is a second statement. Both are zero handles.
static sqlite3_stmt *compile(Store *s, const char *sql, size_t size, int keep, int *status) {
    sqlite3_stmt *stmt = NULL, *more = NULL;
    const char *tail = NULL, *end = sql + size;
    *status = 0;
    if (size > INT_MAX) { fail(NULL, SQLITE_TOOBIG, -1); return NULL; }
    int rc = sqlite3_prepare_v3(s->db, sql, (int)size, keep ? SQLITE_PREPARE_PERSISTENT : 0, &stmt, &tail);
    if (rc != SQLITE_OK) { fail(s->db, rc, sqlite3_error_offset(s->db)); return NULL; }
    if (!stmt) { *status = 1; return NULL; }
    if (tail && tail < end) {
        while (tail < end && (*tail == ' ' || *tail == '\t' || *tail == '\n' || *tail == '\r')) ++tail;
    }
    if (tail && tail < end) {
        rc = sqlite3_prepare_v3(s->db, tail, (int)(end - tail), 0, &more, NULL);
        if (rc != SQLITE_OK) {
            fail(s->db, rc, sqlite3_error_offset(s->db));
            last.at = (int)(tail - sql);
        } else if (more) *status = 2;
        sqlite3_finalize(more);
        if (rc != SQLITE_OK || *status) { sqlite3_finalize(stmt); return NULL; }
    }
    return stmt;
}

static int lookup_slot(Store *s, const char *sql, size_t size, uint64_t hash) {
    uint32_t b = (uint32_t)(hash & HT_MASK);
    while (s->ht[b] != 0) {
        int i = s->ht[b] - 1;
        CacheSlot *slot = &s->kept[i];
        if (!slot->busy && slot->hash == hash && slot->size == size && !memcmp(slot->sql, sql, size)) {
            return i;
        }
        b = (b + 1) & HT_MASK;
    }
    return -1;
}

static int pick_victim(Store *s) {
    int best = -1;
    for (int i = 0; i < CACHED; ++i) {
        if (s->kept[i].busy) continue;
        if (!s->kept[i].stmt) return i;
        if (best < 0 || s->kept[i].used < s->kept[best].used) best = i;
    }
    return best;
}

static int64_t alloc_query(Store *s, sqlite3_stmt *stmt) {
    Query *q = malloc(sizeof *q);
    if (!q) { sqlite3_finalize(stmt); fail(NULL, SQLITE_NOMEM, -1); return 0; }
    q->store = s;
    q->stmt = stmt;
    q->slot = -1;
    return (int64_t)(intptr_t)q;
}

int64_t pc_sq_prepare(Store *s, const uint8_t *sql, size_t size, uint8_t keep, int32_t *status) {
    const char *text = (const char *)sql;
    *status = 0;
    if (keep) {
        uint64_t hash = sql_hash(text, size);
        int i = lookup_slot(s, text, size, hash);
        if (i >= 0) {
            CacheSlot *slot = &s->kept[i];
            slot->busy = 1;
            slot->used = ++s->clock;
            slot->q.store = s;
            slot->q.stmt = slot->stmt;
            slot->q.slot = i;
            return (int64_t)(intptr_t)&slot->q;
        }
        int victim = pick_victim(s);
        sqlite3_stmt *stmt = compile(s, text, size, victim >= 0, status);
        if (!stmt) return 0;
        if (victim >= 0) {
            char *copy = malloc(size ? size : 1);
            if (copy) {
                memcpy(copy, text, size);
                int replaced = s->kept[victim].stmt != NULL;
                sqlite3_finalize(s->kept[victim].stmt);
                free(s->kept[victim].sql);
                s->kept[victim].stmt = stmt;
                s->kept[victim].sql = copy;
                s->kept[victim].size = size;
                s->kept[victim].hash = hash;
                s->kept[victim].busy = 1;
                s->kept[victim].stale = 0;
                s->kept[victim].used = ++s->clock;
                s->kept[victim].q.store = s;
                s->kept[victim].q.stmt = stmt;
                s->kept[victim].q.slot = victim;
                if (replaced) {
                    ht_rebuild(s);
                } else {
                    uint32_t b = (uint32_t)(hash & HT_MASK);
                    while (s->ht[b] != 0) b = (b + 1) & HT_MASK;
                    s->ht[b] = victim + 1;
                }
                return (int64_t)(intptr_t)&s->kept[victim].q;
            }
        }
        return alloc_query(s, stmt);
    }
    sqlite3_stmt *stmt = compile(s, text, size, 0, status);
    if (!stmt) return 0;
    return alloc_query(s, stmt);
}

void pc_sq_end(Query *q) {
    if (!q) return;
    if (q->slot < 0) {
        sqlite3_finalize(q->stmt);
        free(q);
    } else {
        Store *s = q->store;
        CacheSlot *slot = &s->kept[q->slot];
        if (slot->stale) {
            sqlite3_finalize(slot->stmt);
            free(slot->sql);
            slot->stmt = NULL;
            slot->sql = NULL;
            slot->size = 0;
            slot->hash = 0;
            slot->used = 0;
            slot->busy = 0;
            slot->stale = 0;
            ht_rebuild(s);
        } else {
            sqlite3_reset(q->stmt);
            sqlite3_clear_bindings(q->stmt);
            slot->busy = 0;
        }
    }
}

static int bound(Query *q, int rc) { return rc == SQLITE_OK ? rc : fail(q->store->db, rc, -1); }
int32_t pc_sq_params(Query *q) { return sqlite3_bind_parameter_count(q->stmt); }
int32_t pc_sq_null(Query *q, int32_t i) { return bound(q, sqlite3_bind_null(q->stmt, i)); }
int32_t pc_sq_bind_int(Query *q, int32_t i, int64_t n) { return bound(q, sqlite3_bind_int64(q->stmt, i, n)); }
int32_t pc_sq_bind_real(Query *q, int32_t i, double n) { return bound(q, sqlite3_bind_double(q->stmt, i, n)); }
int32_t pc_sq_bind_text(Query *q, int32_t i, const uint8_t *text, size_t n) {
    return bound(q, sqlite3_bind_text64(q->stmt, i, n ? (const char *)text : "", n, SQLITE_TRANSIENT, SQLITE_UTF8));
}
int32_t pc_sq_bind_blob(Query *q, int32_t i, const uint8_t *data, size_t n) {
    return bound(q, n ? sqlite3_bind_blob64(q->stmt, i, data, n, SQLITE_TRANSIENT) : sqlite3_bind_zeroblob(q->stmt, i, 0));
}
int32_t pc_sq_step(Query *q) {
    int rc = sqlite3_step(q->stmt);
    if (rc == SQLITE_ROW || rc == SQLITE_DONE) return rc;
    // Evict a cached statement after SQLITE_ERROR (e.g. schema drift from another
    // connection) so subsequent calls recompile and surface prepare-time offsets.
    if (q->slot >= 0 && (rc & 255) == SQLITE_ERROR) {
        q->store->kept[q->slot].stale = 1;
    }
    return fail(q->store->db, rc, -1);
}
int32_t pc_sq_width(Query *q) { return sqlite3_column_count(q->stmt); }
int32_t pc_sq_kind(Query *q, int32_t i) { return sqlite3_column_type(q->stmt, i); }
int64_t pc_sq_int(Query *q, int32_t i) { return sqlite3_column_int64(q->stmt, i); }
double pc_sq_real(Query *q, int32_t i) { return sqlite3_column_double(q->stmt, i); }
// Fetch the pointer before the size, as SQLite asks.
int64_t pc_sq_size(Query *q, int32_t i) {
    if (sqlite3_column_type(q->stmt, i) == SQLITE_TEXT) sqlite3_column_text(q->stmt, i);
    else sqlite3_column_blob(q->stmt, i);
    return sqlite3_column_bytes(q->stmt, i);
}
int32_t pc_sq_read(Query *q, int32_t i, uint8_t *out, size_t n) {
    const void *data = sqlite3_column_type(q->stmt, i) == SQLITE_TEXT ? (const void *)sqlite3_column_text(q->stmt, i)
                                                                     : sqlite3_column_blob(q->stmt, i);
    if (n != (size_t)sqlite3_column_bytes(q->stmt, i) || (n && !data)) return 0;
    if (n) memcpy(out, data, n);
    return 1;
}
int32_t pc_sq_name(Query *q, int32_t i, uint8_t *out, size_t room) {
    const char *name = sqlite3_column_name(q->stmt, i);
    size_t n = name ? strlen(name) : 0;
    if (n && n <= room) memcpy(out, name, n);
    return (int32_t)n;
}

int64_t pc_sq_changes(Store *s) { return sqlite3_changes64(s->db); }
int64_t pc_sq_total(Store *s) { return sqlite3_total_changes64(s->db); }
int64_t pc_sq_rowid(Store *s) { return sqlite3_last_insert_rowid(s->db); }
int32_t pc_sq_auto(Store *s) { return sqlite3_get_autocommit(s->db); }
int32_t pc_sq_busy(Store *s, int32_t ms) {
    int rc = sqlite3_busy_timeout(s->db, ms);
    return rc == SQLITE_OK ? rc : fail(s->db, rc, -1);
}

// schedule_search_text(text): the conversion itself is in Blood. It returns
// the size of the result and writes it only when it fits.
int64_t pc_sq_search_text(const uint8_t *text, size_t size, uint8_t *out, size_t room);
static void search_text(sqlite3_context *context, int count, sqlite3_value **values) {
    if (count != 1 || sqlite3_value_type(values[0]) != SQLITE_TEXT) {
        sqlite3_result_text(context, "", 0, SQLITE_STATIC);
        return;
    }
    const uint8_t *text = sqlite3_value_text(values[0]);
    size_t size = text ? (size_t)sqlite3_value_bytes(values[0]) : 0;
    size_t room = size * 2 + 64;
    for (;;) {
        uint8_t *out = sqlite3_malloc64(room);
        if (!out) { sqlite3_result_error_nomem(context); return; }
        int64_t n = pc_sq_search_text(size ? text : (const uint8_t *)"", size, out, room);
        if ((size_t)n <= room) {
            sqlite3_result_text64(context, (char *)out, (sqlite3_uint64)n, sqlite3_free, SQLITE_UTF8);
            return;
        }
        sqlite3_free(out);
        room = (size_t)n;
    }
}
int32_t pc_sq_search(Store *s) {
    return sqlite3_create_function_v2(s->db, "schedule_search_text", 1, SQLITE_UTF8 | SQLITE_DETERMINISTIC, NULL,
                                      search_text, NULL, NULL, NULL);
}

int64_t pc_sq_blob_open(Store *s, const char *table, const char *column, int64_t row) {
    sqlite3_blob *blob = NULL;
    int rc = sqlite3_blob_open(s->db, "main", table, column, row, 1, &blob);
    if (rc == SQLITE_OK) return (int64_t)(intptr_t)blob;
    fail(s->db, rc, -1);
    sqlite3_blob_close(blob);
    return 0;
}
int32_t pc_sq_blob_size(sqlite3_blob *b) { return sqlite3_blob_bytes(b); }
int32_t pc_sq_blob_write(Store *s, sqlite3_blob *b, int32_t at, const uint8_t *data, size_t n) {
    int rc = n > INT_MAX ? SQLITE_TOOBIG : sqlite3_blob_write(b, data, (int)n, at);
    return rc == SQLITE_OK ? rc : fail(s->db, rc, -1);
}
int32_t pc_sq_blob_close(Store *s, sqlite3_blob *b) {
    int rc = sqlite3_blob_close(b);
    return rc == SQLITE_OK ? rc : fail(s->db, rc, -1);
}
