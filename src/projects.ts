import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalDir,
  DEFAULT_PROJECT_HIGH_RISK_FILES,
  expandPath,
  gitWorktrees,
  mainRepoRoot,
  slugify,
} from "./board.js";
import { GUARD_MARKER, installGuardHook, resolveHooksDir, type InstallStatus } from "./guard.js";

/** The line target repos can paste into their own AGENTS.md / CLAUDE.md; we never write it there. */
export const BOARD_MD_LINK_LINE =
  "When working on an agent-board thread, read and follow BOARD.md (if present).";

/** The hub checkout root (this file lives in its src/). */
const HUB_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const SKIP_DIRS = new Set([".git", "node_modules"]);

/**
 * High-risk list that `project add --high-risk` sends: the defaults plus the flag's paths, deduped.
 * The flag adds to the defaults; drop a default later under the project's settings.
 * @param flagPaths - paths from --high-risk, or undefined when the flag was not given
 * @returns the list to send, or undefined to let the server apply the defaults
 */
export function highRiskForAdd(flagPaths: string[] | undefined): string[] | undefined {
  if (!flagPaths) return undefined;
  return [...new Set([...DEFAULT_PROJECT_HIGH_RISK_FILES, ...flagPaths])];
}

export type GuardState = "installed" | "missing" | "foreign" | "blocked";

export interface RepoInspection {
  exists: boolean;
  isGitRepo: boolean;
  error?: string;
  /** Canonical main repo root (a picked worktree resolves to its main repo). */
  repoPath?: string;
  wasWorktree?: boolean;
  baseBranch?: string;
  guard?: GuardState;
  hookPath?: string;
  boardMd?: "present" | "missing";
  boardMdExcluded?: boolean;
  hasAgentsMd?: boolean;
  hasClaudeMd?: boolean;
  mcpJson?: "present" | "missing";
  suggestedId?: string;
  suggestedName?: string;
}

export interface SetupOptions {
  installGuard?: boolean;
  createBoardMd?: boolean;
  updateBoardMd?: boolean;
  excludeBoardMdLocally?: boolean;
  writeMcp?: boolean;
  boardUrl?: string;
  claudeToken?: string;
  /** BOARD.md template to copy; defaults to the hub's templates/BOARD.md. */
  templatePath?: string;
}

export interface SetupResult {
  guard: InstallStatus | "skipped";
  boardMd: "created" | "updated" | "skipped";
  mcpJson: "created" | "skipped";
  /** Lines appended to <common-git-dir>/info/exclude by this call. */
  excluded: string[];
  notices: string[];
}

/**
 * Runs git in a directory.
 * @returns trimmed stdout, or null on failure
 */
