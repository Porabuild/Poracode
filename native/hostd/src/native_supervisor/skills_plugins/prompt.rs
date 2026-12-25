//! What a provider receives when a prompt invokes a skill: the right
//! invocation text, and the skill itself when the provider would not load it.
//! The stored message keeps the invocation alone.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::super::providers::skill_support::{Invocation, SkillSupport, skill_support};
#[cfg(test)]
use super::MAX_SKILL_FILE_BYTES;
use super::roots::{Environment, Folder};
use super::{SKILL_FILE_NAME, SkillsPluginsService, frontmatter_value, read_bounded};
use crate::native_supervisor::wsl::windows_path_to_wsl_mnt;
#[cfg(test)]
use std::fs;

const MAX_SKILL_CHARS: usize = 24_000;
const MAX_TOTAL_CHARS: usize = 64_000;
const HEADER: &str = "The user invoked the following agent skill(s) for this request. Follow each \
skill's instructions. File paths referenced inside a skill are relative to its \"dir\" attribute.";

/// A thread's provider and the machine its skills are on.
struct Reader {
    support: Option<&'static SkillSupport>,
    environment: Environment,
    /// Folders the provider loads skills from by itself, as it names them.
    native: Vec<String>,
    /// The variables naming the account, for listing the provider's plugins.
    account: BTreeMap<String, String>,
}

impl SkillsPluginsService {
    fn reader(&self, agent_kind: &str, project_location: &Value) -> Option<Reader> {
        let environment = match self.hosts.environment(Some(project_location), None) {
            Ok(environment) => environment,
            Err(error) => {
                eprintln!("[skills] {error}");
                return None;
            }
        };
        let support = skill_support(agent_kind);
        let profiles = self.skill_profiles();
        let profile = profiles.iter().find(|profile| profile.kind == agent_kind);
        let lookup = |name: &str| {
            profile
                .and_then(|profile| profile.variables.get(name).cloned())
                .or_else(|| environment.variable(name, self.hosts.variable.as_ref()))
        };
        let mut native: Vec<String> = support
            .iter()
            .flat_map(|support| {
                support.roots.iter().filter(|root| {
                    profile.is_none() || !support.profile_excluded_roots.contains(&root.id)
                })
            })
            .flat_map(|root| {
                ["global", "project"].map(|scope| environment.provider_root(root, scope, &lookup))
            })
            .flatten()
            .map(|folder| folder.display)
            .collect();
        // Skills already swapped for the provider's own are not sent again.
        let distro = environment.distro.as_deref();
        let swapped = self.native_plugins.known(agent_kind, distro);
        native.extend(swapped.iter().map(|plugin| plugin.root.clone()));
        let account = support
            .and_then(|support| support.native_plugins.as_ref())
            .into_iter()
            .flat_map(|source| source.homes)
            .filter_map(|&name| {
                let home = Folder::configured(&environment.home, &lookup(name)?).display;
                Some((name.to_owned(), home))
            })
            .collect();
        Some(Reader {
            account,
            support,
            environment,
            native,
        })
    }

    /// Applies the provider's invocation rules, and for a terminal replaces a
    /// skill its CLI would not resolve with a sentence pointing at the file.
    pub(crate) fn prompt_segments(
        &self,
        agent_kind: &str,
        project_location: &Value,
        terminal: bool,
        segments: &Value,
    ) -> Value {
        let mut segments = segments.clone();
        if !has_skill(&segments) {
            return segments;
        }
        let Some(reader) = self.reader(agent_kind, project_location) else {
            return segments;
        };
        for segment in segments.as_array_mut().into_iter().flatten() {
            let Some((name, path)) = skill(segment) else {
                continue;
            };
            let (name, path) = (name.to_owned(), path.to_owned());
            if let Some(key) = reader.support.and_then(|support| support.plain_request_key)
                && frontmatter_value(&reader.environment.readable(&path), key).as_deref()
                    == Some("false")
            {
                segment["invocation"] = json!(Invocation::Prompt.text(&name));
            }
            if let Some(source) = reader.support.and_then(|s| s.native_plugins.as_ref())
                && let Some(replacement) = self.replacement(project_location, segment)
            {
                let distro = reader.environment.distro.as_deref();
                let installed =
                    self.native_plugins
                        .current(agent_kind, distro, source, &reader.account);
                if replacement.apply(&installed, segment) {
                    continue;
                }
            }
            if terminal && !reader.resolves(&path, segment["scope"].as_str()) {
                let path = reader.agent_path(&path);
                *segment = json!({
                    "kind": "text",
                    "content": format!(
                        "Use the \"{name}\" agent skill: read {path} and follow its instructions."
                    ),
                });
            }
        }
        if terminal
            && reader
                .support
                .is_some_and(|support| support.command_only_leads)
            && let Some(list) = segments.as_array_mut()
        {
            lead_with_command(list);
        }
        segments
    }

    /// For a provider that cannot invoke a skill it did not load: the skills
    /// inlined with this prompt are asked for by name instead.
    pub(crate) fn request_inlined_skills(
        &self,
        agent_kind: &str,
        project_location: &Value,
        segments: &mut Value,
    ) {
        if !has_skill(segments) {
            return;
        }
        let Some(reader) = self.reader(agent_kind, project_location) else {
            return;
        };
        if !reader
            .support
            .is_some_and(|support| support.command_only_leads)
        {
            return;
        }
        for segment in segments.as_array_mut().into_iter().flatten() {
            let Some((name, path)) = skill(segment) else {
                continue;
            };
            if under_any(path, &reader.native)
                || read_skill(&reader.environment, path)
                    .is_none_or(|content| content.trim().is_empty())
            {
                continue;
            }
            let request = Invocation::Prompt.text(name);
            segment["invocation"] = json!(request);
        }
    }

