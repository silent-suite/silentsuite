from .dav_xml import C, D
from .test_dav import BASE, FULL_ID, HOME, NS, ical, multiget, property_values, propfind, request, rows
from .test_dav import mixed_wire, wire  # noqa: F401

TASKS = f"{HOME}{FULL_ID}/tasks-2/"
EVENTS = f"{HOME}{FULL_ID}/events-1/"
TASK = "\r\n".join((
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VTODO",
    "UID:synthetic-task", "DTSTAMP:20261101T120000Z", "DUE;VALUE=DATE:20261211",
    "SUMMARY:Write a task", "END:VTODO", "END:VCALENDAR", "",
))


def task_query(client, path=TASKS, time_range=""):
    return request(
        client, "REPORT", path, account="full", depth="1",
        body=f'<c:calendar-query {NS}><d:prop><d:getetag/><c:calendar-data/></d:prop>'
        '<c:filter><c:comp-filter name="VCALENDAR">'
        f'<c:comp-filter name="VTODO">{time_range}</c:comp-filter>'
        '</c:comp-filter></c:filter></c:calendar-query>',
    )


def test_tasks_and_events_are_separate_calendars(mixed_wire):
    client, store = mixed_wire
    properties = "<d:resourcetype/><c:supported-calendar-component-set/>"
    discovered = rows(propfind(client, f"{HOME}{FULL_ID}/", properties, depth="1", account="full"))
    assert set(discovered) == {f"{HOME}{FULL_ID}/", EVENTS, TASKS}
    assert property_values(discovered[TASKS])[C + "supported-calendar-component-set"][0].get("name") == "VTODO"
    assert property_values(discovered[EVENTS])[C + "supported-calendar-component-set"][0].get("name") == "VEVENT"

    name = "shared.ics"
    task_path = TASKS + name
    event_path = EVENTS + name
    for path, body in ((event_path, ical()), (task_path, TASK)):
        created = request(
            client, "PUT", path, account="full", body=body,
            headers={"Content-Type": "text/calendar", "If-None-Match": "*"},
        )
        assert created.status_code == 201
    assert [call[1] for call in store.calls] == ["events-1", "tasks-2"]
    queried = rows(task_query(client))
    assert set(queried) == {task_path}
    assert property_values(queried[task_path])[C + "calendar-data"].text == TASK

    results = rows(multiget(client, TASKS, task_path, event_path, account="full"))
    assert results[event_path].findtext(D + "status") == "HTTP/1.1 404 Not Found"
    assert property_values(results[task_path])[C + "calendar-data"].text == TASK
    assert task_query(client, EVENTS).status_code == 403
    assert task_query(client, time_range='<c:time-range start="20261201T000000Z"/>').status_code == 403
    assert request(
        client, "PUT", TASKS + "event.ics", account="full", body=ical(),
        headers={"Content-Type": "text/calendar"},
    ).status_code == 403
    assert request(client, "GET", BASE + f"calendars/{FULL_ID}/full/{name}", account="full").status_code == 404
