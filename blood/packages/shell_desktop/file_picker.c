// File selection is a foreground UI gesture. Return a bounded, NUL-separated
// list of filesystem paths to the desktop shell, never to the paired host.
#include <stdint.h>
#include <stddef.h>
#include <string.h>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <commdlg.h>
#include <wchar.h>
#include <stdlib.h>

static int append_path(uint8_t *out, size_t cap, size_t *written,
                       const wchar_t *path) {
    int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path, -1,
                                (char *)(out + *written), (int)(cap - *written), NULL, NULL);
    if (n <= 1 || (size_t)n > cap - *written) return 0;
    *written += (size_t)n;
    return 1;
}

uint32_t pc_pick_files(uint8_t *out, size_t cap) {
    if (!cap || cap > INT32_MAX) return UINT32_MAX;
    wchar_t *names = calloc(65536, sizeof(wchar_t));
    if (!names) return UINT32_MAX;
    OPENFILENAMEW dialog = {0};
    dialog.lStructSize = sizeof(dialog);
    dialog.hwndOwner = GetActiveWindow();
    dialog.lpstrFile = names;
    dialog.nMaxFile = 65535;
    dialog.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_EXPLORER |
                   OFN_ALLOWMULTISELECT | OFN_NOCHANGEDIR | OFN_HIDEREADONLY;
    size_t written = 0;
    int ok = 1;
    if (GetOpenFileNameW(&dialog)) {
        const size_t base = wcslen(names);
        const wchar_t *file = names + base + 1;
        if (!*file) {
            ok = append_path(out, cap, &written, names);
        } else {
            wchar_t *path = calloc(65538, sizeof(wchar_t));
            if (!path) ok = 0;
            while (ok && *file) {
                size_t len = wcslen(file);
                if (base + len + 2 > 65538) { ok = 0; break; }
                memcpy(path, names, base * sizeof(wchar_t));
                path[base] = L'\\';
                memcpy(path + base + 1, file, (len + 1) * sizeof(wchar_t));
                ok = append_path(out, cap, &written, path);
                file += len + 1;
            }
            free(path);
        }
    } else if (CommDlgExtendedError()) ok = 0;
    free(names);
    return ok ? (uint32_t)written : UINT32_MAX;
}
#else
static int append_path(uint8_t *out, size_t cap, size_t *written, const char *path) {
    if (!path || !*path) return 0;
    size_t n = strlen(path) + 1;
    if (n > cap - *written) return 0;
    memcpy(out + *written, path, n);
    *written += n;
    return 1;
}

#if defined(__APPLE__)
#include <objc/runtime.h>
#include <objc/message.h>

static id object(id receiver, const char *name) {
    return ((id (*)(id, SEL))objc_msgSend)(receiver, sel_registerName(name));
}

static void flag(id panel, const char *name, BOOL value) {
    ((void (*)(id, SEL, BOOL))objc_msgSend)(panel, sel_registerName(name), value);
}

uint32_t pc_pick_files(uint8_t *out, size_t cap) {
    id pool = object((id)objc_getClass("NSAutoreleasePool"), "new");
    id panel = object((id)objc_getClass("NSOpenPanel"), "openPanel");
    flag(panel, "setCanChooseFiles:", YES);
    flag(panel, "setCanChooseDirectories:", NO);
    flag(panel, "setAllowsMultipleSelection:", YES);
    size_t written = 0;
    int ok = panel != nil;
    if (((intptr_t (*)(id, SEL))objc_msgSend)(panel, sel_registerName("runModal")) == 1) {
        id urls = object(panel, "URLs");
        uintptr_t count = ((uintptr_t (*)(id, SEL))objc_msgSend)(urls, sel_registerName("count"));
        for (uintptr_t i = 0; ok && i < count; ++i) {
            id url = ((id (*)(id, SEL, uintptr_t))objc_msgSend)(urls, sel_registerName("objectAtIndex:"), i);
            const char *path = ((const char *(*)(id, SEL))objc_msgSend)(url, sel_registerName("fileSystemRepresentation"));
            ok = append_path(out, cap, &written, path);
        }
    }
    ((void (*)(id, SEL))objc_msgSend)(pool, sel_registerName("drain"));
    return ok ? (uint32_t)written : UINT32_MAX;
}
#else
#include <dlfcn.h>

// GTK uses the desktop portal when the session requests a native chooser.
// Load it on demand so headless captures need no additional display stack.
typedef struct FileNode { void *name; struct FileNode *next; } FileNode;

