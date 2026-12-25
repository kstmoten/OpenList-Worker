import assert from "node:assert/strict"
import { test } from "node:test"
import type { Driver } from "./types"
import {
  readDriver,
  readFormat,
  getStoreBackend,
  getStorageBackend,
  getStoreStatus,
  __resetStoreStatusCacheForTest,
} from "./backend"
import { readPersistedSecret, writePersistedSecret } from "./json"
import { mapFormat } from "./format/map"
import { keyFormat } from "./format/key"
import { sqlFormat } from "./format/sql"
import { d1Driver, __resetD1SchemaForTest } from "./driver/d1"
import {
  blobDriver,
  __resetBlobStoreCacheForTest,
  __getBlobSdkProbeCountForTest,
} from "./driver/blob"
import {
  TABLE_NAMES,
  DDL_TABLE_NAMES,
  TABLE_KEY,
  keyOf,
  TABLES,
  TABLE_SQL_NAMES,
  getTablePrefix,
  tableSqlName,
  D1_SCHEMA,
  MYSQL_SCHEMA,
  serializeColumn,
  deserializeColumn,
  rowToEntity,
  entityToRow,
} from "./schema"

/** 基于局部 Map 的内存 KV 驱动（隔离测试）。 */
function createMockKvDriver(): Driver {
  const store = new Map<string, string>()
  return {
    name: "mock-kv",
    isAvailable: async () => true,
    init: async () => {},
    get: async (key) => store.get(key) ?? null,
    put: async (key, value) => {
      store.set(key, value)
    },
    delete: async (key) => {
      store.delete(key)
    },
    list: async (prefix) =>
      [...store.keys()].filter((k) => k.startsWith(prefix)),
    health: async () => ({ connected: true }),
  }
}

