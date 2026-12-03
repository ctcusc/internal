import { readFile } from "node:fs/promises";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { getPlatformProxy } from "wrangler";
import { createIdentitySession, IDENTITY_COOKIE } from "@/server/auth/identity";
import { createSession, SESSION_COOKIE } from "@/server/auth/session";
import type { Database } from "@/server/data/db";
import { createLink, getLink, listLinks } from "@/server/data/links";
import {
  checkIn,
  createEvent,
  getEvent,
  listAttendance,
  listEvents,
  type AttendanceEvent,
  type CheckIn,
} from "@/server/data/attendance";
import { POST as postLink } from "@/app/api/links/route";
import { GET as getEvents, POST as postEvent } from "@/app/api/events/route";
import { GET as getEventDetails } from "@/app/api/events/[id]/route";
import {
  GET as getAttendance,
  POST as postAttendance,
} from "@/app/api/events/[id]/attendance/route";

const state = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  db: null as Database | null,
}));
const sessionSecret = "a-test-server-secret-at-least-32-characters";
const clubConfig = { sitePassword: "a-test-club-password", sessionSecret };
const organizer = { sub: "123", email: "organizer@usc.edu", name: "Organizer" };
const attendee = { sub: "456", email: "attendee@usc.edu", name: "Attendee" };
vi.mock("@/server/auth/config", () => ({
  getAuthConfig: () => clubConfig,
  getGoogleConfig: () => ({
    clientId: "id",
    clientSecret: "secret",
    sessionSecret,
  }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = state.cookies.get(name);
      return value ? { value } : undefined;
    },
  }),
}));
vi.mock("@/server/data/db", () => ({ getDatabase: async () => state.db }));
let dispose: () => Promise<void>;
let organizerToken: string;
let attendeeToken: string;
let clubToken: string;

beforeAll(async () => {
  [organizerToken, attendeeToken, clubToken] = await Promise.all([
    createIdentitySession(sessionSecret, organizer),
    createIdentitySession(sessionSecret, attendee),
    createSession(clubConfig),
  ]);
  const proxy = await getPlatformProxy<{
    DB: Database & { exec(sql: string): Promise<unknown> };
  }>({ persist: false });
  dispose = proxy.dispose;
  state.db = proxy.env.DB;
  const migration = await readFile(
    new URL("../migrations/0001_links_and_attendance.sql", import.meta.url),
    "utf8",
  );
  await proxy.env.DB.exec(migration.replaceAll("\n", " "));
}, 30_000);
afterAll(async () => {
  await dispose?.();
});
beforeEach(async () => {
  vi.stubEnv("CTC_ORGANIZER_EMAILS", "first@usc.edu, ORGANIZER@USC.EDU ,");
  state.cookies = new Map([
    [IDENTITY_COOKIE, organizerToken],
    [SESSION_COOKIE, clubToken],
  ]);
  for (const table of [
    "attendance_check_ins",
    "attendance_events",
    "short_links",
  ]) {
    await state.db!.prepare(`DELETE FROM ${table}`).bind().first();
  }
});
afterEach(() => vi.unstubAllEnvs());

