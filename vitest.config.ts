import { defineConfig } from 'vitest/config'

/**
 * Resolved from the repository root, never from a plugin folder: once notrecode has loaded a folder it keeps shims in its
 * `node_modules` that read the modules a running notrecode lends, which a test process does not have.
 */
const fromRoot = ['effect', '@effect/platform-node', '@effect/sql-sqlite-node', '@effect/ui', '@effect/ui-kit', '@effect/vitest', '@notrecode/design', '@notrecode/docklayout', '@notrecode/kernel', '@notrecode/mcp', '@notrecode/runtime', '@notrecode/runtime-contracts', '@notrecode/storage', '@notrecode/storage-sqlite', '@notrecode/threads', '@notrecode/tools-core', '@notrecode/transport', '@notrecode/web', '@notrecode/web-plugin']

export default defineConfig({
  resolve: { dedupe: fromRoot },
  test: {
    // Loaded through the link, `@effect/vitest` would get a vitest runner of its own and its `describe` finds no suite.
    server: { deps: { inline: ['@effect/vitest'] } },
    include: ['plugins/*/test/**/*.test.ts'],
    testTimeout: 10_000,
  },
})
