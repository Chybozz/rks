const portalPath = location.pathname.split('/')[1];
const apiBase = '/api/' + portalPath;
let notificationItems = [];
let knownNotificationIds = new Set();
let notificationsInitialized = false;
let notificationPolling;
let workspaceRefreshInProgress = false;
let voiceRecorder;
let voiceStream;
let voiceChunks = [];
let voiceRecording;
let voiceRecordingType = '';
let voiceRecordingUrl;
let voiceRecordingClaimId;
let voiceRecordingTimer;
let discardVoiceOnStop = false;
let aiReviewRequestVersion = 0;
let aiReviewPending = false;
let aiReviewMode = 'free_test';

function setTheme(theme, persist = false) {
    const selectedTheme = theme === 'dark' ? 'dark' : 'light';
    document.body.dataset.theme = selectedTheme;
    const button = $('theme-toggle');
    button.textContent = selectedTheme === 'dark' ? 'Light mode' : 'Dark mode';
    button.setAttribute('aria-pressed', String(selectedTheme === 'dark'));
    if (persist) localStorage.setItem('rka-theme', selectedTheme);
}

function toggleTheme() {
    setTheme(document.body.dataset.theme === 'dark' ? 'light' : 'dark', true);
}

setTheme(localStorage.getItem('rka-theme'));

async function api(path, body, method = 'POST') {
    const headers = {'X-RKA-Request': '1'};
    const options = {headers};
    if (body !== undefined) {
        options.method = method;
        if (body instanceof FormData) {
            options.body = body;
        } else {
            headers['Content-Type'] = 'application/json';
            options.body = JSON.stringify(body);
        }
    }
    const response = await fetch(apiBase + path, options);
    if (response.status === 401) location.replace('/');
    if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(typeof error.detail === 'string' ? error.detail : 'Request failed. Check your input and retry.');
    }
    return response.json();
}

const renderDashboard = render;
render = function() {
    renderDashboard();
    const aiDescription = document.querySelector('.ai p');
    if (aiDescription) {
        aiDescription.textContent = 'Refine reports, flag details to clarify, and help prepare a clear handoff to the insurer.';
    }
};

async function refreshNotifications(initial = false) {
    try {
        const result = await api('/notifications');
        notificationItems = result.notifications;
        const unread = notificationItems.filter(item => !item.read).length;
        $('notification-button').textContent = unread ? `Notifications (${unread})` : 'Notifications';
        if (notificationsInitialized && !initial) {
            const newest = notificationItems.find(item => !knownNotificationIds.has(item.id));
            if (newest) toast(newest.title + ': ' + newest.body.slice(0, 140));
        }
        notificationItems.forEach(item => knownNotificationIds.add(item.id));
        notificationsInitialized = true;
        if ($('notification-list')) renderNotificationList();
    } catch (error) {
        console.error('Notification refresh failed:', error);
    }
}

async function refreshWorkspace() {
    if (workspaceRefreshInProgress || pendingClaimUpdates.size) return;
    workspaceRefreshInProgress = true;
    try {
        const result = await api('/claims');
        if (JSON.stringify(result.claims) !== JSON.stringify(claims)) {
            const previousConversationClaim = claims.find(claim => claim.id === activeConversationId);
            const updatedConversationClaim = result.claims.find(
                claim => claim.id === activeConversationId
            );
            claims = result.claims;
            updateUnreadMessageIndicators();
            if (view !== 'Settings' && view !== 'Administration') {
                render();
                if ($('search')) $('search').value = query;
                if ($('filter')) $('filter').value = status;
                if ($('company')) $('company').value = company;
            }
            const thread = $('chat-thread');
            if (JSON.stringify(previousConversationClaim) !== JSON.stringify(updatedConversationClaim)
                    && thread && updatedConversationClaim && $('overlay').style.display === 'grid') {
                const wasAtBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 24;
                thread.innerHTML = conversationThread(updatedConversationClaim);
                if (wasAtBottom) thread.scrollTop = thread.scrollHeight;
                if (updatedConversationClaim.unreadMessageCount) {
                    markConversationRead(activeConversationId);
                }
            }
        }
    } catch (error) {
        console.error('Claim refresh failed:', error);
    } finally {
        workspaceRefreshInProgress = false;
    }
    await refreshNotifications(false);
}

function updateUnreadMessageIndicators() {
    document.querySelectorAll('[data-message-claim-id]').forEach(wrapper => {
        const claim = claims.find(item => item.id === wrapper.dataset.messageClaimId);
        const count = claim?.unreadMessageCount || 0;
        const badge = wrapper.querySelector('.message-unread-badge');
        if (!badge) return;
        badge.textContent = count || '';
        badge.hidden = !count;
        badge.setAttribute('aria-label', `${count} unread messages`);
    });
}

async function markConversationRead(id) {
    try {
        const updatedClaim = await api(`${claimPath(id)}/messages/read`, {});
        claims = claims.map(claim => claim.id === updatedClaim.id ? updatedClaim : claim);
        updateUnreadMessageIndicators();
    } catch (error) {
        console.error('Marking conversation messages as read failed:', error);
        toast(error.message);
    }
}

function renderNotificationList() {
    const list = $('notification-list');
    if (!list) return;
    list.innerHTML = notificationItems.length ? notificationItems.map(item => `
        <button class="notification-item ${item.read ? '' : 'unread'}"
            data-notification-id="${item.id}" data-claim-id="${esc(item.claimId)}">
            <strong>${esc(item.title)}</strong><span>${esc(item.body)}</span>
            <small>${esc(new Date(item.createdAt + 'Z').toLocaleString())}</small>
        </button>`).join('') : '<p class="empty">You have no notifications.</p>';
    list.querySelectorAll('[data-notification-id]').forEach(button => {
        button.onclick = async () => {
            try {
                await api(`/notifications/${button.dataset.notificationId}/read`, {}, 'PATCH');
                await refreshNotifications();
                closeModal();
                detail(button.dataset.claimId);
            } catch (error) {
                toast(error.message);
            }
        };
    });
}

async function openNotifications() {
    await refreshNotifications();
    modal(`<h2>Notifications</h2><p class="notice">Claim updates and messages for this portal.</p>
        <div id="notification-list" class="notification-list"></div>`);
    renderNotificationList();
}

async function loadWorkspace() {
    try {
        const result = await api('/claims');
        currentUser = result.user;
        role = currentUser.role;
        claims = result.claims;
        companies = result.insurers || [];
        policyCategories = result.policyCategories || [];
        states = result.states || [];
        aiReviewMode = result.aiReviewMode === 'paid' ? 'paid' : 'free_test';
        $('admin-nav').hidden = !(role === 'broker' && currentUser.isSuperAdmin);
        $('portal-label').textContent = role[0].toUpperCase() + role.slice(1) + ' portal';
        $('person').textContent = currentUser.name;
        $('avatar').textContent = initials(currentUser.name);
        $('personRole').textContent = currentUser.insurer || (role === 'broker' ? 'Broker' : 'Policyholder');
        $('subtitle').textContent = 'Welcome, ' + currentUser.name + '.';
        $('new-claim').hidden = role === 'insurer';
        render();
        await refreshNotifications(true);
        if (!notificationPolling) {
            notificationPolling = setInterval(refreshWorkspace, 10000);
        }
    } catch (error) {
        $('subtitle').textContent = error.message;
        $('app').innerHTML = '<button class="secondary" onclick="loadWorkspace()">Retry loading workspace</button>';
    }
}

