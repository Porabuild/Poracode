#include "repository.h"
#include <git2/sys/config.h>
#include <git2/sys/repository.h>

int32_t pc_git_init(void) {
    if (git_libgit2_init() < 0) return 0;
    git_libgit2_opts(GIT_OPT_SET_CACHE_MAX_SIZE, (intptr_t)(32 * 1024 * 1024));
    git_libgit2_opts(GIT_OPT_SET_MWINDOW_SIZE, (size_t)(8 * 1024 * 1024));
    git_libgit2_opts(GIT_OPT_SET_MWINDOW_MAPPED_LIMIT, (size_t)(128 * 1024 * 1024));
    git_libgit2_opts(GIT_OPT_SET_MWINDOW_FILE_LIMIT, (size_t)128);
    return 1;
}

void pc_git_shutdown(void) { git_libgit2_shutdown(); }

void pc_repo_close(pc_repo *r) {
    if (!r) return;
    git_signature_free(r->identity[0]);
    git_signature_free(r->identity[1]);
    git_config_iterator_free(r->iter);
    git_diff_free(r->diff);
    git_status_free(r->status);
    git_commit_free(r->parent);
    git_tree_free(r->tree);
    git_index_free(r->index);
    git_config_free(r->config);
    git_repository_free(r->repo);
    free(r);
}

int64_t pc_repo_open(const char *root) {
    pc_repo *r = calloc(1, sizeof(*r));
    if (!r) return GIT_ERROR;
    int rc = git_repository_open_ext(&r->repo, root, GIT_REPOSITORY_OPEN_FROM_ENV, NULL);
    if (rc < 0) { pc_repo_close(r); return rc; }
    rc = git_repository_config(&r->config, r->repo);
    if (rc < 0) { pc_repo_close(r); return rc; }
    return (int64_t)(intptr_t)r;
}

int32_t pc_repo_flag(pc_repo *r, int32_t op, const char *name) {
    int value = 0, rc = 0;
    switch (op) {
    case 0: return git_repository_is_bare(r->repo);
    case 1: rc = git_config_get_bool(&value, r->config, name); break;
    case 2: rc = git_reference_name_is_valid(&value, name); break;
    case 3: return git_index_has_conflicts(r->index);
    case 4: rc = git_status_should_ignore(&value, r->repo, name); break;
    case 5: {
        for (int stage = 0; stage <= 3; ++stage) {
            if (git_index_get_bypath(r->index, name, stage)) return 1;
        }
        size_t n = strlen(name), position = 0;
        char *prefix = malloc(n + 2);
        if (!prefix) return -1;
        memcpy(prefix, name, n);
        prefix[n] = '/';
        prefix[n + 1] = 0;
        int found = git_index_find_prefix(&position, r->index, prefix);
        free(prefix);
        return found == 0;
    }
    case 9: return git_index_get_bypath(r->index, name, 0) != NULL;
    case 6: rc = git_config_parse_bool(&value, name); break;
    case 8: {
        const git_error *error = git_error_last();
        return error ? error->klass : 0;
    }
    default: return -1;
    }
    return rc < 0 ? rc : !!value;
}

static int64_t copy_oid(const git_oid *id, uint8_t *out, size_t cap) {
    if (!id) return GIT_ENOTFOUND;
    char text[65];
    return pc_copy(git_oid_tostr(text, sizeof(text), id), out, cap);
}

int64_t pc_repo_text(pc_repo *r, int32_t op, const char *name, uint8_t *out, size_t cap) {
    git_buf buffer = GIT_BUF_INIT;
    int64_t result = GIT_ENOTFOUND;
    int rc;
    switch (op) {
    case 0: return pc_copy(git_repository_workdir(r->repo), out, cap);
    case 1: return pc_copy(git_repository_path(r->repo), out, cap);
    case 2: return pc_copy(git_repository_commondir(r->repo), out, cap);
    case 3: {
        git_reference *ref = NULL;
        rc = git_repository_head(&ref, r->repo);
        if (rc == GIT_EUNBORNBRANCH) {
            rc = git_reference_lookup(&ref, r->repo, "HEAD");
            if (rc == 0) result = pc_copy(git_reference_symbolic_target(ref), out, cap);
        } else if (rc == 0) result = pc_copy(git_reference_name(ref), out, cap);
        git_reference_free(ref);
        return rc < 0 ? rc : result;
    }
    case 4: {
        git_oid id;
        rc = git_reference_name_to_id(&id, r->repo, "HEAD");
        return rc < 0 ? rc : copy_oid(&id, out, cap);
    }
    case 5: rc = git_branch_upstream_name(&buffer, r->repo, name); break;
    case 6: rc = git_config_get_string_buf(&buffer, r->config, name); break;
    case 7:
    case 8: {
        git_remote *remote = NULL;
        rc = git_remote_create_anonymous(&remote, r->repo, name);
        if (rc == 0)
            result = pc_copy(op == 7 ? git_remote_url(remote) : git_remote_pushurl(remote), out, cap);
        git_remote_free(remote);
        return rc < 0 ? rc : result;
    }
    case 9: return copy_oid(&r->tree_id, out, cap);
    case 10: return copy_oid(&r->commit_id, out, cap);
#ifdef _WIN32
    case 12: return pc_win_path(name, out, cap);
#endif
    case 11: {
        const git_error *error = git_error_last();
        return pc_copy(error ? error->message : "", out, cap);
    }
    default: return -1;
    }
    if (rc >= 0) result = pc_copy(buffer.ptr ? buffer.ptr : "", out, cap);
    git_buf_dispose(&buffer);
    return rc < 0 ? rc : result;
}