/** 基于局部 Map 的简易 SQL 驱动（隔离测试，支持 sqlFormat 用到的 SQL）。 */
function createMockSqlDriver(name = "mock-sql"): Driver {
  // table -> rows (对象数组)
  const tables = new Map<string, any[]>()
  // schema_info: k -> v
  const schemaInfo = new Map<string, string>()

  const ensureTable = (name: string) => {
    if (!tables.has(name)) tables.set(name, [])
    return tables.get(name)!
  }

  return {
    name,
    isAvailable: async () => true,
    init: async () => {},
    get: async () => null,
    put: async () => {},
    delete: async () => {},
    list: async () => [],
    async query(sql: string, params: any[]): Promise<any[]> {
      const trimmed = sql.trim()
      // SELECT v FROM schema_info WHERE k = ?
      if (/^SELECT v FROM schema_info WHERE k = \?/i.test(trimmed)) {
        const k = String(params[0])
        return schemaInfo.has(k) ? [{ v: schemaInfo.get(k) }] : []
      }
      // SELECT `key` AS k FROM `table`（差集删除时读取现有主键）
      const keySel = trimmed.match(/^SELECT `?(\w+)`? AS k FROM `?(\w+)`?/i)
      if (keySel) {
        const [, col, table] = keySel
        return ensureTable(table).map((r: any) => ({ k: r[col] }))
      }
      // SELECT * FROM `table`
      const m = trimmed.match(/^SELECT \* FROM `?(\w+)`?/i)
      if (m) return ensureTable(m[1]).map((r) => ({ ...r }))
      throw new Error(`mock-sql unsupported query: ${sql}`)
    },
    async execute(_sql: string, _params: any[]): Promise<void> {
      // 单条 execute 在测试中不直接调用，保留空实现
    },
    async batch(
      statements: Array<{ sql: string; params: any[] }>,
    ): Promise<void> {
      for (const { sql, params } of statements) {
        const trimmed = sql.trim()
        // 模拟 D1 的单条语句绑定参数上限（limits: 100 per query）。
        // 越过它 D1 只会报 "too many SQL variables at offset N"，
        // 这里直接让测试失败，防止再生成超限语句（issue #180）。
        if (params.length > 100) {
          throw new Error(
            `mock-sql: too many SQL variables (${params.length} > 100): ${trimmed.slice(0, 120)}`,
          )
        }
        // DELETE FROM `table`（整表清空）
        const delAll = trimmed.match(/^DELETE FROM `?(\w+)`?$/i)
        if (delAll) {
          tables.set(delAll[1], [])
          continue
        }
        // DELETE FROM `table` WHERE `key` NOT IN (?, ?, ...)（UPSERT 后清理已删行）
        const delNotIn = trimmed.match(
          /^DELETE FROM `?(\w+)`? WHERE `?(\w+)`? NOT IN \(([^)]*)\)/i,
        )
        if (delNotIn) {
          const [, table, keyCol] = delNotIn
          const keep = new Set(params.map((p) => String(p)))
          const rows = ensureTable(table)
          tables.set(
            table,
            rows.filter((r: any) => keep.has(String(r[keyCol]))),
          )
          continue
        }
        // DELETE FROM `table` WHERE `key` IN (?, ?, ...)（大表差集分片删除）
        const delIn = trimmed.match(
          /^DELETE FROM `?(\w+)`? WHERE `?(\w+)`? IN \(([^)]*)\)/i,
        )
        if (delIn) {
          const [, table, keyCol] = delIn
          const drop = new Set(params.map((p) => String(p)))
          tables.set(
            table,
            ensureTable(table).filter((r: any) => !drop.has(String(r[keyCol]))),
          )
          continue
        }
        // schema_info 的 UPSERT 必须先于通用 INSERT 匹配，否则会被当作数据行。
        // SQLite 方言：INSERT OR REPLACE INTO `schema_info` (`k`, `v`) VALUES (?, ?)
        if (/^INSERT OR REPLACE INTO `?schema_info`?/i.test(trimmed)) {
          schemaInfo.set(String(params[0]), String(params[1]))
          continue
        }
        // MySQL 方言：INSERT INTO `schema_info` (...) VALUES (...) ON DUPLICATE KEY UPDATE ...
        if (
          /^INSERT INTO `?schema_info`?/i.test(trimmed) &&
          /ON DUPLICATE KEY UPDATE/i.test(trimmed)
        ) {
          schemaInfo.set(String(params[0]), String(params[1]))
          continue
        }
        // 数据行 UPSERT（SQLite）：INSERT OR REPLACE INTO `table` (...) VALUES (...)
        const upSqlite = trimmed.match(
          /^INSERT OR REPLACE INTO `?(\w+)`? \(([^)]+)\) VALUES \(([^)]+)\)/i,
        )
        // 数据行 UPSERT（MySQL）：INSERT INTO `table` (...) VALUES (...) ON DUPLICATE KEY UPDATE ...
        const upMysql = trimmed.match(
          /^INSERT INTO `?(\w+)`? \(([^)]+)\) VALUES \(([^)]+)\)/i,
        )
        const ins = upSqlite || upMysql
        if (ins) {
          const table = ins[1]
          const cols = ins[2].split(",").map((c) => c.trim().replace(/`/g, ""))
          const row: any = {}
          cols.forEach((c, i) => {
            row[c] = params[i]
          })
          // UPSERT 语义：按首列（主键）替换同键行
          const pkCol = cols[0]
          const rows = ensureTable(table)
          const idx = rows.findIndex(
            (r: any) => String(r[pkCol]) === String(row[pkCol]),
          )
          if (idx >= 0) rows[idx] = row
          else rows.push(row)
          continue
        }
        throw new Error(`mock-sql unsupported statement: ${sql}`)
      }
    },
    health: async () => ({ connected: true }),
  }
}

const SAMPLE_DB = {
  settings: [{ key: "site_title", value: "OpenList" }],
  storages: [{ id: 1, mount_path: "/x", driver: "local" }],
  users: [
    { id: 1, username: "admin", role: 2, permission: 0, disabled: false },
  ],
  shares: [],
  metas: [{ id: 1, path: "/a", read_users: [1, 2], read_users_sub: false }],
  plugins: [],
}

test("schema: columnar tables match Go backend structure", () => {
  // 往返表 6 张（sshkeys 不参与，避免清空 Go 的 x_ssh_public_keys）
  assert.equal(TABLE_NAMES.length, 6)
  // DDL 表 7 张（含 sshkeys，保持与 Go 共享库的结构一致）
  assert.equal(DDL_TABLE_NAMES.length, 7)
  assert.equal(TABLE_KEY.settings, "key")
  assert.equal(TABLE_KEY.users, "id")
  assert.equal(keyOf("settings", { key: "site_title" }), "site_title")
  assert.equal(keyOf("users", { id: 2 }), "2")

  // 列式表：每个字段独立成列，不再是「data JSON」宽表
  assert.ok(TABLES.users.columns.some((c) => c.name === "username"))
  assert.ok(TABLES.users.columns.some((c) => c.name === "base_path"))
  assert.ok(TABLES.storages.columns.some((c) => c.name === "mount_path"))
  assert.ok(TABLES.metas.columns.some((c) => c.name === "read_users"))
  assert.ok(TABLES.plugins.columns.some((c) => c.name === "script_content"))
  assert.ok(TABLES.sshkeys.columns.some((c) => c.name === "key_str"))
  // 不应再有宽表的 data 列
  assert.ok(!TABLES.users.columns.some((c) => c.name === "data"))
  // DDL 幂等生成（schema_info + 7 张业务表）
  assert.ok(D1_SCHEMA.length >= 8)
  assert.ok(MYSQL_SCHEMA.length >= 8)
})

test("schema: SQL table names align with Go GORM naming", () => {
  // 复数名映射（对齐 Go 的 GORM snake_case + 复数）
  assert.equal(TABLE_SQL_NAMES.settings, "setting_items")
  assert.equal(TABLE_SQL_NAMES.shares, "sharing_dbs")
  assert.equal(TABLE_SQL_NAMES.storages, "storages")
  assert.equal(TABLE_SQL_NAMES.users, "users")
  assert.equal(TABLE_SQL_NAMES.metas, "metas")

  // 表前缀固定 x_（对齐 Go 的默认值）
  assert.equal(getTablePrefix({}), "x_")
  assert.equal(getTablePrefix({ TABLE_PREFIX: "abc_" }), "x_")

  // 完整表名 = 前缀 + 复数名
  assert.equal(tableSqlName("settings", {}), "x_setting_items")
  assert.equal(tableSqlName("shares", {}), "x_sharing_dbs")
  assert.equal(tableSqlName("settings", { TABLE_PREFIX: "abc_" }), "x_setting_items")

  // DDL 里应包含带前缀的复数表名
  assert.ok(D1_SCHEMA.some((d) => d.includes("x_setting_items")))
  assert.ok(D1_SCHEMA.some((d) => d.includes("x_sharing_dbs")))
})

test("schema: column serialization roundtrip", () => {
  const boolCol = { name: "disabled", type: "bool" as const }
  assert.equal(serializeColumn(boolCol, true), 1)
  assert.equal(deserializeColumn(boolCol, 1), true)
  assert.equal(deserializeColumn(boolCol, 0), false)

  const numCol = { name: "id", type: "number" as const }
  assert.equal(deserializeColumn(numCol, "42"), 42)

  const jsonCol = { name: "read_users", type: "json" as const }
  assert.deepEqual(
    deserializeColumn(jsonCol, serializeColumn(jsonCol, [1, 2])),
    [1, 2],
  )

  const entity = { id: 1, username: "admin", read_users: [1, 2] }
  const { columns, values } = entityToRow("users", entity)
  assert.ok(columns.includes("username"))
  const row: any = {}
  columns.forEach((c, i) => (row[c] = values[i]))
  assert.equal(rowToEntity("users", row).username, "admin")
})

test("backend factory: readDriver/readFormat backward compat", () => {
  assert.equal(readDriver({}), "auto")
  assert.equal(readDriver({ DB_DRIVER: "d1" }), "d1")
  assert.equal(readDriver({ DB_DRIVER: "MYSQL" }), "mysql")
  assert.equal(readDriver({ DB_DRIVER: "cfkv" }), "cfkv")
  // DB_DRIVER=json → auto（旧整对象语义）
  assert.equal(readDriver({ DB_DRIVER: "json" }), "auto")

  // 默认格式 map
  assert.equal(readFormat({}), "map")
  assert.equal(readFormat({ DB_FORMAT: "sql" }), "sql")
  assert.equal(readFormat({ DB_FORMAT: "KEY" }), "key")
})

test("backend factory: auto detection falls back to memory", async () => {
  const b = await getStoreBackend({})
  assert.equal(b.name, "memory")
})

test("map format: roundtrip via mock KV driver", async () => {
  const driver = createMockKvDriver()
  assert.equal(await mapFormat.save(SAMPLE_DB, driver), true)
  assert.deepEqual(await mapFormat.load(driver), SAMPLE_DB)
})

test("key format: roundtrip via mock KV driver (per-table keys)", async () => {
  const driver = createMockKvDriver()
  assert.equal(await keyFormat.save(SAMPLE_DB, driver), true)
  assert.deepEqual(await keyFormat.load(driver), SAMPLE_DB)
})

test("key format: load/save issue one global list each (issue #125 quota)", async () => {
  // 回归防护：key 格式有 6 张表，旧实现 load/save 各逐表 list（6 次）。
  // Cloudflare 免费版 list 配额仅 1000 次/天，必须收敛为每次 1 次全局 list。
  const base = createMockKvDriver()
  let listCalls = 0
  const driver: Driver = {
    name: "mock-kv-counting",
    isAvailable: base.isAvailable,
    init: base.init,
    get: base.get,
    put: base.put,
    delete: base.delete,
    list: async (prefix: string) => {
      listCalls += 1
      return await base.list(prefix)
    },
    health: base.health,
  }

  assert.equal(await keyFormat.save(SAMPLE_DB, driver), true)
  assert.equal(listCalls, 1) // save：清空旧数据只 1 次全局 list

  const loaded = await keyFormat.load(driver)
  assert.deepEqual(loaded, SAMPLE_DB)
  assert.equal(listCalls, 2) // load：再 1 次全局 list（行为与逐表一致）
})

test("sql format: roundtrip via mock SQL driver (columnar)", async () => {
  const driver = createMockSqlDriver()
  assert.equal(await sqlFormat.save(SAMPLE_DB, driver), true)
  assert.deepEqual(await sqlFormat.load(driver), SAMPLE_DB)
})

test("sql format: MySQL dialect uses ON DUPLICATE KEY UPDATE (no INSERT OR REPLACE)", async () => {
  // 回归防护：MySQL 不支持 INSERT OR REPLACE，若方言分支失效，
  // mock 驱动会在收到该语句时抛错，从而让本测试失败。
  const driver = createMockSqlDriver("mysql")
  assert.equal(await sqlFormat.save(SAMPLE_DB, driver), true)
  assert.deepEqual(await sqlFormat.load(driver), SAMPLE_DB)
})

test("sql format: 大表不使用超限的 NOT IN，改用差集分片删除（issue #180）", async () => {
  // 回归：默认配置有 114 条 settings，旧实现把它们塞进一条
  // `DELETE ... WHERE key NOT IN (?, ×114)`，撞上 D1 的
  // "Maximum bound parameters per query = 100"，导致
  // /api/public/init/setup 直接 500（too many SQL variables at offset 350）。
  // mock 驱动会在任何语句参数 >100 时抛错，因此旧实现必然失败。
  const driver = createMockSqlDriver()
  const settings = Array.from({ length: 150 }, (_, i) => ({
    key: `s${i}`,
    value: String(i),
  }))

  const big = { ...SAMPLE_DB, settings }
  assert.equal(await sqlFormat.save(big, driver), true)
  assert.deepEqual(await sqlFormat.load(driver), big)

  // 删掉 50 条后再次保存：被移除的行必须真的从表里消失（差集语义不变）
  const shrunk = { ...SAMPLE_DB, settings: settings.slice(0, 100) }
  assert.equal(await sqlFormat.save(shrunk, driver), true)
  assert.deepEqual(await sqlFormat.load(driver), shrunk)
})

test("d1 driver: 单条语句绑定参数 >100 时提前报错（而不是 SQLITE_ERROR）", async () => {
  // 回归辅助：D1 对超限只回 "too many SQL variables at offset N"，
  // 无法定位是哪条语句；驱动层应提前抛出可读错误。
  const db = {
    prepare(_sql: string) {
      const stmt: any = {
        bind() {
          return stmt
        },
        async run() {
          return { success: true }
        },
        async first() {
          return null
        },
        async all() {
          return { results: [] }
        },
      }
      return stmt
    },
    async batch() {
      return []
    },
  }

  // 2 个参数的语句是合法的，应正常提交
  await d1Driver.batch!(
    [{ sql: "DELETE FROM `x` WHERE `k` NOT IN (?, ?)", params: [1, 2] }],
    { DB: db },
  )

  await assert.rejects(
    () =>
      d1Driver.batch!(
        [
          {
            sql: `DELETE FROM \`x\` WHERE \`k\` NOT IN (${Array(101).fill("?").join(", ")})`,
            params: Array(101).fill(1),
          },
        ],
        { DB: db },
      ),
    /over the platform limit of 100 per query/,
  )
})

