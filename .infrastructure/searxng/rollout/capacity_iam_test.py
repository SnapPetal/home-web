"""Exact owner-approved automatic capacity read permission contract."""
import pathlib
import re
import unittest
EXPECTED = 'new iam.Policy(githubOidcStack, "SearxngCapacityRead", {\n  policyName: "SearxngCapacityReadCdk",\n  roles: [githubOidcStack.deployRole],\n  statements: [new iam.PolicyStatement({\n    sid: "ReadLightsailContainerMetrics",\n    actions: ["lightsail:GetContainerServiceMetricData"],\n    resources: ["*"],\n    conditions: { StringEquals: { "aws:RequestedRegion": "us-east-1" } },\n  })],\n});'

def check(source):
    marker='new iam.Policy(githubOidcStack, "SearxngCapacityRead", {'
    if source.count(marker)!=1:raise ValueError('Missing or duplicate capacity policy')
    actual=marker+source.split(marker,1)[1].split('\n});',1)[0]+'\n});'
    if re.sub(r'\s+','',actual)!=re.sub(r'\s+','',EXPECTED):raise ValueError('Unexpected capacity permission scope')

class CapacityIamTests(unittest.TestCase):
    def test_actual_source(self):check((pathlib.Path(__file__).resolve().parents[2]/'bin/homeweb.ts').read_text())
    def test_no_broad_action(self):
        with self.assertRaises(ValueError):check(EXPECTED.replace('lightsail:GetContainerServiceMetricData','lightsail:*'))
    def test_no_other_action(self):
        with self.assertRaises(ValueError):check(EXPECTED.replace('"lightsail:GetContainerServiceMetricData"','"lightsail:GetContainerServiceMetricData", "lightsail:UpdateContainerService"'))
    def test_no_other_region(self):
        with self.assertRaises(ValueError):check(EXPECTED.replace('us-east-1','us-west-2'))
    def test_no_other_role(self):
        with self.assertRaises(ValueError):check(EXPECTED.replace('githubOidcStack.deployRole','otherRole'))
    def test_no_duplicate(self):
        with self.assertRaises(ValueError):check(EXPECTED+EXPECTED)
