//! The device a thread's agent uses. It holds the same kind of lease as a
//! client and is served by the same request handling, so the busy, limit and
//! expiry rules cannot differ between the two.
//!
//! An agent's lease ends when its thread is gone, when the host stops, or
//! after one lifetime without use.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

use super::{
    Caller, DEVICE_LEASE_TTL_MS, DEVICE_WORKSPACE_VERSION, DeviceLease, WorkspaceState,
    device_route, now_ms, public_session, state_for, workspace_shutdown,
};
use crate::auth::AuthStore;
use crate::http_v3::{V3Request, V3Response};

/// How long a device may take to start before the new lease lapses.
const STARTING_TTL_MS: u128 = 10 * 60 * 1000;
const SWEEP_EVERY: Duration = Duration::from_secs(15);
const NOT_ATTACHED: &str = "Attach a device to this thread with the desired access mode.";

/// Whether a thread still exists.
pub(crate) type ThreadExists = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// One thread's agent, for the length of a tool call.
pub(crate) struct DeviceAgent<'a> {
    pub base_dir: &'a Path,
    pub thread_id: &'a str,
    /// Checks a client that took the thread's device session into its panel.
    pub auth: &'a AuthStore,
    /// Refuses once the thread or its Devices plugin no longer allows devices.
    pub allowed: &'a dyn Fn() -> Result<(), String>,
    pub thread_exists: ThreadExists,
}

/// The one lease a tool call acts through.
struct Held {
    principal: String,
    session_id: String,
}

