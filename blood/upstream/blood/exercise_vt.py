#!/usr/bin/env python3
"""Prove the two VT gaps on the locked sources and exercise both proposals."""
from pathlib import Path
import tempfile,sys,shutil,os,subprocess
here=Path(__file__).resolve().parent
scripts=here.parent.parent/"scripts"
if not (scripts/"build.py").is_file():scripts=Path("blood/scripts").resolve()
sys.path.insert(0,str(scripts))
import build
source=build.package("vt")
db=Path(os.environ["BLOOD_DB"]).resolve()
if db.is_relative_to(build.REPO):
    sys.exit("Use a compiler database outside the worktree")
with tempfile.TemporaryDirectory(dir=build.REPO/"tmp",prefix="vt-guard-") as tmp, tempfile.TemporaryDirectory(dir=db.parent,prefix="vt-guard-") as store:
    root=Path(tmp)
    target=root/"pkg/vt"
    # Isolate our three new guards from the upstream package's unrelated
    # environment-dependent integration tests. Production sources are intact.
    shutil.copytree(source,target,ignore=shutil.ignore_patterns("*_tests.blood","package.blood"))
    if any(p.is_symlink() for p in root.rglob('*')):raise ValueError("Unexpected symlink")
    (target/"package.blood").write_text('''Package {
    name: "vt"
    src: "."
    deps: [Dep {name:"ui.tokens",source:.Blood}]
    caps: []
}
''')
    (root/"workspace.blood").write_text('Workspace { toolchain: "0.0.25", members:["pkg/vt"] }\n')
    for name in ("decxcpr","window-titles"):
        shutil.copyfile(here/("vt-"+name+".blood"),target/("guard_"+name.replace("-","_")+"_tests.blood"))
    env=dict(os.environ,BLOOD_DB=store,BLOOD_THREADS='2',BLOOD_JOBS='2')
    def execute(*args,check=True):
        return subprocess.run(args,cwd=root,env=env,check=check)
    execute("blood","pkg","lock","--offline")
    execute("blood","pkg","fetch","--offline","--frozen")
    execute("blood","load",".","--all-errors")
    execute("blood","check","--all-errors")
    original=subprocess.run(["blood","test","--guard"],cwd=root,env=env,capture_output=True,text=True)
    details=original.stdout+original.stderr
    print(details,flush=True)
    if original.returncode==0 or "failed=3" not in details or "assert failed" not in details:
        sys.exit("Expected three assertions on the released code")
    for patch in ("022-vt-decxcpr.patch","023-vt-window-titles.patch"):
        execute("git","apply","--whitespace=error",str(here/patch))
    execute("blood","load",".","--all-errors")
    execute("blood","check","--all-errors")
    execute("blood","test","--guard")
