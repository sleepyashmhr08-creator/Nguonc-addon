const { addonBuilder, getRouter } = require('stremio-addon-sdk');
const axios = require('axios');
const http = require('http');

const NGUONC_API_BASE = 'https://phim.nguonc.com/api';
const PORT = process.env.PORT || 7860;

function getBaseUrl(req) {
    if (process.env.SPACE_HOST) {
        return `https://${process.env.SPACE_HOST}`;
    }
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const host = req.headers.host || `localhost:${PORT}`;
    return `${proto}://${host}`;
}

function escapeAttr(str = '') {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function isSafeHttpUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
        return false;
    }
}

const manifest = {
    id: 'org.stremio.nguonc.hfspace',
    version: '3.2.1',
    name: 'NguonC Phim (HF Space)',
    description: 'Xem phim NguonC - Chạy trên Hugging Face Spaces',
    resources: ['catalog', 'meta', 'stream'],
    types: ['movie', 'series'],
    idPrefixes: ['nguonc:'],
    catalogs: [
        {
            type: 'movie',
            id: 'nguonc-phim-moi',
            name: 'NguonC: Mới Cập Nhật',
            extra: [
                { name: 'search', isRequired: false },
                { name: 'skip', isRequired: false }
            ]
        },
        {
            type: 'movie',
            id: 'nguonc-phim-le',
            name: 'NguonC: Phim Lẻ',
            extra: [{ name: 'skip', isRequired: false }]
        },
        {
            type: 'series',
            id: 'nguonc-phim-bo',
            name: 'NguonC: Phim Bộ',
            extra: [{ name: 'skip', isRequired: false }]
        }
    ]
};

const builder = new addonBuilder(manifest);

function formatMetaPreview(item) {
    const isSeries = item.type === 'series' || (item.current_episode && item.current_episode !== 'Full');
    return {
        id: `nguonc:${item.slug}`,
        type: isSeries ? 'series' : 'movie',
        name: item.name,
        poster: item.thumb_url || item.poster_url,
        description: `Tên khác: ${item.original_name || 'N/A'} | Năm: ${item.year || 'N/A'}`
    };
}

builder.defineCatalogHandler(async (args) => {
    try {
        const skip = Number(args.extra?.skip) || 0;
        const page = Math.floor(skip / 24) + 1;

        let endpoint = `${NGUONC_API_BASE}/films/phim-moi-cap-nhat?page=${page}`;
        if (args.extra?.search) {
            const query = encodeURIComponent(args.extra.search);
            endpoint = `${NGUONC_API_BASE}/films/search?keyword=${query}&page=${page}`;
        } else if (args.id === 'nguonc-phim-le') {
            endpoint = `${NGUONC_API_BASE}/films/danh-sach/phim-le?page=${page}`;
        } else if (args.id === 'nguonc-phim-bo') {
            endpoint = `${NGUONC_API_BASE}/films/danh-sach/phim-bo?page=${page}`;
        }

        const response = await axios.get(endpoint, { timeout: 8000 });
        const items = response.data?.items || [];
        return { metas: items.map(formatMetaPreview) };
    } catch (err) {
        console.error('Catalog error:', err.message);
        return { metas: [] };
    }
});

builder.defineMetaHandler(async (args) => {
    const slug = args.id.replace(/^nguonc:/, '');

    try {
        const response = await axios.get(`${NGUONC_API_BASE}/film/${slug}`, { timeout: 8000 });
        const movie = response.data?.movie;
        if (!movie) return { meta: null };

        const isSeries = movie.type === 'series' || (movie.episodes && movie.episodes[0]?.items?.length > 1);

        const meta = {
            id: args.id,
            type: isSeries ? 'series' : 'movie',
            name: movie.name,
            poster: movie.thumb_url || movie.poster_url,
            background: movie.poster_url || movie.thumb_url,
            description: (movie.description || '').replace(/<[^>]*>?/gm, '').trim(),
            genres: movie.category
                ? Object.values(movie.category).map((c) => c.group?.name).filter(Boolean)
                : [],
            releaseInfo: String(movie.year || '')
        };

        if (isSeries && Array.isArray(movie.episodes)) {
            const videos = [];
            movie.episodes.forEach((server, serverIdx) => {
                (server.items || []).forEach((ep, epIdx) => {
                    const epNumMatch = String(ep.name || '').match(/\d+/);
                    const episodeNumber = epNumMatch ? Number(epNumMatch[0]) : epIdx + 1;

                    videos.push({
                        id: `nguonc:${slug}:${encodeURIComponent(server.server_name || `srv${serverIdx}`)}:${ep.slug}`,
                        title: `${ep.name} (${server.server_name || 'Server'})`,
                        season: serverIdx + 1,
                        episode: episodeNumber,
                        released: new Date().toISOString()
                    });
                });
            });
            meta.videos = videos;
        }

        return { meta };
    } catch (err) {
        console.error('Meta error:', err.message);
        return { meta: null };
    }
});

builder.defineStreamHandler(async (args) => {
    const parts = args.id.split(':');
    const slug = parts[1];
    const targetServer = parts[2] ? decodeURIComponent(parts[2]) : null;
    const targetEpSlug = parts[3] || null;

    if (!slug) return { streams: [] };

    try {
        const response = await axios.get(`${NGUONC_API_BASE}/film/${slug}`, { timeout: 8000 });
        const movie = response.data?.movie;
        if (!movie || !Array.isArray(movie.episodes)) return { streams: [] };

        const baseUrl = process.env.SPACE_HOST ? `https://${process.env.SPACE_HOST}` : `http://localhost:${PORT}`;
        const streams = [];

        for (const server of movie.episodes) {
            for (const ep of (server.items || [])) {
                const isMatch = targetEpSlug
                    ? (server.server_name === targetServer && ep.slug === targetEpSlug)
                    : true;

                if (isMatch && ep.embed && isSafeHttpUrl(ep.embed)) {
                    streams.push({
                        name: 'NguonC Web',
                        title: `▶ Mở Web Player (${server.server_name || 'Server'} - ${ep.name})`,
                        externalUrl: `${baseUrl}/player?url=${encodeURIComponent(ep.embed)}`
                    });
                }
            }
        }

        return { streams };
    } catch (err) {
        console.error('Stream error:', err.message);
        return { streams: [] };
    }
});

const addonInterface = builder.getInterface();
const addonRouter = getRouter(addonInterface);

const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, getBaseUrl(req));

    if (reqUrl.pathname === '/player') {
        const embedUrl = reqUrl.searchParams.get('url');

        if (!embedUrl || !isSafeHttpUrl(embedUrl)) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('URL không hợp lệ hoặc bị thiếu.');
        }

        const safeSrc = escapeAttr(embedUrl);
        const html = `<!DOCTYPE html>
<html lang="vi">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Đang tải phim...</title>
    <style>
        body, html { margin: 0; padding: 0; width: 100%; height: 100%; background-color: #000; overflow: hidden; }
        iframe { width: 100%; height: 100%; border: none; }
    </style>
</head>
<body>
    <iframe src="${safeSrc}" allowfullscreen="true" webkitallowfullscreen="true" mozallowfullscreen="true"></iframe>
</body>
</html>`;

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
    }

    addonRouter(req, res, () => {
        res.writeHead(404);
        res.end();
    });
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Addon NguonC đang chạy tại port ${PORT}`);
});
