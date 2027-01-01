/** A channel as it takes this post: an article on X, Bluesky or Nostr has rules of its own. */
export const asSent = <A extends object, C extends { asArticle: A | null }>(
  c: C,
  post: { asArticle: boolean; story: boolean },
): C => (post.asArticle && !post.story && c.asArticle ? { ...c, ...c.asArticle } : c)
