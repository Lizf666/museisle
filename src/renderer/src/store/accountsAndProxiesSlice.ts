/**
 * Renderer store actions for accounts, proxy pools, and proxy slots.
 *
 * Responsibility: invoke IPC CRUD/probing/assignment operations for accounts and proxies and keep store state synchronized
 * Features: multi-platform account CRUD, quarantine, proxy pool management, batch probing
 * Depends on: siteProviders, ipcClient, storeTypes
 */

import { getSiteProviderSpec } from '@shared/siteProviders'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { upsertById, type AppStoreState, type StoreGet, type StoreSet } from './storeTypes'

type AccountActions = Pick<
  AppStoreState,
  | 'refreshAccounts'
  | 'createAccount'
  | 'updateAccount'
  | 'deleteAccount'
  | 'quarantineAccount'
  | 'restoreAccount'
>

type ProxyPoolActions = Pick<
  AppStoreState,
  | 'refreshProxies'
  | 'refreshProxyPools'
  | 'createProxyPool'
  | 'updateProxyPool'
  | 'deleteProxyPool'
  | 'syncProxyPool'
  | 'moveSlotsToPool'
  | 'importProxies'
>

type ProxySlotActions = Pick<
  AppStoreState,
  | 'addProxy'
  | 'removeProxy'
  | 'quarantineProxy'
  | 'unquarantineProxy'
  | 'assignProxy'
  | 'releaseProxy'
  | 'autoAssignProxies'
  | 'probeProxy'
  | 'probeAllProxies'
>

function createAccountActions(set: StoreSet, get: StoreGet): AccountActions {
  return {
    refreshAccounts: async () => {
      const api = getMuseIsleApi()
      if (!api) return
      const [accounts, proxies, rooms] = await Promise.all([
        api.accounts.list(),
        api.proxies.list(),
        api.rooms.list()
      ])
      set({ accounts, proxies, rooms })
    },

    createAccount: async (input) => {
      const api = getMuseIsleApi()
      if (!api) return null
      const created = await api.accounts.create(input)
      await get().refreshAccounts()
      const createdSpec = getSiteProviderSpec(created)
      set((state) => ({
        selectedAccountId: created.id,
        activeRoute: 'muse',
        collapsedProviders: { ...state.collapsedProviders, [createdSpec.id]: false }
      }))
      get().pushToast({
        tone: 'success',
        title: `已创建 ${createdSpec.name} 账号「${created.name}」`,
        detail: !createdSpec.supportsTeamMode
          ? '已启用独立隔离模式（不挂载协作脚本 · 独立代理与指纹）'
          : created.visibility === 'standalone'
            ? '已启用独立不可见隔离模式（不挂载协作脚本）'
            : '已加入协作团队'
      })
      return created
    },

    updateAccount: async (accountId, patch) => {
      const api = getMuseIsleApi()
      if (!api) return null
      const updated = await api.accounts.update(accountId, patch)
      set((state) => ({ accounts: upsertById(state.accounts, updated) }))
      if (
        patch.visibility !== undefined ||
        patch.proxySlotId !== undefined ||
        patch.proxyPoolId !== undefined
      ) {
        await get().refreshAccounts()
      }
      return updated
    },

    deleteAccount: async (accountId) => {
      const api = getMuseIsleApi()
      if (!api) return
      const target = get().accounts.find((a) => a.id === accountId)
      await api.accounts.delete(accountId, { clearPartition: true })
      await get().refreshAccounts()
      set((state) => {
        const nextAccounts = state.accounts.filter((a) => a.id !== accountId)
        const nextSelected =
          state.selectedAccountId === accountId
            ? (nextAccounts[0]?.id ?? null)
            : state.selectedAccountId
        const nextSecondary =
          state.secondaryAccountId === accountId ? null : state.secondaryAccountId
        return {
          accounts: nextAccounts,
          selectedAccountId: nextSelected,
          secondaryAccountId: nextSecondary,
          splitViewEnabled: nextSecondary ? state.splitViewEnabled : false,
          activeRoute: nextSelected ? state.activeRoute : 'orchestrator'
        }
      })
      get().pushToast({
        tone: 'info',
        title: `已删除账号${target ? `「${target.name}」` : ''}`,
        detail: '独立会话分区已清除'
      })
    },

    quarantineAccount: async (accountId, reason) => {
      const api = getMuseIsleApi()
      if (!api) return
      const res = await api.accounts.quarantine(accountId, reason ?? '用户手动标记异常隔离')
      const affectedCount = res.affectedAccountIds?.length ?? 0
      if (affectedCount > 0) {
        const [accounts, proxies] = await Promise.all([api.accounts.list(), api.proxies.list()])
        set({ accounts, proxies })
      } else {
        set((state) => ({
          accounts: upsertById(state.accounts, res.account),
          proxies: res.proxySlot ? upsertById(state.proxies, res.proxySlot) : state.proxies
        }))
      }
      get().pushToast({
        tone: 'warning',
        title: `已冻结并隔离「${res.account.name}」`,
        detail: res.proxySlot
          ? affectedCount > 0
            ? `对应代理槽位已移入隔离池，同代理其余 ${affectedCount} 个账号已解绑并断网保护`
            : '对应代理槽位已移入隔离池，防止连坐复用'
          : '账号视图已断开'
      })
    },

    restoreAccount: async (accountId) => {
      const api = getMuseIsleApi()
      if (!api) return
      const restored = await api.accounts.restore(accountId)
      set((state) => ({ accounts: upsertById(state.accounts, restored) }))
      get().pushToast({ tone: 'success', title: `已恢复账号「${restored.name}」` })
    }
  }
}