async function logout() {
    try {
        await api('/logout', {});
        location.replace('/');
    } catch (error) {
        toast(error.message);
    }
}

function settingsPage() {
        const reactivationHelp = role === 'client' || role === 'insurer'
            ? 'To restore access, contact your broker. Only an administrator can reactivate your account.'
            : 'To restore access, contact a broker super admin.';
        return `<div class="detailgrid">
            <section class="card"><div class="cardhead"><div><h2>Profile & credentials</h2>
                <p>Update your details or change your password.</p></div></div>
                <form class="panel" onsubmit="saveSettings(event)">
                    <label class="field">Username<input name="username" required maxlength="128" value="${esc(currentUser.username)}"></label>
                    <label class="field">Full name<input name="display_name" required maxlength="160" value="${esc(currentUser.displayName || currentUser.name)}"></label>
                    <label class="field">Email address<input name="email" type="email" maxlength="254" value="${esc(currentUser.email || '')}"></label>
                    <label class="field">Current password<input name="current_password" type="password" autocomplete="current-password" required></label>
                    <label class="field">New password (optional)<input name="new_password" type="password" autocomplete="new-password" minlength="12" maxlength="256"></label>
                    <label class="field">Confirm new password<input name="confirm_password" type="password" autocomplete="new-password" minlength="12" maxlength="256"></label>
                    <button class="primary">Save changes</button>
                </form>
            </section>
            <section class="card"><div class="cardhead"><div><h2>Deactivate account</h2>
                <p>Your claims and audit history will be retained.</p></div></div>
                <div class="panel"><p>Deactivating prevents future sign-in and ends your active sessions. ${reactivationHelp}</p>
                    <div class="actions"><button type="button" class="secondary" onclick="deactivateOwnAccount()">Deactivate my account</button></div>
                </div>
            </section>
        </div>`;
    }

    async function saveSettings(event) {
        event.preventDefault();
        const form = event.currentTarget;
        const values = Object.fromEntries(new FormData(form));
        if (values.new_password !== values.confirm_password) {
            toast('New passwords do not match.');
            return;
        }
        delete values.confirm_password;
        if (!values.new_password) delete values.new_password;
        try {
            const result = await api('/settings', values, 'PATCH');
            currentUser = {...currentUser, ...result.user, name: result.user.displayName};
            $('person').textContent = currentUser.name;
            $('avatar').textContent = initials(currentUser.name);
            $('subtitle').textContent = 'Welcome, ' + currentUser.name + '.';
            toast('Account settings updated.');
            setView('Settings');
        } catch (error) {
            toast(error.message);
        }
    }

    function deactivateOwnAccount() {
        modal(`<h2>Deactivate your account</h2>
            <p class="notice">This signs you out and prevents future sign-in. Your claim history will be retained.
                ${role === 'client' || role === 'insurer'
                    ? 'Contact your broker to request reactivation by an administrator.'
                    : 'Contact a broker super admin to request reactivation.'}</p>
            <form onsubmit="confirmDeactivation(event)">
                <label class="field">Current password<input name="password" type="password" autocomplete="current-password" required></label>
                <label class="field"><input name="confirmed" type="checkbox" required> I understand this account will be deactivated.</label>
                <div class="actions"><button class="primary">Deactivate account</button>
                    <button type="button" class="secondary" onclick="closeModal()">Cancel</button></div>
            </form>`);
    }

    async function confirmDeactivation(event) {
        event.preventDefault();
        try {
            const result = await api('/settings/deactivate', {
                password: new FormData(event.currentTarget).get('password')
            });
            location.replace('/?deactivated=1');
        } catch (error) {
            toast(error.message);
        }
    }

    let adminAccounts = [];
    let adminInsurers = [];
    let adminPolicyCategories = [];

    async function adminPage() {
        $('app').innerHTML = `<section class="card"><div class="cardhead"><div><h2>Broker administration</h2>
            <p>Invite broker administrators and insurer contacts. Invitations expire after 24 hours.</p></div></div>
            <div class="empty">Loading account, insurer and policy category directories…</div></section>`;
        try {
            const [accounts, insurers, policyCategoryResult, unassigned] = await Promise.all([
                api('/admin/accounts'),
                api('/admin/insurers'),
                api('/admin/policy-categories'),
                api('/admin/unassigned-claims')
            ]);
            if (view !== 'Administration') return;
            adminAccounts = accounts.accounts;
            adminInsurers = insurers.insurers;
            adminPolicyCategories = policyCategoryResult.categories;
            companies = adminInsurers.filter(insurer => insurer.isActive).map(insurer => insurer.name);
            $('app').innerHTML = `<div class="detailgrid">
                <section class="card"><div class="cardhead"><div><h2>Register a team member</h2>
                    <p>They receive a one-time link to create their password.</p></div></div>
                    <form class="panel" id="managed-account-form">
                        <label class="field">Full name<input name="display_name" required maxlength="160"></label>
                        <label class="field">Username<input name="username" required maxlength="128"></label>
                        <label class="field">Email address<input name="email" type="email" required maxlength="254"></label>
                        <label class="field">Account type<select name="role" id="managed-role"><option value="broker">Broker administrator</option><option value="insurer">Insurer contact</option></select></label>
                        <label class="field" id="managed-insurer-field" hidden>Insurance company
                            <select name="insurer">${companies.map(name => `<option value="${esc(name)}">${esc(name)}</option>`).join('')}</select>
                        </label>
                        <button class="primary">Create account & send invitation</button>
                    </form>
                </section>
                <section class="card"><div class="cardhead"><div><h2>Insurance companies</h2>
                    <p>Only active companies can receive new claims.</p></div></div>
                    <form class="panel" id="insurer-form">
                        <label class="field">Company name<input name="name" required maxlength="80"></label>
                        <button class="primary">Add company</button>
                    </form>
                    <div class="panel">${adminInsurers.map(insurer => `<div class="doc">
                        <div><strong>${esc(insurer.name)}</strong><small>${insurer.isActive ? 'Active' : 'Inactive'}</small></div>
                        <button type="button" class="secondary" data-admin-action="toggle-insurer"
                            data-name="${esc(insurer.name)}" data-active="${insurer.isActive}">
                            ${insurer.isActive ? 'Deactivate' : 'Activate'}
                        </button></div>`).join('') || '<div class="empty">No insurers listed yet.</div>'}</div>
                </section>
                <section class="card"><div class="cardhead"><div><h2>Policy categories</h2>
                    <p>Active categories appear in new claim forms. Deactivation keeps existing claims unchanged.</p></div></div>
                    <form class="panel" id="policy-category-form">
                        <label class="field">Category name<input name="name" required maxlength="100"></label>
                        <button class="primary">Add policy category</button>
                    </form>
                    <div class="panel">${adminPolicyCategories.map(category => `<div class="doc">
                        <div><strong>${esc(category.name)}</strong><small>${category.isActive ? 'Active' : 'Inactive'}</small></div>
                        <button type="button" class="secondary" data-admin-action="toggle-policy-category"
                            data-name="${esc(category.name)}" data-active="${category.isActive}">
                            ${category.isActive ? 'Deactivate' : 'Activate'}
                        </button></div>`).join('') || '<div class="empty">No policy categories listed yet.</div>'}</div>
                </section>
            </div>
            <section class="card" style="margin-top:22px"><div class="cardhead"><div><h2>Managed accounts</h2>
                <p>Manage broker, insurer, and client account access. Claim history is retained when an account is deactivated.</p></div></div>
                <div class="tablewrap"><table><thead><tr><th>NAME</th><th>USERNAME</th><th>EMAIL</th><th>ROLE</th><th>STATUS</th><th></th></tr></thead>
                    <tbody>${adminAccounts.map(account => `<tr><td>${esc(account.displayName)}</td>
                        <td>${esc(account.username)}</td><td>${esc(account.email || '')}</td>
                        <td>${account.role === 'broker' ? 'Broker' : account.role === 'insurer' ? 'Insurer' : 'Client'}${account.isSuperAdmin ? ' · Super admin' : ''}${account.insurer ? ` · ${esc(account.insurer)}` : ''}</td>
                        <td>${account.isActive ? (account.setupPending ? 'Invitation pending' : 'Active') : 'Deactivated'}</td>
                        <td>${account.isActive && account.setupPending ? `<button type="button" class="link" data-admin-action="resend" data-username="${esc(account.username)}">Resend invitation</button>` : ''}
                        ${account.isActive && account.username !== currentUser.username ? `<button type="button" class="secondary" data-admin-action="deactivate" data-username="${esc(account.username)}">Deactivate</button>` : ''}
                        ${!account.isActive ? `<button type="button" class="secondary" data-admin-action="activate" data-username="${esc(account.username)}">Activate</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No managed accounts yet.</td></tr>'}</tbody>
                </table></div>
            </section>`;
            const queue = document.createElement('section');
            queue.className = 'card';
            queue.style.marginTop = '22px';
            queue.innerHTML = `<div class="cardhead"><div><h2>Unassigned claims</h2>
                <p>Assign a responsible broker. Existing claims remain here until assigned or claimed by a broker.</p></div></div>
                <div class="tablewrap"><table><thead><tr><th>CLAIM</th><th>CLIENT</th><th>INSURER</th><th>STATUS</th><th>ASSIGN BROKER</th></tr></thead>
                <tbody>${unassigned.claims.map(claim => `<tr><td>${esc(claim.id)}</td>
                    <td>${esc(claim.name || claim.clientUsername)}</td><td>${esc(claim.insurer)}</td>
                    <td>${esc(stages[claim.stage] || 'Unknown')}</td><td>
                    ${unassigned.brokers.length ? `<form data-claim-assignment="${esc(claim.id)}" class="assignment-form">
                        <select name="broker_username" required aria-label="Assign broker for ${esc(claim.id)}">
                            <option value="">Select broker</option>${unassigned.brokers.map(broker =>
                                `<option value="${esc(broker.username)}">${esc(broker.displayName)} (${esc(broker.username)})</option>`).join('')}
                        </select><button class="secondary">Assign</button></form>` : 'No active broker accounts'}
                    </td></tr>`).join('') || '<tr><td colspan="5" class="empty">No unassigned claims.</td></tr>'}</tbody></table></div>`;
            $('app').appendChild(queue);
            queue.querySelectorAll('[data-claim-assignment]').forEach(form => {
                form.onsubmit = async event => {
                    event.preventDefault();
                    const values = Object.fromEntries(new FormData(form));
                    try {
                        await api('/admin/claims/assign', {
                            claim_id: form.dataset.claimAssignment,
                            broker_username: values.broker_username
                        });
                        toast('Claim assigned to broker.');
                        await adminPage();
                    } catch (error) {
                        toast(error.message);
                        await adminPage();
                    }
                };
            });
            bindAdminForms();
        } catch (error) {
            if (view === 'Administration') {
                $('app').innerHTML = `<section class="card"><div class="cardhead"><h2>Administration unavailable</h2></div>
                    <div class="notice">${esc(error.message)}</div><div class="actions"><button class="secondary" onclick="adminPage()">Retry</button></div></section>`;
            }
        }
    }

    function bindAdminForms() {
        const roleSelect = $('managed-role');
        roleSelect.onchange = () => {
            $('managed-insurer-field').hidden = roleSelect.value !== 'insurer';
        };
        $('managed-account-form').onsubmit = async event => {
            event.preventDefault();
            const account = Object.fromEntries(new FormData(event.currentTarget));
            if (account.role !== 'insurer') delete account.insurer;
            try {
                await api('/admin/accounts', account);
                toast('Account created and invitation email sent.');
                await adminPage();
            } catch (error) {
                toast(error.message);
                await adminPage();
            }
        };
        $('insurer-form').onsubmit = async event => {
            event.preventDefault();
            const insurer = Object.fromEntries(new FormData(event.currentTarget));
            try {
                await api('/admin/insurers', insurer);
                toast('Insurance company added.');
                await adminPage();
            } catch (error) {
                toast(error.message);
            }
        };
        $('policy-category-form').onsubmit = async event => {
            event.preventDefault();
            const category = Object.fromEntries(new FormData(event.currentTarget));
            try {
                await api('/admin/policy-categories', category);
                toast('Policy category added.');
                await adminPage();
            } catch (error) {
                toast(error.message);
            }
        };
        document.querySelectorAll('[data-admin-action]').forEach(button => {
            button.onclick = async () => {
                const action = button.dataset.adminAction;
                try {
                    if (action === 'resend') {
                        await api('/admin/accounts/invite', {username: button.dataset.username});
                        toast('A new invitation email was sent.');
                    } else if (action === 'deactivate') {
                        if (!window.confirm('Deactivate this account? Claims and audit history will be retained.')) return;
                        await api('/admin/accounts/deactivate', {username: button.dataset.username});
                        toast('Account deactivated.');
                    } else if (action === 'activate') {
                        await api('/admin/accounts/activate', {username: button.dataset.username});
                        toast('Account activated. Resend the invitation if password setup is still pending.');
                    } else if (action === 'toggle-insurer') {
                        const active = button.dataset.active !== 'true';
                        await api('/admin/insurers', {name: button.dataset.name, is_active: active}, 'PATCH');
                        toast(active ? 'Insurance company activated.' : 'Insurance company deactivated.');
                    } else if (action === 'toggle-policy-category') {
                        const active = button.dataset.active !== 'true';
                        await api('/admin/policy-categories', {name: button.dataset.name, is_active: active}, 'PATCH');
                        toast(active ? 'Policy category activated.' : 'Policy category deactivated.');
                    }
                    await adminPage();
                } catch (error) {
                    toast(error.message);
                }
            };
        });
    }

function claimPath(id) {
    return '/claims/' + id;
}

const pendingClaimUpdates = new Set();

async function updateClaim(path, data, next = detail, method = 'POST') {
    const claimId = path.match(/\/claims\/([^/]+)/)?.[1];
    const updateKey = claimId || path;
    if (pendingClaimUpdates.has(updateKey)) return false;
    pendingClaimUpdates.add(updateKey);
    const modalElement = $('modal');
    const modalButtons = [...(modalElement?.querySelectorAll('button') || [])];
    const buttonStates = modalButtons.map(button => ({
        button,
        disabled: button.disabled,
        text: button.textContent,
    }));
    buttonStates.forEach(({button}) => { button.disabled = true; });
    const submitButton = buttonStates.find(({button}) => button.classList.contains('primary'));
    if (submitButton) submitButton.button.textContent = 'Submitting…';
    try {
        const claim = await api(path, data, method);
        claims = [claim, ...claims.filter(existing => existing.id !== claim.id)];
        render();
        next(claim.id);
        return true;
    } catch (error) {
        let refreshed = false;
        if (claimId) {
            try {
                const result = await api('/claims');
                const latest = result.claims.find(item => item.id === claimId);
                if (latest) {
                    claims = [latest, ...claims.filter(existing => existing.id !== latest.id)];
                    render();
                    next(latest.id);
                    refreshed = true;
                }
            } catch (refreshError) {
                console.error('Claim refresh after update failure failed:', refreshError);
            }
        }
        toast(refreshed
            ? `${error.message} The claim status has been refreshed.`
            : claimId
                ? `${error.message} Check the claim status before trying again.`
                : error.message);
        return false;
    } finally {
        buttonStates.forEach(({button, disabled, text}) => {
            if (!button.isConnected) return;
            button.disabled = disabled;
            button.textContent = text;
        });
        pendingClaimUpdates.delete(updateKey);
    }
}

function act(id, action, data = {}, next = detail) {
    if (!requireClaimOwnership(id)) return false;
    return updateClaim(claimPath(id) + '/actions/' + action, data, next);
}

function requireClaimOwnership(id) {
    if (role !== 'broker' || claims.find(claim => claim.id === id)?.assignedBroker) return true;
    toast('Take ownership of this claim before working on it or sending messages.');
    return false;
}

function takeClaim(id, next = detail) {
    if (role !== 'broker') return false;
    return updateClaim(`${claimPath(id)}/assignment`, {}, next);
}

function authorizeClientActions(id) {
    if (!requireClaimOwnership(id)) return false;
    modal(`<h2>Record client authorization</h2>
        <p class="notice">Confirm that the client authorized you to manage the remaining claim steps on their behalf. Your broker account will be recorded as the representative.</p>
        <form onsubmit="submitClientAuthorization(event,'${id}')">
            <label class="field"><input name="confirmed" type="checkbox" required>
                I confirm the client authorized me to complete the remaining client-side steps.</label>
            <button class="primary">Record authorization</button>
        </form>`);
}

function submitClientAuthorization(event, id) {
    event.preventDefault();
    const confirmed = new FormData(event.currentTarget).get('confirmed') === 'on';
    if (!confirmed) {
        toast('Confirm the client authorization before continuing.');
        return;
    }
    updateClaim(`${claimPath(id)}/client-authorization`, {confirmed}, detail);
}

const openClaimCreationModal = newClaim;
newClaim = function() {
    openClaimCreationModal();
    if (role !== 'broker') return;
    const form = $('modal').querySelector('form');
    const submitButton = form.querySelector('button.primary');
    submitButton.insertAdjacentHTML('beforebegin', `<label class="field">
        <input name="clientAuthorizationConfirmed" type="checkbox" required>
        I confirm the client authorized me to manage this claim and complete client-side steps when needed.
    </label>`);
};

function createClaim(event) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    data.amount = Number(data.amount);
    data.lossAdjusterInvolved = event.currentTarget.elements.lossAdjusterInvolved.checked;
    if (role === 'broker') {
        data.clientAuthorizationConfirmed =
            event.currentTarget.elements.clientAuthorizationConfirmed?.checked === true;
    }
    updateClaim('/claims', data);
}

