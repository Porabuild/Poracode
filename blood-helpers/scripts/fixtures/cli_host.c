// A stand-in for poracode-hostd with every request that the CLI makes. It is
// a real executable, because the CLI checks the process image of an owner.
// The folder in CLI_FIXTURE holds its settings and the log of its calls:
//   fail-<verb>   refuse this request
//   <verb>        the exact reply to it
//   previous      a part of the path of a host that gives its usual replies
//   files/<name>  what a download finds, with its digest in <name>.sha256
//   show          only print the arguments and the variables of Poracode
#define _CRT_SECURE_NO_WARNINGS
#include <errno.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#ifdef _WIN32
#include <direct.h>
#include <process.h>
#include <windows.h>
#define getpid _getpid
#define mkdir(path, mode) _mkdir(path)
#define PAUSE() Sleep(10)
#else
#include <unistd.h>
#define PAUSE() usleep(10000)
#endif

static const char *folder;
static char text[1 << 16], reply[1 << 16];

static const char *in(const char *base, const char *name) {
    static char paths[8][4096];
    static int at;
    char *path = paths[at++ % 8];
    snprintf(path, sizeof paths[0], "%s/%s", base, name);
    return path;
}

static int load(const char *path, char *into, size_t size) {
    FILE *file = fopen(path, "rb");
    if (!file) return 0;
    size_t count = fread(into, 1, size - 1, file);
    into[count] = 0;
    fclose(file);
    return 1;
}

static void store(const char *path, const char *format, ...) {
    char temporary[4200];
    va_list list;
    snprintf(temporary, sizeof temporary, "%s.new", path);
    FILE *file = fopen(temporary, "wb");
    if (!file) exit(90);
    va_start(list, format);
    vfprintf(file, format, list);
    va_end(list);
    fclose(file);
#ifdef _WIN32
    MoveFileExA(temporary, path, MOVEFILE_REPLACE_EXISTING);
#else
    rename(temporary, path);
#endif
}

static int exists(const char *path) { struct stat info; return !stat(path, &info); }

static const char *option(int argc, char **argv, const char *name) {
    for (int i = 1; i + 1 < argc; ++i) if (!strcmp(argv[i], name)) return argv[i + 1];
    return NULL;
}

static int flag(int argc, char **argv, const char *name) {
    for (int i = 1; i < argc; ++i) if (!strcmp(argv[i], name)) return 1;
    return 0;
}

static void field(const char *json, const char *name, char *out, size_t size) {
    char mark[64];
    snprintf(mark, sizeof mark, "\"%s\":\"", name);
    const char *at = strstr(json, mark);
    size_t count = 0;
    if (at) for (at += strlen(mark); *at && *at != '"' && count + 1 < size; ++at) {
        if (*at == '\\') ++at;
        out[count++] = *at;
    }
    out[count] = 0;
}

// Text inside a JSON string. Windows paths have separators that need it.
static const char *json(const char *from) {
    static char texts[6][8192];
    static int at;
    char *out = texts[at++ % 6];
    size_t count = 0;
    for (; from && *from && count + 2 < sizeof texts[0]; ++from) {
        if (*from == '\\' || *from == '"') out[count++] = '\\';
        out[count++] = *from;
    }
    out[count] = 0;
    return out;
}

// A digest of the options that a restart must repeat.
static void launch(int argc, char **argv, char out[65]) {
    static const char *flags[] = {"--server-banner", "--host-control", "--staging", "--upgrade-config", NULL};
    static const char *pairs[] = {"--profile-namespace", "--web-root", "--hostdb-writer", "--execd", "--mcp-relay", "--credstore", "--build-root",
        "--build-layout-kind", "--build-version", "--build-entrypoint-sha256", NULL};
    uint64_t hash = 14695981039346656037u;
    for (int i = 1; i < argc; ++i) {
        int skip = 0;
        for (int k = 0; flags[k]; ++k) if (!strcmp(argv[i], flags[k])) skip = 1;
        for (int k = 0; pairs[k]; ++k) if (!strcmp(argv[i], pairs[k])) skip = 2;
        if (skip) { i += skip - 1; continue; }
        for (const char *c = argv[i]; ; ++c) { hash = (hash ^ (uint8_t)*c) * 1099511628211u; if (!*c) break; }
    }
    for (int i = 0; i < 4; ++i) snprintf(out + i * 16, 17, "%016llx", (unsigned long long)(hash + (uint64_t)i));
}

