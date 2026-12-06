import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const pkg = (name: string) =>
  fileURLToPath(new URL(`../../packages/${name}/src/index.ts`, import.meta.url));

const ISOLATED_INCLUDES = [
  'src/components/**/*.test.{ts,tsx}',
  'src/pages/**/*.test.{ts,tsx}',
  'src/i18n.test.ts',
  'src/lib/notes-censor.test.ts',
  'src/lib/push.test.ts',
  'src/lib/offline.test.ts',
  'src/lib/toasts.test.tsx',
  'src/lib/note-draft-guards.test.ts',
  'src/lib/notes-censor-marker.test.ts',
  'src/lib/desktop-notifications.test.ts',
];

export default defineConfig({
  resolve: {
    alias: {
      '@bokydo/shared': pkg('shared'),
      '@bokydo/themes': pkg('themes'),
      '@bokydo/sync-client': pkg('sync-client'),
      '@bokydo/nlp': pkg('nlp'),
      '@bokydo/filter-query': pkg('filter-query'),
    },
  },
  test: {
    pool: 'threads',
    projects: [
      {
        extends: true,
        test: {
          name: 'isolated',
          include: ISOLATED_INCLUDES,
          isolate: true,
        },
      },
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['src/**/*.test.{ts,tsx}'],
          exclude: ISOLATED_INCLUDES,
          isolate: false,
        },
      },
    ],
  },
});
