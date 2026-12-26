import { expect, it, vi } from 'vitest'
import {
    QzoneAuthError,
    QzoneCancelledError,
    QzoneClient,
    QzoneNotFoundError,
    QzoneParseError,
    QzoneRequestError,
    QzoneValidationError,
    type QzoneLogEvent
} from '../../src/index.js'
import { createFakeFetch, type FakeFetchStep } from '../support/fake-fetch.js'
import {
    jsonResponse,
    feedPage,
    indexPage,
    profilePage,
    textResponse,
    shareCard,
    shareListPost
} from '../support/fixtures.js'

const target = { id: 'target', authorId: '10002' }
const profile = { scope: 'profile', userId: target.authorId, limit: 1 } as const
const row = { fid: target.id, hostuin: target.authorId }
const redirect = (location = 'https://user.qzone.qq.com/10001') =>
    textResponse('', { status: 302, headers: { location } })
const missing = () => textResponse('', { status: 404 })
const forbidden = () => textResponse('', { status: 403 })

function setup(steps: FakeFetchStep[]) {
    const { fetch, calls } = createFakeFetch(steps)
    const events: QzoneLogEvent[] = []
    const client = new QzoneClient({
        session: { cookies: 'uin=o10001; p_skey=secret' },
        fetch,
        logger: (event) => events.push(event)
    })
    return { client, calls, events }
}

it('follows long backend cursors, deduplicates posts and drains a cyclic page', async () => {
    const long = 'a'.repeat(5000)
    const first = {
        ...row,
        hostuin: '10001',
        userinfo: { user: { uin: 10002, nickname: '好友' } }
    }
    const { client, calls } = setup([
        indexPage([{ fid: 'no-author' }, first], long),
        jsonResponse({ data: feedPage([first, { ...row, fid: 'b' }], 'next') }),
        jsonResponse({
            data: feedPage(
                [
                    { ...row, fid: 'c' },
                    { ...row, fid: 'd' }
                ],
                long
            )
        })
    ])
    const a = await client.listFeeds({ scope: 'friends', limit: 1 })
    expect(a.items[0]?.author).toEqual({ id: '10002', nickname: '好友' })
    await expect(
        client.listFeeds({ scope: 'self', cursor: a.nextCursor! })
    ).rejects.toBeInstanceOf(QzoneValidationError)
    const b = await client.listFeeds({
        scope: 'friends',
        limit: 2,
        cursor: a.nextCursor!
    })
    const rest = { scope: 'friends', cursor: b.nextCursor! } as const
    await expect(
        client.listFeeds({ ...rest, signal: AbortSignal.abort() })
    ).rejects.toBeInstanceOf(QzoneCancelledError)
    const c = await client.listFeeds(rest)
    expect(b.items.map((item) => item.id)).toEqual(['b', 'c'])
    expect(c).toMatchObject({ items: [{ id: 'd' }], nextCursor: null })
    expect(calls).toHaveLength(3)
    const more = new URL(calls[1]!.url)
    expect(more.pathname).toBe('/webapp/json/mqzone_feeds/getActiveFeeds')
    expect(more.searchParams.get('attach_info')).toBe(long)
    expect(more.searchParams.get('qzonetoken')).toBe('abc123')
})

it('binds profile cursors to the client, session and target', async () => {
    const { client, calls } = setup([
        profilePage([{ fid: 'one' }], 'next'),
        jsonResponse({ data: feedPage([{ fid: 'two' }], 'next') })
    ])
    const first = await client.listFeeds(profile)
    expect(first.items[0]?.authorId).toBe(profile.userId)
    const cursor = first.nextCursor!
    const other = setup([]).client
    await expect(
        other.listFeeds({ ...profile, cursor })
    ).rejects.toBeInstanceOf(QzoneValidationError)
    await expect(
        client.listFeeds({ ...profile, userId: '10003', cursor })
    ).rejects.toBeInstanceOf(QzoneValidationError)
    await expect(
        client.listFeeds({ ...profile, cursor: cursor + 'x' })
    ).rejects.toBeInstanceOf(QzoneValidationError)
    const second = await client.listFeeds({ ...profile, cursor })
    expect(second).toMatchObject({ items: [{ id: 'two' }], nextCursor: null })
    const request = calls[1]!
    expect(request.url).toContain('mobile.qzone.qq.com/get_feeds')
    expect(request.headers.get('origin')).toBe('https://h5.qzone.qq.com')
    expect(request.headers.get('referer')).toBe('https://h5.qzone.qq.com/')
    expect(Object.fromEntries(new URL(request.url).searchParams)).toMatchObject(
        {
            hostuin: '10002',
            res_attach: 'next',
            qzonetoken: 'def456'
        }
    )
    for (const call of calls)
        expect(call.headers.get('user-agent')).toMatch(/Android.*Mobile/)
    client.clearSession()
    await client.updateSession({ cookies: 'uin=o10001; p_skey=new' })
    await expect(
        client.listFeeds({ ...profile, cursor })
    ).rejects.toBeInstanceOf(QzoneValidationError)
})

