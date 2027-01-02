//! Replaces the connection to an executor that was lost.
//!
//! The executor owns every process, so losing it ends every execution. A new
//! connection needs a new custody epoch, which only the client's owner can
//! open. The next launch or retirement does both.

use std::process::Child;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use super::{
    ClientBackend, ExecdClient, ExecdClientConfig, ExecdConnection, ExecdManagedExecution,
    connect_execd, lock_unpoisoned, recovery,
};

pub(super) const IO_THREAD_NAME: &str = "execd-io";

/// How long an executor whose connection closed is given to exit before it is
/// treated as still running.
const EXIT_WAIT: Duration = Duration::from_secs(1);

type Configure = Box<dyn Fn() -> Result<ExecdClientConfig, String> + Send + Sync>;

/// An execution that ended with its connection, not yet proven retired.
pub(super) struct LostExecution {
    pub(super) execution: Arc<ExecdManagedExecution>,
    pub(super) on_retired: Option<Arc<dyn Fn() + Send + Sync>>,
}

pub(super) struct Reconnect {
    configure: Configure,
    /// Attempts completed, so that callers who waited for one share its result.
    finished: AtomicU64,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    failure: Option<String>,
    lost: Vec<LostExecution>,
}

impl Reconnect {
    /// Waits for an attempt in flight.
    pub(super) fn settle(&self) {
        drop(lock_unpoisoned(&self.state));
    }
}

/// The connection in use now. Callers keep it for one operation.
pub(super) fn connection(current: &Mutex<Arc<ExecdConnection>>) -> Arc<ExecdConnection> {
    Arc::clone(&lock_unpoisoned(current))
}

impl ExecdClient {
    /// Lets a lost executor connection be replaced. `configure` must open a new
    /// custody epoch on each call, as at host start.
    #[must_use]
    pub fn with_reconnect(
        mut self,
        configure: impl Fn() -> Result<ExecdClientConfig, String> + Send + Sync + 'static,
    ) -> Self {
        self.reconnect = Some(Reconnect {
            configure: Box::new(configure),
            finished: AtomicU64::new(0),
            state: Mutex::default(),
        });
        self
    }

    /// Replaces the executor connection if it was lost. Call before the work of
    /// a launch or a retirement, without holding a lock that execution
    /// callbacks take. One attempt runs at a time and a failed one is retried
    /// by a later call.
    pub fn recover_lost_connection(&self) -> Result<(), String> {
        let (Some(reconnect), ClientBackend::Execd(current)) = (&self.reconnect, &self.backend)
        else {
            return Ok(());
        };
        // An attempt joins the old reader, so a callback running on a reader
        // thread must not wait for one.
        if thread::current().name() == Some(IO_THREAD_NAME) {
            return Ok(());
        }
        let seen = reconnect.finished.load(Ordering::Acquire);
        self.reconnect_since(reconnect, current, seen)
    }

    /// `seen` is the number of attempts finished when this caller arrived.
    fn reconnect_since(
        &self,
        reconnect: &Reconnect,
        current: &Mutex<Arc<ExecdConnection>>,
        seen: u64,
    ) -> Result<(), String> {
        let mut state = lock_unpoisoned(&reconnect.state);
        // Shutdown reports itself to the caller.
        if self.closed.load(Ordering::Acquire) {
            return Ok(());
        }
        let mut conn = connection(current);
        if conn.failed.load(Ordering::Acquire) {
            if reconnect.finished.load(Ordering::Acquire) != seen
                && let Some(failure) = &state.failure
            {
                return Err(failure.clone());
            }
            let result = replace(&conn, &reconnect.configure);
            state.lost.append(&mut lock_unpoisoned(&conn.lost));
            reconnect.finished.fetch_add(1, Ordering::AcqRel);
            match result {
                Ok(next) => {
                    *lock_unpoisoned(current) = Arc::clone(&next);
                    conn = next;
                    state.failure = None;
                    recovery::retire_non_terminal_orphans(&conn);
                }
                Err(error) => {
                    let failure =
                        format!("The executor was lost and could not be reconnected: {error}");
                    state.failure = Some(failure.clone());
                    return Err(failure);
                }
            }
        }
        release_lost(&conn, &mut state.lost);
        Ok(())
    }
}

