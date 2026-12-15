type Item = Record<string, any>;
type Section = "overview"|"fleet"|"computers"|"work"|"artifacts"|"approvals"|"agents"|"teams"|"workspaces"|"messages"|"models"|"secrets"|"skills"|"mcp"|"knowledge"|"settings"|"users"|"audit";
type LoadSpec = [string, string, string | null];
type ApiFailure = { message: string; status: number; code?: string };

const $ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document): T | null =>
  root.querySelector(selector) as T | null;
const $$ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document): T[] =>
  Array.from(root.querySelectorAll(selector)) as T[];
const esc = (v: unknown): string => String(v ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c] || c));
const list = (payload: Item | undefined, key: string): Item[] =>
  Array.isArray(payload?.[key]) ? payload[key] : [];
const ago = (v: unknown): string => {
  if (!v) return "Never";
  const t = new Date(String(v)).getTime();
  if (!Number.isFinite(t)) return String(v);
  const n = Math.max(0, Math.floor((Date.now() - t) / 1000));
  return n < 60 ? `${n}s ago` : n < 3600 ? `${Math.floor(n/60)}m ago` :
    n < 86400 ? `${Math.floor(n/3600)}h ago` : `${Math.floor(n/86400)}d ago`;
};
const date = (v: unknown): string => {
  if (!v) return "—";
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
};
const byteSize = (v: unknown): string => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB","MB","GB","TB"];
  let s = n / 1024, i = 0;
  while (s >= 1024 && i < units.length - 1) { s /= 1024; i++; }
  return `${s.toFixed(1)} ${units[i]}`;
};
const keygen = (): string => globalThis.crypto?.randomUUID?.() || `harness-${Date.now()}-${Math.random().toString(16).slice(2)}`;

class API {
  csrf = "";
  setCSRF(token: string): void { this.csrf = token || ""; }
  async request<T = Item>(path: string, init: RequestInit = {}): Promise<T> {
    const method = String(init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers || {});
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    if (!["GET","HEAD","OPTIONS"].includes(method) && this.csrf) headers.set("X-CSRF-Token", this.csrf);
    const url = path === "/healthz" || path === "/readyz" ? path : `/v1${path}`;
    const response = await fetch(url, { ...init, method, headers, credentials:"same-origin" });
    const raw = await response.text();
    let data: any = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message:raw }; }
    if (!response.ok) {
      const error = data?.error || {};
      throw { message:error.message || data.message || `Request failed (${response.status})`,
        status:response.status, code:error.code } satisfies ApiFailure;
    }
    return data as T;
  }
  get<T = Item>(path:string):Promise<T> { return this.request<T>(path); }
  post<T = Item>(path:string, body:unknown = {}):Promise<T> {
    return this.request<T>(path,{method:"POST",body:JSON.stringify(body)});
  }
  put<T = Item>(path:string, body:unknown):Promise<T> {
    return this.request<T>(path,{method:"PUT",body:JSON.stringify(body)});
  }
  patch<T = Item>(path:string, body:unknown):Promise<T> {
    return this.request<T>(path,{method:"PATCH",body:JSON.stringify(body)});
  }
  delete<T = Item>(path:string):Promise<T> {
    return this.request<T>(path,{method:"DELETE"});
  }
}
const api = new API();

const nav: {group:string;items:[Section,string,string][]}[] = [
  {group:"Operate",items:[["overview","Overview","◫"],["fleet","Fleet & nodes","▦"],["computers","Computers","▣"],["work","Assignments & runs","⇢"],["artifacts","Artifacts","▤"],["approvals","Approvals","◇"]]},
  {group:"Workforce",items:[["agents","Agents","◎"],["teams","Teams","◉"],["workspaces","Workspaces","▤"],["messages","Messages","↗"]]},
  {group:"Platform",items:[["models","Models & providers","◈"],["secrets","Secrets","⌑"],["skills","Skills","✳"],["mcp","MCP servers","⌘"],["knowledge","Shared knowledge","▧"]]},
  {group:"Administration",items:[["settings","Configuration","⚙"],["users","Users & roles","♙"],["audit","Audit log","≋"]]}
];
const meta: Record<Section,[string,string,string]> = {
  overview:["Overview","Live operational picture of the Harness control plane.","OPERATIONS"],
  fleet:["Fleet & nodes","Node inventory, Worker connectivity, synchronization and telemetry.","INFRASTRUCTURE"],
  computers:["Computers","Managed execution environments registered by Workers.","INFRASTRUCTURE"],
  work:["Assignments & runs","Durable work, placement, attempts and execution history.","WORKFORCE"],
  artifacts:["Artifacts","Files and provenance registered by completed Worker runs.","WORKFORCE"],
  approvals:["Approval center","Review restricted operations with exact scope and decision history.","GOVERNANCE"],
  agents:["Agents","Durable identities, responsibilities, home Workers and policy tiers.","WORKFORCE"],
  teams:["Teams","Coordinate Agents without implicitly granting additional privileges.","WORKFORCE"],
  workspaces:["Workspaces","Projects composed of explicitly scoped repositories and resources.","WORKFORCE"],
  messages:["Messages","Server-mediated Agent communication and delivery status.","WORKFORCE"],
  models:["Models & providers","Provider connections, model profiles and Worker assignments.","PLATFORM"],
  secrets:["Secrets","Encrypted Secret References and their administrative lifecycle.","SECURITY"],
  skills:["Skills","Versioned reusable skill definitions and Worker assignments.","PLATFORM"],
  mcp:["MCP servers","Versioned MCP definitions and explicit distribution targets.","PLATFORM"],
  knowledge:["Shared knowledge","RAW, wiki and AI_out with provenance and explicit promotion.","PLATFORM"],
  settings:["Configuration","Revisioned desired configuration and rollback history.","ADMINISTRATION"],
  users:["Users & roles","Human access, account state and role administration.","ADMINISTRATION"],
  audit:["Audit log","Append-only record of administrative and Worker events.","ADMINISTRATION"]
};
const loaders: Record<Section,LoadSpec[]> = {
  overview:[["nodes","/admin/nodes","nodes"],["workers","/admin/workers","workers"],["groups","/admin/groups","groups"],["agents","/admin/agents","agents"],["assignments","/admin/work-assignments","assignments"],["computers","/admin/computers","computers"],["approvals","/admin/approvals","approvals"],["audit","/admin/audit?limit=12","events"]],
  fleet:[["nodes","/admin/nodes","nodes"],["workers","/admin/workers","workers"],["groups","/admin/groups","groups"]],
  computers:[["computers","/admin/computers","computers"]],
  work:[["assignments","/admin/work-assignments","assignments"],["agents","/admin/agents","agents"],["teams","/admin/teams","teams"],["workspaces","/admin/workspaces","workspaces"]],
  artifacts:[["artifacts","/admin/artifacts","artifacts"]],
  approvals:[["approvals","/admin/approvals","approvals"]],
  agents:[["agents","/admin/agents","agents"],["nodes","/admin/nodes","nodes"],["computers","/admin/computers","computers"],["assignments","/admin/work-assignments","assignments"],["teams","/admin/teams","teams"],["workspaces","/admin/workspaces","workspaces"]],
  teams:[["teams","/admin/teams","teams"],["agents","/admin/agents","agents"],["workspaces","/admin/workspaces","workspaces"],["assignments","/admin/work-assignments","assignments"]],
  workspaces:[["workspaces","/admin/workspaces","workspaces"],["agents","/admin/agents","agents"],["teams","/admin/teams","teams"]],
  messages:[["messages","/admin/messages","messages"]],
  models:[["providers","/admin/provider-connections","provider_connections"],["profiles","/admin/model-profiles","model_profiles"],["workers","/admin/workers","workers"]],
  secrets:[["secrets","/admin/secrets","secrets"]],
  skills:[["resources","/admin/resources/skill","resources"],["workers","/admin/workers","workers"],["groups","/admin/groups","groups"]],
  mcp:[["resources","/admin/resources/mcp","resources"],["workers","/admin/workers","workers"],["groups","/admin/groups","groups"]],
  knowledge:[["files","/admin/knowledge","files"]],
  settings:[["config","/admin/config",null]],
  users:[["users","/admin/users","users"]],
  audit:[["events","/admin/audit?limit=300","events"]]
};
const state: {
  user:Item|null; section:Section; data:Record<string,Item>; errors:Record<string,ApiFailure>;
  theme:string; refreshing:boolean; updated:number; timer:number|null;
} = {user:null,section:"overview",data:{},errors:{},theme:"dark",refreshing:false,updated:0,timer:null};

const data = (key:string):Item[] => state.data[key]?.items || [];
const error = (key:string):ApiFailure|undefined => state.errors[key];
const isAdmin = ():boolean => state.user?.role === "administrator";
const badge = (value:unknown, forced?:string):string => {
  const raw = String(value ?? "unknown"), k = raw.toLowerCase().replace(/[^a-z0-9_-]/g,"");
  const tone = forced || (["online","active","running","succeeded","success","approved","applied","healthy","delivered"].includes(k) ? "good" :
    ["offline","failed","error","denied","revoked","blocked","expired"].includes(k) ? "bad" :
    ["pending","queued","awaiting_approval","warning","stale","unknown"].includes(k) ? "warn" : "neutral");
  return `<span class="badge ${tone}"><i></i>${esc(raw.replaceAll("_"," "))}</span>`;
};
const row = (cells:string[], search=""):string =>
  `<tr data-search="${esc(search.toLowerCase())}">${cells.map((v)=>`<td>${v}</td>`).join("")}</tr>`;
