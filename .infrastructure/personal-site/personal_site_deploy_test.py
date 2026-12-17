"""Tests for personal-site deployment scripts, IAM snapshot, and synthesized template."""

import json
from pathlib import Path
import unittest

INFRA = Path(__file__).resolve().parents[1]
REPO = INFRA.parent
PERSONAL_SITE_DIR = INFRA / "personal-site"
TEMPLATE_PATH = INFRA / "cdk.out" / "personal-site-stack.template.json"
ROLE_SNAPSHOT_PATH = (
    INFRA / "github-deploy-access" / "live" / "GitHubActionsPersonalWebProdDeploy.json"
)


class PersonalSiteScriptTests(unittest.TestCase):
    def test_apply_script_hardening(self) -> None:
        text = (PERSONAL_SITE_DIR / "personal-web-apply.sh").read_text(encoding="utf-8")
        # Exclusive lock prevents timer vs SSM push races.
        self.assertIn("flock 9", text)
        # Atomic writes via os.replace for secrets/env.
        self.assertIn("os.replace(tmp, target)", text)
        # Health check verifies Actuator /actuator/health UP and /booking 2xx/3xx only (never 4xx).
        self.assertIn("http://127.0.0.1:8080/actuator/health", text)
        self.assertIn("2??|3??)", text)
        self.assertNotIn("4??", text)
        # Origin CA TLS is retired; personal-web-apply must not require or write Origin CA certs.
        self.assertNotIn("originCert", text)
        self.assertNotIn("originKey", text)
        self.assertNotIn("origin.pem", text)
        self.assertNotIn("origin.key", text)
        # Supports versioned current.json manifest with fallback to personal-web.sha256.
        self.assertIn("--key current.json", text)
        self.assertIn("--key personal-web.sha256", text)
        # Push deploys fail loudly when retrying a previously rolled-back SHA.
        self.assertIn("PERSONAL_WEB_FAIL_ON_SKIPPED_SHA", text)

    def test_host_reconcile_and_timers(self) -> None:
        reconcile = (PERSONAL_SITE_DIR / "reconcile-host.sh").read_text(encoding="utf-8")
        cloudflared = (PERSONAL_SITE_DIR / "install-cloudflared.sh").read_text(
            encoding="utf-8"
        )
        self.assertIn("/swapfile", reconcile)
        self.assertIn("vm.swappiness=10", reconcile)
        self.assertIn("temurin-25-jre", reconcile)
        self.assertIn("/usr/lib/jvm/temurin-25-jre-amd64/bin/java", reconcile)
        self.assertIn("listen 127.0.0.1:8088;", reconcile)
        self.assertIn("absolute_redirect off;", reconcile)
        self.assertIn("port_in_redirect off;", reconcile)
        self.assertNotIn("listen 443 ssl;", reconcile)
        self.assertNotIn("ssl_certificate", reconcile)
        self.assertIn("NoNewPrivileges=true", reconcile)
        self.assertIn("ProtectSystem=strict", reconcile)
        self.assertIn("OnUnitInactiveSec=15m", reconcile)
        self.assertNotIn("OnUnitInactiveSec=60s", reconcile)
        self.assertIn("OnUnitInactiveSec=15m", cloudflared)
        self.assertNotIn("OnUnitInactiveSec=60s", cloudflared)
        self.assertIn("cloudflared_upgraded=1", cloudflared)

    def test_app_deploy_role_snapshot_ssm_scoping(self) -> None:
        snapshot = json.loads(ROLE_SNAPSHOT_PATH.read_text(encoding="utf-8"))
        statements = snapshot["InlinePolicies"][
            "GithubDeployRoleDefaultPolicyE8F540D1"
        ]["Statement"]
        by_sid = {stmt["Sid"]: stmt for stmt in statements}

        self.assertIn("SendPersonalWebDeployDocument", by_sid)
        self.assertEqual(
            by_sid["SendPersonalWebDeployDocument"]["Action"], "ssm:SendCommand"
        )
        self.assertEqual(
            by_sid["SendPersonalWebDeployDocument"]["Resource"],
            "arn:aws:ssm:us-east-1:664759038511:document/Homeweb-PersonalWebDeploy",
        )
        self.assertIn("SendPersonalWebDeployToPersonalWeb", by_sid)
        self.assertEqual(
            by_sid["SendPersonalWebDeployToPersonalWeb"]["Condition"],
            {
                "StringEquals": {
                    "ssm:resourceTag/Name": "personal-web",
                    "ssm:resourceTag/HomewebSsmHost": "yes",
                }
            },
        )
        self.assertIn("ReadPersonalWebDeployCommand", by_sid)
        self.assertEqual(
            set(by_sid["ReadPersonalWebDeployCommand"]["Action"]),
            {"ssm:DescribeInstanceInformation", "ssm:GetCommandInvocation"},
        )
        self.assertIn("PruneOldPersonalSiteReleases", by_sid)
        self.assertEqual(
            by_sid["PruneOldPersonalSiteReleases"]["Action"], "s3:DeleteObject"
        )
        self.assertEqual(
            by_sid["PruneOldPersonalSiteReleases"]["Resource"],
            "arn:aws:s3:::personal-site-releases-thonbecker/releases/*",
        )
        # App CI must not be able to run the host-modifying apply document or Session Manager.
        raw = json.dumps(snapshot)
        self.assertNotIn("Homeweb-PersonalWebApply", raw)
        self.assertNotIn("StartSession", raw)


