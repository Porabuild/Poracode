//! Which account acts on a repository when several are signed in.

use std::sync::atomic::{AtomicBool, Ordering};

use super::super::account_picker::login_in_alias;
use super::*;

const NOT_FOUND: &str =
    "GraphQL: Could not resolve to a Repository with the name 'acme/app'. (repository)";
const PLAIN: &str = "git@github.com:acme/app.git";
const REVIEWS: &str = "ghPollPullRequests";
const ACTIONS: &str = "ghListWorkflows";

/// What `gh repo view` answers an account.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Access {
    Role(&'static str),
    Hidden,
    Fails(&'static str),
    SignedOut,
    /// It works, but `gh auth status` timed out on it.
    Unlisted(&'static str),
}
use Access::{Fails, Hidden, Role, SignedOut, Unlisted};

const WRITE: Access = Role("WRITE");
const READ: Access = Role("READ");

type Accounts = Arc<Mutex<Vec<(&'static str, Access)>>>;

struct World {
    service: ForgeService,
    runtime: Arc<FakeRuntime>,
    /// The first is the active one.
    accounts: Accounts,
    /// Whether the active one comes from `GH_TOKEN`.
    env_token: Arc<AtomicBool>,
    has_pull_request: Arc<AtomicBool>,
    _dir: tempfile::TempDir,
}

fn by(login: &str) -> Option<String> {
    Some(login.to_owned())
}

fn world(remote: &'static str, accounts: &[(&'static str, Access)]) -> World {
    world_with_env_token(remote, accounts, false)
}

fn world_with_env_token(
    remote: &'static str,
    accounts: &[(&'static str, Access)],
    env_token: bool,
) -> World {
    let accounts: Accounts = Arc::new(Mutex::new(accounts.to_vec()));
    let known = Arc::clone(&accounts);
    let env_token = Arc::new(AtomicBool::new(env_token));
    let from_env = Arc::clone(&env_token);
    let has_pull_request = Arc::new(AtomicBool::new(false));
    let listed = Arc::clone(&has_pull_request);
    let (service, runtime, dir) = fake_gh(move |_, invocation| {
        let accounts = known.lock().unwrap().clone();
        let args: Vec<&str> = invocation.args.iter().map(String::as_str).collect();
        let actor = token_of(invocation).map_or(accounts[0].0, |t| t.trim_end_matches("-token"));
        let access = accounts
            .iter()
            .find(|(login, _)| *login == actor)
            .map_or(SignedOut, |(_, access)| *access);
        match (invocation.program.as_str(), args.as_slice()) {
            ("git", ["remote", "-v"]) => ok(&format!("origin\t{remote} (fetch)\n")),
            ("git", ["remote", ..]) => ok(&format!("{remote}\n")),
            ("git", _) => fail(128, "fatal: no upstream configured"),
            ("ssh", ["-G", "--", "github.com-Work" | "gh-acme"]) => {
                ok("user git\nhostname github.com\nport 22\n")
            }
            (_, ["auth", "status"]) => {
                let mut text = "github.com\n".to_owned();
                for (index, (login, access)) in accounts.iter().enumerate() {
                    if *access == SignedOut {
                        text += &format!(
                            "  X Failed to log in to github.com account {login} (keyring)\n"
                        );
                    } else if matches!(access, Unlisted(_)) {
                        text += &format!(
                            "  X Timeout trying to log in to github.com account {login} (keyring)\n"
                        );
                    } else {
                        let source = if from_env.load(Ordering::Relaxed) && index == 0 {
                            "GH_TOKEN"
                        } else {
                            "keyring"
                        };
                        text += &format!(
                            "  \u{2713} Logged in to github.com account {login} ({source})\n"
                        );
                    }
                    text += &format!("  - Active account: {}\n", index == 0);
                }
                ok(&text)
            }
            (_, ["auth", "token", .., login]) => {
                let stored = accounts.iter().any(|(l, a)| l == login && *a != SignedOut);
                if stored {
                    ok(&format!("{login}-token\n"))
                } else {
                    fail(1, "no oauth token")
                }
            }
            (_, ["api", "user", ..]) => ok(&format!("{actor}\n")),
            (_, ["repo", "view", ..]) => match access {
                Role(role) | Unlisted(role) => ok(&format!(
                    r#"{{"nameWithOwner":"acme/app","url":"https://github.com/acme/app","viewerPermission":"{role}"}}"#
                )),
                Hidden => fail(1, NOT_FOUND),
                Fails(error) => fail(1, error),
                SignedOut => fail(1, "HTTP 401: Bad credentials"),
            },
            (_, ["api", path, ..]) if path.contains("/stacks") => {
                fail(1, "HTTP 403: Resource not accessible")
            }
            (_, ["pr", "list", ..]) if listed.load(Ordering::Relaxed) => ok(
                r#"[{"number":7,"headRefName":"topic","headRefOid":"abc","baseRefName":"main","state":"OPEN","title":"T","url":"https://github.com/acme/app/pull/7"}]"#,
            ),
            (_, ["pr", "create", ..]) => ok("https://github.com/acme/app/pull/7\n"),
            (_, ["pr", "view", ..]) => ok(r#"{"number":7,"state":"OPEN"}"#),
            (_, ["workflow" | "pr", ..]) if access == Hidden => fail(1, NOT_FOUND),
            _ => ok("[]"),
        }
    });
    World {
        service,
        runtime,
        accounts,
        env_token,
        has_pull_request,
        _dir: dir,
    }
}

impl World {
    fn call(&self, method: &str, extra: Value) -> Result<Value, String> {
        let mut params = json!({ "projectLocation": wsl_project() });
        for (key, value) in extra.as_object().unwrap() {
            params[key] = value.clone();
        }
        self.service.dispatch(method, &params)
    }

    fn create(&self) -> Result<Value, String> {
        let fields = json!({ "branch": "topic", "baseBranch": "main", "title": "Change" });
        self.call("ghCreatePr", fields)
    }

    fn set(&self, login: &str, access: Access) {
        let mut accounts = self.accounts.lock().unwrap();
        accounts.iter_mut().find(|(l, _)| *l == login).unwrap().1 = access;
    }

    /// Who the commands starting with `args` acted as. `None` is `gh`'s own choice.
    fn actors(&self, args: &[&str]) -> Vec<Option<String>> {
        let calls = self.runtime.calls.lock().unwrap();
        calls
            .iter()
            .filter(|(_, c)| c.program == "gh")
            .filter(|(_, c)| {
                c.args.len() >= args.len() && c.args.iter().zip(args).all(|(a, b)| a == b)
            })
            .map(|(_, c)| token_of(c).map(|t| t.trim_end_matches("-token").to_owned()))
            .collect()
    }

    fn gh_calls(&self) -> usize {
        self.actors(&[]).len()
    }
}

/// The account a fresh host picks, which pull requests and Actions must share.
fn picked(remote: &'static str, accounts: &[(&'static str, Access)]) -> String {
    let login = |method, args: &[&str]| {
        let world = world(remote, accounts);
        world.call(method, json!({})).unwrap();
        world.actors(args).pop().flatten().unwrap()
    };
    let reviews = login(REVIEWS, &["pr", "list"]);
    assert_eq!(login(ACTIONS, &["workflow", "list"]), reviews);
    reviews
}

#[test]
fn a_private_repository_uses_the_only_account_that_sees_it() {
    let accounts = [("me", Hidden), ("work", WRITE)];
    assert_eq!(picked(PLAIN, &accounts), "work");
    // `gh` never names the host of an alias it cannot open.
    assert_eq!(picked("git@gh-acme:acme/app.git", &accounts), "work");
    assert_eq!(picked(PLAIN, &[("me", Hidden), ("work", READ)]), "work");
}

#[test]
fn write_access_comes_before_the_active_account() {
    for role in ["ADMIN", "MAINTAIN", "WRITE"] {
        assert_eq!(picked(PLAIN, &[("me", READ), ("work", Role(role))]), "work");
    }
    // Triage cannot push, and with no writer the active account stays.
    for role in ["READ", "TRIAGE", ""] {
        assert_eq!(picked(PLAIN, &[("me", READ), ("work", Role(role))]), "me");
    }
    assert_eq!(
        picked(PLAIN, &[("me", WRITE), ("work", Role("ADMIN"))]),
        "me"
    );
}

#[test]
fn an_ssh_alias_only_breaks_a_tie_between_writers() {
    const ALIAS: &str = "git@github.com-Work:acme/app.git";
    assert_eq!(picked(ALIAS, &[("me", WRITE), ("work", WRITE)]), "work");
    assert_eq!(picked(ALIAS, &[("me", WRITE), ("work", READ)]), "me");
    assert_eq!(picked(ALIAS, &[("me", READ), ("work", READ)]), "me");
    assert_eq!(picked(ALIAS, &[("me", WRITE), ("other", WRITE)]), "me");
}

#[test]
fn an_alias_names_signed_in_logins_only() {
    let logins = ["bob", "a-bob", "SDSLeon"];
    let named = |alias| login_in_alias(alias, "github.com", logins.into_iter());
    assert_eq!(named("github.com-sdsleon"), Some("SDSLeon"));
    assert_eq!(named("SDSLeon.github.com"), Some("SDSLeon"));
    assert_eq!(named("gh-SDSLeon"), Some("SDSLeon"));
    assert_eq!(named("github.com-a-bob"), Some("a-bob"));
    for alias in ["github.com", "github.com-stranger", "github.com-notbob", ""] {
        assert_eq!(named(alias), None, "{alias}");
    }
    let host = |url| parse_forge_remote(url, "origin").unwrap().host;
    assert_eq!(
        host("git@github.com-SDSLeon:a/b.git"),
        "https://github.com-SDSLeon"
    );
    assert_eq!(host("ssh://git@Alias:22/a/b.git"), "https://Alias");
}

#[test]
fn a_selected_account_without_access_is_an_error_and_not_replaced() {
    let world = world(PLAIN, &[("me", WRITE), ("work", Hidden)]);
    let selected = json!({ "host": "github.com", "login": "work" });
    for (method, extra) in [
        ("forgeListPrs", json!({ "forgeAccount": account("work") })),
        (
            "forgeGetPrForBranch",
            json!({ "forgeAccount": account("work"), "branch": "topic" }),
        ),
        (ACTIONS, json!({ "ghAccount": selected })),
    ] {
        let error = world.call(method, extra).unwrap_err();
        assert!(error.contains("Could not resolve"), "{method}: {error}");
    }
    assert!(world.actors(&["pr"]).is_empty() && world.actors(&["workflow"]).is_empty());
}

#[test]
fn a_signed_out_account_is_passed_over_or_reported() {
    assert_eq!(
        picked(PLAIN, &[("me", READ), ("old", SignedOut), ("work", WRITE)]),
        "work"
    );
    // The active one is not replaced: the user is told to sign in.
    let world = world(PLAIN, &[("old", SignedOut), ("work", WRITE)]);
    let error = world.call("ghListPullRequests", json!({})).unwrap_err();
    assert_eq!(error, GH_UNAUTHENTICATED);
    assert!(!world.actors(&[]).contains(&by("work")));
}

#[test]
fn a_failure_that_says_nothing_about_access_does_not_switch_accounts() {
    for message in [
        "HTTP 502: Bad Gateway",
        "HTTP 403: API rate limit exceeded for user ID 1.",
        "Post \"https://api.github.com/graphql\": dial tcp: i/o timeout",
    ] {
        for method in [REVIEWS, ACTIONS] {
            let world = world(PLAIN, &[("me", Fails(message)), ("work", WRITE)]);
            assert_eq!(world.call(method, json!({})).unwrap_err(), message);
            assert!(!world.actors(&[]).contains(&by("work")));
            // Nor once an account is in use.
            world.set("me", WRITE);
            world.call(method, json!({})).unwrap();
        }
    }
    // Another account's failure leaves the active one in place.
    let failing = Fails("HTTP 502: Bad Gateway");
    assert_eq!(picked(PLAIN, &[("me", READ), ("work", failing)]), "me");
}

#[test]
fn a_write_acts_as_the_account_of_the_lookup() {
    let world = world(PLAIN, &[("me", READ), ("work", WRITE)]);
    world.call(REVIEWS, json!({})).unwrap();
    // Neither an expired answer nor a new role changes who acts next.
    world.service.picker.expire();
    world.service.accounts.clear();
    world.set("me", WRITE);
    world.create().unwrap();
    assert_eq!(world.actors(&["pr", "list"]), [by("work")]);
    assert_eq!(world.actors(&["pr", "create"]), [by("work")]);
    assert_eq!(world.actors(&["pr", "view"]), [by("work")]);
}

#[test]
fn a_refused_write_is_not_retried_as_another_account() {
    let (service, runtime, _dir) = fake_gh(|_, invocation| {
        let args: Vec<&str> = invocation.args.iter().map(String::as_str).collect();
        match args.as_slice() {
            ["repo", "view", ..] => ok(
                r#"{"nameWithOwner":"acme/app","url":"https://github.com/acme/app","viewerPermission":"WRITE"}"#,
            ),
            ["pr", "create", ..] => fail(1, "HTTP 403: Must have push access"),
            _ => two_accounts(invocation),
        }
    });
    let error = service
        .dispatch(
            "ghCreatePr",
            &json!({ "projectLocation": wsl_project(), "branch": "t", "baseBranch": "main", "title": "T" }),
        )
        .unwrap_err();
    assert!(error.contains("push access"), "{error}");
    assert_eq!(pr_calls(&runtime).len(), 1);
}

#[test]
fn losing_access_fails_once_and_then_chooses_again() {
    let world = world(PLAIN, &[("me", READ), ("work", WRITE)]);
    world.call(REVIEWS, json!({})).unwrap();
    world.set("work", Hidden);
    assert!(
        world
            .call(REVIEWS, json!({}))
            .unwrap_err()
            .contains("Could not resolve")
    );
    // The known repository name is briefly cached, so drop it as time would.
    world.service.accounts.clear();
    world.call(REVIEWS, json!({})).unwrap();
    assert_eq!(world.actors(&["pr", "list"]).pop(), Some(by("me")));
}

#[test]
fn an_environment_token_is_never_replaced() {
    let world = world_with_env_token(PLAIN, &[("me", READ), ("work", WRITE)], true);
    world.call(REVIEWS, json!({})).unwrap();
    assert_eq!(world.actors(&["pr", "list"]), [None]);

    let world = world_with_env_token(PLAIN, &[("me", Hidden), ("work", WRITE)], true);
    assert_eq!(world.call(REVIEWS, json!({})).unwrap_err(), NOT_FOUND);
    assert!(!world.actors(&[]).contains(&by("work")));
}

#[test]
fn without_any_access_the_lookup_says_so_and_waits_before_asking_everyone_again() {
    let world = world(PLAIN, &[("me", Hidden), ("work", Hidden)]);
    let error = world.call(REVIEWS, json!({})).unwrap_err();
    assert!(
        error.contains("None of the signed-in GitHub accounts can access acme/app"),
        "{error}"
    );
    assert!(!error.contains("-token"));
    let asked = world.gh_calls();
    assert_eq!(world.call(REVIEWS, json!({})).unwrap_err(), error);
    assert_eq!(world.gh_calls(), asked);
    // Retry asks again at once.
    world.set("work", READ);
    world.call(REVIEWS, json!({ "retry": true })).unwrap();
}

#[test]
fn a_remembered_account_is_not_weighed_against_the_others_again() {
    let world = world(PLAIN, &[("me", READ), ("work", WRITE), ("third", READ)]);
    world.call(REVIEWS, json!({})).unwrap();
    // As if the ten second caches had run out.
    world.service.accounts.clear();
    world.runtime.calls.lock().unwrap().clear();
    world.call(REVIEWS, json!({})).unwrap();
    assert_eq!(world.actors(&["repo", "view"]), [by("work")]);
    assert_eq!(world.actors(&["pr", "list"]), [by("work")]);
    assert!(world.actors(&["auth", "status"]).is_empty());
}

#[test]
fn one_account_costs_one_more_call_than_before_and_only_once() {
    for access in [WRITE, READ] {
        let world = world(PLAIN, &[("me", access)]);
        world.call(REVIEWS, json!({})).unwrap();
        // `repo view`, `api user` and `pr list` as before, plus `auth status`.
        assert_eq!(world.gh_calls(), 4);
        assert_eq!(world.actors(&["auth", "status"]).len(), 1);
        assert_eq!(world.actors(&["pr", "list"]), [None]);
        world.service.accounts.clear();
        world.call(REVIEWS, json!({})).unwrap();
        assert_eq!(world.gh_calls(), 7);
    }
    let world = world(PLAIN, &[("me", Hidden)]);
    assert_eq!(world.call(REVIEWS, json!({})).unwrap_err(), NOT_FOUND);
}

#[test]
fn a_write_follows_the_latest_lookup_and_not_an_older_answer() {
    let world = world(PLAIN, &[("me", READ), ("work", WRITE)]);
    world.call(REVIEWS, json!({})).unwrap();
    // The user then sets a token for this checkout.
    world.service.picker.expire();
    world.service.accounts.clear();
    world.env_token.store(true, Ordering::Relaxed);
    world.call(REVIEWS, json!({})).unwrap();
    world.create().unwrap();
    assert_eq!(world.actors(&["pr", "list"]), [by("work"), None]);
    assert_eq!(world.actors(&["pr", "create"]), [None]);
}

#[test]
fn an_account_switch_is_noticed_when_choosing_again() {
    let world = world(PLAIN, &[("me", READ), ("work", WRITE)]);
    world.call(REVIEWS, json!({})).unwrap();
    // `gh auth switch --user work`.
    world.accounts.lock().unwrap().swap(0, 1);
    world.service.accounts.clear();
    world.call(REVIEWS, json!({ "retry": true })).unwrap();
    assert_eq!(world.actors(&["pr", "list"]), [by("work"), by("work")]);
}

#[test]
fn an_active_account_that_could_not_be_listed_is_not_replaced() {
    let world = world(
        PLAIN,
        &[("me", Unlisted("WRITE")), ("work", WRITE), ("third", WRITE)],
    );
    world.call(REVIEWS, json!({})).unwrap();
    assert_eq!(world.actors(&["pr", "list"]), [None]);
}

#[test]
fn a_stack_merge_keeps_its_account_after_a_step_is_refused() {
    let world = world(PLAIN, &[("me", READ), ("work", WRITE)]);
    world.call(REVIEWS, json!({})).unwrap();
    world.set("me", WRITE);
    world.service.accounts.clear();
    world.runtime.calls.lock().unwrap().clear();
    world.has_pull_request.store(true, Ordering::Relaxed);
    let layers = json!([{ "number": 7, "headBranch": "topic", "headSha": "abc" }]);
    let stack = json!({ "prNumber": 7, "stackNumber": 3, "expectedLayers": layers });
    // GitHub refuses the stack request, so the layers are merged one by one.
    let _ = world.call("forgeMergePrStack", stack);
    assert!(world.actors(&["pr"]).len() > 1);
    assert!(
        world
            .actors(&[])
            .iter()
            .all(|actor| *actor == by("work") || actor.is_none())
    );
    assert!(
        world
            .actors(&["pr"])
            .iter()
            .all(|actor| *actor == by("work"))
    );
}
