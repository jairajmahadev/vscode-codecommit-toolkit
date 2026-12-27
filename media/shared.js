// @ts-check
// Shared by the pull request webviews: icons, formatting helpers and the GitHub-style commit list.
(function () {
  const svg = (/** @type {string} */ d) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;

  // Octicons (MIT, GitHub).
  const ICONS = {
    commit: svg('M11.93 8.5a4.002 4.002 0 0 1-7.86 0H.75a.75.75 0 0 1 0-1.5h3.32a4.002 4.002 0 0 1 7.86 0h3.32a.75.75 0 0 1 0 1.5Zm-1.43-.75a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z'),
    file: svg('M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16h-9.5A1.75 1.75 0 0 1 2 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5Zm6.75.062V4.25c0 .138.112.25.25.25h2.688l-.011-.013-2.914-2.914-.013-.011Z'),
    people: svg('M2 5.5a3.5 3.5 0 1 1 5.898 2.549 5.508 5.508 0 0 1 3.034 4.084.75.75 0 1 1-1.482.235 4 4 0 0 0-7.9 0 .75.75 0 0 1-1.482-.236A5.507 5.507 0 0 1 3.102 8.05 3.493 3.493 0 0 1 2 5.5ZM11 4a3.001 3.001 0 0 1 2.22 5.018 5.01 5.01 0 0 1 2.56 3.012.749.749 0 0 1-.885.954.752.752 0 0 1-.549-.514 3.507 3.507 0 0 0-2.522-2.372.75.75 0 0 1-.574-.73v-.352a.75.75 0 0 1 .416-.672A1.5 1.5 0 0 0 11 5.5.75.75 0 0 1 11 4Zm-5.5-.5a2 2 0 1 0-.001 3.999A2 2 0 0 0 5.5 3.5Z'),
    chevron: svg('M6.22 3.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L9.94 8 6.22 4.28a.75.75 0 0 1 0-1.06Z'),
    check: svg('M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z'),
    x: svg('M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z'),
    pullRequest: svg('M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z'),
    merge: svg('M5.45 5.154A4.25 4.25 0 0 0 9.25 7.5h1.378a2.251 2.251 0 1 1 0 1.5H9.25A5.734 5.734 0 0 1 5 7.123v3.505a2.25 2.25 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.95-.218ZM4.25 13.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm8.5-4.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM5 3.25a.75.75 0 1 0 0 .005V3.25Z'),
    prClosed: svg('M3.25 1A2.25 2.25 0 0 1 4 5.372v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 3.25 1Zm9.5 5.5a.75.75 0 0 1 .75.75v3.378a2.251 2.251 0 1 1-1.5 0V7.25a.75.75 0 0 1 .75-.75Zm-2.03-5.273a.75.75 0 0 1 1.06 0l.97.97.97-.97a.748.748 0 0 1 1.265.332.75.75 0 0 1-.205.729l-.97.97.97.97a.751.751 0 0 1-.018 1.042.751.751 0 0 1-1.042.018l-.97-.97-.97.97a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734l.97-.97-.97-.97a.75.75 0 0 1 0-1.06ZM2.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0ZM3.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm9.5 0a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z'),
    comment: svg('M1 2.75C1 1.784 1.784 1 2.75 1h10.5c.966 0 1.75.784 1.75 1.75v7.5A1.75 1.75 0 0 1 13.25 12H9.06l-2.573 2.573A1.458 1.458 0 0 1 4 13.543V12H2.75A1.75 1.75 0 0 1 1 10.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h2a.75.75 0 0 1 .75.75v2.19l2.72-2.72a.749.749 0 0 1 .53-.22h4.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z'),
    eye: svg('M8 2c1.981 0 3.671.992 4.933 2.078 1.27 1.091 2.187 2.345 2.637 3.023a1.62 1.62 0 0 1 0 1.798c-.45.678-1.367 1.932-2.637 3.023C11.67 13.008 9.981 14 8 14c-1.981 0-3.671-.992-4.933-2.078C1.797 10.83.88 9.576.43 8.898a1.62 1.62 0 0 1 0-1.798c.45-.677 1.367-1.931 2.637-3.022C4.33 2.992 6.019 2 8 2ZM1.679 7.932a.12.12 0 0 0 0 .136c.411.622 1.241 1.75 2.366 2.717C5.176 11.758 6.527 12.5 8 12.5c1.473 0 2.825-.742 3.955-1.715 1.124-.967 1.954-2.096 2.366-2.717a.12.12 0 0 0 0-.136c-.412-.621-1.242-1.75-2.366-2.717C10.824 4.242 9.473 3.5 8 3.5c-1.473 0-2.825.742-3.955 1.715-1.124.967-1.954 2.096-2.366 2.717ZM8 10a2 2 0 1 1-.001-3.999A2 2 0 0 1 8 10Z'),
    checkCircle: svg('M8 16A8 8 0 1 1 8 0a8 8 0 0 1 0 16Zm3.78-9.72a.751.751 0 0 0-.018-1.042.751.751 0 0 0-1.042-.018L6.75 9.19 5.28 7.72a.751.751 0 0 0-1.042.018.751.751 0 0 0-.018 1.042l2 2a.75.75 0 0 0 1.06 0Z'),
    xCircle: svg('M2.343 13.657A8 8 0 1 1 13.658 2.343 8 8 0 0 1 2.343 13.657ZM6.03 4.97a.751.751 0 0 0-1.042.018.751.751 0 0 0-.018 1.042L6.94 8 4.97 9.97a.749.749 0 0 0 .326 1.275.749.749 0 0 0 .734-.215L8 9.06l1.97 1.97a.749.749 0 0 0 1.275-.326.749.749 0 0 0-.215-.734L9.06 8l1.97-1.97a.749.749 0 0 0-.326-1.275.749.749 0 0 0-.734.215L8 6.94Z'),
    dot: svg('M8 4a4 4 0 1 1 0 8 4 4 0 0 1 0-8Z'),
    branch: svg('M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25Zm-6 0a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Zm8.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z'),
    sync: svg('M1.705 8.005a.75.75 0 0 1 .834.656 5.5 5.5 0 0 0 9.592 2.97l-1.204-1.204a.25.25 0 0 1 .177-.427h3.646a.25.25 0 0 1 .25.25v3.646a.25.25 0 0 1-.427.177l-1.38-1.38A7.002 7.002 0 0 1 1.05 8.84a.75.75 0 0 1 .656-.834ZM8 2.5a5.487 5.487 0 0 0-4.131 1.869l1.204 1.204A.25.25 0 0 1 4.896 6H1.25A.25.25 0 0 1 1 5.75V2.104a.25.25 0 0 1 .427-.177l1.38 1.38A7.002 7.002 0 0 1 14.95 7.16a.75.75 0 0 1-1.49.178A5.5 5.5 0 0 0 8 2.5Z'),
    linkExternal: svg('M3.75 2h3.5a.75.75 0 0 1 0 1.5h-3.5a.25.25 0 0 0-.25.25v8.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-3.5a.75.75 0 0 1 1.5 0v3.5A1.75 1.75 0 0 1 12.25 14h-8.5A1.75 1.75 0 0 1 2 12.25v-8.5C2 2.784 2.784 2 3.75 2Zm6.854-1h4.146a.25.25 0 0 1 .25.25v4.146a.25.25 0 0 1-.427.177L13.03 4.03 9.28 7.78a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042l3.75-3.75-1.543-1.543A.25.25 0 0 1 10.604 1Z'),
  };

  function escapeHtml(/** @type {unknown} */ s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] || c);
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

  /** "<time> ago" with the full date as a tooltip. */
  function timeHtml(/** @type {number} */ ms) {
    if (!ms) return '';
    return `<time title="${escapeHtml(new Date(ms).toLocaleString())}">${escapeHtml(relativeTime(ms))}</time>`;
  }

  const plural = (/** @type {number} */ n, /** @type {string} */ one, /** @type {string} */ many) => `${n} ${n === 1 ? one : many}`;

  /** "3 commits | 6 files changed | 1 contributor" bar. */
  function summaryHtml(/** @type {{ commits: number, truncated?: boolean, filesChanged: number, contributors: number }} */ s) {
    return `
      <div class="summary">
        <span>${ICONS.commit}<strong>${s.commits}${s.truncated ? '+' : ''}</strong> ${s.commits === 1 ? 'commit' : 'commits'}</span>
        <span>${ICONS.file}<strong>${s.filesChanged}</strong> ${s.filesChanged === 1 ? 'file' : 'files'} changed</span>
        <span>${ICONS.people}<strong>${s.contributors}</strong> ${s.contributors === 1 ? 'contributor' : 'contributors'}</span>
      </div>`;
  }

  /** List of changed files as buttons; `data-index` refers to the position in `files`. */
  function fileListHtml(/** @type {{ changeType: string, path: string, oldPath?: string }[]} */ files) {
    const label = /** @type {Record<string, string>} */ ({ A: 'Added', M: 'Modified', D: 'Deleted' });
    return (
      '<ul>' +
      files
        .map((f, i) => {
          const slash = f.path.lastIndexOf('/');
          const dir = slash >= 0 ? f.path.slice(0, slash + 1) : '';
          const name = f.path.slice(slash + 1);
          const renamed = f.oldPath && f.oldPath !== f.path ? ` <span class="dir">(from ${escapeHtml(f.oldPath)})</span>` : '';
          return `<li><button class="file" type="button" data-index="${i}" title="${escapeHtml(label[f.changeType] || '')}: ${escapeHtml(f.path)}. Click to open the diff.">
            <span class="change change-${escapeHtml(f.changeType)}">${escapeHtml(f.changeType)}</span>
            <span class="name">${escapeHtml(name)}</span><span class="dir">${escapeHtml(dir)}</span>${renamed}
          </button></li>`;
        })
        .join('') +
      '</ul>'
    );
  }

  /**
   * GitHub-style commit list grouped by day. Each commit expands to its changed files; clicking a file posts
   * `openDiff`. The host answers `loadFiles` with a `files` message, passed to `showFiles`.
   */
  function commitList(/** @type {HTMLElement} */ container, /** @type {{ postMessage(m: unknown): void }} */ vscode) {
    /** @type {Map<string, { el: Element, loaded: boolean }>} */
    const rows = new Map();

    container.addEventListener('click', (e) => {
      const target = /** @type {HTMLElement} */ (e.target);
      const fileBtn = target.closest('.commit .file');
      if (fileBtn) {
        vscode.postMessage({
          type: 'openDiff',
          commitId: fileBtn.closest('.commit')?.getAttribute('data-id'),
          index: Number(fileBtn.getAttribute('data-index')),
        });
        return;
      }
      const toggle = target.closest('.commit-toggle');
      if (toggle) toggleCommit(/** @type {HTMLElement} */ (toggle.closest('.commit')));
    });

    function toggleCommit(/** @type {HTMLElement} */ el) {
      const id = el.getAttribute('data-id') || '';
      const row = rows.get(id);
      const toggle = /** @type {HTMLElement} */ (el.querySelector('.commit-toggle'));
      const files = /** @type {HTMLElement} */ (el.querySelector('.files'));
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

    return {
      /** Renders commits (oldest first) below optional `prefix` HTML. */
      render(/** @type {any[]} */ commits, /** @type {{ truncated?: boolean, prefix?: string }} */ opts = {}) {
        rows.clear();
        /** @type {Map<string, any[]>} */
        const groups = new Map();
        const dayFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        for (const c of commits) {
          const day = c.time ? dayFmt.format(new Date(c.time)) : 'unknown date';
          if (!groups.has(day)) groups.set(day, []);
          groups.get(day)?.push(c);
        }
        let html = opts.prefix || '';
        if (opts.truncated) html += `<p class="note">Showing the first ${commits.length} commits.</p>`;
        html += '<div class="timeline">';
        for (const [day, list] of groups) {
          html += `<div class="day"><div class="day-header">${ICONS.commit}<span>Commits on ${escapeHtml(day)}</span></div><ol class="commits">`;
          for (const c of list) {
            html += `
              <li class="commit" data-id="${escapeHtml(c.id)}">
                <button class="commit-toggle" type="button" aria-expanded="false" title="Show changed files">
                  <span class="chevron">${ICONS.chevron}</span>
                  <span class="commit-main">
                    <span class="commit-title" title="${escapeHtml(c.body ? `${c.title}\n\n${c.body}` : c.title)}">${escapeHtml(c.title || '(no message)')}</span>
                    <span class="commit-meta"><strong>${escapeHtml(c.author)}</strong> committed ${timeHtml(c.time)}</span>
                  </span>
                  <code class="sha">${escapeHtml(String(c.id).slice(0, 7))}</code>
                </button>
                <div class="files" hidden></div>
              </li>`;
          }
          html += '</ol></div>';
        }
        html += '</div>';
        container.innerHTML = html;
        for (const el of container.querySelectorAll('.commit')) rows.set(el.getAttribute('data-id') || '', { el, loaded: false });
      },

      /** Handles a `files` message from the host. */
      showFiles(/** @type {{ commitId: string, files?: any[], error?: string }} */ msg) {
        const row = rows.get(msg.commitId);
        if (!row) return;
        const files = /** @type {HTMLElement} */ (row.el.querySelector('.files'));
        if (msg.error) {
          row.loaded = false; // retry by collapsing and expanding again
          files.innerHTML = `<div class="files-message error">Couldn't load changed files: ${escapeHtml(msg.error)}</div>`;
        } else if (!msg.files || msg.files.length === 0) {
          files.innerHTML = '<div class="files-message">No file changes in this commit.</div>';
        } else {
          files.innerHTML = fileListHtml(msg.files);
        }
      },
    };
  }

  // @ts-ignore expose to the page scripts
  window.CC = { ICONS, escapeHtml, relativeTime, timeHtml, plural, summaryHtml, fileListHtml, commitList };
})();
