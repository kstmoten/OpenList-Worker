/**
 * Cloudflare D1 驱动（SQLite）
 * 
 * 环境变量：
 * - DB (Cloudflare D1 binding)
 * - OPENLIST_DB (别名)
 */
import type { Driver } from "../types"
import { buildDdl, KV_SCHEMA_SQLITE } from "../schema"

/**
 * 判断对象是否具备 D1 绑定接口形态。
 *
 * 必须校验：环境变量 `DB` 可能只是「绑定名」字符串，而非绑定对象，
 * 直接使用会得到 "db.prepare is not a function"。
 */
function isD1Like(b: any): boolean {
  if (!b || typeof b !== "object") return false
  try {
    return typeof b.prepare === "function"
  } catch {
    return false
  }
}

/**
 * 获取 D1 绑定。
 *
 * env 与 globalThis 独立检查：env 为真值时不阻断对 globalThis 的探测
 * （EdgeOne Edge Functions 会把绑定注入为全局标识符）。
 */
function getD1(env?: any): any | null {
  const g = typeof globalThis !== "undefined" ? (globalThis as any) : {}

  for (const name of ["DB", "OPENLIST_DB"]) {
    const fromEnv = env?.[name]
    if (isD1Like(fromEnv)) return fromEnv
    const fromGlobal = g?.[name]
    if (isD1Like(fromGlobal)) return fromGlobal
  }

  return null
}

/**
 * 「本 isolate 已建表」标记。
 *
 * 为什么不再用 `WeakMap<db, boolean>`（对象身份为键）：Cloudflare Workers 上
 * `env` 与绑定包装对象可能**每个请求都是新对象**，以对象身份作键的标记会随
 * 请求失效，于是每请求都重跑 9 条 `CREATE TABLE IF NOT EXISTS`（9 次串行 D1
 * 往返，且发生在业务 handler 之前）。DDL 是幂等的、且一个 isolate 只可能面对
 * 同一个 D1 库，因此改用「驱动名 + 值特征」字符串键，isolate 级只建一次表。
 */
const d1SchemaReady = new Set<string>()

/** 仅供测试：复位「已建表」标记，保证用例之间相互隔离。 */
export const __resetD1SchemaForTest = (): void => {
  d1SchemaReady.clear()
}

/**
 * 建表语句（模块级常量）：DDL 只取决于方言与表前缀，与环境无关，
 * 没必要每次调用都重新拼字符串。
 *
 * 条数 = 1（kv 表）+ 1（schema_info）+ 7（列式表）= 9。
 */
const D1_DDL: string[] = [...KV_SCHEMA_SQLITE, ...buildDdl("sqlite")]

/**
 * 「已建表」标记的键。
 *
 * 只取**值**（不取对象身份）：驱动名 + 表前缀。二者决定 DDL 的内容，
 * 同一 isolate 内它们相同 => 面对的是同一个库的同一套表。
 */
function schemaReadyKey(env?: any): string {
  const e = env || {}
  const procEnv: any = typeof process !== "undefined" ? (process as any).env || {} : {}
  return `${String(e.DB_DRIVER ?? procEnv.DB_DRIVER ?? "d1")}:${String(
    e.TABLE_PREFIX ?? procEnv.TABLE_PREFIX ?? "",
  )}`
}

async function ensureSchema(db: any, env?: any): Promise<void> {
  const key = schemaReadyKey(env)
  if (d1SchemaReady.has(key)) return

  // 优先用 `db.batch()` 把 9 条 DDL 合成 **1 次往返**（D1 的 batch 在一次
  // 网络请求里执行整批语句）。DDL 全是 `IF NOT EXISTS`，与逐条 `run()` 语义
  // 等价；批内失败时回退到逐条提交，让错误信息保持原有粒度（逐条报错更易定位）。
  if (typeof db.batch === "function") {
    try {
      await db.batch(D1_DDL.map((ddl) => db.prepare(ddl)))
      d1SchemaReady.add(key)
      return
    } catch {
      // 回退：逐条建表。已成功的语句不会重复生效（IF NOT EXISTS 幂等）。
    }
  }

  // KV 表（map/key 格式）+ 列式表（sql 格式）一并创建
  for (const ddl of D1_DDL) {
    await db.prepare(ddl).run()
  }
  d1SchemaReady.add(key)
}

