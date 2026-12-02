import assert from 'node:assert/strict';
import test from 'node:test';
import { computeAccessibleDescription, computeAccessibleName } from 'dom-accessibility-api';
import { applyV8RegexTasks } from '../../src/scripts/tauri/regex/v8-regex-worker.js';
import { HOSTS } from '../helpers/host-identity.mjs';
import { createBrowserRuntime } from './runtime.mjs';

async function openRuntime(t, { identity, bounded = false } = {}) {
    const runtime = await createBrowserRuntime({ identity });
    const { window, getModule, load, startHost } = runtime;
    t.after(() => window.happyDOM.close());
    if (bounded) {
        const invoke = window.__TAURI__.core.invoke;
        window.__TAURI__.core.invoke = async (command, ...args) => {
            const result = await invoke(command, ...args);
            return command === 'get_tauritavern_settings' ? { ...result, chat_virtualization_enabled: true } : result;
        };
    }
    // Run the real regex evaluator; only the worker transport is replaced.
    window.Worker = class {
        postMessage({ tasks }) {
            const result = applyV8RegexTasks(tasks, script => this.onmessage({ data: { type: 'script-start', ...script } }));
            queueMicrotask(() => this.onmessage({ data: { type: 'result', tasks: result } }));
        }
        terminate() {}
    };
    await startHost();
    const script = (await load('script.js')).namespace;
    script.reloadMarkdownProcessor();
    getModule('scripts/chats.js').namespace.addDOMPurifyHooks();
    getModule('tauri/main/services/chat-surface/chat-virtualization-state.js').namespace
        .initializeChatVirtualization({ chat_virtualization_enabled: bounded });
    const { power_user } = getModule('scripts/power-user.js').namespace;
    const { extension_settings } = getModule('scripts/extensions.js').namespace;
    const formatter = getModule('scripts/st-context.js').namespace.getContext().messageFormatter;
    return { ...runtime, script, power_user, extension_settings, formatter };
}

const message = (mes, extra = {}) => ({
    name: 'Alice', mes, is_user: false, is_system: false,
    send_date: '2026-01-01T12:00:00Z', extra,
});

for (const bounded of [false, true]) {
    test(`tablet projects independent panels within their original reply (${bounded ? 'bounded' : 'static'} chat)`, async t => {
        const { script, window } = await openRuntime(t, { identity: HOSTS.android, bounded });
        const { document } = window;
        // happy-dom supplies DOM and slotting, but does not compute layout.
        const style = document.createElement('style');
        style.textContent = '#chat, .mes_text { padding: 0px; } #chat { row-gap: 0px; } .mes { margin: 0px; }';
        document.head.append(style);
        const sizes = {
            clientWidth: [['#chat', 920], ['.mes_text', 700]],
            offsetWidth: [['#chat', 920], ['.mes', 780]],
            offsetHeight: [['#chat', 600]],
        };
        for (const [property, measurements] of Object.entries(sizes)) {
            const original = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, property);
            Object.defineProperty(window.HTMLElement.prototype, property, {
                ...original,
                get() {
                    return measurements.find(([selector]) => this.matches(selector))?.[1] ?? original.get.call(this);
                },
            });
        }
        const layout = async () => {
            await new Promise(resolve => setImmediate(resolve));
            await new Promise(resolve => window.requestAnimationFrame(resolve));
            await new Promise(resolve => window.requestAnimationFrame(resolve));
        };
        const story = 'She drew the curtains.';
        const prose = `${story}\n\n<details><summary>Earlier in the story</summary><p>She found the key.</p></details>\n\n\`\`\`text\nA code example\n\`\`\``;
        const status = '<details><summary>角色状态</summary><dl><dt>体力</dt><dd>80</dd><dt>心情</dt><dd>平静</dd></dl></details>';
        const reply = message(prose);
        script.chat.push(reply, message(status));
        await script.printMessages();
        await layout();
        const body = document.querySelector('#chat > .mes[mesid="0"] .mes_text');
        assert.equal(body.shadowRoot, null);
        assert.equal(document.querySelector('#chat > .mes[mesid="1"] .mes_text').shadowRoot, null);

        const renderer = document.createElement('div');
        renderer.className = 'TH-render';
        renderer.innerHTML = '<div class="tt-runtime-ghost" style="height: 120px"></div>';
        body.insertBefore(renderer, body.querySelector('details'));
        body.insertAdjacentHTML('beforeend', status);
        const source = [...body.childNodes];
        const originalHtml = body.innerHTML;
        await layout();

        assert.ok(body.shadowRoot, 'the reply should split when a renderer and a status card arrive');
        const [storySlot, frontendSlot] = body.shadowRoot.querySelectorAll('slot');
        assert.deepEqual(Array.from(body.childNodes), source);
        assert.equal(body.innerHTML, originalHtml);
        assert.deepEqual(Array.from(frontendSlot.assignedElements()), [renderer, body.lastElementChild]);
        assert.ok(storySlot.assignedElements().some(node => node.textContent.includes(story)));
        assert.ok(storySlot.assignedElements().includes(body.querySelector('details')));
        assert.ok(storySlot.assignedElements().includes(body.querySelector('pre')));

        const nextText = `The scene continues.\n\n${status}`;
        reply.mes = nextText;
        script.updateMessageBlock(0, reply, { transient: true });
        await layout();
        assert.equal(body.closest('.mes').hasAttribute('data-tt-message-columns'), false);
        assert.ok(storySlot.assignedElements().includes(body.querySelector('details')));
        await script.finalizeMessageContent(0);
        await layout();
        assert.ok(frontendSlot.assignedElements().includes(body.querySelector('details')));
        assert.equal(script.chat[0].mes, nextText);
    });
}

