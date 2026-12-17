//! Process-wide `mimalloc` integration, `libgit2` allocator forwarding,
//! bounded `libgit2` cache/mwindow limits, and cross-platform heap purging.

use std::ffi::{c_char, c_int, c_long, c_void};
use std::sync::Once;

/// Maximum object cache size retained by `libgit2` across repositories (32 MiB,
/// down from `libgit2`'s 256 MiB default — ~4 MiB per concurrent scan at 8-way
/// concurrency; freed when each `Repository` drops).
pub const LIBGIT2_CACHE_MAX_BYTES: isize = 32 * 1024 * 1024;
/// Packfile mmap window size used by `libgit2` (8 MiB, down from 1 GiB default).
pub const LIBGIT2_MWINDOW_SIZE_BYTES: usize = 8 * 1024 * 1024;
/// Total packfile mmap ceiling kept by `libgit2` (128 MiB, down from 8 GiB
/// default — read-only file-backed mappings are shared/clean, not Private WS).
pub const LIBGIT2_MWINDOW_MAPPED_LIMIT_BYTES: usize = 128 * 1024 * 1024;
/// Maximum open packfile mappings retained simultaneously by `libgit2`
/// (128, down from unlimited — prevents FD exhaustion while avoiding mutex/remap
/// thrashing across 8 concurrent scans in repos with many packfiles).
pub const LIBGIT2_MWINDOW_FILE_LIMIT: usize = 128;

/// `mi_option_purge_delay` in `libmimalloc-sys =0.1.49` (`mimalloc` v3).
/// Setting the default to `0` purges freed segments immediately on worker
/// exit instead of stalling subsequent bursts with delayed-purge queues.
const MI_OPTION_PURGE_DELAY: c_int = 15;

/// Mirrors `git_allocator` in `libgit2/include/git2/sys/alloc.h`.
#[repr(C)]
struct GitAllocator {
    gmalloc: unsafe extern "C" fn(usize, *const c_char, c_int) -> *mut c_void,
    grealloc: unsafe extern "C" fn(*mut c_void, usize, *const c_char, c_int) -> *mut c_void,
    gfree: unsafe extern "C" fn(*mut c_void),
}

unsafe extern "C" fn mi_git_malloc(n: usize, _file: *const c_char, _line: c_int) -> *mut c_void {
    // SAFETY: `mi_malloc` accepts any byte count `n` and returns a pointer valid
    // for `mi_realloc`/`mi_free`, or null on OOM.
    unsafe { libmimalloc_sys::mi_malloc(n) }
}

unsafe extern "C" fn mi_git_realloc(
    ptr: *mut c_void,
    size: usize,
    _file: *const c_char,
    _line: c_int,
) -> *mut c_void {
    // SAFETY: `ptr` is either null or was returned by `mi_git_malloc`/`mi_git_realloc`.
    unsafe { libmimalloc_sys::mi_realloc(ptr, size) }
}

unsafe extern "C" fn mi_git_free(ptr: *mut c_void) {
    // SAFETY: `ptr` is either null or was returned by `mi_git_malloc`/`mi_git_realloc`.
    unsafe { libmimalloc_sys::mi_free(ptr) }
}

/// Apply Poracode's bounded `libgit2` object-cache and mwindow limits.
///
/// # Safety
///
/// Mutates process-global `libgit2` tuning variables (`git_cache__max_storage`,
/// `git_mwindow__*`) without synchronization; caller must invoke once before
/// spawning worker threads or concurrent `git2` operations.
unsafe fn configure_libgit2_limits() {
    // SAFETY: Caller upholds pre-thread invocation.
    unsafe {
        let _ = git2::opts::set_cache_max_size(LIBGIT2_CACHE_MAX_BYTES);
        let _ = git2::opts::set_mwindow_size(LIBGIT2_MWINDOW_SIZE_BYTES);
        let _ = git2::opts::set_mwindow_mapped_limit(LIBGIT2_MWINDOW_MAPPED_LIMIT_BYTES);
        let _ = git2::opts::set_mwindow_file_limit(LIBGIT2_MWINDOW_FILE_LIMIT);
    }
}

/// Configure process-wide `mimalloc` options at startup before worker threads
/// are spawned. Safe to invoke in modes such as `--exec-v1` that do not
/// initialize `libgit2`.
pub fn configure_process_allocator() {
    static ALLOCATOR_CONFIGURED: Once = Once::new();
    ALLOCATOR_CONFIGURED.call_once(|| {
        unsafe extern "C" {
            fn mi_option_set_default(option: c_int, value: c_long);
        }
        // SAFETY: Called once at process startup before worker threads are
        // spawned. `mi_option_set_default` overrides mimalloc's built-in 1000 ms
        // default while preserving any explicit `MIMALLOC_PURGE_DELAY` override.
        unsafe {
            mi_option_set_default(MI_OPTION_PURGE_DELAY, 0);
        }
    });
}

/// Route `libgit2` allocations through `mimalloc` and apply bounded cache/mwindow
/// limits. Must be called once at process startup before any `git2` call triggers
/// `git_libgit2_init()` and before worker threads are spawned.
pub fn configure_process_libgit2() {
    static CONFIGURED: Once = Once::new();
    configure_process_allocator();
    CONFIGURED.call_once(|| {
        let mut allocator = GitAllocator {
            gmalloc: mi_git_malloc,
            grealloc: mi_git_realloc,
            gfree: mi_git_free,
        };
        // SAFETY: Called once at process startup before `git_libgit2_init()`
        // and before spawning worker threads; `libgit2` copies the struct by
        // value inside `git_allocator_setup`, and `allocator` lives until return.
        unsafe {
            let _ = libgit2_sys::git_libgit2_opts(
                libgit2_sys::GIT_OPT_SET_ALLOCATOR as c_int,
                (&raw mut allocator).cast::<c_void>(),
            );
            configure_libgit2_limits();
        }
    });
}

/// Force `mimalloc` to collect the current thread's heap and purge unused OS
/// pages (`VirtualFree(MEM_DECOMMIT)` on Windows, `madvise(MADV_DONTNEED)` on
/// Unix), including abandoned pages from exited scoped worker threads.
pub fn trim_memory() {
    unsafe extern "C" {
        fn mi_collect(force: bool);
    }
    // SAFETY: `mi_collect(true)` only inspects mimalloc-owned segments and
    // purges free pages to the OS; live Rust/C allocations remain untouched.
    unsafe {
        mi_collect(true);
    }

    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> i32;
        }
        // SAFETY: `malloc_trim(0)` asks glibc to release any free OS-crt pages
        // (for libc-internal buffers not allocated via mimalloc).
        unsafe {
            malloc_trim(0);
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn trim_memory_runs_before_and_after_allocations() {
        trim_memory();
        let burst: Vec<Vec<u8>> = (0..256).map(|_| vec![0xAA; 8192]).collect();
        drop(burst);
        trim_memory();
    }
}