function createProxyPoolActions(set: StoreSet, get: StoreGet): ProxyPoolActions {
  return {
    refreshProxies: async () => {
      const api = getMuseIsleApi()
      if (!api) return
      set({ proxies: await api.proxies.list() })
    },

    refreshProxyPools: async () => {
      const api = getMuseIsleApi()
      if (!api) return
      set({ proxyPools: await api.proxies.listPools() })
    },

    createProxyPool: async (input) => {
      const api = getMuseIsleApi()
      if (!api) return null
      const pool = await api.proxies.createPool(input)
      set((state) => ({ proxyPools: upsertById(state.proxyPools, pool) }))
      get().pushToast({ tone: 'success', title: `已新建代理池「${pool.name}」` })
      return pool
    },

    updateProxyPool: async (poolId, patch) => {
      const api = getMuseIsleApi()
      if (!api) return null
      const pool = await api.proxies.updatePool(poolId, patch)
      set((state) => ({ proxyPools: upsertById(state.proxyPools, pool) }))
      get().pushToast({ tone: 'success', title: `已保存代理池「${pool.name}」配置` })
      return pool
    },

    deleteProxyPool: async (poolId, opts) => {
      const api = getMuseIsleApi()
      if (!api) return
      const target = get().proxyPools.find((p) => p.id === poolId)
      const res = await api.proxies.deletePool(poolId, opts)
      const accounts = await api.accounts.list()
      set({ proxyPools: res.pools, proxies: res.items, accounts })
      get().pushToast({
        tone: 'info',
        title: `已删除代理池${target ? `「${target.name}」` : ''}`,
        detail: opts?.deleteSlots ? '池内节点已一并删除' : '池内节点已安全移回默认代理池'
      })
    },

    syncProxyPool: async (poolId, opts) => {
      const api = getMuseIsleApi()
      if (!api) return null
      const res = await api.proxies.syncPool(poolId, opts)
      set({ proxies: res.items, proxyPools: res.pools })
      const parts = [`新增 ${res.added}`, `更新 ${res.updated}`]
      if (res.removed > 0) parts.push(`清理失效 ${res.removed}`)
      if (res.probed !== undefined) {
        parts.push(
          `检测 ${res.probed}（未送中 ${res.cleanCount ?? 0} / 送中 ${res.cnLeakedCount ?? 0}）`
        )
      }
      get().pushToast({
        tone: (res.cnLeakedCount ?? 0) > 0 ? 'warning' : 'success',
        title: `代理池「${res.pool.name}」刷新完成`,
        detail: parts.join(' · ')
      })
      return res
    },

    moveSlotsToPool: async (slotIds, targetPoolId) => {
      const api = getMuseIsleApi()
      if (!api) return
      const items = await api.proxies.moveSlotsToPool(slotIds, targetPoolId)
      set({ proxies: items })
      const targetPool = get().proxyPools.find((p) => p.id === targetPoolId)
      get().pushToast({
        tone: 'success',
        title: `已移动 ${slotIds.length} 个节点到「${targetPool?.name ?? targetPoolId}」`
      })
    },

    importProxies: async (rawText, defaultScheme, poolId, newPoolName) => {
      const api = getMuseIsleApi()
      if (!api) return 0
      const res = await api.proxies.import(rawText, defaultScheme, poolId, newPoolName)
      set({ proxies: res.items, proxyPools: res.pools })
      const targetPool = res.pools.find((p) => p.id === res.poolId)
      get().pushToast({
        tone: 'success',
        title: `成功导入 ${res.added} 条代理到「${targetPool?.name ?? '默认代理池'}」`,
        detail: `所有代理池累计 ${res.total} 个槽位`
      })
      return res.added
    }
  }
}

