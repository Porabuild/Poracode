#ifndef PORACODE_COMPUTER_USE_WINDOWS_H
#define PORACODE_COMPUTER_USE_WINDOWS_H
#include <windows.h>
#include "../input.h"
#include "../../capture/frame.h"
#include "../../elements/tree.h"
#ifdef __cplusplus
#include <string>
#include <wrl/client.h>
using Microsoft::WRL::ComPtr;

inline std::string utf8(const std::wstring &s) {
    if (s.empty()) return {};
    int n =
        WideCharToMultiByte(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0, nullptr, nullptr);
    std::string out(n, '\0');
    if (n)
        WideCharToMultiByte(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), n, nullptr,
                            nullptr);
    return out;
}

inline std::wstring wide(const uint8_t *data, size_t size) {
    if (!size || size > INT_MAX) return {};
    auto bytes = reinterpret_cast<const char *>(data);
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes, static_cast<int>(size), nullptr, 0);
    std::wstring out(n, L'\0');
    if (n) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes, static_cast<int>(size), out.data(), n);
    return out;
}

struct Apartment {
    HRESULT status = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    ~Apartment() {
        if (SUCCEEDED(status)) CoUninitialize();
    }
};

inline bool apartment() {
    thread_local Apartment active;
    return SUCCEEDED(active.status);
}

bool cu_catalog(CuList *, uint64_t token);
bool cu_wgc(HWND, const CuWindow *, CuFrame *, uint64_t token);
bool cu_focused_invoke(const CuWindow *, uint64_t token);
extern "C" {
#endif
static inline HWND cu_hwnd(const CuWindow *w) {
    return (HWND)(intptr_t)w->id;
}
static inline bool cu_win_owner(const CuWindow *w) {
    DWORD pid = 0;
    return IsWindow(cu_hwnd(w)) && GetWindowThreadProcessId(cu_hwnd(w), &pid) && pid == w->pid;
}
int32_t cu_keyboard(HWND hwnd, const CuGesture *, const uint8_t *, size_t, const uint32_t *, size_t, uint64_t,
                    CuReport *);
int32_t cu_post(const CuWindow *, HWND, UINT, WPARAM, LPARAM);
bool cu_chromium(HWND);
#ifdef __cplusplus
}
#endif
#endif