test('sync and batch formatting produce the same sanitized HTML, including empty regex results', async t => {
    const { window, script, getModule, extension_settings, formatter } = await openRuntime(t);
    const { regex_placement } = getModule('scripts/extensions/regex/engine.js').namespace;
    extension_settings.regex = [
        ['before', '/BEFORE/g', '**REGEX**'], ['erase', '/ERASE/g', ''],
    ].map(([id, findRegex, replaceString]) => ({
        id, scriptName: id, findRegex, replaceString, trimStrings: [],
        placement: [regex_placement.AI_OUTPUT], markdownOnly: true, substituteRegex: 0,
    }));
    formatter.addHook(text => text.replace('RAW', 'BEFORE'), { stage: formatter.stage.BEFORE_REGEX });
    formatter.addHook(text => text.replace('REGEX', 'DISPLAY') || '**restored**', { stage: formatter.stage.AFTER_REGEX });
    formatter.addHook(html => html + '<span onclick="bad()">formatted</span><script>bad()</script>');
    script.chat.push(message('RAW'), message('ERASE'));
    const expected = script.chat.map((item, id) => formatter.format(item.mes, item.name, false, false, id));
    await script.printMessages();
    const bodies = [...window.document.querySelectorAll('#chat > .mes .mes_text')];
    assert.deepEqual(bodies.map(body => body.innerHTML), Array.from(expected));
    assert.deepEqual(bodies.map(body => body.querySelector('strong')?.textContent), ['DISPLAY', 'restored']);
    assert.equal(bodies[0].querySelector('span')?.textContent, 'formatted');
    assert.ok(bodies.every(body => !body.querySelector('script, [onclick]')));
});

test('streaming formats each version by blocks into the HTML of the whole message', async t => {
    const { window, script, power_user, getModule, extension_settings } = await openRuntime(t);
    const { regex_placement } = getModule('scripts/extensions/regex/engine.js').namespace;
    extension_settings.regex = [{
        id: 'spanning', scriptName: 'Spanning replacement', findRegex: '/START[\\s\\S]*?END/g',
        replaceString: '**Matched**', trimStrings: [], placement: [regex_placement.AI_OUTPUT],
        markdownOnly: true, substituteRegex: 0,
    }];
    power_user.auto_fix_generated_markdown = true;
    script.chat.push(message(''));
    // Showdown numbers repeated heading ids within each block; nothing else may differ.
    const normalize = html => {
        const root = window.document.createElement('div');
        root.innerHTML = html;
        root.querySelectorAll('h1, h2, h3').forEach(heading => heading.removeAttribute('id'));
        [...root.childNodes].filter(node => node.nodeType === 3 && !node.data.trim()).forEach(node => node.remove());
        return root.innerHTML;
    };
    const replies = [
        'He nods.\n\n* first\n\n* second\n\nShe "smiles".\n\n> quoted\n\n> still quoted\n\n# Title\n\nAfter.\n\n# Title',
        'Code:\n\n```js\nconst a = 1;\n\nconst b = "x";\n```\n\nDone with `one\n\ntwo` ticks.',
        '<details><summary>Status</summary>\n\n**HP** 10\n\n</details>\n\n<div>\nopen\n\nstill open',
        '<content>\nFirst part.\n\nSecond *part\n\ncontinues* here.\n</content>\n\n<b>bold\n\nstill bold</b>\n\nx < y\n\n"q" > z',
        'Thinking aloud\n</think>\nAnswer.\n\n<!-- note\n\n-->\n\n<style>\n.a {}\n\n.b {}\n</style>\n\nAfter.',
        'See [it][ref].\n\nMore.\n\n[ref]: https://example.com',
        'Before.\n\nSTART first paragraph.\n\nSecond paragraph END\n\nAfter.',
    ];
    assert.match(script.messageFormatting(replies.at(-1), 'Alice', false, false, 0), /<strong>Matched<\/strong>/);
    for (const reply of replies) {
        const format = script.createStreamingMessageFormatter();
        for (let end = reply.indexOf('\n'); ; end = reply.indexOf('\n', end + 1)) {
            const text = end === -1 ? reply : reply.slice(0, end);
            assert.equal(normalize(format(text, 'Alice', false, false, 0).join('\n')), normalize(script.messageFormatting(text, 'Alice', false, false, 0)), text);
            if (end === -1) break;
        }
    }
});