/**
 * 构造一个最小可用的 D1 绑定桩（只实现 kv 表相关的 prepare 语义）。
 *
 * 用于回归验证：密钥读写必须能走 d1 驱动，而不是只在 KV 绑定存在时才成功。
 */
function createMockD1Binding() {
  const store = new Map<string, string>()
  return {
    /** 暴露底层 Map，便于断言密钥确实落盘（而不是仅存在于内存缓存）。 */
    store,
    prepare(sql: string) {
      let params: any[] = []
      const stmt = {
        bind(...args: any[]) {
          params = args
          return stmt
        },
        async first() {
          if (/SELECT\s+value\s+FROM\s+kv\s+WHERE\s+key\s*=\s*\?/i.test(sql)) {
            return { value: store.get(String(params[0])) ?? null }
          }
          return null
        },
        async all() {
          if (/SELECT\s+key\s+FROM\s+kv\s+WHERE\s+key\s+LIKE\s*\?/i.test(sql)) {
            const prefix = String(params[0]).replace(/%$/, "")
            return {
              results: [...store.keys()]
                .filter((k) => k.startsWith(prefix))
                .map((k) => ({ key: k })),
            }
          }
          return { results: [] }
        },
        async run() {
          if (/INSERT\s+OR\s+REPLACE\s+INTO\s+kv\s*\(key,\s*value\)/i.test(sql)) {
            store.set(String(params[0]), String(params[1]))
          } else if (/DELETE\s+FROM\s+kv\s+WHERE\s+key\s*=\s*\?/i.test(sql)) {
            store.delete(String(params[0]))
          }
          return { success: true }
        },
      }
      return stmt
    },
    async batch(stmts: any[]) {
      for (const s of stmts) await s.run()
      return []
    },
  }
}

