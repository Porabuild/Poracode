//! Electron's Crashpad uses task exception ports on macOS. Their send rights
//! survive exec, so even a detached shell grandchild can keep a past Nightly
//! session's handler alive. Drop the inherited rights before launching services.
//! Only touch the desktop backend's task, never Electron or standalone hosts.

const EXC_MASK_CRASH: u32 = 1 << 10;
const EXC_MASK_RESOURCE: u32 = 1 << 11;
const EXCEPTION_DEFAULT: i32 = 1;
#[cfg(target_arch = "aarch64")]
const THREAD_STATE_NONE: i32 = 5;
#[cfg(target_arch = "x86_64")]
const THREAD_STATE_NONE: i32 = 13;

unsafe extern "C" {
    static mach_task_self_: libc::mach_port_t;
    fn task_set_exception_ports(
        task: libc::mach_port_t,
        mask: u32,
        port: libc::mach_port_t,
        behavior: i32,
        flavor: i32,
    ) -> libc::kern_return_t;
}

pub(super) fn detach() {
    // SAFETY: the current task port is valid for the process lifetime.
    // MACH_PORT_NULL removes only the specified handlers. No pointers cross FFI.
    let status = unsafe {
        task_set_exception_ports(
            mach_task_self_,
            EXC_MASK_CRASH | EXC_MASK_RESOURCE,
            0,
            EXCEPTION_DEFAULT,
            THREAD_STATE_NONE,
        )
    };
    if status != 0 {
        eprintln!("poracode-hostd: failed to release inherited crash ports ({status})");
    }
}
