import { defineConfig } from 'oxfmt'

// Same style as middleapi/orpc.
export default defineConfig({
  semi: false,
  singleQuote: true,
  quoteProps: 'consistent',
  sortImports: true,
  ignorePatterns: ['src/web/styles.css', 'src/web/.generated/**', '**/drizzle/**', 'bun.lock'],
})
