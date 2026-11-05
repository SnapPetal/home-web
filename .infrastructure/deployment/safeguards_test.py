import subprocess
import unittest
from unittest.mock import patch
import check_coverage
import wait_stack

class PreflightTests(unittest.TestCase):
    def test_ready_and_missing(self):
        for state in wait_stack.READY | {'ABSENT'}:
            with self.subTest(state=state):
                wait_stack.wait_stack('test-stack', read=lambda _: state)

    def test_each_in_progress_state_is_waited(self):
        for state in wait_stack.WAITING:
            with self.subTest(state=state):
                states = iter([state, 'UPDATE_COMPLETE'])
                sleeps = []
                wait_stack.wait_stack('test-stack', read=lambda _: next(states), sleep=sleeps.append)
                self.assertEqual(sleeps, [15])

    def test_failure_unknown_and_rollback_fail_closed(self):
        for state in ['UPDATE_FAILED', 'UPDATE_ROLLBACK_FAILED', 'ROLLBACK_FAILED',
                      'ROLLBACK_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE', 'CREATE_FAILED',
                      'DELETE_FAILED', 'IMPORT_ROLLBACK_FAILED', 'IMPORT_ROLLBACK_COMPLETE',
                      'REVIEW_IN_PROGRESS', 'DELETE_COMPLETE', 'None', '', 'NEW_STATUS']:
            with self.subTest(state=state), self.assertRaises(RuntimeError):
                wait_stack.wait_stack('test-stack', read=lambda _: state)

    def test_failed_update_after_wait_stops(self):
        states = iter(['UPDATE_IN_PROGRESS', 'UPDATE_ROLLBACK_IN_PROGRESS', 'UPDATE_ROLLBACK_COMPLETE'])
        with self.assertRaises(RuntimeError):
            wait_stack.wait_stack('test-stack', read=lambda _: next(states), sleep=lambda _: None)

    def test_onlyoffice_failed_create_requires_manual_investigation(self):
        for state in ['ROLLBACK_COMPLETE', 'UPDATE_ROLLBACK_FAILED']:
            with self.subTest(state=state), self.assertRaisesRegex(
                    RuntimeError, f'onlyoffice-stack is {state}; investigate stack events'):
                wait_stack.wait_stack('onlyoffice-stack', read=lambda _: state)

    def test_onlyoffice_rollback_wait_still_fails_closed(self):
        states = iter(['ROLLBACK_IN_PROGRESS', 'ROLLBACK_COMPLETE'])
        sleeps = []
        with self.assertRaisesRegex(RuntimeError, 'onlyoffice-stack is ROLLBACK_COMPLETE'):
            wait_stack.wait_stack('onlyoffice-stack', read=lambda _: next(states), sleep=sleeps.append)
        self.assertEqual(sleeps, [15])

    def test_timeout(self):
        ticks = iter([0, 31])
        with self.assertRaisesRegex(RuntimeError, 'Timed out'):
            wait_stack.wait_stack('test-stack', timeout=30, read=lambda _: 'UPDATE_IN_PROGRESS', clock=lambda: next(ticks))

    @patch('wait_stack.subprocess.run')
    def test_only_exact_missing_stack_is_absent(self, run):
        run.return_value = subprocess.CompletedProcess([], 255, '', 'An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id test-stack does not exist')
        self.assertEqual(wait_stack.status('test-stack'), 'ABSENT')
        for message in ['AccessDenied', 'Throttling', 'connection timed out', 'does not exist',
                        '(ValidationError) Stack with id another-stack does not exist']:
            run.return_value = subprocess.CompletedProcess([], 255, '', message)
            with self.subTest(message=message), self.assertRaises(RuntimeError):
                wait_stack.status('test-stack')

    @patch('wait_stack.subprocess.run')
    def test_blank_response_is_error(self, run):
        run.return_value = subprocess.CompletedProcess([], 0, '\n', '')
        with self.assertRaises(RuntimeError):
            wait_stack.status('test-stack')

    @patch('wait_stack.subprocess.run', side_effect=subprocess.TimeoutExpired('aws', 60))
    def test_cli_timeout_propagates(self, _):
        with self.assertRaises(subprocess.TimeoutExpired):
            wait_stack.status('test-stack')

