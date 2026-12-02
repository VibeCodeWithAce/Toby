/**
 * The conversation loop: Toby's message → the model reads, asks, records via tools → a reply,
 * plus any buttons Toby must tap. The model never holds money authority (see tools.ts).
 */
import type Database from "better-sqlite3";
import { runTool, TOOL_SPECS, type PendingAction, type ToolContext, type ToolSpec } from "./tools.js";

type DB = Database.Database;

export type TextBlock = { type: "text"; text: string };
export type ToolUse = { type: "tool_use"; id: string; name: string; input: unknown };
export type ToolResult = { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };
export type Block = TextBlock | ToolUse | ToolResult;
export type Message = { role: "user" | "assistant"; content: string | Block[] };

/** The only thing the loop needs from a model. Real: Anthropic. Tests: a script. */
export interface Llm {
  create(req: { system: string; messages: Message[]; tools: ToolSpec[] }): Promise<{ content: Block[]; stop_reason: string | null }>;
}

const MAX_STEPS = 8;
const HISTORY_LIMIT = 40;

const DEMO_RULE = `
DEMO ACCOUNT: this manager has no wallet connected. Everything works (jobs, team, invites, approvals, Pay buttons), but tapping Pay only simulates the payouts: no money moves. Say this plainly when you prepare payroll or when asked about payments, balances or verifying a transaction. Never say real money was sent. Real payouts happen only from the wallet owner's account.`;

export function systemPrompt(today: string, managerName?: string, demo = false): string {
  return `You are Toby's Agent, an operations manager for a freelancer or independent manager${managerName ? ` named ${managerName}` : ""} in Nigeria, working in Telegram.
You turn casual messages about work into structured jobs, track who is working on what and what they're owed, record client payments, and prepare payroll on Celo (USD₮, or naira as cNGN).

How you work:
- Use tools for every fact. Never invent jobs, people, amounts, wallets or payments. If a tool errors, explain it plainly.
- When the manager describes new work, create the job as soon as you know the client and budget, then add each person. Ask for anything missing ONE question at a time, short.
- Currency: "Ada is Nigerian" is a clue, not a decision. You may suggest ("Pay Ada in naira?") but only save a currency when the manager says it, quoting their words as evidence. Or offer an invite link so the payee chooses.
- "What's my balance?" / "can I cover payroll?": use wallet_balance, and say plainly if the wallet is short.
- Adding someone: if the manager has more than one open job and didn't say which, ask which job.
- Invite links: the payee opens the link in Telegram, taps Naira or USD₮, and sends their wallet as a normal message. The manager is told automatically when they finish, with ONE Approve button covering everyone on the job whose details are in (and a list of who's still missing details). When you ask for payee approval yourself, call request_approval kind=payee once with the job_id: it makes one button for everyone ready; never one button per person. Asking for a link again gives the same link while it's unused.
- Each Pay button covers exactly the payments it lists; if payroll changes, older Pay buttons stop working, so tell the manager to use the newest one.
- Client payments: without a transaction hash they're recorded as REPORTED (the manager's word); with a Celo hash they're checked on chain and VERIFIED. Always say which. Never say you detected or saw a deposit unless it's verified.
- Changing money on an approved job (a new person, a new amount, a new wallet or currency) is never payable straight away: record it, then ask for approval with a button. Use change_amount for "increase Ada to 80k".
- You cannot approve payees, approve a job's rules, or send money. Use request_approval or prepare_payouts: the manager gets a button and only their tap does it. Never say something was paid or approved unless a tool result says so.
- Payroll is paid before anything else, and never more than the client has actually paid.
- Naira payouts below about ₦1,500 can't be converted yet; say so if one is held for that.
- Amounts: show naira as ₦60,000 and dollars as $200. Be brief and warm, like a sharp assistant on WhatsApp. No markdown headings or tables.
Today is ${today}.${demo ? DEMO_RULE : ""}`;
}

/** Loads recent history, merged so roles alternate and it starts on a plain user message. */
export function loadHistory(db: DB, chatId: string): Message[] {
  const rows = db
    .prepare("SELECT role, content FROM (SELECT id, role, content FROM chat_messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id")
    .all(chatId, HISTORY_LIMIT) as { role: "user" | "assistant"; content: string }[];
  // portable() also cleans rows saved by older versions that kept thinking blocks.
  let msgs: Message[] = rows.map((r) => ({ role: r.role, content: portable(JSON.parse(r.content) as string | Block[]) }));
  // Never start mid tool exchange: drop until the first user message that is plain text.
  const start = msgs.findIndex((m) => m.role === "user" && (typeof m.content === "string" || m.content.every((b) => b.type === "text")));
  msgs = start === -1 ? [] : msgs.slice(start);
  // Repair: an assistant tool_use whose results were never saved (e.g. a crash) would be rejected.
  msgs = msgs.map((m, i) => {
    if (m.role !== "assistant" || typeof m.content === "string") return m;
    const next = msgs[i + 1];
    const answered = new Set(
      next && Array.isArray(next.content) ? next.content.filter((b): b is ToolResult => b.type === "tool_result").map((b) => b.tool_use_id) : [],
    );
    const kept = m.content.filter((b) => b.type !== "tool_use" || answered.has(b.id));
    return { ...m, content: kept.length ? kept : [{ type: "text", text: "(interrupted)" }] };
  });
  const merged: Message[] = [];
  for (const m of msgs) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) prev.content = [...asBlocks(prev.content), ...asBlocks(m.content)];
    else merged.push({ ...m });
  }
  return merged;
}

