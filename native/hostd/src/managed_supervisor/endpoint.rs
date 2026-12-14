//! Private one-connection IPC endpoint for the main-process shell supervisor.
//!
//! The endpoint itself owns the listening socket. Callers receive only the
//! connected stream, so the address is useful only while this hostd instance
//! is alive and the socket path is removed as soon as the main process joins.

use std::io;

use tokio::io::{AsyncRead, AsyncWrite};

pub(super) struct Endpoint {
    address: String,
    listener: Listener,
}

enum Listener {
    #[cfg(unix)]
    Unix {
        listener: tokio::net::UnixListener,
        directory: tempfile::TempDir,
        path: std::path::PathBuf,
    },
    #[cfg(windows)]
    Windows(tokio::net::windows::named_pipe::NamedPipeServer),
}

impl Endpoint {
    /// Bind a private one-shot listener. Invoke inside a current-thread Tokio
    /// runtime so all future readiness operations use hostd's runtime.
    pub(super) fn bind() -> io::Result<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            // macOS `sockaddr_un` has a short path limit. Keep both the random
            // directory and leaf name short and place them directly in /tmp.
            let directory = tempfile::Builder::new().prefix("pc-").tempdir_in("/tmp")?;
            std::fs::set_permissions(directory.path(), std::fs::Permissions::from_mode(0o700))?;
            let path = directory.path().join("s");
            let listener = tokio::net::UnixListener::bind(&path)?;
            let address = path.to_string_lossy().into_owned();
            Ok(Self {
                address,
                listener: Listener::Unix {
                    listener,
                    directory,
                    path,
                },
            })
        }

        #[cfg(windows)]
        {
            use tokio::net::windows::named_pipe::ServerOptions;

            let name = format!(r"\\.\pipe\poracode-supervisor-{}", uuid::Uuid::new_v4());
            let listener = ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .create(&name)?;
            Ok(Self {
                address: name,
                listener: Listener::Windows(listener),
            })
        }

        #[cfg(not(any(unix, windows)))]
        {
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "managed shell supervisor IPC is unsupported on this platform",
            ))
        }
    }

    pub(super) fn address(&self) -> &str {
        &self.address
    }

    /// Accept exactly one private peer and remove the published endpoint path.
    pub(super) async fn accept(
        self,
    ) -> io::Result<impl AsyncRead + AsyncWrite + Unpin + Send + 'static> {
        match self.listener {
            #[cfg(unix)]
            Listener::Unix {
                listener,
                directory,
                path,
            } => {
                let (stream, _) = listener.accept().await?;
                // The directory remains owned until this point, keeping the
                // socket live only for the first connect attempt.
                std::fs::remove_file(path)?;
                drop(directory);
                Ok(stream)
            }
            #[cfg(windows)]
            Listener::Windows(mut server) => {
                server.connect().await?;
                Ok(server)
            }
        }
    }
}
