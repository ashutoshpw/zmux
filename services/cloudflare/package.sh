#!/bin/sh
# Produce a review archive from a clean, checked commit. Never collect local state or .dev.vars.
set -eu
cd "$(dirname "$0")"
sha=$(git rev-parse HEAD)
[ -z "$(git status --porcelain -- . ../control-plane/public ../control-plane/src/page.ts ../control-plane/src/security.ts)" ] ||
  { echo "Commit the candidate before packaging" >&2; exit 1; }
npm run check
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp -R migrations bin ../control-plane/public ../../LICENSE README.md package-lock.json "$stage/"
cp dist/index.js dist/index.js.map "$stage/"
node --input-type=module - "$stage" "$sha" <<'JS'
import fs from "node:fs";
const [, , dir, source_sha] = process.argv;
const config = JSON.parse(fs.readFileSync("wrangler.jsonc","utf8"));
config.main = "index.js";
config.assets.directory = "./public";
config.no_bundle = true;
fs.writeFileSync(dir+"/wrangler.jsonc",JSON.stringify(config,null,2));
fs.writeFileSync(dir+"/receipt.json",JSON.stringify({source_sha,deployed:false},null,2));
const packages = JSON.parse(fs.readFileSync("package-lock.json","utf8")).packages;
for(const [path, meta] of Object.entries(packages)) {
  if(!path || meta.dev || !fs.existsSync(path)) continue;
  const license = fs.readdirSync(path).find(name=>/^licen[sc]e/i.test(name));
  const source = license ? path+"/"+license : path === "node_modules/@better-auth/utils" ?
    "node_modules/better-auth/LICENSE.md" : null;
  if(!source) throw Error("Missing license for "+path);
  fs.appendFileSync(dir+"/NOTICE.txt",path+" "+meta.version+"\n"+fs.readFileSync(source,"utf8")+"\n");
}
JS
archive="zmux-cloudflare-$sha.tar.gz"
tar -C "$stage" -czf "dist/$archive" .
(cd dist && sha256sum "$archive" >"$archive.sha256" && sha256sum -c "$archive.sha256")
