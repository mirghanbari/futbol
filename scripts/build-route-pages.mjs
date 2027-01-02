// Writes dist/<route>.html for every URL in the sitemap, as part of
// `npm run build`.
//
// GitHub Pages has no rewrite rule for a client-routed app. The 404.html
// fallback renders fine for a person, but it's served with an HTTP 404 status,
// so search engines were being told every page except the home page didn't
// exist — including everything the sitemap asked them to index. Pages does
// serve /standings/PL from standings/PL.html with a 200, so a copy of
// index.html at each listed route is all it takes.
//
// The sitemap is the route list on purpose: a page worth advertising is
// exactly a page that has to return 200. Team, player and match pages aren't
// in it and still go through 404.html.
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const BASE = "https://mirghanbari.github.io/futbol/";

const sitemap = await readFile(`${DIST}sitemap.xml`, "utf8");
const routes = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, url]) => {
  if (!url.startsWith(BASE)) throw new Error(`sitemap URL outside ${BASE}: ${url}`);
  return url.slice(BASE.length);
});

for (const route of routes.filter(Boolean)) {
  const file = `${DIST}${route}.html`;
  await mkdir(dirname(file), { recursive: true });
  await copyFile(`${DIST}index.html`, file);
}
await copyFile(`${DIST}index.html`, `${DIST}404.html`);
console.log(`Wrote ${routes.length - 1} route pages + 404.html.`);
