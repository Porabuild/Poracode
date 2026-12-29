#include <errno.h>
#include <stdio.h>
#include "request.h"
#include <fcntl.h>
#include <json-c/json.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static const char file[] = "wayland-portal-session.json";

static int open_state(bool create) {
    const char *path = cu_directory();
    if (!path || !*path) return -1;
    if (create && g_mkdir_with_parents(path, 0700)) return -1;
    return open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_DIRECTORY);
}

static bool compatible(int dir, char **token) {
    int fd = openat(dir, file, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) return errno == ENOENT;
    struct stat s;
    if (fstat(fd, &s) || !S_ISREG(s.st_mode) || s.st_uid != getuid() || s.st_size > 65536) {
        close(fd);
        return false;
    }
    struct json_object *root = json_object_from_fd(fd);
    close(fd);
    struct json_object *version = NULL, *value = NULL;
    bool valid = root && json_object_object_get_ex(root, "schemaVersion", &version) &&
                 json_object_is_type(version, json_type_int) && json_object_get_int64(version) == 1 &&
                 json_object_object_get_ex(root, "restoreToken", &value) &&
                 json_object_is_type(value, json_type_string);
    if (valid) {
        const char *text = json_object_get_string(value);
        size_t length = (size_t)json_object_get_string_len(value);
        // A D-Bus string cannot represent an embedded NUL. Never reuse
        // a truncated token, or overwrite a record we cannot interpret.
        valid = text && strlen(text) == length && g_utf8_validate(text, -1, NULL);
        if (valid && token && length) *token = g_strdup(text);
    }
    if (root) json_object_put(root);
    return valid;
}

char *cu_restore_token(void) {
    int dir = open_state(false);
    if (dir < 0) return NULL;
    char *token = NULL;
    (void)compatible(dir, &token);
    close(dir);
    return token;
}

void cu_store_token(const char *token) {
    if (!token || !*token || strlen(token) > 8192) return;
    int dir = open_state(true);
    if (dir < 0) return;
    char tmp[80];
    g_snprintf(tmp, sizeof(tmp), ".portal-%d-%u.tmp", getpid(), g_random_int());
    int fd = openat(dir, tmp, O_CREAT | O_EXCL | O_CLOEXEC | O_WRONLY | O_NOFOLLOW, 0600);
    if (fd >= 0) {
        struct json_object *obj = json_object_new_object();
        json_object_object_add(obj, "schemaVersion", json_object_new_int(1));
        json_object_object_add(obj, "restoreToken", json_object_new_string(token));
        bool ok = json_object_to_fd(fd, obj, JSON_C_TO_STRING_PLAIN) == 0 && !fsync(fd);
        json_object_put(obj);
        if (close(fd)) ok = false;
        if (!ok || !compatible(dir, NULL) || renameat(dir, tmp, dir, file))
            unlinkat(dir, tmp, 0);
        else
            (void)fsync(dir);
    }
    close(dir);
}
