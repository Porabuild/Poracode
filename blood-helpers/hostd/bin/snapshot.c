// SQLite is linked by hostdb. Use its online backup API to include the
// source WAL without changing page identities or the source journal mode.
#include <stdint.h>
typedef struct sqlite3 sqlite3;
typedef struct sqlite3_backup sqlite3_backup;
extern int sqlite3_open_v2(const char *, sqlite3 **, int, const char *);
extern int sqlite3_close(sqlite3 *);
extern int sqlite3_exec(sqlite3 *, const char *, int (*)(void *,int,char **,char **), void *, char **);
extern sqlite3_backup *sqlite3_backup_init(sqlite3 *, const char *, sqlite3 *, const char *);
extern int sqlite3_backup_step(sqlite3_backup *, int);
extern int sqlite3_backup_finish(sqlite3_backup *);
extern int sqlite3_sleep(int);

int32_t pc_hd_snapshot(const char *source, const char *destination, int32_t ro, int32_t rw) {
    sqlite3 *src = 0, *dst = 0;
    int ok = 0;
    // READONLY and READWRITE respectively, both NOFOLLOW and NOMUTEX.
    if (sqlite3_open_v2(source, &src, ro, 0) ||
        sqlite3_open_v2(destination, &dst, rw, 0) ||
        sqlite3_exec(dst, "PRAGMA journal_mode=MEMORY", 0, 0, 0)) goto done;
    sqlite3_backup *copy = sqlite3_backup_init(dst, "main", src, "main");
    if (!copy) goto done;
    int waited = 0;
    for (;;) {
        int result = sqlite3_backup_step(copy, 128);
        if (result == 101) { ok = 1; break; } // SQLITE_DONE
        if (!result) { waited = 0; continue; }
        if ((result != 5 && result != 6) || waited >= 5000) break;
        sqlite3_sleep(10);
        waited += 10;
    }
    if (sqlite3_backup_finish(copy)) ok = 0;
done:
    if (dst && sqlite3_close(dst)) ok = 0;
    if (src && sqlite3_close(src)) ok = 0;
    return ok;
}
