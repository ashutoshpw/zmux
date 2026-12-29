import { body, fail, json, uuid } from "./common";

const label = /^(?!ibk_|ibssh_)[a-z0-9][a-z0-9_-]{0,62}$/i;

export async function workspaces(req: Request, db: D1Database, owner: string, path: string) {
  if (path === "/v1/workspaces" && req.method === "GET") {
    const { results } = await db.prepare("SELECT id,machine,terminal FROM workspace WHERE owner=? ORDER BY machine,terminal")
      .bind(owner).all();
    return json({ workspaces: results });
  }
  const key = path.slice("/v1/workspaces/".length);
  if (!uuid.test(key)) fail(400, "invalid_workspace");
  if (req.method === "PUT") {
    const { machine, terminal } = await body(req);
    if (typeof machine !== "string" || typeof terminal !== "string" || !label.test(machine) || !label.test(terminal))
      fail(400, "invalid_workspace");
    const row = await db.prepare(`INSERT OR REPLACE INTO workspace(owner,id,machine,terminal)
      SELECT ?,?,?,? WHERE (SELECT count(*) FROM workspace WHERE owner=? AND id<>?)<100 RETURNING id`)
      .bind(owner,key,machine,terminal,owner,key).first();
    if (!row) fail(409, "workspace_limit");
    return json({ id: key, machine, terminal });
  }
  if (req.method === "DELETE") {
    await db.prepare("DELETE FROM workspace WHERE owner=? AND id=?").bind(owner, key).run();
    return new Response(null, { status: 204 });
  }
  fail(405,"method_not_allowed");
}

export const panel = `<section class="security" aria-labelledby="ws-title">
<h2 id="ws-title">InstaBox sessions</h2>
<p>Save a shortcut to a machine in your own InstaBox account. Only the machine and tmux session names are synced.</p>
<div id="shortcuts"></div>
<details><summary>Add a shortcut</summary>
<form id="workspace-form">
<label for="machine">Machine name or ID</label><input id="machine" autocomplete="off" required maxlength="63" placeholder="dev-box">
<label for="terminal">tmux session</label><input id="terminal" required maxlength="63" value="work">
<button>Save shortcut</button></form>
</details>
<p class="message" role="status" id="workspace-status"></p>
<p>Run the command in a zmux terminal with the local zmux-instabox launcher and your signed-in InstaBox CLI. Attaching may wake a machine and incur charges.</p></section>`;

export const panelCSS = `
#shortcuts article {margin-bottom:1rem; padding:.8rem; background:#0f100e; border-radius:8px; overflow-wrap:anywhere}
#shortcuts button {width:auto; padding:.45rem .7rem; margin:.6rem .5rem 0 0}
#shortcuts code {display:block; font-size:.85rem}
summary {color:var(--accent);cursor:pointer}
#workspace-status:empty {display:none}`;

export const panelJS = String.raw`
const wsForm = document.querySelector("#workspace-form");
const feedback = document.querySelector("#workspace-status");
async function syncShortcuts(id, value) {
  feedback.textContent = "";
  try {
    if (id) {
      const result = await fetch("/v1/workspaces/" + id, {
        method: value ? "PUT" : "DELETE", headers: {"Content-Type":"application/json"},
        body: value ? JSON.stringify(value) : undefined
      });
      if (!result.ok) throw Error(result.status === 400 ? "Use only letters, numbers, underscores and hyphens. Never enter a token." : "Could not save this change.");
      wsForm.reset();
    }
    const response = await fetch("/v1/workspaces");
    if (!response.ok) throw Error("Sign in again to load shortcuts.");
    const container = document.querySelector("#shortcuts");
    container.replaceChildren();
    for (const row of (await response.json()).workspaces) {
      const item = document.createElement("article");
      const cmd = document.createElement("code");
      cmd.textContent = "zmux-instabox attach " + row.machine + " " + row.terminal;
      const copy = document.createElement("button");
      copy.textContent = "Copy command";
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(cmd.textContent); copy.textContent = "Copied"; }
        catch { feedback.textContent = "Select the command to copy it manually."; }
      };
      const remove = document.createElement("button");
      remove.className = "quiet";
      remove.textContent = "Forget shortcut";
      remove.onclick = () => syncShortcuts(row.id);
      item.append(cmd,copy,remove);
      container.append(item);
    }
  } catch (error) { feedback.textContent = error.message; }
}
wsForm.onsubmit = async event => {
  event.preventDefault();
  const machine = document.querySelector("#machine").value.trim();
  const terminal = document.querySelector("#terminal").value.trim();
  if (![machine, terminal].every(v => /^(?!ibk_|ibssh_)[a-z0-9][a-z0-9_-]{0,62}$/i.test(v))) {
    feedback.textContent = "Enter machine and session names only. Never enter a token.";
    return;
  }
  wsForm.querySelector("button").disabled = true;
  try { await syncShortcuts(crypto.randomUUID(), {machine,terminal}); }
  finally { wsForm.querySelector("button").disabled = false; }
};
if (session?.user) syncShortcuts();
`;
