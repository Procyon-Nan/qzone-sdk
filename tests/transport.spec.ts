import { afterEach, expect, it, vi } from 'vitest'
import {
    QzoneAuthError,
    QzoneCancelledError,
    QzonePermissionError,
    QzoneRateLimitError,
    QzoneRequestError,
    type QzoneLogEvent,
    type SessionChangeHandler
} from '../src/index.js'
import {
    activeFeedsEndpoint,
    likePostEndpoints
} from '../src/protocol/endpoints.js'
import { SessionState } from '../src/session/session.js'
import {
    FetchTransport,
    UncertainTransportError
} from '../src/transport/fetch-transport.js'
import { createFakeFetch, type FakeFetchStep } from './support/fake-fetch.js'
import { jsonResponse, textResponse } from './support/fixtures.js'

const read = activeFeedsEndpoint('10001')
const [like] = likePostEndpoints('10002', 'post', true)
const redirect = (location: string) =>
    textResponse('', {
        status: 302,
        headers: { location, 'set-cookie': 'pskey=updated; Path=/' }
    })

function setup(steps: FakeFetchStep[], onSessionChange?: SessionChangeHandler) {
    const { fetch, calls } = createFakeFetch(steps)
    const session = new SessionState(
        { cookies: 'uin=o10001; p_skey=secret', tokens: { '10001': 'token' } },
        onSessionChange
    )
    const events: QzoneLogEvent[] = []
    const transport = new FetchTransport({
        session,
        fetch,
        logger: (event) => events.push(event),
        timeoutMs: 1_000
    })
    return { transport, calls, events, session }
}

afterEach(() => {
    vi.useRealTimers()
})

it('carries the query and updated cookies across QQ redirects', async () => {
    const { transport, calls, session } = setup([
        redirect('/next'),
        redirect('https://mobile.qzone.qq.com/final'),
        jsonResponse({ ok: true })
    ])
    await expect(transport.requestData(read)).resolves.toEqual({ ok: true })
    expect(calls[1]!.headers.get('cookie')).toContain('p_skey=updated')
    const final = new URL(calls[2]!.url)
    expect(final.origin).toBe('https://mobile.qzone.qq.com')
    expect(final.searchParams.get('qzonetoken')).toBe('token')
    expect(final.searchParams.get('g_tk')).toBe(String(session.gtk))
})

it('persists an accepted like redirect exactly once without posting again', async () => {
    const save = vi.fn()
    const { transport, calls } = setup(
        [redirect('https://user.qzone.qq.com/10001')],
        save
    )
    await transport.request(like)
    expect(calls).toHaveLength(1)
    expect(save).toHaveBeenCalledOnce()
})

it.each([
    ['https://example.com/', QzoneRequestError],
    ['https://user@h5.qzone.qq.com/', QzoneRequestError],
    ['http://h5.qzone.qq.com/', QzoneRequestError],
    ['https://ptlogin2.qq.com/login', QzoneAuthError],
    ['https://user.qzone.qq.com/10001', QzoneRequestError]
] as const)(
    'rejects redirect %s before forwarding credentials',
    async (location, ErrorType) => {
        const { transport, calls } = setup([redirect(location)])
        await expect(transport.request(read)).rejects.toBeInstanceOf(ErrorType)
        expect(calls).toHaveLength(1)
    }
)

it.each([
    [401, QzoneAuthError],
    [403, QzonePermissionError],
    [429, QzoneRateLimitError],
    [404, QzoneRequestError]
] as const)('maps HTTP %s without retry', async (status, ErrorType) => {
    const { transport, calls } = setup([textResponse('failed', { status })])
    await expect(transport.request(read)).rejects.toBeInstanceOf(ErrorType)
    expect(calls).toHaveLength(1)
})

it('bounds retries across network and HTTP failures and keeps logs credential-free', async () => {
    vi.useFakeTimers()
    const fail = () => textResponse('private-response', { status: 503 })
    const { transport, calls, events } = setup([
        () => {
            throw new Error('network')
        },
        fail(),
        fail()
    ])
    const result = expect(
        transport.request(read, { query: { key: 'private-query' } })
    ).rejects.toMatchObject({
        code: 'QZONE_REQUEST',
        context: { statusCode: 503 }
    })
    await vi.advanceTimersByTimeAsync(300)
    await result
    expect(calls).toHaveLength(3)
    expect(events.at(-1)).toMatchObject({
        phase: 'request.error',
        retryCount: 2,
        statusCode: 503
    })
    expect(JSON.stringify(events)).not.toMatch(
        /private-|secret|p_skey|token|g_tk/
    )
})

it('stops before a redirect cancelled during persistence', async () => {
    const controller = new AbortController()
    const { transport, calls } = setup([redirect('/next')], () =>
        controller.abort()
    )
    await expect(
        transport.request(read, { signal: controller.signal })
    ).rejects.toBeInstanceOf(QzoneCancelledError)
    expect(calls).toHaveLength(1)
})

it('interrupts a fetch that ignores the caller signal', async () => {
    const controller = new AbortController()
    const { transport, calls } = setup([() => new Promise<Response>(() => {})])
    const pending = transport.request(read, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toBeInstanceOf(QzoneCancelledError)
    expect(calls).toHaveLength(1)
})

it('times out a stalled response body without retrying a write', async () => {
    vi.useFakeTimers()
    const { transport, calls } = setup([
        () => new Response(new ReadableStream())
    ])
    const result = expect(transport.request(like)).rejects.toBeInstanceOf(
        UncertainTransportError
    )
    await vi.advanceTimersByTimeAsync(1000)
    await result
    expect(calls).toHaveLength(1)
})

it('treats a failed save after sending a write as uncertain', async () => {
    const { transport, calls, session } = setup([redirect('/done')], () => {
        throw new Error('storage unavailable')
    })
    await expect(transport.request(like)).rejects.toBeInstanceOf(
        UncertainTransportError
    )
    expect(session.export().cookies.p_skey).toBe('updated')
    expect(calls).toHaveLength(1)
})
