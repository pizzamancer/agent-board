import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readDoc(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

/** Strips fenced code blocks so regexes ignore code examples. */
function stripFences(md: string): string {
  return md.replace(/^```[\s\S]*?^```/gm, "");
}

/**
 * GitHub-flavored heading slug: lowercase, drop punctuation (keeping letters, numbers, spaces, hyphens),
 * and turn each space into a hyphen. Tracks duplicate headings (-1, -2, ...).
 */
function headingSlugs(md: string): Set<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  for (const line of stripFences(md).split("\n")) {
    const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const base = m[1]
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-");
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    slugs.add(n === 0 ? base : `${base}-${n}`);
  }
  return slugs;
}

/** Extracts top-level commands and their subcommands from cli.ts. */
function extractCliCommands(cliSrc: string): string[] {
  const top = new Set<string>();
  for (const m of cliSrc.matchAll(/cmd === "([^"]+)"/g)) top.add(m[1]);

  const subsFromFn = (fnName: string): string[] => {
    const start = cliSrc.indexOf(`function ${fnName}(`);
    assert.ok(start >= 0, `expected ${fnName} in cli.ts`);
    const nextFn = cliSrc.indexOf("\nasync function ", start + 1);
    const nextSyncFn = cliSrc.indexOf("\nfunction ", start + 1);
    const candidates = [nextFn, nextSyncFn].filter((i) => i > start);
    const end = candidates.length > 0 ? Math.min(...candidates) : cliSrc.length;
    const body = cliSrc.slice(start, end);
    const found = new Set<string>();
    for (const m of body.matchAll(/sub === "([^"]+)"/g)) found.add(m[1]);
    for (const m of body.matchAll(/sub !== "([^"]+)"/g)) found.add(m[1]);
    return [...found];
  };

  const subcommandMap: Record<string, string[]> = {
    project: subsFromFn("handleProject"),
    wt: subsFromFn("handleWorktree"),
    idea: subsFromFn("handleIdea"),
    "owner-token": subsFromFn("handleOwnerToken"),
    guard: ["install"],
  };

  const all: string[] = [];
  for (const cmd of top) {
    const subs = subcommandMap[cmd];
    if (subs && subs.length > 0) {
      for (const sub of subs) all.push(`${cmd} ${sub}`);
    } else {
      all.push(cmd);
    }
  }
  return all.sort();
}

/** Slices a markdown file from a specific H2 heading to the next H2 heading. */
function sliceH2(md: string, heading: string): string {
  const marker = `## ${heading}`;
  const start = md.indexOf(marker);
  assert.ok(start >= 0, `expected "${marker}" heading`);
  const next = md.indexOf("\n## ", start + marker.length);
  return next >= 0 ? md.slice(start, next) : md.slice(start);
}

