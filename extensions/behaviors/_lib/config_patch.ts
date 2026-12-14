/**
 * Checks a partial Mattermost configuration against the live one before it
 * is sent, and compares the result afterwards.
 *
 * Mattermost silently ignores keys it does not know, so a misspelt setting
 * would "succeed" and change nothing. This module rejects unknown keys and
 * type mismatches up front, refuses settings the patch endpoint cannot
 * change, and redacts secret values so they never reach stored data.
 *
 * @module
 */

/** A JSON object. */
export type JsonObject = Record<string, unknown>;

/** What Mattermost shows in place of a secret setting. */
export const MASKED = "********";

/** What this extension stores in place of a secret value. */
export const REDACTED = "[redacted]";

/** A setting the patch sets, with its value. */
export interface PatchLeaf {
  /** Dotted path, e.g. `ServiceSettings.SiteURL`. */
  path: string;
  /** Path segments. */
  segments: string[];
  /** The value the patch sets. */
  value: unknown;
}

/** One setting's outcome. */
export interface ChangeEntry {
  path: string;
  before: unknown;
  requested: unknown;
  after: unknown;
  status: "changed" | "unchanged" | "would-change" | "applied-unverified" | "not-applied";
  redacted: boolean;
}

/**
 * Settings the patch endpoint cannot change. Plugin settings are a map, and
 * `PUT /config/patch` does not merge maps field by field.
 */
const UNPATCHABLE: Array<{ prefix: string; reason: string }> = [
  {
    prefix: "PluginSettings.Plugins",
    reason:
      "plugin settings are a map the patch endpoint replaces whole; change them in the System Console or the plugin's own API",
  },
  {
    prefix: "PluginSettings.PluginStates",
    reason: "enable or disable plugins through the plugin API, not a config patch",
  },
  { prefix: "PluginSettings.EnableUploads", reason: "Mattermost does not allow this setting to change over the API" },
  {
    prefix: "PluginSettings.SignaturePublicKeyFiles",
    reason: "Mattermost does not allow this setting to change over the API",
  },
];

const SECRET_NAME = /(password|secret|salt|token|privatekey|apikey|accesskey|datasource|credentials)/i;

/** True for a plain JSON object (not an array or null). */
export function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function kind(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/** Reads the value at `segments`, or undefined when the path is missing. */
export function getPath(obj: unknown, segments: string[]): unknown {
  let cur: unknown = obj;
  for (const s of segments) {
    if (!isObject(cur) || !(s in cur)) return undefined;
    cur = cur[s];
  }
  return cur;
}

/** True when a setting's value is a secret that must not be stored. */
export function isSecret(path: string, ...values: unknown[]): boolean {
  const name = path.split(".").pop() ?? "";
  return SECRET_NAME.test(name) || values.some((v) => v === MASKED);
}

/** Lists the settings a patch sets. Objects in the patch are walked; anything else is a value. */
export function patchLeaves(patch: JsonObject, current: JsonObject): PatchLeaf[] {
  const leaves: PatchLeaf[] = [];
  const walk = (node: JsonObject, segments: string[]) => {
    for (const [key, value] of Object.entries(node)) {
      const next = [...segments, key];
      const currentValue = getPath(current, next);
      // An empty object is a value (it would replace a map), not a section to walk.
      if (isObject(value) && Object.keys(value).length > 0 && (isObject(currentValue) || currentValue === undefined)) {
        walk(value, next);
      } else {
        leaves.push({ path: next.join("."), segments: next, value });
      }
    }
  };
  walk(patch, []);
  return leaves;
}

/**
 * Lists every problem with a patch against the live configuration: unknown
 * settings, type mismatches, unpatchable settings and settings fixed by
 * environment variables. Empty when the patch can be sent.
 */
export function validatePatch(
  leaves: PatchLeaf[],
  current: JsonObject,
  envOverridden: Set<string>,
  allowUnknownKeys: boolean,
): string[] {
  const problems: string[] = [];
  for (const leaf of leaves) {
    const blocked = UNPATCHABLE.find((u) => leaf.path === u.prefix || leaf.path.startsWith(u.prefix + "."));
    if (blocked) {
      problems.push(`${leaf.path}: ${blocked.reason}`);
      continue;
    }
    const parent = getPath(current, leaf.segments.slice(0, -1));
    const key = leaf.segments[leaf.segments.length - 1];
    if (!isObject(parent) || !(key in parent)) {
      if (!allowUnknownKeys) {
        problems.push(
          `${leaf.path}: not a setting this server has (check the spelling and case; pass allowUnknownKeys to send it anyway)`,
        );
      }
      continue;
    }
    const before = parent[key];
    if (before !== null && leaf.value !== null && kind(before) !== kind(leaf.value)) {
      problems.push(`${leaf.path}: expects ${kind(before)}, got ${kind(leaf.value)}`);
    }
    if (envOverridden.has(leaf.path)) {
      problems.push(
        `${leaf.path}: set by an environment variable on the server (MM_...), which overrides the API; change it there`,
      );
    }
  }
  return problems;
}

/** Flattens `GET /config/environment` (true at each overridden setting) to dotted paths. */
export function flattenTruePaths(obj: unknown, prefix: string[] = []): string[] {
  if (obj === true) return [prefix.join(".")];
  if (!isObject(obj)) return [];
  return Object.entries(obj).flatMap(([k, v]) => flattenTruePaths(v, [...prefix, k]));
}

/** Deep equality for JSON values. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && jsonEqual(a[k], b[k]));
  }
  return false;
}

/**
 * Describes each setting before a change (`after` undefined: a dry run) or
 * after one. Secret values are replaced with {@link REDACTED}.
 */
export function describeChanges(leaves: PatchLeaf[], before: JsonObject, after?: JsonObject): ChangeEntry[] {
  return leaves.map((leaf) => {
    const b = getPath(before, leaf.segments);
    const a = after === undefined ? undefined : getPath(after, leaf.segments);
    const redacted = isSecret(leaf.path, b, a);
    let status: ChangeEntry["status"];
    if (after === undefined) {
      status = !redacted && jsonEqual(b, leaf.value) ? "unchanged" : "would-change";
    } else if (redacted) {
      status = "applied-unverified";
    } else if (jsonEqual(a, leaf.value)) {
      status = jsonEqual(b, leaf.value) ? "unchanged" : "changed";
    } else {
      status = "not-applied";
    }
    const hide = (v: unknown) => (redacted && v !== undefined ? REDACTED : v ?? null);
    return {
      path: leaf.path,
      before: hide(b),
      requested: hide(leaf.value),
      after: after === undefined ? null : hide(a),
      status,
      redacted,
    };
  });
}

/** Keeps only the named top-level sections of a configuration. */
export function pickSections(config: JsonObject, sections: string[]): JsonObject {
  if (sections.length === 0) return config;
  const missing = sections.filter((s) => !(s in config));
  if (missing.length > 0) {
    throw new Error(`Config sections not found on this server: ${missing.join(", ")}`);
  }
  return Object.fromEntries(sections.map((s) => [s, config[s]]));
}
