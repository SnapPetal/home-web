"""Prepare and execute reviewed updates to imported GitHub access stacks."""
import argparse
import difflib
import json
import subprocess
import sys
import time
import uuid
from pathlib import Path

import check_github_access_assembly as assembly

ACCOUNT = "664759038511"
REGION = "us-east-1"
STACKS = {
    "home-web-entry-stack": ("Role", "AWS::IAM::Role", "GitHubActionsHomeWebProdDeploy"),
    "personal-web-entry-stack": ("Role", "AWS::IAM::Role", "GitHubActionsPersonalWebProdDeploy"),
    "faith-home-entry-stack": ("Role", "AWS::IAM::Role", "GitHubActionsFaithHomeWebProdDeploy"),
    "faith-home-cdk-deploy-stack": ("Role", "AWS::IAM::Role", "FaithHomeCdkDeploy"),
    "faith-home-file-publisher-stack": ("Role", "AWS::IAM::Role", "FaithHomeCdkFilePublisher"),
    "faith-home-cfn-execution-stack": ("Role", "AWS::IAM::Role", "FaithHomeCfnExecution"),
    "bible-verse-entry-stack": ("Role", "AWS::IAM::Role", "GitHubActionsBibleVerseProdDeploy"),
    "bible-verse-cdk-deploy-stack": ("Role", "AWS::IAM::Role", "BibleVerseCdkDeploy"),
    "bible-verse-file-publisher-stack": ("Role", "AWS::IAM::Role", "BibleVerseCdkFilePublisher"),
    "bible-verse-cfn-execution-stack": ("Role", "AWS::IAM::Role", "BibleVerseCfnExecution"),
    "legacy-nursery-entry-stack": ("Role", "AWS::IAM::Role", "GitHubActionsLegacyNurseryDeploy"),
    "atlas-bedrock-invoke-stack": ("Role", "AWS::IAM::Role", "GitHubActionsAtlasBedrockInvoke"),
    "github-oidc-provider-stack": (
        "GithubOidcProvider",
        "AWS::IAM::OIDCProvider",
        f"arn:aws:iam::{ACCOUNT}:oidc-provider/token.actions.githubusercontent.com",
    ),
}
MANAGED = {
    "bible-verse-cfn-execution-stack": (
        "BibleVerseProviderReadGuard",
        "AWS::IAM::ManagedPolicy",
        f"arn:aws:iam::{ACCOUNT}:policy/BibleVerseProviderReadGuard",
    ),
}
STABLE = {"CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE", "IMPORT_COMPLETE"}


class NoChanges(Exception):
    pass


def protected_resources(stack):
    resources = [STACKS[stack]]
    if stack in MANAGED:
        resources.append(MANAGED[stack])
    return {logical: (kind, physical) for logical, kind, physical in resources}


def aws(*args):
    result = subprocess.run(
        ["aws", *args, "--region", REGION, "--output", "json", "--no-cli-pager"],
        text=True,
        capture_output=True,
    )
    if result.returncode:
        raise RuntimeError(f"AWS {args[0]} {args[1]} failed: {result.stderr.strip()}")
    return json.loads(result.stdout or "{}")


def template_resource(template, stack):
    resources = template["Resources"]
    protected = protected_resources(stack)
    if set(resources) - (set(protected) | {"CDKMetadata"}) or not set(protected) <= set(resources):
        raise ValueError(f"{stack}: unexpected resource inventory")
    if "CDKMetadata" in resources and resources["CDKMetadata"]["Type"] != "AWS::CDK::Metadata":
        raise ValueError(f"{stack}: invalid CDK metadata")
    for logical, (kind, physical) in protected.items():
        item = resources[logical]
        if item["Type"] != kind or item.get("DeletionPolicy") != "Retain" or item.get("UpdateReplacePolicy") != "Retain":
            raise ValueError(f"{stack}: resource type or retain policy changed")
        props = item["Properties"]
        if kind == "AWS::IAM::Role":
            if props.get("RoleName") != physical or props.get("Path", "/") != "/":
                raise ValueError(f"{stack}: role identity changed")
        elif kind == "AWS::IAM::ManagedPolicy":
            if props.get("ManagedPolicyName") != logical or props.get("Path", "/") != "/":
                raise ValueError(f"{stack}: managed policy identity changed")
        elif props.get("Url") != "https://token.actions.githubusercontent.com":
            raise ValueError(f"{stack}: OIDC provider identity changed")


