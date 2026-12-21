import { albumTopic, type ProtocolPost } from '../protocol/types.js'
import {
    QzoneParseError,
    QzoneRequestError,
    QzoneValidationError
} from '../errors.js'
import {
    albumCommentWriteEndpoint,
    commentEndpoint,
    deletePostEndpoint,
    imageUploadEndpoint,
    likePostEndpoints,
    publishPostEndpoint
} from '../protocol/endpoints.js'
import type { PreparedPublishImage } from '../protocol/image.js'
import {
    parseMutationReceipt,
    type MutationReceipt
} from '../protocol/payload.js'
import {
    publishMediaForm,
    parseUploadedPhoto,
    type UploadedPhoto
} from '../protocol/publish.js'
import type { SessionState } from '../session/session.js'
import type { CommentReference } from '../types.js'
import {
    FetchTransport,
    UncertainTransportError
} from '../transport/fetch-transport.js'
import { parseResponseData } from '../transport/response.js'
import { isRedirectStatus } from '../transport/redirect.js'
import type {
    TransportEndpoint,
    TransportParameters
} from '../transport/types.js'

import { uploadVideo, type PreparedVideo } from './video-upload.js'

export class QzoneWriteApi {
    constructor(
        private readonly session: SessionState,
        private readonly transport: FetchTransport
    ) {}

    uploadVideo(video: PreparedVideo, signal?: AbortSignal) {
        return uploadVideo(this.transport, this.session, video, signal)
    }

    async uploadImage(
        image: PreparedPublishImage,
        signal?: AbortSignal
    ): Promise<UploadedPhoto> {
        const accountId = this.session.accountId
        const skey = this.session.getCookie('skey')
        const privateSkey = this.session.getCookie('p_skey')
        const payload = await this.transport.requestData(
            imageUploadEndpoint(accountId),
            {
                form: {
                    filename: image.name,
                    uin: accountId,
                    skey: skey ?? privateSkey ?? '',
                    zzpaneluin: accountId,
                    p_uin: accountId,
                    p_skey: privateSkey ?? skey ?? '',
                    qzonetoken: this.session.getToken(accountId) ?? '',
                    uploadtype: 1,
                    albumtype: 7,
                    exttype: 0,
                    refer: 'shuoshuo',
                    output_type: 'json',
                    charset: 'utf-8',
                    output_charset: 'utf-8',
                    upload_hd: 1,
                    hd_width: 2048,
                    hd_height: 10000,
                    hd_quality: 96,
                    backUrls:
                        'http://upbak.photo.qzone.qq.com/cgi-bin/upload/cgi_upload_image,' +
                        'http://119.147.64.75/cgi-bin/upload/cgi_upload_image',
                    url: `https://up.qzone.qq.com/cgi-bin/upload/cgi_upload_image?g_tk=${this.session.gtk}`,
                    base64: 1,
                    picfile: image.data.toString('base64'),
                    qzreferrer: `https://user.qzone.qq.com/${accountId}`
                },
                signal
            }
        )
        return parseUploadedPhoto(payload, image)
    }

