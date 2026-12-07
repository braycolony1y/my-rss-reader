import { createRequire } from 'node:module';
import { isExactGoogleNewsDecode } from '../../google-news-destination.js';
import { boundCacheObject, CACHE_RETENTION } from './cache-retention.js';
import { createHash, randomUUID } from 'node:crypto';
import { hash, describe, tableFor, rowIdentity, CRITICAL_ARRAYS, CHILD_FIELDS, ARTICLE_KEYS,
    SMART_GENERATIONS, SMART_GENERATION_ARRAYS, SMART_GENERATION_PREFIX, generationCollection } from './codec.js';
import { normalizeStateUrl } from '../../utils/state-url.js';
import { ARTICLE_ORIGINAL_LINK_INDEX, MEMBER_ORIGINAL_LINK_INDEX, ORIGINAL_LINK_LOOKUP,
    ORIGINAL_LINK_VALUE, MEMBER_NESTED_INDEX, MEMBER_NESTED_VALUE, CACHE_PENDING_INDEX, CACHE_PENDING_ROWS,
    CACHE_DISMISSAL_EXPIRY_INDEX, CACHE_DISMISSAL_EXPIRY, CACHE_DISMISSAL_ROWS } from './schema.js';

const ENTRY_BATCH_SIZE = 500;
const MEMBER_READ_BYTES = 1024 * 1024;
const PROJECTION_CACHE_BYTES = 8 * 1024 * 1024;
const PATCH_DIGEST_PREFIX = 'row-patch:';
const RETAIN_SMART_DESTINATIONS = new Set(['smartRawArticles', 'smartClusters', 'smartClusteringInputs']);
// The publisher registry is needed only for writes. Keep it out of read workers
// and retain a synchronous repository API for offline callers.
const require = createRequire(import.meta.url);

function serializedArticle(row, relatedRows) {
    const json = row.payload;
    if (!row.related) return json;
    const field = '"relatedArticles":[' + (relatedRows.get(row.row_key) || []).map(member => member.payload).join(',') + ']';
    if (json === '{}') return '{' + field + '}';
    if (row.related === 1) return '{' + field + ',' + json.slice(1);

    // Split at the original property position. Copy the stored member JSON
    // directly, preserving its spelling and the root object's key order.
    const tokens = /["\[\]{},]/g, escapes = /["\\]/g;
    let depth = 0, remaining = row.related - 1;
    for (let token; (token = tokens.exec(json));) {
        if (token[0] === '"') {
            escapes.lastIndex = tokens.lastIndex;
            for (let end; (end = escapes.exec(json));) {
                if (end[0] === '"') break;
                escapes.lastIndex++;
            }
            tokens.lastIndex = escapes.lastIndex;
        } else if (token[0] === '{' || token[0] === '[') depth++;
        else if (token[0] === '}' || token[0] === ']') depth--;
        else if (depth === 1 && --remaining === 0) {
            return json.slice(0, tokens.lastIndex) + field + ',' + json.slice(tokens.lastIndex);
        }
    }
    return json.slice(0, -1) + ',' + field + '}';
}

export function measureCollection(timings, key, operation, parentTiming) {
    if (!timings) return operation();
    const timing = { key, ms: 0, rows: 0, changed: 0, deleted: 0, sideWrites: 0, bytes: 0 };
    timings.push(timing);
    const started = performance.now();
    try {
        return operation(timing);
    } finally {
        const elapsed = performance.now() - started;
        timing.ms += elapsed;
        // Report a partitioned child separately without counting its time twice.
        if (parentTiming) parentTiming.ms -= elapsed;
    }
}

