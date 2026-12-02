"""Bridge Birthdays (#738): final boundary tests (added after the implementation).

These are CONTROLS / characterization of already-implemented behaviour, not original RED:
- a real Radicale WSGI request (no TCP listener) refuses a DAV write into an active Birthdays
  calendar, while ordinary and retired calendars accept the same write;
- the rendered dashboard's actual Settings checkbox JavaScript always shows the state read back
  from the server after a turn on/off, in a bare V8 context (same convention as the
  interval-save harness in test_web_dashboard.py);
- a session replaced in the middle of an operation publishes nothing into the cache.

SDK managers stay mocked (round-trip cache store from the CardDAV convergence harness); this is
not real Python SDK or server transport proof.
"""

import io
import json
import subprocess
from unittest.mock import MagicMock

import pytest
from etebase import CollectionAccessLevel

from silentsuite_bridge import birthdays, config
from silentsuite_bridge.local_cache import SessionSuperseded, models
from silentsuite_bridge.radicale import rights as bridge_rights
from silentsuite_bridge.radicale.creds import Credentials
from tests.test_birthdays import ACTIVE, RETIRED, _account, _configured_account, _sdk_collection
from tests.test_birthdays import USERNAME as BIRTHDAYS_USER
from tests.test_carddav_remote_delete_convergence import _bridge
from tests.test_macos_dav_discovery import USERNAME as DAV_USER
from tests.test_macos_dav_discovery import _basic_auth
from tests.test_web_dashboard import NODE, _extract_js_function, _reset_status



ORDINARY_EVENT = (
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\n"
    "UID:dav-written-event\r\nDTSTAMP:20261031T120000Z\r\nDTSTART;VALUE=DATE:20261101\r\n"
    "DTEND;VALUE=DATE:20261102\r\nSUMMARY:Written over DAV\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
)


# ---------------------------------------------------------------------------
# Real Radicale WSGI: DAV write refusal follows the cached Birthdays marker
# ---------------------------------------------------------------------------


def _put(app, path, body):
    captured = {}

    def start_response(status, headers):
        captured["status"] = status

    data = body.encode("utf-8")
    environ = {
        "REQUEST_METHOD": "PUT",
        "PATH_INFO": path,
        "QUERY_STRING": "",
        "SCRIPT_NAME": "",
        "HTTP_HOST": "127.0.0.1:37358",
        "SERVER_NAME": "127.0.0.1",
        "SERVER_PORT": "37358",
        "SERVER_PROTOCOL": "HTTP/1.1",
        "REMOTE_ADDR": "127.0.0.1",
        "CONTENT_LENGTH": str(len(data)),
        "CONTENT_TYPE": "text/calendar; charset=utf-8",
        "HTTP_AUTHORIZATION": _basic_auth(),
        "wsgi.version": (1, 0),
        "wsgi.url_scheme": "http",
        "wsgi.input": io.BytesIO(data),
        "wsgi.errors": io.StringIO(),
        "wsgi.multithread": False,
        "wsgi.multiprocess": False,
        "wsgi.run_once": False,
    }
    b"".join(app(environ, start_response))
    return captured["status"]


def _cached_calendar(remote, user, uid, content):
    calendar = MagicMock()
    calendar.uid = uid
    calendar.stoken = "col-1"
    calendar.deleted = False
    calendar.meta = {"name": "Calendar"}
    calendar.collection_type = "etebase.vevent"
    calendar.access_level = CollectionAccessLevel.Admin
    calendar.content = content
    models.CollectionEntity.create(local_user=user, uid=uid, eb_col=remote.store.save(calendar))
    return calendar