class PersonalSiteTemplateTests(unittest.TestCase):
    @unittest.skipUnless(
        TEMPLATE_PATH.exists(),
        "Run pnpm cdk synth in .infrastructure before validating template",
    )
    def test_synthesized_template(self) -> None:
        template = json.loads(TEMPLATE_PATH.read_text(encoding="utf-8"))
        resources = template["Resources"]

        # Static IP transition scaffolding is removed.
        self.assertNotIn("StaticIp", resources)
        self.assertNotIn("CloudflareTunnelServing", resources)

        # Both S3 buckets have versioning and noncurrent expiration.
        for logical_id in ("WebBucket", "ReleaseBucket"):
            bucket_id = next(
                k for k in resources if k.startswith(logical_id) and resources[k]["Type"] == "AWS::S3::Bucket"
            )
            props = resources[bucket_id]["Properties"]
            self.assertEqual(props["VersioningConfiguration"]["Status"], "Enabled")
            rules = {r["Id"]: r for r in props["LifecycleConfiguration"]["Rules"]}
            self.assertIn("expire-noncurrent-versions", rules)
            self.assertEqual(
                rules["expire-noncurrent-versions"]["NoncurrentVersionExpiration"][
                    "NoncurrentDays"
                ],
                30,
            )

        # CloudFront distribution has custom 403/404 -> /404.html and custom ResponseHeadersPolicy.
        dist_id = next(
            k for k in resources if resources[k]["Type"] == "AWS::CloudFront::Distribution"
        )
        dist_cfg = resources[dist_id]["Properties"]["DistributionConfig"]
        errors = {e["ErrorCode"]: e for e in dist_cfg["CustomErrorResponses"]}
        for code in (403, 404):
            self.assertIn(code, errors)
            self.assertEqual(errors[code]["ResponseCode"], 404)
            self.assertEqual(errors[code]["ResponsePagePath"], "/404.html")

        headers_id = next(
            k
            for k in resources
            if resources[k]["Type"] == "AWS::CloudFront::ResponseHeadersPolicy"
        )
        headers_cfg = resources[headers_id]["Properties"]["ResponseHeadersPolicyConfig"]
        self.assertTrue(
            headers_cfg["SecurityHeadersConfig"]["StrictTransportSecurity"]["Preload"]
        )
        csp = headers_cfg["SecurityHeadersConfig"]["ContentSecurityPolicy"][
            "ContentSecurityPolicy"
        ]
        self.assertIn("wss://app.thonbecker.biz", csp)
        custom_names = {
            h["Header"]: h["Value"]
            for h in headers_cfg["CustomHeadersConfig"]["Items"]
        }
        self.assertNotIn("Content-Security-Policy", custom_names)
        self.assertNotIn("Content-Security-Policy-Report-Only", custom_names)
        self.assertIn("Permissions-Policy", custom_names)

        # WebRewrite redirects www to apex.
        fn_id = next(
            k for k in resources if resources[k]["Type"] == "AWS::CloudFront::Function"
        )
        fn_code = resources[fn_id]["Properties"]["FunctionCode"]
        self.assertIn("www.thonbecker.biz", fn_code)
        self.assertIn("https://thonbecker.biz", fn_code)

        # Lightsail instance has SSH-only firewall (lightsail-connect).
        inst_ports = resources["Instance"]["Properties"]["Networking"]["Ports"]
        self.assertEqual(len(inst_ports), 1)
        self.assertEqual(inst_ports[0]["FromPort"], 22)
        self.assertEqual(inst_ports[0]["CidrListAliases"], ["lightsail-connect"])

        # Both SSM documents exist and stay under SSM's 64 KB limit.
        for logical_id, doc_name in (
            ("PersonalWebApplyDocument", "Homeweb-PersonalWebApply"),
            ("PersonalWebDeployDocument", "Homeweb-PersonalWebDeploy"),
        ):
            self.assertIn(logical_id, resources)
            props = resources[logical_id]["Properties"]
            self.assertEqual(props["Name"], doc_name)
            content_size = len(json.dumps(props["Content"]).encode("utf-8"))
            self.assertLess(content_size, 64 * 1024)


if __name__ == "__main__":
    unittest.main()
