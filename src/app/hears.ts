/** What a device, or the topic or webhook, is sent: each also gets what comes before it. */
export const HEARS = ['problems', 'news', 'all'] as const
export type Hears = (typeof HEARS)[number]

export const HEARS_LABEL: Record<Hears, string> = {
  problems: 'Only what goes wrong',
  news: 'Problems, replies and news',
  all: 'Everything, also each published post',
}
