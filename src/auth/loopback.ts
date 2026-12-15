import * as vscode from 'vscode';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { errorPage, successPage, type PageDetail } from './loginPages';

export interface AuthorizationRequest<T> {
  /** AWS sign-in page to open in the browser. */
  url: string;
  /** OAuth state value that AWS must echo back on the redirect. */
  state: string;
  /** Exchanges the authorization code for a result; `details` are shown on the confirmation page. */
  finish(code: string): Promise<{ result: T; details: PageDetail[] }>;
}

const LOGIN_TIMEOUT_MS = 10 * 60_000;

/**
 * Runs an OAuth authorization-code sign-in in the user's browser.
 *
 * Opens the AWS sign-in page directly. After the user signs in, AWS redirects the browser to
 * http://127.0.0.1:<port>/oauth/callback, where this function picks up the code, finishes the sign-in,
 * and shows a short "you can return to VS Code" page. The listener accepts a single callback and
 * shuts down afterwards.
 */
export async function authorizeInBrowser<T>(
  title: string,
  begin: (redirectUri: string) => Promise<AuthorizationRequest<T>>,
): Promise<T> {
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;

  const close = () =>
    setTimeout(() => {
      server.close();
      server.closeAllConnections();
    }, 1000);

  let request: AuthorizationRequest<T>;
  try {
    request = await begin(redirectUri);
  } catch (err) {
    close();
    throw err;
  }

  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: true },
    (_progress, cancel) =>
      new Promise<T>((resolve, reject) => {
        let settled = false;
        const settle = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cancelSub.dispose();
          close();
          fn();
        };
        const timer = setTimeout(
          () => settle(() => reject(new Error('Timed out waiting for sign-in in the browser. Please try again.'))),
          LOGIN_TIMEOUT_MS,
        );
        const cancelSub = cancel.onCancellationRequested(() => settle(() => reject(new vscode.CancellationError())));

        server.on('request', (req, res) => {
          const send = (status: number, html: string) => {
            res.writeHead(status, {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'Referrer-Policy': 'no-referrer',
              'X-Frame-Options': 'DENY',
            });
            res.end(html);
          };

          const url = new URL(req.url ?? '/', redirectUri);
          // Only accept the OAuth redirect, addressed exactly to our loopback origin.
          if (req.method !== 'GET' || url.pathname !== '/oauth/callback' || req.headers.host !== `127.0.0.1:${port}`) {
            res.writeHead(404).end();
            return;
          }
          if (settled) return send(410, errorPage('This sign-in has already finished. Return to VS Code.'));

          const error = url.searchParams.get('error');
          if (error) {
            const description = url.searchParams.get('error_description');
            const message = description ? `${error}: ${description}` : error;
            send(400, errorPage(message));
            return settle(() => reject(new Error(`Sign-in failed: ${message}`)));
          }
          const code = url.searchParams.get('code');
          if (!code || url.searchParams.get('state') !== request.state) {
            // Stale or forged redirect: ignore it and keep waiting for the real one.
            return send(400, errorPage('This sign-in link is invalid or has expired.'));
          }

          request.finish(code).then(
            ({ result, details }) => {
              send(200, successPage(details));
              settle(() => resolve(result));
            },
            (err: Error) => {
              send(500, errorPage(describeError(err)));
              settle(() => reject(err));
            },
          );
        });

        void vscode.env.openExternal(vscode.Uri.parse(request.url)).then(async (opened) => {
          if (!opened) {
            await vscode.env.clipboard.writeText(request.url);
            void vscode.window.showInformationMessage(
              'Could not open your browser. The AWS sign-in link was copied to the clipboard.',
            );
          }
        });
      }),
  );
}

/** AWS OAuth errors often carry the useful text in `error_description` while `message` is "UnknownError". */
export function describeError(err: unknown): string {
  const e = err as { message?: string; error_description?: string; name?: string };
  const message = e?.message && e.message !== 'UnknownError' ? e.message : e?.error_description;
  return message || e?.name || String(err);
}
