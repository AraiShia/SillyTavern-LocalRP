// Loaded after SillyTavern's CSRF checks. Absolute origins are not taken from requests.
import net from 'node:net';
import fs from 'node:fs';
const mode = process.env.LOCALRP_MODE;
const base = Number(process.env.LOCALRP_PORT);
const port = mode === 'private' ? base + 1 : base;
const host = '127.0.0.1:' + port;
const key = process.env.LOCALRP_TOKEN;
const statePath = process.env.LOCALRP_STATE;
const api = 'http://127.0.0.1:' + (base + 2) + '/' + mode + '/';
const actions = new Set([
    'status',
    'switch',
    'notes',
    'save',
    'erase',
    'share',
    'sync',
    'wake',
    'ack',
    'plan',
    'cancel',
    'config',
    'recall',
    'reset',
]);
const error = (text) => ({ error: { message: text }, message: text });
function check() {
    try {
        return JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch {
        return {};
    }
}
export function attach(app) {
    if (!Number.isInteger(base) || !key || !['private', 'day'].includes(mode))
        throw Error('LocalRP configuration missing');
    // No provider traffic from ST. Only the dedicated daily adapter can contact an external API.
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
        const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
        const target = typeof opts === 'object' ? opts?.host : args[1];
        if (!['127.0.0.1', '::1', 'localhost'].includes(target)) throw Error('LocalRP: loopback only');
        return connect.apply(this, args);
    };
    app.use(async (req, res, next) => {
        if (
            req.headers.host !== host ||
            (req.headers.origin && req.headers.origin !== 'http://' + host && req.method === 'POST')
        )
            return res.sendStatus(403);
        res.setHeader(
            'Content-Security-Policy',
            "connect-src 'self' blob:; img-src 'self' blob: data:; media-src 'self' blob: data:; frame-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'self'; font-src 'self' data:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'",
        );
        res.setHeader('Referrer-Policy', 'no-referrer');
        const st = check();
        if (req.path === '/localrp/live')
            return res
                .set('Cache-Control', 'no-store')
                .json({ localrp: true, active: st.mode === mode, mode, epoch: st.epoch });
        if (st.mode !== mode) {
            res.set('Cache-Control', 'no-store');
            if (req.path === '/')
                return res
                    .status(423)
                    .type('html')
                    .send(
                        '<meta charset="utf-8"><title>LocalRP</title><body style="background:#181d29;color:#f3f4ff;font:18px system-ui;text-align:center;padding:20vh 0">当前窗口已锁定。<p><a style="color:#89e4d1" href="http://127.0.0.1:' +
                            (mode === 'day' ? base + 1 : base) +
                            '/">回到已开启的酒馆</a></p></body>',
                    );
            return res.status(423).json(error('当前模式已锁定。'));
        }
        if (req.path === '/' || req.path.startsWith('/api/') || mode === 'private')
            res.set('Cache-Control', 'no-store');
        const path = req.path.toLowerCase().replace(/\/+$/, '');
        if (path === '/api/backends/chat-completions/status')
            return res.json({ data: [{ id: 'LocalRP', object: 'model', owned_by: 'LocalRP' }] });
        const generation = path === '/api/backends/chat-completions/generate';
        const act = generation ? 'generate' : path.startsWith('/localrp/') ? path.substring(9) : null;
        if (!act) {
            if (path.startsWith('/api/backends/') && !path.endsWith('/bias'))
                return res.status(403).json(error('此实例只使用 LocalRP 对话接口。'));
            return next();
        }
        if (req.method !== 'POST' || (!generation && !actions.has(act))) return res.sendStatus(403);
        try {
            const data = req.body || {};
            const out = await fetch(api + act, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-local-token': key },
                body: JSON.stringify({ epoch: st.epoch, data }),
                redirect: 'error',
                signal: AbortSignal.timeout(220000),
            });
            const reply = await out.json();
            if (act !== 'switch' && check().epoch !== st.epoch)
                return res.status(423).json(error('模式已切换。'));
            if (!out.ok) return res.status(out.status).json(error(reply.message || '本地服务请求失败。'));
            if (generation && data.stream) {
                const chunk = {
                    choices: [{ delta: reply.choices[0].message, index: 0, finish_reason: 'stop' }],
                };
                return res
                    .type('text/event-stream')
                    .end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
            }
            return res.json(reply);
        } catch {
            return res.status(503).json(error('本地服务未响应，请检查酒馆窗口。'));
        }
    });
}
