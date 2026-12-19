import { childEnv, DEFAULT_CONFIG_PATH, loadConfig } from "./config.js";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PROJECT_ID,
  IDEA_TAG_RE,
  expandPath,
  mainRepoRoot,
  type Brief,
  type Claim,
  type IdeaPost,
  type IdeaUpdate,
  type Post,
  type Project,
  type Thread,
} from "./board.js";
import { runChecks } from "./check.js";
import { BOARD_TIMEOUT_MS, EXIT_BLOCKED, findGuardViolations, identifyAgent, installGuardHook } from "./guard.js";
import { initOwnerToken, loadOwnerHash, ownerHashPath } from "./owner-token.js";
import {
  LIVE_LOG,
  quietLogFor,
  USER_HELP,
  formatSetupBoardStep,
  formatStartResult,
  linkedWorktreeRefusal,
  liveStopDir,
  quietRunner,
  type StartDeps,
  restartLiveBoard,
  startLiveBoard,
  updateBoard,
  sandboxRefusal,
  upRefusal,
} from "./lifecycle.js";
import { addLocalExclude, cliEntry, highRiskForAdd, hookCliDir, inspectRepo } from "./projects.js";
import { threadFinished } from "./thread-end.js";
import {
  boardDirFor,
  boardStopTargets,
  boardTreeOnPort,
  boardUrlAt,
  describeBoardAfterFailure,
  fetchServedCommit,
  humanTokenAt,
  isPortOpen,
  parseListeners,
  type ProcessRow,
  promote,
  resolveBoardTarget,
  type PromoteResult,
  stopElsewhereHint,
  waitForStopped,
} from "./promote.js";
import {
  DEFAULT_TIMEOUT_SEC,
  EXIT_OK,
  EXIT_USAGE,
  formatPosts,
  resolveAgentToken,
  waitForMention,
} from "./wait.js";

const cfg = loadConfigOrExit();
const [cmd, ...args] = process.argv.slice(2);
// Env override lets tests point the CLI at a dead port instead of the live board.
const BOARD_URL: string = process.env.BOARD_URL ?? cfg.boardUrl;
process.on("unhandledRejection", exitWithError);
process.on("uncaughtException", exitWithError);

/**
 * Calls the board API. The default token is the owner token when BOARD_OWNER_TOKEN is set for
 * this one command (project changes, approvals), else the shared humanToken.
 */
async function api<T = any>(
  path: string,
  method = "GET",
  body?: unknown,
  token: string = process.env.BOARD_OWNER_TOKEN || cfg.humanToken,
  timeoutMs?: number
): Promise<T> {
  const res = await fetch(`${BOARD_URL}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  const text = await res.text();
  if (res.status === 403 && /"owner_required":true/.test(text)) {
    throw new Error(
      "This needs the owner token: run it as `BOARD_OWNER_TOKEN=<token> agent-board ...` " +
        "(set it for this one command only, never in a shell profile, or agents inherit it)."
    );
  }
  if (!res.ok) throw new Error(`${res.status} ${text}`);
  return JSON.parse(text) as T;
}

/**
 * Starts one board process from this checkout with its own tsx and `cwd` set here, so it works
 * from any folder (the global launcher keeps the caller's folder). The file stays a relative
 * argument so `isBoardProcess` can match it.
 */
function launch(label: string, file: string, env: Record<string, string>) {
  const proc = spawn(join(REPO_DIR, "node_modules", ".bin", "tsx"), [file], {
    cwd: REPO_DIR,
    env: { ...childEnv(process.env, true), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => process.stdout.write(`[${label}] ${d}`));
  proc.stderr.on("data", (d) => process.stderr.write(`[${label}] ${d}`));
  return proc;
}

async function waitForServer(url: string, attempts = 30) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${url}/api/meta`, {
        headers: { Authorization: `Bearer ${cfg.humanToken}` },
      });
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Server did not start in time");
}

/** The hub checkout root (this file lives in its src/). */
const REPO_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
// Same ceiling as ThreadSchema.max_auto_turns in server.ts.
const MAX_AUTO_TURNS_CAP = 20;
// Same range as ThreadSchema.max_posts in server.ts: 2 fits the kickoff plus one reply.
const MAX_POSTS_MIN = 2;
const MAX_POSTS_CAP = 200;
const STABLE_LOG = LIVE_LOG;
const DEV_LOG = "~/.agent-board/dev.log";

/**
 * The board processes from `repoDir` that hold `url`'s port (boardTreeOnPort), so another
 * board started from the same folder on another port, such as a sandbox, is left alone.
 * @param repoDir - checkout whose board to list
 * @param url - board URL; only its port is used
 */
function boardProcessesOnPort(repoDir: string, url: string): Array<{ pid: number; command: string }> {
  const rows = processRows();
  const pids = boardTreeOnPort(rows, portListeners(url), repoDir, process.pid);
  return rows.filter((r) => pids.includes(r.pid)).map(({ pid, command }) => ({ pid, command }));
}

/**
 * The board processes from `repoDir` a stop ends: the board on `url`'s port plus leftovers that
 * hold no port (boardStopTargets), so a sandbox from the same folder on another port survives.
 * @param repoDir - checkout whose board to stop
 * @param url - board URL; only its port is used
 * @throws when lsof can't list listening ports, rather than guess and stop a serving board
 */
function boardProcessesToStop(repoDir: string, url: string): Array<{ pid: number; command: string }> {
  const res = spawnSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pn"], { encoding: "utf8" });
  const listeners = parseListeners({ status: res.status, stdout: res.stdout ?? "", error: res.error });
  if (!listeners) {
    throw new Error(`[stop] couldn't list listening ports with lsof (${res.error?.message ?? `exit ${res.status}`}), so nothing was stopped.`);
  }
  const rows = processRows();
  const pids = boardStopTargets(rows, listeners, Number(new URL(url).port), repoDir, process.pid);
  return rows.filter((r) => pids.includes(r.pid)).map(({ pid, command }) => ({ pid, command }));
}