const table = (headers:string[], rows:string[], emptyTitle:string, emptyText:string, action=""):string =>
  rows.length ? `<div class="table-wrap"><table><thead><tr>${headers.map((x,i)=>`<th><button class="sort-button" type="button" data-sort-col="${i}" aria-label="Sort by ${esc(x)}">${esc(x)} <i aria-hidden="true">↕</i></button></th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>` :
    `<div class="empty"><span>⌁</span><strong>${esc(emptyTitle)}</strong><p>${esc(emptyText)}</p>${action}</div>`;
const filter = (placeholder="Filter records…"):string =>
  `<div class="table-tools"><label>⌕ <input type="search" data-filter placeholder="${esc(placeholder)}"></label><small>Filter visible records</small></div>`;
const panel = (title:string, subtitle:string, body:string, action=""):string =>
  `<section class="panel"><header><div><h2 id="modal-title">${esc(title)}</h2><p>${esc(subtitle)}</p></div>${action}</header>${body}</section>`;
const failure = (key:string, label:string):string => {
  const e = error(key);
  if (!e) return "";
  const missing = e.status === 404;
  return `<div class="notice ${missing?"muted":"error"}"><b>${missing?"API endpoint not available":"Could not load data"}</b><p>${missing?`This Server revision does not expose the ${esc(label)} API yet. This page will become active when the corresponding control-plane route is integrated.`:esc(e.message)}</p></div>`;
};
const emptyAction = (kind:string,label:string):string =>
  `<button class="button primary" data-action="create" data-kind="${kind}">＋ ${label}</button>`;
const metric = (label:string,value:string,foot:string,icon:string,section:Section):string =>
  `<a class="metric" href="#/${section}" data-route="${section}"><small>${esc(label)} <i>${icon}</i></small><strong>${esc(value)}</strong><span>${esc(foot)}</span></a>`;
const when = (v:unknown):string => `<span class="muted">${esc(ago(v))}</span>`;

function overview():string {
  const nodes=data("nodes"),workers=data("workers"),agents=data("agents"),assignments=data("assignments"),computers=data("computers"),approvals=data("approvals");
  const online=workers.filter(x=>x.online===true).length, pending=approvals.filter(x=>x.status==="pending").length;
  const active=assignments.filter(x=>["running","claimed"].includes(x.state)).length;
  const failed=assignments.filter(x=>["failed","blocked"].includes(x.state)).length;
  const metrics=[
    metric("Nodes",String(nodes.length),`${workers.length} enrolled Workers`,"▦","fleet"),
    metric("Workers online",error("workers")?"—":String(online),"Heartbeat status","⌁","fleet"),
    metric("Agents",error("agents")?"—":String(agents.length),"Durable identities","◎","agents"),
    metric("Active assignments",error("assignments")?"—":String(active),`${failed} failed or blocked`,"⇢","work"),
    metric("Running Computers",error("computers")?"—":String(computers.filter(x=>x.state==="running").length),"Managed environments","▣","computers"),
    metric("Pending approvals",error("approvals")?"—":String(pending),"Human decisions required","◇","approvals")
  ].join("");
  const nodeRows=nodes.slice(0,7).map(n=>{
    const t=n.telemetry||{},inv=n.inventory||{},os=inv.os||{};
    return row([
      `<b>${esc(n.name||n.id)}</b><small class="mono">${esc(n.worker_id||n.id)}</small>`,
      badge(n.online?"online":n.status),esc(os.distribution||os.name||"—"),
      t.cpu_utilization==null?"—":`${Math.round(Number(t.cpu_utilization))}%`,
      badge(n.sync_status||"unknown")
    ],`${n.name} ${n.id} ${n.status}`);
  });
  const events=data("audit").slice(0,6).map(e=>row([
    `<b>${esc(e.action)}</b><small>${esc(e.actor_type)}:${esc(e.actor_id)}</small>`,
    `<span class="mono">${esc(e.target||"—")}</span>`,when(e.created_at)
  ],`${e.action} ${e.target} ${e.actor_id}`));
  const pendingRows=approvals.filter(x=>x.status==="pending").slice(0,4).map(x=>row([
    `<b>${esc(x.operation)}</b><small>${esc(x.agent_name||x.requested_by_agent_id)}</small>`,
    esc(x.worker_id||"—"),`<button class="button mini" data-action="review" data-id="${esc(x.id)}">Review</button>`
  ],`${x.operation} ${x.agent_name} ${x.worker_id}`));
  const missing=["agents","assignments","computers","approvals"].filter(k=>error(k)?.status===404);
  return `<div class="metrics">${metrics}</div>
    ${missing.length?`<div class="notice"><b>Some modules are not available on this Server revision.</b><p>${esc(missing.join(", "))} display no sample data; the UI will use live API data when those routes exist.</p></div>`:""}
    <div class="dash-grid">
      ${panel("Fleet health",`${nodes.length} Nodes · telemetry is shown only when reported`,
        `${failure("nodes","Node fleet")}${table(["Node / Worker","Status","Operating system","CPU","Sync"],nodeRows,"No Nodes enrolled","Enroll a Worker to begin receiving inventory.",'<button class="button" data-action="enroll">＋ Enroll Worker</button>')}`,
        `<a class="panel-link" href="#/fleet" data-route="fleet">View fleet →</a>`)}
      ${panel("Recent activity","Latest records from the Server audit log",
        `${failure("audit","Audit log")}${table(["Event","Target","When"],events,"No activity yet","Administrative and Worker events appear here.")}`,
        `<a class="panel-link" href="#/audit" data-route="audit">Audit log →</a>`)}
      <div class="span-all">${panel("Approval queue","Protected work remains gated until an authorized human decides",
        `${failure("approvals","Approval center")}${table(["Operation","Worker",""],pendingRows,"No pending approvals","Approval requests appear here when an Agent asks for human authorization.")}`,
        `<a class="panel-link" href="#/approvals" data-route="approvals">Open queue →</a>`)}</div>
    </div>
    <p class="footnote">No historical resource trend endpoint is available yet. Stale telemetry is not presented as current capacity.</p>`;
}
function fleet():string {
  if(error("nodes")) return failure("nodes","Node fleet");
  const nodes=data("nodes"),workers=data("workers"),groups=data("groups");
  const nrows=nodes.map(n=>{
    const inv=n.inventory||{},cpu=inv.cpu||{},os=inv.os||{},ram=inv.memory?.total_bytes;
    const gpu=Array.isArray(inv.gpus)?inv.gpus.map((g:any)=>g.model||g.name).join(", "):"—";
    const t=n.telemetry||{};
    return row([
      `<b>${esc(n.name||n.id)}</b><small class="mono">${esc(n.id)}</small>`,badge(n.online?"online":n.status),
      `${esc(os.distribution||os.name||"—")}<small>${esc(os.version||"")}</small>`,
      `${esc(cpu.model||"—")}<small>${cpu.logical_cores?`${cpu.logical_cores} logical cores`:""}</small>`,
      ram?byteSize(ram):"—",esc(gpu),
      t.cpu_utilization==null?"—":`${Math.round(Number(t.cpu_utilization))}%`,
      badge(n.sync_status||"unknown"),when(n.last_seen_at)
    ],`${n.name} ${n.id} ${os.name} ${cpu.model} ${gpu}`);
  });
  const wrows=workers.map(w=>row([
    `<b>${esc(w.name)}</b><small class="mono">${esc(w.id)}</small>`,badge(w.online?"online":w.status),
    esc(w.metadata?.worker_version||"—"),esc(w.applied_version??"—"),badge(w.sync_status),
    when(w.last_seen_at),`<button class="button mini" data-action="worker-detail" data-id="${esc(w.id)}">Inspect</button>`
  ],`${w.name} ${w.id} ${w.status}`));
  return `<div class="summary-strip"><div><b>${nodes.length}</b><span>Nodes</span></div><div><b>${workers.filter(w=>w.online).length}</b><span>Online Workers</span></div><div><b>${workers.filter(w=>w.sync_status==="failed").length}</b><span>Sync failures</span></div><div><b>${groups.length||"—"}</b><span>Groups</span></div></div>
    ${panel("Node inventory","Static inventory and dynamic telemetry are separate reported snapshots.",
      `${filter("Search Node, OS, CPU or GPU…")}${table(["Node","Status","OS","CPU","RAM","GPU","CPU load","Sync","Heartbeat"],nrows,"No Nodes enrolled","Create a one-time enrollment token and start a Worker.",'<button class="button" data-action="enroll">Enroll Worker</button>')}`)}
    ${panel("Worker registry","Online state is based on heartbeat freshness.",
      `${filter("Search Worker…")}${table(["Worker","Status","Version","Applied revision","Sync","Heartbeat",""],wrows,"No Workers enrolled","Workers appear after successful token exchange and heartbeat.")}`)}
    <p class="footnote">Inventory is a reported snapshot, not a security guarantee or scheduling reservation.</p>`;
}
function collection(section:Section):string {
  const itemMap:Record<string,any[]>={agents:data("agents"),teams:data("teams"),workspaces:data("workspaces"),computers:data("computers"),assignments:data("assignments"),artifacts:data("artifacts"),approvals:data("approvals"),messages:data("messages"),providers:data("providers"),profiles:data("profiles"),secrets:data("secrets"),resources:data("resources"),files:data("files"),users:data("users"),events:data("events")};
  const key:Record<Section,string>={agents:"agents",teams:"teams",workspaces:"workspaces",computers:"computers",work:"assignments",artifacts:"artifacts",approvals:"approvals",messages:"messages",models:"providers",secrets:"secrets",skills:"resources",mcp:"resources",knowledge:"files",users:"users",audit:"events",overview:"",fleet:"",settings:""};
  const k=key[section]; if(error(k)) return failure(k,meta[section][0]);
  const items=itemMap[k]||[];
  let headers:string[]=[],rows:string[]=[];
  const noAction=(title:string,desc:string,kind?:string)=>table(headers,rows,title,desc,kind?emptyAction(kind,`Add ${kind}`):"");
  if(section==="agents") {
    headers=["Agent","Role","Kind","State","Home Worker","Policy","Computer",""];
    rows=items.map(a=>row([`<b>${esc(a.name)}</b><small>${esc(a.description||a.id)}</small>`,esc(a.role),badge(a.kind),badge(a.state),esc(a.home_worker_id||"—"),badge(a.policy_tier),esc(a.computer_id||"—"),`<button class="button mini" data-action="agent-detail" data-id="${esc(a.id)}">Inspect</button> <button class="button mini" data-action="edit-agent" data-id="${esc(a.id)}">Edit</button> <button class="button mini" data-action="agent-state" data-state="${a.state==="active"?"paused":"active"}" data-id="${esc(a.id)}">${a.state==="active"?"Pause":"Activate"}</button>`],`${a.name} ${a.role} ${a.home_worker_id}`));
    return `${panel("Agent registry",`${items.length} durable identities`,`${filter()}${noAction("No Agents created","Create a named Agent and attach it to an active Node and Worker.","agent")}`)}<p class="footnote">Agent name and role are separate concepts. Team membership does not grant host, Computer or Secret access.</p>`;
  }
  if(section==="teams") {
    headers=["Team","Purpose","Coordinator","Members","Workspaces",""];
    rows=items.map(t=>row([`<b>${esc(t.name)}</b><small class="mono">${esc(t.id)}</small>`,esc(t.purpose||"—"),esc(t.coordinator_agent_id||"—"),`${(t.agent_ids||[]).length} Agents`,`${(t.workspace_ids||[]).length} workspaces`,`<button class="button mini" data-action="manage-team" data-id="${esc(t.id)}">Manage members</button> <button class="button mini" data-action="team-policy" data-id="${esc(t.id)}">Communication policy</button>`],`${t.name} ${t.purpose}`));
    return panel("Team directory",`${items.length} Teams`,`${filter()}${noAction("No Teams yet","Create a Team, choose its coordinator and initial members.","team")}`);
  }
  if(section==="workspaces") {
    headers=["Workspace","Description","Resources","Local-only","Updated",""];
    rows=items.map(w=>row([`<b>${esc(w.name)}</b><small class="mono">${esc(w.id)}</small>`,esc(w.description||"—"),`${(w.resources||[]).length}`,`${(w.resources||[]).filter((x:any)=>x.materialization==="local_cache"||x.kind==="local_folder").length}`,when(w.updated_at),`<button class="button mini" data-action="add-resource" data-id="${esc(w.id)}">Add resource</button> <button class="button mini" data-action="manage-access" data-id="${esc(w.id)}">Grant access</button>`],`${w.name} ${w.description}`));
    return panel("Workspaces","Typed resource graphs with explicit read/write and materialization rules.",`${filter()}${noAction("No Workspaces configured","Create a Workspace, then register repositories, folders, datasets or documentation.","workspace")}`);
  }
  if(section==="computers") {
    headers=["Computer","State","Kind","Node","Worker","Agent","Runtime","Limits",""];
    rows=items.map(c=>row([`<b>${esc(c.name)}</b><small class="mono">${esc(c.id)}</small>`,badge(c.state),badge(c.kind),esc(c.node_id||"—"),esc(c.worker_id||"—"),esc(c.agent_id||"—"),esc(c.image||c.runtime||"—"),`<code>${esc(JSON.stringify(c.limits||{}))}</code>`],`${c.name} ${c.id} ${c.agent_id}`));
    return `${panel("Managed Computers",`${items.length} registered environments`,`${filter()}${noAction("No managed Computers registered","Computers appear after a Worker registers an environment.")}`)}<p class="footnote">No Docker command or host-shell surface is exposed in this client. Lifecycle operations require explicit permission-checked Server APIs.</p>`;
  }
  if(section==="work") {
    headers=["Assignment","State","Policy","Owner","Workspace","Worker","Attempts","Updated",""];
    rows=items.map(a=>row([`<b>${esc(a.title)}</b><small class="mono">${esc(a.id)}</small>`,badge(a.state),badge(a.policy_tier||"routine"),esc(a.agent_id||a.team_id||"—"),esc(a.workspace_id||"—"),esc(a.assigned_worker_id||"Unplaced"),`${a.attempt??0}/${a.max_attempts??"—"}`,when(a.updated_at||a.created_at),`<button class="button mini" data-action="assignment" data-id="${esc(a.id)}">Inspect</button> ${["queued","claimed","running","blocked"].includes(a.state)?`<button class="button mini danger-ghost" data-action="cancel" data-id="${esc(a.id)}">Cancel</button>`:""} ${a.state==="blocked"?`<button class="button mini" data-action="resume" data-id="${esc(a.id)}">Resume</button>`:""}`],`${a.title} ${a.state} ${a.assigned_worker_id}`));
    return `${panel("Assignment queue",`${items.length} durable work items`,`${filter("Filter title, Agent, Worker or state…")}${noAction("No assignments yet","Create a durable assignment for exactly one Agent or Team.","assignment")}`)}<p class="footnote">An Assignment is durable intent; each Run is a concrete execution attempt. Workers execute locally in managed Computers.</p>`;
  }
  if(section==="artifacts") {
    headers=["Artifact","Assignment / Run","Worker","Size","Checksum","Created",""];
    rows=items.map(a=>row([`<b>${esc(a.name)}</b><small>${esc(a.media_type||"application/octet-stream")}</small>`,`<span class="mono">${esc(a.assignment_id||"—")}</span><small class="mono">${esc(a.run_id||"")}</small>`,`<span class="mono">${esc(a.worker_id||"—")}</span>`,byteSize(a.size_bytes),`<code>${esc(a.checksum_sha256||"—")}</code>`,when(a.created_at),`<button class="button mini danger-ghost" data-action="delete-artifact" data-id="${esc(a.id)}">Delete metadata</button>`],`${a.name} ${a.assignment_id} ${a.worker_id} ${a.media_type}`));
    return `${panel("Run artifacts",`${items.length} registered artifact records`,`${filter("Search filename, Assignment, Worker…")}${noAction("No artifacts registered","Worker Runs attach artifact metadata when they complete.")}`)}<p class="footnote">The Server stores artifact metadata and a protected content reference. This list does not imply that a browser download route exists.</p>`;
  }
  if(section==="approvals") {
    headers=["Operation","Agent","Worker","Assignment","Exact scope","Status","Requested",""];
    rows=items.map(a=>row([`<b>${esc(a.operation)}</b><small>${esc(a.risk_reason||"")}</small>`,esc(a.agent_name||a.requested_by_agent_id),esc(a.worker_id||"—"),esc(a.assignment_id||"—"),`<pre>${esc(JSON.stringify(a.details||{}))}</pre>`,badge(a.status),esc(date(a.requested_at)),a.status==="pending"?`<button class="button mini primary" data-action="review" data-id="${esc(a.id)}">Review</button>`:esc(a.decision_reason||"Decided")],`${a.operation} ${a.agent_name} ${a.worker_id} ${a.status}`));
    return `${panel("Human approval queue",`${items.filter(x=>x.status==="pending").length} pending · ${items.length} total`,`${filter()}${noAction("No approval requests","Protected operations appear here with scope and risk reason.")}`)}<div class="notice"><b>Approval is not a permission grant.</b><p>The Worker remains the final execution security boundary and independently enforces local policy.</p></div>`;
  }
  if(section==="messages") {
    headers=["Conversation","Type","Message","Assignment","Delivery","Sent"];
    rows=items.map(m=>row([`<b>${esc(m.from_agent_name||m.from_agent_id)}</b><small>to ${esc(m.to_agent_name||m.to_agent_id)}</small>`,badge(m.kind),esc(m.body),esc(m.assignment_id||"—"),badge(m.read_at?"read":m.delivered_at?"delivered":"pending"),when(m.created_at)],`${m.from_agent_name} ${m.to_agent_name} ${m.body}`));
    return `${panel("Durable Agent messages",`${items.length} Server-mediated messages`,`${filter()}${noAction("No Agent messages yet","Messages will appear after Workers send them.")}`)}<div class="notice"><b>Operator replies are not supported by this API.</b><p>This page reads durable messages. It does not create a fake browser-only chat transcript; a human-to-Agent send endpoint is required for composing messages.</p></div>`;
  }
  if(section==="models") {
    if(error("profiles")) return failure("profiles","Model profiles");
    const profiles=data("profiles"), providers=data("providers"), workers=data("workers");
    const pRows=providers.map(p=>row([`<b>${esc(p.name)}</b><small class="mono">${esc(p.id)}</small>`,badge(p.provider_family),esc(p.dialect),`<code>${esc(p.base_url)}</code>`,p.credential_configured?badge("credential configured","good"):badge("no credential","warn"),badge(p.health_status)],`${p.name} ${p.base_url}`));
    const mRows=profiles.map(p=>row([`<b>${esc(p.name)}</b><small class="mono">${esc(p.id)}</small>`,esc(p.provider_connection_name||p.provider_connection_id),`<code>${esc(p.provider_model_id)}</code>`,Number(p.context_window_tokens||0).toLocaleString(),esc(p.tool_calling),`r${esc(p.revision)}`],`${p.name} ${p.provider_model_id}`));
    const wRows=workers.map(w=>row([`<b>${esc(w.name)}</b><small class="mono">${esc(w.id)}</small>`,badge(w.online?"online":w.status),`<button class="button mini" data-action="assign-profile" data-id="${esc(w.id)}">Assign profile</button>`],`${w.name} ${w.id}`));
    return `<div class="two">${panel("Provider connections","Credentials are represented only by opaque Secret References.",table(["Provider","Family","Dialect","Endpoint","Credential","Health"],pRows,"No provider connections","Add a provider connection."))}${panel("Model profiles","Capabilities are operator-declared; validate them against real runtime behavior.",table(["Profile","Provider","Model ID","Context","Tool calling","Revision"],mRows,"No model profiles","Create a profile from a provider."))}</div>${panel("Worker model assignments","Desired profiles reconcile to applied Worker state.",table(["Worker","Status",""],wRows,"No Workers enrolled","Enroll Workers before assigning profiles."))}`;
  }
  if(section==="secrets") {
    headers=["Secret","Reference ID","Version","State","Updated",""];
    rows=items.map(s=>row([`<b>${esc(s.name)}</b><small>${esc(s.description||"")}</small>`,`<code>${esc(s.id)}</code>`,`v${esc(s.version)}`,s.revoked?badge("revoked"):badge("active"),when(s.updated_at),s.revoked?"—":`<button class="button mini" data-action="secret-grant" data-id="${esc(s.id)}">Grant access</button> <button class="button mini" data-action="rotate-secret" data-id="${esc(s.id)}">Rotate</button> <button class="button mini danger-ghost" data-action="revoke-secret" data-id="${esc(s.id)}">Revoke</button>`],`${s.name} ${s.id}`));
    return `${panel("Secret References","Encrypted values are never returned by read APIs.",`${filter()}${noAction("No Secret References","Store a value in the encrypted Server vault.","secret")}`)}<div class="notice"><b>Secret values are not retrievable.</b><p>Rotate credentials at their provider when revoking a value that may already have been delivered to a Worker.</p></div>`;
  }
  if(section==="skills"||section==="mcp") {
    headers=["Name","Version","SHA-256","Source","Updated",""];
    rows=items.map(r=>row([`<b>${esc(r.name)}</b><small class="mono">${esc(r.id)}</small>`,`v${esc(r.version)}`,`<code>${esc((r.sha256||"").slice(0,16))}</code>`,esc(r.source_url||"Local definition"),when(r.updated_at),`<button class="button mini" data-action="resource-detail" data-id="${esc(r.id)}">Inspect</button> <button class="button mini" data-action="resource-assign" data-id="${esc(r.id)}" data-kind="${section==="skills"?"skill":"mcp"}">Assign</button>`],`${r.name} ${r.id}`));
    return `${panel(section==="skills"?"Skill registry":"MCP definitions",`${items.length} versioned definitions`,`${filter()}${noAction(`No ${section==="skills"?"skills":"MCP definitions"} configured`,`Add a versioned ${section==="skills"?"SKILL.md package":"MCP server definition"}.`,section==="skills"?"skill":"mcp")}`)}<p class="footnote">${section==="skills"?"Skill content is versioned and assigned explicitly.":"MCP definitions cannot contain credentials. Use opaque *_ref fields and Secret Service grants."}</p>`;
  }
  if(section==="knowledge") {
    headers=["Namespace","Path","Version","Trust","Review state","Provenance","Updated",""];
    rows=items.map(f=>row([badge(f.namespace),`<b>${esc(f.path)}</b><small>${esc(f.project_id||"global")}</small>`,`v${esc(f.version)}`,badge(f.trust||"unverified"),badge(f.status),esc(f.provenance?.source||f.provenance?.worker_id||"—"),when(f.updated_at),f.namespace==="AI_out"&&f.status==="pending"?`<button class="button mini" data-action="promote" data-id="${esc(f.id)}">Review & promote</button>`:"—"],`${f.namespace} ${f.path} ${f.project_id}`));
    return `${panel("Shared knowledge",`${items.length} registered files`,`${filter()}${noAction("No shared knowledge","Add RAW/wiki source material or review Worker-submitted AI_out proposals.","knowledge")}`)}<div class="notice"><b>AI_out is untrusted by default.</b><p>Generated content is not promoted automatically. Review content and provenance before explicitly promoting into wiki.</p></div>`;
  }
  if(section==="users") {
    headers=["User","Role","Account","Created",""];
    rows=items.map(u=>row([`<b>${esc(u.username)}</b><small class="mono">${esc(u.id)}</small>`,badge(u.role),u.disabled?badge("disabled"):badge("active"),esc(date(u.created_at)),`<button class="button mini" data-action="toggle-user" data-id="${esc(u.id)}" data-disabled="${u.disabled?"false":"true"}">${u.disabled?"Enable":"Disable"}</button>`],`${u.username} ${u.role}`));
    return panel("Human accounts","Administrators can write. Operators are read-only.",`${filter()}${noAction("No users found","The first administrator is created during Server bootstrap.","user")}`);
  }
  if(section==="audit") {
    headers=["Time","Actor","Action","Target","Details"];
    rows=items.map(e=>row([esc(date(e.created_at)),`${esc(e.actor_type)}<small>${esc(e.actor_id)}</small>`,`<b>${esc(e.action)}</b>`,`<code>${esc(e.target||"—")}</code>`,`<pre>${esc(JSON.stringify(e.details||{}))}</pre>`],`${e.actor_type} ${e.actor_id} ${e.action} ${e.target}`));
    return panel("Audit events",`${items.length} recent records · newest first`,`${filter()}${noAction("No audit events","Administrative and Worker lifecycle actions appear here.")}`);
  }
  return "";
}

function formField(label:string,name:string,type="text",placeholder="",required=false,value=""):string {
  return `<label>${esc(label)}<input name="${esc(name)}" type="${type}" placeholder="${esc(placeholder)}" value="${esc(value)}" ${required?"required":""}></label>`;
}
function area(label:string,name:string,placeholder="",required=false,value=""):string {
  return `<label>${esc(label)}<textarea name="${esc(name)}" placeholder="${esc(placeholder)}" ${required?"required":""}>${esc(value)}</textarea></label>`;
}
function selectField(label:string,name:string,items:Item[],labeler:(x:Item)=>string,required=false):string {
  return `<label>${esc(label)}<select name="${esc(name)}" ${required?"required":""}><option value="">Select…</option>${items.map(x=>`<option value="${esc(x.id)}">${esc(labeler(x))}</option>`).join("")}</select></label>`;
}
function modalForm(kind:string):string {
  const agents=data("agents"),teams=data("teams"),spaces=data("workspaces"),providers=data("providers"),workers=data("workers"),nodes=data("nodes");
  const base=(desc:string,body:string)=>`<form class="form" data-form="${kind}"><p class="hint">${esc(desc)}</p>${body}<p class="form-error" data-form-error></p><div class="actions"><button type="button" class="button" data-action="close">Cancel</button><button type="submit" class="button primary">Create</button></div></form>`;
  if(kind==="agent") return base("Agent name and role remain separate; choose an active Node and Worker.",`${formField("Friendly name","name","text","James",true)}${formField("Role","role","text","Security Engineer",true)}${area("Description","description","Responsibilities")} ${selectField("Home Node","home_node_id",nodes.filter(n=>n.online),n=>`${n.name} · ${n.id}`,true)}${selectField("Home Worker","home_worker_id",workers.filter(w=>w.online),w=>`${w.name} · ${w.id}`,true)}<label>Kind<select name="kind"><option value="permanent">Permanent</option><option value="temporary">Temporary</option></select></label><label>Policy tier<select name="policy_tier"><option>routine</option><option>restricted</option><option>protected</option></select></label>${formField("Persistent Computer ID (optional)","computer_id")}${formField("Parent Assignment (temporary only)","parent_assignment_id")}`);
  if(kind==="edit-agent") return base("Update the Agent's identity profile. Name and role remain separate.",`${formField("Friendly name","name","text","James",true)}${formField("Role","role","text","Security Engineer",true)}${area("Description","description","Responsibilities")}`);
  if(kind==="secret-rotate") return base("Enter a replacement value. The previous encrypted version remains in history.",`${formField("New secret value","value","password","Replacement value",true)}`);
  if(kind==="team") return base("Create the Team and choose its coordinator and initial members.",`${formField("Team name","name","text","Security Review",true)}${area("Purpose","purpose","Team responsibilities")}${selectField("Coordinator Agent","coordinator_agent_id",agents,a=>`${a.name} · ${a.role}`)}<label>Initial Agent IDs (comma separated)<input name="agent_ids" placeholder="agt_…"></label>`);
  if(kind==="workspace") return base("A Workspace is a resource graph, not a single shared host folder.",`${formField("Workspace name","name","text","Mini-Mate",true)}${area("Description","description","Project context")}<label>Initial Agent IDs (comma separated)<input name="agent_ids"></label><label>Initial Team IDs (comma separated)<input name="team_ids"></label>`);
  if(kind==="assignment") return base("Choose exactly one Agent or Team target. The Server decides Worker placement.",`${formField("Title","title","text","Review a repository",true)}${area("Instructions","instructions","Task instructions and success criteria",true)}${selectField("Agent target","agent_id",agents.filter(a=>a.state==="active"),a=>`${a.name} · ${a.role}`)}${selectField("Team target","team_id",teams,t=>t.name)}${selectField("Workspace","workspace_id",spaces,s=>s.name)}<label>Policy tier<select name="policy_tier"><option>routine</option><option>restricted</option><option>protected</option></select></label>${formField("Maximum attempts","max_attempts","number","3",true,"3")}`);
  if(kind==="provider") return base("Remote providers require a Secret Reference. Never paste API keys here.",`${formField("Connection name","name","text","OpenAI",true)}<label>Provider family<select name="provider_family"><option>openai</option><option>anthropic</option><option>openai_compatible</option></select></label><label>API dialect<select name="dialect"><option>openai_chat_completions</option><option>openai_responses</option><option>anthropic_messages</option><option>openai_compatible</option></select></label>${formField("Base URL","base_url","url","https://api.example.com/v1",true)}${formField("Secret Reference ID","secret_ref_id","text","sec_…")}`);
  if(kind==="profile") return base("Model capabilities are explicit operator declarations; validate against provider behavior.",`${formField("Profile name","name","text","Coding small",true)}${selectField("Provider connection","provider_connection_id",providers,p=>p.name,true)}${formField("Provider model ID","provider_model_id","text","model-name",true)}<label>Dialect<select name="dialect"><option>openai_chat_completions</option><option>openai_responses</option><option>anthropic_messages</option><option>openai_compatible</option></select></label>${formField("Context tokens","context_window_tokens","number","32768",true,"32768")}${formField("Output tokens","output_limit_tokens","number","4096",true,"4096")}<label>Tool calling<select name="tool_calling"><option>native</option><option>none</option></select></label><label>Timeout seconds<input name="timeout_seconds" type="number" value="120"></label><label>Retry limit<input name="retry_limit" type="number" value="2"></label><label class="checkbox"><input name="streaming" type="checkbox"> Streaming supported</label><label class="checkbox"><input name="structured_output" type="checkbox"> Structured output supported</label>`);
  if(kind==="skill"||kind==="mcp") return base(kind==="skill"?"Add a versioned SKILL.md package.":"MCP definitions must not contain credentials.",`${formField("Name","name","text",kind==="skill"?"Code review":"Filesystem tools",true)}${formField("Source URL","source_url","url","https://…")}${area("Definition JSON","definition","{}",false,"{}")}${kind==="skill"?area("Skill content","content","SKILL.md content",true):""}`);
  if(kind==="workspace-resource") return base("Materialization is explicit; Worker-local folders are not automatically portable.", `<label>Resource kind<select name="kind"><option>git_repository</option><option>local_folder</option><option>documentation</option><option>dataset</option><option>artifact</option><option>environment_profile</option></select></label>${formField("Resource name","name","text","Harness repository",true)}${formField("Source","source","text","https://github.com/owner/repo",true)}${formField("Revision (optional)","revision","text","branch, tag or commit SHA")}<label>Access mode<select name="access_mode"><option value="read_only">Read-only</option><option value="read_write">Read-write</option></select></label><label>Materialization<select name="materialization"><option value="git_clone">Git clone</option><option value="download">HTTPS download</option><option value="sync">Sync</option><option value="local_cache">Worker-local cache</option><option value="artifact">Artifact reference</option></select></label>`);
  if(kind==="secret") return base("The value is encrypted at rest and cannot be retrieved via read APIs.",`${formField("Secret name","name","text","Kaggle token",true)}${formField("Description","description","text","Purpose")}${formField("Secret value","value","password","Enter secret",true)}<div class="notice"><b>Displayed once at entry.</b><p>Rotate provider-side credentials if they were already delivered to a Worker.</p></div>`);
  if(kind==="user") return base("Operators are read-only. Administrators can change Server state.",`${formField("Username","username","text","operator",true)}${formField("Initial password","password","password","Minimum 12 characters",true)}<label>Role<select name="role"><option value="operator">Operator (read-only)</option><option value="administrator">Administrator</option></select></label>`);
  if(kind==="knowledge") return base("Keep RAW, curated wiki and untrusted AI_out proposals separate.",`<label>Namespace<select name="namespace"><option>RAW</option><option>wiki</option><option>AI_out</option></select></label>${formField("Project ID","project_id","text","global")}${formField("Relative path","path","text","guide.md",true)}${area("Content","content","Markdown content",true)}`);
  return "";
}
function headingActions(section:Section):string {
  const add=(kind:string,label:string)=>`<button class="button primary" data-action="create" data-kind="${kind}" ${isAdmin()?"":"disabled"}>＋ ${label}</button>`;
  const map:Partial<Record<Section,string>>={
    fleet:`<button class="button primary" data-action="enroll" ${isAdmin()?"":"disabled"}>＋ Enroll Worker</button>`,
    agents:add("agent","Create Agent"),teams:add("team","Create Team"),workspaces:add("workspace","Create Workspace"),
    work:add("assignment","New assignment"),models:`<button class="button" data-action="create" data-kind="provider" ${isAdmin()?"":"disabled"}>＋ Provider</button>${add("profile","Model profile")}`,
    skills:add("skill","Add skill"),mcp:add("mcp","Add MCP"),knowledge:add("knowledge","Add document"),secrets:add("secret","Store secret"),users:add("user","Add user"),
    settings:`<button class="button" data-action="save-config" ${isAdmin()?"":"disabled"}>Save configuration</button>`
  };
  return `${map[section]||""}<button class="button" data-action="refresh">Refresh ↻</button>`;
}
function shell():void {
  const [title,subtitle,eyebrow]=meta[state.section];
  $("#app")!.innerHTML=`<div class="app" data-theme="${state.theme}">
    <a class="skip-link" href="#main-content">Skip to main content</a>
    <aside class="sidebar" id="sidebar">
      <div class="brand"><span class="brand-icon">H</span><b>harness<span>.server</span></b><small>2.0</small></div>
      <div class="workspace"><span>⌘</span><div><b>Control plane</b><small>Current deployment</small></div></div>
      <nav aria-label="Primary navigation">${nav.map(g=>`<div class="nav-group"><small>${g.group}</small>${g.items.map(([k,l,i])=>`<a href="#/${k}" data-route="${k}" class="${state.section===k?"active":""}"><i>${i}</i>${l}${k==="approvals"&&data("approvals").filter(x=>x.status==="pending").length?`<em>${data("approvals").filter(x=>x.status==="pending").length}</em>`:""}</a>`).join("")}</div>`).join("")}</nav>
      <div class="sidebar-footer"><span id="health-dot"></span><span id="health-label">Checking Server</span><a href="https://github.com/2kfi/harness/tree/feat/harness-2.0/server" target="_blank" rel="noreferrer">Documentation ↗</a></div>
    </aside>
    <div class="main">
      <header class="topbar"><button class="mobile" data-action="menu">☰</button><div class="crumb">Harness <span>/</span> <b>${esc(title)}</b></div>
        <div class="top-actions"><span class="connection"><i id="connection-dot"></i><span id="connection-label">Connected</span></span>
          <button data-action="refresh" title="Refresh">↻</button><button data-action="theme" title="Theme">${state.theme==="dark"?"☼":"☾"}</button>
          <div class="user"><i>${esc((state.user?.username||"U").slice(0,1).toUpperCase())}</i><span><b>${esc(state.user?.username)}</b><small>${esc(state.user?.role)}</small></span>
          <button data-action="logout" title="Sign out">↪</button></div></div></header>
      <main id="main-content" tabindex="-1"><div class="page-head"><div><small>${eyebrow}</small><h1>${esc(title)}</h1><p>${esc(subtitle)}</p></div><div class="head-actions">${headingActions(state.section)}</div></div>
      <div id="page">${loading()}</div><footer>Harness Server · Authenticated browser client <span id="updated">${state.updated?`Updated ${ago(state.updated)}`:"Awaiting data"}</span></footer></main>
    </div><div id="modal"></div><div id="toast"></div></div>`;
  health();
}
function loading():string { return `<div class="loading"><i></i><i></i><i></i><i></i></div>`; }
async function health():Promise<void> {
  try {
    await api.get("/healthz");
    $("#health-dot")?.classList.add("ok"); $("#health-label")!.textContent="Server healthy";
    $("#connection-dot")?.classList.add("ok"); $("#connection-label")!.textContent="Connected";
  } catch {
    $("#health-dot")?.classList.remove("ok"); $("#health-label")!.textContent="Server unreachable";
    $("#connection-dot")?.classList.remove("ok"); $("#connection-label")!.textContent="Unavailable";
  }
}
async function load(section:Section, quiet=false):Promise<void> {
  state.section=section;
  if(!quiet) shell();
  if(!quiet) $("#page")!.innerHTML=loading();
  const results=await Promise.all(loaders[section].map(async([key,path,payloadKey])=>{
    try { const payload=await api.get(path);return [key,{payload,items:payloadKey?list(payload,payloadKey):[]},null] as const; }
    catch(e:any) { return [key,null,{message:e.message,status:e.status||0,code:e.code}] as const; }
  }));
  if(!state.user)return;
  state.data={};state.errors={};
  for(const [k,v,e] of results) if(v)state.data[k]=v; else if(e?.status===401){if(state.timer)clearInterval(state.timer);state.timer=null;api.setCSRF("");state.user=null;login("Your session has expired. Sign in again.");return;}else if(e)state.errors[k]=e;
  state.updated=Date.now();
  render();
}
function render():void {
  const views:Record<Section,()=>string>={
    overview, fleet, computers:()=>collection("computers"), work:()=>collection("work"), artifacts:()=>collection("artifacts"), approvals:()=>collection("approvals"),
    agents:()=>collection("agents"),teams:()=>collection("teams"),workspaces:()=>collection("workspaces"),
    messages:()=>collection("messages"),models:()=>collection("models"),secrets:()=>collection("secrets"),
    skills:()=>collection("skills"),mcp:()=>collection("mcp"),knowledge:()=>collection("knowledge"),
    settings:settings,users:()=>collection("users"),audit:()=>collection("audit")
  };
  $("#page")!.innerHTML=views[state.section]();
  $("#updated")!.textContent=`Updated ${ago(state.updated)}`;
}
function settings():string {
  if(error("config")) return failure("config","Desired configuration");
  const cfg=state.data.config?.payload||{}, revisions=cfg.revisions||[];
  const history=revisions.map((r:any)=>row([`v${esc(r.version)}`,esc(date(r.created_at)),esc(r.created_by),`<button class="button mini" data-action="rollback" data-version="${esc(r.version)}">Restore</button>`]));
  return `<div class="two">${panel("Desired configuration",`Current revision ${esc(cfg.version??"—")}`,
    `<p class="hint">Configuration is published as a new revision. Secret values are rejected by the Server.</p><textarea id="config-json" class="code" ${isAdmin()?"":"readonly"}>${esc(JSON.stringify(cfg.configuration||{},null,2))}</textarea>
    <div class="actions"><button class="button primary" data-action="save-config" ${isAdmin()?"":"disabled"}>Publish revision</button></div>`)}
    ${panel("Revision history","Rollbacks create a new revision; existing history is preserved.",table(["Revision","Created","Created by",""],history,"No revisions","New revisions appear after configuration updates."))}</div>
    <p class="footnote">Workers validate desired configuration against local policy before applying it.</p>`;
}
function modal(title:string,body:string,subtitle=""):void {
  $("#modal")!.innerHTML=`<div class="backdrop" data-action="close"><section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><header><div><small>HARNESS SERVER</small><h2>${esc(title)}</h2><p>${esc(subtitle)}</p></div><button data-action="close">×</button></header><div class="modal-body">${body}</div></section></div>`;
  $("input,select,textarea",$("#modal")!)?.focus();
}
function notify(message:string,bad=false):void {
  $("#toast")!.innerHTML=`<div class="toast ${bad?"bad":""}">${bad?"!":"✓"} ${esc(message)}</div>`;
  window.setTimeout(()=>{if($("#toast"))$("#toast")!.innerHTML="";},4000);
}
async function act(name:string,el:HTMLElement):Promise<void> {
  const id=el.dataset.id||"";
  if(["create","enroll","cancel","resume","agent-state","revoke-worker","review","revoke-secret","toggle-user","save-config","rollback","assign-profile","promote","add-resource","manage-team","manage-access","edit-agent","rotate-secret","rotate-worker","delete-artifact","team-policy","node-detail","agent-detail","secret-grant","resource-assign"].includes(name)&&!isAdmin()){notify("Administrator access is required.",true);return;}
  try {
    if(name==="refresh"){await refresh();return;}
    if(name==="theme"){state.theme=state.theme==="dark"?"light":"dark";localStorage.setItem("harness-theme",state.theme);shell();render();return;}
    if(name==="menu"){$("#sidebar")?.classList.toggle("open");return;}
    if(name==="close"){$("#modal")!.innerHTML="";return;}
    if(name==="logout"){try{await api.post("/auth/logout");}catch{}if(state.timer)clearInterval(state.timer);state.timer=null;api.setCSRF("");state.user=null;login();return;}
    if(name==="enroll"){
      const t=await api.post("/admin/enrollment-tokens");
      modal("Worker enrollment token",`<div class="token"><small>DISPLAYED ONCE</small><code>${esc(t.token)}</code><button class="button" data-action="copy" data-value="${esc(t.token)}">Copy token</button></div><p class="hint">Expires ${esc(date(t.expires_at))}. Keep this token private; the Server will not show it again.</p>`);
      return;
    }
    if(name==="copy"){await navigator.clipboard.writeText(el.dataset.value||"");notify("Copied to clipboard.");return;}
    if(name==="worker-detail"){
      const w=await api.get(`/admin/workers/${encodeURIComponent(id)}`);
      const m=await api.get(`/admin/workers/${encodeURIComponent(id)}/model-assignment`).catch((e:any)=>({unavailable:e.message}));
      modal("Worker details",`<pre>${esc(JSON.stringify({worker:w,model_assignment:m},null,2))}</pre><button class="button" data-action="rotate-worker" data-id="${esc(id)}">Rotate credential</button><button class="button danger" data-action="revoke-worker" data-id="${esc(id)}">Revoke Worker</button>`);
      return;
    }
    if(name==="revoke-worker"){
      if(!confirm("Revoke this Worker's credential immediately?"))return;
      await api.post(`/admin/workers/${encodeURIComponent(id)}/revoke`);$("#modal")!.innerHTML="";notify("Worker revoked.");await load("fleet",true);return;
    }
    if(name==="agent-state"){await api.patch(`/admin/agents/${encodeURIComponent(id)}/state`,{state:el.dataset.state});notify("Agent state updated.");await load("agents",true);return;}
    if(name==="cancel"){if(!confirm("Cancel this non-terminal Assignment?"))return;await api.post(`/admin/work-assignments/${encodeURIComponent(id)}/cancel`);notify("Assignment cancelled.");await load("work",true);return;}
    if(name==="resume"){await api.post(`/admin/work-assignments/${encodeURIComponent(id)}/resume`);notify("Assignment requeued.");await load("work",true);return;}
    if(name==="assignment"){
      const ev=await api.get(`/admin/activity?assignment_id=${encodeURIComponent(id)}`);
      const artifactPayload=await api.get("/admin/artifacts").catch(()=>({artifacts:[]}));
      const artifacts=list(artifactPayload,"artifacts").filter(x=>x.assignment_id===id);
      const a=data("assignments").find(x=>x.id===id)||{};
      const timeline=list(ev,"events").map(e=>`<article><b>${esc(e.type)}</b><small>${esc(date(e.created_at))} · ${esc(e.actor_type)}:${esc(e.actor_id)}</small><pre>${esc(JSON.stringify(e.payload||{},null,2))}</pre></article>`).join("");
      const artifactMarkup=artifacts.length
        ? `<div class="artifact-list">${artifacts.map(x=>`<div><b>${esc(x.name)}</b><small>${esc(x.media_type||"")} · ${byteSize(x.size_bytes)} · ${esc(x.worker_id||"")}</small><code>${esc(x.relative_path||"")}</code></div>`).join("")}</div>`
        : `<p class="footnote">No artifact metadata is available for this Assignment on the current API.</p>`;
      const attemptLabel=String(a.attempt??0)+"/"+String(a.max_attempts??"—");
      const body=`${badge(a.state)}<p>${esc(a.instructions||"")}</p>
        <div class="detail-grid"><div><small>Placement Worker</small><b class="mono">${esc(a.assigned_worker_id||"Unplaced")}</b></div>
        <div><small>Computer</small><b class="mono">${esc(a.computer_id||"Not assigned")}</b></div>
        <div><small>Attempts</small><b>${esc(attemptLabel)}</b></div><div><small>Deadline</small><b>${esc(date(a.deadline_at))}</b></div></div>
        <h3>Placement decision</h3><p>${esc(a.placement_reason||"No placement decision recorded yet.")}</p>
        ${a.last_error&&Object.keys(a.last_error).length?`<h3>Last failure</h3><pre>${esc(JSON.stringify(a.last_error,null,2))}</pre>`:""}
        ${a.result&&Object.keys(a.result).length?`<h3>Result</h3><pre>${esc(JSON.stringify(a.result,null,2))}</pre>`:""}
        <h3>Event history</h3><div class="timeline">${timeline||"No recorded events."}</div><h3>Artifacts</h3>${artifactMarkup}`;
      modal(a.title||"Assignment activity",body);return;
    }
    if(name==="review"){
      const a=data("approvals").find(x=>x.id===id);if(!a)return;
      modal("Review approval",`<div class="context"><b>${esc(a.operation)}</b><p>${esc(a.risk_reason)}</p><small>Agent: ${esc(a.agent_name||a.requested_by_agent_id)} · Worker: ${esc(a.worker_id)}</small><pre>${esc(JSON.stringify(a.details||{},null,2))}</pre></div>
        <form class="form" data-form="decision"><input type="hidden" name="id" value="${esc(id)}">${area("Decision reason","reason","Why approve or deny?",true)}<p class="form-error"></p><div class="actions"><button class="button danger" type="submit" name="decision" value="deny">Deny</button><button class="button primary" type="submit" name="decision" value="approve">Approve</button></div></form>`,
        "Server authorization is authoritative. Worker policy remains the final execution boundary.");return;
    }
    if(name==="revoke-secret"){if(!confirm("Revoke this Secret Reference? Provider-side rotation may still be needed."))return;await api.post(`/admin/secrets/${encodeURIComponent(id)}/revoke`);notify("Secret Reference revoked.");await load("secrets",true);return;}
    if(name==="toggle-user"){await api.patch(`/admin/users/${encodeURIComponent(id)}`,{disabled:el.dataset.disabled==="true"});notify("User account updated.");await load("users",true);return;}
    if(name==="promote"){
      if(!confirm("Promote this AI_out proposal into wiki? Review content and provenance first."))return;
      await api.post(`/admin/knowledge/${encodeURIComponent(id)}/promote`);notify("Proposal promoted.");await load("knowledge",true);return;
    }
    if(name==="add-resource"){modal("Register Workspace resource",modalForm("workspace-resource"));const f=$("[data-form]",$("#modal")!) as HTMLFormElement|null;if(f)f.dataset.workspaceId=id;return;}
    if(name==="manage-team"){
      modal("Manage Team membership",`<form class="form" data-form="team-member" data-team="${esc(id)}">${selectField("Agent","agent_id",data("agents").filter(a=>a.state==="active"),a=>`${a.name} · ${a.role}`,true)}<label>Action<select name="action"><option value="add">Add member</option><option value="remove">Remove member</option></select></label><label>Member role<select name="member_role"><option value="member">Member</option><option value="coordinator">Coordinator</option></select></label><p class="form-error"></p><div class="actions"><button class="button primary" type="submit">Apply membership</button></div></form>`,"Membership is organizational data and does not grant host or Secret access.");return;
    }
    if(name==="manage-access"){
      const choices=[...data("agents").map(a=>({id:a.id,label:`Agent · ${a.name}`})),...data("teams").map(t=>({id:t.id,label:`Team · ${t.name}`}))];
      modal("Grant Workspace access",`<form class="form" data-form="workspace-access" data-workspace="${esc(id)}"><label>Target type<select name="target_type"><option value="agent">Agent</option><option value="team">Team</option></select></label>${selectField("Target","target_id",choices,x=>x.label,true)}<label>Access mode<select name="access_mode"><option value="read_only">Read-only</option><option value="read_write">Read-write</option></select></label><p class="form-error"></p><div class="actions"><button class="button primary" type="submit">Grant access</button></div></form>`,"Only the selected Agent or Team receives this explicit Workspace binding.");return;
    }
    if(name==="node-detail"){
      const node=await api.get(`/admin/nodes/${encodeURIComponent(id)}`);
      const inv=node.inventory||{},telemetry=node.telemetry||{};
      const memory=telemetry.memory_used_bytes!=null&&telemetry.memory_total_bytes?`${byteSize(telemetry.memory_used_bytes)} / ${byteSize(telemetry.memory_total_bytes)}`:"Not reported";
      modal(node.name||"Node details",`<div class="detail-grid"><div><small>Connectivity</small>${badge(node.online?"online":node.status)}</div><div><small>Sync</small>${badge(node.sync_status||"unknown")}</div><div><small>CPU utilization</small><b>${telemetry.cpu_utilization==null?"Not reported":`${Math.round(Number(telemetry.cpu_utilization))}%`}</b></div><div><small>Memory use</small><b>${esc(memory)}</b></div><div><small>Last heartbeat</small><b>${esc(date(node.last_seen_at))}</b></div><div><small>Telemetry freshness</small>${badge(node.telemetry_stale?"stale":"recent")}</div></div><h3>Reported inventory</h3><pre>${esc(JSON.stringify(inv,null,2))}</pre><h3>Latest telemetry sample</h3><pre>${esc(JSON.stringify(telemetry,null,2))}</pre><p class="footnote">Inventory is a snapshot. Telemetry is only the latest reported sample; historical health and resource trends are not exposed by this API.</p>`,`Worker ${node.worker_id||"—"} · Node ${id}`);return;
    }
    if(name==="computer-detail"){
      const computer=data("computers").find(x=>x.id===id);if(!computer)return;
      modal(computer.name||"Computer details",`<div class="detail-grid"><div><small>Lifecycle</small>${badge(computer.state)}</div><div><small>Kind</small>${badge(computer.kind)}</div><div><small>Node</small><b class="mono">${esc(computer.node_id||"—")}</b></div><div><small>Worker</small><b class="mono">${esc(computer.worker_id||"—")}</b></div><div><small>Agent</small><b class="mono">${esc(computer.agent_id||"—")}</b></div><div><small>Assignment</small><b class="mono">${esc(computer.assignment_id||"—")}</b></div></div><h3>Runtime and resource limits</h3><pre>${esc(JSON.stringify({runtime:computer.runtime,image:computer.image,limits:computer.limits,network_policy:computer.network_policy},null,2))}</pre><p class="footnote">This Server revision provides inventory only. Start, stop, reset and removal are not shown without explicit lifecycle APIs.</p>`,`Computer ${id}`);return;
    }
    if(name==="agent-detail"){
      const a=data("agents").find(x=>x.id===id);if(!a)return;
      const teams=data("teams").filter(t=>(t.agent_ids||[]).includes(id));
      const spaces=data("workspaces").filter(w=>Array.isArray(w.agent_ids)&&w.agent_ids.includes(id));
      const assignments=data("assignments").filter(x=>x.agent_id===id||teams.some(t=>t.id===x.team_id));
      const computer=data("computers").find(x=>x.id===a.computer_id);
      modal(a.name,`<div class="detail-grid"><div><small>Role</small><b>${esc(a.role)}</b></div><div><small>State</small>${badge(a.state)}</div><div><small>Kind</small>${badge(a.kind)}</div><div><small>Policy tier</small>${badge(a.policy_tier)}</div><div><small>Home Node</small><b class="mono">${esc(a.home_node_id||"—")}</b></div><div><small>Home Worker</small><b class="mono">${esc(a.home_worker_id||"—")}</b></div></div><p>${esc(a.description||"No description set.")}</p><h3>Persistent Computer</h3><pre>${esc(JSON.stringify(computer||{computer_id:a.computer_id||null,state:"not registered"},null,2))}</pre><h3>Teams</h3><p>${esc(teams.map(x=>x.name).join(", ")||"No Team membership reported in loaded data.")}</p><h3>Assignments</h3><pre>${esc(JSON.stringify(assignments,null,2))}</pre><p class="footnote">Team membership does not grant additional host, Workspace or Secret permissions.</p>`,`Agent ${id}`);return;
    }
    if(name==="team-policy"){
      const team=data("teams").find(x=>x.id===id);if(!team)return;
      const policy=team.communication_policy||{};
      modal("Team communication policy",`<form class="form" data-form="team-policy" data-team="${esc(id)}">${area("Communication policy JSON","policy", "{}",true,JSON.stringify(policy,null,2))}<p class="form-error" data-form-error></p><div class="actions"><button type="button" class="button" data-action="close">Cancel</button><button type="submit" class="button primary">Save policy</button></div></form>`,`Only supported message kinds are accepted by the Server. This policy does not expand host or Secret permissions.`);return;
    }
    if(name==="edit-agent"){
      const agent=data("agents").find(a=>a.id===id);if(!agent)return;
      modal("Edit Agent profile",`<form class="form" data-form="edit-agent" data-id="${esc(id)}">${formField("Friendly name","name","text","Agent name",true,agent.name)}${formField("Role","role","text","Role",true,agent.role)}${area("Description","description","Responsibilities",false,agent.description||"")}<p class="form-error"></p><div class="actions"><button class="button primary" type="submit">Save profile</button></div></form>`);return;
    }
    if(name==="secret-grant"){
      const scopes=["worker","node","group","project","team","agent","computer","assignment","global"].map(x=>({id:x}));
      modal("Grant Secret access",`<form class="form" data-form="secret-grant" data-secret="${esc(id)}"><label>Scope kind<select name="scope_kind">${scopes.map(x=>`<option value="${x.id}">${x.id}</option>`).join("")}</select></label>${formField("Scope ID (leave blank for global)","scope_id","text","Worker, Agent, Assignment ID…")}${formField("Purpose","purpose","text","model_provider or workload_env:KAGGLE_TOKEN",true)}${formField("Expiry (optional)","expires_at","datetime-local")}<p class="form-error" data-form-error></p><div class="actions"><button type="button" class="button" data-action="close">Cancel</button><button type="submit" class="button primary">Create grant</button></div></form>`,"Grant scope and purpose are exact-match restrictions. Wildcard purposes are rejected by the Server.");return;
    }
    if(name==="resource-assign"){
      const kind=el.dataset.kind||"";
      modal("Assign resource",`<form class="form" data-form="resource-assignment" data-resource="${esc(id)}" data-kind="${esc(kind)}"><label>Target type<select name="target_type"><option value="global">Global</option><option value="worker">Worker</option><option value="group">Group</option><option value="project">Project</option></select></label>${formField("Target ID (blank for Global)","target_id","text","Worker, Group or Project ID")}${formField("Pinned version (optional)","pinned_version","number","0",false,"0")}<p class="hint">Use the exact ID shown in the relevant registry. A global assignment must leave Target ID blank.</p><p class="form-error" data-form-error></p><div class="actions"><button type="button" class="button" data-action="close">Cancel</button><button type="submit" class="button primary">Assign resource</button></div></form>`,"The assignment changes desired state and is reconciled by eligible Workers.");return;
    }
    if(name==="rotate-secret"){
      modal("Rotate Secret Reference",`<form class="form" data-form="secret-rotate" data-id="${esc(id)}">${formField("New secret value","value","password","Replacement value",true)}<p class="form-error"></p><div class="actions"><button class="button primary" type="submit">Rotate value</button></div></form>`,"Rotation creates a new encrypted version. The value is never returned.");return;
    }
    if(name==="rotate-worker"){
      const out=await api.post(`/admin/workers/${encodeURIComponent(id)}/rotate-credential`,{});
      modal("New Worker credential",`<div class="token"><small>DISPLAYED ONCE</small><code>${esc(out.credential)}</code><button class="button" data-action="copy" data-value="${esc(out.credential)}">Copy credential</button></div><p class="hint">The old credential is invalid immediately. Deliver this credential securely to the Worker before it next synchronizes.</p>`);return;
    }
    if(name==="assign-profile"){modal("Assign model profile",`<form class="form" data-form="assign-profile" data-worker="${esc(id)}">${selectField("Model profile","model_profile_id",data("profiles"),p=>`${p.name} · ${p.provider_model_id}`,true)}<p class="form-error"></p><div class="actions"><button type="submit" class="button primary">Assign profile</button></div></form>`);return;}
    if(name==="delete-artifact"){
      if(!confirm("Delete this artifact record? Content removal is handled by the Server API and cannot be undone."))return;
      await api.delete(`/admin/artifacts/${encodeURIComponent(id)}`);notify("Artifact record deleted.");await load("artifacts",true);return;
    }
    if(name==="resource-detail"){const v=data("resources").find(x=>x.id===id);if(v)modal(v.name,`<pre>${esc(JSON.stringify(v,null,2))}</pre>`);return;}
    if(name==="create"){
      const kind=el.dataset.kind||"";const titles:Record<string,string>={agent:"Create Agent",team:"Create Team",workspace:"Create Workspace",assignment:"Create assignment",provider:"Add provider connection",profile:"Create model profile",skill:"Add skill package",mcp:"Add MCP definition",secret:"Store Secret Reference",user:"Create human account",knowledge:"Add shared knowledge"};
      modal(titles[kind]||"Create record",modalForm(kind),"Changes are submitted to authenticated Server APIs.");return;
    }
    if(name==="save-config"){
      const editor=$("#config-json") as HTMLTextAreaElement|null;const config=JSON.parse(editor?.value||"{}");
      await api.put("/admin/config",{configuration:config});notify("Configuration revision published.");await load("settings",true);return;
    }
    if(name==="rollback"){
      if(!confirm(`Restore revision ${el.dataset.version}? This creates a new revision.`))return;
      await api.post("/admin/config/rollback",{version:Number(el.dataset.version)});notify("Configuration restored as a new revision.");await load("settings",true);return;
    }
  } catch(e:any){notify(e.message||"The Server rejected this operation.",true);}
}
function formValues(form:HTMLFormElement):FormData {return new FormData(form);}
async function submitForm(form:HTMLFormElement,event:SubmitEvent):Promise<void>{
  const kind=form.dataset.form||"",fd=formValues(form),v=(k:string)=>String(fd.get(k)||"").trim();
  const err=$(".form-error",form) as HTMLElement|null;
  const submit=event.submitter as HTMLButtonElement|null;if(submit)submit.disabled=true;
  try{
    let result:any;
    if(kind==="secret-grant"){
      const scopeKind=v("scope_kind"),scopeId=v("scope_id");
      if(scopeKind==="global"&&scopeId)throw new Error("Global grants must not include a scope ID.");
      if(scopeKind!=="global"&&!scopeId)throw new Error("Enter a scope ID for this grant.");
      const expires=v("expires_at")?new Date(v("expires_at")).toISOString():"";
      const grant=await api.post(`/admin/secrets/${encodeURIComponent(form.dataset.secret||"")}/grants`,{scope_kind:scopeKind,scope_id:scopeId,purpose:v("purpose"),expires_at:expires});
      modal("Secret grant created",`<div class="token"><small>GRANT IDENTIFIER</small><code>${esc(grant.id)}</code></div><p class="hint">Scope: ${esc(grant.scope_kind)} · ${esc(grant.scope_id||"global")}<br>Purpose: ${esc(grant.purpose)}<br>Expiry: ${esc(grant.expires_at||"No expiry")}</p><p class="footnote">This Server API does not list grant records, so the grant identifier is shown here once for your audit trail.</p><div class="actions"><button type="button" class="button primary" data-action="close">Done</button></div>`);return;
    }else if(kind==="resource-assignment"){
      const targetType=v("target_type"),targetId=v("target_id");
      if(targetType!=="global"&&!targetId)throw new Error("Choose or enter a target for this resource assignment.");
      const pinned=Number(v("pinned_version")||0);
      await api.post("/admin/assignments",{kind:form.dataset.kind||"",resource_id:form.dataset.resource||"",target_type:targetType,target_id:targetId,pinned_version:pinned});
      $("#modal")!.innerHTML="";notify("Resource assignment saved.");await load(state.section,true);return;
    }else if(kind==="team-policy"){
      let policy:Item;
      try{policy=JSON.parse(v("policy"));}catch{throw new Error("Communication policy must be valid JSON.");}
      await api.patch(`/admin/teams/${encodeURIComponent(form.dataset.team||"")}/communication-policy`,{communication_policy:policy});
      $("#modal")!.innerHTML="";notify("Team communication policy updated.");await load("teams",true);return;
    }else if(kind==="team-member"){
      await api.post(`/admin/teams/${encodeURIComponent(form.dataset.team||"")}/members`,{agent_id:v("agent_id"),action:v("action"),member_role:v("member_role")});
      $("#modal")!.innerHTML="";notify("Team membership updated.");await load("teams",true);return;
    }else if(kind==="workspace-access"){
      await api.post(`/admin/workspaces/${encodeURIComponent(form.dataset.workspace||"")}/access`,{target_type:v("target_type"),target_id:v("target_id"),access_mode:v("access_mode")});
      $("#modal")!.innerHTML="";notify("Workspace access granted.");await load("workspaces",true);return;
    }else if(kind==="edit-agent"){
      await api.patch(`/admin/agents/${encodeURIComponent(form.dataset.id||"")}`,{name:v("name"),role:v("role"),description:v("description")});
      $("#modal")!.innerHTML="";notify("Agent profile updated.");await load("agents",true);return;
    }else if(kind==="secret-rotate"){
      await api.put(`/admin/secrets/${encodeURIComponent(form.dataset.id||"")}`,{value:String(fd.get("value")||"")});
      $("#modal")!.innerHTML="";notify("Secret value rotated.");await load("secrets",true);return;
    }else if(kind==="agent"){
      result=await api.post("/admin/agents",{name:v("name"),role:v("role"),description:v("description"),kind:v("kind"),home_node_id:v("home_node_id"),home_worker_id:v("home_worker_id"),computer_id:v("computer_id"),parent_assignment_id:v("parent_assignment_id"),policy_tier:v("policy_tier")});
    }else if(kind==="team"){
      result=await api.post("/admin/teams",{name:v("name"),purpose:v("purpose"),coordinator_agent_id:v("coordinator_agent_id"),agent_ids:v("agent_ids").split(",").map(x=>x.trim()).filter(Boolean)});
    }else if(kind==="workspace"){
      result=await api.post("/admin/workspaces",{name:v("name"),description:v("description"),agent_ids:v("agent_ids").split(",").map(x=>x.trim()).filter(Boolean),team_ids:v("team_ids").split(",").map(x=>x.trim()).filter(Boolean)});
    }else if(kind==="assignment"){
      if(Boolean(v("agent_id"))===Boolean(v("team_id")))throw new Error("Choose exactly one Agent or Team target.");
      result=await api.post("/admin/work-assignments",{title:v("title"),instructions:v("instructions"),workspace_id:v("workspace_id"),agent_id:v("agent_id"),team_id:v("team_id"),policy_tier:v("policy_tier"),max_attempts:Number(v("max_attempts")||3),idempotency_key:keygen(),required_capabilities:[],resource_requirements:{}});
    }else if(kind==="provider"){
      result=await api.post("/admin/provider-connections",{name:v("name"),provider_family:v("provider_family"),dialect:v("dialect"),base_url:v("base_url"),secret_ref_id:v("secret_ref_id")});
    }else if(kind==="profile"){
      result=await api.post("/admin/model-profiles",{name:v("name"),provider_connection_id:v("provider_connection_id"),provider_model_id:v("provider_model_id"),dialect:v("dialect"),context_window_tokens:Number(v("context_window_tokens")),output_limit_tokens:Number(v("output_limit_tokens")),tool_calling:v("tool_calling"),structured_output:fd.has("structured_output"),streaming:fd.has("streaming"),timeout_seconds:Number(v("timeout_seconds")||120),retry_limit:Number(v("retry_limit")||2),generation_defaults:{}});
    }else if(kind==="skill"||kind==="mcp"){
      let definition={};try{definition=v("definition")?JSON.parse(v("definition")):{ };}catch{throw new Error("Definition JSON is invalid.");}
      result=await api.post(`/admin/resources/${kind}`,{name:v("name"),source_url:v("source_url"),definition,...(kind==="skill"?{content:v("content")}:{})});
    }else if(kind==="secret"){
      result=await api.post("/admin/secrets",{name:v("name"),description:v("description"),value:String(fd.get("value")||"")});
    }else if(kind==="user"){
      result=await api.post("/admin/users",{username:v("username"),password:String(fd.get("password")||""),role:v("role")});
    }else if(kind==="knowledge"){
      result=await api.post("/admin/knowledge",{namespace:v("namespace"),project_id:v("project_id"),path:v("path"),content:v("content"),provenance:{source:"operator"}});
    }else if(kind==="decision"){
      const decision=(event.submitter as HTMLButtonElement)?.value;if(!["approve","deny"].includes(decision))throw new Error("Choose approve or deny.");
      await api.post(`/admin/approvals/${encodeURIComponent(v("id"))}/decision`,{decision,reason:v("reason")});
      $("#modal")!.innerHTML="";notify(`Approval ${decision}d.`);await load("approvals",true);return;
    }else if(kind==="assign-profile"){
      await api.put(`/admin/workers/${encodeURIComponent(form.dataset.worker||"")}/model-assignment`,{model_profile_id:v("model_profile_id")});
      $("#modal")!.innerHTML="";notify("Desired model assignment updated.");await load("models",true);return;
    }else if(kind==="workspace-resource"){
      await api.post(`/admin/workspaces/${encodeURIComponent(form.dataset.workspaceId||"")}/resources`,{kind:v("kind"),name:v("name"),source:v("source"),revision:v("revision"),access_mode:v("access_mode"),materialization:v("materialization"),provenance:{registered_by:"operator"},available_node_ids:[]});
      $("#modal")!.innerHTML="";notify("Workspace resource registered.");await load("workspaces",true);return;
    }
    $("#modal")!.innerHTML="";notify(`${kind} created.`);await load(state.section,true);
  }catch(e:any){if(err)err.textContent=e.message||"The Server rejected this operation.";if(submit)submit.disabled=false;}
}
async function refresh():Promise<void>{
  if(state.refreshing)return;state.refreshing=true;
  await Promise.all([load(state.section,true),health()]);state.refreshing=false;
}
function login(message=""):void{
  $("#app")!.innerHTML=`<main class="login"><section><div class="brand"><span class="brand-icon">H</span><b>harness<span>.server</span></b></div><small>CONTROL PLANE ACCESS</small><h1>Welcome back.</h1><p>Sign in to inspect and operate your Harness deployment.</p>
    <form id="login-form" class="form">${formField("Username","username","text","Username",true)}${formField("Password","password","password","Password",true)}<p class="form-error">${esc(message)}</p><button class="button primary full" type="submit">Sign in →</button></form>
    <footer><i></i> Local-first control plane <span>API v1</span></footer></section></main>`;
}
function install():void{
  const root=$("#app")!;
  root.addEventListener("click",async ev=>{
    const target=ev.target as HTMLElement;
    if(target.closest(".modal")) {
      const modalAction=target.closest<HTMLElement>("[data-action]");
      if(modalAction) await act(modalAction.dataset.action||"",modalAction);
      return;
    }
    const backdrop=target.closest<HTMLElement>(".backdrop[data-action]");
    if(backdrop && target===backdrop) { await act("close",backdrop); return; }
    const link=target.closest<HTMLElement>("[data-route]");
    if(link){ev.preventDefault();location.hash=`/${link.dataset.route}`;$("#sidebar")?.classList.remove("open");return;}
    const sort=target.closest<HTMLElement>("[data-sort-col]");
    if(sort){
      const table=sort.closest("table"),body=table?.querySelector("tbody");if(!body)return;
      const col=Number(sort.dataset.sortCol),current=sort.dataset.order||"desc",next=current==="asc"?"desc":"asc";
      const rows=Array.from(body.rows);
      rows.sort((a,b)=>{const av=a.cells[col]?.textContent?.trim()||"",bv=b.cells[col]?.textContent?.trim()||"";const an=Number(av.replace(/[^0-9.-]/g,"")),bn=Number(bv.replace(/[^0-9.-]/g,""));const bothNumeric=av!==""&&bv!==""&&Number.isFinite(an)&&Number.isFinite(bn)&&/[0-9]/.test(av)&&/[0-9]/.test(bv);const compared=bothNumeric?an-bn:av.localeCompare(bv,undefined,{numeric:true,sensitivity:"base"});return next==="asc"?compared:-compared;});
      rows.forEach(r=>body.append(r));
      table?.querySelectorAll<HTMLElement>("[data-sort-col]").forEach(x=>{x.dataset.order="desc";x.setAttribute("aria-sort","none");});
      sort.dataset.order=next;sort.setAttribute("aria-sort",next==="asc"?"ascending":"descending");return;
    }
    const action=target.closest<HTMLElement>("[data-action]");if(action)await act(action.dataset.action||"",action);
  });
  root.addEventListener("submit",async ev=>{
    const form=(ev.target as HTMLElement).closest("form") as HTMLFormElement|null;if(!form)return;ev.preventDefault();
    if(form.id==="login-form"){
      const fd=new FormData(form);try{const out=await api.post("/auth/login",{username:fd.get("username"),password:fd.get("password")});state.user=out.user;api.setCSRF(out.user?.csrf_token||"");await start();}
      catch(e:any){login(e.message||"Sign in failed.");}return;
    }
    await submitForm(form,ev as SubmitEvent);
  });
  root.addEventListener("input",ev=>{
    const input=(ev.target as HTMLElement).closest<HTMLInputElement>("[data-filter]");if(!input)return;
    const q=input.value.toLowerCase();$$("tbody tr").forEach(tr=>{(tr as HTMLElement).hidden=!!q&&!((tr as HTMLElement).dataset.search||tr.textContent||"").toLowerCase().includes(q);});
  });
  window.addEventListener("keydown",ev=>{if(ev.key==="Escape")$("#modal")!.innerHTML="";});
}
async function start():Promise<void>{
  if(!state.user){login();return;}
  state.theme=localStorage.getItem("harness-theme")||"dark";
  const route=location.hash.replace(/^#\/?/,"").split("?")[0] as Section;
  state.section=meta[route]?route:"overview";shell();
  await Promise.all([load(state.section,true),health()]);
  if(state.timer)clearInterval(state.timer);
  state.timer=window.setInterval(()=>{if(document.visibilityState==="visible"&&["overview","fleet","work","approvals"].includes(state.section))refresh();},30000);
}
async function boot():Promise<void>{
  install();if(!location.hash)location.hash="/overview";
  try{const session=await api.get("/auth/me");state.user=session.user;api.setCSRF(session.user?.csrf_token||"");await start();}
  catch{login();}
  window.addEventListener("hashchange",()=>{if(state.user){const route=location.hash.replace(/^#\/?/,"").split("?")[0] as Section;load(meta[route]?route:"overview");}});
}
void boot();