/** Extracts backticked command heads from the first column of markdown table rows. */
function tableCommandHeads(section: string): Set<string> {
  const heads = new Set<string>();
  for (const line of section.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line.split(/(?<!\\)\|/);
    const firstCol = cells[1]?.trim() ?? "";
    if (!firstCol || firstCol === "Command" || /^-+$/.test(firstCol)) continue;
    for (const m of firstCol.matchAll(/`([^`]+)`/g)) {
      const tokens = m[1].trim().split(/\s+/);
      if (tokens[0]) heads.add(tokens[0]);
      if (tokens[0] && tokens[1] && !tokens[1].startsWith("<") && !tokens[1].startsWith("[") && !tokens[1].startsWith("-")) {
        heads.add(`${tokens[0]} ${tokens[1]}`);
      }
    }
  }
  return heads;
}

test("CLI.md and CONTRIBUTING command tables document every CLI command and subcommand in cli.ts", () => {
  const commands = extractCliCommands(readDoc("src/cli.ts"));
  assert.ok(commands.length >= 20, `expected >= 20 CLI commands, got ${commands.length}: ${commands.join(", ")}`);

  const hubOnly = new Set(["up", "promote"]);
  const cliHeads = tableCommandHeads(readDoc("docs/CLI.md"));
  const contribHeads = tableCommandHeads(sliceH2(readDoc("CONTRIBUTING.md"), "Hub lifecycle commands"));
  assert.ok(cliHeads.size >= 20, `expected >= 20 documented commands in docs/CLI.md table, got ${cliHeads.size}`);
  assert.ok(contribHeads.size >= 3, `expected >= 3 hub lifecycle commands in CONTRIBUTING table, got ${contribHeads.size}`);

  const missingFromCli = commands.filter((c) => !hubOnly.has(c) && !cliHeads.has(c));
  const missingFromContrib = commands.filter((c) => hubOnly.has(c) && !contribHeads.has(c));
  assert.deepEqual(missingFromCli, [], `CLI commands missing from docs/CLI.md: ${missingFromCli.join(", ")}`);
  assert.deepEqual(missingFromContrib, [], `Hub lifecycle commands missing from CONTRIBUTING.md: ${missingFromContrib.join(", ")}`);
});

test("no doc invokes up or promote through the global agent-board launcher", () => {
  const docs = [
    "README.md",
    "docs/CLI.md",
    "docs/SECURITY.md",
    "docs/DEPLOY.md",
    "docs/WORKFLOW.md",
    "docs/agent-setup.md",
    "CONTRIBUTING.md",
    "AGENTS.md",
    "templates/BOARD.md",
  ];
  const bad: string[] = [];
  for (const file of docs) {
    const content = readDoc(file);
    for (const m of content.matchAll(/\bagent-board\s+(?:up|promote)\b/g)) {
      bad.push(`${file}: "${m[0]}"`);
    }
  }
  assert.deepEqual(bad, [], `Docs must use pnpm board (never agent-board) for up/promote:\n${bad.join("\n")}`);
});

test("docs/CLI.md lists every MCP tool registered in server.ts", () => {
  const serverSrc = readDoc("src/server.ts");
  const tools = [...new Set([...serverSrc.matchAll(/"(board_[a-z_]+)"/g)].map((m) => m[1]))].sort();
  assert.ok(tools.length >= 10, `expected >= 10 MCP tools in server.ts, got ${tools.length}`);

  const ref = sliceH2(readDoc("docs/CLI.md"), "MCP tools");
  const missing = tools.filter((t) => !ref.includes(`\`${t}\``));
  assert.deepEqual(missing, [], `MCP tools missing from docs/CLI.md: ${missing.join(", ")}`);
});

test("user-facing docs do not reference pnpm board", () => {
  for (const file of ["docs/WORKFLOW.md", "templates/BOARD.md"]) {
    const content = readDoc(file);
    assert.equal(content.includes("pnpm board"), false, `${file} should use agent-board, not pnpm board`);
  }

  const deploy = readDoc("docs/DEPLOY.md");
  const part2 = deploy.indexOf("## Part 2");
  assert.ok(part2 >= 0, "expected ## Part 2 in DEPLOY.md");
  const afterPart1 = deploy.slice(part2);
  assert.equal(
    afterPart1.includes("pnpm board"),
    false,
    "DEPLOY.md from Part 2 onward should use agent-board, not pnpm board"
  );
});

test("relative markdown links and #anchors resolve across repo docs", () => {
  const docs = [
    "README.md",
    "docs/CLI.md",
    "docs/SECURITY.md",
    "docs/DEPLOY.md",
    "docs/WORKFLOW.md",
    "docs/agent-setup.md",
    "CONTRIBUTING.md",
    "AGENTS.md",
    "templates/BOARD.md",
  ];
  assert.ok(docs.length >= 7);

  const slugsCache = new Map<string, Set<string>>();
  const getSlugs = (absPath: string) => {
    let cached = slugsCache.get(absPath);
    if (!cached) {
      cached = headingSlugs(readFileSync(absPath, "utf8"));
      slugsCache.set(absPath, cached);
    }
    return cached;
  };

  let checkedLinks = 0;
  const failures: string[] = [];

  for (const rel of docs) {
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) {
      failures.push(`missing expected doc file: ${rel}`);
      continue;
    }
    const content = stripFences(readFileSync(abs, "utf8"));
    for (const m of content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const raw = m[1].trim();
      if (/^(https?:|mailto:)/.test(raw)) continue;
      const [filePart, anchor] = raw.split("#");
      if (filePart && !filePart.endsWith(".md")) continue;

      const targetAbs = filePart ? resolve(dirname(abs), filePart) : abs;
      checkedLinks++;
      if (!existsSync(targetAbs)) {
        failures.push(`${rel}: broken link target "${raw}"`);
        continue;
      }
      if (anchor) {
        const slugs = getSlugs(targetAbs);
        if (!slugs.has(anchor)) {
          failures.push(`${rel}: broken anchor "#${anchor}" in "${raw}"`);
        }
      }
    }
  }

  assert.ok(checkedLinks >= 10, `expected >= 10 relative markdown links checked, got ${checkedLinks}`);
  assert.deepEqual(failures, [], `Broken doc links:\n${failures.join("\n")}`);
});

