"""Exercise the actual ASGI app without opening a network socket."""

import asyncio
import unittest

from app.main import app


async def get(path):
    messages = []
    request_sent = False
    never = asyncio.Event()

    async def receive():
        nonlocal request_sent
        if not request_sent:
            request_sent = True
            return {"type": "http.request", "body": b"", "more_body": False}
        await never.wait()

    async def send(message):
        messages.append(message)

    await app(
        {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"},
         "http_version": "1.1", "scheme": "https", "method": "GET",
         "path": path, "raw_path": path.encode(), "query_string": b"",
         "root_path": "", "headers": [], "server": ("test", 443), "client": ("test", 1234)},
        receive, send,
    )
    start = next(message for message in messages if message["type"] == "http.response.start")
    body = b"".join(message.get("body", b"") for message in messages if message["type"] == "http.response.body")
    return start["status"], dict(start["headers"]), body


class ServerTest(unittest.IsolatedAsyncioTestCase):
    async def test_index_and_browser_permissions(self):
        status, headers, body = await get("/")
        self.assertEqual(status, 200)
        self.assertIn(b"SONAR", body)
        self.assertEqual(headers[b"permissions-policy"], b"microphone=(self), camera=()")
        self.assertIn(b"script-src 'self'", headers[b"content-security-policy"])

    async def test_audio_modules_have_javascript_mime(self):
        for path in ["app.mjs", "audio.mjs", "game.mjs", "sonar.mjs", "protocol.mjs", "receiver-worklet.mjs"]:
            with self.subTest(path=path):
                status, headers, body = await get(f"/static/{path}")
                self.assertEqual(status, 200)
                self.assertIn(b"javascript", headers[b"content-type"])
                self.assertGreater(len(body), 100)

    async def test_health_and_missing_files(self):
        status, _, body = await get("/healthz")
        self.assertEqual(status, 200)
        self.assertIn(b'"ok"', body)
        status, _, _ = await get("/static/does-not-exist.mjs")
        self.assertEqual(status, 404)
