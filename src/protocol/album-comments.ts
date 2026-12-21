import { QzoneParseError } from '../errors.js'
import { assertPayloadSuccess } from './payload.js'
import type { QzoneComment } from '../types.js'
import { parseCommentSnapshot } from './comment.js'
import { asRecord, asRecords, toInteger, type ProtocolRecord } from './value.js'

export interface AlbumCommentPage {
    readonly items: readonly QzoneComment[]
    readonly reportedCount: number | null
    readonly combined: number | null
    readonly rowCount: number
}

/** PC batch totals count root comments separately from comments plus replies. */
export function parseAlbumCommentPage(value: unknown): AlbumCommentPage {
    const { data } = assertPayloadSuccess(value, 'post.comments.album')
    const comments = data?.comments ?? []
    if (!data || !Array.isArray(comments)) {
        throw new QzoneParseError(
            data
                ? '相册上传动态评论列表格式错误'
                : '相册上传动态评论响应缺少 data',
            {
                context: {
                    operation: 'post.comments',
                    endpoint: 'post.comments.album'
                }
            }
        )
    }
    const combined = toInteger(data.cmt_reply_total, -1)
    const { items, reportedCount } = parseCommentSnapshot({
        total: data.total,
        comments: asRecords(comments).map((row) => ({
            ...normalizeComment(row),
            replies: asRecords(row.replies).map(normalizeComment)
        }))
    })
    return {
        items,
        reportedCount,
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
