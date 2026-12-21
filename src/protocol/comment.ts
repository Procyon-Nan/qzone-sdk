import type { CommentReference, QzoneComment, QzoneUser } from '../types.js'
import { htmlToText } from './html.js'
import { extractCreatedAt } from './time.js'
import {
    asRecord,
    asRecords,
    firstRecord,
    firstValue,
    type ProtocolRecord,
    toId,
    toInteger,
    toText
} from './value.js'

const REPLY_KEYS = [
    'replyList',
    'replylist',
    'replies',
    'list_3',
    'children'
] as const
const COMMENT_KEYS = [
    'commentid',
    'commentId',
    'tid',
    'id',
    'uin',
    'commentUin',
    'content',
    'commentContent',
    'htmlContent',
    'text',
    'user',
    'userinfo',
    'commenter',
    ...REPLY_KEYS
] as const
const ROOT_COUNT_KEYS = ['num', 'commentcount', 'total'] as const
const RAW_ROOT_COUNT_KEYS = ['cmtnum', 'commentnum'] as const
const REPLY_COUNT_KEYS = ['replynum', 'replyNum', 'reply_num'] as const
const REPLY_DISPLAY_MARKER =
    /^@\{uin:(\d+),nick:([^,{}:]*),(?:who:1,)?auto:1\} ?([\s\S]*)$/u

interface RootState {
    readonly reference: CommentReference
    readonly expected: number[]
    replies: number
}

export function serializeReplyDisplayMarker(target: QzoneUser): string {
    const nickname = target.nickname.replace(/[%{},:]/gu, encodeURIComponent)
    return `@{uin:${target.id},nick:${nickname},auto:1}`
}

export function parseCommentSnapshot(payload: ProtocolRecord) {
    const comment = asRecord(payload.comment)
    const data = asRecord(payload.data)
    const totals: number[] = []
    if (comment) collectCounts(comment, ROOT_COUNT_KEYS, totals)
    for (const source of [payload, data]) {
        if (!source) continue
        collectCounts(source, RAW_ROOT_COUNT_KEYS, totals)
        if (
            Object.hasOwn(source, 'comments') ||
            Object.hasOwn(source, 'commentlist')
        ) {
            collectCounts(source, ['total'], totals)
        }
    }

    const items: QzoneComment[] = []
    const seen = new Set<string>()
    const roots = new Map<string, RootState>()
    let valid = true
    function append(
        raw: ProtocolRecord,
        parent: CommentReference | null,
        root: RootState | null,
        kind: QzoneComment['kind']
    ): void {
        const parsed = parseComment(raw, parent, root?.reference ?? null, kind)
        if (parsed.id && parsed.author.id) {
            parent = Object.freeze({
                id: parsed.id,
                authorId: parsed.author.id
            })
            const key = commentKey(parsed)
            if (kind === 'comment') {
                root = roots.get(key) ?? {
                    reference: parent,
                    expected: [],
                    replies: 0
                }
                collectCounts(raw, REPLY_COUNT_KEYS, root.expected)
                roots.set(key, root)
            }
            if (!seen.has(key)) {
                seen.add(key)
                items.push(parsed)
                if (kind === 'reply') {
                    if (root) root.replies++
                    else valid = false
                }
            }
        } else if (parsed.id || parsed.author.id || parsed.content) {
            valid = false
        }

        for (const key of REPLY_KEYS) {
            for (const reply of commentRecords(raw[key])) {
                append(reply, parent, root, 'reply')
            }
        }
    }

    for (const source of [
        comment?.comments,
        comment?.commentlist,
        comment?.list,
        payload.comments,
        payload.commentlist,
        payload.list_3,
        data?.comments,
        data?.commentlist
    ]) {
        for (const raw of commentRecords(source)) {
            append(raw, null, null, 'comment')
        }
    }

    return {
        items: Object.freeze(items),
        rootCount: roots.size,
        reportedCount: totals.length ? Math.max(...totals) : null,
        complete:
            valid &&
            matchesCounts(totals, roots.size) &&
            [...roots.values()].every((root) =>
                matchesCounts(root.expected, root.replies)
            )
    }
}

function matchesCounts(counts: readonly number[], size: number): boolean {
    return counts.length > 0 && counts.every((count) => count === size)
}

function commentRecords(value: unknown): readonly ProtocolRecord[] {
    if (Array.isArray(value)) return asRecords(value)
    const record = asRecord(value)
    if (!record) return []
    return COMMENT_KEYS.some((key) => Object.hasOwn(record, key))
        ? [record]
        : asRecords(Object.values(record))
}

function parseComment(
    raw: ProtocolRecord,
    parent: CommentReference | null,
    threadRoot: CommentReference | null,
    kind: 'comment' | 'reply'
): QzoneComment {
    const user = firstRecord(raw, ['user', 'userinfo', 'commenter']) ?? {}
    const id = toText(
        firstValue(raw, ['commentid', 'commentId', 'tid', 'id'])
    ).trim()
    const authorId =
        toId(firstValue(raw, ['uin', 'commentUin'])) ||
        toId(firstValue(user, ['uin', 'user_id']))
    const nickname = htmlToText(
        toText(firstValue(user, ['nickname', 'name', 'uinname'])) ||
            toText(firstValue(raw, ['nickname', 'name']))
    )
    const rawContent = htmlToText(
        toText(
            firstValue(raw, [
                'content',
                'commentContent',
                'htmlContent',
                'text'
            ])
        )
    )
    const marker = kind === 'reply' && REPLY_DISPLAY_MARKER.exec(rawContent)
    const declaredParent = toText(
        firstValue(raw, ['parentId', 'parent_tid'])
    ).trim()
    return Object.freeze({
        id,
        author: Object.freeze({ id: authorId, nickname }),
        content: marker ? marker[3]! : rawContent,
        createdAt: extractCreatedAt(raw),
        parentId: parent?.id ?? (declaredParent || null),
        threadRoot,
        // Observed legacy list_3 replies do not expose a reliable target author.
        // A structural container must not be promoted to an actual reply target.
        replyTo: null,
        replyToUser: marker
            ? Object.freeze({
                  id: marker[1]!,
                  nickname: marker[2]!.replace(
                      /%(?:25|2c|7d|7b|3a)/giu,
                      decodeURIComponent
                  )
              })
            : null,
        kind
    })
}

export function commentKey(comment: QzoneComment): string {
    return [
        comment.kind,
        comment.threadRoot?.id ?? '',
        comment.threadRoot?.authorId ?? '',
        comment.id,
        comment.author.id
    ].join('\u0000')
}

function collectCounts(
    record: ProtocolRecord,
    keys: readonly string[],
    result: number[]
): void {
    for (const key of keys) {
        if (!Object.hasOwn(record, key)) {
            continue
        }
        const count = toInteger(record[key], -1)
        if (count >= 0) {
            result.push(count)
        }
    }
}