export function createRepository(db, { trackInput = true } = {}) {
    const prepared = new Map();
    const sql = text => { if (!prepared.has(text)) prepared.set(text, db.prepare(text)); return prepared.get(text); };
    let writes = 0, unchanged = 0;
    const inputFingerprints = new Map();
    const projectionCache = new Map();
    let projectionBytes = 0;
    function rememberInput(key, prior, inputDigest) {
        inputFingerprints.set(key, { revision: prior.revision, digest: prior.digest, inputDigest });
    }
    function sameInput(key, prior, inputDigest) {
        const known = inputFingerprints.get(key);
        return known && known.revision === prior?.revision && known.digest === prior.digest && known.inputDigest === inputDigest;
    }
    const hasHeads = Boolean(sql("SELECT 1 FROM sqlite_schema WHERE name='smart_collection_heads'").get());
    const storageKey = key => hasHeads && SMART_GENERATIONS.has(key)
        ? sql('SELECT storage FROM smart_collection_heads WHERE name=?').get(key)?.storage ?? key : key;
    const isStoredChild = (key, field) => (hasHeads || key !== 'smartTopPrefilterState')
        && CHILD_FIELDS[key]?.has(field);
    const info = key => sql('SELECT * FROM collections WHERE name=?').get(storageKey(key));
    const source = (url, timing) => {
        if (!url) return null;
        const inserted = sql('INSERT INTO sources(url) VALUES(?) ON CONFLICT DO NOTHING').run(String(url));
        if (timing) timing.sideWrites += Number(inserted.changes);
        return sql('SELECT id FROM sources WHERE url=?').get(String(url)).id;
    };
    function record(key, id, position, value, timing, timings, articleRows) {
        const logical = generationCollection(key);
        if(isStoredChild(logical, id) && value && typeof value==='object') {
            const child=`$${logical}.${id}`;
            if (value.$sqliteCollection !== child || info(child)?.shape !== 'array') {
                write(child,value,{allowLargeReduction:true},timings,timing);
            }
            value={$sqliteCollection:child};
        }
        return writeRow(key, id, position, value, timing, articleRows);
    }
    function writeRow(key, id, position, value, timing, articleRows) {
        const table = tableFor(key), serialized = JSON.stringify(value), digest = hash(serialized);
        if (timing) {
            timing.rows++;
            // Existing string length is a cheap byte estimate for mostly ASCII JSON.
            timing.bytes += serialized.length;
        }
        const prior = articleRows ? articleRows.previous.get(id)
            : sql(`SELECT digest,position${table === 'articles' ? ',related' : ''} FROM ${table} WHERE collection=? AND row_key=?`).get(key,id);
        articleRows?.previous.delete(id);
        if (prior?.digest === digest) {
            if (prior.position !== position) { sql(`UPDATE ${table} SET position=? WHERE collection=? AND row_key=?`).run(position,key,id); writes++; }
            else unchanged++;
            return digest;
        }
        const article = value && typeof value === 'object' ? value : {};
        if (table === 'articles') {
            const related = Array.isArray(article.relatedArticles), payload = related ? { ...article } : value;
            if (related) delete payload.relatedArticles;
            const date = Date.parse(article.pubDate || '');
            let sourceId = articleRows?.sources.get(article.feedUrl);
            if (sourceId === undefined) {
                sourceId = source(article.feedUrl, timing);
                articleRows?.sources.set(article.feedUrl, sourceId);
            }
            sql(`INSERT INTO articles(collection,row_key,position,source_id,link,normalized_link,article_id,cluster_id,title,category,region,published_at,hotness,payload,related,digest)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(collection,row_key) DO UPDATE SET
                position=excluded.position,source_id=excluded.source_id,link=excluded.link,normalized_link=excluded.normalized_link,article_id=excluded.article_id,
                cluster_id=excluded.cluster_id,title=excluded.title,category=excluded.category,region=excluded.region,
                published_at=excluded.published_at,hotness=excluded.hotness,payload=excluded.payload,related=excluded.related,digest=excluded.digest`)
                .run(key,id,position,sourceId,article.link == null ? null : String(article.link),normalizeStateUrl(article.link),
                    article.articleKey == null ? null : String(article.articleKey),article.clusterId == null ? null : String(article.clusterId),
                    article.title == null ? null : String(article.title),article.smartCategory ?? article.feedCategory ?? null,
                    article.region ?? null,Number.isFinite(date) ? date : null,Number.isFinite(article.hotness) ? article.hotness : null,
                    related ? JSON.stringify(payload) : serialized,related ? Object.keys(article).indexOf('relatedArticles') + 1 : 0,digest);
            if (prior?.related) {
                const removedMembers = sql('DELETE FROM cluster_members WHERE collection=? AND cluster_key=? AND position>=?')
                    .run(key, id, related ? article.relatedArticles.length : 0);
                if (timing) timing.sideWrites += Number(removedMembers.changes);
            }
            if (related) {
                const upsertMember = sql(`INSERT INTO cluster_members VALUES(?,?,?,?,?)
                    ON CONFLICT(collection,cluster_key,position) DO UPDATE SET link=excluded.link,payload=excluded.payload
                    WHERE cluster_members.payload<>excluded.payload OR cluster_members.link IS NOT excluded.link`);
                for (const [i, member] of article.relatedArticles.entries()) {
                    const result = upsertMember.run(key,id,i,member?.link ?? null,JSON.stringify(member));
                    if (timing) timing.sideWrites += Number(result.changes);
                }
            }
            const removedRankings = sql('DELETE FROM rankings WHERE collection=? AND article_key=?').run(key,id);
            if (timing) timing.sideWrites += Number(removedRankings.changes);
            if (article.topStory?.feed) {
                sql('INSERT INTO rankings VALUES(?,?,?,?,?,?)').run(key,id,String(article.topStory.feed),
                    Number.isInteger(article.topStory.rank) ? article.topStory.rank : null,
                    Number.isFinite(article.ranking?.score) ? article.ranking.score : null,article.topStory.isTop ? 1 : 0);
                if (timing) timing.sideWrites++;
            }
        } else if (table === 'feeds') {
            sql(`INSERT INTO feeds VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(collection,row_key) DO UPDATE SET
                position=excluded.position,source_id=excluded.source_id,title=excluded.title,category=excluded.category,payload=excluded.payload,digest=excluded.digest`)
                .run(key,id,position,source(article.url,timing),article.title ?? null,article.category ?? null,serialized,digest);
        } else {
            const link = typeof value === 'string' ? value : value?.url ?? value?.link ?? (key === 'recentReadAt' ? id : null);
            const withLink = table === 'boards' || table === 'reading_states';
            sql(`INSERT INTO ${table}(collection,row_key,position,${withLink ? 'link,' : ''}value,digest)
                VALUES(${withLink ? '?,?,?,?,?,?' : '?,?,?,?,?'}) ON CONFLICT(collection,row_key) DO UPDATE SET
                position=excluded.position,${withLink ? 'link=excluded.link,' : ''}value=excluded.value,digest=excluded.digest`)
                .run(...[key,id,position,...(withLink ? [link == null ? null : String(link)] : []),serialized,digest]);
        }
        if (timing) timing.changed++;
        writes++;
        return digest;
    }
    function materialize(row, key, relatedRows) {
        let value = JSON.parse(row.payload ?? row.value);
        const logical = generationCollection(key);
        if(CHILD_FIELDS[logical]?.has(row.row_key) && value?.$sqliteCollection===`$${logical}.${row.row_key}`) {
            const child = value.$sqliteCollection;
            const descriptor = info(child);
            const stored = read(child);
            return descriptor?.encoding === 'json' && descriptor.shape !== 'scalar' ? JSON.parse(stored) : stored;
        }
        if (tableFor(key) === 'articles' && row.related) {
            const members = (relatedRows ? relatedRows.get(row.row_key) || [] : sql(
            'SELECT payload FROM cluster_members WHERE collection=? AND cluster_key=? ORDER BY position'
            ).all(key,row.row_key)).map(member => JSON.parse(member.payload));
            const pairs=Object.entries(value);pairs.splice(row.related-1,0,['relatedArticles',members]);
            value=Object.fromEntries(pairs);
        }
        return value;
    }
    function* rowBatches(key, table) {
        // A child collection can recursively open the same query shape.
        const cursor = db.prepare(`SELECT * FROM ${table} WHERE collection=? ORDER BY position`).iterate(key);
        let rows = [], bytes = 0;
        for (const row of cursor) {
            row.bytes = Buffer.byteLength(row.payload ?? row.value);
            if (rows.length && (rows.length === ENTRY_BATCH_SIZE || bytes + row.bytes > MEMBER_READ_BYTES)) {
                yield rows;
                rows = [];
                bytes = 0;
            }
            bytes += row.bytes;
            rows.push(row);
        }
        if (rows.length) yield rows;
    }
    function* entries(key) {
        key = storageKey(key);
        const table = tableFor(key);
        for (const rows of rowBatches(key, table)) {
            const related = table === 'articles' ? membersFor(key, rows) : undefined;
            for (const row of rows) {
                // Size from stored text, including split member payloads.
                const members = related?.get(row.row_key);
                let bytes = row.bytes;
                if (members) {
                    bytes += 24;
                    for (const member of members) bytes += Buffer.byteLength(member.payload) + 1;
                }
                yield { key: row.row_key, value: materialize(row, key, related), digest: row.digest, bytes };
            }
        }
    }
    function arrayField(key, field) {
        const table = tableFor(key);
        const storage = storageKey(key);
        if (table === 'articles' || table === 'feeds') return null;
        const child = `$${key}.${field}`;
        if (CHILD_FIELDS[key]?.has(field) && info(child)?.shape === 'array' && childLinked(key, field, child)) {
            const rows = sql(`SELECT row_key,CASE WHEN row_key=? THEN '[]' ELSE value END AS value
                FROM ${table} WHERE collection=? ORDER BY position`).all(field, storage);
            const value = Object.fromEntries(rows.map(row => [row.row_key, materialize(row, key)]));
            return { value, bytes: rows.reduce((bytes, row) => bytes + Buffer.byteLength(row.value), 0), elements: entries(child) };
        }
        const rows = sql(`SELECT row_key,
            CASE WHEN row_key=? AND substr(value,1,1)='[' THEN '[]' ELSE value END AS value,
            row_key=? AND substr(value,1,1)='[' AS streamed
            FROM ${table} WHERE collection=? ORDER BY position`).all(field,field,storage);
        if (!rows.some(row => row.streamed)) return null;
        let bytes = 0;
        const value = Object.fromEntries(rows.map(row => {
            bytes += Buffer.byteLength(row.row_key) + Buffer.byteLength(row.value) + 4;
            return [row.row_key, materialize(row,key)];
        }));
        const items = db.prepare(`SELECT item.key AS position, type,
            CASE WHEN type='integer' THEN CAST(item.value AS REAL) ELSE item.value END AS value
            FROM json_each((SELECT value FROM ${table} WHERE collection=? AND row_key=?)) AS item`);
        function* elements() {
            for (const row of items.iterate(storage,field)) {
                let value = row.value;
                // SQLite's text value is unquoted. Structured clone needs the
                // decoded string, so its UTF-8 length is enough for sizing.
                const bytes = typeof value === 'string' ? Buffer.byteLength(value) + 2 : 32;
                if (row.type === 'true' || row.type === 'false') value = row.type === 'true';
                if (row.type === 'object' || row.type === 'array') value = JSON.parse(value);
                // JSON string escapes can encode lone surrogates. Use their
                // JSON spelling when SQLite's UTF-8 text conversion is lossy.
                if (row.type === 'text' && value.includes('\uFFFD')) {
                    value = JSON.parse(sql(`SELECT value -> CAST(? AS INTEGER) AS json
                        FROM ${table} WHERE collection=? AND row_key=?`).get(row.position,storage,field).json);
                }
                yield { value, bytes };
            }
        }
        return { value, bytes, elements: elements() };
    }
    function read(key, timing, describeInput) {
        const descriptor = info(key);
        if (!descriptor) return null;
        const serialized = serializeCollection(key, descriptor, timing);
        if (timing) timing.bytes = serialized.length;
        if (trackInput && descriptor.shape !== 'scalar' && descriptor.encoding === 'json' && ARTICLE_KEYS.has(key) && canRememberInput(key, serialized)) {
            rememberInput(key, descriptor, hash(serialized));
            if (describeInput) describeInput.sameInputSafe = true;
        }
        return descriptor.shape === 'scalar' || descriptor.encoding !== 'json' ? JSON.parse(serialized) : serialized;
    }
    function serializeCollection(key, descriptor = info(key), timing) {
        let serialized = '';
        for (const part of serializedParts(key, descriptor, timing)) serialized += part;
        return serialized;
    }
    function* serializedParts(key, descriptor, timing) {
        if (!descriptor || descriptor.shape === 'scalar') {
            yield descriptor ? descriptor.scalar : 'null';
            return;
        }
        key = descriptor.name;
        const logical = generationCollection(key);
        const table = tableFor(key), array = descriptor.shape === 'array';
        yield array ? '[' : '{';
        let first = true;
        for (const rows of rowBatches(key, table)) {
            const related = table === 'articles' ? membersFor(key, rows) : undefined;
            for (const row of rows) {
                let json = row.payload ?? row.value;
                if (CHILD_FIELDS[logical]?.has(row.row_key)) {
                    const marker = JSON.parse(json);
                    if (marker?.$sqliteCollection === `$${logical}.${row.row_key}`) {
                        yield (first ? '' : ',') + (array ? '' : JSON.stringify(row.row_key) + ':');
                        yield* serializedParts(marker.$sqliteCollection, info(marker.$sqliteCollection));
                        first = false;
                        if (timing) timing.rows++;
                        continue;
                    }
                } else if (table === 'articles' && row.related) json = serializedArticle(row, related);
                yield (first ? '' : ',') + (array ? '' : JSON.stringify(row.row_key) + ':') + json;
                first = false;
                if (timing) timing.rows++;
            }
        }
        yield array ? ']' : '}';
    }
    function transferFlatArticles(descriptor, timing, transfer) {
        // SQLite concatenates plain payloads without crossing the JS binding
        // once per row. Fall back to the normal reader for split related data.
        const row = sql(`SELECT '[' || coalesce(group_concat(payload, ','), '') || ']' AS json, max(related) AS related
            FROM (SELECT payload,related FROM articles WHERE collection='articles' ORDER BY position)`).get();
        if (row.related) return null;
        const buffer = Buffer.allocUnsafeSlow(Buffer.byteLength(row.json));
        buffer.write(row.json);
        transfer.push(buffer.buffer);
        timing.rows = descriptor.item_count;
        timing.bytes = buffer.length;
        return { jsonChunks: [buffer], bytes: buffer.length };
    }
    function transferCollection(key, descriptor, timing, transfer) {
        const jsonChunks = [];
        let chunk = '', bytes = 0;
        const flush = () => {
            // Dedicated backing stores can be transferred to the main thread.
            const buffer = Buffer.allocUnsafeSlow(Buffer.byteLength(chunk));
            buffer.write(chunk);
            chunk = '';
            jsonChunks.push(buffer);
            transfer.push(buffer.buffer);
            bytes += buffer.length;
        };
        for (const part of serializedParts(key, descriptor, timing)) {
            chunk += part;
            timing.bytes += part.length;
            if (chunk.length >= 256 * 1024) flush();
        }
        if (chunk) flush();
        return { jsonChunks, bytes };
    }
    function beginCollection(key, encoding, shape, timing) {
        const previous = info(key);
        sql(`INSERT INTO collections(name,encoding,shape) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET encoding=excluded.encoding,shape=excluded.shape`).run(key,encoding,shape);
        if (previous && previous.shape !== shape) {
            const deleted = sql(`DELETE FROM ${tableFor(key)} WHERE collection=?`).run(key);
            if (timing) timing.deleted += Number(deleted.changes);
        }
        return previous;
    }
    function finishCollection(key, previous, encoding, shape, digest, count, scalar = null) {
        const changed = !previous || previous.digest !== digest || previous.encoding !== encoding || previous.shape !== shape;
        if (changed) sql('UPDATE collections SET encoding=?,shape=?,revision=revision+1,digest=?,item_count=?,scalar=? WHERE name=?')
            .run(encoding,shape,digest,count,scalar,key);
        return changed;
    }
    function canRememberInput(key, json) {
        // Stored/canonical JSON cannot hide a wrapper hostname in escapes.
        // An input with a wrapper may need to preserve a newly resolved URL.
        return !RETAIN_SMART_DESTINATIONS.has(key) || !json.includes('news.google.com/');
    }
    function write(key, value, options = {}, timings, parentTiming, transferred = false) {
        return measureCollection(timings, key, timing => writeCollection(key, value, options, timing, timings, transferred), parentTiming);
    }
    function writeCollection(key, value, options, timing, timings, transferred) {
        if (value === undefined) throw Error(`Undefined database value: ${key}`);
        const prior = info(key);
        const articleKey = ARTICLE_KEYS.has(key);
        // UTF-8 hashing replaces lone UTF-16 surrogates. Keep the normal
        // parse path for a raw string where replacement would change it.
        const inputDigest = articleKey && (transferred || (typeof value === 'string' && value.isWellFormed()))
            ? hash(value) : undefined;
        if (inputDigest && sameInput(key, prior, inputDigest)) {
            unchanged += prior.item_count;
            return false;
        }
        if (transferred) value = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
        const described = describe(key,value), {encoding,shape}=described;
        const retain = prior && shape === 'array' && RETAIN_SMART_DESTINATIONS.has(key);
        let hasWrappers = false;
        const decoded = retain
            ? retainSmartDestinations(key, described.decoded, () => { hasWrappers = true; })
            : boundCacheObject(key, described.decoded);
        const count = shape === 'array' ? decoded.length : shape === 'object' ? Object.keys(decoded).length : 0;
        if (prior && CRITICAL_ARRAYS.has(key)) {
            if (prior.item_count > 0 && !count && !(key === 'blockedArticleKeywords' && options.allowLargeReduction)) throw Error(`[DB SAFETY] Refusing to wipe ${prior.item_count} ${key}`);
            const minimum = key === 'feeds' && prior.item_count >= 3 ? .5 : prior.item_count >= 20 ? .1 : 0;
            if (minimum && count < Math.ceil(prior.item_count * minimum) && !options.allowLargeReduction) throw Error(`[DB SAFETY] Refusing unexpected ${key} reduction`);
        }
        const logicalKey = generationCollection(key);
        key = storageKey(key);
        const previous = prior?.encoding === encoding && prior.shape === shape ? prior : beginCollection(key,encoding,shape,timing);
        if (shape === 'scalar') {
            const scalarDigest = hash(JSON.stringify(value)), scalar = JSON.stringify(value);
            if (timing) timing.bytes = scalar.length;
            return finishCollection(key,previous,encoding,shape,scalarDigest,0,scalar);
        }
        const table = tableFor(key);
        // Read unchanged article fingerprints in one scan. Only changed
        // payloads touch relational columns, member rows or source indexes.
        const articleRows = articleKey ? {
            previous: new Map(sql('SELECT row_key,digest,position,related FROM articles WHERE collection=?').all(key)
                .map(row => [row.row_key, row])),
            sources: new Map()
        } : undefined;
        const seen = new Map(), keep = articleRows ? null : new Set(), digest = createHash('sha256');
        digest.update('[');
        const iterable = shape === 'array' ? decoded.entries() : Object.entries(decoded);
        let position = 0;
        for (const [index,item] of iterable) {
            const id = shape === 'array' ? rowIdentity(item,index,seen) : index;
            keep?.add(id);
            const rowDigest = record(key, id, position++, item, timing, timings, articleRows);
            const effective = isStoredChild(logicalKey, id) && item && typeof item === 'object' ? info(`$${logicalKey}.${id}`).digest : rowDigest;
            digest.update((position > 1 ? ',' : '') + JSON.stringify([id, effective]));
        }
        const missing = articleRows ? articleRows.previous.values()
            : sql(`SELECT row_key FROM ${table} WHERE collection=?`).all(key).filter(row => !keep.has(row.row_key));
        for (const row of missing) {
            const deleted = sql(`DELETE FROM ${table} WHERE collection=? AND row_key=?`).run(key,row.row_key);
            if (timing) timing.deleted += Number(deleted.changes);
            writes++;
        }
        const changed = finishCollection(key, previous, encoding, shape, digest.update(']').digest('hex'), count);
        // Remember only inputs that bypassed destination repair. For the
        // first Smart write, keep the conservative raw check (no prior to scan).
        const mayIntroduceAliases = inputDigest && RETAIN_SMART_DESTINATIONS.has(logicalKey) && !retain
            && (value.includes('\u005c') || !canRememberInput(logicalKey, value));
        if (inputDigest && (!changed || (!hasWrappers && !mayIntroduceAliases))) rememberInput(logicalKey, info(key), inputDigest);
        return changed;
    }
    // One indexed child query per page/corpus instead of one query per cluster.
    function membersFor(key, rows) {
        const members = new Map();
        const ids = rows?.filter(row=>row.related).map(row=>row.row_key);
        if (ids && !ids.length) return members;
        const query = ids
            ? `SELECT cluster_key,payload FROM json_each(?) wanted CROSS JOIN cluster_members
                WHERE collection=? AND cluster_key=wanted.value ORDER BY cluster_key,position`
            : 'SELECT cluster_key,payload FROM cluster_members WHERE collection=? ORDER BY cluster_key,position';
        for (const row of sql(query).iterate(...(ids ? [JSON.stringify(ids), key] : [key]))) {
            if (!members.has(row.cluster_key)) members.set(row.cluster_key,[]);
            members.get(row.cluster_key).push(row);
        }
        // Missing children are an empty array, never another per-row query.
        for (const id of ids || []) if (!members.has(id)) members.set(id,[]);
        return members;
    }
    function findArticles(key, { links, normalizedLinks, includeOriginalLink, category, limit, offset = 0 } = {}) {
        key = storageKey(key);
        if (tableFor(key) !== 'articles') throw Error('Not an article collection');
        if (links && !links.length) return [];
        if (normalizedLinks && !normalizedLinks.length) return [];
        // JSON_each binds a single parameter, avoiding SQLite's variable limit.
        const clauses = ['collection=?'], params = [key];
        let articlesTable = 'articles';
        if (links) { clauses.push('link IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(links)); }
        if (normalizedLinks) {
            const requested = JSON.stringify(normalizedLinks.map(normalizeStateUrl));
            const matchLink = 'normalized_link IN (SELECT value FROM json_each(?))';
            if (includeOriginalLink) {
                // Drive the outer read by rowid even for small ordered pages.
                // Otherwise the planner can walk the whole collection in order.
                articlesTable = 'articles NOT INDEXED';
                clauses.push(`rowid IN (
                    SELECT rowid FROM articles INDEXED BY articles_normalized_link WHERE collection=? AND ${matchLink}
                    UNION
                    SELECT rowid FROM articles INDEXED BY ${ARTICLE_ORIGINAL_LINK_INDEX} WHERE collection=? AND ${ORIGINAL_LINK_LOOKUP} IS NOT NULL
                        AND ${ORIGINAL_LINK_LOOKUP} IN (SELECT value FROM json_each(?))
                )`);
                params.push(key, requested, key, requested);
            } else {
                clauses.push(matchLink);
                params.push(requested);
            }
        }
        if (category) { clauses.push('category=?'); params.push(category); }
        let query = `SELECT * FROM ${articlesTable} WHERE ` + clauses.join(' AND ') + ' ORDER BY position';
        if (limit != null) { query += ' LIMIT ? OFFSET ?'; params.push(Math.max(0,limit),Math.max(0,offset)); }
        const rows=sql(query).all(...params),members=membersFor(key,rows);
        return rows.map(row => materialize(row,key,members));
    }
    function linkProjection(key, descriptor = info(key)) {
        if (tableFor(key) !== 'articles') throw Error('Link projection requires article collection');
        if (!descriptor) return null;
        key = descriptor.name;
        // Read sparse expression values directly from their indexes. The ordered
        // collection reads below only need relational columns.
        const indexedValues = (table, index, value, lookup = value) => new Map(sql(`SELECT rowid,${value} AS value
            FROM ${table} INDEXED BY ${index} WHERE collection=? AND ${lookup} IS NOT NULL`)
            .all(key).map(row => [row.rowid, row.value]));
        const articleOriginals = indexedValues('articles', ARTICLE_ORIGINAL_LINK_INDEX, ORIGINAL_LINK_VALUE, ORIGINAL_LINK_LOOKUP);
        const memberOriginals = indexedValues('cluster_members', MEMBER_ORIGINAL_LINK_INDEX, ORIGINAL_LINK_VALUE, ORIGINAL_LINK_LOOKUP);
        const nestedMembers = indexedValues('cluster_members', MEMBER_NESTED_INDEX, MEMBER_NESTED_VALUE);
        const projected = (link, originalLink) => ({ link, ...(originalLink && originalLink !== link ? { originalLink } : {}) });
        const related = new Map();
        for (const row of sql(`SELECT rowid,cluster_key,link FROM cluster_members
            WHERE collection=? ORDER BY cluster_key,position`).iterate(key)) {
            if (!related.has(row.cluster_key)) related.set(row.cluster_key, []);
            const member = projected(row.link, memberOriginals.get(row.rowid));
            const nested = nestedMembers.get(row.rowid);
            if (nested) member.relatedArticles = JSON.parse(nested);
            related.get(row.cluster_key).push(member);
        }
        return sql('SELECT rowid,row_key,link,related FROM articles WHERE collection=? ORDER BY position').all(key)
            .map(row => ({...projected(row.link, articleOriginals.get(row.rowid)),
                ...(row.related ? { relatedArticles: related.get(row.row_key) || [] } : {})}));
    }
    function serializedLinkProjection(key, descriptor, timing) {
        if (!descriptor) return null;
        const cached = projectionCache.get(key);
        if (cached?.revision === descriptor.revision && cached.digest === descriptor.digest) return cached.value.toString('utf8');
        if (cached) {
            projectionCache.delete(key);
            projectionBytes -= cached.bytes;
        }
        const projectedRows = linkProjection(key, descriptor);
        if (timing) timing.rows = projectedRows.length;
        const value = JSON.stringify(projectedRows);
        const bytes = Buffer.byteLength(value);
        if (bytes <= PROJECTION_CACHE_BYTES) {
            while (projectionBytes + bytes > PROJECTION_CACHE_BYTES) {
                const oldest = projectionCache.keys().next().value;
                projectionBytes -= projectionCache.get(oldest).bytes;
                projectionCache.delete(oldest);
            }
            projectionCache.set(key, { revision: descriptor.revision, digest: descriptor.digest, value: Buffer.from(value), bytes });
            projectionBytes += bytes;
        }
        return value;
    }
    function mapEntries(key,ids,timing){
        const descriptor = info(key);
        if(!descriptor)return {};
        if(descriptor.shape!=='object')throw Error('Entry lookup requires an object collection');
        key = descriptor.name;
        const rows=sql(`SELECT * FROM ${tableFor(key)} WHERE collection=? AND row_key IN (SELECT value FROM json_each(?))`).all(key,JSON.stringify(ids));
        if (timing) timing.rows = rows.length;
        return Object.fromEntries(rows.map(row=>[row.row_key,materialize(row,key)]));
    }
    function childName(key, field) {
        const child = `$${key}.${field}`;
        if (!CHILD_FIELDS[key]?.has(field) || tableFor(child) !== 'metadata_entries')
            throw Error(`Not a child map: ${key}.${field}`);
        return child;
    }
    function childLinked(key, field, child) {
        const row = sql(`SELECT value FROM ${tableFor(key)} WHERE collection=? AND row_key=?`).get(storageKey(key), field);
        return Boolean(row && JSON.parse(row.value)?.$sqliteCollection === child);
    }
    function boundedEntries(key, ids, timing) {
        const pairs = [];
        const select = sql(`SELECT row_key,value FROM ${tableFor(key)}
            WHERE collection=? AND row_key IN (SELECT value FROM json_each(?))`);
        for (let start = 0; start < ids.length; start += ENTRY_BATCH_SIZE) {
            for (const row of select.iterate(key, JSON.stringify(ids.slice(start, start + ENTRY_BATCH_SIZE)))) {
                pairs.push([row.row_key, JSON.parse(row.value)]);
                if (timing) { timing.rows++; timing.bytes += row.value.length; }
            }
        }
        return Object.fromEntries(pairs);
    }
    function getChildEntries(key, ids, { fields = [], children = [] }, timings) {
        const fieldsValue = measureCollection(timings, key, timing => {
            const prior = info(key);
            if (!prior) return null;
            if (prior.shape !== 'object' || fields.some(field => CHILD_FIELDS[key]?.has(field)))
                throw Error('Field lookup requires an object collection and scalar field names');
            return boundedEntries(key, fields, timing);
        });
        if (fieldsValue === null) return null;
        return { fields: fieldsValue, children: Object.fromEntries(children.map(field => {
            const child = childName(key, field);
            return [field, measureCollection(timings, child, timing =>
                childLinked(key, field, child) ? boundedEntries(child, ids, timing) : {})];
        })) };
    }
    function nextMapPosition(key) {
        return (sql(`SELECT position FROM ${tableFor(key)} WHERE collection=? ORDER BY position DESC LIMIT 1`).get(key)?.position ?? -1) + 1;
    }
    function patchMapRows(key, values, remove, timing) {
        const prior = info(key);
        if (prior && prior.shape !== 'object') throw Error('Entry update requires an object collection');
        const table = tableFor(key);
        let count = prior?.item_count ?? 0;
        const before = writes;
        let nextPosition = nextMapPosition(key);
        for (const [id, value] of Object.entries(values)) {
            const row = sql(`SELECT position FROM ${table} WHERE collection=? AND row_key=?`).get(key,id);
            if (!row) count++;
            writeRow(key, id, row?.position ?? nextPosition++, value, timing);
        }
        const drop = sql(`DELETE FROM ${table} WHERE collection=? AND row_key IN (SELECT value FROM json_each(?))`);
        for (let start = 0; start < remove.length; start += ENTRY_BATCH_SIZE) {
            const deleted = Number(drop.run(key, JSON.stringify(remove.slice(start, start + ENTRY_BATCH_SIZE))).changes);
            if (timing) timing.deleted += deleted;
            writes += deleted;
            count -= deleted;
        }
        return { changed: writes !== before, count, prior };
    }
    function patchChildEntries(key, patches, fields, timings) {
        if (!Object.hasOwn(CHILD_FIELDS, key) || tableFor(key) !== 'metadata_entries' ||
            Object.entries(fields).some(([id, value]) => CHILD_FIELDS[key].has(id) || (value !== null && typeof value === 'object')))
            throw Error('Expected scalar fields and partitioned child maps');
        return measureCollection(timings, key, parentTiming => {
            const parent = info(key), encoding = parent?.encoding ?? 'json', changed = [];
            if (parent && parent.shape !== 'object') throw Error('Entry update requires an object collection');
            if (!parent) beginCollection(key, encoding, 'object', parentTiming);
            const markers = { ...fields };
            for (const [field, { upsert = {}, remove = [] }] of Object.entries(patches)) {
                const child = childName(key, field);
                const linked = childLinked(key, field, child);
                if (!linked && parent && !Object.keys(upsert).length) continue;
                measureCollection(timings, child, timing => {
                    if (!linked) {
                        if (info(child)) throw Error(`Unlinked child collection: ${child}`);
                        beginCollection(child, 'native', 'object', timing);
                        markers[field] = { $sqliteCollection: child };
                    }
                    const delta = patchMapRows(child, upsert, remove, timing);
                    if (delta.changed || !linked) {
                        // Revisions and fingerprints must change without rehashing the untouched rows.
                        finishCollection(child, delta.prior, delta.prior.encoding, 'object',
                            PATCH_DIGEST_PREFIX + randomUUID(), delta.count);
                        changed.push(child);
                    }
                }, parentTiming);
            }
            const update = patchMapRows(key, markers, [], parentTiming);
            if ((!parent || update.changed || changed.length) && refreshDigest(key, parent, encoding)) changed.push(key);
            return changed;
        });
    }
    function cacheLedgerPending(timing) {
        if (!childLinked('cacheIdentityLedger', 'articles', '$cacheIdentityLedger.articles')) return [];
        const pending = [];
        for (const row of sql(`SELECT json_extract(value,'$.pending') AS article FROM metadata_entries
            INDEXED BY ${CACHE_PENDING_INDEX} WHERE ${CACHE_PENDING_ROWS} ORDER BY position`).iterate()) {
            pending.push(JSON.parse(row.article));
            if (timing) { timing.rows++; timing.bytes += row.article.length; }
        }
        return pending;
    }
    function expiredCacheDismissals(now, timing) {
        if (!childLinked('cacheIdentityLedger', 'dismissals', '$cacheIdentityLedger.dismissals')) return [];
        const rows = sql(`SELECT row_key FROM metadata_entries INDEXED BY ${CACHE_DISMISSAL_EXPIRY_INDEX}
            WHERE ${CACHE_DISMISSAL_ROWS} AND ${CACHE_DISMISSAL_EXPIRY} <= ?`).all(now);
        if (timing) timing.rows = rows.length;
        return rows.map(row => row.row_key);
    }
    // Keep the original row identities and relative ordering. Deleting a
    // state does not renumber the rest of the collection.
    function patchOrderedArray(key, values, timing) {
        const prior = info(key);
        if (prior && prior.shape !== 'array') throw Error('Expected an ordered array collection');
        const encoding = prior?.encoding || 'json';
        const table = tableFor(key);
        const previous = new Map(sql(`SELECT row_key,position,digest FROM ${table} WHERE collection=? ORDER BY position`)
            .all(key).map(row => [row.row_key, row]));
        let appendAt = (Array.from(previous.values()).at(-1)?.position ?? -1) + 1;
        let position = -1;
        const seen = new Map();
        const digest = createHash('sha256').update('[');
        if (!prior) beginCollection(key, encoding, 'array');
        for (const [index, value] of values.entries()) {
            const id = rowIdentity(value, index, seen);
            const row = previous.get(id);
            position = row && row.position > position ? row.position : appendAt++;
            const rowDigest = row?.position === position && typeof value === 'string'
                ? row.digest : record(key, id, position, value, timing);
            digest.update((index ? ',' : '') + JSON.stringify([id, rowDigest]));
            previous.delete(id);
        }
        for (const id of previous.keys()) {
            sql(`DELETE FROM ${table} WHERE collection=? AND row_key=?`).run(key, id);
            if (timing) timing.deleted++;
            writes++;
        }
        return finishCollection(key, prior, encoding, 'array', digest.update(']').digest('hex'), values.length);
    }

    function bumpRecentRead(link, at, limit, timing) {
        const key = 'recentReadAt';
        const current = Number(mapEntries(key, [link])[link]) || 0;
        const value = Math.max(current, at);
        const prior = info(key);
        const encoding = prior?.encoding || 'json';
        if (!prior) beginCollection(key, encoding, 'object');
        const update = patchMapRows(key, { [link]: value }, [], timing);
        const deleted = update.count <= limit ? 0 : Number(sql(`DELETE FROM reading_states WHERE collection=? AND row_key IN (
            SELECT row_key FROM reading_states WHERE collection=?
            ORDER BY CAST(json_extract(value,'$') AS REAL) DESC, position LIMIT -1 OFFSET ?
        )`).run(key, key, limit).changes);
        timing.deleted += deleted;
        writes += deleted;
        return { value, changed: (!prior || update.changed || deleted > 0) && refreshDigest(key, prior, encoding) };
    }

    function patchMap(key,values,remove=[],timing,timings){
        const prior=info(key);
        if(prior&&prior.shape!=='object')throw Error('Entry update requires an object collection');
        key = prior?.name ?? key;
        const encoding=prior?.encoding||'json';beginCollection(key,encoding,'object');
        const table=tableFor(key);
        let nextPosition=nextMapPosition(key);
        const beforeWrites=writes;
        if(Object.hasOwn(CACHE_RETENTION,key))values=boundCacheObject(key,values);
        for(const [id,value]of Object.entries(values)){
            const position=sql(`SELECT position FROM ${table} WHERE collection=? AND row_key=?`).get(key,id)?.position??nextPosition++;
            record(key,id,position,value,timing,timings);
        }
        for(const id of remove) {
            const deleted = Number(sql(`DELETE FROM ${table} WHERE collection=? AND row_key=?`).run(key,id).changes);
            if (timing) timing.deleted += deleted;
            writes += deleted;
        }
        if(prior && writes===beforeWrites)return false;
        // Age/count/byte retention of derived caches runs in the 6-hourly
        // maintenance worker (retention-maintenance.js), never per patch: a
        // full-collection sweep here would rerun on every save once at the cap.
        return refreshDigest(key,prior,encoding);
    }
    function mapDigest(key, { canonical = false, childMap = false } = {}) {
        // Stream hashes rather than retaining every key twice in an array and
        // a giant JSON string. Legacy import enumerates integer object keys first.
        const order = childMap ? `CASE WHEN CAST(CAST(row_key AS INTEGER) AS TEXT)=row_key
            AND CAST(row_key AS INTEGER) BETWEEN 0 AND 4294967294 THEN CAST(row_key AS INTEGER) ELSE 4294967295 END,position` : 'position';
        const logical = generationCollection(key);
        const digest=createHash('sha256');let count=0;digest.update('[');
        for(const row of sql(`SELECT row_key,digest FROM ${tableFor(key)} WHERE collection=? ORDER BY ${order}`).iterate(key)){
            const child = CHILD_FIELDS[logical]?.has(row.row_key) ? `$${logical}.${row.row_key}` : null;
            const childDigest = child && (!canonical || childLinked(key, row.row_key, child)) ? info(child)?.digest : undefined;
            const effective = canonical && childDigest?.startsWith(PATCH_DIGEST_PREFIX)
                ? mapDigest(child, { childMap: true }).digest : childDigest ?? row.digest;
            digest.update((count?',':'')+JSON.stringify([row.row_key,effective]));count++;
        }
        digest.update(']');
        return { digest: digest.digest('hex'), count };
    }
    function refreshDigest(key,prior=info(key),encoding=prior?.encoding||'json'){
        key = storageKey(key);
        const { digest, count } = mapDigest(key);
        return finishCollection(key,prior,encoding,prior?.shape || 'object',digest,count);
    }
    function exportDigest(key, descriptor) {
        return key === 'cacheIdentityLedger' && descriptor.shape === 'object'
            ? mapDigest(key, { canonical: true }).digest : descriptor.digest;
    }
    function retainSmartDestinations(key, articles, onWrappers) {
        key = storageKey(key);
        const wrappers = new Map();
        const collect = article => {
            if (typeof article?.link === 'string' && article.link.includes('news.google.com/')) {
                const normalized = normalizeStateUrl(article.link);
                if (!wrappers.has(normalized)) wrappers.set(normalized, new Set());
                wrappers.get(normalized).add(article.link);
            }
            for (const member of article?.relatedArticles || []) collect(member);
        };
        for (const article of articles) collect(article);
        if (!wrappers.size) return articles;
        onWrappers();

        const links = JSON.stringify([...wrappers.keys()]);
        const originalMatch = `collection=? AND ${ORIGINAL_LINK_LOOKUP} IS NOT NULL
            AND ${ORIGINAL_LINK_LOOKUP} IN (SELECT value FROM json_each(?))`;
        const originals = sql(`SELECT link,payload FROM articles INDEXED BY ${ARTICLE_ORIGINAL_LINK_INDEX} WHERE ${originalMatch}
            UNION ALL SELECT link,payload FROM cluster_members INDEXED BY ${MEMBER_ORIGINAL_LINK_INDEX} WHERE ${originalMatch}`)
            .all(key, links, key, links);
        if (!originals.length) return articles;
        const { applyGoogleNewsDestinations, googleNewsRepairDestination } = require('../../articles/google-news-repair.js');
        const destinations = Object.create(null);
        for (const row of originals) {
            const article = JSON.parse(row.payload);
            const mapping = { resolvedUrl: row.link, source: article.googleNewsDecodeSource };
            const matches = wrappers.get(normalizeStateUrl(article.originalLink));
            if (matches && googleNewsRepairDestination(article.originalLink, mapping, article)) {
                for (const wrapper of matches) destinations[wrapper] = mapping;
            }
        }
        if (!Object.keys(destinations).length) return articles;
        for (const article of articles) applyGoogleNewsDestinations(article, destinations);
        return articles;
    }

    function repairGoogleNewsUrls(destinations, timings) {
        const { applyGoogleNewsDestinations, googleNewsRepairDestination } = require('../../articles/google-news-repair.js');
        const acceptedAliases = new Map();
        for (const [wrapper, mapping] of Object.entries(destinations)) {
            if (!isExactGoogleNewsDecode(mapping?.source)) continue;
            const destination = googleNewsRepairDestination(wrapper, mapping);
            if (destination) acceptedAliases.set(normalizeStateUrl(wrapper), normalizeStateUrl(destination));
        }
        function repairRecord(value) {
            return applyGoogleNewsDestinations(value, destinations, { onRepair(wrapper, destination) {
                acceptedAliases.set(normalizeStateUrl(wrapper), normalizeStateUrl(destination));
            } });
        }
        const links = JSON.stringify(Object.keys(destinations));
        if (links === '[]') return { changed: [] };
        const changed = new Set();
        // Indexed selection of primary links and related members. Keep row keys
        // and ordering stable; update payloads and their relational columns together.
        const collections = collectionKeys({ internal: true });
        for (const key of collections.filter(key => tableFor(key) === 'articles')) {
            const storage = storageKey(key);
            const rows = sql(`SELECT * FROM articles WHERE collection=? AND (link IN (SELECT value FROM json_each(?))
                OR row_key IN (SELECT cluster_key FROM cluster_members WHERE collection=? AND link IN (SELECT value FROM json_each(?))))`).all(storage, links, storage, links);
            for (const row of rows) {
                const article = materialize(row, storage);
                if (repairRecord(article)) {
                    record(storage, row.row_key, row.position, article);
                    changed.add(key);
                }
            }
        }
        // Snapshot metadata is partitioned into rows. Update only derived article snapshots.
        for (const key of ['universalPrefetchTargets', 'topStoriesState', 'storyBriefings']) {
            if (!info(key)) continue;
            for (const row of sql("SELECT * FROM metadata_entries WHERE collection=? AND instr(value,'news.google.com')>0").all(key)) {
                const value = materialize(row, key);
                if (repairRecord(value)) { record(key, row.row_key, row.position, value); changed.add(key); }
            }
        }
        for (const key of [...changed]) {
            refreshDigest(key);
            for (const [parent, fields] of Object.entries(CHILD_FIELDS)) {
                if ([...fields].some(field => key === `$${parent}.${field}`) && info(parent)) { refreshDigest(parent); changed.add(parent); }
            }
        }
        for (const key of ['readStates', 'hiddenStates', 'savedStates', 'boardStates']) {
            if (info(key)?.shape !== 'array') continue;
            const raw = measureCollection(timings, key, timing => read(key, timing));
            const state = typeof raw === 'string' ? JSON.parse(raw) : raw;
            const present = new Set(state.map(normalizeStateUrl));
            const updated = [];
            for (const link of state) {
                updated.push(link);
                const destination = acceptedAliases.get(normalizeStateUrl(link));
                if (destination && !present.has(destination)) {
                    updated.push(destination);
                    present.add(destination);
                }
            }
            if (updated.length !== state.length) {
                write(key, info(key).encoding === 'json' ? JSON.stringify(updated) : updated, undefined, timings);
                changed.add(key);
            }
        }
        return { changed: [...changed] };
    }
    function collectionKeys({ internal = false } = {}) {
        const match = internal ? "name NOT LIKE '$smart-generation:%'" : "name NOT LIKE '$%'";
        const heads = hasHeads ? ` UNION SELECT name FROM smart_collection_heads${internal ? '' : " WHERE name NOT LIKE '$%'"}` : '';
        return sql(`SELECT name FROM collections WHERE ${match}${heads} ORDER BY name`).all().map(row => row.name);
    }

    function startGeneration(key, id) {
        if (!SMART_GENERATION_ARRAYS.has(key)) throw Error('Unsupported staged Smart collection');
        const storage = `${SMART_GENERATION_PREFIX}${key}:${id}`;
        const prior = info(key);
        beginCollection(storage, 'json', 'array');
        return { key, storage, prior, seen: new Map(), sources: new Map(), count: 0, digest: createHash('sha256').update('[') };
    }

    function addGenerationRows(stage, values, timing) {
        const { key, storage, digest, seen, sources } = stage;
        if (stage.prior && RETAIN_SMART_DESTINATIONS.has(key)) retainSmartDestinations(key, values, () => {});
        const articleRows = ARTICLE_KEYS.has(key) ? { previous: new Map(), sources } : undefined;
        for (const value of values) {
            const position = stage.count++;
            const id = rowIdentity(value, position, seen);
            const rowDigest = record(storage, id, position, value, timing, undefined, articleRows);
            digest.update((position ? ',' : '') + JSON.stringify([id, rowDigest]));
        }
    }

    function activateGeneration({ key, storage, prior, count, digest }, options) {
        const current = info(key);
        if (current?.name !== prior?.name || current?.revision !== prior?.revision) {
            throw Object.assign(Error(`Smart collection ${key} changed while staging`), { code: 'SQLITE_SNAPSHOT_CHANGED' });
        }
        if (CRITICAL_ARRAYS.has(key) && prior?.item_count > 0 && (!count ||
            (prior.item_count >= 20 && count < Math.ceil(prior.item_count / 10) && !options.allowLargeReduction))) {
            throw Error(`[DB SAFETY] Refusing unexpected ${key} reduction`);
        }
        const checksum = digest.update(']').digest('hex');
        if (current?.digest === checksum && current.shape === 'array' && current.encoding === 'json') return false;
        switchGeneration(key, storage, (prior?.revision ?? 0) + 1, checksum, count);
        return true;
    }

    function switchGeneration(key, storage, revision, digest, count) {
        sql('UPDATE collections SET revision=?,digest=?,item_count=? WHERE name=?').run(revision, digest, count, storage);
        sql(`INSERT INTO smart_collection_heads(name,storage) VALUES(?,?)
            ON CONFLICT(name) DO UPDATE SET storage=excluded.storage`).run(key, storage);
    }

    function activatePrefilterEnvelope(id, value, options, timings) {
        const key = 'smartTopPrefilterState';
        const prior = info(key);
        const storage = `${SMART_GENERATION_PREFIX}${key}:${id}`;
        measureCollection(timings, key, timing => writeCollection(storage, value, options, timing, timings));
        const snapshot = info(storage);
        if (prior?.digest === snapshot.digest && prior.shape === snapshot.shape && prior.encoding === snapshot.encoding) return false;
        switchGeneration(key, storage, (prior?.revision ?? 0) + 1, snapshot.digest, snapshot.item_count);
        return true;
    }

    function discardGenerationBatch(activeStorage) {
        // The v1 prefilter records occupy one large inline row. Leave that
        // legacy row dormant instead of deleting it on the interactive writer.
        const names = sql(`SELECT name FROM collections WHERE name LIKE '$smart-generation:%'
            AND name NOT IN (SELECT storage FROM smart_collection_heads)
            UNION SELECT c.name FROM collections c JOIN smart_collection_heads h ON h.name=c.name
            WHERE c.name<>'smartTopPrefilterState'`).all();
        const storage = names.find(row => !activeStorage.has(row.name))?.name;
        if (!storage) return false;
        const table = tableFor(storage);
        const dropped = sql(`DELETE FROM ${table} WHERE collection=? AND row_key IN
            (SELECT row_key FROM ${table} WHERE collection=? ORDER BY row_key LIMIT 128)`).run(storage, storage).changes;
        if (!dropped) sql('DELETE FROM collections WHERE name=?').run(storage);
        return true;
    }

    return { info, read, transferCollection, transferFlatArticles, write, record, entries, arrayField, beginCollection, finishCollection, findArticles,linkProjection,serializedLinkProjection,mapEntries,patchMap,patchOrderedArray,bumpRecentRead,refreshDigest,repairGoogleNewsUrls,
        startGeneration, addGenerationRows, activateGeneration, activatePrefilterEnvelope, discardGenerationBatch,
        getChildEntries, patchChildEntries, cacheLedgerPending, expiredCacheDismissals, exportDigest,
        keys: collectionKeys,
        stats: () => ({writes,unchanged,statements:prepared.size}),
    };
}
