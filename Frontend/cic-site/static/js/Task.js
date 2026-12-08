/* Task dashboard.
   - Everyone can browse and search tasks.
   - Volunteers can pick up tasks and manage them under "My Tasks"
     (upload a delivery photo, submit for review, or cancel).
   - Admins can create and edit tasks, and review submitted deliveries
     (view the photo, approve or reject).
   The "Community events" panel was removed. */
(function () {
  const api = window.CICApi;
  const statusEl = document.getElementById('task-status');
  const taskList = document.getElementById('task-list');
  const taskEmpty = document.getElementById('task-empty');
  const searchEl = document.getElementById('task-search');
  const myList = document.getElementById('my-tasks-list');   // only on the volunteer page
  const myEmpty = document.getElementById('my-tasks-empty'); // only on the volunteer page
  const reviewList = document.getElementById('review-list');   // only on the admin page
  const reviewEmpty = document.getElementById('review-empty'); // only on the admin page
  const canPick = taskList.dataset.canPick === 'true';
  const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
  const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

  let allTasks = [];
  let isAdmin = false;
  let editingId = null; // null means the admin form is creating a new task
  let form = null;
  let titleInput = null;
  let descInput = null;
  let saveBtn = null;
  let hoursInput = null;

  function esc(value) {
    const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return String(value ?? '').replace(/[&<>"']/g, char => entities[char]);
  }

  function setStatus(message, isError) {
    statusEl.textContent = message || '';
    statusEl.classList.toggle('error', Boolean(isError));
  }

  function idOf(task) {
    return String(task.id ?? task.task_id ?? '');
  }

  // ---------- Available / delivery tasks ----------

  function taskCard(task) {
    const id = esc(idOf(task));
    const title = esc(task.title || task.name || 'Untitled task');
    const location = esc(task.location || task.address || 'Location TBD');
    const desc = esc(task.description || task.details || '');
    const duration = task.estimated_hours != null
      ? `${esc(task.estimated_hours)} hours`
      : 'Not specified';
    return `
      <article class="task-card">
        <h3>${title}</h3>
        <p class="task-meta">📍 ${location}</p>
        <p class="task-meta">Estimated duration: ${duration}</p>
        ${desc ? `<p class="task-desc">${desc}</p>` : ''}
        ${canPick ? `<button class="btn-pick" data-task-id="${id}">Pick up task</button>` : ''}
        ${isAdmin ? `
          <div class="my-actions">
            <button class="btn-edit" data-task-id="${id}">Edit</button>
            ${task.status === 'open' ? `
              <button class="btn-delete" data-task-id="${id}">Delete</button>
            ` : ''}
          </div>
        ` : ''}
      </article>`;
  }

  function renderTasks() {
    const query = (searchEl.value || '').trim().toLowerCase();
    const matches = allTasks.filter(function (t) {
      const hay = `${t.title || t.name || ''} ${t.location || t.address || ''}`.toLowerCase();
      return hay.includes(query);
    });
    taskList.innerHTML = matches.map(taskCard).join('');
    taskEmpty.textContent = query
      ? 'No tasks match your search.'
      : (isAdmin ? 'No active tasks. Use "+ New task" to add one.' : 'No open tasks right now.');
    taskEmpty.hidden = matches.length > 0;
  }

  async function loadTasks() {
    const tasksRes = await api.request('/api/tasks');
    if (tasksRes.ok && Array.isArray(tasksRes.tasks)) {
      allTasks = isAdmin ? tasksRes.tasks.filter(task => task.status !== 'completed') : tasksRes.tasks;
      renderTasks();
      return true;
    }
    if (tasksRes.status === 401) {
      setStatus('Please log in to view available tasks.', true);
    } else {
      setStatus(tasksRes.error || 'Could not load tasks.', true);
    }
    return false;
  }

  async function refreshAll() {
    await loadTasks();
    if (myList) await loadMyTasks();
    if (reviewList) await loadReviews();
  }

  async function pickTask(taskId, button) {
    button.disabled = true;
    const result = await api.request(`/api/tasks/${encodeURIComponent(taskId)}/pick`, { method: 'POST', body: {} });
    if (result.ok) {
      await refreshAll();
      setStatus('Task picked up. You can finish it under My Tasks.');
    } else {
      // Someone else may have taken it first, so reload the list.
      await refreshAll();
      setStatus(result.error || 'Could not pick up that task.', true);
    }
  }

  // ---------- Volunteer: My Tasks ----------

  const STATUS_ORDER = { assigned: 0, submitted: 1, completed: 2 };

  function myTaskCard(a) {
    const taskId = esc(a.task_id);
    const title = esc((a.tasks && a.tasks.title) || 'Task');
    let body = '';
    if (a.status === 'assigned') {
      const hasPhoto = Boolean(a.photo_path);
      body = `
        <p class="task-meta">In progress</p>
        <p class="task-desc">${hasPhoto ? 'Delivery photo uploaded ✓' : 'Upload a delivery photo, then submit.'}</p>
        <div class="my-actions">
          <label class="btn-secondary">${hasPhoto ? 'Replace photo' : 'Upload photo'}
            <input type="file" class="photo-input" accept="image/jpeg,image/png,image/webp" data-task-id="${taskId}" hidden>
          </label>
          <button class="btn-pick btn-submit" data-task-id="${taskId}" ${hasPhoto ? '' : 'disabled'}>Submit</button>
          <button class="btn-secondary btn-cancel" data-task-id="${taskId}">Cancel</button>
        </div>`;
    } else if (a.status === 'submitted') {
      body = '<p class="task-meta">Submitted</p><p class="task-desc">Waiting for an admin to review your photo.</p>';
    } else if (a.status === 'completed') {
      body = '<p class="task-meta">Completed ✓</p><p class="task-desc">Thank you! This counts toward your service hours.</p>';
    }
    return `<article class="task-card"><h3>${title}</h3>${body}</article>`;
  }

  async function loadMyTasks() {
    const res = await api.request('/api/assignments/status');
    if (!res.ok || !Array.isArray(res.assignments)) {
      setStatus(res.error || 'Could not load your tasks.', true);
      return;
    }
    // Hide cancelled assignments; show active work first.
    const mine = res.assignments
      .filter(function (a) { return a.status in STATUS_ORDER; })
      .sort(function (a, b) { return STATUS_ORDER[a.status] - STATUS_ORDER[b.status]; });
    myList.innerHTML = mine.map(myTaskCard).join('');
    myEmpty.hidden = mine.length > 0;
  }

  async function uploadPhoto(taskId, input) {
    const file = input.files && input.files[0];
    if (!file) return;
    if (!PHOTO_TYPES.includes(file.type)) {
      setStatus('Please choose a JPG, PNG or WEBP photo.', true);
      input.value = '';
      return;
    }
    if (file.size > MAX_PHOTO_BYTES) {
      setStatus('That photo is too large (10 MB maximum).', true);
      input.value = '';
      return;
    }
    const data = new FormData();
    data.append('photo', file);
    setStatus('Uploading photo…');
    const result = await api.request(`/api/tasks/${encodeURIComponent(taskId)}/photo`, { method: 'POST', body: data });
    if (result.ok) {
      await loadMyTasks();
      setStatus('Photo uploaded. You can submit the task now.');
    } else {
      input.value = '';
      setStatus(result.error || 'Could not upload the photo.', true);
    }
  }

  async function submitTask(taskId, button) {
    button.disabled = true;
    const result = await api.request(`/api/tasks/${encodeURIComponent(taskId)}/submit`, { method: 'POST', body: {} });
    if (result.ok) {
      await loadMyTasks();
      setStatus('Submitted for admin review.');
    } else {
      button.disabled = false;
      setStatus(result.error || 'Could not submit the task.', true);
    }
  }

  async function cancelTask(taskId, button) {
    if (!window.confirm('Cancel this task? It will go back to the available list.')) return;
    button.disabled = true;
    const result = await api.request(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST', body: {} });
    if (result.ok) {
      await refreshAll();
      setStatus('Task cancelled.');
    } else {
      button.disabled = false;
      setStatus(result.error || 'Could not cancel the task.', true);
    }
  }

  // ---------- Admin: review submitted deliveries ----------

  function reviewCard(s) {
    const id = esc(s.id);
    const title = esc((s.tasks && s.tasks.title) || 'Task');
    const who = esc(s.volunteer || 'Volunteer');
    const when = s.submitted_at ? esc(String(s.submitted_at).slice(0, 10)) : '';
    return `
      <article class="task-card">
        <h3>${title}</h3>
        <p class="task-meta">Submitted by ${who}${when ? ` on ${when}` : ''}</p>
        <div class="my-actions">
          <button class="btn-secondary btn-view" data-id="${id}">View photo</button>
          <button class="btn-pick btn-approve" data-id="${id}">Approve</button>
          <button class="btn-secondary btn-reject" data-id="${id}">Reject</button>
        </div>
      </article>`;
  }

  async function loadReviews() {
    const res = await api.request('/api/assignments/submitted');
    if (!res.ok || !Array.isArray(res.submissions)) {
      setStatus(res.error || 'Could not load deliveries to review.', true);
      return;
    }
    reviewList.innerHTML = res.submissions.map(reviewCard).join('');
    reviewEmpty.hidden = res.submissions.length > 0;
  }

  async function viewPhoto(id, button) {
    // Open the window first (inside the click) so the browser does not block it.
    const popup = window.open('', '_blank');
    button.disabled = true;
    const result = await api.request(`/api/assignments/${encodeURIComponent(id)}/photo`);
    button.disabled = false;
    if (result.ok && typeof result.url === 'string' && result.url.startsWith('https://')) {
      if (popup) {
        popup.opener = null;
        popup.location.href = result.url;
      } else {
        setStatus('Your browser blocked the photo window. Allow pop-ups and try again.', true);
      }
    } else {
      if (popup) popup.close();
      setStatus(result.error || 'Could not load the photo.', true);
    }
  }

  async function verifyDelivery(id, approved, button) {
    const question = approved
      ? 'Approve this delivery? It will count toward the volunteer\'s service hours.'
      : 'Reject this delivery? The volunteer will need to upload a new photo.';
    if (!window.confirm(question)) return;
    button.disabled = true;
    const result = await api.request(`/api/assignments/${encodeURIComponent(id)}/verify`, { method: 'POST', body: { approved } });
    if (result.ok) {
      await loadReviews();
      await loadTasks();
      setStatus(approved ? 'Delivery approved.' : 'Delivery rejected.');
    } else {
      button.disabled = false;
      setStatus(result.error || 'Could not review that delivery.', true);
    }
  }

  // ---------- Admin: create, edit & delete ----------

  function openForm(task) {
    editingId = task ? idOf(task) : null;
    form.querySelector('#task-form-heading').textContent = task ? 'Edit task' : 'New task';
    titleInput.value = task ? (task.title || task.name || '') : '';
    descInput.value = task ? (task.description || task.details || '') : '';
    hoursInput.value = task ? (task.estimated_hours ?? '') : '';
    form.hidden = false;
    titleInput.focus();
  }

  function closeForm() {
    form.hidden = true;
    form.reset();
    editingId = null;
  }

  function buildAdminForm() {
    // Static markup only; user data is set through .value, never innerHTML.
    form = document.createElement('form');
    form.className = 'task-form';
    form.hidden = true;
    form.innerHTML = `
      <h3 id="task-form-heading">New task</h3>
      <label>Title
        <input id="task-form-title" type="text" maxlength="200" required>
      </label>
      <label>Description
        <textarea id="task-form-desc" rows="3" maxlength="2000"></textarea>
      </label>
      <label>Estimated Duration (hours)
        <input id="task-form-hours" type="number" min="0.01" step="0.01" placeholder="e.g. 1.5" required>
      </label>
      <div class="task-form-actions">
        <button type="submit" id="task-form-save" class="btn-pick">Save task</button>
        <button type="button" id="task-form-cancel" class="btn-secondary">Cancel</button>
      </div>`;
    titleInput = form.querySelector('#task-form-title');
    descInput = form.querySelector('#task-form-desc');
    hoursInput = form.querySelector('#task-form-hours');
    saveBtn = form.querySelector('#task-form-save');

    const bar = document.createElement('div');
    bar.className = 'task-admin-bar';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn-pick';
    addBtn.textContent = '+ New task';
    addBtn.addEventListener('click', function () { openForm(null); });
    bar.appendChild(addBtn);

    const parent = taskList.parentElement;
    parent.insertBefore(bar, taskList);
    parent.insertBefore(form, taskList);

    form.querySelector('#task-form-cancel').addEventListener('click', closeForm);
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      const title = titleInput.value.trim();
      if (!title) {
        setStatus('A task needs a title.', true);
        return;
      }
      const estimatedHours = Number(hoursInput.value);
      if (!Number.isFinite(estimatedHours) || estimatedHours <= 0) {
        setStatus('Estimated duration must be greater than zero.', true);
        return;
      }
      const body = {title: title, description: descInput.value.trim(), estimated_hours: estimatedHours};
      const wasEditing = editingId !== null;
      saveBtn.disabled = true;
      const result = wasEditing
        ? await api.request(`/api/tasks/${encodeURIComponent(editingId)}`, { method: 'PATCH', body })
        : await api.request('/api/tasks', { method: 'POST', body });
      saveBtn.disabled = false;
      if (!result.ok) {
        setStatus(result.error || 'Could not save the task.', true);
        return;
      }
      closeForm();
      await loadTasks();
      setStatus(wasEditing ? 'Task updated.' : 'Task created.');
    });
  }

  async function deleteTask(taskId, button) {
    if (!window.confirm('Are you sure you want to delete this task?')) return;

    button.disabled = true;

    try {
      const result = await api.request(
        `/api/tasks/${encodeURIComponent(taskId)}`,
        { method: 'DELETE' }
      );

      if (result.ok) {
        if (editingId === taskId) closeForm();
        await refreshAll();
        setStatus('Task deleted successfully.');
      } else {
        setStatus(result.error || 'Could not delete task.', true);
      }
    } catch (error) {
      setStatus('Could not delete task.', true);
    } finally {
      button.disabled = false;
    }
  }
  // ---------- Start up ----------

  async function load() {
    setStatus('Loading tasks…');
    const me = await api.request('/api/me');
    isAdmin = me.ok && me.role === 'admin';
    if (isAdmin) buildAdminForm();
    const tasksLoaded = await loadTasks();
    if (myList) await loadMyTasks();
    if (reviewList) await loadReviews();
    if (tasksLoaded) setStatus('');
  }

  searchEl.addEventListener('input', renderTasks);

  taskList.addEventListener('click', function (e) {
    const pick = e.target.closest('.btn-pick');
    if (canPick && pick && pick.dataset.taskId) {
      pickTask(pick.dataset.taskId, pick);
      return;
    }
    const edit = e.target.closest('.btn-edit');
    if (isAdmin && edit && edit.dataset.taskId) {
      const task = allTasks.find(function (t) {
        return idOf(t) === edit.dataset.taskId;
      });
      if (task) openForm(task);
      return;
    }
    const remove = e.target.closest('.btn-delete');
    if (isAdmin && remove && remove.dataset.taskId) {
      deleteTask(remove.dataset.taskId, remove);
    }
  }); 

  if (myList) {
    myList.addEventListener('click', function (e) {
      const submit = e.target.closest('.btn-submit');
      if (submit && submit.dataset.taskId) { submitTask(submit.dataset.taskId, submit); return; }
      const cancel = e.target.closest('.btn-cancel');
      if (cancel && cancel.dataset.taskId) cancelTask(cancel.dataset.taskId, cancel);
    });
    myList.addEventListener('change', function (e) {
      const input = e.target.closest('.photo-input');
      if (input && input.dataset.taskId) uploadPhoto(input.dataset.taskId, input);
    });
  }

  if (reviewList) {
    reviewList.addEventListener('click', function (e) {
      const view = e.target.closest('.btn-view');
      if (view && view.dataset.id) { viewPhoto(view.dataset.id, view); return; }
      const approve = e.target.closest('.btn-approve');
      if (approve && approve.dataset.id) { verifyDelivery(approve.dataset.id, true, approve); return; }
      const reject = e.target.closest('.btn-reject');
      if (reject && reject.dataset.id) verifyDelivery(reject.dataset.id, false, reject);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', load);
  } else {
    load();
  }
})();
