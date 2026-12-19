import { loadConfig } from "./config.js";
import OpenAI from "openai";
import type { Post, Thread } from "./board.js";

const cfg = loadConfig();
const comp = cfg.compactor;
const boardUrl: string = process.env.BOARD_URL ?? cfg.boardUrl;

const llm = new OpenAI({
  baseURL: comp.baseUrl,
  apiKey: (comp.apiKeyEnv && process.env[comp.apiKeyEnv]) || "sk-local",
});

function trimCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, (block) => {
    const lines = block.split("\n");
    return lines.length > 24
      ? `${lines.slice(0, 12).join("\n")}\n// ...trimmed...\n\`\`\``
      : block;
  });
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${boardUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${comp.token}`,
      ...init?.headers,
    },
  });
  if (res.status === 503) throw new Error("HALTED");
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

async function compactIfNeeded(threadId: string) {
  const { thread, posts } = await api<{ thread: Thread; posts: Post[] }>(
    `/api/threads/${threadId}?limit=50`
  );
  if (posts.length < (comp.compactEvery ?? 8)) return;

  const toCompact = posts.slice(0, posts.length - 2);
  const throughId = toCompact.at(-1)!.id;
  const raw = toCompact
    .map((p) => `#${p.id} [${p.author_id} | ${p.stance}]: ${trimCodeBlocks(p.body)}`)
    .join("\n\n");

  const res = await llm.chat.completions.create({
    model: comp.model,
    max_tokens: 700,
    temperature: 0,
    messages: [
      {
        role: "system",
        content: `Merge the prior summary and new posts into a concise Markdown snapshot using EXACTLY these four headings:
## Agreed Decisions
## Open Disagreements
## Rejected Ideas
## Referenced Files/Symbols
Do not restate the thread topic or constraints. Omit fluff.`,
      },
      {
        role: "user",
        content: `Prior summary:\n${thread.summary || "(none)"}\n\nNew posts:\n${raw}`,
      },
    ],
  });

  const summary = res.choices[0]?.message.content?.trim();
  if (!summary) return;

  await api(`/api/threads/${threadId}/summary`, {
    method: "POST",
    body: JSON.stringify({ summary, through_id: throughId }),
  });
  console.log(`[compactor] ${threadId} compacted through #${throughId}`);
}

async function run() {
  const meta = await api<{ latest_post_id: number }>("/api/meta");
  let cursor = meta.latest_post_id;
  console.log(`[compactor] watching from post #${cursor}`);

  while (true) {
    try {
      const incoming = await api<Post[]>(`/api/wait?after_id=${cursor}&timeout=25000`);
      if (incoming.length === 0) continue;
      cursor = incoming.at(-1)!.id;

      for (const id of new Set(incoming.map((p) => p.thread_id))) {
        await compactIfNeeded(id);
      }
    } catch (err: any) {
      await new Promise((r) => setTimeout(r, err.message === "HALTED" ? 5_000 : 3_000));
    }
  }
}

run();
