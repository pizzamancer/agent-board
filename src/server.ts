import express from "express";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Board, DEFAULT_PROJECT_ID, MAX_RULES_LENGTH, SHA_RE, type Post, type Project } from "./board.js";
import { loadConfig } from "./config.js";
import { isOwnerToken, loadOwnerHash, ownerHashPath } from "./owner-token.js";
import { applyProjectSetup, hookCliDir, inspectRepo, listDirectories, pickFolderNative } from "./projects.js";

export interface ServerConfig {
  humanToken: string;
  coordinator?: { token: string };
  compactor?: { token: string };
  verifier?: { token: string };
  coders: Array<{ id: string; token: string; client?: string }>;
  workers: Array<{ id: string; token: string; mode?: string; model?: string; role?: string }>;
  /** Commit this server runs, reported in /api/meta so `promote` can tell old code from new. */
  commit?: string | null;
  /** This board's URL, written into a target repo's .mcp.json by project setup. */
  boardUrl?: string;
  /** Port the stable board listens on; the dashboard labels any other port DEV. */
  stablePort?: number;
  /** True for an `AGENT_BOARD_CONFIG` sandbox hub, so the dashboard labels it SANDBOX rather than STABLE. */
  sandbox?: boolean;
  /**
   * SHA-256 (hex) of the owner token. Only the owner may approve plans and change projects;
   * humanToken is shared with agents through the CLI, so it can't prove the owner sent anything.
   * Null or absent: those actions fail closed.
   */
  ownerTokenHash?: string | null;
}

declare global {
  namespace Express {
    interface Request {
      agentId: string;
      /** True when the request carried the owner token (agentId is then "human"). */
      isOwner: boolean;
    }
  }
}

/**
 * How long after its last request a bot still counts as running. Bots long-poll every 25s, but go
 * quiet while an LLM call or a verifier check runs, so the window covers a slow turn too.
 */
const ACTIVE_WINDOW_MS = 90_000;

const ThreadSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/).max(64),
  topic: z.string().min(1).max(300),
  constraints: z.string().max(2000).optional(),
  max_posts: z.number().int().min(2).max(200).optional(),
  max_tokens: z.number().int().min(5000).max(1_000_000).optional(),
  max_usd: z.number().min(0.05).max(20).optional(),
  max_auto_turns: z.number().int().min(1).max(20).optional(),
  project_id: z.string().max(64).optional(),
});

const ProjectIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(64);

const SetupSchema = z.object({
  installGuard: z.boolean().optional(),
  createBoardMd: z.boolean().optional(),
  updateBoardMd: z.boolean().optional(),
  excludeBoardMdLocally: z.boolean().optional(),
  writeMcp: z.boolean().optional(),
});

const ProjectSchema = z.object({
  id: ProjectIdSchema,
  name: z.string().max(100).default(""),
  repo_path: z.string().min(1).max(1000),
  base_branch: z.string().max(100).optional(),
  high_risk_files: z.array(z.string().min(1).max(300)).max(200).optional(),
  rules: z.string().max(MAX_RULES_LENGTH).optional(),
  setup: SetupSchema.optional(),
});

const ProjectPatchSchema = z.object({
  name: z.string().max(100).optional(),
  base_branch: z.string().max(100).optional(),
  high_risk_files: z.array(z.string().min(1).max(300)).max(200).optional(),
  rules: z.string().max(MAX_RULES_LENGTH).optional(),
});

const FloorSchema = z.object({
  agents: z.array(z.string()).min(1).max(4),
  focus: z.string().max(400).default(""),
  base_post_id: z.number().int().min(0).default(0),
  ttl_sec: z.number().int().min(15).max(180).default(60),
});

const BriefSchema = z.object({
  agent_id: z.string().optional(),
  worktree: z.string().min(1).max(300),
  base_ref: z.string().max(100).optional(),
  owns: z.array(z.string().min(1)).default([]),
  must_not_touch: z.array(z.string().min(1)).default([]),
  done_when: z.string().min(1).max(1000),
});

const PostHideSchema = z.object({
  hidden: z.boolean(),
});

// check.ts's APPROVAL_RE counts "[approved]" only as a post's leading tag, so the gate matches the same
// place: wider than "plan #N" so no variant slips past, but a mention later in the post is just prose.
const APPROVAL_TAG_RE = /^\s*\[approved\]/i;
// The whole Host header: a loopback name plus an optional port, so "localhost.evil.example" fails.
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const OWNER_SETUP_HINT = "run `pnpm board owner-token init` and restart the board";
const TEAM_RULES_PATH = fileURLToPath(new URL("../templates/BOARD.md", import.meta.url));

