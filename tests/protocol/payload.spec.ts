import { expect, it } from 'vitest'
import { QzoneAuthError, QzoneRequestError } from '../../src/errors.js'
import { parseMutationReceipt } from '../../src/protocol/mutation.js'
import { assertPayloadSuccess } from '../../src/protocol/payload.js'

it('checks nested status before reading a receipt, ignoring deeper business fields', () => {
    expect(() =>
        parseMutationReceipt(
            { code: 0, data: { ret: '-3000' } },
            'comment.create'
        )
    ).toThrow(QzoneAuthError)
    expect(() =>
        assertPayloadSuccess({ err: -1, text: 'skey expired' }, 'feed.active')
    ).toThrow(QzoneAuthError)
    expect(() =>
        assertPayloadSuccess(
            { error: -10005, msg: '未输入内容' },
            'comment.create'
        )
    ).toThrow(QzoneRequestError)
    expect(
        parseMutationReceipt(
            {
                ret: '0',
                data: { data: { code: 1, commentid: 0, message: '已受理' } }
            },
            'comment.create'
        )
    ).toEqual({ id: null, message: '已受理' })
})
