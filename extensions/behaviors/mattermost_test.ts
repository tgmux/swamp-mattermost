import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { createModelTestContext, withMockedFetch } from "@swamp-club/swamp-testing";
import { behavior } from "./mattermost.ts";
import { FakeMattermost } from "./_lib/fake_server_test_util.ts";

const globalArgs = { url: "https://chat.example.com", token: "test-token", timeoutMs: 5000, maxRetries: 0 };

// deno-lint-ignore no-explicit-any
type AnyMethod = { execute: (args: any, ctx: any) => Promise<{ dataHandles?: unknown[] }> };
const methods = behavior.methods as unknown as Record<string, AnyMethod>;

/** Runs one method against `server`, with the method's defaults applied. */
async function run(server: FakeMattermost, method: string, args: Record<string, unknown> = {}) {
  const t = createModelTestContext({ globalArgs, methodName: method });
  // deno-lint-ignore no-explicit-any
  const parsed = (behavior.methods as any)[method].arguments.parse(args);
  const { calls } = await withMockedFetch(server.handle, () => methods[method].execute(parsed, t.context));
  return { ...t, calls };
}

function written(t: { getWrittenResources: () => Array<{ specName: string; name: string; data: unknown }> }) {
  return t.getWrittenResources().map((r) => ({
    spec: r.specName,
    name: r.name,
    data: r.data as Record<string, unknown>,
  }));
}

// ------------------------------------------------------------------ users

Deno.test("create_user creates a new account and never stores the password", async () => {
  const server = new FakeMattermost();
  const t = await run(server, "create_user", { username: "alice", email: "alice@example.com", password: "s3cret-pw" });
  const [rec] = written(t);
  assertEquals(rec.spec, "user");
  assertEquals(rec.name, "user-alice");
  assertEquals(rec.data.active, true);
  assert(!JSON.stringify(rec.data).includes("s3cret-pw"));
  assertEquals(server.writes(), ["POST /users"]);
  assertEquals(t.calls[0].headers["authorization"], "Bearer test-token");
});

Deno.test("create_user leaves an existing account alone", async () => {
  const server = new FakeMattermost();
  server.addUser("alice", { email: "other@example.com" });
  const t = await run(server, "create_user", { username: "alice", email: "alice@example.com", password: "x" });
  assertEquals(server.writes(), []);
  assertEquals(written(t)[0].data.email, "other@example.com");
  assert(t.getLogsByLevel("warning").some((l) => l.message.includes("different email")));
});

Deno.test("create_user needs a password or an auth service", async () => {
  const server = new FakeMattermost();
  await assertRejects(
    () => run(server, "create_user", { username: "bob", email: "bob@example.com" }),
    Error,
    "password",
  );
});

Deno.test("get_user finds users by id, @username and email", async () => {
  const server = new FakeMattermost();
  const u = server.addUser("carol");
  for (const ref of [u.id as string, "@carol", "carol@example.com"]) {
    const t = await run(server, "get_user", { user: ref });
    assertEquals(written(t)[0].data.id, u.id);
  }
});

Deno.test("get_user fails clearly for an unknown user", async () => {
  await assertRejects(
    () => run(new FakeMattermost(), "get_user", { user: "nobody" }),
    Error,
    'user "nobody" not found',
  );
});

Deno.test("deactivate_user then activate_user, each a no-op the second time", async () => {
  const server = new FakeMattermost();
  server.addUser("dave");
  const t1 = await run(server, "deactivate_user", { user: "dave" });
  assertEquals(written(t1)[0].data.active, false);
  await run(server, "deactivate_user", { user: "dave" });
  assertEquals(server.writes().filter((w) => w.startsWith("DELETE")).length, 1);

  const t2 = await run(server, "activate_user", { user: "dave" });
  assertEquals(written(t2)[0].data.active, true);
  await run(server, "activate_user", { user: "dave" });
  assertEquals(server.writes().filter((w) => w.endsWith("/active")).length, 1);
});

Deno.test("set_user_roles requires system_user and skips unchanged roles", async () => {
  const server = new FakeMattermost();
  server.addUser("erin");
  await assertRejects(
    () => run(server, "set_user_roles", { user: "erin", roles: ["system_admin"] }),
    Error,
    "system_user",
  );
  const t = await run(server, "set_user_roles", { user: "erin", roles: ["system_user", "system_admin"] });
  assertEquals(written(t)[0].data.roles, ["system_user", "system_admin"]);
  await run(server, "set_user_roles", { user: "erin", roles: ["system_admin", "system_user"] });
  assertEquals(server.writes().filter((w) => w.endsWith("/roles")).length, 1);
});

