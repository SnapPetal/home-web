"""Diff the github-deploy-access assembly against the live IAM snapshots.

No AWS calls. Policy comparison is semantic: key order and a string versus a
one-element list do not count as a difference. A missing statement does.
"""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
LIVE = ROOT / "github-deploy-access" / "live"


def load(path):
    return json.loads(Path(path).read_text())


def as_list(value):
    if value is None:
        return None
    if isinstance(value, list):
        return value
    return [value]


def normalize_statement(statement):
    result = {}
    for key, value in statement.items():
        if key in ("Action", "NotAction", "Resource", "NotResource"):
            result[key] = sorted(as_list(value))
        elif key == "Principal" and isinstance(value, dict):
            result[key] = {
                principal: sorted(as_list(member))
                for principal, member in value.items()
            }
        elif key == "Condition":
            result[key] = normalize_condition(value)
        else:
            result[key] = value
    return result


def normalize_condition(condition):
    normalized = {}
    for operator, tests in condition.items():
        normalized[operator] = {}
        for key, value in tests.items():
            normalized[operator][key] = (
                sorted(value) if isinstance(value, list) and all(isinstance(item, str) for item in value) else value
            )
    return normalized


def policy_key(document):
    statements = document.get("Statement", [])
    if isinstance(statements, dict):
        statements = [statements]
    canonical = [normalize_statement(statement) for statement in statements]
    canonical.sort(key=lambda statement: json.dumps(statement, sort_keys=True))
    return json.dumps({"Version": document.get("Version", "2012-10-17"), "Statement": canonical}, sort_keys=True)


def tags_key(tags):
    pairs = []
    for tag in tags or []:
        key = tag.get("Key", tag.get("key"))
        value = tag.get("Value", tag.get("value"))
        pairs.append((key, value))
    return sorted(pairs)


def check(assembly_dir: Path) -> None:
    assembly_dir = Path(assembly_dir)
    manifest = load(assembly_dir / "manifest.json")
    stacks = {
        key
        for key, value in manifest["artifacts"].items()
        if value["type"] == "aws:cloudformation:stack"
    }
    expected = {record["stackName"] for record in load(LIVE / "stacks.json")}
    if stacks != expected:
        raise SystemExit(
            "github-deploy-access stacks drifted: "
            + json.dumps({"missing": sorted(expected - stacks), "extra": sorted(stacks - expected)})
        )
    ready = load(ROOT / "github-deploy-access" / "ready.json")
    if ready.get("deploy") != []:
        raise SystemExit("ready.json must stay empty until an import is reviewed")
    for record in load(LIVE / "stacks.json"):
        template = load(assembly_dir / f"{record['stackName']}.template.json")
        gate = template.get("Outputs", {}).get("AdoptionGate", {}).get("Value")
        if gate != "blocked":
            raise SystemExit(f"{record['stackName']} adoption gate must stay blocked")
        if record.get("provider"):
            check_provider(template, load(LIVE / record["provider"]))
        else:
            check_role(record["stackName"], template, load(LIVE / record["snapshot"]))


def check_provider(template, snapshot):
    providers = [
        resource
        for resource in template["Resources"].values()
        if resource["Type"] == "AWS::IAM::OIDCProvider"
    ]
    if len(providers) != 1:
        raise SystemExit("OIDC provider stack must contain one provider")
    resource = providers[0]
    if resource.get("DeletionPolicy") != "Retain" or resource.get("UpdateReplacePolicy") != "Retain":
        raise SystemExit("OIDC provider must retain on delete and replace")
    props = resource["Properties"]
    url = props["Url"]
    host = url[len("https://"):] if url.startswith("https://") else url
    if host != snapshot["Url"] and url != snapshot["Url"]:
        raise SystemExit(f"OIDC URL {url} does not match {snapshot['Url']}")
    if sorted(props["ClientIdList"]) != sorted(snapshot["ClientIDList"]):
        raise SystemExit("OIDC client ids do not match the live provider")
    if sorted(props["ThumbprintList"]) != sorted(snapshot["ThumbprintList"]):
        raise SystemExit("OIDC thumbprints do not match the live provider")