test("secret persistence: write/read works with explicit DB_DRIVER=d1", async () => {
  // 回归：此前 readPersistedSecret/writePersistedSecret 只走 getKvBinding，
  // 而 getKvBinding 不识别 D1，导致 DB_DRIVER=d1 时密钥既读不到也写不进，
  // 每次冷启动都会生成新的随机 JWT_SECRET，使多实例签发/验签密钥不一致，
  // 表现为下载与播放报 "sign verify failed"（401）。
  const d1 = createMockD1Binding()
  const env = { DB_DRIVER: "d1", DB_FORMAT: "key", DB: d1 }

  const written = await writePersistedSecret(
    env,
    "openlist_jwt_secret",
    "stable-secret-value-with-enough-length",
  )
  assert.equal(written, true)
  assert.equal(
    d1.store.get("openlist_jwt_secret"),
    "stable-secret-value-with-enough-length",
  )

  // 写进去必须能读回来（修复前该断言会失败）
  assert.equal(
    await readPersistedSecret(env, "openlist_jwt_secret"),
    "stable-secret-value-with-enough-length",
  )

  // 不存在的键返回 null，且不得抛错
  assert.equal(await readPersistedSecret(env, "missing-key"), null)
})

test("secret persistence: degrades gracefully when no backend is available", async () => {
  // 未配置任何存储时：读返回 null、写返回 false，不得抛错。
  const env = { DB_DRIVER: "kv" }
  assert.equal(await readPersistedSecret(env, "openlist_jwt_secret"), null)
  assert.equal(
    await writePersistedSecret(env, "openlist_jwt_secret", "x"),
    false,
  )
})

