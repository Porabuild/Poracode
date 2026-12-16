//! Isolated process test verifying startup `mimalloc` + `libgit2` configuration
//! before any concurrent `git2` worker activity runs.

#![allow(clippy::expect_used)]

use poracode_git_helper::allocator::{
    LIBGIT2_CACHE_MAX_BYTES, LIBGIT2_MWINDOW_FILE_LIMIT, LIBGIT2_MWINDOW_MAPPED_LIMIT_BYTES,
    LIBGIT2_MWINDOW_SIZE_BYTES, configure_process_libgit2,
};
use std::ffi::c_int;
use std::sync::atomic::{AtomicU64, Ordering};

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

const MI_OPTION_PURGE_DELAY: c_int = 15;
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

#[test]
fn configure_process_libgit2_sets_allocator_purge_delay_and_bounds() {
    configure_process_libgit2();

    unsafe extern "C" {
        fn mi_option_get(option: c_int) -> std::ffi::c_long;
    }
    // SAFETY: `configure_process_libgit2` completed above on this single test thread.
    let purge_delay = unsafe { mi_option_get(MI_OPTION_PURGE_DELAY) };
    assert_eq!(purge_delay, 0);

    // SAFETY: Queries read global `libgit2` settings configured above with no concurrent threads.
    unsafe {
        assert_eq!(
            git2::opts::get_mwindow_size().expect("mwindow size"),
            LIBGIT2_MWINDOW_SIZE_BYTES
        );
        assert_eq!(
            git2::opts::get_mwindow_mapped_limit().expect("mwindow mapped limit"),
            LIBGIT2_MWINDOW_MAPPED_LIMIT_BYTES
        );
        assert_eq!(
            git2::opts::get_mwindow_file_limit().expect("mwindow file limit"),
            LIBGIT2_MWINDOW_FILE_LIMIT
        );
        let (_, allowed) = git2::opts::get_cached_memory().expect("cached memory");
        assert_eq!(allowed, LIBGIT2_CACHE_MAX_BYTES);
    }

    // Verify `libgit2` initializes and operates cleanly through the `mimalloc` allocator hook.
    let temp = std::env::temp_dir().join(format!(
        "poracode-allocator-init-{}-{}",
        std::process::id(),
        NEXT_ID.fetch_add(1, Ordering::Relaxed)
    ));
    let repo = git2::Repository::init(&temp).expect("init repo");
    drop(repo);
    let _ = std::fs::remove_dir_all(&temp);
}
