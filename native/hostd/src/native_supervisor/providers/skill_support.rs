//! Each provider's skill folders and how its prompt names a skill. Shared skill
//! code asks this table and names no provider itself.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::Value;

use crate::native_supervisor::agent_cli::AgentTarget;

/// How a skill is named in a prompt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Invocation {
    Slash,
    Dollar,
    Skill,
    Prompt,
}

impl Invocation {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Slash => "slash",
            Self::Dollar => "dollar",
            Self::Skill => "skill",
            Self::Prompt => "prompt",
        }
    }

    pub(crate) fn text(self, name: &str) -> String {
        match self {
            Self::Slash => format!("/{name}"),
            Self::Dollar => format!("${name}"),
            Self::Skill => format!("/skill:{name}"),
            Self::Prompt => format!("Use the {name} skill."),
        }
    }
}

/// One folder a provider loads skills from, per scope.
pub(crate) struct SkillRoot {
    pub(crate) id: &'static str,
    pub(crate) label: &'static str,
    /// Relative to the user's home.
    pub(crate) global: Option<&'static str>,
    /// Relative to the project.
    pub(crate) project: Option<&'static str>,
    /// Environment variable that moves the global folder, and the path below it.
    pub(crate) global_env: Option<(&'static str, &'static str)>,
    /// Where the provider installs skills of its own inside this folder.
    pub(crate) built_in: Option<BuiltInSkills>,
    /// First provider version that follows a linked skill in this folder. An
    /// older or unknown version receives copies.
    pub(crate) links_from: Option<(u32, u32, u32)>,
}

pub(crate) struct BuiltInSkills {
    pub(crate) path: &'static str,
    /// The folder's id followed by `-built-in`.
    pub(crate) id: &'static str,
    pub(crate) label: &'static str,
}

pub(crate) struct SkillSupport {
    pub(crate) kind: &'static str,
    pub(crate) invocation: Invocation,
    /// Frontmatter key that, set to `false`, makes a skill a plain request.
    pub(crate) plain_request_key: Option<&'static str>,
    /// The provider runs an invocation only at the very start of a prompt and
    /// only for a skill it loads itself; anywhere else it has to be asked for.
    pub(crate) command_only_leads: bool,
    /// The provider prefers a user's skill to a project's of the same name.
    pub(crate) user_skills_first: bool,
    /// Folders the provider reads itself, in precedence order.
    pub(crate) roots: &'static [SkillRoot],
    /// Folders Poracode links or copies its shared skills into, because the
    /// provider does not read `.agents/skills`.
    pub(crate) projection_roots: &'static [SkillRoot],
    /// The variable a `kind:profile` launch points at the profile's own home,
    /// and that home. `None` when profiles share the provider's folders.
    pub(crate) profile_home: Option<ProfileHomeVariable>,
    /// Folders a profile does not read, by root id.
    pub(crate) profile_excluded_roots: &'static [&'static str],
    /// Lists the plugins the provider has enabled itself, whose skills stand in
    /// for Poracode's. `None` when it has none that can.
    pub(crate) native_plugins: Option<NativePluginSource>,
}

pub(crate) struct NativePluginSource {
    /// Variables naming the account whose plugins to list; each holds a folder.
    pub(crate) homes: &'static [&'static str],
    pub(crate) list: fn(&AgentTarget, &BTreeMap<String, String>) -> Vec<NativePlugin>,
}

pub(crate) struct NativePlugin {
    pub(crate) name: String,
    /// The plugin's folder, as the provider's machine names it.
    pub(crate) root: String,
}

pub(crate) type ProfileHomeVariable = fn(&ProfileHome<'_>) -> Option<(&'static str, String)>;

/// A saved profile, as far as finding its home goes.
pub(crate) struct ProfileHome<'a> {
    pub(crate) data_root: &'a Path,
    pub(crate) id: &'a str,
    pub(crate) config: &'a Value,
}

impl SkillSupport {
    /// The provider's name, taken from the first folder that is its own.
    pub(crate) fn label(&self) -> &'static str {
        self.roots
            .iter()
            .find(|root| root.id != AGENTS.id)
            .map_or(self.kind, |root| root.label)
    }
}

