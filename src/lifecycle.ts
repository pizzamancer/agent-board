import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { expandPath } from "./board.js";
import { boardDirFor, type PromoteResult } from "./promote.js";

// The words in this file are what users of the board see. Users run the board for their own
// projects and never meet the hub's development cycle, so nothing here says "stable",
// "promote" or "--dev" (tests/lifecycle.test.ts checks it). The log keeps its old file name.
export const LIVE_LOG = "~/.agent-board/stable.log";
/** Where update writes the output of the install and checks it runs, shown only on failure. */
export const UPDATE_LOG = "~/.agent-board/update.log";
/** Where setup writes the output of the install and checks it runs, shown only on failure. */
export const SETUP_LOG = "~/.agent-board/setup.log";

/** Picks the log file for a quiet install/check run (`update` vs `setup`). */
export function quietLogFor(kind: "update" | "setup"): string {
  return kind === "setup" ? SETUP_LOG : UPDATE_LOG;
}
const START_TIMEOUT_MS = 20_000;
const START_POLL_MS = 250;
const BASE_BRANCH = "main";

/** Help lines for the commands users run the board with. */
export const USER_HELP =
  "Run the board (from any folder):\n" +
  "  agent-board start [--bots]   # start the board in the background (--bots also starts the LLM bots)\n" +
  "  agent-board stop             # stop the board\n" +
  "  agent-board restart [--bots] # stop, then start again\n" +
  "  agent-board status           # is it running, which version, since when\n" +
  "  agent-board update           # get the latest agent-board and restart the board on it";

/**
 * Refuses a board start, stop, restart or update typed inside a linked git worktree, where coding
 * agents work, in any project. The board folder itself is a linked worktree and is allowed.
 * @param cwd - folder the command was typed in
 * @param boardDir - folder the board runs from
 * @returns the refusal message, or null when the command may run
 */
export function linkedWorktreeRefusal(cwd: string, boardDir: string): string | null {
  let out: string[];
  try {
    out = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .split("\n");
  } catch {
    return null;
  }
  const [gitDir, commonDir, top] = out.map(real);
  if (gitDir === commonDir) return null;
  if (existsSync(boardDir) && top === real(boardDir)) return null;
  return (
    `This folder is a git worktree (${top}), where coding agents work, so the board isn't ` +
    `started, stopped or updated from here. Run this from outside a linked worktree, for example ` +
    `from your home folder.`
  );
}

/**
 * The folder whose board processes a plain stop ends: the board folder, or the main checkout on
 * an install from before setup made a board folder. Never the folder the command was typed in.
 * @param mainRoot - main checkout of agent-board
 * @param boardDirExists - whether the board folder exists
 */
export function liveStopDir(mainRoot: string, boardDirExists: boolean): string {
  return boardDirExists ? boardDirFor(mainRoot, false) : mainRoot;
}

/**
 * Refuses `up` for the live port outside the folder the board runs from, which would otherwise
 * crash on a port already in use or run unreviewed edits against the real database.
 * @param repoDir - checkout running `up`
 * @param boardDir - folder the board runs from
 * @param dev - `up --dev`, which uses its own port and database
 * @param boardDirExists - whether that folder exists (a failed first install restores the
 *   board from the main checkout before it does)
 * @returns the refusal message, or null when `up` may run
 */
export function upRefusal(repoDir: string, boardDir: string, dev: boolean, boardDirExists: boolean): string | null {
  if (dev || !boardDirExists || repoDir === boardDir) return null;
  return "The board doesn't run from this folder. Start it from anywhere with:\n  agent-board start";
}

/**
 * Refuses `up` for an `AGENT_BOARD_CONFIG` sandbox whose port or database is one a real board
 * uses, so a sandbox can never answer on the live port or write to a real database.
 * @param sandbox - port and dbPath from the sandbox config
 * @param taken - port and dbPath of the live board and the trial board
 * @returns the refusal message, or null when the sandbox may run
 */
export function sandboxRefusal(
  sandbox: { port: number; dbPath: string },
  taken: { port: number; dbPath: string }[]
): string | null {
  const port = taken.find((t) => Number(t.port) === Number(sandbox.port));
  if (port) return `AGENT_BOARD_CONFIG uses port ${sandbox.port}, which another board uses. Pick a free port.`;
  const db = expandPath(sandbox.dbPath);
  if (taken.some((t) => expandPath(t.dbPath) === db)) {
    return `AGENT_BOARD_CONFIG uses the database ${db}, which another board uses. Pick its own dbPath.`;
  }
  return null;
}

/** The process side of start, injected so tests can fake it. */
export interface StartDeps {
  boardDirExists: boolean;
  portOpen(url: string): Promise<boolean>;
  /** Starts the board in the background; `bots` also starts the LLM bots. */
  spawn(bots: boolean): { alive(): boolean };
  /** The commit the board at `url` reports, or null when it doesn't answer. */
  fetchCommit(url: string): Promise<string | null>;
  sleep(ms: number): Promise<void>;
}

