import { defineConfig } from 'vite';

// The site lives in site/; the exporter writes public/data/*.json, which the dev
// server serves as /data/*. In production the publisher copies fresh data next
// to the built site, so the build itself ships without data.
export default defineConfig({
  root: 'site',
  base: './',
  publicDir: '../public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    copyPublicDir: false,
  },
});