const OPENCODE_ROOTS: &[SkillRoot] = &[
    root(
        "opencode",
        "OpenCode",
        Some(".config/opencode/skills"),
        Some(".opencode/skills"),
        Some(("OPENCODE_CONFIG_DIR", "skills")),
    ),
    root(
        "opencode-skill",
        "OpenCode",
        Some(".config/opencode/skill"),
        Some(".opencode/skill"),
        Some(("OPENCODE_CONFIG_DIR", "skill")),
    ),
    AGENTS,
    CLAUDE,
];

/// The support of a provider or provider profile (`name:profile`).
pub(crate) fn skill_support(agent_kind: &str) -> Option<&'static SkillSupport> {
    let base = agent_kind
        .split_once(':')
        .map_or(agent_kind, |(base, _)| base);
    SKILL_SUPPORT.iter().find(|support| support.kind == base)
}

const fn root(
    id: &'static str,
    label: &'static str,
    global: Option<&'static str>,
    project: Option<&'static str>,
    global_env: Option<(&'static str, &'static str)>,
) -> SkillRoot {
    SkillRoot {
        id,
        label,
        global,
        project,
        global_env,
        built_in: None,
        links_from: None,
    }
}

const fn support(
    kind: &'static str,
    invocation: Invocation,
    roots: &'static [SkillRoot],
) -> SkillSupport {
    SkillSupport {
        kind,
        invocation,
        plain_request_key: None,
        command_only_leads: false,
        user_skills_first: false,
        roots,
        projection_roots: &[],
        profile_home: None,
        profile_excluded_roots: &[],
        native_plugins: None,
    }
}

const AGENTS: SkillRoot = root(
    "agents",
    "Shared agents",
    Some(".agents/skills"),
    Some(".agents/skills"),
    None,
);
const CLAUDE: SkillRoot = SkillRoot {
    links_from: Some((2, 1, 203)),
    ..root(
        "claude",
        "Claude",
        Some(".claude/skills"),
        Some(".claude/skills"),
        Some(("CLAUDE_CONFIG_DIR", "skills")),
    )
};
const CODEX: SkillRoot = SkillRoot {
    built_in: Some(BuiltInSkills {
        path: ".system",
        id: "codex-built-in",
        label: "Codex built-ins",
    }),
    ..root(
        "codex",
        "Codex",
        Some(".codex/skills"),
        None,
        Some(("CODEX_HOME", "skills")),
    )
};
const ANTIGRAVITY_GLOBAL: SkillRoot = root(
    "antigravity",
    "Antigravity",
    Some(".gemini/config/skills"),
    None,
    None,
);
const FACTORY: SkillRoot = SkillRoot {
    links_from: Some((0, 56, 0)),
    ..root(
        "factory",
        "Factory",
        Some(".factory/skills"),
        Some(".factory/skills"),
        None,
    )
};

use super::{
    claude_account, codex_account, codex_plugins, devin_profile, gemini_account, grok_profile,
    opencode_native_plugins,
};
use Invocation::{Dollar, Prompt, Skill, Slash};

