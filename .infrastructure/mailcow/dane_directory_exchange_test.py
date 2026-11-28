import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from dane_directory_exchange import ExchangeDurabilityError, exchange
from dane_verify import VerificationError


class DirectoryExchangeTests(unittest.TestCase):
    def test_exchange_and_rollback_preserve_complete_pairs(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            active, backup = root / "active", root / "backup"
            for directory, value in ((active, "old"), (backup, "new")):
                directory.mkdir()
                (directory / "cert.pem").write_text(value)
                (directory / "key.pem").write_text(value)
            exchange(active, backup)
            self.assertEqual((active / "cert.pem").read_text(), "new")
            self.assertEqual((active / "key.pem").read_text(), "new")
            self.assertEqual((backup / "cert.pem").read_text(), "old")
            self.assertEqual((backup / "key.pem").read_text(), "old")
            exchange(active, backup)
            self.assertEqual((active / "cert.pem").read_text(), "old")
            self.assertEqual((backup / "key.pem").read_text(), "new")

    def test_rejects_missing_symlink_relative_and_different_parent(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            active = root / "active"
            active.mkdir()
            other = root / "other"
            other.mkdir()
            link = root / "link"
            link.symlink_to(other, target_is_directory=True)
            with self.assertRaises(FileNotFoundError):
                exchange(active, root / "missing")
            for first, second in (
                (active, active), (active, link), (Path("relative"), active),
                (active, other / "nested"),
            ):
                with self.subTest(first=first, second=second), self.assertRaises(VerificationError):
                    exchange(first, second)
            self.assertTrue(active.is_dir())
            self.assertTrue(other.is_dir())

    def test_fsync_failure_reports_exchange_already_occurred(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            first, second = root / "first", root / "second"
            first.mkdir()
            second.mkdir()
            (first / "value").write_text("first")
            (second / "value").write_text("second")
            with patch("dane_directory_exchange.os.fsync", side_effect=OSError("disk error")), \
                    self.assertRaisesRegex(ExchangeDurabilityError, "were exchanged"):
                exchange(first, second)
            self.assertEqual((first / "value").read_text(), "second")


if __name__ == "__main__":
    unittest.main()
