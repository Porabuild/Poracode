#![cfg_attr(windows, windows_subsystem = "windows")]

fn main() -> Result<(), String> {
    poracode_hostd::desktop_helpers::profile_owner_main()
}
