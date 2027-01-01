//! Reserve before spawning. Dropping the closure releases the reservation
//! even when the OS refuses the thread or the worker unwinds.
use super::{Arc, IdKey, SchemaProxyCtx, http::Post};
use std::mem::DropGuard;

const MAX_REQUESTS: usize = 32;
const MAX_FORWARDS: usize = 4;

pub(super) enum Work {
    Request(IdKey, Arc<Post>),
    Forward,
    Stream,
}

impl SchemaProxyCtx {
    fn reserve(self: &Arc<Self>, work: Work) -> Option<impl Send + use<>> {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if inner.closed {
            return None;
        }
        match &work {
            Work::Request(key, post) => {
                if inner.in_flight_workers - inner.forward_workers >= MAX_REQUESTS {
                    // A rejected replacement must still suppress the old reply.
                    inner.posts.remove(key);
                    return None;
                }
                inner.posts.insert(key.clone(), Arc::clone(post));
            }
            Work::Forward => {
                if inner.forward_workers >= MAX_FORWARDS {
                    return None;
                }
                inner.forward_workers += 1;
            }
            Work::Stream => {
                if inner.in_flight_workers - inner.forward_workers >= MAX_REQUESTS {
                    return None;
                }
            }
        }
        inner.in_flight_workers += 1;
        let ctx = Arc::clone(self);
        Some(DropGuard::new(work, move |work| {
            let mut inner = ctx
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match work {
                Work::Request(key, post) => {
                    if inner.posts.get(&key).is_some_and(|p| Arc::ptr_eq(p, &post)) {
                        inner.posts.remove(&key);
                    }
                }
                Work::Forward => inner.forward_workers -= 1,
                Work::Stream => (),
            }
            inner.in_flight_workers -= 1;
            if inner.in_flight_workers == 0 {
                ctx.idle_cv.notify_all();
            }
        }))
    }

    pub(super) fn track_worker(
        self: &Arc<Self>,
        work: Work,
        f: impl FnOnce() + Send + 'static,
    ) -> bool {
        let Some(slot) = self.reserve(work) else {
            return false;
        };
        std::thread::Builder::new()
            .spawn(move || {
                let _slot = slot;
                f();
            })
            .is_ok()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::{config::HttpTransportConfig, framing::HttpPeer, schema_proxy::UpstreamHandle};
    use std::{io::BufWriter, time::Duration};

    fn proxy() -> Arc<SchemaProxyCtx> {
        Arc::new(SchemaProxyCtx {
            upstream: UpstreamHandle::Http(Arc::new(HttpPeer::new(&HttpTransportConfig {
                url: "http://127.0.0.1:1".into(),
                headers: vec![],
            }))),
            timeout: Duration::from_secs(1),
            omit_invalid_patterns: false,
            max_schema_depth: None,
            downstream_framing: Default::default(),
            stdout_writer: std::sync::Mutex::new(BufWriter::new(std::io::stdout())),
            inner: Default::default(),
            idle_cv: Default::default(),
            stdin_eof: true.into(),
        })
    }

    fn request(id: usize) -> Work {
        Work::Request(
            IdKey::Str(id.to_string()),
            Arc::new(Post {
                id: id.to_string().into(),
                tool: true,
            }),
        )
    }

    #[test]
    fn reservations_release_on_unwind_and_preserve_replacements() {
        let ctx = proxy();
        let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _slot = ctx.reserve(request(0)).unwrap();
            std::panic::resume_unwind(Box::new("simulated worker failure"));
        }));
        assert!(panic.is_err());
        assert!(ctx.inner.lock().unwrap().posts.is_empty());
        let first = ctx.reserve(request(1)).unwrap();
        let second = ctx.reserve(request(1)).unwrap();
        drop(first);
        assert_eq!(ctx.inner.lock().unwrap().posts.len(), 1);
        drop(second);
        assert_eq!(ctx.inner.lock().unwrap().in_flight_workers, 0);
    }

    #[test]
    fn admission_caps_forwards_and_retires_a_rejected_reused_id() {
        let ctx = proxy();
        let calls: Vec<_> = (0..MAX_REQUESTS)
            .map(|id| ctx.reserve(request(id)).unwrap())
            .collect();
        let forwards: Vec<_> = (0..MAX_FORWARDS)
            .map(|_| ctx.reserve(Work::Forward).unwrap())
            .collect();
        assert!(ctx.reserve(Work::Forward).is_none());
        assert!(ctx.reserve(request(0)).is_none());
        assert!(
            !ctx.inner
                .lock()
                .unwrap()
                .posts
                .contains_key(&IdKey::Str("0".into()))
        );
        drop((calls, forwards));
        assert_eq!(ctx.inner.lock().unwrap().in_flight_workers, 0);
        ctx.shutdown();
        assert!(ctx.reserve(request(1)).is_none());
        assert!(ctx.reserve(Work::Forward).is_none());
    }
}
