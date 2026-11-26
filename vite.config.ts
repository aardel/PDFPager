import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'esnext', // mupdf uses top-level await
    sourcemap: true, // keep console errors readable for future bug reports — no secrets in a client-only app
  },
  // mupdf locates its .wasm relative to its own module URL, which pre-bundling breaks
  optimizeDeps: {
    exclude: ['mupdf'],
  },
  server: {
    port: 5173,
    strictPort: true,
  }
});