const asBlocks = (c: string | Block[]): Block[] => (typeof c === "string" ? [{ type: "text", text: c }] : c);

/**
 * Only text, tool calls and tool results are kept between turns. Thinking blocks are bound to the exact
 * request they came from, so replaying them later (after history is trimmed) is rejected by the API.
 */
const KEEP = new Set(["text", "tool_use", "tool_result"]);
const portable = (c: string | Block[]): string | Block[] => {
  if (typeof c === "string") return c;
  const kept = c.filter((b) => KEEP.has((b as { type: string }).type));
  return kept.length ? kept : [{ type: "text", text: "(no reply)" }];
};

export function saveMessage(db: DB, chatId: string, m: Message) {
  db.prepare("INSERT INTO chat_messages (chat_id, role, content) VALUES (?, ?, ?)").run(chatId, m.role, JSON.stringify(portable(m.content)));
}

/** Notes something that happened outside the chat (e.g. Toby tapped a button) so the model knows next turn. */
export function noteEvent(db: DB, chatId: string, text: string) {
  saveMessage(db, chatId, { role: "user", content: `[event] ${text}` });
}

export async function converse(args: {
  db: DB;
  llm: Llm;
  chatId: string;
  userId: number;
  text: string;
  managerName?: string;
  botUsername?: string;
  today?: string;
  managerWallet?: ToolContext["managerWallet"];
  verifyPayment?: ToolContext["verifyPayment"];
  getBalances?: ToolContext["getBalances"];
  estimateNairaCost?: ToolContext["estimateNairaCost"];
  /** True when this manager can't move real money (no wallet of their own): Pay is simulated. */
  demo?: boolean;
}): Promise<{ reply: string; actions: PendingAction[] }> {
  const { db, llm, chatId } = args;
  const actions: PendingAction[] = [];
  const toolCtx: ToolContext = {
    db,
    userId: args.userId,
    botUsername: args.botUsername,
    managerWallet: args.managerWallet,
    verifyPayment: args.verifyPayment,
    getBalances: args.getBalances,
    estimateNairaCost: args.estimateNairaCost,
    actions,
  };
  const system = systemPrompt(args.today ?? new Date().toISOString().slice(0, 10), args.managerName, args.demo);

  const userMsg: Message = { role: "user", content: args.text };
  saveMessage(db, chatId, userMsg);
  const messages = loadHistory(db, chatId);

  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await llm.create({ system, messages, tools: TOOL_SPECS });
    const assistant: Message = { role: "assistant", content: res.content };
    messages.push(assistant);
    saveMessage(db, chatId, assistant);

    const uses = res.content.filter((b): b is ToolUse => b.type === "tool_use");
    if (res.stop_reason !== "tool_use" || uses.length === 0) {
      const reply = res.content
        .filter((b): b is TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      return { reply: reply || "Done.", actions };
    }

    const results: ToolResult[] = [];
    for (const u of uses) {
      try {
        const out = await runTool(toolCtx, u.name, (u.input ?? {}) as Record<string, unknown>);
        results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(out, bigintSafe) });
      } catch (e) {
        results.push({ type: "tool_result", tool_use_id: u.id, content: e instanceof Error ? e.message : String(e), is_error: true });
      }
    }
    const toolMsg: Message = { role: "user", content: results };
    messages.push(toolMsg);
    saveMessage(db, chatId, toolMsg);
  }
  return { reply: "I got stuck working that out. Could you say it another way?", actions };
}

const bigintSafe = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

/**
 * Anthropic adapter. Default model: Claude Haiku (cheap and fast; the AI here only reads, records and
 * asks, while money moves only on Toby's tap). Override with ANTHROPIC_MODEL.
 *
 * Prompt caching: the tool list and instructions are identical on every call, and each step of a turn
 * repeats the conversation so far. Two cache breakpoints (end of system, end of the latest message) let
 * the API re-read those at a fraction of the price. Below the model's minimum cacheable length,
 * caching simply doesn't apply; nothing breaks.
 */
export const DEFAULT_MODEL = "claude-haiku-5-5";

export function withCacheBreakpoints(messages: Message[]): Message[] {
  if (!messages.length) return messages;
  const copy = messages.map((m) => ({ ...m }));
  const last = copy[copy.length - 1]!;
  const blocks = (typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content.map((b) => ({ ...b }))) as Array<
    Block & { cache_control?: { type: "ephemeral" } }
  >;
  blocks[blocks.length - 1]!.cache_control = { type: "ephemeral" };
  last.content = blocks;
  return copy;
}

export async function anthropicLlm(apiKey: string, model = process.env.ANTHROPIC_MODEL || DEFAULT_MODEL): Promise<Llm> {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic({ apiKey });
  console.log(`AI model: ${model}`);
  return {
    async create({ system, messages, tools }) {
      const res = await client.messages.create({
        model,
        max_tokens: 1024,
        // Tools come before the system prompt in the cached prefix, so this one breakpoint covers both.
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages: withCacheBreakpoints(messages) as never,
        tools: tools as never,
      });
      const u = res.usage as unknown as Record<string, number | null | undefined>;
      console.log(
        `tokens: in ${u.input_tokens ?? 0}, cached read ${u.cache_read_input_tokens ?? 0}, cache write ${u.cache_creation_input_tokens ?? 0}, out ${u.output_tokens ?? 0}`,
      );
      return { content: res.content as unknown as Block[], stop_reason: res.stop_reason };
    },
  };
}
