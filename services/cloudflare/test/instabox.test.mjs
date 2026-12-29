import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("BYO launcher uses the local provider and reconnects to the same tmux session", t => {
  const dir=mkdtempSync(join(tmpdir(),"zmux-ib-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const log=join(dir,"calls");
  for (const cmd of ["ssh","instabox"]) writeFileSync(join(dir,cmd),`#!/bin/sh
echo "${cmd} $*" >> "$CALLS"
if [ "$1" = ssh-config ]; then echo "Host dev.instabox"; fi
if [ "$1" = -F ]; then grep -q "Host dev.instabox" "$2" || exit 1; fi
`,{mode:0o700});
  const run=(...args)=>spawnSync("./bin/zmux-instabox",args,{env:{
    PATH:dir+":/usr/bin:/bin",TMPDIR:dir,CALLS:log,
  }}).status;
  for(const args of [["attach","dev","-bad"],["attach","dev","x;cmd"],["delete","dev","wrong"],
    ["create","--help"],["shell","ibk_sample"]]) assert.equal(run(...args),2);
  assert.deepEqual(readdirSync(dir).sort(),["instabox","ssh"]);
  for(const args of [["list"],["create","dev"],["shell","dev"],["attach","dev","work"],["suspend","dev"],
    ["resume","dev"],["attach","dev","work"],["delete","dev","dev"]]) assert.equal(run(...args),0);
  const calls=readFileSync(log,"utf8");
  assert.equal(calls.match(/-t dev.instabox tmux new-session -A -s work/g).length,2);
  assert.match(calls,/instabox ls\ninstabox create --name dev\ninstabox ssh dev/);
  assert.match(calls,/instabox suspend dev\ninstabox resume dev/);
  assert.match(calls,/instabox rm dev/);
  assert.deepEqual(readdirSync(dir).sort(),["calls","instabox","ssh"]);
});
