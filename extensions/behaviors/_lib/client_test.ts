import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import { withMockedFetch } from "@swamp-club/swamp-testing";
import { apiRoot, MattermostApiError, MattermostClient } from "./client.ts";

const noSleep = () => Promise.resolve();
const client = (maxRetries = 3) =>
  new MattermostClient({ baseUrl: "https://chat.example.com/", token: "t", maxRetries, sleep: noSleep });

Deno.test("apiRoot accepts a bare address or one ending in /api/v4", () => {
  assertEquals(apiRoot("https://chat.example.com"), "https://chat.example.com/api/v4");
  assertEquals(apiRoot("https://chat.example.com/api/v4/"), "https://chat.example.com/api/v4");
  assertEquals(apiRoot("https://example.com/mm/"), "https://example.com/mm/api/v4");
});

Deno.test("429 is retried for writes too", async () => {
  const { result, calls } = await withMockedFetch([
    new Response("{}", { status: 429, headers: { "X-Ratelimit-Reset": "1" } }),
    Response.json({ id: "x" }, { status: 201 }),
  ], () => client().post("/teams", { name: "a" }));
  assertEquals(result, { id: "x" });
  assertEquals(calls.length, 2);
});

Deno.test("503 is retried for GET but not for POST", async () => {
  const get = await withMockedFetch([
    new Response("", { status: 503 }),
    Response.json([]),
  ], () => client().get("/users"));
  assertEquals(get.calls.length, 2);

  await withMockedFetch([new Response("", { status: 503 }), Response.json({})], async () => {
    await assertRejects(() => client().post("/users", {}), MattermostApiError, "HTTP 503");
  });
});

Deno.test("Mattermost error bodies become readable errors", async () => {
  await withMockedFetch([
    Response.json({
      id: "store.sql_user.save.username_exists.app_error",
      message: "An account with that username already exists.",
      request_id: "req123",
      status_code: 400,
    }, { status: 400 }),
  ], async () => {
    const err = await assertRejects(() => client().post("/users", {}), MattermostApiError);
    assertEquals(err.status, 400);
    assertEquals(err.errorId, "store.sql_user.save.username_exists.app_error");
    assertEquals(
      err.message,
      "Mattermost POST /users failed (HTTP 400): An account with that username already exists. [store.sql_user.save.username_exists.app_error, request req123]",
    );
  });
});

Deno.test("401 mentions the token", async () => {
  await withMockedFetch([Response.json({ message: "Invalid or expired session" }, { status: 401 })], async () => {
    await assertRejects(() => client(0).get("/users/me"), MattermostApiError, "check the token");
  });
});

Deno.test("paginate stops on a short page", async () => {
  const page = (n: number) => Response.json(Array.from({ length: n }, (_, i) => ({ id: String(i) })));
  const { result, calls } = await withMockedFetch([page(200), page(5)], () => client().paginate("/users", {}, 1000));
  assertEquals(result.items.length, 205);
  assertEquals(result.truncated, false);
  assertEquals(calls.length, 2);
  assertEquals(new URL(calls[1].url).searchParams.get("page"), "1");
  assertEquals(new URL(calls[1].url).searchParams.get("per_page"), "200");
});

Deno.test("paginate flags truncation when the limit cuts it short", async () => {
  const page = (n: number) => Response.json(Array.from({ length: n }, (_, i) => ({ id: String(i) })));
  const { result } = await withMockedFetch([page(200), page(5)], () => client().paginate("/users", {}, 200));
  assertEquals(result.items.length, 200);
  assertEquals(result.truncated, true);
});

Deno.test("paginate at exactly the limit looks ahead and reports no truncation when nothing is left", async () => {
  const page = (n: number) => Response.json(Array.from({ length: n }, (_, i) => ({ id: String(i) })));
  const { result, calls } = await withMockedFetch([page(200), page(0)], () => client().paginate("/users", {}, 200));
  assertEquals(result.truncated, false);
  assertEquals(calls.length, 2);
});

const TOKEN = "abcdefghij1234567890abcdef";

Deno.test("a token with a line break is refused without echoing it", () => {
  const err = assertThrows(() =>
    new MattermostClient({ baseUrl: "https://chat.example.com", token: "abc\nSECRETPART" })
  );
  assertEquals(String(err).includes("SECRETPART"), false);
});

Deno.test("the token is removed from network errors and response bodies", async () => {
  const c = new MattermostClient({ baseUrl: "https://chat.example.com", token: TOKEN, maxRetries: 0, sleep: noSleep });
  await withMockedFetch(() => Promise.reject(new TypeError(`bad header "Bearer ${TOKEN}"`)), async () => {
    const err = await assertRejects(() => c.get("/users/me"), MattermostApiError);
    assertEquals(err.message.includes(TOKEN), false);
    assertStringIncludes(err.message, "[token]");
  });
  await withMockedFetch([Response.json({ message: `bad token ${TOKEN}` }, { status: 401 })], async () => {
    const err = await assertRejects(() => c.get("/users/me"), MattermostApiError);
    assertEquals(err.message.includes(TOKEN), false);
  });
});

Deno.test("a cancelled run stops waiting between retries", async () => {
  const ctl = new AbortController();
  const c = new MattermostClient({
    baseUrl: "https://chat.example.com",
    token: TOKEN,
    maxRetries: 3,
    signal: ctl.signal,
  });
  await withMockedFetch(() => {
    setTimeout(() => ctl.abort(new Error("cancelled")), 10);
    return new Response("", { status: 429, headers: { "Retry-After": "30" } });
  }, async () => {
    const started = Date.now();
    await assertRejects(() => c.get("/users"), Error, "cancelled");
    assertEquals(Date.now() - started < 5000, true);
  });
});
