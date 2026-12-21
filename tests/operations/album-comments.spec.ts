import { expect, it, vi } from 'vitest'
import {
    QzoneCancelledError,
    QzoneClient,
    QzoneParseError,
    QzoneValidationError
} from '../../src/index.js'
import { createFakeFetch, type FakeFetchStep } from '../support/fake-fetch.js'
import { jsonResponse, textResponse } from '../support/fixtures.js'

function album(subid = 'a', video = false) {
    return {
        comm: { appid: 4 },
        id: { cellid: 'album', subid },
        userinfo: { user: { uin: 10002 } },
        operation: { busi_param: { 1: `photo-${subid}`, 20: 'album' } },
        ...(video
            ? {
                  video: {
                      videoid: 'clip',
                      videourl: 'https://video.qq.com/list.mp4',
                      lloc: ''
                  }
              }
            : {
                  pic: {
                      albumid: 'album',
                      picdata: { pic: [{ lloc: `photo-${subid}` }] }
                  }
              })
    }
}

const detail = (subid = 'a') =>
    jsonResponse({
        data: {
            cell_id: { cellid: 'album', subid },
            cell_comm: { appid: 4 },
            comment: { num: 153, comments: [{ id: 'preview', uin: '10003' }] }
        }
    })
const root = (id = 1, reply = false) => ({
    id,
    content: '评论',
    poster: { id: 10003, name: '评论者' },
    replies: reply
        ? [
              {
                  id: 2,
                  content: '回复',
                  postTime: Math.floor(Date.now() / 1000),
                  poster: { id: 10001 }
              }
          ]
        : []
})
function page(comments = [root()], total = comments.length, combined = total) {
    const data = { total, cmt_reply_total: combined, comments }
    return textResponse(`callback(${JSON.stringify({ data })});`)
}
function profile(rows: unknown[]) {
    const data = [{ data: {} }, { data: { vFeeds: rows, hasmore: 0 } }]
    return textResponse(`<script>window.shine0callback=function(){return "abc123";};
        var FrontPage={data:${JSON.stringify(data)}};</script>`)
}
function create(steps: FakeFetchStep[]) {
    const { fetch, calls } = createFakeFetch(steps)
    const client = new QzoneClient({
        session: { cookies: 'uin=o10001; p_skey=test' },
        fetch
    })
    return { client, calls }
}
async function setup(steps: FakeFetchStep[], rows: unknown[] = [album()]) {
    const { client, calls } = create([profile(rows), ...steps])
    const { items } = await client.listFeeds({
        scope: 'profile',
        userId: '10002'
    })
    return { client, calls, items, post: items[0]! }
}

it('keeps unbatched video locators and encodes the H5 parameters once', async () => {
    const row = album('', true)
    const params = {
        1: '素材标识',
        2: '',
        5: 'https://user.qzone.qq.com/photo?a=1&b=2',
        20: 'album',
        '-100': 'type:11'
    }
    const { post } = await setup(
        [],
        [{ ...row, operation: { busi_param: params } }]
    )
    const video = {
        videoid: 'clip',
        videourl: 'https://video.qq.com/detail.mp4',
        coverurl: { 0: { url: 'https://qpic.cn/detail.jpg' } }
    }
    const { client, calls } = create([
        profile([]),
        jsonResponse({
            data: { cell_id: row.id, cell_comm: row.comm, cell_video: video }
        }),
        page()
    ])
    const fresh = await client.getPost({
        post: JSON.parse(JSON.stringify(post))
    })
    expect(calls).toHaveLength(2)
    const request = new URL(calls[1]!.url)
    expect(request.pathname).toBe('/webapp/json/mqzone_detail/photo')
    expect(request.searchParams.getAll('busi_param')).toEqual([
        '1=素材标识&2=&5=https://user.qzone.qq.com/photo?a=1&b=2&20=album&-100=type:11'
    ])
    expect(fresh).toMatchObject({
        key: post.key,
        commentsComplete: false,
        media: [
            {
                kind: 'video',
                id: 'clip',
                url: video.videourl,
                previewUrl: video.coverurl[0].url
            }
        ]
    })
    expect((await client.listComments({ post: fresh })).complete).toBe(true)
    expect(
        Object.fromEntries(new URL(calls[2]!.url).searchParams)
    ).toMatchObject({
        topicId: 'album_素材标识_0_0',
        cmtType: '0',
        albumId: 'album'
    })
})

