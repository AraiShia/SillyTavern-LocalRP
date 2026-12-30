const ctx = () => SillyTavern.getContext();
let mode,
    epoch,
    live,
    busy = false,
    lastActivity = Date.now(),
    syncTimer,
    revision = 0,
    swapping = false;
const $ = (id) => document.getElementById('lr-' + id);

function snapshot(history = false) {
    const c = ctx(),
        ch = c.characters[c.characterId];
    if (!ch || !c.chatId || c.groupId) return {};
    const s = {
        actor: ch.avatar,
        thread: String(c.chatId),
        name: c.name2,
        epoch,
        mode,
        target: live?.target,
    };
    if (history) {
        s.card = [ch.description, ch.personality, ch.scenario]
            .filter(Boolean)
            .join('\n')
            .replaceAll('{{char}}', c.name2)
            .replaceAll('{{user}}', c.name1);
        s.history = c.chat
            .filter((x) => !x.is_system && x.mes && x.mes !== '...')
            .map((x) => ({ text: x.mes, role: x.is_user ? 'user' : 'assistant' }));
    }
    return s;
}
async function api(action, d = {}, session = snapshot()) {
    const r = await fetch('/localrp/' + action, {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({ ...d, session }),
    });
    if (r.status === 423) {
        location.reload();
        throw Error('当前模式已锁定');
    }
    const obj = await r.json();
    if (!r.ok) throw Error(obj.message || '本地服务暂不可用');
    return obj;
}
function notice(text) {
    $('notice').textContent = text;
}
function nowTyping() {
    return (
        ctx().isGenerating() ||
        document.getElementById('send_textarea')?.value?.trim() ||
        document.querySelector('#chat .edit_textarea') ||
        document.visibilityState !== 'visible' ||
        swapping
    );
}
function task(fn) {
    return async () => {
        try {
            await fn();
        } catch (e) {
            notice(e.message);
            console.warn('[LocalRP]', e.message);
        }
    };
}
function when(id, fn) {
    $(id).addEventListener('click', task(fn));
}
async function sync(proactive = false) {
    const s = snapshot(true);
    if (s.actor && !ctx().isGenerating() && !swapping) {
        if (proactive) s.proactive = true;
        return api('sync', {}, s);
    }
}
function changed() {
    revision++;
    lastActivity = Date.now();
    clearTimeout(syncTimer);
    syncTimer = setTimeout(
        task(async () => {
            await sync();
            if ($('panel').open) await refresh();
        }),
        420,
    );
}
function row(parent, title, body, button, fn) {
    const card = document.createElement('div'),
        label = document.createElement('div'),
        text = document.createElement('div');
    card.className = 'lr-card';
    label.className = 'lr-meta';
    label.textContent = title;
    if (button) {
        const b = document.createElement('button');
        b.textContent = button;
        b.onclick = task(fn);
        label.append(b);
    }
    text.textContent = body;
    card.append(label, text);
    parent.append(card);
}
async function refresh() {
    const s = snapshot();
    $('person').textContent = s.actor ? s.name : '先选择一个角色';
    $('body').hidden = !s.actor;
    if (!s.actor) return;
    const { rows, config, tasks, counts } = await api('notes', { q: $('query').value });
    if (snapshot().thread !== s.thread) return;
    $('counts').textContent =
        '本分支与角色记忆 ' +
        counts.total +
        ' 条  ·  ' +
        (live.embedding ? '向量 ' + counts.vectors + ' 条' : '关键词检索');
    $('records').replaceChildren();
    $('tasks').replaceChildren();
    for (const it of rows) {
        const text =
            it.label + (it.vector ? '  ·  已索引' : '') + ($('query').value ? '  ·  ' + it.score : '');
        row($('records'), text, it.body, it.readonly ? '' : it.seq >= 0 ? '移出检索' : '删除', async () => {
            if (
                !confirm(
                    it.seq >= 0 ? '从长期检索移除这一行，原始聊天记录仍保留。继续吗？' : '删除这条记忆吗？',
                )
            )
                return;
            await api('erase', { id: it.id });
            await refresh();
        });
    }
    if (!rows.length) $('records').textContent = '还没有匹配的记忆。';
    for (const i of tasks)
        row($('tasks'), new Date(i.due * 1000).toLocaleString('zh-CN'), i.subject, '取消', async () => {
            await api('cancel', { id: i.id });
            await refresh();
        });
    $('enabled').checked = !!config.enabled;
    for (const key of ['minutes', 'quiet1', 'quiet2']) $(key).value = config[key];
}
async function check() {
    let r;
    try {
        r = await fetch('/localrp/live', { cache: 'no-store', signal: AbortSignal.timeout(6000) });
    } catch {}
    if (!r?.ok) {
        if (mode === 'private' && !swapping) {
            document.body.textContent = '本机连接已断开。重启酒馆后请刷新页面。';
        }
        return false;
    }
    const state = await r.json();
    if (!state.active || state.epoch !== epoch) {
        if (!swapping) {
            document.body.replaceChildren();
            location.reload();
        }
        return false;
    }
    return true;
}
async function pulse(force = false) {
    if (busy || nowTyping() || (!force && ($('panel').open || Date.now() - lastActivity < 12000))) {
        if (force) notice('请先发出草稿或等待本轮生成完成。');
        return;
    }
    const s = snapshot(true),
        ver = revision,
        at = lastActivity;
    if (!s.actor) return;
    busy = true;
    try {
        if (force) notice('正在用本机模型构思消息…');
        await sync();
        const response = await api('wake', { force }, s);
        if (!response.ticket) {
            if (force) notice('当前有任务进行中，请稍后再试。');
            return;
        }
        if (
            !(await check()) ||
            nowTyping() ||
            ver !== revision ||
            at !== lastActivity ||
            snapshot().thread !== s.thread ||
            snapshot().actor !== s.actor
        )
            return;
        const c = ctx();
        const entry = {
            name: c.name2,
            is_user: false,
            is_system: false,
            send_date: new Date().toISOString(),
            mes: response.text,
            extra: { localrp_wake: true },
        };
        c.chat.push(entry);
        c.addOneMessage(entry);
        await c.saveChat();
        await api('ack', { ticket: response.ticket }, s);
        await sync(true);
        lastActivity = Date.now();
        if (force) {
            notice('已发到当前对话。');
            $('panel').close();
        }
    } finally {
        busy = false;
    }
}
async function go() {
    if (busy || ctx().isGenerating()) {
        notice('请先停止或等待当前回复完成。');
        return;
    }
    if (
        document.getElementById('send_textarea')?.value.trim() &&
        !confirm('输入框还有草稿。放弃草稿并切换吗？')
    )
        return;
    if (mode === 'day' && !confirm('解锁本机私密模式？日常对话会留在原窗口对应的资料库。')) return;
    await sync();
    if (snapshot().actor) await ctx().saveChat();
    swapping = true;
    try {
        const result = await api('switch');
        document.body.replaceChildren();
        location.replace(result.url);
    } catch (e) {
        swapping = false;
        throw e;
    }
}
export async function init() {
    if ($('bar') || location.hostname !== '127.0.0.1') return;
    // An ordinary ST instance has no mode gate. Never attach its chat to this service.
    const gate = await fetch('/localrp/live', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
    if (!gate?.localrp || !gate.active) return;
    live = await api('status');
    mode = live.mode;
    epoch = live.epoch;
    const priv = mode === 'private';
    const shell = document.createElement('div');
    shell.id = 'lr-shell';
    shell.dataset.mode = mode;
    shell.innerHTML = [
        '<div id="lr-bar"><button id="lr-open" title="记忆、提醒和切换模式"></button></div>',
        '<dialog id="lr-panel"><header><strong id="lr-title"></strong><button id="lr-close" aria-label="关闭">×</button></header>',
        '<div class="lr-line"><span id="lr-person"></span><button id="lr-mode" class="lr-primary"></button></div>',
        '<div id="lr-notice" role="status"></div><div id="lr-body">',
        '<div class="lr-tabs"><button id="lr-memory" class="on">记忆</button><button id="lr-alarm">主动消息</button></div>',
        '<section id="lr-mem"><p id="lr-counts"></p>',
        '<textarea id="lr-note" maxlength="500" placeholder="例如　左肩特征=有一颗小痣。同名设定可覆盖。"></textarea>',
        '<div class="lr-line"><label><input type="checkbox" id="lr-scene"> 仅本场景</label><button id="lr-reset">结束场景</button><button class="lr-primary" id="lr-save">记住</button></div>',
        '<div id="lr-shareBox"><p>私密内容默认留在这里。仅下方另写的一句话可同步到日常。</p>',
        '<div class="lr-line"><input id="lr-shared" maxlength="500" placeholder="写一句允许日常使用的事实"><button id="lr-share">单条同步</button></div></div>',
        '<div class="lr-line"><input type="search" id="lr-query" placeholder="找设定、地点或某句原话"><button id="lr-search">检索</button></div>',
        '<p>自动记录双方原话。发送「记住：称呼=小鹿」可固定设定。原话按聊天分开，手动长期记忆按角色共用。</p><div id="lr-records"></div></section>',
        '<section id="lr-time" hidden><label><input type="checkbox" id="lr-enabled"> 允许角色主动找我</label>',
        '<div class="lr-line">空闲 <input type="number" id="lr-minutes" min="1" max="1440"> 分钟后尝试联系</div>',
        '<div class="lr-line">免打扰 <input type="number" id="lr-quiet1" min="0" max="23"> 至 <input type="number" id="lr-quiet2" min="0" max="23"> 时</div>',
        '<p>按电脑当地时间。起止相同可关闭免打扰。一次未回复，角色就会等你。所有主动消息只在本机生成。</p>',
        '<div class="lr-line"><button id="lr-try">现在试一次</button><button id="lr-set" class="lr-primary">保存设置</button></div>',
        '<h4>现实提醒</h4><p>需在此单独登记。提醒遵守免打扰，过时一小时作废。只有当前已解锁的聊天页面可见时才会投递。</p>',
        '<input type="datetime-local" id="lr-due"><div class="lr-line"><input id="lr-subject" maxlength="180" placeholder="到时提醒我…"><button id="lr-plan">登记</button></div><div id="lr-tasks"></div></section>',
        '</div></dialog>',
    ].join('');
    document.body.append(shell);
    $('title').textContent = (priv ? '私密 ERP' : '日常 RP') + '  /  ' + live.target;
    $('open').textContent = (priv ? '◆ 私密' : '● 日常') + ' · ' + live.target + '  记忆';
    $('mode').textContent = priv ? '上锁，回日常' : '进入私密模式';
    $('shareBox').hidden = !priv;
    $('due').value = new Date(Date.now() + 30 * 60000 - new Date().getTimezoneOffset() * 60000)
        .toISOString()
        .slice(0, 16);
    when('open', async () => {
        $('panel').showModal();
        notice('');
        await sync();
        await refresh();
    });
    when('close', () => $('panel').close());
    when('mode', go);
    when('save', async () => {
        await api('save', { body: $('note').value, scene: $('scene').checked });
        $('note').value = '';
        notice('已保存到本机。');
        await refresh();
    });
    when('reset', async () => {
        if (confirm('清空当前聊天中标为“仅本场景”的记忆吗？')) {
            await api('reset');
            await refresh();
        }
    });
    when('share', async () => {
        const body = $('shared').value.trim();
        if (body && confirm('确认将下面这句话提供给日常模式及以后配置的日常 API 吗？\n\n' + body)) {
            await api('share', { body, confirm: true });
            $('shared').value = '';
            notice('只同步了你刚才确认的那句话。');
            await refresh();
        }
    });
    when('search', refresh);
    $('query').onsearch = task(refresh);
    when('set', async () => {
        await api('config', {
            enabled: $('enabled').checked,
            minutes: $('minutes').value,
            quiet1: $('quiet1').value,
            quiet2: $('quiet2').value,
        });
        notice('已保存当前分支的主动消息设置。');
        await refresh();
    });
    when('plan', async () => {
        await api('plan', { due: Date.parse($('due').value) / 1000, subject: $('subject').value });
        $('subject').value = '';
        notice('已登记。');
        await refresh();
    });
    when('try', () => pulse(true));
    for (const id of ['memory', 'alarm'])
        when(id, () => {
            $('mem').hidden = id !== 'memory';
            $('time').hidden = id !== 'alarm';
            notice('');
            for (const k of ['memory', 'alarm']) $(k).classList.toggle('on', k === id);
        });
    const { eventTypes: t, eventSource: bus } = ctx();
    bus.on(t.CHAT_COMPLETION_SETTINGS_READY, (data) => {
        data.localrp = snapshot(true);
    });
    for (const name of [
        'CHAT_CHANGED',
        'MESSAGE_SWIPED',
        'MESSAGE_EDITED',
        'MESSAGE_DELETED',
        'MESSAGE_SENT',
        'CHARACTER_MESSAGE_RENDERED',
        'GENERATION_ENDED',
        'MESSAGE_UPDATED',
    ])
        if (t[name]) bus.on(t[name], changed);
    document.addEventListener('input', () => {
        lastActivity = Date.now();
    });
    document.addEventListener('visibilitychange', task(check));
    window.addEventListener('pageshow', (event) => {
        if (event.persisted) location.reload();
    });
    setInterval(
        task(async () => {
            if (!swapping) await check();
        }),
        4000,
    );
    setInterval(
        task(() => pulse()),
        15000,
    );
    changed();
}