it('restores a saved share and chooses H5 detail on a fresh client', async () => {
    const { client } = setup([profilePage([shareListPost()])])
    const { items } = await client.listFeeds(profile)
    const fresh = setup([
        profilePage([]),
        jsonResponse({ data: { cell_id: { cellid: 'share-1' } } })
    ])
    const detail = await fresh.client.getPost({
        post: JSON.parse(JSON.stringify(items[0]))
    })
    expect(detail.share).toEqual(shareCard)
    expect(fresh.calls).toHaveLength(2)
    expect(new URL(fresh.calls[1]!.url).searchParams.get('appid')).toBe('202')
})

it.each(['self', 'friends'] as const)(
    'falls back from %s to a single legacy recent page',
    async (scope) => {
        const { client, calls, events } = setup([
            redirect(),
            ...(scope === 'self' ? [redirect()] : []),
            jsonResponse([
                {
                    appid: 311,
                    key: 'friend',
                    opuin: '10002',
                    abstime: 1710000000,
                    html: '<li><div class="f-info">好友动态</div></li>'
                }
            ])
        ])
        const result = await client.listFeeds({ scope, limit: 2 })
        expect(result.items).toMatchObject([
            { id: 'friend', authorId: '10002', content: '好友动态' }
        ])
        expect(result.nextCursor).toEqual(expect.any(String))
        const recent = calls.at(-1)!
        expect(recent.url).toContain('/feeds/feeds3_html_more')
        expect(recent.headers.get('user-agent')).toContain('Windows')
        expect(
            events
                .filter((e) => e.phase === 'read.fallback')
                .map((e) => e.fallbackEndpoint)
        ).toEqual(
            scope === 'self' ? ['feed.legacy', 'feed.recent'] : ['feed.recent']
        )
        expect(events.some((e) => e.level === 'error')).toBe(false)
    }
)

it('reports only the final failure and stops at a login redirect', async () => {
    const { client, events } = setup([redirect(), forbidden()])
    await expect(client.listFeeds(profile)).rejects.toMatchObject({
        code: 'QZONE_PERMISSION'
    })
    expect(events.filter((e) => e.level === 'error')).toMatchObject([
        { endpoint: 'feed.legacy' }
    ])
    const login = setup([redirect('https://ptlogin2.qq.com/login')])
    await expect(
        login.client.listFeeds({ scope: 'friends' })
    ).rejects.toBeInstanceOf(QzoneAuthError)
    expect(login.calls).toHaveLength(1)
})

it('retains complete detail comments when a later feed only carries a preview', async () => {
    const root = { tid: 'root', uin: '30003', replynum: 0 }
    const reply = {
        tid: 'new',
        uin: '10001',
        content: '回复',
        create_time: Math.floor(Date.now() / 1000)
    }
    const { client, calls } = setup([
        jsonResponse({ ...row, cmtnum: 1, commentlist: [root] }),
        profilePage([
            { ...row, commentlist: [{ tid: 'preview', uin: '30004' }] }
        ]),
        jsonResponse({ data: { commentId: 'new' } }),
        jsonResponse({
            ...row,
            cmtnum: 1,
            commentlist: [{ ...root, replynum: 1, list_3: [reply] }]
        })
    ])
    await client.getPost({ post: target })
    await client.listFeeds(profile)
    const result = await client.reply({
        post: target,
        comment: { id: root.tid, authorId: root.uin },
        content: reply.content
    })
    expect(result).toMatchObject({
        outcome: 'verified',
        comment: { id: 'new' }
    })
    expect(calls).toHaveLength(4)
    expect(calls[2]?.method).toBe('POST')
})

it.each(['10001', '10002'])(
    'gets a token for %s before falling back to H5 detail',
    async (authorId) => {
        const self = authorId === '10001'
        const { client, calls, events } = setup([
            forbidden(),
            self ? indexPage([]) : profilePage([]),
            jsonResponse({
                data: [
                    { fid: 'neighbor' },
                    { ...row, hostuin: authorId, summary: '详情' }
                ]
            })
        ])
        const detail = await client.getPost({
            post: { id: target.id, authorId }
        })
        expect(detail.content).toBe('详情')
        expect(calls[1]!.url).toContain(
            self ? '/mqzone/index' : '/mqzone/profile'
        )
        expect(calls[2]!.url).toContain('/mqzone_detail/shuoshuo')
        expect(new URL(calls[2]!.url).searchParams.get('qzonetoken')).toBe(
            self ? 'abc123' : 'def456'
        )
        expect(events).toContainEqual({
            level: 'info',
            phase: 'read.fallback',
            endpoint: 'post.detail.legacy',
            fallbackEndpoint: 'post.detail.h5',
            statusCode: 403,
            errorCode: 'QZONE_PERMISSION'
        })
        expect(events.some((e) => e.level === 'error')).toBe(false)
    }
)