exportCSV = function() {
    const csv = [
        ['Claim ID', 'Client', 'Policy ID', 'Insurer', 'Policy category', 'Policy name / description', 'Policy item identifier', 'Amount NGN', 'Status'],
        ...available().map(claim => [
            claim.id, claim.name, claim.policy, claim.insurer,
            claim.policyCategory || claim.type, claim.assetName || '',
            claim.assetIdentifier || '', claim.amount, stages[claim.stage]
        ])
    ].map(row => row.map(csvCell).join(',')).join('\r\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([csv], {type: 'text/csv'}));
    link.download = 'risk-analyst-broker-claims.csv';
    link.click();
    URL.revokeObjectURL(link.href);
    toast('Claims exported.');
};

const renderClaimRows = rows;
rows = function() {
    renderClaimRows();
    if (role !== 'broker' && role !== 'insurer') return;
    const rowsContainer = $('rows');
    if (!rowsContainer?.querySelectorAll) return;
    [...rowsContainer.querySelectorAll('tr')].forEach(row => {
        const claimId = row.getAttribute('onclick')?.match(/detail\('([^']+)'\)/)?.[1];
        const claim = claims.find(item => item.id === claimId);
        if (!claim || !row.cells[3]) return;
        const deadline = claim.settlementDeadline;
        const text = deadline
            ? `${deadline.label} · Due ${deadline.dueDate}`
            : claim.stage >= 2
                ? 'Deadline unavailable; check category and location'
                : 'Clock starts after completed documents are submitted';
        row.cells[3].insertAdjacentHTML('beforeend', `<small class="deadline-caption">${esc(text)}</small>`);
    });
};

function actions(c) {
    const id = c.id;
    const button = (label, handler) => `<button class="primary" onclick="${handler}">${label}</button>`;
    const action = (label, name) => button(label, `act('${id}','${name}')`);
    if (role === 'broker') {
        if (!c.assignedBroker) return button('Take ownership', `takeClaim('${id}')`);
        const brokerManaged = c.brokerManaged === true;
        const authorizationButton = !brokerManaged && c.stage < 8
            ? `<button type="button" class="secondary" onclick="authorizeClientActions('${id}')">Record client authorization</button>`
            : '';
        let stageActions = '';
        if (c.stage === 0) stageActions = button(
            'Verify policy & send sympathy message', `verifyClaim('${id}')`
        );
        if (c.stage === 1) stageActions = brokerManaged
            ? button('Submit completed documents for client', `submitDocuments('${id}',true)`)
            : '<span>Awaiting client document submission.</span>';
        if (c.stage === 2) stageActions = button('✧ Review with AI', `aiReview('${id}')`) +
            `<button type="button" class="secondary" onclick="manualReview('${id}')">Review manually</button>`;
        if (c.stage === 4) {
            if (!c.brokerAgreed) stageActions += button(
                'Approve settlement', `settlementApproval('${id}','broker_agree')`
            );
            if (!c.clientAgreed) stageActions += brokerManaged
                ? button('Approve settlement for client', `settlementApproval('${id}','client_agree',true)`)
                : '<span>Awaiting client settlement approval.</span>';
        }
        if (c.stage === 5 && !c.signed) stageActions = brokerManaged
            ? button('Sign voucher as authorized representative', `sign('${id}',true)`)
            : '<span>Awaiting client signature.</span>';
        if (c.stage === 5 && c.signed) stageActions = button(
            'Send EDV to insurer', `forwardVoucher('${id}')`
        );
        if (c.stage === 7 && !c.forwarded) stageActions = action('Forward EOP to client', 'forward');
        if (c.stage === 7 && c.forwarded && !c.clientConfirmed) stageActions = brokerManaged
            ? button('Confirm payment for client', `confirmPayment('${id}',true)`)
            : '<span>Awaiting client payment confirmation.</span>';
        if (c.stage === 7 && c.forwarded && c.clientConfirmed) stageActions = button(
            'Complete claim', `completeClaim('${id}')`
        );
        return stageActions + authorizationButton;
    }
    if (role === 'client') {
        if (c.stage === 1) return button('Submit completed documents', `submitDocuments('${id}')`);
        if (c.stage === 4 && !c.clientAgreed) return button(
            'Agree to settlement', `settlementApproval('${id}','client_agree')`
        );
        if (c.stage === 5 && !c.signed) return button('Review & sign voucher', `sign('${id}')`);
        if (c.stage === 7 && c.forwarded && !c.clientConfirmed) return button(
            'Review EOP & confirm amount', `confirmPayment('${id}')`
        );
    }
    if (role === 'insurer') {
        if (c.stage === 3) return button('Propose settlement', `proposal('${id}')`) +
            `<button class="secondary" onclick="requestInfo('${id}')">Request more information</button>`;
        if (c.stage === 4 && c.clientAgreed && c.brokerAgreed) return button(
            'Issue discharge voucher', `issueVoucher('${id}')`
        );
        if (c.stage === 6) return button('Record payment & send EOP', `paymentForm('${id}')`);
    }
    return c.stage === 8 ? '<span>Claim completed and archived.</span>' : '<span>Awaiting the next participant.</span>';
}

function verifyClaim(id) {
    const message = 'We are sorry to hear about your loss. Please upload photographs, an incident report, policy schedule and repair estimate.';
    modal(`<h2>Verify policy & send sympathy message</h2>
        <p class="notice">Review and edit the message before verifying the policy and sending it to the client.</p>
        <form onsubmit="submitPolicyVerification(event,'${id}')">
            <label class="field">Message to client<textarea name="message" required maxlength="5000">${esc(message)}</textarea></label>
            <button class="primary">Verify policy & send message</button>
        </form>`);
}

function submitPolicyVerification(event, id) {
    event.preventDefault();
    const message = new FormData(event.currentTarget).get('message');
    act(id, 'verify', {message});
}

function submitDocuments(id, onBehalf = false) {
    modal(`<h2>Submit completed documents</h2>
        <p class="notice">${onBehalf
            ? 'Confirm that the required documents are complete before submitting them on the client’s behalf. Your broker identity and action will be recorded.'
            : 'This confirms that all required supporting documents have been uploaded and starts the insurer settlement timeline.'}</p>
        <form onsubmit="confirmDocumentSubmission(event,'${id}')">
            <label class="field"><input type="checkbox" name="documentsComplete" required>
                ${onBehalf
                    ? 'I confirm all required documents are complete and submit them as the client’s authorized representative.'
                    : 'I confirm all required documents for this claim are complete.'}</label>
            <button class="primary">Submit documents for review</button>
        </form>`);
}

function confirmDocumentSubmission(event, id) {
    event.preventDefault();
    act(id, 'submit', {documentsComplete: true});
}

function settlementApproval(id, action, onBehalf = false) {
    const recipient = action === 'client_agree' ? 'your broker' : 'the insurer';
    const title = action === 'client_agree' ? 'Approve settlement proposal' : 'Approve settlement';
    modal(`<h2>${title}</h2>
        <p class="notice">${onBehalf
            ? 'You are recording the client’s settlement approval under the authorization on file. The broker will be identified as the actor.'
            : `Your message will be sent to ${recipient} with your settlement approval.`}</p>
        <form onsubmit="submitSettlementApproval(event,'${id}','${action}')">
            <label class="field">Message<textarea name="message" required maxlength="5000"
                placeholder="${onBehalf
                    ? 'Add a note explaining the client approval…'
                    : `Write a message to ${recipient}…`}"></textarea></label>
            <button class="primary">Approve & send message</button>
        </form>`);
}

function submitSettlementApproval(event, id, action) {
    event.preventDefault();
    const message = new FormData(event.currentTarget).get('message');
    act(id, action, {message});
}

function manualReview(id) {
    const claim = claims.find(c => c.id === id && c.stage === 2);
    if (role !== 'broker' || !claim || !requireClaimOwnership(id)) return;
    modal(`<h2>Manual claim report review</h2>
        <p class="notice">Review and edit the client’s report yourself. No AI request will be made.</p>
        <div class="panel">
            <h3>Client’s original report</h3><p>${esc(claim.loss)}</p>
        </div>
        <form onsubmit="approveManual(event,'${id}')">
            <label class="field">Reviewed report
                <textarea name="correction" maxlength="5000" rows="6" required>${esc(claim.loss)}</textarea>
            </label>
            <div class="actions">
                <button type="button" class="secondary" onclick="act('${id}','approve_original')">Approve original</button>
                <button type="submit" class="primary">Approve manual review</button>
                <button type="button" class="secondary" onclick="detail('${id}')">Back to claim</button>
            </div>
        </form>`);
}

function approveManual(event, id) {
    event.preventDefault();
    act(id, 'approve_manual', {correction: new FormData(event.currentTarget).get('correction')});
}

function aiReview(id) {
    const claim = claims.find(c => c.id === id && c.stage === 2);
    if (role !== 'broker' || !claim) return;
    if (!requireClaimOwnership(id)) return;
    const freeMode = aiReviewMode === 'free_test';
    modal(`<h2>Review claim report with Gemini</h2>
        <p class="notice">${freeMode
            ? 'Free/test mode sends this report and its policy, asset, and location context to Google. Use this mode only with synthetic test claims; do not send real, personal, or confidential claim data.'
            : 'This report and its policy, asset, and location context will be sent to Google Gemini for review. Review the provider terms and your organization’s data policy before proceeding.'}</p>
        <form onsubmit="confirmAiReview(event,'${id}')">
            <label class="field"><input name="confirmExternalReview" type="checkbox" required>
                ${freeMode
                    ? 'I confirm this is synthetic test data with no real client or confidential information.'
                    : 'I understand claim information will be sent to Google Gemini.'}</label>
            <div class="actions">
                <button class="primary">Continue with Gemini</button>
                <button type="button" class="secondary" onclick="detail('${id}')">Cancel</button>
            </div>
        </form>`);
}

function confirmAiReview(event, id) {
    event.preventDefault();
    const confirmed = new FormData(event.currentTarget).get('confirmExternalReview') === 'on';
    if (!confirmed) {
        toast('Confirm the data-sharing notice before continuing.');
        return;
    }
    runAiReview(id, aiReviewMode === 'free_test' && confirmed);
}

async function runAiReview(id, syntheticDataConfirmed = false) {
    const claim = claims.find(c => c.id === id && c.stage === 2);
    if (role !== 'broker' || !claim || !requireClaimOwnership(id)) return;
    if (aiReviewMode === 'free_test' && syntheticDataConfirmed !== true) {
        toast('Free Gemini mode is limited to synthetic test claims.');
        return;
    }
    const requestVersion = ++aiReviewRequestVersion;
    aiReviewPending = true;
    modal(`<h2>Review claim report wording</h2>
        <div class="ai-review-loading" role="status" aria-live="polite">
            <span class="ai-review-spinner" aria-hidden="true"></span>
            <div>
                <strong>AI is reviewing the report<span class="ai-review-dots" aria-hidden="true"><i></i><i></i><i></i></span></strong>
                <p>Preparing wording suggestions with Google Gemini.</p>
            </div>
        </div>
        <div class="actions">
            <button type="button" class="secondary" onclick="cancelAiReview('${id}')">Back to claim</button>
            <button type="button" class="secondary" onclick="cancelAiReview('${id}',true)">Review manually instead</button>
        </div>`);
    try {
            const review = await api(claimPath(id) + '/ai-review', {
                synthetic_data_confirmed: syntheticDataConfirmed
            });
        if (requestVersion !== aiReviewRequestVersion) return;
        aiReviewPending = false;
        const reviewNotes = review.review_notes.length
            ? `<ul>${review.review_notes.map(note => `<li>${esc(note)}</li>`).join('')}</ul>`
            : '<p>No additional review notes.</p>';
        const missingInformation = review.missing_information.length
            ? `<ul>${review.missing_information.map(item => `<li>${esc(item)}</li>`).join('')}</ul>`
            : '<p>No missing details identified by the AI.</p>';
        modal(`<h2>Review claim report wording</h2>
        <p class="notice">AI-generated with Google Gemini (${esc(review.model)}). Treat suggestions as drafting help, not a coverage or settlement decision. Verify every detail against the client’s report and evidence.</p>
        <form onsubmit="approveSuggested(event,'${id}')">
            <div class="detailgrid">
                <div class="panel"><h3>Client’s original report</h3><p>${esc(claim.loss)}</p></div>
                <label class="field">AI-refined report<textarea name="correction" maxlength="5000" rows="6" required>${esc(review.suggested_report)}</textarea></label>
            </div>
            <div class="detailgrid">
                <div class="panel"><h3>AI review notes</h3>${reviewNotes}</div>
                <div class="panel"><h3>Details to clarify</h3>${missingInformation}</div>
            </div>
            <div class="actions">
                <button type="button" class="secondary" onclick="act('${id}','approve_original')">Approve original</button>
                <button type="submit" class="primary">Approve refined report</button>
                <button type="button" class="secondary" onclick="detail('${id}')">Back</button>
            </div>
        </form>`);
    } catch (error) {
        if (requestVersion !== aiReviewRequestVersion) return;
        aiReviewPending = false;
        modal(`<h2>AI review unavailable</h2>
            <p class="notice" role="alert">${esc(error.message)} Gemini did not return a revised report.</p>
            <div class="panel">
                <h3>Original claim report</h3><p>${esc(claim.loss)}</p>
            </div>
            <div class="actions">
                <button type="button" class="primary" onclick="act('${id}','approve_original')">Approve original</button>
                <button type="button" class="secondary" onclick="manualReview('${id}')">Review manually</button>
                <button type="button" class="secondary" onclick="aiReview('${id}')">Try again</button>
                <button type="button" class="secondary" onclick="detail('${id}')">Back to claim</button>
            </div>`);
    }
}

function cancelAiReview(id, openManual = false) {
    if (aiReviewPending) {
        aiReviewRequestVersion += 1;
        aiReviewPending = false;
    }
    if (openManual) manualReview(id);
    else detail(id);
}

function approveSuggested(event, id) {
    event.preventDefault();
    act(id, 'approve_suggested', {correction: new FormData(event.currentTarget).get('correction')});
}

function proposal(id) {
    const c = available().find(claim => claim.id === id);
    const defaultMessage = `Proposed settlement: ${money(c.amount)}.`;
    modal(`<h2>Propose a settlement</h2><p class="notice">Enter the offer details. Attach a file if your settlement proposal is a document.</p>
        <form onsubmit="submitProposal(event,'${id}')">
        <label class="field">Settlement amount (₦)<input name="amount" type="number" min="1" required value="${c.amount}" oninput="updateProposalMessage(this.form)"></label>
        <label class="field">Assessment note<textarea name="note" maxlength="5000" required oninput="updateProposalMessage(this.form)"></textarea></label>
        <label class="field">Message to client and broker<textarea name="message" required maxlength="5000"
            oninput="this.dataset.userEdited = 'true'">${esc(defaultMessage)}</textarea></label>
        <label class="field">Settlement proposal document (optional)
            <input name="attachment" type="file" accept=".pdf,.doc,.docx,.xls,.xlsx,.png,.jpg,.jpeg"></label>
        <button class="primary">Send for client & broker agreement</button></form>`);
}

function updateProposalMessage(form) {
    const message = form.elements.message;
    if (message.dataset.userEdited === 'true') return;
    const amount = Number(form.elements.amount.value);
    const note = form.elements.note.value.trim();
    message.value = `Proposed settlement: ${money(amount)}.${note ? ` ${note}` : ''}`;
}

function submitProposal(event, id) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    data.set('amount', String(Number(data.get('amount'))));
    if (!data.get('attachment').name) data.delete('attachment');
    act(id, 'propose', data);
}

