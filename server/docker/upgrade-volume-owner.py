#!/usr/local/bin/python3 -I
"""Move a stopped server's /data from the pre-v0.5.24 account to the pinned one."""

import os
import stat

OLD = (100, 101)
NEW = (101, 102)


def owner(info):
    return info.st_uid, info.st_gid


def raise_walk_error(error):
    raise error


def migrate():
    root = os.open("/data", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        volume = os.fstat(root)
        if owner(volume) != OLD:
            return

        # The mount can be a package's host directory. Stay on this filesystem,
        # ignore symlinks, and never change an inode linked outside the tree.
        for _path, _directories, files, parent in os.fwalk(".", dir_fd=root, onerror=raise_walk_error):
            directory = os.fstat(parent)
            if directory.st_dev != volume.st_dev:
                raise ValueError("unexpected nested filesystem in /data")
            for name in files:
                info = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if not stat.S_ISREG(info.st_mode) or owner(info) != OLD:
                    continue
                fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
                try:
                    current = os.fstat(fd)
                    if (
                        not os.path.samestat(info, current)
                        or current.st_nlink != 1
                        or current.st_dev != volume.st_dev
                    ):
                        raise ValueError("cannot migrate a shared or changed file in /data")
                    os.fchown(fd, *NEW)
                finally:
                    os.close(fd)
            if directory.st_ino != volume.st_ino and owner(directory) == OLD:
                os.fchown(parent, *NEW)

        # Change the mount root last. An interrupted migration can run again.
        os.fchown(root, *NEW)
    finally:
        os.close(root)


if __name__ == "__main__":
    migrate()
