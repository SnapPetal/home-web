#!/usr/bin/env python3
"""Print the serving field from a tunnel-serving secret.

The deploy workflow pipes the secret JSON here. An optional first argument
is the secret name used in error text. This script writes only the serving
field to stdout. It does not echo the document.
"""

import json
import sys


def main() -> int:
    label = sys.argv[1] if len(sys.argv) > 1 else "personal-web/tunnel-serving"
    raw = sys.stdin.read()
    try:
        value = json.loads(raw)
    except Exception:
        sys.stderr.write(f"{label} is not JSON\n")
        return 1
    if not isinstance(value, dict):
        sys.stderr.write(f"{label} is not a JSON object\n")
        return 1
    sys.stdout.write(str(value.get("serving", "")).strip().lower())
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
