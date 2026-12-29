#ifndef PORACODE_WINDOWS_AUTOMATION_POLICY_H
#define PORACODE_WINDOWS_AUTOMATION_POLICY_H
#include <string>

// IUIAutomation2 defaults to changing the keyboard focus before actions.
// Fail closed when the provider cannot disable that behavior.
template <class Options> bool cu_keep_focus(Options *options) {
    return options && options->put_AutoSetFocus(0) >= 0;
}

template <class Handle, class ClassName, class Parent>
bool cu_chromium_chain(Handle target, Handle root, ClassName name, Parent parent) {
    for (int j = 0; j < 32 && target; ++j) {
        if (name(target).find(L"Chrome_WidgetWin") != std::wstring::npos) return true;
        if (target == root) break;
        auto next = parent(target);
        if (target == next) break;
        target = next;
    }
    return false;
}

// Never block in a process wait with full pipes. Each pass is bounded by the
// reader so a verbose child cannot postpone cancellation or the deadline.
template <class Active, class Drain, class Exited, class Success>
bool cu_collect_catalog(Active active, Drain drain, Exited exited, Success success) {
    while (active()) {
        if (!drain()) return false;
        if (exited()) return success() && drain();
    }
    return false;
}
#endif
