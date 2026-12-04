import { copyFile, mkdir, readdir } from "node:fs/promises";

const root = new URL("../", import.meta.url);
await mkdir(new URL("dist/src/", root), { recursive: true });
const files = ["index.html", "styles.css", ...(await readdir(new URL("src/", root))).map(file => "src/" + file)];
await Promise.all(files.map(file => copyFile(new URL(file, root), new URL("dist/" + file, root))));
console.log(`Built ${files.length} static files into dist/.`);
