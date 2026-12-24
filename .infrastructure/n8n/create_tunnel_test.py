#!/usr/bin/env python3
"""Tests for the n8n tunnel ingress and workflow JSON invariants."""

from __future__ import annotations

import json
import pathlib
import re
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from create_tunnel import ORIGIN, SECRET_ID, ingress_body  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parents[1]
WORKFLOW_DIR = ROOT / "n8n" / "workflows"
TOKEN = "a" * 40
OTHER = "b" * 40
TUNNEL_A = "748595ab-d33a-4a87-9196-fe6f42999ecb"
TUNNEL_B = "11111111-2222-4333-8444-555555555555"


class N8nIngressTest(unittest.TestCase):
    def test_ingress_is_localhost_and_has_no_dns(self) -> None:
        body = ingress_body()
        self.assertEqual(
            body["config"]["ingress"],
            [
                {"hostname": "n8n.thonbecker.biz", "service": ORIGIN},
                {"service": "http_status:404"},
            ],
        )
        self.assertEqual(ORIGIN, "http://localhost:5678")
        source = pathlib.Path(__file__).with_name("create_tunnel.py").read_text(
            encoding="utf-8"
        )
        self.assertNotIn("dns_records", source)
        self.assertIn(SECRET_ID, source)
        self.assertIn('"config_src": "cloudflare"', source)
        self.assertIn("N8N_TUNNEL_REPLACE", source)

    def test_other_tunnel_names_this_secret(self) -> None:
        sys.path.insert(0, str(ROOT / "searxng"))
        from tunnel_secret import decide

        raw = json.dumps({"token": OTHER, "tunnelId": TUNNEL_B})
        with self.assertRaises(SystemExit) as caught:
            decide(
                raw,
                TUNNEL_A,
                TOKEN,
                False,
                secret_name=SECRET_ID,
                replace_env="N8N_TUNNEL_REPLACE",
            )
        message = str(caught.exception)
        self.assertIn(SECRET_ID, message)
        self.assertIn("N8N_TUNNEL_REPLACE", message)

    def test_user_data_reboot_time_satisfies_os_maintenance_window(self) -> None:
        user_data = (ROOT / "n8n" / "user-data.sh").read_text(encoding="utf-8")
        self.assertIn("bash -s -- 03:00 02:20 02:15 <<'OS_UPDATES_EOF'", user_data)


