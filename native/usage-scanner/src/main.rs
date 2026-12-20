#![cfg_attr(windows, windows_subsystem = "windows")]

use poracode_usage_scanner::run_args;

// Avoid musl allocator contention between the parallel log parsers.
#[cfg(target_env = "musl")]
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(run_args(args));
}
