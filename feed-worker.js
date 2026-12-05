import { parentPort } from 'worker_threads';
import { fastParseRSS } from './feed-parsers.js';

const forumParsers = {
    tinhte: () => import('./src/sources/TinhteSource.js'),
    voz: () => import('./src/sources/VozSource.js')
};

async function parseForumArticle({ parser, html, url, result }) {
    if (!Object.hasOwn(forumParsers, parser)) throw Error('Unknown forum parser');
    const [{ default: Source }, { escapeHtml }, { extractBalancedElementByClass }] = await Promise.all([
        forumParsers[parser](),
        import('./src/utils/article-utils.js'),
        import('./src/articles/markup.js')
    ]);
    const content = new Source().parseArticleHtmlContent(html, url, result, { escapeHtml, extractBalancedElementByClass });
    return { content, result };
}

parentPort.on('message', async msg => {
    try {
        let result;
        switch (msg.type) {
            case 'fastParseRSS': result = fastParseRSS(msg.data); break;
            case 'parseForumArticle': result = await parseForumArticle(msg.data); break;
            default: throw new Error('Unknown parser type: ' + msg.type);
        }
        parentPort.postMessage({ id: msg.id, success: true, data: result });
    } catch (err) {
        parentPort.postMessage({ id: msg.id, success: false, error: err.message });
    }
});