function issueVoucher(id) {
    modal(`<h2>Issue discharge voucher</h2>
        <p class="notice">Upload the insurer's discharge voucher and include a message for the client and broker. A file is optional if the voucher is handled separately.</p>
        <form onsubmit="submitVoucher(event,'${id}')">
            <label class="field">Discharge voucher (optional)
                <input name="attachment" type="file" accept=".pdf,.doc,.docx,.png,.jpg,.jpeg" /></label>
            <label class="field">Message to client and broker<textarea name="message" required maxlength="5000"
                placeholder="Add instructions or context for the voucher…"></textarea></label>
            <button class="primary">Issue voucher & send message</button>
        </form>`);
}

function submitVoucher(event, id) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (!data.get('attachment').name) data.delete('attachment');
    act(id, 'issue', data);
}

function paymentForm(id) {
    const c = available().find(claim => claim.id === id);
    modal(`<h2>Record payment evidence</h2><p class="notice">Record a payment processed outside the app.</p>
        <form onsubmit="recordPayment(event,'${id}')">
        <label class="field">Amount paid (₦)<input name="amount_paid" type="number" min="1" required value="${c.amount}"></label>
        <label class="field">Transaction reference<input name="reference" required maxlength="160"></label>
        <label class="field">Payment date<input name="date" type="date" required></label>
        <label class="field">Evidence of payment (EOP)<input name="evidence" type="file" accept=".pdf,.doc,.docx,.png,.jpg,.jpeg" required></label>
        <button class="primary">Send payment evidence to broker</button></form>`);
}

