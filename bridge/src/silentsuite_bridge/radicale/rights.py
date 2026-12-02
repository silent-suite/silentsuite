"""Radicale rights backend for SilentSuite Bridge.

This keeps the normal owner-only DAV model, but removes write permission for
already-accepted shared collections that the Etebase account exposes as
read-only. Invitation handling itself still belongs to native/web clients; DAV
clients only see accepted collections.
"""

import logging
import peewee as pw

from radicale import pathutils
from radicale.rights.owner_only import Rights as OwnerOnlyRights

from .. import config, external_dav
from ..privacy_logging import bounded_exception_class
from ..local_cache import DavCollectionPathError, resolve_dav_collection_uid
from .etesync_cache import etesync_for_user

logger = logging.getLogger("silentsuite-bridge.rights")


class Rights(OwnerOnlyRights):
    """Owner-only rights with read-only shared collection write gating."""

    def authorization(self, user: str, user_groups, path: str | None = None) -> str:
        if path is None:
            path, user_groups = user_groups, set()
        sane_path = pathutils.strip_path(path)
        if user and sane_path == "principals":
            return "R"

        permissions = super().authorization(user, user_groups, path)
        if "w" not in permissions:
            return permissions

        parts = sane_path.split("/", maxsplit=2)
        if len(parts) < 2 or not user or parts[0] != user:
            return permissions

        account = config.dav_account(user)
        collection_uid = parts[1]
        linked = False
        try:
            with etesync_for_user(account, exclusive=False) as (etesync, _):
                collection = etesync.get(resolve_dav_collection_uid(account, collection_uid))
                linked = getattr(collection, "col_type", None) == config.EXTERNAL_CALENDAR_TYPE
                if linked:
                    view = external_dav.ExternalDavView(etesync, collection)
                    req = external_dav.request.get()
                    permitted = view.can_write()
                    if req is not None:
                        parent, _, href = req.path.rpartition("/")
                        permitted = parent == sane_path and view.can_write(href, req.method)
                    return permissions if permitted else permissions.replace("w", "")
        except external_dav.DavResult as error:
            if error.status in (403, 404):
                return ""
            raise
        except DavCollectionPathError:
            return permissions.replace("w", "")
        except pw.OperationalError:
            raise
        except Exception as exc:
            if linked:
                raise external_dav.DavResult(503) from None
            # Missing collections include legitimate creates. Preserve the base
            # owner-only answer and let storage/server code decide.
            logger.debug(
                "Could not resolve collection permissions (%s)",
                bounded_exception_class(exc),
            )
            return permissions

        if getattr(collection, "read_only", False):
            logger.debug("Granting read-only DAV access to shared collection")
            return permissions.replace("w", "")

        return permissions
