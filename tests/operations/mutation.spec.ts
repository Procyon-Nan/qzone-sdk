import { afterEach, expect, it, vi } from 'vitest'
import { QzoneClient, QzoneValidationError } from '../../src/index.js'
import { createFakeFetch, type FakeFetchStep } from '../support/fake-fetch.js'
import {
    jsonResponse,
    textResponse,
    profilePage,
    indexPage
} from '../support/fixtures.js'

const post = { id: 'p', authorId: '20002' }
const own = { ...post, authorId: '10001' }
const row = { fid: post.id, hostuin: post.authorId, appid: 311 }
const time = Math.floor(Date.now() / 1_000)
const detail = (fields: Record<string, unknown> = {}) =>
    jsonResponse({ data: { ...row, ...fields } })
const liked = () => detail({ like: { isliked: 1 } })
const comment = (id: string, uin = '10001', content = '正文') => ({
    commentid: id,
    uin,
    name: '用户',
    content,
    abstime: time
})
function setup(...steps: FakeFetchStep[]) {
    const { fetch, calls } = createFakeFetch(steps)
    const client = new QzoneClient({
        session: { cookies: 'uin=o10001; p_skey=secret' },
        fetch
    })
    return {
        client,
        calls,
        writes: () => calls.filter((c) => c.method === 'POST')
    }
}
async function form(request: Request) {
    return Object.fromEntries(new URLSearchParams(await request.text()))
}
afterEach(() => vi.useRealTimers())

it('uses profile action fields after a missing detail, then matches the receipt ID', async () => {
    const share = {
        ...row,
        appid: 202,
        operation: { busi_param: { source: 'profile' } }
    }
    const { client, writes } = setup(
        textResponse('', { status: 404 }),
        profilePage([share]),
        jsonResponse({ data: { commentid: 'new' } }),
        detail({
            ...share,
            comments: [
                comment('duplicate'),
                comment('new', '10001', '正文 第二行')
            ]
        })
    )
    const content = '  正文  第二行\n'
    expect(await client.comment({ post, content })).toMatchObject({
        outcome: 'verified',
        comment: { id: 'new' }
    })
    expect(await form(writes()[0]!)).toMatchObject({
        topicId: '20002_p__1',
        uin: '10001',
        hostUin: '20002',
        content,
        appid: '202',
        busi_param: '{"source":"profile"}'
    })
})

it('requires the full node for a cross-layer collision and addresses the nested user', async () => {
    const root = {
        ...comment('shared', '30003'),
        list_3: [comment('shared', '30003')]
    }
    const before = detail({ comments: [root] })
    const text = '@{uin:30003,nick:用户,auto:1} 正文'
    const { client, writes } = setup(
        before,
        before,
        jsonResponse({ data: { commentId: 'new' } }),
        detail({
            comments: [
                {
                    ...root,
                    list_3: [...root.list_3, comment('new', '10001', text)]
                }
            ]
        })
    )
    const args = { post, content: '正文' }
    await expect(
        client.reply({ ...args, comment: { id: 'shared', authorId: '30003' } })
    ).rejects.toThrow('匹配多个层级')
    const current = await client.getPost({ post })
    const result = await client.reply({
        ...args,
        comment: current.comments[1]!
    })
    expect(result).toMatchObject({
        outcome: 'verified',
        comment: { kind: 'reply', replyTo: null, replyToUser: { id: '30003' } }
    })
    expect(writes()).toHaveLength(1)
    expect(await form(writes()[0]!)).toMatchObject({
        commentId: 'shared',
        commentUin: '30003',
        content: text
    })
})

it('keeps the receipt if the visible reply addresses a different user', async () => {
    vi.useFakeTimers()
    const root = {
        ...comment('root', '30003'),
        list_3: [comment('child', '40004')]
    }
    const wrong = comment('new', '10001', '@{uin:50005,nick:其他,auto:1} 正文')
    const stale = detail({
        comments: [{ ...root, list_3: [...root.list_3, wrong] }]
    })
    const { client } = setup(
        detail({ comments: [root] }),
        jsonResponse({ commentId: 'new' }),
        stale,
        stale,
        stale
    )
    const result = client.reply({
        post,
        comment: { id: 'child', authorId: '40004' },
        content: '正文'
    })
    await vi.advanceTimersByTimeAsync(200)
    expect(await result).toEqual({
        outcome: 'accepted',
        reference: { id: 'new', authorId: '10001' }
    })
})

