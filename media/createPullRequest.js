// @ts-check
(function () {
  // @ts-ignore acquireVsCodeApi is provided by the webview host
  const vscode = acquireVsCodeApi();
  const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));

  const base = $('base');
  const compare = $('compare');
  const title = $('title');
  const description = $('description');
  const createBtn = $('create');
  const status = $('status');
  const comparisonEl = $('comparison');
  const formError = $('formError');

  let seq = 0;
  /** Whether the current base/compare pair can be turned into a PR. */
  let comparable = false;
  let creating = false;
  /** commitId -> { el, loaded } */
  const commitRows = new Map();

  const ICONS = {
    commit:
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11.93 8.5a4.002 4.002 0 0 1-7.86 0H.75a.75.75 0 0 1 0-1.5h3.32a4.002 4.002 0 0 1 7.86 0h3.32a.75.75 0 0 1 0 1.5Zm-1.43-.75a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z"/></svg>',
    file:
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16h-9.5A1.75 1.75 0 0 1 2 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5Zm6.75.062V4.25c0 .138.112.25.25.25h2.688l-.011-.013-2.914-2.914-.013-.011Z"/></svg>',
    people:
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 5.5a3.5 3.5 0 1 1 5.898 2.549 5.508 5.508 0 0 1 3.034 4.084.75.75 0 1 1-1.482.235 4 4 0 0 0-7.9 0 .75.75 0 0 1-1.482-.236A5.507 5.507 0 0 1 3.102 8.05 3.493 3.493 0 0 1 2 5.5ZM11 4a3.001 3.001 0 0 1 2.22 5.018 5.01 5.01 0 0 1 2.56 3.012.749.749 0 0 1-.885.954.752.752 0 0 1-.549-.514 3.507 3.507 0 0 0-2.522-2.372.75.75 0 0 1-.574-.73v-.352a.75.75 0 0 1 .416-.672A1.5 1.5 0 0 0 11 5.5.75.75 0 0 1 11 4Zm-5.5-.5a2 2 0 1 0-.001 3.999A2 2 0 0 0 5.5 3.5Z"/></svg>',
    chevron:
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.22 3.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L9.94 8 6.22 4.28a.75.75 0 0 1 0-1.06Z"/></svg>',
    check:
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"/></svg>',
    x: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z"/></svg>',
  };

  function escapeHtml(/** @type {string} */ s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] || c);
  }


  function relativeTime(/** @type {number} */ ms) {
    if (!ms) return '';
    const seconds = Math.round((Date.now() - ms) / 1000);
    const units = /** @type {[Intl.RelativeTimeFormatUnit, number][]} */ ([
      ['year', 31536000],
      ['month', 2592000],
      ['week', 604800],
      ['day', 86400],
      ['hour', 3600],
      ['minute', 60],
    ]);
    const fmt = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    for (const [unit, size] of units) {
      if (Math.abs(seconds) >= size) return fmt.format(-Math.round(seconds / size), unit);
    }
    return 'just now';
  }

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
    commitRows.clear();
    comparisonEl.innerHTML = '';
    setStatus('pending', '<span class="spinner"></span>Checking mergeability…');
    vscode.postMessage({ type: 'compare', base: base.value, compare: compare.value, seq: ++seq });
    vscode.setState({ ...vscode.getState(), base: base.value, compare: compare.value });
  }

  function fillSelect(/** @type {HTMLSelectElement} */ select, /** @type {string[]} */ branches, /** @type {string} */ value) {
    select.innerHTML = branches.map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join('');
    select.value = value;
  }

  function renderComparison(msg) {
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
    updateCreateButton();
    if (msg.mergeable === true) {
      setStatus('ok', `${ICONS.check}<strong>Able to merge.</strong> These branches can be automatically merged.`);
    } else if (msg.mergeable === false) {
      setStatus('error', `${ICONS.x}<strong>Can't automatically merge.</strong> You can still create the pull request.`);
    } else {
      setStatus('neutral', "Couldn't check whether these branches can be merged.");
    }

    const commits = msg.commits;
    const summary = `
      <div class="summary">
        <span>${ICONS.commit}<strong>${commits.length}${msg.truncated ? '+' : ''}</strong> ${commits.length === 1 ? 'commit' : 'commits'}</span>
        <span>${ICONS.file}<strong>${msg.filesChanged}</strong> ${msg.filesChanged === 1 ? 'file' : 'files'} changed</span>
        <span>${ICONS.people}<strong>${msg.contributors}</strong> ${msg.contributors === 1 ? 'contributor' : 'contributors'}</span>
      </div>`;

    // Group by day, like "Commits on Dec 15, 2026".
    /** @type {Map<string, any[]>} */
    const groups = new Map();
    const dayFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    for (const c of commits) {
      const day = c.time ? dayFmt.format(new Date(c.time)) : 'unknown date';
      if (!groups.has(day)) groups.set(day, []);
      groups.get(day)?.push(c);
    }

    let html = summary;
    if (msg.truncated) {
      html += `<p class="note">Showing the first ${commits.length} commits.</p>`;
    }
    html += '<div class="timeline">';
    for (const [day, list] of groups) {
      html += `<div class="day"><div class="day-header">${ICONS.commit}<span>Commits on ${escapeHtml(day)}</span></div><ol class="commits">`;
      for (const c of list) {
        html += `
          <li class="commit" data-id="${c.id}">
            <button class="commit-toggle" type="button" aria-expanded="false" title="Show changed files">
              <span class="chevron">${ICONS.chevron}</span>
              <span class="commit-main">
                <span class="commit-title" title="${escapeHtml(c.body ? `${c.title}\n\n${c.body}` : c.title)}">${escapeHtml(c.title || '(no message)')}</span>
                <span class="commit-meta"><strong>${escapeHtml(c.author)}</strong> committed ${escapeHtml(relativeTime(c.time))}</span>
              </span>
              <code class="sha">${c.id.slice(0, 7)}</code>
            </button>
            <div class="files" hidden></div>
          </li>`;
      }
      html += '</ol></div>';
    }
    html += '</div>';
    comparisonEl.innerHTML = html;
    for (const el of comparisonEl.querySelectorAll('.commit')) {
      commitRows.set(el.getAttribute('data-id'), { el, loaded: false });
    }
  }

  function toggleCommit(/** @type {HTMLElement} */ el) {
    const id = el.getAttribute('data-id');
    const row = commitRows.get(id);
    const toggle = el.querySelector('.commit-toggle');
    const files = el.querySelector('.files');
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    toggle.setAttribute('aria-expanded', String(open));
    el.classList.toggle('open', open);
    files.hidden = !open;
    if (open && row && !row.loaded) {
      row.loaded = true;
      files.innerHTML = '<div class="files-message"><span class="spinner"></span>Loading changed files…</div>';
      vscode.postMessage({ type: 'loadFiles', commitId: id });
    }
  }

  function renderFiles(msg) {
    const row = commitRows.get(msg.commitId);
    if (!row) return;
    const files = row.el.querySelector('.files');
    if (msg.error) {
      row.loaded = false; // allow retry by collapsing and expanding again
      files.innerHTML = `<div class="files-message error">Couldn't load changed files: ${escapeHtml(msg.error)}</div>`;
      return;
    }
    if (msg.files.length === 0) {
      files.innerHTML = '<div class="files-message">No file changes in this commit.</div>';
      return;
    }
    const label = { A: 'Added', M: 'Modified', D: 'Deleted' };
    files.innerHTML =
      '<ul>' +
      msg.files
        .map((f, i) => {
          const slash = f.path.lastIndexOf('/');
          const dir = slash >= 0 ? f.path.slice(0, slash + 1) : '';
          const name = f.path.slice(slash + 1);
          const renamed = f.oldPath && f.oldPath !== f.path ? ` <span class="dir">(from ${escapeHtml(f.oldPath)})</span>` : '';
          return `<li><button class="file" type="button" data-index="${i}" title="${escapeHtml(label[f.changeType] || '')}: ${escapeHtml(f.path)}. Click to open the diff.">
            <span class="change change-${f.changeType}">${f.changeType}</span>
            <span class="name">${escapeHtml(name)}</span><span class="dir">${escapeHtml(dir)}</span>${renamed}
          </button></li>`;
        })
        .join('') +
      '</ul>';
  }

  function renderCreated(msg) {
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
      title.value = '';
      description.value = '';
      vscode.setState({ ...vscode.getState(), title: '', description: '' });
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

  comparisonEl.addEventListener('click', (/** @type {MouseEvent} */ e) => {
    const target = /** @type {HTMLElement} */ (e.target);
    const fileBtn = target.closest('.file');
    if (fileBtn) {
      const commit = fileBtn.closest('.commit');
      vscode.postMessage({
        type: 'openDiff',
        commitId: commit.getAttribute('data-id'),
        index: Number(fileBtn.getAttribute('data-index')),
      });
      return;
    }
    const toggle = target.closest('.commit-toggle');
    if (toggle) toggleCommit(toggle.closest('.commit'));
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
        renderFiles(msg);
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
