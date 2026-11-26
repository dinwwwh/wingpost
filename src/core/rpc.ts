import { os, ORPCError } from "@orpc/server";
import type { Database } from "bun:sqlite";
import type { Actor } from "./auth/provider";
import type { Instance } from "./instance";
import { allows, type Scope } from "./scopes";

/**
 * Request context. Handlers read `db`, `dataDir`, `baseUrl` and `actor` from here and never
 * open a database or decide identity themselves.
 */
export type Ctx = {
  inst: Instance;
  db: Database;
  dataDir: string;
  baseUrl: URL;
  actor: Actor | null;
  req: Request;
  resHeaders: Headers;
};

export const pub = os.$context<Ctx>();

export const authed = (need: Scope = "read") =>
  pub.use(({ context, next }) => {
    const a = context.actor;
    if (!a) throw new ORPCError("UNAUTHORIZED", { message: "Sign in first" });
    if (!allows(a.scope, need)) throw new ORPCError("FORBIDDEN", { message: `This needs ${need} access` });
    return next({ context: { actor: a } });
  });

export { ORPCError };
