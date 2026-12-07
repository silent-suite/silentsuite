import asyncio
import logging
import typing as t

import nacl.encoding
import nacl.utils
from asgiref.sync import sync_to_async
from django.db.models import Q
from django.utils import timezone
from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect, status
from redis import asyncio as aioredis
from redis.exceptions import ConnectionError

from etebase_server.django import models
from etebase_server.django.token_auth.models import AuthToken
from etebase_server.django.utils import CallbackContext, get_user_queryset
from etebase_server.myauth.models import UserType, get_typed_user_model

from ..db_hack import django_db_cleanup_decorator
from ..dependencies import AuthData, build_item_queryset, get_collection_queryset
from ..exceptions import NotSupported
from ..msgpack import MsgpackRoute, msgpack_decode, msgpack_encode
from ..redis import redisw
from ..utils import BaseModel, permission_responses

logger = logging.getLogger(__name__)
User = get_typed_user_model()
websocket_router = APIRouter(route_class=MsgpackRoute, responses=permission_responses)


TICKET_VALIDITY_SECONDS = 10


class TicketRequest(BaseModel):
    collection: str


class TicketOut(BaseModel):
    ticket: str


class TicketInner(BaseModel):
    user: int
    req: TicketRequest
    token_id: t.Optional[int] = None
    token_generation: int = 0


async def get_ticket(
    ticket_request: TicketRequest,
    auth_data: AuthData,
):
    """Get an authentication ticket that can be used with the websocket endpoint for authentication"""
    if not redisw.is_active:
        raise NotSupported(detail="This end-point requires Redis to be configured")

    uid = nacl.encoding.URLSafeBase64Encoder.encode(nacl.utils.random(32))
    ticket_model = TicketInner(
        user=auth_data.user.id,
        req=ticket_request,
        token_id=auth_data.token.pk,
        token_generation=auth_data.token.generation,
    )
    ticket_raw = msgpack_encode(ticket_model.dict())
    # `ex` is in seconds.
    await redisw.redis.set(uid, ticket_raw, ex=TICKET_VALIDITY_SECONDS)
    return TicketOut(ticket=uid)


async def load_websocket_ticket(websocket: WebSocket, ticket: str) -> t.Optional[TicketInner]:
    # Without Redis no ticket can exist; refuse like an unknown ticket instead
    # of failing with a server error.
    if not redisw.is_active:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return None
    # Read and delete in one MULTI/EXEC transaction so a ticket can be redeemed
    # only once. GETDEL would need Redis 6.2+; a transaction works on any version.
    async with redisw.redis.pipeline(transaction=True) as pipe:
        content, _ = await pipe.get(ticket).delete(ticket).execute()
    if content is None:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return None
    return TicketInner(**msgpack_decode(content))


@django_db_cleanup_decorator
def get_websocket_user(websocket: WebSocket, ticket_model: t.Optional[TicketInner] = Depends(load_websocket_ticket)):
    if ticket_model is None:
        return None
    user_queryset = get_user_queryset(User.objects.all(), CallbackContext(websocket.path_params))
    return user_queryset.filter(id=ticket_model.user).first()


@django_db_cleanup_decorator
def websocket_can_read(websocket: WebSocket, ticket: TicketInner) -> bool:
    if ticket.token_id is None:
        return False
    users = get_user_queryset(User.objects.all(), CallbackContext(websocket.path_params))
    user = users.filter(id=ticket.user).first()
    if user is None or not user.is_active:
        return False
    if not AuthToken.objects.filter(pk=ticket.token_id, user=user, generation=ticket.token_generation).filter(
        Q(expiry__isnull=True) | Q(expiry__gte=timezone.now())
    ).exists():
        return False
    return models.CollectionMember.objects.filter(user=user, collection__uid=ticket.req.collection).exists()


async def verify_websocket_access(websocket: WebSocket, ticket: TicketInner) -> bool:
    if await sync_to_async(websocket_can_read)(websocket, ticket):
        return True
    await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
    return False


