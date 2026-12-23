//! `handoff_thread`: continues a thread with another provider, either in place
//! or in a new thread that shares its checkout.

use serde_json::{Value, json};

use super::host::{AppReceipt, arg, object, refuse_self, text};
use super::thread_launch::{composer_config_schema, initial_size_schema};
use super::*;

mod agent;
mod context;
mod launch_input;

use context::Handoff;

const ROUTE: &str = "app-controls:handoff_thread";
const PROMPT_MAX: u64 = 50_000;

/// Whether a failed handoff may have started anything, which decides what a
/// retry with the same key may do.
enum HandoffFailure {
    Refused(String),
    Uncertain(String),
}

impl From<String> for HandoffFailure {
    fn from(message: String) -> Self {
        Self::Refused(message)
    }
}

/// The source thread as it was when the handoff began.
pub(super) struct Source {
    pub(super) thread: Value,
    pub(super) project: Value,
}

impl AppControlsMcpServer {
    pub(super) fn handoff_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        (name == "handoff_thread").then(|| self.handoff_thread(args, identity))
    }

    /// Hands a thread off at most once per `operationKey`.
    fn handoff_thread(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        if args["intent"] == "switch" {
            refuse_self(
                identity,
                arg(args, "sourceThreadId"),
                "switch the provider of",
            )?;
        }
        let command = format!("app-controls:handoff-thread:{}", arg(args, "operationKey"));
        let receipt = match self.claim_app_command(&command, ROUTE, args)? {
            AppReceipt::Run(receipt) => receipt,
            AppReceipt::Replayed(answer) => return Ok(answer),
        };
        match self.hand_off(args) {
            Ok(result) => {
                receipt.complete(&result);
                Ok(result)
            }
            Err(HandoffFailure::Refused(message)) => {
                receipt.reset();
                Err(message)
            }
            Err(HandoffFailure::Uncertain(message)) => {
                receipt.uncertain();
                Err(message)
            }
        }
    }

    fn handoff_source(&self, id: &str) -> Result<Source, String> {
        let thread = self.require_thread(id)?;
        if thread["archived"] == true || thread["status"] == "launching" {
            return Err(
                "Choose a saved, non-archived thread that has finished starting.".to_owned(),
            );
        }
        let project = self
            .require_project(arg(&thread, "projectId"))
            .map_err(|_| "The source project no longer exists.".to_owned())?;
        crate::experiment_guard::refuse_candidates(&self.db, [id])
            .map_err(|error| error.message)?;
        self.with_thread_commands(|commands| commands.refuse_running_revert(&[id.to_owned()]))?;
        Ok(Source { thread, project })
    }

    /// Refuses when the thread, its checkout or its session moved on while the
    /// handoff was being prepared.
    pub(super) fn admit_handoff(&self, source: &Source) -> Result<(), String> {
        let current = self.handoff_source(arg(&source.thread, "id"))?;
        let same = |key: &str| current.thread[key] == source.thread[key];
        if !(same("createdAt") && same("worktreePath") && same("projectId"))
            || current.project["location"] != source.project["location"]
        {
            return Err("The source thread or checkout changed during the handoff.".to_owned());
        }
        if ![
            "agentKind",
            "agentInstanceId",
            "presentationMode",
            "sessionRef",
        ]
        .into_iter()
        .all(same)
        {
            return Err("The source session changed during the handoff.".to_owned());
        }
        Ok(())
    }

    fn hand_off(&self, args: &Value) -> Result<Value, HandoffFailure> {
        let source = self.handoff_source(arg(args, "sourceThreadId"))?;
        if args["agentKind"] == source.thread["agentKind"] {
            return Err(HandoffFailure::Refused(
                "Choose a different provider.".to_owned(),
            ));
        }
        let handoff = self.prepare_handoff(args, &source)?;
        self.admit_handoff(&source)?;
        if handoff.in_place {
            self.switch_in_place(args, &source, handoff)
        } else {
            self.launch_handoff(args, &source, handoff)
        }
    }

    /// The launch both forms share.
    fn handoff_launch(
        &self,
        args: &Value,
        source: &Source,
        thread_id: &str,
        handoff: &Handoff,
        reads_source: bool,
    ) -> Value {
        let input = if reads_source {
            launch_input::mention(&source.thread, &handoff.prompt, handoff.segments.as_deref())
        } else {
            let attachments = self
                .native_supervisor
                .as_ref()
                .and_then(Weak::upgrade)
                .map(|native| native.attachments_dir().to_path_buf());
            launch_input::with_context(
                &handoff.prompt,
                handoff.segments.as_deref(),
                handoff.extracted.as_ref(),
                |content| {
                    let root = attachments.as_deref().ok_or(())?;
                    crate::managed_upload::save_attachment(
                        root,
                        thread_id,
                        "handoff-context.md",
                        content.as_bytes(),
                    )
                    .map_err(|_| ())
                },
            )
        };
        let mut launch = json!({
            "threadId": thread_id,
            "projectId": source.project["id"],
            "projectLocation": crate::worktree_location::thread_location(
                &source.project["location"],
                &source.thread,
            ),
            "agentKind": args["agentKind"],
            "config": handoff.config,
            "prompt": input.prompt,
            "presentationMode": args["presentationMode"],
            "initialSize": args.get("initialSize").cloned()
                .unwrap_or_else(|| json!({ "cols": 120, "rows": 30 })),
        });
        if let Some(segments) = input.segments {
            launch["segments"] = json!(segments);
        }
        if let Some(instance) = args.get("agentInstanceId") {
            launch["agentInstanceId"] = instance.clone();
        }
        if handoff.automatic_prompt {
            launch["automaticPrompt"] = json!(true);
        }
        launch
    }

    fn switch_in_place(
        &self,
        args: &Value,
        source: &Source,
        handoff: Handoff,
    ) -> Result<Value, HandoffFailure> {
        let id = arg(&source.thread, "id");
        let mut launch = self.handoff_launch(args, source, id, &handoff, false);
        launch["providerSwitch"] = json!({
            "fromAgentKind": source.thread["agentKind"],
            "handoffItemId": format!("handoff-{}", uuid::Uuid::new_v4()),
            "contextStrategy": handoff.strategy.name(),
        });
        crate::experiment_guard::check_procedure(&self.db, "startThread", &launch)
            .map_err(|error| error.message)?;
        let mut dispatched = false;
        self.with_thread_commands(|commands| {
            commands.switch_provider(&launch).map_err(|failure| {
                dispatched = failure.dispatched;
                failure.error
            })
        })
        .map_err(|message| {
            if dispatched {
                HandoffFailure::Uncertain(message)
            } else {
                HandoffFailure::Refused(message)
            }
        })?;
        Ok(json!({
            "threadId": id,
            "sourceThreadId": id,
            "mode": "in_place",
            "context": handoff.context.name(),
            "sourceDisposition": "continued",
        }))
    }

    /// Starts the new thread of a fork or a replacement, then settles the
    /// source thread.
    fn launch_handoff(
        &self,
        args: &Value,
        source: &Source,
        handoff: Handoff,
    ) -> Result<Value, HandoffFailure> {
        let fork = args["intent"] == "fork";
        let source_id = arg(&source.thread, "id");
        let id = uuid::Uuid::new_v4().to_string();
        let reads_source = fork && handoff.strategy == context::Strategy::Transcript;
        let mut launch = self.handoff_launch(args, source, &id, &handoff, reads_source);
        if reads_source {
            launch["mentionHandoff"] = json!(true);
        }

        let current = &source.thread;
        let group = fork.then(|| {
            let id = current["groupId"]
                .as_str()
                .map_or_else(|| uuid::Uuid::new_v4().to_string(), str::to_owned);
            let name = current["groupName"]
                .as_str()
                .unwrap_or_else(|| arg(current, "title"))
                .to_owned();
            (id, name)
        });
        let title = arg(current, "title");
        let title = if fork && !title.ends_with(" (fork)") {
            format!("{title} (fork)")
        } else {
            title.to_owned()
        };
        let now = poracode_hostdb_writer::writer::now_iso();
        let mut thread = json!({
            "id": id,
            "projectId": source.project["id"],
            "title": title,
            "agentKind": args["agentKind"],
            "config": handoff.config,
            "status": "launching",
            "attention": "none",
            "canResumeWithConfig": false,
            "archived": false,
            "done": false,
            "starred": false,
            "presentationMode": args["presentationMode"],
            "threadStatusSource": "server",
            "createdAt": now,
            "updatedAt": now,
            "activeTurnStartedAt": now,
        });
        for key in ["worktreePath", "worktreeBranch", "workspaceId"] {
            if !current[key].is_null() {
                thread[key] = current[key].clone();
            }
        }
        if let Some(instance) = args.get("agentInstanceId") {
            thread["agentInstanceId"] = instance.clone();
        }
        if let Some((group_id, group_name)) = &group {
            thread["groupId"] = json!(group_id);
            thread["groupName"] = json!(group_name);
        }

        self.admit_handoff(source)?;
        self.db
            .upsert_thread(
                &thread,
                super::thread_lifecycle::newest_sort_order(),
                &self.events,
            )
            .map_err(HandoffFailure::Refused)?;
        self.publish_threads_changed(&[&id]);
        if let Err(error) = self.guarded("startThread", launch) {
            // Only a separate supervisor process can lose the reply to a launch
            // that went through.
            if self.supervisor_bridge.is_some() {
                return Err(HandoffFailure::Uncertain(format!(
                    "Inspect target thread {id} before launching again. {error}"
                )));
            }
            return Err(HandoffFailure::Refused(
                self.discard_unstarted_thread(&id, error),
            ));
        }

        // The new thread is running, so a failure from here on only leaves the
        // source as it was.
        let mut disposition = "open";
        match &group {
            Some((group_id, group_name)) => {
                if current["groupId"].as_str().is_none_or(str::is_empty)
                    && let Err(error) = self.group_handoff_source(current, group_id, group_name)
                {
                    eprintln!(
                        "poracode-hostd: forked thread started but its source was not grouped: {error}"
                    );
                }
            }
            None => match self.retire_handoff_source(source) {
                Ok(true) => disposition = "done",
                Ok(false) => {}
                Err(error) => {
                    eprintln!(
                        "poracode-hostd: continued thread started but source update failed: {error}"
                    );
                }
            },
        }
        self.publish_threads_changed(&[source_id, &id]);
        Ok(json!({
            "threadId": id,
            "sourceThreadId": source_id,
            "mode": if fork { "fork" } else { "replacement" },
            "context": handoff.context.name(),
            "sourceDisposition": disposition,
        }))
    }

    fn group_handoff_source(
        &self,
        source: &Value,
        group_id: &str,
        group_name: &str,
    ) -> Result<(), String> {
        let id = arg(source, "id");
        let latest = self.require_thread(id)?;
        if latest["createdAt"] != source["createdAt"]
            || latest["archived"] == true
            || latest["groupId"]
                .as_str()
                .is_some_and(|group| !group.is_empty())
        {
            return Ok(());
        }
        self.with_thread_commands(|commands| {
            commands.set_group(id, Some((group_id, Some(group_name))))
        })
    }

    /// Marks the replaced thread done once its runtime is confirmed gone.
    fn retire_handoff_source(&self, source: &Source) -> Result<bool, String> {
        self.admit_handoff(source)?;
        let id = arg(&source.thread, "id");
        let closed = self.guarded("closeThreadConfirmed", json!({ "threadId": id }))?;
        if closed["confirmed"] != true {
            return Ok(false);
        }
        self.with_thread_commands(|commands| {
            commands.edit(id, json!({ "kind": "set-done", "done": true }))
        })?;
        Ok(true)
    }
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let schema = object(
        &[
            "sourceThreadId",
            "intent",
            "agentKind",
            "presentationMode",
            "config",
            "operationKey",
        ],
        json!({
            "sourceThreadId": text(),
            "intent": { "type": "string", "enum": ["switch", "fork"] },
            "agentKind": text(),
            "agentInstanceId": text(),
            "presentationMode": { "type": "string", "enum": ["gui", "terminal"] },
            "config": composer_config_schema(),
            "prompt": { "type": "string", "maxLength": PROMPT_MAX },
            "segments": { "type": "array", "items": { "type": "object" } },
            "initialSize": initial_size_schema(),
            "withoutContext": { "type": "boolean" },
            "extractionSelection": {
                "type": "object",
                "required": ["model"],
                "properties": {
                    "model": { "type": "string" },
                    "effort": { "type": "string" },
                    "contextSize": { "type": "string" },
                    "fast": { "type": "boolean" },
                    "thinking": { "type": "boolean" },
                },
            },
            "operationKey": { "type": "string", "minLength": 8, "maxLength": 128 },
        }),
    );
    vec![tool(
        "handoff_thread",
        "threads",
        "Continue in another provider using the target composer config, presentation, prompt and segments. Switch changes a Chat thread in place when the target also uses Chat; otherwise it starts a replacement and marks the source done after a confirmed launch and retirement. Fork opens a separate thread in the same checkout and keeps the source open. The host chooses transcript access or carries conversation context. Set withoutContext:true only when the user wants to proceed without context. Select the source model and effort for terminal context extraction with extractionSelection. Use a unique operationKey and reuse it after a lost response. Switching needs user authorization and cannot target the calling thread.",
        false,
        false,
        schema,
    )]
}

#[cfg(test)]
mod tests;
