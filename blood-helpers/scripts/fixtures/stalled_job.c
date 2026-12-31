// Used only in a private test build. Keep the first closing job in the
// nonterminal accounting state while the next execution finishes normally.
#define pc_ex_empty read_accounting
#include "original_child_windows.h"
#undef pc_ex_empty

int32_t pc_ex_empty(pc_child *child) {
    static DWORD stalled;
    if (!stalled) stalled = child->pid;
    return stalled == child->pid ? 0 : read_accounting(child);
}