def validate_change_set(change_set, stack, stack_id):
    if change_set.get("StackId") != stack_id or change_set.get("StackName") != stack:
        raise ValueError("Change set targets the wrong stack")
    if change_set.get("Status") != "CREATE_COMPLETE" or change_set.get("ExecutionStatus") != "AVAILABLE":
        raise ValueError("Change set is not available for execution")
    protected = protected_resources(stack)
    for entry in change_set.get("Changes", []):
        if entry.get("Type") != "Resource":
            raise ValueError("Unexpected change set entry")
        change = entry["ResourceChange"]
        logical = change["LogicalResourceId"]
        if logical in protected:
            kind, physical = protected[logical]
            if (change["ResourceType"] != kind or change["Action"] != "Modify"
                    or change.get("Replacement") != "False"
                    or change.get("PhysicalResourceId") != physical):
                raise ValueError(f"{stack}: role/provider change could replace or remove the resource")
        elif not (change["LogicalResourceId"] == "CDKMetadata"
                  and change["ResourceType"] == "AWS::CDK::Metadata"
                  and change["Action"] in {"Add", "Modify", "Remove"}
                  and change.get("Replacement", "False") == "False"):
            raise ValueError(f"{stack}: unexpected resource change")


def check_stack(stack):
    if aws("sts", "get-caller-identity")["Account"] != ACCOUNT:
        raise ValueError("Unexpected AWS account")
    info = aws("cloudformation", "describe-stacks", "--stack-name", stack)["Stacks"][0]
    if info["StackStatus"] not in STABLE or not info.get("EnableTerminationProtection"):
        raise ValueError(f"{stack}: stack is not stable and protected")
    if info.get("RoleARN"):
        raise ValueError(f"{stack}: unexpected CloudFormation execution role")
    protected = protected_resources(stack)
    resources = aws("cloudformation", "list-stack-resources", "--stack-name", stack)["StackResourceSummaries"]
    by_id = {item["LogicalResourceId"]: item for item in resources}
    if set(by_id) - (set(protected) | {"CDKMetadata"}) or not set(protected) <= set(by_id):
        raise ValueError(f"{stack}: unexpected live resource inventory")
    for logical, (kind, physical) in protected.items():
        item = by_id[logical]
        if item["ResourceType"] != kind or item["PhysicalResourceId"] != physical:
            raise ValueError(f"{stack}: live resource identity differs")
    if "CDKMetadata" in by_id and by_id["CDKMetadata"]["ResourceType"] != "AWS::CDK::Metadata":
        raise ValueError(f"{stack}: invalid live metadata")
    drift = aws("cloudformation", "detect-stack-drift", "--stack-name", stack)["StackDriftDetectionId"]
    for _ in range(120):
        result = aws("cloudformation", "describe-stack-drift-detection-status", "--stack-drift-detection-id", drift)
        if result["DetectionStatus"] == "DETECTION_COMPLETE":
            if result["StackDriftStatus"] != "IN_SYNC":
                raise ValueError(f"{stack}: drift status is {result['StackDriftStatus']}")
            break
        if result["DetectionStatus"] == "DETECTION_FAILED":
            raise RuntimeError(f"{stack}: drift detection failed: {result.get('DetectionStatusReason', '')}")
        time.sleep(2)
    else:
        raise RuntimeError(f"{stack}: drift detection timed out")
    return info


def get_template(stack, change_set=None):
    args = ["cloudformation", "get-template", "--stack-name", stack, "--template-stage", "Original"]
    if change_set:
        args += ["--change-set-name", change_set]
    body = aws(*args)["TemplateBody"]
    return json.loads(body) if isinstance(body, str) else body


def resource_identity(stack):
    identities = {}
    for logical, (kind, physical) in protected_resources(stack).items():
        if kind == "AWS::IAM::Role":
            identities[logical] = aws("iam", "get-role", "--role-name", physical)["Role"]["RoleId"]
        elif kind == "AWS::IAM::ManagedPolicy":
            identities[logical] = aws("iam", "get-policy", "--policy-arn", physical)["Policy"]["PolicyId"]
        else:
            identities[logical] = aws("iam", "get-open-id-connect-provider", "--open-id-connect-provider-arn", physical)["CreateDate"]
    return identities


