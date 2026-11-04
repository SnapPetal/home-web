"""Keep the owner-approved recovery reads within their exact reviewed scope."""
import pathlib
import re
import unittest


EXPECTED = '''new iam.Policy(githubOidcStack, "SearxngRecoveryRead", {
  policyName: "SearxngRecoveryReadCdk",
  roles: [githubOidcStack.deployRole],
  statements: [
    new iam.PolicyStatement({
      sid: "ReadLightsailContainerDeploymentHistory",
      actions: ["lightsail:GetContainerServiceDeployments"],
      resources: ["*"],
      conditions: { StringEquals: { "aws:RequestedRegion": "us-east-1" } },
    }),
    new iam.PolicyStatement({
      sid: "ReadOnlySearxngImages",
      actions: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
      resources: [
        "arn:aws:ecr:us-east-1:664759038511:repository/searxng",
      ],
    }),
  ],
});'''


def check(source):
    marker = 'new iam.Policy(githubOidcStack, "SearxngRecoveryRead", {'
    if source.count(marker) != 1:
        raise ValueError('Recovery read policy missing or duplicated')
    tail=source.split(marker,1)[1]
    block=marker+tail.split('\n});',1)[0]+'\n});'
    # This small security contract deliberately accepts only whitespace changes.
    # Changes to actions, resources, conditions or attachment require re-review.
    if re.sub(r'\s+','',block) != re.sub(r'\s+','',EXPECTED):
        raise ValueError('Recovery read policy exceeds the reviewed contract')


class RecoveryIamTests(unittest.TestCase):
    def test_actual_source_exact_scope(self):
        root=pathlib.Path(__file__).resolve().parents[2]
        check((root/'bin/homeweb.ts').read_text())

    def test_rejects_broader_actions(self):
        with self.assertRaises(ValueError):check(EXPECTED.replace('lightsail:GetContainerServiceDeployments','lightsail:*'))

    def test_rejects_other_region(self):
        with self.assertRaises(ValueError):check(EXPECTED.replace('"aws:RequestedRegion": "us-east-1"','"aws:RequestedRegion": "us-west-2"'))

    def test_rejects_broader_repository(self):
        with self.assertRaises(ValueError):check(EXPECTED.replace('arn:aws:ecr:us-east-1:664759038511:repository/searxng','*'))

    def test_rejects_write_action(self):
        with self.assertRaises(ValueError):check(EXPECTED.replace('"ecr:BatchGetImage",','"ecr:BatchGetImage", "ecr:PutImage",'))

    def test_rejects_other_role(self):
        with self.assertRaises(ValueError):check(EXPECTED.replace('roles: [githubOidcStack.deployRole]','roles: [otherRole]'))

    def test_rejects_duplicate(self):
        with self.assertRaises(ValueError):check(EXPECTED+'\n'+EXPECTED)


if __name__=='__main__':unittest.main()
