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
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>body{margin:0;padding:14px;box-sizing:border-box;font:14px/1.45 system-ui;color:#172131;background:#fcfdff;overflow-wrap:anywhere}*,*::before,*::after{box-sizing:border-box}</style>' +
    '</head><body>' +
    clean +
    '</body></html>'
  );
}
