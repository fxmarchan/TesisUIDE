// Gestión de asignación de modelos a supervisores (persistente en SQLite vía backend)

const MODEL_CATALOG_FALLBACK = [
  { key: 'random_forest', label: 'Random Forest' },
  { key: 'xgboost', label: 'XGBoost' },
  { key: 'neural_networks', label: 'Redes Neuronales' },
  { key: 'decision_tree', label: 'Árboles de Decisión' }
];

let supervisors = [];
let modelCatalog = MODEL_CATALOG_FALLBACK;
const supervisorModels = new Map(); // supervisorId -> modelKeys[]
let activeSupervisorId = null;

function escapeHtml(str){
  return String(str)
    .replace(/&/g,'&amp;')
    .replace(/"/g,'&quot;')
    .replace(/'/g,"&#39;")
    .replace(/</g,'&lt;')
    .replace(/>/g,'&gt;');
}

function setMsg(html, kind) {
  const el = document.getElementById('modelAssignmentMsg');
  if (!el) return;
  if (!html) { el.innerHTML = ''; return; }
  const cls = kind === 'error' ? 'text-danger' : (kind === 'success' ? 'text-success' : 'text-muted');
  el.innerHTML = `<div class="${cls}">${html}</div>`;
}

function modelLabels(keys) {
  const map = new Map(modelCatalog.map(m => [m.key, m.label]));
  return (keys || []).map(k => map.get(k) || k);
}

function renderTable() {
  const container = document.getElementById('supervisoresModelosCrud');
  if (!container) return;

  if (!supervisors || supervisors.length === 0) {
    container.innerHTML = '<div class="text-muted">No hay supervisores.</div>';
    return;
  }

  const rows = supervisors.map(s => {
    const keys = supervisorModels.get(s.id) || [];
    const labels = modelLabels(keys);
    const authorized = labels.length
      ? escapeHtml(labels.join(', '))
      : '<span class="text-muted">Ninguno</span>';
    const displayName = escapeHtml(s.name || s.username || ('#' + s.id));
    return `
      <tr>
        <td>${s.id}</td>
        <td>${displayName}</td>
        <td>${authorized}</td>
        <td>
          <button class="btn btn-sm btn-outline-primary" onclick="window.openSupervisorModels && window.openSupervisorModels(${s.id})">Editar</button>
        </td>
      </tr>`;
  }).join('');

  container.innerHTML = `
    <div class="table-responsive">
      <table class="table table-sm table-striped mb-0">
        <thead>
          <tr>
            <th>#</th>
            <th>Supervisor</th>
            <th>Modelos autorizados</th>
            <th>Acciones</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

async function loadSupervisorsAndAssignments() {
  setMsg('Cargando supervisores...', 'info');
  const data = await apiGet('/admin/supervisors');
  supervisors = (data && data.supervisors) ? data.supervisors : [];
  modelCatalog = (data && data.modelCatalog && Array.isArray(data.modelCatalog) && data.modelCatalog.length)
    ? data.modelCatalog
    : MODEL_CATALOG_FALLBACK;

  // Load assignments per supervisor
  supervisorModels.clear();
  await Promise.all(supervisors.map(async (s) => {
    try {
      const res = await apiGet(`/admin/supervisors/${s.id}/models`);
      supervisorModels.set(s.id, (res && res.modelKeys) ? res.modelKeys : []);
    } catch (e) {
      supervisorModels.set(s.id, []);
    }
  }));

  setMsg('', 'info');
  renderTable();
}

function buildModalBody(preselectedKeys) {
  const selected = new Set(preselectedKeys || []);
  const items = modelCatalog.map(m => {
    const id = `model_${m.key}`;
    const checked = selected.has(m.key) ? 'checked' : '';
    return `
      <div class="form-check">
        <input class="form-check-input" type="checkbox" value="${escapeHtml(m.key)}" id="${escapeHtml(id)}" name="modelKeys" ${checked}>
        <label class="form-check-label" for="${escapeHtml(id)}">${escapeHtml(m.label)}</label>
      </div>`;
  }).join('');

  return `<div class="mb-2">${items}</div>`;
}

window.openSupervisorModels = function(supervisorId) {
  activeSupervisorId = supervisorId;
  const sup = supervisors.find(s => s.id === supervisorId);
  if (!sup) return;
  const title = document.getElementById('editSupervisorModelsTitle');
  const body = document.getElementById('editSupervisorModelsBody');
  if (!title || !body) return;

  const displayName = sup.name || sup.username || ('#' + sup.id);
  title.textContent = `Modelos autorizados - ${displayName}`;
  body.innerHTML = buildModalBody(supervisorModels.get(supervisorId) || []);

  const modalEl = document.getElementById('editSupervisorModelsModal');
  const modal = new bootstrap.Modal(modalEl);
  modal.show();
};

async function saveSupervisorModels(e) {
  if (e) e.preventDefault();
  const supervisorId = activeSupervisorId;
  if (!supervisorId) return false;

  const form = document.getElementById('editSupervisorModelsForm');
  const btn = document.getElementById('saveSupervisorModelsBtn');
  if (!form) return false;

  const checked = Array.from(form.querySelectorAll('input[name="modelKeys"]'))
    .filter(i => i.checked)
    .map(i => i.value);

  try {
    if (btn) btn.disabled = true;
    await apiPut(`/admin/supervisors/${supervisorId}/models`, { modelKeys: checked });
    supervisorModels.set(supervisorId, checked);
    renderTable();
    setMsg('Permisos actualizados correctamente.', 'success');
    const modalEl = document.getElementById('editSupervisorModelsModal');
    const inst = bootstrap.Modal.getInstance(modalEl);
    if (inst) inst.hide();
  } catch (err) {
    setMsg(escapeHtml(err.message || String(err)), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
  return false;
}

document.addEventListener('DOMContentLoaded', () => {
  if (!requireAuth('ADMIN')) return;
  const form = document.getElementById('editSupervisorModelsForm');
  if (form) form.addEventListener('submit', saveSupervisorModels);
  loadSupervisorsAndAssignments().catch(err => {
    console.error(err);
    setMsg('Error cargando supervisores/modelos.', 'error');
  });
});
