import { defineConfig } from 'vitest/config'

/**
 * Resolved from the repository root, never from a plugin folder: once maocode has loaded a folder it keeps shims in its
 * `node_modules` that read the modules a running maocode lends, which a test process does not have.
 */
const fromRoot = ['effect', '@effect/platform-node', '@effect/sql-sqlite-node', '@effect/ui', '@effect/ui-kit', '@effect/vitest', '@maocode/design', '@maocode/docklayout', '@maocode/kernel', '@maocode/mcp', '@maocode/runtime', '@maocode/runtime-contracts', '@maocode/storage', '@maocode/storage-sqlite', '@maocode/threads', '@maocode/tools-core', '@maocode/transport', '@maocode/web', '@maocode/web-plugin']

export default defineConfig({
  resolve: { dedupe: fromRoot },
  test: {
    // Loaded through the link, `@effect/vitest` would get a vitest runner of its own and its `describe` finds no suite.
    server: { deps: { inline: ['@effect/vitest'] } },
    include: ['plugins/*/test/**/*.test.ts'],
    testTimeout: 10_000,
  },
})
