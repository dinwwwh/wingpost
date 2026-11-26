import type { Migration } from "../core/db";
// Written by `bun run db:generate` from ./schema.ts. Add each new file here, in order.
import init from "./drizzle/0000_init.sql" with { type: "text" };

export const appMigrations: Migration[] = [{ id: "app:0000_init", up: init }];
