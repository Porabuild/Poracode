use super::{
    Dispatch, MAX_WS_HANDLERS, Request, Response, ServerState, secret_matches,
    validate_ws_upgrade_headers,
};
use crate::forward_registry::ForwardRegistry;
use std::net::SocketAddr;

fn denied(status: u16, code: &str) -> Dispatch {
    let mut response = Response::error(status, code);
    response
        .headers
        .push(("referrer-policy".into(), "no-referrer".into()));
    Dispatch::Respond(response)
}

fn repeated(request: &Request, key: &str) -> bool {
    request
        .headers
        .iter()
        .filter(|(name, _)| name == key)
        .nth(1)
        .is_some()
}

// Reserve minted authorities even after the host changes its wildcard DNS policy.
fn child_id(host: &str) -> Option<String> {
    let (label, _) = host.split_once('.')?;
    let (owner, id) = label.strip_prefix("f-")?.split_once('-')?;
    if owner.len() != 24 || !owner.bytes().all(|c| c.is_ascii_hexdigit()) || id.len() != 32 {
        return None;
    }
    Some(uuid::Uuid::parse_str(id).ok()?.to_string())
}

pub(super) fn dispatch(
    request: &Request,
    peer: SocketAddr,
    state: &ServerState,
) -> Option<Dispatch> {
    let hop = request.header("x-poracode-relay-request");
    if let Some(value) = hop
        && (!super::is_local_dispatch_peer(peer, state)
            || repeated(request, "x-poracode-relay-request")
            || !secret_matches(value, &state.relay_hop))
    {
        return Some(denied(403, "forward_dispatch_rejected"));
    }
    if repeated(request, "host") {
        return Some(denied(400, "invalid_host"));
    }
    let registry = state.forwards.as_deref();
    if request
        .headers
        .iter()
        .any(|(name, _)| name.starts_with("x-poracode-forward-"))
    {
        let (Some(_), Some(registry), Some(id), Some(origin)) = (
            hop,
            registry,
            request.header("x-poracode-forward-id"),
            request.header("x-poracode-forward-origin"),
        ) else {
            return Some(denied(403, "forward_dispatch_rejected"));
        };
        let stream = request.header("x-poracode-forward-stream");
        if stream.is_some_and(|value| value != "1")
            || request
                .headers
                .iter()
                .filter(|(k, _)| k.starts_with("x-poracode-forward-"))
                .count()
                != 2 + usize::from(stream.is_some())
            || registry.origin(id).as_deref() != Some(origin)
        {
            return Some(denied(403, "forward_dispatch_rejected"));
        }
        return Some(child(request, state, registry, id, origin));
    }
    let host = request.header("host")?;
    let Ok(authority) = host.parse::<hyper::http::uri::Authority>() else {
        return Some(denied(400, "invalid_host"));
    };
    if host.contains('@') || host.contains('%') {
        return Some(denied(400, "invalid_host"));
    }
    let hostname = authority.host().trim_end_matches('.').to_ascii_lowercase();
    let Some(id) = child_id(&hostname) else {
        return registry
            .filter(|reg| reg.is_reserved_host(&hostname))
            .map(|_| denied(404, "forward_not_found"));
    };
    let Some(registry) = registry else {
        return Some(denied(404, "forward_not_found"));
    };
    let Some(origin) = registry.direct_origin(&id) else {
        return Some(denied(404, "forward_not_found"));
    };
    if hop.is_some()
        || !origin
            .strip_prefix("https://")
            .is_some_and(|expected| expected.eq_ignore_ascii_case(host))
    {
        return Some(denied(404, "forward_not_found"));
    }
    Some(child(request, state, registry, &id, &origin))
}

