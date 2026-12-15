type Row = Record<string, unknown>;
type User = { id: string; username: string; role: string; csrf_token?: string };
type Page = "overview"|"fleet"|"agents"|"teams"|"workspaces"|"computers"|"work"|"approvals"|"messages"|"models"|"secrets"|"skills"|"mcp"|"knowledge"|"settings"|"users"|"audit";
type Failure = { message: string; status: number };
type SectionData = Record<string, Row[]>;
const $ = <T extends HTMLElement>(selector: string): T | null => document.querySelector(selector) as T | null;
const esc = (value: unknown): string => String(value ?? "—").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c] || c));
const time = (value: unknown): string => { if (!value) return "Never"; const d = new Date(String(value)); return isNaN(d.getTime()) ? esc(value) : d.toLocaleString(); };
const ago = (value: unknown): string => { if (!value) return "Never"; const n = Math.max(0, (Date.now()-new Date(String(value)).getTime())/1000); return n<60 ? Math.floor(n)+"s" : n<3600 ? Math.floor(n/60)+"m" : n<86400 ? Math.floor(n/3600)+"h" : Math.floor(n/86400)+"d"; };
const bytes = (value: unknown): string => { const n=Number(value); if (!Number.isFinite(n)||n<0) return "—"; const units=["B","KB","MB","GB","TB"]; let x=n,i=0; while(x>=1024&&i<4){x/=1024;i++;} return x.toFixed(i?1:0)+" "+units[i]; };
const recordList = (v: unknown): Row[] => Array.isArray(v) ? v as Row[] : [];
const state: { user:User|null; page:Page; data:SectionData; payload:Record<string,Row>; errors:Record<string,Failure>; csrf:string; theme:string; timer:number|null } = { user:null,page:"overview",data:{},payload:{},errors:{},csrf:"",theme:"dark",timer:null };
class Client {
  async request<T=Row>(path:string, method="GET", body?:unknown):Promise<T> {
    const headers:Record<string,string> = {};
    if(body!==undefined) headers["Content-Type"]="application/json";
    if(method!=="GET"&&method!=="HEAD"&&state.csrf) headers["X-CSRF-Token"]=state.csrf;
    const response=await fetch(path==="/healthz"?path:"/v1"+path,{method,headers,credentials:"same-origin",body:body===undefined?undefined:JSON.stringify(body)});
    const raw=await response.text(); let data:Row={}; try{data=raw?JSON.parse(raw) as Row:{}}catch{data={message:raw};}
    if(!response.ok){const e=(data.error||{}) as Row; throw Object.assign(new Error(String(e.message||data.message||"Request failed ("+response.status+")")),{status:response.status,code:e.code});}
    return data as T;
  }
  get<T=Row>(p:string){return this.request<T>(p);}
  post<T=Row>(p:string,b:unknown={}){return this.request<T>(p,"POST",b);}
  put<T=Row>(p:string,b:unknown){return this.request<T>(p,"PUT",b);}
  patch<T=Row>(p:string,b:unknown){return this.request<T>(p,"PATCH",b);}
}
const api=new Client();
const sections: {group:string;items:[Page,string,string][]}[]=[
 {group:"Operate",items:[["overview","Overview","◫"],["fleet","Fleet & nodes","▦"],["computers","Computers","▣"],["work","Assignments & runs","⇢"],["approvals","Approvals","◇"]]},
 {group:"Workforce",items:[["agents","Agents","◎"],["teams","Teams","◉"],["workspaces","Workspaces","▤"],["messages","Messages","↗"]]},
 {group:"Platform",items:[["models","Models & providers","◈"],["secrets","Secrets","⌑"],["skills","Skills","✳"],["mcp","MCP servers","⌘"],["knowledge","Shared knowledge","▧"]]},
 {group:"Administration",items:[["settings","Configuration","⚙"],["users","Users & roles","♙"],["audit","Audit log","≋"]]}
];
const info:Record<Page,[string,string,string]> = {
 overview:["Overview","Live operational picture of the Harness control plane.","OPERATIONS"],fleet:["Fleet & nodes","Node inventory, Worker connectivity and reported telemetry.","INFRASTRUCTURE"],
 agents:["Agents","Durable identities, responsibilities, home Workers and policy tiers.","WORKFORCE"],teams:["Teams","Coordinate Agents without implicit permission grants.","WORKFORCE"],
 workspaces:["Workspaces","Projects composed of explicitly scoped resources.","WORKFORCE"],computers:["Computers","Managed execution environments registered by Workers.","INFRASTRUCTURE"],
 work:["Assignments & runs","Durable work, placement, attempts and execution history.","WORKFORCE"],approvals:["Approval center","Review requested operations with exact scope and decision history.","GOVERNANCE"],
 messages:["Messages","Server-mediated Agent communication and delivery status.","WORKFORCE"],models:["Models & providers","Provider connections, profiles and Worker assignments.","PLATFORM"],
 secrets:["Secrets","Encrypted Secret References and their administrative lifecycle.","SECURITY"],skills:["Skills","Versioned skill packages distributed to Workers.","PLATFORM"],
 mcp:["MCP servers","Versioned MCP definitions and explicit distribution targets.","PLATFORM"],knowledge:["Shared knowledge","RAW, wiki and AI_out with provenance and explicit promotion.","PLATFORM"],
 settings:["Configuration","Revisioned desired configuration and rollback history.","ADMINISTRATION"],users:["Users & roles","Human access, account state and role administration.","ADMINISTRATION"],audit:["Audit log","Administrative and Worker events recorded by the Server.","ADMINISTRATION"]
};
const loaders:Record<Page,[string,string,string|null][]> = {
 overview:[["nodes","/admin/nodes","nodes"],["workers","/admin/workers","workers"],["agents","/admin/agents","agents"],["assignments","/admin/work-assignments","assignments"],["computers","/admin/computers","computers"],["approvals","/admin/approvals","approvals"],["events","/admin/audit?limit=8","events"]],
 fleet:[["nodes","/admin/nodes","nodes"],["workers","/admin/workers","workers"],["groups","/admin/groups","groups"]],
 agents:[["agents","/admin/agents","agents"],["nodes","/admin/nodes","nodes"],["computers","/admin/computers","computers"]],
 teams:[["teams","/admin/teams","teams"],["agents","/admin/agents","agents"],["workspaces","/admin/workspaces","workspaces"]],
 workspaces:[["workspaces","/admin/workspaces","workspaces"],["agents","/admin/agents","agents"],["teams","/admin/teams","teams"]],
 computers:[["computers","/admin/computers","computers"]],
 work:[["assignments","/admin/work-assignments","assignments"],["agents","/admin/agents","agents"],["teams","/admin/teams","teams"],["workspaces","/admin/workspaces","workspaces"]],
 approvals:[["approvals","/admin/approvals","approvals"]],messages:[["messages","/admin/messages","messages"]],
 models:[["providers","/admin/provider-connections","provider_connections"],["profiles","/admin/model-profiles","model_profiles"],["workers","/admin/workers","workers"]],
 secrets:[["secrets","/admin/secrets","secrets"]],skills:[["resources","/admin/resources/skill","resources"]],mcp:[["resources","/admin/resources/mcp","resources"]],
 knowledge:[["files","/admin/knowledge","files"],["workers","/admin/workers","workers"]],settings:[["config","/admin/config",null]],
 users:[["users","/admin/users","users"]],audit:[["events","/admin/audit?limit=300","events"]]
};
const rows = (key:string):Row[] => state.data[key]||[];
const fail = (key:string):Failure|undefined => state.errors[key];
const admin = ():boolean => state.user?.role==="administrator";
const tag = (value:unknown):string => {
 const v=String(value??"unknown"), k=v.toLowerCase();
 const tone=["online","active","running","succeeded","approved","applied","healthy"].includes(k)?"good":["offline","failed","denied","revoked","blocked","expired"].includes(k)?"bad":["queued","pending","awaiting_approval","stale","unknown"].includes(k)?"warn":"neutral";
 return '<span class="tag '+tone+'">'+esc(v.replaceAll("_"," "))+"</span>";
};
const card = (label:string,value:string,sub:string,href:string):string => '<a class="metric" href="#/'+href+'"><small>'+esc(label)+'</small><strong>'+esc(value)+'</strong><span>'+esc(sub)+'</span></a>';
const panel = (title:string,sub:string,content:string):string => '<section class="panel"><header><div><h2>'+esc(title)+'</h2><p>'+esc(sub)+'</p></div></header>'+content+'</section>';
const empty = (title:string,desc:string):string => '<div class="empty"><b>'+esc(title)+'</b><p>'+esc(desc)+'</p></div>';
const table = (headers:string[],items:Row[],cells:(item:Row)=>string[],none:string):string => {
 if(!items.length) return empty(none,"Records appear here when the Server has data to report.");
 return '<div class="table-scroll"><table><thead><tr>'+headers.map(h=>"<th>"+esc(h)+"</th>").join("")+'</tr></thead><tbody>'+items.map((item)=>'<tr data-search="'+esc(JSON.stringify(item).toLowerCase())+'">'+cells(item).map(c=>"<td>"+c+"</td>").join("")+"</tr>").join("")+"</tbody></table></div>";
};
const actionButton = (action:string,id:string,label:string,extra=""):string => '<button class="mini" data-action="'+esc(action)+'" data-id="'+esc(id)+'" '+extra+'>'+esc(label)+"</button>";
const errorNotice = (key:string,label:string):string => {
 const e=fail(key); if(!e)return "";
 const missing=e.status===404;
 return '<div class="notice"><b>'+(missing?"API not available":"Could not load "+esc(label))+"</b><p>"+esc(missing?"This Server revision does not expose this route yet. No sample data is substituted.":e.message)+"</p></div>";
};
const filter = ():string => '<div class="toolbar"><input type="search" id="filter" placeholder="Filter visible records…"><span class="muted">Search current results</span></div>';
const layoutTable = (key:string, label:string, headers:string[], items:Row[], cells:(x:Row)=>string[], none:string):string =>
 panel(label,items.length+" records",errorNotice(key,label)+filter()+table(headers,items,cells,none));
