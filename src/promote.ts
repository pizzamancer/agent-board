import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { get } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

export const DEV_PORT = 4788;
export const DEV_DB_PATH = "~/.agent-board/dev.db";
const TAG_PREFIX = "board-";
const BASE_BRANCH = "main";
const DEFAULT_HEALTH_TIMEOUT_MS = 20_000;
const DEFAULT_POLL_MS = 250;
const PORT_PROBE_TIMEOUT_MS = 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 2000;
const STOP_TIMEOUT_MS = 5000;
const STOP_POLL_MS = 250;

/** The process side of a promote, injected so tests can fake it. */
export interface PromoteDeps {
  /** Runs a command in `cwd`; throws if it exits non-zero. */
  run(cmd: string, args: string[], cwd: string): void;
  /**
   * Stops the board processes started from `dir` and waits until `url` stops answering.
   * @param scope - "port": only the board tree holding `url`'s port (boardTreeOnPort), so
   *   another board started from the same folder, such as a sandbox, keeps running
   */
  stopBoard(dir: string, url: string, scope?: "port"): Promise<void>;
  /** Starts the board from `dir` in the background. */
  startBoard(dir: string): { alive(): boolean };
  /**
   * The commit the board at `url` reports serving, or null if it doesn't answer.
   * @param expectSha - the commit we wait for, when known, so the caller can pick the token
   *   that commit's board accepts (a rollback may cross a token change)
   */
  fetchCommit(url: string, expectSha?: string): Promise<string | null>;
  log(msg: string): void;
}

export interface PromoteOptions {
  repoRoot: string;
  stableDir: string;
  ref: string;
  url: string;
  init?: boolean;
  /** Prefix for the tag put on each promoted commit; the dev board uses its own. */
  tagPrefix?: string;
  /** Which board this promote moves, for its log and errors; defaults to "stable". */
  boardName?: "stable" | "dev";
  checks: string[][];
  install: string[];
  healthTimeoutMs?: number;
  pollMs?: number;
  /**
   * The URL the board at a given commit listens on (that commit's agents.json), so a promote
   * across a port change stops the old port and health-checks the new one. Defaults to `url`.
   */
  urlAt?: (sha: string) => string;
}

export type PromoteResult =
  | { status: "refused"; reason: string }
  | { status: "noop"; sha: string }
  | { status: "checks_failed"; sha: string; error: string }
  | { status: "promoted"; sha: string; tag: string; previous: string | null }
  | { status: "rolled_back"; sha: string; tag: string; previous: string; error: string }
  | { status: "failed"; sha: string; tag: string; error: string; url: string };

/**
 * Moves the stable board to a commit on main, only if that commit passes the checks.
 * Checks run in a throwaway checkout; stable is only stopped after they pass. Any failure
 * after the stop puts stable back on the commit it ran before.
 * @param o - repo paths, target ref, board URL, check and install commands
 * @param deps - process side (run, stop, start, health)
 * @returns what happened; anything but "promoted" or "noop" is a failure
 */