test('streaming writes keep unchanged blocks and restore content someone else changed', async t => {
    const { window, getModule } = await openRuntime(t);
    const { createBlockContent } = getModule('scripts/tauri/message/block-content.js').namespace;
    const element = window.document.createElement('div');
    window.document.body.append(element);
    const content = createBlockContent();
    const write = blocks => content.prepare(element, blocks)?.commit();
    write(['<p>One</p>', '<p>Two</p>']);
    const first = element.firstChild;
    write(['<p>One</p>', '<p>Two three</p>']);
    assert.equal(element.firstChild, first);
    assert.equal(element.innerHTML, '<p>One</p>\n<p>Two three</p>');
    assert.equal(content.prepare(element, ['<p>One</p>', '<p>Two three</p>']), null);
    first.textContent = 'Changed';
    await Promise.resolve();
    write(['<p>One</p>', '<p>Two three four</p>']);
    assert.equal(element.innerHTML, '<p>One</p>\n<p>Two three four</p>');
});

test('refresh applies a late formatter hook to already displayed body and reasoning', async t => {
    const { window, script, formatter } = await openRuntime(t);
    script.chat.push(message('Answer', { reasoning: 'Thought' }));
    await script.printMessages();
    formatter.addHook(html => html + '<b>late hook</b>');
    await script.refreshChatContent();
    assert.match(window.document.querySelector('#chat .mes_text').textContent, /late hook/);
    assert.match(window.document.querySelector('#chat .mes_reasoning').textContent, /late hook/);
});

test('reasoning opens when content arrives and respects manual collapse during streaming', async t => {
    const { window, script, getModule, power_user } = await openRuntime(t);
    const { ReasoningHandler } = getModule('scripts/reasoning.js').namespace;
    power_user.reasoning.auto_expand = true;
    power_user.trim_spaces = false;
    script.chat.push(message('Answer', { reasoning: '  \n ', reasoning_duration: 1000 }));
    await script.printMessages();
    const root = window.document.querySelector('#chat > .mes');
    const details = root.querySelector('.mes_reasoning_details');
    assert.equal(details.open, false);
    const handler = new ReasoningHandler();
    handler.initHandleMessage(root);
    handler.reasoning = 'First thought';
    handler.updateDom(0);
    assert.equal(details.open, true);
    details.open = false;
    handler.reasoning += ' continued';
    handler.updateDom(0);
    assert.equal(details.open, false);
});

test('cancelling an empty reasoning edit discards the draft and collapses the block', async t => {
    const { window, script, getModule } = await openRuntime(t);
    getModule('scripts/reasoning.js').namespace.initReasoning();
    script.chat.push(message('Answer', { reasoning: '' }));
    await script.printMessages();
    const root = window.document.querySelector('#chat > .mes');
    window.jQuery(root).find('.mes_reasoning_edit').trigger('click');
    root.querySelector('.reasoning_edit_textarea').value = 'unsaved thought';
    window.jQuery(root).find('.mes_reasoning_edit_cancel').trigger('click');
    assert.equal(root.querySelector('.reasoning_edit_textarea'), null);
    assert.equal(root.querySelector('.mes_reasoning_details').open, false);
    assert.equal(script.chat[0].extra.reasoning, '');
});

test('message context stays distinct across clones and follows message renumbering', async t => {
    const { window, script } = await openRuntime(t);
    script.chat.push(message('First'), message('Second'));
    await script.printMessages();
    const roots = [...window.document.querySelectorAll('#chat > .mes')];
    assert.deepEqual(roots.map(root => computeAccessibleName(root)), ['Alice #0', 'Alice #1']);
    script.chat.shift();
    script.updateViewMessageIds();
    const remaining = window.document.querySelector('#chat > .mes');
    assert.equal(computeAccessibleName(remaining), 'Alice #0');
    await script.messageEdit(0);
    const editor = remaining.querySelector('#curEditTextarea');
    assert.equal(computeAccessibleDescription(editor), 'Alice #0');
    assert.equal(editor.value, 'Second');
});

test('code copying uses the shared click activation once for keyboard and direct clicks', async t => {
    const { window, script, getModule } = await openRuntime(t);
    const root = window.document.createElement('div');
    root.innerHTML = '<pre><code class="hljs">a &amp; b</code></pre>';
    window.document.body.append(root);
    const copied = [];
    window.navigator.clipboard.writeText = async text => { copied.push(text); };
    script.addCopyToCodeBlocks(root);
    script.addCopyToCodeBlocks(root);
    getModule('scripts/keyboard.js').namespace.initKeyboard();
    const copy = root.querySelector('.code-copy');
    copy.focus();
    copy.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await Promise.resolve();
    copy.click();
    await Promise.resolve();
    assert.deepEqual(copied, ['a & b', 'a & b']);
});
