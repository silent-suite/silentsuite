"""Replace PyInstaller's all-backends hook with the native backend for this target."""

import sys

from PyInstaller.utils.hooks import copy_metadata

native = {
    "darwin": "keyring.backends.macOS",
    "linux": "keyring.backends.SecretService",
    "win32": "keyring.backends.Windows",
}
hiddenimports = [native[sys.platform]]
datas = copy_metadata("keyring")
