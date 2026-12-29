// The system boundary of the CLI. A call returns a value of zero or more, or
// the negated error number of the system, so that Blood can show the same
// text as the reference. Text is UTF-8 with its length. A block holds
// entries that each end in NUL.
#ifndef PORACODE_CLI_SYSTEM_H
#define PORACODE_CLI_SYSTEM_H
#include <stddef.h>
#include <stdint.h>

enum { KIND_FILE, KIND_FOLDER, KIND_LINK, KIND_OTHER };
enum { FACT_KIND, FACT_SIZE, FACT_MODE, FACT_OWNER, FACT_LINKS, FACT_DEVICE, FACT_INODE, FACT_ATTRIBUTES, FACT_COUNT };
enum { OPEN_READ, OPEN_READ_OWN, OPEN_NEW, OPEN_PINNED, OPEN_PINNED_FOLDER, OPEN_NEW_PINNED };
enum { STREAM_INHERIT, STREAM_NULL, STREAM_PIPE };

int64_t pc_cli_start(void);
int64_t pc_cli_error_text(int64_t code, uint8_t *out, size_t size);
int64_t pc_cli_stat(const uint8_t *path, size_t len, uint8_t follow, int64_t *facts, size_t count);
int64_t pc_cli_file_stat(int64_t file, int64_t *facts, size_t count);
int64_t pc_cli_open(const uint8_t *path, size_t len, uint32_t how, uint32_t mode);
int64_t pc_cli_read(int64_t file, uint8_t *out, size_t size);
int64_t pc_cli_write(int64_t file, const uint8_t *data, size_t size);
int64_t pc_cli_seek(int64_t file, uint64_t at);
int64_t pc_cli_sync(int64_t file);
int64_t pc_cli_close(int64_t file);
int64_t pc_cli_canonical(const uint8_t *path, size_t len, uint8_t *out, size_t size);
int64_t pc_cli_link_target(const uint8_t *path, size_t len, uint8_t *out, size_t size);
int64_t pc_cli_current_folder(uint8_t *out, size_t size);
int64_t pc_cli_program(uint8_t *out, size_t size);
int64_t pc_cli_make_folder(const uint8_t *path, size_t len, uint32_t mode);
int64_t pc_cli_remove(const uint8_t *path, size_t len, uint8_t folder);
int64_t pc_cli_remove_tree(const uint8_t *path, size_t len);
int64_t pc_cli_rename(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint8_t replace);
int64_t pc_cli_hard_link(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len);
int64_t pc_cli_release_link(const uint8_t *target, size_t target_len, const uint8_t *link, size_t link_len);
int64_t pc_cli_set_mode(const uint8_t *path, size_t len, uint32_t mode);
int64_t pc_cli_list_open(const uint8_t *path, size_t len);
int64_t pc_cli_list_next(int64_t list, uint8_t *out, size_t size);
int64_t pc_cli_list_close(int64_t list);
int64_t pc_cli_terminal(uint32_t stream);
int64_t pc_cli_print(uint32_t stream, const uint8_t *data, size_t size);
int64_t pc_cli_read_line(uint8_t *out, size_t size);
int64_t pc_cli_host_name(uint8_t *out, size_t size);
int64_t pc_cli_set_variable(const uint8_t *name, size_t name_len, const uint8_t *value, size_t len);
int64_t pc_cli_user(void);
void pc_cli_exit(uint32_t code);
int64_t pc_cli_keep(const uint8_t *path, size_t len, const uint8_t *record, size_t record_len);
void pc_cli_forget(const uint8_t *path, size_t len);
void pc_cli_abandon(uint32_t code);

int64_t pc_cli_spawn(const uint8_t *program, size_t program_len, const uint8_t *args, size_t args_len,
                     const uint8_t *env, size_t env_len, uint8_t clear, const uint8_t *folder, size_t folder_len,
                     const uint8_t *streams, size_t stream_count, uint8_t group, uint32_t creation,
                     int64_t *handles, size_t handle_count);
int64_t pc_cli_replace(const uint8_t *program, size_t program_len, const uint8_t *args, size_t args_len,
                       const uint8_t *env, size_t env_len);
int64_t pc_cli_ready(const int64_t *files, size_t count, uint32_t wait_ms);
int64_t pc_cli_wait(int64_t child, int64_t wait_ms, int64_t *status, size_t count);
int64_t pc_cli_kill(int64_t child);
int64_t pc_cli_forward_start(void);
void pc_cli_forward_to(uint32_t pid);

int64_t pc_cli_own_pid(void);
int64_t pc_cli_alive(uint32_t pid);
int64_t pc_cli_parent(uint32_t pid);
int64_t pc_cli_image(uint32_t pid, uint8_t *out, size_t size);
int64_t pc_cli_process(uint32_t pid, int64_t *facts, size_t count);
int64_t pc_cli_retired(uint32_t pid, uint64_t wait_ms);
int64_t pc_cli_account(uint8_t *out, size_t size);
int64_t pc_cli_route(uint32_t address, uint16_t port, uint8_t *out, size_t size);
int64_t pc_cli_watch_open(const uint8_t *path, size_t len);
int64_t pc_cli_watch_wait(int64_t watch, uint32_t wait_ms);
int64_t pc_cli_watch_close(int64_t watch);
int64_t pc_cli_system_folder(uint8_t *out, size_t size);
int64_t pc_cli_supported(void);
int64_t pc_cli_emulated(void);
int64_t pc_cli_elevated(void);
int64_t pc_cli_exchange(uint16_t port, const uint8_t *request, size_t size, uint8_t *out, size_t most, uint32_t wait_ms);
int64_t pc_cli_watch_stop(uint8_t on);
int64_t pc_cli_stop_requested(void);
void pc_cli_clear_stop(void);
int64_t pc_cli_answer_open(uint8_t hidden);
int64_t pc_cli_answer_wait(uint8_t *out, size_t size, uint32_t wait_ms);
int64_t pc_cli_answer_close(void);
int64_t pc_cli_restrict(const uint8_t *path, size_t len, uint8_t folder);
int64_t pc_cli_key_new(uint8_t *out, size_t size);
int64_t pc_cli_key_sign(const uint8_t *key, size_t key_size, const uint8_t *data, size_t count, uint8_t *out, size_t size);
int64_t pc_cli_digest_open(void);
int32_t pc_cli_digest_add(int64_t handle, const uint8_t *data, size_t size);
int32_t pc_cli_digest_end(int64_t handle, uint8_t *out, size_t size);
int64_t pc_cli_emit(const uint8_t *data, size_t size);
int64_t pc_cli_job_start(uint16_t port, const uint8_t *request, size_t size, uint64_t most, uint32_t wait_ms);
int64_t pc_cli_job_finished(int64_t handle);
int64_t pc_cli_job_collect(int64_t handle, uint8_t *out, size_t size, uint8_t drop);
int64_t pc_cli_input(void);
int64_t pc_cli_raw(uint8_t on);
int64_t pc_cli_keys(uint8_t *out, size_t size, uint32_t wait_ms);
#endif
