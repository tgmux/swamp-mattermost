/**
 * Manage a Mattermost server through its REST API (v4): users, teams,
 * channels and memberships, server configuration, and system health.
 *
 * One definition holds the server address and an admin token; every method
 * writes what it read or changed as a record, so workflows can read results
 * through CEL. Changes are idempotent: creating something that exists,
 * archiving something archived or adding a member twice is a no-op that
 * still records the current state. Nothing is ever deleted permanently:
 * users are deactivated, and teams and channels archived.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { MattermostApiError, MattermostClient } from "./_lib/client.ts";
import {
  type ApiObject,
  ChannelListSchema,
  ChannelSchema,
  ConfigChangeSchema,
  ConfigSchema,
  HealthSchema,
  MembershipSchema,
  requireObject,
  splitRoles,
  TeamListSchema,
  TeamSchema,
  toChannel,
  toTeam,
  toUser,
  toUserSummary,
  UserListSchema,
  UserSchema,
} from "./_lib/records.ts";
import { findChannel, findTeam, findUserByUsername, resolveChannel, resolveTeam, resolveUser } from "./_lib/resolve.ts";
import {
  describeChanges,
  flattenTruePaths,
  isObject,
  type JsonObject,
  patchLeaves,
  pickSections,
  redactConfig,
  validatePatch,
} from "./_lib/config_patch.ts";

/** The definition's connection settings. */
const GlobalArgsSchema = z.object({
  url: z.string().url().refine((u) => !/^[a-z]+:\/\/[^/]*@/i.test(u), {
    message: "url must not contain a user name or password; put credentials in the token",
  }).describe("Server address, e.g. https://chat.example.com. Use https: the token is sent with every request"),
  token: z.string().min(1).meta({ sensitive: true }).describe(
    "Personal access token (or bot token) of a system admin. Supply it as ${{ vault.get(<vault>, MATTERMOST_TOKEN) }}; never pass the literal value",
  ),
  timeoutMs: z.number().int().positive().default(30_000).describe("Per-request timeout in milliseconds"),
  maxRetries: z.number().int().min(0).max(10).default(3).describe(
    "Retries for rate-limited requests, and for reads that hit a gateway error",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

type LogFn = (message: string, properties?: Record<string, unknown>) => void;

/** The parts of the method context these methods use. */
type Ctx = {
  globalArgs: GlobalArgs;
  signal?: AbortSignal;
  logger: { info: LogFn; warning: LogFn; debug: LogFn };
  writeResource: (specName: string, name: string, data: Record<string, unknown>) => Promise<{ name: string }>;
};

type CheckCtx = { globalArgs: GlobalArgs };

function clientFor(ctx: { globalArgs: GlobalArgs; signal?: AbortSignal }): MattermostClient {
  return new MattermostClient({
    baseUrl: ctx.globalArgs.url,
    token: ctx.globalArgs.token,
    timeoutMs: ctx.globalArgs.timeoutMs ?? 30_000,
    maxRetries: ctx.globalArgs.maxRetries ?? 3,
    signal: ctx.signal,
  });
}

const now = () => new Date().toISOString();

const LONG = { lifetime: "infinite" as const, garbageCollection: 10 };

// ---------------------------------------------------------------- arguments

const userRef = z.string().min(1).describe("User id, username or email address");
const teamRef = z.string().min(1).describe("Team id or name (the URL name, not the display name)");
const channelRef = z.string().min(1).describe("Channel id or name (the URL name, not the display name)");
const limit = z.number().int().positive().max(100_000).default(1000).describe(
  "Most items to read; the record's truncated flag says when more were left",
);

const ListUsersArgs = z.object({
  state: z.enum(["all", "active", "inactive"]).default("all").describe("Which accounts to list"),
  team: teamRef.optional().describe("Only members of this team (id or name)"),
  role: z.string().optional().describe("Only users with this system role, e.g. system_admin"),
  limit,
});

const UserArgs = z.object({ user: userRef });

const allowSelf = z.boolean().default(false).describe(
  "Allow the change on the account the token belongs to, which can lock this definition out",
);
const DeactivateUserArgs = z.object({ user: userRef, allowSelf });

const CreateUserArgs = z.object({
  username: z.string().regex(
    /^[a-z][a-z0-9._-]{2,21}$/,
    "3-22 characters: lowercase letters, digits, '.', '-' and '_', starting with a letter",
  ).describe("Username: lowercase letters, digits, '.', '-' and '_'"),
  email: z.string().email(),
  password: z.string().min(1).optional().meta({ sensitive: true }).describe(
    "Initial password, for email/password accounts. Supply it as ${{ vault.get(<vault>, <key>) }}. Leave it out when authService is set",
  ),
  authService: z.string().optional().describe(
    "SSO service for the account: ldap, saml, gitlab, google, office365 or openid",
  ),
  authData: z.string().optional().describe("The account's id in the SSO service; required with authService"),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  nickname: z.string().optional(),
  position: z.string().optional(),
  locale: z.string().optional().describe("e.g. en, de, fr"),
});

const UpdateUserArgs = z.object({
  user: userRef,
  username: z.string().min(1).optional().describe("New username"),
  email: z.string().email().optional(),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  nickname: z.string().optional(),
  position: z.string().optional(),
  locale: z.string().optional(),
});

const SetUserRolesArgs = z.object({
  user: userRef,
  roles: z.array(z.string().min(1)).min(1).describe(
    'System roles, replacing the current ones; must include system_user, e.g. ["system_user", "system_admin"]',
  ),
  allowSelf,
});

const ListTeamsArgs = z.object({ limit });
const TeamArgs = z.object({ team: teamRef });

const CreateTeamArgs = z.object({
  name: z.string().min(2).max(64).describe("URL name: lowercase letters, digits and '-'"),
  displayName: z.string().min(1).max(64),
  type: z.enum(["open", "invite"]).default("invite").describe(
    "open: anyone on the server may join; invite: invitation only",
  ),
  description: z.string().max(255).optional(),
});

const UpdateTeamArgs = z.object({
  team: teamRef,
  displayName: z.string().min(1).max(64).optional(),
  description: z.string().max(255).optional(),
  companyName: z.string().optional(),
  allowedDomains: z.string().optional().describe("Comma-separated email domains allowed to join; empty for any"),
  allowOpenInvite: z.boolean().optional(),
  type: z.enum(["open", "invite"]).optional().describe("Change who may join"),
});

const TeamMemberArgs = z.object({ team: teamRef, user: userRef });
const AddTeamMemberArgs = TeamMemberArgs.extend({
  admin: z.boolean().optional().describe(
    "true makes the user a team admin, false makes them a plain member; leave out to keep their role",
  ),
});

const ListChannelsArgs = z.object({
  team: teamRef,
  include: z.array(z.enum(["public", "private", "archived"])).min(1).default(["public"]).describe(
    "Which channels to list; private and archived need a system admin token",
  ),
  limit,
});

const ChannelArgs = z.object({ team: teamRef, channel: channelRef });

const CreateChannelArgs = z.object({
  team: teamRef,
  name: z.string().min(1).max(64).describe("URL name: lowercase letters, digits, '-' and '_'"),
  displayName: z.string().min(1).max(64),
  type: z.enum(["public", "private"]).default("public"),
  purpose: z.string().max(250).optional(),
  header: z.string().max(1024).optional(),
});

const UpdateChannelArgs = z.object({
  team: teamRef,
  channel: channelRef,
  name: z.string().min(1).max(64).optional().describe("New URL name"),
  displayName: z.string().min(1).max(64).optional(),
  purpose: z.string().max(250).optional(),
  header: z.string().max(1024).optional(),
  type: z.enum(["public", "private"]).optional().describe("Convert the channel"),
});

const ChannelMemberArgs = z.object({ team: teamRef, channel: channelRef, user: userRef });
const AddChannelMemberArgs = ChannelMemberArgs.extend({
  admin: z.boolean().optional().describe(
    "true makes the user a channel admin, false a plain member; leave out to keep their role",
  ),
});

const GetConfigArgs = z.object({
  sections: z.array(z.string().min(1)).default([]).describe(
    'Top-level sections to store, e.g. ["ServiceSettings", "EmailSettings"]; all when empty',
  ),
});

const PatchConfigArgs = z.object({
  patch: z.record(z.string(), z.unknown()).describe(
    'Settings to change, nested as in config.json, e.g. {"ServiceSettings": {"EnableCustomEmoji": true}}. Use vault.get for secret values',
  ),
  dryRun: z.boolean().default(false).describe("Validate and record what would change, without changing it"),
  allowUnknownKeys: z.boolean().default(false).describe(
    "Send settings this server does not report, such as ones from a newer version. Mattermost ignores keys it does not know",
  ),
});

const HealthArgs = z.object({
  includeAnalytics: z.boolean().default(true).describe(
    "Also read user, team, channel and post counts (needs a system admin token)",
  ),
  failIfUnhealthy: z.boolean().default(false).describe("Fail the run after recording an unhealthy result"),
});

// ---------------------------------------------------------------- helpers

// Record names. Team and channel names cannot contain "." and usernames
// cannot contain "@", so these separators keep every name unambiguous; the
// listings use plural prefixes no single record shares.
// Usernames may end in ".", which Windows does not allow at the end of a
// path segment; "%" cannot appear in a username, so %2E keeps names unique.
const portable = (name: unknown) => String(name).replace(/\.$/, "%2E");

function userInstance(username: string): string {
  return `user-${portable(username)}`;
}
function teamInstance(name: string): string {
  return `team-${name}`;
}
function channelInstance(teamName: string, name: string): string {
  return `channel-${teamName}.${name}`;
}
function teamMemberInstance(teamName: unknown, username: unknown): string {
  return `membership-team-${teamName}@${portable(username)}`;
}
function channelMemberInstance(teamName: unknown, channelName: unknown, username: unknown): string {
  return `membership-channel-${teamName}.${channelName}@${portable(username)}`;
}

async function writeUser(ctx: Ctx, u: ApiObject) {
  const record = toUser(u, now());
  const handle = await ctx.writeResource("user", userInstance(record.username), record);
  ctx.logger.info("Recorded user {username} (active: {active})", { username: record.username, active: record.active });
  return handle;
}

async function writeTeam(ctx: Ctx, t: ApiObject) {
  const record = toTeam(t, now());
  const handle = await ctx.writeResource("team", teamInstance(record.name), record);
  ctx.logger.info("Recorded team {name} (archived: {archived})", { name: record.name, archived: record.archived });
  return handle;
}

async function writeChannel(ctx: Ctx, c: ApiObject, teamName: string) {
  const record = toChannel(c, teamName, now());
  const handle = await ctx.writeResource("channel", channelInstance(teamName, record.name), record);
  ctx.logger.info("Recorded channel {team}.{name} (archived: {archived})", {
    team: teamName,
    name: record.name,
    archived: record.archived,
  });
  return handle;
}

/** Throws unless `allowSelf`, when `user` is the account the token belongs to. */
async function guardSelf(client: MattermostClient, user: ApiObject, action: string, allowSelf: boolean | undefined) {
  if (allowSelf) return;
  const me = requireObject(await client.get("/users/me"), "user");
  if (me.id === user.id) {
    throw new Error(
      `Refusing to ${action} ${user.username}: it is the account this token belongs to, and the change could lock this definition out. Pass allowSelf: true to do it anyway`,
    );
  }
}

function defined(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

function requireChanges(body: Record<string, unknown>, extra: unknown, what: string): void {
  if (Object.keys(body).length === 0 && extra === undefined) {
    throw new Error(`Nothing to update on ${what}: pass at least one field to change`);
  }
}

type MemberState = { member: boolean; admin: boolean; guest: boolean; roles: string[] };

const NOT_MEMBER: MemberState = { member: false, admin: false, guest: false, roles: [] };

/**
 * Reads a team or channel membership. Admin and guest status come from the
 * scheme flags, which hold under custom permission schemes whose role names
 * differ from the built-in team_admin / channel_admin.
 */
async function memberState(client: MattermostClient, path: string): Promise<MemberState> {
  try {
    const m = await client.get<ApiObject>(path);
    if (typeof m.delete_at === "number" && m.delete_at > 0) return NOT_MEMBER;
    return { member: true, admin: m.scheme_admin === true, guest: m.scheme_guest === true, roles: splitRoles(m.roles) };
  } catch (err) {
    if (err instanceof MattermostApiError && err.status === 404) return NOT_MEMBER;
    throw err;
  }
}

/** Makes a member an admin or a plain member through the scheme-roles endpoint; true when it changed anything. */
async function setSchemeAdmin(
  client: MattermostClient,
  ctx: Ctx,
  path: string,
  state: MemberState,
  admin: boolean | undefined,
  who: string,
): Promise<boolean> {
  if (admin === undefined || state.admin === admin) return false;
  if (state.guest) throw new Error(`${who} is a guest; guests cannot be made admins`);
  ctx.logger.info("Setting admin of {who} to {admin}", { who, admin });
  await client.put(`${path}/schemeRoles`, { scheme_admin: admin, scheme_user: true });
  return true;
}

// ---------------------------------------------------------------- behavior

/** The Mattermost behavior: users, teams, channels, configuration and health of one server. */
export const behavior = {
  type: "@dodgy-cloud/mattermost",
  version: "2026.12.13.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    user: { description: "A user account", schema: UserSchema, ...LONG },
    userList: {
      description: "A listing of user accounts",
      schema: UserListSchema,
      lifetime: "7d",
      garbageCollection: 5,
    },
    team: { description: "A team", schema: TeamSchema, ...LONG },
    teamList: { description: "A listing of teams", schema: TeamListSchema, lifetime: "7d", garbageCollection: 5 },
    channel: { description: "A channel", schema: ChannelSchema, ...LONG },
    channelList: {
      description: "A listing of a team's channels",
      schema: ChannelListSchema,
      lifetime: "7d",
      garbageCollection: 5,
    },
    membership: {
      description: "A user's team or channel membership after a change",
      schema: MembershipSchema,
      ...LONG,
    },
    config: {
      description: "Server configuration, secrets masked by Mattermost",
      schema: ConfigSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    configChange: {
      description: "What a configuration patch changed, secrets redacted",
      schema: ConfigChangeSchema,
      lifetime: "infinite",
      garbageCollection: 100,
    },
    health: {
      description: "Server health, version and usage counts",
      schema: HealthSchema,
      lifetime: "30d",
      garbageCollection: 200,
    },
  },
  checks: {
    "token-valid": {
      description: "The server answers and accepts the token",
      labels: ["live"],
      execute: async (ctx: CheckCtx) => {
        try {
          const me = await clientFor(ctx).get<ApiObject>("/users/me");
          if (typeof me?.id !== "string") {
            return {
              pass: false,
              errors: [`${ctx.globalArgs.url} did not answer /api/v4/users/me like a Mattermost server`],
            };
          }
          return { pass: true };
        } catch (err) {
          return { pass: false, errors: [err instanceof Error ? err.message : String(err)] };
        }
      },
    },
  },
  methods: {
    // ------------------------------------------------------------ users
    list_users: {
      description:
        "List user accounts, optionally only active or deactivated ones, a team's members, or holders of a role",
      kind: "list",
      arguments: ListUsersArgs,
      execute: async (args: z.infer<typeof ListUsersArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        ctx.logger.info("Listing {state} users", { state: args.state, team: args.team ?? null });
        const team = args.team ? await resolveTeam(client, args.team) : null;
        const { items, truncated } = await client.paginate<ApiObject>("/users", {
          in_team: team ? String(team.id) : undefined,
          active: args.state === "active" ? true : undefined,
          inactive: args.state === "inactive" ? true : undefined,
          role: args.role,
        }, args.limit ?? 1000);
        const users = items.map(toUserSummary);
        if (truncated) ctx.logger.warning("Stopped at {limit} users; raise limit to read more", { limit: args.limit });
        const handle = await ctx.writeResource("userList", "users-list", {
          filter: { state: args.state ?? "all", team: team ? String(team.name) : null, role: args.role ?? null },
          count: users.length,
          truncated,
          users,
          fetchedAt: now(),
        });
        ctx.logger.info("Found {count} users", { count: users.length });
        return { dataHandles: [handle] };
      },
    },
    get_user: {
      description: "Read one user account",
      kind: "read",
      arguments: UserArgs,
      execute: async (args: z.infer<typeof UserArgs>, ctx: Ctx) => {
        ctx.logger.info("Reading user {user}", { user: args.user });
        const user = await resolveUser(clientFor(ctx), args.user);
        return { dataHandles: [await writeUser(ctx, user)] };
      },
    },
    create_user: {
      description: "Create a user account; an existing account with the username is recorded unchanged",
      arguments: CreateUserArgs,
      execute: async (args: z.infer<typeof CreateUserArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        if (args.authService) {
          if (args.password) throw new Error("create_user: pass a password or an authService, not both");
          if (!args.authData) {
            throw new Error(
              `create_user: authData (the account's id in ${args.authService}) is required with authService`,
            );
          }
        } else if (!args.password) {
          throw new Error("create_user needs a password, or an authService (with authData) for an SSO account");
        }
        // Exact username only: a fuzzy lookup could match a different account by email or id.
        const existing = await findUserByUsername(client, args.username);
        if (existing) {
          ctx.logger.info("User {username} already exists; not creating it", { username: args.username });
          if (String(existing.email).toLowerCase() !== args.email.toLowerCase()) {
            ctx.logger.warning("Existing user {username} has a different email address than requested", {
              username: args.username,
            });
          }
          if (typeof existing.delete_at === "number" && existing.delete_at > 0) {
            ctx.logger.warning("Existing user {username} is deactivated; run activate_user to restore it", {
              username: args.username,
            });
          }
          return { dataHandles: [await writeUser(ctx, existing)] };
        }
        ctx.logger.info("Creating user {username}", { username: args.username });
        const created = requireObject(
          await client.post(
            "/users",
            defined({
              username: args.username,
              email: args.email,
              password: args.password,
              auth_service: args.authService,
              auth_data: args.authData,
              first_name: args.firstName,
              last_name: args.lastName,
              nickname: args.nickname,
              position: args.position,
              locale: args.locale,
            }),
          ),
          "user",
        );
        ctx.logger.info("Created user {username} ({id})", { username: created.username, id: created.id });
        return { dataHandles: [await writeUser(ctx, created)] };
      },
    },
    update_user: {
      description: "Change a user's username, email, name, nickname, position or locale",
      arguments: UpdateUserArgs,
      execute: async (args: z.infer<typeof UpdateUserArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const body = defined({
          username: args.username,
          email: args.email,
          first_name: args.firstName,
          last_name: args.lastName,
          nickname: args.nickname,
          position: args.position,
          locale: args.locale,
        });
        requireChanges(body, undefined, `user ${args.user}`);
        const user = await resolveUser(client, args.user);
        ctx.logger.info("Updating user {username}: {fields}", {
          username: user.username,
          fields: Object.keys(body).join(", "),
        });
        const updated = requireObject(await client.put(`/users/${user.id}/patch`, body), "user");
        return { dataHandles: [await writeUser(ctx, updated)] };
      },
    },
    set_user_roles: {
      description: "Replace a user's system roles, e.g. to make them a system admin",
      arguments: SetUserRolesArgs,
      execute: async (args: z.infer<typeof SetUserRolesArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        if (!args.roles.includes("system_user")) {
          throw new Error('set_user_roles: roles must include "system_user"');
        }
        const user = await resolveUser(client, args.user);
        const current = splitRoles(user.roles);
        const wanted = [...new Set(args.roles)];
        if (current.length === wanted.length && wanted.every((r) => current.includes(r))) {
          ctx.logger.info("User {username} already has roles {roles}", {
            username: user.username,
            roles: wanted.join(" "),
          });
          return { dataHandles: [await writeUser(ctx, user)] };
        }
        ctx.logger.info("Setting roles of {username} to {roles}", { username: user.username, roles: wanted.join(" ") });
        if (current.includes("system_admin") && !wanted.includes("system_admin")) {
          await guardSelf(client, user, "remove system_admin from", args.allowSelf);
        }
        await client.put(`/users/${user.id}/roles`, { roles: wanted.join(" ") });
        return { dataHandles: [await writeUser(ctx, await resolveUser(client, String(user.id)))] };
      },
    },
    deactivate_user: {
      description: "Deactivate a user account and end its sessions (reversible with activate_user)",
      arguments: DeactivateUserArgs,
      execute: async (args: z.infer<typeof DeactivateUserArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const user = await resolveUser(client, args.user);
        if (typeof user.delete_at === "number" && user.delete_at > 0) {
          ctx.logger.info("User {username} is already deactivated", { username: user.username });
          return { dataHandles: [await writeUser(ctx, user)] };
        }
        await guardSelf(client, user, "deactivate", args.allowSelf);
        ctx.logger.info("Deactivating user {username}", { username: user.username });
        await client.delete(`/users/${user.id}`);
        return { dataHandles: [await writeUser(ctx, await resolveUser(client, String(user.id)))] };
      },
    },
    activate_user: {
      description: "Reactivate a deactivated user account",
      arguments: UserArgs,
      execute: async (args: z.infer<typeof UserArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const user = await resolveUser(client, args.user);
        if (!(typeof user.delete_at === "number" && user.delete_at > 0)) {
          ctx.logger.info("User {username} is already active", { username: user.username });
          return { dataHandles: [await writeUser(ctx, user)] };
        }
        ctx.logger.info("Activating user {username}", { username: user.username });
        await client.put(`/users/${user.id}/active`, { active: true });
        return { dataHandles: [await writeUser(ctx, await resolveUser(client, String(user.id)))] };
      },
    },

    // ------------------------------------------------------------ teams
    list_teams: {
      description: "List teams (all of them with a system admin token, otherwise open ones)",
      kind: "list",
      arguments: ListTeamsArgs,
      execute: async (args: z.infer<typeof ListTeamsArgs>, ctx: Ctx) => {
        ctx.logger.info("Listing teams");
        const { items, truncated } = await clientFor(ctx).paginate<ApiObject>("/teams", {}, args.limit ?? 1000);
        const teams = items.map((t) => {
          const r = toTeam(t, "");
          return { id: r.id, name: r.name, displayName: r.displayName, type: r.type, archived: r.archived };
        });
        if (truncated) ctx.logger.warning("Stopped at {limit} teams; raise limit to read more", { limit: args.limit });
        const handle = await ctx.writeResource("teamList", "teams-list", {
          count: teams.length,
          truncated,
          teams,
          fetchedAt: now(),
        });
        ctx.logger.info("Found {count} teams", { count: teams.length });
        return { dataHandles: [handle] };
      },
    },
    get_team: {
      description: "Read one team",
      kind: "read",
      arguments: TeamArgs,
      execute: async (args: z.infer<typeof TeamArgs>, ctx: Ctx) => {
        ctx.logger.info("Reading team {team}", { team: args.team });
        return { dataHandles: [await writeTeam(ctx, await resolveTeam(clientFor(ctx), args.team))] };
      },
    },
    create_team: {
      description: "Create a team; an existing team with the name is recorded unchanged",
      arguments: CreateTeamArgs,
      execute: async (args: z.infer<typeof CreateTeamArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const existing = await findTeam(client, args.name);
        if (existing) {
          ctx.logger.info("Team {name} already exists; not creating it", { name: args.name });
          const wantType = (args.type ?? "invite") === "open" ? "O" : "I";
          if (existing.type !== wantType || existing.display_name !== args.displayName) {
            ctx.logger.warning(
              "Existing team {name} differs from the request (type or display name); use update_team to change it",
              {
                name: args.name,
              },
            );
          }
          if (typeof existing.delete_at === "number" && existing.delete_at > 0) {
            ctx.logger.warning("Existing team {name} is archived; run restore_team to restore it", { name: args.name });
          }
          return { dataHandles: [await writeTeam(ctx, existing)] };
        }
        ctx.logger.info("Creating team {name}", { name: args.name });
        let created: ApiObject;
        try {
          created = requireObject(
            await client.post(
              "/teams",
              defined({
                name: args.name,
                display_name: args.displayName,
                type: (args.type ?? "invite") === "open" ? "O" : "I",
                description: args.description,
              }),
            ),
            "team",
          );
        } catch (err) {
          if (err instanceof MattermostApiError && err.status === 400 && /exist|taken|unavailable/i.test(err.message)) {
            throw new Error(
              `${err.message}. The name may belong to an archived team: try restore_team with team=${args.name}`,
            );
          }
          throw err;
        }
        return { dataHandles: [await writeTeam(ctx, created)] };
      },
    },
    update_team: {
      description: "Change a team's display name, description, company name, allowed domains, open invite or type",
      arguments: UpdateTeamArgs,
      execute: async (args: z.infer<typeof UpdateTeamArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const body = defined({
          display_name: args.displayName,
          description: args.description,
          company_name: args.companyName,
          allowed_domains: args.allowedDomains,
          allow_open_invite: args.allowOpenInvite,
        });
        requireChanges(body, args.type, `team ${args.team}`);
        let team = await resolveTeam(client, args.team);
        if (Object.keys(body).length > 0) {
          ctx.logger.info("Updating team {name}: {fields}", { name: team.name, fields: Object.keys(body).join(", ") });
          team = requireObject(await client.put(`/teams/${team.id}/patch`, body), "team");
        }
        const privacy = args.type === undefined ? null : args.type === "open" ? "O" : "I";
        if (privacy && team.type !== privacy) {
          ctx.logger.info("Changing team {name} to {type}", { name: team.name, type: args.type });
          team = requireObject(await client.put(`/teams/${team.id}/privacy`, { privacy }), "team");
        }
        return { dataHandles: [await writeTeam(ctx, team)] };
      },
    },
    archive_team: {
      description: "Archive a team (reversible with restore_team)",
      arguments: TeamArgs,
      execute: async (args: z.infer<typeof TeamArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const team = await resolveTeam(client, args.team);
        if (typeof team.delete_at === "number" && team.delete_at > 0) {
          ctx.logger.info("Team {name} is already archived", { name: team.name });
          return { dataHandles: [await writeTeam(ctx, team)] };
        }
        ctx.logger.info("Archiving team {name}", { name: team.name });
        await client.delete(`/teams/${team.id}`);
        return { dataHandles: [await writeTeam(ctx, await resolveTeam(client, String(team.id)))] };
      },
    },
    restore_team: {
      description: "Restore an archived team",
      arguments: TeamArgs,
      execute: async (args: z.infer<typeof TeamArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const team = await resolveTeam(client, args.team);
        if (!(typeof team.delete_at === "number" && team.delete_at > 0)) {
          ctx.logger.info("Team {name} is not archived", { name: team.name });
          return { dataHandles: [await writeTeam(ctx, team)] };
        }
        ctx.logger.info("Restoring team {name}", { name: team.name });
        const restored = requireObject(await client.post(`/teams/${team.id}/restore`), "team");
        return { dataHandles: [await writeTeam(ctx, restored)] };
      },
    },
    add_team_member: {
      description: "Add a user to a team, optionally as a team admin",
      arguments: AddTeamMemberArgs,
      execute: async (args: z.infer<typeof AddTeamMemberArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const team = await resolveTeam(client, args.team);
        const user = await resolveUser(client, args.user);
        const path = `/teams/${team.id}/members/${user.id}`;
        let state = await memberState(client, path);
        let changed = false;
        if (!state.member) {
          ctx.logger.info("Adding {username} to team {team}", { username: user.username, team: team.name });
          await client.post(`/teams/${team.id}/members`, { team_id: team.id, user_id: user.id });
          state = await memberState(client, path);
          changed = true;
        } else {
          ctx.logger.info("{username} is already in team {team}", { username: user.username, team: team.name });
        }
        if (await setSchemeAdmin(client, ctx, path, state, args.admin, `${user.username} in team ${team.name}`)) {
          state = await memberState(client, path);
          changed = true;
        }
        const handle = await ctx.writeResource("membership", teamMemberInstance(team.name, user.username), {
          scope: "team",
          teamId: String(team.id),
          teamName: String(team.name),
          channelId: null,
          channelName: null,
          userId: String(user.id),
          username: String(user.username),
          member: state.member,
          admin: state.admin,
          roles: state.roles,
          changed,
          updatedAt: now(),
        });
        return { dataHandles: [handle] };
      },
    },
    remove_team_member: {
      description: "Remove a user from a team (and so from its channels)",
      arguments: TeamMemberArgs,
      execute: async (args: z.infer<typeof TeamMemberArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const team = await resolveTeam(client, args.team);
        const user = await resolveUser(client, args.user);
        const path = `/teams/${team.id}/members/${user.id}`;
        const state = await memberState(client, path);
        if (state.member) {
          ctx.logger.info("Removing {username} from team {team}", { username: user.username, team: team.name });
          await client.delete(path);
        } else {
          ctx.logger.info("{username} is not in team {team}", { username: user.username, team: team.name });
        }
        const handle = await ctx.writeResource("membership", teamMemberInstance(team.name, user.username), {
          scope: "team",
          teamId: String(team.id),
          teamName: String(team.name),
          channelId: null,
          channelName: null,
          userId: String(user.id),
          username: String(user.username),
          member: false,
          admin: false,
          roles: [],
          changed: state.member,
          updatedAt: now(),
        });
        return { dataHandles: [handle] };
      },
    },

    // ------------------------------------------------------------ channels
    list_channels: {
      description: "List a team's channels: public by default, plus private and archived ones on request",
      kind: "list",
      arguments: ListChannelsArgs,
      execute: async (args: z.infer<typeof ListChannelsArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const team = await resolveTeam(client, args.team);
        const include = [...new Set(args.include ?? ["public"])];
        const max = args.limit ?? 1000;
        ctx.logger.info("Listing {include} channels of team {team}", { include: include.join(", "), team: team.name });
        const paths: Record<string, string> = {
          public: `/teams/${team.id}/channels`,
          private: `/teams/${team.id}/channels/private`,
          archived: `/teams/${team.id}/channels/deleted`,
        };
        // Read each kind up to the limit, then merge: truncated is true only
        // when channels were actually left out.
        const seen = new Map<string, ApiObject>();
        let truncated = false;
        for (const which of include) {
          const page = await client.paginate<ApiObject>(paths[which], {}, max);
          truncated ||= page.truncated;
          for (const c of page.items) seen.set(String(c.id), c);
        }
        truncated ||= seen.size > max;
        const channels = [...seen.values()].slice(0, max).map((c) => {
          const r = toChannel(c, String(team.name), "");
          return { id: r.id, name: r.name, displayName: r.displayName, type: r.type, archived: r.archived };
        });
        if (truncated) ctx.logger.warning("Stopped at {limit} channels; raise limit to read more", { limit: max });
        const handle = await ctx.writeResource("channelList", `channels-${team.name}`, {
          teamId: String(team.id),
          teamName: String(team.name),
          include,
          count: channels.length,
          truncated,
          channels,
          fetchedAt: now(),
        });
        ctx.logger.info("Found {count} channels", { count: channels.length });
        return { dataHandles: [handle] };
      },
    },
    get_channel: {
      description: "Read one channel of a team",
      kind: "read",
      arguments: ChannelArgs,
      execute: async (args: z.infer<typeof ChannelArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        ctx.logger.info("Reading channel {channel} of team {team}", { channel: args.channel, team: args.team });
        const team = await resolveTeam(client, args.team);
        const channel = await resolveChannel(client, team, args.channel);
        return { dataHandles: [await writeChannel(ctx, channel, String(team.name))] };
      },
    },
    create_channel: {
      description:
        "Create a public or private channel in a team; an existing channel with the name is recorded unchanged",
      arguments: CreateChannelArgs,
      execute: async (args: z.infer<typeof CreateChannelArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const team = await resolveTeam(client, args.team);
        const existing = await findChannel(client, team, args.name);
        if (existing) {
          ctx.logger.info("Channel {name} already exists in team {team}; not creating it", {
            name: args.name,
            team: team.name,
          });
          const wantType = (args.type ?? "public") === "private" ? "P" : "O";
          if (existing.type !== wantType || existing.display_name !== args.displayName) {
            ctx.logger.warning(
              "Existing channel {name} differs from the request (type or display name); use update_channel to change it",
              { name: args.name },
            );
          }
          if (typeof existing.delete_at === "number" && existing.delete_at > 0) {
            ctx.logger.warning("Existing channel {name} is archived; run restore_channel to restore it", {
              name: args.name,
            });
          }
          return { dataHandles: [await writeChannel(ctx, existing, String(team.name))] };
        }
        ctx.logger.info("Creating {type} channel {name} in team {team}", {
          type: args.type,
          name: args.name,
          team: team.name,
        });
        const created = requireObject(
          await client.post(
            "/channels",
            defined({
              team_id: team.id,
              name: args.name,
              display_name: args.displayName,
              type: (args.type ?? "public") === "private" ? "P" : "O",
              purpose: args.purpose,
              header: args.header,
            }),
          ),
          "channel",
        );
        return { dataHandles: [await writeChannel(ctx, created, String(team.name))] };
      },
    },
    update_channel: {
      description: "Change a channel's name, display name, purpose or header, or convert it between public and private",
      arguments: UpdateChannelArgs,
      execute: async (args: z.infer<typeof UpdateChannelArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const body = defined({
          name: args.name,
          display_name: args.displayName,
          purpose: args.purpose,
          header: args.header,
        });
        requireChanges(body, args.type, `channel ${args.channel}`);
        const team = await resolveTeam(client, args.team);
        let channel = await resolveChannel(client, team, args.channel);
        if (Object.keys(body).length > 0) {
          ctx.logger.info("Updating channel {name}: {fields}", {
            name: channel.name,
            fields: Object.keys(body).join(", "),
          });
          channel = requireObject(await client.put(`/channels/${channel.id}/patch`, body), "channel");
        }
        const privacy = args.type === undefined ? null : args.type === "private" ? "P" : "O";
        if (privacy && channel.type !== privacy) {
          ctx.logger.info("Converting channel {name} to {type}", { name: channel.name, type: args.type });
          channel = requireObject(await client.put(`/channels/${channel.id}/privacy`, { privacy }), "channel");
        }
        return { dataHandles: [await writeChannel(ctx, channel, String(team.name))] };
      },
    },
    archive_channel: {
      description: "Archive a channel (reversible with restore_channel)",
      arguments: ChannelArgs,
      execute: async (args: z.infer<typeof ChannelArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const team = await resolveTeam(client, args.team);
        const channel = await resolveChannel(client, team, args.channel);
        if (typeof channel.delete_at === "number" && channel.delete_at > 0) {
          ctx.logger.info("Channel {name} is already archived", { name: channel.name });
          return { dataHandles: [await writeChannel(ctx, channel, String(team.name))] };
        }
        ctx.logger.info("Archiving channel {name} of team {team}", { name: channel.name, team: team.name });
        await client.delete(`/channels/${channel.id}`);
        const after = await resolveChannel(client, team, String(channel.id));
        return { dataHandles: [await writeChannel(ctx, after, String(team.name))] };
      },
    },
    restore_channel: {
      description: "Restore an archived channel",
      arguments: ChannelArgs,
      execute: async (args: z.infer<typeof ChannelArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const team = await resolveTeam(client, args.team);
        const channel = await resolveChannel(client, team, args.channel);
        if (!(typeof channel.delete_at === "number" && channel.delete_at > 0)) {
          ctx.logger.info("Channel {name} is not archived", { name: channel.name });
          return { dataHandles: [await writeChannel(ctx, channel, String(team.name))] };
        }
        ctx.logger.info("Restoring channel {name} of team {team}", { name: channel.name, team: team.name });
        const restored = requireObject(await client.post(`/channels/${channel.id}/restore`), "channel");
        return { dataHandles: [await writeChannel(ctx, restored, String(team.name))] };
      },
    },
    add_channel_member: {
      description: "Add a user to a channel, optionally as a channel admin; the user must already be in the team",
      arguments: AddChannelMemberArgs,
      execute: async (args: z.infer<typeof AddChannelMemberArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const team = await resolveTeam(client, args.team);
        const channel = await resolveChannel(client, team, args.channel);
        const user = await resolveUser(client, args.user);
        const path = `/channels/${channel.id}/members/${user.id}`;
        let state = await memberState(client, path);
        let changed = false;
        if (!state.member) {
          ctx.logger.info("Adding {username} to channel {channel}", { username: user.username, channel: channel.name });
          try {
            await client.post(`/channels/${channel.id}/members`, { user_id: user.id });
          } catch (err) {
            if (err instanceof MattermostApiError && err.errorId === "app.team.get_member.missing.app_error") {
              throw new Error(
                `${user.username} is not a member of team ${team.name}; add them with add_team_member first. (${err.message})`,
              );
            }
            throw err;
          }
          state = await memberState(client, path);
          changed = true;
        } else {
          ctx.logger.info("{username} is already in channel {channel}", {
            username: user.username,
            channel: channel.name,
          });
        }
        if (
          await setSchemeAdmin(
            client,
            ctx,
            path,
            state,
            args.admin,
            `${user.username} in channel ${team.name}.${channel.name}`,
          )
        ) {
          state = await memberState(client, path);
          changed = true;
        }
        const handle = await ctx.writeResource(
          "membership",
          channelMemberInstance(team.name, channel.name, user.username),
          {
            scope: "channel",
            teamId: String(team.id),
            teamName: String(team.name),
            channelId: String(channel.id),
            channelName: String(channel.name),
            userId: String(user.id),
            username: String(user.username),
            member: state.member,
            admin: state.admin,
            roles: state.roles,
            changed,
            updatedAt: now(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    remove_channel_member: {
      description: "Remove a user from a channel",
      arguments: ChannelMemberArgs,
      execute: async (args: z.infer<typeof ChannelMemberArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const team = await resolveTeam(client, args.team);
        const channel = await resolveChannel(client, team, args.channel);
        const user = await resolveUser(client, args.user);
        const path = `/channels/${channel.id}/members/${user.id}`;
        const state = await memberState(client, path);
        if (state.member) {
          ctx.logger.info("Removing {username} from channel {channel}", {
            username: user.username,
            channel: channel.name,
          });
          await client.delete(path);
        } else {
          ctx.logger.info("{username} is not in channel {channel}", { username: user.username, channel: channel.name });
        }
        const handle = await ctx.writeResource(
          "membership",
          channelMemberInstance(team.name, channel.name, user.username),
          {
            scope: "channel",
            teamId: String(team.id),
            teamName: String(team.name),
            channelId: String(channel.id),
            channelName: String(channel.name),
            userId: String(user.id),
            username: String(user.username),
            member: false,
            admin: false,
            roles: [],
            changed: state.member,
            updatedAt: now(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    // ------------------------------------------------------------ config
    get_config: {
      description:
        "Read the server configuration (Mattermost masks secrets) and which settings environment variables fix",
      kind: "read",
      arguments: GetConfigArgs,
      execute: async (args: z.infer<typeof GetConfigArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        ctx.logger.info("Reading server configuration");
        const config = await client.get<unknown>("/config");
        if (!isObject(config)) throw new Error("Mattermost returned a configuration that is not a JSON object");
        const sections = args.sections ?? [];
        const env = await environmentOverrides(client, ctx);
        // Mattermost masks known secrets; redact again by name as a second line
        // of defence (older servers, plugin settings it does not flag).
        const picked = redactConfig(pickSections(config, sections));
        const handle = await ctx.writeResource("config", "config", {
          serverUrl: ctx.globalArgs.url,
          sections,
          config: picked,
          environmentOverrides: sections.length === 0 ? env : env.filter((p) => sections.includes(p.split(".")[0])),
          fetchedAt: now(),
        });
        ctx.logger.info("Stored {count} configuration sections", { count: Object.keys(picked).length });
        return { dataHandles: [handle] };
      },
    },
    patch_config: {
      description:
        "Change server settings: checks each against the live configuration (unknown keys, types, environment overrides), applies the patch and records before and after values",
      arguments: PatchConfigArgs,
      execute: async (args: z.infer<typeof PatchConfigArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const patch = args.patch as JsonObject;
        if (Object.keys(patch).length === 0) throw new Error("patch_config: the patch is empty");
        ctx.logger.info("Checking configuration patch for sections {sections}", {
          sections: Object.keys(patch).join(", "),
        });
        const before = await client.get<unknown>("/config");
        if (!isObject(before)) throw new Error("Mattermost returned a configuration that is not a JSON object");
        const leaves = patchLeaves(patch, before);
        const env = new Set(await environmentOverrides(client, ctx));
        const problems = validatePatch(leaves, before, env, args.allowUnknownKeys ?? false);
        if (problems.length > 0) {
          throw new Error(`Configuration patch rejected, nothing changed:\n  - ${problems.join("\n  - ")}`);
        }

        if (args.dryRun) {
          const changes = describeChanges(leaves, before);
          ctx.logger.info("Dry run: {count} of {total} settings would change", {
            count: changes.filter((c) => c.status === "would-change").length,
            total: changes.length,
          });
          const handle = await ctx.writeResource("configChange", "config-change", {
            serverUrl: ctx.globalArgs.url,
            dryRun: true,
            applied: false,
            changes,
            notApplied: [],
            changedAt: now(),
          });
          return { dataHandles: [handle] };
        }

        ctx.logger.info("Applying configuration patch ({count} settings)", { count: leaves.length });
        const returned = await client.put<unknown>("/config/patch", patch);
        const after = isObject(returned) ? returned : await client.get<unknown>("/config");
        if (!isObject(after)) throw new Error("Mattermost returned a configuration that is not a JSON object");
        const changes = describeChanges(leaves, before, after);
        const notApplied = changes.filter((c) => c.status === "not-applied").map((c) => c.path);
        const handle = await ctx.writeResource("configChange", "config-change", {
          serverUrl: ctx.globalArgs.url,
          dryRun: false,
          applied: true,
          changes,
          notApplied,
          changedAt: now(),
        });
        ctx.logger.info("Configuration patched: {changed} changed, {unchanged} already set", {
          changed: changes.filter((c) => c.status === "changed" || c.status === "applied-unverified").length,
          unchanged: changes.filter((c) => c.status === "unchanged").length,
        });
        if (notApplied.length > 0) {
          throw new Error(
            `Mattermost accepted the patch but these settings did not take the requested value: ${
              notApplied.join(", ")
            }. ` +
              "The server may have normalised or rejected them; see the configChange record",
          );
        }
        return { dataHandles: [handle] };
      },
    },

    // ------------------------------------------------------------ health
    health_check: {
      description: "Check server, database and file store health, and record the version and usage counts",
      kind: "read",
      arguments: HealthArgs,
      execute: async (args: z.infer<typeof HealthArgs>, ctx: Ctx) => {
        const client = clientFor(ctx);
        ctx.logger.info("Checking health of {url}", { url: ctx.globalArgs.url });
        const record = {
          serverUrl: ctx.globalArgs.url,
          healthy: false,
          status: null as string | null,
          databaseStatus: null as string | null,
          filestoreStatus: null as string | null,
          activeSearchBackend: null as string | null,
          version: null as string | null,
          buildNumber: null as string | null,
          enterpriseReady: null as boolean | null,
          responseTimeMs: null as number | null,
          analytics: null as Record<string, number> | null,
          analyticsError: null as string | null,
          error: null as string | null,
          checkedAt: now(),
        };

        // Time one ping without retries, so the response time is a real one.
        const pingClient = clientFor({ ...ctx, globalArgs: { ...ctx.globalArgs, maxRetries: 0 } });
        const started = performance.now();
        let ping: ApiObject | null = null;
        try {
          ping = await pingClient.get<ApiObject>("/system/ping", { get_server_status: true, use_rest_semantics: true });
        } catch (err) {
          // Before 9.6, an unhealthy server answers 500 with the status body.
          record.error = err instanceof Error ? err.message : String(err);
        }
        record.responseTimeMs = Math.round(performance.now() - started);
        if (ping && isObject(ping)) {
          const s = (k: string) => (typeof ping![k] === "string" ? ping![k] as string : null);
          record.status = s("status");
          record.databaseStatus = s("database_status");
          record.filestoreStatus = s("filestore_status");
          record.activeSearchBackend = s("ActiveSearchBackend");
          const ok = (v: string | null) => v === null || v.toUpperCase() === "OK";
          record.healthy = record.status?.toUpperCase() === "OK" && ok(record.databaseStatus) &&
            ok(record.filestoreStatus);
        }

        if (record.error === null) {
          try {
            const cc = await client.get<ApiObject>("/config/client", { format: "old" });
            if (typeof cc.Version === "string") record.version = cc.Version;
            if (typeof cc.BuildNumber === "string") record.buildNumber = cc.BuildNumber;
            if (typeof cc.BuildEnterpriseReady === "string") {
              record.enterpriseReady = cc.BuildEnterpriseReady === "true";
            }
          } catch (err) {
            ctx.logger.warning("Could not read the server version: {error}", {
              error: err instanceof Error ? err.message : String(err),
            });
          }
          if (args.includeAnalytics ?? true) {
            try {
              const rows = await client.get<unknown>("/analytics/old", { name: "standard" });
              if (!Array.isArray(rows)) throw new Error("analytics response is not a list");
              record.analytics = Object.fromEntries(
                rows.filter((r) => isObject(r) && typeof r.name === "string" && typeof r.value === "number")
                  .map((r) => [(r as ApiObject).name as string, (r as ApiObject).value as number]),
              );
            } catch (err) {
              record.analyticsError = err instanceof Error ? err.message : String(err);
              ctx.logger.warning("Could not read usage counts: {error}", { error: record.analyticsError });
            }
          }
        }

        const handle = await ctx.writeResource("health", "health", record);
        if (record.healthy) {
          ctx.logger.info("Server healthy (version {version}, {ms} ms)", {
            version: record.version,
            ms: record.responseTimeMs,
          });
        } else {
          ctx.logger.warning("Server unhealthy: status {status}, database {db}, file store {fs}{error}", {
            status: record.status,
            db: record.databaseStatus,
            fs: record.filestoreStatus,
            error: record.error ? `; ${record.error}` : "",
          });
          if (args.failIfUnhealthy) {
            throw new Error(
              `Mattermost at ${ctx.globalArgs.url} is unhealthy${record.error ? `: ${record.error}` : ""}`,
            );
          }
        }
        return { dataHandles: [handle] };
      },
    },
  },
};

async function environmentOverrides(client: MattermostClient, ctx: Ctx): Promise<string[]> {
  try {
    return flattenTruePaths(await client.get<unknown>("/config/environment"));
  } catch (err) {
    ctx.logger.warning("Could not read which settings environment variables fix: {error}", {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}
