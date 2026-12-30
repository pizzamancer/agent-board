import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const UI_PATH = fileURLToPath(new URL("../src/ui.html", import.meta.url));
const UI_HTML = readFileSync(UI_PATH, "utf8");

interface MockPost {
  id: number;
  author_id: string;
  stance: string;
  body: string;
  created_at?: number | null;
  model?: string;
  cost_usd?: number;
  hidden_at?: number | null;
  idea?: { status: string; sha: string | null };
}

interface MockMeta {
  halted: boolean;
  latest_post_id: number;
  has_verifier: boolean;
  verifier_active?: boolean;
  compactor_active?: boolean;
  workers: Array<{ id: string; active?: boolean }>;
  coders?: string[];
  commit?: string | null;
  platform?: string;
  stable_port?: number;
  sandbox?: boolean;
}

interface MockProject {
  id: string;
  name: string;
  repo_path: string;
  base_branch: string;
  high_risk_files: string[];
  rules?: string;
  open_count?: number;
  done_count?: number;
  closed_count?: number;
}

interface MockThread {
  id: string;
  topic: string;
  constraints?: string;
  status: string;
  post_count: number;
  max_posts: number;
  total_usd: number;
  auto_turns: number;
  max_auto_turns: number;
  max_usd: number;
  summary?: string;
  active_leases?: number;
  project_id?: string;
}

class MockElement {
  id: string;
  tagName: string;
  innerHTML = "";
  textContent = "";
  className = "";
  value = "";
  title = "";
  hidden = false;
  disabled = false;
  checked = false;
  open = false;
  returnValue = "";
  scrollTop = 0;
  clientHeight = 400;
  onclick: (() => void) | null = null;
  onsubmit: ((e: unknown) => void) | null = null;
  onkeydown: ((e: unknown) => void) | null = null;
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Array<(ev?: unknown) => void>>();
  private postHeight = 100;

  constructor(id = "", tagName = "DIV") {
    this.id = id;
    this.tagName = tagName;
  }

