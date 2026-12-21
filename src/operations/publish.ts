import { QzoneValidationError } from '../errors.js'
import { normalizeTextWhitespace } from '../protocol/html.js'
import {
    preparePublishImage,
    snapshotMedia,
    type MediaSnapshot
} from '../protocol/image.js'
import { toPublicPost } from '../protocol/types.js'
import type { SessionState } from '../session/session.js'
import type {
    PostMutationResult,
    PostReference,
    PublishPostOptions,
    QzoneMedia,
    QzonePost
} from '../types.js'
import { mutationStatus, recentWrite } from './verification.js'
import type { FeedOperations } from './feed.js'
import type { PostOperations } from './post.js'
import type { QzoneWriteApi } from './write.js'
import { prepareVideo } from './video-upload.js'

const MAX_PUBLISH_IMAGES = 9
const MAX_UPLOAD_CONCURRENCY = 5

export class PublishOperations {
    constructor(
        private readonly session: SessionState,
        private readonly write: QzoneWriteApi,
        private readonly feeds: FeedOperations,
        private readonly posts: PostOperations
    ) {}

    async publishPost(
        options: NormalizedPublishOptions
    ): Promise<PostMutationResult> {
        const images = await Promise.all(
            options.images.map(preparePublishImage)
        )
        const videos = await Promise.all(options.videos.map(prepareVideo))
        const videoIds: string[] = []
        for (const video of videos) {
            videoIds.push(await this.write.uploadVideo(video, options.signal))
        }
        const photos = await uploadAll(images, (image) =>
            this.write.uploadImage(image, options.signal)
        )
        const sentAt = Date.now()

        const receipt = await this.write.publishPost(
            options.content,
            photos,
            videoIds,
            options.signal
        )
        const reference = receipt?.id
            ? Object.freeze({
                  id: receipt.id,
                  authorId: this.session.accountId
              })
            : undefined
        const post = await this.#verify(reference, options, videoIds, sentAt)
        const status = mutationStatus(receipt, Boolean(post))
        if (post) return Object.freeze({ ...status, post })
        return Object.freeze(reference ? { ...status, reference } : status)
    }

    async #verify(
        reference: PostReference | undefined,
        options: NormalizedPublishOptions,
        videoIds: readonly string[],
        sentAt: number
    ): Promise<QzonePost | null> {
        try {
            const expectedContent = normalizeTextWhitespace(options.content)
            const recent = recentWrite(sentAt)
            const matchesMedia = (media: readonly QzoneMedia[]) => {
                if (media.length !== options.images.length + videoIds.length)
                    return false
                let videos = 0
                for (const item of media) {
                    if (item.kind === 'image') continue
                    if (item.kind !== 'video' || item.id !== videoIds[videos])
                        return false
                    videos++
                }
                return videos === videoIds.length
            }
            let target = reference
            if (!target) {
                const page = await this.feeds.listFeeds({
                    scope: 'self',
                    limit: 20
                })
                const matches = page.items.filter(
                    (post) =>
                        post.authorId === this.session.accountId &&
                        post.content === expectedContent &&
                        (videoIds.length > 0 || matchesMedia(post.media)) &&
                        recent(post.createdAt)
                )
                if (matches.length !== 1) return null
                const match = matches[0]!
                if (!videoIds.length) return match
                target = match
            }
            const post = await this.posts.getPublishedDetail(target)
            return post &&
                post.content === expectedContent &&
                (!post.createdAt || recent(post.createdAt)) &&
                matchesMedia(post.media)
                ? toPublicPost(post)
                : null
        } catch {
            // 详情读取失败时保留发布回执。
            return null
        }
    }
}

interface NormalizedPublishOptions {
    readonly content: string
    readonly images: readonly MediaSnapshot[]
    readonly videos: readonly MediaSnapshot[]
    readonly signal?: AbortSignal
}

export function snapshotPublishOptions(
    options: PublishPostOptions
): NormalizedPublishOptions {
    if (!options || typeof options !== 'object') {
        throw new QzoneValidationError('发布参数必须是对象')
    }
    const { content = '', images = [], videos = [], signal } = options
    if (typeof content !== 'string')
        throw new QzoneValidationError('动态正文必须是字符串')
    if (!Array.isArray(images) || !Array.isArray(videos))
        throw new QzoneValidationError('发布图片和视频必须使用数组')
    if (images.length > MAX_PUBLISH_IMAGES) {
        throw new QzoneValidationError(
            `QQ 空间一次最多只能发布 ${MAX_PUBLISH_IMAGES} 张图片`
        )
    }
    if (!content.trim() && !images.length && !videos.length) {
        throw new QzoneValidationError('动态正文和媒体不能同时为空')
    }
    return {
        content,
        images: Array.from(images, snapshotMedia),
        videos: Array.from(videos, snapshotMedia),
        signal
    }
}

async function uploadAll<T, R>(
    values: readonly T[],
    upload: (value: T) => Promise<R>
): Promise<readonly R[]> {
    const results: R[] = []
    let next = 0
    let failure: { cause: unknown } | undefined
    async function worker() {
        while (next < values.length && !failure) {
            const index = next++
            try {
                results[index] = await upload(values[index]!)
            } catch (cause) {
                failure ??= { cause }
            }
        }
    }
    // 等待已开始的并发上传结束后才能释放写队列。
    const length = Math.min(MAX_UPLOAD_CONCURRENCY, values.length)
    await Promise.all(Array.from({ length }, worker))
    if (failure) throw failure.cause
    return results
}
