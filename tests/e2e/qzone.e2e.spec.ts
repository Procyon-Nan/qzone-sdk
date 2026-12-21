import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import {
    QzoneClient,
    QzoneNotFoundError,
    QzoneValidationError,
    type ListFeedsOptions,
    type PostTarget,
    type QzoneComment,
    type QzonePost
} from '../../src/index.js'
import {
    createBmpImage,
    E2eEvidence,
    loadE2eConfig,
    serializeError
} from './harness.js'

interface CreatedPost {
    kind: 'text' | 'image'
    marker: string
    target?: PostTarget
}

it.skipIf(process.env.QZONE_E2E_ENABLED !== '1')(
    'Qzone real E2E',
    async () => {
        const { session, expectedAccountId, profileUserId } =
            await loadE2eConfig()
        const runId = `${new Date().toISOString().replaceAll(/[:.]/gu, '-')}-${randomUUID()}`
        const evidence = await E2eEvidence.create(runId)
        const client = new QzoneClient({
            session,
            fetch: evidence.fetch,
            logger: evidence.logger,
            onSessionChange: (session) => evidence.saveSession(session),
            requestTimeoutMs: 20_000
        })
        const created: CreatedPost[] = []
        async function publish(kind: CreatedPost['kind']) {
            const item: CreatedPost = {
                kind,
                marker: `[qzone-sdk-e2e:${runId}:${kind}]`
            }
            created.push(item)
            return evidence.step(
                `post.publish.${kind}`,
                async () => {
                    const result = await client.publishPost({
                        content: item.marker,
                        images:
                            kind === 'image'
                                ? [
                                      {
                                          data: createBmpImage(),
                                          name: 'qzone-sdk-e2e.bmp',
                                          mimeType: 'image/bmp'
                                      }
                                  ]
                                : []
                    })
                    item.target = result.post ?? result.reference
                    expect(result.outcome).toBe('verified')
                    const post = confirmPost(
                        result.post,
                        item.marker,
                        expectedAccountId
                    )
                    if (kind === 'image') expect(post.media).toHaveLength(1)
                    return post
                },
                (post) => ({
                    outcome: 'verified',
                    mediaCount: post.media.length
                })
            )
        }

        let failure: unknown
        try {
            await evidence.step(
                'session.validate',
                () => {
                    const info = client.getSessionInfo()
                    expect(info.authenticated).toBe(true)
                    expect(info.accountId).toBe(expectedAccountId)
                    return info
                },
                (info) => ({
                    authenticated: info.authenticated,
                    accountIdValidated: true
                })
            )
            await readFeeds(client, evidence, expectedAccountId, profileUserId)
            const post = await publish('text')
            await publish('image')
            await interact(client, evidence, post, runId)
        } catch (error) {
            failure = error
        }

        // 正常结束和中途失败共用一次清理。每个运行标记最多提交一次删除。
        try {
            for (const item of created) {
                try {
                    await deleteCreatedPost(
                        client,
                        evidence,
                        item,
                        expectedAccountId
                    )
                } catch (error) {
                    failure ??= error
                    await evidence.note('cleanup.failed', {
                        kind: item.kind,
                        error: serializeError(error)
                    })
                }
            }
            await evidence.saveSession(client.exportSession())
        } catch (error) {
            failure ??= error
        } finally {
            await client.close()
        }
        await evidence.finish(failure)
        if (failure !== undefined) throw failure
    },
    300_000
)

async function readFeeds(
    client: QzoneClient,
    evidence: E2eEvidence,
    accountId: string,
    profileUserId?: string
) {
    let paginated = false
    async function read(options: ListFeedsOptions) {
        const { scope, userId } = options
        const page = (part: string, cursor?: string) =>
            evidence.step(
                `${scope}.${part}`,
                async () => {
                    const feed = await client.listFeeds({
                        ...options,
                        limit: 20,
                        cursor
                    })
                    if (userId)
                        expect(
                            feed.items.every((item) => item.authorId === userId)
                        ).toBe(true)
                    return feed
                },
                (feed) => ({
                    itemCount: feed.items.length,
                    nextCursorAvailable: feed.nextCursor !== null
                })
            )
        const first = await page('first')
        if (first.nextCursor) {
            await page('next', first.nextCursor)
            paginated = true
        } else {
            await evidence.note(`${scope}.next`, { available: false })
        }
        return first.items
    }
    const self = await read({ scope: 'self' })
    const friends = await read({ scope: 'friends' })
    const userId =
        profileUserId ??
        friends.find((post) => post.authorId !== accountId)?.authorId ??
        accountId
    const profile = await read({ scope: 'profile', userId })
    expect(paginated).toBe(true)
    const candidates = [...self, ...profile, ...friends]
    const post =
        candidates.find((item) => item.comments.length || item.media.length) ??
        candidates[0]
    if (!post)
        throw new QzoneValidationError('真实动态流中没有可读取详情的动态')
    await evidence.step(
        'post.detail',
        async () => {
            const detail = await client.getPost({ post })
            expect(detail.key).toBe(post.key)
            return detail
        },
        (detail) => ({
            commentCount: detail.commentCount,
            commentNodeCount: detail.comments.length,
            commentsComplete: detail.commentsComplete,
            mediaCount: detail.media.length
        })
    )
}

