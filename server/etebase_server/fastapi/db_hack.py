"""Manage Django's thread-local connections outside its request dispatcher."""

import logging
import typing as t
from functools import wraps
from inspect import iscoroutinefunction
from threading import local

from django.db import close_old_connections, connection, reset_queries

_worker_scope = local()
logger = logging.getLogger(__name__)


def django_db_cleanup():
    reset_queries()
    close_old_connections()


def django_db_cleanup_decorator(func: t.Callable[..., t.Any]):
    if iscoroutinefunction(func):
        return func

    @wraps(func)
    def wrapper(*args, **kwargs):
        if getattr(_worker_scope, "active", False):
            return func(*args, **kwargs)
        if connection.in_atomic_block or (connection.connection is not None and not connection.get_autocommit()):
            return func(*args, **kwargs)

        # Dependencies and handlers can run on different workers. Reuse the
        # connection within this call and release it before the worker returns.
        _worker_scope.active = True
        request_failed = False
        try:
            django_db_cleanup()
            return func(*args, **kwargs)
        except BaseException:
            request_failed = True
            raise
        finally:
            try:
                if connection.connection is not None:
                    connection.close()
            except Exception:
                if not request_failed:
                    raise
                logger.error("Could not close the Django database connection")
            finally:
                _worker_scope.active = False

    return wrapper