/** Every process with its parent, from `ps`. */
function processRows(): ProcessRow[] {
  return execFileSync("ps", ["-ax", "-o", "pid=,ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }));
}

/**
 * The processes listening on `url`'s port. lsof exits 1 when nothing listens, read as none.
 * @param url - board URL; only its port is used
 */
function portListeners(url: string): number[] {
  const res = spawnSync("lsof", ["-nP", "-t", `-iTCP:${new URL(url).port}`, "-sTCP:LISTEN"], { encoding: "utf8" });
  return [...new Set((res.stdout ?? "").split("\n").map((l) => Number(l.trim())).filter((n) => n > 0))];
}

/**
 * Stops the board started from `repoDir` on `url`'s port (the `up` supervisor, server and bots)
 * plus that folder's leftovers holding no port, and leaves a board from the same folder serving
 * another port, such as a sandbox (boardProcessesToStop). Then waits until those processes have exited and nothing accepts connections on `url`'s
 * port (waitForStopped). Other checkouts' boards and other node processes are never touched.
 * The port check is a bare TCP probe, never HTTP: fetch against a server mid-shutdown can
 * crash promote.
 * @param repoDir - checkout whose board to stop
 * @param url - board URL to wait on
 * @param opts - hint: printed when nothing runs here; quiet: print nothing (the caller words it);
 *   scope "port": only the board holding `url`'s port (boardProcessesOnPort)
 * @returns how many processes were stopped; throws after 5s if they or the port stay up
 */
async function stopBoard(
  repoDir: string,
  url: string,
  opts: { hint?: string | null; quiet?: boolean; scope?: "port" } = {}
): Promise<number> {
  const say = opts.quiet ? () => {} : (m: string) => console.log(m);
  const targets = opts.scope === "port" ? boardProcessesOnPort(repoDir, url) : boardProcessesToStop(repoDir, url);

  if (targets.length === 0) {
    say(`[stop] No board processes running from ${repoDir}.`);
    if (opts.hint) say(opts.hint);
    return 0;
  }

  for (const t of targets) {
    try {
      process.kill(t.pid, "SIGTERM");
      say(`[stop] Sent SIGTERM to ${t.pid}: ${basename(t.command.split(" ").at(-1) ?? "")}`);
    } catch {
      // Already exited, e.g. a bot that `up` shut down first.
    }
  }

  await waitForStopped(targets.map((t) => t.pid), url);
  say(`[stop] Board stopped; ${url} is free.`);
  return targets.length;
}

/**
 * Starts `up --solo` (or `up` with the LLM bots) from `dir` as a detached background process,
 * logging to `logPath`. Drops PORT/DB_PATH/BOARD_URL from the environment so a dev shell can't
 * leak into stable, and AGENT_BOARD_CONFIG too for stable, which follows its own agents.json.
 * @param dir - checkout to start the board from
 * @param dev - start the dev board (`--dev`) instead of stable
 * @param logPath - file the board's output is appended to
 * @param bots - also start the LLM bots (plain `up` instead of `up --solo`)
 * @returns a handle that reports whether the process is still running
 */
function startDetachedBoard(dir: string, dev: boolean, logPath: string, bots = false): { alive(): boolean } {
  const { PORT: _p, DB_PATH: _d, BOARD_URL: _u, ...env } = childEnv(process.env, dev);
  const log = openSync(expandPath(logPath), "a");
  const tsx = join(dir, "node_modules", ".bin", "tsx");
  const child = spawn(tsx, [cliEntry(dir), "up", ...(bots ? [] : ["--solo"]), ...(dev ? ["--dev"] : [])], {
    cwd: dir,
    env,
    detached: true,
    stdio: ["ignore", log, log],
  });
  let exited = false;
  child.on("exit", () => (exited = true));
  child.unref();
  return { alive: () => !exited };
}

/**
 * Promotes a commit on main to the stable board (see promote.ts), from any checkout.
 * `--dev` promotes to the dev board instead: its own checkout, port, database, log and
 * `dev-board-*` tags, so a trial never touches stable.
 * @param argv - `[ref] [--init] [--dev]`
 */
async function handlePromote(argv: string[]) {
  const { pos, flags } = parseArgs(argv);
  const dev = flags.dev === true;
  const { result, stableDir, logPath } = await runPromote({ dev, ref: pos[0] ?? "main", init: flags.init === true });

  if (result.status === "promoted" || result.status === "noop") {
    console.log(formatPromoteSummary(result.status, result.sha, stableDir, dev));
    return;
  }
  console.error(`[promote] ${result.status}: ${"reason" in result ? result.reason : result.error}`);
  if (result.status === "failed") console.error(await boardStateAfterFailure(result.url, logPath));
  process.exit(1);
}

/**
 * The line a successful or no-op promote ends with, naming the board it moved.
 * @param status - "promoted" or "noop"
 * @param sha - commit the board now runs
 * @param dir - folder the board runs from
 * @param dev - a `--dev` promote
 * @returns e.g. `[promote] promoted: dev board runs abc1234 (/x/agent-board-stable-dev)`
 */
export function formatPromoteSummary(status: "promoted" | "noop", sha: string, dir: string, dev: boolean): string {
  return `[promote] ${status}: ${dev ? "dev board" : "stable"} runs ${sha.slice(0, 7)} (${dir})`;
}

/** The main checkout of this agent-board install, even when the CLI runs from a worktree of it. */
function hubMainRoot(): string {
  return normReal(dirname(resolve(REPO_DIR, git(REPO_DIR, ["rev-parse", "--git-common-dir"]))));
}

/**
 * Runs promote with the real process side. `quiet` keeps its progress lines and the output of
 * install and the checks off the screen (shown only when a step fails), for commands whose users
 * don't need the mechanics: update and setup.
 * @param o - dev board or stable, ref, --init, quiet
 * @returns the result, plus the board folder and log it used
 */
async function runPromote(o: { dev: boolean; ref: string; init: boolean; quiet?: "update" | "setup" }): Promise<{
  result: PromoteResult;
  stableDir: string;
  logPath: string;
}> {
  const { dev, quiet } = o;
  const mainRoot = hubMainRoot();
  const stableDir = boardDirFor(mainRoot, dev);
  const url = resolveBoardTarget(cfg, dev).url;
  // Stable follows each commit's own agents.json, so a promote across a port change (or a
  // rollback to an older port) stops and health-checks the right port. Dev's port is code.
  const urlAt = dev ? undefined : (sha: string) => boardUrlAt(mainRoot, sha, url);
  const logPath = dev ? DEV_LOG : STABLE_LOG;
  const guard = armAfterStop(() => recoveryHelp(stableDir, mainRoot, url, dev, logPath, urlAt));
  // Install and checks never see a sandbox config: they test the commit, not this shell.
  const checkEnv = childEnv(process.env, false);
  const runQuietly = quiet
    ? quietRunner(
        expandPath(quietLogFor(quiet)),
        (m) => console.log(m),
        (cwd) => (cwd === stableDir ? "board folder" : "verify copy"),
        checkEnv
      )
    : null;

  const result = await promote(
    {
      repoRoot: mainRoot,
      stableDir,
      ref: o.ref,
      url,
      urlAt,
      init: o.init,
      tagPrefix: dev ? "dev-board-" : undefined,
      boardName: dev ? "dev" : "stable",
      checks: [
        ["pnpm", "typecheck"],
        ["pnpm", "test"],
      ],
      install: ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"],
    },
    {
      run: (c, a, cwd) => {
        if (runQuietly) return runQuietly(c, a, cwd);
        execFileSync(c, a, { cwd, env: checkEnv, stdio: "inherit" });
      },
      stopBoard: async (dir, u, scope) => {
        guard.arm();
        await stopBoard(dir, u, { quiet: Boolean(quiet), scope });
      },
      startBoard: (dir) => startDetachedBoard(dir, dev, logPath),
      fetchCommit: (u, sha) =>
        fetchServedCommit(u, sha ? humanTokenAt(mainRoot, sha, cfg.humanToken) : cfg.humanToken),
      log: quiet ? () => {} : (m) => console.log(m),
    }
  ).finally(() => guard.disarm());
  return { result, stableDir, logPath };
}

/** One line saying what really answers on the board's port after a failed promote or update. */
async function boardStateAfterFailure(url: string, logPath: string): Promise<string> {
  const portOpen = await isPortOpen(url);
  const commit = portOpen ? await fetchServedCommit(url, cfg.humanToken) : null;
  return describeBoardAfterFailure(url, logPath, portOpen, commit);
}

/**
 * Where the live board runs and how to reach it, for start, stop, restart, status and update.
 * Its URL and token come from the commit the board folder holds (which can differ from main's
 * across a port or token change); before setup there is no board folder and main's are used.
 */
function liveBoard(): { mainRoot: string; boardDir: string; exists: boolean; url: string; token: string } {
  const mainRoot = hubMainRoot();
  const boardDir = boardDirFor(mainRoot, false);
  const exists = existsSync(boardDir);
  const head = exists && gitOk(boardDir, ["rev-parse", "HEAD"]) ? git(boardDir, ["rev-parse", "HEAD"]) : null;
  return {
    mainRoot,
    boardDir,
    exists,
    url: head ? boardUrlAt(mainRoot, head, cfg.boardUrl) : cfg.boardUrl,
    token: head ? humanTokenAt(mainRoot, head, cfg.humanToken) : cfg.humanToken,
  };
}

/** Exits 1 when the command was typed in a linked worktree, where coding agents work. */
function refuseInLinkedWorktree(boardDir: string) {
  const refusal = linkedWorktreeRefusal(process.cwd(), boardDir);
  if (!refusal) return;
  console.error(refusal);
  process.exit(1);
}

/** The real process side of starting the live board (see startLiveBoard). */
function liveStartDeps(live: ReturnType<typeof liveBoard>): StartDeps {
  return {
    boardDirExists: live.exists,
    portOpen: isPortOpen,
    spawn: (b) => startDetachedBoard(live.boardDir, false, STABLE_LOG, b),
    fetchCommit: (u) => fetchServedCommit(u, live.token),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

/**
 * `start [--bots]` and `restart [--bots]`: (re)starts the board in the background from any folder.
 * Exits 1 when the board isn't running afterwards.
 * @param restart - stop it first
 */
async function handleStart(bots: boolean, restart: boolean): Promise<void> {
  const live = liveBoard();
  const deps = liveStartDeps(live);
  const result = restart
    ? await restartLiveBoard(live.url, bots, () => stopLiveBoard(live), deps)
    : await startLiveBoard(live.url, bots, deps);
  const out = formatStartResult(result, live.url);
  (out.ok ? console.log : console.error)(out.message);
  if (!out.ok) process.exit(1);
}

/** Stops the live board's processes; resolves to how many it stopped. */
function stopLiveBoard(live: ReturnType<typeof liveBoard>): Promise<number> {
  return stopBoard(liveStopDir(live.mainRoot, live.exists), live.url, { quiet: true });
}

/** `stop`: stops the board from any folder; the folder the command is typed in doesn't matter. */
async function handleStopLive(): Promise<void> {
  const live = liveBoard();
  const stopped = await stopLiveBoard(live);
  if (stopped > 0) return console.log("Stopped the board.");
  if (await isPortOpen(live.url)) {
    return console.log(`Something still answers at ${live.url}, but agent-board didn't start it here, so it was left running.`);
  }
  console.log("The board wasn't running.");
}

/** `status`: whether the board runs, which version, since when, and where. Exits 1 when it doesn't run. */
async function handleStatus(dev = false) {
  if (dev) {
    const target = resolveBoardTarget(cfg, true);
    if (!(await isPortOpen(target.url))) {
      console.log(`The dev board is not running at ${target.url}. Start it with:\n  pnpm board up --solo --dev`);
      process.exit(1);
    }
    const commit = await fetchServedCommit(target.url, cfg.humanToken);
    if (!commit) {
      console.log(`Something answers at ${target.url}, but not as this board does (another program, or a different token).`);
      process.exit(1);
    }
    const mainRoot = mainRepoRoot(REPO_DIR);
    const devDir = mainRoot ? boardDirFor(mainRoot, true) : null;
    const tag =
      mainRoot && gitOk(mainRoot, ["tag", "--points-at", commit, "--list", "dev-board-*"])
        ? git(mainRoot, ["tag", "--points-at", commit, "--list", "dev-board-*"]).split("\n").filter(Boolean)[0]
        : undefined;
    const candidates = [REPO_DIR, ...(devDir && existsSync(devDir) ? [devDir] : [])];
    const supervisor = candidates
      .flatMap((d) => boardProcessesOnPort(d, target.url))
      .find((p) => /[ /]cli\.ts up\b/.test(p.command) && /\s--dev\b/.test(p.command));
    const since = supervisor ? spawnSync("ps", ["-o", "lstart=", "-p", String(supervisor.pid)], { encoding: "utf8" }).stdout.trim() : "";
    const bots = supervisor ? !/\bup\b.*--solo\b/.test(supervisor.command) : false;
    console.log(`The dev board is running at ${target.url}.`);
    console.log(`  version: ${commit.slice(0, 7)}${tag ? ` (${tag})` : ""}`);
    if (since) console.log(`  since:   ${since}`);
    if (supervisor) console.log(`  bots:    ${bots ? "on" : "off"}`);
    return;
  }
  const live = liveBoard();
  if (!(await isPortOpen(live.url))) {
    console.log(`The board is not running. Start it with:\n  agent-board start`);
    process.exit(1);
  }
  const commit = await fetchServedCommit(live.url, live.token);
  if (!commit) {
    console.log(`Something answers at ${live.url}, but not as this board does (another program, or a different token).`);
    process.exit(1);
  }
  const tag = gitOk(live.mainRoot, ["tag", "--points-at", commit, "--list", "board-*"])
    ? git(live.mainRoot, ["tag", "--points-at", commit, "--list", "board-*"]).split("\n").filter(Boolean)[0]
    : undefined;
  const supervisor = boardProcessesOnPort(liveStopDir(live.mainRoot, live.exists), live.url).find((p) => /[ /]cli\.ts up\b/.test(p.command));
  const since = supervisor ? spawnSync("ps", ["-o", "lstart=", "-p", String(supervisor.pid)], { encoding: "utf8" }).stdout.trim() : "";
  const bots = supervisor ? !/\bup\b.*--solo\b/.test(supervisor.command) : false;
  console.log(`The board is running at ${live.url}.`);
  console.log(`  version: ${commit.slice(0, 7)}${tag ? ` (${tag})` : ""}`);
  if (since) console.log(`  since:   ${since}`);
  if (supervisor) console.log(`  bots:    ${bots ? "on" : "off"}`);
}

/** `update`: gets the latest agent-board from origin and moves the board to it. */
async function handleUpdate() {
  const live = liveBoard();
  console.log("Checking for updates...");
  const moved: { result?: PromoteResult } = {};
  const out = await updateBoard(live.exists, {
    git: (a) => git(live.mainRoot, a),
    promote: async () => (moved.result = (await runPromote({ dev: false, ref: "main", init: false, quiet: "update" })).result),
  });
  (out.ok ? console.log : console.error)(out.message);
  if (out.ok) return;
  if (moved.result?.status === "failed") {
    console.error((await boardStateAfterFailure(moved.result.url, STABLE_LOG)).replace(/^\[promote\] /, ""));
  }
  process.exit(1);
}

/**
 * Once armed, a crash (even one thrown from a socket event, which no try/catch reaches) or
 * Ctrl-C prints how to get the board back and exits 1. Promote stops the board before it
 * starts the new one, so dying in between would otherwise leave it down without a word.
 * @param help - builds the recovery message when it fires
 * @returns arm() after the board is stopped; disarm() when promote returns
 */
function armAfterStop(help: () => string) {
  let armed = false;
  const handleDeath = (reason: unknown) => {
    const why = reason instanceof Error ? reason.message : String(reason);
    console.error(`[promote] Died after stopping the board (${why}).\n${help()}`);
    process.exit(1);
  };
  const handleSignal = (signal: NodeJS.Signals) => handleDeath(`received ${signal}`);
  return {
    arm() {
      if (armed) return;
      armed = true;
      process.on("uncaughtException", handleDeath);
      process.on("unhandledRejection", handleDeath);
      process.on("SIGINT", handleSignal);
      process.on("SIGTERM", handleSignal);
    },
    disarm() {
      if (!armed) return;
      armed = false;
      process.off("uncaughtException", handleDeath);
      process.off("unhandledRejection", handleDeath);
      process.off("SIGINT", handleSignal);
      process.off("SIGTERM", handleSignal);
    },
  };
}

/**
 * Tells the owner how to bring the board back after promote died mid-way. Starts it from
 * the checkout as it is now: rerunning promote can't do that, because a checkout already on
 * the target commit makes promote a no-op that leaves the board down.
 * @param urlAt - the board URL a commit listens on; omitted for dev, whose port is fixed
 * @returns the message, with the exact commands
 */
function recoveryHelp(
  stableDir: string,
  mainRoot: string,
  fallbackUrl: string,
  dev: boolean,
  logPath: string,
  urlAt?: (sha: string) => string
): string {
  const dir = existsSync(stableDir) ? stableDir : mainRoot;
  const known = gitOk(dir, ["rev-parse", "HEAD"]);
  const head = known ? git(dir, ["rev-parse", "--short", "HEAD"]) : "unknown";
  // The checkout's own commit decides its port, which differs from main's across a port change.
  const url = known && urlAt ? urlAt(git(dir, ["rev-parse", "HEAD"])) : fallbackUrl;
  return (
    `[promote] The board at ${url} may be DOWN. ${dir} is on ${head}.\n` +
    `[promote] Start it again:\n` +
    `  cd ${dir} && nohup pnpm exec tsx ${cliEntry(dir)} up --solo${dev ? " --dev" : ""} >> ${logPath} 2>&1 &\n` +
    `[promote] Then check ${url}, and rerun the promote if the commit is not the one you wanted.`
  );
}

/**
 * Reads a whole-number flag for `new`; exits 1 with a clear message, before any request, when it is
 * present but not a whole number from `min` to `max`.
 * @param flags - parsed flags from parseArgs; a flag given without a value is `true`
 * @param name - flag name without the leading `--`
 * @param min - smallest accepted value
 * @param max - largest accepted value
 * @returns the number, or undefined when the flag is absent
 */
function parseIntFlag(
  flags: Record<string, string | boolean>,
  name: string,
  min: number,
  max: number
): number | undefined {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && /^\d+$/.test(raw) && Number(raw) >= min && Number(raw) <= max) {
    return Number(raw);
  }
  const shown = typeof raw === "string" ? `"${raw}"` : "(no value)";
  console.error(`[new] Invalid --${name} ${shown}: must be a whole number from ${min} to ${max}`);
  process.exit(1);
}

function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      // An empty string is a value (`--rules ""` clears), so only a missing token or another flag means none.
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      pos.push(tok);
    }
  }
  return { pos, flags };
}