Deno.test("update_user refuses an empty update", async () => {
  const server = new FakeMattermost();
  server.addUser("finn");
  await assertRejects(() => run(server, "update_user", { user: "finn" }), Error, "Nothing to update");
});

Deno.test("list_users pages through results and flags truncation", async () => {
  const server = new FakeMattermost();
  for (let i = 0; i < 450; i++) server.addUser(`user${i}`);
  const all = await run(server, "list_users", {});
  assertEquals(written(all)[0].data.count, 450);
  assertEquals(written(all)[0].data.truncated, false);
  assertEquals(written(all)[0].name, "users-list");

  const capped = await run(server, "list_users", { limit: 300 });
  assertEquals(written(capped)[0].data.count, 300);
  assertEquals(written(capped)[0].data.truncated, true);
});

// ------------------------------------------------------------------ teams

Deno.test("create_team is idempotent and maps the team type", async () => {
  const server = new FakeMattermost();
  const t = await run(server, "create_team", { name: "eng", displayName: "Engineering", type: "open" });
  assertEquals(written(t)[0].data.type, "open");
  await run(server, "create_team", { name: "eng", displayName: "Engineering" });
  assertEquals(server.writes(), ["POST /teams"]);
});

Deno.test("update_team patches fields and changes privacy only when it differs", async () => {
  const server = new FakeMattermost();
  server.addTeam("eng");
  const t = await run(server, "update_team", { team: "eng", description: "Builders", type: "invite" });
  assertEquals(written(t)[0].data.description, "Builders");
  assert(!server.writes().some((w) => w.endsWith("/privacy")));
  await run(server, "update_team", { team: "eng", type: "open" });
  assert(server.writes().some((w) => w.endsWith("/privacy")));
});

Deno.test("archive_team and restore_team", async () => {
  const server = new FakeMattermost();
  server.addTeam("ops");
  assertEquals(written(await run(server, "archive_team", { team: "ops" }))[0].data.archived, true);
  assertEquals(written(await run(server, "restore_team", { team: "ops" }))[0].data.archived, false);
});

Deno.test("add_team_member adds once and sets the admin role", async () => {
  const server = new FakeMattermost();
  server.addTeam("eng");
  server.addUser("gina");
  const t = await run(server, "add_team_member", { team: "eng", user: "gina", admin: true });
  const [rec] = written(t);
  assertEquals(rec.name, "membership-team-eng@gina");
  assertEquals(rec.data.member, true);
  assertEquals(rec.data.roles, ["team_user", "team_admin"]);
  assertEquals(rec.data.changed, true);

  const again = await run(server, "add_team_member", { team: "eng", user: "gina" });
  assertEquals(written(again)[0].data.changed, false);
  assertEquals(server.writes().filter((w) => w.startsWith("POST")).length, 1);
});

Deno.test("remove_team_member is a no-op for a non-member", async () => {
  const server = new FakeMattermost();
  server.addTeam("eng");
  server.addUser("hank");
  const t = await run(server, "remove_team_member", { team: "eng", user: "hank" });
  assertEquals(written(t)[0].data.changed, false);
  assertEquals(server.writes(), []);
});

// ------------------------------------------------------------------ channels

Deno.test("create_channel creates once; an archived one is reported, not recreated", async () => {
  const server = new FakeMattermost();
  const team = server.addTeam("eng");
  const t = await run(server, "create_channel", {
    team: "eng",
    name: "builds",
    displayName: "Builds",
    type: "private",
  });
  const [rec] = written(t);
  assertEquals(rec.name, "channel-eng.builds");
  assertEquals(rec.data.type, "private");

  server.addChannel(team, "old", { delete_at: 1 });
  const t2 = await run(server, "create_channel", { team: "eng", name: "old", displayName: "Old" });
  assertEquals(written(t2)[0].data.archived, true);
  assert(t2.getLogsByLevel("warning").some((l) => l.message.includes("restore_channel")));
  assertEquals(server.writes().filter((w) => w === "POST /channels").length, 1);
});

Deno.test("list_channels merges public, private and archived without duplicates", async () => {
  const server = new FakeMattermost();
  const team = server.addTeam("eng");
  server.addChannel(team, "town-square");
  server.addChannel(team, "secret", { type: "P" });
  server.addChannel(team, "gone", { delete_at: 5 });
  const t = await run(server, "list_channels", { team: "eng", include: ["public", "private", "archived"] });
  const [rec] = written(t);
  assertEquals(rec.name, "channels-eng");
  assertEquals((rec.data.channels as Array<{ name: string }>).map((c) => c.name).sort(), [
    "gone",
    "secret",
    "town-square",
  ]);
});

