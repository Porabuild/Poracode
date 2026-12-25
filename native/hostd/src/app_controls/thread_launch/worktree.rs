//! The checkout of a new thread: the project folder, an existing worktree or a
//! new one.

use serde_json::{Value, json};

use super::super::host::arg;
use super::super::*;
use super::LaunchCheckout;
use crate::db::HOME_PROJECT_ID;
use crate::native_supervisor::thread_folders::FolderRequest;
use crate::repositories::worktree_set::Parent;

/// Refuses option combinations that name no single checkout.
pub(super) fn check_checkout_mode(args: &Value) -> Result<(), String> {
    let existing = args.get("existingWorktreePath").is_some();
    let several = args.get("repositories").is_some();
    let new_checkout =
        args.get("worktreeBranch").is_some() || args["worktreeIsNewBranch"] == true || several;
    if several && existing {
        return Err(
            "repositories applies to a new worktree. Use add_repository in the existing one."
                .to_owned(),
        );
    }
    let options = [
        "worktreeBaseBranch",
        "worktreeIsNewBranch",
        "worktreeTransferUncommitted",
    ]
    .iter()
    .any(|key| args.get(*key).is_some());
    if existing && options {
        return Err(
            "Choose one checkout mode. Existing worktrees accept only a path and optional branch."
                .to_owned(),
        );
    }
    if !existing && !new_checkout && options {
        return Err(
            "Worktree options need worktreeBranch or worktreeIsNewBranch: true.".to_owned(),
        );
    }
    if !existing && args["worktreeIsNewBranch"] != true && args.get("worktreeBaseBranch").is_some()
    {
        return Err("worktreeBaseBranch applies when creating a new branch.".to_owned());
    }
    Ok(())
}

impl AppControlsMcpServer {
    pub(super) fn prepare_launch_checkout(
        &self,
        project: &Value,
        settings: &Value,
        args: &Value,
        parent: Option<&str>,
    ) -> Result<LaunchCheckout, String> {
        let location = &project["location"];
        let branch = arg(args, "worktreeBranch").trim();
        if let Some(path) = args["existingWorktreePath"].as_str() {
            let found = self
                .registered_worktree(location, path)
                .ok()
                .filter(|found| {
                    found["isMain"] != true && (branch.is_empty() || found["branch"] == branch)
                });
            let Some(found) = found else {
                return Err(
                    "The selected worktree or branch is not registered for this project. Check list_worktrees."
                        .to_owned(),
                );
            };
            return Ok(LaunchCheckout {
                path: found["path"].as_str().map(str::to_owned),
                branch: found["branch"]
                    .as_str()
                    .filter(|branch| *branch != "detached")
                    .map(str::to_owned),
                ..LaunchCheckout::default()
            });
        }
        let id = arg(project, "id");
        if id != HOME_PROJECT_ID && self.has_several_repositories(id)? {
            return self.prepare_thread_folder(project, args, parent);
        }
        if args.get("repositories").is_some() {
            return Err("This project has one repository. Leave out repositories.".to_owned());
        }
        if args.get("worktreeBranch").is_none() && args["worktreeIsNewBranch"] != true {
            return Ok(LaunchCheckout::default());
        }
        let create_branch = args["worktreeIsNewBranch"] == true;
        if branch.is_empty() && !create_branch {
            return Err("A checkout of an existing branch needs a branch name.".to_owned());
        }
        let branch = if branch.is_empty() {
            generate_worktree_branch()
        } else {
            branch.to_owned()
        };
        let transfer = args["worktreeTransferUncommitted"] == true;
        let mut start = args["worktreeBaseBranch"].as_str().map(str::to_owned);
        if start.is_none() && create_branch && !transfer {
            start = self.implicit_worktree_base(project);
        }
        let added = self.add_worktree(
            project,
            settings,
            json!({
                "branch": branch,
                "createBranch": create_branch,
                "startPoint": start,
                "transferUncommitted": transfer,
                "keepChangesInSource": transfer,
            }),
        )?;
        let Some(path) = added["path"].as_str() else {
            return Err("Git did not report the new worktree's folder.".to_owned());
        };
        Ok(LaunchCheckout {
            path: Some(path.to_owned()),
            branch: Some(branch),
            created: Some(create_branch),
            changes_transferred: added["changesTransferred"].as_bool(),
            folder: None,
        })
    }

