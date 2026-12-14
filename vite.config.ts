import { resolve } from 'node:path';
import tailwind from '@tailwindcss/postcss';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'frontend',
  envDir: resolve('.'),
  css: { postcss: { plugins: [tailwind()] } },
  build: { outDir: resolve('dist'), emptyOutDir: true },
});