def check_role(stack, template, snapshot):
    roles = [
        resource
        for resource in template["Resources"].values()
        if resource["Type"] == "AWS::IAM::Role"
    ]
    managed = [
        resource
        for resource in template["Resources"].values()
        if resource["Type"] == "AWS::IAM::ManagedPolicy"
    ]
    if len(roles) != 1:
        raise SystemExit(f"{stack} must contain exactly one role")
    resource = roles[0]
    if resource.get("DeletionPolicy") != "Retain" or resource.get("UpdateReplacePolicy") != "Retain":
        raise SystemExit(f"{stack} role must retain on delete and replace")
    props = resource["Properties"]
    if props["RoleName"] != snapshot["RoleName"]:
        raise SystemExit(f"{stack} role name is {props.get('RoleName')}")
    if props.get("Path", "/") != snapshot["Path"]:
        raise SystemExit(f"{stack} path does not match")
    if props.get("MaxSessionDuration", 3600) != snapshot["MaxSessionDuration"]:
        raise SystemExit(f"{stack} max session does not match")
    description = props.get("Description", "")
    if description != snapshot["Description"]:
        raise SystemExit(f"{stack} description does not match the live role")
    if policy_key(props["AssumeRolePolicyDocument"]) != policy_key(snapshot["AssumeRolePolicyDocument"]):
        raise SystemExit(f"{stack} trust policy does not match the live role")
    if tags_key(props.get("Tags")) != tags_key(snapshot["Tags"]):
        raise SystemExit(f"{stack} tags do not match the live role")
    inline = {item["PolicyName"]: item["PolicyDocument"] for item in props.get("Policies", [])}
    if set(inline) != set(snapshot["InlinePolicies"]):
        raise SystemExit(f"{stack} inline policy names do not match: {sorted(inline)} vs {sorted(snapshot['InlinePolicies'])}")
    for name, document in snapshot["InlinePolicies"].items():
        if policy_key(inline[name]) != policy_key(document):
            raise SystemExit(f"{stack} inline policy {name} does not match the live document")
    if len(managed) != len(snapshot["AttachedManagedPolicies"]):
        raise SystemExit(f"{stack} managed policy count does not match")
    by_name = {item["Properties"]["ManagedPolicyName"]: item for item in managed}
    for attached in snapshot["AttachedManagedPolicies"]:
        item = by_name.get(attached["PolicyName"])
        if item is None:
            raise SystemExit(f"{stack} is missing managed policy {attached['PolicyName']}")
        if item.get("DeletionPolicy") != "Retain" or item.get("UpdateReplacePolicy") != "Retain":
            raise SystemExit(f"{stack} managed policy {attached['PolicyName']} must retain")
        item_props = item["Properties"]
        if item_props.get("Path", "/") != attached["PolicyPath"]:
            raise SystemExit(f"{stack} managed policy path does not match")
        if item_props.get("Description", "") != attached["PolicyDescription"]:
            raise SystemExit(f"{stack} managed policy description does not match")
        if policy_key(item_props["PolicyDocument"]) != policy_key(attached["PolicyDocument"]):
            raise SystemExit(f"{stack} managed policy {attached['PolicyName']} document does not match v{attached['DefaultVersionId']}")
    if stack == "faith-home-cfn-execution-stack":
        check_faith_latest(inline["FaithHomeCfnExecutionPolicy"])


def check_faith_latest(document):
    statements = document.get("Statement", [])
    expected = {
        "MaintainSixExistingFunctions": "Resource",
        "DenyForeignMaintainSixExistingFunctions": "NotResource",
    }
    for sid, field in expected.items():
        statement = next(item for item in statements if item.get("Sid") == sid)
        values = statement[field]
        bare = [item for item in values if isinstance(item, str) and not item.endswith(":$LATEST")]
        latest = [item for item in values if isinstance(item, str) and item.endswith(":$LATEST")]
        if values != bare + [item + ":$LATEST" for item in bare] or len(latest) != 6:
            raise SystemExit(
                f"FaithHomeCfnExecutionPolicy {sid} {field} must list six bare function ARNs then the same six with :$LATEST"
            )


if __name__ == "__main__":
    check(Path(sys.argv[1]))
    print("github-deploy-access assembly matches the committed role snapshots")
