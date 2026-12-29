#include "policy.h"
#include "uia.h"
#include <memory>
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

static bool invoke(const Element &element, bool fallback) {
    auto action = pattern<IUIAutomationInvokePattern>(element, UIA_InvokePatternId);
    if (action) return SUCCEEDED(action->Invoke());
    if (!fallback) return false;
    auto toggle = pattern<IUIAutomationTogglePattern>(element, UIA_TogglePatternId);
    return toggle && SUCCEEDED(toggle->Toggle());
}

bool cu_focused_invoke(const CuWindow *w, uint64_t token) {
    auto client = automation_client();
    Element element;
    int pid = 0;
    if (!client || FAILED(client->GetFocusedElement(&element)) || !element ||
        FAILED(element->get_CurrentProcessId(&pid)) || static_cast<uint32_t>(pid) != w->pid ||
        !belongs(client, element, cu_hwnd(w)) || pc_cu_cancelled(token))
        return false;
    return invoke(element, true);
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
                return invoke(element, false);
            case CU_TOGGLE: {
                auto p = pattern<IUIAutomationTogglePattern>(element, UIA_TogglePatternId);
                return p && SUCCEEDED(p->Toggle());
            }
            case CU_SELECT: {
                auto p = pattern<IUIAutomationSelectionItemPattern>(element, UIA_SelectionItemPatternId);
                return p && SUCCEEDED(p->Select());
            }
            case CU_EXPAND:
            case CU_COLLAPSE: {
                auto p = pattern<IUIAutomationExpandCollapsePattern>(element, UIA_ExpandCollapsePatternId);
                return p && SUCCEEDED(action == CU_EXPAND ? p->Expand() : p->Collapse());
            }
            case CU_SET_VALUE: {
                BOOL password = TRUE;
                if (FAILED(element->get_CurrentIsPassword(&password)) || password) return 0;
                auto p = pattern<IUIAutomationValuePattern>(element, UIA_ValuePatternId);
                auto text = wide(value, length);
                if (!p || (length && text.empty()) || text.find(L'\0') != std::wstring::npos)
                    return 0;
                // UI Automation marshals a length-prefixed BSTR. It borrows
                // the input and hands ownership of the readback to us.
                using String = std::unique_ptr<OLECHAR, decltype(&SysFreeString)>;
                String input(SysAllocStringLen(text.data(), static_cast<UINT>(text.size())), &SysFreeString);
                if (pc_cu_cancelled(token)) return -1;
                if (!input || FAILED(p->SetValue(input.get()))) return 0;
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