function git(cwd: string, gitArgs: string[]): string {
  return execFileSync("git", gitArgs, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function gitOk(cwd: string, gitArgs: string[]): boolean {
  try {
    git(cwd, gitArgs);
    return true;
  } catch {
    return false;
  }
}

/** Returns the checkout's current branch name, or "main" when on a detached HEAD. */
function currentBranch(dir: string): string {
  try {
    return git(dir, ["symbolic-ref", "--short", "HEAD"]) || "main";
  } catch {
    return "main";
  }
}

function normReal(p: string): string {
  const full = expandPath(p);
  return existsSync(full) ? realpathSync(full) : resolve(full);
}

/**
 * Finds the main repo root of the checkout holding `dir`, resolving a worktree to its main repo.
 * Exits 1 when `dir` is not in a git repo.
 */
function requireMainRoot(dir: string): string {
  const root = mainRepoRoot(dir);
  if (!root) {
    console.error(`Not a git repository: ${dir}`);
    process.exit(1);
  }
  return root;
}

/**
 * Resolves the top of the git checkout holding `dir`, or exits 1 naming what is wrong with it.
 * Without this, a missing folder surfaces as Node's misleading "spawnSync git ENOENT" stack trace.
 * @param dir - folder from --repo or the current directory
 * @returns the checkout's top-level folder
 */
function requireRepoTop(dir: string): string {
  if (!existsSync(dir)) {
    console.error(`No such folder: ${dir}`);
    process.exit(1);
  }
  try {
    return git(dir, ["rev-parse", "--show-toplevel"]);
  } catch {
    console.error(`Not a git repository: ${dir}`);
    process.exit(1);
  }
}

/**
 * Finds the board project registered for the repo holding `dir`.
 * @returns the project, or undefined when the repo isn't registered or the board is unreachable
 */
async function resolveProjectFromCwd(dir: string, timeoutMs?: number): Promise<Project | undefined> {
  const root = mainRepoRoot(dir);
  if (!root) return undefined;
  const projects = await api<Project[]>("/api/projects", "GET", undefined, cfg.humanToken, timeoutMs).catch(
    () => [] as Project[]
  );
  return projects.find((p) => p.repo_path === root);
}

/**
 * Loads agents.json. It runs before the error handlers are set, so a failure such as a missing
 * `AGENT_BOARD_CONFIG` file goes to exitWithError here: one line, the stack only with
 * AGENT_BOARD_DEBUG=1.
 */
function loadConfigOrExit(): ReturnType<typeof loadConfig> {
  try {
    return loadConfig();
  } catch (err) {
    exitWithError(err);
  }
}

/** Prints a failed command's message (or stack when AGENT_BOARD_DEBUG=1) and exits 1. */
function exitWithError(err: unknown): never {
  if (process.env.AGENT_BOARD_DEBUG === "1" && err instanceof Error && err.stack) {
    console.error(err.stack);
  } else {
    console.error(err instanceof Error ? err.message : String(err));
  }
  process.exit(1);
}

/**
 * `board next`: lists the project's open ideas, oldest first, or with `--start <post-id> <slug>`
 * opens a thread from one.
 * @param argv - arguments after `next`
 */
async function handleNext(argv: string[]) {
  const { pos, flags } = parseArgs(argv);
  if (flags.start !== undefined) {
    // `--start` given last parses as `true`, and Number(true) is 1: refuse it rather than start from post #1.
    const postId = typeof flags.start === "string" ? Number(flags.start) : NaN;
    const [slug] = pos;
    if (!Number.isInteger(postId) || postId <= 0 || !slug) {
      console.error("Usage: agent-board next --start <post-id> <slug>");
      process.exit(1);
    }
    const thread = await api<Thread>(`/api/ideas/${postId}/start`, "POST", { slug });
    console.log(`[next] Created thread ${thread.id}: ${thread.topic}`);
    console.log(`[next] Idea #${postId} stays open. After the merge: agent-board idea done ${postId} <sha>`);
    return;
  }
  const projectId =
    typeof flags.project === "string"
      ? flags.project
      : ((await resolveProjectFromCwd(process.cwd()))?.id ?? DEFAULT_PROJECT_ID);
  const ideas = await api<IdeaPost[]>(`/api/ideas?project_id=${encodeURIComponent(projectId)}`);
  if (ideas.length === 0) {
    console.log(`[next] No open ideas in ${projectId}.`);
    return;
  }
  for (const idea of ideas) {
    const date = new Date(idea.created_at * 1000).toISOString().slice(0, 10);
    const firstLine = idea.body.replace(IDEA_TAG_RE, "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
    console.log(`#${idea.id}  ${idea.thread_id}  ${date}  ${idea.author_id}  ${firstLine}`);
  }
}

/**
 * `board idea done <post-id> [sha]` / `board idea reopen <post-id>`: records an idea's state.
 * @param argv - arguments after `idea`
 */
async function handleIdea(argv: string[]) {
  const [sub, rawId, sha] = argv;
  const postId = Number(rawId);
  const valid = Number.isInteger(postId) && postId > 0 && (sub === "done" || sub === "reopen");
  if (!valid) {
    console.error("Usage: agent-board idea done <post-id> [merge-sha] | agent-board idea reopen <post-id>");
    process.exit(1);
  }
  const body = sub === "done" ? (sha ? { status: "done", sha } : { status: "done" }) : { status: "open" };
  const res = await api<IdeaUpdate>(`/api/posts/${postId}/idea`, "POST", body);
  console.log(
    res.status === "done"
      ? res.sha
        ? `[idea] #${postId} done in ${res.sha}`
        : `[idea] #${postId} done`
      : `[idea] #${postId} reopened`
  );
}

/**
 * Picks a coder's brief that belongs to this repo: its worktree is one of the repo's worktrees.
 * Briefs for the same coder in other repos are never matched.
 * @param briefs - briefs, newest first
 * @param worktrees - this repo's worktrees
 * @param match - extra condition on the brief (coder, thread)
 */
function briefInRepo(briefs: Brief[], worktrees: WtEntry[], match: (b: Brief) => boolean): Brief | undefined {
  const paths = new Set(worktrees.map((w) => w.path));
  return briefs.find((b) => match(b) && paths.has(normReal(b.worktree)));
}

/**
 * Prints the MCP setup for one coder in both app formats.
 * @param coder - the coder entry from agents.json
 */
/**
 * Formats the MCP setup for one coder, filtered by `coder.client` unless `all` is true
 * or the client is unrecognized.
 * @param coder - the coder entry from agents.json
 * @param boardUrl - board base URL
 * @param all - print both Claude Code and Antigravity blocks regardless of client
 */
export function formatMcpSetup(
  coder: { id: string; client?: string; token: string },
  boardUrl = cfg.boardUrl,
  all = false
): string {
  const client = coder.client ?? "";
  const isClaude = client === "claude" || client === "claude-code";
  const isAntigravity = client === "antigravity";
  const showClaude = all || isClaude || (!isClaude && !isAntigravity);
  const showAntigravity = all || isAntigravity || (!isClaude && !isAntigravity);
  const parts: string[] = [];
  if (showClaude) {
    parts.push(
      `\nClaude Code: put this in .mcp.json at the worktree root (or use --write-mcp):\n` +
        JSON.stringify(buildMcpConfig(coder.token, boardUrl), null, 2)
    );
  }
  if (showAntigravity) {
    parts.push(
      `\nAntigravity: add the "agent-board" entry inside "mcpServers" in mcp_config.json (MCP servers > raw config):\n` +
        JSON.stringify(buildAntigravityMcpConfig(coder.token, boardUrl), null, 2)
    );
  }
  if (showClaude && showAntigravity) {
    parts.push(`\nUse the block for the app that runs as "${coder.id}".`);
  }
  return parts.join("\n");
}

function printMcpSetup(coder: { id: string; client?: string; token: string }, boardUrl = cfg.boardUrl, all = false) {
  console.log(formatMcpSetup(coder, boardUrl, all));
}

function buildMcpConfig(token: string, boardUrl = cfg.boardUrl) {
  return {
    mcpServers: {
      "agent-board": {
        type: "http",
        url: `${boardUrl}/mcp`,
        headers: { Authorization: `Bearer ${token}` },
      },
    },
  };
}

/** Antigravity's mcp_config.json uses `serverUrl` (not `url`) for remote HTTP servers. */
function buildAntigravityMcpConfig(token: string, boardUrl = cfg.boardUrl) {
  return {
    mcpServers: {
      "agent-board": {
        serverUrl: `${boardUrl}/mcp`,
        headers: { Authorization: `Bearer ${token}` },
      },
    },
  };
}

/**
 * `board mcp [coder-id] [--dev]`: prints Claude Code and Antigravity MCP config blocks.
 * `--dev` targets the dev board (:4788); `BOARD_URL` still takes precedence over `--dev`.
 * @param argv - arguments after `mcp`
 */
function handleMcp(argv: string[]) {
  let dev = false;
  let all = false;
  const pos: string[] = [];
  for (const tok of argv) {
    if (tok === "--dev") {
      dev = true;
    } else if (tok === "--all") {
      all = true;
    } else if (tok === "--help" || tok === "-h") {
      console.log("Usage: agent-board mcp [coder-id] [--dev] [--all]");
      return;
    } else if (tok.startsWith("-")) {
      console.error(`[mcp] Unknown flag "${tok}". Usage: agent-board mcp [coder-id] [--dev] [--all]`);
      process.exit(EXIT_USAGE);
    } else {
      pos.push(tok);
    }
  }
  const coderId = pos[0];
  const coder: { id: string; client?: string; token: string } | undefined = coderId
    ? cfg.coders.find((c: { id: string }) => c.id === coderId)
    : cfg.coders[0];
  if (!coder) {
    const known = cfg.coders.map((c: { id: string }) => c.id).join(", ");
    console.error(`[mcp] Unknown coder "${coderId ?? ""}". Configured coders: ${known}`);
    process.exit(EXIT_USAGE);
  }
  const boardUrl = process.env.BOARD_URL ?? resolveBoardTarget(cfg, dev).url;
  printMcpSetup(coder, boardUrl, all);
}

/**
 * Copies the main repo's BOARD.md into a new worktree when it is kept local-only (untracked and
 * listed in .git/info/exclude, which worktrees share), so the copy stays out of `git status`.
 * A committed BOARD.md arrives with the checkout; a merely untracked one would dirty the worktree.
 * @param mainRoot - the main repo root
 * @param worktree - the worktree to copy into
 */
function copyLocalBoardMd(mainRoot: string, worktree: string) {
  const src = join(mainRoot, "BOARD.md");
  const dest = join(worktree, "BOARD.md");
  if (!existsSync(src) || existsSync(dest)) return;
  if (gitOk(mainRoot, ["ls-files", "--error-unmatch", "BOARD.md"])) return;
  if (!inspectRepo(mainRoot).boardMdExcluded) return;
  copyFileSync(src, dest);
  console.log(`Copied local-only BOARD.md into ${worktree}`);
}

interface WtEntry {
  path: string;
  head: string;
  branch: string;
}

function listGitWorktrees(repoRoot: string): WtEntry[] {
  const raw = git(repoRoot, ["worktree", "list", "--porcelain"]);
  const entries: WtEntry[] = [];
  let cur: Partial<WtEntry> = {};

  for (const line of raw.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: normReal(line.slice(9).trim()), head: "", branch: "(detached)" };
    } else if (line.startsWith("HEAD ")) {
      cur.head = line.slice(5, 12);
    } else if (line.startsWith("branch ")) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    } else if (line.trim() === "" && cur.path) {
      entries.push(cur as WtEntry);
      cur = {};
    }
  }
  if (cur.path) entries.push(cur as WtEntry);
  return entries;
}

function isInsideAllowedRoots(targetPath: string): boolean {
  const roots: string[] = (cfg.verifier?.allowedWorktreeRoots ?? []).map(normReal);
  if (roots.length === 0) return true;
  const real = normReal(targetPath);
  return roots.some((root) => {
    const rel = relative(root, real);
    return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
  });
}

