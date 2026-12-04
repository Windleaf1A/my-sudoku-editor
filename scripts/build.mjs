import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const dist = new URL("dist/", root);
const [html, css, modules] = await Promise.all([
  readFile(new URL("index.html", root), "utf8"),
  readFile(new URL("styles.css", root)),
  readdir(new URL("src/", root)),
]);

const styleVersion = createHash("sha256").update(css).digest("hex").slice(0, 12);
const index = html.replace('href="./styles.css"', `href="./styles.css?v=${styleVersion}"`);
if (index === html) throw new Error("The stylesheet link is missing from index.html.");

await mkdir(new URL("src/", dist), { recursive: true });
await Promise.all([
  writeFile(new URL("index.html", dist), index),
  writeFile(new URL("styles.css", dist), css),
  ...modules.map(file => copyFile(new URL("src/" + file, root), new URL("src/" + file, dist))),
]);
console.log(`Built ${modules.length + 2} static files into dist/.`);
