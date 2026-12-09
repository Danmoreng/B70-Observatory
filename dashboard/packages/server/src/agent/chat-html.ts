import { randomBytes } from 'node:crypto';
import sanitizeHtml from 'sanitize-html';

// The preview endpoint is also safe to open directly. Its CSP has its own
// sandbox, not merely the sandbox the dashboard puts on its iframe.
// A nonce authorizes only this fixed layout observer. Agent HTML cannot
// provide scripts, and the frame still has an opaque origin.
const RESIZE_SCRIPT = `document.addEventListener('DOMContentLoaded', () => {
  if (parent === window) return;
  const content = document.body.firstElementChild;
  const parentOrigin = location.origin;
  let previous = 0;
  const measure = () => {
    const height = Math.ceil(Math.max(content.getBoundingClientRect().height, content.scrollHeight));
    if (height === previous) return;
    previous = height;
    parent.postMessage({type:'observatory:chat-preview-height',height}, parentOrigin);
  };
  new ResizeObserver(measure).observe(content);
  measure();
});`;

export function renderChatHtml(fragment: string) {
  const nonce = randomBytes(18).toString('base64');
  const csp =
    `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; ` +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
  const clean = sanitizeHtml(fragment, {
    allowedTags: [
      'article',
      'aside',
      'blockquote',
      'br',
      'caption',
      'code',
      'col',
      'colgroup',
      'dd',
      'details',
      'div',
      'dl',
      'dt',
      'em',
      'figcaption',
      'figure',
      'footer',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'header',
      'hr',
      'li',
      'main',
      'mark',
      'meter',
      'ol',
      'p',
      'pre',
      'progress',
      's',
      'section',
      'small',
      'span',
      'strong',
      'style',
      'summary',
      'table',
      'tbody',
      'td',
      'th',
      'thead',
      'tr',
      'ul',
    ],
    allowedAttributes: {
      '*': ['class', 'id', 'style', 'title', 'role', 'aria-label', 'dir', 'lang'],
      details: ['open'],
      td: ['colspan', 'rowspan'],
      th: ['colspan', 'rowspan', 'scope'],
      progress: ['value', 'max'],
      meter: ['value', 'min', 'max', 'low', 'high', 'optimum'],
    },
    // CSS can style this document only. CSP prevents CSS resource requests.
    allowVulnerableTags: true,
    parseStyleAttributes: false,
  });
  // Match the chat's dark palette and type (web/src/styles.css). Keep the
  // document canvas transparent; an authored component can still pick a fill.
  const html =
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="dark">' +
    '<style>' +
    ':root{color-scheme:dark;--bg:#101112;--panel:#181a1d;--raised:#202327;' +
    '--border:#30343a;--text:#edf2f7;--dim:#9aa4b2;--accent:#14b8a6}' +
    'html,body{background:transparent}' +
    "body{margin:0;padding:0;font:14px/1.5 'Segoe UI',system-ui,sans-serif;color:var(--text);overflow-wrap:anywhere}" +
    '*,*::before,*::after{box-sizing:border-box}' +
    'body > div{display:flow-root}body > div > :first-child{margin-block-start:0}body > div > :last-child{margin-block-end:0}' +
    `</style><script nonce="${nonce}">${RESIZE_SCRIPT}</script></head><body><div>` +
    clean +
    '</div></body></html>';
  return { html, csp };
}
