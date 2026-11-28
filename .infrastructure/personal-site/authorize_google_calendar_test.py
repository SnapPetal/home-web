import contextlib
import importlib.util
import io
import json
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "authorize_google_calendar", Path(__file__).with_name("authorize-google-calendar.py")
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class AuthorizationTest(unittest.TestCase):
    def test_selects_unique_writable_calendar_across_pages(self):
        pages = [
            {"items": [{"summary": "Booking", "id": "ignored", "accessRole": "reader"}],
             "nextPageToken": "next"},
            {"items": [{"summary": "Booking", "id": "correct", "accessRole": "owner"}]},
        ]
        with patch.object(module, "request_json", side_effect=pages):
            self.assertEqual(module.find_booking_calendar("token"), "correct")

    def test_rejects_ambiguous_calendars(self):
        page = {"items": [
            {"summary": "Booking", "id": "a", "accessRole": "owner"},
            {"summary": "Booking", "id": "b", "accessRole": "writer"},
        ]}
        with patch.object(module, "request_json", return_value=page):
            with self.assertRaisesRegex(RuntimeError, "found 2"):
                module.find_booking_calendar("token")

    def test_authorization_loopback_requires_state_and_uses_pkce(self):
        output = io.StringIO()
        token = {"access_token": "access", "refresh_token": "refresh"}
        response = []

        def browser():
            deadline = time.monotonic() + 5
            while len(output.getvalue().splitlines()) < 2 and time.monotonic() < deadline:
                time.sleep(0.01)
            url = output.getvalue().splitlines()[1]
            params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
            self.assertEqual(params["code_challenge_method"], ["S256"])
            redirect = params["redirect_uri"][0]
            with self.assertRaises(urllib.error.HTTPError) as rejected:
                urllib.request.urlopen(redirect + "?state=wrong&code=wrong")
            rejected.exception.close()
            urllib.request.urlopen(redirect + "?" + urllib.parse.urlencode({
                "state": params["state"][0], "code": "test-code",
            })).close()

        with contextlib.redirect_stdout(output), patch.object(module, "request_json", return_value=token) as api:
            worker = threading.Thread(target=browser)
            worker.start()
            response.append(module.authorize({"client_id": "id", "client_secret": "secret"}))
            worker.join(timeout=5)
        self.assertEqual(response, [token])
        request = api.call_args.kwargs["data"]
        self.assertEqual(request["code"], "test-code")
        self.assertEqual(request["grant_type"], "authorization_code")
        self.assertTrue(request["code_verifier"])

    def test_saves_only_refresh_token_and_calendar_id(self):
        with patch.object(module, "client_credentials", return_value={"client_id": "id"}), \
                patch.object(module, "authorize", return_value={"access_token": "access", "refresh_token": "refresh"}), \
                patch.object(module, "find_booking_calendar", return_value="calendar"), \
                patch.object(module, "aws") as aws, contextlib.redirect_stdout(io.StringIO()):
            module.main()
        self.assertEqual(json.loads(aws.call_args.kwargs["input_text"]),
                         {"refresh_token": "refresh", "calendar_id": "calendar"})


if __name__ == "__main__":
    unittest.main()
