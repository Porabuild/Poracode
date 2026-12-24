//! Sockets that child processes must not keep.
//!
//! The host starts agents, shells and Git while client connections are open. A
//! child that inherits a connection holds it until the child exits: the client
//! never sees it close, and then gets a reset instead of the end of the reply.

use std::io;
use std::net::TcpStream;

/// Clone a connection without letting child processes inherit the clone.
pub trait PrivateClone: Sized {
    /// Like `try_clone`, whose clone is inheritable on Windows.
    fn try_clone_private(&self) -> io::Result<Self>;
}

impl PrivateClone for TcpStream {
    #[allow(clippy::disallowed_methods)]
    fn try_clone_private(&self) -> io::Result<Self> {
        let clone = self.try_clone()?;
        // Only a process started between these two calls can still receive the
        // clone. Unix clones are created close-on-exec.
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawSocket as _;
            use windows::Win32::Foundation::{
                HANDLE, HANDLE_FLAG_INHERIT, HANDLE_FLAGS, SetHandleInformation,
            };
            let handle = HANDLE(clone.as_raw_socket() as *mut _);
            // SAFETY: `clone` keeps its handle open for the call.
            #[allow(unsafe_code)]
            unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0)) }
                .map_err(io::Error::other)?;
        }
        Ok(clone)
    }
}

#[cfg(all(test, windows))]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;
    use std::process::{Command, Stdio};

    #[test]
    fn a_closed_connection_ends_while_a_child_process_still_runs() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (mut server, _) = listener.accept().unwrap();
        let tracked = server.try_clone_private().unwrap();
        // The child waits on stdin, so it outlives the connection.
        let mut child = Command::new("cmd.exe")
            .args(["/d", "/c", "set /p line="])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        server.write_all(b"reply").unwrap();
        drop((server, tracked));

        client
            .set_read_timeout(Some(std::time::Duration::from_secs(10)))
            .unwrap();
        let mut reply = Vec::new();
        let ended = client.read_to_end(&mut reply);
        let still_running = child.try_wait().unwrap().is_none();
        drop(child.stdin.take());
        child.wait().unwrap();
        ended.unwrap();
        assert_eq!(reply, b"reply");
        assert!(still_running);
    }
}