    /// The invoked skills the provider would not load itself, to send with the
    /// prompt.
    pub(crate) fn inline_skills(
        &self,
        agent_kind: &str,
        project_location: &Value,
        segments: &Value,
    ) -> Option<String> {
        if !has_skill(segments) {
            return None;
        }
        let reader = self.reader(agent_kind, project_location)?;
        let mut seen = Vec::new();
        let mut text = String::new();
        for (name, path) in segments.as_array()?.iter().filter_map(skill) {
            let key = normalized(path);
            if under_any(path, &reader.native) || seen.contains(&key) {
                continue;
            }
            seen.push(key);
            let Some(content) = read_skill(&reader.environment, path) else {
                continue;
            };
            let mut content = content.trim().to_owned();
            if content.is_empty() {
                continue;
            }
            if let Some((end, _)) = content.char_indices().nth(MAX_SKILL_CHARS) {
                content.truncate(end);
                content.push_str("\n[skill content truncated]");
            }
            let normal = reader.agent_path(path);
            let folder = normal.rsplit_once('/').map_or("", |(folder, _)| folder);
            let block = format!(
                "<skill name={} dir={}>\n{content}\n</skill>",
                json!(name),
                json!(folder)
            );
            let header = if text.is_empty() { HEADER } else { "" };
            if text.len() + header.len() + block.len() + 2 > MAX_TOTAL_CHARS {
                break;
            }
            if text.is_empty() {
                text.push_str(HEADER);
            }
            text.push_str("\n\n");
            text.push_str(&block);
        }
        (!text.is_empty()).then_some(text)
    }
}

impl Reader {
    /// `path` as the agent's machine names it. A distro reaches the host's
    /// drives, where shipped and plugin skills live, through `/mnt`.
    fn agent_path(&self, path: &str) -> String {
        let path = path.replace('\\', "/");
        self.environment
            .distro
            .as_ref()
            .and_then(|_| windows_path_to_wsl_mnt(&path))
            .unwrap_or(path)
    }

    /// Whether the provider's CLI finds the skill at `path` by its name.
    fn resolves(&self, path: &str, scope: Option<&str>) -> bool {
        if under_any(path, &self.native) {
            return true;
        }
        let scope = if scope == Some("project") {
            "project"
        } else {
            "global"
        };
        let copied = self.support.is_some_and(|support| {
            support.projection_roots.iter().any(|root| {
                if scope == "project" {
                    root.project.is_some()
                } else {
                    root.global.is_some()
                }
            })
        });
        copied
            && self
                .environment
                .managed_root(scope, "shared")
                .is_ok_and(|root| under_any(path, &[root.display]))
    }
}

/// Puts a prompt's opening command where the CLI runs it: attachments move
/// after the text and the blank text before the command goes. Every other skill
/// becomes a request.
fn lead_with_command(segments: &mut Vec<Value>) {
    let (attachments, mut rest): (Vec<Value>, Vec<Value>) = std::mem::take(segments)
        .into_iter()
        .partition(|segment| segment["kind"] == "attachment");
    let opening = rest
        .iter()
        .position(|segment| {
            segment["kind"] != "text"
                || segment["content"]
                    .as_str()
                    .is_some_and(|content| !content.trim().is_empty())
        })
        .filter(|&index| rest[index]["kind"] == "skill");
    if let Some(index) = opening {
        rest.drain(..index);
    }
    for (index, segment) in rest.iter_mut().enumerate() {
        if let Some(name) = segment["name"].as_str()
            && segment["kind"] == "skill"
            && (opening.is_none() || index > 0)
        {
            let request = Invocation::Prompt.text(name);
            segment["invocation"] = json!(request);
        }
    }
    *segments = rest;
    if !attachments.is_empty() {
        segments.push(json!({ "kind": "text", "content": "\n\n" }));
        segments.extend(attachments);
        segments.push(json!({ "kind": "text", "content": " " }));
    }
}

fn has_skill(segments: &Value) -> bool {
    segments
        .as_array()
        .is_some_and(|segments| segments.iter().any(|segment| skill(segment).is_some()))
}

/// Name and SKILL.md of a skill segment. One without a path is resolved by the
/// provider from its own catalog.
fn skill(segment: &Value) -> Option<(&str, &str)> {
    (segment["kind"] == "skill")
        .then(|| Some((segment["name"].as_str()?, segment["path"].as_str()?)))
        .flatten()
}

fn normalized(path: &str) -> String {
    path.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

fn under_any(path: &str, roots: &[String]) -> bool {
    let path = normalized(path);
    roots.iter().any(|root| {
        let root = normalized(root);
        !root.is_empty()
            && path
                .strip_prefix(&root)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

/// Only a SKILL.md is ever inlined, so a segment cannot name another file.
fn read_skill(environment: &Environment, path: &str) -> Option<String> {
    let file = environment.readable(path);
    if file.file_name()? != SKILL_FILE_NAME || !file.is_absolute() {
        return None;
    }
    String::from_utf8(read_bounded(&file).ok()??).ok()
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests;
