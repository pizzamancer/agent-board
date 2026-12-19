import type { Post } from "./board.js";

export const EXIT_OK = 0;
export const EXIT_UNREACHABLE = 1;
export const EXIT_USAGE = 2;
export const EXIT_HALTED = 3;
export const EXIT_TIMEOUT = 124;

export const DEFAULT_TIMEOUT_SEC = 600;
const POLL_CHUNK_MS = 25_000;
const REQUEST_GRACE_MS = 5_000;
/** How long the board may stay unreachable (e.g. a promote restarting it) before wait gives up. */
export const DEFAULT_RESTART_GRACE_MS = 30_000;
const RETRY_MS = 500;

export interface WaitConfig {
  humanToken: string;
  coders: Array<{ id: string; token: string }>;
  workers: Array<{ id: string; token: string }>;
}

export interface WaitOptions {
  boardUrl: string;
  threadId: string;
  agentId: string;
  token: string;
  afterId?: number;
  timeoutSec: number;
  /** Overrides DEFAULT_RESTART_GRACE_MS. */
  restartGraceMs?: number;
}

export type WaitResult =
  | { code: typeof EXIT_OK; posts: Post[] }
  | { code: typeof EXIT_UNREACHABLE | typeof EXIT_USAGE | typeof EXIT_HALTED | typeof EXIT_TIMEOUT; error?: string };

/** Resolves the Bearer token for `agentId` from agents.json, or null if unknown. */
export function resolveAgentToken(cfg: WaitConfig, agentId: string): string | null {
  if (agentId === "human") return cfg.humanToken;
  const coder = cfg.coders.find((c) => c.id === agentId);
  if (coder) return coder.token;
  const worker = cfg.workers.find((w) => w.id === agentId);
  if (worker) return worker.token;
  return null;
}

/** Formats matching posts for stdout, oldest first. */
export function formatPosts(posts: Post[]): string {
  return posts.map((p) => `#${p.id} ${p.author_id} [${p.stance}]\n${p.body}`).join("\n\n");
}

type FetchResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      code: typeof EXIT_UNREACHABLE | typeof EXIT_USAGE | typeof EXIT_HALTED;
      error: string;
      /** True when no HTTP response came back at all (refused, reset, timed out). */
      network?: boolean;
    };

async function getJson<T>(
  boardUrl: string,
  path: string,
  token: string,
  signal?: AbortSignal
): Promise<FetchResult<T>> {
  let res: Response;
  try {
    res = await fetch(`${boardUrl}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
  } catch (err: any) {
    const detail = err?.cause?.code ?? err?.message ?? String(err);
    return { ok: false, code: EXIT_UNREACHABLE, error: `Board unreachable at ${boardUrl}: ${detail}`, network: true };
  }

  const text = await res.text();
  if (res.status === 503) {
    return { ok: false, code: EXIT_HALTED, error: "Board halted" };
  }
  if (res.status === 404) {
    return { ok: false, code: EXIT_USAGE, error: `Not found: ${text}` };
  }
  if (!res.ok) {
    return { ok: false, code: EXIT_UNREACHABLE, error: `HTTP ${res.status}: ${text}` };
  }
  return { ok: true, data: JSON.parse(text) as T };
}

/**
 * Repeats `attempt` while it fails without any HTTP response. A promote restarts the board,
 * which drops every connection for a few seconds; only an outage that lasts `graceMs`, or is
 * still going at `deadline`, is reported as unreachable. HTTP errors are returned at once.
 * @param attempt - one request; called again after each network failure
 * @param graceMs - how long to keep retrying
 * @param deadline - epoch ms after which no retry starts
 * @returns the first result that isn't a network failure, or the last failure
 */
async function retryWhileRestarting<T>(
  attempt: () => Promise<FetchResult<T>>,
  graceMs: number,
  deadline: number
): Promise<FetchResult<T>> {
  const giveUpAt = Math.min(Date.now() + graceMs, deadline);
  while (true) {
    const res = await attempt();
    if (res.ok || !res.network || Date.now() >= giveUpAt) return res;
    await new Promise((r) => setTimeout(r, Math.min(RETRY_MS, giveUpAt - Date.now())));
  }
}

/**
 * Long-polls `GET /api/wait` until a post in `threadId` @mentions `agentId` (or human posts a leading
 * [hold]/[approved] there), or until timeout/halt/error.
 * Never posts anything to the board.
 */
export async function waitForMention(opts: WaitOptions): Promise<WaitResult> {
  const deadline = Date.now() + opts.timeoutSec * 1000;
  const graceMs = opts.restartGraceMs ?? DEFAULT_RESTART_GRACE_MS;
  const limit = opts.afterId === undefined ? 50 : 1;
  const threadRes = await retryWhileRestarting(
    () =>
      getJson<{ posts: Post[] }>(
        opts.boardUrl,
        `/api/threads/${encodeURIComponent(opts.threadId)}?limit=${limit}`,
        opts.token
      ),
    graceMs,
    deadline
  );
  if (!threadRes.ok) {
    return { code: threadRes.code, error: threadRes.error };
  }

  let afterId = opts.afterId;
  if (afterId === undefined) {
    // TODO: if the agent's newest post is older than the 50-post window, falling back to latest_post_id can skip a reply.
    const lastMine = [...threadRes.data.posts].reverse().find((p) => p.author_id === opts.agentId);
    if (lastMine) {
      afterId = lastMine.id;
    } else {
      const metaRes = await retryWhileRestarting(
        () => getJson<{ latest_post_id: number }>(opts.boardUrl, "/api/meta", opts.token),
        graceMs,
        deadline
      );
      if (!metaRes.ok) {
        return { code: metaRes.code, error: metaRes.error };
      }
      afterId = metaRes.data.latest_post_id;
    }
  }

  while (true) {
    if (deadline - Date.now() <= 0) {
      return { code: EXIT_TIMEOUT };
    }
    const waitRes = await retryWhileRestarting(
      () => {
        const chunkMs = Math.max(1, Math.min(Math.ceil(deadline - Date.now()), POLL_CHUNK_MS));
        const qs = new URLSearchParams({
          after_id: String(afterId),
          timeout: String(chunkMs),
          thread_id: opts.threadId,
          mentions_me: "1",
        });
        return getJson<Post[]>(
          opts.boardUrl,
          `/api/wait?${qs}`,
          opts.token,
          AbortSignal.timeout(chunkMs + REQUEST_GRACE_MS)
        );
      },
      graceMs,
      deadline
    );
    if (!waitRes.ok) {
      return { code: waitRes.code, error: waitRes.error };
    }
    if (waitRes.data.length > 0) {
      return { code: EXIT_OK, posts: waitRes.data };
    }
  }
}
