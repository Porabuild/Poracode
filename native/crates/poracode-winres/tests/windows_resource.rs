//! The build script links the resource into this test binary; Windows must
//! read the version strings and load the icon from it.
#![cfg(all(windows, target_env = "msvc"))]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;

use windows::Win32::Foundation::HINSTANCE;
use windows::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
};
use windows::Win32::System::LibraryLoader::{FindResourceW, GetModuleHandleW};
use windows::Win32::UI::WindowsAndMessaging::{LoadIconW, RT_GROUP_ICON};
use windows::core::{HSTRING, PCWSTR};

fn version_string(block: &[u8], key: &str) -> String {
    let query = HSTRING::from(format!("\\StringFileInfo\\040904b0\\{key}"));
    let mut value: *mut c_void = std::ptr::null_mut();
    let mut length = 0u32;
    // SAFETY: `block` holds the version data GetFileVersionInfoW filled; the
    // returned pointer and length stay inside it.
    let found = unsafe { VerQueryValueW(block.as_ptr().cast(), &query, &mut value, &mut length) };
    assert!(found.as_bool(), "{key} is missing");
    // SAFETY: VerQueryValueW returned `length` UTF-16 units, the NUL included.
    let units = unsafe { std::slice::from_raw_parts(value.cast::<u16>(), length as usize) };
    String::from_utf16_lossy(units)
        .trim_end_matches('\0')
        .to_owned()
}

#[test]
fn windows_reads_the_version_strings() {
    let exe = std::env::current_exe().unwrap();
    let path: Vec<u16> = exe.as_os_str().encode_wide().chain([0]).collect();
    let path = PCWSTR(path.as_ptr());
    // SAFETY: `path` is a NUL-terminated wide string that outlives the calls.
    let size = unsafe { GetFileVersionInfoSizeW(path, None) };
    assert!(size > 0, "the test binary has no version resource");
    let mut block = vec![0u8; size as usize];
    // SAFETY: `block` has the `size` bytes the call may write.
    unsafe { GetFileVersionInfoW(path, None, size, block.as_mut_ptr().cast()) }.unwrap();
    assert_eq!(
        version_string(&block, "FileDescription"),
        "Poracode Resource Test"
    );
    let is_nightly = std::env::var("PORACODE_RELEASE_CHANNEL")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| std::env::var("PORACODE_CHANNEL").ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("nightly"));
    let expected_product = if is_nightly {
        "Poracode Nightly"
    } else {
        "Poracode"
    };
    assert_eq!(version_string(&block, "ProductName"), expected_product);
    assert_eq!(version_string(&block, "CompanyName"), "Porabuild");
    assert_eq!(
        version_string(&block, "FileVersion"),
        env!("CARGO_PKG_VERSION")
    );
    assert_eq!(
        version_string(&block, "OriginalFilename"),
        "poracode-winres.exe"
    );
}

#[test]
fn windows_loads_the_icon() {
    // SAFETY: a null name returns this process's own module handle.
    let module = unsafe { GetModuleHandleW(PCWSTR::null()) }.unwrap();
    let group = PCWSTR(1 as _);
    // SAFETY: `group` and RT_GROUP_ICON are integer resource identifiers.
    let found = unsafe { FindResourceW(Some(module), group, RT_GROUP_ICON) };
    assert!(!found.is_invalid(), "the test binary has no icon group");
    // SAFETY: the module is this process's image and the icon group exists.
    let icon = unsafe { LoadIconW(Some(HINSTANCE::from(module)), group) }.unwrap();
    assert!(!icon.is_invalid());
}
