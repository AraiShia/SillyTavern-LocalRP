import { localBase, localRequest, turns, collect, visibleNotes, recall, injectDaily } from './memory.js';

const ctx = () => window.SillyTavern.getContext();
const $ = (id) => document.getElementById('lr-' + id);
const privateMode = () => $('shell').dataset.mode === 'private';
const uid = () => crypto.randomUUID();
let dbPromise;
function database() {
    if (!dbPromise)
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open('LocalRP.web', 1);
            req.onupgradeneeded = () => req.result.createObjectStore('records');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(new Error('浏览器存储不可用，请允许本站使用 IndexedDB。'));
        });
    return dbPromise;
}
// Read and update a record in one transaction, including when two tabs share it.
async function record(key, change) {
    const db = await database();
    return new Promise((resolve, reject) => {
        const tx = db.transaction('records', change ? 'readwrite' : 'readonly');
        const store = tx.objectStore('records');
        const request = store.get(key);
        let data, error;
        request.onsuccess = () => {
            data = request.result || {};
            if (change)
                try {
                    change(data);
                    store.put(data, key);
                } catch (e) {
                    error = e;
                    tx.abort();
                }
        };
        tx.oncomplete = () => resolve(data);
        tx.onabort = () => reject(error || new Error('本地存储操作失败，请检查浏览器空间。'));
    });
}

function account() {
    const a = ctx().accountStorage;
    let id = a.getItem('localrp.web.id');
    if (!id) {
        id = uid();
        a.setItem('localrp.web.id', id);
    }
    return id;
}
function current() {
    const c = ctx();
    const actor = c.characters?.[c.characterId]?.avatar;
    if (c.groupId != null || !actor || !c.chatId) return null;
    return {
        id: account(),
        actor,
        thread: c.chatId,
        name: c.name2,
        mode: privateMode() ? 'private' : 'day',
        epoch,
    };
}
const branch = (s, mode = s.mode) => [s.id, mode, s.actor, s.thread];
const permanent = (s, mode = s.mode) => [s.id, mode, s.actor];
const settings = (id) => [id, 'settings'];
function valid(s) {
    const t = current();
    return (
        t &&
        s &&
        s.epoch === t.epoch &&
        s.mode === t.mode &&
        s.thread === t.thread &&
        s.actor === t.actor &&
        s.id === t.id
    );
}
function active() {
    const s = current();
    if (!s) throw Error('请先打开一个单人角色聊天。');
    return s;
}
async function memories(s, history, recent) {
    const [long, scene] = await Promise.all([record(permanent(s)), record(branch(s))]);
    const own = collect([...(scene.notes || []), ...(long.notes || [])], history, recent);
    if (s.mode === 'day') return own;
    const day = await record(permanent(s, 'day'));
    return visibleNotes(own, 'private', collect(day.notes || [], turns(ctx().chat)));
}
let epoch = 0,
    renderId = 0,
    pending,
    lastActivity = Date.now(),
    tab = 'memory';
const notice = (text) => {
    $('notice').textContent = text;
};
function safe(fn) {
    return async (...args) => {
        const before = epoch;
        try {
            await fn(...args);
        } catch (e) {
            if (before === epoch && e.name !== 'AbortError') notice(e.message || '操作失败。');
        }
    };
}
function when(id, fn) {
    $(id).addEventListener('click', safe(fn));
}
function element(tag, text, cls) {
    const el = document.createElement(tag);
    el.textContent = text;
    if (cls) el.className = cls;
    return el;
}
function button(text, fn) {
    const el = element('button', text);
    el.addEventListener('click', safe(fn));
    return el;
}
function vector(config) {
    return config.vectorBase
        ? {
              base: config.vectorBase,
              model: config.vectorModel,
              onFailure: () => {
                  $('vector-state').textContent = '向量不可用，已改用关键词。';
              },
          }
        : null;
}

