import { QzoneParseError } from '../errors.js'
import type { QzoneComment } from '../types.js'
import { parseCommentSnapshot } from './comment.js'
import { asRecord, asRecords, toInteger, type ProtocolRecord } from './value.js'

export interface AlbumCommentPage {
    readonly items: readonly QzoneComment[]
    readonly rootCount: number
    readonly reportedCount: number | null
    readonly combined: number | null
    readonly rowCount: number
}

/** PC batch totals count root comments separately from comments plus replies. */
export function parseAlbumCommentPage(value: unknown): AlbumCommentPage {
    const data = asRecord(asRecord(value)?.data)
    if (!data) {
        throw new QzoneParseError('相册上传动态评论响应缺少 data', {
            context: {
                operation: 'post.comments',
                endpoint: 'post.comments.album'
            }
        })
    }
    const comments = data.comments ?? []
    if (!Array.isArray(comments)) {
        throw new QzoneParseError('相册上传动态评论列表格式错误', {
            context: {
                operation: 'post.comments',
                endpoint: 'post.comments.album'
            }
        })
    }
    const rows = asRecords(comments)
    const total = toInteger(data.total, -1)
    const combined = toInteger(data.cmt_reply_total, -1)
    const snapshot = parseCommentSnapshot({
        comments: rows.map((row) => ({
            ...normalizeComment(row),
            replies: asRecords(row.replies).map(normalizeComment)
        })),
        ...(total >= 0 ? { total } : {})
    })
    return {
        items: snapshot.items,
        rootCount: snapshot.rootCount,
        reportedCount: snapshot.reportedCount,
        combined: combined >= 0 ? combined : null,
        rowCount: comments.length
    }
}

function normalizeComment(raw: ProtocolRecord) {
    const poster = asRecord(raw.poster)
    return {
        id: raw.id,
        uin: poster?.id,
        nickname: poster?.name,
        content: raw.content,
        time: raw.postTime
    }
}
