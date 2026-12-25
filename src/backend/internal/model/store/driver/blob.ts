/**
 * Blob 驱动：EdgeOne Blob Storage / ESA Blob
 * 
 * EdgeOne Blob 使用 SDK 方式（不是 binding）
 * ESA Blob 使用 binding 方式
 */
import type { Driver } from "../types"

/**
 * 判断对象是否具备 Blob binding 的接口形态。
 *
 * 与 KV 同理，必须做接口校验：环境变量可能只是「绑定名」字符串，
 * 而非绑定对象本身；直接当作 binding 使用会得到
 * "xxx.get is not a function"。
 */
function isBlobLike(b: any): boolean {
  if (!b || typeof b !== "object") return false
  // 属性访问可能触发异常 getter，任何异常都视为「不是可用绑定」。
  try {
    // ESA Blob 至少需要读取能力
    if (typeof b.get !== "function") return false
    return typeof b.put === "function" || typeof b.set === "function"
  } catch {
    return false
  }
}

/**
 * 检测 ESA Blob binding（阿里云）。
 *
 * env 与 globalThis 独立检查：env 为真值时不应阻断对 globalThis 的探测。
 */
function getEsaBlobBinding(env?: any): any | null {
  const g = globalThis as any

  const fromEnv = env?.ESA_BLOB
  if (isBlobLike(fromEnv)) return fromEnv

  const fromGlobal = g?.ESA_BLOB
  if (isBlobLike(fromGlobal)) return fromGlobal

  return null
}

/**
 * 是否处于「可能提供 Blob 存储」的平台运行时（腾讯云 EdgeOne / 阿里云 ESA）。
 *
 * ## 为什么需要这道平台门禁
 *
 * `getEdgeOneStore()` 会 `await import("@edgeone/pages-blob")` 再 `getStore()`，
 * 并用 try/catch 兜住异常 —— 也就是说「SDK 能 import 且 `getStore()` 不抛错」
 * 就会被当成「Blob 可用」。而 `@edgeone/pages-blob` 是生产依赖，会被打进
 * Workers 产物，**裸 Cloudflare Workers 上能否抛错并无证据**。一旦它不抛错，
 * `DB_DRIVER=auto` 就会选中 blob 驱动，之后配置读写全部落空（表现为「设置保存
 * 不了、刷新就丢」），比直接 503 更难排查。
 *
 * 判据与 store/backend.ts 的 isServerlessRuntime()、server/proxy_request.ts 的
 * isEdgeOneRuntime() 保持同一套平台特征；不匹配就直接判不可用，**不触发任何
 * SDK import**（也省掉每 isolate 一次的动态 import 探测）。
 */
function isBlobPlatformRuntime(env?: any): boolean {
  const e = env || {}
  const g: any = typeof globalThis !== "undefined" ? (globalThis as any) : {}
  const procEnv: any =
    typeof process !== "undefined" ? (process as any).env || {} : {}
  try {
    // 阿里云 ESA：Blob 绑定即平台特征
    if (e.ESA_BLOB || g.ESA_BLOB || typeof g.ESA !== "undefined") return true
    // 腾讯云 EdgeOne（Node 云函数跑在 SCF 上，平台会注入该变量）
    if (
      e.EDGEONE ||
      e.EO_REGION ||
      e.EDGEONE_BLOB ||
      g.EDGEONE_BLOB ||
      typeof g.EdgeOne !== "undefined" ||
      e.TENCENTCLOUD_SCF_FUNCTIONNAME ||
      procEnv.TENCENTCLOUD_SCF_FUNCTIONNAME ||
      e.__makersContext
    ) {
      return true
    }
  } catch {
    // 探测自身异常不影响结论：按「非 Blob 平台」处理（宁可不用 blob，
    // 也不要误选它导致配置读写全部落空）。
  }
  return false
}

/**
 * EdgeOne Blob Store 的 isolate 级缓存（namespace → store）。
 *
 * 原来每次调用都要 `await import("@edgeone/pages-blob")` + `getStore()`：一次
 * 配置写入会探测多次。这里把**成功**的结果缓存下来（失败不缓存，避免一次瞬时
 * 失败把该 isolate 永久钉在「Blob 不可用」上）。
 */
const edgeOneStores = new Map<string, any>()

/** SDK 探测次数（仅供测试：断言平台门禁命中时**不会**触发 `import()`）。 */
let blobSdkProbeCount = 0

/** 仅供测试：清空 EdgeOne Blob Store 探测缓存与探测计数（模块级状态）。 */
export const __resetBlobStoreCacheForTest = (): void => {
  edgeOneStores.clear()
  blobSdkProbeCount = 0
}

/** 仅供测试：读取 SDK 探测次数。 */
export const __getBlobSdkProbeCountForTest = (): number => blobSdkProbeCount

/**
 * 获取 EdgeOne Blob Store（使用 SDK）
 */
