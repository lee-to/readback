import { build } from "../app/node_modules/esbuild/lib/main.js";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(project, "bb-plugin-readback");
const root = resolve(process.argv[2]);
const target = resolve(root, "bb-plugin-readback");
const options = {
  bundle: true,
  format: "esm",
  minify: true,
  sourcemap: false,
  legalComments: "eof",
  charset: "utf8",
  external: ["react", "react/*", "react-dom", "react-dom/*", "@get-bb/plugin-sdk", "@get-bb/plugin-sdk/*"],
};

const sharedReact = {
  name: "readback-shared-react",
  setup(build) {
    build.onResolve({ filter: /^react$/ }, (args) => {
      if (args.kind === "require-call") return { path: args.path, namespace: "shared-react" };
    });
    build.onLoad({ filter: /^react$/, namespace: "shared-react" }, () => ({
      contents: 'import * as React from "react"; module.exports = React;',
      loader: "js",
    }));
  },
};
const ui = await build({
  ...options, entryPoints: [source + "/app.tsx"], outfile: target + "/ui.js", platform: "browser",
  jsx: "automatic", jsxDev: false, define: { "process.env.NODE_ENV": '"production"' },
  plugins: [sharedReact], metafile: true,
});
for (const output of Object.values(ui.metafile.outputs)) {
  if (output.imports.some(({ path, kind }) => path === "react" && kind === "require-call")) {
    throw new Error("Readback frontend still requires React dynamically");
  }
}
await build({
  ...options, entryPoints: [source + "/server.ts"], outfile: target + "/server.js", platform: "node", target: "node22",
});
writeFileSync(target + "/app.js", 'import "./ui.css";\nexport { default } from "./ui.js";\n');
const { name, version, type, engines, keywords, bbMarketplace, bb } = JSON.parse(readFileSync(source + "/package.json", "utf8"));
writeFileSync(target + "/package.json", JSON.stringify({
  name, version, type, engines, keywords, bbMarketplace, bb: { ...bb, server: "./server.js", app: "./app.js" },
}, null, 2) + "\n");
cpSync(source + "/assets", target + "/assets", { recursive: true });
cpSync(source + "/skills", target + "/skills", { recursive: true });
cpSync(source + "/screenshots", target + "/screenshots", { recursive: true });
const engineSource = resolve(project, "app/src-tauri");
const packagedEngineSource = resolve(root, "engine-source");
mkdirSync(packagedEngineSource, { recursive: true });
for (const path of ["Cargo.toml", "Cargo.lock", "build.rs", "src"]) {
  cpSync(resolve(engineSource, path), resolve(packagedEngineSource, path), { recursive: true });
}
cpSync(resolve(project, "scripts/bb-archive-README.md"), resolve(root, "README.md"));
