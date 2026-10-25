#!/usr/bin/env python3
"""Print the serving field from personal-web/tunnel-serving.

The deploy workflow pipes the secret JSON here. This script writes only
that field to stdout. It does not echo the document.
"""

import json
import sys


def main() -> int:
    raw = sys.stdin.read()
    try:
        value = json.loads(raw)
    except Exception:
        sys.stderr.write("personal-web/tunnel-serving is not JSON\n")
        return 1
    if not isinstance(value, dict):
        sys.stderr.write(
            "personal-web/tunnel-serving is not a JSON object\n"
        )
        return 1
    sys.stdout.write(str(value.get("serving", "")).strip().lower())
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