export async function promote(o: PromoteOptions, deps: PromoteDeps): Promise<PromoteResult> {
  const sha = resolveCommit(o.repoRoot, o.ref);
  if (!sha) return { status: "refused", reason: `Unknown ref "${o.ref}"` };
  if (!gitOk(o.repoRoot, ["merge-base", "--is-ancestor", sha, BASE_BRANCH])) {
    return { status: "refused", reason: `${o.ref} (${sha.slice(0, 7)}) is not on ${BASE_BRANCH}` };
  }

  const hasStable = existsSync(o.stableDir);
  if (!hasStable && !o.init) {
    return { status: "refused", reason: `${o.stableDir} doesn't exist; run promote --init first` };
  }
  let previous: string | null = null;
  if (hasStable) {
    const dirty = git(o.stableDir, ["status", "--porcelain"]);
    if (dirty) return { status: "refused", reason: `${o.stableDir} has local edits:\n${dirty}` };
    previous = git(o.stableDir, ["rev-parse", "HEAD"]);
    if (previous === sha) return { status: "noop", sha };
  }

  const checkError = runChecksInTempCheckout(o, sha, deps);
  if (checkError) return { status: "checks_failed", sha, error: checkError };

  const tag = tagFor(o.repoRoot, sha, o.tagPrefix ?? TAG_PREFIX);
  deps.log(`[promote] ${sha.slice(0, 7)} passed checks; tagged ${tag}`);

  // The running board listens where its own commit says, the new one where the target says.
  const runningUrl = previous ? urlFor(o, previous) : o.url;
  const targetUrl = urlFor(o, sha);
  try {
    await deps.stopBoard(o.stableDir, runningUrl);
    // First run: the live board still runs from the main repo and holds the port. Stop only
    // the board on that port: a sandbox or legacy board from the same folder isn't ours.
    if (!hasStable) await deps.stopBoard(o.repoRoot, o.url, "port");
  } catch (err: any) {
    return { status: "failed", sha, tag, url: runningUrl, error: `couldn't stop the board: ${err?.message ?? err}` };
  }

  // A board from some other checkout still holding the port would answer health checks in
  // place of the one we start, so don't start anything while the port is taken.
  const squatter = await deps.fetchCommit(targetUrl);
  if (squatter !== null) {
    return {
      status: "failed",
      sha,
      tag,
      url: targetUrl,
      error: `another board still answers at ${targetUrl} (commit ${squatter.slice(0, 7)}); stop it first. ${o.boardName === "dev" ? "Dev board" : "Stable"} was not restarted.`,
    };
  }

  try {
    await switchStable(o, tag, sha, hasStable ? previous : null, deps);
    deps.log(`[promote] ${o.boardName ?? "stable"} board now runs ${tag}`);
    return { status: "promoted", sha, tag, previous };
  } catch (err: any) {
    const error = String(err?.message ?? err);
    await deps.stopBoard(o.stableDir, targetUrl).catch(() => {});
    try {
      if (previous) {
        deps.log(`[promote] ${error}; rolling back to ${previous.slice(0, 7)}`);
        await switchStable(o, previous, previous, sha, deps);
        return { status: "rolled_back", sha, tag, previous, error };
      }
      // Failed --init: drop the half-made stable checkout (a leftover would make a retry a
      // no-op, and later promotes would skip stopping the main-repo board), then bring back
      // the board the main repo was running.
      if (existsSync(o.stableDir)) {
        git(o.repoRoot, ["worktree", "remove", "--force", o.stableDir]);
        git(o.repoRoot, ["worktree", "prune"]);
      }
      deps.log(`[promote] ${error}; restarting the board from ${o.repoRoot}`);
      const child = deps.startBoard(o.repoRoot);
      await waitForCommit(o, o.url, git(o.repoRoot, ["rev-parse", "HEAD"]), child, deps);
      return { status: "failed", sha, tag, url: o.url, error: `${error}; restored the board from ${o.repoRoot}` };
    } catch (restoreErr: any) {
      return {
        status: "failed",
        sha,
        tag,
        url: runningUrl,
        error: `${error}; restoring the old board also failed: ${restoreErr?.message ?? restoreErr}`,
      };
    }
  }
}

/**
 * Checks out `target` in the stable dir (creating it on first run), reinstalls if needed,
 * starts it and waits until it reports serving `expectSha`.
 * @param from - commit stable ran before, to decide whether the lockfile changed
 */
async function switchStable(
  o: PromoteOptions,
  target: string,
  expectSha: string,
  from: string | null,
  deps: PromoteDeps
) {
  if (existsSync(o.stableDir)) {
    git(o.stableDir, ["checkout", "-q", "--detach", target]);
  } else {
    git(o.repoRoot, ["worktree", "add", "-q", "--detach", o.stableDir, target]);
  }

  const lockChanged =
    from !== null && !gitOk(o.repoRoot, ["diff", "--quiet", from, expectSha, "--", "pnpm-lock.yaml"]);
  if (lockChanged || !existsSync(join(o.stableDir, "node_modules"))) {
    deps.run(o.install[0], o.install.slice(1), o.stableDir);
  }

  const child = deps.startBoard(o.stableDir);
  await waitForCommit(o, urlFor(o, expectSha), expectSha, child, deps);
}

/** The URL the board at `sha` listens on: `o.urlAt` when given, else `o.url`. */
function urlFor(o: PromoteOptions, sha: string): string {
  return o.urlAt ? o.urlAt(sha) : o.url;
}