test("team rules give a board_post stance for every post tag they list", () => {
  const rules = readDoc("templates/BOARD.md");
  const bullet = /- Tag the first word of a post[\s\S]*?(?=\n- )/.exec(rules)?.[0] ?? "";
  const tags = [...bullet.matchAll(/`\[([a-z_]+)\]`/g)].map((m) => m[1]);
  assert.ok(tags.length >= 9, `expected the tag list, got ${tags.join(", ")}`);
  assert.ok(tags.includes("plan_review"), "tag list must include [plan_review]");
  const stances = new Set(["propose", "support", "challenge", "synthesize", "question"]);
  const rows = new Map<string, string[]>();
  for (const m of rules.matchAll(/^\s*\|\s*`\[([a-z_]+)\][^`]*`[^|]*\|\s*([^|]+?)\s*\|/gm)) {
    const list = rows.get(m[1]) ?? [];
    list.push(m[2]);
    rows.set(m[1], list);
  }
  assert.equal(rows.get("plan")?.length, 1, "expected exactly one [plan] row in stance table");
  assert.deepEqual(
    [...(rows.get("plan")?.[0] ?? "").matchAll(/`([a-z]+)`/g)].map((m) => m[1]),
    ["propose"],
    "[plan] must map exclusively to propose"
  );
  assert.deepEqual(
    [...(rows.get("plan_review")?.[0] ?? "").matchAll(/`([a-z]+)`/g)].map((m) => m[1]),
    ["support", "challenge"],
    "[plan_review] must map to support or challenge"
  );
  for (const tag of tags) {
    const cells = rows.get(tag);
    assert.ok(cells && cells.length === 1, `expected exactly one stance row for [${tag}], got ${cells?.length ?? 0}`);
    const named = [...cells[0].matchAll(/`([a-z]+)`/g)].map((m) => m[1]);
    assert.ok(named.length > 0 && named.every((s) => stances.has(s)), `[${tag}] row names no valid stance: ${cells[0]}`);
  }
});

test("templates/BOARD.md stays under 8 KB and keeps every required rule and anchor", () => {
  const rules = readDoc("templates/BOARD.md");
  const bytes = Buffer.byteLength(rules, "utf8");
  assert.ok(bytes <= 8000, `templates/BOARD.md is ${bytes} bytes; expected <= 8000`);

  const slugs = headingSlugs(rules);
  assert.ok(slugs.has("risk-tiers"), "missing #risk-tiers anchor");
  assert.ok(slugs.has("waiting"), "missing #waiting anchor");

  const mustKeep: Array<[string, RegExp]> = [
    ["hold-window timeout", /--timeout 300/],
    ["wt done from repo_path", /wt done <you> --repo <repo_path>/],
    ["board_review with sha", /board_review[\s\S]{0,120}\bsha\b/i],
    ["high-risk approval format", /\[approved\] plan #/],
    ["hold tag", /\[hold\]/],
    ["no-verify ban", /never `git commit --no-verify`/i],
    ["amended-plan rule", /amended plans?[\s\S]{0,160}(?:replaces|newest plan)/i],
    ["board-down ban", /never start, stop or restart/i],
  ];
  for (const [label, re] of mustKeep) {
    assert.match(rules, re, `templates/BOARD.md is missing must-keep rule: ${label}`);
  }

  const waiting = sliceH2(rules, "Waiting");
  for (const code of ["0", "124", "3", "1", "2"]) {
    assert.match(waiting, new RegExp(`^\\s*\\|\\s*${code}\\s*\\|`, "m"), `## Waiting missing exit code ${code}`);
  }
  // A [hold] wakes the waiter but needs no reply; without --after the next wait re-wakes on it forever.
  assert.match(waiting, /posted nothing\? pass `--after <newest printed id>`/, "## Waiting must keep the --after re-run note");
});

test("README Quick start checks that a fresh worktree runs the repo's tests before the first thread", () => {
  const readme = readDoc("README.md");
  const quickStart = /## Quick start\n([\s\S]*?)\n## /.exec(readme)?.[1] ?? "";
  assert.match(quickStart, /git worktree add --detach/, "Quick start should show the fresh-worktree test check");
  assert.match(quickStart, /git worktree remove/, "Quick start should remove the check worktree");
});

