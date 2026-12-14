//! One supervised runtime per profile lease. Only the owning backend can
//! request launch, signal and join via the private managed-host pipe.
mod admission;
mod acp_read;
mod artwork;
mod endpoint;
mod hook;
mod link_preview;
mod package_digest;
pub use package_digest::serve_stdio as serve_plugin_digest;
mod pi;
mod relay;
mod requests;
mod scanner_file;
mod shells;
mod skills;
pub mod tailscale;
mod wsl;
#[cfg(windows)]
pub use wsl::internal_read_resolv_conf;

use endpoint::Endpoint;
use poracode_hostdb_writer::stdio::HostReply;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io,
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    sync::{Arc, Weak},
    thread,
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    process::{Child, Command},
    sync::oneshot,
    time::timeout,
};
use uuid::Uuid;

#[derive(Default)]
pub struct Supervisor {
    current: Option<Generation>,
    joining: Weak<()>,
}
struct Generation {
    id: String,
    stop: Option<oneshot::Sender<()>>,
    worker: thread::JoinHandle<io::Result<ExitStatus>>,
}
impl Generation {
    fn stop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
    }
    fn join(self) -> Result<Value, String> {
        let status = self
            .worker
            .join()
            .map_err(|_| "supervisor worker panicked")?
            .map_err(|e| e.to_string())?;
        Ok(json!({"code": status.code()}))
    }
}
impl Drop for Supervisor {
    fn drop(&mut self) {
        if let Some(mut generation) = self.current.take() {
            generation.stop();
            let _ = generation.join();
        }
    }
}
#[derive(Deserialize)]
struct Launch {
    executable: PathBuf,
    entry: PathBuf,
    cwd: PathBuf,
    env: BTreeMap<String, String>,
}

impl Supervisor {
    pub fn dispatch(&mut self, root: &Path, op: &str, params: &Value) -> Result<HostReply, String> {
        if op == "host.supervisor.launch" {
            if self.current.is_some() || self.joining.upgrade().is_some() {
                return Err("supervisor already running".into());
            }
            let request: Launch =
                serde_json::from_value(params.clone()).map_err(|_| "invalid supervisor launch")?;
            if request.env.get("PORACODE_DATA_DIR").map(Path::new) != Some(root)
                || !request.executable.is_absolute()
                || !request.entry.is_absolute()
                || !request.cwd.is_absolute()
            {
                return Err("invalid supervisor paths".into());
            }
            let (generation, reply) =
                launch(request).map_err(|e| format!("supervisor launch failed: {e}"))?;
            self.current = Some(generation);
            return Ok(HostReply::Ready(reply));
        }
        let Some(current) = self
            .current
            .as_mut()
            .filter(|g| Some(g.id.as_str()) == params["id"].as_str())
        else {
            return Err("stale supervisor generation".into());
        };
        match op {
            "host.supervisor.stop" => {
                current.stop();
                Ok(HostReply::Ready(Value::Null))
            }
            "host.supervisor.join" => {
                let generation = self.current.take().ok_or("missing supervisor")?;
                let guard = Arc::new(());
                self.joining = Arc::downgrade(&guard);
                // The backend requests join on transport closure. Never block
                // the storage writer while a runtime is completing disposal.
                Ok(HostReply::Join(Box::new(move || {
                    let _guard = guard;
                    generation.join()
                })))
            }
            _ => Err("unknown supervisor operation".into()),
        }
    }
}

fn launch(request: Launch) -> io::Result<(Generation, Value)> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let enter = runtime.enter();
    let host = Endpoint::bind()?;
    let peer = Endpoint::bind()?;
    let id = Uuid::new_v4().to_string();
    let token = || format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let host_token = token();
    let peer_token = token();
    let bootstrap = json!({"address":peer.address(),"token":peer_token}).to_string();
    let mut command = Command::new(request.executable);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command
        .arg(request.entry)
        .current_dir(request.cwd)
        .env_clear()
        .envs(request.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::from(io::stderr()))
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()?;
    let reply = json!({"address":host.address(),"token":host_token,"pid":child.id(),"id":id});
    let (stop, stopped) = oneshot::channel();
    drop(enter);
    let worker = thread::Builder::new()
        .name("supervisor".into())
        .spawn(move || {
            runtime.block_on(async move {
                let pipe = child.stdin.take();
                let attached = std::cell::Cell::new(false);
                let connection = async {
                    let (a, b) = timeout(Duration::from_secs(15), async {
                        let mut stdin = pipe
                            .ok_or_else(|| io::Error::other("missing supervisor bootstrap pipe"))?;
                        stdin.write_all(bootstrap.as_bytes()).await?;
                        drop(stdin);
                        tokio::try_join!(host.accept(), peer.accept())
                    })
                    .await??;
                    attached.set(true);
                    relay::run(a, b, &host_token, &peer_token).await
                };
                supervise(&mut child, stopped, connection, &attached).await
            })
        })?;
    Ok((
        Generation {
            id,
            stop: Some(stop),
            worker,
        },
        reply,
    ))
}

async fn supervise(
    child: &mut Child,
    stopped: oneshot::Receiver<()>,
    connection: impl Future<Output = io::Result<()>>,
    attached: &std::cell::Cell<bool>,
) -> io::Result<ExitStatus> {
    tokio::pin!(connection);
    let closed = tokio::select! {
        status=child.wait()=>{
            // The supervisor may have already written its final frames.
            if attached.get() {
                let _ = timeout(Duration::from_secs(2), connection).await;
            }
            return status
        }
        _=stopped=>false,
        result=&mut connection=>{
            if let Err(error)=result {eprintln!("supervisor transport: {error}");}
            true
        }
    };
    let terminate = async {
        if let Some(pid) = child.id() {
            #[cfg(unix)]
            // SAFETY: this task exclusively owns the unreaped child. Its
            // positive PID cannot be recycled before child.wait returns.
            unsafe {
                libc::kill(pid as libc::pid_t, libc::SIGTERM);
            }
            #[cfg(windows)]
            {
                // The backend sent an in-band shutdown before requesting
                // stop. Allow final IPC to drain before forcing the tree down.
                if !closed && let Ok(status) = timeout(Duration::from_secs(7), child.wait()).await {
                    return status;
                }
                if let Some(root) = std::env::var_os("SystemRoot") {
                    let _ = timeout(
                        Duration::from_secs(3),
                        Command::new(PathBuf::from(root).join("System32/taskkill.exe"))
                            .args(["/PID", &pid.to_string(), "/T", "/F"])
                            .creation_flags(0x08000000)
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .kill_on_drop(true)
                            .status(),
                    )
                    .await;
                }
                let _ = child.start_kill();
            }
        }
        if let Ok(result) = timeout(Duration::from_secs(7), child.wait()).await {
            return result;
        }
        child.start_kill()?;
        child.wait().await
    };
    if closed {
        return terminate.await;
    }
    tokio::pin!(terminate);
    tokio::select! {
        result=&mut terminate=>{
            if attached.get() {
                let _ = timeout(Duration::from_secs(2), connection).await;
            }
            result
        }
        _=&mut connection=>terminate.await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lifecycle_operations_require_an_active_generation() {
        let mut supervisor = Supervisor::default();
        for op in ["host.supervisor.stop", "host.supervisor.join"] {
            for params in [
                json!({"distro":"Linux"}),
                json!({"id":"stale","distro":"Linux"}),
            ] {
                assert!(
                    matches!(supervisor.dispatch(Path::new("."), op, &params), Err(e) if e == "stale supervisor generation")
                );
            }
        }
    }
}