pub(crate) const SKILL_SUPPORT: &[SkillSupport] = &[
    SkillSupport {
        projection_roots: &[ANTIGRAVITY_GLOBAL],
        ..support(
            "antigravity",
            Prompt,
            &[
                ANTIGRAVITY_GLOBAL,
                AGENTS,
                root(
                    "antigravity",
                    "Antigravity",
                    None,
                    Some(".agent/skills"),
                    None,
                ),
            ],
        )
    },
    SkillSupport {
        plain_request_key: Some("user-invocable"),
        command_only_leads: true,
        user_skills_first: true,
        projection_roots: &[CLAUDE],
        profile_home: Some(claude_account::skill_home),
        ..support("claude", Slash, &[CLAUDE])
    },
    SkillSupport {
        profile_home: Some(codex_account::skill_home),
        native_plugins: Some(NativePluginSource {
            homes: &["CODEX_HOME"],
            list: codex_plugins::list,
        }),
        ..support("codex", Dollar, &[AGENTS, CODEX])
    },
    support(
        "commandcode",
        Slash,
        &[
            root(
                "commandcode",
                "Command Code",
                Some(".commandcode/skills"),
                Some(".commandcode/skills"),
                None,
            ),
            AGENTS,
        ],
    ),
    support(
        "copilot",
        Slash,
        &[
            root(
                "copilot",
                "Copilot",
                Some(".copilot/skills"),
                Some(".github/skills"),
                Some(("COPILOT_HOME", "skills")),
            ),
            AGENTS,
            root("claude", "Claude", None, Some(".claude/skills"), None),
        ],
    ),
    support(
        "cursor",
        Prompt,
        &[root(
            "cursor",
            "Cursor",
            Some(".cursor/skills"),
            Some(".cursor/skills"),
            None,
        )],
    ),
    support(
        "deepseek",
        Prompt,
        &[
            root(
                "dsh",
                "DeepSeek",
                Some(".dsh/skills"),
                Some(".dsh/skills"),
                Some(("DSH_HOME", "skills")),
            ),
            root(
                "agents",
                "Shared agents",
                Some(".agents/skills"),
                Some(".agents/skills"),
                Some(("DSH_AGENTS_HOME", "skills")),
            ),
        ],
    ),
    SkillSupport {
        profile_home: Some(devin_profile::skill_home),
        ..support(
            "devin",
            Slash,
            &[
                root(
                    "devin",
                    "Devin",
                    Some(".config/devin/skills"),
                    Some(".devin/skills"),
                    Some(("XDG_CONFIG_HOME", "devin/skills")),
                ),
                root(
                    "cognition",
                    "Cognition",
                    Some(".config/cognition/skills"),
                    Some(".cognition/skills"),
                    Some(("XDG_CONFIG_HOME", "cognition/skills")),
                ),
                AGENTS,
            ],
        )
    },
    SkillSupport {
        projection_roots: &[FACTORY],
        ..support(
            "factory",
            Slash,
            &[
                FACTORY,
                root("agent", "Agent", None, Some(".agent/skills"), None),
            ],
        )
    },
    support(
        "fx",
        Dollar,
        &[
            root(
                "fx",
                "fx",
                Some(".fx/skills"),
                Some(".fx/skills"),
                Some(("FX_HOME", "skills")),
            ),
            AGENTS,
        ],
    ),
    SkillSupport {
        profile_home: Some(gemini_account::skill_home),
        ..support(
            "gemini",
            Prompt,
            &[
                AGENTS,
                root(
                    "gemini",
                    "Gemini",
                    Some(".gemini/skills"),
                    Some(".gemini/skills"),
                    Some(("GEMINI_CLI_HOME", ".gemini/skills")),
                ),
            ],
        )
    },
    SkillSupport {
        profile_home: Some(grok_profile::skill_home),
        // A profile's launch switches the compatible folders off.
        profile_excluded_roots: &["claude"],
        ..support(
            "grok",
            Slash,
            &[
                root(
                    "grok",
                    "Grok",
                    Some(".grok/skills"),
                    Some(".grok/skills"),
                    Some(("GROK_HOME", "skills")),
                ),
                AGENTS,
                CLAUDE,
            ],
        )
    },
    support(
        "kimi",
        Slash,
        &[
            root(
                "kimi",
                "Kimi",
                Some(".kimi-code/skills"),
                Some(".kimi-code/skills"),
                Some(("KIMI_CODE_HOME", "skills")),
            ),
            AGENTS,
        ],
    ),
    support(
        "muse",
        Prompt,
        &[
            root(
                "muse",
                "Muse",
                Some(".config/muse/skills"),
                None,
                Some(("XDG_CONFIG_HOME", "muse/skills")),
            ),
            AGENTS,
            CODEX,
        ],
    ),
    SkillSupport {
        native_plugins: Some(NativePluginSource {
            homes: &[],
            list: opencode_native_plugins::list,
        }),
        ..support("opencode", Prompt, OPENCODE_ROOTS)
    },
    support(
        "pi",
        Skill,
        &[
            root(
                "pi",
                "Pi",
                Some(".pi/agent/skills"),
                Some(".pi/skills"),
                Some(("PI_CODING_AGENT_DIR", "skills")),
            ),
            AGENTS,
        ],
    ),
    support(
        "qoder",
        Slash,
        &[
            root(
                "qoder",
                "Qoder",
                Some(".qoder/skills"),
                Some(".qoder/skills"),
                None,
            ),
            AGENTS,
        ],
    ),
    support(
        "qwen",
        Slash,
        &[
            root(
                "qwen",
                "Qwen Code",
                Some(".qwen/skills"),
                Some(".qwen/skills"),
                Some(("QWEN_CONFIG_DIR", "skills")),
            ),
            AGENTS,
        ],
    ),
];
