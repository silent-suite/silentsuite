FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS node

FROM python:3.12-alpine@sha256:e064671ca452259bab50e8e2c7bd896e39e9a343bb06ca25234adf6fe18d0fc7

ARG CANDIDATE_SHA
LABEL org.opencontainers.image.revision=$CANDIDATE_SHA

ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    HOME=/tmp

COPY requirements.txt requirements-dev.txt /requirements/
RUN pip install --require-hashes --only-binary=:all: -r /requirements/requirements.txt && \
    grep -E '^(pytest|pytest-django|pluggy|packaging|iniconfig|pygments)==' /requirements/requirements-dev.txt > /tmp/pytest-pins && \
    test "$(wc -l < /tmp/pytest-pins)" -eq 6 && \
    pip install --no-deps --only-binary=:all: -r /tmp/pytest-pins && pip check

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/lib/libstdc++.so.6* /usr/lib/
COPY --from=node /usr/lib/libgcc_s.so.1 /usr/lib/
RUN node --version
COPY prepared/ /fixture/

ENTRYPOINT ["/bin/sh", "/repo/integrations/outbound-caldav-tests/run-offline.sh"]
