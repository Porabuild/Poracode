//! Experiment records and candidate rows share one SQLite transaction. The
//! launcher validates the public record schema against a revisioned snapshot.
//! Compute the same plan before runtime retirement and again under BEGIN
//! IMMEDIATE. Never apply a new destructive effect on an old retirement proof.
use super::{
    EXPERIMENT_STORE_KEY, MAX_EXPERIMENT_STATE_BYTES, OpError, OpResult, cluster3, crew,
    experiment_revision, failed, housekeeping::experiments, json_string, req_str, sha256_hex,
    sql_failed,
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

type Records = Map<String, Value>;

fn records(raw: Option<&str>) -> Option<Records> {
    let Some(raw) = raw else {
        return Some(Map::new());
    };
    let mut doc: Value = serde_json::from_str(raw).ok()?;
    if doc["version"] != 1 {
        return None;
    }
    match doc.get_mut("state")?.get_mut("experiments")?.take() {
        Value::Object(records) => Some(records),
        _ => None,
    }
}

/// Read the exact experiment revision together with any referenced
/// checkout identities. Unrelated sessions and project settings never
/// cross IPC. The application still validates the full public schema.
pub(super) fn authority(conn: &Connection, input: &Value) -> OpResult<Value> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let raw = experiments(&tx)?;
    let mut result =
        json!({"revision":experiment_revision(raw.as_deref()),"projects":[],"threads":[]});
    if let Some(id) = input.get("threadId").and_then(Value::as_str) {
        let group: Option<String> = tx
            .query_row("SELECT group_id FROM threads WHERE id=?", [id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(sql_failed)?
            .flatten();
        if let Some(group) = group {
            result["groupId"] = Value::String(group);
        }
    }
    if input["checkouts"] == true && raw.is_some() {
        let records =
            records(raw.as_deref()).ok_or_else(|| failed("Unavailable experiment records"))?;
        let mut projects = HashSet::new();
        let mut threads = HashSet::new();
        for record in records.values() {
            if let Some(id) = record["projectId"].as_str() {
                projects.insert(id);
            }
            for candidate in record["candidates"].as_array().into_iter().flatten() {
                if candidate["worktreeState"] != "removed"
                    && let Some(id) = candidate["threadId"].as_str()
                {
                    threads.insert(id);
                }
            }
        }
        let mut roots=tx.prepare_cached("SELECT location_kind,location_path,location_distro,location_linux_path,location_unc_path FROM projects WHERE id=?").map_err(sql_failed)?;
        let mut links = tx
            .prepare_cached(
                "SELECT project_id,worktree_path,worktree_branch FROM threads WHERE id=?",
            )
            .map_err(sql_failed)?;
        let mut project_rows = Vec::with_capacity(projects.len());
        let mut thread_rows = Vec::with_capacity(threads.len());
        for id in projects {
            if let Some(project) = roots
                .query_row([id], |r| {
                    let location = crate::reader::project_location(
                        &r.get::<_, String>(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                    );
                    Ok(json!({"id":id,"location":location}))
                })
                .optional()
                .map_err(sql_failed)?
            {
                project_rows.push(project);
            }
        }
        for id in threads {
            if let Some(thread) = links
                .query_row([id], |r| {
                    let mut thread = json!({"id":id,"projectId":r.get::<_,String>(0)?});
                    if let Some(path) = r.get::<_, Option<String>>(1)?.filter(|s| !s.is_empty()) {
                        thread["worktreePath"] = Value::String(path);
                    }
                    if let Some(branch) = r.get::<_, Option<String>>(2)?.filter(|s| !s.is_empty()) {
                        thread["worktreeBranch"] = Value::String(branch);
                    }
                    Ok(thread)
                })
                .optional()
                .map_err(sql_failed)?
            {
                thread_rows.push(thread);
            }
        }
        result["projects"] = Value::Array(project_rows);
        result["threads"] = Value::Array(thread_rows);
    }
    result["raw"] = raw.map_or(Value::Null, Value::String);
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

pub(super) fn snapshot(db: &Connection, input: &Value) -> OpResult<Value> {
    let raw = experiments(db)?;
    // A targeted mutation must still be able to shrink an oversized store.
    let ids = input
        .get("ids")
        .map(|v| {
            v.as_array()
                .ok_or_else(|| failed("Expected experiment ids"))
        })
        .transpose()?;
    if ids.is_none()
        && raw
            .as_ref()
            .is_some_and(|s| s.len() > MAX_EXPERIMENT_STATE_BYTES)
    {
        return Ok(json!({"status":"too_large"}));
    }
    let Some(mut records) = records(raw.as_deref()) else {
        return Ok(json!({"status":"unavailable"}));
    };
    if let Some(ids) = ids {
        let wanted: HashSet<_> = ids.iter().filter_map(Value::as_str).collect();
        records.retain(|id, _| wanted.contains(id.as_str()));
    }
    let mut result = json!({"status":"ok","revision":experiment_revision(raw.as_deref())});
    result["records"] = Value::Object(records);
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Creation {
    thread_id: String,
    project_id: String,
    title: String,
    agent_kind: String,
    agent_instance_id: Option<String>,
    config: Value,
    presentation_mode: Option<String>,
    worktree_branch: String,
    parent_thread_id: Option<String>,
}

impl Creation {
    fn mode(&self) -> &str {
        self.presentation_mode.as_deref().unwrap_or("terminal")
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Disposition {
    Delete,
    Release,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
enum Command {
    Create {
        experiment_id: String,
        record: Value,
        threads: Vec<Creation>,
    },
    Replace {
        experiment_id: String,
        revision: String,
        record: Value,
        rows: Vec<Value>,
    },
    Remove {
        experiment_id: String,
        revision: String,
        candidate_disposition: Disposition,
    },
    RemoveProject {
        project_id: String,
        record_ids: Vec<String>,
    },
}

enum Failure {
    Database(OpError),
    Refused(Value),
}
impl From<OpError> for Failure {
    fn from(error: OpError) -> Self {
        Self::Database(error)
    }
}
impl From<rusqlite::Error> for Failure {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(sql_failed(error))
    }
}
type Checked<T> = Result<T, Failure>;
fn refuse(status: &str) -> Failure {
    Failure::Refused(json!({"status":status}))
}
fn conflict(status: &str, ids: &[impl AsRef<str>]) -> Failure {
    Failure::Refused(
        json!({"status":status,"threadIds":ids.iter().map(AsRef::as_ref).collect::<Vec<_>>()}),
    )
}

fn candidates<'a>(id: &str, record: &'a Value) -> Checked<&'a [Value]> {
    let unavailable = || refuse("state_unavailable");
    let list = record["candidates"].as_array().ok_or_else(unavailable)?;
    let mut seen = HashSet::new();
    if record["id"] != id
        || !record["projectId"].is_string()
        || !(2..=8).contains(&list.len())
        || !list.iter().all(|c| {
            c["threadId"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && seen.insert(s))
                && c["agentKind"].is_string()
                && c["worktreeBranch"].is_string()
                && c["worktreeOwnerToken"].is_string()
        })
    {
        return Err(unavailable());
    }
    Ok(list)
}

/// Resolve custody from the same locked document that the host validated.
/// The caller cannot omit candidates from an archive or purge exclusion list.
pub(super) fn protected_ids(raw: Option<&str>) -> OpResult<HashSet<String>> {
    let invalid = || failed("Experiment ownership unavailable");
    let mut ids = HashSet::new();
    for (id, record) in records(raw).ok_or_else(invalid)? {
        for candidate in candidates(&id, &record).map_err(|_| invalid())? {
            ids.insert(req_str(candidate, "threadId")?);
        }
    }
    Ok(ids)
}

struct CandidateRow {
    project: String,
    identity: String,
    path: Option<String>,
    branch: Option<String>,
    group: Option<String>,
    name: Option<String>,
    done: bool,
    failed: bool,
    session: bool,
}

fn candidate_row(db: &Connection, id: &str) -> Checked<Option<CandidateRow>> {
    const ROW: &str = "SELECT project_id,workspace_owner_incarnation,created_at,agent_kind,agent_instance_id,worktree_path,worktree_branch,
            group_id,group_name,done,status='error' AND attention='error' AND can_resume_with_config=0 AND done=1,
            session_ref IS NOT NULL FROM threads WHERE id=?";
    Ok(db
        .query_row(ROW, [id], |row| {
            let project: String = row.get(0)?;
            let identity = json_string(&json!([
                id,
                project,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(7)?
            ]));
            Ok(CandidateRow {
                project,
                identity,
                path: row.get(5)?,
                branch: row.get(6)?,
                group: row.get(7)?,
                name: row.get(8)?,
                done: row.get(9)?,
                failed: row.get(10)?,
                session: row.get(11)?,
            })
        })
        .optional()?)
}

enum Change {
    Insert(Box<Creation>, String, f64),
    Update {
        id: String,
        path: Option<String>,
        branch: Option<String>,
        name: Option<String>,
        finish: bool,
        fail: bool,
    },
    Release(String),
    Delete(String),
}

#[derive(Default)]
struct Plan {
    project: String,
    changes: Vec<Change>,
    retire: Vec<String>,
    identities: Vec<String>,
    touched: Vec<String>,
    removed: Vec<String>,
    stage: Option<&'static str>,
    document: Option<String>,
    ambiguous: bool,
}

impl Plan {
    fn retirement(&mut self, id: &str, row: &CandidateRow) {
        self.retire.push(id.into());
        self.identities.push(row.identity.clone());
    }

    fn require_project(&self, db: &Connection) -> Checked<()> {
        if db
            .query_row("SELECT 1 FROM projects WHERE id=?", [&self.project], |_| {
                Ok(())
            })
            .optional()?
            .is_none()
        {
            return Err(refuse("project_missing"));
        }
        Ok(())
    }

    fn create(
        &mut self,
        db: &Connection,
        records: &mut Records,
        id: &str,
        record: Value,
        threads: Vec<Creation>,
    ) -> Checked<()> {
        let owners = candidates(id, &record)?;
        self.project = req_str(&record, "projectId")?;
        let existing = records.get(id);
        if let Some(prior) = existing {
            if prior != &record {
                return Err(refuse("already_exists"));
            }
        } else {
            self.require_project(db)?
        }
        if threads.len() != owners.len() {
            return Err(refuse("state_unavailable"));
        }
        let mut head: f64 = db.query_row(
            "SELECT COALESCE(MIN(sort_order),0)-? FROM threads WHERE project_id=?",
            params![threads.len() as i64, self.project],
            |r| r.get(0),
        )?;
        let mut conflicts = Vec::new();
        for mut spec in threads {
            if spec.project_id != self.project
                || self.touched.contains(&spec.thread_id)
                || !owners.iter().any(|c| {
                    c["threadId"] == spec.thread_id
                        && c["worktreeBranch"] == spec.worktree_branch
                        && c["agentKind"] == spec.agent_kind
                })
            {
                return Err(conflict("candidate_ownership_changed", &[&spec.thread_id]));
            }
            crew::pin_config(&mut spec.config);
            let config = json_string(&spec.config);
            self.touched.push(spec.thread_id.clone());
            const MATCHES: &str = "SELECT project_id=? AND title=? AND agent_kind=? AND agent_instance_id IS ?
                AND config=? AND presentation_mode IS ? AND worktree_branch IS ? AND group_id IS ?
                AND group_name IS ? AND parent_thread_id IS ? AND status='inactive' AND session_ref IS NULL
                FROM threads WHERE id=?";
            let matches = db
                .query_row(
                    MATCHES,
                    params![
                        self.project,
                        spec.title,
                        spec.agent_kind,
                        spec.agent_instance_id,
                        config,
                        spec.mode(),
                        spec.worktree_branch,
                        id,
                        record["title"].as_str(),
                        spec.parent_thread_id,
                        spec.thread_id
                    ],
                    |r| r.get::<_, bool>(0),
                )
                .optional()?;
            match matches {
                None if existing.is_none() => {
                    self.changes
                        .push(Change::Insert(Box::new(spec), config, head))
                }
                Some(true) => self.ambiguous |= existing.is_none(),
                _ => conflicts.push(spec.thread_id),
            }
            head += 1.;
        }
        if !conflicts.is_empty() {
            return Err(conflict("thread_exists", &conflicts));
        }
        if existing.is_some() {
            self.touched.clear()
        } else {
            records.insert(id.into(), record);
            self.stage = Some("created");
        }
        Ok(())
    }

    fn replace(
        &mut self,
        db: &Connection,
        records: &mut Records,
        id: &str,
        record: Value,
        rows: Vec<Value>,
        fresh: bool,
    ) -> Checked<()> {
        let prior = records.get(id).ok_or_else(|| refuse("not_found"))?;
        if prior["projectId"] != record["projectId"] {
            return Err(refuse("project_mismatch"));
        }
        self.project = req_str(prior, "projectId")?;
        self.require_project(db)?;
        let owners = candidates(id, prior)?;
        let incoming = candidates(id, &record)?;
        if owners.len() != incoming.len()
            || !incoming.iter().all(|c| {
                owners.iter().any(|old| {
                    [
                        "threadId",
                        "agentKind",
                        "worktreeBranch",
                        "worktreeOwnerToken",
                    ]
                    .iter()
                    .all(|k| old[k] == c[k])
                })
            })
        {
            return Err(conflict(
                "candidate_ownership_changed",
                &incoming
                    .iter()
                    .map(|c| req_str(c, "threadId"))
                    .collect::<OpResult<Vec<_>>>()?,
            ));
        }
        for update in rows {
            let tid = req_str(&update, "threadId")?;
            let Some(owner) = owners
                .iter()
                .find(|c| c["threadId"] == tid && !self.touched.contains(&tid))
            else {
                return Err(conflict("thread_not_candidate", &[tid]));
            };
            let Some(mut row) = candidate_row(db, &tid)? else {
                return Err(conflict("candidate_row_missing", &[tid]));
            };
            if row.project != self.project {
                return Err(conflict("thread_project_mismatch", &[tid]));
            }
            self.touched.push(tid.clone());
            let mut changed = false;
            if let Some(tree) = update.get("worktree") {
                if !tree.is_null() && tree["branch"] != owner["worktreeBranch"] {
                    return Err(conflict("candidate_ownership_changed", &[tid]));
                }
                let path = tree["path"].as_str().map(str::to_owned);
                let branch = tree["branch"].as_str().map(str::to_owned);
                changed = path != row.path || branch != row.branch;
                row.path = path;
                row.branch = branch;
            }
            if let Some(name) = update.get("groupName") {
                changed |= name.as_str() != row.name.as_deref();
                row.name = name.as_str().map(str::to_owned);
            }
            let fail = update["fail"] == true && !row.failed;
            let finish = fail || (update["retire"] == "done" && !row.done);
            if fail && row.session {
                return Err(conflict("candidate_session_present", &[tid]));
            }
            if finish {
                self.retirement(&tid, &row)
            }
            if finish || changed {
                self.changes.push(Change::Update {
                    id: tid,
                    path: row.path,
                    branch: row.branch,
                    name: row.name,
                    finish,
                    fail,
                });
            }
        }
        if prior != &record {
            if !fresh {
                return Err(refuse("revision_conflict"));
            }
            records.insert(id.into(), record);
            self.stage = Some("replaced");
        } else {
            // An uncertain reply can be resumed only if every row effect also holds.
            self.ambiguous = !self.changes.is_empty();
        }
        Ok(())
    }

    fn remove(
        &mut self,
        db: &Connection,
        records: &mut Records,
        id: &str,
        disposition: Disposition,
        fresh: bool,
    ) -> Checked<()> {
        let Some(record) = records.get(id) else {
            if db
                .query_row(
                    "SELECT 1 FROM threads WHERE group_id=? LIMIT 1",
                    [id],
                    |_| Ok(()),
                )
                .optional()?
                .is_some()
            {
                return Err(refuse("not_found"));
            }
            return Ok(());
        };
        if !fresh {
            return Err(refuse("revision_conflict"));
        }
        self.project = req_str(record, "projectId")?;
        let ids = candidates(id, record)?
            .iter()
            .map(|c| req_str(c, "threadId"))
            .collect::<OpResult<Vec<_>>>()?;
        for tid in &ids {
            const RUNNING: &str = "SELECT 1 FROM checkpoint_revert_operations WHERE thread_id=? AND outcome='running' LIMIT 1";
            if matches!(disposition, Disposition::Delete)
                && db
                    .query_row(RUNNING, [tid], |_| Ok(()))
                    .optional()?
                    .is_some()
            {
                return Err(conflict("checkpoint_revert_running", &ids));
            }
            let Some(row) = candidate_row(db, tid)? else {
                if matches!(disposition, Disposition::Release) {
                    return Err(conflict("candidate_row_missing", &[tid]));
                }
                continue;
            };
            if row.project != self.project {
                return Err(conflict("thread_project_mismatch", &[tid]));
            }
            match disposition {
                Disposition::Delete => {
                    self.retirement(tid, &row);
                    self.changes.push(Change::Delete(tid.clone()));
                }
                Disposition::Release if row.group.is_some() || row.name.is_some() => {
                    self.changes.push(Change::Release(tid.clone()))
                }
                Disposition::Release => {}
            }
        }
        self.touched = ids;
        records.shift_remove(id);
        self.stage = Some("removed");
        Ok(())
    }

    fn prepare(
        db: &Connection,
        raw: Option<&str>,
        baseline: &str,
        command: Command,
    ) -> Checked<Self> {
        let mut records = records(raw).ok_or_else(|| refuse("state_unavailable"))?;
        let mut plan = Self::default();
        match command {
            Command::Create {
                experiment_id,
                record,
                threads,
            } => plan.create(db, &mut records, &experiment_id, record, threads)?,
            Command::Replace {
                experiment_id,
                revision,
                record,
                rows,
            } => plan.replace(
                db,
                &mut records,
                &experiment_id,
                record,
                rows,
                revision == baseline,
            )?,
            Command::Remove {
                experiment_id,
                revision,
                candidate_disposition,
            } => plan.remove(
                db,
                &mut records,
                &experiment_id,
                candidate_disposition,
                revision == baseline,
            )?,
            Command::RemoveProject {
                project_id,
                record_ids,
            } => {
                for id in record_ids {
                    if records
                        .get(&id)
                        .is_some_and(|r| r["id"] == id && r["projectId"] == project_id)
                    {
                        records.shift_remove(&id);
                        plan.removed.push(id);
                    }
                }
                if !plan.removed.is_empty() {
                    plan.stage = Some("removed")
                }
            }
        }
        if plan.stage.is_some() {
            let mut document = json!({"state":{},"version":1});
            document["state"]["experiments"] = Value::Object(records);
            let serialized = json_string(&document);
            if serialized.len() > MAX_EXPERIMENT_STATE_BYTES
                && serialized.len() >= raw.unwrap_or_default().len()
            {
                return Err(refuse("experiment_state_too_large"));
            }
            plan.document = Some(serialized);
        } else if !plan.changes.is_empty() {
            plan.stage = Some("replaced")
        }
        Ok(plan)
    }

    fn apply(self, db: &Connection, input: &Value, mut revision: String) -> OpResult<Value> {
        let now = req_str(input, "now")?;
        let deleted = self
            .changes
            .iter()
            .filter_map(|change| match change {
                Change::Delete(id) => Some(id.clone()),
                _ => None,
            })
            .collect::<Vec<_>>();
        if !deleted.is_empty() {
            cluster3::spool_deletions(db, input, &deleted)?
        }
        const INSERT: &str = "INSERT INTO threads (id,project_id,title,agent_kind,agent_instance_id,config,status,attention,
                        thread_status_source,can_resume_with_config,worktree_branch,group_id,group_name,parent_thread_id,
                        presentation_mode,sort_order,created_at,updated_at)
                     VALUES (?,?,?,?,?,?,'inactive','none',?,0,?,?,?,?,?,?,?,?)";
        const UPDATE: &str = "terminal";
        const RELEASE: &str = "server";
        const DELETE: &str = "command";
        for change in self.changes {
            let changed=match change {
                Change::Insert(spec,config,order)=>db.execute(
                    INSERT,
                    params![spec.thread_id,self.project,spec.title,spec.agent_kind,spec.agent_instance_id,config,
                        (spec.mode()!=UPDATE).then_some(RELEASE),spec.worktree_branch,
                        input[DELETE]["experimentId"].as_str(), input["command"]["record"]["title"].as_str(),
                        spec.parent_thread_id,spec.mode(),order,now,now]),
                Change::Update{id,path,branch,name,finish,fail}=>db.execute(
                    "UPDATE threads SET worktree_path=?1,worktree_branch=?2,group_name=?3,
                        done=CASE WHEN ?4 THEN 1 ELSE done END,done_at=CASE WHEN ?4 THEN ?6 ELSE done_at END,
                        status=CASE WHEN ?5 THEN 'error' ELSE status END,
                        attention=CASE WHEN ?5 THEN 'error' ELSE attention END,
                        can_resume_with_config=CASE WHEN ?5 THEN 0 ELSE can_resume_with_config END,
                        updated_at=?6 WHERE id=?7 AND project_id=?8 AND (NOT ?5 OR session_ref IS NULL)",
                    params![path,branch,name,finish,fail,now,id,self.project]),
                Change::Release(id)=>db.execute("UPDATE threads SET group_id=NULL,group_name=NULL,updated_at=? WHERE id=? AND project_id=?",params![now,id,self.project]),
                Change::Delete(id)=>db.execute("DELETE FROM threads WHERE id=? AND project_id=?",params![id,self.project]),
            }.map_err(sql_failed)?;
            if changed != 1 {
                return Err(failed("Candidate row changed during experiment commit"));
            }
        }
        if let Some(document) = self.document {
            let rows = db
                .execute(
                    "INSERT INTO app_state (key,value) VALUES (?,?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    params![EXPERIMENT_STORE_KEY, document],
                )
                .map_err(sql_failed)?;
            if rows != 1 {
                return Err(failed("Experiment record was not persisted"));
            }
            revision = experiment_revision(Some(&document));
        }
        if input["command"]["kind"] == "remove-project" {
            return Ok(json!({"status":"ok","removedIds":self.removed}));
        }
        Ok(
            json!({"status":"applied","stage":self.stage.unwrap_or("unchanged"),"revision":revision,
            "touchedThreadIds":self.touched,"deletedThreadIds":deleted}),
        )
    }
}

pub(super) fn intent(db: &Connection, input: &Value) -> OpResult<Value> {
    let phase = req_str(input, "phase")?;
    let command =
        Command::deserialize(&input["command"]).map_err(|_| failed("Invalid experiment intent"))?;
    let tx = Transaction::new_unchecked(
        db,
        if phase == "apply" {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        },
    )
    .map_err(sql_failed)?;
    let raw = experiments(&tx)?;
    let revision = experiment_revision(raw.as_deref());
    if input["baseline"] != revision {
        return Ok(json!({"status":"revision_conflict"}));
    }
    let plan = match Plan::prepare(&tx, raw.as_deref(), &revision, command) {
        Ok(plan) => plan,
        Err(Failure::Refused(result)) => return Ok(result),
        Err(Failure::Database(error)) => return Err(error),
    };
    if phase == "reconcile" {
        return Ok(json!({"kind":if plan.ambiguous {"unresolved"}else{"resume"}}));
    }
    // Bind the validated revision and the identities, including row generation
    // and group, while allowing retirement to change live session metadata.
    let proof =
        sha256_hex(json_string(&json!([revision, input["command"], plan.identities])).as_bytes());
    if phase == "preflight" {
        return Ok(json!({"status":"plan","retiringThreadIds":plan.retire,"proof":proof}));
    }
    if phase != "apply" {
        return Err(failed("Invalid experiment phase"));
    }
    if input["command"]["kind"] != "remove-project" && input["proof"] != proof {
        return Ok(json!({"status":"revision_conflict"}));
    }
    let receipt = plan.apply(&tx, input, revision)?;
    tx.commit().map_err(sql_failed)?;
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::writer::tests::thread_fixture;

    fn execute(db: &Connection, input: &Value) -> Result<Value, String> {
        intent(db, input).map_err(|e| e.message)
    }
    fn request(command: Value, revision: &Value) -> Value {
        json!({"command":command,"baseline":revision,"phase":"preflight","now":"first"})
    }
    fn approve(db: &Connection, input: &mut Value) -> Result<(), String> {
        let plan = execute(db, input)?;
        assert_eq!(plan["status"], "plan", "{plan}");
        input["proof"] = plan["proof"].clone();
        input["phase"] = json!("apply");
        Ok(())
    }
    fn create() -> Value {
        let candidates=["a","b"].map(|id|{
 json!({"threadId":id,"worktreeBranch":id,"worktreeOwnerToken":id,"agentKind":"claude"})
});
        let threads = ["a", "b"].map(|id| {
            json!({"threadId":id,"projectId":"p1","worktreeBranch":id,
 "title":id,"agentKind":"claude","config":{}})
        });
        request(
            json!({"kind":"create","experimentId":"e","threads":threads,
            "record":{"id":"e","projectId":"p1","title":"test","candidates":candidates}}),
            &json!(experiment_revision(None)),
        )
    }
    #[test]
    fn changes_all_requested_fields_once() -> Result<(), String> {
        let db = thread_fixture()?;
        let mut input = create();
        approve(&db, &mut input)?;
        let revision = execute(&db, &input)?["revision"].clone();
        let mut edit = request(
            json!({"kind":"replace","experimentId":"e","record":input["command"]["record"],"revision":revision,
            "rows":[{"threadId":"a","worktree":{"path":"wt","branch":"a"},"groupName":"changed","retire":"done","fail":true}]}),
            &revision,
        );
        approve(&db, &mut edit)?;
        assert_eq!(execute(&db, &edit)?["stage"], "replaced");
        edit["now"] = json!("second");
        edit["phase"] = json!("preflight");
        approve(&db, &mut edit)?;
        assert_eq!(execute(&db, &edit)?["stage"], "unchanged");
        db.query_row(
            "SELECT 1 FROM threads WHERE id='a' AND worktree_path='wt' AND group_name='changed'
            AND done_at='first' AND updated_at='first' AND status='error' AND done=1",
            [],
            |_| Ok(()),
        )
        .map_err(|e| e.to_string())
    }
    #[test]
    fn retirement_does_not_cover_a_recreated_candidate() -> Result<(), String> {
        let db = thread_fixture()?;
        let mut input = create();
        approve(&db, &mut input)?;
        let revision = execute(&db, &input)?["revision"].clone();
        let mut delete = request(
            json!({"kind":"remove","experimentId":"e","candidateDisposition":"delete","revision":revision}),
            &revision,
        );
        approve(&db, &mut delete)?;
        db.execute("UPDATE threads SET created_at='recreated' WHERE id='a'", [])
            .map_err(|e| e.to_string())?;
        assert_eq!(execute(&db, &delete)?["status"], "revision_conflict");
        assert_eq!(
            db.query_row("SELECT count(*) FROM threads WHERE group_id='e'", [], |r| r
                .get::<_, i64>(0))
                .map_err(|e| e.to_string())?,
            2
        );
        Ok(())
    }
    #[test]
    fn failed_store_write_rolls_back_candidate_rows() -> Result<(), String> {
        let db = thread_fixture()?;
        let mut input = create();
        approve(&db, &mut input)?;
        db.execute_batch("CREATE TRIGGER deny BEFORE INSERT ON app_state BEGIN SELECT RAISE(ABORT,'refused'); END;").map_err(|e|e.to_string())?;
        assert!(execute(&db, &input).is_err());
        assert_eq!(
            db.query_row("SELECT count(*) FROM threads WHERE group_id='e'", [], |r| r
                .get::<_, i64>(0))
                .map_err(|e| e.to_string())?,
            0
        );
        Ok(())
    }
}