function dashboard():string {
 const n=rows("nodes"),w=rows("workers"),a=rows("agents"),t=rows("assignments"),c=rows("computers"),p=rows("approvals");
 const active=t.filter(x=>["running","claimed"].includes(String(x.state))).length;
 const pending=p.filter(x=>x.status==="pending").length;
 const recent=rows("events");
 return '<div class="metrics">'+
  card("Nodes",String(n.length),w.length+" enrolled Workers","fleet")+
  card("Workers online",fail("workers")?"—":String(w.filter(x=>x.online===true).length),"Heartbeat state","fleet")+
  card("Agents",fail("agents")?"—":String(a.length),"Durable identities","agents")+
  card("Active assignments",fail("assignments")?"—":String(active),"Running or claimed","work")+
  card("Running Computers",fail("computers")?"—":String(c.filter(x=>x.state==="running").length),"Managed environments","computers")+
  card("Pending approvals",fail("approvals")?"—":String(pending),"Human decision required","approvals")+'</div>'+
  '<div class="columns">'+panel("Fleet health","Latest Node and Worker state",errorNotice("nodes","Nodes")+table(["Node","Status","Worker","Last heartbeat"],n.slice(0,7),x=>["<b>"+esc(x.name||x.id)+"</b>",""+tag(x.status),esc(x.worker_id),esc(ago(x.last_seen_at))],"No Nodes enrolled"))+
  panel("Recent activity","Latest Server audit events",errorNotice("events","Audit")+table(["Event","Target","When"],recent,x=>["<b>"+esc(x.action)+"</b>",esc(x.target),esc(ago(x.created_at))],"No audit events") )+'</div>'+
  panel("Approval queue","Protected operations remain gated pending a decision",table(["Operation","Agent","Worker","Requested"],p.filter(x=>x.status==="pending").slice(0,6),x=>[esc(x.operation),esc(x.agent_name||x.requested_by_agent_id),esc(x.worker_id),esc(ago(x.requested_at))],"No pending approvals"));
}
function renderTablePage():string {
 switch(state.page){
 case "fleet":
  return '<div class="metrics">'+card("Nodes",String(rows("nodes").length),"Reported inventory","fleet")+card("Online workers",String(rows("workers").filter(x=>x.online).length),"Heartbeat state","fleet")+card("Groups",String(rows("groups").length),"Worker groups","fleet")+'</div>'+layoutTable("nodes","Node inventory",["Node","Status","OS","CPU","Memory","Telemetry","Sync","Heartbeat"],rows("nodes"),x=>{const inv=(x.inventory||{}) as Row,os=(inv.os||{}) as Row,cpu=(inv.cpu||{}) as Row,mem=(inv.memory||{}) as Row,t=(x.telemetry||{}) as Row;return ["<b>"+esc(x.name||x.id)+"</b><small>"+esc(x.id)+"</small>",tag(x.status),esc(os.distribution||os.name),esc(cpu.model),bytes(mem.total_bytes),t.cpu_utilization==null?"—":esc(Math.round(Number(t.cpu_utilization))+"%"),tag(x.sync_status),esc(ago(x.last_seen_at))];},"No Nodes enrolled")+
   layoutTable("workers","Worker registry",["Worker","Status","Version","Applied rev.","Sync","Last heartbeat",""],rows("workers"),x=>["<b>"+esc(x.name)+"</b><small>"+esc(x.id)+"</small>",tag(x.status),esc((x.metadata as Row|undefined)?.worker_version),esc(x.applied_version),tag(x.sync_status),esc(ago(x.last_seen_at)),actionButton("worker",String(x.id),"Inspect")],"No Workers enrolled");
 case "agents":return layoutTable("agents","Agent registry",["Agent","Role","Kind","State","Home Worker","Policy","Computer",""],rows("agents"),x=>["<b>"+esc(x.name)+"</b><small>"+esc(x.id)+"</small>",esc(x.role),tag(x.kind),tag(x.state),esc(x.home_worker_id),tag(x.policy_tier),esc(x.computer_id),admin()?actionButton("agent-state",String(x.id),x.state==="active"?"Pause":"Activate",'data-state="'+(x.state==="active"?"paused":"active")+'"'):"—"],"No Agents created");
 case "teams":return layoutTable("teams","Team directory",["Team","Purpose","Coordinator","Members","Workspaces"],rows("teams"),x=>["<b>"+esc(x.name)+"</b><small>"+esc(x.id)+"</small>",esc(x.purpose),esc(x.coordinator_agent_id),String(recordList(x.agent_ids).length),String(recordList(x.workspace_ids).length)],"No Teams created");
 case "workspaces":return layoutTable("workspaces","Workspace registry",["Workspace","Description","Resources","Local-only","Updated",""],rows("workspaces"),x=>{const rs=recordList(x.resources);return ["<b>"+esc(x.name)+"</b><small>"+esc(x.id)+"</small>",esc(x.description),String(rs.length),String(rs.filter(r=>r.materialization==="local_cache"||r.kind==="local_folder").length),esc(time(x.updated_at)),admin()?actionButton("workspace-access",String(x.id),"Grant access"):"—"];}, "No Workspaces configured");
 case "computers":return layoutTable("computers","Managed Computers",["Computer","Lifecycle","Kind","Node","Worker","Agent","Runtime","Limits"],rows("computers"),x=>["<b>"+esc(x.name)+"</b><small>"+esc(x.id)+"</small>",tag(x.state),tag(x.kind),esc(x.node_id),esc(x.worker_id),esc(x.agent_id),esc(x.image||x.runtime),esc(JSON.stringify(x.limits||{}))],"No Computers registered");
 case "work":return layoutTable("assignments","Assignment queue",["Assignment","State","Policy","Target","Workspace","Worker","Attempts","Updated",""],rows("assignments"),x=>["<b>"+esc(x.title)+"</b><small>"+esc(x.id)+"</small>",tag(x.state),tag(x.policy_tier),esc(x.agent_id||x.team_id),esc(x.workspace_id),esc(x.assigned_worker_id||"Unplaced"),esc(String(x.attempt??0)+"/"+String(x.max_attempts??"—")),esc(ago(x.updated_at||x.created_at)),actionButton("assignment",String(x.id),"Inspect")], "No assignments created");
 case "approvals":return layoutTable("approvals","Human approval queue",["Operation","Agent","Worker","Assignment","Exact scope","Status","Requested",""],rows("approvals"),x=>["<b>"+esc(x.operation)+"</b><small>"+esc(x.risk_reason)+"</small>",esc(x.agent_name),esc(x.worker_id),esc(x.assignment_id),"<code>"+esc(JSON.stringify(x.details||{}))+"</code>",tag(x.status),esc(time(x.requested_at)),x.status==="pending"&&admin()?actionButton("approval",String(x.id),"Review"):"—"],"No approval requests");
 case "messages":return layoutTable("messages","Durable Agent messages",["From","To","Kind","Message","Assignment","Delivery","Sent"],rows("messages"),x=>[esc(x.from_agent_name||x.from_agent_id),esc(x.to_agent_name||x.to_agent_id),tag(x.kind),esc(x.body),esc(x.assignment_id),tag(x.read_at?"read":x.delivered_at?"delivered":"pending"),esc(ago(x.created_at))],"No Agent messages");
 case "models":return '<div class="columns">'+layoutTable("providers","Provider connections",["Provider","Family","Dialect","Endpoint","Credential","Health"],rows("providers"),x=>["<b>"+esc(x.name)+"</b><small>"+esc(x.id)+"</small>",tag(x.provider_family),esc(x.dialect),esc(x.base_url),x.credential_configured?tag("configured"):tag("missing"),tag(x.health_status)],"No providers configured")+layoutTable("profiles","Model profiles",["Profile","Provider","Model","Context","Capabilities","Revision"],rows("profiles"),x=>["<b>"+esc(x.name)+"</b>",esc(x.provider_connection_name),esc(x.provider_model_id),esc(x.context_window_tokens),esc(String(x.tool_calling)),tag("r"+x.revision)],"No model profiles")+'</div>'+layoutTable("workers","Worker model assignments",["Worker","Status",""],rows("workers"),x=>[esc(x.name),tag(x.status),admin()?actionButton("assign-model",String(x.id),"Assign profile"):"—"],"No Workers enrolled");
 case "secrets":return layoutTable("secrets","Secret References",["Name","Reference","Version","State","Updated",""],rows("secrets"),x=>["<b>"+esc(x.name)+"</b>",esc(x.id),esc(x.version),x.revoked?tag("revoked"):tag("active"),esc(ago(x.updated_at)),admin()&&!x.revoked?actionButton("revoke-secret",String(x.id),"Revoke"):"—"],"No Secret References");
 case "skills":case "mcp":return layoutTable("resources",state.page==="skills"?"Skill registry":"MCP definitions",["Name","Version","SHA-256","Source","Updated"],rows("resources"),x=>["<b>"+esc(x.name)+"</b>",esc(x.version),"<code>"+esc(String(x.sha256||"").slice(0,16))+"</code>",esc(x.source_url||"Local"),esc(ago(x.updated_at))],"No resources configured");
 case "knowledge":return layoutTable("files","Shared knowledge",["Namespace","Path","Project","Version","Trust","Review state","Updated",""],rows("files"),x=>[tag(x.namespace),esc(x.path),esc(x.project_id),esc(x.version),tag(x.trust),tag(x.status),esc(ago(x.updated_at)),admin()&&x.namespace==="AI_out"&&x.status==="pending"?actionButton("promote",String(x.id),"Review & promote"):"—"],"No shared knowledge");
 case "settings":{const c=state.payload.config||{};return '<div class="columns">'+panel("Desired configuration","Current revision "+esc(c.version),'<textarea id="config-json" class="code" '+(admin()?"":"readonly")+'>'+esc(JSON.stringify(c.configuration||{},null,2))+'</textarea>'+(admin()?'<button data-action="save-config" class="primary">Publish new revision</button>':""))+panel("Revision history","Restores create new revisions",table(["Revision","Created","Created by",""],recordList(c.revisions),x=>[esc(x.version),esc(time(x.created_at)),esc(x.created_by),admin()?actionButton("rollback",String(x.version),"Restore"):"—"],"No revisions"))+'</div>';}
 case "users":return layoutTable("users","Human accounts",["Username","Role","Account","Created",""],rows("users"),x=>["<b>"+esc(x.username)+"</b><small>"+esc(x.id)+"</small>",tag(x.role),x.disabled?tag("disabled"):tag("active"),esc(time(x.created_at)),admin()?actionButton("toggle-user",String(x.id),x.disabled?"Enable":"Disable"):"—"],"No users");
 case "audit":return layoutTable("events","Audit events",["Time","Actor","Action","Target","Details"],rows("events"),x=>[esc(time(x.created_at)),esc(x.actor_type)+"/"+esc(x.actor_id),"<b>"+esc(x.action)+"</b>",esc(x.target),"<code>"+esc(JSON.stringify(x.details||{}))+"</code>"],"No audit events");
 default:return dashboard();
 }
}
function shell():void {
 const title=info[state.page];
 $("#app")!.innerHTML='<div class="shell" data-theme="'+esc(state.theme)+'"><aside><div class="brand"><i>H</i><b>harness<span>.server</span></b></div><div class="deployment">◈　<strong>Control plane</strong><small>Current deployment</small></div><nav>'+sections.map(g=>'<section><small>'+esc(g.group)+'</small>'+g.items.map(i=>'<a href="#/'+i[0]+'" class="'+(state.page===i[0]?"active":"")+'"><i>'+i[2]+'</i>'+esc(i[1])+'</a>').join("")+'</section>').join("")+'</nav><footer><span id="health">Checking Server…</span><a href="https://github.com/2kfi/harness/tree/feat/harness-2.0/server" target="_blank" rel="noreferrer">Documentation ↗</a></footer></aside><div class="main"><header><button class="menu" data-action="menu">☰</button><div>Harness　/　<b>'+esc(title[0])+'</b></div><div class="top-actions"><span>'+esc(state.user?.username)+" · "+esc(state.user?.role)+'</span><button data-action="refresh">Refresh ↻</button><button data-action="theme">◐</button><button data-action="logout">Sign out</button></div></header><main><div class="heading"><div><small>'+esc(title[2])+'</small><h1>'+esc(title[0])+'</h1><p>'+esc(title[1])+'</p></div>'+headingActions()+'</div><div id="content">'+loading()+'</div><footer class="page-footer">Harness Server · Data from authenticated Server APIs <span id="updated"></span></footer></main></div><div id="modal-root"></div><div id="toast" aria-live="polite"></div></div>';
}
function headingActions():string {
 const create:Partial<Record<Page,string>>={agents:"agent",teams:"team",workspaces:"workspace",work:"assignment",models:"provider",skills:"skill",mcp:"mcp",secrets:"secret",users:"user",knowledge:"knowledge"};
 const kind=create[state.page];
 return (state.page==="fleet"&&admin()?'<button class="primary" data-action="enroll">＋ Enroll Worker</button>':kind&&admin()?'<button class="primary" data-action="create" data-kind="'+kind+'">＋ Create '+esc(kind)+'</button>':"")+'<button data-action="refresh">Refresh</button>';
}
function loading():string{return '<div class="loading">Loading Server data…</div>';}
async function load(page:Page,quiet=false):Promise<void>{
 state.page=page;if(!quiet)shell();
 const specs=loaders[page]||[];const results=await Promise.all(specs.map(async s=>{try{return [s[0],await api.get(s[1]),null] as const;}catch(e){return [s[0],null,e as Failure] as const;}}));
 state.data={};state.payload={};state.errors={};
 for(const [key,payload,e] of results){if(e){state.errors[key]=e;}else if(payload){state.payload[key]=payload;const spec=specs.find(s=>s[0]===key);state.data[key]=spec&&spec[2]?recordList(payload[spec[2]]):[];}}
 if(!quiet&&$("#content"))$("#content")!.innerHTML=loading();
 render();
}
function render():void{
 const content=$("#content");if(!content)return;
 content.innerHTML=state.page==="overview"?dashboard():renderTablePage();
 const f=$("#filter") as HTMLInputElement|null;
 if(f)f.addEventListener("input",()=>{const q=f.value.toLowerCase();document.querySelectorAll("tbody tr").forEach(tr=>{(tr as HTMLElement).hidden=!tr.textContent?.toLowerCase().includes(q)&&!tr.getAttribute("data-search")?.includes(q);});});
 $("#updated")!.textContent="Updated "+ago(new Date());
}
function modal(title:string,body:string):void{
 $("#modal-root")!.innerHTML='<div class="backdrop" data-action="close"><section class="modal" role="dialog" aria-modal="true"><header><div><small>HARNESS SERVER</small><h2>'+esc(title)+'</h2></div><button data-action="close">×</button></header><div class="modal-body">'+body+'</div></section></div>';
}
function field(label:string,name:string,type="text",required=false,placeholder=""):string{return '<label>'+esc(label)+'<input name="'+esc(name)+'" type="'+type+'" placeholder="'+esc(placeholder)+'" '+(required?"required":"")+'></label>';}
function area(label:string,name:string,required=false):string{return '<label>'+esc(label)+'<textarea name="'+esc(name)+'" '+(required?"required":"")+'></textarea></label>';}
function select(label:string,name:string,opts:string[]):string{return '<label>'+esc(label)+'<select name="'+esc(name)+'">'+opts.map(x=>'<option value="'+esc(x)+'">'+esc(x)+'</option>').join("")+'</select></label>';}
function form(kind:string):string{
 const nodes=rows("nodes"),workers=rows("workers"),agents=rows("agents"),teams=rows("teams"),spaces=rows("workspaces"),providers=rows("providers"),profiles=rows("profiles");
 if(kind==="agent")return field("Friendly name","name","text",true)+field("Role","role","text",true)+area("Description","description")+select("Home Node","home_node_id",nodes.map(x=>String(x.id)))+select("Home Worker","home_worker_id",workers.map(x=>String(x.id)))+select("Kind","kind",["permanent","temporary"])+select("Policy tier","policy_tier",["routine","restricted","protected"])+field("Persistent Computer ID","computer_id");
 if(kind==="team")return field("Team name","name","text",true)+area("Purpose","purpose")+field("Coordinator Agent ID","coordinator_agent_id")+field("Initial Agent IDs (comma-separated)","agent_ids");
 if(kind==="workspace")return field("Workspace name","name","text",true)+area("Description","description")+field("Agent IDs (comma-separated)","agent_ids")+field("Team IDs (comma-separated)","team_ids");
 if(kind==="assignment")return field("Title","title","text",true)+area("Instructions","instructions",true)+select("Agent target","agent_id",["",...agents.map(x=>String(x.id))])+select("Team target","team_id",["",...teams.map(x=>String(x.id))])+select("Workspace","workspace_id",["",...spaces.map(x=>String(x.id))])+select("Policy tier","policy_tier",["routine","restricted","protected"])+field("Maximum attempts","max_attempts","number",true,"3");
 if(kind==="provider")return field("Name","name","text",true)+select("Provider family","provider_family",["openai","anthropic","openai_compatible"])+select("API dialect","dialect",["openai_chat_completions","openai_responses","anthropic_messages","openai_compatible"])+field("Base URL","base_url","url",true)+field("Secret Reference ID","secret_ref_id");
 if(kind==="profile")return field("Name","name","text",true)+select("Provider connection","provider_connection_id",providers.map(x=>String(x.id)))+field("Provider model ID","provider_model_id","text",true)+select("Dialect","dialect",["openai_chat_completions","openai_responses","anthropic_messages","openai_compatible"])+field("Context tokens","context_window_tokens","number",true,"32768")+field("Output tokens","output_limit_tokens","number",true,"4096")+select("Tool calling","tool_calling",["native","none"])+field("Timeout seconds","timeout_seconds","number",true,"120")+field("Retry limit","retry_limit","number",true,"2");
 if(kind==="skill"||kind==="mcp")return field("Name","name","text",true)+field("Source URL","source_url","url")+area("Definition JSON","definition")+(kind==="skill"?area("SKILL.md content","content",true):"");
 if(kind==="secret")return field("Secret name","name","text",true)+field("Description","description")+field("Secret value","value","password",true);
 if(kind==="user")return field("Username","username","text",true)+field("Password","password","password",true)+select("Role","role",["operator","administrator"]);
 if(kind==="knowledge")return select("Namespace","namespace",["RAW","wiki","AI_out"])+field("Project ID","project_id")+field("Relative path","path","text",true)+area("Content","content",true);
 return "";
}
async function create(kind:string,formData:FormData):Promise<void>{
 const v=(k:string)=>String(formData.get(k)||"").trim();
 const ids=(k:string)=>v(k).split(",").map(x=>x.trim()).filter(Boolean);
 const num=(k:string,n:number)=>Number(v(k)||n);
 let path="/admin/"+kind,body:Row={};
 if(kind==="agent")body={name:v("name"),role:v("role"),description:v("description"),kind:v("kind"),home_node_id:v("home_node_id"),home_worker_id:v("home_worker_id"),computer_id:v("computer_id"),policy_tier:v("policy_tier")};
 if(kind==="team")body={name:v("name"),purpose:v("purpose"),coordinator_agent_id:v("coordinator_agent_id"),agent_ids:ids("agent_ids")};
 if(kind==="workspace")body={name:v("name"),description:v("description"),agent_ids:ids("agent_ids"),team_ids:ids("team_ids")};
 if(kind==="assignment"){if(Boolean(v("agent_id"))===Boolean(v("team_id")))throw new Error("Choose exactly one Agent or Team target.");body={title:v("title"),instructions:v("instructions"),agent_id:v("agent_id"),team_id:v("team_id"),workspace_id:v("workspace_id"),policy_tier:v("policy_tier"),max_attempts:num("max_attempts",3),idempotency_key:crypto.randomUUID(),required_capabilities:[],resource_requirements:{}};path="/admin/work-assignments";}
 if(kind==="provider")body={name:v("name"),provider_family:v("provider_family"),dialect:v("dialect"),base_url:v("base_url"),secret_ref_id:v("secret_ref_id")};
 if(kind==="profile")body={name:v("name"),provider_connection_id:v("provider_connection_id"),provider_model_id:v("provider_model_id"),dialect:v("dialect"),context_window_tokens:num("context_window_tokens",32768),output_limit_tokens:num("output_limit_tokens",4096),tool_calling:v("tool_calling"),streaming:false,structured_output:false,timeout_seconds:num("timeout_seconds",120),retry_limit:num("retry_limit",2),generation_defaults:{}};
 if(kind==="skill"||kind==="mcp"){path="/admin/resources/"+kind;let definition={};try{definition=v("definition")?JSON.parse(v("definition")):{}}catch{throw new Error("Definition JSON is invalid.");}body={name:v("name"),source_url:v("source_url"),definition};if(kind==="skill")body.content=v("content");}
 if(kind==="secret")body={name:v("name"),description:v("description"),value:v("value")};
 if(kind==="user")body={username:v("username"),password:v("password"),role:v("role")};
 if(kind==="knowledge")body={namespace:v("namespace"),project_id:v("project_id"),path:v("path"),content:v("content"),provenance:{source:"operator"}};
 await api.post(path,body);
}
async function act(name:string,id:string,element:HTMLElement):Promise<void>{
 if(["create","enroll","cancel","resume","approval","agent-state","revoke-secret","toggle-user","promote","assign-model","save-config","rollback","worker","workspace-access"].includes(name)&&!admin()){toast("Administrator access required.",true);return;}
 if(name==="refresh"){await load(state.page,true);return;}
 if(name==="theme"){state.theme=state.theme==="dark"?"light":"dark";document.querySelector(".shell")?.setAttribute("data-theme",state.theme);return;}
 if(name==="menu"){document.querySelector("aside")?.classList.toggle("open");return;}
 if(name==="logout"){try{await api.post("/auth/logout",{});}catch{}state.user=null;login();return;}
 if(name==="close"){ $("#modal-root")!.innerHTML="";return; }
 if(name==="enroll"){const r=await api.post("/admin/enrollment-tokens",{});modal("Worker enrollment token","<p class=once>"+esc(r.token)+"</p><p>Expires "+esc(time(r.expires_at))+". Shown once; copy it now.</p>");return;}
 if(name==="worker"){const r=await api.get("/admin/workers/"+encodeURIComponent(id));modal("Worker details","<pre>"+esc(JSON.stringify(r,null,2))+"</pre>");return;}
 if(name==="agent-state"){await api.patch("/admin/agents/"+encodeURIComponent(id)+"/state",{state:element.dataset.state});await load("agents",true);return;}
 if(name==="cancel"){await api.post("/admin/work-assignments/"+encodeURIComponent(id)+"/cancel",{});await load("work",true);return;}
 if(name==="resume"){await api.post("/admin/work-assignments/"+encodeURIComponent(id)+"/resume",{});await load("work",true);return;}
 if(name==="approval"){const reason=prompt("Decision reason");if(reason===null)return;const decision=confirm("Approve this operation? Choose Cancel to deny.");await api.post("/admin/approvals/"+encodeURIComponent(id)+"/decision",{decision:decision?"approve":"deny",reason});await load("approvals",true);return;}
 if(name==="revoke-secret"){if(confirm("Revoke Secret Reference?")){await api.post("/admin/secrets/"+encodeURIComponent(id)+"/revoke",{});await load("secrets",true);}return;}
 if(name==="toggle-user"){await api.patch("/admin/users/"+encodeURIComponent(id),{disabled:element.dataset.disabled!=="true"});await load("users",true);return;}
 if(name==="promote"){if(confirm("Promote this AI_out proposal into wiki?")){await api.post("/admin/knowledge/"+encodeURIComponent(id)+"/promote",{});await load("knowledge",true);}return;}
 if(name==="assign-model"){const profile=prompt("Model profile ID");if(profile){await api.put("/admin/workers/"+encodeURIComponent(id)+"/model-assignment",{model_profile_id:profile});await load("models",true);}return;}
 if(name==="save-config"){let c:unknown;try{c=JSON.parse($("#config-json")?.textContent||($("#config-json") as HTMLTextAreaElement|null)?.value||"{}");}catch{toast("Configuration JSON is invalid.",true);return;}await api.put("/admin/config",{configuration:c});await load("settings",true);return;}
 if(name==="rollback"){if(confirm("Restore revision "+id+"? This creates a new revision.")){await api.post("/admin/config/rollback",{version:Number(id)});await load("settings",true);}return;}
 if(name==="create"){modal("Create "+element.dataset.kind,'<form id="create-form">'+form(String(element.dataset.kind))+'<p class="form-error" id="form-error"></p><div class="actions"><button type="button" data-action="close">Cancel</button><button class="primary" type="submit">Create</button></div></form>');return;}
 if(name==="workspace-access"){const target=prompt("Agent or Team ID");if(!target)return;const type=confirm("Grant to a Team? OK=Team, Cancel=Agent")?"team":"agent";await api.post("/admin/workspaces/"+encodeURIComponent(id)+"/access",{target_type:type,target_id:target,access_mode:"read_write"});toast("Workspace access granted.");await load("workspaces",true);return;}
}
function toast(message:string,bad=false):void{$("#toast")!.textContent=message;$("#toast")!.className=bad?"bad":"good";window.setTimeout(()=>{$("#toast")!.textContent="";},3500);}
async function refreshHealth():Promise<void>{try{await api.get("/healthz");$("#health")!.textContent="● Server healthy";}catch{$("#health")!.textContent="● Server unreachable";}}
async function boot():Promise<void>{
 document.addEventListener("click",async ev=>{
  const el=(ev.target as HTMLElement).closest<HTMLElement>("[data-action]");if(!el)return;
  if(el.dataset.action==="close"&&el.classList.contains("backdrop")&&(ev.target!==el))return;
  try{await act(el.dataset.action||"",el.dataset.id||"",el);}catch(e){toast((e as Error).message,true);}
 });
 document.addEventListener("submit",async ev=>{
  const form=ev.target as HTMLFormElement;if(form.id==="login-form"){ev.preventDefault();const fd=new FormData(form);try{const r=await api.post("/auth/login",{username:fd.get("username"),password:fd.get("password")});state.user=r.user as User;state.csrf=state.user.csrf_token||"";await start();}catch(e){login((e as Error).message);}return;}
  if(form.id==="create-form"){ev.preventDefault();try{await create(form.querySelector("[data-kind]")?.getAttribute("data-kind")||"",(new FormData(form)));}catch(e){toast((e as Error).message,true);}}
 });
 window.addEventListener("hashchange",()=>{if(state.user){const page=location.hash.slice(2) as Page; if(info[page]){state.page=page;load(page);}}});
 try{const r=await api.get("/auth/me");state.user=r.user as User;state.csrf=state.user.csrf_token||"";await start();}catch{login();}
}
function login(error=""):void{
 $("#app")!.innerHTML='<main class="login"><section><div class="brand"><i>H</i><b>harness<span>.server</span></b></div><small>CONTROL PLANE ACCESS</small><h1>Welcome back.</h1><p>Sign in to inspect and manage your Harness deployment.</p><form id="login-form"><label>Username<input name="username" required autocomplete="username"></label><label>Password<input name="password" type="password" required autocomplete="current-password"></label><p class="form-error">'+esc(error)+'</p><button class="primary">Sign in →</button></form></section></main>';
}
async function start():Promise<void>{
 state.theme=localStorage.getItem("harness-theme")||"dark";
 const page=(location.hash.slice(2)||"overview") as Page;state.page=info[page]?page:"overview";
 shell();await Promise.all([load(state.page,true),refreshHealth()]);
 if(state.timer!==null)clearInterval(state.timer);
 state.timer=window.setInterval(()=>{if(document.visibilityState==="visible"&&["overview","fleet","work","approvals"].includes(state.page))load(state.page,true);},30000);
}
void boot();
