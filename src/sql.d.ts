declare module '*.sql' {
  const sql: string
  export default sql
}
declare module '@joplin/turndown-plugin-gfm' {
  export const gfm: import('turndown').Plugin
}