it('maps only detail 404 and deleted-post receipts, never a token-page 404', async () => {
    const { client, calls } = setup([
        profilePage([{ ...row, appid: 202 }]),
        missing(),
        jsonResponse({ code: -8 })
    ])
    const listed = await client.listFeeds(profile)
    const error = await client
        .getPost({ post: listed.items[0]! })
        .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(QzoneNotFoundError)
    expect(error).toMatchObject({
        cause: expect.any(QzoneRequestError),
        context: { operation: 'post.detail', statusCode: 404 }
    })
    expect((error as QzoneNotFoundError).context).not.toHaveProperty(
        'responseSnippet'
    )

    await expect(client.getPost({ post: target })).rejects.toMatchObject({
        code: 'QZONE_NOT_FOUND',
        context: { serviceCode: -8 }
    })
    expect(calls[2]!.url).toContain('/emotion_cgi_msgdetail_v6')
    const token = setup([forbidden(), missing()])
    await expect(token.client.getPost({ post: target })).rejects.toMatchObject({
        code: 'QZONE_REQUEST',
        context: { statusCode: 404 }
    })
})

it('rejects invalid feed options and unrelated details', async () => {
    const neighbor = jsonResponse({ data: [{ fid: 'neighbor' }] })
    const { client, calls } = setup([neighbor, profilePage([]), neighbor])
    await expect(
        client.listFeeds({ scope: 'self', limit: 21 })
    ).rejects.toBeInstanceOf(QzoneValidationError)
    await expect(
        client.listFeeds({ ...profile, userId: 'invalid' })
    ).rejects.toBeInstanceOf(QzoneValidationError)
    expect(calls).toHaveLength(0)
    await expect(client.getPost({ post: target })).rejects.toBeInstanceOf(
        QzoneParseError
    )
})

it('waits for an issued read before clearing instance state on close', async () => {
    let finish!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => {
        finish = resolve
    })
    const { client, calls } = setup([() => pending])
    const reading = client.listFeeds({ scope: 'self' })
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(() => client.clearSession()).toThrow(QzoneValidationError)
    const closing = client.close()
    expect(client.getSessionInfo().accountId).toBe('10001')
    finish(indexPage([row]))
    await expect(reading).resolves.toMatchObject({ items: [{ id: target.id }] })
    await closing
    expect(client.getSessionInfo().accountId).toBeNull()
})

it('looks up video playback only for default detail reads', async () => {
    const photo = 'https://m.qpic.cn/photo.gif'
    const cover = 'https://m.qpic.cn/cover.jpg'
    const clip = {
        ...row,
        pic: [
            { url3: photo },
            {
                video_info: {
                    vid: 'wanted',
                    url1: 'https://example.test/small.mp4',
                    coverurl: [{ url: cover }],
                    url3: 'https://cache.tv.qq.com/player.swf?v=wanted'
                }
            }
        ]
    }
    const link = 'https://example.test/found.mp4'
    const { client, calls } = setup([
        indexPage([clip]),
        indexPage([clip]),
        jsonResponse(clip),
        jsonResponse(clip),
        jsonResponse({
            data: {
                Videos: Array.from({ length: 50 }, (_, i) => ({
                    vid: String(i)
                }))
            }
        }),
        jsonResponse({ data: { Videos: [{ vid: 'wanted', url: link }] } })
    ])
    const page = await client.listFeeds({ scope: 'friends', limit: 1 })
    expect(page.items[0]!.media.map((m) => m.kind)).toEqual(['image'])
    expect(calls).toHaveLength(1)
    const preview = await client.listFeeds({
        scope: 'friends',
        videos: 'cover'
    })
    const post = preview.items[0]!
    expect(post.media).toEqual([
        { kind: 'image', url: photo },
        { kind: 'image', url: cover, videoCover: true }
    ])
    const snapshot = await client.getPost({ post, videos: 'cover' })
    expect(snapshot.media).toEqual(post.media)
    expect(calls).toHaveLength(3)
    const detail = await client.getPost({ post: target })
    expect(detail.media.map((m) => m.url)).toEqual([photo, link])
    expect(new URL(calls.at(-1)!.url).searchParams.get('start')).toBe('50')
})

it('only recommends p_skey for a legacy login refusal without that cookie', async () => {
    for (const credential of ['skey', 'p_skey']) {
        const { fetch, calls } = createFakeFetch([
            jsonResponse({ code: -3000, message: '请先登录空间' })
        ])
        const client = new QzoneClient({
            session: { cookies: `uin=o10001; ${credential}=secret` },
            fetch
        })
        const request = client.getPost({
            post: { id: 'post', authorId: '10001' }
        })
        await expect(request).rejects.toMatchObject({
            code: 'QZONE_AUTH',
            context: { endpoint: 'post.detail.legacy', serviceCode: -3000 },
            message:
                credential === 'skey'
                    ? expect.stringContaining('p_skey')
                    : '请先登录空间'
        })
        expect(calls).toHaveLength(1)
    }
})
