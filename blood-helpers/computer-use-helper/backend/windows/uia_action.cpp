#include "policy.h"
#include "uia.h"
#include <cstdio>
#include <cwctype>
#include <memory>
#include <restrictederrorinfo.h>
#include <string_view>

static const char *role(CONTROLTYPEID value) {
    // UIA control type ids are contiguous from Button to AppBar.
    static const char *roles[] = {
        "button",     "calendar", "checkbox", "combobox",    "edit",     "link",        "image",
        "listitem",   "list",     "menu",     "menubar",     "menuitem", "progressbar", "radiobutton",
        "scrollbar",  "slider",   "spinner",  "statusbar",   "tablist",  "tab",         "text",
        "toolbar",    "tooltip",  "tree",     "treeitem",    "custom",   "group",       "thumb",
        "datagrid",   "row",      "document", "splitbutton", "window",   "pane",        "header",
        "headeritem", "table",    "titlebar", "separator",   "unknown",  "appbar"};
    return value < UIA_ButtonControlTypeId || value > UIA_AppBarControlTypeId
               ? "unknown"
               : roles[value - UIA_ButtonControlTypeId];
}

static bool available(const Element &element, bool cached, PROPERTYID id) {
    VARIANT v{};
    auto hr = cached ? element->GetCachedPropertyValue(id, &v) : element->GetCurrentPropertyValue(id, &v);
    bool ok = SUCCEEDED(hr) && v.vt == VT_BOOL && v.boolVal != VARIANT_FALSE;
    VariantClear(&v);
    return ok;
}

static void field(CuAttributes *a, int index, BSTR str) {
    if (str) {
        cu_field(a, index, utf8(std::wstring(str, SysStringLen(str))).c_str());
        SysFreeString(str);
    }
}

void attributes(const Element &element, CuRect frame, CuAttributes *a, bool cached) {
    RECT r{};
    CONTROLTYPEID type = 0;
    BOOL enabled = TRUE, focused = FALSE, off = FALSE, password = TRUE;
    BSTR name = nullptr, id = nullptr;
    if (cached) {
        element->get_CachedControlType(&type);
        element->get_CachedName(&name);
        element->get_CachedAutomationId(&id);
        element->get_CachedBoundingRectangle(&r);
        element->get_CachedIsEnabled(&enabled);
        element->get_CachedHasKeyboardFocus(&focused);
        element->get_CachedIsOffscreen(&off);
        element->get_CachedIsPassword(&password);
    } else {
        element->get_CurrentControlType(&type);
        element->get_CurrentName(&name);
        element->get_CurrentAutomationId(&id);
        element->get_CurrentBoundingRectangle(&r);
        element->get_CurrentIsEnabled(&enabled);
        element->get_CurrentHasKeyboardFocus(&focused);
        element->get_CurrentIsOffscreen(&off);
        element->get_CurrentIsPassword(&password);
    }
    cu_field(a, 0, role(type));
    field(a, 1, name);
    field(a, 3, id);
    a->info.bounds.x = r.left - frame.x;
    a->info.bounds.y = r.top - frame.y;
    a->info.bounds.width = r.right > r.left ? r.right - r.left : 0;
    a->info.bounds.height = r.bottom > r.top ? r.bottom - r.top : 0;
    if (!enabled) a->info.flags |= CU_DISABLED;
    if (focused) a->info.flags |= CU_FOCUSED;
    if (off) a->info.flags |= CU_OFFSCREEN;
    auto &actions = a->info.actions;
    if (available(element, cached, UIA_IsInvokePatternAvailablePropertyId)) actions |= CU_INVOKE;
    if (available(element, cached, UIA_IsTogglePatternAvailablePropertyId)) actions |= CU_TOGGLE;
    if (available(element, cached, UIA_IsSelectionItemPatternAvailablePropertyId)) actions |= CU_SELECT;
    if (available(element, cached, UIA_IsExpandCollapsePatternAvailablePropertyId))
        actions |= CU_EXPAND | CU_COLLAPSE;
    if (!password && available(element, cached, UIA_IsValuePatternAvailablePropertyId)) {
        actions |= CU_SET_VALUE;
        VARIANT text{};
        HRESULT status = cached ? element->GetCachedPropertyValue(UIA_ValueValuePropertyId, &text)
                                : element->GetCurrentPropertyValue(UIA_ValueValuePropertyId, &text);
        if (SUCCEEDED(status) && text.vt == VT_BSTR && text.bstrVal)
            cu_field(a, 2, utf8(std::wstring(text.bstrVal, SysStringLen(text.bstrVal))).c_str());
        VariantClear(&text);
    }
    actions = cu_uia_actions(actions, a->info.bounds);
}

