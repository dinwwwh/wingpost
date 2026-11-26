import type { Migration } from "./db";
// Written by `bun run db:generate` from ./schema.ts. Add each new file here, in order.
import init from "./drizzle/0000_init.sql" with { type: "text" };

export const coreMigrations: Migration[] = [{ id: "core:0000_init", up: init }];
