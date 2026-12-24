//! Reminds a crew lead that edits project files itself to hand the work to its
//! crew. Only the lead's own items count, while its crew is reachable, has a
//! role that may edit, and the thread is not planning. A running turn that can
//! take text gets the reminder at once; otherwise it goes with the next prompt
//! submitted to the lead.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use super::*;
use crate::native_supervisor::crossagent_crew::Crew;

mod paths;
mod shell;

/// Distinct files the lead edits in a turn before a reminder: one or two are
/// targeted work, not a missed delegation.
const MIN_EDITED_FILES: usize = 3;

/// Reminders one running turn is handed.
const MAX_MIDTURN_REMINDERS: u8 = 2;

/// Work besides the lead that could change the lead's project.
#[derive(Clone, Copy, Default)]
pub(crate) struct Activity {
    /// In progress now.
    pub(crate) active: usize,
    /// Ever started; grows with every start.
    pub(crate) started: u64,
}

/// A reminder the next prompt owes.
pub(super) struct Reminder {
    /// `None` when the lead can no longer hand the work on.
    pub(super) text: Option<String>,
    generation: u64,
}

#[derive(Default)]
struct Turn {
    id: String,
    ended: bool,
    edited: HashSet<String>,
    /// The lead's file changes whose path is not known yet.
    pathless: HashSet<String>,
    commands: HashSet<String>,
    /// Items of sub-agents still running, and how many ever started.
    children: HashSet<String>,
    child_starts: u64,
    shell: Option<shell::Watch>,
    /// Reminders handed to this turn, and whether one is still on its way.
    reminders: u8,
    sending: bool,
}

impl Turn {
    fn end(&mut self) {
        self.ended = true;
        self.pathless.clear();
        self.commands.clear();
        self.children.clear();
        if let Some(shell) = &self.shell {
            shell.drain();
        }
    }
}

#[derive(Default)]
struct Lead {
    location: Value,
    owed: bool,
    /// Orders edits against a prompt already built with the reminder.
    generation: u64,
    turn: Option<Turn>,
}

impl Lead {
    fn note_edit(&mut self) {
        self.owed = true;
        self.generation += 1;
        if let Some(shell) = self.turn.as_ref().and_then(|turn| turn.shell.as_ref()) {
            shell.stop();
        }
    }

    /// Claims the mid-turn reminder the running turn may still get.
    fn claim_midturn(&mut self) -> Option<(String, u64)> {
        let turn = self.turn.as_mut().filter(|turn| {
            !turn.ended && !turn.sending && turn.reminders < MAX_MIDTURN_REMINDERS
        })?;
        turn.reminders += 1;
        turn.sending = true;
        Some((turn.id.clone(), self.generation))
    }

    /// The claimed reminder arrived or was refused. A later edit stays owed.
    fn settle_midturn(&mut self, turn_id: &str, generation: u64, arrived: bool) {
        if let Some(turn) = &mut self.turn
            && turn.id == turn_id
        {
            turn.sending = false;
        }
        if arrived && self.generation == generation {
            self.owed = false;
        }
    }

    fn note_file(&mut self, path: &str, reminds: bool) {
        let Some(file) = paths::project_file(&self.location, path) else {
            return;
        };
        if let Some(turn) = &mut self.turn {
            turn.edited.insert(file);
            if turn.edited.len() < MIN_EDITED_FILES {
                return;
            }
        }
        if reminds {
            self.note_edit();
        }
    }