@sync_to_async
@django_db_cleanup_decorator
def get_websocket_collection(websocket: WebSocket, ticket: TicketInner, user: UserType):
    if not websocket_can_read(websocket, ticket):
        return None
    return get_collection_queryset(user).filter(uid=ticket.req.collection).first()


@sync_to_async
@django_db_cleanup_decorator
def read_item_page(
    websocket: WebSocket,
    ticket: TicketInner,
    collection: models.Collection,
    user: UserType,
    stoken: t.Optional[str],
):
    from .collection import item_list_common

    if not websocket_can_read(websocket, ticket):
        return None
    return item_list_common(build_item_queryset(collection), user, stoken, limit=50, prefetch="auto")


@websocket_router.websocket("/{ticket}/")
async def websocket_endpoint(
    websocket: WebSocket,
    stoken: t.Optional[str] = None,
    user: t.Optional[UserType] = Depends(get_websocket_user),
    ticket_model: TicketInner = Depends(load_websocket_ticket),
):
    if user is None:
        if ticket_model is not None:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return
    if not user.is_active:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return
    await websocket.accept()
    await redis_connector(websocket, ticket_model, user, stoken)


async def send_item_updates(
    websocket: WebSocket,
    collection: models.Collection,
    user: UserType,
    stoken: t.Optional[str],
    ticket_model: TicketInner,
) -> bool:
    done = False
    while not done:
        response = await read_item_page(websocket, ticket_model, collection, user, stoken)
        if response is None:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
            return False
        done = response.done
        # Continue the next page after this one, or the first page repeats forever.
        stoken = response.stoken
        if len(response.data) > 0:
            if not await verify_websocket_access(websocket, ticket_model):
                return False
            await websocket.send_bytes(msgpack_encode(response.dict()))
    return True


async def close_pubsub(pubsub: aioredis.client.PubSub):
    """Close a websocket's pub/sub connection. This drops the socket, which ends
    its subscription on the Redis server, and returns the connection to the pool.
    A failure here is logged, never raised, so it cannot replace an error that
    ended the websocket."""
    try:
        await pubsub.aclose()
    except Exception:
        logger.warning("Could not close the websocket Redis subscription", exc_info=True)


async def redis_connector(websocket: WebSocket, ticket_model: TicketInner, user: UserType, stoken: t.Optional[str]):
    async def producer_handler(r: aioredis.Redis, ws: WebSocket):
        pubsub = r.pubsub()
        channel_name = f"col.{ticket_model.req.collection}"
        try:
            await pubsub.subscribe(channel_name)

            # Send missing items if we are not up to date
            collection = await get_websocket_collection(websocket, ticket_model, user)
            if collection is None:
                await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
                return
            if not await send_item_updates(websocket, collection, user, stoken, ticket_model):
                return

            async def handle_message():
                # redis-py returns a dict per message; the published payload is in "data".
                msg = await pubsub.get_message(ignore_subscribe_messages=True, timeout=20)
                if msg is not None and msg["type"] == "message":
                    if not await verify_websocket_access(ws, ticket_model):
                        return False
                    await ws.send_bytes(msg["data"])
                return True

            # We wait on the websocket so we fail if web sockets fail or get data
            receive = asyncio.create_task(websocket.receive())
            message: t.Optional[asyncio.Task] = None
            try:
                while True:
                    message = asyncio.create_task(handle_message())
                    done, _ = await asyncio.wait(
                        {receive, message},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if receive in done:
                        if receive.result()["type"] == "websocket.disconnect":
                            return
                        # Web socket should never receive any data
                        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
                        return
                    # Re-raise errors from reading or forwarding the message.
                    if not message.result():
                        return

            except ConnectionError:
                await websocket.close(code=status.WS_1012_SERVICE_RESTART)
            finally:
                receive.cancel()
                if message is not None:
                    message.cancel()
        except WebSocketDisconnect:
            # The client went away, during catch-up or the live loop.
            pass
        finally:
            await close_pubsub(pubsub)

    redis = redisw.redis
    await producer_handler(redis, websocket)
