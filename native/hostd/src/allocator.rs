//! Cross-platform OS heap trimming after oversized bursts.

/// Ask the platform allocator to release purged free pages back to the OS
/// after reclaiming an oversized burst buffer.
pub fn trim_memory() {
    #[cfg(target_os = "macos")]
    {
        unsafe extern "C" {
            fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
        }
        // SAFETY: Passing NULL asks macOS libmalloc to purge reclaimable pages
        // across all default zones; live allocations remain untouched.
        #[allow(unsafe_code)]
        unsafe {
            let _ = malloc_zone_pressure_relief(std::ptr::null_mut(), 0);
        }
    }

    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> i32;
        }
        // SAFETY: `malloc_trim(0)` asks glibc to release free heap pages back to the OS.
        #[allow(unsafe_code)]
        unsafe {
            let _ = malloc_trim(0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trim_memory_does_not_panic_after_burst() {
        let burst: Vec<Vec<u8>> = (0..64).map(|_| vec![0x55; 8192]).collect();
        drop(burst);
        trim_memory();
    }
}
