#include "linux.h"
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

char *cu_process_path(uint32_t pid, const char *fallback) {
    char link[64];
    g_snprintf(link, sizeof(link), "/proc/%u/exe", pid);
    char *program = pid ? g_file_read_link(link, NULL) : NULL;
    return program ? program : g_strdup(fallback ? fallback : "");
}

static void collect(CuList *rows, const char *root, unsigned depth, uint64_t token) {
    if (depth > 2 || rows->count >= 4096) return;
    GDir *dir = g_dir_open(root, 0, NULL);
    if (!dir) return;
    const char *name;
    while ((name = g_dir_read_name(dir)) != NULL && rows->count < 4096 && !pc_cu_cancelled(token)) {
        char *path = g_build_filename(root, name, NULL);
        if (g_str_has_suffix(path, ".desktop"))
            cu_append(rows, NULL, path, "", "");
        else if (*name != '.' && g_file_test(path, G_FILE_TEST_IS_DIR))
            collect(rows, path, depth + 1, token);
        g_free(path);
    }
    g_dir_close(dir);
}

void cu_catalog(CuList *rows, uint64_t token) {
    char *user = g_build_filename(g_get_user_data_dir(), "applications", NULL);
    collect(rows, user, 0, token);
    g_free(user);
    for (const char *const *entry = g_get_system_data_dirs(); *entry; entry++) {
        char *root = g_build_filename(*entry, "applications", NULL);
        collect(rows, root, 0, token);
        g_free(root);
    }
}

static gpointer reap(gpointer ptr) {
    pid_t pid = GPOINTER_TO_INT(ptr);
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {
    }
    return NULL;
}

static int32_t launch_failed(uint64_t token, int err) {
    char detail[512];
    g_snprintf(detail, sizeof(detail), "%s (os error %d)", g_strerror(err), err);
    return cu_diagnostic(token, -1, detail);
}

int32_t cu_launch(const char *name, bool foreground, uint64_t token) {
    (void)foreground;
    char *argv[4] = {(char *)name, NULL, NULL, NULL};
    if (*name == '/' && g_str_has_suffix(name, ".desktop")) {
        argv[0] = "gio";
        argv[1] = "launch";
        argv[2] = (char *)name;
    } else if (!g_ascii_strcasecmp(name, "terminal"))
        argv[0] = "x-terminal-emulator";
    else if (!g_ascii_strcasecmp(name, "files") || !g_ascii_strcasecmp(name, "file manager")) {
        argv[0] = "xdg-open";
        argv[1] = ".";
    }
    posix_spawn_file_actions_t files;
    int err = posix_spawn_file_actions_init(&files);
    if (err) return launch_failed(token, err);
    for (int fd = 0; fd < 3 && !err; fd++)
        err = posix_spawn_file_actions_addopen(&files, fd, "/dev/null", fd ? O_WRONLY : O_RDONLY, 0);
    if (!err) err = posix_spawn_file_actions_addclosefrom_np(&files, 3);
    pid_t pid;
    if (!err)
        err = pc_cu_cancelled(token) ? ECANCELED : posix_spawnp(&pid, argv[0], &files, NULL, argv, environ);
    posix_spawn_file_actions_destroy(&files);
    if (err) return launch_failed(token, err);
    g_thread_unref(g_thread_new("cu-reap", reap, GINT_TO_POINTER(pid)));
    return pid;
}
