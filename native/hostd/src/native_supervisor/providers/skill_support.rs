//! Each provider's skill folders and how its prompt names a skill. Shared skill
//! code asks this table and names no provider itself.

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
}

pub(crate) struct SkillSupport {
    pub(crate) kind: &'static str,
    pub(crate) invocation: Invocation,
    /// Frontmatter key that, set to `false`, makes a skill a plain request.
    pub(crate) plain_request_key: Option<&'static str>,
    /// Folders the provider reads itself, in precedence order.
    pub(crate) roots: &'static [SkillRoot],
    /// Folders Poracode copies its shared skills into, because the provider does
    /// not read `.agents/skills`.
    pub(crate) projection_roots: &'static [SkillRoot],
}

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
        roots,
        projection_roots: &[],
    }
}

const AGENTS: SkillRoot = root(
    "agents",
    "Shared agents",
    Some(".agents/skills"),
    Some(".agents/skills"),
    None,
);
const CLAUDE: SkillRoot = root(
    "claude",
    "Claude",
    Some(".claude/skills"),
    Some(".claude/skills"),
    Some(("CLAUDE_CONFIG_DIR", "skills")),
);
const CODEX: SkillRoot = root(
    "codex",
    "Codex",
    Some(".codex/skills"),
    None,
    Some(("CODEX_HOME", "skills")),
);
const ANTIGRAVITY_GLOBAL: SkillRoot = root(
    "antigravity",
    "Antigravity",
    Some(".gemini/config/skills"),
    None,
    None,
);
const FACTORY: SkillRoot = root(
    "factory",
    "Factory",
    Some(".factory/skills"),
    Some(".factory/skills"),
    None,
);

use Invocation::{Dollar, Prompt, Skill, Slash};

pub(crate) const SKILL_SUPPORT: &[SkillSupport] = &[
    SkillSupport {
        projection_roots: &[ANTIGRAVITY_GLOBAL],
        ..support(
            "antigravity",
            Prompt,
            &[
                root(
                    "antigravity",
                    "Antigravity",
                    Some(".gemini/config/skills"),
                    Some(".agent/skills"),
                    None,
                ),
                AGENTS,
            ],
        )
    },
    SkillSupport {
        plain_request_key: Some("user-invocable"),
        projection_roots: &[CLAUDE],
        ..support("claude", Slash, &[CLAUDE])
    },
    support("codex", Dollar, &[CODEX, AGENTS]),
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
            root("claude", "Claude", None, Some(".claude/skills"), None),
            AGENTS,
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
    support(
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
    ),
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
            root("fx", "fx", Some(".fx/skills"), Some(".fx/skills"), None),
            CLAUDE,
            AGENTS,
        ],
    ),
    support(
        "gemini",
        Prompt,
        &[
            root(
                "gemini",
                "Gemini",
                Some(".gemini/skills"),
                Some(".gemini/skills"),
                Some(("GEMINI_CLI_HOME", ".gemini/skills")),
            ),
            AGENTS,
        ],
    ),
    support(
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
            CLAUDE,
            AGENTS,
        ],
    ),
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
    support(
        "opencode",
        Prompt,
        &[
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
            CLAUDE,
            AGENTS,
        ],
    ),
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
                Some(("QWEN_HOME", "skills")),
            ),
            AGENTS,
        ],
    ),
];