function recordPayment(event, id) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (!data.get('evidence').name) data.delete('evidence');
    updateClaim(claimPath(id) + '/payment', data);
}

function sign(id, onBehalf = false) {
    const claim = available().find(item => item.id === id);
    const voucher = claim?.voucherIndex != null
        ? `<button type="button" class="secondary" onclick="documentView('${id}',${claim.voucherIndex})">View / download insurer's voucher</button>`
        : '<p class="notice">No voucher file was attached. Review the settlement details before signing.</p>';
    const signerName = onBehalf ? esc(currentUser.name) : '';
    modal(`<h2>${onBehalf ? 'Sign as authorized representative' : 'Sign discharge voucher'}</h2>
        <p class="notice">${onBehalf
            ? 'The signed voucher will identify you, the assigned broker, as the client’s authorized representative. The client will be notified.'
            : `Record your acknowledgement, message your broker, and upload the signed voucher${claim?.voucherIndex != null ? ' returned by the insurer' : ' if available'}.`}</p>
        ${voucher}
        <form onsubmit="submitSignature(event,'${id}')">
        <label class="field">${onBehalf ? 'Authorized representative' : 'Full name'}<input name="signature" required maxlength="160" value="${signerName}" ${onBehalf ? 'readonly' : ''}></label>
        <label class="field">${onBehalf ? 'Note for the claim record' : 'Message to broker'}<textarea name="message" required maxlength="5000"
            placeholder="${onBehalf ? 'Add a note about signing as the client’s representative…' : 'Add a note for your broker…'}"></textarea></label>
        <label class="field">Signed discharge voucher ${claim?.voucherIndex != null ? '(required)' : '(optional)'}
            <input name="attachment" type="file" accept=".pdf,.doc,.docx,.png,.jpg,.jpeg" ${claim?.voucherIndex != null ? 'required' : ''}></label>
        <label><input name="accepted" type="checkbox" value="true" required>
            ${onBehalf
                ? 'I reviewed and agree to the settlement as the client’s authorized representative.'
                : 'I reviewed and agree to the settlement.'}</label>
        <div class="actions"><button class="primary">Sign & return to broker</button></div></form>`);
}

