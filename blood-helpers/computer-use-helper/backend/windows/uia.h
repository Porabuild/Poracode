#ifndef PORACODE_COMPUTER_USE_UIA_H
#define PORACODE_COMPUTER_USE_UIA_H
#include "win.h"
#include <UIAutomation.h>
#include <vector>

using Element = ComPtr<IUIAutomationElement>;
using Automation = ComPtr<IUIAutomation>;

struct Control {
    Element pending;
    std::vector<int> runtime;
    bool cached;
};
struct Walk {
    Automation automation;
    ComPtr<IUIAutomationTreeWalker> walker;
    ComPtr<IUIAutomationCacheRequest> cache;
};

extern "C" int32_t pc_cu_win_probe(const CuWindow *);
Automation automation_client();
bool belongs(const Automation &automation, const Element &element, HWND hwnd);
Element live_node(const Automation &automation, const CuTree *tree, uint32_t index);
void attributes(const Element &element, CuRect frame, CuAttributes *a, bool cached);

template <class T> ComPtr<T> pattern(const Element &element, PATTERNID id) {
    ComPtr<T> result;
    element->GetCurrentPatternAs(id, IID_PPV_ARGS(&result));
    return result;
}
#endif
