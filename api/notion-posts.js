const NOTION_VERSION = "2026-03-11";
const PAGE_LIMIT = 100;

const slugify = (value) => String(value || "note")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "note";

function propertyByName(properties, envName, candidates, type) {
    if (envName && properties[envName]) return [envName, properties[envName]];
    const entries = Object.entries(properties);
    return entries.find(([name, property]) =>
        candidates.some((candidate) => name.toLowerCase() === candidate.toLowerCase()) &&
        (!type || property.type === type)
    ) || (type ? entries.find(([, property]) => property.type === type) : null) || null;
}

function propertyText(property) {
    if (!property) return "";
    const value = property[property.type];
    if (Array.isArray(value)) return value.map((item) => item.name || item.plain_text || "").filter(Boolean).join(", ");
    if (value && typeof value === "object") {
        if (value.name) return value.name;
        if (value.start) return value.start;
        if (value.url) return value.url;
        if (Array.isArray(value.rich_text)) return value.rich_text.map((item) => item.plain_text || "").join("");
    }
    return typeof value === "string" ? value : "";
}

function pageMetadata(page, fields) {
    const properties = page.properties || {};
    const title = propertyText(properties[fields.title]) || "Untitled note";
    const slugValue = fields.slug ? propertyText(properties[fields.slug]) : "";
    const tagsProperty = fields.tags ? properties[fields.tags] : null;
    const rawTags = tagsProperty?.[tagsProperty.type];
    const tags = Array.isArray(rawTags)
        ? rawTags.map((item) => item.name || item.plain_text || "").filter(Boolean)
        : rawTags?.name ? [rawTags.name] : [];
    const coverFiles = fields.cover ? properties[fields.cover]?.files || [] : [];
    const coverFile = Array.isArray(coverFiles) ? coverFiles.find((file) => file.type === "external" || file.type === "file") : null;
    const coverUrl = page.cover?.external?.url || page.cover?.file?.url || coverFile?.external?.url || coverFile?.file?.url || "";

    return {
        id: page.id,
        title,
        slug: slugify(slugValue || title),
        summary: fields.summary ? propertyText(properties[fields.summary]) : "",
        date: (fields.date && properties[fields.date]?.date?.start) || page.created_time || "",
        tags,
        coverUrl,
    };
}