export type StartResult =
  | { status: "already_running" }
  | { status: "not_set_up" }
  | { status: "started"; commit: string }
  | { status: "failed"; reason: string };

/**
 * Starts the board in the background unless something already answers on its port, then waits
 * until it answers, so a board that crashes on startup is reported as a failure.
 * @param url - board URL
 * @param bots - also start the LLM bots
 * @param deps - process side
 * @param timeoutMs - how long to wait for the first answer
 * @returns what happened
 */
export async function startLiveBoard(
  url: string,
  bots: boolean,
  deps: StartDeps,
  timeoutMs = START_TIMEOUT_MS
): Promise<StartResult> {
  if (!deps.boardDirExists) return { status: "not_set_up" };
  if (await deps.portOpen(url)) return { status: "already_running" };
  const child = deps.spawn(bots);
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const commit = await deps.fetchCommit(url);
    if (commit) return { status: "started", commit };
    if (!child.alive()) return { status: "failed", reason: "the board exited during startup" };
    if (Date.now() >= deadline) return { status: "failed", reason: `nothing answered at ${url} in time` };
    await deps.sleep(START_POLL_MS);
  }
}

/**
 * What start, or restart's second half, prints for a result.
 * @returns the message and whether it is a success
 */
export function formatStartResult(result: StartResult, url: string): { ok: boolean; message: string } {
  switch (result.status) {
    case "already_running":
      return { ok: true, message: `The board is already running at ${url}.` };
    case "not_set_up":
      return { ok: false, message: "The board isn't set up yet. Run `pnpm run setup` in your agent-board folder." };
    case "started":
      return { ok: true, message: `The board is running at ${url} (version ${result.commit.slice(0, 7)}).` };
    case "failed":
      return { ok: false, message: `The board didn't start: ${result.reason}. See ${LIVE_LOG}.` };
  }
}

/**
 * `restart`: stops the board, then starts it. When nothing of ours was running but something
 * still answers on the port, start would only report "already running", so restart fails
 * instead of claiming a restart it never did.
 * @param url - board URL
 * @param bots - start the LLM bots too
 * @param stop - stops our board processes; resolves to how many it stopped
 * @param deps - process side of start
 * @returns the start result, or a failure naming what holds the port
 */
export async function restartLiveBoard(
  url: string,
  bots: boolean,
  stop: () => Promise<number>,
  deps: StartDeps,
  timeoutMs = START_TIMEOUT_MS
): Promise<StartResult> {
  if (!deps.boardDirExists) return { status: "not_set_up" };
  const stopped = await stop();
  if (stopped === 0 && (await deps.portOpen(url))) {
    return { status: "failed", reason: `something agent-board didn't start answers at ${url}, so it can't be restarted` };
  }
  return startLiveBoard(url, bots, deps, timeoutMs);
}

/**
 * A command runner for update and setup that keeps install and check output off the screen.
 * Output goes to `logPath` (emptied when the runner is made); a failure throws a short message
 * that names the command and the log, never the output itself, so nothing the checks print
 * reaches the user's screen.
 * @param logPath - absolute path of the log file
 * @param say - prints one progress line
 * @param label - names the folder a command runs in, for the progress line
 * @param env - environment for the commands
 */
export function quietRunner(
  logPath: string,
  say: (line: string) => void,
  label?: (cwd: string) => string | undefined,
  env: NodeJS.ProcessEnv = process.env
): (cmd: string, args: string[], cwd: string) => void {
  writeFileSync(logPath, "");
  return (cmd, args, cwd) => {
    const line = [cmd, ...args].join(" ");
    const tag = label?.(cwd);
    say(`  running ${line}${tag ? ` (${tag})` : ""}...`);
    const fd = openSync(logPath, "a");
    try {
      writeFileSync(fd, `\n$ ${line}  (in ${cwd})\n`);
      const r = spawnSync(cmd, args, { cwd, env, stdio: ["ignore", fd, fd] });
      if (r.status === 0) return;
      throw new Error(`\`${line}\` failed${r.error ? ` (${r.error.message})` : ""}. Its output is in ${logPath}.`);
    } finally {
      closeSync(fd);
    }
  };
}

/** The git side of update, injected so tests run it on throwaway repos. */
export interface UpdateDeps {
  /** Runs git in the agent-board checkout and returns trimmed stdout; throws on failure. */
  git(args: string[]): string;
  /** Moves the board to the tip of main (checks it first, rolls back if it won't start). */
  promote(): Promise<PromoteResult>;
}

