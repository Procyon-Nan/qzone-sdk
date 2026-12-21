import { extractClassText, extractHtmlAttribute, htmlToText } from './html.js'
import {
    asRecord,
    firstRecord,
    firstValue,
    type ProtocolRecord,
    toId,
    toText
} from './value.js'

const HTML_KEYS = [
    'html',
    'htmlContent',
    'html_content',
    'contentHtml',
    'content_html'
] as const

export function extractPostId(raw: ProtocolRecord): string {
    const common = firstRecord(raw, ['common', 'comm', 'cell_comm', 'cellComm'])
    const text =
        toText(
            firstValue(raw, ['fid', 'tid', 'cellid', 'feedid', 'feedId'])
        ).trim() ||
        toText(firstRecord(raw, ['id', 'cell_id', 'cellId'])?.cellid).trim() ||
        toText(common?.ugcrightkey).trim() ||
        toText(common?.ugckey).trim() ||
        toText(firstValue(raw, ['ugcrightkey', 'ugckey', 'key'])).trim() ||
        extractMarkupAttribute(raw, 'data-fid') ||
        extractMarkupAttribute(raw, 'data-tid') ||
        extractMarkupAttribute(raw, 'data-cellid')
    return /^\d+_\d+_([^_]+)_?$/u.exec(text)?.[1] ?? text
}

export function resolvePostAuthor(raw: ProtocolRecord) {
    const info = asRecord(raw.userinfo)
    const mobile = asRecord(info?.user)
    const mobileId = toId(mobile?.uin)
    if (mobile && mobileId)
        return { id: mobileId, fields: mobile, user: mobile }

    const user =
        info ??
        firstRecord(raw, ['cell_userinfo', 'cellUserInfo', 'user']) ??
        {}
    const id =
        toId(
            firstValue(raw, [
                'uin',
                'opuin',
                'owneruin',
                'ownerUin',
                'fuin',
                'hostuin',
                'hostUin'
            ])
        ) ||
        toId(user.uin) ||
        toId(extractMarkupAttribute(raw, 'data-uin')) ||
        toId(extractMarkupAttribute(raw, 'data-opuin'))
    return { id, fields: raw, user }
}

export function extractContent(raw: ProtocolRecord, appId: number): string {
    const original = appId === 202 ? null : asRecord(raw.original)
    for (const value of [
        raw.content,
        raw.con,
        asRecord(raw.summary)?.summary,
        asRecord(raw.cell_summary)?.summary,
        asRecord(raw.cellSummary)?.summary,
        raw.summary,
        raw.cell_summary,
        raw.cellSummary,
        asRecord(original?.summary)?.summary,
        raw.text
    ]) {
        const content = htmlToText(toText(value))
        if (content) {
            return content
        }
    }
    for (const key of HTML_KEYS) {
        const content = extractClassText(toText(raw[key]), 'f-info')
        if (content) {
            return content
        }
    }
    return ''
}

export function extractNickname(
    raw: ProtocolRecord,
    user: ProtocolRecord,
    authorId: string
): string {
    for (const value of [
        firstValue(raw, ['name', 'nickname']),
        firstValue(user, ['nickname', 'nickName', 'name', 'uinname'])
    ]) {
        const nickname = htmlToText(toText(value)).trim()
        if (nickname && nickname !== authorId && !/^\d{5,}$/u.test(nickname)) {
            return nickname
        }
    }
    return ''
}

export function extractMarkupAttribute(
    raw: ProtocolRecord,
    attribute: string
): string {
    for (const key of HTML_KEYS) {
        const value = extractHtmlAttribute(toText(raw[key]), attribute)
        if (value) {
            return value
        }
    }
    return ''
}
