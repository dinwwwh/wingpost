import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { openPublic } from '../../core/public-fetch'
import type { PlatformCtx } from '../platforms'
import type { Songs } from '../platforms/types'
import { asked } from './ask'
import * as channels from './channels'

const ask = <T>(
  inst: Instance,
  channel: string,
  read: (music: Songs, ctx: PlatformCtx) => Promise<T>,
) =>
  asked(inst, channel, (p, ctx) => {
    const songs = p.music ?? p.sound
    if (!songs) throw new UserError(`${channels.nameOf(inst, channel)} takes no music.`)
    return read(songs, ctx)
  })

/** Songs a channel can put on a post: by words, or with none what is trending there. */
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
    if (!link) throw new UserError('This song can only be heard in the app.')
    return (await openPublic(inst, link, MAX_SONG)).blob()
  })
  heard.set(inst, { id, song })
  song.catch(() => heard.get(inst)?.song === song && heard.delete(inst))
  return song
}