function submitSignature(event, id) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (!data.get('attachment').name) data.delete('attachment');
    act(id, 'sign', data);
}

function forwardVoucher(id) {
    modal(`<h2>Send executed discharge voucher</h2>
        <p class="notice">Your message will be sent to the insurer with the signed voucher.</p>
        <form onsubmit="submitForwardVoucher(event,'${id}')">
            <label class="field">Message to insurer<textarea name="message" required maxlength="5000"
                placeholder="Add a note for the insurer…"></textarea></label>
            <button class="primary">Send EDV & message to insurer</button>
        </form>`);
}

function submitForwardVoucher(event, id) {
    event.preventDefault();
    const message = new FormData(event.currentTarget).get('message');
    act(id, 'send_voucher', {message});
}

function confirmPayment(id, onBehalf = false) {
    const claim = available().find(item => item.id === id);
    const evidence = claim?.eopIndex != null
        ? `<button type="button" class="secondary" onclick="documentView('${id}',${claim.eopIndex})">View / download EOP</button>`
        : '<p class="notice">Evidence of payment is unavailable. Contact your broker.</p>';
    modal(`<h2>${onBehalf ? 'Confirm payment for the client' : 'Review evidence of payment'}</h2>
        <div class="notice">Amount recorded by insurer: <strong>${money(claim.payment.amount)}</strong><br>
            Reference: ${esc(claim.payment.reference)}<br>Payment date: ${esc(claim.payment.date)}</div>
        ${evidence}<form onsubmit="confirmPaymentReceipt(event,'${id}')">
            <label class="field"><input type="checkbox" name="confirm" required>
                ${onBehalf
                    ? 'I confirm the client received the payment amount shown. This action will be recorded under my broker account.'
                    : 'I reviewed the EOP and confirm the amount shown matches the payment I received.'}</label>
            <button class="primary">Confirm payment for broker review</button>
        </form>`);
}

