import { HTML_CODE_PREVIEW_SELECTOR } from '../../html-code-preview.js';
import { JSR_FRONTEND_SELECTOR, LWB_FRONTEND_SELECTOR } from './mes-text-content.js';

const RENDERED_FRONTEND = [JSR_FRONTEND_SELECTOR, LWB_FRONTEND_SELECTOR, HTML_CODE_PREVIEW_SELECTOR].join(', ');
const FRONTEND_WITH_SOURCE_SIBLING = [LWB_FRONTEND_SELECTOR, HTML_CODE_PREVIEW_SELECTOR].join(', ');
const PANEL_CONTAINERS = 'article, aside, details, div, dl, fieldset, form, section, table';
const PANEL_NAME = /(?:^|[-_])(?:status(?:[-_]?(?:bar|card|panel|box))?|stats?[-_]?(?:card|panel|bar)|state[-_]?(?:card|panel)|hud)$/i;
const PANEL_TITLE = /^(?:角色|人物|当前)?(?:状态(?:栏|卡|面板)?|属性(?:面板|卡)?|(?:character\s+)?status(?:\s+(?:bar|card|panel))?|stats)$/i;
const CONTROL = 'button, input:not([type="hidden"]), select, textarea, [role="button"]';
const METRIC = 'progress, meter, [role="progressbar"], [role="meter"]';

function isHidden(element) {
    return element.hasAttribute('hidden') || element.classList.contains('hidden!')
        || element.classList.contains('displayNone') || element.style?.display === 'none';
}

function hasReadableContent(node) {
    if (node instanceof Text) {
        return node.data.trim() !== '';
    }
    if (!(node instanceof Element) || isHidden(node) || node.matches('br, hr, style, script, template, link, meta')) {
        return false;
    }
    return node.matches('img, svg, canvas, iframe, video, audio, input, select, textarea, progress, meter')
        || [...node.childNodes].some(hasReadableContent);
}

function isRenderedFrontend(element) {
    if (element.matches(RENDERED_FRONTEND)) {
        return true;
    }
    // A formatter or extension can wrap a standalone renderer in a paragraph or block.
    return element.matches('p, div, section, aside') && element.querySelector(RENDERED_FRONTEND)
        && [...element.childNodes].every(node => !hasReadableContent(node)
            || (node instanceof Element && (isRendererSource(node) || isRenderedFrontend(node))));
}

function isInlinePanel(element) {
    if (element.matches('button, progress, meter')) {
        return true;
    }
    if (!element.matches(PANEL_CONTAINERS)) {
        return false;
    }

    const heading = element.querySelector(':scope > :is(header, h1, h2, h3, h4, h5, h6, legend, summary)');
    const first = element.firstElementChild;
    const label = element.getAttribute('aria-label') ?? heading?.textContent
        ?? (first?.matches('b, strong, div, span') ? first.textContent : '');
    const title = label.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (element.matches('[role="status"]') || [element.id, ...element.classList].some(name => PANEL_NAME.test(name))
        || PANEL_TITLE.test(title)) {
        return true;
    }

    if (element.matches('table')) {
        return false;
    }
    if (element.matches('form, fieldset')) {
        return element.querySelector(CONTROL) !== null;
    }
    if (element.querySelector('p, blockquote, pre, q')) {
        return false;
    }

    const attributes = element.matches('dl') ? element : element.querySelector('dl');
    const hasAttributes = attributes?.querySelectorAll(':scope > dt').length >= 2
        && attributes.querySelectorAll(':scope > dd').length >= 2;
    return hasAttributes || element.querySelector(METRIC) !== null || element.querySelectorAll(CONTROL).length >= 2;
}

function isRendererSource(element) {
    const frontend = element.previousElementSibling;
    return element.matches('pre')
        && frontend?.matches(FRONTEND_WITH_SOURCE_SIBLING)
        && (isHidden(element) || element.matches('[data-xb-final], [data-xb-hash]'));
}

/**
 * Recognize independent blocks in the final formatted message. The original
 * DOM stays in source order for extension selectors and renderer bookkeeping.
 */
export function findMessagePanels(content) {
    if (content.querySelector('.edit_textarea, .reasoning_edit_textarea')) {
        return null;
    }

    const panels = new Set();
    let hasBody = false;
    let hasPanel = false;
    for (const node of content.childNodes) {
        if (node instanceof HTMLElement && isRendererSource(node)) {
            panels.add(node);
        } else if (node instanceof HTMLElement && !isHidden(node) && isRenderedFrontend(node)) {
            // A parked renderer still owns its place, even when its size
            // placeholder holds no text and the iframe is absent.
            panels.add(node);
            hasPanel = true;
        } else if (node instanceof HTMLElement && !isHidden(node) && isInlinePanel(node)) {
            panels.add(node);
            hasPanel ||= hasReadableContent(node);
        } else if (!(node instanceof Element && node.matches('pre[data-tt-frontend-source-handoff]'))) {
            hasBody ||= hasReadableContent(node);
        }
    }
    return hasBody && hasPanel ? panels : null;
}