    fn observe(&mut self, event: &Value, reminds: bool) {
        let kind = event["type"].as_str().unwrap_or_default();
        let item = event["itemId"].as_str().unwrap_or_default();
        let path = event["payload"]["path"]
            .as_str()
            .filter(|path| !path.is_empty());
        match kind {
            "turn.completed" => {
                if let Some(turn) = &mut self.turn
                    && event["turnId"] == turn.id.as_str()
                {
                    turn.end();
                }
            }
            "item.started" => {
                let running = self.turn.as_mut().filter(|turn| !turn.ended);
                if !event["parentItemId"].is_null() {
                    if let Some(turn) = running {
                        turn.children.insert(item.to_owned());
                        turn.child_starts += 1;
                    }
                } else if event["itemType"] == "file_change" {
                    if let Some(path) = path {
                        self.note_file(path, reminds);
                    } else if let Some(turn) = running {
                        turn.pathless.insert(item.to_owned());
                    }
                } else if event["itemType"] == "command_execution"
                    && let Some(turn) = running
                    && turn.shell.is_some()
                {
                    turn.commands.insert(item.to_owned());
                }
            }
            "item.updated" | "item.completed" => {
                let Some(turn) = self.turn.as_mut().filter(|turn| !turn.ended) else {
                    return;
                };
                let done = kind == "item.completed";
                let named = turn.pathless.contains(item) && path.is_some();
                if done {
                    turn.children.remove(item);
                    if turn.commands.remove(item)
                        && let Some(shell) = &turn.shell
                    {
                        shell.command_completed();
                    }
                }
                if done || named {
                    turn.pathless.remove(item);
                }
                if let Some(path) = path.filter(|_| named) {
                    self.note_file(path, reminds);
                }
            }
            _ => {}
        }
    }
}

type Members = Box<dyn Fn(&str) -> Activity + Send + Sync>;

/// Kept while the host runs, so a replaced session still owes its reminder.
#[derive(Default)]
pub(super) struct CrewEdits {
    leads: Mutex<HashMap<String, Lead>>,
    /// Runs the lead delegated. Without it shell edits are not watched, as a
    /// member's edits could not be told apart.
    members: OnceLock<Members>,
}

impl CrewEdits {
    pub(super) fn located(&self, thread_id: &str, location: &Value) {
        lock_unpoisoned(&self.leads)
            .entry(thread_id.to_owned())
            .or_default()
            .location = location.clone();
    }

    pub(super) fn forget(&self, thread_id: &str) {
        lock_unpoisoned(&self.leads).remove(thread_id);
    }

    pub(super) fn set_members(&self, members: Members) {
        let _ = self.members.set(members);
    }

    /// The reminder a prompt with `config` carries, if one is owed.
    pub(super) fn owed(&self, thread_id: &str, config: &Value, attached: bool) -> Option<Reminder> {
        let leads = lock_unpoisoned(&self.leads);
        let lead = leads.get(thread_id).filter(|lead| lead.owed)?;
        Some(Reminder {
            text: Crew::parse(config)
                .filter(|_| attached)
                .and_then(|crew| crew.edit_reminder()),
            generation: lead.generation,
        })
    }

    /// The provider took the prompt. A later edit stays owed.
    pub(super) fn delivered(&self, thread_id: &str, reminder: &Reminder) {
        if let Some(lead) = lock_unpoisoned(&self.leads).get_mut(thread_id)
            && lead.generation == reminder.generation
        {
            lead.owed = false;
        }
    }
}

/// Whether the lead's edits are worth a reminder now.
fn reminds(session: &LiveThreadSession) -> bool {
    session.presentation_mode.is_gui()
        && session.config["mode"] != "plan"
        && Crew::parse(&session.config).is_some_and(|crew| crew.edit_reminder().is_some())
        && session.structured_handle.as_ref().is_some_and(|handle| {
            super::launch_instructions::crossagents_attached(
                session,
                handle.lane(),
                &session.config,
            )
        })
}

/// The reminder for a turn still running, naming the roles that may edit.
fn midturn_text(config: &Value) -> Option<String> {
    let crew = Crew::parse(config)?;
    let ids: Vec<&str> = crew
        .roles
        .iter()
        .filter(|role| !role.no_edits)
        .map(|role| role.id.as_str())
        .collect();
    let role = match ids.as_slice() {
        [] => return None,
        [id] => format!("role={id}"),
        ids => format!("role=<id> ({})", ids.join(", ")),
    };
    Some(format!(
        "[crew] You edited project files directly this turn. If independent work remains, consider handing it to spawn_agent {role} to save tokens and context."
    ))
}