Deno.test("get_channel does not accept another team's channel id", async () => {
  const server = new FakeMattermost();
  server.addTeam("eng");
  const other = server.addTeam("ops");
  const c = server.addChannel(other, "alerts");
  await assertRejects(() => run(server, "get_channel", { team: "eng", channel: c.id }), Error, "not found");
});

Deno.test("add_channel_member surfaces Mattermost's error when the user is not in the team", async () => {
  const server = new FakeMattermost();
  const team = server.addTeam("eng");
  server.addChannel(team, "builds");
  server.addUser("ivy");
  await assertRejects(
    () => run(server, "add_channel_member", { team: "eng", channel: "builds", user: "ivy" }),
    Error,
    "add_team_member first",
  );
  await run(server, "add_team_member", { team: "eng", user: "ivy" });
  const t = await run(server, "add_channel_member", { team: "eng", channel: "builds", user: "ivy", admin: true });
  assertEquals(written(t)[0].name, "membership-channel-eng.builds@ivy");
  assertEquals(written(t)[0].data.roles, ["channel_user", "channel_admin"]);
});

// ------------------------------------------------------------------ config

Deno.test("get_config stores chosen sections and environment overrides", async () => {
  const server = new FakeMattermost();
  server.environment = { ServiceSettings: { SiteURL: true } };
  const t = await run(server, "get_config", { sections: ["ServiceSettings"] });
  const [rec] = written(t);
  assertEquals(Object.keys(rec.data.config as object), ["ServiceSettings"]);
  assertEquals(rec.data.environmentOverrides, ["ServiceSettings.SiteURL"]);
});

Deno.test("patch_config rejects unknown keys, wrong types and env-fixed settings, changing nothing", async () => {
  const server = new FakeMattermost();
  server.environment = { ServiceSettings: { SiteURL: true } };
  const err = await assertRejects(
    () =>
      run(server, "patch_config", {
        patch: {
          ServiceSettings: { EnableCustomEmojii: true, MaximumLoginAttempts: "5", SiteURL: "https://x.example.com" },
          PluginSettings: { Plugins: { foo: { a: 1 } } },
        },
      }),
    Error,
  );
  assertStringIncludes(err.message, "ServiceSettings.EnableCustomEmojii: not a setting");
  assertStringIncludes(err.message, "MaximumLoginAttempts: expects number, got string");
  assertStringIncludes(err.message, "SiteURL: set by an environment variable");
  assertStringIncludes(err.message, "PluginSettings.Plugins.foo.a");
  assertEquals(server.writes(), []);

  const empty = await assertRejects(
    () =>
      run(server, "patch_config", { patch: { PluginSettings: { Plugins: { x: {} } }, ServiceSettings: { Nope: 1 } } }),
    Error,
  );
  assertStringIncludes(empty.message, "PluginSettings.Plugins.x: plugin settings are a map");
  assertStringIncludes(empty.message, "ServiceSettings.Nope: not a setting");
});

Deno.test("patch_config dry run records what would change without sending it", async () => {
  const server = new FakeMattermost();
  const t = await run(server, "patch_config", {
    patch: { ServiceSettings: { EnableCustomEmoji: true, MaximumLoginAttempts: 10 } },
    dryRun: true,
  });
  assertEquals(server.writes(), []);
  const changes = written(t)[0].data.changes as Array<{ path: string; status: string }>;
  assertEquals(changes.map((c) => [c.path, c.status]), [
    ["ServiceSettings.EnableCustomEmoji", "would-change"],
    ["ServiceSettings.MaximumLoginAttempts", "unchanged"],
  ]);
});

Deno.test("patch_config applies, redacts secrets, and records before/after", async () => {
  const server = new FakeMattermost();
  const t = await run(server, "patch_config", {
    patch: { ServiceSettings: { EnableCustomEmoji: true }, EmailSettings: { SMTPPassword: "hunter2" } },
  });
  assertEquals(server.writes(), ["PUT /config/patch"]);
  const [rec] = written(t);
  assert(!JSON.stringify(rec.data).includes("hunter2"));
  const changes = rec.data.changes as Array<Record<string, unknown>>;
  assertEquals(changes[0], {
    path: "ServiceSettings.EnableCustomEmoji",
    before: false,
    requested: true,
    after: true,
    status: "changed",
    redacted: false,
  });
  assertEquals(changes[1].status, "applied-unverified");
  assertEquals(changes[1].requested, "[redacted]");
});

