"""Assert explicit workflow deploy/preflight lists cover every synthesized CDK stack."""
import argparse
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2]


def workflow_stacks(workflow):
    # Match the full multi-line service deploy, not exclusive bootstrap deploys.
    match = re.search(r"pnpm cdk deploy --require-approval never \\\n((?:.*\\\n)*[^\n]*)", workflow)
    if not match:
        raise ValueError("Cannot locate the full CDK deployment list")
    deployed = re.findall(r"^\s+([a-z0-9-]+-stack)\s*\\?\s*$", match[1], re.MULTILINE)
    preflight = re.search(r"for stack in ([a-z0-9 -]+); do\s*\n\s*python3 deployment/wait_stack.py", workflow)
    if not preflight:
        raise ValueError("Cannot locate the stack preflight list")
    return deployed, preflight[1].split()


def check(assembly, workflow, manual=None):
    if manual is None:
        manual = json.loads((Path(__file__).with_name("manual-stacks.json")).read_text())
    if not isinstance(manual, dict) or any(not isinstance(reason, str) or not reason.strip() for reason in manual.values()):
        raise ValueError("Manual stacks must have explicit review reasons")
    stacks = {name for name, artifact in assembly["artifacts"].items()
              if artifact["type"] == "aws:cloudformation:stack"}
    if not stacks:
        raise ValueError("Assembly contains no stacks")
    deployed, preflight = workflow_stacks(workflow)
    if len(deployed) != len(set(deployed)) or len(preflight) != len(set(preflight)):
        raise ValueError("Duplicate stack in deployment or preflight list")
    if set(manual) & set(deployed):
        raise ValueError("A manual stack must not be automatically deployed")
    # CDK also deploys transitive dependencies unless --exclusively is set.
    # An explicit exclusion must not sneak back in through another stack.
    pending = list(deployed)
    visited = set()
    while pending:
        artifact_id = pending.pop()
        if artifact_id in visited:
            continue
        visited.add(artifact_id)
        if artifact_id in manual:
            raise ValueError(f"Manual stack is an automatic deployment dependency: {artifact_id}")
        pending.extend(assembly["artifacts"].get(artifact_id, {}).get("dependencies", []))
    if not set(manual) <= stacks:
        raise ValueError("Manual stack exclusions contain unknown stacks")
    covered = set(deployed) | set(manual)
    if covered != stacks:
        raise ValueError(f"Deploy coverage mismatch: missing={sorted(stacks - covered)}, "
                         f"unexpected={sorted(covered - stacks)}")
    if set(preflight) != stacks | {"nextcloud-monitoring-stack"}:
        raise ValueError("Preflight must cover all CDK stacks plus retired nextcloud-monitoring-stack")
    return len(stacks)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("assembly", type=Path)
    args = parser.parse_args()
    try:
        count = check(json.loads(args.assembly.read_text()), (ROOT / ".github/workflows/deploy.yml").read_text())
        print(f"All {count} synthesized stacks accounted for by deploy/manual inventory and preflight")
    except (ValueError, KeyError, OSError) as error:
        parser.exit(1, f"{error}\n")
