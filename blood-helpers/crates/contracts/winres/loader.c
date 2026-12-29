// Test-only Win32 loader. The image is opened strictly as a resource, never executed.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winver.h>
#include <stdlib.h>
#include <wchar.h>

static wchar_t *image_path(void) {
    const wchar_t *name = L"W3B_WINRES_IMAGE";
    DWORD count = GetEnvironmentVariableW(name, NULL, 0);
    if (!count) return NULL;
    wchar_t *path = calloc(count, sizeof(*path));
    if (!path) return NULL;
    if (GetEnvironmentVariableW(name, path, count) != count - 1) {
        free(path);
        return NULL;
    }
    return path;
}

static int matches(void *block, const wchar_t *key, const wchar_t *expected) {
    void *value = NULL;
    UINT units = 0;
    return VerQueryValueW(block, key, &value, &units) && value &&
           units == wcslen(expected) + 1 && !wmemcmp(value, expected, units);
}

int pc_resource_version(void) {
    wchar_t *path = image_path();
    if (!path) return 0;
    DWORD length = GetFileVersionInfoSizeW(path, NULL);
    void *data = length ? malloc(length) : NULL;
    wchar_t version[513];
    DWORD n = GetEnvironmentVariableW(L"W3B_WINRES_VERSION", version, 513);
    int ok = n && n < 513 && data && GetFileVersionInfoW(path, 0, length, data) &&
        matches(data, L"\\StringFileInfo\\040904b0\\FileDescription", L"Poracode Resource Test") &&
        matches(data, L"\\StringFileInfo\\040904b0\\ProductName", L"Poracode") &&
        matches(data, L"\\StringFileInfo\\040904b0\\CompanyName", L"Porabuild") &&
        matches(data, L"\\StringFileInfo\\040904b0\\FileVersion", version) &&
        matches(data, L"\\StringFileInfo\\040904b0\\OriginalFilename", L"poracode-winres.exe");
    free(data);
    free(path);
    return ok;
}

int pc_resource_icon(void) {
    wchar_t *path = image_path();
    if (!path) return 0;
    HMODULE module = LoadLibraryExW(path, NULL, LOAD_LIBRARY_AS_DATAFILE | LOAD_LIBRARY_AS_IMAGE_RESOURCE);
    free(path);
    if (!module) return 0;
    const wchar_t *group = MAKEINTRESOURCEW(1);
    // LoadIconW returns a shared handle. FreeLibrary releases this mapping.
    int ok = FindResourceW(module, group, MAKEINTRESOURCEW(14)) && LoadIconW(module, group);
    FreeLibrary(module);
    return ok;
}
