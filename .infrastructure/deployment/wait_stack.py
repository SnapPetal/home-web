"""Read-only CloudFormation preflight. Never treat an API error as absence."""
import argparse
import re
import subprocess
import time

READY = {"CREATE_COMPLETE", "UPDATE_COMPLETE", "IMPORT_COMPLETE"}
WAITING = {
    "CREATE_IN_PROGRESS", "UPDATE_IN_PROGRESS", "UPDATE_COMPLETE_CLEANUP_IN_PROGRESS",
    "ROLLBACK_IN_PROGRESS", "UPDATE_ROLLBACK_IN_PROGRESS",
    "UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS", "DELETE_IN_PROGRESS",
    "IMPORT_IN_PROGRESS", "IMPORT_ROLLBACK_IN_PROGRESS",
}


def status(stack):
    result = subprocess.run(
        ["aws", "cloudformation", "describe-stacks", "--stack-name", stack,
         "--query", "Stacks[0].StackStatus", "--output", "text", "--no-cli-pager",
         "--cli-connect-timeout", "10", "--cli-read-timeout", "30"],
        capture_output=True, text=True, timeout=60,
    )
    if result.returncode:
        # Match this exact stack's CloudFormation ValidationError, not any
        # generic NotFound string, authorization error, or network failure.
        missing = rf"\(ValidationError\).*Stack with id {re.escape(stack)} does not exist"
        if re.search(missing, result.stderr):
            return "ABSENT"
        raise RuntimeError(f"Cannot read {stack}: {result.stderr.strip()}")
    value = result.stdout.strip()
    if not value:
        raise RuntimeError(f"Empty CloudFormation status for {stack}")
    return value


def wait_stack(stack, timeout=1800, poll=15, read=status, sleep=time.sleep, clock=time.monotonic):
    deadline = clock() + timeout
    while True:
        value = read(stack)
        print(f"{stack}: {value}", flush=True)
        if value == "ABSENT" or value in READY:
            return
        # Preserve the existing, separately reviewed OnlyOffice recovery path.
        # This helper never deletes a stack or changes termination protection.
        if stack == "onlyoffice-stack" and value == "ROLLBACK_COMPLETE":
            return
        if value not in WAITING:
            raise RuntimeError(f"Refusing deployment: {stack} is {value}; investigate stack events")
        if clock() >= deadline:
            raise RuntimeError(f"Timed out waiting for {stack} ({value})")
        sleep(min(poll, max(0, deadline - clock())))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stack")
    args = parser.parse_args()
    try:
        wait_stack(args.stack)
    except (RuntimeError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f"{error}\n")