@pytest.mark.parametrize(
    "content, expected_write",
    [(ACTIVE, False), (RETIRED, True), (b"", True)],
    ids=["active-birthdays-refused", "retired-writable", "ordinary-writable"],
)
def test_real_wsgi_put_is_refused_only_for_an_active_birthdays_calendar(tmp_path, monkeypatch, content, expected_write):
    """CONTROL: the same PUT reaches a real write (201/204 + an SDK item create) for ordinary and
    retired calendars, and is refused (403) with no create for an active Birthdays calendar.

    Fixture note: the convergence harness patches only storage.etesync_for_user; the rights
    backend resolves collections through its own etesync_for_user, so it is patched to the same
    cached session here (otherwise rights would fall back to plain owner permissions)."""
    app, _database, user, remote, direct_storage = _bridge(tmp_path, monkeypatch)
    _cached_calendar(remote, user, "cal-x", content)
    context = MagicMock()
    context.__enter__.return_value = (direct_storage.etesync, False)
    context.__exit__.return_value = False
    monkeypatch.setattr(bridge_rights, "etesync_for_user", lambda _user, **_kwargs: context)

    status = _put(app, f"/{DAV_USER}/cal-x/dav-written-event.ics", ORDINARY_EVENT)

    if expected_write:
        assert status.split(" ", 1)[0] in ("201", "204"), status
        assert len(remote.created) == 1
    else:
        assert status.startswith("403"), status
        assert remote.created == []


# ---------------------------------------------------------------------------
# The rendered dashboard's actual Birthdays Settings checkbox JavaScript
# ---------------------------------------------------------------------------

_POST_DONE = {"status": 200, "body": {"ok": True, "status": "done"}}
_STATE_ON = {"status": 200, "body": {"state": "on"}}
_STATE_OFF = {"status": 200, "body": {"state": "off"}}
_STATE_UNKNOWN = {"status": 200, "body": {"state": "unknown"}}

# Each scenario: the function called, the box's checked value when called, the replies to the
# requests in order (POST first for a change, then the state re-read), and what the box and
# its status line must show afterwards. A status line appears only when the re-read state
# differs from what was asked.
BIRTHDAYS_BOX_SCENARIOS = [
    {"id": "load-on", "call": "readBirthdays", "checked": False, "replies": [_STATE_ON],
     "expect": {"checked": True, "disabled": False, "message": False}},
    {"id": "load-off", "call": "readBirthdays", "checked": False, "replies": [_STATE_OFF],
     "expect": {"checked": False, "disabled": False, "message": False}},
    {"id": "load-unknown", "call": "readBirthdays", "checked": False, "replies": [_STATE_UNKNOWN],
     "expect": {"checked": False, "disabled": True, "message": False}},
    {"id": "load-bogus-state", "call": "readBirthdays", "checked": False,
     "replies": [{"status": 200, "body": {"state": "pending"}}],
     "expect": {"checked": False, "disabled": True, "message": False}},
    {"id": "load-network-error", "call": "readBirthdays", "checked": False,
     "replies": [{"status": 0, "body": None, "transportError": True}],
     "expect": {"checked": False, "disabled": True, "message": False}},
    {"id": "load-csrf-rejected", "call": "readBirthdays", "checked": False,
     "replies": [{"status": 403, "body": {"error": "Invalid dashboard CSRF token"}}],
     "expect": {"checked": False, "disabled": True, "message": False}},
    {"id": "on-done-reads-on", "call": "setBirthdaysCalendar", "checked": True, "replies": [_POST_DONE, _STATE_ON],
     "expect": {"checked": True, "disabled": False, "message": False}},
    {"id": "on-pending-reads-off", "call": "setBirthdaysCalendar", "checked": True,
     "replies": [{"status": 200, "body": {"ok": False, "status": "pending"}}, _STATE_OFF],
     "expect": {"checked": False, "disabled": False, "message": True}},
    {"id": "on-pending-reads-on", "call": "setBirthdaysCalendar", "checked": True,
     "replies": [{"status": 200, "body": {"ok": False, "status": "pending"}}, _STATE_ON],
     "expect": {"checked": True, "disabled": False, "message": False}},
    {"id": "on-skipped-reads-off", "call": "setBirthdaysCalendar", "checked": True,
     "replies": [{"status": 200, "body": {"ok": False, "status": "skipped"}}, _STATE_OFF],
     "expect": {"checked": False, "disabled": False, "message": True}},
    {"id": "on-server-failed-reads-unknown", "call": "setBirthdaysCalendar", "checked": True,
     "replies": [{"status": 500, "body": {"ok": False, "status": "failed"}}, _STATE_UNKNOWN],
     "expect": {"checked": False, "disabled": True, "message": True}},
    {"id": "on-lost-response-reads-on", "call": "setBirthdaysCalendar", "checked": True,
     "replies": [{"status": 0, "body": None, "transportError": True}, _STATE_ON],
     "expect": {"checked": True, "disabled": False, "message": False}},
    {"id": "on-non-json-reads-off", "call": "setBirthdaysCalendar", "checked": True,
     "replies": [{"status": 502, "body": None}, _STATE_OFF],
     "expect": {"checked": False, "disabled": False, "message": True}},
    {"id": "on-csrf-rejected-reads-off", "call": "setBirthdaysCalendar", "checked": True,
     "replies": [{"status": 403, "body": {"error": "Invalid dashboard CSRF token"}}, _STATE_OFF],
     "expect": {"checked": False, "disabled": False, "message": True}},
    {"id": "on-done-reread-fails", "call": "setBirthdaysCalendar", "checked": True,
     "replies": [_POST_DONE, {"status": 0, "body": None, "transportError": True}],
     "expect": {"checked": False, "disabled": True, "message": True}},
    {"id": "off-done-reads-off", "call": "setBirthdaysCalendar", "checked": False, "replies": [_POST_DONE, _STATE_OFF],
     "expect": {"checked": False, "disabled": False, "message": False}},
    {"id": "off-pending-reads-on", "call": "setBirthdaysCalendar", "checked": False,
     "replies": [{"status": 200, "body": {"ok": False, "status": "pending"}}, _STATE_ON],
     "expect": {"checked": True, "disabled": False, "message": True}},
]

