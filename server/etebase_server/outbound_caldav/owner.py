import asyncio
import json
import re
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from fastapi.routing import APIRoute
from pydantic import ValidationError as InputError
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from etebase_server.fastapi.dependencies import authenticate_token
from etebase_server.fastapi.request_limits import bounded_request
from etebase_server.fastapi.utils import PERMISSIONS_READ, PERMISSIONS_READWRITE

from . import config, control
from .schema import BusyAdd, BusyPublication, Commit, CreateGrant, FullPublication, Reject, Unavailable
from .service import ShareError, clean_database, invalid, missing, uid

TOKEN = re.compile(r"Token [A-Za-z0-9]{40}")
NO_STORE = {"Cache-Control": "no-store"}


def error_response(status, code):
    return JSONResponse({"code": code}, status_code=status, headers=NO_STORE)


class OwnerRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def route(request):
            try:
                if not config.enabled_origin():
                    raise missing()
                return await handler(request)
            except ShareError as error:
                return error_response(error.status, error.code)
            except (InputError, RequestValidationError, ValueError, RecursionError, ClientDisconnect):
                return error_response(400, "invalid_request")
            except HTTPException as error:
                status = error.status_code
                code = {401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict"}.get(
                    status, "request_failed"
                )
                return error_response(status, code)

        return route


router = APIRouter(route_class=OwnerRoute)


@clean_database
def owner_user(authorization: list[str] | None = Header(default=None)):
    if not authorization or len(authorization) != 1 or not TOKEN.fullmatch(authorization[0]):
        raise ShareError(401, "unauthorized")
    user, _ = authenticate_token(authorization[0])
    return user


# Run explicit Token validation before any configured native API permission
# dependency, and share the cached FastAPI result in the handler.
READ = [Depends(owner_user), *PERMISSIONS_READ]
WRITE = [Depends(owner_user), *PERMISSIONS_READWRITE]


def too_large(_limit):
    return ShareError(413, "capacity")


def invalid_length(_limit):
    return invalid()


def unique_object(pairs):
    value = {}
    for key, entry in pairs:
        if key in value:
            raise invalid()
        value[key] = entry
    return value


def invalid_constant(_value):
    raise invalid()


async def read_body(request, limit=config.MAX_BODY):
    if request.headers.getlist("content-type") != ["application/json"]:
        raise invalid()
    reader = bounded_request(request, limit, too_large, invalid_length)
    try:
        return await asyncio.wait_for(reader.body(), timeout=3)
    except TimeoutError:
        raise ShareError(408, "request_timeout") from None


def load_body(raw):
    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object, parse_constant=invalid_constant)


@clean_database
def dispatch(operation, *args, **kwargs):
    return operation(*args, **kwargs)


@clean_database
def dispatch_body(operation, schema, raw, owner_id, *ids, kinds=False):
    value = load_body(raw)
    if schema is None:
        schema = FullPublication if isinstance(value, dict) and "full" in value else BusyPublication
    return operation(owner_id, *ids, schema.model_validate(value), kinds=kinds)


def response(data, status=200):
    result = JSONResponse(data, status_code=status, headers=NO_STORE)
    if len(result.body) > config.MAX_BODY:
        raise ShareError(413, "capacity")
    return result


def has_kinds(kinds: Literal["1"] | None = None):
    return kinds == "1"


@router.get("/capability", dependencies=READ)
def capability(kinds=Depends(has_kinds)):
    return response({"enabled": True, **({"kinds": list(config.ITEM_BYTES)} if kinds else {})})


@router.get("/sources", dependencies=READ)
def sources(owner=Depends(owner_user)):
    return response(dispatch(control.sources, owner.pk))


@router.get("/grants", dependencies=READ)
def list_grants(owner=Depends(owner_user), kinds=Depends(has_kinds)):
    return response(dispatch(control.list_grants, owner.pk, kinds=kinds))


@router.post("/grants", dependencies=WRITE)
async def create_grant(request: Request, owner=Depends(owner_user), kinds=Depends(has_kinds)):
    raw = await read_body(request, 4096)
    return response(
        await run_in_threadpool(dispatch_body, control.create, CreateGrant, raw, owner.pk, kinds=kinds), status=201
    )


@router.delete("/grants/{grant_id}", dependencies=READ)
def revoke_grant(grant_id: str, owner=Depends(owner_user), kinds=Depends(has_kinds)):
    dispatch(control.revoke, owner.pk, uid(grant_id), kinds=kinds)
    return Response(status_code=204, headers=NO_STORE)


@router.get("/grants/{grant_id}/state", dependencies=READ)
def state(grant_id: str, owner=Depends(owner_user), kinds=Depends(has_kinds)):
    return response(dispatch(control.state, owner.pk, uid(grant_id), kinds=kinds))


@router.post("/grants/{grant_id}/publish", dependencies=WRITE)
async def publish(request: Request, grant_id: str, owner=Depends(owner_user), kinds=Depends(has_kinds)):
    raw = await read_body(request)
    return response(
        await run_in_threadpool(dispatch_body, control.publish, None, raw, owner.pk, uid(grant_id), kinds=kinds)
    )


@router.post("/grants/{grant_id}/busy-add", dependencies=WRITE)
async def busy_add(request: Request, grant_id: str, owner=Depends(owner_user), kinds=Depends(has_kinds)):
    raw = await read_body(request)
    return response(
        await run_in_threadpool(dispatch_body, control.busy_add, BusyAdd, raw, owner.pk, uid(grant_id), kinds=kinds)
    )


@router.post("/grants/{grant_id}/unavailable", dependencies=READ)
async def unavailable(request: Request, grant_id: str, owner=Depends(owner_user), kinds=Depends(has_kinds)):
    raw = await read_body(request, 4096)
    return response(
        await run_in_threadpool(dispatch_body, control.unavailable, Unavailable, raw, owner.pk, uid(grant_id), kinds=kinds)
    )


@router.post("/grants/{grant_id}/work/{intent_id}/reject", dependencies=READ)
async def reject(request: Request, grant_id: str, intent_id: str, owner=Depends(owner_user), kinds=Depends(has_kinds)):
    raw = await read_body(request, 4096)
    return response(
        await run_in_threadpool(
            dispatch_body, control.reject, Reject, raw, owner.pk, uid(grant_id), uid(intent_id), kinds=kinds
        )
    )


@router.post("/grants/{grant_id}/work/{intent_id}/commit", dependencies=WRITE)
async def commit(
    request: Request, grant_id: str, intent_id: str, tasks: BackgroundTasks,
    owner=Depends(owner_user), kinds=Depends(has_kinds),
):
    raw = await read_body(request)
    result, notification = await run_in_threadpool(
        dispatch_body, control.commit, Commit, raw, owner.pk, uid(grant_id), uid(intent_id), kinds=kinds
    )
    if notification:
        tasks.add_task(control.notify, notification)
    return response(result)
