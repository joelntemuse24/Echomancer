import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // next-auth imports "next/server" without the .js extension; Node ESM
      // resolution in Vitest needs the explicit file.
      'next/server': path.resolve(__dirname, './node_modules/next/server.js'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    exclude: ['node_modules', '.next', 'dist'],
    setupFiles: ['./src/test/setup-env.ts'],
    server: {
      deps: {
        // The Polar Next adapter imports "next/server" without the .js
        // extension too, so it needs the same inlining as next-auth.
        inline: ['next-auth', '@auth/core', '@polar-sh/nextjs', '@polar-sh/sdk', '@polar-sh/adapter-utils'],
      },
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/',
        '.next/',
        'dist/',
        '**/*.test.ts',
        '**/*.config.ts',
      ],
    },
  },
});
