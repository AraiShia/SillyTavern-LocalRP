import test from 'node:test';
import assert from 'node:assert/strict';
import { collect, injectDaily, localBase, localRequest, recall, turns, visibleNotes } from '../memory.js';

test('only loopback API bases, no credentials or query', () => {
    assert.equal(localBase('http://localhost:8080/v1/'), 'http://127.0.0.1:8080/v1');
    assert.equal(localBase('http://[::1]:8080/v1'), 'http://[::1]:8080/v1');
    for (const v of [
        '',
        'http://example.org',
        'http://127.0.0.1.example.org',
        'http://127.0.0.1@host.test',
        'http://x@127.0.0.1',
        'http://127.0.0.1/v1?a=b',
        'file://localhost/v1',
    ]) {
        assert.throws(() => localBase(v));
    }
});
test('local request never follows redirects or forwards Tavern credentials', async (t) => {
    const mocked = t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, 'http://127.0.0.1:8080/v1/chat/completions');
        assert.equal(options.redirect, 'error');
        assert.equal(options.credentials, 'omit');
        assert.equal(options.referrerPolicy, 'no-referrer');
        assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
        return { ok: false, status: 503 };
    });
    await assert.rejects(
        localRequest('http://127.0.0.1:8080/v1', '/chat/completions', { messages: [] }),
        /503/,
    );
    assert.equal(mocked.mock.callCount(), 1);
});
test('private view includes confirmed daily facts but never daily scenes or dialogue', () => {
    const secret = [{ kind: '长期', text: '昵称=南星' }];
    const daily = [
        { kind: '指令', text: '昵称=星星' },
        { kind: '长期', text: '计划=海边', id: 'day' },
        { kind: '场景', text: 'scene' },
        { kind: '用户', text: 'raw' },
    ];
    assert.deepEqual(visibleNotes(secret, 'private', daily), [
        secret[0],
        { kind: '日常只读', text: '计划=海边' },
    ]);
    assert.deepEqual(visibleNotes(daily, 'day', secret), daily);
});
test('corrections, swipe, deletion, author and recent cutoff follow current chat', () => {
    const chat = [
        { is_system: true, mes: 'ignore' },
        { is_user: true, mes: '记住：称呼=小鹿' },
        { is_user: true, mes: '更正：称呼=阿鹿' },
        { mes: '记住：称呼=青鸟' },
    ];
    assert.deepEqual(collect([], turns(chat)), [{ kind: '指令', text: '称呼=阿鹿' }]);
    chat.splice(2, 1);
    chat.at(-1).mes = '海边';
    assert.deepEqual(collect([], turns(chat), 0), [
        { kind: '指令', text: '称呼=小鹿' },
        { kind: '角色', text: '海边' },
    ]);
});
test('Chinese keyword recall, size limit and vector failure fallback', async (t) => {
    const rows = [
        { kind: '角色', text: '下周去看灯塔' },
        { kind: '用户', text: '我喜欢咖啡' },
        { kind: '长期', text: 'x'.repeat(2000) },
    ];
    const expected = await recall('灯塔在哪里', rows);
    assert.match(expected, /下周去看灯塔/);
    assert.doesNotMatch(expected, /咖啡/);
    assert.ok(expected.length < 800);
    let failed = false;
    t.mock.method(globalThis, 'fetch', async () => {
        throw Error();
    });
    assert.equal(
        await recall('灯塔在哪里', rows, {
            base: 'http://127.0.0.1/v1',
            onFailure: () => {
                failed = true;
            },
        }),
        expected,
    );
    assert.ok(failed);
});
test('local vector re-ranking uses response indices', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => ({
        ok: true,
        json: async () => ({
            data: [
                { index: 2, embedding: [1, 0] },
                { index: 1, embedding: [0, 1] },
                { index: 0, embedding: [1, 0] },
            ],
        }),
    }));
    const result = await recall(
        'vacation',
        [
            { kind: '用户', text: '音乐' },
            { kind: '用户', text: '沙滩' },
        ],
        { base: 'http://127.0.0.1/v1' },
    );
    assert.match(result, /沙滩/);
    assert.doesNotMatch(result, /音乐/);
});
test('injection leaves the original chat unmodified and skips quiet requests', () => {
    const messages = [{ role: 'user', content: 'hi' }];
    const data = { messages };
    injectDaily(data, 'memo');
    assert.deepEqual(data.messages, [{ role: 'system', content: 'memo' }, messages[0]]);
    assert.equal(messages.length, 1);
    const quiet = { type: 'quiet', messages };
    injectDaily(quiet, 'memo');
    assert.equal(quiet.messages, messages);
    const text = { prompt: 'hello' };
    injectDaily(text, 'memo');
    assert.equal(text.prompt, 'memo\n\nhello');
});