BIRTHDAYS_BOX_HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');
const source = fs.readFileSync(process.argv[2], 'utf8');
const scenarios = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));

function response(spec) {
    if (!spec) return Promise.reject(new Error('unexpected extra request'));
    if (spec.transportError) return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve({
        ok: spec.status >= 200 && spec.status < 300,
        status: spec.status,
        json: function() {
            if (spec.body === null) return Promise.reject(new SyntaxError('Unexpected token < in JSON'));
            return Promise.resolve(spec.body);
        }
    });
}

async function flush() {
    for (let i = 0; i < 30; i++) await new Promise(function(r) { setImmediate(r); });
}

async function run(scenario) {
    const requests = [];
    const confirms = [];
    const replies = scenario.replies.slice();
    const attributes = {
        'data-birthdays-account': 'alice@example.com',
        'data-birthdays-status': 'birthdaysCalendarStatus0'
    };
    const status = { textContent: 'left over from an earlier attempt' };
    const box = {
        checked: scenario.checked,
        disabled: false,
        getAttribute: function(name) { return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null; }
    };
    const disabledDuringRequests = [];
    const sandbox = {
        window: { SILENTSUITE_DASHBOARD_CSRF: 'csrf-token' },
        confirm: function(message) { confirms.push(message); return true; },
        alert: function(message) { confirms.push(message); },
        document: { getElementById: function(id) { return id === 'birthdaysCalendarStatus0' ? status : null; } },
        fetch: function(url, init) {
            disabledDuringRequests.push(box.disabled);
            requests.push({
                url: url,
                method: init.method,
                csrf: init.headers['X-SilentSuite-CSRF'],
                contentType: init.headers['Content-Type'] || null,
                body: init.body === undefined ? null : JSON.parse(init.body)
            });
            return response(replies.shift());
        }
    };
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox);
    sandbox[scenario.call](box);
    await flush();
    return {
        id: scenario.id,
        requests: requests,
        confirms: confirms,
        disabledDuringRequests: disabledDuringRequests,
        checked: box.checked,
        disabled: box.disabled,
        message: status.textContent
    };
}

