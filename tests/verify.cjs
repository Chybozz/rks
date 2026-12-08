const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const projectRoot = path.resolve(__dirname, '..');
const nodes = new Map();
const createdElements = [];
const aiDescription = {textContent: ''};
const themeValues = new Map();
const body = {dataset: {}};
const downloadedFiles = [];
let exportedCsv;
let microphoneStopped = false;
let failAiReview = false;
let deferAiReview = false;
let resolveDeferredAiReview;
class TestMediaRecorder {
    static isTypeSupported(type) { return type.startsWith('audio/webm'); }
    constructor(stream, options) {
        this.stream = stream;
        this.mimeType = options.mimeType;
        this.state = 'inactive';
    }
    start() { this.state = 'recording'; }
    stop() {
        this.state = 'inactive';
        setTimeout(() => {
            this.ondataavailable({data: new Blob(['captured audio bytes'], {type: 'audio/webm'})});
            this.onstop();
        }, 0);
    }
}
function element(id) {
    if (!nodes.has(id)) {
        const node = {
            style: {}, innerHTML: '', textContent: '', focus() {}, addEventListener() {},
            setAttribute(name, value) { this[name] = value; },
            classList: {toggle() {}},
            appendChild() {},
            querySelector(selector) {
                if (id !== 'modal' || selector !== 'form') return null;
                return {
                    querySelector(buttonSelector) {
                        if (buttonSelector !== 'button.primary') return null;
                        return {
                            insertAdjacentHTML(position, html) {
                                assert.equal(position, 'beforebegin');
                                node.innerHTML = node.innerHTML.replace(
                                    /<button class="primary"[^>]*>Submit claim request<\/button>/,
                                    `${html}$&`
                                );
                            }
                        };
                    }
                };
            },
            querySelectorAll() { return []; }
        };
        nodes.set(id, node);
    }
    return nodes.get(id);
}
const calls = [];
const claim = {
    id: 'CLM-TEST', name: 'Client', policy: 'P-100', insurer: 'AXA Mansard',
    assetName: 'Equipment', type: 'Electronics', assetIdentifier: 'ABC',
    loss: 'Water damage', stage: 2, amount: 5000, docs: [], messages: [], log: [],
    policyVerificationStatus: 'pending', assignedBroker: 'broker'
};
const context = vm.createContext({
    document: {body, getElementById: element, querySelector: selector => selector === '.ai p' ? aiDescription : ({}),
        querySelectorAll: () => [], addEventListener() {},
        createElement: () => {
            const node = {
                style: {}, querySelectorAll: () => [], appendChild() {},
                click() { downloadedFiles.push(this.download); }
            };
            createdElements.push(node);
            return node;
        }},
        localStorage: {
            getItem: key => themeValues.has(key) ? themeValues.get(key) : null,
            setItem: (key, value) => themeValues.set(key, value)
        },
    location: {pathname: '/broker', search: '', replace() {}}, FormData, Blob, MediaRecorder: TestMediaRecorder,
    navigator: {mediaDevices: {getUserMedia: async () => ({
        getTracks: () => [{stop: () => { microphoneStopped = true; }}]
    })}},
    URL: {
        createObjectURL: blob => {
            if (blob.type === 'text/csv') exportedCsv = blob;
            return 'blob:recorded-audio';
        },
        revokeObjectURL() {}
    },
    window: {}, setTimeout, clearTimeout,
    setInterval: () => 1,
    fetch: async (url, options) => {
        calls.push({url, options});
        let payload;
        if (url.endsWith('/admin/accounts')) {
            payload = {accounts: [{
                username: 'inactive-client', displayName: 'Inactive Client',
                role: 'client', insurer: null, isActive: false,
                isSuperAdmin: false, setupPending: false
            }]};
        } else if (url.endsWith('/admin/unassigned-claims')) {
            payload = {claims: [], brokers: [{username: 'broker', displayName: 'Broker'}]};
        } else if (url.endsWith('/admin/insurers')) {
            payload = {insurers: [{name: 'North & South <Insurer>', isActive: true}]};
        } else if (url.endsWith('/admin/policy-categories')) {
            payload = {categories: [{name: 'Marine & vessels', isActive: true}]};
        } else if (url.endsWith('/ai-review')) {
            payload = {
                suggested_report: 'The client reports water damage and requests an assessment.',
                review_notes: ['Confirm when the leak began.'],
                missing_information: ['Exact date and time of the incident.'],
                model: 'gemini-3.5-flash-lite'
            };
            if (failAiReview) {
                return {ok: false, json: async () => ({detail: 'The Gemini review timed out.'})};
            }
            if (deferAiReview) {
                return new Promise(resolve => {
                    resolveDeferredAiReview = () => resolve({ok: true, json: async () => payload});
                });
            }
        } else if (url.endsWith('/claims')) {
            payload = {
                user: {role: 'broker', name: 'Broker', username: 'broker',
                    displayName: 'Broker', email: 'broker@example.com', isSuperAdmin: true},
                insurers: ['AXA Mansard'],
                policyCategories: ['Motor vehicle', 'Marine & vessels'],
                states: ['Lagos', 'Oyo'],
                aiReviewMode: 'free_test',
                claims: [claim]
            };
        } else if (url.endsWith('/notifications')) {
            payload = {notifications: [{
                id: 1, claimId: 'CLM-TEST', title: 'New claim request',
                body: 'A new claim is ready.', createdAt: '2026-11-30T10:00:00', read: false
            }]};
        } else {
            payload = {...claim, stage: 3, review: {choice: 'suggested', approved: 'User edit'}};
        }
        return {ok: true, json: async () => payload};
    }
});
context.claim = claim;
for (const file of ['rka.js', 'frontend.js']) {
    vm.runInContext(fs.readFileSync(path.join(projectRoot, 'frontend', file), 'utf8'), context, {filename: file});
}
(async () => {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls[0].url, '/api/broker/claims');
    assert.equal(element('portal-label').textContent, 'Broker portal');
    assert.equal(element('notification-button').textContent, 'Notifications (1)');
    assert.equal(body.dataset.theme, 'light');
    assert.equal(element('theme-toggle').textContent, 'Dark mode');
    vm.runInContext('toggleTheme()', context);
    assert.equal(body.dataset.theme, 'dark');
    assert.equal(themeValues.get('rka-theme'), 'dark');
    assert.equal(element('theme-toggle').textContent, 'Light mode');
    assert.equal(element('theme-toggle')['aria-pressed'], 'true');
    vm.runInContext('toggleTheme()', context);
    assert.equal(body.dataset.theme, 'light');
    assert.equal(themeValues.get('rka-theme'), 'light');
    assert.equal(aiDescription.textContent,
        'Refine reports, flag details to clarify, and help prepare a clear handoff to the insurer.');
    assert.equal(vm.runInContext('compactNaira(200000)', context), '200.00K');
    assert.equal(vm.runInContext('compactNaira(8000000)', context), '8.00M');
    assert.equal(vm.runInContext('compactNaira(8200000)', context), '8.20M');
    assert.equal(vm.runInContext('compactNaira(8250000)', context), '8.25M');
    assert.equal(vm.runInContext('compactNaira(950)', context), '950.00');
    assert.equal(vm.runInContext('fullNaira(8236760)', context), '₦8,236,760.00');
    assert.equal(vm.runInContext('csvCell("=1+1")', context), '"' + "'=1+1" + '"');
    assert.equal(vm.runInContext('csvCell(-12)', context), '"-12"');
    context.csvAttackClaim = {
        ...claim,
        name: '=HYPERLINK("https://example.test","open")',
        policy: ' \t+SUM(1,1)',
        insurer: `${String.fromCharCode(0xfeff)}@SUM(1,1)`,
        type: '-1+1'
    };
    vm.runInContext('claims = [csvAttackClaim]; exportCSV()', context);
    const csvText = await exportedCsv.text();
    assert.ok(csvText.includes(`"'=HYPERLINK(""https://example.test"",""open"")"`));
    assert.ok(csvText.includes(`"' \t+SUM(1,1)"`));
    assert.ok(csvText.includes(`"'\uFEFF@SUM(1,1)"`));
    assert.ok(csvText.includes(`"'-1+1"`));
    assert.deepEqual(downloadedFiles, ['risk-analyst-broker-claims.csv']);
    vm.runInContext('claims = [claim]', context);
    claim.unreadMessageCount = 2;
    vm.runInContext("detail('CLM-TEST')", context);
    assert.match(element('modal').innerHTML,
        /class="message-unread-badge" aria-label="2 unread messages"\s*>2<\/span>/);
    claim.unreadMessageCount = 0;
    vm.runInContext("detail('CLM-TEST')", context);
    assert.match(element('modal').innerHTML,
        /class="message-unread-badge" aria-label="0 unread messages"\s+hidden><\/span>/);
    vm.runInContext(`claim.stage = 8; claim.amount = 8236760; claims = [claim]; render()`, context);
    assert.match(element('app').innerHTML, /₦8[.]24M/);
    assert.ok(element('app').innerHTML.includes('onclick="showSettledValue()"'));
    vm.runInContext('showSettledValue()', context);
    assert.match(element('modal').innerHTML, /₦8,236,760[.]00/);
    assert.match(element('modal').innerHTML, /Completed claims · 1/);
    claim.stage = 0;
    claims = [claim];
    assert.match(vm.runInContext('actions(claim)', context), /verifyClaim\('CLM-TEST'\)/);
    vm.runInContext("verifyClaim('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /textarea name="message"[^>]*>We are sorry to hear about your loss/);
    assert.match(element('modal').innerHTML, /Review and edit the message before verifying/);
    claim.stage = 2;
    claim.amount = 5000;
    claims = [claim];
    vm.runInContext('newClaim()', context);
    assert.match(element('modal').innerHTML, /name="claimCategory"/);
    assert.match(element('modal').innerHTML, /Policy category/);
    assert.match(element('modal').innerHTML, /name="policyCategory"/);
    assert.match(element('modal').innerHTML, /Policy name \/ description/);
    assert.match(element('modal').innerHTML, /Policy item identifier/);
    assert.match(element('modal').innerHTML, /value="Marine &amp; vessels"/);
    assert.doesNotMatch(element('modal').innerHTML, /Demo policy status|name="policyStatus"/);
    assert.match(element('modal').innerHTML, /name="location"/);
    assert.match(element('modal').innerHTML, /value="Lagos"/);
    assert.match(element('modal').innerHTML, /name="lossAdjusterInvolved"/);
    assert.match(element('modal').innerHTML, /name="clientAuthorizationConfirmed" type="checkbox" required/);
    assert.match(element('modal').innerHTML, /I confirm the client authorized me/);
    claim.stage = 1;
    claim.brokerManaged = false;
    assert.match(vm.runInContext('actions(claim)', context), /Record client authorization/);
    vm.runInContext("authorizeClientActions('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /Confirm that the client authorized you/);
    claim.brokerManaged = true;
    assert.match(vm.runInContext('actions(claim)', context), /submitDocuments\('CLM-TEST',true\)/);
    claim.stage = 5;
    claim.signed = false;
    assert.match(vm.runInContext('actions(claim)', context), /sign\('CLM-TEST',true\)/);
    vm.runInContext("sign('CLM-TEST',true)", context);
    assert.match(element('modal').innerHTML, /value="Broker" readonly/);
    assert.match(element('modal').innerHTML, /client’s authorized representative/);
    claim.stage = 7;
    claim.forwarded = true;
    claim.clientConfirmed = false;
    assert.match(vm.runInContext('actions(claim)', context), /confirmPayment\('CLM-TEST',true\)/);
    claim.stage = 2;
    claim.brokerManaged = false;
    claim.forwarded = false;
    claims = [claim];
    vm.runInContext("detail('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /Awaiting broker verification/);
    assert.doesNotMatch(element('modal').innerHTML, /Active until 31 Dec 2026/);
    assert.match(element('modal').innerHTML,
        /<h3>Claim overview<\/h3><p>Water damage<\/p>/);
    claim.review = {choice: 'manual', approved: 'Reviewed claim wording'};
    vm.runInContext("detail('CLM-TEST')", context);
    assert.match(element('modal').innerHTML,
        /<h3>Claim overview<\/h3><p>Reviewed claim wording<\/p>/);
    assert.doesNotMatch(element('modal').innerHTML,
        /<h3>Claim overview<\/h3><p>Water damage<\/p>/);
    delete claim.review;
    vm.runInContext("conversation('CLM-TEST')", context);
    assert.ok(calls.some(call => call.url.endsWith('/claims/CLM-TEST/messages/read')));
    assert.match(element('modal').innerHTML, /email is sent only when you attach a document/i);
    assert.match(element('modal').innerHTML, /option value="Client"/);
    assert.doesNotMatch(element('modal').innerHTML, /option value="Broker"/);
    assert.match(element('modal').innerHTML, /Attach a document already in Supporting documents/);
    assert.match(element('modal').innerHTML, /id="message-document"/);
    assert.match(element('modal').innerHTML, /onclick="startVoiceRecording\('CLM-TEST'\)"/);
    assert.match(element('modal').innerHTML, /id="voice-preview"/);
    assert.match(element('modal').innerHTML, /chat-compose-actions/);
    assert.match(element('modal').innerHTML, /<span>Record<\/span>/);
    assert.match(element('modal').innerHTML, /<span>Send<\/span>/);
    assert.doesNotMatch(element('modal').innerHTML, /Record voice message<\/button>/);
    assert.match(element('modal').innerHTML, /id="voice-status"[^>]+hidden/);
    assert.doesNotMatch(element('modal').innerHTML, /Allow microphone access to record an optional voice message/);
    assert.doesNotMatch(element('modal').innerHTML, /type="file"/);
    assert.doesNotMatch(element('modal').innerHTML, /message-attachment/);
    claim.assignedBroker = null;
    assert.match(vm.runInContext('actions(claim)', context), /Take ownership/);
    vm.runInContext("detail('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /Take ownership before uploading documents/);
    assert.doesNotMatch(element('modal').innerHTML, /Add supporting documents<input type="file"/);
    const callsBeforeUnownedAction = calls.length;
    await vm.runInContext("act('CLM-TEST', 'verify')", context);
    assert.equal(calls.length, callsBeforeUnownedAction);
    vm.runInContext("conversation('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /Take ownership before messaging or working on this claim/);
    assert.match(element('modal').innerHTML, /takeClaim\('CLM-TEST', conversation\)/);
    assert.doesNotMatch(element('modal').innerHTML, /<form onsubmit="sendMessage/);
    claim.assignedBroker = 'broker';
    claim.messages = [{
        id: 'my-message', by: 'Broker', text: 'Previous note', sentAt: '',
        canEdit: true
    }];
    vm.runInContext("conversation('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /editConversationMessage\('CLM-TEST','my-message'\)/);
    assert.match(element('modal').innerHTML, /deleteConversationMessage\('CLM-TEST','my-message'\)/);
    claim.messages[0].canEdit = false;
    vm.runInContext("conversation('CLM-TEST')", context);
    assert.doesNotMatch(element('modal').innerHTML, /editConversationMessage\('CLM-TEST','my-message'\)/);
    claim.messages = [];
    await vm.runInContext("startVoiceRecording('CLM-TEST')", context);
    assert.equal(element('voice-status').textContent, 'Recording… Select Stop when you are finished.');
    vm.runInContext('stopVoiceRecording()', context);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(vm.runInContext('voiceRecording.size', context), 20);
    assert.equal(element('voice-preview').src, 'blob:recorded-audio');
    assert.equal(element('voice-preview').hidden, false);
    assert.equal(element('voice-status').textContent, 'Recording ready. Preview it, then send your message.');
    assert.equal(microphoneStopped, true);
    vm.runInContext(`$('message').value = ''; $('recipient').value = 'Client';
        $('message-document').value = '';
        voiceRecordingClaimId = 'CLM-TEST'`, context);
    await vm.runInContext("sendMessage({preventDefault(){}}, 'CLM-TEST')", context);
    assert.match(calls.at(-1).url, /\/actions\/message$/);
    assert.equal(calls.at(-1).options.body.get('text'), '');
    assert.equal(calls.at(-1).options.body.get('voiceMessage'), 'true');
    assert.equal(calls.at(-1).options.body.get('attachment').name, 'voice-message.webm');
    assert.equal(calls.at(-1).options.body.get('recipient'), 'Client');
    await vm.runInContext('openNotifications()', context);
    assert.match(element('notification-list').innerHTML, /New claim request/);
    vm.runInContext(`claims = [
        {...claim, docs: ['Damage photo.jpg', 'Approved claim report'], reportIndex: 1},
        {...claim, id: 'CLM-OTHER', name: 'Another Client', docs: ['Policy.pdf'], reportIndex: null}
    ]`, context);
    vm.runInContext("setView('Documents')", context);
    assert.equal((element('app').innerHTML.match(/class="vault-claim-card"/g) || []).length, 2);
    assert.match(element('app').innerHTML, /Damage photo[.]jpg/);
    assert.match(element('app').innerHTML, /Claim report/);
    assert.match(element('app').innerHTML, /Another Client/);
    assert.match(vm.runInContext("vaultRows('photo')", context), /Damage photo[.]jpg/);
    assert.doesNotMatch(vm.runInContext("vaultRows('photo')", context), /CLM-OTHER/);
    for (const view of ['Overview', 'Claims', 'Documents', 'Messages', 'Insurers', 'Reports', 'Settings']) {
        vm.runInContext('setView(' + JSON.stringify(view) + ')', context);
        assert.ok(element('app').innerHTML.length > 0);
    }
    vm.runInContext("role = 'insurer'; view = 'Claims'; company = 'Different insurer'", context);
    const insurerTable = vm.runInContext('table(false)', context);
    assert.match(insurerTable, /id="search"/);
    assert.match(insurerTable, /id="filter"/);
    assert.doesNotMatch(insurerTable, /id="company"|All insurers/);
    vm.runInContext(`claims = [{...claim, insurer: 'AXA Mansard'}]`, context);
    vm.runInContext('rows()', context);
    assert.match(element('rows').innerHTML, /CLM-TEST/);
    vm.runInContext("role = 'client'", context);
    assert.doesNotMatch(vm.runInContext('table(false)', context), /All insurers/);
    vm.runInContext("role = 'broker'; company = 'all'", context);
    assert.match(vm.runInContext('table(false)', context), /All insurers/);
    vm.runInContext("role = 'insurer'; claims = [{...claim, stage: 3}]", context);
    vm.runInContext("conversation('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /<option value="Broker">Broker<\/option>/);
    assert.doesNotMatch(element('modal').innerHTML, /<option value="Client">Client<\/option>/);
    vm.runInContext("role = 'client'; claims = [{...claim, stage: 3}]", context);
    vm.runInContext("conversation('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /<option value="Broker">Broker<\/option>/);
    assert.doesNotMatch(element('modal').innerHTML, /<option value="Insurer contact">/);
    vm.runInContext("role = 'broker'", context);
    vm.runInContext("setView('Administration')", context);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(element('app').innerHTML, /Register a team member/);
    assert.match(element('app').innerHTML, /Inactive Client/);
    assert.match(element('app').innerHTML, />Client</);
    assert.match(element('app').innerHTML, /data-admin-action="activate"/);
    assert.match(createdElements.at(-1).innerHTML, /Unassigned claims/);
    assert.match(element('app').innerHTML, /North &amp; South &lt;Insurer&gt;/);
    assert.match(element('app').innerHTML, /Policy categories/);
    assert.match(element('app').innerHTML, /Marine &amp; vessels/);
    vm.runInContext(`role = 'broker'; claims = [{...claim, stage: 2}]`, context);
    vm.runInContext("detail('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /Review with AI/);
    assert.match(element('modal').innerHTML, /Review manually/);
    const callsBeforeManualReview = calls.length;
    vm.runInContext("manualReview('CLM-TEST')", context);
    assert.equal(calls.length, callsBeforeManualReview);
    assert.match(element('modal').innerHTML, /Manual claim report review/);
    assert.match(element('modal').innerHTML, /No AI request will be made/);
    assert.match(element('modal').innerHTML, /<textarea[^>]+name="correction"[^>]*>Water damage<\/textarea>/);
    await vm.runInContext("aiReview('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /synthetic test claims/);
    assert.match(element('modal').innerHTML, /do not send real, personal, or confidential claim data/);
    const callsBeforeFreeReviewConfirmation = calls.length;
    await vm.runInContext("runAiReview('CLM-TEST')", context);
    assert.equal(calls.length, callsBeforeFreeReviewConfirmation);
    await vm.runInContext("runAiReview('CLM-TEST',true)", context);
    assert.match(element('modal').innerHTML, /<textarea[^>]+name="correction"/);
    assert.match(element('modal').innerHTML, /<h3>Client’s original report<\/h3><p>Water damage<\/p>/);
    assert.match(element('modal').innerHTML, /The client reports water damage and requests an assessment/);
    assert.match(element('modal').innerHTML, /Confirm when the leak began/);
    assert.match(element('modal').innerHTML, /Exact date and time of the incident/);
    assert.match(element('modal').innerHTML, /Google Gemini/);
    assert.match(element('modal').innerHTML, /Approve original/);
    assert.match(element('modal').innerHTML, /Approve refined report/);
    assert.equal(calls.at(-1).url, '/api/broker/claims/CLM-TEST/ai-review');
    assert.equal(calls.at(-1).options.method, 'POST');
    assert.deepEqual(JSON.parse(calls.at(-1).options.body), {synthetic_data_confirmed: true});
    await vm.runInContext("act('CLM-TEST', 'approve_suggested', {correction: 'User edit'})", context);
    assert.match(calls.at(-1).url, /\/approve_suggested$/);
    assert.equal(JSON.parse(calls.at(-1).options.body).correction, 'User edit');
    assert.match(element('modal').innerHTML, /User edit/);
    await vm.runInContext("act('CLM-TEST', 'approve_manual', {correction: 'Manual edit'})", context);
    assert.match(calls.at(-1).url, /\/approve_manual$/);
    assert.equal(JSON.parse(calls.at(-1).options.body).correction, 'Manual edit');
    failAiReview = true;
    vm.runInContext(`claims = [{...claim, stage: 2}]`, context);
    await vm.runInContext("runAiReview('CLM-TEST',true)", context);
    assert.match(element('modal').innerHTML, /Gemini review timed out/);
    assert.match(element('modal').innerHTML, /<h3>Original claim report<\/h3><p>Water damage<\/p>/);
    assert.match(element('modal').innerHTML, /Approve original/);
    assert.match(element('modal').innerHTML, /Try again/);
    assert.match(element('modal').innerHTML, /Review manually/);
    assert.match(element('modal').innerHTML, /Back to claim/);
    failAiReview = false;
    deferAiReview = true;
    const pendingReview = vm.runInContext("runAiReview('CLM-TEST',true)", context);
    assert.match(element('modal').innerHTML, /ai-review-spinner/);
    assert.match(element('modal').innerHTML, /Back to claim/);
    assert.match(element('modal').innerHTML, /Review manually instead/);
    vm.runInContext("cancelAiReview('CLM-TEST', true)", context);
    assert.match(element('modal').innerHTML, /Manual claim report review/);
    resolveDeferredAiReview();
    await pendingReview;
    assert.doesNotMatch(element('modal').innerHTML, /AI-refined report/);
    const pendingCloseReview = vm.runInContext("runAiReview('CLM-TEST',true)", context);
    vm.runInContext('closeModal()', context);
    resolveDeferredAiReview();
    await pendingCloseReview;
    assert.notEqual(element('overlay').style.display, 'grid');
    deferAiReview = false;
    vm.runInContext(`role = 'client'; claims = [{...claim, stage: 4, clientAgreed: false}]`, context);
    vm.runInContext("settlementApproval('CLM-TEST', 'client_agree')", context);
    assert.match(element('modal').innerHTML, /Message<textarea name="message"[^>]+required/);
    assert.match(element('modal').innerHTML, /your broker/);
    vm.runInContext(`role = 'broker'; claims = [{...claim, stage: 4, brokerAgreed: false}]`, context);
    vm.runInContext("settlementApproval('CLM-TEST', 'broker_agree')", context);
    assert.match(element('modal').innerHTML, /the insurer/);
    vm.runInContext(`role = 'insurer'; claims = [{...claim, stage: 3}]`, context);
    vm.runInContext("detail('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /Add supporting documents<input type="file"/);
    vm.runInContext("proposal('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /textarea name="message"[^>]*>Proposed settlement: ₦5,000[.]<\/textarea>/);
    context.proposalForm = {
        elements: {
            amount: {value: '1250'},
            note: {value: 'Assessment note'},
            message: {value: '', dataset: {}}
        }
    };
    vm.runInContext('updateProposalMessage(proposalForm)', context);
    assert.equal(context.proposalForm.elements.message.value, 'Proposed settlement: ₦1,250. Assessment note');
    context.proposalForm.elements.message.dataset.userEdited = 'true';
    context.proposalForm.elements.message.value = 'Custom settlement message';
    vm.runInContext('updateProposalMessage(proposalForm)', context);
    assert.equal(context.proposalForm.elements.message.value, 'Custom settlement message');
    assert.match(element('modal').innerHTML, /Settlement proposal document \(optional\)/);
    assert.match(element('modal').innerHTML, /type="file"/);
    vm.runInContext("requestInfo('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /textarea name="message"[^>]*>Additional requirements:/);
    vm.runInContext(`claims = [{...claim, stage: 4, clientAgreed: true, brokerAgreed: true}]`, context);
    vm.runInContext("issueVoucher('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /Discharge voucher \(optional\)/);
    assert.match(element('modal').innerHTML, /Message to client and broker<textarea name="message"[^>]+required/);
    vm.runInContext(`role = 'client'; claims = [{...claim, stage: 5, voucherIndex: 2}]`, context);
    vm.runInContext("sign('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /Signed discharge voucher \(required\)/);
    assert.match(element('modal').innerHTML, /Message to broker<textarea name="message"[^>]+required/);
    vm.runInContext(`role = 'broker'; claims = [{...claim, stage: 5, signed: true}]`, context);
    vm.runInContext("forwardVoucher('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /Message to insurer<textarea name="message"[^>]+required/);
    vm.runInContext(`claims = [{...claim, stage: 7, forwarded: true,
        payment: {amount: 5000, reference: 'REF-1', date: '2026-11-30'}, eopIndex: 3}]`, context);
    vm.runInContext("confirmPayment('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /View \/ download EOP/);
    assert.match(element('modal').innerHTML, /confirm the amount shown matches/);
    vm.runInContext(`role = 'insurer'; claims = [{...claim, stage: 6}]`, context);
    vm.runInContext("paymentForm('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /Evidence of payment \(EOP\)/);
    assert.match(element('modal').innerHTML, /required/);
    vm.runInContext(`role = 'broker'; claims = [{...claim, stage: 7,
        forwarded: true, clientConfirmed: true, messages: [
            {by: 'Broker', recipient: 'Client', text: 'I sent the EOP.', sentAt: '2026-12-02T08:30:00+00:00'},
            {by: 'Client', recipient: 'Broker', text: 'I received it.', sentAt: '2026-12-02T08:35:00+00:00'},
            {by: 'Insurer contact', text: 'Historical note'}
        ], docs: ['Supporting image.png'], uploaded: {'0': true}}]`, context);
    assert.equal(vm.runInContext('claims[0].clientConfirmed', context), true);
    assert.equal(vm.runInContext('stageLabel(claims[0])', context), 'Client confirmed payment');
    assert.match(vm.runInContext('badge(claims[0])', context), /Client confirmed payment/);
    vm.runInContext("conversation('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /Back to claim/);
    assert.match(element('modal').innerHTML, /chat-message--outgoing/);
    assert.match(element('modal').innerHTML, /chat-message--incoming/);
    assert.match(element('modal').innerHTML, /To Client/);
    assert.match(element('modal').innerHTML, /2 Dec 2026, 09:30/);
    assert.match(element('modal').innerHTML, /Time not recorded/);
    assert.match(element('modal').innerHTML, /<option value="0">Supporting image[.]png<\/option>/);
    assert.match(vm.runInContext("actions(claims[0])", context), /Complete claim/);
    vm.runInContext("detail('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /class="active" aria-current="step">Payment confirmation/);
    assert.doesNotMatch(element('modal').innerHTML, /✓ Payment confirmation/);
    assert.match(element('modal').innerHTML, /Client confirmed payment; awaiting broker completion/);
    assert.match(element('modal').innerHTML, /The client confirmed payment. The broker can now mark the claim complete./);
    assert.doesNotMatch(element('modal').innerHTML, /✓ Completed/);
    vm.runInContext(`claims = [{...claim, stage: 8, clientConfirmed: true,
        completedAt: '2026-12-01T10:00:00+00:00'}]`, context);
    vm.runInContext("detail('CLM-TEST')", context);
    assert.match(element('modal').innerHTML, /✓ Payment confirmation/);
    assert.match(element('modal').innerHTML, /✓ Completed/);
    const savedPayment = {...claim, stage: 7, eopIndex: 1,
        payment: {amount: 5000, reference: 'PAY-1', date: '2026-12-02'}, docs: ['eop.pdf']};
    context.savedPayment = savedPayment;
    context.fetch = async (url, options = {}) => {
        if (url.endsWith('/claims/CLM-TEST/payment')) {
            return {ok: false, status: 503, json: async () => ({detail: 'Email delivery failed after saving.'})};
        }
        if (url.endsWith('/claims')) {
            return {ok: true, status: 200, json: async () => ({claims: [savedPayment]})};
        }
        throw new Error('Unexpected refresh request: ' + url);
    };
    vm.runInContext(`role = 'insurer'; claims = [{...claim, stage: 6}]`, context);
    assert.equal(await vm.runInContext(
        "updateClaim('/claims/CLM-TEST/payment', new FormData())", context
    ), false);
    assert.equal(vm.runInContext('claims[0].stage', context), 7);
    assert.match(element('modal').innerHTML, /Status: Payment confirmation/);
    assert.match(element('toast').textContent, /claim status has been refreshed/);
    const completedClaim = {...savedPayment, stage: 8, completedAt: '2026-12-02T09:00:00+01:00'};
    context.fetch = async url => {
        if (url.endsWith('/actions/complete')) {
            return {ok: true, status: 200, json: async () => completedClaim};
        }
        throw new Error('Unexpected completion request: ' + url);
    };
    vm.runInContext(`role = 'broker'; claims = [{...savedPayment,
        clientConfirmed: true, forwarded: true}]`, context);
    assert.equal(await vm.runInContext(
        "updateClaim('/claims/CLM-TEST/actions/complete', {})", context
    ), true);
    assert.equal(vm.runInContext('claims[0].stage', context), 8);
    assert.match(element('modal').innerHTML, /Status: Completed/);
    const updatedConversationClaim = {...completedClaim, messages: [{
        id: 'insurer-update', by: 'Insurer contact', text: 'Payment evidence is ready.',
        sentAt: '2026-12-02T10:00:00+00:00', recipient: 'Broker'
    }]};
    context.updatedConversationClaim = updatedConversationClaim;
    context.fetch = async url => {
        if (url.endsWith('/claims')) {
            return {ok: true, json: async () => ({claims: [updatedConversationClaim]})};
        }
        if (url.endsWith('/notifications')) {
            return {ok: true, json: async () => ({notifications: []})};
        }
        throw new Error('Unexpected workspace refresh request: ' + url);
    };
    vm.runInContext(`role = 'broker'; claims = [{...savedPayment, stage: 7}]`, context);
    vm.runInContext("conversation('CLM-TEST')", context);
    await vm.runInContext('refreshWorkspace()', context);
    assert.equal(vm.runInContext('claims[0].stage', context), 8);
    assert.match(element('chat-thread').innerHTML, /Payment evidence is ready/);
    const html = fs.readFileSync(path.join(projectRoot, 'frontend', 'rka.html'), 'utf8');
    assert.doesNotMatch(html, /id="(?:portal|identity)"/);
    assert.match(html, /id="theme-toggle"/);
    assert.match(html, /Sign out/);
    console.log('PASS: portal data, account settings, admin views, safe insurer rendering, workflow controls, and requests.');
})().catch(error => { console.error(error); process.exitCode = 1; });