/**
 * Polls the board at `url` until it reports `sha`. Another server still holding the port
 * reports a different commit, so it can't pass for the new one.
 */
async function waitForCommit(
  o: PromoteOptions,
  url: string,
  sha: string,
  child: { alive(): boolean },
  deps: PromoteDeps
) {
  const deadline = Date.now() + (o.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS);
  let seen: string | null = null;
  while (Date.now() < deadline) {
    if (!child.alive()) throw new Error("the new board process exited during startup");
    seen = await deps.fetchCommit(url, sha);
    if (seen === sha) return;
    await new Promise((r) => setTimeout(r, o.pollMs ?? DEFAULT_POLL_MS));
  }
  throw new Error(
    `board at ${url} didn't report commit ${sha.slice(0, 7)} in time (last seen: ${seen?.slice(0, 7) ?? "no answer"})`
  );
}

/**
 * Runs install and every check in a throwaway checkout of `sha`, then removes it.
 * @returns the error message if anything failed, else null
 */
function runChecksInTempCheckout(o: PromoteOptions, sha: string, deps: PromoteDeps): string | null {
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "agent-board-promote-"))), "checkout");
  git(o.repoRoot, ["worktree", "add", "-q", "--detach", dir, sha]);
  try {
    deps.run(o.install[0], o.install.slice(1), dir);
    for (const [cmd, ...args] of o.checks) deps.run(cmd, args, dir);
    return null;
  } catch (err: any) {
    return String(err?.message ?? err);
  } finally {
    // Our own throwaway checkout: force is safe and needed once install has written to it.
    git(o.repoRoot, ["worktree", "remove", "--force", dir]);
    git(o.repoRoot, ["worktree", "prune"]);
  }
}

/** Reuses a tag with `prefix` already on `sha`, or creates `<prefix>YYYYMMDD-<short sha>`. */
function tagFor(repo: string, sha: string, prefix: string): string {
  const existing = git(repo, ["tag", "--points-at", sha, "--list", `${prefix}*`])
    .split("\n")
    .filter(Boolean);
  if (existing.length > 0) return existing[0];
  const date = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const tag = `${prefix}${date}-${sha.slice(0, 7)}`;
  git(repo, ["tag", tag, sha]);
  return tag;
}

/**
 * Port, URL and database for the stable board or the dev board. The dev board never
 * shares any of them with stable, so trials can't touch real threads.
 * @param cfg - port, boardUrl and dbPath from agents.json
 * @param dev - true for the dev board
 */
export function resolveBoardTarget(
  cfg: { port: number; boardUrl: string; dbPath: string },
  dev: boolean
): { port: number; url: string; dbPath: string } {
  if (!dev) return { port: cfg.port, url: cfg.boardUrl, dbPath: cfg.dbPath };
  return { port: DEV_PORT, url: `http://127.0.0.1:${DEV_PORT}`, dbPath: DEV_DB_PATH };
}

const BOARD_ENTRY_FILES = ["server.ts", "coordinator.ts", "compactor.ts", "verifier.ts", "worker.ts"];

/**
 * The folder promote runs a board from: a sibling of the main checkout.
 * @param mainRoot - main checkout root
 * @param dev - the dev board's folder instead of stable's
 * @returns `<checkout>-stable`, or `<checkout>-stable-dev`
 */
export function boardDirFor(mainRoot: string, dev: boolean): string {
  return join(dirname(mainRoot), `${basename(mainRoot)}-stable${dev ? "-dev" : ""}`);
}

/**
 * What `stop --dev` adds when no dev board runs from this folder: where the dev board from
 * `promote --dev` runs and the command that stops it there. `stop --dev` never reaches into
 * another folder itself. A plain `stop` always reaches the live board, so it needs no hint.
 * @param repoDir - folder `stop` ran in
 * @param boardDir - folder promote runs the board from (boardDirFor)
 * @param dev - whether this is the dev board
 * @param boardDirExists - whether that folder exists
 * @returns the hint, or null when there is nowhere else to point
 */
export function stopElsewhereHint(repoDir: string, boardDir: string, dev: boolean, boardDirExists: boolean): string | null {
  if (!dev || !boardDirExists || boardDir === repoDir) return null;
  const rel = relative(repoDir, boardDir);
  return `The dev board from \`promote --dev\` runs from ${rel}. To stop it:\n  cd ${rel} && pnpm board stop --dev`;
}

