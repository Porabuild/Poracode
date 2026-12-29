#include "automation_policy.h"
#include "win.h"
#include <algorithm>
#include <cwctype>
#include <vector>

static bool default_desktop() {
    HDESK desktop = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!desktop) return false;
    wchar_t text[256]{};
    DWORD n = 0;
    bool ok =
        GetUserObjectInformationW(desktop, UOI_NAME, text, sizeof(text), &n) && !_wcsicmp(text, L"Default");
    CloseDesktop(desktop);
    return ok;
}

static DWORD integrity(DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    HANDLE token = nullptr;
    if (process) {
        OpenProcessToken(process, TOKEN_QUERY, &token);
        CloseHandle(process);
    }
    if (!token) return 0;
    alignas(TOKEN_MANDATORY_LABEL) unsigned char storage[512];
    DWORD size = 0, level = 0;
    if (GetTokenInformation(token, TokenIntegrityLevel, storage, sizeof(storage), &size)) {
        auto sid = reinterpret_cast<TOKEN_MANDATORY_LABEL *>(storage)->Label.Sid;
        if (IsValidSid(sid) && *GetSidSubAuthorityCount(sid))
            level = *GetSidSubAuthority(sid, *GetSidSubAuthorityCount(sid) - 1);
    }
    CloseHandle(token);
    return level;
}

extern "C" int32_t pc_cu_win_probe(const CuWindow *w) {
    if (!cu_win_owner(w)) return CU_GONE;
    if (!default_desktop()) return CU_SECURE;
    DWORD current = integrity(GetCurrentProcessId()), target = integrity(w->pid);
    if (!current || !target || target > current) return CU_ELEVATED;
    return CU_SENT;
}

static std::wstring class_name(HWND hwnd) {
    wchar_t text[256]{};
    int n = GetClassNameW(hwnd, text, 256);
    return {text, static_cast<size_t>(n)};
}

extern "C" bool cu_chromium(HWND hwnd) {
    return cu_chromium_chain(hwnd, GetAncestor(hwnd, GA_ROOT), class_name,
                             [](HWND h) { return GetAncestor(h, GA_PARENT); });
}

extern "C" int32_t cu_post(const CuWindow *root, HWND hwnd, UINT kind, WPARAM key, LPARAM data) {
    if (!cu_win_owner(root) || (hwnd != cu_hwnd(root) && !IsChild(cu_hwnd(root), hwnd))) return CU_GONE;
    if (PostMessageW(hwnd, kind, key, data)) return CU_SENT;
    return GetLastError() == ERROR_ACCESS_DENIED ? CU_ELEVATED : CU_BACKGROUND;
}

static bool tap_key(WORD key) {
    INPUT pair[2]{};
    pair[0].type = pair[1].type = INPUT_KEYBOARD;
    pair[0].ki.wVk = pair[1].ki.wVk = key;
    pair[1].ki.dwFlags = KEYEVENTF_KEYUP;
    UINT sent = SendInput(2, pair, sizeof(INPUT));
    if (sent == 1) SendInput(1, &pair[1], sizeof(INPUT));
    return sent == 2;
}

static int activate(HWND hwnd, uint64_t token) {
    if (!default_desktop()) return CU_SECURE;
    if (IsIconic(hwnd)) {
        ShowWindowAsync(hwnd, SW_RESTORE);
        Sleep(40);
    } else
        ShowWindowAsync(hwnd, SW_SHOW);
    bool used_alt = false;
    for (int j = 0; j < 3 && !pc_cu_cancelled(token); ++j) {
        if (GetForegroundWindow() == hwnd) break;
        DWORD current = GetCurrentThreadId(),
              front = GetWindowThreadProcessId(GetForegroundWindow(), nullptr);
        BOOL attached = front && front != current && AttachThreadInput(front, current, TRUE);
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
        if (attached) AttachThreadInput(front, current, FALSE);
        Sleep(60);
        if (!j && GetForegroundWindow() != hwnd && !pc_cu_cancelled(token) && default_desktop())
            used_alt = tap_key(VK_MENU);
    }
    if (GetForegroundWindow() != hwnd) return CU_ACTIVATION_FAILED;
    if (used_alt && !pc_cu_cancelled(token) && default_desktop()) tap_key(VK_ESCAPE);
    return CU_SENT;
}