function confirmPaymentReceipt(event, id) {
    event.preventDefault();
    act(id, 'confirm');
}

function completeClaim(id) {
    const claim = available().find(item => item.id === id);
    const confirmation = claim?.clientConfirmedByRole === 'broker'
        ? 'The broker confirmed payment receipt as the client’s authorized representative. Mark this claim complete?'
        : 'The client confirmed payment. Mark this claim complete?';
    if (!window.confirm(confirmation)) return;
    act(id, 'complete');
}

function requestInfo(id) {
    modal(`<h2>Request additional information</h2>
        <form onsubmit="submitInfo(event,'${id}')">
        <label class="field">Message to broker<textarea name="message" required maxlength="5000">Additional requirements: Please provide the following information: </textarea></label>
        <button class="primary">Send request to broker</button></form>`);
}

function submitInfo(event, id) {
    event.preventDefault();
    act(id, 'request_info', Object.fromEntries(new FormData(event.currentTarget)), conversation);
}

function sendMessage(event, id) {
    event.preventDefault();
    if (!requireClaimOwnership(id)) return;
    const text = $('message').value.trim();
    const documentIndex = $('message-document').value;
    if (voiceRecorder?.state === 'recording') {
        toast('Stop the recording before sending your message.');
        return;
    }
    if (!text && !voiceRecording) {
        toast('Write a message or record a voice message first.');
        return;
    }
    if (voiceRecording && voiceRecordingClaimId !== id) {
        toast('This recording belongs to another claim. Record it again here.');
        return;
    }
    if (voiceRecording && documentIndex) {
        toast('Attach either a voice recording or an existing document, not both.');
        return;
    }
    const data = new FormData();
    data.set('text', text);
    data.set('recipient', $('recipient').value);
    if (documentIndex) data.set('documentIndex', documentIndex);
    if (voiceRecording) {
        const extension = voiceRecordingType === 'audio/ogg' ? 'ogg'
            : voiceRecordingType === 'audio/mp4' ? 'mp4'
                : voiceRecordingType === 'audio/wav' ? 'wav' : 'webm';
        data.set('voiceMessage', 'true');
        data.set('attachment', voiceRecording, `voice-message.${extension}`);
    }
    act(id, 'message', data, conversation);
}

function setVoiceStatus(message, isError = false) {
    const status = $('voice-status');
    status.textContent = message;
    status.classList.toggle('voice-status--error', isError);
    status.hidden = !message;
}

async function startVoiceRecording(claimId) {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        setVoiceStatus('Voice recording is not supported by this browser or connection.', true);
        return;
    }
    const recordButton = $('voice-record-button');
    recordButton.disabled = true;
    setVoiceStatus('Requesting microphone access…');
    try {
        voiceStream = await navigator.mediaDevices.getUserMedia({audio: true});
        const supportedTypes = [
            'audio/webm;codecs=opus', 'audio/webm',
            'audio/ogg;codecs=opus', 'audio/ogg',
            'audio/mp4', 'audio/wav',
        ];
        const mimeType = supportedTypes.find(type => MediaRecorder.isTypeSupported?.(type));
        voiceRecorder = mimeType
            ? new MediaRecorder(voiceStream, {mimeType})
            : new MediaRecorder(voiceStream);
        voiceChunks = [];
        voiceRecordingClaimId = claimId;
        voiceRecorder.ondataavailable = event => {
            if (event.data.size) voiceChunks.push(event.data);
        };
        voiceRecorder.onerror = () => {
            discardVoiceRecording();
            setVoiceStatus('Recording failed. Check microphone access and try again.', true);
        };
        voiceRecorder.onstop = () => {
            voiceStream?.getTracks().forEach(track => track.stop());
            voiceStream = null;
            const recorder = voiceRecorder;
            voiceRecorder = null;
            if (discardVoiceOnStop) {
                discardVoiceOnStop = false;
                voiceChunks = [];
                return;
            }
            const type = (recorder?.mimeType || voiceChunks[0]?.type || 'audio/webm')
                .split(';', 1)[0].toLowerCase();
            const recording = new Blob(voiceChunks, {type});
            voiceChunks = [];
            if (!recording.size) {
                $('voice-record-button').hidden = false;
                $('voice-record-button').disabled = false;
                $('voice-stop-button').hidden = true;
                voiceRecordingClaimId = null;
                setVoiceStatus('No audio was captured. Please record again.', true);
                return;
            }
            if (recording.size > 15 * 1024 * 1024) {
                voiceRecording = null;
                voiceRecordingClaimId = null;
                setVoiceStatus('Recording exceeds the 15 MB upload limit. Record a shorter message.', true);
                $('voice-record-button').hidden = false;
                $('voice-record-button').disabled = false;
                $('voice-stop-button').hidden = true;
                return;
            }
            voiceRecording = recording;
            voiceRecordingType = type;
            voiceRecordingUrl = URL.createObjectURL(recording);
            $('voice-preview').src = voiceRecordingUrl;
            $('voice-preview').hidden = false;
            $('voice-discard-button').hidden = false;
            $('voice-record-button').hidden = true;
            $('voice-stop-button').hidden = true;
            setVoiceStatus('Recording ready. Preview it, then send your message.');
        };
        voiceRecorder.start(1000);
        recordButton.hidden = true;
        $('voice-stop-button').hidden = false;
        setVoiceStatus('Recording… Select Stop when you are finished.');
        voiceRecordingTimer = setTimeout(() => stopVoiceRecording(), 120000);
    } catch (error) {
        voiceStream?.getTracks().forEach(track => track.stop());
        voiceStream = null;
        recordButton.disabled = false;
        setVoiceStatus(error.name === 'NotAllowedError'
            ? 'Microphone access was denied. Allow microphone access in your browser and try again.'
            : error.message.includes('compatible audio format')
                ? error.message
                : 'Could not start recording. Check that a microphone is available.', true);
    }
}

