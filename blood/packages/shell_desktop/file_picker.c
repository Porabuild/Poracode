// File selection is a foreground UI gesture. Return a bounded, NUL-separated
// list of filesystem paths to the desktop shell, never to the paired host.
#include <stdint.h>
#include <stddef.h>
#include <string.h>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#define COBJMACROS
#include <windows.h>
#include <commdlg.h>
#include <shobjidl.h>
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
    if (kind > 4) return UINT32_MAX;
    const int save = kind != 0 && kind != 4;
#if !defined(_WIN32)
    const char *default_name = kind == 3 ? "poracode-thread.pctxfr" : kind == 2 ? "poracode-mcp-servers.json" : "poracode-theme.json";
#endif
    if (!cap || cap > INT32_MAX) return UINT32_MAX;
    size_t written = 0;
#if defined(_WIN32)
    wchar_t *path = calloc(32768, sizeof(wchar_t));
    if (!path) return UINT32_MAX;
    if (kind == 3) memcpy(path, L"poracode-thread.pctxfr", sizeof(L"poracode-thread.pctxfr"));
    else if (kind == 2) memcpy(path, L"poracode-mcp-servers.json", sizeof(L"poracode-mcp-servers.json"));
    else if (save) memcpy(path, L"poracode-theme.json", sizeof(L"poracode-theme.json"));
    OPENFILENAMEW dialog = {0};
    dialog.lStructSize = sizeof(dialog);
    dialog.hwndOwner = GetActiveWindow();
    dialog.lpstrFile = path;
    dialog.lpstrFilter = kind >= 3 ? L"Poracode\0*.pctxfr\0\0" : L"JSON\0*.json\0\0";
    dialog.lpstrDefExt = kind >= 3 ? L"pctxfr" : L"json";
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
            (id)objc_getClass("NSString"), sel_registerName("stringWithUTF8String:"), default_name);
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
        set_name(dialog, default_name);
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

// A single directory is a separate gesture from attaching files. The
// initial path is borrowed UTF-8. Never interpret it as a command or URL.
uint32_t pc_pick_folder(uint8_t *out, size_t cap, const uint8_t *initial, size_t len) {
    if (!out || cap < 2 || cap > INT32_MAX || len >= 131072 ||
        (len && (!initial || memchr(initial, 0, len)))) return UINT32_MAX;
    size_t written = 0;
#if defined(_WIN32)
    HRESULT init = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    if (FAILED(init)) return UINT32_MAX;
    IFileOpenDialog *dialog = NULL;
    IShellItem *selection = NULL;
    PWSTR path = NULL;
    HRESULT result = CoCreateInstance(&CLSID_FileOpenDialog, NULL, CLSCTX_INPROC_SERVER,
                                      &IID_IFileOpenDialog, (void **)&dialog);
    FILEOPENDIALOGOPTIONS flags = 0;
    if (SUCCEEDED(result)) result = IFileOpenDialog_GetOptions(dialog, &flags);
    if (SUCCEEDED(result)) {
        result = IFileOpenDialog_SetOptions(dialog, flags | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM |
                                            FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR | FOS_DONTADDTORECENT);
    }
    // A drive path is a hint. Do not connect to a network share based
    // solely on the contents of a settings document.
    if (SUCCEEDED(result) && len >= 3 && initial[1] == ':' &&
        (initial[2] == '\\' || initial[2] == '/') &&
        ((initial[0] >= 'a' && initial[0] <= 'z') || (initial[0] >= 'A' && initial[0] <= 'Z'))) {
        wchar_t *base = calloc(32768, sizeof(wchar_t));
        IShellItem *folder = NULL;
        if (base && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)initial,
                                        (int)len, base, 32767) > 0 &&
            SUCCEEDED(SHCreateItemFromParsingName(base, NULL, &IID_IShellItem, (void **)&folder))) {
            IFileOpenDialog_SetFolder(dialog, folder);
            IShellItem_Release(folder);
        }
        free(base);
    }
    if (SUCCEEDED(result)) result = IFileOpenDialog_Show(dialog, GetActiveWindow());
    if (SUCCEEDED(result)) result = IFileOpenDialog_GetResult(dialog, &selection);
    if (SUCCEEDED(result)) result = IShellItem_GetDisplayName(selection, SIGDN_FILESYSPATH, &path);
    int ok = result == HRESULT_FROM_WIN32(ERROR_CANCELLED) ||
        (SUCCEEDED(result) && path && append_path(out, cap, &written, path));
    CoTaskMemFree(path);
    if (selection) IShellItem_Release(selection);
    if (dialog) IFileOpenDialog_Release(dialog);
    CoUninitialize();
#elif defined(__APPLE__)
    id pool = object((id)objc_getClass("NSAutoreleasePool"), "new");
    id panel = object((id)objc_getClass("NSOpenPanel"), "openPanel");
    flag(panel, "setCanChooseFiles:", NO);
    flag(panel, "setCanChooseDirectories:", YES);
    flag(panel, "setAllowsMultipleSelection:", NO);
    flag(panel, "setCanCreateDirectories:", YES);
    if (len && initial[0] == '/') {
        id base = ((id (*)(id, SEL, const void *, uintptr_t, uintptr_t))objc_msgSend)(
            object((id)objc_getClass("NSString"), "alloc"),
            sel_registerName("initWithBytes:length:encoding:"), initial, len, 4);
        if (base) {
            id url = ((id (*)(id, SEL, id, BOOL))objc_msgSend)(
                (id)objc_getClass("NSURL"), sel_registerName("fileURLWithPath:isDirectory:"), base, YES);
            ((void (*)(id, SEL, id))objc_msgSend)(panel, sel_registerName("setDirectoryURL:"), url);
            ((void (*)(id, SEL))objc_msgSend)(base, sel_registerName("release"));
        }
    }
    int ok = panel != nil;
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
    int (*set_folder)(void *, const char *) = dlsym(gtk, "gtk_file_chooser_set_current_folder");
    int (*run)(void *) = dlsym(gtk, "gtk_native_dialog_run");
    char *(*selected)(void *) = dlsym(gtk, "gtk_file_chooser_get_filename");
    void (*release)(void *) = dlsym(gtk, "g_object_unref");
    void (*free_value)(void *) = dlsym(gtk, "g_free");
    if (!init || !create || !set_folder || !run || !selected || !release ||
        !free_value || !init(NULL, NULL)) return UINT32_MAX;
    void *dialog = create(NULL, NULL, 2 /* GTK_FILE_CHOOSER_ACTION_SELECT_FOLDER */, NULL, NULL);
    if (!dialog) return UINT32_MAX;
    if (len && initial[0] == '/' && len < cap) {
        memcpy(out, initial, len);
        out[len] = 0;
        set_folder(dialog, (const char *)out);
    }
    int ok = 1;
    if (run(dialog) == -3) {
        char *path = selected(dialog);
        ok = append_path(out, cap, &written, path);
        free_value(path);
    }
    release(dialog);
#endif
    return ok ? (uint32_t)written : UINT32_MAX;
}
