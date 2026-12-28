//! Runs the unmodified service modules of the CLI with scripted answers of
//! the service manager. Every input line is one step, its fields split by tabs.
#![allow(dead_code)]
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::BufRead;
use std::path::{Path, PathBuf};

#[path = "../../../native/poracode-cli/src/macos_service/job.rs"]
mod job;
#[path = "../../../native/poracode-cli/src/service_files.rs"]
mod service_files;
#[path = "../../../native/poracode-cli/src/service_native.rs"]
mod service_native;

mod backup {
    pub(crate) fn hex_digest(digest: impl AsRef<[u8]>) -> String {
        digest.as_ref().iter().map(|byte| format!("{byte:02x}")).collect()
    }
}
mod resolve {
    pub fn release_root() -> Option<std::path::PathBuf> {
        None
    }
}
mod status {
    #[derive(PartialEq)]
    pub enum OwnerState {
        Stopped,
    }
    pub struct Owner {
        pub owner: OwnerState,
    }
    pub fn inspect(_: &std::path::Path) -> Owner {
        Owner { owner: OwnerState::Stopped }
    }
}
mod standalone {
    use std::path::{Path, PathBuf};
    pub(crate) struct PrefixLock;
    impl PrefixLock {
        pub(crate) fn acquire(_: &Path, _: &str) -> Result<Self, String> {
            Ok(Self)
        }
    }
    pub(crate) fn canonical_install_path(path: &Path) -> Result<PathBuf, String> {
        std::fs::canonicalize(path).map_err(|error| error.to_string())
    }
    pub(crate) fn registration_present(path: &Path) -> Result<bool, String> {
        Ok(std::fs::symlink_metadata(path).is_ok())
    }
    pub(crate) fn wait_for_retirement(pid: u32, _: std::time::Duration) -> Result<(), String> {
        println!("  retired {pid}");
        Ok(())
    }
}

#[derive(Default)]
struct Script {
    replies: RefCell<BTreeMap<String, Vec<String>>>,
}

impl service_native::Manager for &Script {
    fn run(&self, arguments: &[&str]) -> Result<String, String> {
        println!("  {}", arguments.join(" "));
        let key = match arguments {
            ["show", _, "--property=ActiveState,MainPID"] => "state",
            ["show", ..] => "loaded",
            other => other[0],
        };
        let mut replies = self.replies.borrow_mut();
        let Some(list) = replies.get_mut(key) else {
            return Ok(String::new());
        };
        // The last answer stays.
        let reply = if list.len() > 1 { list.remove(0) } else { list[0].clone() };
        match reply.strip_prefix('!') {
            Some(error) => Err(error.to_owned()),
            None => Ok(reply.replace('|', "\n")),
        }
    }
}

fn host(text: &str) -> String {
    url::Url::parse(&format!("wss://{text}/"))
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .unwrap_or_else(|| "-".into())
}

fn show<T>(result: Result<T, String>) {
    match result {
        Ok(_) => println!("= ok"),
        Err(error) => println!("= {error}"),
    }
}

fn main() {
    let script = Script::default();
    let (mut root, mut executable, mut definitions) = (PathBuf::new(), PathBuf::new(), PathBuf::new());
    let mut agent = None;
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        println!("> {line}");
        let step: Vec<&str> = line.split('\t').collect();
        let service = || service_native::Service::new(&root, &executable, &definitions, &script);
        match step[..] {
            ["unit", a, b, c] => (root, executable, definitions) = (a.into(), b.into(), c.into()),
            ["reply", key, ref values @ ..] => {
                let values = values.iter().map(|value| (*value).to_owned()).collect();
                script.replies.borrow_mut().insert(key.to_owned(), values);
            }
            ["install"] => show(service().install()),
            ["start"] => show(service().start()),
            ["owner", pid, belongs] => show(service().qualify_owner(pid.parse().unwrap(), |_, _| belongs == "yes")),
            ["restart", pid, retires] => show(service().restart(
                pid.parse().unwrap(),
                |_, _| true,
                || {
                    println!("  shutdown");
                    if retires == "yes" { Ok(()) } else { Err("refused".into()) }
                },
                |id, _| {
                    // The wait itself is private to its module and has unit tests on both sides.
                    println!("  waited {id}");
                    Ok(())
                },
            )),
            ["uninstall", stopped] => show(service().uninstall(stopped == "yes")),
            ["root", prefix] => match service_native::registered_root(Path::new(prefix)) {
                Ok(root) => println!("= {}", root.display()),
                Err(error) => println!("= {error}"),
            },
            ["job", a, b, c, uid, nonce] => match job::Job::new(Path::new(a), Path::new(b), Path::new(c), uid.parse().unwrap(), nonce) {
                Ok(job) => {
                    println!("= {}\n{}{:?}", job.label, job.plist, job.arguments);
                    agent = Some(job);
                }
                Err(error) => println!("= {error}"),
            },
            ["loaded", answer] => match (&agent, serde_json::from_str(answer)) {
                (Some(job), Ok(value)) => println!("= {:?}", job.loaded(&value)),
                _ => println!("= no job"),
            },
            ["domain", ref texts @ ..] => {
                for text in texts {
                    println!("{text}={}", host(text));
                }
            }
            // Every character in this place of a name. Runs of refusals take one line.
            ["characters", before, after] => {
                let mut refused = 0u32;
                for c in '\0'..=char::MAX {
                    match host(&format!("{before}{c}{after}")).as_str() {
                        "-" => refused += 1,
                        found => {
                            println!("{:x}={found} {refused}", u32::from(c));
                            refused = 0;
                        }
                    }
                }
                println!("{refused}");
            }
            _ => panic!("unknown step {line}"),
        }
    }
}
