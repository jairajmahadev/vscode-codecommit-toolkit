// @ts-check
// Pull request page (GitHub-style): Conversation with approvals, Commits, Files changed.
(function () {
  // @ts-ignore provided by the webview host
  const vscode = acquireVsCodeApi();
  // @ts-ignore set by shared.js
  const { ICONS, escapeHtml, timeHtml, plural, commitList } = window.CC;
  const root = /** @type {HTMLElement} */ (document.getElementById('root'));

  /** @type {any} */ let pr;
  /** @type {any} */ let comparison; // undefined while loading
  /** @type {any} */ let activity; // undefined while loading
  /** @type {any} */ let commits; // commit list controller for the Commits tab
  /** @type {{ added: number, deleted: number }[]} Line counts by file index, filled in as they arrive. */
  let lineCounts = [];
  let lineCountsRequested = false;
  let busy = '';
  let tab = (vscode.getState() || {}).tab || 'conversation';

  const $ = (/** @type {string} */ sel) => /** @type {HTMLElement} */ (root.querySelector(sel));

  // ---------- header + tabs ----------

  function stateBadge() {
    if (pr.status === 'OPEN') return `<span class="state state-open">${ICONS.pullRequest}Open</span>`;
    if (pr.isMerged) return `<span class="state state-merged">${ICONS.merge}Merged</span>`;
    return `<span class="state state-closed">${ICONS.prClosed}Closed</span>`;
  }

  function commitCountText() {
    if (!comparison || comparison.error) return 'commits';
    const n = comparison.commits.length;
    return `${n}${comparison.truncated ? '+' : ''} ${n === 1 ? 'commit' : 'commits'}`;
  }

  function metaHtml() {
    const refs = `into <code class="ref">${escapeHtml(pr.destination)}</code> from <code class="ref">${escapeHtml(pr.source)}</code>`;
    const count = `<strong id="commitCount">${escapeHtml(commitCountText())}</strong>`;
    if (pr.isMerged) return `<strong>${escapeHtml(pr.mergedBy || pr.author)}</strong> merged ${count} ${refs}`;
    return `<strong>${escapeHtml(pr.author)}</strong> wants to merge ${count} ${refs}`;
  }

  function headerActions() {
    const actions = [];
    if (pr.canCheckout) {
      actions.push(
        `<button class="btn btn-sm" data-action="checkout" title="Fetch ${escapeHtml(pr.source)} and check it out in ${escapeHtml(pr.clone.path)}">${ICONS.branch}Check out</button>`,
      );
    } else if (pr.clone && pr.clone.branch === pr.source && pr.status === 'OPEN') {
      actions.push(`<span class="checked-out">${ICONS.branch}Checked out</span>`);
    }
    actions.push(`<button class="btn btn-sm" data-action="openInConsole">${ICONS.linkExternal}Open in AWS Console</button>`);
    actions.push(`<button class="btn btn-sm btn-icon" data-action="refresh" title="Refresh" aria-label="Refresh">${ICONS.sync}</button>`);
    return actions.join('');
  }

  function tabButton(/** @type {string} */ id, /** @type {string} */ icon, /** @type {string} */ label, /** @type {string} */ count) {
    return `<button class="tab${tab === id ? ' selected' : ''}" data-tab="${id}" role="tab" aria-selected="${tab === id}">
      ${icon}<span>${label}</span><span class="counter" id="count-${id}">${escapeHtml(count)}</span></button>`;
  }

  function renderPage() {
    const commentCount = activity && !activity.error ? String(activity.items.filter((i) => i.kind === 'comment').length) : '';
    const commitCount = comparison && !comparison.error ? String(comparison.commits.length) : '';
    const fileCount = comparison && !comparison.error ? String(comparison.files.length) : '';
    root.innerHTML = `
      <div class="breadcrumb">${escapeHtml(pr.repositoryName)}</div>
      <div class="title-row">
        <h1><span class="title-text">${escapeHtml(pr.title)}</span> <span class="pr-number">#${escapeHtml(pr.id)}</span></h1>
        <div class="header-actions">${headerActions()}</div>
      </div>
      <div class="meta">${stateBadge()}<span>${metaHtml()}</span></div>
      <div id="banner" class="banner" hidden></div>
      <nav class="tabs" role="tablist">
        ${tabButton('conversation', ICONS.comment, 'Conversation', commentCount)}
        ${tabButton('commits', ICONS.commit, 'Commits', commitCount)}
        ${tabButton('files', ICONS.file, 'Files changed', fileCount)}
      </nav>
      <section class="pane" data-pane="conversation"${tab === 'conversation' ? '' : ' hidden'}>
        <div class="conversation">
          <div class="discussion">
            <div class="timeline-items">
              ${descriptionHtml()}
              <div id="activity"></div>
            </div>
            <div id="mergebox"></div>
          </div>
        </div>
      </section>
      <section class="pane" data-pane="commits"${tab === 'commits' ? '' : ' hidden'}><div id="commits"></div></section>
      <section class="pane" data-pane="files"${tab === 'files' ? '' : ' hidden'}><div id="files"></div></section>`;
    commits = commitList($('#commits'), vscode);
    renderActivity();
    renderComparison();
    renderMergebox();
  }

  // ---------- conversation ----------

  function avatar(/** @type {string} */ name) {
    return `<span class="avatar" aria-hidden="true">${escapeHtml((name || '?').charAt(0).toUpperCase())}</span>`;
  }

  function commentCard(/** @type {any} */ c, /** @type {{ label?: string, file?: string }} */ opts = {}) {
    const label = opts.label ? `<span class="label">${escapeHtml(opts.label)}</span>` : '';
    const body = c.deleted
      ? '<p class="muted"><em>This comment was deleted.</em></p>'
      : c.content.trim()
        ? `<div class="comment-body">${escapeHtml(c.content)}</div>`
        : '<p class="muted"><em>No description provided.</em></p>';
    return `
      <div class="comment">
        <div class="comment-header">
          <span><strong>${escapeHtml(c.author)}</strong> ${opts.file ? `commented on <code class="ref">${escapeHtml(opts.file)}</code>` : 'commented'} ${timeHtml(c.time)}</span>
          ${label}
        </div>
        ${body}
      </div>`;
  }

  function descriptionHtml() {
    return `
      <div class="timeline-item">
        ${avatar(pr.author)}
        ${commentCard({ author: pr.author, time: pr.created, content: pr.description || '' }, { label: pr.mine ? 'You' : 'Author' })}
      </div>`;
  }

  function eventText(/** @type {any} */ e) {
    switch (e.type) {
      case 'PULL_REQUEST_APPROVAL_STATE_CHANGED':
        return e.approvalStatus === 'APPROVE'
          ? { icon: ICONS.check, cls: 'ev-approved', text: 'approved these changes' }
          : { icon: ICONS.x, cls: '', text: 'revoked their approval' };
      case 'PULL_REQUEST_SOURCE_REFERENCE_UPDATED':
        return {
          icon: ICONS.commit,
          cls: '',
          text: `pushed new commits${e.before && e.after ? ` <code class="sha">${escapeHtml(e.before)}</code> &rarr; <code class="sha">${escapeHtml(e.after)}</code>` : ''}`,
        };
      case 'PULL_REQUEST_STATUS_CHANGED':
        return e.status === 'CLOSED'
          ? { icon: ICONS.prClosed, cls: 'ev-closed', text: 'closed this pull request' }
          : { icon: ICONS.pullRequest, cls: 'ev-open', text: 'reopened this pull request' };
      case 'PULL_REQUEST_MERGE_STATE_CHANGED': {
        const how = { FAST_FORWARD_MERGE: 'fast-forward', SQUASH_MERGE: 'squash', THREE_WAY_MERGE: '3-way merge' }[e.mergeOption];
        return { icon: ICONS.merge, cls: 'ev-merged', text: `merged this pull request${how ? ` (${how})` : ''}` };
      }
      case 'PULL_REQUEST_APPROVAL_RULE_CREATED':
        return { icon: ICONS.eye, cls: '', text: `added the approval rule <strong>${escapeHtml(e.ruleName || '')}</strong>` };
      case 'PULL_REQUEST_APPROVAL_RULE_UPDATED':
        return { icon: ICONS.eye, cls: '', text: `updated the approval rule <strong>${escapeHtml(e.ruleName || '')}</strong>` };
      case 'PULL_REQUEST_APPROVAL_RULE_DELETED':
        return { icon: ICONS.eye, cls: '', text: `removed the approval rule <strong>${escapeHtml(e.ruleName || '')}</strong>` };
      case 'PULL_REQUEST_APPROVAL_RULE_OVERRIDDEN':
        return e.overrideStatus === 'OVERRIDE'
          ? { icon: ICONS.eye, cls: '', text: 'overrode the approval rules' }
          : { icon: ICONS.eye, cls: '', text: 'revoked the approval rule override' };
      default:
        return { icon: ICONS.dot, cls: '', text: escapeHtml(String(e.type).toLowerCase().replace(/_/g, ' ')) };
    }
  }

  function activityItemHtml(/** @type {any} */ item) {
    if (item.kind === 'comment') {
      const file = item.filePath ? `${item.filePath}${item.line ? `:${item.line}` : ''}` : undefined;
      const replies = item.replies.map((r) => `<div class="reply">${commentCard(r, { label: r.isMe ? 'You' : undefined })}</div>`).join('');
      return `<div class="timeline-item">${avatar(item.author)}<div class="thread">${commentCard(item, { file, label: item.isMe ? 'You' : undefined })}${replies}</div></div>`;
    }
    const { icon, cls, text } = eventText(item);
    return `<div class="timeline-event"><span class="event-icon ${cls}">${icon}</span><span><strong>${escapeHtml(item.actor)}</strong> ${text} ${timeHtml(item.time)}</span></div>`;
  }

  function renderActivity() {
    const el = $('#activity');
    if (!el) return;
    if (!activity) el.innerHTML = '<p class="muted loading"><span class="spinner"></span>Loading activity…</p>';
    else if (activity.error) el.innerHTML = `<p class="error-text">Couldn't load comments and activity: ${escapeHtml(activity.error)}</p>`;
    else el.innerHTML = activity.items.map(activityItemHtml).join('');
    const count = $('#count-conversation');
    if (count) count.textContent = activity && !activity.error ? String(activity.items.filter((i) => i.kind === 'comment').length) : '';
  }

  // ---------- merge box (approvals) ----------

  function approvalSection() {
    const approvals = pr.approvedBy;
    const count = approvals ? approvals.length : 0;
    let icon, cls, title, desc;
    if (pr.overridden) {
      [icon, cls, title, desc] = [ICONS.checkCircle, 'ok', 'Approval rules overridden', 'The approval rules for this pull request were overridden.'];
    } else if (pr.rules.length === 0) {
      [icon, cls, title, desc] = count
        ? [ICONS.checkCircle, 'ok', 'Changes approved', `${plural(count, 'approval', 'approvals')}. This pull request has no approval rules.`]
        : [ICONS.dot, 'neutral', 'No approval rules', 'This pull request can be merged without approvals.'];
    } else if (pr.approved === true) {
      [icon, cls, title, desc] = [ICONS.checkCircle, 'ok', 'Changes approved', 'All approval rules are satisfied.'];
    } else if (pr.approved === false) {
      const needed = Math.max(0, ...pr.rules.map((/** @type {any} */ r) => r.approvalsNeeded || 0));
      [icon, cls, title, desc] = [
        ICONS.xCircle,
        'bad',
        'Approval required',
        needed ? `At least ${plural(needed, 'approval is', 'approvals are')} required by the approval rules.` : 'Approval rules must be satisfied before merging.',
      ];
    } else {
      [icon, cls, title, desc] = [ICONS.dot, 'neutral', 'Approval status unavailable', "Couldn't evaluate the approval rules (needs codecommit:EvaluatePullRequestApprovalRules)."];
    }

    const rules = pr.rules
      .map(
        (/** @type {any} */ r) => `
        <li>
          <span class="rule-icon ${r.satisfied ? 'ok' : 'pending'}">${r.satisfied ? ICONS.check : ICONS.dot}</span>
          <span class="rule-name">${escapeHtml(r.name)}</span>
          ${r.fromTemplate ? `<span class="label" title="From approval rule template ${escapeHtml(r.fromTemplate)}">template</span>` : ''}
          <span class="muted">${r.approvalsNeeded ? `needs ${plural(r.approvalsNeeded, 'approval', 'approvals')}` : ''}${r.satisfied ? ' · satisfied' : ''}</span>
        </li>`,
      )
      .join('');
    const approvers = !approvals
      ? `<li class="muted">Couldn't read approvals (needs codecommit:GetPullRequestApprovalStates)</li>`
      : approvals
          .map(
            (/** @type {any} */ a) =>
              `<li><span class="rule-icon ok">${ICONS.check}</span>${avatar(a.name)}<strong>${escapeHtml(a.name)}</strong>${a.isMe ? ' <span class="label">You</span>' : ''} <span class="muted">approved these changes</span></li>`,
          )
          .join('');
    return `
      <div class="mb-section">
        <span class="mb-icon ${cls}">${icon}</span>
        <div class="mb-body">
          <h3>${escapeHtml(title)}</h3>
          <p class="muted">${escapeHtml(desc)}</p>
          ${rules ? `<ul class="mb-list">${rules}</ul>` : ''}
          ${approvers ? `<ul class="mb-list">${approvers}</ul>` : ''}
        </div>
      </div>`;
  }

  function conflictSection() {
    let icon, cls, title, desc;
    if (!comparison) [icon, cls, title, desc] = ['<span class="spinner"></span>', 'neutral', 'Checking for merge conflicts…', ''];
    else if (comparison.mergeable === true) [icon, cls, title, desc] = [ICONS.checkCircle, 'ok', 'This branch has no conflicts with the base branch', 'Merging can be performed automatically.'];
    else if (comparison.mergeable === false)
      [icon, cls, title, desc] = [ICONS.xCircle, 'bad', 'This branch has conflicts that must be resolved', 'Resolve the conflicts before merging.'];
    else [icon, cls, title, desc] = [ICONS.dot, 'neutral', "Couldn't check for merge conflicts", comparison.error || ''];
    return `
      <div class="mb-section">
        <span class="mb-icon ${cls}">${icon}</span>
        <div class="mb-body"><h3>${escapeHtml(title)}</h3>${desc ? `<p class="muted">${escapeHtml(desc)}</p>` : ''}</div>
      </div>`;
  }

  function reviewButtons() {
    const buttons = [];
    if (pr.canApprove) buttons.push(`<button class="btn btn-primary" data-action="approve"${busy ? ' disabled' : ''}>${busy === 'approve' ? 'Approving…' : 'Approve'}</button>`);
    if (pr.canRevoke) buttons.push(`<button class="btn" data-action="revoke"${busy ? ' disabled' : ''}>${busy === 'revoke' ? 'Revoking…' : 'Revoke approval'}</button>`);
    let note = '';
    if (pr.mine) note = "You can't approve your own pull request.";
    else if (!pr.knowsMe) note = "Couldn't determine who you're signed in as.";
    return { buttons: buttons.join(''), note };
  }

  function renderMergebox() {
    const el = $('#mergebox');
    if (!el) return;
    if (pr.status !== 'OPEN') {
      el.innerHTML = pr.isMerged
        ? `<div class="mergebox merged"><div class="mb-section"><span class="mb-icon merged">${ICONS.merge}</span><div class="mb-body"><h3>Pull request successfully merged and closed</h3><p class="muted">${escapeHtml(pr.source)} was merged into ${escapeHtml(pr.destination)}${pr.mergedBy ? ` by ${escapeHtml(pr.mergedBy)}` : ''}.</p></div></div></div>`
        : `<div class="mergebox closed"><div class="mb-section"><span class="mb-icon bad">${ICONS.prClosed}</span><div class="mb-body"><h3>This pull request is closed</h3><p class="muted">It was closed without being merged.</p></div></div></div>`;
      return;
    }
    const { buttons, note } = reviewButtons();
    el.innerHTML = `
      <div class="timeline-item">
        <span class="avatar merge-avatar ${pr.approved ? 'ok' : ''}" aria-hidden="true">${ICONS.merge}</span>
        <div class="mergebox">
          ${approvalSection()}
          ${conflictSection()}
          <div class="mb-actions">
            ${buttons}
            ${note ? `<span class="muted">${escapeHtml(note)}</span>` : ''}
            <span class="muted mb-hint">Merging from VS Code isn't available yet. <a href="#" data-action="openInConsole">Merge in the AWS console</a></span>
          </div>
        </div>
      </div>`;
  }

  // ---------- commits + files ----------

  const fileIcon = (/** @type {string} */ mark) =>
    `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 1.75C1 .784 1.784 0 2.75 0h7.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16H2.75A1.75 1.75 0 0 1 1 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25V4.664a.25.25 0 0 0-.073-.177l-2.914-2.914a.25.25 0 0 0-.177-.073Z${mark}"/></svg>`;
  /** @type {Record<string, { label: string, icon: string }>} */
  const CHANGES = {
    A: { label: 'Added', icon: fileIcon('M8 5a.75.75 0 0 1 .75.75v1.5h1.5a.75.75 0 0 1 0 1.5h-1.5v1.5a.75.75 0 0 1-1.5 0v-1.5h-1.5a.75.75 0 0 1 0-1.5h1.5v-1.5A.75.75 0 0 1 8 5Z') },
    M: { label: 'Modified', icon: fileIcon('M8 3.25a.75.75 0 0 1 .75.75v1.5h1.5a.75.75 0 0 1 0 1.5h-1.5v1.5a.75.75 0 0 1-1.5 0V7h-1.5a.75.75 0 0 1 0-1.5h1.5V4A.75.75 0 0 1 8 3.25Zm-3 8a.75.75 0 0 1 .75-.75h4.5a.75.75 0 0 1 0 1.5h-4.5a.75.75 0 0 1-.75-.75Z') },
    D: { label: 'Deleted', icon: fileIcon('M5 8.25a.75.75 0 0 1 .75-.75h4.5a.75.75 0 0 1 0 1.5h-4.5A.75.75 0 0 1 5 8.25Z') },
  };

  /** "9 files changed  1 added, 8 modified" */
  function filesSummaryHtml(/** @type {any[]} */ files) {
    const parts = ['A', 'M', 'D']
      .map((type) => ({ type, n: files.filter((f) => f.changeType === type).length }))
      .filter((c) => c.n > 0)
      .map((c) => `${c.n} ${CHANGES[c.type].label.toLowerCase()}`);
    return `<strong>${plural(files.length, 'file', 'files')} changed</strong><span class="muted">${parts.join(', ')}</span>`;
  }

  function lineCountsHtml(/** @type {{ added: number, deleted: number } | undefined} */ c) {
    if (!c) return '';
    const added = c.added ? `<span class="change-A">+${c.added.toLocaleString()}</span>` : '';
    const deleted = c.deleted ? `<span class="change-D">-${c.deleted.toLocaleString()}</span>` : '';
    return added + deleted;
  }

  /** Line counts take a request per file, so they're only loaded once the Files changed tab is shown. */
  function requestLineCounts() {
    if (tab !== 'files' || lineCountsRequested || !comparison || comparison.error || comparison.files.length === 0) return;
    lineCountsRequested = true;
    vscode.postMessage({ type: 'loadLineCounts' });
  }

  /** One row per file; `data-index` is the position in `comparison.files`. */
  function fileRowHtml(/** @type {any} */ f, /** @type {number} */ index) {
    const slash = f.path.lastIndexOf('/') + 1;
    const change = CHANGES[f.changeType] || CHANGES.M;
    const renamed = f.oldPath && f.oldPath !== f.path ? `<span class="file-from">from ${escapeHtml(f.oldPath)}</span>` : '';
    return `
      <li><button class="file-row" type="button" data-index="${index}" title="${escapeHtml(f.path)}">
        <span class="file-icon change-${escapeHtml(f.changeType)}">${change.icon}</span>
        <span class="file-path"><span class="file-dir">${escapeHtml(f.path.slice(0, slash))}</span><span class="file-name">${escapeHtml(f.path.slice(slash))}</span></span>
        ${renamed}
        <span class="file-lines">${lineCountsHtml(lineCounts[index])}</span>
        <span class="file-change change-${escapeHtml(f.changeType)}">${change.label}</span>
      </button></li>`;
  }

  function renderComparison() {
    const commitsEl = $('#commits');
    const filesEl = $('#files');
    if (!commitsEl || !filesEl) return;
    const count = (/** @type {string} */ id, /** @type {string} */ value) => {
      const c = $(`#count-${id}`);
      if (c) c.textContent = value;
    };
    const commitCount = $('#commitCount');
    if (commitCount) commitCount.textContent = commitCountText();

    if (!comparison) {
      commitsEl.innerHTML = filesEl.innerHTML = '<p class="muted loading"><span class="spinner"></span>Loading…</p>';
      return;
    }
    if (comparison.error) {
      commitsEl.innerHTML = filesEl.innerHTML = `<p class="error-text">Couldn't load the changes: ${escapeHtml(comparison.error)}</p>`;
      count('commits', '');
      count('files', '');
      return;
    }
    count('commits', String(comparison.commits.length));
    count('files', String(comparison.files.length));

    if (comparison.commits.length === 0) commitsEl.innerHTML = '<p class="muted">No commits.</p>';
    else commits.render(comparison.commits, { truncated: comparison.truncated });

    const { buttons } = reviewButtons();
    filesEl.innerHTML = `
      <div class="files-toolbar">
        <div class="files-summary">${filesSummaryHtml(comparison.files)}</div>
        ${buttons ? `<div class="review-actions">${buttons}</div>` : ''}
      </div>
      <ul class="file-rows">${comparison.files.map(fileRowHtml).join('')}</ul>`;
  }

  // ---------- events ----------

  function showBanner(/** @type {string} */ message) {
    const b = $('#banner');
    if (!b) return;
    b.hidden = !message;
    b.textContent = message;
  }

  root.addEventListener('click', (e) => {
    const target = /** @type {HTMLElement} */ (e.target);
    const tabBtn = target.closest('.tab');
    if (tabBtn) {
      tab = tabBtn.getAttribute('data-tab') || 'conversation';
      vscode.setState({ ...vscode.getState(), tab });
      for (const t of root.querySelectorAll('.tab')) {
        const selected = t.getAttribute('data-tab') === tab;
        t.classList.toggle('selected', selected);
        t.setAttribute('aria-selected', String(selected));
      }
      for (const p of root.querySelectorAll('.pane')) /** @type {HTMLElement} */ (p).hidden = p.getAttribute('data-pane') !== tab;
      requestLineCounts();
      return;
    }
    const fileBtn = target.closest('.file-row');
    if (fileBtn) {
      vscode.postMessage({ type: 'openFile', index: Number(fileBtn.getAttribute('data-index')) });
      return;
    }
    const action = target.closest('[data-action]');
    if (action) {
      e.preventDefault();
      const type = action.getAttribute('data-action');
      if (type === 'approve' || type === 'revoke') {
        busy = type;
        showBanner('');
        renderMergebox();
        renderComparison();
      }
      vscode.postMessage({ type });
    }
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    switch (msg.type) {
      case 'pr':
        // A fresh load: activity and comparison follow in separate messages.
        pr = msg.pr;
        busy = '';
        comparison = undefined;
        activity = undefined;
        lineCounts = [];
        lineCountsRequested = false;
        renderPage();
        break;
      case 'comparison':
        comparison = msg;
        renderComparison();
        renderMergebox();
        requestLineCounts();
        break;
      case 'activity':
        activity = msg;
        renderActivity();
        break;
      case 'lineCounts': {
        lineCounts[msg.index] = { added: msg.added, deleted: msg.deleted };
        const el = $(`.file-row[data-index="${msg.index}"] .file-lines`);
        if (el) el.innerHTML = lineCountsHtml(lineCounts[msg.index]);
        break;
      }
      case 'files':
        commits?.showFiles(msg);
        break;
      case 'actionFailed':
        busy = '';
        if (pr) {
          renderMergebox();
          renderComparison();
          showBanner(msg.message);
        }
        break;
      case 'fatal':
        root.innerHTML = `<div class="fatal">Couldn't load this pull request: ${escapeHtml(msg.message)}</div>`;
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