async function handleWorktree(subArgs: string[]) {
  const [sub, ...rest] = subArgs;
  if (!sub || /^(-h|--help)$/.test(sub)) {
    console.log(
      "Worktree commands:\n" +
        '  agent-board wt add <thread> <coder-id> <branch> --done "<criteria>" [--repo .] [--owns a,b] [--forbid c,d] [--base main] [--path dir] [--write-mcp] [--print-mcp] [--guard]\n' +
        "  agent-board wt list [--repo .]\n" +
        "  agent-board wt done <coder-id> [--repo .] [--thread <id>]   # safe cleanup after merge\n" +
        "  agent-board wt clean <coder-id|path> [--repo .] [--thread <id>] [--force] [--delete-branch]"
    );
    return;
  }
  const { pos, flags } = parseArgs(rest);
  if (flags.help || rest.includes("-h")) {
    const usage: Record<string, string> = {
      add:
        'Usage: agent-board wt add <thread> <coder-id> <branch> --done "<criteria>" ' +
        "[--repo .] [--base main] [--path <dir>] [--owns a,b] [--forbid c,d] [--write-mcp] [--print-mcp] [--guard]",
      list: "Usage: agent-board wt list [--repo .]",
      done: "Usage: agent-board wt done <coder-id> [--repo .] [--thread <id>]",
      clean: "Usage: agent-board wt clean <coder-id|path> [--repo .] [--thread <id>] [--force] [--delete-branch]",
    };
    console.log(
      usage[sub] ??
        "Worktree commands:\n" +
          '  agent-board wt add <thread> <coder-id> <branch> --done "<criteria>" [--repo .] [--owns a,b] [--forbid c,d] [--base main] [--path dir] [--write-mcp] [--print-mcp] [--guard]\n' +
          "  agent-board wt list [--repo .]\n" +
          "  agent-board wt done <coder-id> [--repo .] [--thread <id>]   # safe cleanup after merge\n" +
          "  agent-board wt clean <coder-id|path> [--repo .] [--thread <id>] [--force] [--delete-branch]"
    );
    return;
  }
  const repoCwd = expandPath(typeof flags.repo === "string" ? flags.repo : process.cwd());
  // The main repo even when run from inside a worktree, so new worktrees land next to it.
  const repoRoot = requireMainRoot(repoCwd);

  if (sub === "add") {
    const [threadId, coderId, branch] = pos;
    const doneWhen = typeof flags.done === "string" ? flags.done : "";
    if (!threadId || !coderId || !branch || !doneWhen) {
      console.error(
        'Usage: agent-board wt add <thread> <coder-id> <branch> --done "<criteria>" ' +
          "[--repo .] [--base main] [--path <dir>] [--owns a,b] [--forbid c,d] [--write-mcp] [--print-mcp] [--guard]"
      );
      process.exit(1);
    }

    const coder = cfg.coders.find((c: any) => c.id === coderId);
    if (!coder) {
      console.error(
        `Unknown coder "${coderId}". Configured coders: ${cfg.coders.map((c: any) => c.id).join(", ")}`
      );
      process.exit(1);
    }

    const threadRead = await api<{ project?: Project }>(`/api/threads/${encodeURIComponent(threadId)}?limit=1`);
    const project = threadRead.project;
    if (project && project.repo_path !== repoRoot) {
      console.warn(
        `[warn] Thread "${threadId}" belongs to project "${project.id}" (${project.repo_path}), not ${repoRoot}.`
      );
    }
    const projectBase = project && project.repo_path === repoRoot ? project.base_branch : undefined;
    const baseRef = typeof flags.base === "string" ? flags.base : (projectBase ?? "main");
    const owns =
      typeof flags.owns === "string"
        ? flags.owns.split(",").map((s) => s.trim()).filter(Boolean)
        : [];
    const forbid =
      typeof flags.forbid === "string"
        ? flags.forbid.split(",").map((s) => s.trim()).filter(Boolean)
        : [];
    const wtPath = expandPath(
      typeof flags.path === "string"
        ? flags.path
        : join(dirname(repoRoot), `${basename(repoRoot)}-${coderId}`)
    );

    if (!existsSync(wtPath)) {
      const branchExists = gitOk(repoRoot, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${branch}`,
      ]);
      if (branchExists) {
        git(repoRoot, ["worktree", "add", wtPath, branch]);
      } else {
        git(repoRoot, ["worktree", "add", "-b", branch, wtPath, baseRef]);
      }
      console.log(`Created worktree: ${wtPath} (${branch} from ${baseRef})`);
    } else {
      console.log(`Reusing existing worktree: ${wtPath}`);
    }

    const realWt = normReal(wtPath);
    if (!isInsideAllowedRoots(realWt)) {
      console.warn(
        `[warn] ${realWt} is outside verifier.allowedWorktreeRoots in agents.json — add its parent dir if you want @verifier to inspect it.`
      );
    }

    try {
      await api(`/api/threads/${encodeURIComponent(threadId)}/briefs`, "POST", {
        agent_id: coderId,
        worktree: realWt,
        base_ref: baseRef,
        owns,
        must_not_touch: forbid,
        done_when: doneWhen,
      });
      console.log(`Seeded public brief for ${coderId} on thread "${threadId}"`);
    } catch (err: any) {
      console.error(`Brief failed (worktree kept at ${realWt}): ${err.message}`);
      process.exit(1);
    }

    const mcpConfig = buildMcpConfig(coder.token);
    if (flags["write-mcp"]) {
      const mcpPath = join(realWt, ".mcp.json");
      if (existsSync(mcpPath)) {
        console.log(`Kept existing ${mcpPath} (not overwritten)`);
      } else {
        writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2) + "\n");
        addLocalExclude(repoRoot, "/.mcp.json");
        console.log(`Wrote ${mcpPath} (added to .git/info/exclude)`);
      }
    }

    copyLocalBoardMd(repoRoot, realWt);
    // The claim check in `board check` (R4) covers claims, so the hook is opt-in.
    if (flags.guard) reportGuardInstall(installGuardHook(repoRoot, hookCliDir(REPO_DIR)));
    if (flags["print-mcp"]) {
      printMcpSetup(coder);
    } else if (!flags["write-mcp"]) {
      const access = configuredBoardAccess(coder, realWt, repoRoot);
      if (access) {
        console.log(`Board access: already configured (${access}).`);
      } else {
        console.log(`Board access not detected; run \`agent-board mcp ${coder.id}\` or pass --print-mcp.`);
      }
    }
    console.log(`\nNext:\n  cd "${realWt}"`);
    return;
  }

  if (sub === "list") {
    const worktrees = listGitWorktrees(repoRoot);
    let briefs: Brief[] = [];
    let claims: Claim[] = [];
    let project: Project | undefined;
    try {
      [briefs, claims] = await Promise.all([api<Brief[]>("/api/briefs"), api<Claim[]>("/api/claims")]);
      project = await resolveProjectFromCwd(repoRoot);
    } catch {
      console.warn("[warn] Board server unreachable — showing Git state only.\n");
    }

    const fallbackBase = currentBranch(repoRoot);
    const rows = worktrees.map((wt) => {
      const brief = briefs.find((b) => normReal(b.worktree) === wt.path);
      const dirtyCount = git(wt.path, ["status", "--porcelain"]).split("\n").filter(Boolean).length;
      const baseRef = project?.base_branch || brief?.base_ref || fallbackBase;

      let aheadBehind = "-";
      if (wt.branch !== baseRef && gitOk(wt.path, ["rev-parse", "--verify", baseRef])) {
        const [behind, ahead] = git(wt.path, [
          "rev-list",
          "--left-right",
          "--count",
          `${baseRef}...HEAD`,
        ])
          .split(/\s+/)
          .map(Number);
        aheadBehind = `+${ahead}/-${behind}`;
      }

      const mergeReady = !brief
        ? wt.path === repoRoot
          ? "main"
          : "-"
        : brief.status === "verified" && dirtyCount === 0
          ? "YES"
          : `no (${brief.status}${dirtyCount ? `, ${dirtyCount} dirty` : ""})`;

      const agentClaims = brief ? claims.filter((c) => c.agent_id === brief.agent_id).length : 0;

      return {
        coder: brief?.agent_id ?? (wt.path === repoRoot ? "(root)" : "-"),
        thread: brief?.thread_id ?? "-",
        branch: wt.branch,
        git: `${dirtyCount ? `${dirtyCount} dirty` : "clean"} (${aheadBehind})`,
        brief: brief?.status ?? "-",
        claims: agentClaims,
        merge_ready: mergeReady,
        path: wt.path,
      };
    });

    console.table(rows);
    return;
  }

  if (sub === "done") {
    await handleWorktreeDone(pos[0], repoRoot, typeof flags.thread === "string" ? flags.thread : undefined);
    return;
  }

  if (sub === "clean") {
    const target = pos[0];
    if (!target) {
      console.error(
        "Usage: agent-board wt clean <coder-id|path> [--repo .] [--thread <id>] [--force] [--delete-branch]"
      );
      process.exit(1);
    }

    const force = Boolean(flags.force);
    const deleteBranch = Boolean(flags["delete-branch"]);
    const threadFilter = typeof flags.thread === "string" ? flags.thread : undefined;

    const worktrees = listGitWorktrees(repoRoot);
    let briefs: Brief[] = [];
    try {
      briefs = await api<Brief[]>("/api/briefs");
    } catch {}

    const matchedBrief = briefInRepo(
      briefs,
      worktrees,
      (b) =>
        (b.agent_id === target || normReal(b.worktree) === normReal(target)) &&
        (!threadFilter || b.thread_id === threadFilter)
    );
    const wt = worktrees.find(
      (w) =>
        (matchedBrief && w.path === normReal(matchedBrief.worktree)) ||
        w.path === normReal(target) ||
        basename(w.path) === target
    );

    if (!wt) {
      console.error(
        `No matching worktree found for "${target}". Run "agent-board wt list" to inspect.`
      );
      process.exit(1);
    }
    if (wt.path === repoRoot) {
      console.error("Refusing to remove the main repository root worktree.");
      process.exit(1);
    }

    const dirty = git(wt.path, ["status", "--porcelain"]);
    if (dirty && !force) {
      console.error(
        `Worktree has uncommitted changes (${dirty.split("\n").length} files). Re-run with --force to discard.`
      );
      process.exit(1);
    }

    const removeArgs = ["worktree", "remove", ...(force ? ["--force"] : []), wt.path];
    git(repoRoot, removeArgs);
    git(repoRoot, ["worktree", "prune"]);
    console.log(`Removed worktree: ${wt.path}`);

    if (deleteBranch && wt.branch !== "(detached)") {
      git(repoRoot, ["branch", force ? "-D" : "-d", wt.branch]);
      console.log(`Deleted branch: ${wt.branch}`);
    }

    const agentToClear =
      matchedBrief?.agent_id ?? (cfg.coders.some((c: any) => c.id === target) ? target : null);
    if (agentToClear) {
      // Never clear the coder's work in other repos: scope to the brief's thread or this project.
      const scopeThread = threadFilter ?? matchedBrief?.thread_id;
      const project = scopeThread ? undefined : await resolveProjectFromCwd(repoRoot);
      const qs = scopeThread
        ? `?thread_id=${encodeURIComponent(scopeThread)}`
        : project
          ? `?project_id=${encodeURIComponent(project.id)}`
          : null;
      if (qs === null) {
        console.warn(
          `[warn] Not clearing ${agentToClear}'s briefs or claims: no brief here and this repo is not a registered project. ` +
            "Pass --thread <id> to clear one thread's."
        );
        return;
      }
      await api(`/api/briefs/${encodeURIComponent(agentToClear)}${qs}`, "DELETE").catch(() =>
        console.warn("[warn] Could not reach board to clear claims/brief.")
      );
      console.log(`Cleared active brief and released file claims for ${agentToClear}`);
    }
    return;
  }

  console.log(
    "Worktree commands:\n" +
      '  agent-board wt add <thread> <coder-id> <branch> --done "<criteria>" [--repo .] [--owns a,b] [--forbid c,d] [--base main] [--path dir] [--write-mcp] [--print-mcp] [--guard]\n' +
      "  agent-board wt list [--repo .]\n" +
      "  agent-board wt done <coder-id> [--repo .] [--thread <id>]   # safe cleanup after merge\n" +
      "  agent-board wt clean <coder-id|path> [--repo .] [--thread <id>] [--force] [--delete-branch]"
  );
}

/**
 * Safely removes a finished coder's worktree and branch, leaving nothing behind.
 * Refuses unless the branch is fully merged into its base and the worktree has no
 * uncommitted or untracked files, so it can never destroy unmerged work.
 * Works when run from inside the worktree being removed: all git commands run
 * against the main checkout.
 * @param coderId - the coder whose worktree to remove
 * @param anyRepoPath - any checkout of the repo (the main one or a worktree)
 * @param threadFilter - pick the brief from this thread when the coder has several
 */
