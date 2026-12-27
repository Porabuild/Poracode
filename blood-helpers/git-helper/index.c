#include "repository.h"

int64_t pc_index_open(pc_repo *r) {
    if (!r->index) {
        int rc = git_repository_index(&r->index, r->repo);
        if (rc < 0) return rc;
    }
    return (int64_t)git_index_entrycount(r->index);
}

int32_t pc_index_intents(pc_repo *r) {
    for (size_t i = 0; i < git_index_entrycount(r->index); ++i) {
        const git_index_entry *item = git_index_get_byindex(r->index, i);
        if (item && (item->flags_extended & GIT_INDEX_ENTRY_INTENT_TO_ADD)) return 1;
    }
    return 0;
}

int32_t pc_index_attributes(pc_repo *r, int32_t skip_system) {
    const char *names[] = { "filter", "working-tree-encoding" };
    uint32_t flags = GIT_ATTR_CHECK_FILE_THEN_INDEX | (skip_system ? GIT_ATTR_CHECK_NO_SYSTEM : 0);
    for (size_t i = 0; i < git_index_entrycount(r->index); ++i) {
        const git_index_entry *item = git_index_get_byindex(r->index, i);
        if (!item || (item->mode & 0170000) != 0100000) continue;
        const char *values[2] = {0};
        int rc = git_attr_get_many(values, r->repo, flags, item->path, 2, names);
        if (rc < 0) return rc;
        if (GIT_ATTR_HAS_VALUE(values[0]) || GIT_ATTR_HAS_VALUE(values[1])) return 1;
    }
    return 0;
}

int64_t pc_status_open(pc_repo *r, uint8_t untracked, uint8_t renames) {
    git_status_options options;
    int rc = git_status_options_init(&options, GIT_STATUS_OPTIONS_VERSION);
    if (rc < 0) return rc;
    options.update_index = GIT_INDEX_UPDATE_NONE;
    options.flags = GIT_STATUS_SORT_CASE_SENSITIVELY;
    options.flags |= untracked ? GIT_STATUS_INCLUDE_UNTRACKED | GIT_STATUS_RECURSE_UNTRACKED_DIRS
                               : GIT_STATUS_EXCLUDE_UNTRACKED;
    options.renames = renames ? GIT_STATUS_RENAMES_HEAD_TO_INDEX : GIT_STATUS_RENAMES_NONE;
    rc = git_status_workdir(&r->status, r->repo, &options);
    return rc < 0 ? rc : (int64_t)git_status_entrycount(r->status);
}

// Return the native bits and both paths together. All interpretation of
// index versus worktree state and the wire representation lives in Blood.
int64_t pc_status_get(pc_repo *r, uint64_t i, uint32_t *flags, uint8_t *out, size_t cap) {
    const git_status_entry *entry = git_status_byindex(r->status, (size_t)i);
    if (!entry) return -1;
    const git_diff_delta *idx = entry->head_to_index;
    const git_diff_delta *d = entry->index_to_workdir ? entry->index_to_workdir : idx;
    if (!d) return -1;
    const char *path = d->new_file.path ? d->new_file.path : d->old_file.path;
    if (!path) return -1;
    const char *old = idx && (idx->status == GIT_DELTA_RENAMED || idx->status == GIT_DELTA_COPIED)
        ? idx->old_file.path : NULL;
    *flags = entry->status;
    size_t n = strlen(path), m = old ? strlen(old) : 0;
    if (n + 1 + m <= cap) {
        memcpy(out, path, n + 1);
        if (m) memcpy(out + n + 1, old, m);
    }
    return (int64_t)(n + m + 1);
}

static int head_tree(pc_repo *r, git_tree **tree) {
    git_reference *ref = NULL;
    int rc = git_repository_head(&ref, r->repo);
    if (rc == GIT_EUNBORNBRANCH || rc == GIT_ENOTFOUND) return 0;
    if (rc < 0) return rc;
    rc = git_reference_peel((git_object **)tree, ref, GIT_OBJECT_TREE);
    git_reference_free(ref);
    return rc;
}

int64_t pc_diff_open(pc_repo *r, int32_t mode, uint8_t renames, const char *pathspec) {
    git_diff_free(r->diff);
    r->diff = NULL;
    git_tree *tree = NULL;
    git_diff_options options = GIT_DIFF_OPTIONS_INIT;
    options.update_index = GIT_INDEX_UPDATE_NONE;
    int rc = 0;
    if (mode == 0 || mode == 2) {
        rc = head_tree(r, &tree);
        if (rc < 0) return rc;
        rc = mode == 0 ? git_diff_tree_to_index(&r->diff, r->repo, tree, r->index, &options) :
                         git_diff_tree_to_workdir(&r->diff, r->repo, tree, &options);
        git_tree_free(tree);
    } else {
        if (mode == 3) {
            options.flags |= GIT_DIFF_INCLUDE_UNTRACKED | GIT_DIFF_RECURSE_UNTRACKED_DIRS;
            if (*pathspec) {
                options.pathspec.count = 1;
                options.pathspec.strings = (char **)&pathspec;
            }
        }
        rc = git_diff_index_to_workdir(&r->diff, r->repo, r->index, &options);
    }
    if (!rc && renames) {
        git_diff_find_options find = GIT_DIFF_FIND_OPTIONS_INIT;
        find.flags = GIT_DIFF_FIND_RENAMES;
        rc = git_diff_find_similar(r->diff, &find);
    }
    return rc < 0 ? rc : (int64_t)git_diff_num_deltas(r->diff);
}

