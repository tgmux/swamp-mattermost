/**
 * An in-memory stand-in for the parts of the Mattermost API the behavior
 * calls, for unit tests. Pass {@link FakeMattermost.handle} to
 * `withMockedFetch`.
 *
 * @module
 */

type Obj = Record<string, unknown>;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const notFound = (what: string) =>
  json({ id: `app.${what}.missing.app_error`, message: `${what} not found`, status_code: 404 }, 404);

let seq = 0;
/** Makes a 26-character Mattermost-style id. */
export function fakeId(): string {
  seq++;
  return seq.toString(36).padStart(26, "0");
}

/** A fake Mattermost server holding users, teams, channels, memberships and config. */
export class FakeMattermost {
  /** Users by id. */
  users = new Map<string, Obj>();
  /** Teams by id. */
  teams = new Map<string, Obj>();
  /** Channels by id. */
  channels = new Map<string, Obj>();
  /** Team memberships, keyed `teamId/userId`. */
  teamMembers = new Map<string, Obj>();
  /** Channel memberships, keyed `channelId/userId`. */
  channelMembers = new Map<string, Obj>();
  /** The server configuration (secrets as Mattermost masks them). */
  config: Obj = {
    ServiceSettings: {
      SiteURL: "https://chat.example.com",
      EnableCustomEmoji: false,
      MaximumLoginAttempts: 10,
      EnableUserAccessTokens: false,
      SplitKey: "",
      ExtraObject: null,
    },
    EmailSettings: { SMTPServer: "smtp.example.com", SMTPPassword: "********", EnableSignUpWithEmail: true },
    PluginSettings: { Enable: true, Plugins: {} },
  };
  /** Settings fixed by environment variables, as `GET /config/environment` returns them. */
  environment: Obj = {};
  /** Settings the server ignores on patch (to simulate normalisation). */
  ignoredOnPatch = new Set<string>();
  /** What `GET /system/ping` returns, or a status to fail with. */
  ping: Obj | number = { status: "OK", database_status: "OK", filestore_status: "OK", ActiveSearchBackend: "database" };
  /** Role names the permission scheme uses; a custom scheme renames them. */
  roleNames = {
    teamUser: "team_user",
    teamAdmin: "team_admin",
    channelUser: "channel_user",
    channelAdmin: "channel_admin",
  };
  /** The account the token belongs to (created on first use). */
  me: Obj | null = null;
  /** Every request received, as `METHOD /path`. */
  log: string[] = [];

  /** Adds a user and returns it. */
  addUser(username: string, extra: Obj = {}): Obj {
    const u = {
      id: fakeId(),
      username,
      email: `${username}@example.com`,
      first_name: "",
      last_name: "",
      nickname: "",
      position: "",
      locale: "en",
      roles: "system_user",
      auth_service: "",
      create_at: 1_700_000_000_000,
      update_at: 1_700_000_000_000,
      delete_at: 0,
      ...extra,
    };
    this.users.set(u.id, u);
    return u;
  }

  /** Adds a team and returns it. */
  addTeam(name: string, extra: Obj = {}): Obj {
    const t = {
      id: fakeId(),
      name,
      display_name: name,
      description: "",
      type: "I",
      allow_open_invite: false,
      company_name: "",
      allowed_domains: "",
      create_at: 1_700_000_000_000,
      update_at: 1_700_000_000_000,
      delete_at: 0,
      ...extra,
    };
    this.teams.set(t.id, t);
    return t;
  }

  /** Adds a channel and returns it. */
  addChannel(team: Obj, name: string, extra: Obj = {}): Obj {
    const c = {
      id: fakeId(),
      team_id: team.id,
      name,
      display_name: name,
      type: "O",
      purpose: "",
      header: "",
      creator_id: "",
      create_at: 1_700_000_000_000,
      update_at: 1_700_000_000_000,
      delete_at: 0,
      ...extra,
    };
    this.channels.set(c.id, c);
    return c;
  }

  /** Requests other than GET, as `METHOD /path`. */
  writes(): string[] {
    return this.log.filter((l) => !l.startsWith("GET "));
  }

