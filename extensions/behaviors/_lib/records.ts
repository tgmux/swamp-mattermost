/**
 * The records the Mattermost behavior stores, and the mappers that turn
 * Mattermost's API objects (snake_case, millisecond timestamps) into them.
 *
 * @module
 */
import { z } from "npm:zod@4";

const isoOrNull = z.string().nullable();

/** A user account. */
export const UserSchema = z.object({
  id: z.string(),
  username: z.string(),
  email: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  nickname: z.string(),
  position: z.string(),
  locale: z.string(),
  roles: z.array(z.string()),
  authService: z.string().describe("Empty for email/password accounts; e.g. `ldap`, `saml`, `gitlab`"),
  isBot: z.boolean(),
  active: z.boolean(),
  createdAt: isoOrNull,
  updatedAt: isoOrNull,
  deactivatedAt: isoOrNull,
  fetchedAt: z.string(),
});

/** A stored user record. */
export type UserRecord = z.infer<typeof UserSchema>;

/** One line of a user listing. */
export const UserSummarySchema = z.object({
  id: z.string(),
  username: z.string(),
  email: z.string(),
  roles: z.array(z.string()),
  isBot: z.boolean(),
  active: z.boolean(),
});

/** The result of `list_users`. */
export const UserListSchema = z.object({
  filter: z.object({
    state: z.enum(["all", "active", "inactive"]),
    team: z.string().nullable(),
    role: z.string().nullable(),
  }),
  count: z.number(),
  truncated: z.boolean(),
  users: z.array(UserSummarySchema),
  fetchedAt: z.string(),
});

/** A team. */
export const TeamSchema = z.object({
  id: z.string(),
  name: z.string(),
  displayName: z.string(),
  description: z.string(),
  type: z.enum(["open", "invite"]),
  allowOpenInvite: z.boolean(),
  companyName: z.string(),
  allowedDomains: z.string(),
  archived: z.boolean(),
  createdAt: isoOrNull,
  updatedAt: isoOrNull,
  archivedAt: isoOrNull,
  fetchedAt: z.string(),
});

/** A stored team record. */
export type TeamRecord = z.infer<typeof TeamSchema>;

/** The result of `list_teams`. */
export const TeamListSchema = z.object({
  count: z.number(),
  truncated: z.boolean(),
  teams: z.array(z.object({
    id: z.string(),
    name: z.string(),
    displayName: z.string(),
    type: z.enum(["open", "invite"]),
    archived: z.boolean(),
  })),
  fetchedAt: z.string(),
});

/** A channel. */
export const ChannelSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  teamName: z.string(),
  name: z.string(),
  displayName: z.string(),
  type: z.enum(["public", "private"]),
  purpose: z.string(),
  header: z.string(),
  creatorId: z.string(),
  archived: z.boolean(),
  createdAt: isoOrNull,
  updatedAt: isoOrNull,
  archivedAt: isoOrNull,
  fetchedAt: z.string(),
});

/** A stored channel record. */
export type ChannelRecord = z.infer<typeof ChannelSchema>;

/** The result of `list_channels`. */
export const ChannelListSchema = z.object({
  teamId: z.string(),
  teamName: z.string(),
  include: z.array(z.enum(["public", "private", "archived"])),
  count: z.number(),
  truncated: z.boolean(),
  channels: z.array(z.object({
    id: z.string(),
    name: z.string(),
    displayName: z.string(),
    type: z.enum(["public", "private"]),
    archived: z.boolean(),
  })),
  fetchedAt: z.string(),
});

/** A user's membership of a team or channel, after a membership change. */
export const MembershipSchema = z.object({
  scope: z.enum(["team", "channel"]),
  teamId: z.string(),
  teamName: z.string(),
  channelId: z.string().nullable(),
  channelName: z.string().nullable(),
  userId: z.string(),
  username: z.string(),
  member: z.boolean(),
  admin: z.boolean().describe("Team or channel admin (scheme admin)"),
  roles: z.array(z.string()),
  changed: z.boolean().describe("False when the user was already in the requested state"),
  updatedAt: z.string(),
});

/** The server configuration, as Mattermost returns it (secrets masked). */
export const ConfigSchema = z.object({
  serverUrl: z.string(),
  sections: z.array(z.string()).describe("Top-level sections stored; every section when the run asked for none"),
  config: z.record(z.string(), z.unknown()),
  environmentOverrides: z.array(z.string()).describe(
    "Settings fixed by environment variables, which the API cannot change",
  ),
  fetchedAt: z.string(),
});

/** One setting a config patch touched. */
export const ConfigChangeEntrySchema = z.object({
  path: z.string(),
  before: z.unknown(),
  requested: z.unknown(),
  after: z.unknown(),
  status: z.enum(["changed", "unchanged", "would-change", "applied-unverified", "not-applied"]),
  redacted: z.boolean().describe("True when values are secret and were not stored"),
});