Deno.test("patch_config records and then fails when the server ignores a setting", async () => {
  const server = new FakeMattermost();
  server.ignoredOnPatch.add("ServiceSettings.EnableCustomEmoji");
  const t = createModelTestContext({ globalArgs, methodName: "patch_config" });
  await withMockedFetch(server.handle, async () => {
    await assertRejects(
      () => methods.patch_config.execute({ patch: { ServiceSettings: { EnableCustomEmoji: true } } }, t.context),
      Error,
      "did not take the requested value",
    );
  });
  assertEquals(written(t)[0].data.notApplied, ["ServiceSettings.EnableCustomEmoji"]);
});

// ------------------------------------------------------------------ health

Deno.test("health_check records a healthy server with version and counts", async () => {
  const server = new FakeMattermost();
  server.addUser("x");
  const t = await run(server, "health_check", {});
  const [rec] = written(t);
  assertEquals(rec.data.healthy, true);
  assertEquals(rec.data.version, "10.5.0");
  assertEquals((rec.data.analytics as Record<string, number>).unique_user_count, 1);
});

Deno.test("health_check records an unhealthy server, and fails only when asked", async () => {
  const server = new FakeMattermost();
  server.ping = { status: "UNHEALTHY", database_status: "UNHEALTHY", filestore_status: "OK" };
  const t = await run(server, "health_check", {});
  assertEquals(written(t)[0].data.healthy, false);
  assertEquals(written(t)[0].data.databaseStatus, "UNHEALTHY");

  const t2 = createModelTestContext({ globalArgs, methodName: "health_check" });
  await withMockedFetch(server.handle, async () => {
    await assertRejects(
      () => methods.health_check.execute({ includeAnalytics: false, failIfUnhealthy: true }, t2.context),
      Error,
      "unhealthy",
    );
  });
  assertEquals(written(t2).length, 1);
});

Deno.test("health_check records an unreachable server instead of failing", async () => {
  const server = new FakeMattermost();
  server.ping = 502;
  const t = await run(server, "health_check", {});
  const [rec] = written(t);
  assertEquals(rec.data.healthy, false);
  assertStringIncludes(rec.data.error as string, "HTTP 502");
});

// ------------------------------------------------------------------ checks

Deno.test("token-valid check passes for a working token and fails on 401", async () => {
  const check = behavior.checks["token-valid"];
  const ok = await withMockedFetch(new FakeMattermost().handle, () => check.execute({ globalArgs }));
  assertEquals(ok.result, { pass: true });
  const bad = await withMockedFetch(
    [Response.json({ id: "api.context.session_expired.app_error", message: "Invalid or expired session" }, {
      status: 401,
    })],
    () => check.execute({ globalArgs }),
  );
  assertEquals(bad.result.pass, false);
  assertStringIncludes(bad.result.errors![0], "HTTP 401");
});

// ------------------------------------------------------------------ review findings

Deno.test("patch_config notices an ignored boolean whose name contains 'Token'", async () => {
  const server = new FakeMattermost();
  server.ignoredOnPatch.add("ServiceSettings.EnableUserAccessTokens");
  const t = createModelTestContext({ globalArgs, methodName: "patch_config" });
  await withMockedFetch(server.handle, async () => {
    await assertRejects(
      () => methods.patch_config.execute({ patch: { ServiceSettings: { EnableUserAccessTokens: true } } }, t.context),
      Error,
      "did not take the requested value",
    );
  });
  const [change] = written(t)[0].data.changes as Array<Record<string, unknown>>;
  assertEquals(change.status, "not-applied");
  assertEquals(change.redacted, false);
});

Deno.test("patch_config never stores secrets: dry run, empty current value, nested objects", async () => {
  const server = new FakeMattermost();
  const dry = await run(server, "patch_config", {
    patch: { ServiceSettings: { SplitKey: "sk-REAL-SECRET", ExtraObject: { SMTPPassword: "hunter2", Port: 25 } } },
    dryRun: true,
  });
  const applied = await run(server, "patch_config", {
    patch: { ServiceSettings: { SplitKey: "sk-REAL-SECRET", ExtraObject: { SMTPPassword: "hunter2", Port: 25 } } },
  });
  for (const t of [dry, applied]) {
    const stored = JSON.stringify(written(t)[0].data);
    assert(!stored.includes("sk-REAL-SECRET"), stored);
    assert(!stored.includes("hunter2"), stored);
    assertStringIncludes(stored, '"Port":25');
  }
});

Deno.test("patch_config refuses an empty object that would replace a section", async () => {
  const server = new FakeMattermost();
  await assertRejects(
    () => run(server, "patch_config", { patch: { ServiceSettings: {} } }),
    Error,
    "would replace the whole section",
  );
  assertEquals(server.writes(), []);
});