it("persists links and rejects duplicate codes", async () => {
  const link = await createLink({
    url: "https://example.com/path?q=1",
    code: "workshop",
  });
  expect(await getLink("workshop")).toEqual(link);
  expect(await listLinks()).toEqual([link]);
  await expect(
    createLink({ url: "https://example.org", code: "workshop" }),
  ).rejects.toMatchObject({ status: 409 });
  expect(await getLink("unknown")).toBeNull();
});
it("paginates links", async () => {
  const first = await createLink({
    url: "https://example.com",
    code: "example-one",
  });
  const second = await createLink({
    url: "https://example.org",
    code: "example-two",
  });
  expect(first.code).not.toBe(second.code);
  expect(await listLinks({ limit: 1 })).toHaveLength(1);
  expect(await listLinks({ limit: 1, offset: 2 })).toEqual([]);
  await expect(listLinks({ limit: 101 })).rejects.toMatchObject({
    status: 400,
  });
});
it.each([
  "javascript:alert(1)",
  "data:text/html,hi",
  "https://user:pass@example.com",
  "not a url",
])("rejects unsafe or invalid URL %s", async (url) => {
  await expect(createLink({ url, code: "unsafe" })).rejects.toMatchObject({
    status: 400,
  });
});
it("keeps attendance per event and deduplicates email case-insensitively", async () => {
  const event = await createEvent({
    name: "Workshop",
    starts_at: "2026-10-25T17:00:00-07:00",
  });
  const other = await createEvent({
    name: "Meeting",
    starts_at: "2026-10-26T00:00:00Z",
  });
  expect((await getEvent(event.id))?.starts_at).toBe(
    "2026-10-26T00:00:00.000Z",
  );
  expect(await listEvents()).toHaveLength(2);
  const first = await checkIn(event.id, {
    name: "Jane",
    email: "JANE@example.com",
  });
  const repeated = await checkIn(event.id, {
    name: "Jane Doe",
    email: "jane@example.com",
  });
  expect(repeated.checked_in_at).toBe(first.checked_in_at);
  expect(repeated.name).toBe("Jane Doe");
  expect(await listAttendance(event.id)).toEqual([repeated]);
  expect(await listAttendance(other.id)).toEqual([]);
  await checkIn(other.id, { name: "Jane", email: "jane@example.com" });
  expect(await listAttendance(other.id)).toHaveLength(1);
});
it("rejects invalid attendance and unknown events", async () => {
  await expect(
    checkIn(crypto.randomUUID(), { name: "Jane", email: "jane@example.com" }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    createEvent({ name: "", starts_at: "bad date" }),
  ).rejects.toMatchObject({ status: 400 });
  const event = await createEvent({
    name: "Meeting",
    starts_at: "2026-10-26T00:00:00Z",
  });
  await expect(
    checkIn(event.id, { name: "Jane", email: "bad" }),
  ).rejects.toMatchObject({ status: 400 });
});
it("requires login for every private read and write helper", async () => {
  state.cookies.clear();
  for (const call of [
    () => createLink({ url: "https://example.com", code: "example-one" }),
    () => listLinks(),
    () => getLink("abc"),
    () => listEvents(),
    () => getEvent(crypto.randomUUID()),
    () =>
      checkIn(crypto.randomUUID(), { name: "Jane", email: "jane@example.com" }),
  ])
    await expect(call()).rejects.toMatchObject({ status: 401 });
  await expect(
    createEvent({ name: "Event", starts_at: "2026-10-26T00:00:00Z" }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(listAttendance(crypto.randomUUID())).rejects.toMatchObject({
    status: 403,
  });
});

const eventsUrl = "https://internal.ctcusc.com/api/events";
const newEvent = { name: "Workshop", starts_at: "2026-10-26T00:00:00Z" };

function eventWrite(url: string, body: unknown) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

it("lets an organizer create an event and read its roster while a regular USC user can view and check in", async () => {
  state.cookies.delete(SESSION_COOKIE);
  const created = await postEvent(eventWrite(eventsUrl, newEvent));
  expect(created.status).toBe(201);
  const { event } = (await created.json()) as { event: AttendanceEvent };
  const eventUrl = `${eventsUrl}/${event.id}`;
  const rosterUrl = `${eventUrl}/attendance`;
  const context = { params: Promise.resolve({ id: event.id }) };

  state.cookies.set(IDENTITY_COOKIE, attendeeToken);
  const events = await getEvents(new Request(eventsUrl));
  expect(events.status).toBe(200);
  expect(await events.json()).toEqual({ events: [event] });
  const details = await getEventDetails(new Request(eventUrl), context);
  expect(details.status).toBe(200);
  expect(await details.json()).toEqual({ event });

  const checkIn = await postAttendance(
    eventWrite(rosterUrl, { name: attendee.name, email: attendee.email }),
    context,
  );
  expect(checkIn.status).toBe(200);
  const checkedIn = (await checkIn.json()) as { checkIn: CheckIn };
  expect(checkedIn.checkIn).toMatchObject({
    email: attendee.email,
    name: attendee.name,
  });
  expect(checkedIn.checkIn.checked_in_at).toEqual(expect.any(String));
  expect((await postEvent(eventWrite(eventsUrl, newEvent))).status).toBe(403);
  await expect(createEvent(newEvent)).rejects.toMatchObject({ status: 403 });
  await expect(listAttendance(event.id)).rejects.toMatchObject({ status: 403 });
  const forbidden = await getAttendance(new Request(rosterUrl), context);
  expect(forbidden.status).toBe(403);
  expect(forbidden.headers.get("Cache-Control")).toBe("no-store");
  expect(await forbidden.json()).toEqual({
    error: "CTC organizer access required.",
  });

  state.cookies.set(IDENTITY_COOKIE, organizerToken);
  const roster = await getAttendance(new Request(rosterUrl), context);
  expect(roster.status).toBe(200);
  expect(await roster.json()).toEqual({ attendance: [checkedIn.checkIn] });
});

it.each(["signed out", "club-password only"])(
  "denies attendance API access when %s",
  async (session) => {
    const event = await createEvent(newEvent);
    const eventUrl = `${eventsUrl}/${event.id}`;
    const rosterUrl = `${eventUrl}/attendance`;
    const context = { params: Promise.resolve({ id: event.id }) };
    state.cookies.delete(IDENTITY_COOKIE);
    if (session === "signed out") state.cookies.delete(SESSION_COOKIE);

    expect((await postEvent(eventWrite(eventsUrl, null))).status).toBe(403);
    const forbidden = await getAttendance(new Request(rosterUrl), context);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({
      error: "CTC organizer access required.",
    });
    expect((await getEvents(new Request(eventsUrl))).status).toBe(401);
    expect((await getEventDetails(new Request(eventUrl), context)).status).toBe(
      401,
    );
    expect(
      (await postAttendance(eventWrite(rosterUrl, null), context)).status,
    ).toBe(401);
  },
);

it.each([undefined, " , ", "other-organizer@usc.edu"])(
  "denies organizer actions without an exact allowlist match (%s)",
  async (allowlist) => {
    vi.stubEnv("CTC_ORGANIZER_EMAILS", allowlist);
    expect((await postEvent(eventWrite(eventsUrl, newEvent))).status).toBe(403);
    const events = await getEvents(new Request(eventsUrl));
    expect(events.status).toBe(200);
    expect(await events.json()).toEqual({ events: [] });
  },
);

it("handles JSON, auth, cross-origin writes, and oversized requests", async () => {
  const request = (body: string, headers: Record<string, string> = {}) =>
    new Request("https://internal.ctcusc.com/api/links", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body,
    });
  expect(
    (await postLink(request('{"url":"https://example.com","code":"example"}')))
      .status,
  ).toBe(201);
  expect((await postLink(request("{"))).status).toBe(400);
  expect((await postLink(request("[]"))).status).toBe(400);
  expect(
    (await postLink(request("{}", { Origin: "https://other.example" }))).status,
  ).toBe(403);
  expect(
    (await postLink(request("{}", { "Content-Type": "text/plain" }))).status,
  ).toBe(415);
  expect((await postLink(request(" ".repeat(16_385)))).status).toBe(413);
  state.cookies.delete(SESSION_COOKIE);
  expect((await postLink(request("{}"))).status).toBe(401);
});
