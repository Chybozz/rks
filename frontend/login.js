const themeToggle = document.getElementById('theme-toggle');
function setAuthTheme(theme, persist = false) {
    const selectedTheme = theme === 'dark' ? 'dark' : 'light';
    document.body.dataset.theme = selectedTheme;
    themeToggle.textContent = selectedTheme === 'dark' ? 'Light mode' : 'Dark mode';
    themeToggle.setAttribute('aria-pressed', String(selectedTheme === 'dark'));
    if (persist) localStorage.setItem('rka-theme', selectedTheme);
}

setAuthTheme(localStorage.getItem('rka-theme'));
themeToggle.addEventListener('click', () => {
    setAuthTheme(document.body.dataset.theme === 'dark' ? 'light' : 'dark', true);
});

const form = document.getElementById('login');
const registeredMessage = document.getElementById('login-success');
const deactivatedMessage = document.getElementById('login-deactivated');
if (registeredMessage && new URLSearchParams(location.search || '').has('registered')) {
    registeredMessage.hidden = false;
}
if (deactivatedMessage && new URLSearchParams(location.search || '').has('deactivated')) {
    deactivatedMessage.hidden = false;
}

form?.addEventListener('submit', async event => {
    event.preventDefault();
    const error = document.getElementById('login-error');
    const button = form.querySelector('button');
    error.textContent = '';
    button.disabled = true;
    try {
        const response = await fetch('/api/login', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', 'X-RKA-Request': '1'},
            body: JSON.stringify(Object.fromEntries(new FormData(form)))
        });
        if (response.ok) {
            const result = await response.json();
            location.replace('/' + result.portal);
            return;
        }
        const result = await response.json();
        error.textContent = typeof result.detail === 'string' ? result.detail : 'Check your credentials and try again.';
    } catch {
        error.textContent = 'Unable to connect. Try again.';
    } finally {
        button.disabled = false;
    }
});

const registerForm = document.getElementById('register');
registerForm?.addEventListener('submit', async event => {
    event.preventDefault();
    const error = document.getElementById('register-error');
    const button = registerForm.querySelector('button');
    const values = Object.fromEntries(new FormData(registerForm));
    error.textContent = '';
    if (values.password !== values.confirmPassword) {
        error.textContent = 'Passwords do not match.';
        return;
    }
    delete values.confirmPassword;
    button.disabled = true;
    try {
        const response = await fetch('/api/client/register', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', 'X-RKA-Request': '1'},
            body: JSON.stringify(values)
        });
        if (response.ok) {
            location.replace('/?registered=1');
            return;
        }
        const result = await response.json();
        error.textContent = typeof result.detail === 'string' ? result.detail : 'Check your details and try again.';
    } catch {
        error.textContent = 'Unable to connect. Try again.';
    } finally {
        button.disabled = false;
    }
});

const invitationForm = document.getElementById('invitation-form');
invitationForm?.addEventListener('submit', async event => {
    event.preventDefault();
    const error = document.getElementById('invitation-error');
    const button = invitationForm.querySelector('button');
    const values = Object.fromEntries(new FormData(invitationForm));
    error.textContent = '';
    if (values.password !== values.confirmPassword) {
        error.textContent = 'Passwords do not match.';
        return;
    }
    delete values.confirmPassword;
    button.disabled = true;
    try {
        const response = await fetch('/api/invitations/complete', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', 'X-RKA-Request': '1'},
            body: JSON.stringify(values)
        });
        if (response.ok) {
            location.replace('/?registered=1');
            return;
        }
        const result = await response.json();
        error.textContent = typeof result.detail === 'string' ? result.detail : 'This setup link is no longer valid.';
    } catch {
        error.textContent = 'Unable to connect. Try again.';
    } finally {
        button.disabled = false;
    }
});
