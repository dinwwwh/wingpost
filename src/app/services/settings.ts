import type { Instance } from "../../core/instance";
import { isTime, validTimeZone } from "../time";
import { UserError } from "./context";

export type General = { workspaceName: string; timezone: string; defaultTime: string };

export function general(inst: Instance): General {
  return {
    workspaceName: inst.settings.get("workspaceName", "My workspace"),
    timezone: inst.settings.get("timezone", Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"),
    defaultTime: inst.settings.get("defaultTime", "09:00"),
  };
}

export function saveGeneral(inst: Instance, g: Partial<General>) {
  if (g.timezone !== undefined && !validTimeZone(g.timezone)) throw new UserError(`Unknown time zone: ${g.timezone}`);
  if (g.defaultTime !== undefined && !isTime(g.defaultTime)) throw new UserError("Default time must look like 09:00");
  if (g.workspaceName !== undefined) inst.settings.set("workspaceName", g.workspaceName.trim().slice(0, 80) || "My workspace");
  if (g.timezone !== undefined) inst.settings.set("timezone", g.timezone);
  if (g.defaultTime !== undefined) inst.settings.set("defaultTime", g.defaultTime);
  return general(inst);
}

export const tz = (inst: Instance) => general(inst).timezone;
export const queuePaused = (inst: Instance) => inst.settings.get("queuePaused", false);
export const setQueuePaused = (inst: Instance, v: boolean) => {
  inst.settings.set("queuePaused", v);
  // Resuming releases posts that were held while paused right away.
  if (!v) inst.db.query("UPDATE jobs SET run_at = ?1, updated_at = ?1 WHERE status = 'pending' AND dedupe_key LIKE 'post:%:paused'").run(inst.now());
};
export const setupDone = (inst: Instance) => inst.settings.get("setupDone", false);