/// Retires a lost connection and opens one to a new executor, or to the same
/// one when it is still running. Leaves no thread or child behind either way.
fn replace(lost: &ExecdConnection, configure: &Configure) -> Result<Arc<ExecdConnection>, String> {
    lost.stop_io();
    lost.end_executions("Executor service connection is closed.");
    // Launches admitted on this connection record their outcome under the
    // authority that admitted them, which the new configuration supersedes.
    drop(lock_unpoisoned(&lost.admission_order));
    let mut child = lock_unpoisoned(&lost.child).take().and_then(still_running);
    let next = configure().and_then(|config| {
        connect_execd(&config)?.ok_or_else(|| "Managed executor is unavailable.".to_owned())
    });
    if let Ok(next) = &next
        && next.identity.executor_instance_id == lost.identity.executor_instance_id
    {
        // Reconnected to our own child, which is still ours to reap.
        *lock_unpoisoned(&next.child) = child.take();
    } else if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
    }
    next
}

/// Reaps a child that exits within [`EXIT_WAIT`], and returns it otherwise.
fn still_running(mut child: Child) -> Option<Child> {
    let deadline = Instant::now() + EXIT_WAIT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return None,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            Ok(None) | Err(_) => return Some(child),
        }
    }
}

/// Confirms the retirement of each lost execution once custody has the proof,
/// so that handles and owners still waiting for it can let go.
fn release_lost(conn: &ExecdConnection, lost: &mut Vec<LostExecution>) {
    lost.retain(|entry| {
        match recovery::scopes_clear(
            conn,
            vec![entry.execution.scope_key.clone()],
            "executionScopesClear",
        ) {
            Ok(true) => {
                if let Some(on_retired) = &entry.on_retired {
                    on_retired();
                }
                entry.execution.mark_retired();
                false
            }
            Ok(false) => true,
            Err(error) => {
                eprintln!("Failed to check a lost execution: {error}");
                true
            }
        }
    });
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use std::sync::mpsc;

    use serde_json::{Value, json};

    use super::super::tests::{managed_test_connection, managed_test_execution};
    use super::super::{
        ExecdExecutionHandle, ExecdRecovery, ExecdStartParams, ExecutionBackend,
        ExecutionCallbacks, ExecutionSlot,
    };
    use super::*;

    /// Records custody writes; `clear` answers whether a scope is free.
    #[derive(Debug, Default)]
    struct Custody {
        log: Mutex<Vec<String>>,
        clear: AtomicBool,
    }

    impl ExecdRecovery for Custody {
        fn migration_id(&self) -> &str {
            "unused"
        }
        fn bind_store(&self, _: &str) -> Result<(), String> {
            Err("unused".into())
        }
        fn commit(&self, action: &str, _: Value) -> Result<Value, String> {
            lock_unpoisoned(&self.log).push(action.to_owned());
            Ok(json!({ "receipt": {} }))
        }
        fn read(&self, _: &str, _: Value) -> Result<Value, String> {
            Ok(json!(self.clear.load(Ordering::Acquire)))
        }
    }

    fn client(conn: Arc<ExecdConnection>) -> ExecdClient {
        ExecdClient::with_backend(
            ExecdClientConfig::direct_only("."),
            ClientBackend::Execd(Mutex::new(conn)),
        )
    }

    fn launch(client: &ExecdClient) -> Result<(), String> {
        client
            .open_execution(
                ExecdStartParams::new("scope", "test", "."),
                ExecutionCallbacks::new(|_| {}, |_| {}),
            )
            .map(|_| ())
    }

    #[test]
    fn a_failed_attempt_is_shared_by_its_waiters_and_retried_later() {
        let (conn, _rx) = managed_test_connection();
        conn.fail_all("lost");
        let attempts = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&attempts);
        let client = client(conn).with_reconnect(move || {
            let attempt = count.fetch_add(1, Ordering::SeqCst) + 1;
            Err(format!("boom {attempt}"))
        });

        let first = launch(&client).unwrap_err();
        assert!(first.contains("boom 1"), "{first}");
        assert_eq!(attempts.load(Ordering::SeqCst), 1);

        // A caller that began waiting before that attempt finished shares it.
        let reconnect = client.reconnect.as_ref().unwrap();
        let ClientBackend::Execd(current) = &client.backend else {
            unreachable!()
        };
        assert_eq!(client.reconnect_since(reconnect, current, 0), Err(first));
        assert_eq!(attempts.load(Ordering::SeqCst), 1);

        assert!(launch(&client).unwrap_err().contains("boom 2"));
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn attempts_never_overlap() {
        let (conn, _rx) = managed_test_connection();
        conn.fail_all("lost");
        let running = Arc::new(AtomicUsize::new(0));
        let entered = Arc::clone(&running);
        let client = client(conn).with_reconnect(move || {
            assert_eq!(entered.fetch_add(1, Ordering::SeqCst), 0, "overlapping");
            thread::yield_now();
            entered.fetch_sub(1, Ordering::SeqCst);
            Err("boom".into())
        });
        thread::scope(|scope| {
            let callers: Vec<_> = (0..8)
                .map(|_| scope.spawn(|| client.recover_lost_connection()))
                .collect();
            for caller in callers {
                assert!(caller.join().unwrap().is_err());
            }
        });
        assert_eq!(running.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn shutdown_waits_for_an_attempt_and_no_other_starts() {
        let (conn, _rx) = managed_test_connection();
        conn.fail_all("lost");
        let attempts = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&attempts);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release_rx = Mutex::new(release_rx);
        let client = client(conn).with_reconnect(move || {
            count.fetch_add(1, Ordering::SeqCst);
            entered_tx.send(()).unwrap();
            lock_unpoisoned(&release_rx).recv().unwrap();
            Err("boom".into())
        });
        thread::scope(|scope| {
            let attempt = scope.spawn(|| client.recover_lost_connection());
            entered_rx.recv().unwrap();
            let shutdown = scope.spawn(|| client.clean_shutdown());
            while !client.closed.load(Ordering::Acquire) {
                thread::yield_now();
            }
            release_tx.send(()).unwrap();
            assert!(attempt.join().unwrap().is_err());
            // A managed connection that was lost still reports it at shutdown.
            let _ = shutdown.join().unwrap();
        });
        assert_eq!(client.recover_lost_connection(), Ok(()));
        assert_eq!(launch(&client).unwrap_err(), "ExecdClient is shut down.");
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_reader_thread_never_waits_for_a_replacement() {
        let (conn, _rx) = managed_test_connection();
        conn.fail_all("lost");
        let attempts = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&attempts);
        let client = client(conn).with_reconnect(move || {
            count.fetch_add(1, Ordering::SeqCst);
            Err("boom".into())
        });
        thread::scope(|scope| {
            thread::Builder::new()
                .name(IO_THREAD_NAME.to_owned())
                .spawn_scoped(scope, || {
                    assert_eq!(client.recover_lost_connection(), Ok(()));
                })
                .unwrap();
        });
        assert_eq!(attempts.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_loss_is_recorded_before_the_exit_and_released_only_by_custody() {
        let custody = Arc::new(Custody::default());
        let (mut conn, _old_rx) = managed_test_connection();
        Arc::get_mut(&mut conn).unwrap().recovery = Some(custody.clone());
        let execution = managed_test_execution(&conn, 1);
        let retired = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&retired);
        let exit_log = Arc::clone(&custody);
        let mut callbacks = ExecutionCallbacks::new(
            |_| {},
            move |_| lock_unpoisoned(&exit_log.log).push("exit".to_owned()),
        );
        callbacks.on_retired = Some(Arc::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
        }));
        lock_unpoisoned(&conn.executions).insert(
            "1".to_owned(),
            ExecutionSlot {
                admitted: true,
                execution: Arc::clone(&execution),
                callbacks,
                start_waiter: None,
                readopt_waiter: None,
                output_cursor: 0,
            },
        );
        let handle = ExecdExecutionHandle {
            backend: ExecutionBackend::Execd(execution),
        };

        conn.fail_all("lost");
        conn.fail_all("lost again");
        assert_eq!(*lock_unpoisoned(&custody.log), ["markOwnerLost", "exit"]);
        assert_eq!(handle.close(), Ok(false));

        // Nothing sent through the old handle reaches a later connection.
        let (mut next, mut next_rx) = managed_test_connection();
        Arc::get_mut(&mut next).unwrap().recovery = Some(custody.clone());
        assert!(handle.write_input(b"late").is_err());
        assert!(handle.send_output_ack(1).is_err());
        assert_eq!(handle.close(), Ok(false));
        assert!(next_rx.try_recv().is_err());

        let mut lost = std::mem::take(&mut *lock_unpoisoned(&conn.lost));
        assert_eq!(lost.len(), 1);
        release_lost(&next, &mut lost);
        assert_eq!((lost.len(), retired.load(Ordering::SeqCst)), (1, 0));
        assert_eq!(handle.close(), Ok(false));

        custody.clear.store(true, Ordering::Release);
        release_lost(&next, &mut lost);
        assert_eq!((lost.len(), retired.load(Ordering::SeqCst)), (0, 1));
        assert_eq!(handle.close(), Ok(true));
    }
}
