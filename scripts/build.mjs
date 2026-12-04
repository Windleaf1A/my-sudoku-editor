import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const dist = new URL("dist/", root);
const [html, css, moduleNames] = await Promise.all([
  readFile(new URL("index.html", root), "utf8"),
  readFile(new URL("styles.css", root)),
  readdir(new URL("src/", root)),
]);

const modules = await Promise.all(moduleNames.sort().map(async name => ({
  path: "./src/" + name,
  contents: await readFile(new URL("src/" + name, root)),
})));
const moduleHash = createHash("sha256");
for (const { path, contents } of modules) moduleHash.update(path).update("\0").update(contents).update("\0");
const moduleVersion = moduleHash.digest("hex").slice(0, 12);
const imports = Object.fromEntries(modules.map(({ path }) => [path, `${path}?v=${moduleVersion}`]));

const styleVersion = createHash("sha256").update(css).digest("hex").slice(0, 12);
const styleLink = 'href="./styles.css"';
const entryScript = '<script type="module" src="./src/app.js"></script>';
if (!html.includes(styleLink) || !html.includes(entryScript) || !imports["./src/app.js"]) {
  throw new Error("The stylesheet link or entry script is missing.");
}
const index = html.replace(styleLink, `href="./styles.css?v=${styleVersion}"`)
  .replace(entryScript, () => `<script type="importmap">${JSON.stringify({ imports })}</script>\n  ` +
    `<script type="module" src="${imports["./src/app.js"]}"></script>`);

await mkdir(new URL("src/", dist), { recursive: true });
await Promise.all([
  writeFile(new URL("index.html", dist), index),
  writeFile(new URL("styles.css", dist), css),
  ...modules.map(({ path, contents }) => writeFile(new URL(path, dist), contents)),
]);
console.log(`Built ${modules.length + 2} static files into dist/.`);