class RecoverySafetyTests(unittest.TestCase):
    def test_ordinary_workflow_cannot_destroy_onlyoffice_recovery_resources(self):
        workflow = (check_coverage.ROOT / '.github/workflows/deploy.yml').read_text()
        for operation in ['aws lightsail delete-instance', 'aws iam delete-access-key',
                          'aws iam delete-user-policy', 'aws iam detach-user-policy',
                          'aws iam delete-user', 'aws secretsmanager delete-secret',
                          '--force-delete-without-recovery', '--no-enable-termination-protection',
                          'aws cloudformation delete-stack --stack-name onlyoffice-stack',
                          'onlyoffice_status=']:
            with self.subTest(operation=operation):
                self.assertNotIn(operation, workflow)
        self.assertLess(workflow.index('python3 deployment/wait_stack.py'),
                        workflow.index('pnpm cdk deploy'))

    def test_recovery_only_iam_grants_are_removed(self):
        source = (check_coverage.ROOT / '.infrastructure/bin/homeweb.ts').read_text()
        for sid in ['RecoverOnlyofficeRollback', 'DeleteRetainedOnlyofficeInstance',
                    'ReadRetainedOnlyofficeInstance', 'DeleteRetainedOnlyofficeUser',
                    'DetachRetainedOnlyofficeUserPolicies', 'DeleteRetainedOnlyofficeSecrets']:
            with self.subTest(sid=sid):
                self.assertNotIn(sid, source)
        for action in ['"lightsail:DeleteInstance"', '"iam:DeleteAccessKey"',
                       '"iam:DeleteUserPolicy"', '"iam:DetachUserPolicy"',
                       '"iam:DeleteUser"', '"secretsmanager:DeleteSecret"']:
            with self.subTest(action=action):
                self.assertNotIn(action, source)
        # Keep unrelated protection and retirement policy scope intact.
        self.assertIn('sid: "ProtectLightsailInstanceStacks"', source)
        self.assertIn('sid: "ProtectPersonalDatabaseStack"', source)
        self.assertIn('sid: "DeleteRetiredMonitoringStack"', source)


class CoverageTests(unittest.TestCase):
    def setUp(self):
        self.workflow = (check_coverage.ROOT / '.github/workflows/deploy.yml').read_text()
        names = ['cdn-page', 'iam', 'ente', 's3-vectors', 'searxng', 'ssm', 'vaultwarden',
                 'onlyoffice', 'opencloud', 'opencloud-mcp', 'mailcow', 'homeassistant',
                 'personal-database', 'personal-site', 'github-oidc', 'personal-web-github-oidc', 'budget']
        self.assembly = {'artifacts': {name + '-stack': {'type': 'aws:cloudformation:stack'} for name in names}}
        self.assembly['artifacts']['asset'] = {'type': 'cdk:asset-manifest'}

    def test_complete(self):
        self.assertEqual(check_coverage.check(self.assembly, self.workflow), 17)

    def test_omitted_stack(self):
        workflow = self.workflow.replace('            mailcow-stack \\\n', '')
        with self.assertRaisesRegex(ValueError, 'missing=.*mailcow-stack'):
            check_coverage.check(self.assembly, workflow)

    def test_manual_stack_cannot_silently_join_deployment(self):
        workflow = self.workflow.replace('            budget-stack', '            opencloud-mcp-stack \\\n            budget-stack')
        with self.assertRaisesRegex(ValueError, 'manual stack'):
            check_coverage.check(self.assembly, workflow)

    def test_manual_dependency_cannot_silently_join_deployment(self):
        self.assembly['artifacts']['mailcow-stack']['dependencies'] = ['asset']
        self.assembly['artifacts']['asset']['dependencies'] = ['opencloud-mcp-stack']
        with self.assertRaisesRegex(ValueError, 'deployment dependency'):
            check_coverage.check(self.assembly, self.workflow)

    def test_manual_exclusion_requires_reason(self):
        with self.assertRaises(ValueError):
            check_coverage.check(self.assembly, self.workflow, {'opencloud-mcp-stack': ''})

    def test_stale_manual_exclusion_fails(self):
        with self.assertRaises(ValueError):
            check_coverage.check(self.assembly, self.workflow, {'unknown-stack': 'Review required'})

    def test_new_stack_requires_coverage(self):
        self.assembly['artifacts']['new-stack'] = {'type': 'aws:cloudformation:stack'}
        with self.assertRaises(ValueError):
            check_coverage.check(self.assembly, self.workflow)

    def test_missing_preflight(self):
        with self.assertRaises(ValueError):
            check_coverage.check(self.assembly, self.workflow.replace(' budget-stack nextcloud', ' nextcloud'))

    def test_duplicate_deploy(self):
        with self.assertRaises(ValueError):
            check_coverage.check(self.assembly, self.workflow.replace('            budget-stack', '            iam-stack \\\n            budget-stack'))

    def test_empty_assembly(self):
        with self.assertRaises(ValueError):
            check_coverage.check({'artifacts': {}}, self.workflow)

    def test_unrecognized_workflow_fails(self):
        with self.assertRaises(ValueError):
            check_coverage.check(self.assembly, '')

if __name__ == '__main__':
    unittest.main()
