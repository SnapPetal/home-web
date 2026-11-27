import subprocess
import unittest
import json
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
        snapshot = json.loads((check_coverage.ROOT / '.infrastructure/github-deploy-access/live/GitHubActionsHomeWebProdDeploy.json').read_text())
        statements = snapshot['InlinePolicies']['GithubDeployRoleDefaultPolicyE8F540D1']['Statement']
        sids = {statement.get('Sid') for statement in statements}
        self.assertIn('ProtectLightsailInstanceStacks', sids)
        self.assertIn('ProtectPersonalDatabaseStack', sids)
        self.assertIn('DeleteRetiredMonitoringStack', sids)


class CoverageTests(unittest.TestCase):
    def setUp(self):
        self.assembly = {'artifacts': {name: {
            'type': 'aws:cloudformation:stack',
            'environment': 'aws://664759038511/us-east-1',
            'properties': {'stackName': name},
        } for name in check_coverage.ROUTINE + list(check_coverage.MANUAL)}}
        self.assembly['artifacts']['asset'] = {'type': 'cdk:asset-manifest'}

    def test_complete(self):
        self.assertEqual(len(check_coverage.check(self.assembly, check_coverage.ROUTINE)), 11)

    def test_omitted_stack_names_use_exact_artifact_ids(self):
        # Actual CDK manifests omit this optional property when name == ID.
        for entry in self.assembly['artifacts'].values():
            if entry['type'] == 'aws:cloudformation:stack':
                del entry['properties']['stackName']
        self.assertEqual(check_coverage.check(self.assembly, check_coverage.ROUTINE),
                         sorted(check_coverage.ROUTINE))
        self.assembly['artifacts']['mailcow-stack']['dependencies'] = ['budget-stack']
        with self.assertRaisesRegex(ValueError, 'Non-routine transitive'):
            check_coverage.check(self.assembly, check_coverage.ROUTINE)

    def test_omission_does_not_accept_explicit_invalid_names(self):
        for name in (None, '', 0, False, [], {}, 'different-stack'):
            with self.subTest(name=name):
                self.assembly['artifacts']['ssm-stack']['properties']['stackName'] = name
                with self.assertRaisesRegex(ValueError, 'Unexpected physical stack name'):
                    check_coverage.check(self.assembly, check_coverage.ROUTINE)

    def test_omission_does_not_relax_environment(self):
        entry = self.assembly['artifacts']['ssm-stack']
        del entry['properties']['stackName']
        for environment in (None, '', 'aws://000000000000/us-east-1',
                            'aws://664759038511/us-west-2'):
            with self.subTest(environment=environment):
                entry['environment'] = environment
                with self.assertRaisesRegex(ValueError, 'Unexpected stack environment'):
                    check_coverage.check(self.assembly, check_coverage.ROUTINE)

    def test_allowed_transitive_dependencies(self):
        self.assembly['artifacts']['personal-site-stack']['dependencies'] = ['iam-stack', 'asset']
        self.assembly['artifacts']['iam-stack']['dependencies'] = ['cdn-page-stack']
        self.assertEqual(check_coverage.check(self.assembly, ['personal-site-stack']),
                         ['cdn-page-stack', 'iam-stack', 'personal-site-stack'])

    def test_all_excluded_direct_and_transitive_dependencies(self):
        for excluded in check_coverage.MANUAL:
            with self.subTest(excluded=excluded):
                with self.assertRaises(ValueError):
                    check_coverage.check(self.assembly, [excluded])
                self.assembly['artifacts']['mailcow-stack']['dependencies'] = ['asset']
                self.assembly['artifacts']['asset']['dependencies'] = [excluded]
                with self.assertRaisesRegex(ValueError, 'Non-routine transitive'):
                    check_coverage.check(self.assembly, check_coverage.ROUTINE)

    def test_unknown_and_nested_dependencies(self):
        for dependency in ['missing', 'nested']:
            self.assembly['artifacts']['nested'] = {'type': 'cdk:cloud-assembly'}
            self.assembly['artifacts']['mailcow-stack']['dependencies'] = [dependency]
            with self.assertRaises(ValueError):
                check_coverage.check(self.assembly, check_coverage.ROUTINE)

    def test_unknown_inventory(self):
        self.assembly['artifacts']['daily-health-stack'] = {'type': 'aws:cloudformation:stack'}
        with self.assertRaises(ValueError):
            check_coverage.check(self.assembly, check_coverage.ROUTINE)

    def test_environment_and_physical_name_fail_closed(self):
        entry = self.assembly['artifacts']['mailcow-stack']
        entry['environment'] = 'aws://another-account/us-east-1'
        with self.assertRaises(ValueError):
            check_coverage.check(self.assembly, check_coverage.ROUTINE)
        entry['environment'] = 'aws://664759038511/us-east-1'
        entry['properties']['stackName'] = 'FaithHomeRestorationStack'
        with self.assertRaises(ValueError):
            check_coverage.check(self.assembly, check_coverage.ROUTINE)

    def test_invalid_selection(self):
        for selection in [[], ['iam-stack', 'iam-stack'], ['*'], ['--all']]:
            with self.subTest(selection=selection), self.assertRaises(ValueError):
                check_coverage.check(self.assembly, selection)

    def test_workflow_consumes_guarded_assembly(self):
        workflow = (check_coverage.ROOT / '.github/workflows/deploy.yml').read_text()
        lines = [line.strip() for line in workflow.splitlines()]
        deploys = [i for i, line in enumerate(lines) if line.startswith('pnpm cdk deploy')]
        self.assertEqual(len(deploys), 2)
        for i in deploys:
            self.assertIn('--app cdk.out', lines[i])
            self.assertTrue(lines[i-1].startswith('python3 deployment/check_coverage.py cdk.out/manifest.json'))
            self.assertTrue(lines[i-2].startswith('pnpm cdk synth'))
        for forbidden in ['retire_monitoring_stack.py', 'drop_runtime_nextcloud_keys.py',
                          'github-oidc-stack', 'budget-stack', 'nextcloud-monitoring-stack']:
            self.assertNotIn(forbidden, workflow)
        self.assertIn('for stack in "${routine_stacks[@]}"', workflow)
        self.assertIn('pnpm cdk synth "${deploy_context[@]}"', workflow)
        self.assertIn('pnpm cdk synth -c preparePersonalWebStaticIpRelease=true', workflow)

    def test_consolidated_workflow_isolates_dispatch_and_schedule(self):
        workflow = (check_coverage.ROOT / '.github/workflows/deploy.yml').read_text()
        deploy = workflow.split('  deploy:\n', 1)[1].split('  searxng-rollout:\n', 1)[0]
        self.assertIn("github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && inputs.searxng_task == 'none')", deploy)
        for job, next_job, task in [
            ('searxng-rollout', 'searxng-rotate', 'rollout'),
            ('searxng-rotate', 'searxng-recovery', 'rotate'),
            ('searxng-recovery', 'mailcow-update-check', 'recovery'),
        ]:
            section = workflow.split(f'  {job}:\n', 1)[1].split(f'  {next_job}:\n', 1)[0]
            self.assertIn("github.event_name == 'workflow_dispatch'", section)
            self.assertIn("github.ref == 'refs/heads/main'", section)
            self.assertIn(f"inputs.searxng_task == '{task}'", section)
        maintenance = workflow.split('  mailcow-update-check:\n', 1)[1]
        self.assertIn("if: github.event_name == 'schedule'", maintenance)
        self.assertNotIn('mailcow/mcp-deploy.sh', workflow)

if __name__ == '__main__':
    unittest.main()