/**
 * True if a process command line is a board process started from `repoDir` (the `up`
 * supervisor, the server or a bot). Matches on that checkout's own tsx path, so a stop in
 * one checkout never touches another checkout's board.
 * @param command - full command line from `ps`
 * @param repoDir - checkout root
 */
export function isBoardProcess(command: string, repoDir: string): boolean {
  const tsxMarker = `${repoDir}/node_modules/`;
  return (
    command.includes(tsxMarker) &&
    // "cli.ts up" relative (pnpm board, the detached starter) or by full path (global launcher).
    (/[ /]cli\.ts up\b/.test(command) ||
      // Root-level paths are boards started before the sources moved to src/.
      BOARD_ENTRY_FILES.some((f) => command.endsWith(` ${f}`) || command.endsWith(` src/${f}`)))
  );
}

/** One `ps` row: process id, parent process id and full command line. */
export interface ProcessRow {
  pid: number;
  ppid: number;
  command: string;
}

/**
 * The board processes from `repoDir` that make up the board holding a port: from each listener,
 * walks up to the highest ancestor that is a board process (the `up` supervisor, or the server
 * when started alone), then takes every board process below it. Non-board processes in between
 * (tsx preflight, shells) are walked through but never selected. Two boards started from the
 * same folder on different ports, such as a sandbox, stay apart because they sit in different
 * trees.
 * @param rows - every process (`ps -ax -o pid=,ppid=,command=`)
 * @param listenerPids - processes listening on the port (`lsof -t -iTCP:<port> -sTCP:LISTEN`)
 * @param repoDir - checkout whose board to select
 * @param selfPid - never selected (the running CLI)
 * @returns pids to signal; empty when nothing from `repoDir` holds the port
 */
export function boardTreeOnPort(rows: ProcessRow[], listenerPids: number[], repoDir: string, selfPid?: number): number[] {
  const tree = processTree(rows, repoDir);
  const selected = new Set<number>();
  for (const listener of new Set(listenerPids)) {
    const root = tree.boardRoot(listener);
    if (root === null) continue;
    for (const pid of tree.below(root)) if (tree.isBoard(pid) && pid !== selfPid) selected.add(pid);
  }
  return [...selected];
}

/**
 * What a stop by folder ends: the board holding `port` (boardTreeOnPort), plus every other board
 * tree from `repoDir` in which no process listens on any port. Those are leftovers, such as an
 * `up` supervisor and bots whose server crashed. A tree listening on another port, such as a
 * sandbox started from the same folder, is never selected.
 * @param rows - every process (`ps -ax -o pid=,ppid=,command=`)
 * @param listeners - pid → TCP ports it listens on (parseListeners)
 * @param port - the board's port
 * @param repoDir - checkout whose board to stop
 * @param selfPid - never selected (the running CLI)
 * @returns pids to signal
 */
export function boardStopTargets(
  rows: ProcessRow[],
  listeners: Map<number, number[]>,
  port: number,
  repoDir: string,
  selfPid?: number
): number[] {
  const portPids = [...listeners].filter(([, ports]) => ports.includes(port)).map(([pid]) => pid);
  const selected = new Set(boardTreeOnPort(rows, portPids, repoDir, selfPid));
  const tree = processTree(rows, repoDir);
  for (const row of rows) {
    if (tree.boardRoot(row.pid) !== row.pid) continue;
    const below = tree.below(row.pid);
    if (below.some((pid) => listeners.has(pid))) continue;
    for (const pid of below) if (tree.isBoard(pid) && pid !== selfPid) selected.add(pid);
  }
  return [...selected];
}

/**
 * The listening processes from `lsof -nP -iTCP -sTCP:LISTEN -F pn`. Exit 1 with no output means
 * nothing listens. Any other failure returns null, so a caller never reads "unknown" as "no
 * listeners" and stops a board that is really serving.
 * @param res - lsof's exit status, output and spawn error
 * @returns pid → ports, or null when lsof failed
 */
