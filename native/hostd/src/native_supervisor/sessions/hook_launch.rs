//! Letting a launched CLI report its state: the packaged forwarder runs on the
//! CLI's hook events and posts them to this host's loopback ingress.

use super::super::providers::HookCommand;
use super::*;

pub(super) fn installed_helpers_dir() -> Option<PathBuf> {
    let configured = std::env::var_os("PORACODE_WSL_HELPERS_DIR").map(PathBuf::from);
    crate::packaged_assets::helpers_dir(
        std::env::current_exe().ok().as_deref(),
        configured.as_deref(),
    )
}

impl ThreadSessionInner {
    /// The forwarder command and environment for a launch, when this install
    /// ships the forwarder and the provider's event mapping.
    pub(super) fn hook_launch(
        &self,
        provider: &str,
        thread_id: &str,
    ) -> Option<(HookCommand, BTreeMap<String, String>)> {
        let server = lock_unpoisoned(&self.app_controls).clone()?;
        let helpers = lock_unpoisoned(&self.helpers_dir).clone()?;
        let name = if cfg!(windows) {
            "poracode-hook.exe"
        } else {
            "poracode-hook"
        };
        let binary = helpers
            .join("hook")
            .join(super::super::mcp::mcp_relay_target_triple())
            .join(name);
        let spec = helpers
            .parent()?
            .join("agent-plugins")
            .join(provider)
            .join("hook-spec.json");
        if !binary.is_file() || !spec.is_file() {
            eprintln!("[hostd] status hooks for {provider} are not installed.");
            return None;
        }
        let (url, secret) = server
            .hook_ingress()
            .inspect_err(|error| eprintln!("[hostd] status hooks are unavailable: {error}"))
            .ok()?;
        let env = [
            ("PORACODE_HOOK_URL", url),
            ("PORACODE_HOOK_SECRET", secret),
            (
                "PORACODE_HOOK_PROTOCOL_VERSION",
                crate::AGENT_EVENT_PROTOCOL_VERSION.to_string(),
            ),
            ("PORACODE_THREAD_ID", thread_id.to_owned()),
            ("PORACODE_AGENT_KIND", provider.to_owned()),
        ]
        .map(|(key, value)| (key.to_owned(), value))
        .into();
        Some((HookCommand::new(binary.to_str()?, spec.to_str()?), env))
    }
}

impl ThreadSessionService {
    /// Apply the hook events `server` receives to these sessions.
    pub(super) fn receive_hooks_from(&self, server: &AppControlsMcpServer) {
        let inner = Arc::downgrade(&self.inner);
        server.set_hook_sink(Box::new(move |body| {
            let Some(inner) = inner.upgrade() else {
                return (503, json!({ "error": "unavailable" }));
            };
            let service = ThreadSessionService {
                inner,
                owns_sessions: false,
            };
            match service.accept_hook_event(body) {
                Ok(reply) => (202, reply),
                Err(rejection) => rejection,
            }
        }));
    }
}