// Only this path modifies outgoing Tavern requests. Never pull from the private store here.
async function daily(data, dryRun) {
    if (dryRun === true || privateMode() || !data || ['quiet', 'impersonate'].includes(data.type)) return;
    if (!Array.isArray(data.messages) && typeof data.prompt !== 'string') return;
    try {
        const s = current();
        if (!s || s.mode !== 'day') return;
        const history = turns(ctx().chat);
        const query = history.findLast((m) => m.role === 'user')?.content;
        if (!query) return;
        const config = await record(settings(s.id));
        if (config.inject === false) return;
        const result = await recall(query, await memories(s, history, 8), vector(config));
        if (valid(s)) injectDaily(data, result);
    } catch {
        console.warn('LocalRP 日常记忆不可用，已跳过本次检索。');
    }
}

const html = `
<div id="lr-bar"><button id="lr-open">日常 · 记忆</button></div>
<dialog id="lr-panel" aria-label="LocalRP">
<header><div><strong id="lr-title">LocalRP</strong><small id="lr-sub"></small></div><button id="lr-close" aria-label="关闭并回到日常">×</button></header>
<div class="lr-line lr-switch"><div><b id="lr-label"></b><p id="lr-route"></p></div><button class="lr-primary" id="lr-mode"></button></div>
<div class="lr-tabs">
<button id="lr-chat" hidden>对话</button><button id="lr-memory">记忆</button><button id="lr-alarm">主动消息</button><button id="lr-config">连接</button>
</div>
<div id="lr-notice" role="status"></div>
<section id="lr-conversation" hidden>
<div id="lr-log" aria-live="polite"></div>
<div class="lr-line lr-compose"><textarea id="lr-input" placeholder="只发送给本机模型，Shift + Enter 换行" maxlength="16000" autocomplete="off" spellcheck="false"></textarea><button class="lr-primary" id="lr-send">发送</button></div>
<div class="lr-meta"><span id="lr-status"></span><button id="lr-retry">重新生成</button><button id="lr-clear">清空本段对话</button></div>
</section>
<section id="lr-mem">
<p id="lr-policy"></p>
<textarea id="lr-note" placeholder="例如，周末计划=去海边看灯塔" maxlength="800" autocomplete="off"></textarea>
<div class="lr-line"><label><input id="lr-scene" type="checkbox">仅本场景</label><button id="lr-save" class="lr-primary">记住</button></div>
<details id="lr-sharebox" hidden><summary>单条同步到日常</summary>
<p>只发送你重新写下并确认的内容。日常 API 以后可能收到这条记忆。</p>
<textarea id="lr-shared" placeholder="另写一条可公开的记忆" maxlength="800" autocomplete="off"></textarea>
<button id="lr-share">确认同步</button></details>
<div class="lr-line"><input id="lr-query" placeholder="查找笔记和聊天原话" autocomplete="off"><button id="lr-search">查找</button></div>
<div id="lr-records"></div><button id="lr-more" hidden>显示更多</button>
</section>
<section id="lr-time" hidden>
<p>在当前聊天页可见且空闲时，用本机模型写一条消息。日常主动消息只在这个面板显示。私密模式上锁后暂停。</p>
<div class="lr-line"><label><input type="checkbox" id="lr-enabled">空闲后联系</label><label><input type="number" min="1" max="1440" id="lr-minutes">分钟</label></div>
<p>每天 23 点至次日 8 点免打扰。请先在「连接」里确认本机模型。启用后会把当前模式的角色、近期聊天和相关记忆发送给该模型。</p>
<h4>一次性提醒</h4>
<input type="datetime-local" id="lr-at">
<div class="lr-line"><input id="lr-reason" maxlength="180" autocomplete="off" placeholder="例如，提醒我给花浇水"></div>
<div class="lr-line"><button id="lr-try">现在试一次</button><button class="lr-primary" id="lr-schedule">保存设置</button></div>
<div id="lr-wake-text" class="lr-card"></div>
</section>
<section id="lr-prefs" hidden>
<label><input id="lr-inject" type="checkbox">为酒馆日常请求补充日常记忆</label>
<p>日常沿用酒馆现有连接。私密对话和主动消息只访问你指定的本机接口，失败即停止。</p>
<h4>本机模型 · OpenAI 兼容</h4>
<p>接口地址（填到 /v1）</p><input id="lr-base" aria-label="本机接口地址" spellcheck="false">
<div class="lr-line"><input id="lr-model" placeholder="模型 ID" spellcheck="false"><button id="lr-test">读取模型</button></div>
<details id="lr-vector"><summary>可选 · 本机向量检索</summary><p>留空时仅用关键词。启用后会将查询和候选记忆发送给本机向量模型。</p>
<input id="lr-vector-base" placeholder="http://127.0.0.1:8081/v1">
<div class="lr-line"><input id="lr-vector-model" placeholder="向量模型 ID"></div></details>
<p id="lr-vector-state"></p>
<div class="lr-line"><button class="lr-primary" id="lr-apply">保存连接</button></div>
<p>聊天和笔记保存在当前浏览器，未加密。请只连接可信的本机服务。</p>
</section>
</dialog>`;

