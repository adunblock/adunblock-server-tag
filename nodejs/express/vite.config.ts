import { defineConfig } from 'vite';
import { copyFileSync } from 'fs';
import { resolve } from 'path';
import dts from 'vite-plugin-dts';

export default defineConfig({
  plugins: [
    dts({
      insertTypesEntry: true,
      rollupTypes: true,
      // TypeScript reads index.d.ts as an ES module's types, because of
      // "type": "module", so `require` needs its own copy.
      afterBuild: () =>
        copyFileSync(resolve(__dirname, 'dist/index.d.ts'), resolve(__dirname, 'dist/index.d.cts')),
    }),
  ],
  build: {
    lib: {
      entry: resolve(__dirname, 'src/index.ts'),
      name: 'ServerTagExpress',
      formats: ['es', 'cjs'],
      // .cjs, not .js: "type": "module" makes Node read a .js file as an ES module.
      fileName: (format) => `index.${format === 'es' ? 'mjs' : 'cjs'}`,
    },
    rollupOptions: {
      external: ['express', 'node-fetch'],
      output: {
        globals: {
          express: 'express',
          'node-fetch': 'fetch',
        },
      },
    },
    target: 'node16',
    minify: false,
    sourcemap: true,
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
}); 