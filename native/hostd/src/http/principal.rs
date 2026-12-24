//! Fairness between signed-in clients. One paired device must not take every
//! handler or event socket, and its own stop and approval requests must stay
//! admissible while the rest of its requests are running.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use super::{Request, Response, ServerState, environment_bearer, normalized_path};

/// Requests one client may have in the host at once.
const MAX_REQUESTS_PER_PRINCIPAL: usize = 64;
/// The part of that only [`is_control`] requests may use.
const RESERVED_CONTROL_REQUESTS: usize = 8;
/// Event, proxy and preview sockets one client may hold open.
pub(super) const MAX_SOCKETS_PER_PRINCIPAL: usize = 16;

#[derive(Default)]
pub(super) struct PrincipalWork(Mutex<HashMap<String, usize>>);

pub(super) struct PrincipalLease {
    work: Arc<PrincipalWork>,
    session_id: String,
}

impl PrincipalWork {
    fn admit(self: &Arc<Self>, session_id: String, control: bool) -> Option<PrincipalLease> {
        let limit = if control {
            MAX_REQUESTS_PER_PRINCIPAL
        } else {
            MAX_REQUESTS_PER_PRINCIPAL - RESERVED_CONTROL_REQUESTS
        };
        let mut running = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let count = running.entry(session_id.clone()).or_insert(0);
        if *count >= limit {
            return None;
        }
        *count += 1;
        Some(PrincipalLease {
            work: Arc::clone(self),
            session_id,
        })
    }
}

impl Drop for PrincipalLease {
    fn drop(&mut self) {
        let mut running = self.work.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(count) = running.get_mut(&self.session_id) {
            *count -= 1;
            if *count == 0 {
                running.remove(&self.session_id);
            }
        }
    }
}

/// Stop, close and answer. The same routes, direct or through an environment.
fn is_control(method: &str, path: &str) -> bool {
    if method != "POST" {
        return false;
    }
    let Some(rest) = path.strip_prefix("/api/threads/") else {
        return false;
    };
    rest.split_once('/').is_some_and(|(id, action)| {
        !id.is_empty()
            && matches!(
                action,
                "interrupt" | "close" | "terminal/close" | "requests/resolve"
            )
    })
}

pub(super) fn busy() -> Response {
    let mut response = Response::error_with_message(
        429,
        "principal_busy",
        "This paired client has too much in progress; retry shortly.",
    );
    response
        .headers
        .push(("Retry-After".to_owned(), "1".to_owned()));
    response
}

/// Count one signed-in request against its client. A request without a valid
/// bearer is not counted; its route refuses it.
pub(super) fn admit(
    request: &Request,
    state: &ServerState,
) -> Result<Option<PrincipalLease>, Response> {
    let Some(auth) = &state.auth else {
        return Ok(None);
    };
    let proxied = crate::environment_proxy::parse_proxy_target(&request.raw_target)
        .ok()
        .flatten();
    let token = match &proxied {
        Some(_) => request
            .header("x-poracode-environment-authorization")
            .and_then(environment_bearer)
            .map(str::to_owned),
        None => request.bearer_token(),
    };
    let Some(session) = token.and_then(|token| auth.authenticate(&token, &[]).ok()) else {
        return Ok(None);
    };
    let path = proxied.as_ref().map_or_else(
        || normalized_path(request.path.as_str()),
        |target| normalized_path(&target.raw_child_path),
    );
    state
        .principal_work
        .admit(session.session_id, is_control(&request.method, path))
        .map(Some)
        .ok_or_else(busy)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    #[test]
    fn one_client_cannot_take_the_control_reserve_or_another_clients_share() {
        let work = Arc::new(PrincipalWork::default());
        let bulk: Vec<_> = (0..MAX_REQUESTS_PER_PRINCIPAL - RESERVED_CONTROL_REQUESTS)
            .map(|_| work.admit("a".into(), false).expect("bulk"))
            .collect();
        assert!(work.admit("a".into(), false).is_none());
        let control: Vec<_> = (0..RESERVED_CONTROL_REQUESTS)
            .map(|_| work.admit("a".into(), true).expect("control"))
            .collect();
        assert!(work.admit("a".into(), true).is_none());
        assert!(work.admit("b".into(), false).is_some());
        drop((bulk, control));
        assert!(work.0.lock().expect("lock").is_empty());
    }

    #[test]
    fn only_stop_close_and_answer_are_control() {
        assert!(is_control("POST", "/api/threads/t1/interrupt"));
        assert!(is_control("POST", "/api/threads/t1/terminal/close"));
        assert!(is_control("POST", "/api/threads/t1/requests/resolve"));
        assert!(!is_control("GET", "/api/threads/t1/interrupt"));
        assert!(!is_control("POST", "/api/threads/t1/send"));
        assert!(!is_control("POST", "/api/threads//interrupt"));
        assert!(!is_control("POST", "/api/projects/t1/close"));
    }
}
