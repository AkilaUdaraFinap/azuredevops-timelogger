import { defineConfig } from 'vite';

// PERFORMANCE STRATEGY:
// We deliberately do NOT inline everything into one file. Real code
// splitting is what we want: the instant-render path (timer UI, store,
// local timer logic) ships as one small entry chunk, and the Azure DevOps
// SDK — which is only needed once we're confirmed to be running inside the
// ADO host — ships as a SEPARATE chunk that's fetched lazily via dynamic
// import(), well after first paint. Inlining everything into a single
// <script> block (e.g. via vite-plugin-singlefile) would force the browser
// to parse the SDK's code eagerly even though it doesn't run until later,
// which works against the "lazy loading / code splitting" goal. CSS is
// still inlined directly in index.html (see that file) since CSS blocks
// first paint regardless of chunking, so that one stays as a literal
// <style> block with zero extra request.
export default defineConfig({
  base: './',
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    minify: 'terser',
    terserOptions: {
      compress: {
        drop_console: true, // strip console.* in prod build
        drop_debugger: true,
        passes: 2
      }
    },
    target: 'es2019',
    cssCodeSplit: false,
    reportCompressedSize: true,
    chunkSizeWarningLimit: 200
  }
});

