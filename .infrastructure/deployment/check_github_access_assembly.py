"""Check the github-deploy-access assembly. No AWS calls."""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ACCESS = ROOT / "github-deploy-access"
ENTRY_ROLES = {
    "faith-home-github-deploy-access-stack": "GitHubActionsFaithHomeWebProdDeploy",
    "bible-verse-github-deploy-access-stack": "GitHubActionsBibleVerseProdDeploy",
    "legacy-nursery-github-deploy-access-stack": "GitHubActionsLegacyNurseryDeploy",
}
WITHHELD_ROLES = [
    "GitHubActionsHomeWebProdDeploy",
    "GitHubActionsPersonalWebProdDeploy",
    "GitHubActionsAtlasBedrockInvoke",
    "FaithHomeCdkDeploy",
    "FaithHomeCdkFilePublisher",
    "FaithHomeCfnExecution",
    "BibleVerseCdkDeploy",
    "BibleVerseCdkFilePublisher",
    "BibleVerseCfnExecution",
]
FAITH_DESCRIBE = "DescribeExactFaithHomeAppStackChangeSet"


def load(path):
    return json.loads(path.read_text())


def check(assembly_dir: Path) -> None:
    manifest = load(assembly_dir / "manifest.json")
    stacks = {
        key
        for key, value in manifest["artifacts"].items()
        if value["type"] == "aws:cloudformation:stack"
    }
    if stacks != set(ENTRY_ROLES):
        raise SystemExit(f"Unexpected github-deploy-access stacks: {sorted(stacks)}")
    provider = load(ACCESS / "provider.json")
    if provider.get("confirmed") is not False or provider.get("thumbprints") != []:
        raise SystemExit("provider.json must stay unconfirmed until thumbprints are read")
    ready = load(ACCESS / "ready.json")
    if ready.get("deploy") != []:
        raise SystemExit("ready.json must stay empty until an import is reviewed")
    statements = load(ACCESS / "policies/faith-home/cdk-deploy-change-set-statements.json")
    sids = [item["Sid"] for item in statements["Statement"]]
    if sids != [
        "DenyWrongOrMissingUseFaithChangeSetsChangeSetName",
        "UseFaithChangeSets",
        "DenyDescribeChangeSetOutsideFaithHomeAppStack",
        FAITH_DESCRIBE,
    ]:
        raise SystemExit(f"Faith change-set statements drifted: {sids}")
    if "cloudformation:DescribeChangeSet" in statements["name_conditioned_actions"]:
        raise SystemExit("DescribeChangeSet must not use cloudformation:ChangeSetName")
    describe = next(item for item in statements["Statement"] if item["Sid"] == FAITH_DESCRIBE)
    if describe["Action"] != "cloudformation:DescribeChangeSet" or describe["Resource"] != statements["stack_arn"]:
        raise SystemExit("DescribeChangeSet allow is not the exact faith-home-app-stack ARN")
    for stack, role_name in ENTRY_ROLES.items():
        template = load(assembly_dir / f"{stack}.template.json")
        roles = [
            resource
            for resource in template["Resources"].values()
            if resource["Type"] == "AWS::IAM::Role"
        ]
        if len(roles) != 1:
            raise SystemExit(f"{stack} must contain exactly one role")
        props = roles[0]["Properties"]
        if props["RoleName"] != role_name:
            raise SystemExit(f"{stack} role name is {props['RoleName']}")
        if roles[0].get("DeletionPolicy") != "Retain" or roles[0].get("UpdateReplacePolicy") != "Retain":
            raise SystemExit(f"{stack} role must retain on delete and replace")
        policies = props["Policies"]
        if len(policies) != 1:
            raise SystemExit(f"{stack} must have one inline policy")
        repo_id = stack.split("-github-")[0]
        committed = load(ACCESS / "policies" / repo_id / "entry-policy.json")
        if policies[0]["PolicyDocument"] != committed:
            raise SystemExit(f"{stack} inline policy does not match the committed document")
        if template["Outputs"]["AdoptionGate"]["Value"] != "blocked":
            raise SystemExit(f"{stack} adoption gate must stay blocked")
        role_names = [
            resource["Properties"].get("RoleName")
            for resource in template["Resources"].values()
            if resource["Type"] == "AWS::IAM::Role"
        ]
        for withheld in WITHHELD_ROLES:
            if withheld in role_names:
                raise SystemExit(f"{stack} synthesizes withheld role {withheld}")
    if "github-oidc-provider-stack" in stacks:
        raise SystemExit("OIDC provider was synthesized before thumbprints were confirmed")


if __name__ == "__main__":
    check(Path(sys.argv[1]))
    print("github-deploy-access assembly matches the committed policies")