impl DeviceAgent<'_> {
    pub(crate) fn list(&self) -> Result<Value, String> {
        (self.allowed)()?;
        self.send("device-inventory", &self.own_principal(), None, None)
    }

    /// Attaches `device_id` for this thread, starting it first when it is
    /// stopped and control was asked for.
    pub(crate) fn open(&self, device_id: &str, access: &str) -> Result<Value, String> {
        let inventory = self.list()?;
        let device = find_device(&inventory, device_id)
            .ok_or("Unknown device. Call list_devices and pass a device id from its result.")?;
        let (held, created) = match self.reusable(device_id, access)? {
            Some(held) => (held, false),
            None => (self.attach(&inventory, device_id, access)?, true),
        };
        let opened = self.finish_open(&held, device_id, access, &device, created);
        if opened.is_err() && created {
            // Do not leave a device held by a call that failed.
            let _ = self.detach(&held);
        }
        opened
    }

    pub(crate) fn screenshot(&self) -> Result<Value, String> {
        let held = self.held(false)?;
        self.refresh_booted_device(&held)?;
        self.send(
            "device-frame",
            &held.principal,
            Some(&held.session_id),
            None,
        )
    }

    pub(crate) fn inspect(&self) -> Result<Value, String> {
        let held = self.held(false)?;
        self.refresh_booted_device(&held)?;
        self.send(
            "device-inspect",
            &held.principal,
            Some(&held.session_id),
            None,
        )
    }

    pub(crate) fn control(&self, action: &Value) -> Result<Value, String> {
        let held = self.held(true)?;
        if action["kind"] != "start" {
            self.refresh_booted_device(&held)?;
        }
        self.send(
            "device-action",
            &held.principal,
            Some(&held.session_id),
            Some(action),
        )
    }

    fn own_principal(&self) -> String {
        format!("agent:{}", self.thread_id)
    }

    fn state(&self) -> Arc<Mutex<WorkspaceState>> {
        state_for(Some(self.base_dir))
    }

    /// The thread's right to use devices, and for a session a client adopted,
    /// that client's as well.
    fn authorize(&self, principal: &str, control: bool) -> Result<(), V3Response> {
        (self.allowed)()
            .map_err(|message| V3Response::error(403, "device_agent_denied", &message))?;
        if principal == self.own_principal() {
            return Ok(());
        }
        let scopes: &[&str] = if control {
            &["session:operate"]
        } else {
            &["session:read"]
        };
        self.auth
            .authenticate_session(principal, scopes)
            .map(|_| ())
            .map_err(V3Response::from_auth)
    }

    fn send(
        &self,
        route: &str,
        principal: &str,
        session_id: Option<&str>,
        body: Option<&Value>,
    ) -> Result<Value, String> {
        let mut params = BTreeMap::from([("threadId".to_owned(), self.thread_id.to_owned())]);
        if let Some(session_id) = session_id {
            params.insert("sessionId".to_owned(), session_id.to_owned());
        }
        let body = body.map(Value::to_string).unwrap_or_default();
        let request = V3Request {
            method: "POST",
            path: "",
            query: &[],
            headers: &[],
            body: body.as_bytes(),
        };
        let authorize = |control| self.authorize(principal, control);
        let caller = Caller {
            principal,
            base_dir: Some(self.base_dir),
            authorize: &authorize,
            can_operate: false,
            renews: false,
        };
        let response = device_route(route, &request, &caller, &params, |_, _| {});
        let mut reply: Value = serde_json::from_slice(&response.body)
            .map_err(|_| "The device workspace gave no readable answer.".to_owned())?;
        if response.status == 200 {
            return Ok(reply);
        }
        Err(match reply["error"]["message"].take() {
            Value::String(message) => message,
            _ => format!("The device request failed ({}).", response.status),
        })
    }

    /// The thread's single agent-usable lease, which this use keeps alive when
    /// the agent opened it. A grant the user made keeps its own expiry.
    fn held(&self, control: bool) -> Result<Held, String> {
        (self.allowed)()?;
        let state = self.state();
        let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
        st.ensure_init();
        let mut mine = st
            .leases
            .iter_mut()
            .filter(|(_, lease)| usable_by_agent(lease, self.thread_id));
        let (Some((session_id, lease)), None) = (mine.next(), mine.next()) else {
            return Err(NOT_ATTACHED.to_owned());
        };
        if control && lease.session["agentAccess"] != "control" {
            return Err("The user granted agent viewing only.".to_owned());
        }
        if lease.agent_owned {
            renew(lease, DEVICE_LEASE_TTL_MS);
        }
        Ok(Held {
            principal: lease.principal.clone(),
            session_id: session_id.clone(),
        })
    }

    /// The thread's lease on `device_id`, if it already grants `access`. Any
    /// other agent lease of the thread is given up, so there is only ever one.
    fn reusable(&self, device_id: &str, access: &str) -> Result<Option<Held>, String> {
        let others = {
            let state = self.state();
            let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
            st.ensure_init();
            let mine = st
                .leases
                .iter()
                .filter(|(_, lease)| usable_by_agent(lease, self.thread_id));
            let mut others = Vec::new();
            for (session_id, lease) in mine {
                let held = Held {
                    principal: lease.principal.clone(),
                    session_id: session_id.clone(),
                };
                if lease.session["device"]["id"] == device_id
                    && (lease.session["access"] == "control" || access == "view")
                {
                    return Ok(Some(held));
                }
                others.push(held);
            }
            others
        };
        for held in others {
            self.detach(&held)?;
        }
        Ok(None)
    }

    fn attach(&self, inventory: &Value, device_id: &str, access: &str) -> Result<Held, String> {
        let principal = self.own_principal();
        let attach = json!({
            "version": DEVICE_WORKSPACE_VERSION,
            "generation": inventory["generation"],
            "deviceId": device_id,
            "access": access,
            "agentAccess": access,
        });
        let session = self.send("device-attach", &principal, None, Some(&attach))?;
        let session_id = session["id"]
            .as_str()
            .ok_or("The device was not attached.")?
            .to_owned();
        Ok(Held {
            principal,
            session_id,
        })
    }

    fn detach(&self, held: &Held) -> Result<(), String> {
        self.send(
            "device-detach",
            &held.principal,
            Some(&held.session_id),
            None,
        )
        .map(|_| ())
    }

    fn finish_open(
        &self,
        held: &Held,
        device_id: &str,
        access: &str,
        device: &Value,
        created: bool,
    ) -> Result<Value, String> {
        if device["state"] == "stopped" && access == "control" {
            // Until it is marked agent-owned below, no panel can adopt it.
            if created {
                self.with_lease(held, |lease| renew(lease, STARTING_TTL_MS))?;
            }
            self.send(
                "device-action",
                &held.principal,
                Some(&held.session_id),
                Some(&json!({ "kind": "start" })),
            )?;
        }
        // The session was described before the device started.
        let fresh = find_device(&self.list()?, device_id);
        let session = self.with_lease(held, |lease| {
            if let Some(mut fresh) = fresh {
                if let Some(target) = &lease.android_target {
                    target.advertise_controls(&mut fresh);
                }
                lease.session["device"] = fresh;
            }
            if created {
                // Only a lease this call made is the agent's to keep alive.
                lease.agent_owned = true;
            }
            if lease.agent_owned {
                renew(lease, DEVICE_LEASE_TTL_MS);
            }
            public_session(&lease.session)
        })?;
        if created {
            keep_swept(self.state(), Arc::clone(&self.thread_exists));
        }
        Ok(session)
    }

    fn with_lease<T>(
        &self,
        held: &Held,
        change: impl FnOnce(&mut DeviceLease) -> T,
    ) -> Result<T, String> {
        let state = self.state();
        let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
        st.ensure_init();
        st.leases
            .get_mut(&held.session_id)
            .filter(|lease| lease.principal == held.principal)
            .map(change)
            .ok_or_else(|| "Device session has expired or is not attached.".to_owned())
    }

    /// An emulator that finished booting after it was attached is only known
    /// to a new discovery, which the request then binds to.
    fn refresh_booted_device(&self, held: &Held) -> Result<(), String> {
        let unbound = {
            let state = self.state();
            let st = state.lock().unwrap_or_else(|p| p.into_inner());
            st.injected_devices.is_empty()
                && st.leases.get(&held.session_id).is_some_and(|lease| {
                    lease.session["device"]["platform"] == "android"
                        && lease.android_target.is_none()
                })
        };
        if unbound {
            self.list()?;
        }
        Ok(())
    }
}