function select(name) {
    tab = name;
    for (const [id, area] of Object.entries({
        chat: 'conversation',
        memory: 'mem',
        alarm: 'time',
        config: 'prefs',
    })) {
        $(id).classList.toggle('on', id === name);
        $(area).hidden = name !== id;
    }
    $('panel').scrollTop = 0;
    notice('');
}
function wipe() {
    epoch++;
    renderId++;
    pending?.abort();
    pending = null;
    for (const id of ['input', 'note', 'shared', 'query', 'reason', 'at']) $(id).value = '';
    for (const id of ['log', 'records', 'wake-text', 'notice', 'status', 'sub']) $(id).replaceChildren();
    $('sharebox').open = false;
    $('more').onclick = null;
    $('more').hidden = true;
    $('vector-state').textContent = '';
    $('scene').checked = false;
    $('send').textContent = '发送';
    $('input').disabled = false;
    $('shell').dataset.mode = 'day';
    $('chat').hidden = true;
    $('sharebox').hidden = true;
    lastActivity = Date.now();
}
function close() {
    wipe();
    $('panel').close();
}
async function open(isPrivate = false, target = isPrivate ? 'chat' : 'memory') {
    wipe();
    $('shell').dataset.mode = isPrivate ? 'private' : 'day';
    const s = current();
    if (!s && isPrivate) {
        close();
        return;
    }
    $('title').textContent = s?.name || 'LocalRP';
    $('sub').textContent = s ? 'LocalRP  /  ' + s.thread : '请先打开单人聊天';
    $('label').textContent = isPrivate ? '私密模式' : '日常模式';
    $('route').textContent = isPrivate ? '仅本机模型 · 独立聊天记录' : '沿用酒馆连接 · 只读日常记忆';
    $('mode').textContent = isPrivate ? '上锁，回日常' : '切到私密';
    $('mode').disabled = !s;
    $('chat').hidden = !isPrivate;
    $('sharebox').hidden = !isPrivate;
    $('policy').textContent = isPrivate
        ? '本段对话只存在当前浏览器。可以读取日常长期笔记和明确设定。'
        : '长期笔记在同一角色的聊天间共用。仅本场景的笔记只跟随当前聊天。';
    if (!$('panel').open) $('panel').showModal();
    select(s ? target : 'config');
    const before = epoch;
    const cfg = await record(settings(account()));
    if (epoch !== before) return;
    $('base').value = cfg.base || 'http://127.0.0.1:8080/v1';
    $('model').value = cfg.model || 'local-model';
    $('vector-base').value = cfg.vectorBase || '';
    $('vector-model').value = cfg.vectorModel || '';
    $('inject').checked = cfg.inject !== false;
    if (!s) return;
    const data = await record(branch(s));
    if (!valid(s)) return;
    $('enabled').checked = !!data.idle;
    $('minutes').value = data.idle || 45;
    $('at').value = data.at || '';
    $('reason').value = data.reason || '';
    $('wake-text').textContent = data.wake || '';
    $('open').textContent = '日常 · 记忆';
    if (isPrivate) {
        showLog(data.log || []);
        if (!cfg.base) {
            select('config');
            notice('首次使用请确认本机地址，读取模型并保存。');
        } else $('input').focus();
    } else await displayNotes();
}
async function displayNotes(limit = 30) {
    const s = active(),
        ticket = ++renderId;
    const entries = s.mode === 'day' ? turns(ctx().chat) : (await record(branch(s))).log || [];
    const all = await memories(s, entries, 0);
    if (ticket !== renderId || !valid(s)) return;
    const query = $('query').value.trim().toLowerCase();
    const list = all.filter((n) => n.text.toLowerCase().includes(query));
    $('records').replaceChildren();
    if (!list.length) $('records').append(element('p', query ? '没有匹配的记录。' : '还没有记录。'));
    for (const n of list.slice(0, limit)) {
        const row = element('div', '', 'lr-card');
        const title = element('div', n.kind, 'lr-meta');
        if (n.id)
            title.append(
                button('删除', async () => {
                    if (!valid(s) || !confirm('删除这条笔记？')) return;
                    await record(n.kind === '场景' ? branch(s) : permanent(s), (d) => {
                        d.notes = d.notes?.filter((item) => item.id !== n.id);
                    });
                    if (valid(s)) await displayNotes(limit);
                }),
            );
        row.append(title, element('div', n.text));
        $('records').append(row);
    }
    $('more').hidden = list.length <= limit;
    $('more').onclick = safe(() => displayNotes(limit + 30));
}
async function saveNote(share) {
    const s = active();
    if (share && s.mode !== 'private') return;
    const input = $(share ? 'shared' : 'note'),
        text = input.value.trim();
    if (!text) throw Error('请先写下要保存的文字。');
    if (share && !confirm('仅同步以下文字到日常，之后它可能发给外部 API。\n\n' + text)) return;
    const scoped = !share && $('scene').checked;
    const key = scoped ? branch(s) : permanent(s, share ? 'day' : s.mode);
    await record(key, (d) => {
        d.notes ??= [];
        const name = text.match(/^([^=＝\n]{1,40})[=＝]/)?.[1].trim();
        if (name)
            d.notes = d.notes.filter((n) => n.text.match(/^([^=＝\n]{1,40})[=＝]/)?.[1].trim() !== name);
        d.notes.unshift({ id: uid(), kind: scoped ? '场景' : '长期', text });
    });
    if (!valid(s)) return;
    input.value = '';
    await displayNotes();
    if (valid(s)) notice(share ? '已同步这一条到日常。' : '已记住。');
}