  /** The fetch handler. */
  handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api\/v4/, "");
    const m = req.method;
    this.log.push(`${m} ${path}`);
    const body = m === "GET" || m === "DELETE" ? null : await req.json().catch(() => null) as Obj | null;
    const seg = path.split("/").filter(Boolean);
    const page = Number(url.searchParams.get("page") ?? 0);
    const perPage = Number(url.searchParams.get("per_page") ?? 60);
    const paged = (items: Obj[]) => json(items.slice(page * perPage, (page + 1) * perPage));
    const findBy = (map: Map<string, Obj>, key: string, value: string) =>
      [...map.values()].find((o) => o[key] === value);

    // ---- system
    if (path === "/system/ping") {
      return typeof this.ping === "number" ? json({ message: "boom" }, this.ping) : json(this.ping);
    }
    if (path === "/config/client") {
      return json({ Version: "10.5.0", BuildNumber: "123", BuildEnterpriseReady: "false" });
    }
    if (path === "/analytics/old") {
      return json([{ name: "unique_user_count", value: this.users.size }, {
        name: "team_count",
        value: this.teams.size,
      }]);
    }
    if (path === "/config" && m === "GET") return json(structuredClone(this.config));
    if (path === "/config/environment") return json(this.environment);
    if (path === "/config/patch" && m === "PUT") {
      const merge = (target: Obj, patch: Obj, prefix: string[]) => {
        for (const [k, v] of Object.entries(patch)) {
          const p = [...prefix, k];
          if (this.ignoredOnPatch.has(p.join("."))) continue;
          if (v && typeof v === "object" && !Array.isArray(v) && target[k] && typeof target[k] === "object") {
            merge(target[k] as Obj, v as Obj, p);
          } else {
            target[k] = /password/i.test(k) ? "********" : v;
          }
        }
      };
      merge(this.config, body ?? {}, []);
      return json(structuredClone(this.config));
    }
    if (path === "/users/me") {
      this.me ??= this.addUser("admin-me", { roles: "system_user system_admin" });
      return json(this.me);
    }

    // ---- users
    if (seg[0] === "users") {
      if (seg.length === 1 && m === "GET") {
        let list = [...this.users.values()];
        if (url.searchParams.get("inactive") === "true") list = list.filter((u) => (u.delete_at as number) > 0);
        if (url.searchParams.get("active") === "true") list = list.filter((u) => u.delete_at === 0);
        return paged(list);
      }
      if (seg.length === 1 && m === "POST") {
        if (findBy(this.users, "username", body!.username as string)) return json({ message: "exists" }, 400);
        const { password: _pw, ...rest } = body!;
        return json(this.addUser(rest.username as string, rest), 201);
      }
      if (seg[1] === "username") {
        const u = findBy(this.users, "username", decodeURIComponent(seg[2]));
        return u ? json(u) : notFound("user");
      }
      if (seg[1] === "email") {
        const u = findBy(this.users, "email", decodeURIComponent(seg[2]));
        return u ? json(u) : notFound("user");
      }
      const u = this.users.get(seg[1]);
      if (!u) return notFound("user");
      if (seg.length === 2 && m === "GET") return json(u);
      if (seg.length === 2 && m === "DELETE") {
        u.delete_at = Date.now();
        return json({ status: "OK" });
      }
      if (seg[2] === "patch") {
        Object.assign(u, body);
        return json(u);
      }
      if (seg[2] === "roles") {
        u.roles = body!.roles;
        return json({ status: "OK" });
      }
      if (seg[2] === "active") {
        u.delete_at = body!.active ? 0 : Date.now();
        return json({ status: "OK" });
      }
    }

    // ---- teams
    if (seg[0] === "teams") {
      if (seg.length === 1 && m === "GET") return paged([...this.teams.values()].filter((t) => t.delete_at === 0));
      if (seg.length === 1 && m === "POST") return json(this.addTeam(body!.name as string, body!), 201);
      if (seg[1] === "name") {
        const t = findBy(this.teams, "name", decodeURIComponent(seg[2]));
        return t ? json(t) : notFound("team");
      }
      const t = this.teams.get(seg[1]);
      if (!t) return notFound("team");
      if (seg.length === 2 && m === "GET") return json(t);
      if (seg.length === 2 && m === "DELETE") {
        t.delete_at = Date.now();
        return json({ status: "OK" });
      }
      if (seg[2] === "patch") return json(Object.assign(t, body));
      if (seg[2] === "privacy") return json(Object.assign(t, { type: body!.privacy }));
      if (seg[2] === "restore") return json(Object.assign(t, { delete_at: 0 }));
      if (seg[2] === "members") {
        if (seg.length === 3 && m === "POST") {
          const key = `${t.id}/${body!.user_id}`;
          const existing = this.teamMembers.get(key);
          const member = {
            team_id: t.id,
            user_id: body!.user_id,
            roles: existing && existing.delete_at === 0 ? existing.roles : this.roleNames.teamUser,
            scheme_user: true,
            scheme_admin: existing && existing.delete_at === 0 ? existing.scheme_admin : false,
            scheme_guest: false,
            delete_at: 0,
          };
          this.teamMembers.set(key, member);
          return json(member, 201);
        }
        const key = `${t.id}/${seg[3]}`;
        const member = this.teamMembers.get(key);
        if (!member) return notFound("team_member");
        if (seg.length === 4 && m === "GET") return json(member);
        if (seg.length === 4 && m === "DELETE") {
          member.delete_at = Date.now();
          return json({ status: "OK" });
        }
        if (seg[4] === "schemeRoles") {
          member.scheme_admin = body!.scheme_admin;
          member.roles = [this.roleNames.teamUser, ...(body!.scheme_admin ? [this.roleNames.teamAdmin] : [])].join(" ");
          return json({ status: "OK" });
        }
      }
      if (seg[2] === "channels") {
        const ofTeam = [...this.channels.values()].filter((c) => c.team_id === t.id);
        if (seg.length === 3) return paged(ofTeam.filter((c) => c.type === "O" && c.delete_at === 0));
        if (seg[3] === "private") return paged(ofTeam.filter((c) => c.type === "P" && c.delete_at === 0));
        if (seg[3] === "deleted") return paged(ofTeam.filter((c) => (c.delete_at as number) > 0));
        if (seg[3] === "name") {
          const c = ofTeam.find((c) => c.name === decodeURIComponent(seg[4]));
          const includeDeleted = url.searchParams.get("include_deleted") === "true";
          return c && (includeDeleted || c.delete_at === 0) ? json(c) : notFound("channel");
        }
      }
    }

    // ---- channels
    if (seg[0] === "channels") {
      if (seg.length === 1 && m === "POST") {
        const team = this.teams.get(body!.team_id as string)!;
        return json(this.addChannel(team, body!.name as string, body!), 201);
      }
      const c = this.channels.get(seg[1]);
      if (!c) return notFound("channel");
      if (seg.length === 2 && m === "GET") return json(c);
      if (seg.length === 2 && m === "DELETE") {
        c.delete_at = Date.now();
        return json({ status: "OK" });
      }
      if (seg[2] === "patch") return json(Object.assign(c, body));
      if (seg[2] === "privacy") return json(Object.assign(c, { type: body!.privacy }));
      if (seg[2] === "restore") return json(Object.assign(c, { delete_at: 0 }));
      if (seg[2] === "members") {
        if (seg.length === 3 && m === "POST") {
          if (!this.teamMembers.get(`${c.team_id}/${body!.user_id}`)) {
            return json({
              id: "app.team.get_member.missing.app_error",
              message: "No team member found for that user ID and team ID.",
              status_code: 404,
            }, 404);
          }
          const member: Obj = {
            channel_id: c.id,
            user_id: body!.user_id,
            roles: this.roleNames.channelUser,
            scheme_user: true,
            scheme_admin: false,
            scheme_guest: false,
          };
          this.channelMembers.set(`${c.id}/${body!.user_id}`, member);
          return json(member, 201);
        }
        const key = `${c.id}/${seg[3]}`;
        const member = this.channelMembers.get(key);
        if (!member) return notFound("channel_member");
        if (seg.length === 4 && m === "GET") return json(member);
        if (seg.length === 4 && m === "DELETE") {
          this.channelMembers.delete(key);
          return json({ status: "OK" });
        }
        if (seg[4] === "schemeRoles") {
          member.scheme_admin = body!.scheme_admin;
          member.roles = [this.roleNames.channelUser, ...(body!.scheme_admin ? [this.roleNames.channelAdmin] : [])]
            .join(
              " ",
            );
          return json({ status: "OK" });
        }
      }
    }
    return json({ message: `fake server has no route for ${m} ${path}` }, 501);
  };
}