/// One turn's shell watch, over the live host.
struct LeadProject {
    inner: Weak<ThreadSessionInner>,
    thread_id: String,
    turn_id: String,
    location: Value,
}

impl shell::Watched for LeadProject {
    fn snapshot(&mut self) -> Option<shell::Snapshot> {
        super::super::git_workspace::read_dirty_set(&self.location)
    }

    fn activity(&mut self) -> Activity {
        let Some(inner) = self.inner.upgrade() else {
            return Activity::default();
        };
        let working: Vec<String> = lock_unpoisoned(&inner.state)
            .sessions
            .iter()
            .filter(|(id, session)| {
                **id != self.thread_id && session.status == ThreadStatus::Working
            })
            .map(|(id, _)| id.clone())
            .collect();
        let mut activity = inner
            .crew_edits
            .members
            .get()
            .map(|members| members(&self.thread_id))
            .unwrap_or_default();
        let leads = lock_unpoisoned(&inner.crew_edits.leads);
        activity.active += working
            .iter()
            .filter(|id| {
                leads
                    .get(*id)
                    .is_some_and(|other| paths::overlap(&other.location, &self.location))
            })
            .count();
        if let Some(turn) = leads
            .get(&self.thread_id)
            .and_then(|lead| lead.turn.as_ref())
        {
            activity.active += turn.children.len();
            activity.started += turn.child_starts;
        }
        activity
    }

    fn lead_edit(&mut self) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let state = lock_unpoisoned(&inner.state);
        let Some(session) = state.sessions.get(&self.thread_id).filter(|s| reminds(s)) else {
            return;
        };
        // An edit seen after its turn ended counts all the same.
        if let Some(lead) = lock_unpoisoned(&inner.crew_edits.leads).get_mut(&self.thread_id) {
            let own_turn = lead
                .turn
                .as_ref()
                .is_some_and(|turn| turn.id == self.turn_id && !turn.ended);
            if own_turn {
                lead.note_edit();
                inner.remind_mid_turn(session, lead);
            } else {
                lead.owed = true;
                lead.generation += 1;
            }
        }
    }
}

impl ThreadSessionInner {
    /// Hands the running turn its reminder, if it can take one now.
    fn remind_mid_turn(self: &Arc<Self>, session: &LiveThreadSession, lead: &mut Lead) {
        let Some(handle) = session.structured_handle.clone().filter(|handle| {
            session.status == ThreadStatus::Working
                && session.pending_steer.is_none()
                && session.interrupting.is_none()
                && session.stopped_turn_id.is_none()
                && handle.takes_turn_context()
        }) else {
            return;
        };
        let Some(text) = midturn_text(&session.config) else {
            return;
        };
        let Some((turn_id, generation)) = lead.claim_midturn() else {
            return;
        };
        let inner = Arc::downgrade(self);
        let thread_id = session.thread_id.clone();
        let spawned = std::thread::Builder::new()
            .name("crew-reminder".into())
            .spawn(move || {
                // Refused when the turn ends first; the next prompt carries it.
                let arrived = handle.add_turn_context(&text).is_ok();
                if let Some(inner) = inner.upgrade()
                    && let Some(lead) = lock_unpoisoned(&inner.crew_edits.leads).get_mut(&thread_id)
                {
                    lead.settle_midturn(&turn_id, generation, arrived);
                }
            });
        if let Err(error) = spawned {
            eprintln!("[hostd] the crew reminder waits for the next prompt: {error}");
        }
    }