function createProxySlotActions(set: StoreSet, get: StoreGet): ProxySlotActions {
  return {
    addProxy: async (input) => {
      const api = getMuseIsleApi()
      if (!api) return null
      const slot = await api.proxies.add(input)
      set((state) => ({ proxies: upsertById(state.proxies, slot) }))
      return slot
    },

    removeProxy: async (slotId) => {
      const api = getMuseIsleApi()
      if (!api) return
      const items = await api.proxies.remove(slotId)
      const accounts = await api.accounts.list()
      set({ proxies: items, accounts })
    },

    quarantineProxy: async (slotId, reason) => {
      const api = getMuseIsleApi()
      if (!api) return
      const slot = await api.proxies.quarantine(slotId, reason)
      const accounts = await api.accounts.list()
      set((state) => ({ proxies: upsertById(state.proxies, slot), accounts }))
    },

    unquarantineProxy: async (slotId) => {
      const api = getMuseIsleApi()
      if (!api) return
      const slot = await api.proxies.unquarantine(slotId)
      set((state) => ({ proxies: upsertById(state.proxies, slot) }))
    },

    assignProxy: async (accountId, slotId) => {
      const api = getMuseIsleApi()
      if (!api) return
      const res = await api.proxies.assign(accountId, slotId)
      set((state) => ({
        accounts: upsertById(state.accounts, res.account),
        proxies: upsertById(state.proxies, res.slot)
      }))
    },

    releaseProxy: async (accountId) => {
      const api = getMuseIsleApi()
      if (!api) return
      const acc = await api.proxies.release(accountId)
      const proxies = await api.proxies.list()
      set((state) => ({ accounts: upsertById(state.accounts, acc), proxies }))
    },

    autoAssignProxies: async (poolId) => {
      const api = getMuseIsleApi()
      if (!api) return 0
      const res = await api.proxies.autoAssign(poolId)
      const accounts = await api.accounts.list()
      set({ proxies: res.items, accounts })
      const poolName = poolId ? get().proxyPools.find((p) => p.id === poolId)?.name : undefined
      get().pushToast({
        tone: 'success',
        title: `自动分配完成，共绑定 ${res.assignedCount} 个账号`,
        detail: poolName ? `来源代理池：${poolName}` : undefined
      })
      return res.assignedCount
    },

    probeProxy: async (slotId) => {
      const api = getMuseIsleApi()
      if (!api) return null
      const result = await api.proxies.probe(slotId)
      await get().refreshProxies()
      return result
    },

    probeAllProxies: async (slotIds) => {
      const api = getMuseIsleApi()
      if (!api) return
      const results = await api.proxies.probeAll(slotIds)
      await get().refreshProxies()
      const values = Object.values(results)
      const reachable = values.filter((r) => r.ok).length
      const clean = values.filter((r) => r.ok && r.cnLeakStatus === 'clean').length
      const cnLeaked = values.filter((r) => r.ok && r.cnLeakStatus === 'cn_leaked').length
      const hasCnChecks = values.some((r) => Boolean(r.cnLeakStatus))
      get().pushToast({
        tone: cnLeaked > 0 ? 'warning' : 'success',
        title: `代理池批量探活完成（可用 ${reachable}/${values.length}）`,
        detail: hasCnChecks ? `未送中 ${clean} · 送中(CN) ${cnLeaked}` : undefined
      })
    }
  }
}

export function createAccountsAndProxiesSlice(
  set: StoreSet,
  get: StoreGet
): AccountActions & ProxyPoolActions & ProxySlotActions {
  return {
    ...createAccountActions(set, get),
    ...createProxyPoolActions(set, get),
    ...createProxySlotActions(set, get)
  }
}