(async function() {
    const results = [];
    for (const scenario of scenarios) results.push(await run(scenario));
    process.stdout.write(JSON.stringify(results));
})().catch(function(err) { console.error(err && err.stack || err); process.exit(1); });
"""

_STATE_REQUEST = {
    "url": "/.web/api/accounts/birthdays?username=alice%40example.com",
    "method": "GET",
    "csrf": "csrf-token",
    "contentType": None,
    "body": None,
}


@pytest.mark.skipif(NODE is None, reason="node is required to run the rendered dashboard JavaScript")
def test_rendered_birthdays_checkbox_always_shows_the_state_read_back(tmp_path, monkeypatch):
    """C5: after any turn on/off outcome (done, pending, skipped, failed, lost response) the box
    shows the state read back from the server; pending never means on by itself; unknown leaves
    the box disabled; a short status line appears only when the re-read state differs from the
    one asked for; nothing asks for confirmation and nothing reports success."""
    import silentsuite_bridge.web as web_module

    _reset_status()
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "creds.json"))
    monkeypatch.setattr(web_module, "_account_fingerprint", lambda _creds, username: f"fingerprint for {username}")
    creds = Credentials()
    creds.set_etebase("alice@example.com", "alice-session", "https://server-a.test")
    creds.save()
    html = web_module._render_dashboard()

    script = tmp_path / "birthdays-box.js"
    script.write_text(
        "\n".join(_extract_js_function(html, name)
                  for name in ("handleJsonResponse", "readBirthdays", "setBirthdaysCalendar")),
        encoding="utf-8",
    )
    scenarios = tmp_path / "scenarios.json"
    scenarios.write_text(json.dumps(BIRTHDAYS_BOX_SCENARIOS), encoding="utf-8")
    harness = tmp_path / "harness.js"
    harness.write_text(BIRTHDAYS_BOX_HARNESS, encoding="utf-8")

    run = subprocess.run([NODE, str(harness), str(script), str(scenarios)], capture_output=True, text=True, timeout=60)

    assert run.returncode == 0, run.stderr
    results = {result["id"]: result for result in json.loads(run.stdout)}
    assert set(results) == {scenario["id"] for scenario in BIRTHDAYS_BOX_SCENARIOS}

    for scenario in BIRTHDAYS_BOX_SCENARIOS:
        result = results[scenario["id"]]
        expect = scenario["expect"]
        if scenario["call"] == "setBirthdaysCalendar":
            wanted = "on" if scenario["checked"] else "off"
            assert result["requests"] == [{
                "url": "/.web/api/accounts/birthdays",
                "method": "POST",
                "csrf": "csrf-token",
                "contentType": "application/json",
                "body": {"username": "alice@example.com", "action": wanted},
            }, _STATE_REQUEST], scenario["id"]
        else:
            assert result["requests"] == [_STATE_REQUEST], scenario["id"]
        assert all(result["disabledDuringRequests"]), scenario["id"]
        assert result["confirms"] == [], scenario["id"]
        assert result["checked"] is expect["checked"], (scenario["id"], result)
        assert result["disabled"] is expect["disabled"], (scenario["id"], result)
        if scenario["call"] == "setBirthdaysCalendar":
            if expect["message"]:
                assert result["message"] in ("Could not turn it on. Try again.", "Could not turn it off. Try again."), result
                assert ("turn it " + wanted) in result["message"], result
            else:
                # The old line is cleared; success is never announced.
                assert result["message"] == "", (scenario["id"], result)


# ---------------------------------------------------------------------------
# Session replaced in the middle of an operation (existing _assert_session_current guard)
# ---------------------------------------------------------------------------


def test_dashboard_session_replaced_after_writing_publishes_nothing_into_the_cache(monkeypatch):
    """CONTROL: the session is current when the turn-off starts but replaced before the cache
    refresh; the result is still reported truthfully and nothing is synced into the replaced
    session's cache."""
    calendar, account = _account()
    service, _calls = _configured_account(monkeypatch, account)
    service._assert_session_current.side_effect = [None, SessionSuperseded("replaced")]

    result = birthdays.set_dashboard_birthdays(BIRTHDAYS_USER, "off")

    assert result.get("status") == "done"
    assert calendar.content == RETIRED
    service.sync_collection_list.assert_not_called()
    service.sync_collection.assert_not_called()


def test_hook_session_replaced_after_writing_publishes_nothing_into_the_cache(monkeypatch):
    """CONTROL: same guard on the post-sync path: a session replaced during the run skips the
    targeted cache refresh (the next regular sync of the new session publishes it)."""
    service = MagicMock(name="sync-service")
    service.username = BIRTHDAYS_USER
    # The cache holds this user's own active Birthdays calendar, so the passive run starts.
    service.list.return_value = [MagicMock(col=_sdk_collection("cal-birthdays", "etebase.vevent", content=ACTIVE))]
    service._assert_session_current.side_effect = [None, SessionSuperseded("replaced")]
    monkeypatch.setattr(birthdays, "reconcile_birthdays",
                        lambda account, username: {"status": "done", "written": ["cal-birthdays"]})

    result = birthdays.reconcile_after_sync(service)

    assert result.get("status") == "done"
    service.sync_collection_list.assert_not_called()
    service.sync_collection.assert_not_called()
