/**
 * Live state of Local chat sessions. A Local reply runs in the window that sent it and reaches
 * other clients only through the shared session log. That window reports here which request is
 * running, and publishes its pending approval or question card, so every client shows the reply
 * as running and can answer it. Nothing is stored on disk: a hub restart ends the live state.
 */
import { AppError } from "../core/errors.js";
import { decideApproval, newApproval } from "./harness.js";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQUEST_ID = /^[\w.:-]{1,200}$/;

export class ChatLiveStore {
  /** @type {Map<string, { requestId?: string, updatedAt: number, version: number, approval?: any }>} */
  #sessions = new Map();

  /** @param {{ now?: () => number, staleMs?: number }} [options] a request with no heartbeat for `staleMs` is no longer running */
  constructor({ now = Date.now, staleMs = 30_000 } = {}) {
    this.now = now;
    this.staleMs = staleMs;
  }

  /** @param {string} id */
  get(id) {
    const live = this.#entry(id, false);
    if (!live) return { version: 0 };
    this.#settle(live);
    return { requestId: live.requestId, approval: structuredClone(live.approval), version: live.version };
  }

  /** The request is running in the caller's window. @param {string} id @param {{ requestId?: unknown }} body */
  heartbeat(id, { requestId } = {}) {
    const live = this.#settle(this.#entry(id));
    const request = this.#requestId(requestId);
    if (live.requestId !== request) {
      live.requestId = request;
      delete live.approval;
      live.version++;
    }
    live.updatedAt = this.now();
    return { ok: true, version: live.version };
  }

  /** @param {string} id @param {{ requestId?: unknown }} body */
  end(id, { requestId } = {}) {
    const live = this.#settle(this.#entry(id));
    if (live.requestId === this.#requestId(requestId)) {
      delete live.requestId;
      delete live.approval;
      live.version++;
    }
    return { ok: true };
  }

  /** @param {string} id @param {Parameters<typeof newApproval>[0] & { turnId?: unknown }} body `turnId` is the running request */
  requestApproval(id, body = {}) {
    this.heartbeat(id, { requestId: body.turnId });
    const live = this.#entry(id);
    live.approval = newApproval(body, this.now());
    live.version++;
    return structuredClone(live.approval);
  }

  /** @param {string} id @param {string} approvalId */
  getApproval(id, approvalId) {
    return structuredClone(this.#approval(id, approvalId));
  }

  /** @param {string} id @param {string} approvalId @param {{ decision?: unknown, answers?: unknown }} body */
  answerApproval(id, approvalId, body = {}) {
    const approval = this.#approval(id, approvalId);
    decideApproval(approval, body, this.now());
    this.#entry(id).version++;
    return structuredClone(approval);
  }

  /** @param {string} id @param {string} approvalId */
  clearApproval(id, approvalId) {
    const live = this.#entry(id, false);
    if (live?.approval?.id === approvalId) {
      delete live.approval;
      live.version++;
    }
    return { ok: true };
  }

  #requestId(value) {
    if (typeof value !== "string" || !REQUEST_ID.test(value))
      throw new AppError("requestId must be 1-200 letters, digits or _ . : -", 400, "invalid_request");
    return value;
  }

  #entry(id, create = true) {
    if (typeof id !== "string" || !ID.test(id)) throw new AppError("Chat session not found", 404, "not_found");
    let live = this.#sessions.get(id);
    if (!live && create) this.#sessions.set(id, (live = { updatedAt: this.now(), version: 1 }));
    return live;
  }

  /** A window that stopped sending heartbeats went away: its reply no longer runs. */
  #settle(live) {
    if (live.requestId && this.now() - live.updatedAt > this.staleMs) {
      delete live.requestId;
      delete live.approval;
      live.version++;
    }
    return live;
  }

  #approval(id, approvalId) {
    const live = this.#entry(id, false);
    const approval = live && this.#settle(live).approval;
    if (!approval || approval.id !== approvalId) throw new AppError("Approval not found", 404, "not_found");
    return approval;
  }
}
