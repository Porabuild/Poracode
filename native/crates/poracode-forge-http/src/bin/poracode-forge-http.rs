#[cfg(target_os = "linux")]
fn main() {
    use std::ffi::OsStr;

    let mut args = std::env::args_os();
    let _program = args.next();
    if args.next().as_deref() != Some(OsStr::new("--forge-http-stdio"))
        || args.next().is_some()
        || poracode_forge_http::serve_distro_stdio().is_err()
    {
        std::process::exit(1);
    }
}

#[cfg(not(target_os = "linux"))]
fn main() {
    std::process::exit(1);
}
