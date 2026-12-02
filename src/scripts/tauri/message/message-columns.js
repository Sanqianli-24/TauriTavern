import { getChatSurfaceParticipantRegistry } from '../../../tauri/main/services/chat-surface/runtime.js';
import { isMobileHost } from '../../util/host-identity.js';
import { findMessagePanels } from './message-panels.js';

const STORY_MIN = 320;
const FRONTENDS_MIN = 280;
const DIVIDER_WIDTH = 24;
const MIN_WIDTH = STORY_MIN + FRONTENDS_MIN + DIVIDER_WIDTH;
const SHARE_KEY = 'tt:chatStoryShare';
const DEFAULT_SHARE = 0.6;

const VIEW = `<style>
    .layout, .story { display: contents; }
    .layout:not([data-split]) > :is(.divider, .frontends) { display: none; }
    .layout[data-split] {
        display: grid;
        grid-template-columns:
            clamp(${STORY_MIN}px, calc((100% - ${DIVIDER_WIDTH}px) * var(--tt-chat-story-share)), calc(100% - ${FRONTENDS_MIN + DIVIDER_WIDTH}px))
            ${DIVIDER_WIDTH}px minmax(${FRONTENDS_MIN}px, 1fr);
    }
    .layout[data-split] > :is(.story, .frontends) {
        display: block;
        min-width: 0;
        max-block-size: calc(var(--tt-chat-viewport-height, var(--doc-height)) * 0.8);
        overflow: auto;
    }
    .layout[data-split] slot { display: flow-root; }
    .layout[data-split][data-overflow] > :is(.story, .frontends) {
        overscroll-behavior-y: contain;
    }
    .divider {
        position: relative;
        align-self: stretch;
        min-height: 44px;
        cursor: col-resize;
        touch-action: pan-y;
        user-select: none;
    }
    .divider::before, .divider::after {
        content: '';
        position: absolute;
        left: 50%;
        transform: translateX(-50%);
    }
    .divider::before {
        inset-block: 0;
        width: 1px;
        background: var(--tt-edge);
    }
    .divider::after {
        top: 10px;
        width: 4px;
        height: 24px;
        border-radius: 4px;
        background: var(--tt-muted);
    }
    .divider:is(:focus-visible, :active)::after { background: var(--tt-accent); }
</style>
<div class="layout">
    <div class="story" id="story"><slot></slot></div>
    <div class="divider" role="separator" aria-orientation="vertical" aria-controls="story" tabindex="0"></div>
    <div class="frontends"><slot></slot></div>
</div>`;

function contentWidth(element) {
    const style = getComputedStyle(element);
    return element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
}

function shareBounds(width) {
    const track = width - DIVIDER_WIDTH;
    return { min: STORY_MIN / track, max: (track - FRONTENDS_MIN) / track };
}

function clampShare(share, { min, max }) {
    return Math.min(max, Math.max(min, share));
}

function distributeNodes(view, content, panels) {
    const storyNodes = [];
    const panelNodes = [];
    for (const node of content.childNodes) {
        if (node instanceof Element || node instanceof Text) {
            (panels?.has(node) ? panelNodes : storyNodes).push(node);
        }
    }
    view.story.assign(...storyNodes);
    view.panels.assign(...panelNodes);
}

