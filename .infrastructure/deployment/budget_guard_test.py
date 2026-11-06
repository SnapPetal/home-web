"""Execute the production TypeScript workflow guard without CDK synthesis/AWS."""
import json
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
DEPLOY = (ROOT / '.github/workflows/deploy.yml').read_text()
ROUTINE = json.loads((ROOT / '.infrastructure/deployment/routine-stacks.json').read_text())
LEGACY = '''for stack in nextcloud-monitoring-stack budget-stack; do
pnpm cdk deploy github-oidc-stack --exclusively --require-approval never
pnpm cdk deploy --require-approval never
            budget-stack
python3 budgets/retire_monitoring_stack.py
'''
RUNNER = r'''
import fs from 'node:fs';
import { assertBudgetDeploymentWorkflow } from './lib/budget-deployment-guard.ts';
const [deploy, routine] = JSON.parse(fs.readFileSync(0, 'utf8'));
assertBudgetDeploymentWorkflow(deploy, routine);
'''

class BudgetWorkflowGuardTests(unittest.TestCase):
    def check(self, deploy=DEPLOY, routine=ROUTINE, valid=True):
        result = subprocess.run(['node', '--experimental-strip-types', '--input-type=module', '-e', RUNNER], input=json.dumps([deploy, routine]),
                                text=True, capture_output=True, cwd=ROOT / '.infrastructure')
        self.assertEqual(result.returncode == 0, valid, result.stderr)

    def test_reviewed_routine(self):
        self.check()

    def test_legacy_full_deployment_still_supported(self):
        self.check(LEGACY, None)

    def test_invalid_membership(self):
        for names in (None, {}, [], ['budget-stack'], ROUTINE + ['budget-stack'],
                      ROUTINE + ['organization-stack'], ROUTINE + ['github-oidc-stack'],
                      ROUTINE + ['nextcloud-monitoring-stack'], ROUTINE + [ROUTINE[0]],
                      ROUTINE + [42], ROUTINE + ['--all']):
            with self.subTest(names=names):
                self.check(routine=names, valid=False)

    def test_routine_missing_guards_or_added_cleanup(self):
        for source in (
            DEPLOY.replace('deployment/routine-stacks.json', 'deployment/other.json'),
            DEPLOY.replace('python3 deployment/check_coverage.py', '# removed'),
            DEPLOY + '\npnpm cdk deploy --all\n',
            DEPLOY + '\npython3 budgets/retire_monitoring_stack.py\n',
            DEPLOY.replace('--require-approval never "${routine_stacks[@]}"', '--require-approval never --all'),
        ):
            with self.subTest(source=source[-100:]):
                self.check(source, valid=False)

    def test_legacy_missing_safety_steps(self):
        for source in (
            LEGACY.replace('python3 budgets/retire_monitoring_stack.py', ''),
            LEGACY.replace('            budget-stack', '            iam-stack'),
            LEGACY.replace('for stack in nextcloud-monitoring-stack budget-stack; do', ''),
            LEGACY.replace('pnpm cdk deploy github-oidc-stack --exclusively --require-approval never', ''),
            'python3 budgets/retire_monitoring_stack.py\n' + LEGACY.replace('python3 budgets/retire_monitoring_stack.py', ''),
        ):
            with self.subTest(source=source):
                self.check(source, None, valid=False)

if __name__ == '__main__':
    unittest.main()