fn usable_by_agent(lease: &DeviceLease, thread_id: &str) -> bool {
    lease.thread_id == thread_id && lease.session["agentAccess"] != "none"
}

fn renew(lease: &mut DeviceLease, lifetime_ms: u128) {
    lease.expires_at_ms = now_ms() + lifetime_ms;
    lease.session["expiresAt"] = json!(lease.expires_at_ms as u64);
}

fn find_device(inventory: &Value, device_id: &str) -> Option<Value> {
    inventory["devices"]
        .as_array()?
        .iter()
        .find(|device| device["id"] == device_id)
        .cloned()
}

/// Releases lapsed leases and those of deleted threads without waiting for the
/// next device request, for as long as an agent lease exists.
fn keep_swept(state: Arc<Mutex<WorkspaceState>>, thread_exists: ThreadExists) {
    {
        let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
        if std::mem::replace(&mut st.sweeping, true) {
            return;
        }
    }
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(SWEEP_EVERY);
            if *workspace_shutdown().borrow() || !sweep(&state, &*thread_exists) {
                return;
            }
        }
    });
}

/// One pass. `false` once no agent lease is left, which ends the sweeping.
fn sweep(state: &Mutex<WorkspaceState>, thread_exists: &dyn Fn(&str) -> bool) -> bool {
    let threads: Vec<String> = {
        let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
        st.ensure_init();
        st.leases.values().map(|l| l.thread_id.clone()).collect()
    };
    // The database is read while no device request is held up.
    let gone: Vec<String> = threads
        .into_iter()
        .filter(|thread_id| !thread_exists(thread_id))
        .collect();
    let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
    st.leases.retain(|_, lease| {
        let keep = !gone.contains(&lease.thread_id);
        if !keep {
            lease.cancel.send_replace(true);
        }
        keep
    });
    st.ensure_init();
    let remaining = st
        .leases
        .values()
        .any(|l| l.agent_owned || l.principal.starts_with("agent:"));
    if !remaining {
        st.sweeping = false;
    }
    remaining
}

#[cfg(test)]
mod tests;
