const $=id=>document.getElementById(id),esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const compactNaira=n=>{const value=Number(n)||0,absolute=Math.abs(value),format=number=>number.toLocaleString('en-NG',{minimumFractionDigits:2,maximumFractionDigits:2});return absolute>=1e6?format(value/1e6)+'M':absolute>=1e3?format(value/1e3)+'K':format(value)};
const fullNaira=n=>'₦'+(Number(n)||0).toLocaleString('en-NG',{minimumFractionDigits:2,maximumFractionDigits:2});
let companies=[],states=[],policyCategories=[],stages=['Policy verification','Awaiting documents','AI review','With insurer','Settlement review','Awaiting signature','EDV submitted','Payment confirmation','Completed'];
let claims = [], role, currentUser, view='Overview', query='', status='all', company='all';
let activeConversationId = null;
const money=n=>'₦'+n.toLocaleString('en-NG'), initials=n=>n.split(' ').map(x=>x[0]).slice(0,2).join('');
function available(){return claims}
function toast(s){$('toast').textContent=s;$('toast').style.display='block';clearTimeout(window.tt);window.tt=setTimeout(()=>$('toast').style.display='none',4000)}function modal(s){$('modal').innerHTML='<button class="close" onclick="closeModal()" aria-label="Close">×</button>'+s;$('overlay').style.display='grid'}function closeModal(){$('overlay').style.display='none'}function log(c,s){c.log.unshift(new Date().toLocaleString('en-GB',{timeZone:'Africa/Lagos'})+' · '+s)}
function stageLabel(c){return c.stage===7&&c.clientConfirmed?'Client confirmed payment':stages[c.stage]}
function badge(c){return `<span class="badge ${c.stage===8?'green':c.stage===3?'blue':c.stage===5?'purple':''}">${stageLabel(c)}</span>`}function setView(v){view=v;query='';status='all';company='all';render()}
function render(){let a=available();document.querySelectorAll('nav button').forEach(b=>b.classList.toggle('active',b.dataset.view===view));$('crumb').textContent=view;$('title').textContent=view==='Overview'?(role==='client'?'Your claim. A clear way forward.':role==='insurer'?'Every handoff, in one place.':'A clearer view of your claims.'):{Claims:'Every claim, connected.',Documents:'Your document vault.',Messages:'Conversations that move claims forward.',Insurers:'Our insurance partners.',Reports:'A complete trail. Lasting clarity.'}[view];let stats=`<div class="stats">${[['Total claims',a.length,'▤',''],['In progress',a.filter(c=>c.stage<8).length,'◷','Moving toward a resolution'],['Awaiting action',a.filter(c=>[1,2,4,5,7].includes(c.stage)).length,'▣','A little attention needed'],['Settled value','₦'+compactNaira(a.filter(c=>c.stage===8).reduce((s,c)=>s+c.amount,0)),'✓','Click for exact total']].map(s=>`<div class="stat"><label>${s[0]}</label><i>${s[2]}</i><div class="num">${s[0]==='Settled value'?`<button class="stat-value-action" type="button" onclick="showSettledValue()" aria-haspopup="dialog" aria-label="Show exact settled value">${s[1]}</button>`:s[1]}</div><small>${s[3]}</small></div>`).join('')}</div>`;$('app').innerHTML=(['Overview','Reports'].includes(view)?stats:'')+(view==='Overview'?`<div class="grid"><div>${table(true)}<div class="bottom"><div class="card"><div class="cardhead"><h2>Claim pipeline</h2><small style="color:#8299bc">This month</small></div><div class="pipeline">${[['Submitted',a.filter(c=>c.stage<2).length],['In review',a.filter(c=>c.stage===2).length],['Processing',a.filter(c=>c.stage>2&&c.stage<8).length],['Settled',a.filter(c=>c.stage===8).length]].map(s=>`<div class="stage"><i></i>${s[0]}<strong>${s[1]}</strong></div>`).join('')}</div></div><div class="card secure"><i>♧</i><div><h3>Organized today. Ready for tomorrow.</h3><p>Every report, document and decision.<br>One searchable audit trail.</p><button class="link" style="padding:9px 0 0" onclick="setView('Documents')">Explore document vault</button></div></div></div></div><div class="right">${role==='broker'?`<div class="ai"><div class="eyebrow"><span class="sparkle">✧</span>YOUR AI COPILOT</div><h2>A second pair of eyes.<br>A smoother claim.</h2><p>Spot inconsistencies, check policy alignment, and prepare clearer claim reports with confidence.</p><button onclick="aiReview('${a.find(c=>c.stage===2)?.id}')" ${a.some(c=>c.stage===2)?'':'disabled'}>✧ &nbsp; Review with AI</button><p style="font-size:9px;text-align:center">AI suggests. You stay in control.</p></div>` : ''}<div class="card activity"><div class="cardhead"><h2>Recent activity</h2></div>${a.flatMap(c=>c.log.map(event=>({c,event}))).sort((x,y)=>y.event.localeCompare(x.event)).slice(0,4).map(({c,event})=>`<div class="event"><div><p>${esc(event)}</p><small>${esc(c.name)}</small></div></div>`).join('') || '<div class="empty">No recent activity.</div>'}</div></div></div>`:view==='Claims'?table(false):view==='Documents'?vault():view==='Messages'?messages():view==='Insurers'?partners():audit());bindTable()}
function showSettledValue(){const settled=available().filter(claim=>claim.stage===8);const total=settled.reduce((sum,claim)=>sum+(Number(claim.amount)||0),0);modal(`<h2>Exact settled value</h2><p style="color:#647fa7;margin-top:8px">Full amount for all completed claims</p><div class="panel" style="margin-top:18px"><h3>Total settled</h3><p style="font-size:20px;font-weight:700;color:#17365f">${fullNaira(total)}</p></div><div class="panel" style="margin-top:12px"><h3>Completed claims · ${settled.length}</h3>${settled.map(claim=>`<p>${esc(claim.id)} · ${esc(claim.name)}<br><b>${fullNaira(claim.amount)}</b></p>`).join('')||'<p>No completed claims yet.</p>'}</div>`)}
function table(compact){return `<div class="card"><div class="cardhead"><div><h2>${compact?'Recent claims':'All claims'}</h2><p>A little progress, a lot of peace of mind.</p></div><button class="link" onclick="${compact?"setView('Claims')":"exportCSV()"}">${compact?'View all claims':'Export CSV'}</button></div><div class="tools"><label class="search">⌕ <input id="search" aria-label="Search claims" placeholder="Search name, claim or policy ID…"></label><select id="filter" aria-label="Filter by status"><option value="all">All statuses</option>${stages.map((s,i)=>`<option value="${i}">${s}</option>`).join('')}</select>${role==='broker'?`<select id="company" aria-label="Filter by insurer"><option value="all">All insurers</option>${companies.map(n=>`<option>${esc(n)}</option>`).join('')}</select>`:''}</div><div class="tablewrap"><table><thead><tr><th>CLIENT / CLAIM ID</th><th>INSURER</th><th>CLAIM AMOUNT</th><th>STATUS</th><th></th></tr></thead><tbody id="rows"></tbody></table></div><div class="tablefoot"><span id="count"></span><span style="color:#2456a0;background:#e3ecfb;padding:2px 7px;border-radius:3px">1</span></div></div>`}
function bindTable(){if(!$('rows'))return;$('search').oninput=e=>{query=e.target.value;rows()};$('filter').onchange=e=>{status=e.target.value;rows()};const companyFilter=$('company');if(companyFilter)companyFilter.onchange=e=>{company=e.target.value;rows()};rows()}
function rows(){let a=available().filter(c=>(c.name+c.id+c.policy+c.insurer+c.type+c.assetName+c.assetIdentifier).toLowerCase().includes(query.toLowerCase())&&(status==='all'||c.stage==status)&&(role!=='broker'||company==='all'||c.insurer===company)),b=view==='Overview'&&!query&&status==='all'&&(role!=='broker'||company==='all')?a.slice(0,6):a;$('rows').innerHTML=b.map(c=>`<tr tabindex="0" onclick="detail('${c.id}')" onkeydown="if(event.key==='Enter')detail('${c.id}')"><td><div class="client"><div class="initial">${esc(initials(c.name))}</div><div><strong>${esc(c.name)}</strong><small>${c.id}</small></div></div></td><td>${c.insurer}</td><td style="font-weight:600">${money(c.amount)}</td><td>${badge(c)}</td><td style="color:#8299bc">›</td></tr>`).join('')||'<tr><td colspan="5" class="empty">No claims match your filters.</td></tr>';$('count').textContent=`Showing ${b.length} of ${a.length} claims`}
const copy=['Confirm the policy is active before requesting supporting documents.','We’re sorry to hear about your loss. Your broker needs photographs, an incident report, your policy schedule and repair estimate.','Ready for broker-led AI review. Verify all suggestions against the policy before approving.','Delivered to the insurer contact portal. Insurance processing takes place outside this app.','Client and broker must agree to the settlement proposal before the insurer issues a discharge voucher.','The client reviews and signs the discharge voucher. The broker then forwards the executed voucher.','Executed voucher delivered to the insurer. Awaiting payment and payment evidence.','Evidence of payment received. The broker forwards it, then the client confirms receipt.','Payment confirmed by the client. Documents and activity are retained for future review.'];
function detail(id) {
    activeConversationId = null;
    const c = available().find(claim => claim.id === id);
    if (!c) return;
    const stageComplete = index => index < c.stage ||
        (index === 8 && c.stage >= 8);
    const currentStatus = c.stage === 7 && c.clientConfirmed
        ? 'Client confirmed payment; awaiting broker completion'
        : stages[c.stage];
    const stageNotice = c.stage === 7 && c.clientConfirmed
        ? 'The client confirmed payment. The broker can now mark the claim complete.'
        : copy[c.stage];
    const policyStatus = c.policyVerificationStatus === 'verified'
        ? 'Broker verified (expiry date not recorded)'
        : 'Awaiting broker verification';
    modal(`<p style="font-size:11px;color:#8299bc;margin-bottom:8px">${esc(c.id)} · ${esc(c.policy)}</p>
        <h2>${esc(c.name)}</h2><p style="color:#647fa7;margin-top:9px">${esc(c.type)} · ${money(c.amount)}</p>
        <div class="timeline">${stages.map((stage, index) => {
            const complete = stageComplete(index);
            const active = index === c.stage && !complete;
            return `<span class="${complete ? 'done' : active ? 'active' : ''}"` +
                `${active ? ' aria-current="step"' : ''}>` +
                `${complete ? '✓ ' : ''}${stage}</span>`;
        }).join('')}</div>
        <div class="detailgrid"><div class="panel"><h3>Claim overview</h3><p>${esc(c.review?.approved || c.loss)}</p>
            <p style="margin-top:12px">Insurer: ${esc(c.insurer)}<br>
            Policy verification: <b>${esc(policyStatus)}</b><br>Status: ${esc(currentStatus)}</p></div>
            <div class="panel"><h3>Supporting documents · ${c.docs.length}</h3>
            ${c.docs.map((document, index) => `<div class="doc"><span>▱ ${esc(document)}</span>
                <button class="link" onclick="documentView('${id}',${index})">View</button></div>`).join('') ||
                '<p>No documents uploaded yet.</p>'}
            ${role !== 'insurer' ? `<label class="field">Add supporting documents
                <input type="file" multiple onchange="upload('${id}',this.files)"></label>` : ''}
        </div></div><div class="notice">${stageNotice}</div>
        ${c.review ? `<div class="notice"><b>Approved ${esc(c.review.choice)} wording</b>
            <p>${esc(c.review.approved)}</p></div>` : ''}
        <div class="actions">${actions(c)}
            <button class="secondary" onclick="conversation('${id}')">Message / follow up</button></div>
        ${c.log.length ? '<div class="panel" style="margin-top:18px"><h3>Activity trail</h3>' +
            c.log.map(entry => `<p>${esc(entry)}</p>`).join('') + '</div>' : ''}`);
}
function newClaim(){modal(`<h2>Let’s take the first step.</h2><p style="color:#647fa7;margin-top:10px">Tell us about the insured asset and what happened.</p><form onsubmit="createClaim(event)"><div class="detailgrid">${role==='broker'?'<label class="field">Client username<input name="clientUsername" required maxlength="128"></label>':''}<label class="field">Policy identification number<input name="policy" required placeholder="e.g. AXA-PR-20481"></label><label class="field">Insurance company<select name="insurer">${companies.map(c=>`<option>${c}</option>`).join('')}</select></label><label class="field">Estimated loss (₦)<input name="amount" required type="number" min="1" placeholder="0"></label></div><label class="field">Asset category<select name="type"><option>Motor vehicle</option><option>Machinery & equipment</option><option>Electronics & devices</option><option>Inventory & stock</option><option>Goods in transit</option><option>Marine & vessels</option><option>Residential property</option><option>Commercial property</option><option>Other insured asset</option></select></label><div class="detailgrid"><label class="field">Asset name / description<input name="assetName" required placeholder="e.g. Toyota Corolla, generator, stock shipment"></label><label class="field">Asset identifier<input name="assetIdentifier" required placeholder="Registration, serial, inventory or shipment ID"></label></div><label class="field">What happened?<textarea name="loss" required placeholder="Describe the incident, date and location…"></textarea></label><label class="field">Demo policy status<select name="policyStatus"><option value="active">Active</option><option value="expired">Expired</option></select></label><button class="primary">Submit claim request</button></form>`)}function vault(){return `<div class="card"><div class="cardhead"><div><h2>Documents & archived records</h2><p>Search by client, insurer, claim ID, policy ID or document name.</p></div><span class="badge green">Document vault</span></div><div class="tools"><label class="search">⌕ <input aria-label="Search documents" placeholder="Search your document vault…" oninput="document.getElementById('vault').innerHTML=vaultRows(this.value)"></label></div><div id="vault">${vaultRows('')}</div></div>`}function vaultRows(q){return available().flatMap(c=>c.docs.map((d,i)=>({c,d,i}))).filter(x=>(x.c.name+x.c.id+x.c.policy+x.c.insurer+x.c.assetName+x.c.assetIdentifier+x.d).toLowerCase().includes(q.toLowerCase())).map(({c,d,i})=>`<div class="doc" style="padding:17px 22px"><div><strong>▱ &nbsp; ${esc(d)}</strong><p style="font-size:10px;color:#8299bc;margin-top:7px">${esc(c.name)} · ${c.insurer} · ${c.id} · ${esc(c.policy)}</p></div><button class="secondary" onclick="documentView('${c.id}',${i})">View</button></div>`).join('')||'<div class="empty">No matching documents.</div>'}
function messages(){return `<div class="card"><div class="cardhead"><div><h2>Claim conversations</h2><p>Separate private conversations for each claim handoff.</p></div></div>${available().map(c=>`<div class="doc" style="padding:20px 23px"><div><strong>${esc(c.name)} · ${c.id}</strong><p style="color:#647fa7;margin-top:8px">${esc(c.insurer)} · ${c.messages.length} messages</p></div><button class="secondary" onclick="conversation('${c.id}')">Open conversation</button></div>`).join('')}</div>`}function conversation(id){let c=available().find(c=>c.id===id);if(!c)return;const recipients=role==='client'?['Broker',...(c.stage>=3?['Insurer contact']:[])]:role==='broker'?['Client',...(c.stage>=3?['Insurer contact']:[])]:['Broker','Client'];modal(`<h2>Claim conversation</h2><p style="color:#647fa7;margin-top:10px">${esc(c.id)} · ${esc(c.name)}</p><div style="max-height:280px;overflow:auto;margin-top:18px">${c.messages.map(m=>`<div class="notice"><b>${esc(m.by)}</b><br>${esc(m.text)}${m.attachmentIndex!=null?`<br><button class="secondary" type="button" onclick="documentView('${esc(id)}',${m.attachmentIndex})">View message attachment</button>`:''}</div>`).join('')||'<div class="notice">Your claim workspace is ready. Ask your broker for an update or share further requirements.</div>'}</div><form onsubmit="sendMessage(event,'${id}')"><label class="field">Send to<select id="recipient" required>${recipients.map(name=>`<option value="${esc(name)}">${esc(name)}</option>`).join('')}</select></label><p class="notice">The selected participant will receive an email notification. The message will also appear in this claim conversation.</p><label class="field">Message<textarea id="message" required maxlength="5000" placeholder="Write a message or request an update…"></textarea></label><label class="field">Attach a document or image (optional)<input id="message-attachment" type="file"></label><button class="primary">Send message</button></form>`)}function partners(){return `<div class="stats">${companies.map((n,i)=>`<div class="stat"><div class="avatar">${n[0]}</div><h3 style="font-size:15px;margin-top:17px">${n}</h3><p style="font-size:11px;color:#647fa7;margin:11px 0">${['Sarah Johnson','Bola Adams','Chidi Uche','Mary Peters'][i]} · Claims contact</p><p style="font-size:11px;margin-bottom:16px">${claims.filter(c=>c.insurer===n).length} connected claims</p><button class="secondary" onclick="partnerClaims('${n}')">View claims</button></div>`).join('')}</div><div class="notice">Insurer contacts are sample records. Portal delivery and official emails are simulated. Assessment and payment processing take place outside this app.</div>`}function partnerClaims(n){view='Claims';render();company=n;$('company').value=n;rows()}
function csvCell(value){const text=String(value);const safeText=typeof value==='string'&&/^[\s\u0000-\u001f\u007f-\u009f]*[=+\-@]/.test(text)?"'"+text:text;return '"'+safeText.replace(/"/g,'""')+'"'}
function audit(){return `<div class="card"><div class="cardhead"><div><h2>Audit-ready claim archive</h2><p>Reports, executed vouchers, payment evidence and recorded activity.</p></div><button class="secondary" onclick="exportCSV()">Export CSV</button></div>${available().map(c=>`<div class="doc" style="padding:19px 22px"><div><strong>${c.id} · ${esc(c.name)}</strong><p style="color:#647fa7;margin-top:8px;font-size:11px">${c.insurer} · ${esc(c.policy)} · ${c.docs.length} documents · ${c.log.length} events</p></div><button class="secondary" onclick="detail('${c.id}')">Review trail</button></div>`).join('')}</div>`}function exportCSV(){let csv=[['Claim ID','Client','Policy ID','Insurer','Asset category','Asset name','Asset identifier','Amount NGN','Status'],...available().map(c=>[c.id,c.name,c.policy,c.insurer,c.type,c.assetName||'',c.assetIdentifier||'',c.amount,stages[c.stage]])].map(r=>r.map(csvCell).join(',')).join('\r\n');let a=document.createElement('a');a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));a.download='risk-analyst-broker-claims.csv';a.click();URL.revokeObjectURL(a.href);toast('Claims exported.')}
function help(){modal('<h2>Claim workflow</h2><p>Each participant signs in to their own portal. The broker verifies the policy, reviews the supporting documents and approves report wording. The insurer then proposes a settlement. Client and broker agreement, voucher signature and payment confirmation complete the claim.</p>')}
table = function(compact) {
    return `<div class="card"><div class="cardhead"><div><h2>${compact?'Recent claims':'All claims'}</h2><p>A little progress, a lot of peace of mind.</p></div><button class="link" onclick="${compact?"setView('Claims')":"exportCSV()"}">${compact?'View all claims':'Export CSV'}</button></div><div class="tools"><label class="search">⌕ <input id="search" aria-label="Search claims" placeholder="Search name, claim or policy ID…"></label><select id="filter" aria-label="Filter by status"><option value="all">All statuses</option>${stages.map((s,i)=>`<option value="${i}">${s}</option>`).join('')}</select>${role==='broker'?`<select id="company" aria-label="Filter by insurer"><option value="all">All insurers</option>${companies.map(n=>`<option value="${esc(n)}">${esc(n)}</option>`).join('')}</select>`:''}</div><div class="tablewrap"><table><thead><tr><th>CLIENT / CLAIM ID</th><th>INSURER</th><th>CLAIM AMOUNT</th><th>STATUS</th><th></th></tr></thead><tbody id="rows"></tbody></table></div><div class="tablefoot"><span id="count"></span><span style="color:#2456a0;background:#e3ecfb;padding:2px 7px;border-radius:3px">1</span></div></div>`;
};
rows = function() {
    const filtered = available().filter(c =>
        (c.name+c.id+c.policy+c.insurer+c.type+c.assetName+c.assetIdentifier).toLowerCase().includes(query.toLowerCase()) &&
        (status==='all'||c.stage==status) &&
        (role!=='broker'||company==='all'||c.insurer===company));
    const shown = view==='Overview'&&!query&&status==='all'&&
        (role!=='broker'||company==='all') ? filtered.slice(0,6) : filtered;
    $('rows').innerHTML = shown.map(c=>`<tr tabindex="0" onclick="detail('${c.id}')" onkeydown="if(event.key==='Enter')detail('${c.id}')"><td><div class="client"><div class="initial">${esc(initials(c.name))}</div><div><strong>${esc(c.name)}</strong><small>${esc(c.id)}</small></div></div></td><td>${esc(c.insurer)}</td><td style="font-weight:600">${money(c.amount)}</td><td>${badge(c)}</td><td style="color:#8299bc">›</td></tr>`).join('')||'<tr><td colspan="5" class="empty">No claims match your filters.</td></tr>';
    $('count').textContent = `Showing ${shown.length} of ${filtered.length} claims`;
};
detail = function(id) {
    const c=available().find(claim=>claim.id===id);
    if(!c)return;
    const stageComplete = index => index < c.stage ||
        (index === 8 && c.stage >= 8);
    const currentStatus = c.stage === 7 && c.clientConfirmed
        ? 'Client confirmed payment; awaiting broker completion'
        : stages[c.stage];
    const stageNotice = c.stage === 7 && c.clientConfirmed
        ? 'The client confirmed payment. The broker can now mark the claim complete.'
        : copy[c.stage];
    const policyStatus = c.policyVerificationStatus === 'verified'
        ? 'Broker verified (expiry date not recorded)'
        : c.policyVerificationStatus === 'pending' || c.stage === 0
            ? 'Awaiting broker verification'
            : 'Broker verification completed under the previous workflow (expiry date unavailable)';
    modal(`<p style="font-size:11px;color:#8299bc;margin-bottom:8px">${esc(c.id)} · ${esc(c.policy)}</p>
        <h2>${esc(c.name)}</h2><p style="color:#647fa7;margin-top:9px">${esc(c.type)} · ${money(c.amount)}</p>
        <div class="timeline">${stages.map((stage, index) => {
            const complete = stageComplete(index);
            const active = index === c.stage && !complete;
            return `<span class="${complete ? 'done' : active ? 'active' : ''}"` +
                `${active ? ' aria-current="step"' : ''}>` +
                `${complete ? '✓ ' : ''}${stage}</span>`;
        }).join('')}</div>
        <div class="detailgrid"><div class="panel"><h3>Claim overview</h3><p>${esc(c.review?.approved || c.loss)}</p>
            <p style="margin-top:12px">Insurer: ${esc(c.insurer)}<br>Policy verification: <b>${esc(policyStatus)}</b><br>
            Status: ${esc(currentStatus)}</p></div><div class="panel"><h3>Supporting documents · ${c.docs.length}</h3>
            ${c.docs.map((d,i)=>`<div class="doc"><span>▱ ${esc(d)}</span>
                <button class="link" onclick="documentView('${id}',${i})">View</button></div>`).join('')||'<p>No documents uploaded yet.</p>'}
            ${role === 'broker' && !c.assignedBroker
                ? '<p class="notice">Take ownership before uploading documents.</p>'
                : `<label class="field">Add supporting documents<input type="file" multiple onchange="upload('${id}',this.files)"></label>`}
        </div></div><div class="notice">${stageNotice}</div>
        ${c.review?`<div class="notice"><b>Approved ${esc(c.review.choice)} wording</b><p>${esc(c.review.approved)}</p></div>`:''}
        <div class="actions">${actions(c)}<span class="message-follow-up" data-message-claim-id="${esc(id)}">
            <button class="secondary" onclick="conversation('${id}')">Message / follow up</button>
            <span class="message-unread-badge" aria-label="${c.unreadMessageCount || 0} unread messages"
                ${c.unreadMessageCount ? '' : 'hidden'}>${c.unreadMessageCount || ''}</span>
        </span></div>
        ${c.log.length?'<div class="panel" style="margin-top:18px"><h3>Activity trail</h3>'+c.log.map(l=>`<p>${esc(l)}</p>`).join('')+'</div>':''}`);
};

