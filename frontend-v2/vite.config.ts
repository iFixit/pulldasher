import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// eslint-import-resolver-node can't follow exports-only packages (no
// "main"/"module" fallback); tsc and vite both resolve this fine.
// eslint-disable-next-line import/no-unresolved
import tailwindcss from '@tailwindcss/vite';

// Served by the express app at / (see app.js); the dev server proxies
// /token and the socket back to a locally running pulldasher backend.
export default defineConfig({
   plugins: [react(), tailwindcss()],
   build: {
      // The entry chunk is the review board itself: about 513 kB minified
      // (165 kB gzip), mostly our own board code plus react-dom and
      // socket.io-client. Projects, My Work, charts, markdown and the date
      // picker already load lazily. vite's default 500 kB warning fired on
      // every build, so this budget sits just above today's size: a warning
      // now means the board grew and should split something out.
      chunkSizeWarningLimit: 600,
   },
   server: {
      // the derive/CI model lives in ../shared (imported by both this app and
      // the pulldasher backend); let the dev server read one level up
      fs: { allow: ['..'] },
      proxy: {
         '/token': 'http://localhost:3000',
         '/socket.io': { target: 'http://localhost:3000', ws: true },
         '/stats-history': 'http://localhost:3000',
         '/merged-data': 'http://localhost:3000',
         '/user-names': 'http://localhost:3000',
         '/projects-data': 'http://localhost:3000',
         '/project-standing': 'http://localhost:3000',
         '/work-data': 'http://localhost:3000',
         '/project-work': 'http://localhost:3000',
         '/project-issues': 'http://localhost:3000',
         '/roadmap': 'http://localhost:3000',
         '/initiatives': 'http://localhost:3000',
         '/settings': 'http://localhost:3000',
      },
   },
});
