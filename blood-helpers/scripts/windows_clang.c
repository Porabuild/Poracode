// UPSTREAM(blood/static-msvc-crt): Blood 0.0.28 removes CCC_OVERRIDE_OPTIONS from
// the environment of Clang. This driver sets it again and starts the real compiler
// with the unchanged command line. windows_release.py defines CLANG and OPTIONS.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdlib.h>
#include <wchar.h>

int main(void) {
    const wchar_t *rest = GetCommandLineW();
    for (int quoted = 0; *rest && (quoted || (*rest != L' ' && *rest != L'\t')); rest++)
        if (*rest == L'"') quoted = !quoted;
    size_t size = wcslen(CLANG) + wcslen(rest) + 3;
    wchar_t *line = malloc(size * sizeof(*line));
    if (!line || !SetEnvironmentVariableW(L"CCC_OVERRIDE_OPTIONS", OPTIONS)) return 1;
    wcscpy(line, L"\"");
    wcscat(line, CLANG);
    wcscat(line, L"\"");
    wcscat(line, rest);
    STARTUPINFOW start = {.cb = sizeof(start), .dwFlags = STARTF_USESTDHANDLES,
        .hStdInput = GetStdHandle(STD_INPUT_HANDLE), .hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE),
        .hStdError = GetStdHandle(STD_ERROR_HANDLE)};
    PROCESS_INFORMATION child;
    DWORD status = 1;
    if (!CreateProcessW(CLANG, line, NULL, NULL, TRUE, 0, NULL, NULL, &start, &child)) return 1;
    WaitForSingleObject(child.hProcess, INFINITE);
    if (!GetExitCodeProcess(child.hProcess, &status)) return 1;
    return (int)status;
}