async function handleWorktreeDone(coderId: string | undefined, anyRepoPath: string, threadFilter?: string) {
  if (!coderId) {
    console.error("Usage: agent-board wt done <coder-id> [--repo .] [--thread <id>]");
    process.exit(1);
  }

  const mainRoot = requireMainRoot(anyRepoPath);

  let briefs: Brief[] = [];
  let project: Project | undefined;
  try {
    briefs = await api<Brief[]>("/api/briefs");
    project = await resolveProjectFromCwd(mainRoot);
  } catch {
    console.warn("[warn] Board server unreachable; cleaning Git state only.");
  }
  const worktrees = listGitWorktrees(mainRoot);
  const brief = briefInRepo(
    briefs,
    worktrees,
    (b) => b.agent_id === coderId && (!threadFilter || b.thread_id === threadFilter)
  );

  const wt = worktrees.find(
    (w) =>
      w.path !== mainRoot &&
      ((brief && w.path === normReal(brief.worktree)) || basename(w.path).endsWith(`-${coderId}`))
  );
  if (!wt) {
    console.error(`[wt done] No worktree found for "${coderId}". Nothing to clean.`);
    process.exit(1);
  }
  if (wt.branch === "(detached)") {
    console.error(`[wt done] ${wt.path} is on a detached HEAD; clean it by hand with "wt clean".`);
    process.exit(1);
  }

  const baseRef = project?.base_branch || brief?.base_ref || currentBranch(mainRoot);
  if (wt.branch === baseRef) {
    console.error(`[wt done] Refusing: ${wt.branch} is the base branch; nothing was removed.`);
    process.exit(1);
  }
  const wtHead = git(mainRoot, ["rev-parse", "--verify", `refs/heads/${wt.branch}`]);
  if (!gitOk(mainRoot, ["merge-base", "--is-ancestor", wtHead, baseRef])) {
    console.error(
      `[wt done] Refusing: ${wt.branch} is not fully merged into ${baseRef}. Merge it first; nothing was removed.`
    );
    process.exit(1);
  }

  const dirty = git(wt.path, ["status", "--porcelain"]);
  if (dirty) {
    console.error(
      `[wt done] Refusing: ${wt.path} has uncommitted or untracked files:\n${dirty}\nNothing was removed.`
    );
    process.exit(1);
  }

  // Ignored files (node_modules, .mcp.json) do not block `git worktree remove`.
  git(mainRoot, ["worktree", "remove", wt.path]);
  git(mainRoot, ["worktree", "prune"]);
  // Already proved wtHead is merged into baseRef; verify tip did not move before deleting,
  // since `git branch -d` checks merge against the main checkout's HEAD rather than baseRef.
  const tipNow = git(mainRoot, ["rev-parse", "--verify", `refs/heads/${wt.branch}`]);
  if (tipNow !== wtHead) {
    console.error(
      `[wt done] Refusing to delete ${wt.branch}: tip moved from ${wtHead} to ${tipNow} during cleanup.`
    );
    process.exit(1);
  }
  git(mainRoot, ["branch", "-D", wt.branch]);
  console.log(`[wt done] Removed ${wt.path} and deleted merged branch ${wt.branch}`);

  if (brief) {
    // [cleaned] goes first: the thread may close below, and a closed thread refuses posts. While
    // this brief still stands, a teammate's concurrent `wt done` can't close the thread under us.
    // Post as the coder itself so the note doesn't count as the owner speaking.
    const coderToken = cfg.coders.find((c: any) => c.id === coderId)?.token ?? cfg.humanToken;
    await api(
      "/api/posts",
      "POST",
      {
        thread_id: brief.thread_id,
        stance: "synthesize",
        body: `[cleaned] ${coderId}: removed worktree ${basename(wt.path)} and merged branch ${wt.branch}; file claims released.`,
      },
      coderToken
    ).catch(() => console.warn("[warn] Could not post [cleaned] to the board."));
    const qs = `?thread_id=${encodeURIComponent(brief.thread_id)}`;
    await api(`/api/briefs/${encodeURIComponent(coderId)}${qs}`, "DELETE").catch(() =>
      console.warn("[warn] Could not reach board to release claims.")
    );
    await markThreadDoneIfFinished(brief.thread_id).catch(() =>
      console.warn(`[warn] Could not check whether thread ${brief.thread_id} is finished.`)
    );
  }
}

/**
 * Marks a thread done once its work is over (see threadFinished): `[merged]`, then `[cleaned]` from
 * every agent still holding a brief. Leaves it open otherwise; human closes it after reading (or reopens it).
 * @param threadId - the thread `wt done` just cleaned up in
 */
async function markThreadDoneIfFinished(threadId: string) {
  const { thread, posts } = await readWholeThread(threadId);
  if (thread.status !== "open") return;
  const briefs = await api<Brief[]>(`/api/threads/${encodeURIComponent(threadId)}/briefs`);
  if (!threadFinished(posts, briefs)) return;
  await api(`/api/threads/${encodeURIComponent(threadId)}/done`, "POST");
  console.log(`[wt done] Marked thread ${threadId} done: merged, and every agent has cleaned up.`);
}

/**
 * Reads a thread with all of its posts. The thread endpoint caps a page at 50 posts, so this walks
 * back until it runs dry; up_to_id=0 means "no upper bound" to the server, so it stops before that.
 * @param threadId - thread to read
 * @returns the first page's thread, project and briefs, with every post oldest first
 */
async function readWholeThread(threadId: string) {
  type ThreadRead = { thread: Thread; project?: Project; posts: Post[]; briefs: Brief[] };
  const path = `/api/threads/${encodeURIComponent(threadId)}?limit=50`;
  const first = await api<ThreadRead>(path);
  let posts = first.posts;
  while (posts.length > 0 && posts[0].id > 1) {
    const page = await api<ThreadRead>(`${path}&up_to_id=${posts[0].id - 1}`);
    if (page.posts.length === 0 || page.posts[0].id >= posts[0].id) break;
    posts = [...page.posts, ...posts];
  }
  return { ...first, posts };
}

/**
 * Lists threads: the current repo's project when run inside a registered repo, else every
 * project (with a PROJECT column). `--project <id>` or `--all` picks explicitly.
 * @param argv - arguments after `ls`
 */
async function handleLs(argv: string[]) {
  const { flags } = parseArgs(argv);
  const projectId =
    typeof flags.project === "string"
      ? flags.project
      : flags.all
        ? undefined
        : (await resolveProjectFromCwd(process.cwd()))?.id;
  const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : "";
  const threads = await api<(Thread & { post_count: number })[]>(`/api/threads${qs}`);
  if (threads.length === 0) {
    console.log("(no threads)");
    return;
  }
  const idWidth = Math.max(...threads.map((t) => t.id.length));
  const statusWidth = Math.max(...threads.map((t) => t.status.length));
  const projWidth = Math.max(...threads.map((t) => (t.project_id ?? "").length));
  for (const t of threads) {
    const proj = projectId ? "" : `${(t.project_id ?? "").padEnd(projWidth)}  `;
    console.log(`${proj}${t.id.padEnd(idWidth)}  ${t.status.padEnd(statusWidth)}  ${t.post_count}`);
  }
}

/**
 * `project ls | add | edit | setup | rm`: registers repos as project boards through the board API.
 * Only `add` and `setup` write into a target repo, and only the steps their flags ask for.
 * @param argv - arguments after `project`
 */
async function handleProject(argv: string[]) {
  const [sub, ...rest] = argv;
  if (!sub || argv.includes("--help") || argv.includes("-h")) {
    console.log(
      "Project commands:\n" +
        "  agent-board project ls\n" +
        '  agent-board project add [path=.] [--id slug] [--name "Name"] [--base main] [--high-risk a,b] [--rules "text" | --rules-file f] [--guard] [--board-md] [--exclude-board-md] [--write-mcp]\n' +
        PROJECT_EDIT_USAGE +
        "\n" +
        "  agent-board project setup [id|path] [--guard] [--board-md] [--update-board-md] [--exclude-board-md] [--write-mcp]\n" +
        "  agent-board project rm <id> --yes   # board DB only; never touches the repo"
    );
    return;
  }
  const { pos, flags } = parseArgs(rest);
  const csv = (v: string | boolean | undefined) =>
    typeof v === "string" ? v.split(",").map((x) => x.trim()).filter(Boolean) : undefined;

  if (sub === "ls") {
    const projects = await api<Array<Project & { open_count: number; done_count?: number; closed_count: number }>>("/api/projects");
    for (const p of projects) {
      const hub = p.id === DEFAULT_PROJECT_ID ? "  [hub]" : "";
      const donePart = p.done_count ? ` / done ${p.done_count}` : "";
      console.log(`${p.id}  ${p.base_branch}  open ${p.open_count}${donePart} / closed ${p.closed_count}  ${p.repo_path}${hub}`);
    }
    return;
  }

  if (sub === "add") {
    const rules = rulesFlag(flags);
    const path = expandPath(pos[0] ?? process.cwd());
    const found = await api<{ isGitRepo: boolean; repoPath?: string; suggestedId?: string; suggestedName?: string; registeredAs: string | null; error?: string }>(
      `/api/fs/inspect?path=${encodeURIComponent(path)}`
    );
    if (!found.isGitRepo) {
      console.error(`[project] ${found.error ?? `${path} is not a git repository`}`);
      process.exit(1);
    }
    if (found.registeredAs) {
      console.error(`[project] ${found.repoPath} is already registered as "${found.registeredAs}".`);
      process.exit(1);
    }
    const res = await api<{ project: Project; general_thread_id: string | null; setup: any }>("/api/projects", "POST", {
      id: typeof flags.id === "string" ? flags.id : found.suggestedId,
      name: typeof flags.name === "string" ? flags.name : found.suggestedName,
      repo_path: found.repoPath,
      base_branch: typeof flags.base === "string" ? flags.base : undefined,
      high_risk_files: highRiskForAdd(csv(flags["high-risk"])),
      rules,
      setup: {
        // Opt-in: onboarding writes nothing into the repo unless asked. --no-guard/--no-board-md are now no-ops.
        installGuard: Boolean(flags.guard),
        createBoardMd: Boolean(flags["board-md"]),
        excludeBoardMdLocally: Boolean(flags["exclude-board-md"]),
        writeMcp: Boolean(flags["write-mcp"]),
      },
    });
    console.log(`[project] Registered "${res.project.id}" (${res.project.repo_path}, base ${res.project.base_branch})`);
    console.log(`[project] High-risk files: ${res.project.high_risk_files.join(", ") || "(none)"}`);
    if (res.general_thread_id) console.log(`[project] Opened thread ${res.general_thread_id}`);
    reportSetup(res.setup);
    return;
  }

  if (sub === "edit") {
    await editProject(pos, flags, csv);
    return;
  }

  if (sub === "setup") {
    const project = await findProjectArg(pos[0]);
    const setup = await api(`/api/projects/${encodeURIComponent(project.id)}/setup`, "POST", {
      installGuard: Boolean(flags.guard),
      createBoardMd: Boolean(flags["board-md"]),
      updateBoardMd: Boolean(flags["update-board-md"]),
      excludeBoardMdLocally: Boolean(flags["exclude-board-md"]),
      writeMcp: Boolean(flags["write-mcp"]),
    });
    reportSetup(setup);
    return;
  }

  if (sub === "rm") {
    const id = pos[0];
    if (!id) {
      console.error("Usage: agent-board project rm <id> --yes");
      process.exit(1);
    }
    const project = (await api<Array<Project & { open_count: number; done_count?: number; closed_count: number }>>("/api/projects")).find(
      (p) => p.id === id
    );
    if (!project) {
      console.error(`[project] No project "${id}".`);
      process.exit(1);
    }
    const count = project.open_count + (project.done_count ?? 0) + project.closed_count;
    if (!flags.yes) {
      console.error(
        `[project] This removes "${id}" and its ${count} thread(s) from the board (a DB backup is taken first). ` +
          `Files in ${project.repo_path} are never touched. Rerun with --yes to confirm.`
      );
      process.exit(1);
    }
    await api(`/api/projects/${encodeURIComponent(id)}`, "DELETE");
    console.log(`[project] Removed "${id}" and ${count} thread(s) from the board; ${project.repo_path} untouched.`);
    return;
  }

  console.log(
    "Project commands:\n" +
      "  agent-board project ls\n" +
      '  agent-board project add [path=.] [--id slug] [--name "Name"] [--base main] [--high-risk a,b] [--rules "text" | --rules-file f] [--guard] [--board-md] [--exclude-board-md] [--write-mcp]\n' +
      PROJECT_EDIT_USAGE +
      "\n" +
      "  agent-board project setup [id|path] [--guard] [--board-md] [--update-board-md] [--exclude-board-md] [--write-mcp]\n" +
      "  agent-board project rm <id> --yes   # board DB only; never touches the repo"
  );
}

const PROJECT_EDIT_USAGE =
  '  agent-board project edit <id|path> [--name "Name"] [--base main] [--high-risk a,b] [--rules "text" | --rules-file f]   # --high-risk replaces the list';

