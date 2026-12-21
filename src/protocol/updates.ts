import { QzoneParseError } from '../errors.js'
import type { PostReference, UpdateCounts } from '../types.js'
import { parseQzoneTimestamp } from './time.js'
import { postIdentity } from './types.js'
import {
    asRecord,
    asRecords,
    toBoolean,
    toId,
    toText,
    type ProtocolRecord
} from './value.js'

export interface NotificationTarget {
    readonly post: PostReference & { readonly key: string }
    readonly type: 'post-comment' | 'comment-reply'
    readonly actorId: string
    readonly rootId: string
    readonly rootAuthorId: string
    readonly createdAt: string
}

export interface Notification {
    readonly key: string
    readonly createdAt: string
    readonly target?: NotificationTarget
}

export function parseUpdateCounts(data: ProtocolRecord): UpdateCounts {
    return Object.freeze({
        friendPosts: count(data.active_cnt),
        interactions: count(data.passive_cnt)
    })
}

function count(value: unknown): number {
    const n =
        typeof value === 'string' && /^\d+$/u.test(value)
            ? Number(value)
            : value
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
        throw new QzoneParseError('空间未读计数无效', {
            context: { endpoint: 'updates.counts' }
        })
    }
    return n
}

export function parseNotifications(data: ProtocolRecord) {
    const nextCursor = toBoolean(data.hasmore)
        ? toText(data.attachinfo).trim()
        : null
    if (!Array.isArray(data.vFeeds) || nextCursor === '') {
        throw new QzoneParseError('空间互动通知分页数据无效', {
            context: { endpoint: 'updates.notifications' }
        })
    }
    const items: Notification[] = []
    for (const row of asRecords(data.vFeeds)) {
        const comm = asRecord(row.comm)
        if (!comm) continue
        const key = toText(comm.feedskey).trim()
        const createdAt = parseQzoneTimestamp(comm.time)
        if (!key || !createdAt) continue
        // 点赞等通知也参与定位分页边界，只有评论和回复需要查详情。
        const target = commentTarget(row, Number(comm.reply), createdAt)
        items.push({ key, createdAt, target })
    }
    return { items, nextCursor }
}

function userId(value: unknown) {
    return toId(asRecord(asRecord(value)?.user)?.uin)
}

function commentTarget(
    row: ProtocolRecord,
    reply: number,
    createdAt: string
): NotificationTarget | undefined {
    if (reply !== 5 && reply !== 6) return
    const original = asRecord(row.original)
    if (!original || Number(asRecord(original.cell_comm)?.appid) !== 311) return
    const id = toText(asRecord(original.cell_id)?.cellid).trim()
    const authorId = userId(original.cell_userinfo)
    const actorId = userId(row.userinfo)
    // 回复通知的 cellid 指向一级评论，实际回复 ID 由详情确认。
    const rootId = toText(asRecord(row.id)?.cellid).trim()
    const rootAuthorId =
        reply === 5
            ? actorId
            : userId(asRecord(original.cell_comment)?.main_comment)
    if (!id || !authorId || !actorId || !rootId || !rootAuthorId) return
    const key = postIdentity({ id, authorId, action: { appId: 311 } })
    return {
        type: reply === 5 ? 'post-comment' : 'comment-reply',
        post: { id, authorId, key },
        actorId,
        createdAt,
        rootId,
        rootAuthorId
    }
}