int32_t pc_repo_distance(pc_repo *r, const char *ref, uint64_t *counts, size_t count) {
    git_oid local, remote;
    if (count != 2) return -1;
    int rc = git_reference_name_to_id(&local, r->repo, "HEAD");
    if (rc < 0) return rc;
    rc = git_reference_name_to_id(&remote, r->repo, ref);
    if (rc < 0) return rc;
    size_t ahead = 0, behind = 0;
    rc = git_graph_ahead_behind(&ahead, &behind, r->repo, &local, &remote);
    counts[0] = ahead;
    counts[1] = behind;
    return rc;
}

int32_t pc_repo_unset(const char *file, const char *key) {
    git_config *config = NULL;
    int rc = git_config_open_ondisk(&config, file);
    if (!rc) rc = git_config_delete_multivar(config, key, ".*");
    git_config_free(config);
    return rc;
}

int32_t pc_repo_config_start(pc_repo *r) {
    git_config_iterator_free(r->iter);
    r->iter = NULL;
    return git_config_iterator_new(&r->iter, r->config);
}

// Bounded NUL-separated name, value, origin, level and include depth.
int64_t pc_repo_config_next(pc_repo *r, uint8_t *out, size_t cap) {
    git_config_entry *entry = NULL;
    int rc = git_config_next(&entry, r->iter);
    if (rc == GIT_ITEROVER) return 0;
    if (rc < 0 || !entry || !entry->name || !cap) return -1;
    const char *origin = entry->origin_path ? entry->origin_path : "";
    const char *value = entry->value ? entry->value : "";
    size_t size = strlen(entry->name) + strlen(origin) + strlen(value) + 32;
    if (size > cap) return -1;
    size_t pos = 0;
    const char *fields[] = {entry->name, value, origin};
    for (size_t i = 0; i < 3; ++i) {
        size_t n = strlen(fields[i]) + 1;
        memcpy(out + pos, fields[i], n);
        pos += n;
    }
    int written = snprintf((char *)out + pos, cap - pos, "%d:%u:%d",
                           (int)entry->level, entry->include_depth, entry->value != NULL);
    if (written < 0 || (size_t)written >= cap - pos) return -1;
    return (int64_t)pos + written;
}

int32_t pc_repo_config_memory(pc_repo *r, const uint8_t *data, size_t n) {
    git_config_backend *backend = NULL;
    git_config *config = NULL;
    int rc = git_config_new(&config);
    if (!rc) rc = git_config_backend_from_string(&backend, (const char *)data, n, NULL);
    if (!rc) rc = git_config_add_backend(config, backend, GIT_CONFIG_LEVEL_LOCAL, r->repo, 1);
    if (rc < 0 && backend) backend->free(backend);
    if (!rc && r->repo) rc = git_repository_set_config(r->repo, config);
    if (rc < 0) { git_config_free(config); return rc; }
    git_config_iterator_free(r->iter);
    r->iter = NULL;
    git_config_free(r->config);
    r->config = config;
    return 0;
}

// Parse a single file as data, without implicit includes or filesystem I/O.
int64_t pc_config_parse(const uint8_t *input, size_t n) {
    pc_repo *context = calloc(1, sizeof(*context));
    if (!context) return -1;
    int rc = pc_repo_config_memory(context, input, n);
    if (rc < 0) { pc_repo_close(context); return rc; }
    return (int64_t)(intptr_t)context;
}
