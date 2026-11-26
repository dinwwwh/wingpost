import { defineConfig } from 'drizzle-kit'
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/core/schema.ts',
  out: './src/core/drizzle',
  casing: 'snake_case',
})
