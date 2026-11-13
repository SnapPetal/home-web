import assert from "node:assert/strict";
import { test } from "node:test";
import ICAL from "ical.js";
import { eventCalendar, OpenCloudApi, responses, safeUrl } from "../src/api.js";
import { loadConfig } from "../src/config.js";
const origin = "https://files.thonbecker.biz";
const event = {
  summary: "Dinner, with family",
  start: "2026-11-02T00:00:00Z",
  end: "2026-11-02T01:00:00Z",
  description: "One\nTwo",
};
test("DAV paths cannot leak credentials to another origin or API", () => {
  for (const path of [
    "https://evil.example/caldav/",
    "//evil.example/caldav/",
    "/graph/v1.0/me",
    "/caldav/%252f..%252fgraph",
    "/caldav/x?token=oops",
    "/caldav/x#fragment",
  ])
    assert.throws(() => safeUrl(origin, path, "/caldav/"));
  assert.equal(
    safeUrl(origin, "/caldav/user/calendar/abc.ics", "/caldav/").origin,
    origin,
  );
});
test("DAV parser uses only successful properties and rejects entity declarations", () => {
  const parsed = responses(
    '<d:multistatus xmlns:d="DAV:"><d:response><d:href>/caldav/a/</d:href><d:propstat><d:prop><d:displayname>Work &amp; Home</d:displayname></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:getetag>bad</d:getetag></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response></d:multistatus>',
  );
  assert.equal(parsed[0].props.displayname, "Work & Home");
  assert.equal(parsed[0].props.getetag, undefined);
  assert.throws(() => responses("<!DOCTYPE x><multistatus/>"));
});
test("event serialization handles text escaping, all-day dates and unrelated fields", () => {
  const original = eventCalendar(event);
  const cal = new ICAL.Component(ICAL.parse(original));
  const component = cal.getFirstSubcomponent("vevent")!;
  assert.equal(component.getFirstPropertyValue("description"), "One\nTwo");
  component.updatePropertyWithValue("categories", "Family");
  const changed = new ICAL.Component(
    ICAL.parse(
      eventCalendar({ ...event, summary: "New title" }, cal.toString()),
    ),
  ).getFirstSubcomponent("vevent")!;
  assert.equal(
    changed.getFirstPropertyValue("uid"),
    component.getFirstPropertyValue("uid"),
  );
  assert.equal(changed.getFirstPropertyValue("categories"), "Family");
  const allDay = eventCalendar({
    ...event,
    start: "2026-11-02",
    end: "2026-11-03",
  });
  assert.match(allDay, /DTEND;VALUE=DATE:20261103/);
  assert.throws(() => eventCalendar({ ...event, end: event.start }));
  assert.throws(() => eventCalendar({ ...event, start: "2026-02-31" }));
  component.updatePropertyWithValue("organizer", "mailto:owner@example.com");
  assert.throws(
    () => eventCalendar(event, cal.toString()),
    /Invitations|invitations/,
  );
});
test("updates protect concurrent changes with ETags; create never overwrites", async () => {
  const calls: Array<{ method?: string; headers: Headers; body: unknown }> = [];
  const mock = (async (_url: unknown, init: RequestInit) => {
    calls.push({
      method: init.method,
      headers: new Headers(init.headers),
      body: init.body,
    });
    if (init.method === "GET")
      return new Response(eventCalendar(event), {
        headers: { etag: '"version-2"' },
      });
    if (init.method === "PROPFIND")
      return new Response(
        "<multistatus><response><href>/caldav/u/cal/</href><propstat><prop><resourcetype><calendar/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>",
      );
    return new Response(null, {
      status: 201,
      headers: { etag: '"version-3"' },
    });
  }) as typeof fetch;
  const api = new OpenCloudApi(
    loadConfig({}),
    () => ({ username: "thonbecker", token: "test-only" }),
    mock,
  );
  await assert.rejects(
    api.updateEvent("/caldav/u/cal/a.ics", '"version-1"', event),
    /changed/,
  );
  assert.equal(calls.filter((x) => x.method === "PUT").length, 0);
  await api.updateEvent("/caldav/u/cal/a.ics", '"version-2"', event);
  assert.equal(calls.at(-1)?.headers.get("if-match"), '"version-2"');
  await api.createEvent("/caldav/u/cal/", event);
  assert.equal(calls.at(-1)?.headers.get("if-none-match"), "*");
  await assert.rejects(api.deleteEvent("/caldav/u/cal/a.ics", "*"), /ETag/);
  await assert.rejects(
    api.deleteEvent("/caldav/u/cal/", '"version-2"'),
    /individual/,
  );
  await assert.rejects(
    api.updateEvent("/caldav/u/cal/", '"version-2"', event),
    /individual/,
  );
});
test("API bounds responses, uses no redirects, and refuses binary file contents", async () => {
  const mock = (async (_url: unknown, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).has("authorization"), true);
    return new Response("binary", {
      headers: { "content-type": "application/octet-stream" },
    });
  }) as typeof fetch;
  const api = new OpenCloudApi(
    loadConfig({}),
    () => ({ username: "u", token: "test-only" }),
    mock,
  );
  await assert.rejects(api.readFile("/dav/spaces/id/file"), /Only text/);
  const large = new OpenCloudApi(
    loadConfig({ MAX_RESPONSE_BYTES: "4" }),
    () => ({ username: "u", token: "test-only" }),
    mock,
  );
  await assert.rejects(large.readFile("/dav/spaces/id/file"), /too large/);
});

test("DAV parser accepts empty multistatus but still rejects unexpected responses", () => {
  for (const xml of [
    "<multistatus/>",
    '<d:multistatus xmlns:d="DAV:"/>',
    '<?xml version="1.0" encoding="utf-8"?><multistatus xmlns="DAV:"></multistatus>',
  ]) assert.deepEqual(responses(xml), []);
  for (const xml of [
    "",
    "<html/>",
    '<error xmlns="DAV:"/>',
    "<multistatus><unexpected/></multistatus>",
  ])
    assert.throws(() => responses(xml), /Invalid DAV response/);
  assert.throws(
    () => responses("<!DOCTYPE x><multistatus/>"),
    /Unsupported XML declaration/,
  );
});

test("calendar search returns an empty list when REPORT has no matches", async () => {
  const api = new OpenCloudApi(
    loadConfig({}),
    () => ({ username: "u", token: "test-only" }),
    (async (_url: unknown, init: RequestInit) => {
      assert.equal(init.method, "REPORT");
      return new Response('<?xml version="1.0"?><multistatus xmlns="DAV:"/>', {
        status: 207,
        headers: { "content-type": "application/xml; charset=utf-8" },
      });
    }) as typeof fetch,
  );
  assert.deepEqual(
    await api.searchEvents(
      "/caldav/u/bookings/",
      "2026-11-13T00:00:00Z",
      "2027-11-13T00:00:00Z",
    ),
    [],
  );
});
