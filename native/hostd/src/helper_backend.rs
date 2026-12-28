//! One immutable selection per owner process. Resolve it before the supervisor
//! and HTTP server start, never in response to a settings change.
use poracode_hello::backend::{Selection, backend_override, saved_blood};
use poracode_hello::launch::{self, input};
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};

static ACTIVE: OnceLock<Selection> = OnceLock::new();
/// Distributions in which the selected Blood program did not start.
static ABANDONED_WSL: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

pub fn select(root: &Path, desktop: bool) -> Selection {
    let resources = launch::resources(std::env::current_exe().ok().as_deref());
    // Desktop freezes the saved choice before opening credstore. A backend
    // respawn must not apply a later settings edit until the entire app quits.
    let requested = backend_override()
        .or_else(|| {
            if !desktop {
                return None;
            }
            match input("PORACODE_DESKTOP_HELPER_BACKEND")
                .as_deref()
                .and_then(|v| v.to_str())
            {
                Some("blood") => Some(true),
                Some("rust") => Some(false),
                _ => None,
            }
        })
        .unwrap_or_else(|| saved_blood(root));
    let forced = match input("PORACODE_HELPER_FALLBACK")
        .as_deref()
        .and_then(|v| v.to_str())
    {
        Some("initialization") => Some("initialization"),
        Some("credentials") => Some("credentials"),
        Some("invalid") => Some("invalid"),
        Some("timeout") => Some("timeout"),
        Some("missing") => Some("missing"),
        Some("unavailable") => Some("unavailable"),
        _ => None,
    };
    Selection::resolve(resources, requested, forced)
}

pub fn activate(plan: Selection) -> Result<(), String> {
    ACTIVE
        .set(plan)
        .map_err(|_| "Helper backend already selected.".to_owned())
}

/// Keep intentional non-Blood paths on a fallback. Never allow the path
/// supplied by the previous Blood attempt to re-enter sibling discovery.
pub fn rust_path(plan: &Selection, slot: &str, explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = explicit.filter(|p| !launch::blood_path(p)) {
        return Some(path.to_owned());
    }
    legacy_override(slot, true).or_else(|| {
        plan.path(slot)
            .filter(|p| !launch::blood_path(p) && p.is_file())
    })
}

fn legacy_override(slot: &str, exclude_blood: bool) -> Option<PathBuf> {
    launch::OVERRIDES
        .into_iter()
        .filter(|(_, name)| *name == slot)
        .filter_map(|(key, _)| input(key).map(PathBuf::from))
        .find(|path| {
            !path.as_os_str().is_empty()
                && (!exclude_blood || !launch::blood_path(path))
                && (slot != "execd" || path.is_file())
        })
}

pub(crate) fn selected_path(slot: &str) -> Option<PathBuf> {
    match ACTIVE.get() {
        Some(plan) if plan.active() => plan.path(slot),
        Some(plan) if plan.requested() || backend_override() == Some(false) => {
            rust_path(plan, slot, None)
        }
        // Execd discovery also runs before the plan is published. A failed
        // launch must not pick up its old command path during this window.
        None if backend_override().is_some() || input("PORACODE_HELPER_FALLBACK").is_some() => {
            legacy_override(slot, true)
        }
        _ => legacy_override(slot, false),
    }
}

/// The verified Blood program for a WSL distribution. Without one the caller
/// installs the Rust helper of the same name.
pub(crate) fn selected_wsl_path(distro: &str, slot: &str, target: &str) -> Option<PathBuf> {
    let abandoned = ABANDONED_WSL.lock().unwrap_or_else(PoisonError::into_inner);
    if abandoned.contains(distro) {
        return None;
    }
    ACTIVE.get()?.wsl_path(slot, target)
}

/// Windows can check only the digest of a Linux program. When one does not
/// start, its distribution keeps the Rust helper until the host ends.
pub(crate) fn abandon_wsl(distro: &str) {
    let mut abandoned = ABANDONED_WSL.lock().unwrap_or_else(PoisonError::into_inner);
    if abandoned.insert(distro.to_owned()) {
        eprintln!("[poracode] the Blood WSL helper did not start; using the Rust helper");
    }
}

pub fn status() -> Option<Value> {
    ACTIVE.get().map(Selection::status)
}

/// Attach only to read responses. Never persist runtime information or allow
/// a stale client document to present a different active backend.
pub(crate) fn with_status(mut settings: Value) -> Value {
    if let Some(status) = status() {
        settings["experimentalRuntime"] = status;
    }
    settings
}