  addEventListener(type: string, fn: (ev?: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(ev: { type: string; preventDefault?: () => void }) {
    for (const fn of this.listeners.get(ev.type) ?? []) fn(ev);
    if (ev.type === "submit" && this.onsubmit) this.onsubmit(ev);
    if (ev.type === "click" && this.onclick) this.onclick();
  }

  setAttribute(name: string, val: string) {
    this.attrs.set(name, String(val));
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
  }

  inert = false;

  focus() {}

  showModal() {
    this.open = true;
  }

  close(val?: string) {
    if (val !== undefined) this.returnValue = val;
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent({ type: "close" });
  }

  reset() {}

  getBoundingClientRect() {
    return { top: 0, bottom: this.clientHeight, height: this.clientHeight };
  }

  /**
   * Parses rendered `.post` elements with `data-id="..."` from `innerHTML` so scroll-anchoring
   * tests can simulate a sliding-window list where each post has a deterministic vertical box.
   */
  private parsePostNodes(scrollTop: number) {
    const ids = [...this.innerHTML.matchAll(/class="post[^"]*"[^>]*data-id="(\d+)"/g)].map(
      (m) => m[1]
    );
    return ids.map((id, idx) => {
      const top = idx * this.postHeight - scrollTop;
      const bottom = top + this.postHeight;
      return {
        getAttribute: (name: string) => (name === "data-id" ? id : null),
        getBoundingClientRect: () => ({ top, bottom, height: this.postHeight }),
      };
    });
  }

  querySelectorAll(selector: string) {
    if (selector === ".post") {
      return this.parsePostNodes(this.scrollTop);
    }
    return [];
  }

  querySelector(selector: string) {
    const m = selector.match(/^\.post\[data-id="(\d+)"\]$/);
    if (m) {
      return this.parsePostNodes(this.scrollTop).find((n) => n.getAttribute("data-id") === m[1]) ?? null;
    }
    return null;
  }
}

class MockEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  url: string;
  readyState = MockEventSource.CONNECTING;
  private listeners = new Map<string, Array<(ev?: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, fn: (ev?: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  emit(type: string, ev?: unknown) {
    if (type === "open") this.readyState = MockEventSource.OPEN;
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  close() {
    this.readyState = MockEventSource.CLOSED;
  }
}

interface SandboxOptions {
  port?: string;
  meta?: MockMeta;
  projects?: MockProject[];
  threads?: MockThread[];
  postsByThread?: Record<string, MockPost[]>;
  claimsByProject?: Record<string, Array<{ path: string; agent_id: string; thread_id?: string; note?: string }>>;
  briefsByThread?: Record<string, Array<{ agent_id: string; worktree: string; status: string; done_when: string; owns: string[]; must_not_touch: string[] }>>;
  inspectByPath?: Record<string, any>;
  listByDir?: Record<string, any>;
  statusByProject?: Record<string, any>;
  setupResponse?: any;
  localStorageData?: Record<string, string>;
  confirmResult?: boolean;
  /** When set, an [approved] post without this bearer token gets 403 owner_required. */
  ownerToken?: string;
  /** What prompt() returns; null mimics Cancel. */
  promptResult?: string | null;
  /** When set, any request without this bearer token gets 401, as a board with a random human token. Read per request. */
  humanToken?: string;
  /** When set, POST /api/posts/:id/idea returns 400 with this error. */
  ideaError?: string;
  /** When true, window.matchMedia("(max-width: 768px)") reports matches: true. */
  mobile?: boolean;
}

/** Extracts inline `<script>` from ui.html and runs it inside a thin `node:vm` mock DOM. */
function mountUi(opts: SandboxOptions = {}) {
  const match = UI_HTML.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, "ui.html must contain an inline <script>");

  const elements = new Map<string, MockElement>();
  const mainEl = new MockElement("main", "MAIN");
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new MockElement(id);
      elements.set(id, el);
    }
    return el;
  };

  // Wire `#posts` scroll calculations to `<main>`'s scrollTop so `querySelectorAll(".post")`
  // reflects the current viewport scroll position of `<main>`.
  const postsEl = getEl("posts");
  Object.defineProperty(postsEl, "scrollTop", {
    get: () => mainEl.scrollTop,
    set: (v: number) => {
      mainEl.scrollTop = v;
    },
  });

  const storage = new Map<string, string>(
    Object.entries(opts.localStorageData ?? { board_token: "dev-human" })
  );

  const state = {
    meta: opts.meta ?? {
      halted: false,
      latest_post_id: 1,
      has_verifier: false,
      workers: [],
      commit: "abc1234deadbeef",
    },
    projects: opts.projects ?? null,
    threads: opts.threads ?? [
      {
        id: "t1",
        topic: "Test thread",
        constraints: "",
        status: "open",
        post_count: 1,
        max_posts: 80,
        total_usd: 0,
        auto_turns: 0,
        max_auto_turns: 6,
        max_usd: 0.6,
      },
    ],
    postsByThread: opts.postsByThread ?? {
      t1: [
        {
          id: 1,
          author_id: "human",
          stance: "question",
          body: "[plan] First post",
          created_at: 1796044235,
        },
      ],
    },
    claimsByProject: opts.claimsByProject ?? {},
    briefsByThread: opts.briefsByThread ?? {},
    inspectByPath: opts.inspectByPath ?? {},
    listByDir: opts.listByDir ?? {},
    statusByProject: opts.statusByProject ?? {},
    setupResponse: opts.setupResponse ?? { guard: "installed", boardMd: "created", mcpJson: "skipped", excluded: [], notices: [] },
    fetchCalls: [] as string[],
    prompts: [] as string[],
    authHeaders: [] as string[],
    postRequests: [] as Array<{ path: string; method: string; body: any }>,
    confirms: [] as string[],
    confirmResult: opts.confirmResult ?? true,
    storage,
    reloads: 0,
  };

  const eventSources: MockEventSource[] = [];
  class TrackedEventSource extends MockEventSource {
    constructor(url: string) {
      super(url);
      eventSources.push(this);
    }
  }

  const intervalFns: Array<() => void> = [];

  const fetchMock = async (path: string, opt?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    state.fetchCalls.push(path);
    if (opts.humanToken && opt?.headers?.Authorization !== `Bearer ${opts.humanToken}`) {
      return { ok: false, status: 401, json: async () => ({ error: "Unauthorized" }), text: async () => '{"error":"Unauthorized"}' };
    }
    const method = opt?.method ?? "GET";
    if (method === "POST" || method === "PATCH" || method === "DELETE") {
      const parsedBody = opt?.body ? JSON.parse(opt.body) : null;
      const auth = opt?.headers?.Authorization ?? "";
      state.authHeaders.push(auth);
      if (opts.ownerToken && /\[approved\]/i.test(parsedBody?.body ?? "") && auth !== `Bearer ${opts.ownerToken}`) {
        const err = JSON.stringify({ error: "Owner token required", owner_required: true });
        return { ok: false, status: 403, json: async () => JSON.parse(err), text: async () => err };
      }
      state.postRequests.push({ path, method, body: parsedBody });
      if (method === "POST" && path === "/api/posts" && parsedBody?.thread_id) {
        const list = state.postsByThread[parsedBody.thread_id] ?? [];
        const nextId = list.reduce((m, p) => Math.max(m, p.id), 0) + 1;
        const created: MockPost = {
          id: nextId,
          author_id: "human",
          stance: parsedBody.stance,
          body: parsedBody.body,
          created_at: Math.floor(Date.now() / 1000),
        };
        list.push(created);
        state.postsByThread[parsedBody.thread_id] = list;
        const t = state.threads.find((th) => th.id === parsedBody.thread_id);
        if (t) t.post_count = list.length;
        return {
          ok: true,
          status: 201,
          json: async () => ({ post: created }),
          text: async () => JSON.stringify({ post: created }),
        };
      }
      if (method === "POST" && path === "/api/threads" && parsedBody?.id) {
        const created: MockThread = {
          id: parsedBody.id,
          topic: parsedBody.topic,
          constraints: parsedBody.constraints ?? "",
          status: "open",
          post_count: 0,
          max_posts: 80,
          total_usd: 0,
          auto_turns: 0,
          max_auto_turns: parsedBody.max_auto_turns ?? 6,
          max_usd: 0.6,
          project_id: parsedBody.project_id,
        };
        state.threads.push(created);
        state.postsByThread[created.id] = state.postsByThread[created.id] ?? [];
        return {
          ok: true,
          status: 201,
          json: async () => created,
          text: async () => JSON.stringify(created),
        };
      }
      if (method === "POST" && /^\/api\/threads\/[^/]+\/(close|reopen)$/.test(path)) {
        const [, , , id, action] = path.split("/");
        const t = state.threads.find((th) => th.id === id);
        if (t) t.status = action === "close" ? "closed" : "open";
        return { ok: true, status: 200, json: async () => t ?? {}, text: async () => JSON.stringify(t ?? {}) };
      }
      if (method === "POST" && /^\/api\/posts\/\d+\/hide$/.test(path)) {
        const postId = Number(path.split("/")[3]);
        for (const [tid, list] of Object.entries(state.postsByThread)) {
          const p = list.find((item) => item.id === postId);
          if (p) {
            p.hidden_at = parsedBody?.hidden ? 1700000200 : null;
            const payload = { id: postId, thread_id: tid, hidden: Boolean(parsedBody?.hidden), hidden_at: p.hidden_at };
            return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
          }
        }
        return { ok: false, status: 404, json: async () => ({ error: "Not found" }), text: async () => '{"error":"Not found"}' };
      }
      if (method === "POST" && /^\/api\/posts\/\d+\/idea$/.test(path)) {
        if (opts.ideaError) {
          const payload = { error: opts.ideaError };
          return { ok: false, status: 400, json: async () => payload, text: async () => JSON.stringify(payload) };
        }
        const postId = Number(path.split("/")[3]);
        for (const list of Object.values(state.postsByThread)) {
          const p = list.find((item) => item.id === postId);
          if (p) {
            p.idea = {
              status: parsedBody?.status === "done" ? "done" : "open",
              sha: parsedBody?.status === "done" ? (parsedBody?.sha || null) : null,
            };
            const payload = { post_id: postId, status: p.idea.status, sha: p.idea.sha };
            return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
          }
        }
        return { ok: false, status: 404, json: async () => ({ error: "Not found" }), text: async () => '{"error":"Not found"}' };
      }
      if (method === "POST" && path === "/api/projects") {
        const proj: MockProject = {
          id: parsedBody.id,
          name: parsedBody.name || parsedBody.id,
          repo_path: parsedBody.repo_path,
          base_branch: parsedBody.base_branch || "main",
          high_risk_files: parsedBody.high_risk_files || ["BOARD.md"],
          open_count: 1,
          closed_count: 0,
        };
        if (state.projects) state.projects.push(proj);
        const genId = `${proj.id}-general`;
        state.threads.push({
          id: genId,
          topic: `${proj.name}: general`,
          status: "open",
          post_count: 0,
          max_posts: 80,
          total_usd: 0,
          auto_turns: 0,
          max_auto_turns: 6,
          max_usd: 0.6,
          project_id: proj.id,
        });
        state.postsByThread[genId] = [];
        return {
          ok: true,
          status: 201,
          json: async () => ({ project: proj, general_thread_id: genId, setup: state.setupResponse }),
          text: async () => JSON.stringify({ project: proj, general_thread_id: genId, setup: state.setupResponse }),
        };
      }
      if (method === "PATCH" && path.startsWith("/api/projects/")) {
        const id = decodeURIComponent(path.slice("/api/projects/".length));
        const proj = state.projects?.find((p) => p.id === id);
        if (proj) Object.assign(proj, parsedBody);
        return { ok: true, status: 200, json: async () => proj ?? {}, text: async () => JSON.stringify(proj ?? {}) };
      }
      if (method === "DELETE" && path.startsWith("/api/projects/")) {
        const id = decodeURIComponent(path.slice("/api/projects/".length));
        if (state.projects) state.projects = state.projects.filter((p) => p.id !== id);
        state.threads = state.threads.filter((t) => (t.project_id ?? "agent-board") !== id);
        return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{"ok":true}' };
      }
      if (method === "POST" && /^\/api\/projects\/[^/]+\/setup$/.test(path)) {
        return {
          ok: true,
          status: 200,
          json: async () => state.setupResponse,
          text: async () => JSON.stringify(state.setupResponse),
        };
      }
    }
    let data: unknown = {};
    if (path === "/api/meta") {
      data = state.meta;
    } else if (path === "/api/projects") {
      data = state.projects ?? {};
    } else if (/^\/api\/projects\/[^/]+\/status$/.test(path)) {
      const id = decodeURIComponent(path.split("/")[3]);
      data = state.statusByProject[id] ?? { exists: true, isGitRepo: true, guard: "missing", boardMd: "missing", mcpJson: "missing" };
    } else if (path.startsWith("/api/fs/inspect?")) {
      const q = new URLSearchParams(path.split("?")[1]).get("path") ?? "";
      data = state.inspectByPath[q] ?? { exists: false, isGitRepo: false, error: `Not a folder: ${q}` };
    } else if (path.startsWith("/api/fs/list")) {
      const q = path.includes("?") ? new URLSearchParams(path.split("?")[1]).get("dir") ?? "" : "";
      data = state.listByDir[q] ?? { current: q || "/tmp", parent: null, entries: [] };
    } else if (path.startsWith("/api/claims")) {
      const pid = path.includes("?") ? new URLSearchParams(path.split("?")[1]).get("project_id") ?? "" : "";
      data = pid && state.claimsByProject[pid] ? state.claimsByProject[pid] : {};
    } else if (path === "/api/threads") {
      data = state.threads;
    } else if (path.startsWith("/api/threads/")) {
      const id = path.slice("/api/threads/".length).split("?")[0];
      const thread = state.threads.find((t) => t.id === id) ?? (opts.projects ? undefined : state.threads[0]);
      if (!thread) {
        return { ok: false, status: 404, json: async () => ({ error: "Thread not found" }), text: async () => '{"error":"Thread not found"}' };
      }
      const posts = state.postsByThread[id] ?? [];
      const proj = state.projects?.find((p) => p.id === (thread.project_id ?? "agent-board"));
      data = {
        thread,
        project: proj,
        posts,
        totals: { post_count: posts.length, total_usd: thread.total_usd ?? 0 },
        leases: [],
        claims: [],
        briefs: state.briefsByThread[id] ?? [],
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => data,
      text: async () => JSON.stringify(data),
    };
  };

  const bodyClasses = new Set<string>();
  const bodyEl = new MockElement("body", "BODY") as MockElement & {
    classList: {
      add: (c: string) => void;
      remove: (c: string) => void;
      toggle: (c: string, force?: boolean) => boolean;
      contains: (c: string) => boolean;
    };
  };
  bodyEl.classList = {
    add: (c: string) => { bodyClasses.add(c); },
    remove: (c: string) => { bodyClasses.delete(c); },
    toggle: (c: string, force?: boolean) => {
      const next = force === undefined ? !bodyClasses.has(c) : Boolean(force);
      if (next) bodyClasses.add(c);
      else bodyClasses.delete(c);
      return next;
    },
    contains: (c: string) => bodyClasses.has(c),
  };

  const windowObj: Record<string, unknown> = {
    addEventListener: () => {},
    matchMedia: (query: string) => ({
      matches: Boolean(opts.mobile && query.includes("max-width: 768px")),
      media: query,
      addEventListener: () => {},
    }),
  };

  const sandbox: Record<string, unknown> = {
    window: windowObj,
    document: {
      body: bodyEl,
      getElementById: getEl,
      querySelector: (sel: string) => (sel === "main" ? mainEl : null),
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: () => ({}),
    },
    location: {
      port: opts.port ?? "4787",
      reload: () => {
        state.reloads += 1;
      },
    },
    localStorage: {
      getItem: (k: string) => (opts.localStorageData ? (storage.get(k) ?? null) : "dev-human"),
      setItem: (k: string, v: string) => {
        storage.set(k, String(v));
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
    EventSource: TrackedEventSource,
    fetch: fetchMock,
    setInterval: (fn: () => void) => {
      intervalFns.push(fn);
      return intervalFns.length;
    },
    setTimeout: (fn: () => void) => {
      fn();
      return 1;
    },
    clearTimeout: () => {},
    alert: () => {},
    prompt: (msg: string) => {
      state.prompts.push(msg);
      return opts.promptResult === undefined ? "" : opts.promptResult;
    },
    confirm: (msg: string) => {
      state.confirms.push(msg);
      return state.confirmResult;
    },
    Date,
    Number,
    Math,
    String,
    Array,
    Object,
    JSON,
    Promise,
    Set,
    Map,
    URLSearchParams,
    encodeURIComponent,
  };

  vm.runInNewContext(match[1], sandbox);

  const flush = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  return {
    ui: windowObj.__boardUI as Record<string, (...args: any[]) => any>,
    window: windowObj,
    elements,
    bodyEl,
    getEl,
    mainEl,
    postsEl,
    eventSources,
    intervalFns,
    state,
    flush,
  };
}

test("HTML markup includes required status chrome elements", () => {
  assert.match(UI_HTML, /id="statusBar"/);
  assert.match(UI_HTML, /id="envBadge"/);
  assert.match(UI_HTML, /id="commitBadge"/);
  assert.match(UI_HTML, /id="sseStatus"/);
  assert.match(UI_HTML, /id="sseLabel"/);
});

test("pure helper envBadge: STABLE on 4787 vs DEV on other or empty port", () => {
  const { ui } = mountUi();
  assert.ok(ui, "window.__boardUI must be exposed");
  assert.equal(ui.envBadge("4787").env, "STABLE");
  assert.equal(ui.envBadge("4787").cls, "env-stable");

  assert.equal(ui.envBadge("4788").env, "DEV");
  assert.equal(ui.envBadge("4788").cls, "env-dev");
  assert.match(ui.envBadge("4788").label, /DEV.*4788/);

  assert.equal(ui.envBadge("").env, "DEV");
  assert.equal(ui.envBadge("").label, "DEV");
});

test("pure helper shortCommit: 7-char SHA, null fallback, and HTML escaping", async () => {
  const { ui, getEl, flush } = mountUi({
    port: "4788",
    meta: {
      halted: false,
      latest_post_id: 1,
      has_verifier: false,
      workers: [],
      commit: '<script>"bad"</script>',
    },
  });
  await flush();

  const fullCommit = ui.shortCommit("abcdef1234567890");
  assert.equal(fullCommit.short, "abcdef1");
  assert.equal(fullCommit.full, "abcdef1234567890");
  assert.equal(ui.shortCommit(null).short, "—");
  assert.equal(ui.shortCommit(null).full, "");
  assert.equal(ui.shortCommit("").short, "—");
  assert.equal(ui.shortCommit("").full, "");

  const commitEl = getEl("commitBadge");
  assert.ok(!commitEl.innerHTML.includes("<script>"), "commit badge must escape HTML");
  assert.ok(
    commitEl.textContent.includes("<script") || commitEl.innerHTML.includes("&lt;script"),
    "commit badge should render escaped commit text"
  );
});

test("pure helper fmtTime: formats epoch seconds and handles missing/invalid values", () => {
  const { ui } = mountUi();
  const baseMs = new Date(2026, 10, 30, 15, 0, 0).getTime(); // Nov 30, 2026 15:00 local
  const sameDaySec = Math.floor(new Date(2026, 10, 30, 9, 5, 0).getTime() / 1000);
  const otherDaySec = Math.floor(new Date(2026, 10, 28, 21, 30, 0).getTime() / 1000);

  const same = ui.fmtTime(sameDaySec, baseMs);
  assert.equal(same.text, "09:05");
  assert.equal(same.iso, new Date(sameDaySec * 1000).toISOString());

  const other = ui.fmtTime(otherDaySec, baseMs);
  assert.equal(other.text, "Nov 28, 21:30");
  assert.equal(other.iso, new Date(otherDaySec * 1000).toISOString());

  assert.equal(ui.fmtTime(null, baseMs).text, "");
  assert.equal(ui.fmtTime(0, baseMs).text, "");
  assert.equal(ui.fmtTime(undefined, baseMs).text, "");
  assert.equal(ui.fmtTime(NaN, baseMs).text, "");
});

test("pure helper tagPill: renders all supported tags, ignores unknown/mid-body tags, escapes XSS", () => {
  const { ui } = mountUi();
  const tags = [
    "plan",
    "verified",
    "changes_requested",
    "merged",
    "need_human",
    "hold",
    "idea",
    "ready_for_review",
    "progress",
    "approved",
    "cleaned",
  ];

  for (const tag of tags) {
    const res = ui.tagPill(`[${tag}] hello <b>world</b>`);
    assert.equal(res.tag, tag);
    assert.match(res.pillHtml, new RegExp(`class="tag-pill tag-${tag}"`));
    assert.ok(res.pillHtml.includes(`[${tag}]`));
    assert.equal(res.rest, " hello <b>world</b>");
  }

  // Unknown tag is not turned into a pill
  const unknown = ui.tagPill("[foo] bar");
  assert.equal(unknown.tag, null);
  assert.equal(unknown.pillHtml, "");
  assert.equal(unknown.rest, "[foo] bar");

  // Mid-body tag is not turned into a pill
  const mid = ui.tagPill("see [plan] below");
  assert.equal(mid.tag, null);
  assert.equal(mid.pillHtml, "");
  assert.equal(mid.rest, "see [plan] below");
});

test("DOM integration: renders STABLE/DEV badge, commit, post <time>, tag pills, and escapes XSS", async () => {
  const { getEl, flush } = mountUi({
    port: "4787",
    meta: {
      halted: false,
      latest_post_id: 2,
      has_verifier: false,
      workers: [],
      commit: "1234567890abcdef",
    },
    postsByThread: {
      t1: [
        {
          id: 1,
          author_id: "antigravity",
          stance: "propose",
          body: '[plan] <img src=x onerror=alert(1)>',
          created_at: 1796044235,
        },
        {
          id: 2,
          author_id: "human",
          stance: "question",
          body: "No timestamp or tag",
          created_at: 0,
        },
      ],
    },
  });
  await flush();

  assert.match(getEl("envBadge").className, /env-stable/);
  assert.equal(getEl("envBadge").textContent, "STABLE");
  assert.equal(getEl("commitBadge").textContent, "1234567");
  assert.equal(getEl("commitBadge").title, "1234567890abcdef");

  const postsHtml = getEl("posts").innerHTML;
  assert.match(postsHtml, /<time[^>]+datetime="[^"]+"/);
  assert.match(postsHtml, /class="tag-pill tag-plan">\[plan\]<\/span>/);
  assert.ok(!postsHtml.includes("<img src=x"), "post body must be HTML-escaped");
  assert.ok(postsHtml.includes("&lt;img src=x onerror=alert(1)&gt;"));
});

test("SSE status dot transitions and calls refreshAll() on reconnect after error", async () => {
  const { getEl, eventSources, state, flush } = mountUi();
  await flush();

  assert.equal(eventSources.length, 1);
  const es = eventSources[0];

  // Initial state before open: connecting
  assert.match(getEl("sseStatus").className, /sse-connecting/);

  // Initial open -> live (no extra refreshAll needed on first connect)
  const callsBeforeFirstOpen = state.fetchCalls.length;
  es.emit("open");
  await flush();
  assert.match(getEl("sseStatus").className, /sse-live/);
  assert.equal(state.fetchCalls.length, callsBeforeFirstOpen);

  // Error while CONNECTING -> reconnecting
  es.readyState = MockEventSource.CONNECTING;
  es.emit("error");
  assert.match(getEl("sseStatus").className, /sse-reconnecting/);

  // Reconnect open after error -> live + calls refreshAll() to catch missed events
  const callsBeforeReconnect = state.fetchCalls.length;
  es.emit("open");
  await flush();
  assert.match(getEl("sseStatus").className, /sse-live/);
  assert.ok(
    state.fetchCalls.length > callsBeforeReconnect,
    "reconnecting after an SSE error must call refreshAll()"
  );

  // Error while CLOSED -> disconnected
  es.readyState = MockEventSource.CLOSED;
  es.emit("error");
  assert.match(getEl("sseStatus").className, /sse-disconnected/);
});

test("scroll anchoring: sliding window (ids 1..50 -> 2..51) keeps visible post at same offset, thread switch resets to 0", async () => {
  const makePosts = (start: number, count: number): MockPost[] =>
    Array.from({ length: count }, (_, i) => ({
      id: start + i,
      author_id: "antigravity",
      stance: "propose",
      body: `Post ${start + i}`,
      created_at: 1796044000 + start + i,
    }));

  const { mainEl, postsEl, eventSources, state, window, flush } = mountUi({
    threads: [
      {
        id: "t1",
        topic: "Long thread",
        status: "open",
        post_count: 50,
        max_posts: 80,
        total_usd: 0,
        auto_turns: 0,
        max_auto_turns: 6,
        max_usd: 0.6,
      },
      {
        id: "t2",
        topic: "Second thread",
        status: "open",
        post_count: 1,
        max_posts: 80,
        total_usd: 0,
        auto_turns: 0,
        max_auto_turns: 6,
        max_usd: 0.6,
      },
    ],
    postsByThread: {
      t1: makePosts(1, 50),
      t2: makePosts(100, 3),
    },
  });
  await flush();

  // Scroll to mid-thread: each post is 100px tall, so scrollTop=1240 puts post #13 (idx 12, y=1200)
  // at viewport top = -40px (partially scrolled past top, bottom = +60px > 0).
  mainEl.scrollTop = 1240;
  const beforeAnchor = postsEl.querySelector('.post[data-id="13"]');
  assert.ok(beforeAnchor, "post #13 must exist before refresh");
  const offsetBefore = beforeAnchor.getBoundingClientRect().top;
  assert.equal(offsetBefore, -40);

  // New post arrives: sliding window shifts to ids 2..51 (post #1 dropped off top).
  state.postsByThread.t1 = makePosts(2, 50);
  eventSources[0].emit("post");
  await flush();

  // Post #13 is now at idx 11 (y=1100), so scrollTop must adjust from 1240 to 1140
  // to keep post #13 at the exact same viewport offset (-40).
  assert.equal(mainEl.scrollTop, 1140);
  const afterAnchor = postsEl.querySelector('.post[data-id="13"]');
  assert.ok(afterAnchor, "post #13 must still exist after sliding-window refresh");
  assert.equal(afterAnchor.getBoundingClientRect().top, offsetBefore);

  // Switching to another thread resets scrollTop to 0.
  (window.selectThread as (id: string) => void)("t2");
  await flush();
  assert.equal(mainEl.scrollTop, 0);
});

test("pure helper holdWindowState: active, expiry, risk tiers, roles, clears, and superseding plans", () => {
  const { ui } = mountUi();
  assert.equal(typeof ui.holdWindowState, "function");

  const t0 = 1_796_100_000;
  // Active low-risk hold window: lead = antigravity, reviewer = claude-code
  const activePosts: MockPost[] = [
    { id: 1, author_id: "antigravity", stance: "propose", body: "[plan] Risk: low\nDo X", created_at: t0 },
    { id: 2, author_id: "claude-code", stance: "support", body: "Looks good", created_at: t0 + 10 },
  ];
  const hw = ui.holdWindowState(activePosts, t0 + 100);
  assert.ok(hw, "hold window should be active");
  assert.equal(hw.lead, "antigravity");
  assert.equal(hw.planId, 1);
  assert.equal(hw.supportPostId, 2);
  assert.equal(hw.expiresAt, t0 + 10 + 300);
  assert.equal(hw.remainingSec, 210);

  // Expires at exactly +300s
  assert.equal(ui.holdWindowState(activePosts, t0 + 10 + 300), null);
  assert.equal(ui.holdWindowState(activePosts, t0 + 10 + 301), null);

  // Risk: high or missing Risk -> no hold window
  assert.equal(
    ui.holdWindowState(
      [
        { id: 1, author_id: "antigravity", stance: "propose", body: "[plan] Risk: high\nTouch server.ts", created_at: t0 },
        { id: 2, author_id: "claude-code", stance: "support", body: "Agreed", created_at: t0 + 10 },
      ],
      t0 + 20
    ),
    null
  );
  assert.equal(
    ui.holdWindowState(
      [
        { id: 1, author_id: "antigravity", stance: "propose", body: "[plan] Missing risk tier", created_at: t0 },
        { id: 2, author_id: "claude-code", stance: "support", body: "Agreed", created_at: t0 + 10 },
      ],
      t0 + 20
    ),
    null
  );

  // Reviewer raising risk tier to Risk: high -> no hold window
  assert.equal(
    ui.holdWindowState(
      [
        { id: 1, author_id: "antigravity", stance: "propose", body: "[plan] Risk: low\nDo X", created_at: t0 },
        { id: 2, author_id: "claude-code", stance: "support", body: "Raising to Risk: high", created_at: t0 + 10 },
      ],
      t0 + 20
    ),
    null
  );

  // Lead's own support or system/human support must NOT start the clock
  assert.equal(
    ui.holdWindowState(
      [
        { id: 1, author_id: "antigravity", stance: "propose", body: "[plan] Risk: low\nDo X", created_at: t0 },
        { id: 2, author_id: "antigravity", stance: "support", body: "Self support", created_at: t0 + 10 },
        { id: 3, author_id: "monitor", stance: "support", body: "System support", created_at: t0 + 15 },
        { id: 4, author_id: "human", stance: "support", body: "Human note", created_at: t0 + 20 },
      ],
      t0 + 30
    ),
    null
  );

  // Human [hold] clears hold window; mid-body "[hold]" and non-human [hold] do NOT clear it
  assert.ok(
    ui.holdWindowState(
      [...activePosts, { id: 3, author_id: "human", stance: "question", body: 'Should I click "[hold]"?', created_at: t0 + 30 }],
      t0 + 40
    ),
    'mid-body "[hold]" must not clear hold window'
  );
  assert.ok(
    ui.holdWindowState(
      [...activePosts, { id: 3, author_id: "claude-code", stance: "challenge", body: "[hold] @antigravity", created_at: t0 + 30 }],
      t0 + 40
    ),
    "non-human [hold] must not clear hold window"
  );
  assert.equal(
    ui.holdWindowState(
      [...activePosts, { id: 3, author_id: "human", stance: "challenge", body: "[hold] @antigravity", created_at: t0 + 30 }],
      t0 + 40
    ),
    null
  );

  // Human [approved] plan #1 clears hold window; [approved] plan #99 does NOT clear plan #1
  assert.ok(
    ui.holdWindowState(
      [...activePosts, { id: 3, author_id: "human", stance: "support", body: "[approved] plan #99", created_at: t0 + 30 }],
      t0 + 40
    ),
    "approval for another plan id must not clear current hold window"
  );
  assert.equal(
    ui.holdWindowState(
      [...activePosts, { id: 3, author_id: "human", stance: "support", body: "[approved] plan #1", created_at: t0 + 30 }],
      t0 + 40
    ),
    null
  );

  // Newer [plan] supersedes older plan's support; mid-body "[plan]" does not
  assert.equal(
    ui.holdWindowState(
      [...activePosts, { id: 3, author_id: "antigravity", stance: "propose", body: "[plan] Risk: low\nRevised", created_at: t0 + 50 }],
      t0 + 60
    ),
    null
  );
  assert.ok(
    ui.holdWindowState(
      [...activePosts, { id: 3, author_id: "antigravity", stance: "question", body: 'See "[plan]" above', created_at: t0 + 50 }],
      t0 + 60
    ),
    'mid-body "[plan]" must not supersede latest plan'
  );
});

test("pure helper threadNeedsHuman: 4a [need_human] and 4b Risk: high [plan], plus clearing and tag-position rules", () => {
  const { ui } = mountUi();
  assert.equal(typeof ui.threadNeedsHuman, "function");

  // 4a: [need_human] (including monitor turn-cap pause) -> needs human; any human post clears it
  const needHumanPosts: MockPost[] = [
    { id: 1, author_id: "monitor", stance: "synthesize", body: "[need_human] Agents have posted 6 times in a row since the owner's last post." },
  ];
  assert.equal(ui.threadNeedsHuman(needHumanPosts).needsHuman, true);
  assert.ok(ui.threadNeedsHuman(needHumanPosts).reasons.includes("need_human"));

  // Agent post after [need_human] must NOT clear it
  assert.equal(
    ui.threadNeedsHuman([
      ...needHumanPosts,
      { id: 2, author_id: "antigravity", stance: "question", body: "Still waiting on human" },
    ]).needsHuman,
    true
  );

  // Cleared by any subsequent human post
  assert.equal(
    ui.threadNeedsHuman([
      ...needHumanPosts,
      { id: 2, author_id: "human", stance: "question", body: "Continue please" },
    ]).needsHuman,
    false
  );

  // Mid-body "[need_human]" must NOT trigger
  assert.equal(
    ui.threadNeedsHuman([
      { id: 1, author_id: "antigravity", stance: "propose", body: 'If stuck, post "[need_human]" on the board.' },
    ]).needsHuman,
    false
  );

  // 4b: Risk: high [plan] -> needs human
  const highRiskPlan: MockPost[] = [
    { id: 10, author_id: "antigravity", stance: "propose", body: "[plan] Risk: high\nEdit server.ts" },
  ];
  assert.equal(ui.threadNeedsHuman(highRiskPlan).needsHuman, true);
  assert.ok(ui.threadNeedsHuman(highRiskPlan).reasons.includes("high_risk_plan"));

  // Non-approval human post does NOT clear 4b
  assert.equal(
    ui.threadNeedsHuman([
      ...highRiskPlan,
      { id: 11, author_id: "human", stance: "question", body: "Have you considered X?" },
    ]).needsHuman,
    true
  );

  // Approval naming an older plan (#9) must NOT clear plan #10
  assert.equal(
    ui.threadNeedsHuman([
      ...highRiskPlan,
      { id: 11, author_id: "human", stance: "support", body: "[approved] plan #9" },
    ]).needsHuman,
    true
  );

  // Approval naming plan #10 clears 4b
  assert.equal(
    ui.threadNeedsHuman([
      ...highRiskPlan,
      { id: 11, author_id: "human", stance: "support", body: "[approved] plan #10" },
    ]).needsHuman,
    false
  );

  // Bare [approved] clears the latest plan
  assert.equal(
    ui.threadNeedsHuman([
      ...highRiskPlan,
      { id: 11, author_id: "human", stance: "support", body: "[approved] looks good" },
    ]).needsHuman,
    false
  );

  // Reviewer raising a Risk: low [plan] to Risk: high also needs human [approved]
  const escalatedPlan: MockPost[] = [
    { id: 20, author_id: "antigravity", stance: "propose", body: "[plan] Risk: low\nTouch ui.html" },
    { id: 21, author_id: "claude-code", stance: "challenge", body: "Raising to Risk: high because it touches auth." },
  ];
  assert.equal(ui.threadNeedsHuman(escalatedPlan).needsHuman, true);
  assert.equal(
    ui.threadNeedsHuman([
      ...escalatedPlan,
      { id: 22, author_id: "human", stance: "support", body: "[approved] plan #20" },
    ]).needsHuman,
    false
  );

  // Risk: low [plan] without escalation -> does not need human
  assert.equal(
    ui.threadNeedsHuman([
      { id: 30, author_id: "antigravity", stance: "propose", body: "[plan] Risk: low\nSafe UI tweak" },
    ]).needsHuman,
    false
  );

  // Mid-body "[plan] Risk: high" must NOT trigger 4b
  assert.equal(
    ui.threadNeedsHuman([
      { id: 31, author_id: "antigravity", stance: "question", body: 'Example: "[plan] Risk: high" requires approval.' },
    ]).needsHuman,
    false
  );
});

test("DOM integration: Approve/Hold buttons, estimate countdown tick without re-rendering posts, and Needs Human sidebar filter", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const { getEl, postsEl, intervalFns, state, window, flush } = mountUi({
    threads: [
      {
        id: "t-hold",
        topic: "Low-risk hold window thread",
        status: "open",
        post_count: 2,
        max_posts: 80,
        total_usd: 0,
        auto_turns: 2,
        max_auto_turns: 6,
        max_usd: 0.6,
      },
      {
        id: "t-need",
        topic: "Thread needing human",
        status: "open",
        post_count: 1,
        max_posts: 80,
        total_usd: 0,
        auto_turns: 1,
        max_auto_turns: 6,
        max_usd: 0.6,
      },
      {
        id: "t-high",
        topic: "High-risk plan thread",
        status: "open",
        post_count: 1,
        max_posts: 80,
        total_usd: 0,
        auto_turns: 1,
        max_auto_turns: 6,
        max_usd: 0.6,
      },
    ],
    postsByThread: {
      "t-hold": [
        { id: 10, author_id: "antigravity", stance: "propose", body: "[plan] Risk: low\nAdd controls", created_at: nowSec - 120 },
        { id: 11, author_id: "claude-code", stance: "support", body: "Support", created_at: nowSec - 60 },
      ],
      "t-need": [
        { id: 20, author_id: "monitor", stance: "synthesize", body: "[need_human] Turn cap reached", created_at: nowSec - 30 },
      ],
      "t-high": [
        { id: 30, author_id: "claude-code", stance: "propose", body: "[plan] Risk: high\nEdit server.ts", created_at: nowSec - 20 },
      ],
    },
  });
  await flush();

  // 1. Approve button rendered on [plan] post #10 with disambiguated aria-label and plan author
  assert.match(postsEl.innerHTML, /data-plan-id="10"/);
  assert.match(postsEl.innerHTML, /aria-label="Approve plan #10"/);
  assert.match(postsEl.innerHTML, /approvePlan\(10, 'antigravity'/);

  // 2. Hold bar is visible with "estimate" label and Hold button for @antigravity
  const holdBar = getEl("holdBar");
  assert.equal(holdBar.hidden, false);
  assert.match(holdBar.innerHTML, /estimate/i);
  assert.match(holdBar.innerHTML, /holdPlan\('antigravity'/);

  // 3. 1s interval tick updates #holdCountdown without re-rendering #posts
  const postsHtmlBeforeTick = postsEl.innerHTML;
  for (const fn of intervalFns) fn();
  assert.equal(postsEl.innerHTML, postsHtmlBeforeTick, "1s countdown tick must not re-render #posts");

  // 4. Clicking Hold posts `[hold] @antigravity`
  await (window.holdPlan as (lead: string) => Promise<void>)("antigravity");
  await flush();
  const holdReq = state.postRequests.find((r) => r.path === "/api/posts" && r.body.body === "[hold] @antigravity");
  assert.ok(holdReq, "Hold button must post [hold] @antigravity");
  assert.equal(getEl("holdBar").hidden, true, "Hold bar hides once human posts [hold]");

  // 5. Needs Human sidebar filter: t-need and t-high match (count = 2), t-hold does not
  const filterBtn = getEl("needsHumanFilterBtn");
  assert.match(filterBtn.textContent, /Needs Human \(2\)/);
  assert.equal(filterBtn.getAttribute("aria-pressed"), "false");

  // Toggle filter on
  filterBtn.onclick?.();
  assert.equal(filterBtn.getAttribute("aria-pressed"), "true");
  const filteredHtml = getEl("threads").innerHTML;
  assert.ok(filteredHtml.includes("t-need"));
  assert.ok(filteredHtml.includes("t-high"));
  assert.ok(!filteredHtml.includes("t-hold"), "t-hold does not need human and must be filtered out");

  // 6. Select t-high and click Approve on plan #30 -> posts `[approved] plan #30 @claude-code` and clears Needs Human
  (window.selectThread as (id: string) => void)("t-high");
  await flush();
  await (window.approvePlan as (id: number, author: string) => Promise<void>)(30, "claude-code");
  await flush();
  const approveReq = state.postRequests.find(
    (r) => r.path === "/api/posts" && r.body.body === "[approved] plan #30 @claude-code"
  );
  assert.ok(approveReq, "Approve button must post [approved] plan #30 @claude-code");
  assert.match(getEl("needsHumanFilterBtn").textContent, /Needs Human \(1\)/);
  assert.ok(!getEl("threads").innerHTML.includes("t-high"), "Approving high-risk plan clears it from Needs Human");
});

/** Copies a value out of the vm realm so strict deep-equal compares structure, not prototypes. */
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

const SOLO_META: MockMeta = {
  halted: false,
  latest_post_id: 1,
  has_verifier: false,
  workers: [],
  coders: ["claude-code", "antigravity"],
  commit: "abc1234",
};

/** The shipped agents.json started without `--bots`: every bot configured, none polling. */
const MCP_ONLY_META: MockMeta = {
  ...SOLO_META,
  has_verifier: true,
  verifier_active: false,
  compactor_active: false,
  workers: [{ id: "gpt-critic", active: false }],
};

test("pure helper mentionTargets: coders first, then workers and verifier, deduped, tolerates missing coders", () => {
  const { ui } = mountUi();
  assert.deepEqual(plain(ui.mentionTargets({ coders: ["claude-code", "antigravity"], workers: [], has_verifier: false })), [
    "claude-code",
    "antigravity",
  ]);
  assert.deepEqual(
    plain(ui.mentionTargets({ coders: ["claude-code"], workers: [{ id: "gpt-critic" }, { id: "claude-code" }], has_verifier: true })),
    ["claude-code", "gpt-critic", "verifier"]
  );
  assert.deepEqual(plain(ui.mentionTargets({ workers: [{ id: "gpt-critic" }], has_verifier: false })), ["gpt-critic"]);
});

test("pure helper inactiveAgents: lists configured bots the server has not heard from, never coders", () => {
  const { ui } = mountUi();
  assert.deepEqual(
    plain(
      ui.inactiveAgents({
        coders: ["claude-code"],
        workers: [
          { id: "gpt-critic", active: false },
          { id: "claude-arch", active: true },
          { id: "claude-code", active: false },
        ],
        has_verifier: true,
        verifier_active: false,
      })
    ),
    ["gpt-critic", "verifier"]
  );
  // An older server that reports no `active` flag: treat every bot as running.
  assert.deepEqual(plain(ui.inactiveAgents({ workers: [{ id: "gpt-critic" }], has_verifier: true })), []);
  assert.deepEqual(plain(ui.inactiveAgents({ workers: [], has_verifier: false, verifier_active: false })), []);
});

test("pure helper botsRunning: true only when an LLM worker, the verifier or the compactor is live", () => {
  const { ui } = mountUi();
  // The shipped agents.json in MCP-only mode: bots configured, none polling.
  assert.equal(ui.botsRunning(MCP_ONLY_META), false);
  assert.equal(ui.botsRunning(SOLO_META), false);
  assert.equal(ui.botsRunning({ ...MCP_ONLY_META, compactor_active: true }), true);
  assert.equal(ui.botsRunning({ ...MCP_ONLY_META, verifier_active: true }), true);
  assert.equal(ui.botsRunning({ ...MCP_ONLY_META, workers: [{ id: "gpt-critic", active: true }] }), true);
  // A coder listed as a worker is not a bot.
  assert.equal(ui.botsRunning({ ...SOLO_META, workers: [{ id: "claude-code", active: true }] }), false);
  // No meta yet, or an older server with no `active` flags: assume bots run, so nothing hides wrongly.
  assert.equal(ui.botsRunning(null), true);
  assert.equal(ui.botsRunning({ workers: [{ id: "gpt-critic" }], has_verifier: false }), true);
});

const BRIEF = { agent_id: "claude-code", worktree: "/w", status: "active", done_when: "tests pass", owns: [], must_not_touch: [] };
const ONE_THREAD = (total_usd: number): MockThread[] => [
  { id: "t1", topic: "T", status: "open", post_count: 1, max_posts: 80, total_usd, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6 },
];

test("MCP-only inspector: no spend, no $ in Raise limits, no summary card, no bot chips or verifier button", async () => {
  const { getEl, flush } = mountUi({ meta: MCP_ONLY_META, threads: ONE_THREAD(0), briefsByThread: { t1: [BRIEF] } });
  await flush();
  assert.match(getEl("budget").innerHTML, /Posts: 1\/80/);
  assert.doesNotMatch(getEl("budget").innerHTML, /Spend/);
  assert.doesNotMatch(getEl("extendBtn").textContent, /\$/);
  assert.equal(getEl("summaryHeading").hidden, true);
  assert.equal(getEl("summaryCard").hidden, true);
  assert.doesNotMatch(getEl("mentionChips").innerHTML, /Not running|gpt-critic|verifier/);
  assert.match(getEl("mentionChips").innerHTML, /@claude-code/);
  assert.doesNotMatch(getEl("briefs").innerHTML, /Run @verifier/);
  assert.match(getEl("threads").innerHTML, /1\/80 posts/);
  assert.doesNotMatch(getEl("threads").innerHTML, /\$0\.000/);
});

test("MCP-only inspector still shows spend and a summary that already exist", async () => {
  const threads = ONE_THREAD(0.25).map(t => ({ ...t, summary: "## Agreed Decisions" }));
  const { getEl, flush } = mountUi({ meta: MCP_ONLY_META, threads });
  await flush();
  assert.match(getEl("budget").innerHTML, /Spend: \$0\.250\/\$0\.6/);
  assert.match(getEl("threads").innerHTML, /1\/80 posts · \$0\.250/);
  assert.equal(getEl("summaryHeading").hidden, false);
  assert.equal(getEl("summaryCard").hidden, false);
  assert.equal(getEl("summary").textContent, "## Agreed Decisions");
});

test("Inspector with bots running keeps spend, summary, Not running chips and the verifier button", async () => {
  const meta = { ...MCP_ONLY_META, compactor_active: true, verifier_active: true };
  const { getEl, flush } = mountUi({ meta, threads: ONE_THREAD(0), briefsByThread: { t1: [BRIEF] } });
  await flush();
  assert.match(getEl("budget").innerHTML, /Spend: \$0\.000\/\$0\.6/);
  assert.match(getEl("threads").innerHTML, /1\/80 posts · \$0\.000/);
  assert.match(getEl("extendBtn").textContent, /\+\$0\.50/);
  assert.equal(getEl("summaryHeading").hidden, false);
  assert.equal(getEl("summary").textContent, "(Not compacted yet)");
  assert.match(getEl("mentionChips").innerHTML, /Not running:.*@gpt-critic/);
  assert.match(getEl("briefs").innerHTML, /Run @verifier/);
  assert.doesNotMatch(getEl("briefs").innerHTML, /not running/);
});

test("pure helper composerQuickActions: scopes [approved] to the latest plan and @mentions its lead", () => {
  const { ui } = mountUi();
  assert.deepEqual(plain(ui.composerQuickActions([])), { approved: "[approved]", hold: "[hold]" });
  const posts = [
    { id: 4, author_id: "claude-code", stance: "propose", body: "[plan] Risk: low old" },
    { id: 7, author_id: "antigravity", stance: "propose", body: "[plan] Risk: low new" },
    { id: 8, author_id: "claude-code", stance: "support", body: "mentions [plan] mid-text" },
  ];
  assert.deepEqual(plain(ui.composerQuickActions(posts)), {
    approved: "[approved] plan #7 @antigravity",
    hold: "[hold] @antigravity",
  });
  // A plan posted by a system author gets no @mention.
  assert.deepEqual(plain(ui.composerQuickActions([{ id: 2, author_id: "human", stance: "propose", body: "[plan] x" }])), {
    approved: "[approved] plan #2",
    hold: "[hold]",
  });
});

test("plan disambiguation: [plan_review] and legacy [plan] replies never hijack plan state or render Approve", async () => {
  const { ui } = mountUi();
  const t0 = 1_796_050_000;

  // 1. tagPill parses [plan_review] with its own CSS class
  const pr = ui.tagPill("[plan_review] Support #1");
  assert.equal(pr.tag, "plan_review");
  assert.ok(pr.pillHtml.includes("tag-plan_review"), `expected tag-plan_review in ${pr.pillHtml}`);
  assert.equal(pr.rest, " Support #1");

  // 2. [plan_review] with stance support starts the low-risk hold window
  const withPlanReview = ui.holdWindowState(
    [
      { id: 1, author_id: "antigravity", stance: "propose", body: "[plan] Risk: low\nDo X", created_at: t0 },
      { id: 2, author_id: "claude-code", stance: "support", body: "[plan_review] Support #1", created_at: t0 + 10 },
    ],
    t0 + 40
  );
  assert.ok(withPlanReview, "[plan_review] support must start the low-risk hold window");
  assert.equal(withPlanReview.planId, 1);
  assert.equal(withPlanReview.supportPostId, 2);

  // 3. Legacy [plan] reply (stance support) must NOT hijack latestPlan in holdWindowState
  const withLegacyReply = ui.holdWindowState(
    [
      { id: 1, author_id: "antigravity", stance: "propose", body: "[plan] Risk: low\nDo X", created_at: t0 },
      { id: 2, author_id: "claude-code", stance: "support", body: "[plan] Support #1", created_at: t0 + 10 },
    ],
    t0 + 40
  );
  assert.ok(withLegacyReply, "legacy [plan] support reply must not hijack latestPlan");
  assert.equal(withLegacyReply.planId, 1);
  assert.equal(withLegacyReply.supportPostId, 2);

  // 4. threadNeedsHuman still flags Risk: high [plan] after [plan_review] or legacy [plan] reply
  assert.equal(
    ui.threadNeedsHuman([
      { id: 10, author_id: "antigravity", stance: "propose", body: "[plan] Risk: high\nTouch server.ts" },
      { id: 11, author_id: "claude-code", stance: "challenge", body: "[plan_review] Challenge #10" },
    ]).needsHuman,
    true
  );
  assert.equal(
    ui.threadNeedsHuman([
      { id: 10, author_id: "antigravity", stance: "propose", body: "[plan] Risk: high\nTouch server.ts" },
      { id: 11, author_id: "claude-code", stance: "support", body: "[plan] Support #10" },
    ]).needsHuman,
    true
  );

  // 5. composerQuickActions targets the real [plan] proposal, ignoring [plan_review] and legacy [plan] replies
  assert.deepEqual(
    plain(
      ui.composerQuickActions([
        { id: 7, author_id: "antigravity", stance: "propose", body: "[plan] Risk: high\nReal plan" },
        { id: 8, author_id: "claude-code", stance: "support", body: "[plan_review] Support #7" },
        { id: 9, author_id: "claude-code", stance: "challenge", body: "[plan] Legacy reply" },
      ])
    ),
    { approved: "[approved] plan #7 @antigravity", hold: "[hold] @antigravity" }
  );

  // 6. DOM renders Approve button only on the [plan] (propose) post, never on [plan_review] or legacy [plan] reply
  const nowSec = Math.floor(Date.now() / 1000);
  const { getEl, flush } = mountUi({
    threads: [{ id: "t-pr", topic: "Plan review", status: "open", post_count: 3, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 12, max_usd: 0.6 }],
    postsByThread: {
      "t-pr": [
        { id: 10, author_id: "antigravity", stance: "propose", body: "[plan] Risk: high\nReal plan", created_at: nowSec - 60 },
        { id: 11, author_id: "claude-code", stance: "support", body: "[plan_review] Support #10", created_at: nowSec - 30 },
        { id: 12, author_id: "claude-code", stance: "challenge", body: "[plan] Legacy reply", created_at: nowSec - 10 },
      ],
    },
  });
  await flush();
  const html = getEl("posts").innerHTML;
  assert.match(html, /data-plan-id="10"/);
  assert.doesNotMatch(html, /data-plan-id="11"/);
  assert.doesNotMatch(html, /data-plan-id="12"/);
  assert.match(html, /tag-plan_review/);
});

test("pure helper newThreadPayload: validates fields, omits blank turns, builds the kickoff", () => {
  const { ui } = mountUi();
  const base = { id: "feat-x", topic: "Add X", constraints: "", turns: "", kickoff: false, lead: "", reviewer: "", doneWhen: "" };

  assert.deepEqual(plain(ui.newThreadPayload(base, [])), { thread: { id: "feat-x", topic: "Add X" }, kickoff: null });
  assert.deepEqual(plain(ui.newThreadPayload({ ...base, constraints: " ui only ", turns: "12" }, []).thread), {
    id: "feat-x",
    topic: "Add X",
    constraints: "ui only",
    max_auto_turns: 12,
  });

  assert.match(ui.newThreadPayload({ ...base, id: "Feat X" }, []).error, /slug/i);
  assert.match(ui.newThreadPayload({ ...base, id: "a".repeat(65) }, []).error, /64/);
  assert.match(ui.newThreadPayload({ ...base, topic: "  " }, []).error, /topic/i);
  assert.match(ui.newThreadPayload({ ...base, topic: "x".repeat(301) }, []).error, /300/);
  assert.match(ui.newThreadPayload({ ...base, turns: "0" }, []).error, /1.*20/);
  assert.match(ui.newThreadPayload({ ...base, turns: "21" }, []).error, /1.*20/);
  assert.match(ui.newThreadPayload({ ...base, turns: "2.5" }, []).error, /1.*20/);
  // The server ignores a duplicate id (INSERT OR IGNORE), so the kickoff would land in the old thread.
  assert.match(ui.newThreadPayload(base, ["feat-x"]).error, /already exists/);

  const kick = { ...base, kickoff: true, lead: "antigravity", reviewer: "claude-code", doneWhen: "pnpm test passes" };
  assert.equal(
    ui.newThreadPayload(kick, []).kickoff,
    "Goal: Add X\nDone when: pnpm test passes\nLead: @antigravity   Reviewer: @claude-code"
  );
  assert.match(ui.newThreadPayload({ ...kick, reviewer: "antigravity" }, []).error, /differ/i);
  assert.match(ui.newThreadPayload({ ...kick, doneWhen: " " }, []).error, /done when/i);
  assert.match(ui.newThreadPayload({ ...kick, lead: "" }, []).error, /lead/i);
});

test("DOM integration: solo mode shows coder chips, [approved]/[hold] chips fill the composer, hold bar offers Approve now", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const { getEl, window, state, flush } = mountUi({
    meta: SOLO_META,
    postsByThread: {
      t1: [
        { id: 10, author_id: "antigravity", stance: "propose", body: "[plan] Risk: low\nAdd controls", created_at: nowSec - 120 },
        { id: 11, author_id: "claude-code", stance: "support", body: "Support", created_at: nowSec - 60 },
      ],
    },
  });
  await flush();

  const chips = getEl("mentionChips").innerHTML;
  assert.match(chips, /insertMention\('claude-code'\)/);
  assert.match(chips, /insertMention\('antigravity'\)/);

  const body = getEl("body");
  body.value = "looks good";
  (window.insertTag as (kind: string) => void)("approved");
  assert.equal(body.value, "[approved] plan #10 @antigravity looks good");
  assert.equal(getEl("stance").value, "support");

  // Switching tags replaces the leading tag instead of stacking two.
  (window.insertTag as (kind: string) => void)("hold");
  assert.equal(body.value, "[hold] @antigravity looks good");
  assert.equal(getEl("stance").value, "challenge");
  assert.equal(state.postRequests.length, 0, "chips only fill the composer; they never post");

  // The owner's own leading @mention is not a chip prefix, so it survives.
  body.value = "@claude-code can you confirm";
  (window.insertTag as (kind: string) => void)("hold");
  assert.equal(body.value, "[hold] @antigravity @claude-code can you confirm");

  const holdBar = getEl("holdBar");
  assert.equal(holdBar.hidden, false);
  assert.match(holdBar.innerHTML, /approvePlan\(10, 'antigravity'/);
});

test("DOM integration: New Thread dialog creates the thread, then posts the kickoff into it", async () => {
  const { getEl, state, flush } = mountUi({ meta: SOLO_META });
  await flush();

  getEl("newBtn").onclick?.();
  assert.equal((getEl("newThreadDialog") as unknown as { open: boolean }).open, true);
  // Defaults are marked `selected` so form.reset() after a create restores distinct picks.
  assert.match(getEl("ntLead").innerHTML, /value="claude-code" selected/);
  assert.match(getEl("ntReviewer").innerHTML, /value="antigravity" selected/);

  getEl("ntId").value = "feat-x";
  getEl("ntTopic").value = "Add X";
  getEl("ntTurns").value = "3";
  (getEl("ntKickoff") as unknown as { checked: boolean }).checked = true;
  getEl("ntLead").value = "claude-code";
  getEl("ntReviewer").value = "antigravity";
  getEl("ntDone").value = "tests pass";
  (getEl("newThreadForm") as unknown as { oninput: () => void }).oninput();
  assert.equal(getEl("ntTopicCount").textContent, "5/300");

  await (getEl("newThreadForm") as unknown as { onsubmit: (e: unknown) => Promise<void> }).onsubmit({
    preventDefault() {},
  });
  await flush();

  const reqs = state.postRequests.map((r) => [r.path, r.body]);
  assert.deepEqual(reqs[0], ["/api/threads", { id: "feat-x", topic: "Add X", max_auto_turns: 3 }]);
  assert.equal(reqs[1][0], "/api/posts");
  assert.equal(reqs[1][1].thread_id, "feat-x");
  assert.equal(reqs[1][1].body, "Goal: Add X\nDone when: tests pass\nLead: @claude-code   Reviewer: @antigravity");
  assert.equal((getEl("newThreadDialog") as unknown as { open: boolean }).open, false);
});

test("DOM integration: New Thread dialog blocks an existing slug inline and sends nothing", async () => {
  const { getEl, state, flush } = mountUi({ meta: SOLO_META });
  await flush();

  getEl("newBtn").onclick?.();
  getEl("ntId").value = "t1";
  getEl("ntTopic").value = "Again";
  await (getEl("newThreadForm") as unknown as { onsubmit: (e: unknown) => Promise<void> }).onsubmit({
    preventDefault() {},
  });
  await flush();

  assert.equal(state.postRequests.length, 0);
  assert.match(getEl("ntError").textContent, /already exists/);
  assert.equal((getEl("newThreadDialog") as unknown as { open: boolean }).open, true);
});

test("needs-human false alarms: quoted or negated `Risk: high` is not a raise; [merged] settles earlier asks", () => {
  const { ui } = mountUi();
  const lowPlan: MockPost[] = [
    { id: 1, author_id: "antigravity", stance: "propose", body: "[plan] Risk: low\nTouch ui.html", created_at: 1_796_100_000 },
  ];
  const reply = (body: string): MockPost => ({ id: 2, author_id: "claude-code", stance: "support", body, created_at: 1_796_100_010 });

  // Talking about the phrase is not raising the tier (real posts #112, #116, #118 on ui-human-controls).
  for (const body of [
    "Support. 4b: a reviewer raising the tier (`Risk: high` in its reply) must count.",
    'Nit: any reviewer post containing "Risk: high" counts as a raise.',
    "Nit: “Risk: high” mid-text should not count.",
    "Support.\n```\n[plan] Risk: high\n```",
    "Support, this is not Risk: high.",
  ]) {
    assert.equal(ui.threadNeedsHuman([...lowPlan, reply(body)]).needsHuman, false, body);
    assert.ok(ui.holdWindowState([...lowPlan, reply(body)], 1_796_100_100), `hold window stays active: ${body}`);
  }
  // A plain raise still counts.
  assert.equal(ui.threadNeedsHuman([...lowPlan, reply("Raising this to Risk: high, it touches auth.")]).needsHuman, true);

  // [merged] after a [need_human] settles it (the owner answered in their own chat, as on max-posts-validation).
  const asked: MockPost[] = [
    { id: 10, author_id: "claude-code", stance: "question", body: "[need_human] Role conflict" },
    { id: 11, author_id: "claude-code", stance: "synthesize", body: "[merged] abc1234" },
  ];
  assert.equal(ui.threadNeedsHuman(asked).needsHuman, false);
  // ...but a [need_human] after the merge still flags.
  assert.equal(
    ui.threadNeedsHuman([...asked, { id: 12, author_id: "monitor", stance: "synthesize", body: "[need_human] promote failed" }]).needsHuman,
    true
  );
  // A mid-body "[merged]" settles nothing.
  assert.equal(
    ui.threadNeedsHuman([asked[0], { id: 11, author_id: "claude-code", stance: "question", body: 'Waiting before "[merged]"' }]).needsHuman,
    true
  );

  // [merged] after a high-risk plan settles it; a newer high-risk plan flags again.
  const highDone: MockPost[] = [
    { id: 20, author_id: "antigravity", stance: "propose", body: "[plan] Risk: high\nEdit server.ts" },
    { id: 21, author_id: "antigravity", stance: "synthesize", body: "[merged] def5678" },
  ];
  assert.equal(ui.threadNeedsHuman(highDone).needsHuman, false);
  assert.equal(
    ui.threadNeedsHuman([...highDone, { id: 22, author_id: "antigravity", stance: "propose", body: "[plan] Risk: high\nNext step" }]).needsHuman,
    true
  );
});

test("closed threads: sorted below open ones, Close/Reopen in the header, composer disabled while closed", async () => {
  const thread = (id: string, status: string): MockThread => ({
    id, topic: id, status, post_count: 1, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6,
  });
  const { ui, getEl, window, state, flush } = mountUi({
    threads: [thread("done-a", "closed"), thread("live-b", "open"), thread("done-c", "closed"), thread("live-d", "open")],
    postsByThread: { "done-a": [], "live-b": [], "done-c": [], "live-d": [] },
  });
  assert.deepEqual(
    plain(ui.sortThreads([thread("a", "closed"), thread("b", "open"), thread("c", "closed"), thread("d", "open")]).map((t: MockThread) => t.id)),
    ["b", "d", "a", "c"]
  );
  await flush();

  // The default selection is the first open thread, and the sidebar lists open threads first.
  const sidebar = getEl("threads").innerHTML;
  assert.ok(sidebar.indexOf("live-d") < sidebar.indexOf("done-a"), "open threads come before closed ones");
  assert.match(getEl("header").innerHTML, /live-b/);
  assert.match(getEl("header").innerHTML, /closeThread\('live-b'\)/);
  assert.equal(getEl("sendBtn").disabled, false);

  await (window.closeThread as (id: string) => Promise<void>)("live-b");
  assert.ok(state.postRequests.some((r) => r.path === "/api/threads/live-b/close"));

  (window.selectThread as (id: string) => void)("done-a");
  await flush();
  assert.match(getEl("header").innerHTML, /reopenThread\('done-a'\)/);
  assert.equal(getEl("sendBtn").disabled, true, "a closed thread refuses posts, so the composer is disabled");
  await (window.reopenThread as (id: string) => Promise<void>)("done-a");
  assert.ok(state.postRequests.some((r) => r.path === "/api/threads/done-a/reopen"));
});

test("meta.stable_port controls STABLE vs DEV badge, and badge stays empty before /api/meta on non-default port", async () => {
  const unauthed = mountUi({
    port: "4797",
    humanToken: "dev-human",
    localStorageData: {},
  });
  await unauthed.flush();
  assert.equal(unauthed.getEl("envBadge").textContent, "", "unauthenticated page on non-default port must not show DEV :4797");

  const { ui, getEl, flush } = mountUi({
    port: "5787",
    meta: { ...SOLO_META, stable_port: 5787, platform: "darwin" },
  });
  await flush();
  // 5787, not the 4787 fallback: only meta can make this port STABLE.
  assert.equal(ui.envBadge("5787", 5787).env, "STABLE");
  assert.equal(ui.envBadge("5788", 5787).label, "DEV :5788");
  assert.equal(getEl("envBadge").textContent, "STABLE");
  assert.match(getEl("envBadge").className, /env-stable/);
});

test("AGY sidebar tree: collapse state, collapsed needs-human rollups, Closed (N), and Needs Human auto-expand", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const projects: MockProject[] = [
    { id: "agent-board", name: "agent-board", repo_path: "/repos/agent-board", base_branch: "main", high_risk_files: ["server.ts"] },
    { id: "my-app", name: "My App", repo_path: "/repos/my-app", base_branch: "develop", high_risk_files: ["BOARD.md"] },
  ];
  const threads: MockThread[] = [
    { id: "t-ab", topic: "Board thread", status: "open", post_count: 1, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6, project_id: "agent-board" },
    { id: "t-app-open", topic: "App open", status: "open", post_count: 1, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6, project_id: "my-app" },
    { id: "t-app-closed", topic: "App closed", status: "closed", post_count: 1, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6, project_id: "my-app" },
  ];
  const { getEl, state, window, flush } = mountUi({
    projects,
    threads,
    postsByThread: {
      "t-ab": [{ id: 1, author_id: "human", stance: "question", body: "ok", created_at: nowSec }],
      "t-app-open": [{ id: 2, author_id: "monitor", stance: "synthesize", body: "[need_human] Help!", created_at: nowSec }],
      "t-app-closed": [],
    },
    localStorageData: {
      board_token: "dev-human",
      board_collapsed_projects: JSON.stringify(["my-app"]),
    },
  });
  await flush();

  let html = getEl("threads").innerHTML;
  assert.ok(html.includes("agent-board"));
  assert.ok(html.includes("My App"));
  // my-app is collapsed, so its child thread is hidden and rolled-up needs-human badge is shown on header
  assert.ok(!html.includes("t-app-open"), "collapsed project hides child threads");
  assert.match(html, /needs human/i, "collapsed project shows rolled-up needs-human badge");

  // Needs Human filter auto-expands my-app and hides agent-board (which has no matching threads)
  getEl("needsHumanFilterBtn").onclick?.();
  html = getEl("threads").innerHTML;
  assert.ok(html.includes("t-app-open"), "Needs Human filter auto-expands project with matching thread");
  assert.ok(!html.includes("t-ab"), "non-matching threads stay filtered out");

  // Turn filter off and expand my-app via action helper: shows open thread and collapsed Closed (1)
  getEl("needsHumanFilterBtn").onclick?.();
  (window.toggleProject as (id: string) => void)("my-app");
  html = getEl("threads").innerHTML;
  assert.ok(html.includes("t-app-open"));
  assert.match(html, /Closed \(1\)/);
  assert.match(html, /<details[^>]*class="closed-group"[^>]*>/);
  assert.ok(html.includes("t-app-closed"));
  assert.deepEqual(JSON.parse(state.storage.get("board_collapsed_projects") ?? "[]"), []);
});

test("thread header project pill, project-scoped claims, and compact brief worktree paths", async () => {
  const projects: MockProject[] = [
    { id: "my-app", name: "My App", repo_path: "/Users/k/Dev/my-app", base_branch: "develop", high_risk_files: ["BOARD.md"] },
  ];
  const threads: MockThread[] = [
    { id: "t1", topic: "Feature", status: "open", post_count: 1, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6, project_id: "my-app" },
  ];
  const { ui, getEl, flush } = mountUi({
    projects,
    threads,
    postsByThread: { t1: [] },
    claimsByProject: {
      "my-app": [
        { path: "src/app.ts", agent_id: "antigravity", thread_id: "t2", note: "other thread claim" },
      ],
    },
    briefsByThread: {
      t1: [
        {
          agent_id: "antigravity",
          worktree: "/Users/k/Dev/my-app-antigravity",
          status: "active",
          done_when: "tests pass",
          owns: ["ui.html"],
          must_not_touch: [],
        },
      ],
    },
  });
  await flush();

  assert.equal(ui.compactWorktreePath("/Users/k/Dev/my-app-antigravity", "/Users/k/Dev/my-app"), "../my-app-antigravity");
  assert.equal(ui.compactWorktreePath("/other/place/wt", "/Users/k/Dev/my-app"), "/other/place/wt");
  assert.match(getEl("header").innerHTML, /My App · develop/);
  assert.match(getEl("claims").innerHTML, /src\/app\.ts/);
  assert.match(getEl("claims").innerHTML, /other thread claim/);
  assert.match(getEl("briefs").innerHTML, /\.\.\/my-app-antigravity/);
  assert.match(getEl("briefs").innerHTML, /title="\/Users\/k\/Dev\/my-app-antigravity"/);
});

test("XSS: esc() escapes single quotes and hostile project/fs/notice/header/brief/settings strings render inert", async () => {
  const hostile = 'x\');alert(1)//" onmouseover="alert(2)<img src=x onerror=alert(1)>';
  const { ui, getEl, window, flush } = mountUi({
    meta: { ...SOLO_META, platform: "darwin", stable_port: 4787 },
    projects: [
      { id: "hostile-proj", name: hostile, repo_path: `/tmp/${hostile}`, base_branch: `main${hostile}`, high_risk_files: ["BOARD.md"] },
    ],
    threads: [
      { id: "t-hostile", topic: "Safe", status: "open", post_count: 1, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6, project_id: "hostile-proj" },
    ],
    postsByThread: { "t-hostile": [] },
    briefsByThread: {
      "t-hostile": [
        {
          agent_id: "antigravity",
          worktree: `/tmp/${hostile}-wt`,
          status: "active",
          done_when: "tests pass",
          owns: ["ui.html"],
          must_not_touch: [],
        },
      ],
    },
    statusByProject: {
      "hostile-proj": { exists: false, isGitRepo: false, error: hostile },
    },
    listByDir: {
      "": {
        current: `/tmp/${hostile}`,
        parent: "/tmp",
        entries: [{ name: hostile, path: `/tmp/${hostile}/repo`, isGitRepo: true }],
      },
    },
    setupResponse: {
      guard: "foreign",
      boardMd: "created",
      mcpJson: "skipped",
      excluded: [],
      notices: [hostile],
    },
  });
  await flush();

  assert.ok(!ui.esc("'").includes("'"), "esc() must escape single quotes");
  const assertInert = (html: string, label: string) => {
    assert.ok(!html.includes("<img src=x"), `${label}: must escape HTML tags`);
    assert.ok(!html.includes('" onmouseover="'), `${label}: must escape attribute double quotes`);
    assert.ok(!html.includes("alert(1)//'"), `${label}: must escape single quotes`);
  };

  assertInert(getEl("threads").innerHTML, "sidebar tree");
  assertInert(getEl("header").innerHTML, "header project pill");
  assertInert(getEl("ntProject").innerHTML, "new-thread project select");
  assertInert(getEl("briefs").innerHTML, "brief worktree path");

  // Open Project Settings with hostile status.error
  await (window.openProjectSettings as (id: string) => Promise<void>)("hostile-proj");
  await flush();
  assertInert(getEl("psHealth").innerHTML, "project settings error banner");

  // Open New Project browser and check directory list + post-create notices escape hostile strings
  getEl("newProjectBtn").onclick?.();
  await (getEl("npBrowseBtn").onclick as () => Promise<void>)?.();
  await flush();
  const browserHtml = getEl("npBrowser").innerHTML;
  assertInert(browserHtml, "fs/list directory browser");
  assert.ok(!browserHtml.includes("onclick="), "fs/list entries must use data-* instead of inline onclick");

  await (window.showProjectSetupSummary as (res: any) => void)({
    project: { id: "p1", name: hostile, repo_path: `/tmp/${hostile}` },
    general_thread_id: "p1-general",
    setup: { guard: "foreign", boardMd: "created", mcpJson: "skipped", excluded: [], notices: [hostile] },
  });
  assertInert(getEl("npSummary").innerHTML, "setup summary notices");
});

test("SSE project deleted resets activeId (no 404 loop) and prunes stale localStorage keys", async () => {
  const projects: MockProject[] = [
    { id: "agent-board", name: "agent-board", repo_path: "/repos/agent-board", base_branch: "main", high_risk_files: ["server.ts"] },
    { id: "p-del", name: "To Delete", repo_path: "/repos/p-del", base_branch: "main", high_risk_files: ["BOARD.md"] },
  ];
  const threads: MockThread[] = [
    { id: "t-del", topic: "Doomed", status: "open", post_count: 1, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6, project_id: "p-del" },
    { id: "t-keep", topic: "Survivor", status: "open", post_count: 1, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6, project_id: "agent-board" },
  ];
  const { eventSources, state, getEl, flush } = mountUi({
    projects,
    threads,
    postsByThread: { "t-del": [], "t-keep": [] },
    localStorageData: {
      board_token: "dev-human",
      board_collapsed_projects: JSON.stringify(["p-del", "ghost-proj"]),
      board_expanded_closed: JSON.stringify(["p-del"]),
    },
  });
  await flush();

  // Active thread starts as t-del (first in threads). Now delete p-del on server and emit SSE project event.
  assert.match(getEl("header").innerHTML, /Doomed/);
  state.projects = state.projects!.filter((p) => p.id !== "p-del");
  state.threads = state.threads.filter((t) => t.id !== "t-del");
  const callsBefore = state.fetchCalls.length;
  eventSources[0].emit("project", { data: JSON.stringify({ id: "p-del", deleted: true }) });
  await flush();

  const callsAfter = state.fetchCalls.slice(callsBefore);
  assert.ok(!callsAfter.includes("/api/threads/t-del?limit=50"), "must reset activeId instead of fetching deleted thread");
  assert.match(getEl("header").innerHTML, /Survivor/, "falls back to surviving thread");
  assert.deepEqual(JSON.parse(state.storage.get("board_collapsed_projects") ?? "[]"), []);
  assert.deepEqual(JSON.parse(state.storage.get("board_expanded_closed") ?? "[]"), []);
});

test("New Project dialog: darwin picker, inspect autofill, (?) tooltips, and post-create summary", async () => {
  assert.match(UI_HTML, /id="newProjectDialog"/);
  assert.match(UI_HTML, /popover="hint"/);
  assert.match(UI_HTML, /interestfor=/);
  assert.match(UI_HTML, /popovertarget=/);
  assert.match(UI_HTML, /new worktrees won&#39;t have BOARD\.md|new worktrees won't have BOARD\.md/);
  assert.match(UI_HTML, /Leave unchecked if you want to commit BOARD\.md/);

  const { getEl, state, flush } = mountUi({
    meta: { ...SOLO_META, platform: "darwin", stable_port: 4787 },
    projects: [
      { id: "agent-board", name: "agent-board", repo_path: "/repos/agent-board", base_branch: "main", high_risk_files: ["server.ts"] },
    ],
    threads: [
      { id: "general", topic: "General", status: "open", post_count: 0, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6, project_id: "agent-board" },
    ],
    postsByThread: { general: [] },
    inspectByPath: {
      "/repos/cool-app": {
        exists: true,
        isGitRepo: true,
        repoPath: "/repos/cool-app",
        wasWorktree: false,
        baseBranch: "trunk",
        guard: "missing",
        boardMd: "missing",
        mcpJson: "missing",
        suggestedId: "cool-app",
        suggestedName: "cool-app",
        registeredAs: null,
      },
    },
    setupResponse: {
      guard: "installed",
      boardMd: "created",
      mcpJson: "skipped",
      excluded: [],
      notices: ["Optional: add this line to your AGENTS.md or CLAUDE.md: When working on an agent-board thread, read and follow BOARD.md (if present)."],
    },
  });
  await flush();

  getEl("newProjectBtn").onclick?.();
  assert.equal(getEl("newProjectDialog").open, true);
  assert.equal(getEl("npPickBtn").hidden, false, "macOS shows native folder picker button");
  assert.equal(getEl("npOptGuard").checked, false, "repo setup is opt-in: the hook is off by default");
  assert.equal(getEl("npOptBoardMd").checked, false, "repo setup is opt-in: BOARD.md is off by default");
  getEl("npOptGuard").checked = true;
  getEl("npOptBoardMd").checked = true;
  assert.equal(getEl("npOptExcludeBoardMd").checked, false);
  assert.equal(getEl("npOptWriteMcp").checked, false);
  assert.equal(getEl("npHighRisk").value, "BOARD.md, AGENTS.md, CLAUDE.md");

  getEl("npPath").value = "/repos/cool-app";
  await (getEl("npPath") as unknown as { oninput: () => Promise<void> }).oninput();
  await flush();

  assert.equal(getEl("npId").value, "cool-app");
  assert.equal(getEl("npName").value, "cool-app");
  assert.equal(getEl("npBase").value, "trunk");
  assert.match(getEl("npInspectBanner").innerHTML, /trunk/);

  await (getEl("newProjectForm") as unknown as { onsubmit: (e: unknown) => Promise<void> }).onsubmit({
    preventDefault() {},
  });
  await flush();

  const createReq = state.postRequests.find((r) => r.method === "POST" && r.path === "/api/projects");
  assert.ok(createReq, "submits POST /api/projects");
  assert.equal(createReq.body.id, "cool-app");
  assert.equal(createReq.body.setup.installGuard, true);
  assert.equal(createReq.body.setup.createBoardMd, true);
  assert.deepEqual(createReq.body.high_risk_files, ["BOARD.md", "AGENTS.md", "CLAUDE.md"]);
  assert.match(getEl("npSummary").innerHTML, /When working on an agent-board thread, read and follow BOARD\.md/);
});

test("New Project summary: the BOARD.md link line shows only when BOARD.md was created", async () => {
  const { getEl, window, flush } = mountUi({ meta: SOLO_META });
  await flush();
  const show = window.showProjectSetupSummary as (res: unknown) => void;

  show({ project: { id: "p", repo_path: "/repos/p" }, general_thread_id: "p-general", setup: { guard: "skipped", boardMd: "skipped", mcpJson: "skipped", excluded: [], notices: [] } });
  assert.doesNotMatch(getEl("npSummary").innerHTML, /read and follow BOARD\.md/);
  show({ project: { id: "p", repo_path: "/repos/p" }, general_thread_id: "p-general", setup: null });
  assert.doesNotMatch(getEl("npSummary").innerHTML, /read and follow BOARD\.md/);
  show({ project: { id: "p", repo_path: "/repos/p" }, general_thread_id: "p-general", setup: { boardMd: "created" } });
  assert.match(getEl("npSummary").innerHTML, /read and follow BOARD\.md/);
});

test("Project Settings dialog: blocked/foreign guard, confirm on updateBoardMd, PATCH, and remove with thread count", async () => {
  const projects: MockProject[] = [
    { id: "agent-board", name: "agent-board", repo_path: "/repos/agent-board", base_branch: "main", high_risk_files: ["server.ts"], open_count: 1, closed_count: 0 },
    { id: "husky-app", name: "Husky App", repo_path: "/repos/husky-app", base_branch: "main", high_risk_files: ["BOARD.md"], rules: "Keep migrations reversible.", open_count: 2, closed_count: 1 },
  ];
  const threads: MockThread[] = [
    { id: "general", topic: "General", status: "open", post_count: 0, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6, project_id: "agent-board" },
    { id: "h1", topic: "H1", status: "open", post_count: 0, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6, project_id: "husky-app" },
  ];
  const { getEl, state, window, flush } = mountUi({
    projects,
    threads,
    postsByThread: { general: [], h1: [] },
    statusByProject: {
      "husky-app": {
        exists: true,
        isGitRepo: true,
        repoPath: "/repos/husky-app",
        guard: "blocked",
        hookPath: "/repos/husky-app/.husky/pre-commit",
        boardMd: "present",
        boardMdExcluded: false,
        mcpJson: "missing",
      },
    },
    confirmResult: false,
  });
  await flush();

  await (window.openProjectSettings as (id: string) => Promise<void>)("husky-app");
  await flush();
  assert.equal(getEl("projectSettingsDialog").open, true);
  assert.match(getEl("psHealth").innerHTML, /blocked/i);
  assert.equal(getEl("psRules").value, "Keep migrations reversible.");

  // Save PATCH
  getEl("psName").value = "Husky Renamed";
  getEl("psBase").value = "develop";
  getEl("psHighRisk").value = "BOARD.md, src/auth/";
  getEl("psRules").value = "  Run pnpm typecheck.  ";
  await (getEl("projectSettingsForm") as unknown as { onsubmit: (e: unknown) => Promise<void> }).onsubmit({
    preventDefault() {},
  });
  const patchReq = state.postRequests.find((r) => r.method === "PATCH" && r.path === "/api/projects/husky-app");
  assert.ok(patchReq);
  assert.deepEqual(patchReq.body, {
    name: "Husky Renamed",
    base_branch: "develop",
    high_risk_files: ["BOARD.md", "src/auth/"],
    rules: "Run pnpm typecheck.",
  });

  // Update BOARD.md requires confirm ("overwrites your edits"); cancelled when confirmResult=false
  await (window.runProjectSetupAction as (opts: any) => Promise<void>)({ updateBoardMd: true });
  assert.match(state.confirms.at(-1) ?? "", /overwrites your edits/i);
  assert.ok(!state.postRequests.some((r) => r.path === "/api/projects/husky-app/setup"));

  // Allow confirm -> runs setup
  state.confirmResult = true;
  await (window.runProjectSetupAction as (opts: any) => Promise<void>)({ updateBoardMd: true });
  assert.ok(state.postRequests.some((r) => r.path === "/api/projects/husky-app/setup" && r.body.updateBoardMd === true));

  // Delete requires confirm showing exact thread count (3) and "never touched"
  await (window.removeCurrentProject as () => Promise<void>)();
  assert.match(state.confirms.at(-1) ?? "", /3 thread\(s\)/);
  assert.match(state.confirms.at(-1) ?? "", /never touched/i);
  assert.ok(state.postRequests.some((r) => r.method === "DELETE" && r.path === "/api/projects/husky-app"));
  assert.equal(getEl("projectSettingsDialog").open, false);
});

test("New Thread dialog: project selector pre-selection, project_id payload, and auto-expand collapsed target project", async () => {
  const projects: MockProject[] = [
    { id: "agent-board", name: "agent-board", repo_path: "/repos/agent-board", base_branch: "main", high_risk_files: ["server.ts"] },
    { id: "my-app", name: "My App", repo_path: "/repos/my-app", base_branch: "main", high_risk_files: ["BOARD.md"] },
  ];
  const { getEl, state, window, flush } = mountUi({
    meta: SOLO_META,
    projects,
    threads: [
      { id: "general", topic: "General", status: "open", post_count: 0, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6, project_id: "agent-board" },
    ],
    postsByThread: { general: [] },
    localStorageData: {
      board_token: "dev-human",
      board_collapsed_projects: JSON.stringify(["my-app"]),
    },
  });
  await flush();

  (window.openNewThreadForProject as (projectId?: string) => void)("my-app");
  assert.equal(getEl("ntProject").value, "my-app");
  getEl("ntId").value = "app-feat";
  getEl("ntTopic").value = "App feature";
  await (getEl("newThreadForm") as unknown as { onsubmit: (e: unknown) => Promise<void> }).onsubmit({
    preventDefault() {},
  });
  await flush();

  const req = state.postRequests.find((r) => r.path === "/api/threads");
  assert.ok(req);
  assert.equal(req.body.project_id, "my-app");
  assert.ok(!JSON.parse(state.storage.get("board_collapsed_projects") ?? "[]").includes("my-app"), "auto-expands target project");
});

/** Submits a value through the in-page #tokenDialog form. */
function submitTokenDialog(getEl: (id: string) => MockElement, value: string) {
  getEl("tokenInput").value = value;
  getEl("tokenForm").dispatchEvent({ type: "submit", preventDefault() {} });
}

test("HTML markup: sign-in dialog defaults to non-autofill human mode, includes owner autofill username, and Sign in button has 44px tap target", () => {
  assert.match(UI_HTML, /<dialog id="tokenDialog"[^>]*class="modal-dialog"/);
  assert.match(UI_HTML, /id="signInBanner"/);
  const userTag = UI_HTML.match(/<input[^>]*id="tokenUsername"[^>]*>/)?.[0] ?? "";
  assert.ok(userTag, "tokenUsername must exist for owner-token password-manager autofill");
  assert.match(userTag, /\bclass="[^"]*\bsr-only\b/);
  assert.match(userTag, /name="username"/);
  assert.match(userTag, /value="agent-board-owner"/);
  assert.match(userTag, /autocomplete="username"/);
  assert.match(userTag, /\breadonly\b/);
  assert.match(userTag, /\bdisabled\b/);
  const inputTag = UI_HTML.match(/<input[^>]*id="tokenInput"[^>]*>/)?.[0] ?? "";
  assert.ok(inputTag, "tokenInput must exist");
  assert.match(inputTag, /type="password"/);
  assert.match(inputTag, /autocomplete="off"/);
  assert.match(inputTag, /\brequired\b/);
  assert.doesNotMatch(inputTag, /\bname=/, "tokenInput defaults to human mode without name so password managers don't save the human token");
  const btnTag = UI_HTML.match(/<button[^>]*id="signInBtn"[^>]*>/)?.[0] ?? "";
  assert.ok(btnTag, "signInBtn must exist");
  assert.match(btnTag, /\bclass="[^"]*\btap\b/);
});

test("owner gate: 403 opens in-page owner dialog, keeps token in memory only, clears input; Cancel and Esc settle with 403", async () => {
  const threads: MockThread[] = [
    { id: "t1", topic: "T", status: "open", post_count: 1, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6 },
  ];
  const posts = {
    t1: [
      { id: 30, author_id: "claude-code", stance: "propose", body: "[plan] Risk: high" },
      { id: 31, author_id: "claude-code", stance: "propose", body: "[plan] Risk: high, part two" },
    ],
  };

  const ok = mountUi({ threads, postsByThread: structuredClone(posts), ownerToken: "owner-abc", localStorageData: { board_token: "dev-human" } });
  await ok.flush();
  (ok.window.selectThread as (id: string) => void)("t1");
  await ok.flush();
  const approve1 = (ok.window.approvePlan as (id: number, author: string) => Promise<void>)(30, "claude-code");
  await ok.flush();
  assert.equal(ok.state.prompts.length, 0, "must use in-page dialog, never window.prompt");
  assert.equal(ok.getEl("tokenDialog").open, true);
  assert.equal(ok.getEl("tokenUsername").disabled, false, "owner mode enables username input for password-manager autofill");
  assert.equal(ok.getEl("tokenUsername").value, "agent-board-owner");
  assert.equal(ok.getEl("tokenInput").getAttribute("name"), "password");
  assert.equal(ok.getEl("tokenInput").getAttribute("autocomplete"), "current-password");
  assert.match(ok.getEl("tokenDialogHint").textContent, /owner token/i);
  assert.match(ok.getEl("tokenDialogHint").textContent, /agent-board owner-token init/);
  assert.doesNotMatch(ok.getEl("tokenDialogHint").textContent, /pnpm board/);
  submitTokenDialog(ok.getEl, " owner-abc ");
  await approve1;
  await ok.flush();
  assert.equal(ok.getEl("tokenDialog").open, false);
  assert.equal(ok.getEl("tokenInput").value, "", "token input cleared after submit");
  assert.deepEqual(ok.state.authHeaders.slice(-2), ["Bearer dev-human", "Bearer owner-abc"]);
  assert.equal(ok.state.storage.get("board_token"), "dev-human", "the owner token is never written to localStorage");
  assert.ok(ok.state.postsByThread.t1.some((p) => p.body === "[approved] plan #30 @claude-code"));
  // A second approval in the same tab reuses the owner token from memory instead of opening the dialog again.
  await (ok.window.approvePlan as (id: number, author: string) => Promise<void>)(31, "claude-code");
  await ok.flush();
  assert.equal(ok.getEl("tokenDialog").open, false, "same tab: no second dialog");
  assert.equal(ok.state.authHeaders.at(-1), "Bearer owner-abc");
  assert.ok(ok.state.postsByThread.t1.some((p) => p.body === "[approved] plan #31 @claude-code"));

  // Cancel button in owner mode rejects with the original 403 text, with no sign-in banner or human prompt.
  const cancel = mountUi({ threads, postsByThread: structuredClone(posts), ownerToken: "owner-abc", localStorageData: {} });
  await cancel.flush();
  (cancel.window.selectThread as (id: string) => void)("t1");
  await cancel.flush();
  const cancelPromise = (cancel.window.approvePlan as (id: number, author: string) => Promise<void>)(30, "claude-code");
  await cancel.flush();
  assert.equal(cancel.getEl("tokenDialog").open, true);
  cancel.getEl("tokenInput").value = "owner-typed-then-cancelled";
  cancel.getEl("tokenCancel").onclick?.();
  await assert.rejects(cancelPromise, /owner_required/);
  assert.equal(cancel.getEl("tokenDialog").open, false);
  assert.equal(cancel.getEl("tokenInput").value, "", "token input cleared on cancel");
  assert.equal(cancel.getEl("signInBanner").hidden, true, "cancelling owner dialog must not show human sign-in banner");
  assert.equal(cancel.state.storage.has("board_token"), false);
  assert.ok(!cancel.state.postsByThread.t1.some((p) => /\[approved\]/.test(p.body)));

  // Esc / native dialog close in owner mode also settles the promise with the 403 error.
  const escPromise = (cancel.window.approvePlan as (id: number, author: string) => Promise<void>)(30, "claude-code");
  await cancel.flush();
  assert.equal(cancel.getEl("tokenDialog").open, true);
  cancel.getEl("tokenDialog").close("");
  let escTimer: ReturnType<typeof setTimeout> | undefined;
  await assert.rejects(
    Promise.race([
      escPromise,
      new Promise<never>((_, rej) => { escTimer = setTimeout(() => rej(new Error("Esc did not settle")), 500); }),
    ]).finally(() => clearTimeout(escTimer)),
    /owner_required/
  );
  assert.equal(cancel.getEl("tokenDialog").open, false);
  assert.equal(cancel.getEl("signInBanner").hidden, true);
});

test("owner gate: a rejected owner token clears it from memory and says so, without opening the human dialog", async () => {
  const threads: MockThread[] = [
    { id: "t1", topic: "T", status: "open", post_count: 1, max_posts: 80, total_usd: 0, auto_turns: 0, max_auto_turns: 6, max_usd: 0.6 },
  ];
  const posts = { t1: [{ id: 30, author_id: "claude-code", stance: "propose", body: "[plan] Risk: high" }] };
  const ui = mountUi({
    threads,
    postsByThread: posts,
    humanToken: "dev-human",
    ownerToken: "owner-abc",
    localStorageData: { board_token: "dev-human" },
  });
  await ui.flush();
  (ui.window.selectThread as (id: string) => void)("t1");
  await ui.flush();
  const p = (ui.window.approvePlan as (id: number, author: string) => Promise<void>)(30, "claude-code");
  await ui.flush();
  assert.equal(ui.getEl("tokenDialog").open, true);
  submitTokenDialog(ui.getEl, "owner-typo");
  await assert.rejects(p, /owner token was not accepted/i);
  assert.equal(ui.getEl("tokenDialog").open, false, "no human-token dialog after bad owner token");
  assert.equal(ui.state.reloads, 0);
  assert.equal(ui.state.storage.get("board_token"), "dev-human");
  assert.ok(!ui.state.postsByThread.t1.some((p) => /\[approved\]/.test(p.body)));
});

test("owner gate: an owner token an older dashboard saved in localStorage is removed at page load", async () => {
  const ui = mountUi({ humanToken: "dev-human", localStorageData: { board_token: "owner-old" } });
  await ui.flush();
  assert.ok(!ui.eventSources[0].url.includes("owner-old"), "the live stream never carries the old owner token");
  assert.equal(ui.getEl("tokenDialog").open, true, "the page asks for the human token via in-page dialog");
  assert.match(ui.getEl("tokenDialogHint").textContent, /human token/i);
  submitTokenDialog(ui.getEl, "dev-human");
  await ui.flush();
  assert.equal(ui.state.storage.get("board_token"), "dev-human");
});

test("sign-in: concurrent 401s open dialog once, refuse owner- token, save trimmed human token, and Sign in button recovers after Cancel", async () => {
  const ok = mountUi({ humanToken: "new-tok", localStorageData: { board_token: "stale" } });
  await ok.flush();
  const requests = ok.state.fetchCalls.length;
  assert.ok(requests >= 2, `page load should fire several requests, saw ${requests}`);
  assert.equal(ok.state.prompts.length, 0, "never calls window.prompt");
  assert.equal(ok.getEl("tokenDialog").open, true);
  assert.equal(ok.getEl("tokenUsername").disabled, true, "human mode disables username input so password managers ignore it");
  assert.equal(ok.getEl("tokenInput").getAttribute("name"), null);
  assert.equal(ok.getEl("tokenInput").getAttribute("autocomplete"), "off");
  assert.match(ok.getEl("tokenDialogHint").textContent, /human token/i);

  // Pasting an owner- token into human sign-in is refused inline and never stored.
  submitTokenDialog(ok.getEl, "owner-secret123");
  await ok.flush();
  assert.equal(ok.getEl("tokenDialog").open, true, "dialog stays open on refused owner token");
  assert.match(ok.getEl("tokenError").textContent, /owner token/i);
  assert.equal(ok.state.storage.get("board_token"), "stale", "owner token must not be written to localStorage");
  assert.equal(ok.state.reloads, 0);

  // Submitting the human token trims, stores, clears input, and reloads.
  submitTokenDialog(ok.getEl, "  new-tok  ");
  await ok.flush();
  assert.equal(ok.getEl("tokenInput").value, "");
  assert.equal(ok.state.storage.get("board_token"), "new-tok");
  assert.equal(ok.state.reloads, 1, "reload so the live stream reconnects with the new token");

  // Cancel on initial load shows #signInBanner without re-prompting, and clicking Sign in recovers.
  const cancel = mountUi({ humanToken: "new-tok", localStorageData: { board_token: "stale" } });
  await cancel.flush();
  assert.equal(cancel.getEl("tokenDialog").open, true);
  cancel.getEl("tokenCancel").onclick?.();
  await cancel.flush();
  assert.equal(cancel.getEl("tokenDialog").open, false);
  assert.equal(cancel.getEl("signInBanner").hidden, false, "Sign in banner must be visible after cancel");
  assert.equal(cancel.state.storage.get("board_token"), "stale", "Cancel stores nothing");
  assert.equal(cancel.state.reloads, 0, "Cancel must not reload");

  // Clicking Sign in re-opens the dialog and lets the user sign in.
  cancel.getEl("signInBtn").onclick?.();
  await cancel.flush();
  assert.equal(cancel.getEl("tokenDialog").open, true, "Sign in button re-opens token dialog");
  submitTokenDialog(cancel.getEl, "new-tok");
  await cancel.flush();
  assert.equal(cancel.state.storage.get("board_token"), "new-tok");
  assert.equal(cancel.state.reloads, 1);

  // Sign the board out after page load: an action's 401 -> Cancel must reject (so callers' finally
  // blocks run) while showing the banner and not reloading or re-prompting.
  const posts = { t1: [{ id: 30, author_id: "claude-code", stance: "propose", body: "[plan] Risk: high" }] };
  const actionOpts: SandboxOptions = { postsByThread: posts, localStorageData: { board_token: "stale" } };
  const actionUi = mountUi(actionOpts);
  await actionUi.flush();
  (actionUi.window.selectThread as (id: string) => void)("t1");
  await actionUi.flush();
  actionOpts.humanToken = "new-tok";
  const actionPromise = (actionUi.window.approvePlan as (id: number, author: string) => Promise<void>)(30, "claude-code");
  await actionUi.flush();
  assert.equal(actionUi.getEl("tokenDialog").open, true);
  actionUi.getEl("tokenCancel").onclick?.();
  let actionTimer: ReturnType<typeof setTimeout> | undefined;
  await assert.rejects(
    Promise.race([
      actionPromise,
      new Promise<never>((_, rej) => { actionTimer = setTimeout(() => rej(new Error("action 401 cancel did not settle")), 500); }),
    ]).finally(() => clearTimeout(actionTimer)),
    /Not signed in/
  );
  assert.equal(actionUi.getEl("signInBanner").hidden, false, "banner shown after action 401 cancel");
  assert.equal(actionUi.state.storage.get("board_token"), "stale");
  assert.equal(actionUi.state.reloads, 0);
  (actionUi.window.selectThread as (id: string) => void)("t1");
  await actionUi.flush();
  assert.equal(actionUi.getEl("tokenDialog").open, false, "Cancel must not re-prompt on subsequent 401");
});

test("ideas: a done [idea] shows a check and the short sha; open ideas and other posts show none; sha is escaped", async () => {
  const sha = "2fc1814aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const { getEl, flush } = mountUi({
    postsByThread: {
      t1: [
        { id: 1, author_id: "claude-code", stance: "propose", body: "[idea] done one", created_at: 1796044235, idea: { status: "done", sha } },
        { id: 2, author_id: "claude-code", stance: "propose", body: "[idea] open one", created_at: 1796044235, idea: { status: "open", sha: null } },
        { id: 3, author_id: "claude-code", stance: "propose", body: "[plan] not an idea", created_at: 1796044235 },
        { id: 4, author_id: "claude-code", stance: "propose", body: "[idea] hostile", created_at: 1796044235, idea: { status: "done", sha: "<img src=x>" } },
      ],
    },
  });
  await flush();
  const html = getEl("posts").innerHTML;
  const postHtml = (id: number) => html.split(`data-id="${id}"`)[1].split('class="post ')[0];
  assert.match(postHtml(1), /class="idea-done"[^>]*title="Done in 2fc1814a+"[^>]*>✅ 2fc1814</);
  assert.doesNotMatch(postHtml(2), /idea-done|✅/);
  assert.doesNotMatch(postHtml(3), /idea-done|✅/);
  assert.ok(!html.includes("<img src=x>"), "sha must be escaped");
});

test("ideas: an SSE idea event refreshes the dashboard so the check appears without a reload", async () => {
  const { eventSources, state, flush } = mountUi();
  await flush();
  const before = state.fetchCalls.length;
  eventSources[0].emit("idea");
  await flush();
  assert.ok(state.fetchCalls.length > before, "an idea event must call refreshAll()");
});

test("ideas: open idea has Close idea button; dialog closes with or without sha; done idea can be reopened", async () => {
  const { getEl, window, state, flush } = mountUi({
    postsByThread: {
      t1: [
        { id: 10, author_id: "human", stance: "propose", body: "[idea] Add dark mode toggle\nMore details", created_at: 1796044235, idea: { status: "open", sha: null } },
        { id: 11, author_id: "human", stance: "propose", body: "[idea] Second idea", created_at: 1796044236, idea: { status: "open", sha: null } },
      ],
    },
  });
  await flush();

  const postHtml = (id: number) => getEl("posts").innerHTML.split(`data-id="${id}"`)[1].split('class="post ')[0];
  assert.match(postHtml(10), /class="chip idea-close-btn"[^>]*>Close idea</);
  assert.doesNotMatch(postHtml(10), /idea-reopen-btn/);

  // Close #10 without a SHA
  (window.openCloseIdeaDialog as (id: number) => void)(10);
  assert.equal(getEl("closeIdeaDialog").open, true);
  assert.match(getEl("ciPreview").textContent, /#10 — Add dark mode toggle/);
  getEl("ciSha").value = "";
  await (getEl("closeIdeaForm") as any).onsubmit({ preventDefault() {} });
  await flush();
  assert.equal(getEl("closeIdeaDialog").open, false);
  assert.deepEqual(state.postRequests.at(-1), { path: "/api/posts/10/idea", method: "POST", body: { status: "done" } });
  assert.match(postHtml(10), /class="idea-done"[^>]*>✅ Done</);
  assert.match(postHtml(10), /class="chip idea-reopen-btn"[^>]*>Reopen</);

  // Close #11 with a SHA
  (window.openCloseIdeaDialog as (id: number) => void)(11);
  getEl("ciSha").value = "abc1234";
  await (getEl("closeIdeaForm") as any).onsubmit({ preventDefault() {} });
  await flush();
  assert.deepEqual(state.postRequests.at(-1), { path: "/api/posts/11/idea", method: "POST", body: { status: "done", sha: "abc1234" } });
  assert.match(postHtml(11), /✅ abc1234/);

  // Reopen #10
  await (window.reopenIdea as (id: number) => Promise<void>)(10);
  await flush();
  assert.deepEqual(state.postRequests.at(-1), { path: "/api/posts/10/idea", method: "POST", body: { status: "open" } });
  assert.match(postHtml(10), /class="chip idea-close-btn"[^>]*>Close idea</);
});

test("ideas: Close idea dialog keeps open and shows inline error on API failure", async () => {
  const { getEl, window, flush } = mountUi({
    postsByThread: {
      t1: [{ id: 10, author_id: "human", stance: "propose", body: "[idea] Test", created_at: 1796044235, idea: { status: "open", sha: null } }],
    },
    ideaError: "Commit deadbeef is not merged into main",
  });
  await flush();
  (window.openCloseIdeaDialog as (id: number) => void)(10);
  getEl("ciSha").value = "deadbeef";
  await (getEl("closeIdeaForm") as any).onsubmit({ preventDefault() {} });
  assert.equal(getEl("closeIdeaDialog").open, true);
  assert.match(getEl("ciError").textContent, /not merged into main/);
});

test("post collapse: individual toggle persists in localStorage and shows single-line preview + until-found body", async () => {
  const posts = {
    t1: [
      { id: 1, author_id: "human", stance: "propose", body: "[idea] Line one\nLine two\nLine three", created_at: 1796044235 },
      { id: 2, author_id: "claude-code", stance: "support", body: "Second post body", created_at: 1796044236 },
    ],
  };
  const first = mountUi({ postsByThread: structuredClone(posts) });
  await first.flush();

  assert.match(first.getEl("header").innerHTML, /id="collapseAllBtn"[^>]*aria-label="Collapse all posts"/);
  assert.doesNotMatch(first.getEl("header").innerHTML, /id="collapseAllBtn"[^>]*disabled/);
  assert.match(first.getEl("header").innerHTML, /id="expandAllBtn"[^>]*aria-label="Expand all posts"[^>]*disabled/);

  (first.window.togglePostCollapse as (id: number) => void)(1);
  assert.equal(first.state.storage.get("board_collapsed_posts"), '["1"]');
  const post1Html = first.getEl("posts").innerHTML.split('data-id="1"')[1].split('data-id="2"')[0];
  assert.match(post1Html, /aria-expanded="false"/);
  assert.match(post1Html, /class="post-preview"/);
  assert.match(post1Html, /Line one Line two Line three/);
  assert.match(post1Html, /hidden="until-found"/);

  // Re-mount with persisted localStorage: post #1 stays collapsed
  const second = mountUi({
    postsByThread: structuredClone(posts),
    localStorageData: { board_token: "dev-human", board_collapsed_posts: '["1"]' },
  });
  await second.flush();
  const post1Reloaded = second.getEl("posts").innerHTML.split('data-id="1"')[1].split('data-id="2"')[0];
  assert.match(post1Reloaded, /aria-expanded="false"/);
  assert.match(post1Reloaded, /hidden="until-found"/);

  // Collapse all / Expand all
  (second.window.collapseAllPosts as () => void)();
  assert.deepEqual(JSON.parse(second.state.storage.get("board_collapsed_posts") || "[]").sort(), ["1", "2"]);
  assert.match(second.getEl("header").innerHTML, /id="collapseAllBtn"[^>]*disabled/);
  assert.doesNotMatch(second.getEl("header").innerHTML, /id="expandAllBtn"[^>]*disabled/);

  (second.window.expandAllPosts as () => void)();
  assert.equal(second.state.storage.get("board_collapsed_posts"), "[]");
  assert.doesNotMatch(second.getEl("header").innerHTML, /id="collapseAllBtn"[^>]*disabled/);
  assert.match(second.getEl("header").innerHTML, /id="expandAllBtn"[^>]*disabled/);
});

test("ideas: a closed idea starts collapsed and greyed; opening it is remembered; open ideas stay expanded", async () => {
  const posts = {
    t1: [
      { id: 1, author_id: "human", stance: "propose", body: "[idea] Closed one\nLong details", created_at: 1796044235, idea: { status: "done", sha: null } },
      { id: 2, author_id: "human", stance: "propose", body: "[idea] Open one", created_at: 1796044236, idea: { status: "open", sha: null } },
    ],
  };
  const first = mountUi({ postsByThread: structuredClone(posts) });
  await first.flush();
  const postHtml = (ui: typeof first, id: number) => ui.getEl("posts").innerHTML.split(`data-id="${id}"`)[0].split("<div ").at(-1) + ui.getEl("posts").innerHTML.split(`data-id="${id}"`)[1].split('<div class="post ')[0];

  assert.match(postHtml(first, 1), /class="post [^"]*collapsed[^"]*idea-closed"/);
  assert.match(postHtml(first, 1), /class="post-preview"[\s\S]*Closed one Long details/);
  assert.match(postHtml(first, 1), /hidden="until-found"/);
  assert.doesNotMatch(postHtml(first, 2), /collapsed|idea-closed/);

  // Opening the closed idea is stored as an exception; the reader's collapsed list stays clean.
  (first.window.togglePostCollapse as (id: number) => void)(1);
  assert.equal(first.state.storage.get("board_expanded_ideas"), '["1"]');
  assert.equal(first.state.storage.get("board_collapsed_posts"), "[]");
  assert.doesNotMatch(postHtml(first, 1), /hidden="until-found"/);
  assert.match(postHtml(first, 1), /idea-closed/, "an opened closed idea stays greyed");

  const second = mountUi({
    postsByThread: structuredClone(posts),
    localStorageData: { board_token: "dev-human", board_expanded_ideas: '["1"]' },
  });
  await second.flush();
  assert.doesNotMatch(postHtml(second, 1), /hidden="until-found"/, "the opened idea stays open after reload");

  (second.window.collapseAllPosts as () => void)();
  assert.equal(second.state.storage.get("board_expanded_ideas"), "[]");
  assert.equal(second.state.storage.get("board_collapsed_posts"), '["2"]');
  (second.window.expandAllPosts as () => void)();
  assert.equal(second.state.storage.get("board_expanded_ideas"), '["1"]');
  assert.equal(second.state.storage.get("board_collapsed_posts"), "[]");
});

test("formatPostBody: styles inline code and fenced code blocks while escaping HTML", () => {
  const { ui } = mountUi();
  const inline = ui.formatPostBody("Run `pnpm test` & check <script>alert(1)</script>");
  assert.equal(inline, "Run <code>pnpm test</code> &amp; check &lt;script&gt;alert(1)&lt;/script&gt;");

  const fenced = ui.formatPostBody("Before\n```ts\nconst x = 1 < 2;\n```\nAfter `ok`");
  assert.equal(
    fenced,
    'Before\n<pre class="post-code-block" data-lang="ts"><code>const x = 1 &lt; 2;</code></pre>\nAfter <code>ok</code>'
  );
});

test("theme and inspector: color-scheme meta, toggleTheme, and collapsible inspector persist in localStorage", async () => {
  assert.match(UI_HTML, /<meta name="color-scheme" content="light dark"/);
  assert.match(UI_HTML, /id="themeToggleBtn"/);

  const { window, getEl, state, flush } = mountUi({
    localStorageData: { board_token: "dev-human" },
  });
  await flush();

  // Default system scheme in mock is "light" -> toggling switches to "dark" and stores override
  (window.toggleTheme as () => void)();
  assert.equal(state.storage.get("color-scheme"), "dark");

  // Inspector toggle persists collapsed state and keeps icon button accessible
  assert.match(getEl("header").innerHTML, /id="inspectorToggleBtn"[^>]*aria-label="Inspector panel"[^>]*aria-pressed="true"/);
  (window.toggleInspector as () => void)();
  assert.equal(state.storage.get("board_inspector_collapsed"), "1");
});

test("approve button: switches to disabled Approved once the plan is approved by human", async () => {
  const { window, getEl, flush } = mountUi({
    postsByThread: {
      t1: [
        { id: 10, author_id: "claude-code", stance: "propose", body: "[plan] First plan\nRisk: high", created_at: 1796044235 },
        { id: 11, author_id: "claude-code", stance: "propose", body: "[plan] Second plan\nRisk: high", created_at: 1796044236 },
        { id: 12, author_id: "human", stance: "support", body: "[approved] plan #10 @claude-code", created_at: 1796044237 },
      ],
    },
  });
  await flush();

  const html = getEl("posts").innerHTML;
  assert.match(html, /data-plan-id="10"[^>]*aria-label="Plan #10 approved"[^>]*disabled>Approved</);
  assert.match(html, /data-plan-id="11"[^>]*aria-label="Approve plan #11"[^>]*>Approve</);
  assert.doesNotMatch(html, /data-plan-id="11"[^>]*disabled/);

  // Clicking Approve on plan #11 switches it to Approved (disabled) after refresh
  await (window.approvePlan as (id: number, author: string) => Promise<void>)(11, "claude-code");
  await flush();
  const afterHtml = getEl("posts").innerHTML;
  assert.match(afterHtml, /data-plan-id="11"[^>]*aria-label="Plan #11 approved"[^>]*disabled>Approved</);
});

test("mobile layout: single-column CSS, back button, thread switching, and modal inspector drawer", async () => {
  assert.match(UI_HTML, /@media\s*\(max-width:\s*768px\)/);
  assert.match(UI_HTML, /id="inspectorCloseBtn"/);
  assert.match(UI_HTML, /\.mobile-back-btn/);
  assert.match(UI_HTML, /min-block-size:\s*2\.75rem/);

  const { window, bodyEl, mainEl, getEl, state, flush } = mountUi({
    mobile: true,
    localStorageData: { board_token: "dev-human" },
  });
  await flush();

  // Starts on thread view with back button and closed inspector drawer
  assert.equal(bodyEl.getAttribute("data-mobile-view"), "thread");
  assert.match(getEl("header").innerHTML, /id="mobileBackBtn"[^>]*aria-label="Back to threads"/);
  assert.match(getEl("header").innerHTML, /id="inspectorToggleBtn"[^>]*aria-pressed="false"[^>]*aria-expanded="false"/);
  assert.equal(getEl("inspector").getAttribute("role"), "dialog");
  assert.equal(bodyEl.classList.contains("mobile-inspector-open"), false);

  // Opening inspector on mobile sets dialog modality, makes background inert, and does not alter desktop localStorage
  (window.toggleInspector as () => void)();
  assert.equal(bodyEl.classList.contains("mobile-inspector-open"), true);
  assert.equal(getEl("inspector").getAttribute("aria-modal"), "true");
  assert.equal(getEl("sidebar").inert, true);
  assert.equal(mainEl.inert, true);
  assert.equal(state.storage.get("board_inspector_collapsed"), undefined);

  // Closing inspector restores background interactivity
  (window.closeMobileInspector as () => void)();
  assert.equal(bodyEl.classList.contains("mobile-inspector-open"), false);
  assert.equal(getEl("inspector").getAttribute("aria-modal"), null);
  assert.equal(getEl("sidebar").inert, false);
  assert.equal(mainEl.inert, false);

  // Back button switches to thread list; selecting a thread returns to thread view
  (window.showMobileThreads as () => void)();
  assert.equal(bodyEl.getAttribute("data-mobile-view"), "threads");

  (window.selectThread as (id: string) => void)("t1");
  await flush();
  assert.equal(bodyEl.getAttribute("data-mobile-view"), "thread");
});

test("done thread: stays above collapsed Closed with done badge, composer enabled, Approve disabled, header has Close + Reopen, ntTurns placeholder is 12", async () => {
  const { ui, getEl, window, flush } = mountUi({
    threads: [
      { id: "t-closed", topic: "Closed", constraints: "", status: "closed", max_posts: 80, max_usd: 0.6, auto_turns: 0, max_auto_turns: 12, post_count: 2, total_usd: 0, active_leases: 0, project_id: "p1" },
      { id: "t-done", topic: "Finished work", constraints: "", status: "done", max_posts: 80, max_usd: 0.6, auto_turns: 0, max_auto_turns: 12, post_count: 5, total_usd: 0, active_leases: 0, project_id: "p1" },
      { id: "t-open", topic: "Active", constraints: "", status: "open", max_posts: 80, max_usd: 0.6, auto_turns: 0, max_auto_turns: 12, post_count: 1, total_usd: 0, active_leases: 0, project_id: "p1" },
    ],
    projects: [{ id: "p1", name: "P1", repo_path: "/tmp/p1", base_branch: "main", high_risk_files: [], open_count: 1, done_count: 1, closed_count: 1 }],
    postsByThread: {
      "t-done": [{ id: 10, author_id: "antigravity", stance: "propose", body: "[plan] Risk: high", created_at: 1000 }],
    },
  });
  await flush();

  // New-thread max_auto_turns placeholder and hint both say 12.
  assert.match(UI_HTML, /id="ntTurns"[^>]*placeholder="12"/);
  assert.match(UI_HTML, /id="ntTurnsHint"[^>]*>1–20\. Blank keeps the default of 12\.</);

  // Project settings danger section counts open + done + closed threads (1 + 1 + 1 = 3).
  await (window.openProjectSettings as (id: string) => Promise<void>)("p1");
  assert.match(getEl("psDanger").innerHTML, /3 thread\(s\)/);

  // sortThreads keeps open and done ahead of closed.
  assert.deepEqual(
    plain(ui.sortThreads([{ id: "c", status: "closed" }, { id: "d", status: "done" }, { id: "o", status: "open" }]).map((t: MockThread) => t.id)),
    ["o", "d", "c"]
  );

  // Sidebar renders t-done outside <details class="closed-group"> with a done badge.
  const sidebar = getEl("threads").innerHTML;
  const closedIdx = sidebar.indexOf("closed-group");
  assert.ok(closedIdx > 0, "closed group exists");
  assert.ok(sidebar.indexOf("t-done") < closedIdx, "done thread stays above collapsed Closed group");
  assert.match(sidebar, /class="badge done-badge">done</);

  // Selecting t-done keeps composer enabled, disables Approve, and offers both Close thread and Reopen.
  (window.selectThread as (id: string) => void)("t-done");
  await flush();
  const header = getEl("header").innerHTML;
  assert.match(header, /class="badge done-badge">done</);
  assert.match(header, /closeThread\('t-done'\)/);
  assert.match(header, /reopenThread\('t-done'\)/);
  assert.equal(getEl("body").disabled, false, "owner can still post on a done thread");
  assert.equal(getEl("sendBtn").disabled, false);
  assert.match(getEl("posts").innerHTML, /approve-btn[^>]*disabled/);
});

test("signed out: + New Project opens sign-in instead of the form, and a 401 on submit shows an error and re-enables", async () => {
  const ui = mountUi({ humanToken: "new-tok", localStorageData: { board_token: "stale" } });
  await ui.flush();
  ui.getEl("tokenCancel").onclick?.();
  await ui.flush();
  assert.equal(ui.getEl("signInBanner").hidden, false);

  ui.getEl("newProjectBtn").onclick?.();
  await ui.flush();
  assert.equal(ui.getEl("tokenDialog").open, true, "signed out: + New Project asks for the token");
  assert.equal(ui.getEl("newProjectDialog").open, false, "signed out: the form stays closed");
  ui.getEl("tokenCancel").onclick?.();
  await ui.flush();
  assert.equal(ui.getEl("newProjectDialog").open, false, "cancelling sign-in never opens the form");
  assert.equal(ui.getEl("signInBanner").hidden, false, "still signed out after cancel");
  assert.equal(ui.state.reloads, 0);

  // A form already open when the token stopped working: submit must settle, not hang.
  ui.getEl("npPath").value = "/repos/cool-app";
  ui.getEl("npId").value = "cool-app";
  let submitTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    (ui.getEl("newProjectForm") as unknown as { onsubmit: (e: unknown) => Promise<void> }).onsubmit({ preventDefault() {} }),
    new Promise<never>((_, rej) => { submitTimer = setTimeout(() => rej(new Error("signed-out submit never settled")), 500); }),
  ]).finally(() => clearTimeout(submitTimer));
  assert.match(ui.getEl("npError").textContent, /Not signed in/);
  assert.equal(ui.getEl("npSubmit").disabled, false, "Register project is usable again");
  assert.equal(ui.getEl("tokenDialog").open, false, "no re-prompt loop on the submit's 401");
});