fn child(
    request: &Request,
    state: &ServerState,
    registry: &ForwardRegistry,
    id: &str,
    origin: &str,
) -> Dispatch {
    let upgrade = request.header("upgrade").is_some();
    let supplied = request.header("origin");
    if repeated(request, "origin")
        || !crate::forward_auth::origin_matches(origin, supplied)
        || (upgrade && supplied.is_none())
    {
        return denied(403, "forward_origin_mismatch");
    }
    let Some(lifetime) = registry.lifetime(id) else {
        return denied(404, "forward_not_found");
    };
    if request.method == "OPTIONS" && !upgrade {
        let mut response = Response::json(204, serde_json::Value::Null);
        response.body.clear();
        return Dispatch::Respond(response);
    }
    if request.method == "GET" && !upgrade && request.path == "/.poracode-forward/exchange" {
        let mut values = request.query.iter().filter(|(key, _)| key == "fx");
        let Some((_, capability)) = values.next().filter(|_| values.next().is_none()) else {
            return denied(403, "forward_exchange_invalid");
        };
        let Some(session) = registry.auth.exchange(id, origin, capability) else {
            return denied(403, "forward_exchange_invalid");
        };
        let mut response = crate::http_v3::V3Response::redirect("/");
        response.headers.push((
            "set-cookie".into(),
            crate::forward_auth::cookie_header(&session),
        ));
        return Dispatch::Respond(response.into());
    }
    if repeated(request, "cookie")
        || !registry
            .auth
            .authorize(id, origin, request.header("cookie").unwrap_or_default())
    {
        return denied(403, "forward_session_required");
    }
    if upgrade {
        let key = match validate_ws_upgrade_headers(request) {
            Ok(key) if request.method == "GET" => key,
            _ => return denied(400, "invalid_websocket_upgrade"),
        };
        let Some(reservation) =
            crate::ws::WsReservation::try_acquire(&state.ws_active, MAX_WS_HANDLERS)
        else {
            return denied(503, "ws_capacity");
        };
        return Dispatch::ForwardUpgrade {
            lifetime,
            key,
            reservation,
        };
    }
    if request.header("x-poracode-relay-request").is_none()
        || request.header("x-poracode-forward-stream") == Some("1")
    {
        return Dispatch::ForwardHttp(lifetime);
    }
    Dispatch::Respond(
        crate::forward_http::proxy_http(
            &lifetime,
            &request.method,
            &request.raw_target,
            &request.headers,
            request.body.clone(),
        )
        .into(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::parse_request;

    #[test]
    fn a_listener_bound_to_one_address_accepts_the_relay_hop_from_it() {
        let mut state = ServerState::new("test".into(), serde_json::json!({}));
        // Documentation addresses: nothing is bound or dialed.
        let bound = SocketAddr::from(([192, 0, 2, 10], 8080));
        state.listen = Some(bound);
        let relayed = |peer: [u8; 4], marker: &str| {
            let raw = format!(
                "GET /healthz HTTP/1.1\r\nHost: 192.0.2.10:8080\r\nX-Poracode-Relay-Request: {marker}\r\n\r\n"
            );
            let request = parse_request(raw.as_bytes(), Vec::new());
            let peer = SocketAddr::from((peer, 50000));
            (
                dispatch(&request, peer, &state).is_none(),
                super::super::is_relay_hop(&request, peer, &state),
            )
        };
        assert_eq!(relayed([192, 0, 2, 10], &state.relay_hop), (true, true));
        assert_eq!(relayed([127, 0, 0, 1], &state.relay_hop), (true, true));
        assert_eq!(relayed([192, 0, 2, 11], &state.relay_hop), (false, false));
        assert_eq!(relayed([192, 0, 2, 10], "invalid"), (false, false));
    }

    #[test]
    fn stale_authorities_and_untrusted_dispatch_never_serve_host_routes() {
        let state = ServerState::new("test".into(), serde_json::json!({}));
        let local = SocketAddr::from(([127, 0, 0, 1], 8080));
        let other = SocketAddr::from(([192, 0, 2, 1], 8080));
        for (peer, headers, expected) in [
            (
                local,
                "Host: f-0123456789abcdef01234567-12345678123442348234123456789abc.old.test:9443"
                    .to_owned(),
                404,
            ),
            (local, "Host: localhost\r\nHost: child.test".into(), 400),
            (
                local,
                "Host: localhost\r\nX-Poracode-Forward-Id: other".into(),
                403,
            ),
            (
                local,
                "Host: localhost\r\nX-Poracode-Relay-Request: invalid".into(),
                403,
            ),
            (
                other,
                format!(
                    "Host: localhost\r\nX-Poracode-Relay-Request: {}",
                    state.relay_hop
                ),
                403,
            ),
            (
                local,
                format!(
                    "Host: localhost\r\nX-Poracode-Relay-Request: {}\r\nX-Poracode-Relay-Request: invalid",
                    state.relay_hop
                ),
                403,
            ),
        ] {
            let raw = format!("GET /healthz HTTP/1.1\r\n{headers}\r\n\r\n");
            let request = parse_request(raw.as_bytes(), Vec::new());
            assert!(
                matches!(super::super::dispatch(&request, peer, &state), Dispatch::Respond(response) if response.status == expected)
            );
        }
    }
}