static HWND deepest(HWND hwnd, POINT screen, POINT &client) {
    client = screen;
    if (!ScreenToClient(hwnd, &client)) return 0;
    for (int j = 0; j < 16; ++j) {
        HWND child =
            ChildWindowFromPointEx(hwnd, client, CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT);
        if (!child || child == hwnd) break;
        hwnd = child;
        client = screen;
        if (!ScreenToClient(hwnd, &client)) return 0;
    }
    return hwnd;
}

static LPARAM packed(POINT point) {
    uint32_t xy =
        static_cast<uint16_t>(point.x) | (static_cast<uint32_t>(static_cast<uint16_t>(point.y)) << 16);
    return static_cast<int32_t>(xy);
}

static int messages(HWND hwnd, const CuGesture *g, const CuPoint *path, size_t steps, uint64_t token,
                    CuReport *out) {
    POINT start{g->start.x, g->start.y}, client{};
    HWND target = deepest(hwnd, start, client);
    if (!target) return CU_GONE;
    auto post = [&](UINT kind, WPARAM key, LPARAM location) {
        return cu_post(&g->window, target, kind, key, location);
    };
    if (cu_chromium(target)) out->notes |= CU_CHROMIUM;
    if (g->kind == CU_WHEEL) {
        int result = CU_SENT;
        int32_t dx = cu_pixel(g->dx), dy = cu_pixel(g->dy);
        if (dy) result = post(WM_MOUSEWHEEL, MAKEWPARAM(0, 0u - static_cast<UINT>(dy)), packed(start));
        if (!result && dx) result = post(WM_MOUSEHWHEEL, MAKEWPARAM(0, dx), packed(start));
        return result;
    }
    static const UINT down[] = {WM_LBUTTONDOWN, WM_RBUTTONDOWN, WM_MBUTTONDOWN};
    static const UINT up[] = {WM_LBUTTONUP, WM_RBUTTONUP, WM_MBUTTONUP};
    static const UINT dbl[] = {WM_LBUTTONDBLCLK, WM_RBUTTONDBLCLK, WM_MBUTTONDBLCLK};
    if (g->button > 2) return CU_SEND_FAILED;
    if (g->button == 1) out->notes |= CU_CONTEXT_NOTE;
    int result = post(WM_MOUSEMOVE, 0, packed(client));
    for (uint32_t j = 0; !result && j < g->count; ++j) {
        if (pc_cu_cancelled(token)) return CU_SEND_FAILED;
        bool twice = j == 1 && (GetClassLongPtrW(target, GCL_STYLE) & CS_DBLCLKS);
        result = post(twice ? dbl[g->button] : down[g->button], g->kind == CU_DRAG ? MK_LBUTTON : 0,
                      packed(client));
        if (result) break;
        for (size_t i = 0; i < steps; i++) {
            if (pc_cu_cancelled(token)) {
                result = CU_SEND_FAILED;
                break;
            }
            POINT next{path[i].x, path[i].y};
            if (!ScreenToClient(target, &next)) {
                result = CU_GONE;
                break;
            }
            client = next;
            result = post(WM_MOUSEMOVE, MK_LBUTTON, packed(client));
            if (result) break;
            Sleep(8);
        }
        int released = post(up[g->button], 0, packed(client));
        if (!result) result = released;
    }
    return result;
}

static int mouse(DWORD flags, DWORD data = 0) {
    INPUT event{};
    event.type = INPUT_MOUSE;
    event.mi.dwFlags = flags;
    event.mi.mouseData = data;
    return SendInput(1, &event, sizeof(INPUT)) == 1 ? CU_SENT : CU_SEND_FAILED;
}