it('restores two batches from saved references even when detail omits the batch', async () => {
    const { items } = await setup([], [album(), album('b')])
    const { client, calls } = create([
        profile([]),
        detail(''),
        page(),
        detail('b'),
        page()
    ])
    for (const [i, batch] of ['a', 'b'].entries()) {
        const { id, authorId, key, locator } = items[i]!
        const post = JSON.parse(JSON.stringify({ id, authorId, key, locator }))
        const result = await client.getPost({ post, comments: 'all' })
        expect(result).toMatchObject({
            key,
            commentsComplete: true,
            commentCount: 1,
            comments: [{ content: '评论', postKey: key }]
        })
        const request = new URL(calls.at(-2)!.url)
        expect(request.searchParams.get('subid')).toBe(batch)
        expect(request.searchParams.get('busi_param')).toBe(
            `1=photo-${batch}&20=album`
        )
        const read = new URL(calls.at(-1)!.url)
        expect(read.searchParams.get('batchId')).toBe(batch)
        expect(read.searchParams.has('num')).toBe(false)
    }
})

it.each([
    ['batch', album(), detail('b')],
    [
        'video',
        album('', true),
        jsonResponse({
            data: { ...album('other', true), id: { cellid: 'album' } }
        })
    ],
    ['material', album('a', true), jsonResponse({ data: album('', true) })]
] as const)(
    'rejects a conflicting %s in the detail',
    async (_label, row, response) => {
        const { client, post } = await setup([response], [row])
        await expect(client.getPost({ post })).rejects.toBeInstanceOf(
            QzoneParseError
        )
    }
)

it('keeps batches distinct without guessing missing material locators', async () => {
    const rows = [album(), album('b')].map(({ comm, id, userinfo }) => ({
        comm,
        id,
        userinfo
    }))
    const { client, items, calls, post } = await setup([detail('b')], rows)
    await expect(client.listComments({ post })).rejects.toBeInstanceOf(
        QzoneValidationError
    )
    await expect(
        client.getPost({ post: { id: post.id, authorId: post.authorId } })
    ).rejects.toBeInstanceOf(QzoneValidationError)
    const fresh = await client.getPost({ post: items[1]!, comments: 'all' })
    expect(fresh.commentsComplete).toBe(false)
    expect(calls).toHaveLength(2)
    expect(new URL(calls[1]!.url).searchParams.get('subid')).toBe('b')
})

it('drains replies and rejects the wrong cursor, comment or locator before writing', async () => {
    const { client, items, post, calls } = await setup(
        [page([root(1, true)], 1, 2)],
        [album(), album('b'), album('', true)]
    )
    const first = await client.listComments({ post, limit: 1 })
    expect(first).toMatchObject({
        complete: false,
        items: [{ kind: 'comment' }]
    })
    const cursor = first.nextCursor!
    await expect(
        client.listComments({ post, limit: 2, cursor })
    ).rejects.toBeInstanceOf(QzoneValidationError)
    await expect(
        client.listComments({ post: items[1]!, limit: 1, cursor })
    ).rejects.toBeInstanceOf(QzoneValidationError)
    const next = { post, limit: 1, cursor }
    await expect(
        client.listComments({ ...next, signal: AbortSignal.abort() })
    ).rejects.toBeInstanceOf(QzoneCancelledError)
    const rest = await client.listComments(next)
    expect(rest).toMatchObject({
        complete: true,
        nextCursor: null,
        items: [{ kind: 'reply' }]
    })
    for (const other of items.slice(1)) {
        await expect(
            client.reply({
                post: other,
                comment: first.items[0]!,
                content: '回复'
            })
        ).rejects.toBeInstanceOf(QzoneValidationError)
    }
    await expect(
        client.comment({
            post: { ...post, locator: items[1]!.locator },
            content: '评论'
        })
    ).rejects.toBeInstanceOf(QzoneValidationError)
    expect(calls).toHaveLength(2)
})

