import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where each agent's bearer token lives: outside the repo, so a public checkout ships no usable
 * tokens. Keyed by agent id, with "human" for the dashboard/CLI token. Generated on first run.
 */
export const DEFAULT_CONFIG_PATH = fileURLToPath(new URL("../agents.json", import.meta.url));
export const DEFAULT_TOKENS_PATH = join(homedir(), ".agent-board", "tokens.json");
const ROLE_IDS = ["coordinator", "compactor", "verifier"] as const;

type TokenMap = Record<string, string>;

/** Resolves the tokens file path: env override (tests, custom setups) or the default. */
export function tokensPath(): string {
  return process.env.BOARD_TOKENS_PATH || DEFAULT_TOKENS_PATH;
}

/**
 * The absolute `AGENT_BOARD_CONFIG` path, or null when it is unset or blank.
 * @param env - environment to read
 * @returns the override resolved against the current folder, or null
 */
function configOverride(env: NodeJS.ProcessEnv): string | null {
  const raw = env.AGENT_BOARD_CONFIG?.trim();
  return raw ? resolve(raw) : null;
}

/**
 * Resolves which agents.json to load: `AGENT_BOARD_CONFIG` (for isolated sandboxes) or the repo's.
 * @param env - environment to read
 * @returns absolute config path
 * @throws when `AGENT_BOARD_CONFIG` names a file that does not exist
 */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = configOverride(env);
  if (!override) return DEFAULT_CONFIG_PATH;
  if (!existsSync(override)) {
    throw new Error(`[CONFIG] AGENT_BOARD_CONFIG points to ${override}, which does not exist.`);
  }
  return override;
}

/**
 * The environment for a child process: `AGENT_BOARD_CONFIG` made absolute (the child may run from
 * another folder) when `keepConfig`, else removed, so a sandbox shell can't point the live board
 * or its checks at a sandbox config. Leaves every other variable alone.
 * @param env - environment to copy
 * @param keepConfig - pass the override on
 * @returns a new environment object
 */
export function childEnv(env: NodeJS.ProcessEnv, keepConfig: boolean): NodeJS.ProcessEnv {
  const { AGENT_BOARD_CONFIG: _c, ...rest } = env;
  const override = keepConfig ? configOverride(env) : null;
  return override ? { ...rest, AGENT_BOARD_CONFIG: override } : rest;
}

/**
 * Loads agents.json and fills in every token from the tokens file, creating any that are missing.
 * @param file - path to agents.json (defaults to `AGENT_BOARD_CONFIG`, else the repo's)
 * @param path - tokens file path
 * @returns the parsed config with humanToken and every role, coder and worker token set
 */
export function loadConfig(
  file: string = configPath(),
  path: string = tokensPath()
): any {
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  const tokens = ensureTokens(tokenIds(cfg), path);
  const withToken = (entry: any) => ({ ...entry, token: tokens[entry.id] });
  const roles = Object.fromEntries(
    ROLE_IDS.filter((r) => cfg[r]).map((r) => [r, { ...cfg[r], token: tokens[r] }])
  );
  return {
    ...cfg,
    ...roles,
    humanToken: tokens.human,
    coders: (cfg.coders ?? []).map(withToken),
    workers: (cfg.workers ?? []).map(withToken),
  };
}

/**
 * Lists the agent ids that need a token under a config.
 * @param cfg - parsed agents.json
 * @returns "human", the configured roles, then coder and worker ids
 */
export function tokenIds(cfg: any): string[] {
  return [
    "human",
    ...ROLE_IDS.filter((r) => cfg[r]),
    ...(cfg.coders ?? []).map((c: any) => c.id),
    ...(cfg.workers ?? []).map((w: any) => w.id),
  ];
}

/**
 * Reads the tokens file and adds a random token for each id it lacks (file mode 0600).
 * @param ids - agent ids that need a token
 * @param path - tokens file path
 * @returns the token for every id, as stored on disk
 */
export function ensureTokens(ids: string[], path: string = tokensPath()): TokenMap {
  const stored: TokenMap = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const missing = ids.filter((id) => typeof stored[id] !== "string" || !stored[id]);
  if (missing.length === 0) return stored;
  const next: TokenMap = { ...stored };
  for (const id of missing) next[id] = `${id}-${randomBytes(18).toString("hex")}`;
  // TODO: two processes adding different new ids at the same moment can lose one write; rare
  // (first run, or right after adding an agent) and the next start fills it in again.
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  return JSON.parse(readFileSync(path, "utf8"));
}
