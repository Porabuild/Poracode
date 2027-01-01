//! HTTP POSTs are independent. Retire only the affected request on failure,
//! leaving the downstream pipe and unrelated calls usable.
use super::{Arc, HashMap, HttpPeer, IdKey, SchemaProxyCtx, Value, Work, id_key};
use serde_json::json;
use std::time::Duration;

pub(super) struct Post {
    pub(super) id: Value,
    pub(super) tool: bool,
}

pub(super) const FORWARD_LIMIT: Duration = Duration::from_secs(5);

fn cancel(id: &Value) -> Value {
    json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":id}})
}

impl SchemaProxyCtx {
    pub(super) fn dispatch_http(self: &Arc<Self>, http: &Arc<HttpPeer>, message: Value) {
        let ctx = Arc::clone(self);
        let http = Arc::clone(http);
        let key = message
            .get("id")
            .and_then(id_key)
            .filter(|_| message["method"].is_string());
        let Some(key) = key else {
            self.track_worker(Work::Forward, move || {
                if let Ok(replies) = http.post_json(&message, ctx.timeout.min(FORWARD_LIMIT)) {
                    // Ignore bogus responses to notifications, including
                    // id:null errors from older hosts. Keep reverse requests.
                    for reply in replies.into_iter().filter(|v| v["method"].is_string()) {
                        ctx.handle_upstream_message(reply);
                    }
                }
            });
            return;
        };

        let post = Arc::new(Post {
            id: message["id"].clone(),
            tool: message["method"] == "tools/call",
        });
        let work = Work::Request(key.clone(), Arc::clone(&post));
        let id = post.id.clone();
        if !self.track_worker(work, move || {
            let result = http.post_json(&message, ctx.timeout);
            let mut inner = ctx
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            // A cancellation or a replacement may already own the same id.
            if !inner
                .posts
                .get(&key)
                .is_some_and(|active| Arc::ptr_eq(active, &post))
            {
                return;
            }
            inner.posts.remove(&key);
            drop(inner);

            let reason = match result {
                Ok(replies) => {
                    let mut answered = false;
                    for reply in replies {
                        if !reply["method"].is_string() {
                            if answered || reply.get("id").and_then(id_key).as_ref() != Some(&key) {
                                continue;
                            }
                            answered = true;
                        }
                        ctx.handle_upstream_message(reply);
                    }
                    if answered {
                        return;
                    }
                    "MCP server returned no matching response"
                }
                Err(error) if error.starts_with("MCP HTTP error: status ") => {
                    ctx.http_error(
                        &post.id,
                        &format!("{error}. Check server access and reconnect the session."),
                    );
                    return;
                }
                Err(error) if error.contains("timeout") || error.contains("timed out") => {
                    "MCP request timed out"
                }
                Err(_) => "MCP HTTP request failed",
            };
            ctx.http_error(
                &post.id,
                &format!("{reason}. Check server access and operation status before retrying."),
            );
            if post.tool {
                let _ = http.post_json(&cancel(&post.id), ctx.timeout.min(FORWARD_LIMIT));
            }
        }) {
            self.http_error(
                &id,
                "MCP request worker unavailable. Wait for a call to finish and retry.",
            );
        }
    }

    fn http_error(&self, id: &Value, message: &str) {
        self.handle_upstream_message(json!({
            "jsonrpc":"2.0", "id":id, "error":{"code":-32603, "message":message}
        }));
    }
}

/// Shutdown has one deadline across all calls. Streamable HTTP clients may
/// not support JSON-RPC batches, even for notifications.
pub(super) fn cancel_pending(http: &HttpPeer, posts: HashMap<IdKey, Arc<Post>>) {
    let deadline = std::time::Instant::now() + Duration::from_secs(1);
    for post in posts.into_values().filter(|post| post.tool) {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        let _ = http.post_json(&cancel(&post.id), remaining.min(Duration::from_millis(250)));
    }
}
