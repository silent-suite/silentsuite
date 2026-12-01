#!/bin/sh
set -eu

export ETEBASE_RUN_CALDAV_CONNECTOR=1
export CALDAV_CONNECTOR_PREPARED=/fixture
export CALDAV_CONNECTOR_CERTIFICATE=/tls/cert.pem
export CALDAV_CONNECTOR_KEY=/tls/key.pem
export ETEBASE_EASY_CONFIG_PATH=/tmp/dav-interop.ini
export DJANGO_SETTINGS_MODULE=fixture_settings
export PYTHONPATH=/repo/integrations/outbound-caldav-tests
export PYTHONDONTWRITEBYTECODE=1

printf '[global]\nsecret_file = /tmp/dav-interop-secret\nstatic_root = /tmp/dav-static\nmedia_root = /tmp/dav-media\n' > "$ETEBASE_EASY_CONFIG_PATH"
mkdir -p /tmp/dav-static /tmp/dav-media
cd /repo/server
exec python -m pytest -q -s -p no:cacheprovider --tb=short \
  etebase_server/outbound_caldav/test_connector_integration.py
