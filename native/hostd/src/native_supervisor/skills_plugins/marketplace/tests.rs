use std::sync::Arc;

use super::*;
use crate::events::EventBus;
use crate::native_supervisor::skills_plugins::SkillsPluginsService;

/// Answers only the URLs a test lists and records what was asked for.
#[derive(Default)]
struct FakeFetch {
    responses: Mutex<HashMap<String, (u16, Vec<u8>)>>,
    requests: Mutex<Vec<String>>,
}

impl FakeFetch {
    fn respond(&self, url: &str, body: impl Into<Vec<u8>>) {
        self.responses
            .lock()
            .unwrap()
            .insert(url.to_owned(), (200, body.into()));
    }
}

impl Fetch for FakeFetch {
    fn fetch(&self, url: &str, _: &[(&str, &str)], limit: u64) -> Result<(u16, Vec<u8>), String> {
        self.requests.lock().unwrap().push(url.to_owned());
        let response = self.responses.lock().unwrap().get(url).cloned();
        let (status, body) = response.unwrap_or((404, Vec::new()));
        if body.len() as u64 > limit {
            return Err("The response is too large.".to_owned());
        }
        Ok((status, body))
    }
}

const PAGE: &str = r#"<script>self.__next_f.push([1,"
{\"source\":\"acme/tools\",\"skillId\":\"review\",\"name\":\"review\",\"installs\":12,\"weeklyInstalls\":[9,1],\"isOfficial\":true}
{\"source\":\"acme/tools\",\"skillId\":\"review\",\"name\":\"review\",\"installs\":12,\"weeklyInstalls\":[9,1]}
{\"source\":\"other/repo\",\"skillId\":\"deploy\",\"name\":\"deploy\",\"installs\":3,\"weeklyInstalls\":[1,5]}
{\"source\":\"../..\",\"skillId\":\"escape\",\"name\":\"escape\",\"installs\":1,\"weeklyInstalls\":[]}
{\"source\":\"acme/tools\",\"skillId\":\"con\",\"name\":\"con\",\"installs\":1,\"weeklyInstalls\":[]}
"])</script>"#;

const REPO: &str = "https://api.github.com/repos/acme/tools";
const TREE: &str = "https://api.github.com/repos/acme/tools/git/trees/main?recursive=1";
const RAW: &str = "https://raw.githubusercontent.com/acme/tools/main/";
const SKILL: &str = "---\nname: review\ndescription: Review changes\n---\nBody\n";

struct Host {
    dir: tempfile::TempDir,
    http: Arc<FakeFetch>,
    service: SkillsPluginsService,
}

fn host(files: &[(&str, &str, &str)]) -> Host {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(FakeFetch::default());
    http.respond("https://www.skills.sh/", PAGE);
    http.respond(REPO, json!({"default_branch": "main"}).to_string());
    let tree: Vec<Value> = files
        .iter()
        .map(|(path, mode, body)| {
            http.respond(&format!("{RAW}{path}"), *body);
            json!({"path": path, "type": "blob", "mode": mode, "size": body.len()})
        })
        .collect();
    http.respond(TREE, json!({"truncated": false, "tree": tree}).to_string());
    let mut service = SkillsPluginsService::new(dir.path().join("data"), Arc::new(EventBus::new()));
    service.http = http.clone();
    Host { dir, http, service }
}

impl Host {
    fn install(&self, id: &str, replace: bool) -> Result<Value, String> {
        self.service
            .dispatch("listSkillMarketplace", &json!({"marketplace": "skills-sh"}))?;
        self.service.dispatch(
            "installMarketplaceSkill",
            &json!({
                "marketplace": "skills-sh",
                "marketplaceSkillId": id,
                "destinationScope": "global",
                "availability": "poracode",
                "replace": replace,
            }),
        )
    }

    fn skills_root(&self) -> std::path::PathBuf {
        self.dir.path().join("data").join("skills")
    }

    /// Nothing was installed and no staging folder was left behind.
    fn assert_untouched(&self) {
        let left: Vec<_> = fs::read_dir(self.skills_root())
            .map(|entries| entries.map(|e| e.unwrap().file_name()).collect())
            .unwrap_or_default();
        assert!(left.is_empty(), "{left:?}");
    }
}

#[test]
fn skills_sh_listing_is_parsed_from_the_page_filtered_and_sorted() {
    let host = host(&[]);
    let list = |params: Value| {
        host.service
            .dispatch("listSkillMarketplace", &params)
            .unwrap()
    };
    let all = list(json!({"marketplace": "skills-sh"}));
    assert_eq!(all["total"], 4);
    assert_eq!(
        all["skills"][0],
        json!({
            "id": "acme/tools/review", "marketplace": "skills-sh", "source": "acme/tools",
            "skillId": "review", "name": "review", "installs": 12, "weeklyInstalls": [9, 1],
            "official": true, "rank": 1,
        })
    );
    let found = list(json!({"marketplace": "skills-sh", "query": "DEPLOY"}));
    assert_eq!(found["total"], 1);
    assert_eq!(found["skills"][0]["id"], "other/repo/deploy");
    let recent = list(json!({"marketplace": "skills-sh", "sort": "recent"}));
    assert_eq!(recent["skills"][0]["id"], "other/repo/deploy");
}

#[test]
fn an_empty_or_failing_listing_is_an_error_instead_of_an_empty_catalog() {
    let host = host(&[]);
    host.http.respond("https://www.skills.sh/", "<html></html>");
    let list = |marketplace: &str| {
        host.service
            .dispatch("listSkillMarketplace", &json!({"marketplace": marketplace}))
    };
    assert_eq!(
        list("skills-sh").unwrap_err(),
        "Skills.sh returned no usable skills."
    );
    assert_eq!(
        list("skills-directory").unwrap_err(),
        "Skills Directory returned HTTP 404."
    );
}

#[test]
fn the_skills_directory_keeps_only_installable_entries() {
    let host = host(&[]);
    let item = |slug: &str, repository: &str| json!({"slug": slug, "name": slug, "repository": repository, "stars": 4, "verified": true});
    host.http.respond(
        "https://www.skillsdirectory.com/api/registry?q=rev&limit=100&sort=stars",
        json!({
            "skills": [
                item("Acme-review", "acme/tools"),
                item("../x", "acme/tools"),
                item("evil", "acme/tools/../.."),
            ],
            "pagination": {"total": 40},
        })
        .to_string(),
    );
    let result = host
        .service
        .dispatch(
            "listSkillMarketplace",
            &json!({"marketplace": "skills-directory", "query": "rev"}),
        )
        .unwrap();
    assert_eq!(result["total"], 40);
    assert_eq!(
        result["skills"],
        json!([{
            "id": "Acme-review", "marketplace": "skills-directory", "name": "Acme-review",
            "source": "acme/tools", "sourceUrl": "https://github.com/acme/tools",
            "skillId": "review", "official": true, "rank": 1, "stars": 4,
        }])
    );
}

#[test]
fn install_downloads_the_whole_skill_folder_and_records_its_source() {
    let host = host(&[
        ("skills/review/SKILL.md", "100644", SKILL),
        ("skills/review/scripts/run.sh", "100755", "echo"),
        ("skills/review-other/SKILL.md", "100644", "no"),
    ]);
    let installed = host.install("acme/tools/review", false).unwrap();
    let folder = host.skills_root().join("review");
    assert_eq!(installed["installed"], folder.to_string_lossy().as_ref());
    assert_eq!(fs::read_to_string(folder.join("SKILL.md")).unwrap(), SKILL);
    assert_eq!(
        fs::read_to_string(folder.join("scripts/run.sh")).unwrap(),
        "echo"
    );
    let record: Value =
        serde_json::from_slice(&fs::read(folder.join(manifest::MANIFEST_FILE)).unwrap()).unwrap();
    assert_eq!(
        record,
        json!({
            "version": 1,
            "mode": "copy",
            "sourcePath": "https://github.com/acme/tools/tree/main/skills/review",
            "sourceHash": compute_skill_digest(&folder).unwrap(),
        })
    );

    assert!(
        host.install("acme/tools/review", false)
            .unwrap_err()
            .starts_with("Destination skill already exists")
    );
    fs::write(folder.join("stale"), "").unwrap();
    host.install("acme/tools/review", true).unwrap();
    assert!(!folder.join("stale").exists());
}

#[test]
fn install_refuses_anything_that_could_leave_the_skill_folder() {
    let too_big = "x".repeat(MAX_FILE_BYTES as usize + 1);
    for (path, mode, body) in [
        ("skills/review/../../escape", "100644", "x"),
        ("skills/review/..\\escape", "100644", "x"),
        ("skills/review/C:/escape", "100644", "x"),
        ("skills/review//escape", "100644", "x"),
        ("skills/review/CON.txt", "100644", "x"),
        ("skills/review/dot./x", "100644", "x"),
        ("skills/review/skill.md", "100644", "x"),
        ("skills/review/link", "120000", "../../.ssh"),
        ("skills/review/big", "100644", too_big.as_str()),
    ] {
        let host = host(&[
            ("skills/review/SKILL.md", "100644", SKILL),
            (path, mode, body),
        ]);
        assert!(
            host.install("acme/tools/review", false).is_err(),
            "{path} was accepted"
        );
        host.assert_untouched();
        assert!(!host.dir.path().join("data/escape").exists());
    }
}

#[test]
fn install_refuses_reserved_names_foreign_sources_and_invalid_skills() {
    let host = host(&[("skills/review/SKILL.md", "100644", "no frontmatter")]);
    assert_eq!(
        host.install("acme/tools/con", false).unwrap_err(),
        "The marketplace skill has no usable name."
    );
    assert_eq!(
        host.install("../../escape", false).unwrap_err(),
        "Only GitHub marketplace skills can be installed."
    );
    assert_eq!(
        host.install("acme/tools/review", false).unwrap_err(),
        "Cannot install an invalid skill (missing-frontmatter)."
    );
    host.assert_untouched();
    assert!(
        !host
            .http
            .requests
            .lock()
            .unwrap()
            .iter()
            .any(|url| url.contains(".."))
    );
}

#[test]
fn install_refuses_too_many_files_and_an_ambiguous_folder() {
    let names: Vec<String> = (0..MAX_FILES)
        .map(|index| format!("skills/review/{index}"))
        .collect();
    let mut files = vec![("skills/review/SKILL.md", "100644", SKILL)];
    files.extend(names.iter().map(|name| (name.as_str(), "100644", "x")));
    let many = host(&files);
    assert_eq!(
        many.install("acme/tools/review", false).unwrap_err(),
        "The marketplace skill contains too many files."
    );
    many.assert_untouched();

    let twice = host(&[
        ("skills/review/SKILL.md", "100644", SKILL),
        ("other/review/SKILL.md", "100644", SKILL),
    ]);
    assert!(twice.install("acme/tools/review", false).is_err());
    twice.assert_untouched();
}