/**
 * `project edit`: changes a registered project's name, base branch, high-risk list or repo rules
 * through the owner-only PATCH. Exits 2 on bad input before touching the board.
 * @param pos - positionals after `edit`; the first is the project id or a path inside its repo
 * @param flags - parsed flags
 * @param csv - splits a comma-separated flag into trimmed, non-empty entries
 */
async function editProject(
  pos: string[],
  flags: Record<string, string | boolean>,
  csv: (v: string | boolean | undefined) => string[] | undefined
) {
  if (!pos[0]) {
    console.error(`Usage: ${PROJECT_EDIT_USAGE.trim()}`);
    process.exit(2);
  }
  for (const name of ["name", "base", "high-risk"]) requireFlagValue(flags, name);
  const rules = rulesFlag(flags);
  const patch = {
    name: typeof flags.name === "string" ? flags.name : undefined,
    base_branch: typeof flags.base === "string" ? flags.base : undefined,
    high_risk_files: csv(flags["high-risk"]),
    rules,
  };
  if (Object.values(patch).every((v) => v === undefined)) {
    console.error("[project] Nothing to change: pass --name, --base, --high-risk, --rules or --rules-file.");
    process.exit(2);
  }
  const project = await findProjectArg(pos[0]);
  const updated = await api<Project>(`/api/projects/${encodeURIComponent(project.id)}`, "PATCH", patch);
  console.log(`[project] Updated "${updated.id}" (${updated.name}, base ${updated.base_branch})`);
  console.log(`[project] High-risk files: ${updated.high_risk_files.join(", ") || "(none)"}`);
  console.log(`[project] Repo rules: ${updated.rules ? `${updated.rules.length} characters` : "(none)"}`);
}

/**
 * Exits 2 when a value-taking flag was given without a value (`--base` at the end of the line).
 * @param flags - parsed flags
 * @param name - flag name without dashes
 */
function requireFlagValue(flags: Record<string, string | boolean>, name: string) {
  if (flags[name] !== true) return;
  console.error(`[project] --${name} needs a value.`);
  process.exit(2);
}

/**
 * Reads the repo rules from `--rules <text>` or `--rules-file <path>` (one, not both).
 * Exits 2 on both, a missing value, or an unreadable file.
 * @param flags - parsed flags
 * @returns the rules text, "" to clear, or undefined when neither flag was given
 */
function rulesFlag(flags: Record<string, string | boolean>): string | undefined {
  requireFlagValue(flags, "rules");
  requireFlagValue(flags, "rules-file");
  const text = flags.rules;
  const file = flags["rules-file"];
  if (typeof text === "string" && typeof file === "string") {
    console.error("[project] Pass --rules or --rules-file, not both.");
    process.exit(2);
  }
  if (typeof text === "string") return text;
  if (typeof file !== "string") return undefined;
  try {
    return readFileSync(expandPath(file), "utf8");
  } catch (err: any) {
    console.error(`[project] Can't read --rules-file ${file}: ${err.code ?? err.message}`);
    process.exit(2);
  }
}

/**
 * Resolves `project setup`/`edit`'s target: a project id, a path inside a registered repo, or the cwd.
 * Exits 1 when none matches.
 */
async function findProjectArg(arg: string | undefined): Promise<Project> {
  const projects = await api<Project[]>("/api/projects");
  const byId = arg ? projects.find((p) => p.id === arg) : undefined;
  const root = byId ? undefined : mainRepoRoot(expandPath(arg ?? process.cwd()));
  const project = byId ?? projects.find((p) => p.repo_path === root);
  if (!project) {
    console.error(`[project] No registered project for "${arg ?? process.cwd()}". Run: agent-board project add`);
    process.exit(1);
  }
  return project;
}

/** Prints what a project setup did and any notices for the owner. */
function reportSetup(setup: any) {
  if (!setup) return;
  if (setup.error) {
    console.error(`[project] Setup failed: ${setup.error}`);
    return;
  }
  console.log(`[project] guard: ${setup.guard}, BOARD.md: ${setup.boardMd}, .mcp.json: ${setup.mcpJson}`);
  if (setup.excluded?.length) console.log(`[project] Added to .git/info/exclude: ${setup.excluded.join(", ")}`);
  for (const n of setup.notices ?? []) console.log(`[project] ${n}`);
}

/**
 * `install-cli`: links `<dir>/agent-board` to the `bin/agent-board` launcher of the stable checkout
 * (else the main checkout), so agents can run agent-board from any repo. Replaces only a
 * symlink, and only with --force unless it already points at an agent-board launcher. Then sets up
 * the coding apps' board access, which is per machine: see setupMcpAccess.
 * @param argv - `[--dir ~/.local/bin] [--force]`
 */
function handleInstallCli(argv: string[]) {
  const { flags } = parseArgs(argv);
  const dir = expandPath(typeof flags.dir === "string" ? flags.dir : "~/.local/bin");
  // Prefer the stable checkout (it outlives worktrees), then the main checkout, then this one.
  const candidates = [hookCliDir(requireMainRoot(REPO_DIR)), requireMainRoot(REPO_DIR), REPO_DIR];
  const target = candidates.find((d) => existsSync(join(d, "bin", "agent-board")));
  if (!target) {
    console.error(`[install-cli] No board launcher found in ${candidates.join(", ")}.`);
    process.exit(1);
  }
  const launcher = join(target, "bin", "agent-board");
  mkdirSync(dir, { recursive: true });
  const link = join(dir, "agent-board");
  const existing = lstatSyncOrNull(link);
  if (existing) {
    if (!existing.isSymbolicLink()) {
      console.error(`[install-cli] ${link} exists and is not a symlink; left alone.`);
      process.exit(1);
    }
    const current = readlinkSync(link);
    if (current === launcher) {
      console.log(`[install-cli] ${link} already points at ${launcher}`);
      setupMcpAccess();
      return;
    }
    // "board" is the launcher's name before it moved to bin/agent-board.
    if (!flags.force && !["board", "agent-board"].includes(basename(current))) {
      console.error(`[install-cli] ${link} points at ${current}; rerun with --force to replace it.`);
      process.exit(1);
    }
    unlinkSync(link);
  }
  symlinkSync(launcher, link);
  console.log(`[install-cli] Linked ${link} -> ${launcher}`);
  const onPath = (process.env.PATH ?? "").split(delimiter).some((p) => normReal(p) === normReal(dir));
  if (!onPath) console.log(`[install-cli] ${dir} is not on your PATH in this shell.`);
  console.log(`[install-cli] ${addDirToShellProfile(dir)}`);
  setupMcpAccess();
}

/**
 * Gives both coding apps board access once per machine, so no repo needs its own MCP config.
 * Claude Code gets a user-scope entry through its own CLI; Antigravity's config is only read,
 * since agent-board would have to merge into another app's settings file to write it.
 */
function setupMcpAccess() {
  const url = `${cfg.boardUrl}/mcp`;
  const coderToken = (client: string) =>
    cfg.coders.find((c: any) => c.client === client || c.id === client)?.token as string | undefined;

  const claudeToken = coderToken("claude") ?? coderToken("claude-code");
  if (claudeToken) console.log(`[install-cli] ${ensureClaudeMcp(url, claudeToken)}`);
  else console.log("[install-cli] Claude Code: no coder with client \"claude\" in agents.json; skipped.");

  const agyToken = coderToken("antigravity");
  if (agyToken) console.log(`[install-cli] ${checkAntigravityMcp(url, agyToken)}`);
  else console.log("[install-cli] Antigravity: no coder with client \"antigravity\" in agents.json; skipped.");
}

/** Read-only check of Claude Code's user-scope agent-board MCP entry. Never mutates config. */
function inspectClaudeMcp(url: string, token: string): {
  status: "configured" | "mismatch" | "missing" | "no_cli";
  bin: string;
  opts: { cwd: string | undefined; encoding: "utf8"; timeout: number };
} {
  const bin = process.env.AGENT_BOARD_CLAUDE_BIN || "claude";
  // From HOME, so a repo's own .mcp.json can't stand in for the user-scope entry.
  const opts = { cwd: process.env.HOME || undefined, encoding: "utf8" as const, timeout: 30_000 };
  const get = spawnSync(bin, ["mcp", "get", "agent-board"], opts);
  if (get.error) return { status: "no_cli", bin, opts };
  const shown = `${get.stdout ?? ""}${get.stderr ?? ""}`;
  if (get.status === 0 && /Scope:\s*User/i.test(shown)) {
    return {
      status: shown.includes(url) && shown.includes(`Bearer ${token}`) ? "configured" : "mismatch",
      bin,
      opts,
    };
  }
  return { status: "missing", bin, opts };
}

/**
 * Makes sure Claude Code has a user-scope agent-board MCP server for this board. Adds a missing
 * one with `claude mcp add`; never replaces an entry that points elsewhere, only says how.
 * $AGENT_BOARD_CLAUDE_BIN overrides the claude binary (tests point it at a fake).
 * @param url - the board's MCP endpoint
 * @param token - the Claude Code coder token from agents.json
 * @returns one line saying what happened, or the command to run by hand
 */
function ensureClaudeMcp(url: string, token: string): string {
  const header = `Authorization: Bearer ${token}`;
  const addArgs = ["mcp", "add", "--scope", "user", "--transport", "http", "agent-board", url, "--header", header];
  const manual = `claude ${addArgs.slice(0, -1).join(" ")} "${header}"`;
  const check = inspectClaudeMcp(url, token);
  if (check.status === "no_cli") {
    return `Claude Code: "${check.bin}" not found, so board access was not set up. Run: ${manual}`;
  }
  if (check.status === "configured") {
    return "Claude Code: agent-board already configured (user scope).";
  }
  if (check.status === "mismatch") {
    return (
      `Claude Code: the user-scope agent-board entry does not match ${url} with this board's token; left unchanged. ` +
      `To replace it: claude mcp remove --scope user agent-board && ${manual}`
    );
  }

  const add = spawnSync(check.bin, addArgs, check.opts);
  if (add.error || add.status !== 0) {
    const why = add.error?.message || `${add.stderr ?? ""}`.trim() || `exit ${add.status}`;
    return `Claude Code: claude mcp add failed (${why}). Run: ${manual}`;
  }
  return "Claude Code: added user-scope agent-board; restart open Claude Code sessions to pick it up.";
}

/** Read-only check of Antigravity's mcp_config.json for this board's URL and token. */
function inspectAntigravityMcp(url: string, token: string): {
  status: "configured" | "stale" | "missing" | "parse_error";
  path: string;
} {
  const path = join(process.env.HOME ?? "", ".gemini", "antigravity", "mcp_config.json");
  let servers: Record<string, any> = {};
  if (existsSync(path)) {
    try {
      servers = JSON.parse(readFileSync(path, "utf8")).mcpServers ?? {};
    } catch {
      return { status: "parse_error", path };
    }
  }
  const entries = Object.values(servers).filter((s: any) => s?.serverUrl === url);
  if (entries.some((s: any) => s?.headers?.Authorization === `Bearer ${token}`)) {
    return { status: "configured", path };
  }
  return { status: entries.length > 0 ? "stale" : "missing", path };
}

/**
 * Reports whether Antigravity's mcp_config.json has a server pointing at this board with this
 * board's token, and prints the block to paste when it does not. Never writes the file.
 * @param url - the board's MCP endpoint
 * @param token - the Antigravity coder token from agents.json
 * @returns one line saying what was found, with the block when it is missing
 */
function checkAntigravityMcp(url: string, token: string): string {
  const block = JSON.stringify(buildAntigravityMcpConfig(token), null, 2);
  const { status, path } = inspectAntigravityMcp(url, token);
  if (status === "parse_error") {
    return `Antigravity: could not parse ${path}; check by hand that it holds this block:\n${block}`;
  }
  if (status === "configured") return "Antigravity: agent-board already configured.";
  if (status === "stale") {
    return (
      `Antigravity: the entry for ${url} in ${path} does not carry this board's token (tokens.json may have ` +
      `been regenerated); left unchanged. Replace it in Antigravity (MCP servers > raw config) with:\n${block}`
    );
  }
  return `Antigravity: no agent-board entry in ${path}. Add this in Antigravity (MCP servers > raw config):\n${block}`;
}

