import express, { Router, type RequestHandler } from "express";
import type { Services, WorkspaceContext } from "../context.ts";
import { workspaceContext } from "../context.ts";
import { isValidSignature, originOf } from "../twilio.ts";
import { smsRoutes } from "./sms.ts";
import { voiceRoutes } from "./voice.ts";

export interface HookLocals {
  ctx: WorkspaceContext;
  /** Request came from the in-browser simulator (still signed with the tester's auth token). */
  simulated: boolean;
}

/**
 * Twilio webhooks for one workspace: /w/:ws/webhooks/...
 * Each workspace has its own Twilio auth token, so the signature is checked against that token.
 */
export function webhookRoutes(s: Services): Router {
  const router = Router({ mergeParams: true });
  router.use(express.urlencoded({ extended: false, limit: "64kb" }));

  const verify: RequestHandler = async (req, res, next) => {
    const ws = await s.store.workspace(String(req.params.ws));
    if (!ws) {
      res.status(404).type("text/plain").send("Unknown workspace");
      return;
    }
    const ctx = workspaceContext(s, ws);
    const url = originOf(req, s.config) + req.originalUrl;
    if (!isValidSignature(ctx.creds.authToken, req.header("X-Twilio-Signature") ?? "", url, req.body ?? {})) {
      await ctx.publish(null, "security.rejected", { path: req.originalUrl.replace(`/w/${ws.id}`, ""), reason: req.header("X-Twilio-Signature") ? "bad signature" : "missing signature" });
      res.status(403).type("text/plain").send("Invalid Twilio signature");
      return;
    }
    Object.assign(res.locals, { ctx, simulated: req.header("X-Demo-Simulated") === "1" } satisfies HookLocals);
    next();
  };

  router.use(verify, smsRoutes(s), voiceRoutes(s));
  return router;
}