    /// The same for a project with several repositories. Without worktree
    /// options the thread works in the main checkouts, if there is a folder
    /// that holds them.
    fn prepare_thread_folder(
        &self,
        project: &Value,
        args: &Value,
        parent: Option<&str>,
    ) -> Result<LaunchCheckout, String> {
        let id = arg(project, "id");
        let requested = args.get("repositories");
        let branch = args["worktreeBranch"].as_str().map(str::trim);
        let new_branch = args["worktreeIsNewBranch"] == true || requested.is_some();
        if branch.is_some() && !new_branch {
            return Err(
                "Several repositories can only be checked out on a new branch. Pass worktreeIsNewBranch: true."
                    .to_owned(),
            );
        }
        if args.get("worktreeBaseBranch").is_some() {
            return Err(
                "In a project with several repositories, name the base in repositories[].baseBranch."
                    .to_owned(),
            );
        }
        if !new_branch {
            if self.repository_layout(id)? == "separate" {
                return Err(
                    "The repositories of this project have no common folder. Pass worktreeIsNewBranch: true."
                        .to_owned(),
                );
            }
            return Ok(LaunchCheckout::default());
        }
        let native = self
            .native_supervisor
            .as_ref()
            .and_then(Weak::upgrade)
            .ok_or("Supervisor is not available.")?;
        let folder = native
            .make_thread_folder(&FolderRequest {
                project_id: id,
                repositories: requested,
                parent: parent.map_or(Parent::None, Parent::Worktree),
                branch: branch.filter(|branch| !branch.is_empty()),
                key: &uuid::Uuid::new_v4().to_string(),
                with_changes: args["worktreeTransferUncommitted"] == true,
            })
            .map_err(|error| error.message)?;
        Ok(LaunchCheckout {
            path: Some(folder.path.clone()),
            branch: Some(folder.branch.clone()),
            created: Some(true),
            changes_transferred: folder.changes_transferred,
            folder: Some(folder),
        })
    }

    /// `gitAddWorktree` with the host's folder settings and the project's copy
    /// patterns, as the composer sends it.
    pub(in super::super) fn add_worktree(
        &self,
        project: &Value,
        settings: &Value,
        mut request: Value,
    ) -> Result<Value, String> {
        let location = &project["location"];
        request["projectLocation"] = location.clone();
        if request["startPoint"].is_null()
            && let Some(request) = request.as_object_mut()
        {
            request.remove("startPoint");
        }
        if let Some((root, omit_repo_dir)) = crate::http_v3::workspace::worktree_placement(
            settings,
            &project["worktreeLocation"],
            location,
        ) {
            request["worktreeRoot"] = json!(root);
            request["worktreeOmitRepoDir"] = json!(omit_repo_dir);
        }
        let patterns = &project["scripts"]["worktreeCopyPatterns"];
        if request.get("copyIgnoredPatterns").is_none()
            && patterns.as_array().is_some_and(|list| !list.is_empty())
        {
            request["copyIgnoredPatterns"] = patterns.clone();
        }
        self.call_supervisor("gitAddWorktree", request)
    }

    /// The base a new branch starts from when none is named: the pinned base
    /// (on its remote where it has one), the default branch, or the upstream.
    fn implicit_worktree_base(&self, project: &Value) -> Option<String> {
        // Git picks the current commit when the repository cannot be read.
        let snapshot = self
            .call_supervisor(
                "gitProjectSnapshot",
                json!({ "projectLocation": project["location"], "includeGhCheck": false }),
            )
            .ok()?;
        implicit_base(project["worktreeBaseBranch"].as_str(), &snapshot)
    }

    pub(super) fn run_checkout_setup(
        &self,
        project: &Value,
        checkout: &LaunchCheckout,
    ) -> Result<(), String> {
        let native = self.native_supervisor.as_ref().and_then(Weak::upgrade);
        match (&checkout.folder, native) {
            (Some(folder), Some(native)) => native.start_repository_setups(project, &folder.path),
            _ => self.run_worktree_setup(project, checkout.path.as_deref()),
        }
    }

    pub(in super::super) fn run_worktree_setup(
        &self,
        project: &Value,
        path: Option<&str>,
    ) -> Result<(), String> {
        let Some(path) = path else { return Ok(()) };
        let script = project["scripts"]["setupScript"]
            .as_str()
            .unwrap_or_default();
        if script.trim().is_empty() {
            return Ok(());
        }
        let native = self
            .native_supervisor
            .as_ref()
            .and_then(Weak::upgrade)
            .ok_or_else(|| "Supervisor is not available.".to_owned())?;
        crate::http_v3::threads::start_worktree_setup(&native, project, path, script)
    }

