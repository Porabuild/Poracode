// Whether the database file of a connection is still the one at its path.
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#endif
#include <sqlite3.h>
#include <stdint.h>

// `store` is the handle of `hostdb.Db`. Its first member is the connection.
// SQLite does not track this on Windows, where an open database can not be
// moved, so the caller compares the identity of the file there.
int32_t pc_cu_moved(sqlite3 **store) {
#ifdef _WIN32
    (void)store;
    return 0;
#else
    int moved = 0;
    int rc = sqlite3_file_control(*store, "main", SQLITE_FCNTL_HAS_MOVED, &moved);
    return rc != SQLITE_OK || moved != 0;
#endif
}
