"""Source contracts for the github-deploy-access app. No AWS calls."""
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ACCESS = ROOT / "github-deploy-access"
DEPLOY = (ROOT.parent / ".github" / "workflows" / "deploy.yml").read_text()


class GithubAccessSourceTests(unittest.TestCase):
    def test_workflow_synthesizes_the_app_before_routine_deploys(self):
        synth = 'pnpm cdk synth --app "npx ts-node --prefer-ts-exts bin/github-deploy-access.ts" --output cdk.out.github-deploy-access'
        script = "python3 deployment/deploy_github_access.py cdk.out.github-deploy-access"
        routine = 'pnpm cdk deploy --app cdk.out --require-approval never "${routine_stacks[@]}"'
        self.assertLess(DEPLOY.index(synth), DEPLOY.index(script))
        self.assertLess(DEPLOY.index(script), DEPLOY.index("pnpm cdk deploy"))
        self.assertLess(DEPLOY.index(script), DEPLOY.index(routine))

    def test_ready_list_and_provider_stay_closed(self):
        self.assertEqual(json.loads((ACCESS / "ready.json").read_text())["deploy"], [])
        provider = json.loads((ACCESS / "provider.json").read_text())
        self.assertFalse(provider["confirmed"])
        self.assertEqual(provider["thumbprints"], [])
        self.assertEqual(provider["clientIds"], ["sts.amazonaws.com"])

    def test_faith_describe_change_set_is_stack_scoped(self):
        document = json.loads((ACCESS / "policies/faith-home/cdk-deploy-change-set-statements.json").read_text())
        self.assertNotIn("cloudformation:DescribeChangeSet", document["name_conditioned_actions"])
        allow = next(item for item in document["Statement"] if item["Sid"] == "DescribeExactFaithHomeAppStackChangeSet")
        deny = next(item for item in document["Statement"] if item["Sid"] == "DenyDescribeChangeSetOutsideFaithHomeAppStack")
        self.assertEqual(allow["Resource"], document["stack_arn"])
        self.assertEqual(deny["NotResource"], document["stack_arn"])
        self.assertNotIn("Condition", allow)
        self.assertNotIn("Condition", deny)

    def test_entry_policies_do_not_grant_tag_session_except_legacy(self):
        faith = json.loads((ACCESS / "policies/faith-home/entry-policy.json").read_text())
        bible = json.loads((ACCESS / "policies/bible-verse/entry-policy.json").read_text())
        legacy = json.loads((ACCESS / "policies/legacy-nursery/entry-policy.json").read_text())
        self.assertNotIn("sts:TagSession", json.dumps(faith))
        self.assertNotIn("sts:TagSession", json.dumps(bible))
        self.assertEqual(legacy["Statement"][0]["Action"], ["sts:AssumeRole", "sts:TagSession"])
        self.assertEqual(legacy["Statement"][0]["Resource"], "arn:aws:iam::664759038511:role/cdk-hnb659fds-*")

    def test_home_web_roles_stay_in_the_main_app(self):
        source = (ROOT / "bin" / "homeweb.ts").read_text()
        self.assertIn('new GithubOidcStack(app, "github-oidc-stack"', source)
        self.assertIn('new GithubOidcStack(app, "personal-web-github-oidc-stack"', source)
        catalog = (ROOT / "lib" / "github-deploy-access" / "catalog.ts").read_text()
        self.assertIn("synthesize: false", catalog)
        self.assertEqual(catalog.count("synthesize: true"), 3)

    def test_diff_script_rejects_the_faith_statement_patch(self):
        patch = ACCESS / "policies/faith-home/cdk-deploy-change-set-statements.json"
        result = subprocess.run(
            ["python3", str(HERE / "diff_iam_document.py"), str(patch), str(patch)],
            text=True,
            capture_output=True,
        )
        self.assertNotEqual(result.returncode, 0)

    def test_deploy_script_does_not_create_when_nothing_is_ready(self):
        import sys
        sys.path.insert(0, str(HERE))
        import check_github_access_assembly as assembly

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            artifacts = {}
            for stack, role_name in assembly.ENTRY_ROLES.items():
                repo_id = stack.split("-github-")[0]
                policy = json.loads((ACCESS / "policies" / repo_id / "entry-policy.json").read_text())
                template = {
                    "Resources": {
                        "EntryRole": {
                            "Type": "AWS::IAM::Role",
                            "DeletionPolicy": "Retain",
                            "UpdateReplacePolicy": "Retain",
                            "Properties": {
                                "RoleName": role_name,
                                "Policies": [{"PolicyName": "entry", "PolicyDocument": policy}],
                            },
                        }
                    },
                    "Outputs": {"AdoptionGate": {"Value": "blocked"}},
                }
                (out / f"{stack}.template.json").write_text(json.dumps(template))
                artifacts[stack] = {"type": "aws:cloudformation:stack"}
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