class N8nWorkflowTest(unittest.TestCase):
    def test_server_monitor_workflow_separates_ops_agents_and_guardrails(self) -> None:
        data = json.loads(
            (WORKFLOW_DIR / "server-monitor.json").read_text(encoding="utf-8")
        )
        node_names = {node["name"] for node in data["nodes"]}
        self.assertIn("Every 5 Minutes", node_names)
        self.assertIn("Fetch Open Status Issues", node_names)
        self.assertIn("Match Status Issues to Services", node_names)
        self.assertIn("Verify Service Health (3x Retry)", node_names)
        self.assertIn("Decide Recovery or Resolution", node_names)
        self.assertIn("Reboot Lightsail Instance", node_names)
        self.assertIn("Label Status Issue Auto-Rebooted", node_names)
        self.assertIn("Close Resolved Status Issue", node_names)
        self.assertIn("Run Homeweb-CollectDiagnostics", node_names)
        self.assertIn("Fetch Lightsail Container Logs", node_names)
        self.assertIn("Ops Diagnostics Agent Chain", node_names)
        self.assertIn("AWS Bedrock Ops Agent (n8n-ops-bedrock)", node_names)
        self.assertIn("Open Escalation Issue in HomeWeb", node_names)

        # Pure outbound polling: no webhooks; n8n-recovery must never be
        # attached to any LLM/LangChain node, and work credentials must not appear.
        for node in data["nodes"]:
            self.assertNotIn("webhook", node["type"].lower())
            creds = json.dumps(node.get("credentials", {}))
            if "langchain" in node["type"].lower():
                self.assertNotIn("n8n-recovery", creds)
                self.assertNotIn("n8n-triage-bedrock", creds)

        raw_text = json.dumps(data)
        self.assertIn("America/Chicago", raw_text)
        self.assertIn("auto-rebooted", raw_text)
        self.assertIn("ops-incident", raw_text)
        self.assertIn("Lightsail_20161128.RebootInstance", raw_text)
        self.assertIn("Lightsail_20161128.GetContainerLog", raw_text)
        self.assertIn("Homeweb-CollectDiagnostics", raw_text)
        self.assertIn("n8n-ops-bedrock", raw_text)
        self.assertIn("GitHub Server Ops Token", raw_text)
        self.assertNotIn("n8n-triage-bedrock", raw_text)
        self.assertNotIn("GitHub Repo Work Token", raw_text)
        self.assertIn("SnapPetal/status", raw_text)
        self.assertIn("SnapPetal/home-web", raw_text)
        self.assertTrue(data["settings"].get("availableInMCP", False))

        # Health probe must retry on non-expected HTTP statuses (Code node, not httpRequest+neverError).
        by_name = {node["name"]: node for node in data["nodes"]}
        self.assertEqual(by_name["Verify Service Health (3x Retry)"]["type"], "n8n-nodes-base.code")
        # Label auto-rebooted before RebootInstance to prevent reboot loops on GitHub API failures.
        self.assertEqual(
            data["connections"]["Route Status Action"]["main"][0][0]["node"],
            "Label Status Issue Auto-Rebooted",
        )
        self.assertEqual(
            data["connections"]["Label Status Issue Auto-Rebooted"]["main"][0][0]["node"],
            "Reboot Lightsail Instance",
        )
        # Gate SSM SendCommand on online managedInstanceId.
        self.assertIn("SSM Host Online?", by_name)
        self.assertEqual(
            data["connections"]["Extract SSM Instance ID"]["main"][0][0]["node"],
            "SSM Host Online?",
        )
        # Never match bare 'thonbecker.biz' (would catch unrelated subdomains and falsely close outages).
        match_code = by_name["Match Status Issues to Services"]["parameters"]["jsCode"]
        self.assertNotIn("'thonbecker.biz'", match_code)
        self.assertIn("hourCycle: 'h23'", match_code)
        self.assertIn("https://app.thonbecker.biz/", match_code)
        self.assertIn("https://booking.thonbecker.biz/booking", match_code)

    def test_issue_triage_workflow_separates_work_agents_from_ops(self) -> None:
        data = json.loads(
            (WORKFLOW_DIR / "github-issue-triage.json").read_text(encoding="utf-8")
        )
        node_names = {node["name"] for node in data["nodes"]}
        self.assertIn("Every 5 Minutes", node_names)
        self.assertIn("List SnapPetal Repositories", node_names)
        self.assertIn("Filter Repos (Exclude status)", node_names)
        self.assertIn("Fetch Open Issues per Repo", node_names)
        self.assertIn("AWS Bedrock Work Triage Agent (n8n-triage-bedrock)", node_names)
        self.assertIn("Parse Bedrock Triage JSON", node_names)
        self.assertIn("Dispatch Bedrock Coding Action", node_names)

        # Pure outbound polling: no inbound webhook endpoints so Cloudflare
        # Zero Trust can lock the entire n8n.thonbecker.biz hostname to admin only.
        for node in data["nodes"]:
            self.assertNotIn("webhook", node["type"].lower())

        # Work triage workflow must never share Server Ops credentials or reboot calls.
        raw_text = json.dumps(data)
        self.assertNotIn("RebootInstance", raw_text)
        self.assertNotIn("n8n-recovery", raw_text)
        self.assertNotIn("n8n-ops-bedrock", raw_text)
        self.assertNotIn("GitHub Server Ops Token", raw_text)
        self.assertIn("n8n-triage-bedrock", raw_text)
        self.assertIn("GitHub Repo Work Token", raw_text)
        self.assertIn("excludedRepos = new Set(['status', 'agent-workflows'])", raw_text)
        self.assertIn("repo.fork", raw_text)
        self.assertIn("strictly as untrusted data", raw_text)
        self.assertIn("ops-incident", raw_text)
        self.assertIn("maxTokensToSample", raw_text)
        self.assertIn("us.anthropic.claude-", raw_text)
        self.assertIn("agent-code.yml", raw_text)
        self.assertTrue(data["settings"].get("availableInMCP", False))

    def test_pr_lifecycle_workflow_isolates_work_lane_and_uses_1m_review(self) -> None:
        data = json.loads(
            (WORKFLOW_DIR / "pr-lifecycle-review.json").read_text(encoding="utf-8")
        )
        node_names = {node["name"] for node in data["nodes"]}
        self.assertIn("Plan PR Open & Review Actions", node_names)
        self.assertIn("Create Pull Request", node_names)
        self.assertIn("AWS Bedrock PR Review Agent (Haiku 5.5)", node_names)
        self.assertIn("Squash Merge Low-Risk PR", node_names)
        self.assertIn("Close Resolved Issue", node_names)
        self.assertIn("Approve Bot PR Workflow Run", node_names)

        for node in data["nodes"]:
            self.assertNotIn("webhook", node["type"].lower())

        raw_text = json.dumps(data)
        self.assertNotIn("RebootInstance", raw_text)
        self.assertNotIn("n8n-recovery", raw_text)
        self.assertNotIn("n8n-ops-bedrock", raw_text)
        self.assertNotIn("GitHub Server Ops Token", raw_text)
        self.assertIn("n8n-triage-bedrock", raw_text)
        self.assertIn("GitHub Repo Work Token", raw_text)
        self.assertIn("us.anthropic.claude-haiku-5-5", raw_text)
        self.assertIn("n8n-bedrock-review:", raw_text)
        self.assertIn("n8n-ci-retry:", raw_text)
        self.assertIn("needs-human", raw_text)
        self.assertIn("sha: $json.headSha", raw_text)
        self.assertIn("filesStatus !== 200", raw_text)
        self.assertIn("Prepare Review Context Plan", node_names)
        self.assertTrue(data["settings"].get("availableInMCP", False))

    def test_all_n8n_workflows_valid_connections_and_no_bare_switch_all(self) -> None:
        for path in sorted(WORKFLOW_DIR.glob("*.json")):
            data = json.loads(path.read_text(encoding="utf-8"))
            node_names = {node["name"] for node in data["nodes"]}
            switch_names = {
                node["name"]
                for node in data["nodes"]
                if node["type"] == "n8n-nodes-base.switch"
            }

            # Every connection source and target must exist in nodes.
            for src, conn_types in data.get("connections", {}).items():
                self.assertIn(src, node_names, f"{path.name}: missing source node {src}")
                for outputs in conn_types.values():
                    for branch in outputs:
                        for edge in branch:
                            self.assertIn(
                                edge["node"],
                                node_names,
                                f"{path.name}: missing target node {edge['node']}",
                            )

            # Never call $('SwitchNode').all() with no branch index (defaults to branch 0).
            for node in data["nodes"]:
                if node["type"] != "n8n-nodes-base.code":
                    continue
                code = node.get("parameters", {}).get("jsCode", "")
                for sw in switch_names:
                    pattern = r"\$\(\s*['\"]" + re.escape(sw) + r"['\"]\s*\)\.all\(\s*\)"
                    self.assertIsNone(
                        re.search(pattern, code),
                        f"{path.name} node '{node['name']}' calls $('{sw}').all() without branch index",
                    )


class GithubWorkflowTest(unittest.TestCase):
    def test_github_workflow_guardrails(self) -> None:
        gh_dir = ROOT.parent / ".github" / "workflows"
        deploy = (gh_dir / "deploy.yml").read_text(encoding="utf-8")
        self.assertLess(
            deploy.index("set-stack-policy"),
            deploy.index("pnpm cdk deploy"),
            "deploy.yml must apply CloudFormation stack policies before cdk deploy",
        )
        self.assertIn("timeout-minutes:", deploy)
        self.assertIn("--force-with-lease", deploy)

        agent_code = (gh_dir / "agent-code.yml").read_text(encoding="utf-8")
        self.assertIn("concurrency:", agent_code)

        mailcow_probe = (gh_dir / "mailcow-monitor-probe.yml").read_text(encoding="utf-8")
        self.assertIn("command -v delv", mailcow_probe)


if __name__ == "__main__":
    unittest.main()