function gitOut(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/**
 * Whether the verifier may inspect a worktree: it sits under a configured allowed root, or it
 * is one of the thread's project repo's own git worktrees. Never the repo's parent folder.
 * @param real - canonical worktree path
 * @param allowedRoots - canonical roots from agents.json `verifier.allowedWorktreeRoots`
 * @param projectRepo - the thread's project repo_path, when known
 */
export function isAllowedWorktree(real: string, allowedRoots: string[], projectRepo?: string): boolean {
  const underRoot = allowedRoots.some((root) => {
    const rel = relative(root, real);
    return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
  });
  return underRoot || (projectRepo !== undefined && gitWorktrees(projectRepo).includes(real));
}

/**
 * Picks the agent-board checkout a guard hook should run: the stable checkout next to the
 * hub's main repo when it exists (it outlives agents' worktrees), else `fallback`.
 * @param fallback - checkout to use when there is no stable one, usually the running one
 * @returns absolute checkout path
 */
export function hookCliDir(fallback: string = HUB_DIR): string {
  const main = mainRepoRoot(fallback);
  const stable = main ? join(dirname(main), "agent-board-stable") : null;
  return stable && hasCliEntry(stable) ? stable : fallback;
}

/**
 * The CLI entry of an agent-board checkout, relative to its root. A checkout from before the
 * sources moved to src/ (an old stable board, a rollback target) still has it at the root.
 * @param dir - checkout root
 * @returns "src/cli.ts", or "cli.ts" for an older checkout
 */
export function cliEntry(dir: string): string {
  return existsSync(join(dir, "src", "cli.ts")) ? "src/cli.ts" : "cli.ts";
}

/**
 * Says whether a folder is an agent-board checkout with a CLI to run.
 * @param dir - folder to check
 * @returns true when src/cli.ts or (older layout) cli.ts exists
 */
export function hasCliEntry(dir: string): boolean {
  return existsSync(join(dir, cliEntry(dir)));
}

/**
 * Reads a folder the owner picked and reports whether it is a git repo and how far the
 * agent-board setup has got there. Read-only: writes nothing anywhere.
 * @param rawPath - folder path, `~/` allowed
 * @returns what was found; failures are reported in the result, never thrown
 */
export function inspectRepo(rawPath: string): RepoInspection {
  const abs = expandPath(rawPath.trim() || ".");
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    return { exists: false, isGitRepo: false, error: `Not a folder: ${abs}` };
  }
  const dir = canonicalDir(abs);
  const top = gitOut(dir, ["rev-parse", "--show-toplevel"]);
  const repoPath = top === null ? null : mainRepoRoot(dir);
  if (top === null || repoPath === null) {
    return { exists: true, isGitRepo: false, error: `Not a git repository: ${dir}` };
  }

  const commonDir = resolve(repoPath, gitOut(repoPath, ["rev-parse", "--git-common-dir"]) ?? ".git");
  const { hooksDir, inGitDir } = resolveHooksDir(repoPath);
  const hookPath = join(hooksDir, "pre-commit");
  let guard: GuardState = "missing";
  if (existsSync(hookPath)) {
    guard = readFileSync(hookPath, "utf8").includes(GUARD_MARKER) ? "installed" : "foreign";
  } else if (!inGitDir) {
    guard = "blocked";
  }

  return {
    exists: true,
    isGitRepo: true,
    repoPath,
    wasWorktree: canonicalDir(top) !== repoPath,
    baseBranch: detectBaseBranch(repoPath),
    guard,
    hookPath,
    boardMd: existsSync(join(repoPath, "BOARD.md")) ? "present" : "missing",
    boardMdExcluded: excludeLines(commonDir).some((l) => l === "/BOARD.md" || l === "BOARD.md"),
    hasAgentsMd: existsSync(join(repoPath, "AGENTS.md")),
    hasClaudeMd: existsSync(join(repoPath, "CLAUDE.md")),
    mcpJson: existsSync(join(repoPath, ".mcp.json")) ? "present" : "missing",
    suggestedId: slugify(basename(repoPath)),
    suggestedName: basename(repoPath),
  };
}

/**
 * Picks a repo's base branch: origin's HEAD, else a local main or master, else the current branch.
 * @returns the branch name, "main" when nothing else fits
 */
