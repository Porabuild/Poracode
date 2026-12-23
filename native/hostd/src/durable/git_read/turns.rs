//! When to read a checkout again after an agent turn. Agents commit, push and
//! open pull requests through commands the host cannot classify, so the end of
//! the turn is the moment to converge.

use std::collections::{HashMap, HashSet};

/// How long a thread stays quiet after its turn before git is read again.
const QUIET_MS: u64 = 5_000;
/// A checkout read for a turn is not read for another one sooner than this.
const COOLDOWN_MS: u64 = 15_000;
const MAX_TRACKED_CHECKOUTS: usize = 512;

/// A project and, for a worktree, its path.
pub(super) type Checkout = (String, Option<String>);

#[derive(Default)]
struct Running {
    /// A turn that ended after this read began.
    again: Option<u64>,
    /// A turn this read answers, unless it fails.
    covered: bool,
}

#[derive(Default)]
pub(super) struct TurnRefresh {
    in_turn: HashSet<String>,
    /// Per thread: when the quiet window closes, and when the turn ended.
    quiet: HashMap<String, (u64, u64)>,
    /// Per checkout: when it may be read, and when the turn ended.
    waiting: HashMap<Checkout, (u64, Option<u64>)>,
    running: HashMap<Checkout, Running>,
    started: HashMap<Checkout, u64>,
    failed: HashSet<Checkout>,
}

impl TurnRefresh {
    /// `starting` marks a process start or restore, which is not a turn and only
    /// keeps a waiting refresh alive.
    pub(super) fn observe(&mut self, thread: &str, active: bool, starting: bool, now: u64) {
        if starting {
            if self.quiet.remove(thread).is_some() {
                self.in_turn.insert(thread.to_owned());
            }
        } else if active {
            self.quiet.remove(thread);
            self.in_turn.insert(thread.to_owned());
        } else {
            let ended = if self.in_turn.remove(thread) {
                now
            } else if let Some((_, ended)) = self.quiet.get(thread) {
                *ended
            } else {
                return;
            };
            self.quiet
                .insert(thread.to_owned(), (now + QUIET_MS, ended));
        }
    }

    /// The threads whose quiet window closed, with when their turns ended.
    pub(super) fn settled(&mut self, now: u64) -> Vec<(String, u64)> {
        let mut settled = Vec::new();
        self.quiet.retain(|thread, (due, ended)| {
            let open = *due > now;
            if !open {
                settled.push((thread.clone(), *ended));
            }
            open
        });
        settled
    }

    /// `ended` is `None` for a rerun, which nothing earlier can answer.
    pub(super) fn request(&mut self, checkout: Checkout, ended: Option<u64>, now: u64) {
        let started = self.started.get(&checkout).copied();
        let covered = matches!((ended, started), (Some(ended), Some(started)) if ended < started)
            && !self.failed.contains(&checkout);
        if let Some(running) = self.running.get_mut(&checkout) {
            if covered {
                running.covered = true;
            } else {
                running.again = ended;
            }
        } else if !covered {
            let ready = started.map_or(now, |started| now.max(started + COOLDOWN_MS));
            self.waiting.entry(checkout).or_insert((ready, ended));
        }
    }

    /// The checkouts to read now; each must be reported to [`Self::finished`].
    pub(super) fn due(&mut self, now: u64) -> Vec<Checkout> {
        let mut due = Vec::new();
        self.waiting.retain(|checkout, (ready, _)| {
            let waits = *ready > now;
            if !waits {
                due.push(checkout.clone());
            }
            waits
        });
        for checkout in &due {
            self.failed.remove(checkout);
            self.started.insert(checkout.clone(), now);
            self.running.insert(checkout.clone(), Running::default());
        }
        if self.started.len() > MAX_TRACKED_CHECKOUTS {
            let running = &self.running;
            self.started.retain(|checkout, started| {
                *started + COOLDOWN_MS > now || running.contains_key(checkout)
            });
            let started = &self.started;
            self.failed
                .retain(|checkout| started.contains_key(checkout));
        }
        due
    }

    pub(super) fn finished(&mut self, checkout: &Checkout, ok: bool, now: u64) {
        let Some(running) = self.running.remove(checkout) else {
            return;
        };
        if !ok {
            self.failed.insert(checkout.clone());
        }
        if let Some(ended) = running.again {
            self.request(checkout.clone(), Some(ended), now);
        } else if !ok && running.covered {
            self.request(checkout.clone(), None, now);
        }
    }

    /// When the next quiet window or cooldown closes.
    pub(super) fn deadline(&self) -> Option<u64> {
        let quiet = self.quiet.values().map(|(due, _)| *due);
        let waiting = self.waiting.values().map(|(ready, _)| *ready);
        quiet.chain(waiting).min()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn checkout() -> Checkout {
        ("p".to_owned(), None)
    }

    fn turn(turns: &mut TurnRefresh, thread: &str, start: u64, end: u64) {
        turns.observe(thread, true, false, start);
        turns.observe(thread, false, false, end);
    }

    fn settle(turns: &mut TurnRefresh, now: u64) {
        for (_, ended) in turns.settled(now) {
            turns.request(checkout(), Some(ended), now);
        }
    }

    #[test]
    fn a_turn_refreshes_once_its_thread_stays_quiet() {
        let mut turns = TurnRefresh::default();
        // A restored process is not a turn.
        turns.observe("t", true, true, 0);
        turns.observe("t", false, false, 1);
        assert_eq!(turns.deadline(), None);
        turn(&mut turns, "t", 10, 20);
        // A follow-up turn inside the window takes its place.
        turn(&mut turns, "t", 4_000, 6_000);
        settle(&mut turns, 10_999);
        assert!(turns.due(10_999).is_empty());
        settle(&mut turns, 11_000);
        assert_eq!(turns.due(11_000), [checkout()]);
    }

    #[test]
    fn a_checkout_waits_out_its_cooldown_and_answers_earlier_turns() {
        let mut turns = TurnRefresh::default();
        turn(&mut turns, "a", 0, 0);
        turn(&mut turns, "b", 0, 100);
        settle(&mut turns, 5_000);
        assert_eq!(turns.due(5_000), [checkout()]);
        // `b` ended before that read began, so it needs none of its own.
        settle(&mut turns, 5_100);
        turns.finished(&checkout(), true, 5_200);
        assert!(turns.due(100_000).is_empty());

        turn(&mut turns, "a", 6_000, 6_000);
        settle(&mut turns, 11_000);
        assert!(turns.due(19_999).is_empty());
        assert_eq!(turns.due(20_000), [checkout()]);
    }

    #[test]
    fn a_failed_read_runs_again_for_the_turns_it_covered() {
        let mut turns = TurnRefresh::default();
        turn(&mut turns, "a", 0, 0);
        turn(&mut turns, "b", 0, 100);
        settle(&mut turns, 5_000);
        assert_eq!(turns.due(5_000), [checkout()]);
        settle(&mut turns, 5_100);
        turns.finished(&checkout(), false, 6_000);
        assert_eq!(turns.due(20_000), [checkout()]);
    }
}