function showLog(log) {
    const view = $('log');
    view.replaceChildren();
    if (!log.length) view.append(element('p', '独立对话已就绪。这里不会复制日常聊天原文。'));
    for (const item of log) {
        const row = element('div', '', 'lr-bubble lr-' + item.role);
        const top = element('div', item.role === 'user' ? '你' : ctx().name2, 'lr-meta');
        const id = item.id;
        top.append(
            button('删除', async () => {
                const s = active();
                if (pending || s.mode !== 'private' || !confirm('删除这条消息？')) return;
                const result = await record(branch(s), (d) => {
                    d.log = d.log.filter((m) => m.id !== id);
                });
                if (valid(s)) showLog(result.log);
            }),
        );
        row.append(top, element('div', item.content));
        view.append(row);
    }
    $('retry').disabled = !log.some((m) => m.role === 'user');
    $('status').textContent = log.length + ' 条 · 仅当前浏览器';
    view.scrollTop = view.scrollHeight;
}
function prompt(s, history, memory, reason) {
    const c = ctx(),
        card = c.getCharacterCardFields();
    const system = [
        '请扮演 ' + s.name + '，与 ' + c.name1 + ' 自然对话。',
        card.system,
        card.description,
        card.personality,
        card.scenario,
        card.persona,
        memory,
    ]
        .filter(Boolean)
        .join('\n\n');
    const messages = [
        { role: 'system', content: system },
        ...history.slice(-20).map(({ role, content }) => ({ role, content })),
    ];
    if (reason) messages.push({ role: 'user', content: '请以角色身份主动发来一条简短自然的消息。' + reason });
    return messages;
}
async function generate({ retry = false, reason = '', automatic = false } = {}) {
    const s = active();
    const isPrivate = s.mode === 'private';
    if (!isPrivate && !reason) return;
    if (pending) return;
    const input = $('input').value.trim();
    if (!input && !reason && !retry) return;
    const request = new AbortController();
    pending = request;
    notice('');
    if (isPrivate) {
        $('send').textContent = '停止';
        $('input').disabled = true;
    }
    try {
        const config = await record(settings(s.id));
        if (!valid(s)) return;
        if (!config.base) throw Error('请先在「连接」保存本机接口和模型名。');
        let data = await record(branch(s));
        if (!valid(s)) return;
        if (isPrivate && !reason) {
            data = await record(branch(s), (d) => {
                d.log ??= [];
                if (retry) {
                    const last = d.log.findLastIndex((m) => m.role === 'user');
                    if (last < 0) throw Error('还没有可重试的消息。');
                    d.log = d.log.slice(0, last + 1);
                } else d.log.push({ role: 'user', content: input, id: uid() });
            });
            if (!valid(s)) return;
            if (!retry) $('input').value = '';
            showLog(data.log);
            $('status').textContent = '等待本机模型…';
        }
        const history = isPrivate ? data.log || [] : turns(ctx().chat);
        const last = data.log?.at(-1)?.id;
        const query = reason || history.at(-1)?.content || '';
        const rows = await memories(s, history, 20);
        const memory = await recall(query, rows, vector(config), request.signal);
        if (!valid(s) || request.signal.aborted || (automatic && !canWake())) return;
        const messages = prompt(s, history, memory, reason);
        const result = await localRequest(
            config.base,
            '/chat/completions',
            { model: config.model, messages, stream: false, max_tokens: reason ? 160 : 768 },
            request.signal,
        );
        if (!valid(s) || request.signal.aborted || (automatic && !canWake())) return;
        const content = result.choices?.[0]?.message?.content?.trim();
        if (!content) throw Error('本机模型没有返回文字。请检查模型和接口格式。');
        const answer = await record(branch(s), (d) => {
            if (isPrivate) {
                if (d.log?.at(-1)?.id !== last) throw Error('聊天已有更新，请重新打开私密窗口。');
                (d.log ??= []).push({ id: uid(), role: 'assistant', content });
            } else d.wake = content;
            if (reason) {
                d.waiting = true;
                if (automatic && d.at && Date.parse(d.at) <= Date.now()) {
                    delete d.at;
                    delete d.reason;
                }
            } else d.waiting = false;
        });
        if (!valid(s)) return;
        if (isPrivate) {
            showLog(answer.log);
            select('chat');
        } else {
            $('wake-text').textContent = content;
            if (!$('panel').open || tab !== 'alarm') $('open').textContent = '日常 · 有新消息';
        }
        if (reason && !answer.at) {
            $('at').value = '';
            $('reason').value = '';
        }
    } finally {
        if (request === pending) {
            pending = null;
            lastActivity = Date.now();
            $('input').disabled = false;
            $('send').textContent = '发送';
            if (isPrivate && tab === 'chat') {
                if ($('status').textContent.includes('等待')) $('status').textContent = '已保留消息，可重试';
                $('input').focus();
            }
        }
    }
}
async function saveConfig() {
    const base = localBase($('base').value),
        model = $('model').value.trim(),
        inject = $('inject').checked;
    const vectorBase = $('vector-base').value.trim() ? localBase($('vector-base').value) : '';
    const vectorModel = $('vector-model').value.trim();
    if (!model || (vectorBase && !vectorModel)) throw Error('请填写启用接口的模型 ID。');
    const before = epoch;
    await record(settings(account()), (cfg) =>
        Object.assign(cfg, { base, model, vectorBase, vectorModel, inject }),
    );
    if (before !== epoch) return;
    if (privateMode()) {
        select('chat');
        $('input').focus();
    }
    notice('已保存连接。');
}
async function schedule() {
    const s = active();
    const idle = $('enabled').checked ? Number($('minutes').value) : 0;
    const at = $('at').value,
        reason = $('reason').value.trim();
    if ($('enabled').checked && (!Number.isInteger(idle) || idle < 1 || idle > 1440))
        throw Error('空闲时长请填 1 到 1440 分钟。');
    if ((at || reason) && (!at || !reason || !(Date.parse(at) > Date.now())))
        throw Error('请填写未来的提醒时间和内容，或同时留空。');
    if ((at || idle) && !(await record(settings(s.id))).base) throw Error('请先在「连接」保存本机接口。');
    if (!valid(s)) return;
    await record(branch(s), (d) => Object.assign(d, { idle, at, reason, waiting: false }));
    if (valid(s)) notice('主动消息设置已保存。');
}
function canWake() {
    const h = new Date().getHours();
    return (
        document.visibilityState === 'visible' &&
        document.hasFocus() &&
        h >= 8 &&
        h < 23 &&
        !ctx().isGenerating?.() &&
        !document.getElementById('send_textarea')?.value?.trim() &&
        !$('input').value.trim() &&
        (!$('panel').open || tab === 'chat') &&
        Date.now() - lastActivity > 10000
    );
}
let nextTry = 0;
async function pulse() {
    if (pending || !canWake() || Date.now() < nextTry) return;
    const s = current();
    if (!s) return;
    const d = await record(branch(s));
    if (!valid(s) || pending || !canWake()) return;
    const age = Date.now() - Date.parse(d.at);
    const due = age >= 0 && age < 3600000;
    if (!due && (!d.idle || d.waiting || Date.now() - lastActivity < d.idle * 60000)) return;
    nextTry = Date.now() + 60000;
    await generate({ reason: due ? '提醒我' + d.reason : '结合最近的话题问候我。', automatic: true });
}

