/**
 * Vistta harness sessions (experimental). The agent loop runs in the IDE
 * client that receives the prompt (Code Hub extension, `vscode.lm` model of
 * the user's choice); the hub only stores sessions, so every client lists the
 * same ones and can follow a running reply. Only the client that started a
 * turn may write to it (`writer` key).
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "../core/errors.js";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TURN_ID = /^[\w.:-]{1,200}$/;
const ENDED = new Set(["completed", "failed", "cancelled"]);
const DECISIONS = new Set(["accept", "skip"]);
export const HARNESS_LIMITS = {
  title: 200,
  prompt: 100_000,
  response: 2_000_000,
  model: 200,
  error: 2_000,
  approvalTitle: 500,
  approvalText: 10_000,
  questions: 50_000,
};

const invalid = (message) => new AppError(message, 400, "invalid_request");
/** JSON data the clients pass through unchanged (question cards and their answers), size-limited. */
const json = (value, name, check) => {
  if (value === undefined) return undefined;
  if (!check(value) || JSON.stringify(value).length > HARNESS_LIMITS.questions) throw invalid(`${name} is invalid or too long`);
  return structuredClone(value);
};
const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * A pending tool approval or question card, published by the window that runs a reply.
 * @param {{ title?: unknown, message?: unknown, command?: unknown, toolCallId?: unknown, language?: unknown, questions?: unknown }} body
 * @param {number} now
 */
export function newApproval({ title, message, command, toolCallId, language, questions }, now) {
  return {
    id: randomUUID(),
    title: text(title, "title", HARNESS_LIMITS.approvalTitle, { required: true }),
    message: text(message, "message", HARNESS_LIMITS.approvalText) || undefined,
    command: text(command, "command", HARNESS_LIMITS.approvalText),
    toolCallId: text(toolCallId, "toolCallId", 200, { required: true }),
    language: text(language, "language", 80),
    questions: json(questions, "questions", (value) => Array.isArray(value) && value.length > 0 && value.length <= 50 && value.every(isRecord)),
    requestedAt: now,
  };
}

/**
 * Records the first answer to an approval; the window that runs the reply applies it.
 * @param {any} approval
 * @param {{ decision?: unknown, answers?: unknown }} body `answers` only for an accepted question card
 * @param {number} now
 */
export function decideApproval(approval, { decision, answers }, now) {
  if (typeof decision !== "string" || !DECISIONS.has(decision))
    throw invalid(`decision must be one of ${[...DECISIONS].join(", ")}`);
  if (answers !== undefined && (!approval.questions || decision !== "accept"))
    throw invalid("answers belong to an accepted question card");
  if (approval.decision) throw new AppError("This approval was already answered", 409, "answered");
  const value = json(answers, "answers", isRecord);
  approval.decision = decision;
  if (value) approval.answers = value;
  approval.decidedAt = now;
}
const text = (value, name, max, { required = false } = {}) => {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || (required && !value.trim())) throw invalid(`${name} is required`);
  if (value.length > max) throw invalid(`${name} is longer than ${max} characters`);
  return value;
};

export class HarnessStore {
  /** @type {Map<string, any>} */
  #sessions = new Map();
  /** @type {Map<string, string>} turn id → writer key */
  #writers = new Map();
  /** @type {Map<string, NodeJS.Timeout>} */
  #pending = new Map();

  /**
   * @param {string} dataDir
   * @param {{ now?: () => number, staleMs?: number, logger?: import("../core/logger.js").Logger }} [options]
   *   a running turn with no writes for `staleMs` is shown as interrupted (its client went away)
   */
  constructor(dataDir, { now = Date.now, staleMs = 60_000, logger } = {}) {
    this.dir = path.join(dataDir, "harness");
    this.now = now;
    this.staleMs = staleMs;
    this.logger = logger;
    if (!fs.existsSync(this.dir)) return;
    for (const file of fs.readdirSync(this.dir)) {
      if (!file.endsWith(".json") || !ID.test(file.slice(0, -5))) continue;
      try {
        const session = JSON.parse(fs.readFileSync(path.join(this.dir, file), "utf8"));
        if (session?.id === file.slice(0, -5) && Array.isArray(session.turns)) this.#sessions.set(session.id, session);
      } catch (error) {
        logger?.warn("app", `Harness session ${file} is unreadable: ${error.message}`);
      }
    }
  }