def show_diff(before, after):
    left = json.dumps(before, indent=2, sort_keys=True).splitlines()
    right = json.dumps(after, indent=2, sort_keys=True).splitlines()
    print("\n".join(difflib.unified_diff(left, right, fromfile="live-template", tofile="proposed-template", lineterm="")))


def wait_change_set(stack, change_set):
    for _ in range(120):
        result = aws("cloudformation", "describe-change-set", "--stack-name", stack, "--change-set-name", change_set)
        if result["Status"] == "CREATE_COMPLETE":
            return result
        if result["Status"] == "FAILED":
            reason = result.get("StatusReason", "")
            if "didn't contain changes" in reason or "No updates are to be performed" in reason:
                raise NoChanges()
            raise RuntimeError(f"Change set creation failed: {reason}")
        time.sleep(2)
    raise RuntimeError("Change set creation timed out")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("prepare", "apply"))
    parser.add_argument("stack", choices=STACKS)
    parser.add_argument("assembly", type=Path)
    parser.add_argument("--change-set", help="Exact change set ARN printed by prepare")
    args = parser.parse_args()
    if (args.operation == "apply") != bool(args.change_set):
        parser.error("--change-set is required only for apply")
    assembly.check(args.assembly)
    proposed = json.loads((args.assembly / f"{args.stack}.template.json").read_text())
    template_resource(proposed, args.stack)
    info = check_stack(args.stack)
    identity = resource_identity(args.stack)
    current = get_template(args.stack)
    template_resource(current, args.stack)
    show_diff(current, proposed)
    if args.operation == "prepare":
        name = "homeweb-access-review-" + uuid.uuid4().hex
        created = aws("cloudformation", "create-change-set", "--stack-name", args.stack,
                      "--change-set-name", name, "--change-set-type", "UPDATE",
                      "--template-body", "file://" + str((args.assembly / f"{args.stack}.template.json").resolve()),
                      "--capabilities", "CAPABILITY_NAMED_IAM")
        change_set = created["Id"]
        try:
            result = wait_change_set(args.stack, change_set)
            validate_change_set(result, args.stack, info["StackId"])
            if get_template(args.stack, change_set) != proposed:
                raise ValueError("Change set template differs from the synthesized template")
        except NoChanges:
            aws("cloudformation", "delete-change-set", "--stack-name", args.stack, "--change-set-name", change_set)
            print(f"{args.stack}: no changes to apply")
            return
        except Exception:
            aws("cloudformation", "delete-change-set", "--stack-name", args.stack, "--change-set-name", change_set)
            raise
        print("Review the template diff and CloudFormation changes before applying:")
        print(json.dumps(result.get("Changes", []), indent=2))
        print("Change set ARN:", change_set)
    else:
        if not args.change_set.startswith(f"arn:aws:cloudformation:{REGION}:{ACCOUNT}:changeSet/homeweb-access-review-"):
            raise ValueError("Change set ARN is not a prepared HomeWeb access change set")
        result = aws("cloudformation", "describe-change-set", "--stack-name", args.stack, "--change-set-name", args.change_set)
        validate_change_set(result, args.stack, info["StackId"])
        if get_template(args.stack, args.change_set) != proposed:
            raise ValueError("Change set template differs from the current synthesized template")
        print("Applying reviewed CloudFormation changes:")
        print(json.dumps(result.get("Changes", []), indent=2), flush=True)
        aws("cloudformation", "execute-change-set", "--stack-name", args.stack, "--change-set-name", args.change_set)
        waiter = subprocess.run(["aws", "cloudformation", "wait", "stack-update-complete",
                                 "--region", REGION, "--stack-name", args.stack], capture_output=True, text=True)
        if waiter.returncode:
            raise RuntimeError(f"Stack update did not complete: {waiter.stderr.strip()}")
        check_stack(args.stack)
        if resource_identity(args.stack) != identity:
            raise RuntimeError("Resource identity changed during the stack update")
        if get_template(args.stack) != proposed:
            raise RuntimeError("Updated live template does not match the reviewed template")
        print(f"{args.stack}: update completed, resource identity and drift verified")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, RuntimeError) as error:
        print(f"Refusing GitHub access update: {error}", file=sys.stderr)
        sys.exit(1)
