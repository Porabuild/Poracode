#include "win.h"
#include <appmodel.h>
#include <dwmapi.h>
#include <shellapi.h>
#include <shobjidl.h>
#include <propsys.h>
#include <propvarutil.h>
#include <vector>

static void dpi() {
    static const BOOL aware = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    (void)aware;
}
extern "C" uint32_t pc_cu_probe(void) {
    dpi();
    return 0;
}
extern "C" int32_t cu_browser(const char *) {
    return 0;
}
extern "C" int32_t cu_web_access(uint32_t) {
    return 0;
}

static std::wstring app_id(HWND hwnd, HANDLE process) {
    static const PROPERTYKEY key = {
        {0x9f4c2855, 0x9f79, 0x4b39, {0xa8, 0xd0, 0xe1, 0xd4, 0x2d, 0xe1, 0xd5, 0xf3}}, 5};
    ComPtr<IPropertyStore> store;
    if (apartment() && SUCCEEDED(SHGetPropertyStoreForWindow(hwnd, IID_PPV_ARGS(&store)))) {
        PROPVARIANT value = {};
        if (SUCCEEDED(store->GetValue(key, &value))) {
            PWSTR text = nullptr;
            HRESULT hr = PropVariantToStringAlloc(value, &text);
            PropVariantClear(&value);
            if (SUCCEEDED(hr) && text) {
                std::wstring id(text);
                CoTaskMemFree(text);
                if (!id.empty()) return L"shell:AppsFolder\\" + id;
            }
        }
    }
    UINT32 length = 0;
    if (!process || GetApplicationUserModelId(process, &length, nullptr) != ERROR_INSUFFICIENT_BUFFER ||
        !length || length > 32768)
        return {};
    std::vector<wchar_t> text(length);
    if (GetApplicationUserModelId(process, &length, text.data()) == ERROR_SUCCESS && text[0])
        return std::wstring(L"shell:AppsFolder\\") + text.data();
    return {};
}

static bool append_window(CuList *list, HWND hwnd, bool hidden) {
    if (!IsWindow(hwnd)) return false;
    DWORD cloaked = 0;
    if (!hidden &&
        (!IsWindowVisible(hwnd) ||
         (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked)))
        return false;
    int n = GetWindowTextLengthW(hwnd);
    if (n <= 0 || n > 1048576) return false;
    std::wstring title(n + 1, L'\0');
    title.resize(GetWindowTextW(hwnd, title.data(), n + 1));
    if (title.find_first_not_of(L" \t\r\n") == std::wstring::npos ||
        title == L"Poracode Computer Use Overlay")
        return false;
    RECT rect;
    if (!GetWindowRect(hwnd, &rect) || rect.right <= rect.left || rect.bottom <= rect.top) return false;
    DWORD pid = 0;
    if (!GetWindowThreadProcessId(hwnd, &pid)) return false;
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    std::wstring path(32768, L'\0');
    DWORD length = static_cast<DWORD>(path.size());
    if (process && QueryFullProcessImageNameW(process, 0, path.data(), &length))
        path.resize(length);
    else
        path = L"pid:" + std::to_wstring(pid);
    std::wstring app = app_id(hwnd, process);
    if (process) CloseHandle(process);
    std::wstring display = path.substr(path.find_last_of(L"\\/") + 1);
    auto dot = display.rfind(L'.');
    if (dot != std::wstring::npos && dot) display.resize(dot);
    if (!_wcsicmp(display.c_str(), L"ApplicationFrameHost")) display = title;
    CuWindow w = {};
    w.id = reinterpret_cast<intptr_t>(hwnd);
    w.pid = pid;
    w.frame.x = rect.left;
    w.frame.y = rect.top;
    w.frame.width = rect.right - rect.left;
    w.frame.height = rect.bottom - rect.top;
    if (IsIconic(hwnd)) w.flags |= CU_MINIMIZED;
    if (GetForegroundWindow() == hwnd) w.flags |= CU_FOREGROUND;
    cu_append(list, &w, utf8(app.empty() ? path : app).c_str(), utf8(display).c_str(), utf8(title).c_str());
    return true;
}

struct Enumeration {
    CuList *list;
    uint64_t token;
};
static BOOL CALLBACK add_window(HWND hwnd, LPARAM value) {
    auto state = reinterpret_cast<Enumeration *>(value);
    if (pc_cu_cancelled(state->token) || state->list->failed) return FALSE;
    try {
        append_window(state->list, hwnd, false);
    } catch (...) {
        state->list->failed = true;
        return FALSE;
    }
    return TRUE;
}

extern "C" void cu_enumerate(CuList *list, bool catalog, int64_t target, uint64_t token) {
    dpi();
    try {
        if (catalog) {
            list->failed = !cu_catalog(list, token);
            return;
        }
        if (target && append_window(list, reinterpret_cast<HWND>(static_cast<intptr_t>(target)), true))
            return;
        Enumeration state{list, token};
        EnumWindows(add_window, reinterpret_cast<LPARAM>(&state));
    } catch (...) {
        list->failed = true;
    }
}

extern "C" int32_t cu_launch(const char *name, bool, uint64_t token) {
    if (pc_cu_cancelled(token)) return -1;
    auto target = wide(reinterpret_cast<const uint8_t *>(name), strlen(name));
    return reinterpret_cast<intptr_t>(
               ShellExecuteW(nullptr, L"open", target.c_str(), nullptr, nullptr, SW_SHOWNORMAL)) > 32
               ? 0
               : -1;
}