export function init() {
    if ($('shell')) return;
    const shell = element('div', '');
    shell.id = 'lr-shell';
    shell.className = 'lr-native';
    shell.dataset.mode = 'day';
    shell.innerHTML = html;
    document.body.append(shell);
    when('open', () => open(false, $('open').textContent.includes('新消息') ? 'alarm' : 'memory'));
    when('close', close);
    $('panel').addEventListener('cancel', (e) => {
        e.preventDefault();
        close();
    });
    $('panel').addEventListener('close', () => {
        if (!$('panel').open && privateMode()) wipe();
    });
    for (const event of ['keydown', 'keyup', 'keypress', 'input', 'paste', 'change']) {
        $('panel').addEventListener(event, (e) => {
            e.stopPropagation();
            lastActivity = Date.now();
        });
    }
    when('mode', () => {
        if (privateMode()) return close();
        if (ctx().isGenerating?.()) throw Error('请等日常回复完成再切换。');
        return open(true);
    });
    for (const name of ['memory', 'alarm', 'config', 'chat'])
        when(name, async () => {
            select(name);
            if (name === 'memory') await displayNotes();
            if (name === 'chat') {
                $('log').scrollTop = $('log').scrollHeight;
                $('input').focus();
            }
        });
    when('test', async () => {
        const before = epoch,
            base = $('base').value;
        const models = await localRequest(base, '/models', null, null, 8000);
        if (before !== epoch || $('base').value !== base) return;
        if (!models.data?.[0]?.id) throw Error('找不到模型，请手动填写模型 ID。');
        $('model').value = models.data[0].id;
        notice('已读取首个模型。请确认后保存。');
    });
    when('apply', saveConfig);
    when('save', () => saveNote(false));
    when('share', () => saveNote(true));
    when('search', () => displayNotes());
    $('query').addEventListener(
        'input',
        safe(() => displayNotes()),
    );
    when('send', () => (pending ? pending.abort() : generate()));
    $('input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !pending) {
            e.preventDefault();
            $('send').click();
        }
    });
    when('retry', () => generate({ retry: true }));
    when('clear', async () => {
        const s = active();
        if (pending || s.mode !== 'private' || !confirm('清空当前私密对话？手动笔记会保留。')) return;
        await record(branch(s), (d) => {
            d.log = [];
            d.waiting = false;
        });
        if (valid(s)) showLog([]);
    });
    when('schedule', schedule);
    when('try', () => generate({ reason: '结合最近的话题问候我。' }));
    const { eventTypes: t, eventSource: bus } = ctx();
    bus.on(t.CHAT_COMPLETION_SETTINGS_READY, daily);
    // For Chat Completions, SillyTavern first emits an intermediate prompt, then the final messages.
    bus.on(t.GENERATE_AFTER_DATA, (data, dryRun) => {
        if (ctx().mainApi !== 'openai') return daily(data, dryRun);
    });
    bus.on(t.CHAT_CHANGED, () => {
        close();
        $('open').textContent = '日常 · 记忆';
    });
    bus.on(
        t.MESSAGE_SENT,
        safe(async () => {
            lastActivity = Date.now();
            const s = current();
            if (s?.mode === 'day')
                await record(branch(s), (d) => {
                    d.waiting = false;
                });
        }),
    );
    document.addEventListener('input', () => {
        lastActivity = Date.now();
    });
    window.addEventListener('pagehide', close);
    setInterval(safe(pulse), 15000);
}