/** The result of `patch_config`. */
export const ConfigChangeSchema = z.object({
  serverUrl: z.string(),
  dryRun: z.boolean(),
  applied: z.boolean(),
  changes: z.array(ConfigChangeEntrySchema),
  notApplied: z.array(z.string()),
  changedAt: z.string(),
});

/** The result of `health_check`. */
export const HealthSchema = z.object({
  serverUrl: z.string(),
  healthy: z.boolean(),
  status: z.string().nullable(),
  databaseStatus: z.string().nullable(),
  filestoreStatus: z.string().nullable(),
  activeSearchBackend: z.string().nullable(),
  version: z.string().nullable(),
  buildNumber: z.string().nullable(),
  enterpriseReady: z.boolean().nullable(),
  responseTimeMs: z.number().nullable(),
  analytics: z.record(z.string(), z.number()).nullable(),
  analyticsError: z.string().nullable(),
  error: z.string().nullable(),
  checkedAt: z.string(),
});

/** A Mattermost API object; fields are read defensively. */
export type ApiObject = Record<string, unknown>;

function str(o: ApiObject, key: string): string {
  const v = o[key];
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

function ms(o: ApiObject, key: string): number {
  const v = o[key];
  return typeof v === "number" ? v : 0;
}

function iso(o: ApiObject, key: string): string | null {
  const v = ms(o, key);
  return v > 0 ? new Date(v).toISOString() : null;
}

/** Throws unless `o` looks like a Mattermost object with an id. */
export function requireObject(o: unknown, what: string): ApiObject {
  if (!o || typeof o !== "object" || Array.isArray(o) || typeof (o as ApiObject).id !== "string") {
    // Describe the shape only: the body may be a list of other users' details.
    const shape = Array.isArray(o) ? `a list of ${o.length} items` : o === null ? "null" : typeof o;
    throw new Error(`Mattermost returned ${shape} where a ${what} was expected`);
  }
  return o as ApiObject;
}

/** Splits Mattermost's space-separated role string. */
export function splitRoles(roles: unknown): string[] {
  return typeof roles === "string" ? roles.split(/\s+/).filter(Boolean) : [];
}

/** Maps an API user to a {@link UserRecord}. */
export function toUser(u: ApiObject, now: string): UserRecord {
  return {
    id: str(u, "id"),
    username: str(u, "username"),
    email: str(u, "email"),
    firstName: str(u, "first_name"),
    lastName: str(u, "last_name"),
    nickname: str(u, "nickname"),
    position: str(u, "position"),
    locale: str(u, "locale"),
    roles: splitRoles(u.roles),
    authService: str(u, "auth_service"),
    isBot: u.is_bot === true,
    active: ms(u, "delete_at") === 0,
    createdAt: iso(u, "create_at"),
    updatedAt: iso(u, "update_at"),
    deactivatedAt: iso(u, "delete_at"),
    fetchedAt: now,
  };
}

/** Maps an API user to a listing line. */
export function toUserSummary(u: ApiObject): z.infer<typeof UserSummarySchema> {
  return {
    id: str(u, "id"),
    username: str(u, "username"),
    email: str(u, "email"),
    roles: splitRoles(u.roles),
    isBot: u.is_bot === true,
    active: ms(u, "delete_at") === 0,
  };
}

/** Maps an API team to a {@link TeamRecord}. */
export function toTeam(t: ApiObject, now: string): TeamRecord {
  return {
    id: str(t, "id"),
    name: str(t, "name"),
    displayName: str(t, "display_name"),
    description: str(t, "description"),
    type: str(t, "type") === "I" ? "invite" : "open",
    allowOpenInvite: t.allow_open_invite === true,
    companyName: str(t, "company_name"),
    allowedDomains: str(t, "allowed_domains"),
    archived: ms(t, "delete_at") > 0,
    createdAt: iso(t, "create_at"),
    updatedAt: iso(t, "update_at"),
    archivedAt: iso(t, "delete_at"),
    fetchedAt: now,
  };
}

/** Maps an API channel to a {@link ChannelRecord}. */
export function toChannel(c: ApiObject, teamName: string, now: string): ChannelRecord {
  return {
    id: str(c, "id"),
    teamId: str(c, "team_id"),
    teamName,
    name: str(c, "name"),
    displayName: str(c, "display_name"),
    type: str(c, "type") === "P" ? "private" : "public",
    purpose: str(c, "purpose"),
    header: str(c, "header"),
    creatorId: str(c, "creator_id"),
    archived: ms(c, "delete_at") > 0,
    createdAt: iso(c, "create_at"),
    updatedAt: iso(c, "update_at"),
    archivedAt: iso(c, "delete_at"),
    fetchedAt: now,
  };
}
