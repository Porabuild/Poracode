#include "automation_policy.h"
#include "uia.h"
#include <memory>

Automation automation_client() {
    if (!apartment()) return {};
    Automation automation;
    ComPtr<IUIAutomation2> options;
    if (FAILED(CoCreateInstance(__uuidof(CUIAutomation8), nullptr, CLSCTX_INPROC_SERVER,
                                IID_PPV_ARGS(&automation))) ||
        FAILED(automation.As(&options)) || !cu_keep_focus(options.Get()))
        return {};
    return automation;
}

static std::vector<int> runtime_id(const Element &element) {
    SAFEARRAY *values = nullptr;
    HRESULT status = element->GetRuntimeId(&values);
    std::unique_ptr<SAFEARRAY, decltype(&SafeArrayDestroy)> owned(values, &SafeArrayDestroy);
    if (FAILED(status) || !values) return {};
    LONG lo = 0, hi = -1;
    std::vector<int> result;
    if (SafeArrayGetDim(values) == 1 && SafeArrayGetElemsize(values) == sizeof(int) &&
        SUCCEEDED(SafeArrayGetLBound(values, 1, &lo)) && SUCCEEDED(SafeArrayGetUBound(values, 1, &hi)) &&
        hi >= lo && static_cast<int64_t>(hi) - lo < 1024) {
        result.resize(static_cast<size_t>(hi - lo + 1));
        void *bytes = nullptr;
        if (SUCCEEDED(SafeArrayAccessData(values, &bytes))) {
            memcpy(result.data(), bytes, result.size() * sizeof(int));
            SafeArrayUnaccessData(values);
        } else
            result.clear();
    }
    return result;
}

bool belongs(const Automation &automation, const Element &element, HWND hwnd) {
    ComPtr<IUIAutomationTreeWalker> walker;
    Element root;
    if (FAILED(automation->ElementFromHandle(hwnd, &root)) || !root ||
        FAILED(automation->get_RawViewWalker(&walker)) || !walker)
        return false;
    Element current = element;
    for (int j = 0; j < 256 && current; ++j) {
        BOOL same = FALSE;
        if (SUCCEEDED(automation->CompareElements(root.Get(), current.Get(), &same)) && same) return true;
        Element parent;
        if (FAILED(walker->GetParentElement(current.Get(), &parent))) break;
        current = std::move(parent);
    }
    return false;
}

// Re-resolve the runtime id within the requested subtree for each action.
// COM interface pointers from an old inspection are never action targets.
Element live_node(const Automation &automation, const CuTree *tree, uint32_t index) {
    const auto &id = static_cast<Control *>(tree->items[index].object)->runtime;
    if (id.empty() || !cu_win_owner(&tree->window)) return {};
    Element root;
    if (FAILED(automation->ElementFromHandle(cu_hwnd(&tree->window), &root)) || !root) return {};
    VARIANT value{};
    value.vt = VT_ARRAY | VT_I4;
    value.parray = SafeArrayCreateVector(VT_I4, 0, static_cast<ULONG>(id.size()));
    if (!value.parray) return {};
    void *bytes = nullptr;
    if (FAILED(SafeArrayAccessData(value.parray, &bytes))) {
        VariantClear(&value);
        return {};
    }
    memcpy(bytes, id.data(), id.size() * sizeof(int));
    SafeArrayUnaccessData(value.parray);
    ComPtr<IUIAutomationCondition> match;
    auto status = automation->CreatePropertyCondition(UIA_RuntimeIdPropertyId, value, &match);
    VariantClear(&value);
    Element result;
    if (FAILED(status) || !match || FAILED(root->FindFirst(TreeScope_Subtree, match.Get(), &result)) ||
        !result || runtime_id(result) != id || !belongs(automation, result, cu_hwnd(&tree->window)))
        return {};
    return result;
}