export const d1Driver: Driver = {
  name: "d1",

  async isAvailable(env?: any): Promise<boolean> {
    return getD1(env) != null
  },

  async init(env?: any): Promise<void> {
    const db = getD1(env)
    if (db) await ensureSchema(db)
  },

  async get(key: string, env?: any): Promise<string | null> {
    const db = getD1(env)
    if (!db) throw new Error("D1 binding not found")

    await ensureSchema(db, env)
    const result = await db
      .prepare("SELECT value FROM kv WHERE key = ?")
      .bind(key)
      .first()
    return result?.value || null
  },

  async put(key: string, value: string, env?: any): Promise<void> {
    const db = getD1(env)
    if (!db) throw new Error("D1 binding not found")

    await ensureSchema(db, env)
    await db
      .prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)")
      .bind(key, value)
      .run()
  },

  async delete(key: string, env?: any): Promise<void> {
    const db = getD1(env)
    if (!db) throw new Error("D1 binding not found")

    await ensureSchema(db, env)
    await db.prepare("DELETE FROM kv WHERE key = ?").bind(key).run()
  },

  async list(prefix: string, env?: any): Promise<string[]> {
    const db = getD1(env)
    if (!db) throw new Error("D1 binding not found")

    await ensureSchema(db, env)
    const result = await db
      .prepare("SELECT key FROM kv WHERE key LIKE ? ORDER BY key")
      .bind(`${prefix}%`)
      .all()
    return (result.results || []).map((r: any) => r.key)
  },

  async query(sql: string, params: any[], env?: any): Promise<any[]> {
    const db = getD1(env)
    if (!db) throw new Error("D1 binding not found")

    await ensureSchema(db, env)
    const stmt = db.prepare(sql)
    const result = await stmt.bind(...params).all()
    return result.results || []
  },

  async execute(sql: string, params: any[], env?: any): Promise<void> {
    const db = getD1(env)
    if (!db) throw new Error("D1 binding not found")

    await ensureSchema(db, env)
    const stmt = db.prepare(sql)
    await stmt.bind(...params).run()
  },

  async batch(
    statements: Array<{ sql: string; params: any[] }>,
    env?: any
  ): Promise<void> {
    const db = getD1(env)
    if (!db) throw new Error("D1 binding not found")

    await ensureSchema(db, env)

    // D1 batch 单次语句数上限约 100，必须分批提交。
    //
    // 语义边界（重要，不要误以为这里提供整体事务）：**片内原子，跨片不原子**。
    // D1 没有跨 batch 调用的事务，因此语句数 >100 时，后续片失败**不会**回滚
    // 已提交的片。要让整体操作可恢复，依赖两点：
    //   ① 上层 format/sql 生成的是幂等 UPSERT + 末位删除残留行（小表用
    //     DELETE NOT IN，大表按差集分片 DELETE IN），整体重跑可收敛；
    //   ② 这里对**单片的瞬时失败**做有限重试，避免一次网络抖动就留下半成品。
    // 重试仍失败时，错误信息带上「已提交片数」，供调用方判断是否需要整体重跑。
    const BATCH = 100
    const MAX_RETRY = 2

    // 单条语句的绑定参数上限同样是 100（D1 limits: Maximum bound parameters
    // per query）。超限时 SQLite 只回 "too many SQL variables at offset N"，
    // 无法定位到具体语句（issue #180 的排查成本就来自这里），因此提前拦下。
    statements.forEach((s, idx) => {
      if (s.params.length > BATCH) {
        throw new Error(
          `D1 statement #${idx + 1} binds ${s.params.length} parameters, over the ` +
            `platform limit of ${BATCH} per query; split it into multiple statements. ` +
            `SQL: ${s.sql.slice(0, 160)}`,
        )
      }
    })

    const stmts = statements.map((s) => db.prepare(s.sql).bind(...s.params))

    let committed = 0
    for (let i = 0; i < stmts.length; i += BATCH) {
      const chunk = stmts.slice(i, i + BATCH)
      let lastErr: any = null
      for (let attempt = 0; attempt <= MAX_RETRY; attempt++) {
        try {
          await db.batch(chunk)
          lastErr = null
          break
        } catch (err) {
          lastErr = err
          if (attempt < MAX_RETRY) {
            await new Promise((r) => setTimeout(r, 50 * (attempt + 1)))
          }
        }
      }
      if (lastErr) {
        throw new Error(
          `D1 batch failed at chunk ${Math.floor(i / BATCH) + 1} ` +
            `(statements ${i}-${i + chunk.length - 1} of ${stmts.length}); ` +
            `${committed} statement(s) were already committed by earlier chunks and ` +
            `D1 cannot roll them back across batches. The save is idempotent, so ` +
            `retrying the whole operation converges. Cause: ${lastErr?.message || lastErr}`,
        )
      }
      committed += chunk.length
    }
  },

  async health(env?: any): Promise<any> {
    const db = getD1(env)
    if (!db) {
      return {
        configured: false,
        connected: false,
        platform: "Cloudflare D1",
        mode: "d1",
        error: "D1 binding not found (expected env.DB or env.OPENLIST_DB)",
      }
    }

    try {
      await db.prepare("SELECT 1").first()
      return {
        configured: true,
        connected: true,
        platform: "Cloudflare D1",
        mode: "d1",
      }
    } catch (err: any) {
      return {
        configured: true,
        connected: false,
        platform: "Cloudflare D1",
        mode: "d1",
        error: err?.message || String(err),
      }
    }
  },
}