int64_t pc_diff_path(pc_repo *r, uint64_t i, int32_t *kind, uint8_t *out, size_t cap) {
    const git_diff_delta *d = git_diff_get_delta(r->diff, (size_t)i);
    if (!d) return -1;
    *kind = (int32_t)d->status;
    return pc_copy(d->new_file.path ? d->new_file.path : d->old_file.path, out, cap);
}

int32_t pc_diff_stats(pc_repo *r, uint64_t i, uint64_t *counts, size_t count) {
    if (count != 2) return -1;
    const git_diff_delta *d = git_diff_get_delta(r->diff, (size_t)i);
    if (!d) return -1;
    counts[0] = 0;
    counts[1] = 0;
    if (d->new_file.mode == GIT_FILEMODE_COMMIT && !git_oid_is_zero(&d->old_file.id) &&
        git_oid_equal(&d->old_file.id, &d->new_file.id)) {
        git_submodule *sub = NULL;
        int rc = git_submodule_lookup(&sub, r->repo, d->new_file.path);
        if (rc < 0) return rc;
        unsigned int bits = 0;
        rc = git_submodule_status(&bits, r->repo, git_submodule_name(sub), GIT_SUBMODULE_IGNORE_UNTRACKED);
        git_submodule_free(sub);
        if (rc < 0) return rc;
        return !!(bits & (GIT_SUBMODULE_STATUS_WD_INDEX_MODIFIED | GIT_SUBMODULE_STATUS_WD_WD_MODIFIED));
    }
    git_patch *patch = NULL;
    int rc = git_patch_from_diff(&patch, r->diff, (size_t)i);
    if (rc < 0) return rc;
    if (patch) {
        const git_diff_delta *entry = git_patch_get_delta(patch);
        if (entry->status == GIT_DELTA_UNMODIFIED ||
            (entry->status == GIT_DELTA_MODIFIED && entry->new_file.mode != GIT_FILEMODE_COMMIT &&
             entry->old_file.mode == entry->new_file.mode && !git_oid_is_zero(&entry->old_file.id) &&
             git_oid_equal(&entry->old_file.id, &entry->new_file.id))) {
            git_patch_free(patch);
            return 0;
        }
        size_t adds = 0, deletes = 0;
        rc = git_patch_line_stats(NULL, &adds, &deletes, patch);
        git_patch_free(patch);
        if (rc < 0) return rc;
        counts[0] = adds;
        counts[1] = deletes;
    }
    return d->status != GIT_DELTA_UNMODIFIED;
}

// No call to git_index_write: checkpoint staging is confined to this session.
int32_t pc_index_update(pc_repo *r, uint64_t i, uint8_t remove) {
    const git_diff_delta *d = git_diff_get_delta(r->diff, (size_t)i);
    if (!d) return GIT_ERROR;
    const char *path = d->new_file.path ? d->new_file.path : d->old_file.path;
    if (!path) return GIT_ERROR;
    return remove ? git_index_remove_bypath(r->index, path) : git_index_add_bypath(r->index, path);
}

int32_t pc_index_tree(pc_repo *r) {
    int rc = git_index_write_tree(&r->tree_id, r->index);
    if (rc < 0) return rc;
    rc = git_tree_lookup(&r->tree, r->repo, &r->tree_id);
    if (rc < 0) return rc;
    git_reference *ref = NULL;
    rc = git_repository_head(&ref, r->repo);
    if (rc == GIT_ENOTFOUND || rc == GIT_EUNBORNBRANCH) return 0;
    if (rc < 0) return rc;
    rc = git_reference_peel((git_object **)&r->parent, ref, GIT_OBJECT_COMMIT);
    git_reference_free(ref);
    return rc;
}

int32_t pc_index_identity(pc_repo *r, int32_t which, const char *name, const char *email) {
    if (which < 0 || which > 1) return GIT_ERROR;
    git_signature_free(r->identity[which]);
    r->identity[which] = NULL;
    if (*name && *email) return git_signature_now(&r->identity[which], name, email);
    return git_signature_default(&r->identity[which], r->repo);
}

int32_t pc_index_commit(pc_repo *r, const char *message) {
    if (!r->tree || !r->identity[0] || !r->identity[1]) return GIT_ERROR;
    const git_commit *parent = r->parent;
    return git_commit_create(&r->commit_id, r->repo, NULL, r->identity[0], r->identity[1],
                             NULL, message, r->tree, parent ? 1 : 0, &parent);
}

int32_t pc_index_reference(pc_repo *r, const char *name) {
    git_reference *ref = NULL;
    int rc = git_reference_create(&ref, r->repo, name, &r->commit_id, 1, "poracode checkpoint");
    git_reference_free(ref);
    return rc;
}
