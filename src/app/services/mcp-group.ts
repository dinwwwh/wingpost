import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { allows, SCOPE_LABEL } from '../../core/scopes'
import * as groups from './groups'
import * as inbox from './inbox'
import type { Tool } from './mcp-tools'
import * as postList from './post-list'

/** The apps that see the channels of one group only: its id, by the id of their token. */
const KEY = 'mcpGroups'
export const limits = (inst: Instance) => inst.settings.get<Record<string, string>>(KEY, {})

const nameOf = (inst: Instance, group: string) => {
  const g = groups.list(inst).find((x) => x.id === group)
  if (!g) throw new UserError('Group not found', 'NOT_FOUND')
  return g.name
}

/** What an app sees, in words. Refused for a group there is not. */
export const only = (inst: Instance, group?: string) =>
  group ? `only the group ${nameOf(inst, group)}` : 'every channel'

/** Tokens that are gone drop out. */
export function setGroup(inst: Instance, id: string, group?: string) {
  const { [id]: _, ...was } = limits(inst)
  const kept = inst.auth.listApiTokens().flatMap((t) => (was[t.id] ? [[t.id, was[t.id]]] : []))
  inst.settings.set(KEY, Object.fromEntries(group ? [...kept, [id, group]] : kept))
}

/** Sets what an app sees: one group, or with none every channel. */
export function limit(inst: Instance, actor: Actor, id: string, group?: string) {
  const token = inst.auth.listApiTokens().find((t) => t.id === id)
  if (!token) throw new UserError('Token not found', 'NOT_FOUND')
  if (!allows(actor.scope, token.scope))
    throw new UserError(
      `Changing a ${SCOPE_LABEL[token.scope]} token needs a ${SCOPE_LABEL[token.scope]} session.`,
      'FORBIDDEN',
    )
  const sees = only(inst, group)
  if (limits(inst)[id] !== group) {
    setGroup(inst, id, group)
    inst.audit.add(actor, 'token.group', `Set the MCP token “${token.name}” to see ${sees}`, id)
  }
  return { ok: true }
}

/** The group an app is for, or undefined for every channel. */
export function groupOf(inst: Instance, actor: Actor) {
  const id = limits(inst)[actor.id]
  if (!id) return
  const g = groups.list(inst).find((x) => x.id === id)
  // It never sees more because its group is gone.
  if (!g)
    throw new UserError(
      'The channel group this app is for was deleted. The person picks another one in Settings › MCP.',
    )
  return g
}

/** The arguments of a call by an app for one group: refused when they reach outside it. */
export function within(inst: Instance, g: groups.Group, tool: Tool, args: any): any {
  const inside = (id: string) => g.channels.includes(id)
  const posts = [args.id, args.post, args.post_id, ...(args.ids ?? [])].filter(Boolean)
  const ok =
    (!args.group || args.group === g.id) &&
    [args.channel, ...(args.channels ?? [])].filter(Boolean).every(inside) &&
    // It may read a post that also went elsewhere, not change it there.
    posts.every((id) => {
      const on = postList.get(inst, id).channels
      return tool.scope === 'read' ? on.some(inside) : on.length > 0 && on.every(inside)
    }) &&
    (!args.thread_key || inside(inbox.thread(inst, args.thread_key).channelId)) &&
    (!args.message_id || inside(inbox.channelOf(inst, args.message_id)))
  if (!ok) throw new UserError(`This app is only for the channels of the group ${g.name}.`)
  return 'group' in tool.input.shape && !args.channel && !posts.length
    ? { ...args, group: g.id }
    : args
}

/** What it is told of the channels and groups there are. */
export function shownOf(g: groups.Group, tool: Tool, answer: any): any {
  if (tool.id === 'list_groups') return answer.filter((x: groups.Group) => x.id === g.id)
  // The person's own calendar is no matter of a client.
  if (tool.id === 'list_posts') return { ...answer, also_on: undefined }
  if (tool.id !== 'list_channels') return answer
  const mine = (xs: any[]) => xs.filter((c) => g.channels.includes(c.id))
  if (Array.isArray(answer)) return mine(answer)
  return {
    ...answer,
    how_to_write_by_group: answer.how_to_write_by_group?.filter((x: any) => x.group === g.name),
    items: mine(answer.items),
  }
}