/**
 * Says whether this board runs as an `AGENT_BOARD_CONFIG` sandbox; a blank value is not one (config.ts ignores it too).
 * @param env - environment to read
 * @returns true when AGENT_BOARD_CONFIG names a config file
 */
export function isSandboxEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.AGENT_BOARD_CONFIG?.trim());
}

/**
 * Reads the hub's team rules (templates/BOARD.md), which agents get from the hub instead of a file in their repo.
 * @returns the rules text, or "" when the hub has no template
 */
export function loadTeamRules(path: string = TEAM_RULES_PATH): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/**
 * Says why a post must be refused, or null if it may go ahead. Shared by REST and MCP so the two
 * paths can't drift. Only a post led by [approved] is gated: a coder may never post one (check.ts
 * ignores it, but it misleads the other agent), and human needs the owner token.
 * @param agentId - the authenticated author
 * @param isOwner - whether the request carried the owner token
 * @param body - the post body
 * @param ownerConfigured - whether an owner token hash is loaded
 * @returns the error and whether the owner token would fix it, or null when allowed
 */
export function ownerPostDenial(
  agentId: string,
  isOwner: boolean,
  body: string,
  ownerConfigured: boolean
): { error: string; ownerRequired: boolean } | null {
  if (isOwner || !APPROVAL_TAG_RE.test(body)) return null;
  if (agentId !== "human") {
    return { error: "Only the owner can post [approved]. Ask @human for approval instead.", ownerRequired: false };
  }
  const error = ownerConfigured
    ? "An [approved] post needs the owner token, not the shared human token. Post it from the dashboard with the owner token."
    : `An [approved] post needs the owner token, and none is set up: ${OWNER_SETUP_HINT}.`;
  return { error, ownerRequired: true };
}

const IdeaStatusSchema = z.object({
  status: z.enum(["open", "done"]),
  sha: z.string().max(40).nullable().optional(),
});

const IdeaStartSchema = z.object({ slug: ThreadSchema.shape.id });

/**
 * Resolves a merge sha in a project's repo and checks it is already on the base branch.
 * @param project - the idea's project (repo_path, base_branch)
 * @param sha - the sha as given, 7 to 40 hex chars
 * @returns the full 40-char sha; throws with a reason when it is malformed, unknown or not merged
 */