// Copy COM error information before making another provider call. The wire
// includes both the provider's message (if present) and the HRESULT.
static int32_t failed_action(uint64_t token, int32_t kind, HRESULT status) {
    ComPtr<IErrorInfo> info;
    std::wstring description;
    if (GetErrorInfo(0, &info) == S_OK && info) {
        ComPtr<IRestrictedErrorInfo> restricted;
        if (SUCCEEDED(info.As(&restricted)) && restricted) {
            BSTR fallback = nullptr, message = nullptr, capability = nullptr;
            HRESULT code = 0;
            restricted->GetErrorDetails(&fallback, &code, &message, &capability);
            if (message && *message)
                description = message;
            else if (fallback)
                description = fallback;
            SysFreeString(fallback);
            SysFreeString(message);
            SysFreeString(capability);
        }
        if (description.empty()) {
            BSTR message = nullptr;
            if (SUCCEEDED(info->GetDescription(&message)) && message) description = message;
            SysFreeString(message);
        }
    }
    if (description.empty()) {
        wchar_t message[2048]{};
        DWORD length = FormatMessageW(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, nullptr,
                                      static_cast<DWORD>(status), 0, message, 2048, nullptr);
        description.assign(message, length);
    }
    while (!description.empty() && std::iswspace(description.back()))
        description.pop_back();
    char code[16]{};
    std::snprintf(code, sizeof(code), "0x%08X", static_cast<unsigned>(status));
    auto detail = description.empty() ? std::string(code) : utf8(description) + " (" + code + ")";
    return cu_diagnostic(token, kind, detail.c_str());
}

template <class Pattern, class Perform>
static int32_t perform(const Element &element, PATTERNID id, uint64_t token, Perform apply) {
    ComPtr<Pattern> control;
    HRESULT status = element->GetCurrentPatternAs(id, IID_PPV_ARGS(&control));
    if (SUCCEEDED(status)) {
        if (pc_cu_cancelled(token)) return CU_ELEMENT_STALE;
        status = control ? apply(control.Get()) : E_NOINTERFACE;
    }
    return SUCCEEDED(status) ? 1 : failed_action(token, CU_UIA_ACTION, status);
}

bool cu_focused_invoke(const CuWindow *w, uint64_t token) {
    auto client = automation_client();
    Element element;
    int pid = 0;
    if (!client || FAILED(client->GetFocusedElement(&element)) || !element ||
        FAILED(element->get_CurrentProcessId(&pid)) || static_cast<uint32_t>(pid) != w->pid ||
        !belongs(client, element, cu_hwnd(w)) || pc_cu_cancelled(token))
        return false;
    auto action = pattern<IUIAutomationInvokePattern>(element, UIA_InvokePatternId);
    if (action) return !pc_cu_cancelled(token) && SUCCEEDED(action->Invoke());
    auto toggle = pattern<IUIAutomationTogglePattern>(element, UIA_TogglePatternId);
    return toggle && !pc_cu_cancelled(token) && SUCCEEDED(toggle->Toggle());
}

extern "C" int32_t cu_apply(const CuTree *tree, uint32_t index, uint32_t action, const uint8_t *value,
                            size_t length, uint64_t token) {
    try {
        auto client = automation_client();
        if (!client || pc_cu_win_probe(&tree->window)) return -1;
        Element element = live_node(client, tree, index);
        if (!element || pc_cu_cancelled(token)) return -1;
        switch (action) {
            case CU_INVOKE:
            case CU_CLICK:
                return perform<IUIAutomationInvokePattern>(element, UIA_InvokePatternId, token,
                                                           [](auto p) { return p->Invoke(); });
            case CU_TOGGLE:
                return perform<IUIAutomationTogglePattern>(element, UIA_TogglePatternId, token,
                                                           [](auto p) { return p->Toggle(); });
            case CU_SELECT:
                return perform<IUIAutomationSelectionItemPattern>(element, UIA_SelectionItemPatternId, token,
                                                                  [](auto p) { return p->Select(); });
            case CU_EXPAND:
            case CU_COLLAPSE:
                return perform<IUIAutomationExpandCollapsePattern>(
                    element, UIA_ExpandCollapsePatternId, token,
                    [action](auto p) { return action == CU_EXPAND ? p->Expand() : p->Collapse(); });
            case CU_SET_VALUE: {
                BOOL password = TRUE;
                if (FAILED(element->get_CurrentIsPassword(&password)) || password) return 0;
                ComPtr<IUIAutomationValuePattern> p;
                HRESULT lookup = element->GetCurrentPatternAs(UIA_ValuePatternId, IID_PPV_ARGS(&p));
                if (FAILED(lookup) || !p)
                    return failed_action(token, CU_UIA_PATTERN, FAILED(lookup) ? lookup : E_NOINTERFACE);
                auto text = wide(value, length);
                if ((length && text.empty()) || text.find(L'\0') != std::wstring::npos) return 0;
                // UI Automation marshals a length-prefixed BSTR. It borrows
                // the input and hands ownership of the readback to us.
                using String = std::unique_ptr<OLECHAR, decltype(&SysFreeString)>;
                String input(SysAllocStringLen(text.data(), static_cast<UINT>(text.size())), &SysFreeString);
                if (pc_cu_cancelled(token)) return -1;
                if (!input) return failed_action(token, CU_UIA_WRITE, E_OUTOFMEMORY);
                HRESULT write = p->SetValue(input.get());
                if (FAILED(write)) return failed_action(token, CU_UIA_WRITE, write);
                BSTR actual = nullptr;
                HRESULT status = p->get_CurrentValue(&actual);
                String readback(actual, &SysFreeString);
                bool matched = SUCCEEDED(status) && readback &&
                               std::wstring_view(text) == std::wstring_view(readback.get(), SysStringLen(readback.get()));
                return matched ? 2 : 1;
            }
            default:
                return 0;
        }
    } catch (...) {
        return 0;
    }
}