export function createMessageColumnsParticipant(root, getDividerLabel) {
    const rows = new Map();
    const observed = new Set();
    const pending = new Set();
    const lastWidths = new WeakMap();
    const columnViews = new WeakMap();
    let viewportHeight = 0;
    let layoutFrame = 0;
    let shareFrame = 0;
    let drag = null;
    const remembered = Number(localStorage.getItem(SHARE_KEY));
    let savedShare = remembered > 0 && remembered < 1 ? remembered : DEFAULT_SHARE;
    let share = savedShare;
    root.style.setProperty('--tt-chat-story-share', String(share));

    function updateDivider(row) {
        const bounds = shareBounds(row.width);
        const divider = row.view.divider;
        divider.setAttribute('aria-valuemin', (bounds.min * 100).toFixed(1));
        divider.setAttribute('aria-valuemax', (bounds.max * 100).toFixed(1));
        divider.setAttribute('aria-valuenow', (clampShare(share, bounds) * 100).toFixed(1));
    }

    function applyShare(value) {
        if (value === share) return;
        share = value;
        root.style.setProperty('--tt-chat-story-share', String(share));
        for (const row of observed) {
            if (row.width >= MIN_WIDTH) updateDivider(row);
        }
    }

    function saveShare(value) {
        applyShare(value);
        savedShare = value;
        localStorage.setItem(SHARE_KEY, String(value));
    }

    function dragShare(event, current) {
        const rect = current.row.view.layout.getBoundingClientRect();
        return clampShare(
            (event.clientX - rect.left - current.gripOffset) / (rect.width - DIVIDER_WIDTH),
            shareBounds(rect.width),
        );
    }

    function cancelDrag(row) {
        if (drag?.row !== row) return;
        cancelAnimationFrame(shareFrame);
        shareFrame = 0;
        drag = null;
        applyShare(savedShare);
    }

    function createView(row) {
        // Manual assignment can switch layouts without removing an iframe from
        // its renderer, writing message markup, or changing light DOM order.
        const shadow = row.content.attachShadow({ mode: 'open', slotAssignment: 'manual' });
        shadow.innerHTML = VIEW;
        const layout = shadow.querySelector('.layout');
        const divider = shadow.querySelector('.divider');
        divider.setAttribute('aria-label', getDividerLabel());
        divider.addEventListener('click', event => event.stopPropagation());
        divider.addEventListener('pointerdown', event => {
            if (drag || !event.isPrimary || event.button !== 0) return;
            divider.focus({ preventScroll: true });
            divider.setPointerCapture(event.pointerId);
            drag = {
                row,
                pointerId: event.pointerId,
                startX: event.clientX,
                gripOffset: event.clientX - divider.getBoundingClientRect().left,
            };
            event.stopPropagation();
        });
        divider.addEventListener('pointermove', event => {
            if (drag?.pointerId !== event.pointerId || drag.row !== row) return;
            cancelAnimationFrame(shareFrame);
            shareFrame = requestAnimationFrame(() => {
                shareFrame = 0;
                applyShare(dragShare(event, drag));
            });
        });
        divider.addEventListener('pointerup', event => {
            if (drag?.pointerId !== event.pointerId || drag.row !== row) return;
            const next = event.clientX === drag.startX ? savedShare : dragShare(event, drag);
            cancelDrag(row);
            if (next !== savedShare) saveShare(next);
        });
        for (const type of ['pointercancel', 'lostpointercapture']) {
            divider.addEventListener(type, event => {
                if (event.pointerId === drag?.pointerId) cancelDrag(row);
            });
        }
        divider.addEventListener('keydown', event => {
            const bounds = shareBounds(row.width);
            const current = clampShare(share, bounds);
            let next;
            switch (event.key) {
                case 'ArrowLeft': next = current - 0.02; break;
                case 'ArrowRight': next = current + 0.02; break;
                case 'Home': next = bounds.min; break;
                case 'End': next = bounds.max; break;
                default: return;
            }
            event.preventDefault();
            saveShare(clampShare(next, bounds));
        });
        const view = { layout, divider, story: shadow.querySelector('.story slot'), panels: shadow.querySelector('.frontends slot') };
        // Watch both the capped row and the natural content, including late iframe height reports.
        for (const target of [layout, view.story, view.panels]) {
            columnViews.set(target, view);
            resizeObserver.observe(target);
        }
        return view;
    }

    function render(row, width) {
        const split = width >= MIN_WIDTH;
        if (split) row.view ??= createView(row);
        if (!row.view) return;

        row.width = width;
        if (!split) cancelDrag(row);
        distributeNodes(row.view, row.content, split ? row.panels : null);
        row.element.toggleAttribute('data-tt-message-columns', split);
        row.view.layout.toggleAttribute('data-split', split);
        if (split) updateDivider(row);
    }

    function flushLayout() {
        layoutFrame = 0;
        const available = contentWidth(root);
        const layouts = [];
        for (const row of pending) {
            if (row.dirty) {
                row.dirty = false;
                row.panels = row.ready ? findMessagePanels(row.content) : null;
                if (row.panels && !observed.has(row)) {
                    observed.add(row);
                    resizeObserver.observe(row.content);
                } else if (!row.panels && observed.delete(row)) {
                    resizeObserver.unobserve(row.content);
                    lastWidths.delete(row.content);
                }
            }
            const width = row.panels ? contentWidth(row.content) : 0;
            // The reading-width cap is on the message. Subtract its existing
            // avatar, borders and padding from the full chat width.
            layouts.push([row, width > 0 ? Math.floor(available - row.element.offsetWidth + width) : 0]);
        }
        pending.clear();
        for (const [row, width] of layouts) render(row, width);
    }

    function schedule(row) {
        pending.add(row);
        if (!layoutFrame) layoutFrame = requestAnimationFrame(flushLayout);
    }

    const resizeObserver = new ResizeObserver(entries => {
        const views = new Set();
        for (const { target, contentRect } of entries) {
            const view = columnViews.get(target);
            if (view) {
                views.add(view);
                continue;
            }
            const { width, height } = contentRect;
            if (target === root && height !== viewportHeight) {
                viewportHeight = height;
                root.style.setProperty('--tt-chat-viewport-height', `${height}px`);
            }
            if (lastWidths.get(target) === width) continue;
            lastWidths.set(target, width);
            if (target === root) {
                for (const row of observed) schedule(row);
            } else if (rows.has(target)) {
                schedule(rows.get(target));
            }
        }
        for (const { layout, story, panels } of views) {
            const split = layout.hasAttribute('data-split');
            const panes = [story.parentElement, panels.parentElement];
            const overflowing = panes.filter(pane => split && pane.scrollHeight > pane.clientHeight);
            layout.toggleAttribute('data-overflow', overflowing.length > 0);
            for (const pane of panes) {
                if (overflowing.includes(pane)) pane.tabIndex = 0;
                else pane.removeAttribute('tabindex');
            }
        }
    });
    resizeObserver.observe(root);

    const observer = new MutationObserver(records => {
        for (const { target, type, attributeName } of records) {
            const element = target instanceof Element ? target : target.parentElement;
            const content = element?.closest('.mes_text');
            const row = rows.get(content);
            if (!row || (!row.ready && !row.view)) continue;
            // Iframe height reports update nested inline styles. Width
            // observation handles geometry without rescanning on each report.
            if (type === 'attributes' && attributeName === 'style' && element.parentElement !== content) continue;
            row.dirty = true;
            schedule(row);
        }
    });
    observer.observe(root, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'hidden', 'style', 'data-xb-final', 'data-xb-hash', 'data-tt-frontend-source-handoff'],
    });

    return {
        id: 'tauritavern/message-columns',
        protocolVersion: 1,
        didMount({ element, content }) {
            if (!element.matches('[is_user="false"][is_system="false"]:not(.smallSysMes)')) return;
            const row = { element, content, ready: false, dirty: false, panels: null, view: null, width: 0 };
            rows.set(content, row);
            return () => {
                cancelDrag(row);
                pending.delete(row);
                if (observed.delete(row)) resizeObserver.unobserve(content);
                if (row.view) {
                    for (const target of [row.view.layout, row.view.story, row.view.panels]) {
                        resizeObserver.unobserve(target);
                        columnViews.delete(target);
                    }
                }
                lastWidths.delete(content);
                rows.delete(content);
            };
        },
        didCommitContent({ content }) {
            const row = rows.get(content);
            if (!row) return;
            row.ready = true;
            row.dirty = true;
            schedule(row);
            return () => {
                row.ready = false;
                row.dirty = true;
                schedule(row);
            };
        },
    };
}

export function installChatMessageColumns(root, getDividerLabel) {
    if (isMobileHost() && Math.min(screen.width, screen.height) >= 600
        && typeof HTMLSlotElement.prototype.assign === 'function' && 'slotAssignment' in ShadowRoot.prototype) {
        getChatSurfaceParticipantRegistry().register(createMessageColumnsParticipant(root, getDividerLabel));
    }
}
