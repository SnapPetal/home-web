"""Compare a downloaded IAM document to a committed JSON document. No AWS calls."""
import json
import sys
from pathlib import Path


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def document(path: Path):
    payload = json.loads(path.read_text())
    if isinstance(payload, dict) and "PolicyDocument" in payload:
        payload = payload["PolicyDocument"]
    if isinstance(payload, dict) and "Statement" in payload and "role_name" in payload:
        raise SystemExit(f"{path} is a statement patch, not a role policy")
    return payload


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        print("usage: diff_iam_document.py DOWNLOADED.json COMMITTED.json", file=sys.stderr)
        return 2
    left = document(Path(argv[1]))
    right = document(Path(argv[2]))
    if canonical(left) != canonical(right):
        print("IAM document does not match the committed file", file=sys.stderr)
        return 1
    print("IAM document matches")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
