"""Validate imported github-deploy-access stacks; routine deployment is blocked.

The assembly checker currently requires every gate to be blocked and
ready.json to be empty. Enabling role updates requires a separately reviewed
change to those safeguards. A missing stack is an import, not a create.
"""
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import check_github_access_assembly as assembly  # noqa: E402


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: deploy_github_access.py CDK_OUT", file=sys.stderr)
        return 2
    out = Path(argv[1])
    assembly.check(out)
    ready = json.loads((ROOT / "github-deploy-access" / "ready.json").read_text())["deploy"]
    if not isinstance(ready, list) or any(not isinstance(name, str) for name in ready):
        print("ready.json deploy list is malformed", file=sys.stderr)
        return 1
    manifest = json.loads((out / "manifest.json").read_text())
    stack_names = sorted(
        key
        for key, value in manifest["artifacts"].items()
        if value["type"] == "aws:cloudformation:stack"
    )
    blocked = []
    for name in stack_names:
        template = json.loads((out / f"{name}.template.json").read_text())
        gate = template["Outputs"]["AdoptionGate"]["Value"]
        if gate != "open":
            blocked.append(name)
            if name in ready:
                print(f"{name} is still AdoptionGate=blocked. Finish ADOPTION.md before listing it in ready.json.", file=sys.stderr)
                return 1
    if ready == []:
        print("GitHub deploy access synthesized. No stack is open for deploy.")
        print("Blocked pending reviewed updates: " + ", ".join(blocked))
        return 0
    for name in ready:
        if name not in stack_names:
            print(f"{name} is not a github-deploy-access stack", file=sys.stderr)
            return 1
        status = subprocess.run(
            [
                "aws", "cloudformation", "describe-stacks",
                "--stack-name", name,
                "--query", "Stacks[0].StackStatus",
                "--output", "text",
            ],
            text=True,
            capture_output=True,
        )
        if status.returncode != 0:
            print(status.stderr.strip(), file=sys.stderr)
            print(f"{name} is not an existing stack. Import it. This script does not create roles.", file=sys.stderr)
            return 1
        deploy = subprocess.run(
            [
                "pnpm", "cdk", "deploy",
                "--app", str(out),
                name,
                "--exclusively",
                "--require-approval", "never",
            ],
            cwd=ROOT,
        )
        if deploy.returncode != 0:
            return deploy.returncode
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
