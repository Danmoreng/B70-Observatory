import type { AgentTimelineItem } from '@observatory/contracts';
import { t } from './i18n.js';

export interface TimelineViewport {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function isTimelineNearEnd(viewport: TimelineViewport, threshold = 36): boolean {
  return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= threshold;
}

export function newTimelineItemCount(previous: number, current: number): number {
  return Math.max(0, current - previous);
}

/** Omit only obsolete screenshot boilerplate explicitly removed from the UI.
 * Original trace records remain stored; DOM reports, diagnostics and errors stay visible.
 */
export function timelineToolOutput(item: AgentTimelineItem): string {
  const text = item.outputText ?? '';
  if (!item.toolName?.startsWith('browser_') || !item.images?.length || item.state === 'error')
    return text;
  const output = text
    .replace(
      /(?:^|\n)Current screenshot: \d+×\d+\. The same image is shown in the transcript\.\s*$/,
      ''
    )
    .trim();
  if (
    item.toolName === 'browser_action' &&
    /^(?:Page reloaded\.|Clicked at -?\d+,-?\d+\.|Typed \d+ characters\.|Pressed key [^\n]+\.|Scrolled element into view\.|Scrolled by -?\d+px\.)$/.test(
      output
    )
  )
    return '';
  if (
    item.toolName === 'browser_resize' &&
    /^Preview resized without reload: \d+×\d+\.$/.test(output)
  )
    return '';
  if (item.toolName === 'browser_open') {
    const opened = output.match(/^Opened preview \((chromium|firefox)\): ([^\n]+)\.$/);
    if (opened) {
      const [url, ...title] = opened[2]!.split(' · Title: ');
      return JSON.stringify({ browser: opened[1], url, title: title.join(' · Title: ') });
    }
  }
  if (
    item.toolName === 'browser_screenshot' &&
    /^Screenshot "[^\n]+\. Returned image to agent\.$/.test(output)
  )
    return output.includes('height clipped to 8192 px') ? t('agent.screenshotClipped') : '';
  return output;
}
