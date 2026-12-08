const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../Frontend/cic-site/static/js/Task.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

// Minimal stand-in for a DOM element. addEventListener stores the handler under
// the event name, so tests call it directly (for example taskList.click(...)).
function fakeElement(extra = {}) {
  const queried = {};
  return Object.assign({
    dataset: {}, hidden: false, textContent: '', innerHTML: '', value: '', children: [],
    classList: { toggle() {} },
    addEventListener(name, handler) { this[name] = handler; },
    appendChild(child) { this.children.push(child); },
    querySelector(selector) { return (queried[selector] ??= fakeElement()); },
    focus() {},
    reset() {},
  }, extra);
}

class FakeFormData {
  constructor() { this.entries = []; }
  append(key, value) { this.entries.push([key, value]); }
}

const TASKS = [{ id: 'delivery-1', title: '<img src=x onerror=alert(1)>', location: 'Pantry', description: 'Bring boxes', status: 'open', estimated_hours: 2}];

// role: 'volunteer' or 'admin'. Volunteers get the "My Tasks" panel; admins do not.
async function openTasks({ role = 'volunteer', tasks = TASKS, assignments = [], submissions = [], respond, confirm = () => true, open } = {}) {
  const canPick = role === 'volunteer';
  const calls = [];
  const created = [];
  const ids = ['task-status', 'task-list', 'task-empty', 'task-search'];
  if (canPick) ids.push('my-tasks-list', 'my-tasks-empty');
  else ids.push('review-list', 'review-empty');
  const elements = Object.fromEntries(ids.map(id => [id, fakeElement()]));
  elements['task-list'].dataset.canPick = String(canPick);
  const inserted = [];
  elements['task-list'].parentElement = { insertBefore(node) { inserted.push(node); } };

  vm.runInNewContext(source, {
    FormData: FakeFormData,
    document: {
      readyState: 'complete',
      getElementById: id => elements[id],
      createElement(tag) { const el = fakeElement(); created.push({ tag, el }); return el; },
    },
    window: {
      confirm,
      open: open || (() => null),
      CICApi: { async request(url, options) {
        const method = options?.method ?? 'GET';
        calls.push({ url, method, body: options?.body });
        if (url === '/api/me') return { ok: true, role };
        if (url === '/api/tasks' && method === 'GET') return { ok: true, tasks };
        if (url === '/api/assignments/status') return { ok: true, assignments };
        if (url === '/api/assignments/submitted') return { ok: true, submissions };
        if (respond) { const custom = respond(url, method, options); if (custom) return custom; }
        return { ok: true };
      } },
    },
  });
  await settle();
  return {
    calls, elements, created, inserted,
    taskList: elements['task-list'],
    status: elements['task-status'],
    taskEmpty: elements['task-empty'],
    myList: elements['my-tasks-list'],
    myEmpty: elements['my-tasks-empty'],
    reviewList: elements['review-list'],
    reviewEmpty: elements['review-empty'],
  };
}

// Objects created inside the page script come from a different JavaScript realm,
// so copy them into plain objects before comparing.
const plain = value => JSON.parse(JSON.stringify(value));
const requests = calls => calls.map(({ url, method }) => ({ url, method }));
const posts = calls => calls.filter(call => call.method !== 'GET');

// ---------- Everyone ----------

test('the task page never asks for community events', async () => {
  for (const role of ['volunteer', 'admin']) {
    const { calls } = await openTasks({ role });
    assert.ok(calls.every(call => call.url !== '/api/announcements'), `${role} requested announcements`);
  }
});

