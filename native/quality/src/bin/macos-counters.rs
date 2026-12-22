#[cfg(target_os = "macos")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use mach2::mach_time::mach_timebase_info;

    let pid: libc::pid_t = std::env::args().nth(1).ok_or("missing pid")?.parse()?;
    let mut usage = std::mem::MaybeUninit::<libc::rusage_info_v2>::uninit();
    // SAFETY: RUSAGE_INFO_V2 writes the matching structure into this buffer.
    if unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, usage.as_mut_ptr().cast()) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    // SAFETY: proc_pid_rusage initialized the buffer on success.
    let usage = unsafe { usage.assume_init() };
    let mut scale = mach_timebase_info::default();
    // SAFETY: scale is writable for the duration of this synchronous call.
    if unsafe { mach_timebase_info(&mut scale) } != 0 || scale.numer == 0 || scale.denom == 0 {
        return Err("unavailable Mach timebase".into());
    }
    let ticks = u128::from(usage.ri_user_time) + u128::from(usage.ri_system_time);
    let nanos = ticks * u128::from(scale.numer) / u128::from(scale.denom);
    println!(
        "{nanos},{},{},{}",
        usage.ri_resident_size, usage.ri_diskio_bytesread, usage.ri_diskio_byteswritten
    );
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn main() -> Result<(), &'static str> {
    Err("macos-counters requires macOS")
}
