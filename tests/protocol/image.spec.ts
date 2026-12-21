import { expect, it } from 'vitest'
import { QzoneValidationError } from '../../src/errors.js'
import { preparePublishImage, snapshotMedia } from '../../src/protocol/image.js'

// 固定的 16 × 17 文件头。BMP 使用负高度，WebP 使用 VP8X 的尺寸减一编码。
it.each([
    ['JPEG', 'ffd8ffc0 0007 08 0011 0010', 1],
    ['PNG', '89504e470d0a1a0a 0000000d 49484452 00000010 00000011', 3],
    ['GIF', '474946383961 1000 1100', 2],
    ['BMP', '424d 00000000000000000000000000000000 10000000 efffffff', 4],
    [
        'WebP',
        '52494646 16000000 57454250 56503858 0a000000 00000000 0f0000 100000',
        1
    ]
] as const)('reads %s from a sliced byte view', async (_, header, qqType) => {
    const data = Buffer.from('00' + header.replaceAll(' ', ''), 'hex').subarray(
        1
    )
    expect(
        await preparePublishImage(snapshotMedia({ data, name: 'image.bin' }))
    ).toMatchObject({ width: 16, height: 17, qqType })
})

it('rejects a truncated header and an undersized image before upload', async () => {
    const header = new TextEncoder().encode('GIF89a')
    for (const data of [
        header.buffer,
        new Blob([header, new Uint8Array([15, 0, 16, 0])])
    ]) {
        await expect(
            preparePublishImage(snapshotMedia({ data, name: 'image.gif' }))
        ).rejects.toBeInstanceOf(QzoneValidationError)
    }
})
