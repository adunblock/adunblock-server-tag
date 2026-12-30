import type { ScriptAttributes } from './types.js';

/**
 * The default `injectPosition`: right after the opening `<head>` tag, so the
 * tag comes above any ad code in the page. Any other value is a piece of the
 * page's own HTML, and the tag goes before its first occurrence.
 */
export const HEAD_START = '<head>';

/**
 * Start tags of one element, in page order, skipping commented-out ones.
 * Every alternative also ends at the end of the input, so an unclosed comment,
 * quote or tag can't make the scan start over and over on a large page.
 */
function startTags(html: string, name: string): Array<{ text: string; end: number }> {
  const pattern = new RegExp(
    `<!--[\\s\\S]*?(?:-->|$)|<${name}(?=[\\s/>])(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^'">]+)*(?:>|$)`,
    'gi'
  );
  return Array.from(html.matchAll(pattern))
    .filter(([text]) => !text.startsWith('<!--') && text.endsWith('>'))
    .map(match => ({ text: match[0], end: match.index! + match[0].length }));
}

/**
 * Whether the page already loads the client: a `<script>` with one of the
 * list's URLs (however the page printed it), or with the same `data-code`,
 * which a page the app cached before the script URL changed still carries.
 */
export function hasServerTag(
  html: string,
  scripts: string[],
  attributes: ScriptAttributes
): boolean {
  const marks = scripts.filter(Boolean);
  if (attributes['data-code']) marks.push(`data-code="${attributes['data-code']}"`);
  return startTags(html, 'script').some(tag => marks.some(mark => tag.text.includes(mark)));
}

/**
 * Where the tag goes, or -1 when the page has no such place. `<head>` may be
 * left out of an HTML page, and then the tag goes right after `<html>`. HTML
 * with neither is a fragment, not a page, and is left alone.
 */
export function insertionIndex(html: string, position: string): number {
  if (position !== HEAD_START) return html.indexOf(position);
  const tag = startTags(html, 'head')[0] ?? startTags(html, 'html')[0];
  return tag ? tag.end : -1;
}
