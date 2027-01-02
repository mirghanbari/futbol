import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Served from the GitHub Pages project subpath https://<user>.github.io/futbol/,
// so assets are referenced under /futbol/. (Override with `vite build --base`
// if the repo is ever renamed or served elsewhere.)
// https://vite.dev/config/
export default defineConfig({
  base: "/futbol/",
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        // League data gets a stable name (assets/PL-matches.js), not a content
        // hash. Each deploy replaces the whole site, so a hashed name meant
        // every data refresh deleted the files an already-open tab was about
        // to ask for, and switching league failed until a reload. Pages caches
        // for 10 minutes, which is the most a stable name can lag by.
        chunkFileNames: (chunk) => {
          const league = chunk.facadeModuleId?.match(/\/leagues\/([^/]+)\/([^/]+)\.json$/);
          return league ? `assets/${league[1]}-${league[2]}.js` : "assets/[name]-[hash].js";
        },
      },
    },
  },
});
