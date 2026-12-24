//! Turns and requests that another thread or app controls.

use super::*;

impl ThreadSessionService {
    // -----------------------------------------------------------------------
    // Server Requests & Controlled Execution
    // -----------------------------------------------------------------------

    pub(super) fn resolve_thread_server_request(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        self.resolve_owned_server_request(payload)
    }

    pub(super) fn resolve_owned_server_request(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let request_id = extract_request_id(payload.get("requestId"))?;
        let _method = req_str(payload, "method")?;
        let response = payload.get("response").cloned().unwrap_or(Value::Null);

        let (handle, token) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            let handle = session.structured_handle.clone().ok_or_else(|| {
                format!("Thread {thread_id} does not support server request resolution.")
            })?;
            let token = if let Some(pending) = session.pending_requests.get_mut(&request_id) {
                if pending.responding {
                    return Err("A reply is already being submitted for this request.".to_owned());
                }
                pending.responding = true;
                Some(pending.request_token.clone())
            } else {
                None
            };
            (handle, token)
        };
        let result = self.answer_request(thread_id, &handle, &request_id, response);
        if let Some(token) = token {
            self.inner
                .finish_request(thread_id, &request_id, &token, result.is_ok());
        }
        result
    }

    pub(super) fn app_thread_requests(&self, payload: &Value) -> Result<Value, String> {
        let version = payload.get("version").and_then(Value::as_u64);
        if version != Some(APP_THREAD_REQUESTS_VERSION) {
            return Err("Unsupported appThreadRequests version.".to_owned());
        }
        let input = payload
            .get("input")
            .filter(|v| v.is_object())
            .ok_or_else(|| "input must be an object".to_owned())?;
        let action = req_str(input, "action")?;
        let thread_id = req_str(input, "threadId")?;
        self.assert_unowned(thread_id)?;

        if action == "list" {
            let guard = lock_unpoisoned(&self.inner.state);
            let requests: Vec<Value> = guard
                .sessions
                .get(thread_id)
                .map(|session| {
                    session
                        .pending_requests
                        .values()
                        .filter(|req| !req.responding)
                        .map(|req| {
                            json!({
                                "requestId": req.request_id,
                                "requestToken": req.request_token,
                                "requestType": req.request_type,
                                "payload": req.payload,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            return Ok(json!({
                "action": "list",
                "requests": requests,
            }));
        }

        if action == "reply" {
            let request_id = req_str(input, "requestId")?;
            let request_token = req_str(input, "requestToken")?;
            let reply = input
                .get("reply")
                .filter(|v| v.is_object())
                .ok_or_else(|| "reply must be an object".to_owned())?;

            let (handle, provider_response) = {
                let mut guard = lock_unpoisoned(&self.inner.state);
                let session = guard.sessions.get_mut(thread_id).ok_or_else(|| {
                    "This live request is no longer pending. Read the pending requests again."
                        .to_owned()
                })?;
                let pending = session
                    .pending_requests
                    .get_mut(request_id)
                    .ok_or_else(|| {
                        "This live request is no longer pending. Read the pending requests again."
                            .to_owned()
                    })?;
                if pending.responding || pending.request_token != request_token {
                    return Err(
                        "This live request is no longer pending. Read the pending requests again."
                            .to_owned(),
                    );
                }
                let built = build_app_thread_reply(&pending.payload, reply)?;
                let handle = session.structured_handle.clone().ok_or_else(|| {
                    "This live request is no longer pending. Read the pending requests again."
                        .to_owned()
                })?;
                pending.responding = true;
                (handle, built)
            };

            let res =
                self.answer_request(thread_id, &handle, request_id, provider_response.clone());
            self.inner
                .finish_request(thread_id, request_id, request_token, res.is_ok());
            res?;
            return Ok(json!({
                "action": "reply",
                "submitted": true,
            }));
        }

        Err(format!("Unsupported appThreadRequests action: {action}"))
    }

    pub(super) fn control_thread_execution(&self, payload: &Value) -> Result<Value, String> {
        let version = payload.get("version").and_then(Value::as_u64);
        if version != Some(THREAD_EXECUTION_CONTROL_VERSION) {
            return Err("Unsupported controlThreadExecution version.".to_owned());
        }
        let action = req_str(payload, "action")?;
        match action {
            "prepare" => {
                let thread_id = req_str(payload, "threadId")?;
                self.prepare_controlled_execution(thread_id, &Uuid::new_v4().to_string())
            }
            "start" => {
                let operation_id = req_str(payload, "operationId")?;
                let launch = payload
                    .get("launch")
                    .filter(|v| v.is_object())
                    .ok_or_else(|| "launch must be an object".to_owned())?;
                let launch_thread_id = req_str(launch, "threadId")?;
                {
                    let mut guard = lock_unpoisoned(&self.inner.state);
                    let exec = guard
                        .controlled_executions
                        .get_mut(operation_id)
                        .ok_or_else(|| {
                            "Thread execution is unknown or cancelled. Inspect the retained session before preparing another execution; this request did not launch a provider.".to_owned()
                        })?;
                    if exec.cancelled {
                        return Err("Thread execution is unknown or cancelled. Inspect the retained session before preparing another execution; this request did not launch a provider.".to_owned());
                    }
                    if exec.thread_id != launch_thread_id {
                        return Err(
                            "Thread execution does not match the selected thread.".to_owned()
                        );
                    }
                    if exec.started {
                        return Err(
                            "Thread execution was already submitted; the launch was not repeated."
                                .to_owned(),
                        );
                    }
                    exec.started = true;
                    exec.dispatched = true;
                }
                if let Err(err) = self.start_thread(launch, true) {
                    let _ = self.cancel_controlled_execution(operation_id);
                    return Err(err.into_message());
                }
                Ok(json!({
                    "version": THREAD_EXECUTION_CONTROL_VERSION,
                    "operationId": operation_id,
                    "threadId": launch_thread_id,
                    "state": "started",
                }))
            }
            "cancel" => {
                let operation_id = req_str(payload, "operationId")?;
                self.cancel_controlled_execution(operation_id)
            }
            _ => Err(format!(
                "Unsupported controlThreadExecution action: {action}"
            )),
        }
    }

    pub(super) fn reserve_thread_execution(&self, payload: &Value) -> Result<Value, String> {
        let version = payload.get("version").and_then(Value::as_u64);
        if version != Some(THREAD_EXECUTION_RESERVATION_VERSION) {
            return Err("Unsupported reserveThreadExecution version.".to_owned());
        }
        let action = req_str(payload, "action")?;
        let operation_id = req_str(payload, "operationId")?;
        let thread_id = req_str(payload, "threadId")?;

        {
            let guard = lock_unpoisoned(&self.inner.state);
            if let Some(existing) = guard.controlled_executions.get(operation_id)
                && existing.thread_id != thread_id
            {
                return Err(
                    "Thread reservation does not match the selected thread. No other thread was changed.".to_owned(),
                );
            }
            if let Some(existing) = guard.reservations.get(operation_id)
                && existing.thread_id != thread_id
            {
                return Err(
                    "Thread reservation does not match the selected thread. No other thread was changed.".to_owned(),
                );
            }
        }

        match action {
            "prepare" => {
                {
                    let guard = lock_unpoisoned(&self.inner.state);
                    if guard.controlled_executions.contains_key(operation_id)
                        || guard.reservations.contains_key(operation_id)
                    {
                        return Err(
                            "Thread reservation was already used or cancelled. Prepare a new run."
                                .to_owned(),
                        );
                    }
                }
                let prepared = self.prepare_controlled_execution(thread_id, operation_id)?;
                lock_unpoisoned(&self.inner.state).reservations.insert(
                    operation_id.to_owned(),
                    ExecutionReservation {
                        thread_id: thread_id.to_owned(),
                        confirmed: false,
                    },
                );
                Ok(json!({
                    "version": THREAD_EXECUTION_RESERVATION_VERSION,
                    "operationId": prepared["operationId"],
                    "threadId": prepared["threadId"],
                    "state": "prepared",
                }))
            }
            "cancel" => {
                let has_controlled = lock_unpoisoned(&self.inner.state)
                    .controlled_executions
                    .contains_key(operation_id);
                if has_controlled {
                    let cancelled = self.cancel_controlled_execution(operation_id)?;
                    let is_confirmed = cancelled["confirmed"].as_bool().unwrap_or(true);
                    if let Some(res) = lock_unpoisoned(&self.inner.state)
                        .reservations
                        .get_mut(operation_id)
                    {
                        res.confirmed = is_confirmed;
                    }
                    return Ok(json!({
                        "version": THREAD_EXECUTION_RESERVATION_VERSION,
                        "operationId": cancelled["operationId"],
                        "threadId": cancelled["threadId"],
                        "state": "cancelled",
                        "confirmed": cancelled["confirmed"],
                    }));
                }
                let prior_confirmed = {
                    let mut guard = lock_unpoisoned(&self.inner.state);
                    let entry = guard
                        .reservations
                        .entry(operation_id.to_owned())
                        .or_insert_with(|| ExecutionReservation {
                            thread_id: thread_id.to_owned(),
                            confirmed: true,
                        });
                    entry.confirmed
                };
                Ok(json!({
                    "version": THREAD_EXECUTION_RESERVATION_VERSION,
                    "operationId": operation_id,
                    "threadId": thread_id,
                    "state": "cancelled",
                    "confirmed": prior_confirmed,
                }))
            }
            _ => Err(format!(
                "Unsupported reserveThreadExecution action: {action}"
            )),
        }
    }

    pub(super) fn controlled_thread_request(&self, payload: &Value) -> Result<Value, String> {
        let version = payload.get("version").and_then(Value::as_u64);
        if version != Some(CONTROLLED_THREAD_REQUEST_VERSION) {
            return Err("Unsupported controlledThreadRequest version.".to_owned());
        }
        let operation_id = req_str(payload, "operationId")?;
        let thread_id = req_str(payload, "threadId")?;
        let action = req_str(payload, "action")?;

        let (dispatched, cancelled, owner_matches) = {
            let guard = lock_unpoisoned(&self.inner.state);
            let Some(exec) = guard.controlled_executions.get(operation_id) else {
                return Err(
                    "Controlled request custody is unavailable. No other session was changed."
                        .to_owned(),
                );
            };
            (exec.dispatched, exec.cancelled, exec.thread_id == thread_id)
        };
        if cancelled || !owner_matches {
            return Err(
                "Controlled request custody is unavailable. No other session was changed."
                    .to_owned(),
            );
        }

        match action {
            "qualify" => Ok(json!({
                "version": CONTROLLED_THREAD_REQUEST_VERSION,
                "operationId": operation_id,
                "threadId": thread_id,
                "state": "qualified",
            })),
            "read" => {
                let request_id = extract_request_id(payload.get("requestId"))?;
                let guard = lock_unpoisoned(&self.inner.state);
                let req_view = if dispatched {
                    guard
                        .sessions
                        .get(thread_id)
                        .and_then(|s| s.pending_requests.get(&request_id))
                        .filter(|r| !r.responding)
                        .map(|r| {
                            json!({
                                "requestToken": r.request_token,
                                "requestType": r.request_type,
                                "payload": r.payload,
                            })
                        })
                } else {
                    None
                };
                Ok(json!({
                    "version": CONTROLLED_THREAD_REQUEST_VERSION,
                    "operationId": operation_id,
                    "threadId": thread_id,
                    "state": "read",
                    "request": req_view,
                }))
            }
            "respond" => {
                if !dispatched {
                    return Err(
                        "This request is no longer pending. No answer was replayed.".to_owned()
                    );
                }
                let request_id = extract_request_id(payload.get("requestId"))?;
                let request_token = req_str(payload, "requestToken")?;
                {
                    let guard = lock_unpoisoned(&self.inner.state);
                    let valid = guard
                        .sessions
                        .get(thread_id)
                        .and_then(|s| s.pending_requests.get(&request_id))
                        .is_some_and(|r| !r.responding && r.request_token == request_token);
                    if !valid {
                        return Err(
                            "This request is no longer pending. No answer was replayed.".to_owned()
                        );
                    }
                }
                let response = payload.get("response").cloned().unwrap_or(Value::Null);
                let mut resolve_payload = Map::new();
                resolve_payload.insert("threadId".to_owned(), json!(thread_id));
                resolve_payload.insert("requestId".to_owned(), json!(request_id));
                resolve_payload.insert("method".to_owned(), json!("controlled"));
                resolve_payload.insert("response".to_owned(), response);
                self.resolve_owned_server_request(&Value::Object(resolve_payload))?;
                Ok(json!({
                    "version": CONTROLLED_THREAD_REQUEST_VERSION,
                    "operationId": operation_id,
                    "threadId": thread_id,
                    "state": "responded",
                }))
            }
            _ => Err(format!(
                "Unsupported controlledThreadRequest action: {action}"
            )),
        }
    }

    pub(super) fn prepare_controlled_execution(
        &self,
        thread_id: &str,
        operation_id: &str,
    ) -> Result<Value, String> {
        self.assert_unowned(thread_id)?;
        let mut guard = lock_unpoisoned(&self.inner.state);
        if guard.sessions.contains_key(thread_id) {
            return Err(format!("Thread {thread_id} already has a live session."));
        }
        let reserved = guard
            .controlled_executions
            .values()
            .filter(|exec| !exec.confirmed)
            .count();
        if reserved >= MAX_CONTROLLED_EXECUTIONS {
            return Err(
                "Too many reserved thread executions. Cancel unused executions before preparing another."
                    .to_owned(),
            );
        }
        guard.controlled_executions.insert(
            operation_id.to_owned(),
            ControlledExecution {
                thread_id: thread_id.to_owned(),
                dispatched: false,
                started: false,
                cancelled: false,
                confirmed: false,
            },
        );
        guard
            .controlled_owners
            .insert(thread_id.to_owned(), operation_id.to_owned());
        Ok(json!({
            "version": THREAD_EXECUTION_CONTROL_VERSION,
            "operationId": operation_id,
            "threadId": thread_id,
            "state": "prepared",
        }))
    }

    pub(super) fn cancel_controlled_execution(&self, operation_id: &str) -> Result<Value, String> {
        let (thread_id, dispatched, already_cancelled, prior_confirmed) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let Some(exec) = guard.controlled_executions.get_mut(operation_id) else {
                return Err(format!("Unknown execution operation: {operation_id}"));
            };
            if exec.cancelled {
                (exec.thread_id.clone(), false, true, exec.confirmed)
            } else {
                exec.cancelled = true;
                (exec.thread_id.clone(), exec.dispatched, false, false)
            }
        };
        if already_cancelled {
            return Ok(json!({
                "version": THREAD_EXECUTION_CONTROL_VERSION,
                "operationId": operation_id,
                "threadId": thread_id,
                "state": "cancelled",
                "confirmed": prior_confirmed,
            }));
        }
        let confirmed = if dispatched {
            self.retire_thread_runtime(&thread_id)?
        } else {
            true
        };
        if confirmed {
            let mut guard = lock_unpoisoned(&self.inner.state);
            if let Some(exec) = guard.controlled_executions.get_mut(operation_id) {
                exec.confirmed = true;
            }
            guard.retired_executions.push_back(operation_id.to_owned());
            if guard.retired_executions.len() > MAX_RETIRED_EXECUTIONS
                && let Some(oldest) = guard.retired_executions.pop_front()
            {
                guard.controlled_executions.remove(&oldest);
                guard.reservations.remove(&oldest);
            }
            if guard.controlled_owners.get(&thread_id).map(String::as_str) == Some(operation_id) {
                guard.controlled_owners.remove(&thread_id);
            }
        }
        Ok(json!({
            "version": THREAD_EXECUTION_CONTROL_VERSION,
            "operationId": operation_id,
            "threadId": thread_id,
            "state": "cancelled",
            "confirmed": confirmed,
        }))
    }

    pub(super) fn assert_unowned(&self, thread_id: &str) -> Result<(), String> {
        let guard = lock_unpoisoned(&self.inner.state);
        if guard.controlled_owners.contains_key(thread_id) {
            return Err("Thread is owned by an active controlled execution.".to_owned());
        }
        Ok(())
    }
}

pub(super) fn build_app_thread_reply(
    request_payload: &Value,
    reply: &Value,
) -> Result<Value, String> {
    let kind = req_str(reply, "kind")?;
    let details = request_payload.get("details");
    let is_form = details.and_then(|d| d.get("mode")).and_then(Value::as_str) == Some("form");
    if is_form {
        return match kind {
            "dismiss" => Ok(json!({ "action": "decline" })),
            "form" => {
                let values = reply
                    .get("values")
                    .filter(|v| v.is_object())
                    .cloned()
                    .ok_or_else(|| "values must be an object".to_owned())?;
                Ok(json!({
                    "action": "accept",
                    "content": values,
                }))
            }
            _ => Err("This request requires a structured form reply.".to_owned()),
        };
    }

    let is_questions = details
        .and_then(|d| d.get("questions"))
        .and_then(Value::as_array)
        .is_some();
    if is_questions {
        return match kind {
            "dismiss" => Ok(json!({ "action": "cancel" })),
            "questions" => {
                let answers = reply
                    .get("answers")
                    .filter(|v| v.is_object())
                    .cloned()
                    .ok_or_else(|| "answers must be an object".to_owned())?;
                Ok(json!({ "answers": answers }))
            }
            _ => Err("This request requires answers by question ID.".to_owned()),
        };
    }

    if kind != "options" {
        return Err("Choose an option from the pending request.".to_owned());
    }
    let option_ids = reply
        .get("optionIds")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .ok_or_else(|| "optionIds must be a non-empty array".to_owned())?;
    let first = option_ids
        .first()
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "optionIds entries must be non-empty strings".to_owned())?;
    let mut out = Map::new();
    out.insert("optionId".to_owned(), json!(first));
    if option_ids.len() > 1 {
        out.insert("optionIds".to_owned(), Value::Array(option_ids.clone()));
    }
    Ok(Value::Object(out))
}
