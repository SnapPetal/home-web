import importlib.util
import sys
import types
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch


fake_boto3 = types.ModuleType("boto3")
fake_boto3.client = Mock()
with patch.dict(sys.modules, {"boto3": fake_boto3}):
    spec = importlib.util.spec_from_file_location(
        "opencloud_archive", Path(__file__).with_name("index.py")
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)


class ArchiveExpirationTest(unittest.TestCase):
    def setUp(self):
        fake_boto3.client.reset_mock()

    def test_refuses_early_expiration(self):
        with patch.object(module, "datetime", wraps=datetime) as clock:
            clock.now.return_value = datetime(2027, 2, 25, 23, 59, tzinfo=timezone.utc)
            with self.assertRaises(RuntimeError):
                module.handler({}, None)
        fake_boto3.client.assert_not_called()

    def test_expires_current_and_noncurrent_versions_after_deadline(self):
        with patch.object(module, "datetime", wraps=datetime) as clock:
            clock.now.return_value = datetime(2027, 2, 26, tzinfo=timezone.utc)
            module.handler({}, None)
        fake_boto3.client.assert_called_once_with("s3")
        kwargs = fake_boto3.client.return_value.put_bucket_lifecycle_configuration.call_args.kwargs
        self.assertEqual(kwargs["Bucket"], "opencloud-files-thonbecker")
        rules = kwargs["LifecycleConfiguration"]["Rules"]
        self.assertEqual(rules[0]["Expiration"], {"Days": 1})
        self.assertEqual(rules[0]["NoncurrentVersionExpiration"], {"NoncurrentDays": 1})
        self.assertEqual(rules[1]["Expiration"], {"ExpiredObjectDeleteMarker": True})


if __name__ == "__main__":
    unittest.main()
