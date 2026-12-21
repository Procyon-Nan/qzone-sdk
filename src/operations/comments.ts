import { QzoneValidationError } from '../errors.js'
import { CursorStore } from '../internal/cursor.js'
import { commentKey } from '../protocol/comment.js'
import { throwIfAborted } from '../transport/abort.js'
import type {
    CommentPage,
    ListCommentsOptions,
    QzoneComment
} from '../types.js'
import type { PostOperations } from './post.js'
import { postIdentity, type ProtocolPost } from '../protocol/types.js'
import { QzoneReadApi } from './read.js'

const DEFAULT_COMMENT_LIMIT = 50

interface CommentState {
    readonly offset: number
    readonly items: readonly QzoneComment[]
    readonly complete: boolean
    readonly finished: boolean
    readonly rootCount: number
    readonly total: number | null
    readonly combined: number | null
}

const EMPTY_STATE: CommentState = Object.freeze({
    offset: 0,
    items: Object.freeze([]),
    complete: false,
    finished: false,
    rootCount: 0,
    total: null,
    combined: null
})

export class CommentOperations {
    readonly #cursors = new CursorStore<CommentState>()

    constructor(
        private readonly read: QzoneReadApi,
        private readonly posts: PostOperations
    ) {}

    async listComments({
        post,
        limit = DEFAULT_COMMENT_LIMIT,
        cursor,
        signal
    }: ListCommentsOptions): Promise<CommentPage> {
        if (!Number.isSafeInteger(limit) || limit < 1) {
            throw new QzoneValidationError('评论列表 limit 必须是正安全整数')
        }
        const lookup = this.posts.locate(post)
        const detail =
            lookup.cached ?? (await this.posts.resolvePost(lookup, signal))
        throwIfAborted(signal)
        const context = `${limit}:${postIdentity(detail)}`
        const previous = cursor
            ? this.#cursors.read(cursor, context)
            : EMPTY_STATE
        const state = await readPages(
            this.read,
            detail,
            previous,
            limit,
            signal
        )
        const items = state.items.slice(state.offset, state.offset + limit)
        const offset = state.offset + items.length
        const drained = offset === state.items.length
        return Object.freeze({
            items: Object.freeze(items),
            commentCount: state.total ?? state.rootCount,
            complete: state.complete && drained,
            nextCursor:
                drained && state.finished
                    ? null
                    : this.#cursors.create(context, { ...state, offset })
        })
    }

    clear(): void {
        this.#cursors.clear()
    }
}

export async function readAllAlbumComments(
    read: QzoneReadApi,
    post: ProtocolPost,
    signal?: AbortSignal
): Promise<ProtocolPost> {
    const state = await readPages(read, post, EMPTY_STATE, undefined, signal)
    return Object.freeze({
        ...post,
        comments: Object.freeze(state.items),
        commentCount: state.total ?? state.rootCount,
        commentsComplete: state.complete
    })
}

async function readPages(
    read: QzoneReadApi,
    post: ProtocolPost,
    state: CommentState,
    limit: number | undefined,
    signal?: AbortSignal
): Promise<CommentState> {
    const target = post.action.albumComments
    if (!target)
        throw new QzoneValidationError('评论分页仅支持具有评论定位的相册动态', {
            context: { operation: 'post.comments' }
        })
    const end = state.offset + (limit ?? Infinity)
    if (state.finished || state.items.length >= end) return state
    const items = [...state.items]
    const postKey = postIdentity(post)
    const seen = new Set(items.map(commentKey))
    do {
        const remaining =
            state.total === null ? undefined : state.total - state.rootCount
        const page = await read.albumComments(
            post.authorId,
            target,
            state.rootCount,
            limit === undefined
                ? remaining
                : Math.min(limit, remaining ?? limit),
            signal
        )
        let addedRoots = 0
        for (const item of page.items) {
            const key = commentKey(item)
            if (seen.has(key)) continue
            seen.add(key)
            items.push(Object.freeze({ ...item, postKey }))
            if (item.kind === 'comment') addedRoots++
        }
        const total = state.total ?? page.reportedCount
        const combined = state.combined ?? page.combined
        const rootCount = state.rootCount + addedRoots
        const consistent =
            total !== null &&
            total === page.reportedCount &&
            combined === page.combined &&
            rootCount <= total &&
            addedRoots === page.rowCount
        const complete =
            consistent &&
            rootCount === total &&
            (items.length === combined ||
                (total === 0 && items.length === 0 && combined === null))
        state = {
            offset: state.offset,
            rootCount,
            total,
            combined,
            items,
            complete,
            finished: !consistent || rootCount === total || addedRoots === 0
        }
    } while (!state.finished && items.length < end)
    return state
}