function messageTime(message) {
    if (!message.sentAt) return 'Time not recorded';
    const sentAt = new Date(message.sentAt);
    if (Number.isNaN(sentAt.getTime())) return 'Time not recorded';
    return new Intl.DateTimeFormat('en-NG', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Africa/Lagos',
    }).format(sentAt);
}

function conversationThread(claim) {
    const actorByRole = {
        broker: 'Broker',
        client: 'Client',
        insurer: 'Insurer contact',
    };
    return claim.messages.length
        ? claim.messages.map(message => {
            const outgoing = message.by === actorByRole[role];
            const bubbleClass = outgoing ? 'chat-message--outgoing' : 'chat-message--incoming';
            const recipient = message.recipient
                ? `<span class="chat-recipient">To ${esc(message.recipient)}</span>`
                : '';
            const attachment = message.attachmentIndex != null && message.voiceMessage
                ? `<audio class="chat-audio" controls preload="none">
                    <source src="${apiBase}/claims/${encodeURIComponent(claim.id)}/files/${message.attachmentIndex}?preview=true"
                        type="${esc(message.audioType || 'audio/webm')}">
                    Your browser does not support audio playback.
                </audio>`
                : message.attachmentIndex != null
                ? `<button class="secondary" type="button" onclick="documentView('${esc(claim.id)}',${message.attachmentIndex})">View message attachment</button>`
                : '';
            const messageActions = message.canEdit &&
                (role !== 'broker' || claim.assignedBroker)
                ? `<div class="chat-message-actions">
                    <button class="link" type="button" onclick="editConversationMessage('${esc(claim.id)}','${esc(message.id)}')">Edit</button>
                    <button class="link chat-delete-message" type="button" onclick="deleteConversationMessage('${esc(claim.id)}','${esc(message.id)}')">Delete</button>
                </div>`
                : '';
            return `<article class="chat-message ${bubbleClass}">
                <div class="chat-bubble">
                    <div class="chat-meta"><strong>${esc(message.by)}</strong>${recipient}</div>
                    ${message.text && message.text !== 'Voice message' ? `<p>${esc(message.text)}</p>` : ''}
                    ${message.voiceMessage ? '<p class="chat-voice-label">Voice message</p>' : ''}
                    ${attachment}
                    <time datetime="${esc(message.sentAt || '')}">${esc(messageTime(message))}</time>
                    ${message.editedAt ? '<small class="chat-edited-label">Edited</small>' : ''}
                    ${messageActions}
                </div>
            </article>`;
        }).join('')
        : '<p class="chat-empty">Your claim workspace is ready. Ask your broker for an update or share further requirements.</p>';
}

