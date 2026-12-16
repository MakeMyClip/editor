import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    cli: 'src/cli.ts',
  },
  format: ['esm'],
  target: 'node24',
  clean: true,
  sourcemap: false,
  splitting: false,
  shims: false,
});