function stopVoiceRecording() {
    clearTimeout(voiceRecordingTimer);
    voiceRecordingTimer = null;
    if (voiceRecorder?.state === 'recording') {
        voiceRecorder.stop();
        $('voice-stop-button').hidden = true;
        setVoiceStatus('Preparing your recording…');
    }
}

function discardVoiceRecording() {
    clearTimeout(voiceRecordingTimer);
    voiceRecordingTimer = null;
    if (voiceRecorder) {
        discardVoiceOnStop = true;
        if (voiceRecorder.state === 'recording') voiceRecorder.stop();
        else voiceStream?.getTracks().forEach(track => track.stop());
    } else {
        voiceStream?.getTracks().forEach(track => track.stop());
        voiceStream = null;
    }
    voiceChunks = [];
    voiceRecording = null;
    voiceRecordingType = '';
    voiceRecordingClaimId = null;
    if (voiceRecordingUrl) URL.revokeObjectURL(voiceRecordingUrl);
    voiceRecordingUrl = null;
    const preview = $('voice-preview');
    if (preview) {
        preview.pause?.();
        preview.removeAttribute?.('src');
        preview.hidden = true;
    }
    if ($('voice-record-button')) {
        $('voice-record-button').hidden = false;
        $('voice-record-button').disabled = false;
    }
    if ($('voice-stop-button')) $('voice-stop-button').hidden = true;
    if ($('voice-discard-button')) $('voice-discard-button').hidden = true;
    if ($('voice-status')) setVoiceStatus('');
}

async function upload(id, files) {
    if (!requireClaimOwnership(id)) return;
    for (const file of Array.from(files)) {
        const data = new FormData();
        data.append('file', file);
        if (!await updateClaim(claimPath(id) + '/files', data)) break;
    }
}

function documentView(id, index) {
    const claim = available().find(c => c.id === id);
    if (!claim || !claim.docs[index]) return;
    const report = index === claim.reportIndex;
    const contents = report ? `<p>${esc(claim.review.approved)}</p>` : '';
    const url = `${apiBase + claimPath(id)}/files/${index}`;
    const uploaded = claim.uploaded?.[index];
    const preview = uploaded && /\.(png|jpe?g|gif|pdf)$/i.test(claim.docs[index])
        ? `<a class="secondary" href="${url}?preview=true" target="_blank" rel="noopener">Open preview</a>` : '';
    const link = report || uploaded
        ? `<div class="actions">${preview}<a class="secondary" href="${url}" download>Download</a></div>`
        : '<p>This document is a workflow record.</p>';
    modal(`<h2>${esc(claim.docs[index])}</h2><div class="panel">${contents}${link}</div>
        <div class="actions"><button class="secondary" onclick="detail('${id}')">Back to claim</button></div>`);
}

const renderDetail = detail;
detail = function(id) {
    const c = available().find(claim => claim.id === id);
    if (!c) return;
    renderDetail(id);
    const panel = document.createElement('div');
    panel.className = 'notice';
    panel.innerHTML = `<b>Policy category</b><br>${esc(c.policyCategory || c.type)}<br>` +
        `<b>Policy name / description</b><br>${esc(c.assetName)}<br>` +
        `<b>Policy item identifier</b><br>${esc(c.assetIdentifier)}` +
        `<p><b>Responsible broker</b><br>${esc(c.assignedBrokerName || c.assignedBroker || 'Unassigned')}</p>` +
        `<p><b>Claim category</b><br>${esc(c.claimCategory || 'Not recorded')} · ${esc(c.location || 'Location unavailable')}` +
        (c.claimCategory === 'non_motor' && c.lossAdjusterInvolved ? ' · Loss adjuster involved' : '') + '</p>' +
        (role === 'broker' || role === 'client'
            ? `<p><b>Broker authorization</b><br>${c.brokerManaged
                ? `Authorized broker: ${esc(c.brokerRepresentation?.brokerName || c.assignedBrokerName || c.assignedBroker || 'Assigned broker')}` +
                  (c.brokerRepresentation?.authorizedAt ? `<br>Recorded: ${esc(c.brokerRepresentation.authorizedAt)}` : '')
                : 'No authorization recorded for the responsible broker.'}</p>` : '') +
        (role === 'broker' && c.brokerClientActions?.length
            ? `<p><b>Actions completed on the client’s behalf</b><br>${c.brokerClientActions.map(entry =>
                `${esc(entry.action.replace(/_/g, ' '))} · ${esc(entry.brokerName)} · ${esc(entry.performedAt)}`
            ).join('<br>')}</p>` : '') +
        (role !== 'client' ? `<p><b>Settlement offer timeline</b><br>${esc(c.settlementDeadline?.label ||
            (c.stage >= 2 ? 'Deadline unavailable; check category and location' : 'Starts after completed documents are submitted'))}` +
            (c.settlementDeadline ? ` · Due ${esc(c.settlementDeadline.dueDate)}` : '') + '</p>' : '') +
        (c.settlementNote ? `<p><b>Settlement proposal</b><br>${esc(c.settlementNote)}<br>Client: ${c.clientAgreed ? 'Agreed' : 'Pending'} · Broker: ${c.brokerAgreed ? 'Agreed' : 'Pending'}</p>` : '') +
        (c.payment ? `<p><b>Payment record</b><br>${money(c.payment.amount)} · ${esc(c.payment.reference)} · ${esc(c.payment.date)}</p>` : '');
    $('modal').appendChild(panel);
};

const openModal = modal;
const hideModal = closeModal;
let previousFocus;
modal = function(html) {
    if ($('overlay').style.display !== 'grid') previousFocus = document.activeElement;
    activeConversationId = null;
    openModal(html);
    $('modal').querySelector('textarea, input:not([type="file"]), button')?.focus();
};
closeModal = function() {
    if (aiReviewPending) {
        aiReviewRequestVersion += 1;
        aiReviewPending = false;
    }
    discardVoiceRecording();
    activeConversationId = null;
    hideModal();
    previousFocus?.focus?.();
};
document.addEventListener('keydown', event => {
    if (event.key !== 'Tab' || $('overlay').style.display !== 'grid') return;
    const fields = [...$('modal').querySelectorAll('button, input, textarea, select, a[href]')].filter(element => !element.disabled);
    if (!fields.length) return;
    const first = fields[0], last = fields.at(-1);
    if (event.shiftKey && document.activeElement === first) {
        last.focus();
        event.preventDefault();
    } else if (!event.shiftKey && document.activeElement === last) {
        first.focus();
        event.preventDefault();
    }
});

loadWorkspace();