    publishPost(
        content: string,
        photos: readonly UploadedPhoto[],
        videoIds: readonly string[],
        signal?: AbortSignal
    ) {
        const accountId = this.session.accountId
        return this.#submit(
            publishPostEndpoint(accountId),
            {
                syn_tweet_verson: 1,
                paramstr: 1,
                who: 1,
                con: content,
                feedversion: 1,
                ver: 1,
                ugc_right: 1,
                to_sign: 0,
                hostuin: accountId,
                code_version: 1,
                ...publishMediaForm(accountId, photos, videoIds),
                issyncweibo: 0,
                format: 'json',
                qzreferrer: `https://user.qzone.qq.com/${accountId}`
            },
            signal
        )
    }

    comment(
        post: ProtocolPost,
        content: string,
        replyTo?: CommentReference,
        signal?: AbortSignal
    ) {
        const form = {
            uin: this.session.accountId,
            hostUin: post.authorId,
            feedsType: 100,
            content,
            inCharset: 'utf-8',
            outCharset: 'utf-8',
            plat: 'qzone',
            source: 'ic',
            ref: 'feeds',
            platformid: 50,
            private: 0,
            richval: '',
            richtype: '',
            ...(replyTo
                ? { commentId: replyTo.id, commentUin: replyTo.authorId }
                : {})
        }
        if (post.action.appId === 4) {
            const target = post.action.albumComments
            if (!target)
                throw new QzoneValidationError('无法确定相册动态的评论主题')
            return this.#submit(
                albumCommentWriteEndpoint(post.authorId, Boolean(replyTo)),
                {
                    ...form,
                    topicId: albumTopic(target),
                    format: 'json',
                    paramstr: 1,
                    isSignIn: '',
                    qzreferrer: `https://user.qzone.qq.com/${post.authorId}`
                },
                signal
            )
        }
        return this.#submit(
            commentEndpoint(post.authorId, post.id, Boolean(replyTo)),
            {
                ...form,
                topicId: `${post.authorId}_${post.id}__1`,
                format: 'fs',
                paramstr: replyTo ? 2 : 1,
                isSignIn: 0,
                appid: post.action.appId,
                busi_param: JSON.stringify(post.action.businessParameters),
                qzreferrer: postReferer(post)
            },
            signal
        )
    }

    async setLike(post: ProtocolPost, liked: boolean, signal?: AbortSignal) {
        const accountId = this.session.accountId
        const form = {
            unikey: post.action.unlikeKey,
            curkey: post.action.currentLikeKey,
            appid: post.action.appId,
            opuin: accountId,
            uin: accountId,
            hostuin: post.authorId,
            fid: post.id,
            from: 1,
            typeid: 0,
            abstime: post.createdAt
                ? Math.floor(Date.parse(post.createdAt) / 1_000)
                : 0,
            active: 0,
            fupdate: 1,
            opr_type: liked ? 'like' : 'unlike',
            format: 'purejson',
            qzreferrer: postReferer(post)
        }
        const [proxy, direct] = likePostEndpoints(post.authorId, post.id, liked)
        try {
            return await this.#submit(proxy, form, signal)
        } catch (error) {
            const status =
                error instanceof QzoneRequestError
                    ? error.context?.statusCode
                    : undefined
            if (status !== 404 && status !== 405) throw error
            return this.#submit(direct, form, signal)
        }
    }

    deletePost(post: ProtocolPost, createdAt: number, signal?: AbortSignal) {
        const accountId = this.session.accountId
        return this.#submit(
            deletePostEndpoint(accountId, post.id),
            {
                uin: accountId,
                topicId: `${accountId}_${post.id}__1`,
                feedsType: 0,
                feedsFlag: 0,
                feedsKey: post.id,
                feedsAppid: post.action.appId,
                feedsTime: createdAt,
                fupdate: 1,
                ref: 'feeds',
                format: 'json',
                qzreferrer: `https://user.qzone.qq.com/${accountId}`
            },
            signal
        )
    }

    async #submit(
        endpoint: TransportEndpoint,
        form: TransportParameters,
        signal?: AbortSignal
    ): Promise<MutationReceipt | undefined> {
        try {
            const response = await this.transport.request(endpoint, {
                form,
                signal
            })
            if (isRedirectStatus(response.status)) return { id: null }
            return parseMutationReceipt(
                parseResponseData(response.text, endpoint.id),
                endpoint.id
            )
        } catch (error) {
            // 仅最终写入可转为无回执并继续只读核验，上传失败仍应立即抛出。
            if (
                error instanceof UncertainTransportError ||
                error instanceof QzoneParseError
            )
                return undefined
            if (error instanceof QzoneRequestError) {
                const status = error.context?.statusCode
                if (
                    status &&
                    ((status >= 300 && status < 400) || status >= 500)
                )
                    return undefined
            }
            throw error
        }
    }
}

function postReferer(post: ProtocolPost): string {
    return `https://user.qzone.qq.com/${post.authorId}/mood/${post.id}`
}
