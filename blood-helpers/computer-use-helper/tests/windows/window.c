// A disposable hosted runner only. Neither test window is activated.
#include <windows.h>
#include <windowsx.h>
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <wchar.h>

static int presses, doubles, keys, x, y, down_buttons;
static HWND primary, edit;
static int invoked, misplaced, minimize, recording;
static wchar_t typed[48];
static unsigned units;

static LRESULT CALLBACK proc(HWND window, UINT msg, WPARAM key, LPARAM data) {
    switch (msg) {
    case WM_LBUTTONDOWN:
        presses++;
        down_buttons = (int)key;
        x = GET_X_LPARAM(data);
        y = GET_Y_LPARAM(data);
        return 0;
    case WM_LBUTTONDBLCLK:
        doubles++;
        return 0;
    case WM_CHAR:
        if (recording && units < 47) typed[units++] = (wchar_t)key;
        return 0;
    case WM_COMMAND:
        if (HIWORD(key) == BN_CLICKED && LOWORD(key) == 1) {
            if (window == primary) {
                ++invoked;
                if (minimize) ShowWindow(window, SW_SHOWMINNOACTIVE);
            } else {
                ++misplaced;
            }
        }
        return 0;
    case WM_MOUSEMOVE:
        if (key & MK_LBUTTON) {
            x = GET_X_LPARAM(data);
            y = GET_Y_LPARAM(data);
        }
        return 0;
    case WM_KEYDOWN:
        keys++;
        return 0;
    case WM_PRINT: {
        RECT rect;
        GetClientRect(window, &rect);
        FillRect((HDC)key, &rect, (HBRUSH)(COLOR_WINDOW + 1));
        return 0;
    }
    default:
        return DefWindowProcW(window, msg, key, data);
    }
}

static HWND make(const wchar_t *cls, const wchar_t *title, int left) {
    WNDCLASSW type = {0};
    type.style = CS_DBLCLKS;
    type.lpfnWndProc = proc;
    type.hInstance = GetModuleHandleW(NULL);
    type.lpszClassName = cls;
    type.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
    RegisterClassW(&type);
    HWND hwnd = CreateWindowExW(WS_EX_NOACTIVATE | WS_EX_TOPMOST, cls, title, WS_POPUP, left, 30, 240, 160,
                                NULL, NULL, type.hInstance, NULL);
    assert(hwnd);
    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    return hwnd;
}

static void controls(HWND parent) {
    HWND button = CreateWindowExW(0, L"BUTTON", L"Invoke me", WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 40, 65,
                                  160, 30, parent, (HMENU)(INT_PTR)1, GetModuleHandleW(NULL), NULL);
    assert(button);
    if (parent == primary) {
        edit = CreateWindowExW(0, L"EDIT", L"Initial field value", WS_CHILD | WS_VISIBLE | WS_BORDER, 10, 110,
                               220, 30, parent, (HMENU)(INT_PTR)2, GetModuleHandleW(NULL), NULL);
        assert(edit);
    }
}

int main(void) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    HWND a = make(L"CuTest", L"Test window", 20);
    HWND b = make(L"Chrome_WidgetWin_CuTest", L"Chrome fixture", 290);
    HWND overlay = make(L"CuTest", L"Poracode Computer Use Overlay", 560);
    primary = a;
    controls(a);
    controls(b);
    HWND prior = GetForegroundWindow();
    printf("%lld %lld %lld\n", (long long)(intptr_t)a, (long long)(intptr_t)b, (long long)(intptr_t)overlay);
    fflush(stdout);
    HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
    ULONGLONG until = GetTickCount64() + 30000;
    while (GetTickCount64() < until) {
        MSG msg;
        while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        DWORD available = 0;
        if (!PeekNamedPipe(in, NULL, 0, NULL, &available, NULL)) break;
        if (available) {
            char c;
            DWORD n;
            if (!ReadFile(in, &c, 1, &n, NULL) || !n) break;
            if (c == 'T') recording = 1;
            if (c == 'R') {
                assert(SendMessageW(edit, EM_SETREADONLY, TRUE, 0));
                EnableWindow(edit, FALSE);
                assert(!IsWindowEnabled(edit));
            }
            if (c == 'E')
                assert(SetWindowPos(edit, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE));
            if (c == 'M') minimize = 1;
            if (c == 'O' || c == 'U')
                assert(SetWindowPos(b, HWND_TOPMOST, c == 'O' ? 20 : 290, 30, 0, 0,
                                    SWP_NOSIZE | SWP_NOACTIVATE));
            HWND fg = GetForegroundWindow();
            int steady = fg == prior && fg != a && fg != b;
            if (c == '?') {
                printf("%d %d %d %d %d %d\n", presses, keys, x, y, steady, down_buttons);
            } else {
                RECT bounds;
                assert(GetWindowRect(edit, &bounds));
                printf("%d %d %d %d %d %d\n", steady, doubles, invoked, misplaced,
                       !wcscmp(typed, L"h\x00e9llo \xd83d\xde42"), (int)(bounds.right - bounds.left));
            }
            fflush(stdout);
        }
        Sleep(2);
    }
    DestroyWindow(a);
    DestroyWindow(b);
    DestroyWindow(overlay);
    return 0;
}
