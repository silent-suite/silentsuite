"""Add fixture-only request observations and a changed-principal response."""
import json
import os
from pathlib import Path

from etebase_server.asgi import application as sync_app

control = Path(os.environ["SS_FIXTURE_SYNC_CONTROL"])
logfile = Path(os.environ["SS_FIXTURE_SYNC_LOG"])


async def application(scope, receive, send):
    if scope["type"] != "http":
        await sync_app(scope, receive, send)
        return

    headers = dict(scope["headers"])
    with logfile.open("a", encoding="utf-8") as log:
        log.write(json.dumps({
            "method": scope["method"],
            "path": scope["path"],
            "origin": headers.get(b"origin", b"").decode("ascii"),
            "authenticated": headers.get(b"authorization", b"").startswith(b"Token "),
        }) + "\n")

    if (scope["method"] != "GET" or
            scope["path"] != "/api/v1/authentication/whoami/" or
            not json.loads(control.read_text(encoding="utf-8"))["changePrincipal"]):
        await sync_app(scope, receive, send)
        return

    response = []

    async def capture(message):
        response.append(message)

    await sync_app(scope, receive, capture)
    if response[0]["status"] == 200:
        identity = json.loads(response[1]["body"])
        identity["id"] += 1000000
        body = json.dumps(identity).encode()
        response[0]["headers"] = [
            (key, str(len(body)).encode() if key == b"content-length" else value)
            for key, value in response[0]["headers"]
        ]
        response[1]["body"] = body
    for message in response:
        await send(message)
