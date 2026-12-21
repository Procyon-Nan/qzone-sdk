import {
    QzoneCancelledError,
    QzoneError,
    QzoneNotFoundError,
    QzoneValidationError
} from '../errors.js'
import type { Notification, NotificationTarget } from '../protocol/updates.js'
import { delay, throwIfAborted } from '../transport/abort.js'
import type {
    QzoneComment,
    QzonePost,
    QzoneUpdate,
    UpdateListener,
    WatchUpdatesOptions
} from '../types.js'
import type { BackendPosition, FeedOperations } from './feed.js'
import type { PostOperations } from './post.js'
import type { QzoneReadApi } from './read.js'
import { UpdateScan } from './update-scan.js'

type UpdateType = QzoneUpdate['type']
type Listener = UpdateListener<UpdateType>

export class UpdateOperations {
    readonly #listeners = {
        'friend-post': new Set<Listener>(),
        'post-comment': new Set<Listener>(),
        'comment-reply': new Set<Listener>()
    }
    #controller?: AbortController

    constructor(
        private readonly read: QzoneReadApi,
        private readonly feeds: FeedOperations,
        private readonly posts: PostOperations
    ) {}

    on<T extends UpdateType>(type: T, listener: UpdateListener<T>): () => void {
        const listeners = this.#listeners[type]
        if (!(listeners instanceof Set) || typeof listener !== 'function') {
            throw new QzoneValidationError('空间更新事件或监听函数无效')
        }
        const fn = listener as Listener
        listeners.add(fn)
        return () => {
            listeners.delete(fn)
            if (!this.#friends && !this.#interactions) this.#controller?.abort()
        }
    }

    close(): void {
        this.#controller?.abort()
        for (const listeners of Object.values(this.#listeners))
            listeners.clear()
    }

    get #friends() {
        return this.#listeners['friend-post'].size > 0
    }

    get #interactions() {
        return (
            this.#listeners['post-comment'].size > 0 ||
            this.#listeners['comment-reply'].size > 0
        )
    }

    async watch(
        accountId: string | null,
        options: WatchUpdatesOptions
    ): Promise<void> {
        const interval = milliseconds(options.intervalMs ?? 300_000)
        const reconcile = milliseconds(options.reconcileIntervalMs ?? 3_600_000)
        if (!accountId) throw new QzoneValidationError('当前 Session 缺少账号')
        if (this.#controller)
            throw new QzoneValidationError('当前客户端已在监听空间更新')
        if (!this.#friends && !this.#interactions)
            throw new QzoneValidationError('请先订阅空间更新事件')
        const controller = new AbortController()
        const signal = options.signal
            ? AbortSignal.any([controller.signal, options.signal])
            : controller.signal
        const friends = new UpdateScan(
            (cursor?: BackendPosition) => this.feeds.friendPage(cursor, signal),
            (items) =>
                items
                    .filter((post) => post.authorId !== accountId)
                    .map((post) => ({ type: 'friend-post', post }))
        )
        const notifications = new UpdateScan(
            (cursor?: string) => this.read.notifications(cursor, signal),
            (items) => this.#resolveComments(items, accountId, signal)
        )
        const report = async (error: unknown) => {
            if (signal.aborted) return
            if (!(error instanceof QzoneError) || !options.onError) throw error
            await untilStopped(signal, options.onError(error))
        }
        this.#controller = controller
        try {
            while (!signal.aborted) {
                const checkCounts =
                    (this.#friends && !friends.due) ||
                    (this.#interactions && !notifications.due)
                const counts = checkCounts
                    ? await this.read.updateCounts(signal).catch(report)
                    : undefined
                // 只重试读取。回调中的写操作一旦失败，由调用方处理，禁止自动重放。
                if (this.#friends && (friends.due || counts?.friendPosts)) {
                    const events = await friends
                        .refresh(reconcile)
                        .catch(report)
                    if (events) await this.#dispatch(events, signal)
                }
                if (
                    this.#interactions &&
                    (notifications.due || counts?.interactions)
                ) {
                    const events = await notifications
                        .refresh(reconcile)
                        .catch(report)
                    if (events) await this.#dispatch(events, signal)
                }
                await delay(interval, signal)
            }
        } catch (error) {
            if (!(signal.aborted && error instanceof QzoneCancelledError))
                throw error
        } finally {
            this.#controller = undefined
        }
    }

    async #resolveComments(
        items: readonly Notification[],
        accountId: string,
        signal: AbortSignal
    ) {
        const groups = new Map<
            string,
            { post: NotificationTarget['post']; targets: NotificationTarget[] }
        >()
        for (const { target } of items) {
            if (
                !target ||
                target.actorId === accountId ||
                !this.#listeners[target.type].size
            )
                continue
            const key = target.post.key
            const group = groups.get(key) ?? { post: target.post, targets: [] }
            group.targets.push(target)
            groups.set(key, group)
        }
        const updates: QzoneUpdate[] = []
        for (const group of groups.values()) {
            let post: QzonePost
            try {
                post = await this.posts.getPost({
                    post: group.post,
                    comments: 'all',
                    signal
                })
            } catch (error) {
                if (error instanceof QzoneNotFoundError) continue
                throw error
            }
            // 详情已按评论键去重。多条通知命中同一节点时只分发一次。
            for (const comment of post.comments) {
                const target = group.targets.find((item) =>
                    matches(comment, item)
                )
                if (target) updates.push({ type: target.type, post, comment })
            }
        }
        return updates
    }

    async #dispatch(updates: QzoneUpdate[], signal: AbortSignal) {
        for (const update of updates) {
            Object.freeze(update)
            const listeners = this.#listeners[update.type]
            for (const listener of [...listeners]) {
                throwIfAborted(signal)
                if (listeners.has(listener))
                    await untilStopped(signal, listener(update))
            }
        }
    }
}

function matches(comment: QzoneComment, target: NotificationTarget): boolean {
    if (comment.author.id !== target.actorId) return false
    if (target.type === 'post-comment')
        return comment.kind === 'comment' && comment.id === target.rootId
    return (
        comment.kind === 'reply' &&
        comment.threadRoot?.id === target.rootId &&
        comment.threadRoot.authorId === target.rootAuthorId &&
        comment.createdAt === target.createdAt
    )
}

function milliseconds(value: number): number {
    if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
        throw new QzoneValidationError(
            '监听间隔必须为 1 到 2147483647 之间的整数毫秒'
        )
    }
    return value
}

// 回调可以自行关闭客户端，停止时不再等待应用代码返回。
async function untilStopped(signal: AbortSignal, task: void | Promise<void>) {
    if (!task) return
    let stop!: () => void
    const stopped = new Promise<void>((resolve) => {
        stop = resolve
    })
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    try {
        await Promise.race([task, stopped])
    } finally {
        signal.removeEventListener('abort', stop)
    }
}