test('task text from the server is escaped before it is shown', async () => {
  const { taskList } = await openTasks({ role: 'volunteer' });
  assert.match(taskList.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(taskList.innerHTML, /<img /);
});

// ---------- Volunteer ----------

test('a volunteer loads available tasks and their own tasks, and can pick a task', async () => {
  const { calls, taskList } = await openTasks({ role: 'volunteer' });
  assert.deepEqual(requests(calls), [
    { url: '/api/me', method: 'GET' },
    { url: '/api/tasks', method: 'GET' },
    { url: '/api/assignments/status', method: 'GET' },
  ]);
  assert.match(taskList.innerHTML, /Pick up task/);
  assert.doesNotMatch(taskList.innerHTML, /btn-edit/);

  const button = { dataset: { taskId: 'delivery-1' } };
  taskList.click({ target: { closest: selector => (selector === '.btn-pick' ? button : null) } });
  await settle();
  assert.deepEqual(posts(calls).map(({ url, method }) => ({ url, method })),
    [{ url: '/api/tasks/delivery-1/pick', method: 'POST' }]);
  assert.equal(button.disabled, true);
  // Both lists reload after a successful pick.
  const after = requests(calls).slice(-2);
  assert.deepEqual(after, [{ url: '/api/tasks', method: 'GET' }, { url: '/api/assignments/status', method: 'GET' }]);
});

test('if a pick fails, the lists reload and the error is shown', async () => {
  const { calls, taskList, status } = await openTasks({
    role: 'volunteer',
    respond: url => (url.endsWith('/pick') ? { ok: false, error: 'Unable to pick task' } : null),
  });
  const before = calls.filter(call => call.url === '/api/tasks' && call.method === 'GET').length;
  taskList.click({ target: { closest: selector => (selector === '.btn-pick' ? { dataset: { taskId: 'delivery-1' } } : null) } });
  await settle();
  const afterCount = calls.filter(call => call.url === '/api/tasks' && call.method === 'GET').length;
  assert.equal(afterCount, before + 1);
  assert.equal(status.textContent, 'Unable to pick task');
});

const ASSIGNMENTS = [
  { task_id: 'a3', status: 'completed', photo_path: 'p3', tasks: { title: 'Finished delivery' } },
  { task_id: 'a1', status: 'assigned', photo_path: null, tasks: { title: 'Box <b>run</b>' } },
  { task_id: 'a2', status: 'submitted', photo_path: 'p2', tasks: { title: 'Waiting delivery' } },
  { task_id: 'a4', status: 'cancelled', photo_path: null, tasks: { title: 'Cancelled delivery' } },
];

test('My Tasks shows active work first, hides cancelled tasks, and escapes titles', async () => {
  const { myList, myEmpty } = await openTasks({ role: 'volunteer', assignments: ASSIGNMENTS });
  const html = myList.innerHTML;
  assert.match(html, /Box &lt;b&gt;run&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>/);
  assert.doesNotMatch(html, /Cancelled delivery/);
  assert.match(html, /Upload photo/);
  assert.match(html, /Waiting for an admin to review/);
  assert.match(html, /Completed ✓/);
  assert.ok(html.indexOf('Box') < html.indexOf('Waiting delivery'));
  assert.ok(html.indexOf('Waiting delivery') < html.indexOf('Finished delivery'));
  // Submit is disabled until a photo exists.
  assert.match(html, /btn-submit" data-task-id="a1" disabled/);
  assert.equal(myEmpty.hidden, true);
});

test('My Tasks shows an empty message when the volunteer has no tasks', async () => {
  const { myEmpty, myList } = await openTasks({ role: 'volunteer', assignments: [] });
  assert.equal(myList.innerHTML, '');
  assert.equal(myEmpty.hidden, false);
});

test('a volunteer can upload a photo, submit, and cancel from My Tasks', async () => {
  const { calls, myList } = await openTasks({ role: 'volunteer', assignments: ASSIGNMENTS });

  const photo = { type: 'image/png', size: 2048 };
  const input = { dataset: { taskId: 'a1' }, files: [photo], value: 'x' };
  myList.change({ target: { closest: selector => (selector === '.photo-input' ? input : null) } });
  await settle();
  const upload = calls.find(call => call.url === '/api/tasks/a1/photo');
  assert.equal(upload.method, 'POST');
  assert.deepEqual(upload.body.entries, [['photo', photo]]);

  myList.click({ target: { closest: selector => (selector === '.btn-submit' ? { dataset: { taskId: 'a1' } } : null) } });
  await settle();
  assert.ok(calls.some(call => call.url === '/api/tasks/a1/submit' && call.method === 'POST'));

  myList.click({ target: { closest: selector => (selector === '.btn-cancel' ? { dataset: { taskId: 'a1' } } : null) } });
  await settle();
  assert.ok(calls.some(call => call.url === '/api/tasks/a1/cancel' && call.method === 'POST'));
});

test('the browser rejects non-image photos before uploading', async () => {
  const { calls, myList, status } = await openTasks({ role: 'volunteer', assignments: ASSIGNMENTS });
  const input = { dataset: { taskId: 'a1' }, files: [{ type: 'application/pdf', size: 100 }], value: 'x' };
  myList.change({ target: { closest: () => input } });
  await settle();
  assert.ok(calls.every(call => !call.url.endsWith('/photo')));
  assert.equal(input.value, '');
  assert.match(status.textContent, /JPG, PNG or WEBP/);
});

test('cancelling a task does nothing if the volunteer says no', async () => {
  const { calls, myList } = await openTasks({ role: 'volunteer', assignments: ASSIGNMENTS, confirm: () => false });
  myList.click({ target: { closest: selector => (selector === '.btn-cancel' ? { dataset: { taskId: 'a1' } } : null) } });
  await settle();
  assert.ok(calls.every(call => !call.url.endsWith('/cancel')));
});

// ---------- Admin ----------

test('the admin task list is viewable and has no volunteer controls or My Tasks', async () => {
  const { calls, taskList, myList } = await openTasks({ role: 'admin' });
  assert.deepEqual(requests(calls), [
    { url: '/api/me', method: 'GET' },
    { url: '/api/tasks', method: 'GET' },
    { url: '/api/assignments/submitted', method: 'GET' },
  ]);
  assert.match(taskList.innerHTML, /Pantry/);
  assert.doesNotMatch(taskList.innerHTML, /Pick up task/);
  assert.match(taskList.innerHTML, /btn-edit/);
  assert.equal(myList, undefined);
  // Clicking a pick button as an admin must not send anything.
  taskList.click({ target: { closest: selector => (selector === '.btn-pick' ? { dataset: { taskId: 'delivery-1' } } : null) } });
  assert.deepEqual(posts(calls), []);
});

test('volunteers never load the review list', async () => {
  const { calls } = await openTasks({ role: 'volunteer' });
  assert.ok(calls.every(call => call.url !== '/api/assignments/submitted'));
});

test('volunteers never get the admin form', async () => {
  const { created } = await openTasks({ role: 'volunteer' });
  assert.equal(created.filter(item => item.tag === 'form').length, 0);
});

test('an admin can create a task', async () => {
  const { calls, created, inserted } = await openTasks({ role: 'admin' });
  const form = created.find(item => item.tag === 'form').el;
  const addButton = created.find(item => item.tag === 'button').el;
  assert.equal(form.hidden, true);
  assert.equal(inserted.length, 2); // the "+ New task" bar and the form

  addButton.click();
  assert.equal(form.hidden, false);
  form.querySelector('#task-form-title').value = '  Deliver boxes  ';
  form.querySelector('#task-form-desc').value = 'Bring to Elm St';
  form.querySelector('#task-form-hours').value = '2';
  await form.submit({ preventDefault() {} });
  await settle();

  const create = posts(calls);
  assert.equal(create.length, 1);
  assert.equal(create[0].url, '/api/tasks');
  assert.equal(create[0].method, 'POST');
  assert.deepEqual(plain(create[0].body), { title: 'Deliver boxes', description: 'Bring to Elm St', estimated_hours: 2 });
  assert.equal(form.hidden, true);
  // The list reloads after saving.
  assert.deepEqual(requests(calls).at(-1), { url: '/api/tasks', method: 'GET' });
});

test('an admin cannot save a task without a title', async () => {
  const { calls, created, status } = await openTasks({ role: 'admin' });
  const form = created.find(item => item.tag === 'form').el;
  created.find(item => item.tag === 'button').el.click();
  form.querySelector('#task-form-title').value = '   ';
  await form.submit({ preventDefault() {} });
  assert.deepEqual(posts(calls), []);
  assert.equal(status.textContent, 'A task needs a title.');
});

test('an admin can edit a task', async () => {
  const { calls, created, taskList } = await openTasks({ role: 'admin' });
  const form = created.find(item => item.tag === 'form').el;

  taskList.click({ target: { closest: selector => (selector === '.btn-edit' ? { dataset: { taskId: 'delivery-1' } } : null) } });
  assert.equal(form.hidden, false);
  assert.equal(form.querySelector('#task-form-title').value, '<img src=x onerror=alert(1)>');
  assert.equal(form.querySelector('#task-form-desc').value, 'Bring boxes');
  assert.equal(form.querySelector('#task-form-hours').value, 2);

  form.querySelector('#task-form-title').value = 'Deliver boxes to Elm St';
  form.querySelector('#task-form-hours').value = '3.5';
  await form.submit({ preventDefault() {} });
  await settle();

  const edit = posts(calls);
  assert.equal(edit.length, 1);
  assert.equal(edit[0].url, '/api/tasks/delivery-1');
  assert.equal(edit[0].method, 'PATCH');
  assert.deepEqual(plain(edit[0].body), { title: 'Deliver boxes to Elm St', description: 'Bring boxes', estimated_hours: 3.5 });
  assert.equal(form.hidden, true);
});

test('if saving fails, the form stays open and shows the error', async () => {
  const { created, status } = await openTasks({
    role: 'admin',
    respond: (url, method) => (method === 'POST' ? { ok: false, error: 'Admin access required' } : null),
  });
  const form = created.find(item => item.tag === 'form').el;
  created.find(item => item.tag === 'button').el.click();
  form.querySelector('#task-form-title').value = 'New task';
  form.querySelector('#task-form-hours').value = '2';
  await form.submit({ preventDefault() {} });
  await settle();
  assert.equal(form.hidden, false);
  assert.equal(status.textContent, 'Admin access required');
});

test('an admin cannot save a task with an invalid estimated duration', async () => {
  const { calls, created, status } = await openTasks({ role: 'admin' });
  const form = created.find(item => item.tag === 'form').el;

  created.find(item => item.tag === 'button').el.click();
  form.querySelector('#task-form-title').value = 'New task';

  for (const value of ['', '0', '-2', 'abc', 'Infinity']) {
    form.querySelector('#task-form-hours').value = value;
    await form.submit({ preventDefault() {} });

    assert.deepEqual(posts(calls), []);
    assert.equal(status.textContent, 'Estimated duration must be greater than zero.');
    assert.equal(form.hidden, false);
  }
});

test('estimated duration is displayed on task cards', async () => {
  for (const role of ['admin', 'volunteer']) {
    const { taskList } = await openTasks({ role });
    assert.match(taskList.innerHTML, /2 hours/);
  }
});

test('an admin can delete an open task', async () => {
  const { calls, taskList, status } = await openTasks({ role: 'admin' });

  assert.match(taskList.innerHTML, /btn-delete/);

  const button = { dataset: { taskId: 'delivery-1' } };

  taskList.click({
    target: {
      closest: selector => (selector === '.btn-delete' ? button : null)
    }
  });

  await settle();

  assert.deepEqual(requests(posts(calls)), [
    { url: '/api/tasks/delivery-1', method: 'DELETE' }
  ]);

  assert.equal(status.textContent, 'Task deleted successfully.');
});

test('nothing is deleted if the admin cancels confirmation', async () => {
  const { calls, taskList } = await openTasks({
    role: 'admin',
    confirm: () => false
  });

  taskList.click({
    target: {
      closest: selector => (
        selector === '.btn-delete'
          ? { dataset: { taskId: 'delivery-1' } }
          : null
      )
    }
  });

  await settle();
  assert.deepEqual(posts(calls), []);
});

test('an admin does not see a delete button for an in-progress task', async () => {
  const { taskList } = await openTasks({
    role: 'admin',
    tasks: [{ ...TASKS[0], status: 'in_progress' }]
  });

  assert.doesNotMatch(taskList.innerHTML, /btn-delete/);
});

test('volunteers cannot access admin task deletion', async () => {
  const { calls, taskList } = await openTasks({ role: 'volunteer' });

  assert.doesNotMatch(taskList.innerHTML, /btn-delete/);

  taskList.click({
    target: {
      closest: selector => (
        selector === '.btn-delete'
          ? { dataset: { taskId: 'delivery-1' } }
          : null
      )
    }
  });

  await settle();
  assert.deepEqual(posts(calls), []);
});

// ---------- Admin: review submitted deliveries ----------

const SUBMISSIONS = [
  { id: 's1', task_id: 'a1', tasks: { title: 'Box <b>run</b>' }, volunteer: 'Ana <i>Lopez</i>', submitted_at: '2026-12-01T10:00:00+00:00', has_photo: true },
];

test('the admin sees submitted deliveries, escaped, with review buttons', async () => {
  const { reviewList, reviewEmpty } = await openTasks({ role: 'admin', submissions: SUBMISSIONS });
  const html = reviewList.innerHTML;
  assert.match(html, /Box &lt;b&gt;run&lt;\/b&gt;/);
  assert.match(html, /Ana &lt;i&gt;Lopez&lt;\/i&gt;/);
  assert.doesNotMatch(html, /<b>|<i>/);
  assert.match(html, /2026-12-01/);
  assert.match(html, /View photo/);
  assert.match(html, /Approve/);
  assert.match(html, /Reject/);
  assert.equal(reviewEmpty.hidden, true);
});

test('the admin sees an empty message when nothing is waiting', async () => {
  const { reviewList, reviewEmpty } = await openTasks({ role: 'admin', submissions: [] });
  assert.equal(reviewList.innerHTML, '');
  assert.equal(reviewEmpty.hidden, false);
});

const click = (list, selector, id) =>
  list.click({ target: { closest: s => (s === selector ? { dataset: { id } } : null) } });

test('approving a delivery asks first, sends approved=true, and reloads both lists', async () => {
  const delivery = { id: 'd1', title: 'Food delivery', status: 'in_progress' };
  const { calls, reviewList, status, taskList } = await openTasks({
    role: 'admin', submissions: SUBMISSIONS,
    tasks: [delivery, { id: 'd2', title: 'Open delivery', status: 'open' }],
    respond(url) {
      if (url.endsWith('/verify')) delivery.status = 'completed';
    },
  });
  assert.match(taskList.innerHTML, /Food delivery/);
  click(reviewList, '.btn-approve', 's1');
  await settle();
  const verify = calls.find(call => call.url === '/api/assignments/s1/verify');
  assert.equal(verify.method, 'POST');
  assert.deepEqual(plain(verify.body), { approved: true });
  assert.deepEqual(requests(calls).slice(-2), [
    { url: '/api/assignments/submitted', method: 'GET' },
    { url: '/api/tasks', method: 'GET' },
  ]);
  assert.equal(status.textContent, 'Delivery approved.');
  assert.doesNotMatch(taskList.innerHTML, /Food delivery/);
  assert.match(taskList.innerHTML, /Open delivery/);
});

test('rejecting a delivery sends approved=false', async () => {
  const { calls, reviewList, status } = await openTasks({ role: 'admin', submissions: SUBMISSIONS });
  click(reviewList, '.btn-reject', 's1');
  await settle();
  const verify = calls.find(call => call.url === '/api/assignments/s1/verify');
  assert.deepEqual(plain(verify.body), { approved: false });
  assert.equal(status.textContent, 'Delivery rejected.');
});

test('nothing is sent if the admin cancels the confirmation', async () => {
  const { calls, reviewList } = await openTasks({ role: 'admin', submissions: SUBMISSIONS, confirm: () => false });
  click(reviewList, '.btn-approve', 's1');
  click(reviewList, '.btn-reject', 's1');
  await settle();
  assert.ok(calls.every(call => !call.url.endsWith('/verify')));
});

test('a failed review shows the error and re-enables the button', async () => {
  const { reviewList, status } = await openTasks({
    role: 'admin', submissions: SUBMISSIONS,
    respond: url => (url.endsWith('/verify') ? { ok: false, error: 'Unable to verify assignment' } : null),
  });
  const button = { dataset: { id: 's1' } };
  reviewList.click({ target: { closest: s => (s === '.btn-approve' ? button : null) } });
  await settle();
  assert.equal(status.textContent, 'Unable to verify assignment');
  assert.equal(button.disabled, false);
});

test('View photo opens the signed link in a new window', async () => {
  const popup = { location: {}, closed: false, close() { this.closed = true; } };
  const { calls, reviewList } = await openTasks({
    role: 'admin', submissions: SUBMISSIONS, open: () => popup,
    respond: url => (url.endsWith('/photo') ? { ok: true, url: 'https://x.supabase.co/signed/photo.png' } : null),
  });
  click(reviewList, '.btn-view', 's1');
  await settle();
  assert.ok(calls.some(call => call.url === '/api/assignments/s1/photo' && call.method === 'GET'));
  assert.equal(popup.location.href, 'https://x.supabase.co/signed/photo.png');
  assert.equal(popup.opener, null);
  assert.equal(popup.closed, false);
});

test('View photo refuses a non-https link and closes the window', async () => {
  const popup = { location: {}, closed: false, close() { this.closed = true; } };
  const { reviewList, status } = await openTasks({
    role: 'admin', submissions: SUBMISSIONS, open: () => popup,
    respond: url => (url.endsWith('/photo') ? { ok: true, url: 'javascript:alert(1)' } : null),
  });
  click(reviewList, '.btn-view', 's1');
  await settle();
  assert.equal(popup.location.href, undefined);
  assert.equal(popup.closed, true);
  assert.match(status.textContent, /Could not load the photo/);
});

test('if the photo cannot be loaded, the window closes and the error shows', async () => {
  const popup = { location: {}, closed: false, close() { this.closed = true; } };
  const { reviewList, status } = await openTasks({
    role: 'admin', submissions: SUBMISSIONS, open: () => popup,
    respond: url => (url.endsWith('/photo') ? { ok: false, error: 'Photo not available' } : null),
  });
  click(reviewList, '.btn-view', 's1');
  await settle();
  assert.equal(popup.closed, true);
  assert.equal(status.textContent, 'Photo not available');
});
