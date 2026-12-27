"""Package the pending usage rows for the bundled owner from its own collector list."""
import json
from pathlib import Path
import re
import subprocess


def stage(repo: Path, destination: Path) -> None:
    table = repo / "native/hostd/src/native_supervisor/usage/collectors/mod.rs"
    text = table.read_text(encoding="utf-8").split("pub const BUILTIN_COLLECTORS:", 1)[1]
    declared = text.split("\n];", 1)[0]
    ids = re.findall(r'^\s*id:\s*"([\w.-]+)",', declared, re.MULTILINE)
    if not ids or len(ids) != len(set(ids)) or declared.count("CollectorSpec {") != len(ids):
        raise ValueError("Check the native supervisor collector declarations")
    program = """
        import {allUsageProviderDescriptors} from './packages/agents-usage/src/providers.ts';
        console.log(JSON.stringify(allUsageProviderDescriptors().map(({id,label})=>[id,label])));
    """
    labels = dict(json.loads(subprocess.check_output(
        ["node", "--input-type=module", "-e", program], cwd=repo, text=True)))
    rows = [{"id": key, "label": labels.get(key, key)} for key in ids]
    (destination / "usage-catalog.json").write_text(json.dumps(rows, separators=(",", ":")), encoding="utf-8")
