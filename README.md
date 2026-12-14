# @dodgy-cloud/mattermost

A [swamp](https://github.com/systeminit/swamp) behavior for running a
**Mattermost** server through its REST API (v4). It covers:

- **Users:** list, read, create, update, set system roles, deactivate and
  reactivate.
- **Teams:** list, read, create, update, archive and restore, and add or
  remove members (optionally as team admins).
- **Channels:** list, read, create, update (including public ↔ private),
  archive and restore, and add or remove members (optionally as channel
  admins).
- **Configuration:** read it, and patch settings safely.
- **Health:** server, database and file store status, version, and usage
  counts.

Every method writes what it read or changed as a record, so a workflow can
read the result through CEL. Changes are idempotent: creating something that
already exists, archiving something already archived or adding an existing
member changes nothing and still records the current state. Nothing is
deleted permanently: users are deactivated, and teams and channels are
archived, so every change can be undone.

## Setup

Make a personal access token for a system admin account (System Console →
Integrations → Integration Management → Enable Personal Access Tokens, then
Profile → Security → Personal Access Tokens). Keep it in a vault:

```bash
swamp extension pull @dodgy-cloud/mattermost
swamp vault put default MATTERMOST_TOKEN   # paste the token when asked
swamp behavior create @dodgy-cloud/mattermost mattermost
```

Then give the definition the server address and the token reference:

```yaml
# models/mattermost.yaml (excerpt)
globalArguments:
  url: https://chat.example.com
  token: ${{ vault.get(default, MATTERMOST_TOKEN) }}
  timeoutMs: 30000 # optional
  maxRetries: 3 # optional
```

A bot account's token also works, but bots need the system admin role for
config, analytics and private channel listings.

## Usage

```bash
# Health, version and usage counts
swamp behavior run mattermost health_check --json

# Users
swamp behavior run mattermost list_users --input state=inactive
swamp behavior run mattermost create_user \
  --input username=alice --input email=alice@example.com \
  --input 'password=${{ vault.get(default, ALICE_INITIAL_PASSWORD) }}'
swamp behavior run mattermost set_user_roles --input user=alice \
  --input 'roles=["system_user","system_admin"]'
swamp behavior run mattermost deactivate_user --input user=alice@example.com

# Teams and channels
swamp behavior run mattermost create_team --input name=eng --input displayName=Engineering
swamp behavior run mattermost add_team_member --input team=eng --input user=alice --input admin=true
swamp behavior run mattermost create_channel --input team=eng --input name=builds \
  --input displayName=Builds --input type=private
swamp behavior run mattermost add_channel_member --input team=eng --input channel=builds --input user=alice
swamp behavior run mattermost archive_channel --input team=eng --input channel=builds

# Configuration: check first, then apply
swamp behavior run mattermost patch_config \
  --input 'patch={"ServiceSettings":{"EnableCustomEmoji":true}}' --input dryRun=true
swamp behavior run mattermost patch_config \
  --input 'patch={"ServiceSettings":{"EnableCustomEmoji":true}}'
```

Users can be named by id, username (`alice`) or email address;
teams and channels by id or URL name (not display name).

## Methods

| Method                                    | Does                                                                    | Record (instance)                                     |
| ----------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------- |
| `list_users`                              | Lists accounts: `state` all/active/inactive, `team`, `role`, `limit`    | `userList` (`users-list`)                             |
| `get_user`                                | Reads one account                                                       | `user` (`user-<username>`)                            |
| `create_user`                             | Creates an account (password, or `authService` + `authData` for SSO)    | `user`                                                |
| `update_user`                             | Changes username, email, names, nickname, position, locale              | `user`                                                |
| `set_user_roles`                          | Replaces system roles; must include `system_user`                       | `user`                                                |
| `deactivate_user` / `activate_user`       | Deactivates (ends sessions) or reactivates                              | `user`                                                |
| `list_teams`                              | Lists teams                                                             | `teamList` (`teams-list`)                             |
| `get_team` / `create_team`                | Reads or creates a team (`type` open/invite)                            | `team` (`team-<name>`)                                |
| `update_team`                             | Display name, description, company, allowed domains, open invite, type  | `team`                                                |
| `archive_team` / `restore_team`           | Archives or restores                                                    | `team`                                                |
| `add_team_member` / `remove_team_member`  | Membership; `admin: true/false` sets the team admin role                | `membership` (`membership-team-<team>@<user>`)        |
| `list_channels`                           | A team's channels; `include` any of public, private, archived           | `channelList` (`channels-<team>`)                     |
| `get_channel` / `create_channel`          | Reads or creates (`type` public/private)                                | `channel` (`channel-<team>.<channel>`)                |
| `update_channel`                          | Name, display name, purpose, header, public ↔ private                   | `channel`                                             |
| `archive_channel` / `restore_channel`     | Archives or restores                                                    | `channel`                                             |
| `add_channel_member` / `remove_channel_member` | Membership (user must be in the team); `admin` sets channel admin  | `membership` (`membership-channel-<team>.<channel>@<user>`) |
| `get_config`                              | Configuration (secrets masked by Mattermost), optionally some `sections` | `config` (`config`)                                  |
| `patch_config`                            | Changes settings; `dryRun` to check only                                | `configChange` (`config-change`)                      |
| `health_check`                            | Ping with database and file store status, version, usage counts         | `health` (`health`)                                   |

List records carry `truncated: true` when `limit` stopped the read early.

## Configuration patches

Mattermost ignores keys it does not know, so a misspelt setting would
"succeed" and change nothing. `patch_config` reads the live configuration
first and rejects the whole patch, changing nothing, if any setting:

- does not exist on this server (pass `allowUnknownKeys: true` to send it
  anyway, e.g. a setting from a newer version),
- has the wrong type (a string where the server has a number),
- is fixed by an `MM_...` environment variable on the server, which the API
  cannot override, or
- is under `PluginSettings.Plugins` or `PluginSettings.PluginStates`, which
  the patch endpoint replaces whole rather than merging.

After applying, it reads the settings back. The `configChange` record lists
each setting's `before`, `requested` and `after` values with a status:
`changed`, `unchanged`, `applied-unverified` (a secret, which Mattermost
masks) or `not-applied`. If any setting did not take the requested value,
the record is still written and the run fails. Secret values (passwords,
keys, tokens, salts, data sources, and anything Mattermost masks) are stored
as `[redacted]`. Put secret values in the patch with `vault.get`, not as
literals.

## Health checks in workflows

`health_check` records an unhealthy or unreachable server instead of
failing, so a workflow can branch on it:

```yaml
jobs:
  - name: monitor
    steps:
      - name: check
        task:
          type: behavior
          behavior: mattermost
          methodName: health_check
      - name: alert
        dependsOn:
          - step: check
            condition:
              type: succeeded
        # A guard skips the step when truthy: alert only when unhealthy.
        guard: ${{ data.latest("mattermost", "health").attributes.healthy }}
        task:
          type: behavior
          behavior: my-notifier # e.g. a @mgreten/ntfy-notify definition
          methodName: send
```

Pass `failIfUnhealthy: true` to fail the run instead (after the record is
written). `includeAnalytics: false` skips the usage counts, which need a
system admin token.

## Pre-flight check

Every method that changes something first runs the `token-valid` check
(label `live`): it calls `/api/v4/users/me` to make sure the server answers
and accepts the token. Skip it with `--skip-check-label live`.

## Permissions

Most methods need a system admin token. Reading users, teams and public
channels works with less. Config, analytics, private and archived channel
listings, role changes and other users' accounts need `manage_system` or
the matching System Console permissions.

## Development

```bash
deno task check
deno task lint
deno task test
```

The unit tests run against an in-memory fake of the API
(`extensions/behaviors/_lib/fake_server_test_util.ts`).

## License

MIT. See LICENSE.txt.
