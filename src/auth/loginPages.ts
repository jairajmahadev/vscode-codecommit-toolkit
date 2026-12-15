/**
 * The only pages the extension serves itself: the confirmation shown after AWS redirects back to
 * the loopback callback. All actual sign-in happens on AWS's own pages.
 *
 * Styled after Cloudscape, the open-source design system used by the AWS console
 * (typography, color tokens, top navigation, containers, alerts, key-value pairs).
 */

export interface PageDetail {
  label: string;
  value: string;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const STYLE = `
  :root {
    color-scheme: light dark;
    --font: "Open Sans", "Helvetica Neue", Roboto, Arial, sans-serif;
    --page-bg: #f2f3f3;
    --container-bg: #ffffff;
    --container-shadow: 0 1px 1px 0 rgba(0, 28, 36, .3), 1px 1px 1px 0 rgba(0, 28, 36, .15), -1px 1px 1px 0 rgba(0, 28, 36, .15);
    --divider: #e9ebed;
    --text: #000716;
    --text-secondary: #5f6b7a;
    --label: #414d5c;
    --nav-bg: #0f1b2a;
    --nav-text: #ffffff;
    --link: #0972d3;
    --success: #037f0c;
    --success-bg: #f2fcf3;
    --error: #d91515;
    --error-bg: #fff7f7;
    --code-bg: #f4f4f4;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --page-bg: #0f1b2a;
      --container-bg: #192534;
      --container-shadow: 0 1px 1px 0 rgba(0, 7, 22, .5);
      --divider: #414d5c;
      --text: #d1d5db;
      --text-secondary: #8d99a8;
      --label: #b6bec9;
      --nav-bg: #000716;
      --link: #539fe5;
      --success: #29ad32;
      --success-bg: #001a02;
      --error: #ff5d64;
      --error-bg: #1a0000;
      --code-bg: #0f1b2a;
    }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; }
  body {
    background: var(--page-bg); color: var(--text);
    font-family: var(--font); font-size: 14px; line-height: 20px;
    -webkit-font-smoothing: antialiased;
  }

  /* Top navigation */
  .top-nav {
    display: flex; align-items: center; gap: 12px; height: 56px; padding: 0 24px;
    background: var(--nav-bg); color: var(--nav-text);
  }
  .top-nav .logo { width: 28px; height: 28px; flex: none; }
  .top-nav .title { font-size: 18px; font-weight: 700; line-height: 22px; }
  .top-nav .subtitle { margin-left: 4px; font-size: 14px; color: #b6bec9; }

  /* Content layout */
  .content { max-width: 640px; margin: 0 auto; padding: 40px 24px; }
  h1 { margin: 0 0 4px; font-size: 28px; line-height: 36px; font-weight: 700; letter-spacing: -.01em; }
  .description { margin: 0 0 24px; color: var(--text-secondary); }

  /* Alert */
  .alert {
    display: flex; gap: 8px; padding: 8px 16px; margin-bottom: 20px;
    border: 1px solid currentColor; border-left-width: 4px; border-radius: 2px;
  }
  .alert.success { color: var(--success); background: var(--success-bg); }
  .alert.error { color: var(--error); background: var(--error-bg); }
  .alert svg { flex: none; width: 16px; height: 16px; margin-top: 2px; }
  .alert .alert-body { color: var(--text); }
  .alert .alert-header { font-weight: 700; }

  /* Container */
  .container { background: var(--container-bg); box-shadow: var(--container-shadow); border-radius: 0; }
  .container-header { padding: 12px 20px; border-bottom: 1px solid var(--divider); }
  .container-header h2 { margin: 0; font-size: 18px; line-height: 22px; font-weight: 700; }
  .container-body { padding: 16px 20px 20px; }

  /* Key-value pairs */
  .kv { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px 32px; margin: 0; }
  .kv div { min-width: 0; }
  .kv dt { margin-bottom: 2px; color: var(--label); font-weight: 700; }
  .kv dd { margin: 0; overflow-wrap: anywhere; }

  .next-steps { margin: 20px 0 0; color: var(--text-secondary); }
  code { font-family: Monaco, Menlo, Consolas, "Courier Prime", Courier, "Courier New", monospace; font-size: 12px;
         padding: 1px 4px; background: var(--code-bg); border-radius: 2px; }
`;

// CodeCommit Toolkit logo (see resources/logo.svg): pull request symbol on a blue tile.
const LOGO = `<svg class="logo" viewBox="0 0 28 28" aria-hidden="true">
  <rect width="28" height="28" rx="4" fill="#0972d3"/>
  <g fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="9" cy="7.5" r="2.3"/><circle cx="9" cy="20.5" r="2.3"/><path d="M9 9.8v8.4"/>
    <circle cx="19" cy="20.5" r="2.3"/><path d="M19 18.2v-6.7a3 3 0 0 0-3-3h-3.5"/><path d="M14.5 6l-2.5 2.5 2.5 2.5"/>
  </g>
</svg>`;

const ICON_SUCCESS = `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="M5 8.2l2 2 4-4.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_ERROR = `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="M5.5 5.5l5 5M10.5 5.5l-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;

function layout(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} | CodeCommit Toolkit</title>
<style>${STYLE}</style>
</head>
<body>
<header class="top-nav">
  ${LOGO}
  <span class="title">CodeCommit Toolkit</span>
  <span class="subtitle">for VS Code</span>
</header>
<main class="content">
${body}
</main>
</body>
</html>`;
}

function detailsList(details: PageDetail[]): string {
  return `<dl class="kv">${details
    .map((d) => `<div><dt>${escapeHtml(d.label)}</dt><dd>${escapeHtml(d.value)}</dd></div>`)
    .join('')}</dl>`;
}

export function successPage(details: PageDetail[]): string {
  return layout(
    'Signed in',
    `<h1>Sign-in complete</h1>
<p class="description">CodeCommit Toolkit is now connected to your AWS account.</p>
<div class="alert success" role="status">
  ${ICON_SUCCESS}
  <div class="alert-body">
    <div class="alert-header">You're signed in</div>
    You can close this tab and return to VS Code.
  </div>
</div>
<section class="container">
  <div class="container-header"><h2>Session details</h2></div>
  <div class="container-body">
    ${detailsList(details)}
  </div>
</section>`,
  );
}

export function errorPage(message: string): string {
  return layout(
    'Sign-in failed',
    `<h1>Sign-in failed</h1>
<p class="description">CodeCommit Toolkit couldn't complete the sign-in.</p>
<div class="alert error" role="alert">
  ${ICON_ERROR}
  <div class="alert-body">
    <div class="alert-header">Error</div>
    ${escapeHtml(message)}
  </div>
</div>
<p class="next-steps">Return to VS Code and sign in again.</p>`,
  );
}