Deno.test("get_config redacts secrets Mattermost left unmasked", async () => {
  const server = new FakeMattermost();
  (server.config.ServiceSettings as Record<string, unknown>).SplitKey = "sk-unmasked";
  const t = await run(server, "get_config", {});
  const stored = JSON.stringify(written(t)[0].data);
  assert(!stored.includes("sk-unmasked"));
  assertStringIncludes(stored, '"EnableUserAccessTokens":false');
});

Deno.test("admin changes work under a custom permission scheme, and guests are refused", async () => {
  const server = new FakeMattermost();
  server.roleNames = {
    teamUser: "custom_team_user",
    teamAdmin: "custom_team_admin",
    channelUser: "custom_channel_user",
    channelAdmin: "custom_channel_admin",
  };
  const team = server.addTeam("eng");
  server.addUser("kim");
  const t = await run(server, "add_team_member", { team: "eng", user: "kim", admin: true });
  assertEquals(written(t)[0].data.admin, true);
  assertEquals(written(t)[0].data.roles, ["custom_team_user", "custom_team_admin"]);
  assert(server.writes().some((w) => w.endsWith("/schemeRoles")));

  const guest = server.addUser("gus");
  server.teamMembers.set(`${team.id}/${guest.id}`, { roles: "team_guest", scheme_guest: true, delete_at: 0 });
  await assertRejects(() => run(server, "add_team_member", { team: "eng", user: "gus", admin: true }), Error, "guest");
});

Deno.test("deactivate_user and set_user_roles refuse the token's own account unless allowSelf", async () => {
  const server = new FakeMattermost();
  await withMockedFetch(server.handle, () => fetch("https://chat.example.com/api/v4/users/me"));
  await assertRejects(() => run(server, "deactivate_user", { user: "admin-me" }), Error, "allowSelf");
  await assertRejects(
    () => run(server, "set_user_roles", { user: "admin-me", roles: ["system_user"] }),
    Error,
    "allowSelf",
  );
  assertEquals(server.writes(), []);
  const t = await run(server, "deactivate_user", { user: "admin-me", allowSelf: true });
  assertEquals(written(t)[0].data.active, false);
});

Deno.test("create_user matches existing accounts by exact username only", async () => {
  const server = new FakeMattermost();
  const victim = server.addUser("victim", { email: "vic@example.com" });
  // Neither an email address nor an id is accepted as a username, so neither can match another account.
  for (const username of ["vic@example.com", String(victim.id)]) {
    await assertRejects(
      () => run(server, "create_user", { username, email: "x@example.com", password: "pw" }),
      Error,
    );
  }
  server.addUser("vic"); // username "vic" exists: exact match, nothing created
  await run(server, "create_user", { username: "vic", email: "vic2@example.com", password: "pw" });
  await run(server, "create_user", { username: "vicky", email: "vicky@example.com", password: "pw" });
  assertEquals(server.writes(), ["POST /users"]);
});

Deno.test("create_user refuses a password together with an auth service", async () => {
  await assertRejects(
    () =>
      run(new FakeMattermost(), "create_user", {
        username: "sso",
        email: "sso@example.com",
        password: "pw",
        authService: "saml",
        authData: "sso",
      }),
    Error,
    "not both",
  );
});

Deno.test("references that are not names are refused before any request", async () => {
  const server = new FakeMattermost();
  for (const ref of ["..", ".", "a/b", "x?y"]) {
    await assertRejects(() => run(server, "get_user", { user: ref }), Error, "Invalid user reference");
  }
  assertEquals(server.log, []);
});

Deno.test("list_channels does not report truncation when nothing was left out", async () => {
  const server = new FakeMattermost();
  const team = server.addTeam("eng");
  for (const n of ["a", "b", "c"]) server.addChannel(team, n);
  const t = await run(server, "list_channels", { team: "eng", include: ["public", "private"], limit: 3 });
  assertEquals(written(t)[0].data.count, 3);
  assertEquals(written(t)[0].data.truncated, false);
});

Deno.test("the server url may not carry credentials", () => {
  const parsed = behavior.globalArguments.safeParse({ url: "https://user:pw@chat.example.com", token: "x" });
  assertEquals(parsed.success, false);
});

Deno.test("record names stay portable for usernames ending in a dot", async () => {
  const server = new FakeMattermost();
  server.addUser("john.");
  const t = await run(server, "get_user", { user: "john." });
  assertEquals(written(t)[0].name, "user-john%2E");
});
