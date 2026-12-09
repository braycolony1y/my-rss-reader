const YOUTUBE_HOSTS = ['youtube.com', 'youtube-nocookie.com'];
export const POPUP_ESCAPE_HOSTS = [
    ...YOUTUBE_HOSTS, 'instagram.com', 'tiktok.com', 'facebook.com', 'platform.twitter.com', 'reddit.com', 'redditmedia.com'
];
const EMBED_HOSTS = [...POPUP_ESCAPE_HOSTS, 'player.vimeo.com', 'player.bilibili.com', 'dailymotion.com'];
const BASE_SANDBOX = 'allow-scripts allow-same-origin allow-popups allow-presentation';
export const POPUP_ESCAPE_SANDBOX = BASE_SANDBOX + ' allow-popups-to-escape-sandbox';
const matchesHost = (hostname, hosts) => hosts.some(host => hostname === host || hostname.endsWith('.' + host));

export function postIframePolicy(src) {
    try {
        const url = new URL(src);
        if (url.protocol !== 'https:' || !matchesHost(url.hostname, EMBED_HOSTS)) return null;
        // Full provider pages can require a popup that does not inherit the embed sandbox.
        const escapesPopups = matchesHost(url.hostname, POPUP_ESCAPE_HOSTS);
        return {
            isYoutube: matchesHost(url.hostname, YOUTUBE_HOSTS),
            escapesPopups,
            sandbox: escapesPopups ? POPUP_ESCAPE_SANDBOX : BASE_SANDBOX
        };
    } catch { return null; }
}