conversation = function(id) {
    discardVoiceRecording();
    const claim = available().find(item => item.id === id);
    if (!claim) return;
    const recipients = role === 'client'
        ? ['Broker']
        : role === 'broker'
            ? ['Client', ...(claim.stage >= 3 ? ['Insurer contact'] : [])]
            : ['Broker'];
    const attachableDocuments = claim.docs
        .map((name, index) => ({name, index}))
        .filter(({index}) => claim.uploaded?.[index] || index === claim.reportIndex);
    const thread = conversationThread(claim);
    const composer = role === 'broker' && !claim.assignedBroker
        ? `<div class="notice">Take ownership before messaging or working on this claim.
            <button type="button" class="primary" onclick="takeClaim('${esc(id)}', conversation)">Take ownership</button>
        </div>`
        : `<form onsubmit="sendMessage(event,'${esc(id)}')">
            <label class="field">Send to<select id="recipient" required>
                ${recipients.map(name => `<option value="${esc(name)}">${esc(name)}</option>`).join('')}
            </select></label>
            <p class="notice">Messages appear in this conversation. Email is sent only when you attach a document from Supporting documents.</p>
            <label class="field">Message<textarea id="message" maxlength="5000"
                placeholder="Write a message or request an update…"></textarea></label>
            <label class="field">Attach a document already in Supporting documents (optional)
                <select id="message-document"><option value="">No document attached</option>
                    ${attachableDocuments.map(({name, index}) =>
                        `<option value="${index}">${esc(name)}</option>`).join('')}
                </select>
            </label>
            <p class="chat-upload-hint">To add a new file, use Supporting documents on the claim, then return here to attach it.</p>
            <div class="chat-compose-actions">
                <button class="secondary" type="button" id="voice-record-button"
                    onclick="startVoiceRecording('${esc(id)}')" aria-label="Record voice message">
                    <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Z"/><path d="M19 11a7 7 0 0 1-14 0M12 18v4m-4 0h8"/></svg>
                    <span>Record</span>
                </button>
                <button class="secondary" type="button" id="voice-stop-button"
                    onclick="stopVoiceRecording()" aria-label="Stop voice recording" hidden>
                    <svg aria-hidden="true" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
                    <span>Stop</span>
                </button>
                <button class="primary chat-send-button" type="submit">
                    <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>
                    <span>Send</span>
                </button>
            </div>
            <p id="voice-status" class="voice-status" role="status" aria-live="polite" hidden></p>
            <div class="voice-preview-row">
                <audio id="voice-preview" class="chat-audio" controls preload="metadata" hidden></audio>
                <button class="link" type="button" id="voice-discard-button"
                    onclick="discardVoiceRecording()" hidden>Remove recording</button>
            </div>
        </form>`;
    modal(`<div class="conversation-heading">
            <div><h2>Claim conversation</h2>
                <p>${esc(claim.id)} · ${esc(claim.name)}</p></div>
            <button type="button" class="secondary" onclick="detail('${esc(id)}')">Back to claim</button>
        </div>
        <div class="chat-thread" id="chat-thread" role="log" aria-live="polite">${thread}</div>
        ${composer}`);
    activeConversationId = id;
    markConversationRead(id);
};
function editConversationMessage(id, messageId) {
    const claim = available().find(item => item.id === id);
    const message = claim?.messages.find(item => item.id === messageId && item.canEdit);
    if (!message) return;
    const bubble = [...document.querySelectorAll('.chat-message')].find(item =>
        item.querySelector(`[onclick*="${messageId}"]`));
    const content = bubble?.querySelector('.chat-bubble');
    if (!content) return;
    content.innerHTML = `<form class="chat-edit-form" onsubmit="saveConversationMessage(event,'${esc(id)}','${esc(messageId)}')">
        <label class="field">Edit message<textarea id="edit-message-${esc(messageId)}" maxlength="5000">${esc(message.text === 'Voice message' ? '' : message.text || '')}</textarea></label>
        <div class="chat-message-actions">
            <button class="primary" type="submit">Save</button>
            <button class="secondary" type="button" onclick="conversation('${esc(id)}')">Cancel</button>
        </div>
    </form>`;
}
function saveConversationMessage(event, id, messageId) {
    event.preventDefault();
    return updateClaim(
        `${claimPath(id)}/messages/${encodeURIComponent(messageId)}`,
        {text: $(`edit-message-${messageId}`).value},
        conversation,
        'PATCH',
    );
}
function deleteConversationMessage(id, messageId) {
    if (!window.confirm('Delete this conversation message? Any uploaded document will remain in Supporting documents.')) return;
    return updateClaim(
        `${claimPath(id)}/messages/${encodeURIComponent(messageId)}`,
        {},
        conversation,
        'DELETE',
    );
}
newClaim = function() {
    modal(`<h2>Let’s take the first step.</h2><p style="color:#647fa7;margin-top:10px">Tell us about the insured policy and what happened. Your broker will verify the policy after you submit the claim.</p><form onsubmit="createClaim(event)"><div class="detailgrid">${role==='broker'?'<label class="field">Client username<input name="clientUsername" required maxlength="128"></label>':''}<label class="field">Claim category<select name="claimCategory" id="claim-category" onchange="updateClaimCategory()" required><option value="motor">Motor</option><option value="non_motor">Non-motor</option><option value="group_life">Group life</option></select></label><label class="field">Location (Nigerian state)<select name="location" required>${states.map(state=>`<option value="${esc(state)}">${esc(state)}</option>`).join('')}</select></label><label class="field">Policy identification number<input name="policy" required placeholder="e.g. AXA-PR-20481"></label><label class="field">Insurance company<select name="insurer" required>${companies.map(name=>`<option value="${esc(name)}">${esc(name)}</option>`).join('')}</select></label><label class="field">Estimated loss (₦)<input name="amount" required type="number" min="1" placeholder="0"></label></div><label class="field" id="adjuster-field" hidden><input name="lossAdjusterInvolved" type="checkbox"> A loss adjuster is involved</label><label class="field" id="asset-category-field">Policy category<select name="policyCategory" required>${policyCategories.map(name=>`<option value="${esc(name)}">${esc(name)}</option>`).join('')}</select></label><div class="detailgrid"><label class="field"><span id="asset-name-label">Policy name / description</span><input name="assetName" required placeholder="e.g. Motor policy, equipment cover, stock policy"></label><label class="field"><span id="asset-id-label">Policy item identifier</span><input name="assetIdentifier" required placeholder="Registration, serial, inventory or shipment ID"></label></div><label class="field">What happened?<textarea name="loss" required placeholder="Describe the incident, date and location…"></textarea></label><button class="primary" ${companies.length&&policyCategories.length?'':'disabled'}>Submit claim request</button>${companies.length&&policyCategories.length?'':'<p class="notice">An active insurance company and policy category are required. Contact your broker administrator.</p>'}</form>`);
    updateClaimCategory();
};
function updateClaimCategory() {
    const category = $('claim-category')?.value;
    if (!$('adjuster-field')) return;
    $('adjuster-field').hidden = category !== 'non_motor';
    $('asset-category-field').hidden = false;
    $('asset-name-label').textContent = category === 'group_life' ? 'Group / policy name' : 'Policy name / description';
    $('asset-id-label').textContent = category === 'group_life' ? 'Member / certificate ID' : 'Policy item identifier';
    document.querySelector('[name="assetName"]').placeholder = category === 'group_life'
        ? 'e.g. Employee group policy' : 'e.g. Motor policy, equipment cover, stock policy';
    document.querySelector('[name="assetIdentifier"]').placeholder = category === 'group_life'
        ? 'Employee or certificate number' : 'Registration, serial, inventory or shipment ID';
}
vaultRows = function(q) {
    const search = q.trim().toLowerCase();
    return available().map(c => {
        const files = c.docs.map((name, index) => ({name, index}));
        const claimText = [c.name, c.id, c.policy, c.insurer, c.policyCategory, c.type].join(' ').toLowerCase();
        const matches = !search || claimText.includes(search) ||
            files.some(file => file.name.toLowerCase().includes(search));
        if (!matches || !files.length) return '';
        return `<section class="vault-claim-card">
            <div class="vault-claim-head">
                <div><h3>${esc(c.name)} <span>${esc(c.id)}</span></h3>
                    <p>${esc(c.insurer)} · ${esc(c.policyCategory || c.type || 'Policy')} · Policy ${esc(c.policy)}</p>
                </div>
                <span class="badge blue">${files.length} ${files.length === 1 ? 'file' : 'files'}</span>
            </div>
            <div class="vault-claim-files">${files.map(({name, index}) => {
                const extension = name.split('.').pop().toLowerCase();
                const fileType = index === c.reportIndex ? 'Claim report'
                    : /^(png|jpe?g|gif|webp)$/.test(extension) ? 'Image'
                    : extension === 'pdf' ? 'PDF document' : 'Document';
                return `<div class="doc vault-file">
                    <div class="vault-file-name"><span aria-hidden="true">▱</span>
                        <div><strong>${esc(name)}</strong><small>${fileType}</small></div>
                    </div>
                    <button class="secondary" type="button" onclick="documentView('${esc(c.id)}',${index})">View</button>
                </div>`;
            }).join('')}</div>
        </section>`;
    }).join('') || '<div class="empty">No matching claim documents.</div>';
};
messages = function() {
    return `    <div class="card"><div class="cardhead"><div><h2>Claim conversations</h2><p>Separate private conversations for each claim handoff.</p></div></div>${available().map(c=>`<div class="doc" style="padding:20px 23px"><div><strong>${esc(c.name)} · ${esc(c.id)}</strong><p style="color:#647fa7;margin-top:8px">${esc(c.insurer)} · ${c.messages.length} messages</p></div><button class="secondary" onclick="conversation('${c.id}')">Open conversation</button></div>`).join('')}</div>`;
};
partners = function() {
    return companies.length
        ? `<div class="stats">${companies.map(name=>`<div class="stat"><div class="avatar">${esc(name[0])}</div><h3 style="font-size:15px;margin-top:17px">${esc(name)}</h3><p style="font-size:11px;margin:11px 0">${claims.filter(c=>c.insurer===name).length} connected claims</p><button class="secondary" type="button" data-partner="${esc(name)}">View claims</button></div>`).join('')}</div><div class="notice">Active insurance companies and connected claims. Claim assessment and payment processing take place outside this app.</div>`
        : '<div class="empty">No active insurance companies are listed.</div>';
};
audit = function() {
    return `<div class="card"><div class="cardhead"><div><h2>Audit-ready claim archive</h2><p>Reports, executed vouchers, payment evidence and recorded activity.</p></div><button class="secondary" onclick="exportCSV()">Export CSV</button></div>${available().map(c=>`<div class="doc" style="padding:19px 22px"><div><strong>${esc(c.id)} · ${esc(c.name)}</strong><p style="color:#647fa7;margin-top:8px;font-size:11px">${esc(c.insurer)} · ${esc(c.policy)} · ${c.docs.length} documents · ${c.log.length} events</p></div><button class="secondary" onclick="detail('${c.id}')">Review trail</button></div>`).join('')}</div>`;
};
document.addEventListener('click', event => {
    const button = event.target.closest?.('[data-partner]');
    if(button) partnerClaims(button.dataset.partner);
});
const setExistingView = setView;
setView = function(nextView) {
    if(nextView!=='Settings'&&nextView!=='Administration') return setExistingView(nextView);
    if(!currentUser) {
        toast('Your workspace is still loading. Try again shortly.');
        return;
    }
    if(nextView==='Administration'&&!(role==='broker'&&currentUser.isSuperAdmin)) {
        toast('Super-admin access is required.');
        return;
    }
    view=nextView;query='';status='all';company='all';
    document.querySelectorAll('nav button').forEach(button=>button.classList.toggle('active',button.dataset.view===view));
    $('crumb').textContent=view;
    $('title').textContent=view==='Settings'?'Your account, your settings.':'Broker administration.';
    if(view==='Settings') $('app').innerHTML=settingsPage();
    else adminPage();
};
document.querySelectorAll('nav button').forEach(button=>button.onclick=()=>setView(button.dataset.view));
document.addEventListener('keydown',event=>{if(event.key==='Escape')closeModal()});
