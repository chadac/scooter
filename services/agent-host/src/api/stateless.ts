/**
 * Stateless routes: any replica may serve them, hosting the conversation or not. Their deps
 * hold the database and the event bus but never the session map, so a handler can't reach
 * a live conversation; it writes, then queues an event the owning host applies.
 */

import { userAssertionOf, type ApproverIdentity } from "../bridge.js";
import type { Ctx, Router } from "../http/router.js";
import { answerFromInbox, readInbox, type AnswerDeps } from "../session/approvalInbox.js";

export interface StatelessDeps {
  /** The Needs attention page's broker lists; absent means the page is empty. */
  approvalInbox?: AnswerDeps;
}

function approverOf(ctx: Ctx): ApproverIdentity {
  return { id: ctx.user.id, email: ctx.user.email, name: ctx.user.name, assertion: userAssertionOf(ctx.req) };
}

export function mountStateless(r: Router, deps: StatelessDeps): void {
  // Requests across conversations, so no per-conversation access check; the broker lists
  // only what this user owns or may decide.
  r.get("/approval-inbox", async (ctx) => {
    if (ctx.user.anonymous) return { status: 403, json: { error: "sign in to see your approvals" } };
    if (!deps.approvalInbox) return { json: { requests: [], unavailable: [] } };
    return { json: await readInbox(deps.approvalInbox, approverOf(ctx)) };
  });

  r.post("/approval-inbox/:contrib/:requestId", async (ctx) => {
    if (ctx.user.anonymous) return { status: 403, json: { error: "sign in to answer approvals" } };
    if (!deps.approvalInbox) return { status: 404, json: { error: "no approvals inbox" } };
    const body = await ctx.body<{ optionId?: unknown; result?: unknown }>();
    if (typeof body.optionId !== "string" || !body.optionId) return { status: 400, json: { error: "optionId required" } };
    const result = body.result && typeof body.result === "object" ? (body.result as Record<string, unknown>) : undefined;
    const outcome = await answerFromInbox(deps.approvalInbox, approverOf(ctx), ctx.params.contrib, ctx.params.requestId, body.optionId, result);
    if (!outcome.ok) return { status: outcome.status, json: { error: outcome.error } };
    return { json: { answered: true } };
  });
}
