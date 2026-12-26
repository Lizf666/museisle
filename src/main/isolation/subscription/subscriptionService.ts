/**
 * Subscription preview, batch CN-leak ("送中") checking, selective import, and pool sync service.
 *
 * Responsibility: manage ephemeral preview sessions and orchestrate fetch, probe, import, and pool sync
 * Features: subscription import, CN-leak check, one-click proxy pool refresh
 * Depends on: subscriptionFetcher, subscriptionImporter, subscriptionSync, subscriptionParser, AppStore, SecretStore
 */

import { randomUUID } from 'node:crypto'
import type {
  SubscriptionCheckInput,
  SubscriptionCheckResult,
  SubscriptionImportInput,
  SubscriptionImportResult,
  SubscriptionPreviewInput,
  SubscriptionPreviewResult,
  SyncProxyPoolOptions,
  SyncProxyPoolResult
} from '@shared/types'
import type { AppStore } from '../../store/appStore'
import type { SecretStore } from '../../store/secretStore'
import type { ProxyCoreManager } from '../proxyCoreManager'
import {
  fetchSubscriptionText,
  safeHostnameLabel,
  type SubscriptionFetchFallbackResolvers,
  type SubscriptionFetchFn
} from './subscriptionFetcher'
import {
  checkPreviewSessionNodes,
  importSelectedSessionNodes,
  type PreviewSession,
  type SubscriptionStoreDeps
} from './subscriptionImporter'
import {
  isLikelySubscriptionHttpUrl,
  parseSubscriptionContent,
  toNodeSummary
} from './subscriptionParser'
import { syncPoolSubscriptionFlow } from './subscriptionSync'

export type { SubscriptionFetchFallbackResolvers } from './subscriptionFetcher'

const MAX_PREVIEW_SESSIONS = 10
const SESSION_TTL_MS = 30 * 60 * 1_000

export interface SubscriptionServiceOptions {
  appStore: AppStore
  secretStore: SecretStore
  coreManager: ProxyCoreManager
  fetchImpl?: SubscriptionFetchFn
  fallbackResolvers?: SubscriptionFetchFallbackResolvers
}

export class SubscriptionService {
  private readonly deps: SubscriptionStoreDeps
  private readonly fallbackResolvers?: SubscriptionFetchFallbackResolvers
  private readonly sessions = new Map<string, PreviewSession>()

  constructor(opts: SubscriptionServiceOptions) {
    this.deps = {
      appStore: opts.appStore,
      secretStore: opts.secretStore,
      coreManager: opts.coreManager,
      fetchImpl: opts.fetchImpl
    }
    this.fallbackResolvers = opts.fallbackResolvers
  }

  private pruneSessions(): void {
    const now = Date.now()
    for (const [id, sess] of this.sessions.entries()) {
      if (now - sess.createdAt > SESSION_TTL_MS) {
        this.sessions.delete(id)
      }
    }
    while (this.sessions.size >= MAX_PREVIEW_SESSIONS) {
      const oldest = this.sessions.keys().next().value
      if (!oldest) break
      this.sessions.delete(oldest)
    }
  }

  private requireSession(sessionId: string): PreviewSession {
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new Error('订阅预览会话已过期，请重新解析订阅链接或文件')
    }
    return session
  }

  private async fetchText(rawUrl: string, fetchProxyUrl?: string): Promise<string> {
    return fetchSubscriptionText({
      rawUrl,
      fetchProxyUrl,
      isolation: this.deps.appStore.getSettings().isolation,
      fetchImpl: this.deps.fetchImpl,
      fallbackResolvers: this.fallbackResolvers
    })
  }

  private resolvePreviewSource(input: SubscriptionPreviewInput): {
    url: string
    rawContent: string
    sourceLabel?: string
  } {
    let url = input.url?.trim() || ''
    const rawContent = input.rawContent?.trim() || ''
    if (!url && !rawContent) {
      throw new Error('请填写订阅链接、选择本地 YAML/OVPN 文件或粘贴节点内容')
    }
    // Auto-detect a single subscription URL pasted into the raw-text tab and fetch it properly.
    if (!url && !/[\r\n]/.test(rawContent) && isLikelySubscriptionHttpUrl(rawContent)) {
      url = rawContent
    }
    return { url, rawContent, sourceLabel: input.sourceLabel?.trim() || undefined }
  }

  async preview(input: SubscriptionPreviewInput): Promise<SubscriptionPreviewResult> {
    this.pruneSessions()
    const resolved = this.resolvePreviewSource(input)
    const url = resolved.url

    let payloadText = resolved.rawContent
    let sourceLabel = resolved.sourceLabel
    let sourceType: SubscriptionPreviewResult['sourceType'] = 'uri_list'

    if (url) {
      payloadText = await this.fetchText(url, input.fetchProxyUrl)
      sourceLabel = sourceLabel || safeHostnameLabel(url)
      sourceType = 'url'
    }

    const parsed = parseSubscriptionContent(payloadText, { sourceLabel })
    if (!url) sourceType = parsed.sourceType

    const sessionId = `subsess_${randomUUID().slice(0, 12)}`
    const session: PreviewSession = {
      id: sessionId,
      sourceType,
      sourceLabel,
      sourceUrl: url || undefined,
      fetchProxyUrl: input.fetchProxyUrl?.trim() || undefined,
      nodes: parsed.nodes,
      probes: new Map(),
      warnings: parsed.warnings,
      createdAt: Date.now()
    }
    this.sessions.set(sessionId, session)

    const supportedCount = parsed.nodes.filter((n) => n.supported).length
    return {
      sessionId,
      sourceType,
      sourceLabel,
      totalParsed: parsed.nodes.length,
      supportedCount,
      unsupportedCount: parsed.nodes.length - supportedCount,
      nodes: parsed.nodes.map((node) => toNodeSummary(node)),
      warnings: parsed.warnings
    }
  }

  async check(input: SubscriptionCheckInput): Promise<SubscriptionCheckResult> {
    return checkPreviewSessionNodes(this.deps, this.requireSession(input.sessionId), input)
  }

  async importSelected(input: SubscriptionImportInput): Promise<SubscriptionImportResult> {
    return importSelectedSessionNodes(this.deps, this.requireSession(input.sessionId), input)
  }

  async syncPoolSubscription(
    poolId: string,
    opts?: SyncProxyPoolOptions
  ): Promise<SyncProxyPoolResult> {
    return syncPoolSubscriptionFlow({
      deps: this.deps,
      poolId,
      opts,
      fetchText: (url, fetchProxyUrl) => this.fetchText(url, fetchProxyUrl)
    })
  }
}
