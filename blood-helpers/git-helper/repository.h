// Opaque repository session shared by the small libgit2 binding units.
// Blood owns the session and closes it on every request exit.
#pragma once
#define GIT_STATIC 1
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#endif
#include <git2.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#ifdef _WIN32
int64_t pc_win_path(const char *path, uint8_t *out, size_t cap);
#endif

typedef struct {
    git_repository *repo;
    git_config *config;
    git_index *index;
    git_status *status;
    git_diff *diff;
    git_config_iterator *iter;
    git_commit *parent;
    git_tree *tree;
    git_oid tree_id;
    git_oid commit_id;
    git_signature *identity[2];
} pc_repo;

static inline int64_t pc_copy(const char *text, uint8_t *out, size_t cap) {
    if (!text) return GIT_ENOTFOUND;
    size_t n = strlen(text);
    if (n <= cap && n) memcpy(out, text, n);
    return (int64_t)n;
}