    /// Removes the worktree this launch made, so a retry starts clean.
    pub(super) fn remove_launch_worktree(
        &self,
        project: &Value,
        checkout: &LaunchCheckout,
        error: String,
    ) -> String {
        let (Some(delete_branch), Some(path)) = (checkout.created, &checkout.path) else {
            return error;
        };
        if let Some(folder) = &checkout.folder {
            return match self.native_supervisor.as_ref().and_then(Weak::upgrade) {
                Some(native) => native.remove_thread_folder_of(folder, error),
                None => format!("{error} The new worktree {path} remains."),
            };
        }
        let removed = self.call_supervisor(
            "gitRemoveWorktree",
            json!({
                "projectLocation": project["location"],
                "path": path,
                "force": true,
                "deleteBranch": delete_branch,
            }),
        );
        match removed {
            Ok(_) => error,
            Err(remove) => {
                format!("{error} The new worktree {path} could not be removed: {remove}")
            }
        }
    }
}

pub(crate) fn implicit_base(pinned: Option<&str>, snapshot: &Value) -> Option<String> {
    let branches = snapshot["branches"]["branches"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    let tracking = snapshot["status"]["tracking"]
        .as_str()
        .filter(|name| !name.is_empty());
    let qualified = |branch: &Value| {
        (branch["isRemote"] == true)
            .then(|| {
                Some(format!(
                    "{}/{}",
                    branch["remote"].as_str()?,
                    branch["name"].as_str()?
                ))
            })
            .flatten()
    };
    let pinned = pinned.filter(|pinned| {
        branches.is_empty()
            || branches.iter().any(|branch| {
                branch["name"] == *pinned || qualified(branch).as_deref() == Some(*pinned)
            })
    });
    let from_pin = pinned.map(|pinned| {
        if branches
            .iter()
            .any(|branch| qualified(branch).as_deref() == Some(pinned))
        {
            return pinned.to_owned();
        }
        let local = local_name(pinned, branches);
        if let Some(tracking) = tracking
            && local_name(tracking, branches) == local
        {
            return tracking.to_owned();
        }
        branches
            .iter()
            .find(|branch| {
                branch["isRemote"] == true
                    && branch["remote"].as_str().unwrap_or("origin") == "origin"
                    && branch["name"] == local.as_str()
            })
            .and_then(qualified)
            .unwrap_or_else(|| pinned.to_owned())
    });
    from_pin
        .or_else(|| {
            snapshot["branches"]["defaultBranch"]
                .as_str()
                .map(str::to_owned)
        })
        .or_else(|| tracking.map(str::to_owned))
}

/// Maps `origin/main` or another remote ref back to the local short name.
fn local_name(name: &str, branches: &[Value]) -> String {
    if branches
        .iter()
        .any(|branch| branch["isRemote"] != true && branch["name"] == name)
    {
        return name.to_owned();
    }
    let remote = branches.iter().find_map(|branch| {
        let remote = branch["remote"].as_str()?;
        let short = name.strip_prefix(remote)?.strip_prefix('/')?;
        (branch["isRemote"] == true && branch["name"] == short).then(|| short.to_owned())
    });
    remote.unwrap_or_else(|| name.strip_prefix("origin/").unwrap_or(name).to_owned())
}

/// `poracode/<adjective>-<noun>-<8 hex>`, the scheme of `worktreeBranch.ts`.
pub(crate) fn generate_worktree_branch() -> String {
    const ADJECTIVES: [&str; 12] = [
        "brave", "calm", "eager", "gentle", "keen", "lively", "noble", "quiet", "swift", "vivid",
        "bright", "steady",
    ];
    const NOUNS: [&str; 12] = [
        "badger", "condor", "dolphin", "falcon", "heron", "kestrel", "otter", "raven", "wren",
        "beacon", "comet", "harbor",
    ];
    let random = uuid::Uuid::new_v4();
    let bytes = random.as_bytes();
    let pick = |list: &[&'static str; 12], byte: u8| list[usize::from(byte) % list.len()];
    format!(
        "poracode/{}-{}-{:08x}",
        pick(&ADJECTIVES, bytes[0]),
        pick(&NOUNS, bytes[1]),
        u32::from_be_bytes([bytes[2], bytes[3], bytes[4], bytes[5]]),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_branch_starts_from_the_remote_side_of_the_pinned_base() {
        let snapshot = json!({
            "status": { "tracking": "origin/feature" },
            "branches": {
                "defaultBranch": "main",
                "branches": [
                    { "name": "dev", "isRemote": false },
                    { "name": "dev", "isRemote": true, "remote": "origin" },
                ],
            },
        });
        let base = |pin| implicit_base(pin, &snapshot);
        assert_eq!(base(Some("dev")).as_deref(), Some("origin/dev"));
        assert_eq!(base(Some("origin/dev")).as_deref(), Some("origin/dev"));
        assert_eq!(base(Some("gone")).as_deref(), Some("main"));
        assert_eq!(base(None).as_deref(), Some("main"));
    }
}
