// Only the two child runtimes see the middleware. Never edit the SillyTavern checkout.
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const entry = pathToFileURL(path.resolve('src/server-main.js')).href;
const bridge = new URL('./bridge.mjs', import.meta.url).href;
registerHooks({
    load(url, context, next) {
        const mod = next(url, context);
        if (url !== entry) return mod;
        const source = Buffer.from(mod.source).toString('utf8');
        const marker = '// Static files';
        const cookie = 'name: getCookieSessionName(),';
        const csrf = 'app.use(csrfSyncProtection.csrfSynchronisedProtection);';
        if (
            source.split(marker).length !== 2 ||
            !source.includes(cookie) ||
            !source.includes(csrf) ||
            source.indexOf(csrf) > source.indexOf(marker) ||
            source.includes('LOCALRP_MODE')
        ) {
            throw new Error('LocalRP needs a clean, compatible SillyTavern checkout.');
        }
        const patched = source
            .replace(
                cookie,
                "name: 'lr'+process.env.LOCALRP_PORT+process.env.LOCALRP_MODE+getCookieSessionName(),",
            )
            .replace(marker, () => '(await import(' + JSON.stringify(bridge) + ')).attach(app);\n' + marker);
        return { ...mod, source: patched };
    },
});
