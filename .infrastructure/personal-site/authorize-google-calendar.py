#!/usr/bin/env python3
"""Authorize the Booking calendar on the computer running this script."""

import base64
import hashlib
import json
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer


REGION = "us-east-1"
CLIENT_SECRET = "personal-web/google-calendar-oauth-client"
AUTHORIZATION_SECRET = "personal-web/google-calendar-authorization"
AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
CALENDARS_URL = "https://www.googleapis.com/calendar/v3/users/me/calendarList"
SCOPES = (
    "https://www.googleapis.com/auth/calendar.events",
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
)


def aws(*args, input_text=None):
    result = subprocess.run(
        ["aws", "--region", REGION, *args],
        input=input_text, capture_output=True, text=True, timeout=60, check=False,
    )
    if result.returncode:
        raise RuntimeError("AWS Secrets Manager request failed; check your AWS credentials and permissions")
    return result.stdout


def client_credentials():
    raw = aws("secretsmanager", "get-secret-value", "--secret-id", CLIENT_SECRET,
              "--query", "SecretString", "--output", "text")
    client = json.loads(raw).get("installed")
    if not isinstance(client, dict) or not client.get("client_id") or not client.get("client_secret"):
        raise ValueError("The OAuth secret must contain a desktop client ID and secret")
    return client


def request_json(url, *, data=None, token=None):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if data is not None:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
        data = urllib.parse.urlencode(data).encode()
    request = urllib.request.Request(url, data=data, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"Google API request failed with HTTP {error.code}") from None


def find_booking_calendar(token):
    matches = []
    page_token = None
    while True:
        params = {"maxResults": 250}
        if page_token:
            params["pageToken"] = page_token
        data = request_json(CALENDARS_URL + "?" + urllib.parse.urlencode(params), token=token)
        matches.extend(
            item["id"] for item in data.get("items", [])
            if item.get("summary") == "Booking"
            and item.get("accessRole") in ("owner", "writer")
            and not item.get("deleted")
            and item.get("id")
        )
        page_token = data.get("nextPageToken")
        if not page_token:
            break
    if len(matches) != 1:
        raise RuntimeError(f"Expected exactly one writable calendar named Booking; found {len(matches)}")
    return matches[0]


def authorize(client):
    state = secrets.token_urlsafe(32)
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    result = {}

    class Callback(BaseHTTPRequestHandler):
        def do_GET(self):
            parsed = urllib.parse.urlsplit(self.path)
            query = urllib.parse.parse_qs(parsed.query)
            if parsed.path != "/" or query.get("state") != [state]:
                self.send_error(400, "Invalid authorization response")
                return
            result["code"] = query.get("code", [None])[0]
            result["error"] = query.get("error", [None])[0]
            message = b"Authorization received. You can close this window and return to the terminal."
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(message)))
            self.end_headers()
            self.wfile.write(message)

        def log_message(self, format, *args):
            pass

    with HTTPServer(("127.0.0.1", 0), Callback) as server:
        server.timeout = 1
        redirect = f"http://127.0.0.1:{server.server_port}/"
        params = {
            "client_id": client["client_id"], "redirect_uri": redirect,
            "response_type": "code", "scope": " ".join(SCOPES), "access_type": "offline",
            "prompt": "consent", "state": state,
            "code_challenge": challenge, "code_challenge_method": "S256",
        }
        print("Open this link on this computer and sign in to the Booking calendar account:")
        print(AUTH_URL + "?" + urllib.parse.urlencode(params), flush=True)
        deadline = time.monotonic() + 600
        while not result and time.monotonic() < deadline:
            server.handle_request()
    if not result.get("code"):
        raise RuntimeError("Google authorization was denied or timed out")
    token = request_json(TOKEN_URL, data={
        "code": result["code"], "client_id": client["client_id"],
        "client_secret": client["client_secret"], "redirect_uri": redirect,
        "grant_type": "authorization_code", "code_verifier": verifier,
    })
    if not token.get("access_token") or not token.get("refresh_token"):
        raise RuntimeError("Google did not return an access token and refresh token")
    return token


def main():
    client = client_credentials()
    token = authorize(client)
    calendar_id = find_booking_calendar(token["access_token"])
    secret = json.dumps({"refresh_token": token["refresh_token"], "calendar_id": calendar_id})
    aws("secretsmanager", "put-secret-value", "--secret-id", AUTHORIZATION_SECRET,
        "--secret-string", "file:///dev/stdin", "--query", "VersionId", "--output", "text",
        input_text=secret)
    print("Booking calendar authorization saved in AWS Secrets Manager.")
    print("The application connection and migration must still be deployed.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        print(f"Authorization failed: {error}", file=sys.stderr)
        sys.exit(1)
