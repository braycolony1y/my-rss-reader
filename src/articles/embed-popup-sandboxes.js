import { load } from 'cheerio';
import { POPUP_ESCAPE_HOSTS, postIframePolicy } from './post-iframe-policy.js';

const popupHostPattern = new RegExp(POPUP_ESCAPE_HOSTS.map(host => host.replaceAll('.', '\\.')).join('|'), 'i');

export function normalizeEmbedPopupSandboxes(content) {
    if (!/<iframe\b/i.test(content || '') || !popupHostPattern.test(content)) return content;
    const $ = load(content, null, false);
    let changed = false;
    $('iframe').each((_, element) => {
        const frame = $(element);
        const policy = postIframePolicy(frame.attr('src'));
        if (!policy?.escapesPopups) return;
        if (frame.attr('sandbox') === policy.sandbox && frame.attr('srcdoc') === undefined) return;
        frame.removeAttr('srcdoc').attr('sandbox', policy.sandbox);
        changed = true;
    });
    return changed ? $.html() : content;
}