static ComPtr<IUIAutomationCacheRequest> cache_request(const Automation &client) {
    ComPtr<IUIAutomationCacheRequest> request;
    if (FAILED(client->CreateCacheRequest(&request)) || !request) return {};
    for (int id : {UIA_ControlTypePropertyId, UIA_NamePropertyId, UIA_AutomationIdPropertyId,
                   UIA_BoundingRectanglePropertyId, UIA_IsEnabledPropertyId, UIA_HasKeyboardFocusPropertyId,
                   UIA_IsOffscreenPropertyId, UIA_IsPasswordPropertyId, UIA_ValueValuePropertyId,
                   UIA_IsInvokePatternAvailablePropertyId, UIA_IsTogglePatternAvailablePropertyId,
                   UIA_IsSelectionItemPatternAvailablePropertyId,
                   UIA_IsExpandCollapsePatternAvailablePropertyId, UIA_IsValuePatternAvailablePropertyId})
        if (FAILED(request->AddProperty(id))) return {};
    if (FAILED(request->put_TreeScope(TreeScope_Element))) return {};
    return request;
}

static Control *make_control(const Element &element, bool cached) {
    return new Control{element, runtime_id(element), cached};
}

extern "C" bool cu_root(CuTree *tree, bool hit, CuPoint pt, uint64_t token) {
    try {
        if (!cu_win_owner(&tree->window) || pc_cu_cancelled(token)) return false;
        auto walk = std::make_unique<Walk>();
        walk->automation = automation_client();
        if (!walk->automation || FAILED(walk->automation->get_ControlViewWalker(&walk->walker)) ||
            !walk->walker)
            return false;
        HWND hwnd = cu_hwnd(&tree->window);
        Element node;
        if (hit) {
            if (pc_cu_win_probe(&tree->window) ||
                FAILED(walk->automation->ElementFromPoint(POINT{pt.x, pt.y}, &node)) || !node ||
                !belongs(walk->automation, node, hwnd))
                return false;
        } else {
            walk->cache = cache_request(walk->automation);
            if (walk->cache &&
                FAILED(walk->automation->ElementFromHandleBuildCache(hwnd, walk->cache.Get(), &node)))
                walk->cache.Reset();
            if (!node && FAILED(walk->automation->ElementFromHandle(hwnd, &node))) return false;
        }
        if (!node) return false;
        auto item = make_control(node, walk->cache != nullptr);
        if (!cu_add(tree, 0, item)) return false;
        tree->context = walk.release();
        return true;
    } catch (...) {
        return false;
    }
}

static void children(CuTree *tree, Walk *walk, uint32_t index, const Element &element, uint64_t token) {
    Element child;
    for (uint32_t j = 0; j < 20001 && !pc_cu_cancelled(token); ++j) {
        Element next;
        HRESULT status = E_FAIL;
        bool cached = false;
        if (walk->cache) {
            status =
                child ? walk->walker->GetNextSiblingElementBuildCache(child.Get(), walk->cache.Get(), &next)
                      : walk->walker->GetFirstChildElementBuildCache(element.Get(), walk->cache.Get(), &next);
            cached = SUCCEEDED(status);
        }
        if (!cached) {
            status = child ? walk->walker->GetNextSiblingElement(child.Get(), &next)
                           : walk->walker->GetFirstChildElement(element.Get(), &next);
        }
        if (FAILED(status) || !next) break;
        if (!cu_add(tree, index, make_control(next, cached))) break;
        child = std::move(next);
    }
}

extern "C" bool cu_describe(CuTree *tree, uint32_t index, CuAttributes *a, bool live, uint64_t token) {
    try {
        if (live) {
            auto client = automation_client();
            if (!client) return false;
            Element element = live_node(client, tree, index);
            if (!element) return false;
            attributes(element, tree->window.frame, a, false);
            return true;
        }
        Control *control = static_cast<Control *>(tree->items[index].object);
        Element element = std::move(control->pending);
        if (!element) return false;
        attributes(element, tree->window.frame, a, control->cached);
        children(tree, static_cast<Walk *>(tree->context), index, element, token);
        return true;
    } catch (...) {
        return false;
    }
}

extern "C" bool cu_same(void *left, void *right) {
    auto &a = static_cast<Control *>(left)->runtime;
    auto &b = static_cast<Control *>(right)->runtime;
    return !a.empty() && a == b;
}
extern "C" void cu_release_context(void *object) {
    delete static_cast<Walk *>(object);
}
extern "C" void cu_release_object(void *object) {
    delete static_cast<Control *>(object);
}
