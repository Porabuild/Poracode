use serde_json::json;

use super::*;

fn found(command: &str) -> Vec<(&'static str, Option<String>)> {
    classify_command(command)
        .into_iter()
        .map(|found| (found.action, found.branch))
        .collect()
}

#[test]
fn commands_that_change_a_source_host_are_recognized() {
    let cases: &[(&str, &[(&str, &str)])] = &[
        ("git push", &[("push", "")]),
        ("git push -u origin HEAD", &[("push", "")]),
        ("git -C ../wt push", &[("push", "")]),
        ("GIT_TRACE=1 git push", &[("push", "")]),
        ("env GIT_TRACE=1 git push", &[("push", "")]),
        ("git push --dry-run", &[]),
        ("git push -n", &[]),
        ("git pull", &[]),
        ("git commit -m \"git push\"", &[]),
        ("echo gh pr create", &[]),
        ("echo \"git push\"", &[]),
        (
            "git add -A && git commit -m x && git push && gh pr create --fill",
            &[("push", ""), ("create", "")],
        ),
        (
            "gh pr create --title \"Fix\" --body \"a && b\" --head feat/x",
            &[("create", "feat/x")],
        ),
        ("gh pr create --head octo:feat/y", &[("create", "feat/y")]),
        ("C:\\Tools\\gh.exe pr create", &[("create", "")]),
        (
            "C:\\Program\\ Files\\Git\\cmd\\git.exe push",
            &[("push", "")],
        ),
        ("git push \\\n  origin HEAD", &[("push", "")]),
        ("gh pr merge 7 \\\n --squash", &[("merge", "")]),
        ("gh pr merge 179 --squash --auto", &[("auto-merge", "")]),
        ("gh pr merge feat-x", &[("merge", "feat-x")]),
        (
            "gh pr merge https://github.com/o/r/pull/42",
            &[("merge", "")],
        ),
        ("gh pr merge 5 --disable-auto", &[("update", "")]),
        ("gh -R o/r pr close 5", &[("close", "")]),
        ("gh pr ready --undo", &[("draft", "")]),
        ("gh pr view 5", &[]),
        ("gh pr list", &[]),
        ("gh pr create --help", &[]),
        (
            "/bin/bash -lc \"cd /w && git push origin HEAD\"",
            &[("push", "")],
        ),
        ("bash -lc \"git push --dry-run\"", &[]),
        ("pwsh -Command \"gh pr create --fill\"", &[("create", "")]),
        ("cmd /c gh pr merge 3", &[("merge", "")]),
        ("cmd /k gh pr create --fill", &[("create", "")]),
        (
            "\"C:\\Program Files\\GitHub CLI\\gh.exe\" pr create",
            &[("create", "")],
        ),
        ("glab mr create -s feat --fill", &[("create", "feat")]),
        ("glab mr merge !12", &[("merge", "")]),
        ("glab mr update 3 --draft", &[("draft", "")]),
        ("glab mr note 3 -m \"hi\"", &[("comment", "")]),
        ("glab mr view 3", &[]),
        ("tea pr create --head feat", &[("create", "feat")]),
        ("tea pulls merge 7", &[("merge", "")]),
        ("tea pulls approve 4", &[("review", "")]),
        ("tea pr", &[]),
        ("fj pr merge 9", &[("merge", "")]),
        ("berg pull create", &[("create", "")]),
        ("az repos pr create -s feat -t main", &[("create", "feat")]),
        ("az repos pr update --status completed", &[("merge", "")]),
        ("az repos pr update --draft false", &[("ready", "")]),
        ("az repos pr set-vote --vote approve", &[("review", "")]),
        ("az repos pr reviewer add", &[("update", "")]),
        ("az repos pr list", &[]),
        ("cat > notes.md <<'EOF'\ngh pr create --fill\nEOF", &[]),
        ("cat <<-EOF\n\tgit push\n\tEOF\ngit push", &[("push", "")]),
        ("cat > f <<EOF && git push\nbody\nEOF", &[("push", "")]),
        ("git push <<< input", &[("push", "")]),
        ("# cat <<EOF\ngit push", &[("push", "")]),
        ("git push # gh pr create", &[("push", "")]),
        ("echo a#b && git push", &[("push", "")]),
        ("x=$((1<<20))\ngh pr create --fill", &[("create", "")]),
        ("((x=1<<2)); git push", &[("push", "")]),
        (
            "cat <<\\EOF\nbody gh pr create\nEOF\ngit push",
            &[("push", "")],
        ),
        (
            "cat <<E\"OF\"\ngh pr create\nEOF\ngit push",
            &[("push", "")],
        ),
        (
            "cat <<EOF\r\ngh pr create\r\nEOF\r\ngit push",
            &[("push", "")],
        ),
    ];
    for (command, expected) in cases {
        let expected: Vec<_> = expected
            .iter()
            .map(|(action, branch)| (*action, (!branch.is_empty()).then(|| (*branch).to_owned())))
            .collect();
        assert_eq!(found(command), expected, "{command:?}");
    }
}

#[test]
fn endlessly_nested_shells_are_not_followed() {
    assert!(found(&"cmd /c ".repeat(20_000)).is_empty());
}

#[test]
fn forge_tool_calls_are_recognized_by_name() {
    let call = |name: &str, args| {
        classify_tool_call(name, &args).map(|found| (found.action, found.branch))
    };
    let feat = Some("feat".to_owned());
    assert_eq!(
        call(
            "mcp__github__create_pull_request",
            json!({"head": "me:feat"})
        ),
        Some(("create", feat.clone()))
    );
    assert_eq!(
        call(
            "mcp__gitlab__create_merge_request",
            json!({"merge_request_iid": "8", "source_branch": "me:feat"})
        ),
        Some(("create", feat))
    );
    assert_eq!(
        call("mcp__github__create_pull_request", json!({})),
        Some(("create", None))
    );
    assert_eq!(
        call("github.merge_pull_request", json!({"pullNumber": 5})),
        Some(("merge", None))
    );
    assert_eq!(
        call("gitlab/create_merge_request", Value::Null),
        Some(("create", None))
    );
    assert_eq!(call("mcp__github__get_pull_request", Value::Null), None);
    assert_eq!(call("gh_create_pr", Value::Null), None);
}
