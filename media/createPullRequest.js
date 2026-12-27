// @ts-check
// "Open a pull request" page. Shared helpers come from shared.js (window.CC).
(function () {
  // @ts-ignore provided by the webview host
  const vscode = acquireVsCodeApi();
  // @ts-ignore set by shared.js
  const { ICONS, escapeHtml, summaryHtml, commitList } = window.CC;
  const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));

  const base = $('base');
  const compare = $('compare');
  const title = $('title');
  const description = $('description');
  const createBtn = $('create');
  const status = $('status');
  const formError = $('formError');
  const commits = commitList($('comparison'), vscode);

  let seq = 0;
  /** Whether the current base/compare pair can be turned into a PR. */
  let comparable = false;
  let creating = false;
  /** Title filled in from the latest commit. Replaced when the branches change, unless the user edited it. */
  let autoTitle = '';

  function setStatus(/** @type {string} */ kind, /** @type {string} */ html) {
    status.className = `status status-${kind}`;
    status.innerHTML = html;
  }

  function updateCreateButton() {
    createBtn.disabled = creating || !comparable || !title.value.trim();
  }

  function requestComparison() {
    comparable = false;
    updateCreateButton();
    commits.render([]);
    $('comparison').innerHTML = '';
    setStatus('pending', '<span class="spinner"></span>Checking mergeability…');
    vscode.postMessage({ type: 'compare', base: base.value, compare: compare.value, seq: ++seq });
    vscode.setState({ ...vscode.getState(), base: base.value, compare: compare.value });
  }

  function fillSelect(/** @type {HTMLSelectElement} */ select, /** @type {string[]} */ branches, /** @type {string} */ value) {
    select.innerHTML = branches.map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join('');
    select.value = value;
  }

  function suggestTitle(/** @type {string} */ value) {
    if (title.value.trim() && title.value !== autoTitle) return;
    title.value = autoTitle = value;
    updateCreateButton();
    vscode.setState({ ...vscode.getState(), title: title.value, autoTitle });
  }

  function renderComparison(/** @type {any} */ msg) {
    if (msg.status === 'same') {
      setStatus('neutral', '<strong>Choose different branches.</strong> base and compare are the same branch.');
      return;
    }
    if (msg.status === 'error') {
      setStatus('error', `${ICONS.x}<strong>Couldn't compare branches.</strong> ${escapeHtml(msg.message)}`);
      return;
    }
    if (msg.status === 'nothing') {
      setStatus(
        'neutral',
        `<strong>There isn't anything to compare.</strong> ${escapeHtml(base.value)} is up to date with all commits from ${escapeHtml(compare.value)}.`,
      );
      return;
    }

    comparable = true;
    // Commits arrive oldest first, so the last one is the latest.
    const latest = msg.commits[msg.commits.length - 1];
    if (latest) suggestTitle(latest.title);
    updateCreateButton();
    if (msg.mergeable === true) {
      setStatus('ok', `${ICONS.check}<strong>Able to merge.</strong> These branches can be automatically merged.`);
    } else if (msg.mergeable === false) {
      setStatus('error', `${ICONS.x}<strong>Can't automatically merge.</strong> You can still create the pull request.`);
    } else {
      setStatus('neutral', "Couldn't check whether these branches can be merged.");
    }
    commits.render(msg.commits, {
      truncated: msg.truncated,
      prefix: summaryHtml({
        commits: msg.commits.length,
        truncated: msg.truncated,
        filesChanged: msg.filesChanged,
        contributors: msg.contributors,
      }),
    });
  }

  function renderCreated(/** @type {any} */ msg) {
    $('form').hidden = true;
    const created = $('created');
    created.hidden = false;
    created.innerHTML = `
      <div class="created-title">${ICONS.check}<span>Pull request <strong>#${escapeHtml(msg.pullRequestId)}</strong> created</span></div>
      <p><strong>${escapeHtml(msg.title)}</strong></p>
      <p class="muted">${escapeHtml(msg.base)} &larr; ${escapeHtml(msg.compare)}</p>
      <div class="created-actions">
        <button id="openConsole" class="btn" type="button">Open in AWS Console</button>
        <button id="another" class="btn" type="button">Create another</button>
      </div>`;
    $('openConsole').addEventListener('click', () => vscode.postMessage({ type: 'openInConsole', pullRequestId: msg.pullRequestId }));
    $('another').addEventListener('click', () => {
      created.hidden = true;
      $('form').hidden = false;
      title.value = autoTitle = '';
      description.value = '';
      vscode.setState({ ...vscode.getState(), title: '', autoTitle: '', description: '' });
      requestComparison();
      title.focus();
    });
  }

  // ---- events ----
  base.addEventListener('change', requestComparison);
  compare.addEventListener('change', requestComparison);
  $('swap').addEventListener('click', () => {
    const b = base.value;
    base.value = compare.value;
    compare.value = b;
    requestComparison();
  });
  title.addEventListener('input', () => {
    formError.textContent = '';
    updateCreateButton();
    vscode.setState({ ...vscode.getState(), title: title.value });
  });
  description.addEventListener('input', () => vscode.setState({ ...vscode.getState(), description: description.value }));

  $('form').addEventListener('submit', (/** @type {Event} */ e) => {
    e.preventDefault();
    if (createBtn.disabled) return;
    creating = true;
    formError.textContent = '';
    createBtn.textContent = 'Creating…';
    updateCreateButton();
    vscode.postMessage({
      type: 'create',
      title: title.value,
      description: description.value,
      base: base.value,
      compare: compare.value,
    });
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    switch (msg.type) {
      case 'init': {
        const state = vscode.getState() || {};
        const pick = (/** @type {string} */ saved, /** @type {string} */ fallback) => (saved && msg.branches.includes(saved) ? saved : fallback);
        fillSelect(base, msg.branches, pick(state.base, msg.base));
        fillSelect(compare, msg.branches, pick(state.compare, msg.compare));
        title.value = state.title || '';
        autoTitle = state.autoTitle || '';
        description.value = state.description || '';
        $('content').hidden = false;
        requestComparison();
        title.focus();
        break;
      }
      case 'fatal':
        $('fatal').hidden = false;
        $('fatal').textContent = msg.message;
        break;
      case 'comparison':
        if (msg.seq === seq) renderComparison(msg);
        break;
      case 'files':
        commits.showFiles(msg);
        break;
      case 'created':
        creating = false;
        createBtn.textContent = 'Create pull request';
        renderCreated(msg);
        break;
      case 'createFailed':
        creating = false;
        createBtn.textContent = 'Create pull request';
        formError.textContent = msg.message;
        updateCreateButton();
        break;
      case 'error':
        formError.textContent = msg.message;
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
