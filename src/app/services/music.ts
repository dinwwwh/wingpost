import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { openPublic } from '../../core/public-fetch'
import { type Platform, type PlatformCtx, said } from '../platforms'
import { rest, resting } from './background'
import * as channels from './channels'

async function ask<T>(
  inst: Instance,
  channel: string,
  read: (music: NonNullable<Platform['music']>, ctx: PlatformCtx) => Promise<T>,
): Promise<T> {
  const r = channels.row(inst, channel)
  const p = channels.platformOf(inst, channel)
  if (!p.music) throw new UserError(`${channels.nameOf(inst, channel)} takes no music.`)
  if (resting(inst, channel))
    throw new UserError(`${p.name} asked to wait. Try again in some minutes.`)
  const ctx = channels.ctxOf(inst, r)
  try {
    return await read(p.music, ctx)
  } catch (e) {
    rest(inst, ctx, e)
    throw new UserError(said(e, ctx.log))
  }
}

/** Songs a channel can put on a video: by words, or with none what is trending there. */
export const find = (inst: Instance, channel: string, words: string) =>
  ask(inst, channel, (music, ctx) => music.find(ctx, words.trim()))

const MAX_SONG = 20 * 1024 ** 2
/** The song heard last: a browser asks for one in pieces. */
const heard = new WeakMap<Instance, { id: string; song: Promise<Blob> }>()

/** A song to listen to before it is picked. */
export function listen(inst: Instance, channel: string, id: string): Promise<Blob> {
  const last = heard.get(inst)
  if (last?.id === id) return last.song
  const song = ask(inst, channel, async (music, ctx) => {
    const link = await music.link(ctx, id)
    if (!link) throw new UserError('This song can only be heard in the Instagram app.')
    return (await openPublic(inst, link, MAX_SONG)).blob()
  })
  heard.set(inst, { id, song })
  song.catch(() => heard.get(inst)?.song === song && heard.delete(inst))
  return song
}
