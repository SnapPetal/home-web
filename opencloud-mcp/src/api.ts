import { randomUUID } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import ICAL from "ical.js";
import type { ServerConfig } from "./config.js";
import type { Credentials } from "./secrets.js";

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: false,
  parseTagValue: false,
  trimValues: false,
  isArray: (name: string) => ["response", "propstat"].includes(name),
});
const envelope = (body: string) =>
  `<?xml version="1.0" encoding="utf-8"?>${body}`;
const propfind = (props: string) =>
  envelope(
    `<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>${props}</d:prop></d:propfind>`,
  );
export function responses(
  xml: string,
): Array<{ href: string; props: Record<string, any> }> {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml))
    throw new Error("Unsupported XML declaration");
  const root = parser.parse(xml).multistatus;
  // A successful calendar REPORT can contain no matching resources. The XML
  // parser represents an empty element as "", or as an attributes-only object
  // when namespace declarations are present.
  if (
    root === "" ||
    (root &&
      typeof root === "object" &&
      !Array.isArray(root) &&
      Object.keys(root).every((key) => key.startsWith("@_")))
  )
    return [];
  if (!root || !Array.isArray(root.response))
    throw new Error("Invalid DAV response");
  return root.response.map((row: any) => ({
    href: String(row.href || ""),
    props: Object.assign(
      {},
      ...(row.propstat || [])
        .filter((p: any) => /\s200\s/.test(p.status))
        .map((p: any) => p.prop || {}),
    ),
  }));
}
export function safeUrl(origin: string, path: string, prefix: string): URL {
  const url = new URL(path, origin);
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.startsWith(prefix)
  )
    throw new Error("Resource must stay within the configured OpenCloud API");
  // Reject encoded separators and traversal even after multiple decoding passes.
  let decoded = url.pathname;
  for (let n = 0; n < 4; n++) {
    if (
      /%2f|%5c/i.test(decoded) ||
      decoded.includes("\\") ||
      decoded.split("/").some((x) => x === ".." || x === ".")
    )
      throw new Error("Invalid resource path");
    const next = decodeURIComponent(decoded);
    if (next === decoded) break;
    decoded = next;
  }
  if (!decoded.startsWith(prefix)) throw new Error("Invalid resource path");
  return url;
}
export interface EventInput {
  summary: string;
  start: string;
  end: string;
  description?: string;
  location?: string;
}
function time(value: string): InstanceType<typeof ICAL.Time> {
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}Z)?$/.test(value))
    throw new Error(
      "Use YYYY-MM-DD for all-day dates or YYYY-MM-DDTHH:mm:ssZ for UTC times",
    );
  const t = ICAL.Time.fromString(value, undefined);
  if (t.toString() !== value) throw new Error("Invalid date");
  return t;
}
export function eventCalendar(input: EventInput, existing?: string): string {
  const start = time(input.start),
    end = time(input.end);
  if (start.isDate !== end.isDate || start.compare(end) >= 0)
    throw new Error("End must follow start using the same date format");
  const cal = existing
    ? new ICAL.Component(ICAL.parse(existing))
    : new ICAL.Component(["vcalendar", [], []]);
  if (cal.name !== "vcalendar") throw new Error("Invalid calendar object");
  let events = cal.getAllSubcomponents("vevent");
  if (
    existing &&
    (events.length !== 1 ||
      events[0].hasProperty("rrule") ||
      events[0].hasProperty("rdate") ||
      events[0].hasProperty("recurrence-id") ||
      events[0].hasProperty("organizer") ||
      events[0].hasProperty("attendee"))
  )
    throw new Error(
      "Recurring events and invitations must be edited in your calendar app",
    );
  if (!existing) {
    cal.updatePropertyWithValue("version", "2.0");
    cal.updatePropertyWithValue("prodid", "-//HomeWeb//OpenCloud MCP//EN");
    const component = new ICAL.Component(["vevent", [], []]);
    cal.addSubcomponent(component);
    events = [component];
    component.updatePropertyWithValue("uid", randomUUID() + "@opencloud-mcp");
  }
  const event = events[0];
  event.updatePropertyWithValue("summary", input.summary);
  event.updatePropertyWithValue("dtstart", start);
  event.updatePropertyWithValue("dtend", end);
  event.updatePropertyWithValue(
    "dtstamp",
    ICAL.Time.fromJSDate(new Date(), true),
  );
  event.updatePropertyWithValue(
    "sequence",
    Number(event.getFirstPropertyValue("sequence") || 0) + 1,
  );
  for (const name of ["description", "location"] as const)
    if (input[name] !== undefined)
      event.updatePropertyWithValue(name, input[name]);
  return cal.toString();
}
export class OpenCloudApi {
  constructor(
    private config: ServerConfig,
    private credentials: () => Credentials,
    private fetcher: typeof fetch = fetch,
  ) {}
  private async request(
    path: string,
    prefix: string,
    method = "GET",
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<{ body: string; etag: string | null; type: string }> {
    const url = safeUrl(this.config.origin, path, prefix);
    const { username, token } = this.credentials();
    const res = await this.fetcher(url, {
      method,
      headers: {
        Authorization:
          "Basic " + Buffer.from(`${username}:${token}`).toString("base64"),
        ...headers,
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(
        res.status === 412
          ? "The event changed. Read it again before editing."
          : `OpenCloud API returned HTTP ${res.status}`,
      );
    }
    const limit = this.config.maxResponseBytes;
    if (Number(res.headers.get("content-length")) > limit) {
      await res.body?.cancel();
      throw new Error("Response is too large; narrow the request");
    }
    const reader = res.body?.getReader();
    let length = 0;
    const chunks: Uint8Array[] = [];
    if (reader)
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.length;
          if (length > limit)
            throw new Error("Response is too large; narrow the request");
          chunks.push(value);
        }
      } finally {
        await reader.cancel();
      }
    return {
      body: Buffer.concat(chunks).toString("utf8"),
      etag: res.headers.get("etag"),
      type: res.headers.get("content-type") || "",
    };
  }
  async listSpaces(): Promise<unknown> {
    return JSON.parse(
      (await this.request("/graph/v1.0/me/drives", "/graph/v1.0/me/drives"))
        .body,
    );
  }
  async listFiles(path: string): Promise<unknown> {
    const res = await this.request(
      path,
      "/dav/spaces/",
      "PROPFIND",
      { "Content-Type": "application/xml", Depth: "1" },
      propfind(
        "<d:displayname/><d:resourcetype/><d:getcontentlength/><d:getcontenttype/><d:getetag/>",
      ),
    );
    return responses(res.body).map((x) => ({
      path: safeUrl(this.config.origin, x.href, "/dav/spaces/").pathname,
      ...x.props,
    }));
  }
  async readFile(path: string): Promise<unknown> {
    const res = await this.request(path, "/dav/spaces/");
    if (
      !/^(text\/|application\/(json|xml|[^;]+\+xml|[^;]+\+json))/i.test(
        res.type,
      )
    )
      throw new Error("Only text, JSON and XML files can be read");
    return { path, etag: res.etag, content: res.body };
  }
  private async properties(path: string, props: string, depth = "0") {
    return responses(
      (
        await this.request(
          path,
          "/caldav/",
          "PROPFIND",
          { "Content-Type": "application/xml", Depth: depth },
          propfind(props),
        )
      ).body,
    );
  }
  async listCalendars(): Promise<unknown> {
    const principal = (
      await this.properties("/caldav/", "<d:current-user-principal/>")
    )[0]?.props["current-user-principal"]?.href;
    if (typeof principal !== "string")
      throw new Error("Calendar principal discovery failed");
    const home = (await this.properties(principal, "<c:calendar-home-set/>"))[0]
      ?.props["calendar-home-set"]?.href;
    if (typeof home !== "string")
      throw new Error("Calendar home discovery failed");
    return (
      await this.properties(
        home,
        "<d:displayname/><d:resourcetype/><c:supported-calendar-component-set/>",
        "1",
      )
    )
      .filter((x) => Object.hasOwn(x.props.resourcetype || {}, "calendar"))
      .map((x) => ({
        path: safeUrl(this.config.origin, x.href, "/caldav/").pathname,
        ...x.props,
      }));
  }
  async searchEvents(
    calendar: string,
    start: string,
    end: string,
  ): Promise<unknown> {
    const a = time(start),
      b = time(end);
    if (
      a.isDate ||
      b.isDate ||
      a.compare(b) >= 0 ||
      b.toUnixTime() - a.toUnixTime() > 366 * 86400
    )
      throw new Error("Use a UTC time range of at most 366 days");
    const compact = (x: string) => x.replace(/[-:]/g, "");
    const query = envelope(
      `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${compact(start)}" end="${compact(end)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`,
    );
    return responses(
      (
        await this.request(
          calendar,
          "/caldav/",
          "REPORT",
          { "Content-Type": "application/xml", Depth: "1" },
          query,
        )
      ).body,
    ).map((x) => ({
      path: safeUrl(this.config.origin, x.href, "/caldav/").pathname,
      etag: x.props.getetag,
      ical: x.props["calendar-data"],
    }));
  }
  async readEvent(
    path: string,
  ): Promise<{ path: string; etag: string | null; ical: string }> {
    const res = await this.request(path, "/caldav/");
    if (!res.body.startsWith("BEGIN:VCALENDAR"))
      throw new Error("Not a calendar event");
    return { path, etag: res.etag, ical: res.body };
  }
  private etag(value: string): void {
    if (!/^"[^"\r\n]+"$/.test(value))
      throw new Error("An exact strong ETag from read_event is required");
  }
  private async calendar(path: string): Promise<void> {
    if (!path.endsWith("/")) throw new Error("Calendar path must end with /");
    const props = await this.properties(path, "<d:resourcetype/>");
    if (
      !props.some((x) => Object.hasOwn(x.props.resourcetype || {}, "calendar"))
    )
      throw new Error("Not a calendar collection");
  }
  async createEvent(calendar: string, input: EventInput): Promise<unknown> {
    await this.calendar(calendar);
    const path = calendar + randomUUID() + ".ics";
    const res = await this.request(
      path,
      "/caldav/",
      "PUT",
      { "Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*" },
      eventCalendar(input),
    );
    return { path, etag: res.etag };
  }
  private async eventParent(path: string): Promise<void> {
    const url = safeUrl(this.config.origin, path, "/caldav/");
    if (!url.pathname.endsWith(".ics"))
      throw new Error("An individual .ics event path is required");
    await this.calendar(
      url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1),
    );
  }
  async updateEvent(
    path: string,
    etag: string,
    input: EventInput,
  ): Promise<unknown> {
    this.etag(etag);
    await this.eventParent(path);
    const current = await this.readEvent(path);
    if (current.etag !== etag)
      throw new Error("The event changed. Read it again before editing.");
    const res = await this.request(
      path,
      "/caldav/",
      "PUT",
      { "Content-Type": "text/calendar; charset=utf-8", "If-Match": etag },
      eventCalendar(input, current.ical),
    );
    return { path, etag: res.etag };
  }
  async deleteEvent(path: string, etag: string): Promise<unknown> {
    this.etag(etag);
    await this.eventParent(path);
    const current = await this.readEvent(path);
    if (current.etag !== etag)
      throw new Error("The event changed. Read it again before deleting.");
    const cal = new ICAL.Component(ICAL.parse(current.ical));
    const events = cal.getAllSubcomponents("vevent");
    if (
      !events.length ||
      cal
        .getAllSubcomponents()
        .some((x) => !["vevent", "vtimezone"].includes(x.name))
    )
      throw new Error("Not an event-only resource");
    if (
      events.some(
        (e) => e.hasProperty("attendee") || e.hasProperty("organizer"),
      )
    )
      throw new Error("Invitations must be deleted in your calendar app");
    await this.request(path, "/caldav/", "DELETE", { "If-Match": etag });
    return { deleted: true, path };
  }
}

