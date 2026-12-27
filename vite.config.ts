import { defineConfig } from 'vite'

export default defineConfig({
  base: './',
  server: {
    host: true,
    port: 5180,
    // The embedding example imports the built library from /dist-lib.
    fs: { allow: ['..'] }
  },
  publicDir: 'public',
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 2048,
    assetsDir: 'app',
    rollupOptions: {
      input: 'src/index.html'
    }
  },
  worker: {
    format: 'es'
  }
})
