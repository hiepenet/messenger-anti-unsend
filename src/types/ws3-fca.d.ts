import type { Readable } from 'node:stream';

export interface Ws3FcaLoginOptions {
  online?: boolean;
  selfListen?: boolean;
  listenEvents?: boolean;
  updatePresence?: boolean;
  forceLogin?: boolean;
  autoMarkDelivery?: boolean;
  autoMarkRead?: boolean;
  listenTyping?: boolean;
  proxy?: string;
  autoReconnect?: boolean;
  userAgent?: string;
  emitReady?: boolean;
  randomUserAgent?: boolean;
  bypassRegion?: string;
  logging?: boolean;
}

export interface Ws3FcaCookie {
  key?: string;
  name?: string;
  value: string;
  domain?: string;
  path?: string;
  hostOnly?: boolean;
  creation?: string | Date;
  lastAccessed?: string | Date;
}

export interface Ws3FcaUserInfo {
  id?: string;
  userID?: string;
  name?: string;
}

export interface Ws3FcaThreadInfo {
  threadID?: string;
  name?: string;
  threadName?: string;
  isGroup?: boolean;
  imageSrc?: string | null;
  userInfo?: Ws3FcaUserInfo[];
}

export interface Ws3FcaRawAttachment {
  type?: string;
  ID?: string;
  id?: string;
  fbid?: string;
  stickerID?: string;
  url?: string | null;
  playableUrl?: string | null;
  largePreviewUrl?: string | null;
  previewUrl?: string | null;
  animatedGifUrl?: string | null;
  facebookUrl?: string | null;
  thumbnailUrl?: string | null;
  filename?: string | null;
  fullFileName?: string | null;
  name?: string | null;
  fileSize?: number | string | null;
  mimeType?: string | null;
  title?: string | null;
  description?: string | null;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  isUnrecognized?: boolean;
  error?: unknown;
}

export interface Ws3FcaRawEvent {
  type?: string;
  threadID?: string;
  messageID?: string;
  senderID?: string;
  body?: string;
  mentions?: Record<string, string>;
  attachments?: Ws3FcaRawAttachment[];
  timestamp?: string | number;
  deletionTimestamp?: string | number;
}

export type Ws3FcaListenHandle =
  | { stop?: () => void; end?: () => void }
  | (() => void);

export interface Ws3FcaSendMessagePayload {
  body?: string;
  sticker?: string;
  attachment?: Readable[];
}

export interface Ws3FcaSendMessageResult {
  threadID?: string;
  messageID?: string;
  messageId?: string;
  timestamp?: number | string;
}

export interface Ws3FcaHttpResponse {
  statusCode?: number;
  body?: unknown;
}

export interface Ws3FcaDefaultFuncs {
  post(
    url: string,
    jar: unknown,
    form: Record<string, unknown>,
    ctx?: unknown,
    customHeader?: Record<string, unknown>
  ): Promise<Ws3FcaHttpResponse>;
  postFormData(
    url: string,
    jar: unknown,
    form: Record<string, unknown>,
    qs?: Record<string, unknown>,
    ctx?: unknown
  ): Promise<Ws3FcaHttpResponse>;
}

export interface Ws3FcaContext {
  userID?: string;
  clientID?: string;
  jar?: unknown;
  globalOptions?: { pageID?: string; [key: string]: unknown };
  fb_dtsg?: string;
  jazoest?: string;
  [key: string]: unknown;
}

export interface Ws3FcaApi {
  getCurrentUserID(): string;
  getAppState(): Ws3FcaCookie[];
  getUserInfo(
    ids: string | string[],
    usePayloadOrCb?:
      | boolean
      | ((err: unknown, result: Ws3FcaUserInfo[] | Record<string, Ws3FcaUserInfo>) => void),
    callback?: (err: unknown, result: Ws3FcaUserInfo[] | Record<string, Ws3FcaUserInfo>) => void
  ): Promise<Ws3FcaUserInfo[] | Record<string, Ws3FcaUserInfo>>;
  getThreadList(
    limit: number,
    timestamp: number | null,
    tags: string[],
    callback?: (err: unknown, threads: Ws3FcaThreadInfo[]) => void
  ): Promise<Ws3FcaThreadInfo[]>;
  getThreadHistory?(
    threadID: string,
    amount: number,
    timestamp: number | null,
    callback?: (err: unknown, history: Ws3FcaRawEvent[]) => void
  ): Promise<Ws3FcaRawEvent[]>;
  resolvePhotoUrl?(
    photoID: string,
    callback?: (err: unknown, url: string) => void
  ): Promise<string>;
  sendMessage(
    message: string | Ws3FcaSendMessagePayload,
    threadID: string,
    replyToMessage?: string,
    isSingleUser?: boolean
  ): Promise<Ws3FcaSendMessageResult | null>;
  listenMqtt(
    callback: (err: unknown, event: Ws3FcaRawEvent | null) => void
  ): Promise<Ws3FcaListenHandle> | Ws3FcaListenHandle;
  ctx?: Ws3FcaContext;
  defaultFuncs?: Ws3FcaDefaultFuncs;
}

export type Ws3FcaLoginCredentials = {
  appState?: unknown;
  email?: string;
  password?: string;
};

export type Ws3FcaLoginFn = (
  credentials: Ws3FcaLoginCredentials,
  options: Ws3FcaLoginOptions,
  callback: (err: unknown, api?: Ws3FcaApi) => void
) => unknown;

export interface Ws3FcaModule {
  login?: Ws3FcaLoginFn;
  default?: {
    login?: Ws3FcaLoginFn;
  };
}