it('verifies a reply through the independent album endpoint', async () => {
    const { client, calls, post } = await setup([
        page(),
        page(),
        jsonResponse({ code: 0 }),
        detail(),
        page([root(1, true)], 1, 2)
    ])
    const first = await client.listComments({ post })
    const result = await client.reply({
        post,
        comment: first.items[0]!,
        content: '回复'
    })
    expect(result.outcome).toBe('verified')
    const writes = calls.filter((c) => c.method === 'POST')
    expect(writes).toHaveLength(1)
    expect(new URL(writes[0]!.url).pathname).toMatch(/cgi_add_icreply_v2$/u)
})

it('does not verify a like against another batch of the same album', async () => {
    vi.useFakeTimers()
    try {
        const { client, post, calls } = await setup([
            detail(),
            jsonResponse({ ret: 0 }),
            detail(),
            detail(),
            detail(),
            textResponse('', {
                status: 302,
                headers: { location: 'https://user.qzone.qq.com/10001' }
            }),
            jsonResponse([{ ...album('b'), like: { isliked: 1 } }])
        ])
        const result = client.like({ post })
        await vi.advanceTimersByTimeAsync(200)
        await expect(result).resolves.toMatchObject({ outcome: 'accepted' })
        expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
        expect(calls.at(-1)?.url).toContain('/feeds/')
    } finally {
        vi.useRealTimers()
    }
})

it('uses actual root rows for the offset and permits public limits above 100', async () => {
    const { client, calls, post } = await setup([
        page([root()], 2, 3),
        page([root(2, true)], 2, 3)
    ])
    const result = await client.listComments({ post, limit: 150 })
    expect(result.items).toHaveLength(3)
    expect(result).toMatchObject({
        commentCount: 2,
        complete: true,
        nextCursor: null
    })
    expect(
        calls.slice(1).map((call) => {
            const query = new URL(call.url).searchParams
            return [query.get('start'), query.get('num')]
        })
    ).toEqual([
        ['0', '150'],
        ['1', '1']
    ])
})

it.each([
    ['repeat', page([root()], 2, 3)],
    ['empty', page([], 2, 3)],
    ['changed total', page([root(2, true)], 3, 3)],
    ['changed reply total', page([root(2, true)], 2, 4)],
    ['missing reply', page([root(2)], 2, 3)]
] as const)('stops incomplete pagination on %s', async (_reason, next) => {
    const { client, post, calls } = await setup([page([root()], 2, 3), next])
    const result = await client.listComments({ post })
    expect(result).toMatchObject({ complete: false, nextCursor: null })
    expect(calls).toHaveLength(3)
})

it('distinguishes an empty batch from an unreported total', async () => {
    const { client, post } = await setup([
        jsonResponse({ data: {} }),
        jsonResponse({ data: { total: 0 } })
    ])
    expect((await client.listComments({ post })).complete).toBe(false)
    expect((await client.listComments({ post })).complete).toBe(true)
})

it('keeps the cursor after cancellation and reports a subsequent auth error', async () => {
    const { client, post, calls } = await setup([
        page([root()], 2),
        jsonResponse({ code: -3000 })
    ])
    const { nextCursor } = await client.listComments({ post, limit: 1 })
    const next = { post, limit: 1, cursor: nextCursor! }
    await expect(
        client.listComments({ ...next, signal: AbortSignal.abort() })
    ).rejects.toBeInstanceOf(QzoneCancelledError)
    expect(calls).toHaveLength(2)
    await expect(client.listComments(next)).rejects.toMatchObject({
        code: 'QZONE_AUTH',
        context: { endpoint: 'post.comments.album', serviceCode: -3000 }
    })
})
