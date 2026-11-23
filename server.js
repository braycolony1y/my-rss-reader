import { fileURLToPath } from 'node:url';
import { createApplication } from './src/app.js';

// Preserve the parsing API used by existing integrations and regression tests.
export { parseJinaReaderText, parseOpenCliMarkdown, trimJinaArticleMarkdown, stripJinaLeadingNavigation, jinaMarkdownToHtml } from './src/articles/reader-markdown.js';
export { cleanArticleMarkup } from './src/articles/markup.js';
export { normalizeArticleMediaMarkup } from './article-media.js';
export { normalizeArticleTitle, fastParseRSS } from './feed-parsers.js';
export { parseOpenCliSearchDestination } from './src/articles/search-destination.js';
export { parseBaoMoi, parseMorningstar, parseTechcombank, parseUOB, parseUOBVN } from './src/feeds/source-parsers.js';

const isMainModule = process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url);
// Bind HTTP before starting any heavy work. Startup owns the original
// immediate RSS phase and the 30/45/60/90-second staggered phases.
if (isMainModule) {
    const application = await createApplication({ isMainModule });
    const onListening = error => {
        if (error) throw error;
        const address = server.address();
        let endpoint = address;
        if (typeof address !== 'string') {
            const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
            endpoint = `http://${host}:${address.port}`;
        }
        console.log(`🚀 RSS Reader running on ${endpoint}`);
        application.startBackgroundServices();
    };
    const server = application.listenHost
        ? application.app.listen(application.port, application.listenHost, onListening)
        : application.app.listen(application.port, onListening);
    server.on('upgrade', application.remoteViewUpgrade);
    process.once('exit', () => application.closeRemoteViews('Server exited', { force: true }));
    let shuttingDown = false;
    async function shutdown() {
        if (shuttingDown) return;
        shuttingDown = true;
        server.close();
        try {
            await application.closeRemoteViews('Server shutting down');
        } finally {
            // The parser worker and background timers otherwise keep the process alive.
            process.exit(0);
        }
    }
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}