test("sandbox: meta.sandbox shows a SANDBOX badge on any port, never STABLE", async () => {
  const ui = mountUi({ port: "4799", meta: { ...SOLO_META, stable_port: 4799, sandbox: true } });
  await ui.flush();
  assert.equal(ui.getEl("envBadge").textContent, "SANDBOX :4799");
  assert.match(ui.getEl("envBadge").className, /env-sandbox/);
  assert.doesNotMatch(ui.getEl("envBadge").className, /env-stable/);
  assert.equal(ui.ui.envBadge("4787", 4787, true).env, "SANDBOX", "sandbox wins even on the stable port");
  assert.equal(ui.ui.envBadge("", 4787, true).label, "SANDBOX");
  assert.equal(ui.ui.envBadge("4787", 4787, false).env, "STABLE");
  assert.match(UI_HTML, /\.env-sandbox\s*\{/);
});

test("sidebar shows the project slug after the name only when they differ, escaped", async () => {
  const { getEl, flush } = mountUi({
    projects: [
      { id: "my-app", name: "My App", repo_path: "/r/a", base_branch: "main", high_risk_files: [] },
      { id: "same", name: "same", repo_path: "/r/b", base_branch: "main", high_risk_files: [] },
      { id: "no-name", name: "", repo_path: "/r/c", base_branch: "main", high_risk_files: [] },
      { id: "x-ss", name: "<b>bold</b>", repo_path: "/r/d", base_branch: "main", high_risk_files: [] },
    ],
    threads: [],
    postsByThread: {},
  });
  await flush();
  const html = getEl("threads").innerHTML;
  assert.match(html, /class="project-slug"[^>]*>my-app</);
  assert.doesNotMatch(html, /class="project-slug"[^>]*>same</, "no slug when it equals the name");
  assert.doesNotMatch(html, /class="project-slug"[^>]*>no-name</, "no slug when the name is empty (the slug is the name)");
  assert.match(html, /class="project-slug"[^>]*>x-ss</);
  assert.doesNotMatch(html, /<b>bold<\/b>/);
});

test("project settings: health-row actions keep their buttons on one line", () => {
  const css = /\.health-row-actions\s*\{([^}]*)\}/.exec(UI_HTML)?.[1] ?? "";
  assert.match(css, /white-space:\s*nowrap/);
  assert.match(css, /flex-shrink:\s*0/);
  assert.match(UI_HTML, /class="health-row-actions"/);
  // On a phone the label must keep a floor width (actions drop below it) instead of shrinking to one letter.
  assert.match(UI_HTML, /\.health-row\s*\{\s*flex-wrap:\s*wrap;\s*\}/);
  assert.match(UI_HTML, /\.health-row > span:first-child\s*\{\s*flex:\s*1 1 \d+(?:\.\d+)?rem;/);
});

test("posts: Hide button and ultra-thin hidden stub with Unhide link", async () => {
  const { window: win, getEl, flush } = mountUi({
    threads: [{ id: "general", topic: "General", status: "open", post_count: 2, max_posts: 80, total_usd: 0, max_usd: 0.6, auto_turns: 0, max_auto_turns: 12 }],
    postsByThread: {
      general: [
        { id: 1, author_id: "human", stance: "question", body: "Visible post body", created_at: 1700000000, hidden_at: null },
        { id: 2, author_id: "monitor", stance: "synthesize", body: "Noisy alert", created_at: 1700000010, hidden_at: 1700000099 },
      ],
    },
  });
  await flush();

  const html = getEl("posts").innerHTML;
  // Visible post #1 has Hide button and body.
  assert.match(html, /class="chip post-hide-btn"[^>]*onclick="setPostHidden\(1, true, this\)"[^>]*>Hide<\/button>/);
  assert.match(html, /Visible post body/);

  // Hidden post #2 renders as ultra-thin stub with Unhide link and no body.
  assert.match(html, /class="post hidden-post" data-id="2" data-hidden="true"/);
  assert.match(html, /#2 monitor · hidden/);
  assert.match(html, /class="post-unhide-link"[^>]*onclick="setPostHidden\(2, false, this\)"[^>]*>Unhide<\/button>/);
  assert.doesNotMatch(html, /Noisy alert/);

  // Expand all / Collapse all must not unhide hidden post #2.
  (win.expandAllPosts as () => void)();
  assert.match(getEl("posts").innerHTML, /class="post hidden-post" data-id="2"/);
  assert.doesNotMatch(getEl("posts").innerHTML, /Noisy alert/);

  // Clicking Hide on post #1 calls POST /api/posts/1/hide and swaps it to the hidden stub.
  await (win.setPostHidden as (id: number, hidden: boolean, btn: any) => Promise<void>)(1, true, { disabled: false });
  await flush();
  assert.match(getEl("posts").innerHTML, /class="post hidden-post" data-id="1" data-hidden="true"/);
  assert.doesNotMatch(getEl("posts").innerHTML, /Visible post body/);

  // Clicking Unhide on post #1 restores it.
  await (win.setPostHidden as (id: number, hidden: boolean, btn: any) => Promise<void>)(1, false, { disabled: false });
  await flush();
  assert.match(getEl("posts").innerHTML, /Visible post body/);
  assert.doesNotMatch(getEl("posts").innerHTML, /class="post hidden-post" data-id="1"/);
});