  list() {
    return [...this.#sessions.values()]
      .map((session) => this.#summary(this.#settle(session)))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** @param {string} id */
  get(id) {
    return structuredClone(this.#settle(this.#find(id)));
  }

  /** @param {{ title?: unknown }} [body] */
  create({ title } = {}) {
    const now = this.now();
    const session = {
      id: randomUUID(),
      title: text(title, "title", HARNESS_LIMITS.title)?.trim() || "New session",
      createdAt: now,
      updatedAt: now,
      version: 1,
      turns: [],
    };
    this.#sessions.set(session.id, session);
    this.#save(session);
    return structuredClone(session);
  }

  /** @param {string} id */
  remove(id) {
    const session = this.#find(id);
    for (const turn of session.turns) this.#writers.delete(turn.id);
    clearTimeout(this.#pending.get(id));
    this.#pending.delete(id);
    this.#sessions.delete(id);
    fs.rmSync(this.#file(id), { force: true });
    return { ok: true };
  }

  /**
   * Opens a turn. Only one turn runs per session; the returned `writer` key is
   * needed for every write to it.
   * @param {string} id
   * @param {{ prompt?: unknown, model?: unknown, agent?: unknown, id?: unknown, after?: unknown }} body `id` is the IDE's own
   *   request id, so the client that sent it recognises the turn as its own. `after` is the last turn the client
   *   still shows (`null`: none); later turns are removed, as when the user edits an earlier request.
   */
  startTurn(id, { prompt, model, agent, id: turnId, after } = {}) {
    const session = this.#settle(this.#find(id));
    if (session.turns.at(-1)?.status === "running")
      throw new AppError("A reply is already running in this session", 409, "busy");
    if (turnId !== undefined && (typeof turnId !== "string" || !TURN_ID.test(turnId)))
      throw invalid("id must be 1-200 letters, digits or _ . : -");
    let keep = session.turns.length;
    if (after !== undefined) {
      if (after !== null && (typeof after !== "string" || !TURN_ID.test(after)))
        throw invalid("after must be a turn id or null");
      keep = after === null ? 0 : session.turns.findIndex((turn) => turn.id === after) + 1;
      if (!keep && after !== null) throw new AppError("The previous turn is no longer in this session", 409, "history_changed");
    }
    if (turnId !== undefined && session.turns.slice(0, keep).some((turn) => turn.id === turnId))
      throw new AppError("This turn already exists", 409, "duplicate");
    const now = this.now();
    const turn = {
      id: typeof turnId === "string" ? turnId : randomUUID(),
      prompt: text(prompt, "prompt", HARNESS_LIMITS.prompt, { required: true }),
      model: text(model, "model", HARNESS_LIMITS.model),
      agent: text(agent, "agent", HARNESS_LIMITS.title),
      response: "",
      status: "running",
      startedAt: now,
      updatedAt: now,
    };
    for (const removed of session.turns.splice(keep)) this.#writers.delete(removed.id);
    session.turns.push(turn);
    const writer = randomUUID();
    this.#writers.set(turn.id, writer);
    this.#touch(session, true);
    return { turn: structuredClone(turn), writer };
  }

  /**
   * @param {string} id
   * @param {string} turnId
   * @param {{ writer?: unknown, text?: unknown }} body
   */
  append(id, turnId, { writer, text: chunk } = {}) {
    const { session, turn } = this.#writable(id, turnId, writer);
    const value = text(chunk, "text", HARNESS_LIMITS.response, { required: true });
    if (turn.response.length + value.length > HARNESS_LIMITS.response)
      throw new AppError("The reply is too long", 413, "too_large");
    turn.response += value;
    turn.updatedAt = this.now();
    this.#touch(session, false);
    return { ok: true, length: turn.response.length };
  }

  /**
   * @param {string} id
   * @param {string} turnId
   * @param {{ writer?: unknown, status?: unknown, error?: unknown }} body
   */
  end(id, turnId, { writer, status, error } = {}) {
    const { session, turn } = this.#writable(id, turnId, writer);
    if (typeof status !== "string" || !ENDED.has(status))
      throw invalid(`status must be one of ${[...ENDED].join(", ")}`);
    const now = this.now();
    turn.status = status;
    turn.updatedAt = now;
    turn.endedAt = now;
    delete turn.approval;
    const message = text(error, "error", HARNESS_LIMITS.error);
    if (message) turn.error = message;
    this.#writers.delete(turn.id);
    this.#touch(session, true);
    return structuredClone(turn);
  }

  /**
   * Keeps a running turn alive while it writes nothing (a tool runs or waits for approval).
   * Other clients see no change, so the version stays the same.
   * @param {string} id
   * @param {string} turnId
   * @param {{ writer?: unknown }} body
   */
  heartbeat(id, turnId, { writer } = {}) {
    const { turn } = this.#writable(id, turnId, writer);
    turn.updatedAt = this.now();
    return { ok: true };
  }

  /** @param {string} id @param {string} turnId @param {{ tools?: unknown }} body */
  mirrorTools(id, turnId, { tools } = {}) {
    const session = this.#settle(this.#find(id));
    const turn = session.turns.at(-1);
    if (turn?.id !== turnId || !["running", "completed", "failed", "cancelled"].includes(turn.status))
      throw new AppError("This is not the current turn", 409, "not_current");
    if (!Array.isArray(tools) || tools.length > 512 || JSON.stringify(tools).length > 160_000 ||
        tools.some((tool) => !tool || !Number.isSafeInteger(tool.offset) || tool.offset < 0 ||
          tool.part?.kind !== "toolInvocationSerialized" || typeof tool.part.toolCallId !== "string"))
      throw invalid("Invalid tool transcript");
    turn.tools = tools;
    this.#touch(session, false);
    return { ok: true };
  }

  /**
   * A tool of the running turn waits for the user's approval. The window that runs the turn
   * publishes it, so any client can answer; a new request replaces the previous one.
   * Without `command` it is a plain Allow/Skip confirmation (e.g. reading outside the workspace).
   * With `questions` it is the tool's question card; its answer comes back as `answers`.
   * @param {string} id
   * @param {{ title?: unknown, message?: unknown, command?: unknown, turnId?: unknown, toolCallId?: unknown, language?: unknown, questions?: unknown }} body
   */
  requestApproval(id, { title, message, command, turnId, toolCallId, language, questions } = {}) {
    const session = this.#settle(this.#find(id));
    const turn = session.turns.at(-1);
    if (turn?.status !== "running") throw new AppError("No reply is running in this session", 409, "not_running");
    if (turn.id !== turnId) throw new AppError("This is not the current turn", 409, "not_current");
    const now = this.now();
    turn.approval = newApproval({ title, message, command, toolCallId, language, questions }, now);
    turn.updatedAt = now;
    this.#touch(session, true);
    return structuredClone(turn.approval);
  }

  /** @param {string} id @param {string} approvalId */
  getApproval(id, approvalId) {
    return structuredClone(this.#approval(id, approvalId).approval);
  }

  /**
   * The first answer wins; the window that runs the turn applies it.
   * @param {string} id
   * @param {string} approvalId
   * @param {{ decision?: unknown, answers?: unknown }} body `answers` only for an accepted question card
   */
  answerApproval(id, approvalId, body = {}) {
    const { session, approval } = this.#approval(id, approvalId);
    decideApproval(approval, body, this.now());
    this.#touch(session, true);
    return structuredClone(approval);
  }

  /** The approval was settled in the window that runs the turn. @param {string} id @param {string} approvalId */
  clearApproval(id, approvalId) {
    const session = this.#settle(this.#find(id));
    const turn = session.turns.at(-1);
    if (turn?.approval?.id === approvalId) {
      delete turn.approval;
      this.#touch(session, true);
    }
    return { ok: true };
  }

  /** Writes sessions whose save was deferred (streamed chunks). */
  flush() {
    for (const [id, timer] of this.#pending) {
      clearTimeout(timer);
      const session = this.#sessions.get(id);
      if (session) this.#write(session);
    }
    this.#pending.clear();
  }

  #summary(session) {
    const last = session.turns.at(-1);
    return {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      version: session.version,
      turns: session.turns.length,
      status: last?.status ?? "idle",
      agent: last?.agent,
      lastRequestStarted: last?.startedAt,
      lastRequestEnded: last?.endedAt,
    };
  }

  /** A running turn whose writer went quiet is reported as interrupted, once. */
  #settle(session) {
    const last = session.turns.at(-1);
    if (last?.status === "running" && this.now() - last.updatedAt > this.staleMs) {
      last.status = "interrupted";
      last.endedAt = last.updatedAt;
      delete last.approval;
      this.#writers.delete(last.id);
      session.version++;
      this.#save(session);
    }
    return session;
  }

  #find(id) {
    const session = typeof id === "string" && ID.test(id) ? this.#sessions.get(id) : undefined;
    if (!session) throw new AppError("Harness session not found", 404, "not_found");
    return session;
  }

  #approval(id, approvalId) {
    const session = this.#settle(this.#find(id));
    const approval = session.turns.at(-1)?.approval;
    if (!approval || approval.id !== approvalId) throw new AppError("Approval not found", 404, "not_found");
    return { session, approval };
  }

  #writable(id, turnId, writer) {
    const session = this.#settle(this.#find(id));
    const turn = session.turns.find((entry) => entry.id === turnId);
    if (!turn) throw new AppError("Turn not found", 404, "not_found");
    if (turn.status !== "running") throw new AppError("This turn has ended", 409, "ended");
    if (typeof writer !== "string" || this.#writers.get(turn.id) !== writer)
      throw new AppError("Only the client running this turn can write to it", 403, "not_writer");
    return { session, turn };
  }

  #touch(session, now) {
    session.updatedAt = this.now();
    session.version++;
    if (now) this.#save(session);
    else if (!this.#pending.has(session.id))
      this.#pending.set(
        session.id,
        setTimeout(() => {
          this.#pending.delete(session.id);
          if (this.#sessions.get(session.id) === session) this.#write(session);
        }, 1000).unref(),
      );
  }

  #save(session) {
    clearTimeout(this.#pending.get(session.id));
    this.#pending.delete(session.id);
    this.#write(session);
  }

  #write(session) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = this.#file(session.id);
      const temporary = `${file}.${randomUUID()}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(session));
      fs.renameSync(temporary, file);
    } catch (error) {
      this.logger?.error("app", `Harness session ${session.id} not saved: ${error.message}`);
    }
  }

  #file(id) {
    return path.join(this.dir, `${id}.json`);
  }
}
