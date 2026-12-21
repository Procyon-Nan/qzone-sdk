import { expect, it, vi } from 'vitest'
import {
    QzoneClient,
    QzoneValidationError,
    type SessionChangeHandler
} from '../src/index.js'

const session = {
    cookies: { uin: 'o10001', p_skey: 'secret' },
    tokens: { '10001': 'token' },
    updatedAt: '2026-08-12T08:00:00.000Z'
}

it('keeps credentials out of session info and isolates snapshots', () => {
    const input = structuredClone(session)
    const client = new QzoneClient({ session: input })
    input.cookies.p_skey = input.tokens['10001'] = 'changed'
    expect(client.getSessionInfo()).toEqual({
        accountId: '10001',
        authenticated: true,
        gtkSource: 'p_skey',
        updatedAt: session.updatedAt,
        persistencePending: false
    })
    expect(client.exportSession()).toEqual({
        ...session,
        accountId: '10001',
        cookies: { ...session.cookies, p_uin: 'o10001' }
    })
})

it('validates account and time before replacing the bound session', async () => {
    expect(
        () => new QzoneClient({ session: { ...session, accountId: '10002' } })
    ).toThrow(QzoneValidationError)
    const client = new QzoneClient({ session })
    const before = client.exportSession()
    const other = { cookies: 'uin=o10002; p_skey=other' }
    await expect(client.updateSession(other)).rejects.toThrow(
        QzoneValidationError
    )
    await expect(
        client.updateSession({
            cookies: 'uin=o10001; skey=new',
            updatedAt: 'bad'
        })
    ).rejects.toThrow(QzoneValidationError)
    expect(client.exportSession()).toEqual(before)
    client.clearSession()
    expect(() => client.exportSession()).toThrow('当前没有可导出的 Session')
    await expect(client.updateSession(other)).rejects.toThrow(
        QzoneValidationError
    )
    await client.updateSession({ cookies: 'uin=o10001; skey=new' })
    expect(client.getSessionInfo().gtkSource).toBe('skey')
})

it('keeps the update after a failed save and clears pending after recovery', async () => {
    const cause = new Error('storage unavailable')
    const onSessionChange = vi
        .fn<SessionChangeHandler>()
        .mockRejectedValueOnce(cause)
    const client = new QzoneClient({ session, onSessionChange })
    await expect(
        client.updateSession({ cookies: 'uin=o10001; p_skey=updated' })
    ).rejects.toMatchObject({
        code: 'QZONE_REQUEST',
        cause,
        context: { operation: 'session.persist' }
    })
    expect(client.exportSession().cookies.p_skey).toBe('updated')
    expect(client.getSessionInfo().persistencePending).toBe(true)
    await client.updateSession(session)
    expect(client.getSessionInfo().persistencePending).toBe(false)
})

it('serializes persistence using the snapshot of each update', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
        release = resolve
    })
    const persisted: string[] = []
    const client = new QzoneClient({
        session,
        async onSessionChange({ cookies }) {
            persisted.push(cookies.p_skey!)
            await gate
        }
    })
    const first = client.updateSession({ cookies: 'uin=o10001; p_skey=first' })
    const second = client.updateSession({
        cookies: 'uin=o10001; p_skey=second'
    })
    await Promise.resolve()
    expect(persisted).toEqual(['first'])
    release()
    await Promise.all([first, second])
    expect(persisted).toEqual(['first', 'second'])
})