static int physical(HWND hwnd, const CuGesture *g, const CuPoint *path, size_t steps, uint64_t token) {
    RECT frame;
    if (!GetWindowRect(hwnd, &frame) || GetForegroundWindow() != hwnd || !default_desktop())
        return CU_ACTIVATION_FAILED;
    auto valid = [&](CuPoint point) {
        return point.x >= frame.left && point.y >= frame.top && point.x < frame.right &&
               point.y < frame.bottom;
    };
    if (!valid(g->start) || (steps && !valid(path[steps - 1]))) return CU_BAD_COORDINATE;
    auto owns = [&](CuPoint point) {
        HWND target = WindowFromPoint(POINT{point.x, point.y});
        return target && (target == hwnd || IsChild(hwnd, target)) && GetForegroundWindow() == hwnd &&
               cu_win_owner(&g->window) && !pc_cu_cancelled(token);
    };
    if (!owns(g->start)) return CU_ACTIVATION_FAILED;
    if (!SetCursorPos(g->start.x, g->start.y)) return CU_SEND_FAILED;
    if (g->kind == CU_WHEEL) {
        int32_t dx = cu_pixel(g->dx), dy = cu_pixel(g->dy);
        if (dy && (!owns(g->start) || mouse(MOUSEEVENTF_WHEEL, 0u - static_cast<DWORD>(dy))))
            return CU_SEND_FAILED;
        if (dx && (!owns(g->start) || mouse(MOUSEEVENTF_HWHEEL, static_cast<DWORD>(dx))))
            return CU_SEND_FAILED;
        return CU_SENT;
    }
    static const DWORD down[] = {MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_MIDDLEDOWN};
    static const DWORD up[] = {MOUSEEVENTF_LEFTUP, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_MIDDLEUP};
    if (g->button > 2) return CU_SEND_FAILED;
    for (uint32_t j = 0; j < g->count; ++j) {
        if (!owns(g->start) || mouse(down[g->button])) return CU_SEND_FAILED;
        bool ok = true;
        for (size_t i = 0; i < steps; ++i) {
            if (!owns(path[i]) || !SetCursorPos(path[i].x, path[i].y)) {
                ok = false;
                break;
            }
            Sleep(8);
        }
        if (mouse(up[g->button]) || !ok) return CU_SEND_FAILED;
    }
    return CU_SENT;
}

extern "C" int32_t pc_cu_send(const CuGesture *g, const uint8_t *, size_t, const uint8_t *text, size_t length,
                              const uint32_t *keys, size_t count, const CuPoint *path, size_t steps,
                              uint64_t token, CuReport *out) {
    if (!cu_win_owner(&g->window) || pc_cu_cancelled(token)) return CU_GONE;
    HWND hwnd = cu_hwnd(&g->window);
    // Pointer activation has already run before Blood projects the new frame.
    if (g->foreground && (g->kind == CU_ACTIVATE || g->kind >= CU_TEXT)) {
        int status = activate(hwnd, token);
        if (status) return status;
        if (g->kind == CU_ACTIVATE) {
            out->notes |= CU_VERIFIED;
            return CU_SENT;
        }
    } else if (!g->foreground) {
        if (IsIconic(hwnd)) return CU_MINIMIZED_WINDOW;
        int status = pc_cu_win_probe(&g->window);
        if (status) return status;
        DWORD_PTR reply;
        if (!SendMessageTimeoutW(hwnd, WM_NULL, 0, 0, SMTO_ABORTIFHUNG | SMTO_BLOCK, 200, &reply))
            return CU_UNRESPONSIVE;
        auto name = class_name(hwnd);
        std::transform(name.begin(), name.end(), name.begin(),
                       [](wchar_t c) { return static_cast<wchar_t>(towlower(c)); });
        if (name.find(L"corewindow") != std::wstring::npos ||
            name.find(L"applicationframewindow") != std::wstring::npos ||
            name.find(L"xaml") != std::wstring::npos)
            return CU_BACKGROUND;
    }
    if (!cu_win_owner(&g->window) || pc_cu_cancelled(token)) return CU_GONE;
    if (g->kind >= CU_TEXT) return cu_keyboard(hwnd, g, text, length, keys, count, token, out);
    RECT frame;
    const CuRect &expected = g->window.frame;
    if (!GetWindowRect(hwnd, &frame) || frame.left != expected.x || frame.top != expected.y ||
        static_cast<int64_t>(frame.right) - frame.left != expected.width ||
        static_cast<int64_t>(frame.bottom) - frame.top != expected.height)
        return CU_GONE;
    return g->foreground ? physical(hwnd, g, path, steps, token) : messages(hwnd, g, path, steps, token, out);
}
