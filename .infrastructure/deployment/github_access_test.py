"""Source contracts for the github-deploy-access app. No AWS calls."""
import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ACCESS = ROOT / "github-deploy-access"
DEPLOY = (ROOT.parent / ".github" / "workflows" / "deploy.yml").read_text()


def _actions(statement):
    action = statement.get("Action", [])
    return [action] if isinstance(action, str) else list(action)


class GithubAccessSourceTests(unittest.TestCase):
    def test_deploy_oidc_permission_is_limited_to_aws_jobs(self):
        workflow_permissions = DEPLOY.split("jobs:", 1)[0]
        self.assertNotIn("id-token:", workflow_permissions)

        jobs = re.split(r"(?m)^  ([A-Za-z0-9_-]+):\s*$", DEPLOY.split("jobs:", 1)[1])
        job_blocks = dict(zip(jobs[1::2], jobs[2::2]))
        for job_name in ("deploy", "searxng-rollout", "searxng-rotate", "searxng-recovery"):
            with self.subTest(job=job_name):
                block = job_blocks[job_name]
                self.assertIn("id-token: write", block)
                self.assertIn("role-to-assume: ${{ secrets.AWS_ROLE_TO_ASSUME }}", block)

        updater = job_blocks["mailcow-update-check"]
        self.assertIn("permissions:", updater)
        self.assertNotIn("id-token: write", updater)

    def test_workflow_synthesizes_the_app_before_routine_deploys(self):
        synth = 'pnpm cdk synth --app "npx ts-node --prefer-ts-exts bin/github-deploy-access.ts" --output cdk.out.github-deploy-access'
        script = "python3 deployment/deploy_github_access.py cdk.out.github-deploy-access"
        routine = 'pnpm cdk deploy --app cdk.out --require-approval never "${routine_stacks[@]}"'
        self.assertLess(DEPLOY.index(synth), DEPLOY.index(script))
        self.assertLess(DEPLOY.index(script), DEPLOY.index("pnpm cdk deploy"))
        self.assertLess(DEPLOY.index(script), DEPLOY.index(routine))

    def test_ready_list_stays_empty_and_provider_matches_the_live_read(self):
        self.assertEqual(json.loads((ACCESS / "ready.json").read_text())["deploy"], [])
        provider = json.loads((ACCESS / "live" / "oidc-provider.json").read_text())
        self.assertEqual(provider["ClientIDList"], ["sts.amazonaws.com"])
        self.assertEqual(provider["ThumbprintList"], ["9514f4ed3c841c96c43def0f0acbf177405ded12"])
        self.assertEqual(provider["Url"], "token.actions.githubusercontent.com")

    def test_faith_describe_change_set_is_stack_scoped_in_the_live_policy(self):
        document = json.loads((ACCESS / "live" / "FaithHomeCdkDeploy.json").read_text())
        statements = document["InlinePolicies"]["FaithHomeCdkDeployPolicy"]["Statement"]
        stack = "arn:aws:cloudformation:us-east-1:664759038511:stack/faith-home-app-stack/eaf99790-c276-11ef-89db-0affd5b25ccf"
        allows = [
            item for item in statements
            if item["Effect"] == "Allow" and "cloudformation:DescribeChangeSet" in _actions(item)
        ]
        self.assertEqual([item["Sid"] for item in allows], ["DescribeExactFaithHomeAppStackChangeSet"])
        self.assertEqual(allows[0]["Resource"], stack)
        self.assertNotIn("Condition", allows[0])
        for item in statements:
            if item["Sid"] in ("UseFaithChangeSets", "DenyWrongOrMissingUseFaithChangeSetsChangeSetName"):
                self.assertNotIn("cloudformation:DescribeChangeSet", _actions(item))

    def test_home_web_roles_are_in_access_app_and_old_stacks_stay_manual(self):
        source = (ROOT / "bin" / "homeweb.ts").read_text()
        self.assertNotIn("new GithubOidcStack(", source)
        self.assertRegex(source, r'new cdk\.Stack\(\s*app,\s*"github-oidc-stack"')
        self.assertRegex(source, r'new cdk\.Stack\(\s*app,\s*"personal-web-github-oidc-stack"')
        self.assertIn("enteStack.exportValue(enteStack.photosDistribution.distributionId)", source)
        self.assertIn("personalSiteStack.exportValue(personalSiteStack.distribution.distributionId)", source)
        records = {item["stackName"]: item for item in json.loads((ACCESS / "live" / "stacks.json").read_text())}
        self.assertEqual(records["home-web-entry-stack"]["snapshot"], "GitHubActionsHomeWebProdDeploy.json")
        self.assertEqual(records["personal-web-entry-stack"]["snapshot"], "GitHubActionsPersonalWebProdDeploy.json")
        self.assertEqual(json.loads((ACCESS / "ready.json").read_text())["deploy"], [])
        manual = json.loads((HERE / "manual-stacks.json").read_text())
        self.assertIn("github-oidc-stack", manual)
        self.assertIn("personal-web-github-oidc-stack", manual)

    def test_diff_script_rejects_the_faith_statement_patch(self):
        patch = ACCESS / "policies/faith-home/cdk-deploy-change-set-statements.json"
        result = subprocess.run(
            ["python3", str(HERE / "diff_iam_document.py"), str(patch), str(patch)],
            text=True,
            capture_output=True,
        )
        self.assertNotEqual(result.returncode, 0)

    def test_deploy_script_does_not_create_when_nothing_is_ready(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            artifacts = {}
            for record in json.loads((ACCESS / "live" / "stacks.json").read_text()):
                if record.get("provider"):
                    provider = json.loads((ACCESS / "live" / record["provider"]).read_text())
                    template = {
                        "Resources": {
                            "GithubOidcProvider": {
                                "Type": "AWS::IAM::OIDCProvider",
                                "DeletionPolicy": "Retain",
                                "UpdateReplacePolicy": "Retain",
                                "Properties": {
                                    "Url": "https://" + provider["Url"],
                                    "ClientIdList": provider["ClientIDList"],
                                    "ThumbprintList": provider["ThumbprintList"],
                                },
                            }
                        },
                        "Outputs": {"AdoptionGate": {"Value": "blocked"}},
                    }
                else:
                    snapshot = json.loads((ACCESS / "live" / record["snapshot"]).read_text())
                    resources = {
                        "Role": {
                            "Type": "AWS::IAM::Role",
                            "DeletionPolicy": "Retain",
                            "UpdateReplacePolicy": "Retain",
                            "Properties": {
                                "RoleName": snapshot["RoleName"],
                                "Path": snapshot["Path"],
                                "MaxSessionDuration": snapshot["MaxSessionDuration"],
                                "AssumeRolePolicyDocument": snapshot["AssumeRolePolicyDocument"],
                                "Policies": [
                                    {"PolicyName": name, "PolicyDocument": document}
                                    for name, document in snapshot["InlinePolicies"].items()
                                ],
                            },
                        }
                    }
                    if snapshot["Description"]:
                        resources["Role"]["Properties"]["Description"] = snapshot["Description"]
                    if snapshot["Tags"]:
                        resources["Role"]["Properties"]["Tags"] = snapshot["Tags"]
                    for attached in snapshot["AttachedManagedPolicies"]:
                        resources[attached["PolicyName"]] = {
                            "Type": "AWS::IAM::ManagedPolicy",
                            "DeletionPolicy": "Retain",
                            "UpdateReplacePolicy": "Retain",
                            "Properties": {
                                "ManagedPolicyName": attached["PolicyName"],
                                "Path": attached["PolicyPath"],
                                "Description": attached["PolicyDescription"],
                                "PolicyDocument": attached["PolicyDocument"],
                                "Roles": [{"Ref": "Role"}],
                            },
                        }
                    template = {
                        "Resources": resources,
                        "Outputs": {"AdoptionGate": {"Value": "blocked"}},
                    }
                (out / f"{record['stackName']}.template.json").write_text(json.dumps(template))
                artifacts[record["stackName"]] = {"type": "aws:cloudformation:stack"}
            (out / "manifest.json").write_text(json.dumps({"artifacts": artifacts}))
            result = subprocess.run(
                ["python3", str(HERE / "deploy_github_access.py"), str(out)],
                text=True,
                capture_output=True,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("No stack is open for deploy", result.stdout)
        self.assertNotIn("cdk deploy", result.stdout)


if __name__ == "__main__":
    unittest.main()
