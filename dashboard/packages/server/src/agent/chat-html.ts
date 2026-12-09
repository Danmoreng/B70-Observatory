import sanitizeHtml from 'sanitize-html';

// The preview endpoint is also safe to open directly. Its CSP has its own
// sandbox, not merely the sandbox the dashboard puts on its iframe.
export const CHAT_HTML_CSP =
  "sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

export function renderChatHtml(fragment: string): string {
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
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="dark">' +
    '<style>' +
    ':root{color-scheme:dark;--bg:#101112;--panel:#181a1d;--raised:#202327;' +
    '--border:#30343a;--text:#edf2f7;--dim:#9aa4b2;--accent:#14b8a6}' +
    'html,body{background:transparent}' +
    "body{margin:0;padding:0;font:14px/1.5 'Segoe UI',system-ui,sans-serif;color:var(--text);overflow-wrap:anywhere}" +
    '*,*::before,*::after{box-sizing:border-box}' +
    'body > :first-child{margin-block-start:0}body > :last-child{margin-block-end:0}' +
    '</style></head><body>' +
    clean +
    '</body></html>'
  );
}