    /// Follow one of a session's own events. Called under the state lock.
    pub(super) fn watch_lead_edits(self: &Arc<Self>, session: &LiveThreadSession, event: &Value) {
        let kind = event["type"].as_str().unwrap_or_default();
        if !matches!(
            kind,
            "turn.started" | "turn.completed" | "item.started" | "item.updated" | "item.completed"
        ) {
            return;
        }
        let reminds = reminds(session);
        let mut leads = lock_unpoisoned(&self.crew_edits.leads);
        let Some(lead) = leads.get_mut(&session.thread_id) else {
            return;
        };
        if kind != "turn.started" {
            let before = lead.generation;
            lead.observe(event, reminds);
            if lead.generation != before {
                self.remind_mid_turn(session, lead);
            }
            return;
        }
        let Some(turn_id) = event["turnId"].as_str() else {
            return;
        };
        if let Some(previous) = &mut lead.turn {
            previous.end();
        }
        // Snapshot only where a reminder could follow.
        let shell = (reminds && self.crew_edits.members.get().is_some()).then(|| {
            shell::watch(
                LeadProject {
                    inner: Arc::downgrade(self),
                    thread_id: session.thread_id.clone(),
                    turn_id: turn_id.to_owned(),
                    location: lead.location.clone(),
                },
                shell::SNAPSHOT_INTERVAL,
            )
        });
        lead.turn = Some(Turn {
            id: turn_id.to_owned(),
            shell,
            ..Turn::default()
        });
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    fn lead() -> Lead {
        Lead {
            location: json!({"kind":"posix","path":"/repo"}),
            turn: Some(Turn {
                id: "turn".into(),
                ..Turn::default()
            }),
            ..Lead::default()
        }
    }

    fn edit(item: &str, path: &str) -> Value {
        json!({"type":"item.started","itemId":item,"itemType":"file_change",
            "payload":{"path":path}})
    }

    #[test]
    fn the_third_project_file_of_a_turn_owes_a_reminder() {
        let mut lead = lead();
        for (item, path) in [
            ("1", "a"),
            ("2", "b"),
            ("3", "/repo/a"),
            ("4", "/tmp/plan.md"),
            ("5", ""),
        ] {
            lead.observe(&edit(item, path), true);
        }
        let mut delegated = edit("6", "c");
        delegated["parentItemId"] = json!("task");
        lead.observe(&delegated, true);
        assert!(!lead.owed);
        // The path of the fifth edit arrives when it completes.
        lead.observe(
            &json!({"type":"item.completed","itemId":"5","payload":{"path":"c"}}),
            true,
        );
        assert!(lead.owed);
    }

    #[test]
    fn a_lead_that_cannot_hand_work_on_owes_nothing() {
        let mut lead = lead();
        for item in ["a", "b", "c", "d"] {
            lead.observe(&edit(item, item), false);
        }
        assert!(!lead.owed);
    }

    #[test]
    fn an_edit_after_the_prompt_was_built_stays_owed() {
        let edits = CrewEdits::default();
        let config = json!({"crew":{"version":1,"policy":"crew-first","roles":[
            {"id":"build","label":"Build","selection":{"agentKind":"a","model":"m"}},
            {"id":"look","label":"Look","noEdits":true,"selection":{"agentKind":"a","model":"m"}}]}});
        assert!(edits.owed("t", &config, true).is_none());
        edits.located("t", &json!({"kind":"posix","path":"/repo"}));
        lock_unpoisoned(&edits.leads)
            .get_mut("t")
            .expect("lead")
            .note_edit();
        let first = edits.owed("t", &config, true).expect("owed");
        assert_eq!(
            first.text.as_deref(),
            Some(
                "[crew] Last turn you edited project files directly. For remaining work spanning 3+ files or independent slices, consider handing it to spawn_agent role=build to save tokens and context."
            )
        );
        lock_unpoisoned(&edits.leads)
            .get_mut("t")
            .expect("lead")
            .note_edit();
        edits.delivered("t", &first);
        let second = edits.owed("t", &config, true).expect("still owed");
        // Consumed even by a prompt that cannot name a role.
        let unreachable = edits.owed("t", &config, false).expect("owed");
        assert!(unreachable.text.is_none());
        edits.delivered("t", &second);
        assert!(edits.owed("t", &config, true).is_none());
    }
}