export function resolveMergedSha(project: Project, sha: string): string {
  if (!SHA_RE.test(sha)) throw new Error(`"${sha}" is not a commit sha (7 to 40 hex characters)`);
  const run = (args: string[]) =>
    execFileSync("git", args, { cwd: project.repo_path, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  let full: string;
  try {
    full = run(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
  } catch {
    throw new Error(`Commit ${sha} is not in ${project.repo_path}`);
  }
  try {
    run(["merge-base", "--is-ancestor", full, project.base_branch]);
  } catch {
    throw new Error(`Commit ${sha} is not merged into ${project.base_branch}`);
  }
  return full;
}

const PostSchema = z.object({
  thread_id: z.string(),
  stance: z.enum(["propose", "support", "challenge", "synthesize", "question"]),
  body: z.string().min(1).max(4000),
  parent_id: z.number().int().optional(),
  model: z.string().max(100).optional(),
  input_tokens: z.number().int().min(0).optional(),
  output_tokens: z.number().int().min(0).optional(),
  cost_usd: z.number().min(0).optional(),
});

/**
 * Builds the Express app wired to the given Board and token/role config.
 * Does not bind a port, so tests can mount it on an ephemeral port (`listen(0)`).
 */
export function createApp(
  board: Board,
  cfg: ServerConfig,
  uiHtml: string = readFileSync(fileURLToPath(new URL("./ui.html", import.meta.url)), "utf8")
): express.Express {
  // A Map, not an object literal: an object would answer "constructor" or "__proto__" with an
  // inherited member, and that truthy value would pass as a valid token.
  const TOKENS = new Map<string, string>([[cfg.humanToken, "human"]]);
  if (cfg.coordinator) TOKENS.set(cfg.coordinator.token, "coordinator");
  if (cfg.compactor) TOKENS.set(cfg.compactor.token, "compactor");
  if (cfg.verifier) TOKENS.set(cfg.verifier.token, "verifier");
  for (const c of cfg.coders) TOKENS.set(c.token, c.id);
  for (const w of cfg.workers) TOKENS.set(w.token, w.id);
  const ownerHash = cfg.ownerTokenHash ?? null;
  const teamRules = loadTeamRules();
  /** When each token-holding agent last talked to this server, so the UI can tell configured bots from running ones. */
  const lastSeen = new Map<string, number>();
  const isActive = (id: string) => Date.now() - (lastSeen.get(id) ?? 0) < ACTIVE_WINDOW_MS;
  // A verifier floor lease only helps when a verifier bot is configured and polling.
  const verifierRunning = () => Boolean(cfg.verifier) && isActive("verifier");

  const app = express();

  // 0. Refuse any Host but loopback, before every route, so a DNS-rebinding page can't reach the board.
  app.use((req, res, next) => {
    if (!LOOPBACK_HOST_RE.test(req.headers.host ?? "")) {
      return res.status(403).json({ error: "Forbidden host" });
    }
    next();
  });
  app.use(express.json({ limit: "256kb" }));

  // Static dashboard shell
  app.get("/", (_req, res) => res.type("html").send(uiHtml));

  // 1. Server-stamped auth (allow ?token= solely for EventSource SSE)
  app.use((req, res, next) => {
    const headerToken = req.headers.authorization?.replace(/^Bearer\s+/i, "");
    const queryToken = req.path === "/api/stream" ? String(req.query.token ?? "") : "";
    const presented = headerToken || queryToken;
    const isOwner = !TOKENS.has(presented) && isOwnerToken(presented, ownerHash);
    const agentId = isOwner ? "human" : TOKENS.get(presented);
    if (!agentId) return res.status(401).json({ error: "Invalid token" });
    req.agentId = agentId;
    req.isOwner = isOwner;
    if (agentId !== "human") {
      // Stamp on arrival and again when a long-poll ends, so a bot parked in /api/floor/wait stays live.
      lastSeen.set(agentId, Date.now());
      res.on("close", () => lastSeen.set(agentId, Date.now()));
    }
    next();
  });

  // 2. Kill switch & metadata (always reachable)
  app.get("/api/meta", (_req, res) => {
    res.json({
      halted: board.isHalted(),
      latest_post_id: board.latestPostId(),
      has_verifier: Boolean(cfg.verifier),
      verifier_active: verifierRunning(),
      compactor_active: Boolean(cfg.compactor) && isActive("compactor"),
      workers: cfg.workers.map((w) => ({
        id: w.id,
        mode: w.mode,
        model: w.model,
        role: w.role,
        active: isActive(w.id),
      })),
      coders: cfg.coders.map((c) => c.id),
      commit: cfg.commit ?? null,
      platform: process.platform,
      stable_port: cfg.stablePort ?? 4787,
      sandbox: Boolean(cfg.sandbox),
    });
  });

  app.post("/api/halt", (req, res) => {
    if (req.agentId !== "human") return res.status(403).json({ error: "Human only" });
    board.setHalted(true);
    res.json({ halted: true });
  });

  app.post("/api/resume", (req, res) => {
    if (req.agentId !== "human") return res.status(403).json({ error: "Human only" });
    board.setHalted(false);
    res.json({ halted: false });
  });

  // 3. Block non-human traffic while halted
  app.use((req, res, next) => {
    if (board.isHalted() && req.agentId !== "human") {
      return res.status(503).json({ error: "Board halted" });
    }
    next();
  });

  // --- SSE Live Feed ---

  app.get("/api/stream", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.flushHeaders();
    const unsub = board.subscribe((ev, data) => {
      res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
    });
    const ping = setInterval(() => res.write(": keepalive\n\n"), 20_000);
    req.on("close", () => {
      clearInterval(ping);
      unsub();
    });
  });

  // --- Threads ---

  app.get("/api/threads", (req, res) =>
    res.json(board.listThreads(req.query.project_id ? String(req.query.project_id) : undefined))
  );

  app.post("/api/threads", (req, res) => {
    const parsed = ThreadSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    try {
      res.status(201).json(
        board.createThread({
          id: parsed.data.id,
          topic: parsed.data.topic,
          constraints: parsed.data.constraints,
          maxPosts: parsed.data.max_posts,
          maxTokens: parsed.data.max_tokens,
          maxUsd: parsed.data.max_usd,
          maxAutoTurns: parsed.data.max_auto_turns,
          projectId: parsed.data.project_id,
        })
      );
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Projects & folder picking (human only: they read the disk and write into repos) ---

  const humanOnly = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.agentId !== "human") return res.status(403).json({ error: "Human only" });
    next();
  };
  app.use(["/api/projects", "/api/fs"], humanOnly);

  // Changing a project changes which files count as high risk, so it needs the owner, not just humanToken.
  const ownerOnly = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.method === "GET" || req.isOwner) return next();
    const error = ownerHash
      ? "Owner token required to change projects (humanToken is shared with agents)."
      : `Owner token required to change projects, and none is set up: ${OWNER_SETUP_HINT}.`;
    res.status(403).json({ error, owner_required: true });
  };
  app.use("/api/projects", ownerOnly);

  const claudeToken = cfg.coders.find((c) => c.client === "claude")?.token;
  const runSetup = (repoPath: string, setup: z.infer<typeof SetupSchema>) =>
    applyProjectSetup(repoPath, { ...setup, boardUrl: cfg.boardUrl, claudeToken }, hookCliDir());

  app.get("/api/projects", (_req, res) => res.json(board.listProjects()));

  app.post("/api/projects", (req, res) => {
    const parsed = ProjectSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    const found = inspectRepo(parsed.data.repo_path);
    if (!found.isGitRepo || !found.repoPath) {
      return res.status(400).json({ error: found.error ?? "Not a git repository" });
    }
    let created;
    try {
      created = board.createProject({
        id: parsed.data.id,
        name: parsed.data.name,
        repoPath: found.repoPath,
        baseBranch: parsed.data.base_branch ?? found.baseBranch,
        highRiskFiles: parsed.data.high_risk_files,
        rules: parsed.data.rules,
      });
    } catch (err: any) {
      return res.status(/already/.test(err.message) ? 409 : 400).json({ error: err.message });
    }
    let setup = null;
    if (parsed.data.setup) {
      try {
        setup = runSetup(found.repoPath, parsed.data.setup);
      } catch (err: any) {
        setup = { error: err.message };
      }
    }
    res.status(201).json({ project: created.project, general_thread_id: created.generalThreadId, setup });
  });

  app.patch("/api/projects/:id", (req, res) => {
    const parsed = ProjectPatchSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    try {
      res.json(
        board.updateProject(req.params.id, {
          name: parsed.data.name,
          baseBranch: parsed.data.base_branch,
          highRiskFiles: parsed.data.high_risk_files,
          rules: parsed.data.rules,
        })
      );
    } catch (err: any) {
      res.status(/not found/i.test(err.message) ? 404 : 400).json({ error: err.message });
    }
  });

  app.delete("/api/projects/:id", (req, res) => {
    if (req.params.id === DEFAULT_PROJECT_ID) {
      return res.status(400).json({ error: `Project "${DEFAULT_PROJECT_ID}" cannot be removed` });
    }
    try {
      board.deleteProject(req.params.id);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(404).json({ error: err.message });
    }
  });

  app.get("/api/projects/:id/status", (req, res) => {
    const project = board.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    res.json(inspectRepo(project.repo_path));
  });

  app.post("/api/projects/:id/setup", (req, res) => {
    const project = board.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    const parsed = SetupSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    try {
      res.json(runSetup(project.repo_path, parsed.data));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/fs/inspect", (req, res) => {
    const found = inspectRepo(String(req.query.path ?? ""));
    const registered = found.repoPath ? board.findProjectByRepoPath(found.repoPath) : undefined;
    res.json({
      ...found,
      suggestedId: found.suggestedId ? board.suggestProjectId(found.suggestedId) : undefined,
      registeredAs: registered?.id ?? null,
    });
  });

  app.post("/api/fs/pick-folder", async (_req, res) => {
    res.json(await pickFolderNative());
  });

  app.get("/api/fs/list", (req, res) => {
    try {
      res.json(listDirectories(req.query.dir ? String(req.query.dir) : undefined));
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get("/api/threads/:id", (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 12), 50);
    const upToId = req.query.up_to_id ? Number(req.query.up_to_id) : undefined;
    try {
      res.json(board.read(req.params.id, req.agentId, limit, upToId));
    } catch (err: any) {
      res.status(404).json({ error: err.message });
    }
  });

  app.post("/api/threads/:id/extend", (req, res) => {
    if (req.agentId !== "human") return res.status(403).json({ error: "Human only" });
    const { add_posts = 10, add_usd = 0.5, add_tokens = 50_000 } = req.body ?? {};
    try {
      res.json(
        board.extendThread(req.params.id, Number(add_posts), Number(add_usd), Number(add_tokens))
      );
    } catch (err: any) {
      res.status(404).json({ error: err.message });
    }
  });

  // Done marks an open thread finished for human review; close archives it; reopen undoes either without adding budget.
  for (const action of ["done", "close", "reopen"] as const) {
    app.post(`/api/threads/:id/${action}`, (req, res) => {
      if (req.agentId !== "human") return res.status(403).json({ error: "Human only" });
      try {
        const result =
          action === "done"
            ? board.markDone(req.params.id)
            : action === "close"
              ? board.closeThread(req.params.id)
              : board.reopenThread(req.params.id);
        res.json(result);
      } catch (err: any) {
        const status = /not found/i.test(err.message) ? 404 : 409;
        res.status(status).json({ error: err.message });
      }
    });
  }

  app.post("/api/threads/:id/summary", (req, res) => {
    if (req.agentId !== "compactor" && req.agentId !== "human") {
      return res.status(403).json({ error: "Compactor or human only" });
    }
    const parsed = z
      .object({ summary: z.string().min(1).max(6000), through_id: z.number().int().positive() })
      .safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    board.updateSummary(req.params.id, parsed.data.summary, parsed.data.through_id);
    res.json({ ok: true });
  });

  // --- Floor Leases ---

  app.post("/api/threads/:id/floor", (req, res) => {
    if (req.agentId !== "coordinator" && req.agentId !== "human") {
      return res.status(403).json({ error: "Coordinator or human only" });
    }
    const parsed = FloorSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    try {
      const leases = board.assignFloor({
        threadId: req.params.id,
        agents: parsed.data.agents,
        focusHint: parsed.data.focus,
        basePostId: parsed.data.base_post_id,
        assignedBy: req.agentId,
        ttlSec: parsed.data.ttl_sec,
      });
      res.json({ leases });
    } catch (err: any) {
      res.status(409).json({ error: err.message });
    }
  });

  app.delete("/api/threads/:id/floor", (req, res) => {
    const target = req.query.agent_id ? String(req.query.agent_id) : undefined;
    board.releaseFloor(req.params.id, req.agentId, target);
    res.json({ ok: true });
  });

  app.get("/api/floor/wait", async (req, res) => {
    const timeout = Number(req.query.timeout ?? 25_000);
    try {
      res.json(await board.waitForFloor(req.agentId, timeout));
    } catch (err: any) {
      res.status(err.message === "HALTED" ? 503 : 500).json({ error: err.message });
    }
  });

  // --- Briefs ---

  app.get("/api/briefs", (req, res) => {
    res.json(board.listBriefs(scopeOf(req)));
  });

  app.delete("/api/briefs/:agentId", (req, res) => {
    if (req.agentId !== "human" && req.agentId !== req.params.agentId) {
      return res.status(403).json({ error: "Human or brief owner only" });
    }
    const { threadId, projectId } = scopeOf(req);
    board.clearAgentWork(req.params.agentId, threadId, projectId);
    res.json({ ok: true });
  });

  app.get("/api/threads/:id/briefs", (req, res) => {
    res.json(board.listBriefs(req.params.id));
  });

  app.post("/api/threads/:id/briefs", (req, res) => {
    const parsed = BriefSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    const owner =
      req.agentId === "human" && parsed.data.agent_id ? parsed.data.agent_id : req.agentId;
    try {
      res.status(201).json(
        board.upsertBrief({
          threadId: req.params.id,
          agentId: owner,
          worktree: parsed.data.worktree,
          baseRef: parsed.data.base_ref,
          owns: parsed.data.owns,
          mustNotTouch: parsed.data.must_not_touch,
          doneWhen: parsed.data.done_when,
        })
      );
    } catch (err: any) {
      res.status(409).json({ error: err.message });
    }
  });

  app.post("/api/threads/:id/briefs/:agentId/status", (req, res) => {
    const parsed = z
      .object({
        status: z.enum(["active", "ready_for_verify", "verified", "changes_requested"]),
        sha: z.string().regex(SHA_RE, "expected 7-40 hex characters").optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    try {
      res.json(
        board.setBriefStatus(req.params.id, req.params.agentId, parsed.data.status, req.agentId, {
          sha: parsed.data.sha,
          assignVerifier: verifierRunning(),
        })
      );
    } catch (err: any) {
      res.status(403).json({ error: err.message });
    }
  });

  // --- Posts, Search, Wait ---

  app.post("/api/posts", (req, res) => {
    const parsed = PostSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    const denial = ownerPostDenial(req.agentId, req.isOwner, parsed.data.body, Boolean(ownerHash));
    if (denial) {
      return res
        .status(403)
        .json(denial.ownerRequired ? { error: denial.error, owner_required: true } : { error: denial.error });
    }
    try {
      const result = board.post({
        threadId: parsed.data.thread_id,
        authorId: req.agentId,
        stance: parsed.data.stance,
        body: parsed.data.body,
        parentId: parsed.data.parent_id,
        model: parsed.data.model,
        inputTokens: parsed.data.input_tokens,
        outputTokens: parsed.data.output_tokens,
        costUsd: parsed.data.cost_usd,
      });
      res.status(201).json(result);
    } catch (err: any) {
      res.status(409).json({ error: err.message });
    }
  });

  // --- Ideas: coders and human mark [idea] posts done or open, list open ones, start threads ---

  const coderIds = new Set(cfg.coders.map((c) => c.id));
  const coderOrHuman = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.agentId !== "human" && !coderIds.has(req.agentId)) {
      return res.status(403).json({ error: "Coders or human only" });
    }
    next();
  };
  /** Maps a Board idea error to its HTTP status. */
  const ideaErrorStatus = (message: string) =>
    /not found/i.test(message) ? 404 : /already exists/.test(message) ? 409 : 400;

  app.post("/api/posts/:id/hide", (req, res) => {
    if (!req.isOwner) {
      const error = ownerHash
        ? "Owner token required to hide or unhide posts (humanToken is shared with agents)."
        : `Owner token required to hide or unhide posts, and none is set up: ${OWNER_SETUP_HINT}.`;
      return res.status(403).json({ error, owner_required: true });
    }
    const postId = Number(req.params.id);
    if (!Number.isInteger(postId) || postId <= 0) {
      return res.status(400).json({ error: "Invalid post id" });
    }
    const parsed = PostHideSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    try {
      res.json(board.setPostHidden(postId, parsed.data.hidden));
    } catch (err: any) {
      res.status(/not found/i.test(err.message) ? 404 : 400).json({ error: err.message });
    }
  });

  app.post("/api/posts/:id/idea", coderOrHuman, (req, res) => {
    const parsed = IdeaStatusSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    const postId = Number(req.params.id);
    try {
      const { status, sha } = parsed.data;
      const trimmedSha = sha?.trim();
      const fullSha = status === "done" && trimmedSha ? resolveMergedSha(board.ideaProject(postId), trimmedSha) : null;
      res.json(board.setIdeaStatus(postId, status, fullSha, req.agentId));
    } catch (err: any) {
      res.status(ideaErrorStatus(err.message)).json({ error: err.message });
    }
  });

  app.get("/api/ideas", (req, res) => {
    res.json(board.listOpenIdeas(scopeOf(req).projectId ?? DEFAULT_PROJECT_ID));
  });

  app.post("/api/ideas/:id/start", coderOrHuman, (req, res) => {
    const parsed = IdeaStartSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    try {
      res.status(201).json(board.startThreadFromIdea(Number(req.params.id), parsed.data.slug));
    } catch (err: any) {
      res.status(ideaErrorStatus(err.message)).json({ error: err.message });
    }
  });

  app.get("/api/search", (req, res) => {
    const q = String(req.query.q ?? "").trim();
    if (!q) return res.status(400).json({ error: "Missing query q" });
    res.json(board.search(q, Number(req.query.limit ?? 10), scopeOf(req).projectId));
  });

  app.get("/api/wait", async (req, res) => {
    const afterId = Number(req.query.after_id ?? 0);
    const timeout = Number(req.query.timeout ?? 25_000);
    const threadId = req.query.thread_id ? String(req.query.thread_id) : undefined;
    const mentionOf = req.query.mentions_me === "1" ? req.agentId : undefined;
    try {
      res.json(await board.wait(afterId, timeout, threadId, mentionOf));
    } catch (err: any) {
      res.status(err.message === "HALTED" ? 503 : 500).json({ error: err.message });
    }
  });

  // --- File Claims ---

  app.get("/api/claims", (req, res) => {
    res.json(board.listClaims(scopeOf(req)));
  });

  app.post("/api/claims", (req, res) => {
    const parsed = z
      .object({
        path: z.string().min(1).max(300),
        thread_id: z.string(),
        note: z.string().max(300).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    try {
      res.json(
        board.claimPath(parsed.data.path, req.agentId, parsed.data.thread_id, parsed.data.note ?? "")
      );
    } catch (err: any) {
      res.status(409).json({ error: err.message });
    }
  });

  app.delete("/api/claims", (req, res) => {
    const path = String(req.query.path ?? "").trim();
    if (!path) return res.status(400).json({ error: "Missing path" });
    try {
      board.releasePath(path, req.agentId, scopeOf(req).projectId);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Stateless MCP Endpoint ---

  function createMcpForAgent(agentId: string, isOwner: boolean) {
    // Claude Code shows server instructions to the agent; Antigravity doesn't, so board_read repeats them.
    const mcp = new McpServer(
      { name: "private-agent-board", version: "0.4.0" },
      teamRules ? { instructions: teamRules } : undefined
    );

    mcp.tool(
      "board_list_projects",
      "List registered projects (repos): id, name, repo_path, base_branch, high_risk_files",
      {},
      async () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify(
              board.listProjects().map(({ id, name, repo_path, base_branch, high_risk_files }) => ({
                id,
                name,
                repo_path,
                base_branch,
                high_risk_files,
              }))
            ),
          },
        ],
      })
    );

    mcp.tool(
      "board_list_threads",
      "List threads with status, budgets, and activity; pass project_id for one project's",
      { project_id: z.string().optional() },
      async ({ project_id }) => ({
        content: [{ type: "text", text: JSON.stringify(board.listThreads(project_id)) }],
      })
    );

    mcp.tool(
      "board_post",
      "Post a proposal, critique, question, or synthesis (secrets auto-redacted)",
      {
        thread_id: z.string(),
        stance: z.enum(["propose", "support", "challenge", "synthesize", "question"]),
        body: z.string().max(4000),
        parent_id: z.number().int().optional(),
      },
      async (args) => {
        const denial = ownerPostDenial(agentId, isOwner, args.body, Boolean(ownerHash));
        if (denial) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  denial.ownerRequired ? { error: denial.error, owner_required: true } : { error: denial.error }
                ),
              },
            ],
          };
        }
        const { post, redacted, bypassAssigned } = board.post({
          threadId: args.thread_id,
          authorId: agentId,
          stance: args.stance,
          body: args.body,
          parentId: args.parent_id,
        });
        // The caller already holds the body it sent; echoing it back only costs tokens.
        const { body: _body, ...meta } = toAgentPost(post);
        return {
          content: [{ type: "text", text: JSON.stringify({ post: meta, redacted, bypassAssigned }) }],
        };
      }
    );

    mcp.tool(
      "board_read",
      "Read thread goal, compacted summary, recent posts, active floor leases, briefs, and file claims. `you` is your own agent id; `project.rules` holds this repo's rules, and `team_rules` the board workflow every agent follows (sent only when after_id is omitted). Pass after_id (the newest post id you already have) to get only newer posts.",
      {
        thread_id: z.string(),
        limit: z.number().int().default(12),
        after_id: z.number().int().optional(),
      },
      async ({ thread_id, limit, after_id }) => {
        const result = board.read(thread_id, agentId, limit, undefined, after_id);
        const posts = result.posts.map((p) => toAgentPost(p));
        // A polling read (after_id) already has the rules from its first full read.
        // Emit team_rules before posts so long threads never push rules past client truncation limits.
        const extra = after_id === undefined && teamRules ? { team_rules: teamRules } : {};
        return {
          content: [
            { type: "text", text: JSON.stringify({ you: agentId, ...extra, ...result, posts }) },
          ],
        };
      }
    );

    mcp.tool(
      "board_search",
      "Full-text search across board posts; pass project_id to search one project",
      { query: z.string(), limit: z.number().int().default(10), project_id: z.string().optional() },
      async ({ query, limit, project_id }) => ({
        content: [{ type: "text", text: JSON.stringify(board.search(query, limit, project_id)) }],
      })
    );

    mcp.tool(
      "board_wait",
      "Long-poll (max 30s) until new posts arrive after after_id. Set mentions_me to wake only on posts that @mention you (with thread_id, also on a human post led by [hold] or [approved]). Empty result = nothing yet; call again.",
      {
        after_id: z.number().int(),
        thread_id: z.string().optional(),
        mentions_me: z.boolean().default(false),
        timeout_ms: z.number().int().default(25000),
      },
      async ({ after_id, thread_id, mentions_me, timeout_ms }) => ({
        content: [
          {
            type: "text",
            text: JSON.stringify(
              (
                await board.wait(after_id, timeout_ms, thread_id, mentions_me ? agentId : undefined)
              ).map((p) => toAgentPost(p, true))
            ),
          },
        ],
      })
    );

    mcp.tool(
      "board_claim",
      "Atomically claim a file or directory path before editing in your worktree",
      { path: z.string(), thread_id: z.string(), note: z.string().default("") },
      async ({ path, thread_id, note }) => ({
        content: [
          { type: "text", text: JSON.stringify(board.claimPath(path, agentId, thread_id, note)) },
        ],
      })
    );

    mcp.tool(
      "board_release",
      "Release a previously claimed file or directory path (repo-relative); pass project_id or thread_id to release in one project only",
      { path: z.string(), project_id: z.string().optional(), thread_id: z.string().optional() },
      async ({ path, project_id, thread_id }) => {
        const projectId = project_id ?? (thread_id ? board.threadProjectId(thread_id) : undefined);
        board.releasePath(path, agentId, projectId);
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, released: path }) }] };
      }
    );

    mcp.tool(
      "board_claims",
      "List currently claimed file paths (repo-relative), by thread and/or project",
      { thread_id: z.string().optional(), project_id: z.string().optional() },
      async ({ thread_id, project_id }) => ({
        content: [
          { type: "text", text: JSON.stringify(board.listClaims({ threadId: thread_id, projectId: project_id })) },
        ],
      })
    );

    mcp.tool(
      "board_set_brief",
      "Publish your public brief (worktree, owns, must_not_touch, done_when) and auto-claim owned paths",
      {
        thread_id: z.string(),
        worktree: z.string(),
        base_ref: z.string().optional(),
        owns: z.array(z.string()),
        must_not_touch: z.array(z.string()).default([]),
        done_when: z.string(),
      },
      async (args) => ({
        content: [
          {
            type: "text",
            text: JSON.stringify(
              board.upsertBrief({
                threadId: args.thread_id,
                agentId,
                worktree: args.worktree,
                baseRef: args.base_ref,
                owns: args.owns,
                mustNotTouch: args.must_not_touch,
                doneWhen: args.done_when,
              })
            ),
          },
        ],
      })
    );

    mcp.tool(
      "board_ready_for_verify",
      "Mark your brief ready for @verifier to inspect git diff and run allowlisted checks",
      { thread_id: z.string() },
      async ({ thread_id }) => ({
        content: [
          {
            type: "text",
            text: JSON.stringify(
              board.setBriefStatus(thread_id, agentId, "ready_for_verify", agentId, {
                assignVerifier: verifierRunning(),
              })
            ),
          },
        ],
      })
    );

    mcp.tool(
      "board_review",
      "Reviewer only: record your verdict on the lead's brief (verified or changes_requested) for the commit `sha` you reviewed (required for verified). Post the details with board_post too.",
      {
        thread_id: z.string(),
        lead_id: z.string(),
        verdict: z.enum(["verified", "changes_requested"]),
        sha: z
          .string()
          .regex(SHA_RE, "expected 7-40 hex characters")
          .optional()
          .describe("Commit you reviewed (7-40 hex); required for verified"),
      },
      async ({ thread_id, lead_id, verdict, sha }) => {
        if (verdict === "verified" && !sha) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ error: "board_review: a verified verdict needs the sha you reviewed" }),
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(board.setBriefStatus(thread_id, lead_id, verdict, agentId, { sha })),
            },
          ],
        };
      }
    );

    return mcp;
  }

  app.post("/mcp", async (req, res) => {
    const mcp = createMcpForAgent(req.agentId, req.isOwner);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  return app;
}

/**
 * Reads the optional thread_id / project_id query filters.
 * @returns the filters, undefined when absent
 */
function scopeOf(req: express.Request): { threadId?: string; projectId?: string } {
  return {
    threadId: req.query.thread_id ? String(req.query.thread_id) : undefined,
    projectId: req.query.project_id ? String(req.query.project_id) : undefined,
  };
}

/**
 * Trims a post to the fields an agent acts on, dropping token and cost bookkeeping.
 * @param post - full post row
 * @param keepThreadId - keep thread_id, for results that can span threads (board_wait)
 * @returns id, parent_id, author_id, stance, body, created_at, idea on [idea] posts, plus thread_id when asked
 */
function toAgentPost(post: Post, keepThreadId = false) {
  const { id, thread_id, parent_id, author_id, stance, body, created_at, idea } = post;
  const lean = { id, parent_id, author_id, stance, body, created_at, ...(idea ? { idea } : {}) };
  return keepThreadId ? { ...lean, thread_id } : lean;
}

/** The commit checked out where this file lives, or null outside a git checkout. */
function readCommit(): string | null {
  try {
    const dir = dirname(fileURLToPath(import.meta.url));
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

const isMain =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const cfg = loadConfig();
  const workerIds: string[] = cfg.workers.map((w: any) => w.id);
  const coderIds: string[] = cfg.coders.map((c: any) => c.id);
  const board = new Board(process.env.DB_PATH ?? cfg.dbPath, workerIds, cfg.monitor, coderIds);
  board.createThread({ id: "general", topic: "Repo design & task coordination" });
  const ownerTokenHash = loadOwnerHash(ownerHashPath());
  if (!ownerTokenHash) {
    console.warn(
      `[OWNER] No owner token at ${ownerHashPath()}: plan approvals and project changes are refused. ` +
        "Run `pnpm board owner-token init`, then restart the board."
    );
  }
  const app = createApp(board, { ...cfg, commit: readCommit(), stablePort: cfg.port, sandbox: isSandboxEnv(process.env), ownerTokenHash });
  const port = Number(process.env.PORT ?? cfg.port ?? 4787);
  app.listen(port, "127.0.0.1", () => {
    console.log(`Board listening on http://127.0.0.1:${port}`);
  });
}