async function getEdgeOneStore(namespace: string = "default"): Promise<any | null> {
  const cached = edgeOneStores.get(namespace)
  if (cached) return cached

  blobSdkProbeCount++
  try {
    const { getStore } = await import("@edgeone/pages-blob")
    const store = getStore(namespace)
    if (store) edgeOneStores.set(namespace, store)
    return store ?? null
  } catch {
    return null
  }
}

export const blobDriver: Driver = {
  name: "blob",

  async isAvailable(env?: any): Promise<boolean> {
    // 平台门禁：非 EdgeOne / ESA 环境直接判不可用，不触发 SDK import。
    if (!isBlobPlatformRuntime(env)) {
      return false
    }

    // 检查 ESA Blob binding
    if (getEsaBlobBinding(env) !== null) {
      return true
    }
    
    // 检查 EdgeOne Blob SDK
    const store = await getEdgeOneStore()
    return store !== null
  },

  async init(env?: any): Promise<void> {
    // Blob 无需初始化
  },

  async get(key: string, env?: any): Promise<string | null> {
    // 优先使用 ESA Blob binding
    const esaBlob = getEsaBlobBinding(env)
    if (esaBlob) {
      try {
        const obj = await esaBlob.get(key)
        if (!obj) return null
        return await obj.text()  // ESA Blob 返回对象，需要 .text()
      } catch (err) {
        console.warn(`[Blob] ESA get key="${key}" failed:`, err)
        return null
      }
    }
    
    // 使用 EdgeOne Blob SDK
    const store = await getEdgeOneStore()
    if (!store) throw new Error("Blob not available")
    
    try {
      // EdgeOne SDK 默认 type="text" 返回字符串
      const v = await store.get(key)
      if (v == null) return null
      return typeof v === "string" ? v : JSON.stringify(v)
    } catch (err) {
      console.warn(`[Blob] EdgeOne get key="${key}" failed:`, err)
      return null
    }
  },

  async put(key: string, value: string, env?: any): Promise<void> {
    // 优先使用 ESA Blob binding
    const esaBlob = getEsaBlobBinding(env)
    if (esaBlob) {
      await esaBlob.put(key, value)
      return
    }
    
    // 使用 EdgeOne Blob SDK（注意：SDK 方法是 set，不是 put）
    const store = await getEdgeOneStore()
    if (!store) throw new Error("Blob not available")
    
    await store.set(key, value)
  },

  async delete(key: string, env?: any): Promise<void> {
    // 优先使用 ESA Blob binding
    const esaBlob = getEsaBlobBinding(env)
    if (esaBlob) {
      await esaBlob.delete(key)
      return
    }
    
    // 使用 EdgeOne Blob SDK
    const store = await getEdgeOneStore()
    if (!store) throw new Error("Blob not available")
    
    await store.delete(key)
  },

  async list(prefix: string, env?: any): Promise<string[]> {
    // 优先使用 ESA Blob binding
    const esaBlob = getEsaBlobBinding(env)
    if (esaBlob) {
      const keys: string[] = []
      let cursor: string | undefined

      do {
        const result = await esaBlob.list({ prefix, cursor })
        keys.push(...(result?.keys || []).map((k: any) => k.name))
        cursor = result?.cursor
      } while (cursor)

      return keys
    }
    
    // 使用 EdgeOne Blob SDK
    const store = await getEdgeOneStore()
    if (!store) throw new Error("Blob not available")
    
    // 文档：list({ prefix, paginate: true }) 自动聚合所有分页，返回 { blobs: [{ key, etag }] }
    const result = await store.list({ prefix, paginate: true })
    return (result?.blobs || []).map((b: any) => b.key)
  },

  async health(env?: any): Promise<any> {
    const esaBlob = getEsaBlobBinding(env)
    // 平台门禁同上：非 EdgeOne / ESA 环境不去 import SDK。
    const edgeOneStore = isBlobPlatformRuntime(env) ? await getEdgeOneStore() : null
    
    if (esaBlob) {
      try {
        await esaBlob.head("__health_check__")
        return {
          driver: "blob",
          platform: "ESA Blob (binding)",
          available: true,
        }
      } catch (err: any) {
        return {
          driver: "blob",
          platform: "ESA Blob (binding)",
          available: false,
          error: err?.message || String(err),
        }
      }
    }
    
    if (edgeOneStore) {
      try {
        // EdgeOne SDK 没有 head 方法，用 get 测试（不存在不报错）
        await edgeOneStore.get("__health_check__")
        return {
          driver: "blob",
          platform: "EdgeOne Blob (SDK)",
          available: true,
        }
      } catch (err: any) {
        return {
          driver: "blob",
          platform: "EdgeOne Blob (SDK)",
          available: false,
          error: err?.message || String(err),
        }
      }
    }
    
    return {
      driver: "blob",
      available: false,
      error: "No Blob storage available",
    }
  },
}
