import { expect, it } from 'vitest'

import { parseMedia } from '../../src/protocol/media.js'

const TARGET = { postId: 'post', authorId: '10' }
const COVER = 'https://m.qpic.cn/cover.jpg'
const CLIP = 'https://example.test/clip.mp4'

it('deduplicates Qzone photo renditions and excludes decoration from markup', () => {
    const small = 'http://photo.store.qq.com/psc?/V50/token/photo-a/m&bo=old'
    const large = 'https://m.qpic.cn/psc?/V50/token/photo-a/b&bo=new'
    expect(
        parseMedia(
            {
                pic: [{ pic_id: small, url3: large, url1: small }],
                html: `<img src="${small}"><img src="http://qlogo.cn/avatar"><img src="https://qzonestyle.gtimg.cn/qzone/em/e178.gif">`
            },
            TARGET
        )
    ).toEqual([{ kind: 'image', url: large }])
})

it('checks both compound post keys and nested authors before descending', () => {
    const pic = [{ url3: COVER }]
    expect(
        parseMedia(
            {
                feed: [
                    {
                        comm: { ugcrightkey: '10_311_post_' },
                        userinfo: { uin: '10' },
                        pic
                    },
                    {
                        fid: 'other',
                        hostuin: '10',
                        pic: [{ url3: COVER + '?other' }]
                    },
                    {
                        fid: 'post',
                        userinfo: { user: { uin: 11 } },
                        pic: [{ url3: COVER + '?wrong-author' }]
                    }
                ]
            },
            TARGET
        )
    ).toEqual([{ kind: 'image', url: COVER }])
})

it('selects one photo per map entry using known sizes, direct URL, then other variants', () => {
    const other = { 42: { url: '' }, 43: { url: COVER + '?other' } }
    const media = parseMedia(
        {
            cell_pic: {
                picdata: {
                    0: {
                        url3: COVER + '?fallback',
                        photourl: [{ url: COVER + '?small' }, { url: COVER }]
                    },
                    1: { url3: COVER + '?original', photourl: other },
                    2: { url3: 'https://qlogo.cn/avatar', photourl: other }
                }
            }
        },
        TARGET
    )
    expect(media.map((m) => m.url)).toEqual([
        COVER,
        COVER + '?original',
        COVER + '?other'
    ])
})

it('keeps each video with its own cover, ignoring additional renditions', () => {
    const videos = parseMedia(
        {
            video: [
                {
                    videourl: CLIP,
                    coverurl: { 0: { url: COVER } },
                    videourls: [{ url: CLIP + '?small' }]
                },
                {
                    videoid: 'other',
                    videourl: '',
                    coverurl: [{ url: COVER + '?other' }],
                    url: COVER
                },
                { video_id: 'split', url3: CLIP + '?split' },
                { video_id: 'split', pic_url: CLIP, url1: COVER + '?split' }
            ]
        },
        TARGET
    )
    expect(videos).toMatchObject([
        { kind: 'video', url: CLIP, previewUrl: COVER },
        { kind: 'video', id: 'other', url: '', previewUrl: COVER + '?other' },
        { kind: 'video', url: CLIP + '?split', previewUrl: COVER + '?split' }
    ])
})

it('upgrades a matching player to a direct URL in place and rejects mismatched player IDs', () => {
    const player = (vid: string, url3: string) => ({
        video_info: { vid, url1: COVER, url3 }
    })
    const videos = parseMedia(
        {
            pic: [
                player('v1', 'https://cache.tv.qq.com/player.swf?v=v1'),
                player('wrong', 'https://cache.tv.qq.com/player.swf?v=v2'),
                player('other', 'https://user.qzone.qq.com/10/qzvideo/v1')
            ],
            video: [
                { video_id: 'v2', url3: CLIP + '?2', url1: COVER + '?2' },
                { video_id: 'v1', url3: CLIP }
            ]
        },
        TARGET
    )
    expect(videos).toMatchObject([
        { kind: 'video', id: 'v1', url: CLIP, previewUrl: COVER },
        { kind: 'video', id: 'v2', url: CLIP + '?2', previewUrl: COVER + '?2' }
    ])
})

it('classifies a mixed container by extension without duplicating its items', () => {
    const media = [
        { url: CLIP, title: '视频' },
        { url: COVER, title: '图片' },
        { url: 'https://example.test/report.pdf' },
        { url: 'https://example.test/song.mp3?source=qzone' }
    ]
    expect(parseMedia({ media }, TARGET)).toMatchObject([
        { kind: 'video', url: CLIP, name: '视频' },
        { kind: 'image', url: COVER },
        { kind: 'file', name: 'report.pdf' },
        { kind: 'audio', name: 'song.mp3' }
    ])
})

it('keeps explicit attachments out of images and distinguishes downloads from previews', () => {
    const media = parseMedia(
        {
            media: [
                { mime_type: 'video/mp4', url: CLIP },
                { is_video: 1, url: CLIP + '?flag' },
                { type: 'audio', play_url: 'https://example.test/voice.mp3' },
                {
                    type: 'file',
                    file_size: 2048,
                    download_url: 'https://example.test/notes.pdf',
                    photourl: [{ url: COVER }]
                }
            ]
        },
        TARGET
    )
    expect(media).toMatchObject([
        { kind: 'video', url: CLIP, mimeType: 'video/mp4' },
        { kind: 'video', url: CLIP + '?flag' },
        { kind: 'audio', name: 'voice.mp3' },
        { kind: 'file', name: 'notes.pdf', size: 2048 }
    ])
})
