/**
 * Looks up users, teams and channels by whatever the caller has: an id, a
 * name, or (for users) an email address.
 *
 * @module
 */
import { isApiStatus, type MattermostClient } from "./client.ts";
import { type ApiObject, requireObject } from "./records.ts";

/** Mattermost ids are 26 lowercase base32 characters. */
const ID_PATTERN = /^[a-z0-9]{26}$/;

/** True when `ref` has the shape of a Mattermost id. */
export function looksLikeId(ref: string): boolean {
  return ID_PATTERN.test(ref);
}

/**
 * Normalises a reference: trimmed and lowercased (Mattermost names and ids
 * are lowercase). Rejects references that could never name anything and
 * would otherwise turn into a different URL (".", "..", "/", "?", "#").
 */
export function cleanRef(kind: string, ref: string): string {
  const r = ref.trim().toLowerCase();
  if (r === "" || r === "." || r === ".." || /[/?#\\\s]/.test(r)) {
    throw new Error(`Invalid ${kind} reference ${JSON.stringify(ref)}: use an id or a name`);
  }
  return r;
}

/** Thrown when a user, team or channel does not exist. */
export class NotFoundError extends Error {
  /** Builds the error for a missing `kind` named `ref`. */
  constructor(kind: string, ref: string, hint = "") {
    super(`Mattermost ${kind} "${ref}" not found${hint}`);
    this.name = "NotFoundError";
  }
}

async function getOrNull(
  client: MattermostClient,
  path: string,
  query?: Record<string, string | boolean>,
): Promise<ApiObject | null> {
  try {
    return await client.get<ApiObject>(path, query);
  } catch (err) {
    if (isApiStatus(err, 404)) return null;
    throw err;
  }
}

/** Finds a user by id, username (with or without `@`) or email; null when none matches. */
export async function findUser(client: MattermostClient, ref: string): Promise<ApiObject | null> {
  const r = cleanRef("user", ref);
  let user: ApiObject | null = null;
  if (r.includes("@") && !r.startsWith("@")) {
    user = await getOrNull(client, `/users/email/${encodeURIComponent(r)}`);
  } else {
    const name = cleanRef("user", r.replace(/^@/, ""));
    if (looksLikeId(name)) user = await getOrNull(client, `/users/${name}`);
    user ??= await getOrNull(client, `/users/username/${encodeURIComponent(name)}`);
  }
  return user ? requireObject(user, "user") : null;
}

/** Finds a user by exact username only; null when none has it. */
export async function findUserByUsername(client: MattermostClient, username: string): Promise<ApiObject | null> {
  const user = await getOrNull(client, `/users/username/${encodeURIComponent(cleanRef("username", username))}`);
  return user ? requireObject(user, "user") : null;
}

/** Like {@link findUser}, but throws {@link NotFoundError} when none matches. */
export async function resolveUser(client: MattermostClient, ref: string): Promise<ApiObject> {
  const user = await findUser(client, ref);
  if (!user) throw new NotFoundError("user", ref);
  return user;
}

/** Finds a team by id or name; null when none matches. */
export async function findTeam(client: MattermostClient, ref: string): Promise<ApiObject | null> {
  const r = cleanRef("team", ref);
  let team: ApiObject | null = null;
  if (looksLikeId(r)) team = await getOrNull(client, `/teams/${r}`);
  team ??= await getOrNull(client, `/teams/name/${encodeURIComponent(r)}`);
  return team ? requireObject(team, "team") : null;
}

/** Like {@link findTeam}, but throws {@link NotFoundError} when none matches. */
export async function resolveTeam(client: MattermostClient, ref: string): Promise<ApiObject> {
  const team = await findTeam(client, ref);
  if (!team) throw new NotFoundError("team", ref);
  return team;
}

/**
 * Finds a channel of `team` by id or name, archived channels included;
 * null when none matches. A channel id from another team does not match.
 */
export async function findChannel(client: MattermostClient, team: ApiObject, ref: string): Promise<ApiObject | null> {
  const r = cleanRef("channel", ref.trim().replace(/^~/, ""));
  let channel: ApiObject | null = null;
  if (looksLikeId(r)) {
    channel = await getOrNull(client, `/channels/${r}`);
    if (channel && channel.team_id !== team.id) channel = null;
  }
  channel ??= await getOrNull(
    client,
    `/teams/${team.id}/channels/name/${encodeURIComponent(r)}`,
    { include_deleted: true },
  );
  return channel ? requireObject(channel, "channel") : null;
}

/** Like {@link findChannel}, but throws {@link NotFoundError} when none matches. */
export async function resolveChannel(client: MattermostClient, team: ApiObject, ref: string): Promise<ApiObject> {
  const channel = await findChannel(client, team, ref);
  if (!channel) throw new NotFoundError("channel", ref, ` in team "${team.name}"`);
  return channel;
}
