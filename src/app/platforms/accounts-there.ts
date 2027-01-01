import { type Account, type Platform, type PlatformCtx, SetupError } from './types'

/** The account a channel posts as at such a service, and the others of its network to choose from. */
export type TokenThere = {
  accountId: string
  accounts: { id: string; name: string }[]
  /** The accounts there on other networks. Not there in a token saved by an older version. */
  others?: { platform: string; id: string; name: string }[]
}

/**
 * Picks the account a channel posts as, at a service that posts through its own approved apps
 * (Zernio, Buffer): one key there reaches every account the person connected.
 */
export function accountsThere<A extends { id: string }, L extends { mine: A[] }>(
  service: string,
  network: string,
  {
    list,
    use,
    tokenFor,
  }: {
    /** The accounts there. `mine`: those of this network. */
    list(ctx: PlatformCtx): Promise<L>
    /** Saves the account as the one to post as, or throws a SetupError that says why it cannot be. */
    use(ctx: PlatformCtx, account: A, all: L): Promise<Account>
    tokenFor(accountId: string, all: L): TokenThere
  },
): Pick<Platform, 'test' | 'choices' | 'also' | 'choose'> {
  const saved = (ctx: PlatformCtx) => ctx.token as TokenThere | undefined
  return {
    async test(ctx) {
      const all = await list(ctx)
      if (!all.mine.length)
        throw new SetupError(
          `There is no ${network} account in your ${service}. Connect one there, then test again.`,
        )
      // Keep the account chosen before: never post as another one unasked.
      const was = saved(ctx)?.accountId
      if (!was) {
        // The first one that can be posted to, else why the first cannot.
        let why: unknown
        for (const a of all.mine)
          try {
            return await use(ctx, a, all)
          } catch (e) {
            if (!(e instanceof SetupError)) throw e
            why ??= e
          }
        throw why
      }
      const a = all.mine.find((x) => x.id === was)
      if (!a) {
        // Still listed under Post as, so another account can be picked there.
        ctx.saveToken(tokenFor(was, all))
        throw new SetupError(
          `The ${network} account this channel posted as is no longer in ${service}. Connect it there again and test, or pick another account under Post as.`,
        )
      }
      return use(ctx, a, all)
    },

    choices(ctx) {
      const t = saved(ctx)
      const gone = !!t && !t.accounts.some((x) => x.id === t.accountId)
      return t?.accounts && (t.accounts.length > 1 || gone) ? t.accounts : []
    },

    also: (ctx) => saved(ctx)?.others ?? [],

    async choose(ctx, id) {
      const all = await list(ctx)
      const a = all.mine.find((x) => x.id === id)
      if (!a) throw new SetupError(`This ${network} account is no longer in ${service}.`)
      return use(ctx, a, all)
    },
  }
}