async function notionRequest(path, token, init = {}) {
    const response = await fetch(`https://api.notion.com/v1${path}`, {
        ...init,
        headers: {
            Authorization: `Bearer ${token}`,
            "Notion-Version": NOTION_VERSION,
            "Content-Type": "application/json",
            ...init.headers,
        },
        signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Notion API returned ${response.status}`);
    return response.json();
}

async function resolveDataSource(token) {
    if (process.env.NOTION_DATA_SOURCE_ID) return process.env.NOTION_DATA_SOURCE_ID;
    if (!process.env.NOTION_DATABASE_ID) return "";
    const database = await notionRequest(`/databases/${encodeURIComponent(process.env.NOTION_DATABASE_ID)}`, token);
    const sources = database.data_sources || [];
    if (sources.length !== 1) throw new Error("Set NOTION_DATA_SOURCE_ID when the database has multiple data sources.");
    return sources[0].id;
}

function publishedFilter(statusName, statusType, options) {
    const override = process.env.NOTION_PUBLISHED_STATUS;
    const preferredNames = ["公開中", "Published", "公開", "Public", "Live"];
    const optionNames = (options || []).map((option) => option.name);
    const publishedValue = override || preferredNames.find((name) => optionNames.includes(name)) || "公開中";
    return {
        value: publishedValue,
        filter: { property: statusName, [statusType]: { equals: publishedValue } },
    };
}

async function queryPublishedPages(dataSourceId, token, filter) {
    const pages = [];
    let cursor;
    for (let page = 0; page < 5; page += 1) {
        const payload = { page_size: PAGE_LIMIT, filter };
        if (cursor) payload.start_cursor = cursor;
        const result = await notionRequest(`/data_sources/${encodeURIComponent(dataSourceId)}/query`, token, {
            method: "POST",
            body: JSON.stringify(payload),
        });
        pages.push(...(result.results || []));
        if (!result.has_more || !result.next_cursor) break;
        cursor = result.next_cursor;
    }
    return pages;
}

function convertRuns(runs = []) {
    return runs.map((run) => {
        const item = {
            text: run.plain_text || run.text?.content || "",
            href: run.href || run.text?.link?.url || null,
            annotations: run.annotations || {},
        };
        if (run.type === "mention" && run.mention) {
            const mention = run.mention;
            item.mention = { type: mention.type };
            if (mention.type === "link_mention") {
                const link = mention.link_mention || {};
                item.href = link.href || item.href;
                item.mention.title = link.title || "";
                item.mention.iconUrl = link.icon_url || "";
                item.mention.provider = link.link_provider || "";
            } else if (mention.type === "link_preview") {
                item.href = mention.link_preview?.url || item.href;
            } else if (mention.type === "page" || mention.type === "database") {
                item.mention.icon = "📄";
            }
        }
        if (run.type === "equation") item.text = run.equation?.expression || item.text;
        return item;
    });
}

function richTextRuns(block, type) {
    const detail = block[type] || {};
    return convertRuns(detail.rich_text || detail.caption || []);
}

function fileUrl(detail = {}) {
    return detail.external?.url || detail.file?.url || detail.url || "";
}

async function fetchAllChildren(blockId, token) {
    const blocks = [];
    let cursor;
    for (let page = 0; page < 5; page += 1) {
        const query = new URLSearchParams({ page_size: String(PAGE_LIMIT) });
        if (cursor) query.set("start_cursor", cursor);
        const result = await notionRequest(`/blocks/${encodeURIComponent(blockId)}/children?${query}`, token);
        blocks.push(...(result.results || []));
        if (!result.has_more || !result.next_cursor) break;
        cursor = result.next_cursor;
    }
    return blocks;
}

const NESTED_TYPES = new Set([
    "bulleted_list_item", "numbered_list_item", "to_do", "toggle", "quote", "callout",
    "heading_1", "heading_2", "heading_3", "column_list", "column", "synced_block", "paragraph",
]);

async function blockChildren(blockId, token, depth = 0) {
    const blocks = await fetchAllChildren(blockId, token);
    const output = [];
    for (const block of blocks.slice(0, 300)) {
        const type = block.type;
        const detail = block[type] || {};
        const item = { type, richText: richTextRuns(block, type), text: "" };
        item.text = item.richText.map((run) => run.text).join("");
        if (detail.color && detail.color !== "default") item.color = detail.color;
        if (type === "image") {
            item.url = fileUrl(detail);
            item.caption = (detail.caption || []).map((run) => run.plain_text || "").join("");
        }
        if (type === "code") item.language = detail.language || "plain text";
        if (type === "to_do") item.checked = Boolean(detail.checked);
        if (type === "callout") item.icon = detail.icon?.emoji || detail.icon?.external?.url || detail.icon?.file?.url || "";
        if (/^heading_/.test(type)) item.toggleable = Boolean(detail.is_toggleable);
        if (["bookmark", "link_preview", "embed", "video", "audio", "pdf", "file"].includes(type)) {
            item.url = fileUrl(detail);
            item.caption = convertRuns(detail.caption || []);
            if (type === "file" || type === "pdf") item.name = detail.name || "";
        }
        if (type === "equation") item.text = detail.expression || "";
        if (type === "table" && block.has_children) {
            const rows = await fetchAllChildren(block.id, token);
            item.hasColumnHeader = Boolean(detail.has_column_header);
            item.hasRowHeader = Boolean(detail.has_row_header);
            item.rows = rows
                .filter((row) => row.type === "table_row")
                .map((row) => (row.table_row?.cells || []).map((cell) => convertRuns(cell)));
            item.text = item.rows.flat().flat().map((run) => run.text).join(" ");
        } else if (block.has_children && depth < 3 && NESTED_TYPES.has(type)) {
            item.children = await blockChildren(block.id, token, depth + 1);
        }
        output.push(item);
    }
    return output;
}

const decodeEntities = (value = "") => value
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .trim();

function tagAttributes(tag) {
    const attributes = {};
    for (const match of tag.matchAll(/([a-zA-Z:-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
        attributes[match[1].toLowerCase()] = match[3] ?? match[4] ?? match[5] ?? "";
    }
    return attributes;
}

async function linkMetadata(rawUrl) {
    let url;
    try { url = new URL(rawUrl); } catch (_) { return null; }
    if (!["http:", "https:"].includes(url.protocol)) return null;
    try {
        const response = await fetch(url.href, {
            redirect: "follow",
            headers: { "User-Agent": "Mozilla/5.0 (compatible; rptied-blog-preview/1.0)", Accept: "text/html,application/xhtml+xml" },
            signal: AbortSignal.timeout(3500),
        });
        const finalUrl = response.url || url.href;
        if (!response.ok || !/html/i.test(response.headers.get("content-type") || "")) return { finalUrl };
        const html = (await response.text()).slice(0, 400000);
        const head = html.split(/<\/head>/i)[0];
        const meta = {};
        for (const match of head.matchAll(/<meta\b[^>]*>/gi)) {
            const attributes = tagAttributes(match[0]);
            const key = (attributes.property || attributes.name || "").toLowerCase();
            if (key && attributes.content && !meta[key]) meta[key] = decodeEntities(attributes.content);
        }
        let icon = "";
        for (const match of head.matchAll(/<link\b[^>]*>/gi)) {
            const attributes = tagAttributes(match[0]);
            const rel = (attributes.rel || "").toLowerCase();
            if (attributes.href && /(^|\s)(icon|apple-touch-icon)(\s|$)/.test(rel)) {
                icon = attributes.href;
                if (/apple-touch-icon/.test(rel)) break;
            }
        }
        const absolute = (value) => { try { return value ? new URL(value, finalUrl).href : ""; } catch (_) { return ""; } };
        const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1] || "";
        return {
            finalUrl,
            title: meta["og:title"] || meta["twitter:title"] || decodeEntities(titleTag),
            description: meta["og:description"] || meta["twitter:description"] || meta.description || "",
            image: absolute(meta["og:image"] || meta["og:image:url"] || meta["twitter:image"]),
            icon: absolute(icon) || absolute("/favicon.ico"),
            siteName: meta["og:site_name"] || "",
        };
    } catch (_) {
        return null;
    }
}

function standaloneLink(item) {
    if (item.type !== "paragraph") return null;
    const runs = (item.richText || []).filter((run) => run.text.trim() || run.mention);
    return runs.length === 1 && runs[0].href ? runs[0] : null;
}

async function enrichLinks(blocks) {
    const cards = [];
    const inlineLinks = [];
    const visit = (items = []) => items.forEach((item) => {
        if ((item.type === "bookmark" || item.type === "link_preview" || item.type === "embed") && item.url) cards.push(item);
        const single = standaloneLink(item);
        if (single && !single.mention?.iconUrl) inlineLinks.push(single);
        (item.richText || []).forEach((run) => {
            if (run.mention?.type === "link_mention" && !run.mention.iconUrl && run !== single) inlineLinks.push(run);
        });
        if (item.children) visit(item.children);
    });
    visit(blocks);
    await Promise.all([
        ...cards.slice(0, 30).map(async (item) => {
            const metadata = await linkMetadata(item.url);
            if (metadata) item.preview = metadata;
        }),
        ...inlineLinks.slice(0, 80).map(async (run) => {
            const metadata = await linkMetadata(run.href);
            if (!metadata) return;
            run.iconUrl = metadata.icon || "";
            run.finalUrl = metadata.finalUrl || "";
        }),
    ]);
    const visitStandalone = (items = []) => items.forEach((item) => {
        const single = standaloneLink(item);
        if (single) item.standaloneLink = true;
        if (item.children) visitStandalone(item.children);
    });
    visitStandalone(blocks);
}

export default async function handler(req, res) {
    res.setHeader("Cache-Control", "public, max-age=0, s-maxage=15, stale-while-revalidate=45");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return res.status(405).json({ error: "method_not_allowed" });
    }

    const token = process.env.NOTION_API_KEY;
    if (!token || (!process.env.NOTION_DATABASE_ID && !process.env.NOTION_DATA_SOURCE_ID)) {
        return res.status(503).json({ configured: false, error: "notion_not_configured" });
    }

    try {
        const dataSourceId = await resolveDataSource(token);
        const dataSource = await notionRequest(`/data_sources/${encodeURIComponent(dataSourceId)}`, token);
        const properties = dataSource.properties || {};
        const titleEntry = propertyByName(properties, process.env.NOTION_TITLE_PROPERTY, ["Title", "Name", "タイトル"], "title")
            || Object.entries(properties).find(([, property]) => property.type === "title");
        const statusEntry = propertyByName(properties, process.env.NOTION_STATUS_PROPERTY, ["Status", "ステータス"], null);
        if (!titleEntry || !statusEntry || !["status", "select"].includes(statusEntry[1].type)) {
            return res.status(500).json({ error: "notion_schema_invalid" });
        }

        const [titleName] = titleEntry;
        const [statusName, statusProperty] = statusEntry;
        const options = statusProperty[statusProperty.type]?.options || [];
        const publication = publishedFilter(statusName, statusProperty.type, options);
        const fields = {
            title: titleName,
            slug: propertyByName(properties, process.env.NOTION_SLUG_PROPERTY, ["Slug", "URL slug", "スラッグ"], "rich_text")?.[0],
            tags: propertyByName(properties, process.env.NOTION_TAGS_PROPERTY, ["Tags", "Tag", "タグ"], null)?.[0],
            summary: propertyByName(properties, process.env.NOTION_SUMMARY_PROPERTY, ["Summary", "Excerpt", "Description", "概要"], "rich_text")?.[0],
            date: propertyByName(properties, process.env.NOTION_DATE_PROPERTY, ["Published Date", "Date", "公開日"], "date")?.[0],
            cover: propertyByName(properties, process.env.NOTION_COVER_PROPERTY, ["Cover", "Hero image", "表紙", "カバー"], "files")?.[0],
        };

        const pages = await queryPublishedPages(dataSourceId, token, publication.filter);
        const posts = pages
            .filter((page) => propertyText(page.properties?.[statusName]) === publication.value)
            .map((page) => pageMetadata(page, fields))
            .sort((a, b) => String(b.date).localeCompare(String(a.date)));

        const url = new URL(req.url, `https://${req.headers.host || "localhost"}`);
        const requestedId = url.searchParams.get("id");
        const requestedSlug = url.searchParams.get("slug");
        if (requestedId || requestedSlug) {
            const post = posts.find((item) =>
                (requestedId && item.id === requestedId) || (requestedSlug && item.slug === slugify(requestedSlug))
            );
            if (!post) return res.status(404).json({ error: "post_not_found" });
            const blocks = await blockChildren(post.id, token);
            await enrichLinks(blocks);
            // Article bodies fetch link previews, so cache them a little longer than the post list.
            res.setHeader("Cache-Control", "public, max-age=0, s-maxage=300, stale-while-revalidate=600");
            const wordCount = blocks.reduce((count, block) => count + (block.text || "").split(/\s+/).filter(Boolean).length, 0);
            return res.status(200).json({ configured: true, post: { ...post, blocks, wordCount } });
        }

        return res.status(200).json({ configured: true, posts: posts.slice(0, 100) });
    } catch (error) {
        console.error("Notion blog API failed", error instanceof Error ? error.message : "unknown error");
        return res.status(502).json({ error: "notion_unavailable" });
    }
}