/** True when `<dir>/.mcp.json` holds an entry matching this board's URL and coder token. */
function hasMatchingLocalMcp(dir: string, url: string, token: string): boolean {
  const path = join(dir, ".mcp.json");
  if (!existsSync(path)) return false;
  try {
    const servers = JSON.parse(readFileSync(path, "utf8")).mcpServers ?? {};
    return Object.values(servers).some(
      (s: any) => s?.url === url && s?.headers?.Authorization === `Bearer ${token}`
    );
  } catch {
    return false;
  }
}

/**
 * Read-only check of whether `coder` already has board MCP access via a matching `.mcp.json` or
 * its own app's config (Claude Code user scope or Antigravity `mcp_config.json`).
 * @returns a short label describing where access was found, or null if none matched
 */
function configuredBoardAccess(
  coder: { id: string; client?: string; token: string },
  wtDir: string,
  repoDir: string
): string | null {
  const url = `${cfg.boardUrl}/mcp`;
  if (hasMatchingLocalMcp(wtDir, url, coder.token) || hasMatchingLocalMcp(repoDir, url, coder.token)) {
    return ".mcp.json";
  }
  const client = coder.client ?? coder.id;
  if (client === "claude" || client === "claude-code") {
    return inspectClaudeMcp(url, coder.token).status === "configured" ? "Claude Code, user scope" : null;
  }
  if (client === "antigravity") {
    return inspectAntigravityMcp(url, coder.token).status === "configured" ? "Antigravity" : null;
  }
  return null;
}

/** Profiles each shell reads at startup, and the one we append to (the first). */
const SHELL_PROFILES: Record<string, string[]> = {
  zsh: [".zshrc", ".zprofile", ".zshenv"],
  bash: process.platform === "darwin" ? [".bash_profile", ".bashrc", ".profile"] : [".bashrc", ".bash_profile", ".profile"],
};

/**
 * Puts `dir` on PATH for new terminals of the user's default shell ($SHELL), by appending an
 * export line to its profile, unless one of its profiles already names the dir.
 * @param dir - absolute bin directory
 * @returns what happened, or the line to add by hand when the shell is unknown or the write fails
 */
function addDirToShellProfile(dir: string): string {
  const home = process.env.HOME ?? "";
  const shell = basename(process.env.SHELL ?? "");
  // $HOME/... keeps the line portable and matches how people usually write it.
  const pretty = home && dir.startsWith(`${home}/`) ? `$HOME/${dir.slice(home.length + 1)}` : dir;
  const line = `export PATH="${pretty}:$PATH"`;
  const manual = `Add this line to your shell profile, then open a new terminal: ${line}`;
  const profiles = SHELL_PROFILES[shell];
  if (!home || !profiles) return `Can't tell how to edit the profile of shell "${shell || "unknown"}". ${manual}`;

  const spellings = [dir, pretty, pretty.replace(/^\$HOME/, "${HOME}"), pretty.replace(/^\$HOME/, "~")];
  for (const name of profiles) {
    const path = join(home, name);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    if (spellings.some((s) => text.includes(s))) return `${dir} is already in ~/${name}; open a new terminal if this one lacks it.`;
  }

  const target = join(home, profiles[0]);
  try {
    const prev = existsSync(target) ? readFileSync(target, "utf8") : "";
    const sep = prev === "" || prev.endsWith("\n") ? "" : "\n";
    appendFileSync(target, `${sep}\n# Added by agent-board install-cli\n${line}\n`);
  } catch (err: any) {
    return `Could not write ~/${profiles[0]} (${err.message}). ${manual}`;
  }
  return `Added ${pretty} to PATH in ~/${profiles[0]}; open a new terminal to pick it up.`;
}

/** lstat that returns null for a missing path. */
function lstatSyncOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * Pre-merge check: exits 0 only if `<sha>` is verified, the branch tip, clear of must_not_touch
 * and of other agents' claims, and approved by human when it touches high-risk files. Prints each failed rule otherwise.
 * Exit codes: 0 all rules pass, 1 a rule failed or the board is unreachable, 2 usage.
 */
/**
 * Closes or reopens a thread for the owner (the dashboard's Close/Reopen buttons).
 * @param action - "close" or "reopen"
 * @param threadId - thread to change
 */
async function handleCloseReopen(action: "close" | "reopen", threadId: string | undefined) {
  if (!threadId) {
    console.error(`Usage: agent-board ${action} <thread>`);
    process.exit(2);
  }
  try {
    const thread = await api<Thread>(`/api/threads/${encodeURIComponent(threadId)}/${action}`, "POST");
    console.log(`Thread ${thread.id} is ${thread.status}.`);
  } catch (err: any) {
    console.error(`[${action}] ${err.message}`);
    process.exit(1);
  }
}

async function handleCheck(argv: string[]) {
  const { pos, flags } = parseArgs(argv);
  const [threadId, sha] = pos;
  if (!threadId || !sha) {
    console.error("Usage: agent-board check <thread> <sha> [--repo .]");
    process.exit(2);
  }
  let first: Awaited<ReturnType<typeof readWholeThread>>;
  try {
    first = await readWholeThread(threadId);
  } catch (err: any) {
    console.error(`[check] Could not read thread "${threadId}": ${err.message}`);
    process.exit(1);
  }
  const posts = first.posts;

  // The thread's project says which repo to diff and which files are high-risk.
  const repo = expandPath(
    typeof flags.repo === "string" ? flags.repo : (first.project?.repo_path ?? process.cwd())
  );
  if (!existsSync(repo)) {
    console.error(`No such folder: ${repo}`);
    process.exit(1);
  }
  // Claims from every thread of the project count, not just this one. Unreadable claims fail closed.
  const projectId = first.project?.id;
  let claims: Claim[];
  try {
    claims = await api<Claim[]>(projectId ? `/api/claims?project_id=${encodeURIComponent(projectId)}` : "/api/claims");
  } catch (err: any) {
    console.error(`[check] Could not read claims: ${err.message}`);
    process.exit(1);
  }
  const failures = runChecks({
    repo,
    sha,
    posts,
    briefs: first.briefs,
    summaryThroughId: first.thread.summary_through_id,
    coderIds: cfg.coders.map((c: any) => c.id),
    highRiskFiles: first.project?.high_risk_files,
    baseBranch: first.project?.base_branch,
    claims,
    projectId,
    threadStatus: first.thread.status,
  });
  if (failures.length > 0) {
    for (const f of failures) console.error(`[check] FAIL ${f}`);
    process.exit(1);
  }
  console.log(`[check] OK: ${sha} passed all pre-merge rules for "${threadId}"; merge exactly this commit.`);
}

/**
 * Blocks until a post in `<thread>` @mentions `<agent-id>` (or human posts a leading [hold]/[approved] there),
 * prints matching posts, and exits 0.
 * Exit codes: 0 match, 1 unreachable/error, 2 usage/unknown agent/unknown thread, 3 halted, 124 timeout.
 */
async function handleWait(argv: string[]) {
  const { pos, flags } = parseArgs(argv);
  const threadId = pos[0];
  const agentId = typeof flags.mentions === "string" ? flags.mentions : "";
  if (!threadId || !agentId) {
    console.error(
      "Usage: agent-board wait <thread> --mentions <agent-id> [--after <post-id>] [--timeout <sec>] [--dev]"
    );
    process.exit(EXIT_USAGE);
  }

  const token = resolveAgentToken(cfg, agentId);
  if (!token) {
    const known = ["human", ...cfg.coders.map((c: any) => c.id), ...cfg.workers.map((w: any) => w.id)];
    console.error(`[wait] Unknown agent "${agentId}". Configured agents: ${known.join(", ")}`);
    process.exit(EXIT_USAGE);
  }

  let afterId: number | undefined;
  if (flags.after !== undefined) {
    if (typeof flags.after !== "string" || !/^\d+$/.test(flags.after)) {
      console.error(`[wait] Invalid --after "${String(flags.after)}": must be a non-negative integer`);
      process.exit(EXIT_USAGE);
    }
    afterId = Number(flags.after);
  }

  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  if (flags.timeout !== undefined) {
    const parsed = typeof flags.timeout === "string" ? Number(flags.timeout) : NaN;
    if (!Number.isFinite(parsed) || parsed <= 0) {
      console.error(`[wait] Invalid --timeout "${String(flags.timeout)}": must be a positive number`);
      process.exit(EXIT_USAGE);
    }
    timeoutSec = parsed;
  }

  const boardUrl = process.env.BOARD_URL ?? resolveBoardTarget(cfg, flags.dev === true).url;
  const result = await waitForMention({ boardUrl, threadId, agentId, token, afterId, timeoutSec });
  if (result.code === EXIT_OK) {
    console.log(formatPosts(result.posts));
    return;
  }
  if (result.error) {
    console.error(`[wait] ${result.error}`);
  }
  process.exit(result.code);
}

/**
 * `board guard`: with `install`, writes the pre-commit hook; otherwise checks the staged paths
 * (NUL-separated on stdin with --stdin, else read from git) and exits EXIT_BLOCKED when any is.
 * A board that can't be reached never blocks a commit: it warns and exits 0.
 * @param argv - arguments after `guard`
 */
async function handleGuard(argv: string[]) {
  const { pos, flags } = parseArgs(argv);
  const repoCwd = expandPath(typeof flags.repo === "string" ? flags.repo : process.cwd());
  const top = normReal(requireRepoTop(repoCwd));

  if (pos[0] === "install") {
    const result = installGuardHook(top, hookCliDir(REPO_DIR));
    reportGuardInstall(result);
    if (result.status === "foreign" || result.status === "blocked") process.exit(1);
    return;
  }

  const staged = flags.stdin
    ? readFileSync(0, "utf8").split("\0").filter(Boolean)
    : git(top, ["diff", "--cached", "--name-only", "--no-renames"]).split("\n").filter(Boolean);
  if (staged.length === 0) return;

  let briefs: Brief[];
  let claims: Claim[];
  let project: Project | undefined;
  try {
    [briefs, claims, project] = await Promise.all([
      api<Brief[]>("/api/briefs", "GET", undefined, cfg.humanToken, BOARD_TIMEOUT_MS),
      api<Claim[]>("/api/claims", "GET", undefined, cfg.humanToken, BOARD_TIMEOUT_MS),
      resolveProjectFromCwd(top, BOARD_TIMEOUT_MS),
    ]);
  } catch (err: any) {
    console.error(`[GUARD] Board unreachable at ${BOARD_URL}; claims not checked (${err.message}).`);
    return;
  }

  const resolvedBriefs = briefs.map((b) => ({ ...b, worktree: normReal(b.worktree) }));
  const me = identifyAgent(top, resolvedBriefs);
  if (!me) return;

  const violations = findGuardViolations({
    me,
    staged,
    claims,
    briefs: resolvedBriefs,
    repoWorktrees: listGitWorktrees(top).map((w) => w.path),
    projectId: project?.id,
  });
  if (violations.length === 0) return;

  console.error(
    `[GUARD] Commit blocked: ${violations.length} staged file(s) are not ${me}'s to commit.`
  );
  for (const v of violations) console.error(`  ${v.file} — ${v.reason}`);
  console.error(
    "Unstage them (git restore --staged <file>), or ask on the board for the claim to be released."
  );
  process.exit(EXIT_BLOCKED);
}

/**
 * Prints the outcome of a guard install.
 * @param result - what installGuardHook did
 */
function reportGuardInstall(result: { status: string; path: string }) {
  if (result.status === "blocked") {
    console.warn(
      `[GUARD] Not installed: core.hooksPath puts ${result.path} outside the repo's .git, where it would be committed or shared with other repos. ` +
        "Add a pre-commit there yourself that runs: agent-board guard --repo \"$(git rev-parse --show-toplevel)\""
    );
    return;
  }
  if (result.status === "foreign") {
    console.warn(
      `[GUARD] Not installed: ${result.path} is a hook agent-board didn't write. ` +
        "Call `agent-board guard --repo \"$(git rev-parse --show-toplevel)\"` from it yourself."
    );
    return;
  }
  console.log(`[GUARD] Claim guard ${result.status}: ${result.path}`);
}

/**
 * `owner-token init [--rotate]`: makes the owner token, stores only its hash, prints it once.
 * @param argv - arguments after `owner-token`
 */
function handleOwnerToken(argv: string[]) {
  const [sub, ...rest] = argv;
  if (sub !== "init") {
    console.error("Usage: pnpm board owner-token init [--rotate]");
    process.exit(2);
  }
  const path = ownerHashPath();
  let token: string;
  try {
    token = initOwnerToken(path, rest.includes("--rotate"));
  } catch (err: any) {
    console.error(`[OWNER] ${err.message}`);
    process.exit(1);
  }
  console.log(`[OWNER] Stored the token's SHA-256 in ${path} (mode 0600). The token itself is shown only now:\n`);
  console.log(`  ${token}\n`);
  console.log(
    "[OWNER] Paste it into the dashboard when it asks for the owner token, or keep it in your password manager.\n" +
      "[OWNER] Don't save it in the repo, agents.json, an MCP config or a shell profile: agents read all of those.\n" +
      "[OWNER] A running board loads the hash at startup, so run `agent-board restart` for it to take effect."
  );
}

