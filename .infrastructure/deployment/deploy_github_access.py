"""Validate imported github-deploy-access stacks; routine deployment is blocked.

The assembly checker currently requires every gate to be blocked and
ready.json to be empty. Enabling role updates requires a separately reviewed
change to those safeguards. A missing stack is an import, not a create.
"""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import check_github_access_assembly as assembly  # noqa: E402


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: deploy_github_access.py CDK_OUT", file=sys.stderr)
        return 2
    assembly.check(Path(argv[1]))
    print("GitHub deploy access synthesized. No stack is open for deploy.")
    print("Use manage_github_access.py for individually reviewed access changes.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
