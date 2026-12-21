import { QzoneParseError } from '../errors.js'
import { parseJavaScriptLiteral } from '../internal/literal.js'
import { decodeHtmlEntities } from './html.js'
import { asRecord } from './value.js'

interface ParsedPageHtml {
    readonly feed: unknown
    readonly token: string
}

export function parseIndexPageHtml(html: string): ParsedPageHtml {
    const page = parseFrontPage(html)
    if (!asRecord(page.feed)) {
        throw new QzoneParseError('QQ 空间首页数据格式异常')
    }
    return page
}

export function parseProfilePageHtml(html: string): ParsedPageHtml {
    const { feed, token } = parseFrontPage(html)
    if (!Array.isArray(feed) || feed.length < 2) {
        throw new QzoneParseError('QQ 空间用户页数据格式异常')
    }
    const page: unknown = feed[1]
    const data = asRecord(page)?.data
    return { feed: data === undefined ? page : data, token }
}

function parseFrontPage(html: string): ParsedPageHtml {
    let callback: string | undefined
    let frontPage: string | undefined
    for (const match of html.matchAll(
        /<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu
    )) {
        const script = match[1]!
        if (!script.includes('shine0callback')) continue
        callback ??= script
        if (script.includes('FrontPage')) {
            frontPage = script
            break
        }
    }
    if (!frontPage) {
        throw new QzoneParseError('QQ 空间页面缺少 FrontPage 数据')
    }

    const script = decodeHtmlEntities(frontPage)
    const marker = /\bvar\s+FrontPage\b[\s\S]*?\bdata\s*:\s*/u.exec(script)
    if (!marker) {
        throw new QzoneParseError('QQ 空间页面缺少 Feed 数据')
    }
    const feed = parseJavaScriptLiteral(
        script.slice(marker.index + marker[0].length),
        'prefix'
    )
    const token =
        /window\.shine0callback[\s\S]*?return\s+["']([0-9a-f]+)["']/iu.exec(
            callback!
        )?.[1]
    if (!token) {
        throw new QzoneParseError('QQ 空间页面缺少 qzonetoken')
    }
    return { feed, token }
}
