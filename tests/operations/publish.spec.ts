import { expect, it, vi } from 'vitest'
import {
    QzoneClient,
    QzoneRequestError,
    QzoneValidationError
} from '../../src/index.js'
import { createFakeFetch, type FakeFetchStep } from '../support/fake-fetch.js'
import { jsonResponse, textResponse } from '../support/fixtures.js'

function setup(steps: FakeFetchStep[]) {
    const { fetch, calls } = createFakeFetch(steps)
    const client = new QzoneClient({
        session: {
            cookies: 'uin=o10001; p_skey=secret',
            tokens: { '10001': 'token' }
        },
        fetch
    })
    return { client, calls }
}

const image = () => ({
    name: 'photo.png',
    data: Buffer.from('89504e470d0a1a0a0000000d494844520000001000000011', 'hex')
})
const clip = () => ({
    name: 'clip.mp4',
    data: Buffer.from('000000106674797069736f6d00000000', 'hex')
})
const videoUpload = (sVid: string) => [
    jsonResponse({ data: { session: 'upload', slice_size: 8 } }),
    jsonResponse({ ret: 0 }),
    jsonResponse({ data: { biz: { sVid } } })
]
const photoUpload = (lloc: string) =>
    jsonResponse({
        data: {
            albumid: 'album',
            lloc,
            sloc: 'small',
            url: 'https://m.qpic.cn/a?bo=a%2Fb'
        }
    })
const post = (fid: string, summary = '') => ({
    fid,
    hostuin: '10001',
    summary,
    time: Math.floor(Date.now() / 1000)
})
const index = (vFeeds: unknown[]) =>
    textResponse(`<script>window.shine0callback=function(){return "abc123";};
var FrontPage={data:${JSON.stringify({ feedpage: { vFeeds, hasmore: 0 } })}};</script>`)
const video = (vid: string) => ({
    video_info: {
        vid,
        url3: `https://cache.tv.qq.com/qqplayerout.swf?v=${vid}`
    }
})
const form = async (request: Request) =>
    new URLSearchParams(await request.text())

it('sends text unchanged and verifies only a unique no-ID match', async () => {
    const content = '  same  text\r\n\r\n\r\n next\tline\n'
    const row = post('one', 'same text\n\nnext line')
    const { client, calls } = setup([
        jsonResponse({ code: 0, data: { message: 'ok' } }),
        index([row]),
        jsonResponse({ code: 0 }),
        index([row, { ...row, fid: 'two' }])
    ])
    expect(await client.publishPost({ content })).toMatchObject({
        outcome: 'verified',
        message: 'ok',
        post: { id: 'one' }
    })
    const body = await form(calls[0]!)
    expect(Object.fromEntries(body)).toMatchObject({
        con: content,
        hostuin: '10001',
        richval: ''
    })
    expect(body.has('richtype')).toBe(false)
    expect(await client.publishPost({ content })).toEqual({
        outcome: 'accepted'
    })
})

it('copies image bytes and keeps order across at most five concurrent uploads', async () => {
    let active = 0
    let peak = 0
    const images = Array.from({ length: 6 }, image)
    const uploads = images.map((_, i) => async () => {
        peak = Math.max(peak, ++active)
        if (i === 0) await new Promise<void>((resolve) => setImmediate(resolve))
        else await Promise.resolve()
        active--
        return photoUpload(String(i))
    })
    const { client, calls } = setup([
        ...uploads,
        jsonResponse({ data: { tid: 'id' } }),
        textResponse('', { status: 404 })
    ])
    const pending = client.publishPost({ images })
    images[0]!.data.fill(0)
    expect(await pending).toEqual({
        outcome: 'accepted',
        reference: { id: 'id', authorId: '10001' }
    })
    expect(peak).toBe(5)
    const upload = await form(calls[0]!)
    expect(Object.fromEntries(upload)).toMatchObject({
        filename: 'photo.png',
        uin: '10001',
        skey: 'secret',
        p_skey: 'secret',
        qzonetoken: 'token',
        picfile: image().data.toString('base64')
    })
    const body = await form(calls[6]!)
    expect(body.get('richval')?.split('\t')).toEqual(
        images.map((_, i) => `,album,${i},small,3,17,16,,17,16`)
    )
    expect(body.get('pic_bo')).toBe(images.map(() => 'a/b').join(','))
})

it('validates all media before the first upload and stops on slice failure', async () => {
    const { client, calls } = setup([
        jsonResponse({ data: { session: 'upload', slice_size: 16 } }),
        jsonResponse({ ret: -5 })
    ])
    for (const options of [
        {},
        { images: Array.from({ length: 10 }, image) },
        { images: [clip()] },
        { images: [image()], videos: [clip(), image()] }
    ]) {
        await expect(client.publishPost(options)).rejects.toBeInstanceOf(
            QzoneValidationError
        )
    }
    expect(calls).toHaveLength(0)
    await expect(
        client.publishPost({ videos: [clip()] })
    ).rejects.toBeInstanceOf(QzoneRequestError)
    expect(calls).toHaveLength(2)
})