function detectBaseBranch(repo: string): string {
  const originHead = gitOut(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead) return originHead.replace(/^origin\//, "");
  for (const b of ["main", "master"]) {
    if (gitOut(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${b}`]) !== null) return b;
  }
  return gitOut(repo, ["symbolic-ref", "--short", "HEAD"]) || "main";
}

/** Lines of <common-git-dir>/info/exclude, trimmed; empty when the file is missing. */
function excludeLines(commonDir: string): string[] {
  const file = join(commonDir, "info", "exclude");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").map((l) => l.trim()) : [];
}

/**
 * Appends a line to <common-git-dir>/info/exclude unless an equivalent line is there.
 * @param line - pattern such as "/BOARD.md"; its unanchored form also counts as present
 * @returns true when the line was appended
 */
export function addLocalExclude(repo: string, line: string): boolean {
  const commonDir = resolve(repo, gitOut(repo, ["rev-parse", "--git-common-dir"]) ?? ".git");
  const current = excludeLines(commonDir);
  if (current.includes(line) || current.includes(line.replace(/^\//, ""))) return false;
  const file = join(commonDir, "info", "exclude");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  appendFileSync(file, `${existing && !existing.endsWith("\n") ? "\n" : ""}${line}\n`);
  return true;
}

/**
 * Applies the opt-in setup steps to a target repo. Never overwrites an existing .mcp.json or a
 * hook agent-board didn't write, never touches AGENTS.md/CLAUDE.md, and overwrites BOARD.md
 * only when `updateBoardMd` asks for it.
 * @param repoPath - the repo's main root
 * @param opts - which steps to run
 * @param cliDir - agent-board checkout the guard hook runs
 * @returns per-step outcome plus notices for the owner
 */
export function applyProjectSetup(repoPath: string, opts: SetupOptions, cliDir: string): SetupResult {
  const repo = canonicalDir(repoPath);
  const result: SetupResult = { guard: "skipped", boardMd: "skipped", mcpJson: "skipped", excluded: [], notices: [] };

  if (opts.installGuard) {
    const { status, path } = installGuardHook(repo, cliDir);
    result.guard = status;
    if (status === "foreign") {
      result.notices.push(
        `${path} is a pre-commit hook agent-board didn't write, so it was left alone. ` +
          `To add the claim guard, call this from it: agent-board guard --repo "$(git rev-parse --show-toplevel)"`
      );
    } else if (status === "blocked") {
      result.notices.push(
        `core.hooksPath points outside the repo's .git (${dirname(path)}), where a hook would be committed or shared with other repos. ` +
          `Not installed. Add a pre-commit there yourself that runs: agent-board guard --repo "$(git rev-parse --show-toplevel)"`
      );
    }
  }

  const boardMdPath = join(repo, "BOARD.md");
  const wantBoardMd = opts.updateBoardMd || (opts.createBoardMd && !existsSync(boardMdPath));
  const template = wantBoardMd ? findTemplate(opts.templatePath) : null;
  if (wantBoardMd && !template) {
    result.notices.push("BOARD.md not written: agent-board has no templates/BOARD.md yet.");
  } else if (wantBoardMd && template) {
    const existed = existsSync(boardMdPath);
    writeFileSync(boardMdPath, readFileSync(template, "utf8"));
    result.boardMd = existed ? "updated" : "created";
    if (!existed) result.notices.push(`Optional: add this line to your AGENTS.md or CLAUDE.md: ${BOARD_MD_LINK_LINE}`);
  }
  if (opts.excludeBoardMdLocally && addLocalExclude(repo, "/BOARD.md")) result.excluded.push("/BOARD.md");

  if (opts.writeMcp) {
    const mcpPath = join(repo, ".mcp.json");
    if (existsSync(mcpPath)) {
      result.notices.push(".mcp.json already exists; left unchanged.");
    } else if (!opts.boardUrl || !opts.claudeToken) {
      result.notices.push(".mcp.json not written: no board URL or Claude Code token configured.");
    } else {
      const config = {
        mcpServers: {
          "agent-board": {
            type: "http",
            url: `${opts.boardUrl}/mcp`,
            headers: { Authorization: `Bearer ${opts.claudeToken}` },
          },
        },
      };
      writeFileSync(mcpPath, JSON.stringify(config, null, 2) + "\n");
      result.mcpJson = "created";
      // Only a file we wrote gets excluded; an existing one is the owner's to manage.
      if (addLocalExclude(repo, "/.mcp.json")) result.excluded.push("/.mcp.json");
    }
  }
  return result;
}

/**
 * Finds the BOARD.md template: the explicit one, else the hub's templates/BOARD.md.
 * @param explicit - template path to use instead of the hub's
 * @returns the template path, or null when the hub has none yet (it lands in phase B)
 */
function findTemplate(explicit: string | undefined): string | null {
  if (explicit) return explicit;
  const hubTemplate = join(HUB_DIR, "templates", "BOARD.md");
  return existsSync(hubTemplate) ? hubTemplate : null;
}

/**
 * Opens the macOS "Choose Folder" dialog. Arguments go straight to osascript, no shell.
 * @returns the chosen path, `cancelled` when the owner dismissed it, or `supported: false` off macOS
 */
export function pickFolderNative(): Promise<{ supported: boolean; cancelled?: boolean; path?: string; error?: string }> {
  if (process.platform !== "darwin") return Promise.resolve({ supported: false });
  return new Promise((done) => {
    execFile(
      "osascript",
      ["-e", 'POSIX path of (choose folder with prompt "Select a Git repository")'],
      { timeout: 5 * 60_000 },
      (err, stdout, stderr) => {
        if (!err) return done({ supported: true, path: stdout.trim().replace(/\/$/, "") });
        if (/-128|cancel/i.test(`${stderr} ${err.message}`)) return done({ supported: true, cancelled: true });
        done({ supported: true, error: stderr.trim() || err.message });
      }
    );
  });
}

/**
 * Lists the subfolders of a folder for the in-app folder browser. Skips .git and node_modules
 * and hides dot-folders.
 * @param dir - folder to list, `~/` allowed; defaults to the home folder
 * @returns the folder, its parent (null at /) and its subfolders, git repos flagged
 */
export function listDirectories(dir?: string): {
  current: string;
  parent: string | null;
  entries: Array<{ name: string; path: string; isGitRepo: boolean }>;
} {
  const current = canonicalDir(dir?.trim() ? dir : homedir());
  const entries = readdirSync(current, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith("."))
    .map((e) => {
      const path = join(current, e.name);
      return { name: e.name, path, isGitRepo: existsSync(join(path, ".git")) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const parent = dirname(current) === current ? null : dirname(current);
  return { current, parent, entries };
}