static int serve(int argc, char **argv) {
    const char *root = option(argc, argv, "--root"), *build = option(argc, argv, "--build-root");
    char digest[65], parent[4096], origin[8192];
    int staging = flag(argc, argv, "--staging");
    if (!root) return 64;
    if (exists(in(folder, "serve-exits"))) return 9;
    launch(argc, argv, digest);
    snprintf(parent, sizeof parent, "%s", argv[0]);
    char *cut = strrchr(parent, '/'), *back = strrchr(parent, '\\');
    if (back > cut) cut = back;
    if (cut) *cut = 0;
    if (build) snprintf(origin, sizeof origin, "{\"root\":\"%s\",\"layoutKind\":\"prefix\",\"version\":\"%s\",\"entrypointSha256\":\"%s\"}",
        json(build), json(option(argc, argv, "--build-version")), option(argc, argv, "--build-entrypoint-sha256"));
    else snprintf(origin, sizeof origin, "{\"root\":\"%s\",\"layoutKind\":\"checkout\",\"version\":\"1.0.0\",\"entrypointSha256\":null}", json(parent));
    const char *form = "{\"mode\":\"headless\",\"dataRoot\":\"%s\",\"usesDefaultDatabase\":true,\"launchSha256\":\"%s\",\"build\":%s,"
        "\"admission\":\"%s\",\"state\":\"%s\",\"endpoint\":\"http://127.0.0.1:49200/\"}\n";
    mkdir(root, 0700);
    remove(in(root, ".fixture-stop"));
    store(in(root, ".fixture-open"), form, json(root), digest, origin, "open", "ready");
    store(in(root, ".fixture-status"), form, json(root), digest, origin, staging ? "held" : "open", staging ? "starting" : "ready");
    store(in(root, "host-control.json"), "{}\n");
    store(in(root, ".host-owner.json"), "{\"formatVersion\":1,\"ownerGeneration\":\"generation-%d\",\"fencingEpoch\":3,\"pid\":%d,\"startedAtMs\":1}", (int)getpid(), (int)getpid());
    for (int i = 0; i < 6000 && !exists(in(root, ".fixture-stop")); ++i) PAUSE();
    if (exists(in(folder, "keep-owner"))) return 0;
    remove(in(root, ".host-owner.json"));
    remove(in(root, "host-control.json"));
    remove(in(root, ".fixture-status"));
    remove(in(root, ".fixture-open"));
    remove(in(root, ".fixture-stop"));
    return 0;
}