/**
 * pnpm built-in commands and aliases that take precedence over a same-named package.json script
 * when typed as `pnpm <name>` (excludes npm/pnpm lifecycle runners: test, start, stop, restart).
 */
const PNPM_BUILTINS = new Set([
  "access", "add", "approve-builds", "audit", "bin", "bugs", "clean", "completion", "config",
  "create", "dedupe", "deploy", "deprecate", "dist-tag", "dist-tags", "dlx", "doctor", "env",
  "exec", "fetch", "find", "fund", "i", "import", "info", "init", "install", "install-test",
  "issues", "it", "la", "licences", "licenses", "link", "list", "ll", "login", "logout", "ls",
  "m", "multi", "outdated", "pack", "patch", "patch-commit", "patch-remove", "peers", "ping",
  "prune", "publish", "rb", "rebuild", "recursive", "remove", "rm", "root", "rt", "run",
  "run-script", "runtime", "s", "sbom", "se", "search", "self-update", "server", "set-script",
  "setup", "show", "ss", "star", "stars", "store", "un", "undeprecate", "uni", "uninstall",
  "unlink", "unpublish", "unstar", "up", "update", "upgrade", "v", "version", "view", "whoami",
  "why",
]);

/**
 * Scripts intentionally kept despite shadowing a pnpm built-in:
 * - `setup`: pnpm's built-in wins on bare `pnpm setup`, so every doc must say `pnpm run setup`
 *   (enforced by the bare-invocation doc check below).
 */
const ALLOWED_SHADOWED_SCRIPTS = new Set(["setup"]);

test("package.json scripts do not shadow pnpm built-in commands", () => {
  assert.ok(PNPM_BUILTINS.has("up"), "PNPM_BUILTINS must include up");
  assert.ok(PNPM_BUILTINS.has("setup"), "PNPM_BUILTINS must include setup");
  const pkg = JSON.parse(readDoc("package.json")) as { scripts?: Record<string, string> };
  const scripts = Object.keys(pkg.scripts ?? {});
  assert.ok(scripts.length > 0, "expected scripts in package.json");

  const shadowed = scripts.filter((name) => PNPM_BUILTINS.has(name) && !ALLOWED_SHADOWED_SCRIPTS.has(name));
  assert.deepEqual(
    shadowed,
    [],
    `package.json scripts shadow pnpm built-ins (rename/remove or require \`pnpm run\`): ${shadowed.join(", ")}`
  );
});

test("no doc invokes bare pnpm up or pnpm setup", () => {
  const docs = [
    "README.md",
    "docs/DEPLOY.md",
    "docs/WORKFLOW.md",
    "docs/agent-setup.md",
    "CONTRIBUTING.md",
    "AGENTS.md",
    "templates/BOARD.md",
  ];
  const bad: string[] = [];
  for (const file of docs) {
    const content = readDoc(file);
    for (const m of content.matchAll(/\bpnpm\s+(?:up|setup)\b/g)) {
      bad.push(`${file}: "${m[0]}"`);
    }
  }
  assert.deepEqual(bad, [], `Docs must use pnpm run setup / pnpm board up (never bare pnpm up or pnpm setup):\n${bad.join("\n")}`);
});

test("CONTRIBUTING.md documents Customizing and pointing agents at the dev board", () => {
  const contrib = readDoc("CONTRIBUTING.md");
  const customizing = sliceH2(contrib, "Customizing");
  assert.match(customizing, /⚙/, "Customizing should mention per-repo rules under dashboard settings (⚙)");
  assert.match(customizing, /fork/i, "Customizing should cover forking for team-rule or code changes");
  assert.match(customizing, /pnpm board promote/, "Customizing should cover promoting local commits");
  assert.match(customizing, /agent-board update/, "Customizing should explain why update refuses local commits");
  assert.match(customizing, /git pull --rebase/, "Customizing should cover syncing upstream with git pull --rebase");

  assert.match(contrib, /mcp[^\n]*--dev/, "CONTRIBUTING.md should document mcp --dev for the dev board");
  assert.match(contrib, /4788/, "CONTRIBUTING.md should name the dev board port 4788");
  assert.match(contrib, /Claude Code[\s\S]*Antigravity|Antigravity[\s\S]*Claude Code/, "CONTRIBUTING.md should cover both Claude Code and Antigravity for dev board");
});
