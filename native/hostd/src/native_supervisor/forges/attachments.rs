//! Uploads checkout files to a pull request through `gh pr edit --attach`.
//! Only an image or video that resolves to inside the checkout is uploaded.

use std::path::Component;

use super::*;

/// Prints 1 for each argument that is a regular file inside the folder it runs
/// in once links are followed, otherwise 0.
pub(super) const CONTAINED: &str = r#"root=$(realpath -e -- .) || exit 1
for path do
  file=$(realpath -e -- "$path") && [ -f "$file" ] || file=
  case $file in "${root%/}"/*) echo 1 ;; *) echo 0 ;; esac
done"#;

const ATTACHABLE: [&str; 8] = ["png", "jpg", "jpeg", "gif", "webp", "mov", "mp4", "webm"];
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const NOT_RELATIVE: &str = "Use a checkout-relative attachment path.";
const NOT_ATTACHABLE: &str = "Attach only image or video files inside the checkout.";

impl ForgeService {
    pub(super) fn attach_pr_files(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if repo.forge != ForgeKind::GitHub {
            return Err("Attaching files is only supported on GitHub".to_owned());
        }
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?
            .to_string();
        let attachments = params["attachments"]
            .as_array()
            .filter(|attachments| !attachments.is_empty())
            .ok_or_else(|| "attachments array is required".to_owned())?;
        let mut args = vec!["pr".to_owned(), "edit".to_owned(), pr_number];
        // Every file is checked before anything is uploaded.
        for item in attachments {
            let path = item["path"]
                .as_str()
                .ok_or_else(|| "Attachment path is required".to_owned())?;
            let local = self.checkout_file(&repo.place, path)?;
            args.push("--attach".to_owned());
            args.push(match item["alt"].as_str().filter(|alt| !alt.is_empty()) {
                Some(alt) => format!("./{local}#{alt}"),
                None => format!("./{local}"),
            });
        }
        let mut invocation = gh_invocation(&repo, &[]);
        invocation.args = args;
        invocation.timeout = UPLOAD_TIMEOUT;
        self.run_gh_invocation(&repo, &invocation)?;
        Ok(Value::Null)
    }

    /// The checkout-relative path of the file `path` resolves to.
    fn checkout_file(&self, place: &Place, path: &str) -> Result<String, String> {
        let relative = Path::new(path);
        if path.contains(':')
            || path.starts_with(['/', '\\'])
            || path.split(['/', '\\']).any(|part| part == "..")
            || relative
                .components()
                .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
        {
            return Err(NOT_RELATIVE.to_owned());
        }
        let local = match place {
            Place::Host(root) => host_file(root, relative)?,
            Place::Wsl { .. } => self.distro_file(place, path)?,
        };
        let attachable = local.rsplit_once('.').is_some_and(|(_, extension)| {
            ATTACHABLE
                .iter()
                .any(|known| extension.eq_ignore_ascii_case(known))
        });
        if !attachable || local.contains('#') {
            return Err(NOT_ATTACHABLE.to_owned());
        }
        Ok(local)
    }

    /// Whether the distro resolves each of `paths` to a regular file inside the
    /// project. The host asks this before it reads a WSL project's files over
    /// the Windows share.
    pub(super) fn contain_distro_project_files(&self, params: &Value) -> Result<Value, String> {
        let place = Place::from_location(&params["projectLocation"])?;
        let paths: Option<Vec<String>> = params["paths"]
            .as_array()
            .filter(|paths| !paths.is_empty() && matches!(place, Place::Wsl { .. }))
            .and_then(|paths| {
                let relative = |path: &&str| {
                    !path.is_empty()
                        && !path.starts_with('/')
                        && !path.split('/').any(|part| part == "..")
                };
                paths
                    .iter()
                    .map(|path| {
                        path.as_str()
                            .filter(relative)
                            .map(|path| format!("./{path}"))
                    })
                    .collect()
            });
        let paths = paths.ok_or(NOT_RELATIVE)?;
        let mut args = vec!["-c", CONTAINED, "sh"];
        args.extend(paths.iter().map(String::as_str));
        let output = self
            .run_tool(&place, &Invocation::new("/bin/sh", &args))
            .map_err(|_| NOT_ATTACHABLE.to_owned())?;
        let inside: Vec<bool> = output.lines().map(|line| line == "1").collect();
        if inside.len() != paths.len() {
            return Err(NOT_ATTACHABLE.to_owned());
        }
        Ok(json!(inside))
    }

    /// Links are followed by the distro, which knows where they lead.
    fn distro_file(&self, place: &Place, path: &str) -> Result<String, String> {
        const RESOLVE: &str = r#"root=$(realpath -e -- .) && file=$(realpath -e -- "$1") && [ -f "$file" ] && printf '%s\n%s\n' "$root" "$file""#;
        let path = format!("./{path}");
        let output = self.run_tool(
            place,
            &Invocation::new("/bin/sh", &["-c", RESOLVE, "sh", &path]),
        );
        let output = output.map_err(|_| NOT_ATTACHABLE.to_owned())?;
        let mut lines = output.lines();
        let root = lines.next().ok_or(NOT_ATTACHABLE)?;
        lines
            .next()
            .and_then(|file| file.strip_prefix(root.trim_end_matches('/')))
            .and_then(|rest| rest.strip_prefix('/'))
            .map(str::to_owned)
            .ok_or_else(|| NOT_ATTACHABLE.to_owned())
    }
}

fn host_file(root: &Path, relative: &Path) -> Result<String, String> {
    let refused = |_| NOT_ATTACHABLE.to_owned();
    let root = root.canonicalize().map_err(refused)?;
    let file = root.join(relative).canonicalize().map_err(refused)?;
    let local = file
        .strip_prefix(&root)
        .ok()
        .filter(|_| file.is_file())
        .ok_or(NOT_ATTACHABLE)?;
    Ok(local
        .components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/"))
}
