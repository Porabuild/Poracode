#include "win.h"
#include "child.h"

wchar_t *pc_command(pc_launch *a) {
    size_t max = 32768, pos = 0;
    wchar_t *line = calloc(max, sizeof(*line));
    if (!line) return NULL;
    wchar_t *arg = NULL;
#define PUT(c) do { if (pos >= max - 1) goto failed; line[pos++] = (c); } while (0)
    for (size_t i = 0; i < a->argc; ++i) {
        if (i) PUT(L' ');
        arg = pc_wide(a->argv[i]);
        if (!arg) goto failed;
        int quote = !*arg || wcspbrk(arg, L" \t\"") != NULL;
        if (quote) PUT(L'"');
        size_t slashes = 0;
        for (const wchar_t *ch = arg; *ch; ++ch) {
            if (*ch == L'\\' && quote) { ++slashes; continue; }
            if (*ch == L'"') slashes = 2 * slashes + 1;
            for (size_t j = 0; j < slashes; ++j) PUT(L'\\');
            slashes = 0;
            PUT(*ch);
        }
        for (size_t j = 0; j < 2 * slashes; ++j) PUT(L'\\');
        if (quote) PUT(L'"');
        free(arg);
        arg = NULL;
    }
#undef PUT
    return line;
failed:
    free(line);
    free(arg);
    return NULL;
}

typedef struct { wchar_t *name, *value; } variable;

static int name_order(const void *left, const void *right) {
    const variable *a = left, *b = right;
    int order = CompareStringOrdinal(a->name, -1, b->name, -1, TRUE);
    return order == CSTR_EQUAL ? wcscmp(a->name, b->name) : order - CSTR_EQUAL;
}

wchar_t *pc_environment(pc_launch *a) {
    size_t size = 2;
    variable *vars = calloc(a->envc + 1, sizeof(*vars));
    if (!vars) return NULL;
    wchar_t *block = NULL;
    for (size_t i = 0; i < a->envc; ++i) {
        vars[i].name = pc_wide(a->env[i*2]);
        vars[i].value = pc_wide(a->env[i*2+1]);
        if (!vars[i].name || !vars[i].value) goto done;
        size += wcslen(vars[i].name) + wcslen(vars[i].value) + 2;
    }
    qsort(vars, a->envc, sizeof(*vars), name_order);
    block = calloc(size, sizeof(*block));
    if (!block) goto done;
    wchar_t *next = block;
    for (size_t i = 0; i < a->envc; ++i) {
        if (i && CompareStringOrdinal(vars[i-1].name, -1, vars[i].name, -1, TRUE) == CSTR_EQUAL) continue;
        size_t n = wcslen(vars[i].name);
        memcpy(next, vars[i].name, n * sizeof(*next)); next += n;
        *next++ = L'=';
        n = wcslen(vars[i].value);
        memcpy(next, vars[i].value, n * sizeof(*next)); next += n + 1;
    }
done:
    for (size_t i = 0; i < a->envc; ++i) {
        free(vars[i].name);
        free(vars[i].value);
    }
    free(vars);
    return block;
}
