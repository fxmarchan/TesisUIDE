// Use same origin as the page so frontend and backend work when served together
const API = window.location.origin;

async function login(event) {
  if (event) event.preventDefault();
  const username = document.getElementById('username').value;
  const password = document.getElementById('password').value;
  try {
    const res = await fetch(`${API}/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    if (!res.ok) {
      const err = await res.json().catch(()=>({ error: 'Error de login' }));
      if (res.status === 401) {
        alert(err.error || 'Credenciales inválidas');
      } else {
        alert(err.error || 'Error de login');
      }
      return false;
    }
    const data = await res.json();
    saveSession(data.token, data.user);
    redirectByRole(data.user.role);
  } catch (err) {
    console.error(err);
    alert('No se pudo conectar al backend');
  }
  return false;
}

// Password visibility toggle: swaps input type and updates icon
function setupPasswordToggle() {
  const pwd = document.getElementById('password');
  const btn = document.getElementById('togglePassword');
  const eye = document.getElementById('eyeIcon');
  if (!pwd || !btn || !eye) return;
  function setOpen(open) {
    if (open) {
      pwd.type = 'text';
      eye.classList.remove('bi-eye');
      eye.classList.add('bi-eye-slash');
      btn.setAttribute('aria-label','Ocultar contraseña');
    } else {
      pwd.type = 'password';
      eye.classList.remove('bi-eye-slash');
      eye.classList.add('bi-eye');
      btn.setAttribute('aria-label','Mostrar contraseña');
    }
  }
  // initialize closed
  setOpen(false);
  btn.addEventListener('click', () => setOpen(pwd.type === 'password'));
}

function saveSession(token, user) {
  localStorage.setItem('fraudops_session', JSON.stringify({ token, user }));
}

function getSession() {
  try { return JSON.parse(localStorage.getItem('fraudops_session')); } catch (e) { return null; }
}

function clearSession() {
  localStorage.removeItem('fraudops_session');
}

function redirectByRole(role) {
  const map = { 'ADMIN': 'modules/admin/index.html', 'ANALYST': 'modules/analyst/index.html', 'SUPERVISOR': 'modules/supervisor/index.html', 'VIEWER': 'modules/viewer/view_reports.html' };
  const path = map[role] || 'index.html';
  window.location.href = path;
}

function requireAuth(expectedRole) {
  const session = getSession();
  if (!session || !session.token) {
    // Not authenticated: redirect to login
    window.location.href = '/index.html';
    return false;
  }
  if (expectedRole && session.user && session.user.role !== expectedRole) {
    // Redirect to a friendly unauthorized page
    window.location.href = '/unauthorized.html';
    return false;
  }
  return true;
}

// Initialize UI helpers on pages
document.addEventListener('DOMContentLoaded', () => {
  try { setupPasswordToggle(); } catch (e) { /* ignore if not present */ }
});

// Sidebar toggle for small screens: insert a button before the sidebar and wire open/close
function setupSidebarToggle() {
  const sidebar = document.querySelector('.sidebar');
  if (!sidebar) return;
  // create toggle button visible on small screens
  const btn = document.createElement('button');
  btn.className = 'btn btn-outline-secondary sidebar-toggle';
  btn.type = 'button';
  btn.innerText = 'Menu';
  btn.style.display = 'none';
  // place before sidebar
  sidebar.parentNode.insertBefore(btn, sidebar);
  function updateVisibility() {
    const small = window.innerWidth <= 768;
    btn.style.display = small ? 'inline-flex' : 'none';
    if (!small) sidebar.classList.add('open'); else sidebar.classList.remove('open');
  }
  btn.addEventListener('click', () => sidebar.classList.toggle('open'));
  window.addEventListener('resize', updateVisibility);
  updateVisibility();
}

document.addEventListener('DOMContentLoaded', () => {
  try { setupSidebarToggle(); } catch (e) { /* ignore */ }
});

function logout() {
  clearSession();
  window.location.href = '/index.html';
}

// helper to call protected API
async function apiGet(path) {
  const s = getSession();
  const headers = { 'Content-Type': 'application/json' };
  if (s && s.token) headers['Authorization'] = 'Bearer ' + s.token;
  const res = await fetch(API + path, { headers });
  if (!res.ok) throw new Error('API error ' + res.status);
  return res.json();
}

async function apiPost(path, body) {
  const s = getSession();
  const headers = { 'Content-Type': 'application/json' };
  if (s && s.token) headers['Authorization'] = 'Bearer ' + s.token;
  const res = await fetch(API + path, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) {
    const err = await res.json().catch(()=>({ error: 'API error' }));
    throw new Error(err.error || ('API error ' + res.status));
  }
  return res.json();
}

async function apiPut(path, body) {
  const s = getSession();
  const headers = { 'Content-Type': 'application/json' };
  if (s && s.token) headers['Authorization'] = 'Bearer ' + s.token;
  const res = await fetch(API + path, { method: 'PUT', headers, body: JSON.stringify(body) });
  if (!res.ok) {
    const err = await res.json().catch(()=>({ error: 'API error' }));
    throw new Error(err.error || ('API error ' + res.status));
  }
  return res.json();
}

async function apiDelete(path) {
  const s = getSession();
  const headers = { 'Content-Type': 'application/json' };
  if (s && s.token) headers['Authorization'] = 'Bearer ' + s.token;
  const res = await fetch(API + path, { method: 'DELETE', headers });
  if (!res.ok) {
    const err = await res.json().catch(()=>({ error: 'API error' }));
    throw new Error(err.error || ('API error ' + res.status));
  }
  return res.json();
}
