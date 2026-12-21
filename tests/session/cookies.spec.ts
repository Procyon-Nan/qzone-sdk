import { describe, expect, it } from 'vitest'

import { QzoneValidationError } from '../../src/index.js'
import {
    mergeCookies,
    parseAccountId,
    parseCookies
} from '../../src/session/cookies.js'

describe('Cookie parsing', () => {
    it('parses headers and JSON, keeping the last nonempty value', () => {
        const cookies = parseCookies(
            'Cookie: invalid; empty=; token=old\nuin=o10001; token=a=b=c'
        )
        expect(Object.fromEntries(cookies)).toEqual({
            token: 'a=b=c',
            uin: 'o10001',
            p_uin: 'o10001'
        })
        expect(parseCookies('{"uin":"o10001"}')).toEqual(
            parseCookies({ uin: 'o10001' })
        )
    })

    it('normalizes aliases and complementary UIN fields', () => {
        const cookies = parseCookies({
            pskey: 'secret',
            gtk: '123',
            p_uin: 'o10001'
        })

        expect(Object.fromEntries(cookies)).toEqual({
            pskey: 'secret',
            p_skey: 'secret',
            gtk: '123',
            g_tk: '123',
            p_uin: 'o10001',
            uin: 'o10001'
        })
    })

    it('keeps explicit canonical fields authoritative over aliases', () => {
        expect(
            parseCookies('pskey=alias; p_skey=canonical').get('p_skey')
        ).toBe('canonical')
        expect(
            parseCookies('p_skey=canonical; pskey=alias').get('p_skey')
        ).toBe('canonical')
    })

    it.each([
        [{ uin: 'o10001' }, '10001'],
        [{ p_uin: 'O10002' }, '10002'],
        [{ ptui_loginuin: '10003' }, '10003'],
        [{ luin: '10004' }, '10004'],
        [{ uin: 'invalid', p_uin: 'o10005' }, '10005']
    ])('finds the account ID from candidate cookies', (input, accountId) => {
        expect(parseAccountId(parseCookies(input))).toBe(accountId)
    })

    it('rejects malformed JSON and non-object JSON', () => {
        expect(() => parseCookies('{bad')).toThrow(QzoneValidationError)
        expect(() => parseCookies('[]')).toThrow('Cookie JSON 必须是对象')
    })

    it('rejects conflicting Cookie account fields', () => {
        expect(() =>
            parseAccountId(parseCookies('uin=o10001; p_uin=o10002'))
        ).toThrow('Cookie 中的账号字段不一致')
    })

    it('replaces and removes canonical Cookie aliases together', () => {
        const cookies = parseCookies('uin=o10001; pskey=old')

        const changed = mergeCookies(cookies, new Map([['p_skey', 'new']]))
        expect(changed.get('p_skey')).toBe('new')
        expect(changed.has('pskey')).toBe(false)
        expect(
            mergeCookies(cookies, new Map([['p_skey', null]])).has('pskey')
        ).toBe(false)
    })
})