/**
 * `setup`: the one-time hub install, safe to rerun (each step skips what is already done).
 * Creates the owner token before the first start so the board loads its hash without a restart,
 * then starts the stable board, puts `agent-board` on PATH, connects the coding apps, and ends
 * with what to open and paste. The owner token is printed as soon as it exists, before any step
 * that can fail.
 */
async function handleSetup() {
  console.log("[setup] 1/3 Owner token");
  let ownerToken: string | null = null;
  if (loadOwnerHash(ownerHashPath())) console.log(`[setup] Already set up (${ownerHashPath()}).`);
  else {
    ownerToken = initOwnerToken(ownerHashPath());
    // Shown right away: a later step can fail and exit, and only the hash is kept.
    console.log("[setup] Created. Your owner token approves plans and changes projects. It is shown only now:\n");
    console.log(`  ${ownerToken}\n`);
    console.log("[setup] Save it in your password manager now; never in a repo, agents.json, an MCP config or a shell profile.");
  }

  console.log("\n[setup] 2/3 Board");
  requireMainRoot(REPO_DIR);
  const live = liveBoard();
  if (!live.exists) {
    console.log("[setup] Installing the board; this runs its checks once and takes a minute.");
    const { result } = await runPromote({ dev: false, ref: "main", init: true, quiet: "setup" });
    if (result.status !== "promoted" && result.status !== "noop") {
      console.error(`[setup] The board couldn't be installed: ${"reason" in result ? result.reason : result.error}`);
      process.exit(1);
    }
    formatSetupBoardStep("started", live.url).forEach((l) => console.log(l));
  } else if (await isPortOpen(live.url)) {
    // A board started before the owner token existed hasn't loaded its hash.
    formatSetupBoardStep(ownerToken ? "running_needs_restart" : "running", live.url).forEach((l) => console.log(l));
  } else {
    const started = await startLiveBoard(live.url, false, liveStartDeps(live));
    formatSetupBoardStep(started.status === "started" ? "started" : "start_failed", live.url).forEach((l) => console.log(l));
  }

  console.log("\n[setup] 3/3 Command line and coding apps");
  handleInstallCli([]);

  console.log(`\n[setup] Done. Open ${cfg.boardUrl} and paste this human token when it asks:\n\n  ${cfg.humanToken}\n`);
  if (ownerToken) console.log("[setup] Your owner token was printed in step 1 above; it is not shown again.");
  console.log(
    "[setup] Next, in a new terminal, register a repo:\n" +
      "  BOARD_OWNER_TOKEN=<owner token> agent-board project add /path/to/repo"
  );
}

const isCliEntry = Boolean(process.argv[1]) && normReal(process.argv[1]) === normReal(fileURLToPath(import.meta.url));

if (!isCliEntry) {
  // Imported by tests (e.g. formatMcpSetup); skip top-level command dispatch.
} else if (cmd === "setup") {
  await handleSetup();
} else if (cmd === "up") {
  const solo = args.includes("--solo");
  const dev = args.includes("--dev");
  const upRoot = mainRepoRoot(REPO_DIR);
  const liveDir = upRoot ? boardDirFor(upRoot, false) : null;
  const sandbox = !dev && Boolean(process.env.AGENT_BOARD_CONFIG?.trim());
  const refusal = sandbox
    ? sandboxRefusal(cfg, [JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, "utf8")), resolveBoardTarget(cfg, true)])
    : liveDir
      ? upRefusal(normReal(REPO_DIR), liveDir, dev, existsSync(liveDir))
      : null;
  if (refusal) {
    console.error(
      sandbox ? refusal : `${refusal}\nTo test local changes on the dev board, run:\n  pnpm board up --solo --dev`
    );
    process.exit(1);
  }
  const target = resolveBoardTarget(cfg, dev);
  const procs: ChildProcess[] = [];
  procs.push(launch("server", "src/server.ts", { PORT: String(target.port), DB_PATH: target.dbPath }));

  await waitForServer(target.url);
  if (solo) console.log("[up] --solo: server and stall monitor only, no LLM bots");
  if (!solo) procs.push(launch("coordinator", "src/coordinator.ts", { BOARD_URL: target.url }));
  if (!solo) procs.push(launch("compactor", "src/compactor.ts", { BOARD_URL: target.url }));
  if (!solo && cfg.verifier) {
    procs.push(launch("verifier", "src/verifier.ts", { BOARD_URL: target.url }));
  }

  for (const w of solo ? [] : cfg.workers) {
    procs.push(
      launch(w.id, "src/worker.ts", {
        BOARD_URL: target.url,
        BOARD_TOKEN: w.token,
        AGENT_ID: w.id,
        MAIN_MODEL: w.model,
        MAX_OUTPUT_TOKENS: String(w.maxOutputTokens ?? 600),
        PERSONA: w.persona,
        LLM_BASE_URL: w.baseUrl,
        LLM_API_KEY: (w.apiKeyEnv && process.env[w.apiKeyEnv]) || "sk-local",
      })
    );
  }

  console.log(`\nBoard UI live at ${target.url} (Ctrl+C to stop all)\n`);
  const shutdown = () => {
    for (const p of procs) p.kill("SIGTERM");
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
} else if (cmd === "ls") {
  await handleLs(args);
} else if (cmd === "new") {
  const { pos, flags } = parseArgs(args);
  const [id, topic, constraints = ""] = pos;
  if (!id || !topic) {
    console.error(
      'Usage: agent-board new <slug> "<topic>" "[constraints]" [--max-posts 80] [--max-auto-turns 12] [--project <id>]'
    );
    process.exit(1);
  }
  const maxPosts = parseIntFlag(flags, "max-posts", MAX_POSTS_MIN, MAX_POSTS_CAP);
  const maxAutoTurns = parseIntFlag(flags, "max-auto-turns", 1, MAX_AUTO_TURNS_CAP);
  const projectId =
    typeof flags.project === "string"
      ? flags.project
      : ((await resolveProjectFromCwd(process.cwd()))?.id ?? DEFAULT_PROJECT_ID);
  const thread = await api<Thread>("/api/threads", "POST", {
    id,
    topic,
    constraints,
    max_posts: maxPosts,
    max_auto_turns: maxAutoTurns,
    project_id: projectId,
  });
  console.log(`Created thread ${thread.id} (${thread.project_id}): ${thread.topic}`);
} else if (cmd === "project") {
  await handleProject(args);
} else if (cmd === "next") {
  await handleNext(args).catch(exitWithError);
} else if (cmd === "idea") {
  await handleIdea(args).catch(exitWithError);
} else if (cmd === "install-cli") {
  handleInstallCli(args);
} else if (cmd === "owner-token") {
  handleOwnerToken(args);
} else if (cmd === "say") {
  const [thread_id, ...rest] = args;
  if (!thread_id || rest.length === 0) {
    console.error('Usage: agent-board say <thread-slug> "<message>"');
    process.exit(1);
  }
  const { post } = await api<{ post: { id: number; thread_id: string } }>("/api/posts", "POST", {
    thread_id,
    stance: "question",
    body: rest.join(" "),
  });
  console.log(`Posted #${post.id} to ${post.thread_id}`);
} else if (cmd === "brief") {
  const [thread_id, agent_id, worktree, ownsCsv, forbidCsv, ...doneParts] = args;
  if (!thread_id || !agent_id || !worktree || doneParts.length === 0) {
    console.error(
      'Usage: agent-board brief <thread> <coder-id> <worktree> "<owns,csv>" "<forbid,csv>" "<done_when>"'
    );
    process.exit(1);
  }
  console.log(
    await api(`/api/threads/${thread_id}/briefs`, "POST", {
      agent_id,
      worktree,
      owns: ownsCsv ? ownsCsv.split(",").map((s) => s.trim()).filter(Boolean) : [],
      must_not_touch: forbidCsv ? forbidCsv.split(",").map((s) => s.trim()).filter(Boolean) : [],
      done_when: doneParts.join(" "),
    })
  );
} else if (cmd === "stop" && args.includes("--dev")) {
  // Developers only: stops the dev board started from this checkout, never the live one.
  const mainRoot = mainRepoRoot(REPO_DIR);
  const boardDir = mainRoot ? boardDirFor(mainRoot, true) : null;
  const hint = boardDir ? stopElsewhereHint(normReal(REPO_DIR), boardDir, true, existsSync(boardDir)) : null;
  await stopBoard(REPO_DIR, resolveBoardTarget(cfg, true).url, { hint }).catch(exitWithError);
} else if (cmd === "start" || cmd === "stop" || cmd === "restart" || cmd === "status" || cmd === "update") {
  const dev = args.includes("--dev");
  if (dev && cmd !== "status") {
    // Only `stop --dev` (above) and `status --dev` exist; the rest always mean the live board.
    console.error(`\`${cmd}\` always acts on the live board and takes no --dev. See CONTRIBUTING.md for the dev board.`);
    process.exit(2);
  }
  if (cmd !== "status") refuseInLinkedWorktree(liveBoard().boardDir);
  const bots = args.includes("--bots");
  if (cmd === "start" || cmd === "restart") await handleStart(bots, cmd === "restart").catch(exitWithError);
  if (cmd === "stop") await handleStopLive().catch(exitWithError);
  if (cmd === "status") await handleStatus(dev);
  if (cmd === "update") await handleUpdate();
} else if (cmd === "promote") {
  await handlePromote(args);
} else if (cmd === "close" || cmd === "reopen") {
  await handleCloseReopen(cmd, args[0]);
} else if (cmd === "halt" || cmd === "resume") {
  await api(`/api/${cmd}`, "POST");
  console.log(cmd === "halt" ? "Board halted." : "Board resumed.");
} else if (cmd === "mcp") {
  handleMcp(args);
} else if (cmd === "wt") {
  await handleWorktree(args);
} else if (cmd === "wait") {
  await handleWait(args);
} else if (cmd === "check") {
  await handleCheck(args);
} else if (cmd === "guard") {
  await handleGuard(args);
} else {
  console.log(
    `${USER_HELP}\n\n` +
      "Commands:\n" +
      "  pnpm run setup   # one-time install: owner token, the board, CLI on PATH, MCP access (rerunnable)\n" +
      "  agent-board ls [--project <id> | --all]\n" +
      '  agent-board new <slug> "<topic>" "[constraints]" [--max-posts 80] [--max-auto-turns 12] [--project <id>]\n' +
      "  agent-board project <ls | add | edit | setup | rm> ...   # register repos as project boards\n" +
      "  agent-board next [--project <id>]   # open [idea] posts, oldest first\n" +
      "  agent-board next --start <post-id> <slug>   # open a thread from an idea (it stays open)\n" +
      "  agent-board idea done <post-id> [merge-sha] | idea reopen <post-id>\n" +
      "  agent-board install-cli [--dir ~/.local/bin] [--force]   # put `agent-board` on PATH, set up MCP access\n" +
      "  agent-board owner-token init [--rotate]   # owner only: the token that approves plans and edits projects\n" +
      '  agent-board say <slug> "<message>"\n' +
      "  agent-board wait <thread> --mentions <agent-id> [--after <post-id>] [--timeout <sec>] [--dev]\n" +
      "  agent-board check <thread> <sha> [--repo .]   # pre-merge rules; merge only on exit 0\n" +
      "  agent-board guard install [--repo .]   # pre-commit hook: block commits of files others claimed\n" +
      '  agent-board brief <thread> <coder-id> <worktree> "<owns,csv>" "<forbid,csv>" "<done_when>"\n' +
      "  agent-board wt <add | list | done | clean> ...\n" +
      "  agent-board close <thread> | reopen <thread>   # owner: mark a thread finished, or undo that\n" +
      "  agent-board halt | resume\n" +
      "  agent-board mcp [coder-id] [--dev] [--all]\n\n" +
      "Hub development (see CONTRIBUTING.md):\n" +
      "  pnpm board up [--solo] [--dev]   # run a board in the foreground; without --dev only from the board folder\n" +
      "  pnpm board status --dev          # check whether the dev board (:4788) is running\n" +
      "  pnpm board stop --dev\n" +
      "  pnpm board promote [ref=main] [--init] [--dev]   # move the stable (or dev) board to a verified commit"
  );
}