it('identifies the new comment after interruption even with identical recent content', async () => {
    const controller = new AbortController()
    const previous = { ...comment('same'), abstime: time - 20 }
    const { client, calls } = setup(
        detail({ comments: [previous] }),
        () => {
            controller.abort()
            return jsonResponse({ code: 0 })
        },
        detail({
            comments: [
                previous,
                comment('new'),
                comment('foreign', '20002'),
                { ...comment('old'), abstime: time - 3600 }
            ]
        })
    )
    const result = await client.comment({
        post,
        content: '正文',
        signal: controller.signal
    })
    expect(result).toMatchObject({
        outcome: 'verified',
        comment: { id: 'new' }
    })
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'GET'])
})

it('does not attribute an empty response to either of two matching comments', async () => {
    vi.useFakeTimers()
    const duplicate = detail({ comments: [comment('a'), comment('b')] })
    const { client, writes } = setup(
        detail(),
        textResponse(''),
        duplicate,
        duplicate,
        duplicate
    )
    const result = client.comment({ post, content: '正文' })
    await vi.advanceTimersByTimeAsync(200)
    expect(await result).toEqual({ outcome: 'unknown' })
    expect(writes()).toHaveLength(1)
})

it('reports an explicit rejection without verification or another POST', async () => {
    const { client, calls } = setup(detail(), jsonResponse({ code: -3000 }))
    await expect(
        client.comment({ post, content: '正文' })
    ).rejects.toMatchObject({ code: 'QZONE_AUTH' })
    expect(calls).toHaveLength(2)
})

it('skips an existing like and falls back for unlike only on a missing endpoint', async () => {
    const { client, writes } = setup(
        liked(),
        detail({ liked: 1, curkey: 'cur', unikey: 'uni' }),
        textResponse('', { status: 404 }),
        jsonResponse({ ret: 0, msg: 'ok' }),
        detail({ liked: 0 })
    )
    expect((await client.like({ post })).outcome).toBe('already-applied')
    expect(writes()).toHaveLength(0)
    expect(await client.unlike({ post })).toMatchObject({
        outcome: 'verified',
        liked: false,
        message: 'ok'
    })
    const [proxy, direct] = writes()
    expect(proxy!.url).toContain('/proxy/domain/')
    expect(new URL(direct!.url).hostname).toBe('w.qzone.qq.com')
    expect(await form(direct!)).toMatchObject({
        curkey: 'cur',
        unikey: 'uni',
        opr_type: 'unlike'
    })
})

it('checks the friends feed after a lost like response without resubmitting', async () => {
    vi.useFakeTimers()
    const stale = detail({ liked: 0 })
    const { client, writes } = setup(
        stale,
        () => {
            throw new Error('reset')
        },
        stale,
        stale,
        stale,
        indexPage([{ ...row, liked: 1 }])
    )
    const result = client.like({ post })
    await vi.advanceTimersByTimeAsync(200)
    expect(await result).toMatchObject({ outcome: 'verified', liked: true })
    expect(writes()).toHaveLength(1)
    expect(writes()[0]!.url).toContain('/proxy/domain/')
})

it('rejects other authors and never uses an imported timestamp as proof for deletion', async () => {
    const prior = setup(detail({ hostuin: own.authorId, time }))
    const saved = await prior.client.getPost({ post: own })
    const { client, calls } = setup(detail({ hostuin: own.authorId }))
    await expect(client.deleteOwnPost({ post })).rejects.toBeInstanceOf(
        QzoneValidationError
    )
    expect(calls).toHaveLength(0)
    await expect(client.deleteOwnPost({ post: saved })).rejects.toThrow(
        '创建时间'
    )
    expect(calls).toHaveLength(1)
})

it('verifies an uncertain deletion only after the server reports explicit absence', async () => {
    const { client, writes } = setup(
        detail({ hostuin: own.authorId, time }),
        textResponse('', { status: 503 }),
        jsonResponse({ code: -8 })
    )
    expect(await client.deleteOwnPost({ post: own })).toMatchObject({
        outcome: 'verified',
        reference: own
    })
    expect(writes()).toHaveLength(1)
    expect(await form(writes()[0]!)).toMatchObject({
        feedsKey: own.id,
        feedsTime: String(time)
    })
})