/**
 * `update`: brings the checkout's main up to origin's, then moves the board to it. Refuses,
 * touching nothing, unless the checkout is on a clean main that origin's main fast-forwards.
 * A main with commits of its own belongs to someone developing agent-board, who moves the board
 * by the documented developer route instead.
 * @param boardDirExists - whether setup has made the board folder
 * @param deps - git and the board move
 * @returns the message to print and whether it is a success
 */
export async function updateBoard(boardDirExists: boolean, deps: UpdateDeps): Promise<{ ok: boolean; message: string }> {
  if (!boardDirExists) {
    return { ok: false, message: "The board isn't set up yet. Run `pnpm run setup` in your agent-board folder." };
  }
  const branch = currentBranchOrNull(deps);
  if (branch !== BASE_BRANCH) {
    const where = branch ? `branch ${branch}` : "a detached HEAD";
    return { ok: false, message: `Your agent-board folder is on ${where}. Switch it to ${BASE_BRANCH} to update.` };
  }
  if (deps.git(["status", "--porcelain", "--untracked-files=no"])) {
    return { ok: false, message: "Your agent-board folder has uncommitted edits. Commit or discard them to update." };
  }
  try {
    deps.git(["fetch", "-q", "origin", BASE_BRANCH]);
  } catch (err: any) {
    return { ok: false, message: `Couldn't check for updates: ${firstLine(err)}` };
  }
  const upstream = `origin/${BASE_BRANCH}`;
  const ahead = Number(deps.git(["rev-list", "--count", `${upstream}..${BASE_BRANCH}`]));
  if (ahead > 0) {
    return {
      ok: false,
      message:
        `Your ${BASE_BRANCH} has ${ahead} commit(s) that aren't on origin, so update won't move it. ` +
        "If you develop agent-board, see CONTRIBUTING.md for moving the board to your own commits.",
    };
  }
  const behind = Number(deps.git(["rev-list", "--count", `${BASE_BRANCH}..${upstream}`]));
  if (behind > 0) deps.git(["merge", "-q", "--ff-only", upstream]);
  return formatUpdateResult(await deps.promote());
}

/**
 * What update prints for the board move's result.
 * @returns the message and whether it is a success
 */
export function formatUpdateResult(result: PromoteResult): { ok: boolean; message: string } {
  switch (result.status) {
    case "promoted":
      return { ok: true, message: `Updated the board to ${result.sha.slice(0, 7)} (${result.tag}).` };
    case "noop":
      return { ok: true, message: `Already up to date (${result.sha.slice(0, 7)}).` };
    case "refused":
      if (/ has local edits:/.test(result.reason)) {
        return { ok: false, message: "The board's folder has edits made by hand, so update won't touch it." };
      }
      if (/ doesn't exist; /.test(result.reason)) {
        return { ok: false, message: "The board isn't set up yet. Run `pnpm run setup` in your agent-board folder." };
      }
      return { ok: false, message: `Can't update: ${result.reason}` };
    case "checks_failed":
      return {
        ok: false,
        message: `The new version failed its checks, so the board keeps running the old one.\n${result.error}`,
      };
    case "rolled_back":
      return {
        ok: false,
        message: `The new version didn't start, so the board went back to ${result.previous.slice(0, 7)}.\n${result.error}`,
      };
    case "failed":
      if (/another board still answers/.test(result.error)) {
        return {
          ok: false,
          message: `The old board stopped, but another program still answers at ${result.url}, so the new version wasn't started. Stop that program, then run \`agent-board start\`.`,
        };
      }
      return { ok: false, message: `The update failed: ${result.error}` };
  }
}

export type SetupBoardState = "started" | "running" | "running_needs_restart" | "start_failed";

/**
 * The lines setup prints for its board step.
 * @param state - what the step found or did
 * @param url - board URL
 */
export function formatSetupBoardStep(state: SetupBoardState, url: string): string[] {
  switch (state) {
    case "started":
      return [`[setup] The board is running at ${url}.`];
    case "running":
      return [`[setup] Already running at ${url}.`];
    case "running_needs_restart":
      return [
        `[setup] Already running at ${url}, but it started before the owner token existed.`,
        "[setup] Once setup finishes, restart it to load the token:",
        "  agent-board restart",
      ];
    case "start_failed":
      return [`[setup] The board didn't start. See ${LIVE_LOG}, then run:`, "  agent-board start"];
  }
}

/** The checkout's branch, or null on a detached HEAD. */
function currentBranchOrNull(deps: UpdateDeps): string | null {
  try {
    return deps.git(["symbolic-ref", "--short", "-q", "HEAD"]) || null;
  } catch {
    return null;
  }
}

/** First line of an error's message (git's stderr is attached by execFileSync). */
function firstLine(err: any): string {
  const text = String(err?.stderr || err?.message || err).trim();
  return text.split("\n")[0];
}

/** realpath when the path exists, else the path as given. */
function real(p: string): string {
  return existsSync(p) ? realpathSync(p) : p;
}