it('stops before the next video slice when cancelled', async () => {
    const controller = new AbortController()
    const { client, calls } = setup([
        videoUpload('v1')[0]!,
        () => {
            controller.abort()
            return jsonResponse({ ret: 0 })
        }
    ])
    await expect(
        client.publishPost({ videos: [clip()], signal: controller.signal })
    ).rejects.toThrow()
    expect(calls).toHaveLength(2)
})

it('submits mixed media in order and verifies IDs without playback URLs', async () => {
    const content = '<b>正文</b>  &amp;'
    const pic = [
        { url3: 'https://m.qpic.cn/photo.jpg' },
        video('v1'),
        { video_info: { vid: 'v2' } }
    ]
    const { client, calls } = setup([
        ...videoUpload('v1'),
        ...videoUpload('v2'),
        photoUpload('a'),
        jsonResponse({ tid: 'p' }),
        jsonResponse({ ...post('p', '&lt;b&gt;正文&lt;/b&gt; &amp;amp;'), pic })
    ])
    const first = clip()
    const pending = client.publishPost({
        content,
        images: [image()],
        videos: [first, clip()]
    })
    first.data.fill(0)
    expect(await pending).toMatchObject({
        outcome: 'verified',
        post: { id: 'p', media: [{ kind: 'image' }] }
    })
    const slice = (await calls[1]!.formData()).get('data') as Blob
    expect(Buffer.from(await slice.arrayBuffer())).toEqual(
        clip().data.subarray(0, 8)
    )
    expect(calls[2]!.url).toContain('offset=8')
    const body = await form(calls[7]!)
    expect(Object.fromEntries(body)).toMatchObject({
        con: content,
        richtype: '1\n3\n3',
        subrichtype: '1\n7\n7'
    })
    expect(
        body
            .get('richval')!
            .split('\n')
            .slice(1)
            .map((v) => new URLSearchParams(v).get('vid'))
    ).toEqual(['v1', 'v2'])
    expect(calls).toHaveLength(9)
})

it('refuses to verify a video from cached list data or a different video ID', async () => {
    const row = {
        ...post('p', 'caption'),
        video: [{ video_id: 'v1', url3: 'https://example.test/1.mp4' }]
    }
    const reference = { id: 'p', authorId: '10001' }
    const detail = post('p', 'caption')
    const { client } = setup([
        index([row]),
        ...videoUpload('v1'),
        jsonResponse({ tid: 'p' }),
        jsonResponse(detail),
        jsonResponse(detail),
        ...videoUpload('v1'),
        jsonResponse({ tid: 'p' }),
        jsonResponse({ ...detail, pic: [video('v2')] })
    ])
    await client.listFeeds({ scope: 'friends', limit: 1 })
    const publish = () =>
        client.publishPost({ content: 'caption', videos: [clip()] })
    expect(await publish()).toMatchObject({ outcome: 'accepted', reference })
    expect(await client.getPost({ post: reference })).toMatchObject({
        media: [{ id: 'v1' }]
    })
    expect(await publish()).toMatchObject({ outcome: 'accepted', reference })
})

it('uses read-only verification after cancellation or an uncertain HTTP response', async () => {
    const controller = new AbortController()
    const { client, calls } = setup([
        () => {
            controller.abort()
            return jsonResponse({})
        },
        index([post('cancelled', 'sent')]),
        textResponse('lost', { status: 502 }),
        index([])
    ])
    expect(
        await client.publishPost({ content: 'sent', signal: controller.signal })
    ).toMatchObject({ outcome: 'verified', post: { id: 'cancelled' } })
    expect(await client.publishPost({ content: 'missing' })).toEqual({
        outcome: 'unknown'
    })
    expect(calls.map((r) => r.method)).toEqual(['POST', 'GET', 'POST', 'GET'])
})

it('cancels queued writes on close and waits for active verification', async () => {
    let finish!: (value: Response) => void
    const pending = new Promise<Response>((resolve) => {
        finish = resolve
    })
    const { client, calls } = setup([
        () => pending,
        index([]),
        jsonResponse(post('active', 'active'))
    ])
    const active = client.publishPost({ content: 'active' })
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    await client.listFeeds({ scope: 'self', limit: 1 })
    expect(() => client.clearSession()).toThrow(QzoneValidationError)
    const queued = client.publishPost({ content: 'queued' })
    const closing = client.close()
    expect(client.close()).toBe(closing)
    await expect(queued).rejects.toMatchObject({
        code: 'QZONE_CANCELLED',
        context: { operation: 'client.close' }
    })
    await expect(client.publishPost({ content: 'late' })).rejects.toMatchObject(
        { context: { operation: 'client.closed' } }
    )
    expect(client.getSessionInfo().accountId).toBe('10001')
    finish(jsonResponse({ data: { fid: 'active' } }))
    await expect(active).resolves.toMatchObject({ outcome: 'verified' })
    await closing
    expect(client.getSessionInfo().accountId).toBeNull()
    expect(calls).toHaveLength(3)
})