export function parseListeners(res: { status: number | null; stdout: string; error?: Error }): Map<number, number[]> | null {
  if (res.error || res.status === null || res.status > 1) return null;
  if (res.status === 1 && res.stdout.trim() !== "") return null;
  const listeners = new Map<number, number[]>();
  let pid: number | null = null;
  for (const line of res.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== null) {
      const port = Number(line.slice(line.lastIndexOf(":") + 1));
      if (Number.isInteger(port) && port > 0) listeners.set(pid, [...(listeners.get(pid) ?? []), port]);
    }
  }
  return listeners;
}

/**
 * Parent/child lookups over `rows` for the board processes of `repoDir`.
 * @param rows - every process
 * @param repoDir - checkout whose board processes count
 */
function processTree(rows: ProcessRow[], repoDir: string) {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const children = new Map<number, number[]>();
  for (const r of rows) children.set(r.ppid, [...(children.get(r.ppid) ?? []), r.pid]);
  const isBoard = (pid: number) => {
    const row = byPid.get(pid);
    return row !== undefined && isBoardProcess(row.command, repoDir);
  };
  return {
    isBoard,
    /** The highest board process at or above `pid` (walking through non-board wrappers), or null. */
    boardRoot(pid: number): number | null {
      let root: number | null = null;
      const seen = new Set<number>();
      for (let p: number | undefined = pid; p !== undefined && byPid.has(p) && !seen.has(p); p = byPid.get(p)?.ppid) {
        seen.add(p);
        if (isBoard(p)) root = p;
      }
      return root;
    },
    /** `root` and every process below it. */
    below(root: number): number[] {
      const out: number[] = [];
      const queue = [root];
      const visited = new Set<number>();
      while (queue.length > 0) {
        const p = queue.shift()!;
        if (visited.has(p)) continue;
        visited.add(p);
        out.push(p);
        queue.push(...(children.get(p) ?? []));
      }
      return out;
    },
  };
}

/**
 * The line promote prints after a failure, saying what really answers on the port. A failure
 * doesn't always leave the board down: another board may still hold the port, or a failed
 * --init may have restored the main-repo board.
 * @param url - board URL
 * @param logPath - log to point the owner at
 * @param portOpen - whether anything listens on the URL's port (isPortOpen)
 * @param commit - commit that board reports (fetchServedCommit), or null if unknown
 * @returns one log line
 */
export function describeBoardAfterFailure(
  url: string,
  logPath: string,
  portOpen: boolean,
  commit: string | null
): string {
  if (!portOpen) return `[promote] The board at ${url} is NOT running. Check ${logPath}`;
  const served = commit ? `commit ${commit.slice(0, 7)}` : "an unknown commit";
  return `[promote] A board still answers at ${url} (${served}). Check ${logPath}`;
}

/**
 * The board URL a commit is configured for: `boardUrl` in that commit's agents.json. Lets
 * promote follow a port change in either direction, including a rollback to an older port.
 * @param repoRoot - repo that has the commit
 * @param sha - commit to read
 * @param fallback - URL to use when the commit has no readable agents.json or boardUrl
 * @returns the commit's board URL, or `fallback`
 */