extern char **environ;
static int by_text(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

static int show(int argc, char **argv) {
    static char *found[1024];
    size_t count = 0;
    for (int i = 1; i < argc; ++i) printf("%s\n", argv[i]);
    for (char **at = environ; *at && count < 1024; ++at) if (!strncmp(*at, "PORACODE_", 9)) found[count++] = *at;
    qsort(found, count, sizeof *found, by_text);
    for (size_t i = 0; i < count; ++i) printf("%s\n", found[i]);
    return 0;
}

static int download(void) {
    char url[4096], to[4096], digest[128];
    size_t count = fread(text, 1, sizeof text - 1, stdin);
    text[count] = 0;
    FILE *log = fopen(in(folder, "calls"), "ab");
    fprintf(log, "%s\n", text);
    fclose(log);
    field(text, "url", url, sizeof url);
    field(text, "destPath", to, sizeof to);
    field(text, "sha256", digest, sizeof digest);
    const char *name = strstr(url, "api.github.com") ? "nightly" : strstr(url, "releases/latest") ? "stable" : strrchr(url, '/') + 1;
    printf("{\"kind\":\"progress\"}\n");
    FILE *from = fopen(in(in(folder, "files"), name), "rb");
    if (!from) { printf("{\"kind\":\"error\",\"code\":\"http-error\",\"status\":404}\n"); return 1; }
    char actual[128], extra[300];
    snprintf(extra, sizeof extra, "%s.sha256", name);
    if (*digest && load(in(in(folder, "files"), extra), actual, sizeof actual) && strcmp(actual, digest)) { printf("{\"kind\":\"error\",\"code\":\"sha256-mismatch\"}\n"); return 1; }
    FILE *file = fopen(to, "wb");
    while ((count = fread(reply, 1, sizeof reply, from)) > 0) fwrite(reply, 1, count, file);
    fclose(file);
    fclose(from);
    printf("{\"kind\":\"done\"}\n");
    return 0;
}

int main(int argc, char **argv) {
    folder = getenv("CLI_FIXTURE");
    if (folder && exists(in(folder, "show"))) return show(argc, argv);
    if (argc < 2 || !folder) return 64;
    const char *verb = argv[1] + 2, *root = option(argc, argv, "--root");
    FILE *log = fopen(in(folder, "calls"), "ab");
    for (int i = 1; i < argc; ++i) fprintf(log, "%s%c", argv[i], i + 1 < argc ? '\t' : '\n');
    fclose(log);
    char name[128], digest[65];
    snprintf(name, sizeof name, "fail-%s", verb);
    if (exists(in(folder, name))) { fprintf(stderr, "  fixture refused %s\n", verb); return 7; }
    int usual = load(in(folder, "previous"), text, sizeof text) && strstr(argv[0], text);
    if (!usual && load(in(folder, verb), reply, sizeof reply)) { fputs(reply, stdout); return 0; }
    if (!strcmp(verb, "hello"))
        printf("{\"helper\":\"poracode-hostd\",\"helperVersion\":\"1.0.0\",\"protocolVersion\":1,\"remoteProtocolVersion\":17,\"capabilities\":[\"upgrade-admission-v1\"]}\n");
    else if (!strcmp(verb, "serve")) return serve(argc, argv);
    else if (!strcmp(verb, "upgrade-plan")) printf("{\"schemaVersion\":84,\"latestSchemaVersion\":84,\"backupRequired\":false}\n");
    else if (!strcmp(verb, "upgrade-backup")) {
        if (mkdir(argv[3], 0700)) return 1;
        store(in(argv[3], "poracode-backup.json"), "{\"sourceDataRoot\":\"%s\",\"databaseSchemaVersion\":84}\n", json(argv[2]));
        printf("{\"schemaVersion\":84}\n");
    } else if (!strcmp(verb, "upgrade-verify-backup")) return 0;
    else if (!strcmp(verb, "upgrade-config")) { launch(argc, argv, digest); printf("%s\n", digest); }
    else if (!strcmp(verb, "upgrade-status") || !strcmp(verb, "upgrade-admit")) {
        if (!strcmp(verb, "upgrade-admit")) { load(in(root, ".fixture-open"), text, sizeof text); store(in(root, ".fixture-status"), "%s", text); }
        if (!load(in(root, ".fixture-status"), text, sizeof text)) return 1;
        fputs(text, stdout);
    } else if (!strcmp(verb, "host-stop")) {
        char generation[128];
        const char *wanted = option(argc, argv, "--owner-generation");
        if (!load(in(root, ".host-owner.json"), text, sizeof text)) { fprintf(stderr, "no host is running\n"); return 3; }
        field(text, "ownerGeneration", generation, sizeof generation);
        if (wanted && strcmp(wanted, generation)) return 4;
        store(in(root, ".fixture-stop"), "stop");
        // A record without a host behind it, which would otherwise never end.
        if (!exists(in(root, ".fixture-status"))) remove(in(root, ".host-owner.json"));
        printf("stopping\n");
    } else if (!strcmp(verb, "ssh-owner-status")) {
        char generation[128];
        if (!load(in(root, ".host-owner.json"), text, sizeof text)) return 1;
        field(text, "ownerGeneration", generation, sizeof generation);
        printf("generation=%s\nport=49200\n", generation);
    } else if (!strcmp(verb, "ssh-pair")) printf("{ \"scope\" : \"operator\", \"pairingUrl\" : \"http://127.0.0.1:49200/#token=a\\u0062c\", \"n\": 1.50 }\n");
    else if (!strcmp(verb, "runtime-download-stdio")) return download();
    else return 65;
    return 0;
}
