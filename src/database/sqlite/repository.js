import { applyGoogleNewsDestinations, googleNewsRepairDestination } from '../../articles/google-news-repair.js';
import { isExactGoogleNewsDecode } from '../../google-news-destination.js';
import { boundCacheObject, CACHE_RETENTION } from './cache-retention.js';
import { createHash, randomUUID } from 'node:crypto';
import { hash, describe, tableFor, rowIdentity, CRITICAL_ARRAYS, CHILD_FIELDS } from './codec.js';
import { normalizeStateUrl } from '../../utils/state-url.js';
import { ARTICLE_ORIGINAL_LINK_INDEX, MEMBER_ORIGINAL_LINK_INDEX, ORIGINAL_LINK_LOOKUP,
    ORIGINAL_LINK_VALUE, MEMBER_NESTED_INDEX, MEMBER_NESTED_VALUE, CACHE_PENDING_INDEX, CACHE_PENDING_ROWS,
    CACHE_DISMISSAL_EXPIRY_INDEX, CACHE_DISMISSAL_EXPIRY, CACHE_DISMISSAL_ROWS } from './schema.js';

const ENTRY_BATCH_SIZE = 500;
const PATCH_DIGEST_PREFIX = 'row-patch:';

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

export function createRepository(db) {
    const prepared = new Map();
    const sql = text => { if (!prepared.has(text)) prepared.set(text, db.prepare(text)); return prepared.get(text); };
    let writes = 0, unchanged = 0;
    const info = key => sql('SELECT * FROM collections WHERE name=?').get(key);
    const source = (url, timing) => {
        if (!url) return null;
        const inserted = sql('INSERT INTO sources(url) VALUES(?) ON CONFLICT DO NOTHING').run(String(url));
        if (timing) timing.sideWrites += Number(inserted.changes);
        return sql('SELECT id FROM sources WHERE url=?').get(String(url)).id;
    };
    function record(key, id, position, value, timing, timings) {
        if(CHILD_FIELDS[key]?.has(id) && value && typeof value==='object') {
            const child=`$${key}.${id}`;
            write(child,value,{allowLargeReduction:true},timings,timing);
            value={$sqliteCollection:child};
        }
        return writeRow(key, id, position, value, timing);
    }
    function writeRow(key, id, position, value, timing) {
        const table = tableFor(key), serialized = JSON.stringify(value), digest = hash(serialized);
        if (timing) {
            timing.rows++;
            // Existing string length is a cheap byte estimate for mostly ASCII JSON.
            timing.bytes += serialized.length;
        }
        const prior = sql(`SELECT digest,position FROM ${table} WHERE collection=? AND row_key=?`).get(key,id);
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
            sql(`INSERT INTO articles(collection,row_key,position,source_id,link,normalized_link,article_id,cluster_id,title,category,region,published_at,hotness,payload,related,digest)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(collection,row_key) DO UPDATE SET
                position=excluded.position,source_id=excluded.source_id,link=excluded.link,normalized_link=excluded.normalized_link,article_id=excluded.article_id,
                cluster_id=excluded.cluster_id,title=excluded.title,category=excluded.category,region=excluded.region,
                published_at=excluded.published_at,hotness=excluded.hotness,payload=excluded.payload,related=excluded.related,digest=excluded.digest`)
                .run(key,id,position,source(article.feedUrl,timing),article.link == null ? null : String(article.link),normalizeStateUrl(article.link),
                    article.articleKey == null ? null : String(article.articleKey),article.clusterId == null ? null : String(article.clusterId),
                    article.title == null ? null : String(article.title),article.smartCategory ?? article.feedCategory ?? null,
                    article.region ?? null,Number.isFinite(date) ? date : null,Number.isFinite(article.hotness) ? article.hotness : null,
                    JSON.stringify(payload),related ? Object.keys(article).indexOf('relatedArticles') + 1 : 0,digest);
            const removedMembers = sql('DELETE FROM cluster_members WHERE collection=? AND cluster_key=?').run(key,id);
            if (timing) timing.sideWrites += Number(removedMembers.changes);
            if (related) {
                for (const [i, member] of article.relatedArticles.entries())
                    sql('INSERT INTO cluster_members VALUES(?,?,?,?,?)').run(key,id,i,member?.link ?? null,JSON.stringify(member));
                if (timing) timing.sideWrites += article.relatedArticles.length;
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
        if(CHILD_FIELDS[key]?.has(row.row_key) && value?.$sqliteCollection===`$${key}.${row.row_key}`)
            return read(value.$sqliteCollection);
        if (tableFor(key) === 'articles' && row.related) {
            const members = (relatedRows ? relatedRows.get(row.row_key) || [] : sql(
            'SELECT payload FROM cluster_members WHERE collection=? AND cluster_key=? ORDER BY position'
            ).all(key,row.row_key)).map(member => JSON.parse(member.payload));
            const pairs=Object.entries(value);pairs.splice(row.related-1,0,['relatedArticles',members]);
            value=Object.fromEntries(pairs);
        }
        return value;
    }
    function* entries(key) {
        const table = tableFor(key);
        // A child collection can recursively open the same query shape. Its
        // iterator must have its own statement rather than reset a cached one.
        for (const row of db.prepare(`SELECT * FROM ${table} WHERE collection=? ORDER BY position`).iterate(key))
            yield { key:row.row_key, value:materialize(row,key), digest:row.digest };
    }
    function read(key, timing) {
        const descriptor = info(key);
        if (!descriptor) return null;
        const serialized = serializeCollection(key, descriptor, timing);
        if (timing) timing.bytes = serialized.length;
        return descriptor.shape === 'scalar' || descriptor.encoding !== 'json' ? JSON.parse(serialized) : serialized;
    }
    function serializeCollection(key,descriptor=info(key),timing){
        if(!descriptor)return 'null';
        if(descriptor.shape==='scalar')return descriptor.scalar;
        const array=descriptor.shape==='array',parts=[array?'[':'{'];let first=true;
        const relatedRows = tableFor(key)==='articles' ? membersFor(key) : undefined;
        for(const row of db.prepare(`SELECT * FROM ${tableFor(key)} WHERE collection=? ORDER BY position`).iterate(key)){
            let json=row.payload??row.value;
            if(CHILD_FIELDS[key]?.has(row.row_key)){
                const marker=JSON.parse(json);
                if(marker?.$sqliteCollection===`$${key}.${row.row_key}`)json=serializeCollection(marker.$sqliteCollection);
            }else if(tableFor(key)==='articles'&&row.related)json=JSON.stringify(materialize(row,key,relatedRows));
            parts.push((first?'':',')+(array?'':JSON.stringify(row.row_key)+':')+json);first=false;
            if (timing) timing.rows++;
        }
        parts.push(array?']':'}');return parts.join('');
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
    function write(key, value, options = {}, timings, parentTiming) {
        return measureCollection(timings, key, timing => writeCollection(key, value, options, timing, timings), parentTiming);
    }
    function writeCollection(key, value, options, timing, timings) {
        if (value === undefined) throw Error(`Undefined database value: ${key}`);
        const described = describe(key,value), {encoding,shape}=described;
        const prior = info(key);
        const decoded = prior && Array.isArray(described.decoded) && ['smartRawArticles', 'smartClusters', 'smartClusteringInputs'].includes(key)
            ? retainSmartDestinations(key, described.decoded) : boundCacheObject(key, described.decoded);
        const count = shape === 'array' ? decoded.length : shape === 'object' ? Object.keys(decoded).length : 0;
        if (prior && CRITICAL_ARRAYS.has(key)) {
            if (prior.item_count > 0 && !count && !(key === 'blockedArticleKeywords' && options.allowLargeReduction)) throw Error(`[DB SAFETY] Refusing to wipe ${prior.item_count} ${key}`);
            const minimum = key === 'feeds' && prior.item_count >= 3 ? .5 : prior.item_count >= 20 ? .1 : 0;
            if (minimum && count < Math.ceil(prior.item_count * minimum) && !options.allowLargeReduction) throw Error(`[DB SAFETY] Refusing unexpected ${key} reduction`);
        }
        const previous = beginCollection(key,encoding,shape,timing);
        if (shape === 'scalar') {
            const scalarDigest = hash(JSON.stringify(value)), scalar = JSON.stringify(value);
            if (timing) timing.bytes = scalar.length;
            return finishCollection(key,previous,encoding,shape,scalarDigest,0,scalar);
        }
        const seen = new Map(), keep = new Set(), digest = [];
        const iterable = shape === 'array' ? decoded.entries() : Object.entries(decoded);
        let position = 0;
        for (const [index,item] of iterable) {
            const id = shape === 'array' ? rowIdentity(item,index,seen) : index;
            keep.add(id); const rowDigest=record(key,id,position++,item,timing,timings);
            digest.push([id,CHILD_FIELDS[key]?.has(id) && item && typeof item==='object' ? info(`$${key}.${id}`).digest : rowDigest]);
        }
        for (const row of sql(`SELECT row_key FROM ${tableFor(key)} WHERE collection=?`).all(key)) {
            if (!keep.has(row.row_key)) {
                const deleted = sql(`DELETE FROM ${tableFor(key)} WHERE collection=? AND row_key=?`).run(key,row.row_key);
                if (timing) timing.deleted += Number(deleted.changes);
                writes++;
            }
        }
        return finishCollection(key,previous,encoding,shape,hash(JSON.stringify(digest)),count);
    }
    // One indexed child query per page/corpus instead of one query per cluster.
    function membersFor(key, rows) {
        const members = new Map();
        const ids = rows?.filter(row=>row.related).map(row=>row.row_key);
        if (ids && !ids.length) return members;
        const query = 'SELECT cluster_key,payload FROM cluster_members WHERE collection=?'
            + (ids ? ' AND cluster_key IN (SELECT value FROM json_each(?))' : '') + ' ORDER BY cluster_key,position';
        for (const row of sql(query).iterate(...(ids ? [key,JSON.stringify(ids)] : [key]))) {
            if (!members.has(row.cluster_key)) members.set(row.cluster_key,[]);
            members.get(row.cluster_key).push(row);
        }
        // Missing children are an empty array, never another per-row query.
        for (const id of ids || []) if (!members.has(id)) members.set(id,[]);
        return members;
    }
    function findArticles(key, { links, normalizedLinks, includeOriginalLink, category, limit, offset = 0 } = {}) {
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
    function linkProjection(key) {
        if (tableFor(key) !== 'articles') throw Error('Link projection requires article collection');
        if (!info(key)) return null;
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
    function mapEntries(key,ids,timing){
        if(!info(key))return {};
        if(info(key).shape!=='object')throw Error('Entry lookup requires an object collection');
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
        const row = sql(`SELECT value FROM ${tableFor(key)} WHERE collection=? AND row_key=?`).get(key, field);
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
    function patchMap(key,values,remove=[],timing,timings){
        const prior=info(key);
        if(prior&&prior.shape!=='object')throw Error('Entry update requires an object collection');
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
        const digest=createHash('sha256');let count=0;digest.update('[');
        for(const row of sql(`SELECT row_key,digest FROM ${tableFor(key)} WHERE collection=? ORDER BY ${order}`).iterate(key)){
            const child = CHILD_FIELDS[key]?.has(row.row_key) ? `$${key}.${row.row_key}` : null;
            const childDigest = child && (!canonical || childLinked(key, row.row_key, child)) ? info(child)?.digest : undefined;
            const effective = canonical && childDigest?.startsWith(PATCH_DIGEST_PREFIX)
                ? mapDigest(child, { childMap: true }).digest : childDigest ?? row.digest;
            digest.update((count?',':'')+JSON.stringify([row.row_key,effective]));count++;
        }
        digest.update(']');
        return { digest: digest.digest('hex'), count };
    }
    function refreshDigest(key,prior=info(key),encoding=prior?.encoding||'json'){
        const { digest, count } = mapDigest(key);
        return finishCollection(key,prior,encoding,prior?.shape || 'object',digest,count);
    }
    function exportDigest(key, descriptor) {
        return key === 'cacheIdentityLedger' && descriptor.shape === 'object'
            ? mapDigest(key, { canonical: true }).digest : descriptor.digest;
    }
    function retainSmartDestinations(key, articles) {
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

        const links = JSON.stringify([...wrappers.keys()]);
        const originalMatch = `collection=? AND ${ORIGINAL_LINK_LOOKUP} IS NOT NULL
            AND ${ORIGINAL_LINK_LOOKUP} IN (SELECT value FROM json_each(?))`;
        const originals = sql(`SELECT link,payload FROM articles INDEXED BY ${ARTICLE_ORIGINAL_LINK_INDEX} WHERE ${originalMatch}
            UNION ALL SELECT link,payload FROM cluster_members INDEXED BY ${MEMBER_ORIGINAL_LINK_INDEX} WHERE ${originalMatch}`)
            .all(key, links, key, links);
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
        const collections = sql('SELECT name FROM collections').all().map(row => row.name);
        for (const key of collections.filter(key => tableFor(key) === 'articles')) {
            const rows = sql(`SELECT * FROM articles WHERE collection=? AND (link IN (SELECT value FROM json_each(?))
                OR row_key IN (SELECT cluster_key FROM cluster_members WHERE collection=? AND link IN (SELECT value FROM json_each(?))))`).all(key, links, key, links);
            for (const row of rows) {
                const article = materialize(row, key);
                if (repairRecord(article)) {
                    record(key, row.row_key, row.position, article);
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
    return { info, read, write, record, entries, beginCollection, finishCollection, findArticles,linkProjection,mapEntries,patchMap,refreshDigest,repairGoogleNewsUrls,
        getChildEntries, patchChildEntries, cacheLedgerPending, expiredCacheDismissals, exportDigest,
        keys: ({internal=false}={}) => sql(internal?'SELECT name FROM collections ORDER BY name':"SELECT name FROM collections WHERE name NOT LIKE '$%' ORDER BY name").all().map(row=>row.name),
        stats: () => ({writes,unchanged,statements:prepared.size}),
    };
}