export function boardUrlAt(repoRoot: string, sha: string, fallback: string): string {
  try {
    const cfg = JSON.parse(git(repoRoot, ["show", `${sha}:agents.json`]));
    return typeof cfg.boardUrl === "string" && cfg.boardUrl ? cfg.boardUrl : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The owner token a commit's board accepts: a non-empty `humanToken` in that commit's
 * agents.json (commits before per-install tokens shipped one), else `fallback`. Lets promote
 * health-check a rollback to a commit from before the token change.
 * @param repoRoot - repo that has the commit
 * @param sha - commit to read
 * @param fallback - token to use when the commit's agents.json names none
 * @returns the commit's human token, or `fallback`
 */
export function humanTokenAt(repoRoot: string, sha: string, fallback: string): string {
  try {
    const cfg = JSON.parse(git(repoRoot, ["show", `${sha}:agents.json`]));
    return typeof cfg.humanToken === "string" && cfg.humanToken ? cfg.humanToken : fallback;
  } catch {
    return fallback;
  }
}

/** The process side of waitForStopped, injected so tests can fake it. */
export interface StopWaitDeps {
  isAlive(pid: number): boolean;
  portOpen(url: string): Promise<boolean>;
  sleep(ms: number): Promise<void>;
}

const REAL_STOP_WAIT_DEPS: StopWaitDeps = {
  isAlive: isPidAlive,
  portOpen: isPortOpen,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * Waits until every stopped board process has exited AND nothing listens on `url`'s port.
 * Both are needed: on a port change `url` is the new port, already free while the old
 * process is still closing its database.
 * @param pids - processes that were sent SIGTERM
 * @param url - board URL whose port must be free
 * @param deps - process side; real by default
 * @param timeoutMs - give up after this long
 * @param pollMs - delay between checks
 * @returns resolves once both hold; throws naming what is still up after `timeoutMs`
 */
export async function waitForStopped(
  pids: number[],
  url: string,
  deps: StopWaitDeps = REAL_STOP_WAIT_DEPS,
  timeoutMs = STOP_TIMEOUT_MS,
  pollMs = STOP_POLL_MS
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let alive = pids;
  let portOpen = true;
  while (true) {
    alive = alive.filter((pid) => deps.isAlive(pid));
    portOpen = alive.length === 0 ? await deps.portOpen(url) : true;
    if (alive.length === 0 && !portOpen) return;
    if (Date.now() >= deadline) break;
    await deps.sleep(pollMs);
  }
  const port = new URL(url).port;
  if (alive.length > 0) {
    throw new Error(`[stop] process(es) ${alive.join(", ")} still running after ${timeoutMs / 1000}s`);
  }
  throw new Error(`[stop] ${url} is still answering after ${timeoutMs / 1000}s. Check: lsof -nP -iTCP:${port}`);
}

/**
 * Whether a process still exists. EPERM means it exists but isn't ours, so it counts.
 * @param pid - process id
 */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

/**
 * Whether anything accepts TCP connections on the URL's port. Opens a bare TCP connection
 * and closes it without sending a byte. Node's fetch can crash the whole process with an
 * uncatchable `setTypeOfService EINVAL` when it hits a server that is shutting down, so the
 * "has the board stopped?" check must not use HTTP.
 * @param url - board URL; only host and port are used
 * @returns false only when every address refused the connection; true for anything else,
 *   including a timeout, so an unclear answer never reads as "stopped"
 */
export function isPortOpen(url: string): Promise<boolean> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const socket = connect({ host: hostname.replace(/^\[|\]$/g, ""), port: Number(port) });
    const finish = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(PORT_PROBE_TIMEOUT_MS, () => finish(true));
    socket.once("connect", () => finish(true));
    socket.once("error", (err) => finish(!isRefused(err)));
  });
}

/**
 * True if a connect error means "nothing listening". `localhost` tries ::1 and 127.0.0.1,
 * and Node reports two refusals as one AggregateError with no code of its own.
 */
function isRefused(err: unknown): boolean {
  if (err instanceof AggregateError) return err.errors.length > 0 && err.errors.every(isRefused);
  return (err as NodeJS.ErrnoException)?.code === "ECONNREFUSED";
}

/**
 * The commit a board reports in /api/meta, or null if it doesn't answer properly. Uses
 * node:http, not fetch: this runs against boards that may be dying (a failed start, a
 * rollback), and fetch can crash the process there (see isPortOpen).
 * @param url - board URL
 * @param token - bearer token for /api/meta
 * @param timeoutMs - give up after this long without a full answer
 */
export function fetchServedCommit(
  url: string,
  token: string,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS
): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (commit: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.destroy();
      resolve(commit);
    };
    const req = get(`${url}/api/meta`, { headers: { Authorization: `Bearer ${token}` } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(null);
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (body += d));
      res.on("error", () => finish(null));
      res.on("end", () => {
        try {
          finish((JSON.parse(body) as { commit?: string | null }).commit ?? null);
        } catch {
          finish(null);
        }
      });
    });
    req.on("error", () => finish(null));
    const timer = setTimeout(() => finish(null), timeoutMs);
  });
}

/** Runs git and returns trimmed stdout; throws on failure. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Runs git and reports whether it exited 0. */
function gitOk(cwd: string, args: string[]): boolean {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

/** Full sha of `ref` as a commit, or null if it doesn't resolve. */
function resolveCommit(repo: string, ref: string): string | null {
  try {
    return git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  } catch {
    return null;
  }
}
