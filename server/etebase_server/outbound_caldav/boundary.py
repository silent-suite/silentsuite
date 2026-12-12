from urllib.parse import urlsplit

from django.db import DatabaseError
from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import JSONResponse, Response

from .config import DAV_BASE, enabled_origin


class ShareBoundary:
    def __init__(self, app, owner_prefix):
        self.app = app
        self.roots = (owner_prefix, DAV_BASE.rstrip("/"), "/.well-known/caldav", "/.well-known/carddav")

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        if scope["type"] != "http" or not any(path == root or path.startswith(root + "/") for root in self.roots):
            await self.app(scope, receive, send)
            return
        origin = enabled_origin()
        if origin is None or scope.get("scheme") != "https":
            await self._error(scope, receive, send, 404)
            return
        if (path == self.roots[0] or path.startswith(self.roots[0] + "/")) and path.endswith("/"):
            await self._error(scope, receive, send, 404)
            return
        host = Headers(scope=scope).getlist("host")
        if len(host) != 1 or host[0].lower() != urlsplit(origin).netloc.lower():
            await self._error(scope, receive, send, 404)
            return

        started = False

        async def no_store(message):
            nonlocal started
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["Cache-Control"] = "no-store"
                # Cache.put rejects Vary: * even under a previously installed service worker.
                headers["Vary"] = "*"
                started = True
            await send(message)

        try:
            await self.app(scope, receive, no_store)
        except Exception as error:
            # Paths, driver exceptions and validation inputs may contain
            # private content. Emit only a fixed response and never re-raise.
            if not started:
                await self._error(scope, receive, send, 503 if isinstance(error, DatabaseError) else 500)

    async def _error(self, scope, receive, send, status):
        headers = {"Cache-Control": "no-store", "Vary": "*"}
        if status == 503:
            headers["Retry-After"] = "1"
        if scope["path"].startswith(self.roots[0]):
            code = {404: "not_found", 503: "unavailable", 500: "request_failed"}[status]
            response = JSONResponse({"code": code}, status_code=status, headers=headers)
        else:
            response = Response(status_code=status, headers=headers)
        await response(scope, receive, send)