async function interact(
    client: QzoneClient,
    evidence: E2eEvidence,
    post: QzonePost,
    runId: string
) {
    const send = (name: string, kind: string, comment?: QzoneComment) =>
        evidence.step(
            name,
            async () => {
                const content = `[qzone-sdk-e2e:${runId}:${kind}]`
                const result = comment
                    ? await client.reply({ post, comment, content })
                    : await client.comment({ post, content })
                expect(result.outcome).toBe('verified')
                const node = result.comment
                if (!node || node.content !== content)
                    throw new QzoneValidationError('未确认本次评论内容')
                return node
            },
            (node) => ({ outcome: 'verified', kind: node.kind })
        )
    const root = await send('post.comment', 'comment')
    const first = await send('post.reply', 'reply', root)
    const second = await send('post.reply.nested', 'nested-reply', first)
    const threadRoot = { id: root.id, authorId: root.author.id }
    await evidence.step(
        'post.reply.nested.read',
        async () => {
            const detail = await client.getPost({ post })
            const find = (node: QzoneComment) =>
                detail.comments.find(
                    (item) =>
                        item.kind === node.kind &&
                        item.id === node.id &&
                        item.author.id === node.author.id &&
                        item.content === node.content
                )
            const firstReply = find(first)
            const secondReply = find(second)
            expect(find(root)?.kind).toBe('comment')
            expect(firstReply).toMatchObject({ kind: 'reply', threadRoot })
            expect(secondReply).toMatchObject({
                kind: 'reply',
                threadRoot,
                replyToUser: { id: first.author.id }
            })
            return {
                commentsComplete: detail.commentsComplete,
                ambiguousNestedTarget:
                    first.id === root.id && first.author.id === root.author.id,
                firstReplyTargetKnown: Boolean(firstReply?.replyTo),
                nestedReplyTargetKnown: Boolean(secondReply?.replyTo)
            }
        },
        (summary) => summary
    )
    for (const action of ['like', 'unlike'] as const) {
        await evidence.step(
            `post.${action}`,
            async () => {
                const { outcome, liked } = await client[action]({ post })
                expect(outcome).toBe('verified')
                expect(liked).toBe(action === 'like')
                return { outcome, liked }
            },
            (summary) => summary
        )
    }
}

function confirmPost(
    post: QzonePost | undefined,
    marker: string,
    accountId: string
) {
    if (!post || post.authorId !== accountId || post.content !== marker)
        throw new QzoneValidationError('无法确认本次运行的动态归属或正文')
    return post
}

async function locatePost(
    client: QzoneClient,
    item: CreatedPost,
    accountId: string
) {
    let target = item.target
    if (!target) {
        let cursor: string | undefined
        const matches: QzonePost[] = []
        for (let round = 0; round < 3; round++) {
            const page = await client.listFeeds({
                scope: 'self',
                limit: 20,
                cursor
            })
            matches.push(
                ...page.items.filter(
                    (post) =>
                        post.authorId === accountId &&
                        post.content === item.marker
                )
            )
            if (matches.length > 1 || !page.nextCursor) break
            cursor = page.nextCursor
        }
        if (matches.length !== 1)
            throw new QzoneValidationError('无法唯一定位本次运行的动态')
        target = matches[0]!
    }
    // 删除前只认本次详情的运行标记，避免列表缓存或传入的展示正文补全空值。
    const { id, authorId, key, locator } = target
    const session = client.exportSession()
    client.clearSession()
    await client.updateSession(session)
    return confirmPost(
        await client.getPost({ post: { id, authorId, key, locator } }),
        item.marker,
        accountId
    )
}

async function deleteCreatedPost(
    client: QzoneClient,
    evidence: E2eEvidence,
    item: CreatedPost,
    accountId: string
) {
    const name = `post.delete.${item.kind}`
    const post = await locatePost(client, item, accountId)
    await evidence.step(
        name,
        async () => {
            const { outcome } = await client.deleteOwnPost({ post })
            expect(outcome).toBe('verified')
            return { outcome }
        },
        (summary) => summary
    )
    await evidence.step(
        name + '.not-found',
        async () => {
            const error = await client
                .getPost({ post })
                .catch((cause: unknown) => cause)
            expect(error).toBeInstanceOf(QzoneNotFoundError)
            return serializeError(error)
        },
        (summary) => summary
    )
}