test("getKvBinding: 同一 env 只解析一次（含 mode=none），重复调用返回同一缓存对象", async () => {
  // 回归：此前只有「成功」的绑定会被缓存，`mode=none` 直接 return，于是每次
  // 调用都会重新探测 env.KV / globalThis.KV、重试 Blob SDK 初始化，并重新打印
  // 一次告警。登录失败计数、注销黑名单、审计日志读写都在这条路径上
  // （serverless 日志被同一行刷屏的来源之一）。
  const { getKvBinding } = await import("./json")
  const env: any = { DB_DRIVER: "auto" }

  const warns: string[] = []
  const origWarn = console.warn
  console.warn = (...args: any[]) => {
    warns.push(String(args[0]))
  }
  try {
    const first = await getKvBinding(env)
    const second = await getKvBinding(env)
    // 关键断言：同一 env 的第二次调用命中缓存（同一对象引用），
    // 因此既不重复探测，也不重复告警。
    assert.equal(second, first, "同一 env 应返回同一缓存对象")
  } finally {
    console.warn = origWarn
  }

  assert.ok(
    warns.filter((w) => w.includes("getKvBinding")).length <= 1,
    "「未探测到 KV 绑定」的告警每个进程最多打印一次",
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// 性能回归：D1 建表 DDL 每个 isolate 只跑一次、且合批成 1 次往返
// ─────────────────────────────────────────────────────────────────────────────

/** 记录所有执行过的 SQL 的 D1 绑定替身。 */
function createCountingD1Binding() {
  const executed: string[] = []
  let batchCalls = 0
  const store = new Map<string, string>()
  const db = {
    executed,
    get batchCalls() {
      return batchCalls
    },
    prepare(sql: string) {
      let params: any[] = []
      const stmt: any = {
        bind(...args: any[]) {
          params = args
          return stmt
        },
        async run() {
          executed.push(sql)
          if (/INSERT\s+OR\s+REPLACE\s+INTO\s+kv/i.test(sql)) {
            store.set(String(params[0]), String(params[1]))
          }
          return { success: true }
        },
        async first() {
          executed.push(sql)
          if (/SELECT\s+value\s+FROM\s+kv/i.test(sql)) {
            return { value: store.get(String(params[0])) ?? null }
          }
          return null
        },
        async all() {
          executed.push(sql)
          return { results: [] }
        },
      }
      return stmt
    },
    async batch(stmts: any[]) {
      batchCalls++
      // D1 的 batch 在**一次往返**里执行整批语句
      for (const s of stmts) await s.run()
      return []
    },
  }
  return db
}

test("d1 driver: 建表 DDL 每个 isolate 只执行一次（换 env 对象也不重跑）", async () => {
  // 回归：此前用 `WeakMap<db, boolean>` 记「已建表」，而 Workers 上 env / 绑定
  // 包装对象可能每请求都是新对象 → 每请求重跑 9 条 DDL（9 次串行 D1 往返）。
  __resetD1SchemaForTest()
  const db = createCountingD1Binding()

  // 两次调用故意传**不同的 env 对象**，模拟「每请求一个新 c.env」。
  await d1Driver.put!("k1", "v1", { DB: db })
  await d1Driver.put!("k2", "v2", { DB: db })

  const ddl = db.executed.filter((sql) => /^\s*CREATE TABLE/i.test(sql))
  assert.equal(ddl.length, 9, "两次写入只应建表一次：kv + schema_info + 7 张列式表")
  assert.equal(
    db.batchCalls,
    1,
    "9 条 DDL 应通过一次 db.batch() 提交（1 次往返，而不是 9 次）",
  )
  // 数据写入本身仍然照常执行（缓存只省 DDL，不影响读写语义）
  assert.equal(db.executed.filter((s) => /INSERT\s+OR\s+REPLACE\s+INTO\s+kv/i.test(s)).length, 2)
})

test("d1 driver: db.batch 不可用时回退到逐条 run（不因缺 batch 而失败）", async () => {
  __resetD1SchemaForTest()
  const executed: string[] = []
  const db = {
    prepare(sql: string) {
      const stmt: any = {
        bind() {
          return stmt
        },
        async run() {
          executed.push(sql)
          return { success: true }
        },
        async first() {
          return null
        },
        async all() {
          return { results: [] }
        },
      }
      return stmt
    },
    // 故意不提供 batch()
  }

  await d1Driver.get!("missing-key", { DB: db })
  const ddl = executed.filter((sql) => /^\s*CREATE TABLE/i.test(sql))
  assert.equal(ddl.length, 9, "无 batch 时应逐条建表（9 条）")
})

test("d1 driver: init() 与读写路径共用同一「已建表」标记（不重复建表）", async () => {
  // 回归：init(env) 此前调用 ensureSchema 时**没传 env**，键与读写路径拼出的键
  // 不一致（`d1:` vs `auto:`），于是同一 isolate 冷启动后会再白跑一轮 9 条 DDL。
  // 现在「已建表」是 isolate 级一位状态（DDL 与环境无关），init 先跑过后读写
  // 路径必须直接命中。
  __resetD1SchemaForTest()
  const db = createCountingD1Binding()
  const env: any = { DB_DRIVER: "auto", DB: db }

  await d1Driver.init!(env)
  assert.equal(db.batchCalls, 1, "init 应合批建表一次")
  await d1Driver.get!("k1", env)
  await d1Driver.put!("k1", "v1", env)
  await d1Driver.get!("k1", env)

  const ddl = db.executed.filter((sql) => /^\s*CREATE TABLE/i.test(sql))
  assert.equal(ddl.length, 9, "init + 多次读写合计只应建表一轮（9 条）")
  assert.equal(db.batchCalls, 1, "建表只应合批提交一次（1 次 D1 往返）")
})

test("d1 driver: db.batch 抛错时回退到逐条 run（不留未建表的半成品状态）", async () => {
  // 合批是性能优化，不是正确性前提：batch 被拒绝（如平台不支持整批 DDL、
  // 瞬时错误）时必须回退到逐条提交，且失败的那次不得把 key 记成「已建表」。
  __resetD1SchemaForTest()
  const executed: string[] = []
  let batchCalls = 0
  const db = {
    prepare(sql: string) {
      const stmt: any = {
        bind() {
          return stmt
        },
        async run() {
          executed.push(sql)
          return { success: true }
        },
        async first() {
          executed.push(sql)
          return null
        },
        async all() {
          executed.push(sql)
          return { results: [] }
        },
      }
      return stmt
    },
    async batch() {
      batchCalls++
      throw new Error("D1_ERROR: batch rejected")
    },
  }

  await d1Driver.put!("k1", "v1", { DB: db })
  assert.equal(batchCalls, 1, "应至少尝试过一次合批")
  const ddl = executed.filter((sql) => /^\s*CREATE TABLE/i.test(sql))
  assert.equal(ddl.length, 9, "合批失败后必须逐条建完全部 9 条 DDL")
  assert.equal(
    executed.filter((sql) => /INSERT\s+OR\s+REPLACE\s+INTO\s+kv/i.test(sql)).length,
    1,
    "建表失败回退不得影响后续数据写入",
  )

  // 回退成功后应记为「已建表」：再次调用不再重复建表。
  await d1Driver.put!("k2", "v2", { DB: db })
  assert.equal(
    executed.filter((sql) => /^\s*CREATE TABLE/i.test(sql)).length,
    9,
    "回退成功后同样应命中「已建表」标记",
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// 性能回归：健康探测结论按 isolate 缓存（TTL 30s），fresh 强制实时
// ─────────────────────────────────────────────────────────────────────────────

test("getStoreStatus: TTL 内复用健康探测结论，fresh=true 强制重探", async () => {
  // 回归：d1 的 health() 是真实 `SELECT 1`；全局中间件在每个 API 请求上串行
  // 前置调用它，等于每请求多一次 D1 往返。
  __resetStoreStatusCacheForTest()

  let probes = 0
  const db = {
    prepare(sql: string) {
      const stmt: any = {
        bind() {
          return stmt
        },
        async first() {
          if (/^SELECT 1$/i.test(sql.trim())) probes++
          return null
        },
        async run() {
          return { success: true }
        },
        async all() {
          return { results: [] }
        },
      }
      return stmt
    },
    async batch() {
      return []
    },
  }
  const env: any = { DB_DRIVER: "d1", DB_FORMAT: "map", DB: db }

  const first = await getStoreStatus(env)
  assert.equal(probes, 1, "首次调用应真实探测一次")
  assert.equal(first.connected, true)

  // 第二个 env 对象（同绑定特征）：驱动解析与健康结论都应命中缓存
  const second = await getStoreStatus({ DB_DRIVER: "d1", DB_FORMAT: "map", DB: db })
  assert.equal(probes, 1, "TTL 内不应再发真实探测（此前每请求 1 次 SELECT 1）")
  assert.equal(second.connected, true)

  // 诊断端点必须能拿到实时结论
  await getStoreStatus(env, { fresh: true })
  assert.equal(probes, 2, "fresh: true 必须强制重新探测")
})

test("getStoreStatus: 故障结论不缓存（每请求如实重探，恢复后立即放行）", async () => {
  // 语义不变量：存储真的坏了必须仍然报错 / 503。缓存只服务「稳态热路径」，
  // 故障路径每次都重新探测，因此恢复是即时的（不会被 30s 缓存里的旧失败拦住）。
  __resetStoreStatusCacheForTest()

  let failing = true
  let probes = 0
  const db = {
    prepare(sql: string) {
      const stmt: any = {
        bind() {
          return stmt
        },
        async first() {
          if (/^SELECT 1$/i.test(sql.trim())) {
            probes++
            if (failing) throw new Error("D1_ERROR: network unreachable")
            return null
          }
          return null
        },
        async run() {
          return { success: true }
        },
        async all() {
          return { results: [] }
        },
      }
      return stmt
    },
    async batch() {
      return []
    },
  }
  const env: any = { DB_DRIVER: "d1", DB_FORMAT: "map", DB: db }

  const bad = await getStoreStatus(env)
  assert.equal(bad.connected, false, "探测失败必须如实报不健康（503 拦截依赖它）")
  assert.match(String(bad.error), /network unreachable/)

  const stillBad = await getStoreStatus(env)
  assert.equal(probes, 2, "故障结论不得被缓存：每个请求都必须如实重探")
  assert.equal(stillBad.connected, false)

  failing = false
  const recovered = await getStoreStatus(env)
  assert.equal(recovered.connected, true, "存储恢复后应立即放行，不被健康缓存拖住")
})

test("backend factory: 缓存键用值指纹，换 env 对象仍命中驱动缓存", async () => {
  // 回归：缓存键曾含 env 对象身份（WeakMap 自增 ID），Workers 上每请求换对象
  // → 每请求重跑驱动探测与 driver.init()（9 条 DDL）。
  __resetStoreStatusCacheForTest()

  const a = await getStorageBackend({
    DB_DRIVER: "d1",
    DB_FORMAT: "map",
    DB: createMockD1Binding(),
  })
  const b = await getStorageBackend({
    DB_DRIVER: "d1",
    DB_FORMAT: "map",
    DB: createMockD1Binding(),
  })
  assert.equal(b.driver, a.driver, "绑定特征相同 ⇒ 应复用同一份驱动缓存")
  assert.equal(b.format, a.format)
})

// ─────────────────────────────────────────────────────────────────────────────
// 性能/安全回归：blob 驱动的平台门禁
// ─────────────────────────────────────────────────────────────────────────────

test("blob driver: 非 EdgeOne/ESA 环境直接判不可用，且不触发 SDK import", async () => {
  // 回归：`isAvailable` 曾无条件 `import("@edgeone/pages-blob")` + `getStore()`，
  // 只要它不抛错，`DB_DRIVER=auto` 就会在裸 Cloudflare Workers 上选中 blob，
  // 随后配置读写全部落空（「设置保存不了、刷新就丢」）。
  __resetBlobStoreCacheForTest()

  assert.equal(
    await blobDriver.isAvailable({}),
    false,
    "没有 ESA_BLOB / EdgeOne 特征的裸环境不得判定 blob 可用",
  )
  assert.equal(
    __getBlobSdkProbeCountForTest(),
    0,
    "平台门禁未命中时不得触发 import(\"@edgeone/pages-blob\")",
  )

  // 真在 ESA 上（有 Blob 绑定）时行为不变：判定可用。
  const esaBlob = {
    get: async () => null,
    put: async () => {},
    delete: async () => {},
    head: async () => null,
    list: async () => ({ keys: [] }),
  }
  assert.equal(await blobDriver.isAvailable({ ESA_BLOB: esaBlob }), true)
})
