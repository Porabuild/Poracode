#include "policy.h"
#include "win.h"
#include <vector>

static WORD virtual_key(uint32_t key, uint32_t &flags) {
    constexpr WORD fixed[] = {VK_RETURN, VK_TAB,       VK_ESCAPE,  VK_SPACE, VK_BACK,       VK_DELETE,
                              VK_INSERT, VK_CAPITAL,   VK_LEFT,    VK_UP,    VK_RIGHT,      VK_DOWN,
                              VK_HOME,   VK_END,       VK_PRIOR,   VK_NEXT,  VK_OEM_PERIOD, VK_OEM_COMMA,
                              VK_OEM_2,  VK_OEM_MINUS, VK_OEM_PLUS};
    if (key >= CU_KP && key < CU_KP + 10) return static_cast<WORD>(VK_NUMPAD0 + key - CU_KP);
    if (key >= CU_FN && key < CU_FN + 24) return static_cast<WORD>(VK_F1 + key - CU_FN);
    if (key >= CU_NAMED && key < CU_NAMED + 21) return fixed[key - CU_NAMED];
    if (key > 65535) return 0;
    SHORT mapped = VkKeyScanW(static_cast<WCHAR>(key));
    if (mapped != -1) {
        flags |= (static_cast<uint16_t>(mapped) >> 8) & 7;
        return static_cast<WORD>(mapped & 255);
    }
    return cu_ascii_virtual(key, &flags);
}

static int keypress(const CuGesture *g, HWND hwnd, WORD key, bool up, bool unicode) {
    if (g->foreground) {
        INPUT input{};
        input.type = INPUT_KEYBOARD;
        if (unicode)
            input.ki.wScan = key;
        else
            input.ki.wVk = key;
        input.ki.dwFlags = (up ? KEYEVENTF_KEYUP : 0) | (unicode ? KEYEVENTF_UNICODE : 0);
        return SendInput(1, &input, sizeof(INPUT)) == 1 ? CU_SENT : CU_SEND_FAILED;
    }
    uint32_t bits = 1 | ((MapVirtualKeyW(key, MAPVK_VK_TO_VSC) & 255) << 16);
    if (up) bits |= 0xc0000000U;
    return cu_post(&g->window, hwnd, up ? WM_KEYUP : WM_KEYDOWN, key, static_cast<int32_t>(bits));
}

static HWND focused(HWND root, CuReport *out) {
    GUITHREADINFO info{};
    info.cbSize = sizeof(info);
    DWORD thread = GetWindowThreadProcessId(root, nullptr);
    if (thread && GetGUIThreadInfo(thread, &info) && info.hwndFocus &&
        (info.hwndFocus == root || IsChild(root, info.hwndFocus)))
        return info.hwndFocus;
    out->notes |= CU_FOCUS_UNKNOWN;
    return root;
}

extern "C" int32_t cu_keyboard(HWND hwnd, const CuGesture *g, const uint8_t *text, size_t n,
                               const uint32_t *keys, size_t count, uint64_t token, CuReport *out) {
    const bool fg = g->foreground != 0;
    try {
        if (!fg && g->kind == CU_KEY && !g->modifiers && count == 1 &&
            (keys[0] == CU_NAMED || keys[0] == CU_NAMED + 3) && cu_focused_invoke(&g->window, token)) {
            out->notes |= CU_SEMANTIC;
            return CU_SENT;
        }
        HWND target = fg ? hwnd : focused(hwnd, out);
        if (!fg && cu_chromium(hwnd)) out->notes |= CU_CHROMIUM;
        if (g->kind == CU_TEXT) {
            std::wstring units = wide(text, n);
            for (wchar_t unit : units) {
                if (pc_cu_cancelled(token) ||
                    (fg && (!cu_win_owner(&g->window) || GetForegroundWindow() != hwnd)))
                    return CU_SEND_FAILED;
                if (!fg && unit != 9 && unit != 10 && unit != 13) {
                    int result = cu_post(&g->window, target, WM_CHAR, unit, 1);
                    if (result) return result;
                } else {
                    WORD vk = fg ? unit : unit == 9 ? VK_TAB : VK_RETURN;
                    int result = keypress(g, target, vk, false, fg);
                    if (result) return result;
                    result = keypress(g, target, vk, true, fg);
                    if (result) return result;
                }
            }
            return CU_SENT;
        }
        std::vector<WORD> chord;
        uint32_t flags = g->modifiers;
        for (size_t j = 0; j < count; ++j) {
            WORD vk = virtual_key(keys[j], flags);
            if (!vk) {
                out->detail = static_cast<uint32_t>(j);
                return CU_UNMAPPED;
            }
            chord.push_back(vk);
        }
        if (!fg && flags) return CU_MODIFIERS;
        std::vector<WORD> sequence;
        if (flags & CU_CONTROL) sequence.push_back(VK_CONTROL);
        if (flags & CU_SHIFT) sequence.push_back(VK_SHIFT);
        if (flags & CU_ALT) sequence.push_back(VK_MENU);
        if (flags & CU_META) sequence.push_back(VK_LWIN);
        sequence.insert(sequence.end(), chord.begin(), chord.end());
        int result = CU_SENT;
        size_t held = 0;
        for (; held < sequence.size(); ++held) {
            if (pc_cu_cancelled(token) ||
                (fg && (!cu_win_owner(&g->window) || GetForegroundWindow() != hwnd))) {
                result = CU_SEND_FAILED;
                break;
            }
            result = keypress(g, target, sequence[held], false, false);
            if (result) break;
        }
        while (held > 0) {
            int released = keypress(g, target, sequence[--held], true, false);
            if (!result) result = released;
        }
        if (!result && !fg && count == 1 && keys[0] < CU_NAMED) {
            if (pc_cu_cancelled(token)) return CU_SEND_FAILED;
            result = cu_post(&g->window, target, WM_CHAR, keys[0], 1);
        }
        return result;
    } catch (...) {
        return CU_SEND_FAILED;
    }
}