uint32_t pc_pick_files(uint8_t *out, size_t cap) {
    static void *gtk = NULL;
    if (!gtk) gtk = dlopen("libgtk-3.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!gtk) return UINT32_MAX;
    int (*init)(int *, char ***) = dlsym(gtk, "gtk_init_check");
    void *(*create)(const char *, void *, int, const char *, const char *) =
        dlsym(gtk, "gtk_file_chooser_native_new");
    void (*multiple)(void *, int) = dlsym(gtk, "gtk_file_chooser_set_select_multiple");
    int (*run)(void *) = dlsym(gtk, "gtk_native_dialog_run");
    FileNode *(*filenames)(void *) = dlsym(gtk, "gtk_file_chooser_get_filenames");
    void (*release)(void *) = dlsym(gtk, "g_object_unref");
    void (*free_value)(void *) = dlsym(gtk, "g_free");
    void (*free_nodes)(FileNode *) = dlsym(gtk, "g_slist_free");
    if (!init || !create || !multiple || !run || !filenames || !release ||
        !free_value || !free_nodes || !init(NULL, NULL)) return UINT32_MAX;
    void *dialog = create(NULL, NULL, 0, NULL, NULL);
    if (!dialog) return UINT32_MAX;
    multiple(dialog, 1);
    size_t written = 0;
    int ok = 1;
    if (run(dialog) == -3) {
        FileNode *names = filenames(dialog);
        for (FileNode *node = names; node; node = node->next) {
            if (ok) ok = append_path(out, cap, &written, node->name);
            free_value(node->name);
        }
        free_nodes(names);
    }
    release(dialog);
    return ok ? (uint32_t)written : UINT32_MAX;
}
#endif
#endif


// Save dialogs own overwrite confirmation. The chooser never changes the
// process's current working directory, and returns exactly one path.
uint32_t pc_json_path(uint8_t *out, size_t cap, uint32_t kind) {
    if (kind > 2) return UINT32_MAX;
    const int save = kind != 0;
#if !defined(_WIN32)
    const char *filename = kind == 2 ? "poracode-mcp-servers.json" : "poracode-theme.json";
#endif
    if (!cap || cap > INT32_MAX) return UINT32_MAX;
    size_t written = 0;
#if defined(_WIN32)
    wchar_t *path = calloc(32768, sizeof(wchar_t));
    if (!path) return UINT32_MAX;
    if (kind == 2) memcpy(path, L"poracode-mcp-servers.json", sizeof(L"poracode-mcp-servers.json"));
    else if (save) memcpy(path, L"poracode-theme.json", sizeof(L"poracode-theme.json"));
    OPENFILENAMEW dialog = {0};
    dialog.lStructSize = sizeof(dialog);
    dialog.hwndOwner = GetActiveWindow();
    dialog.lpstrFile = path;
    dialog.lpstrFilter = L"JSON\0*.json\0\0";
    dialog.lpstrDefExt = L"json";
    dialog.nMaxFile = 32768;
    dialog.Flags = OFN_PATHMUSTEXIST | OFN_EXPLORER | OFN_NOCHANGEDIR |
                   OFN_HIDEREADONLY | (save ? OFN_OVERWRITEPROMPT : OFN_FILEMUSTEXIST);
    int ok = 1;
    if (save ? GetSaveFileNameW(&dialog) : GetOpenFileNameW(&dialog)) {
        ok = append_path(out, cap, &written, path);
    } else if (CommDlgExtendedError()) ok = 0;
    free(path);
#elif defined(__APPLE__)
    id pool = object((id)objc_getClass("NSAutoreleasePool"), "new");
    id panel = save ? object((id)objc_getClass("NSSavePanel"), "savePanel")
                    : object((id)objc_getClass("NSOpenPanel"), "openPanel");
    int ok = panel != nil;
    if (save) {
        id name = ((id (*)(id, SEL, const char *))objc_msgSend)(
            (id)objc_getClass("NSString"), sel_registerName("stringWithUTF8String:"), filename);
        ((void (*)(id, SEL, id))objc_msgSend)(panel, sel_registerName("setNameFieldStringValue:"), name);
    } else {
        flag(panel, "setCanChooseFiles:", YES);
        flag(panel, "setCanChooseDirectories:", NO);
        flag(panel, "setAllowsMultipleSelection:", NO);
    }
    if (((intptr_t (*)(id, SEL))objc_msgSend)(panel, sel_registerName("runModal")) == 1) {
        const char *path = ((const char *(*)(id, SEL))objc_msgSend)(object(panel, "URL"),
                                                                    sel_registerName("fileSystemRepresentation"));
        ok = append_path(out, cap, &written, path);
    }
    ((void (*)(id, SEL))objc_msgSend)(pool, sel_registerName("drain"));
#else
    static void *gtk = NULL;
    if (!gtk) gtk = dlopen("libgtk-3.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!gtk) return UINT32_MAX;
    int (*init)(int *, char ***) = dlsym(gtk, "gtk_init_check");
    void *(*create)(const char *, void *, int, const char *, const char *) =
        dlsym(gtk, "gtk_file_chooser_native_new");
    void (*set_name)(void *, const char *) = dlsym(gtk, "gtk_file_chooser_set_current_name");
    void (*confirm)(void *, int) = dlsym(gtk, "gtk_file_chooser_set_do_overwrite_confirmation");
    int (*run)(void *) = dlsym(gtk, "gtk_native_dialog_run");
    char *(*filename)(void *) = dlsym(gtk, "gtk_file_chooser_get_filename");
    void (*release)(void *) = dlsym(gtk, "g_object_unref");
    void (*free_value)(void *) = dlsym(gtk, "g_free");
    if (!init || !create || !set_name || !confirm || !run || !filename ||
        !release || !free_value || !init(NULL, NULL)) return UINT32_MAX;
    void *dialog = create(NULL, NULL, save ? 1 : 0, NULL, NULL);
    if (!dialog) return UINT32_MAX;
    if (save) {
        set_name(dialog, filename);
        confirm(dialog, 1);
    }
    int ok = 1;
    if (run(dialog) == -3) {
        char *path = filename(dialog);
        ok = append_path(out, cap, &written, path);
        free_value(path);
    }
    release(dialog);
#endif
    return ok ? (uint32_t)written : UINT32_MAX;
}
