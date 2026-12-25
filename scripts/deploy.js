#!/usr/bin/env node
/**
 * OpenList 一键部署脚本（Cloudflare Workers）
 *
 * ⚠️ 前置条件：**必须先在 `wrangler.jsonc` 里启用一个存储绑定**。
 *
 * 仓库自带的 `wrangler.jsonc` 只保留了**注释形态**的绑定模板（`d1_databases` /
 * `kv_namespaces` / `durable_objects` / `r2_buckets` 全部被注释掉），也就是说
 * **默认配置下没有任何存储**。而 `DB_DRIVER=auto` 探测不到绑定时会直接报
 * `NO_STORAGE`，结果是：页面能打开，但除诊断接口外的所有 API 都返回 503。
 *
 * 因此部署前请按下面三步准备好绑定：
 *   1. 建库：`npx wrangler d1 create openlist`（或 `npx wrangler kv namespace create KV`）
 *   2. 把 `wrangler.jsonc` 里对应那段注释取消，并**填入你自己的 id / database_id**
 *      （不要写空字符串，wrangler 会校验失败）
 *   3. 再执行本脚本部署
 *
 * 本脚本不创建任何存储资源，只负责：构建前端 → `wrangler deploy`，
 * 并在未检测到生效绑定时**打印明确警告**（不阻断部署，便于先部署再补绑定）。
 *
 * ── 为什么删掉脚本里的 KV 自动创建逻辑（见文件末注释掉的代码）────────
 * 旧实现调用 `wrangler kv namespace create KV` 手动建了一个 title 为 "KV"
 * 的命名空间，但 wrangler 的预配链路【无法按 title 复用已有命名空间】
 * （KVHandler 未实现 isConnectedToExistingResource），它会再建一个
 * openlist-tsworkers-kv。结果是：
 *   1. 账户里出现两个 KV，手动建的那个成为孤儿资源，从未被绑定使用；
 *   2. 首次部署时二者 title 相同还会直接冲突报错。
 * 详见 Issue #34。故该逻辑已注释保留，仅供参考，请勿启用。
 *
 * 用法：
 *   node scripts/deploy.js                # 自动部署（构建 + deploy）
 *   node scripts/deploy.js --skip-build  跳过前端构建（默认自动构建）
 *   node scripts/deploy.js --help        帮助
 */
import { execSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
const CONFIG_PATH = path.join(ROOT, "wrangler.jsonc")

const args = process.argv.slice(2)
if (args.includes("--help") || args.includes("-h")) {
  console.log(`
OpenList 一键部署脚本（Cloudflare Workers）

  node scripts/deploy.js               自动部署（构建 + wrangler deploy）
  node scripts/deploy.js --skip-build  跳过前端构建（默认自动构建）
  node scripts/deploy.js --help        显示帮助

重要：本脚本【不会】创建任何存储绑定。仓库默认的 wrangler.jsonc 里
d1_databases / kv_namespaces 等都只是注释模板，DB_DRIVER=auto 探测不到绑定
时所有业务 API 会返回 503。请先自行建库并把 id 填进 wrangler.jsonc，再部署：

  1) npx wrangler d1 create openlist          # 或 kv namespace create KV
  2) 取消 wrangler.jsonc 中对应绑定的注释，填入你的 id / database_id
  3) node scripts/deploy.js

部署后可用 `curl https://<你的域名>/api/public/env_check` 确认 storage.driver
不是 none；脚本在检测不到生效绑定时也会给出警告。
`)
  process.exit(0)
}

const skipBuild = args.includes("--skip-build")

function run(cmd, opts = {}) {
  console.log(`\n$ ${cmd}`)
  try {
    return execSync(cmd, {
      cwd: ROOT,
      stdio: opts.silent ? "pipe" : "inherit",
      encoding: "utf8",
      env: { ...process.env },
    })
  } catch (e) {
    if (opts.silent) return e.stdout || ""
    throw e
  }
}

/**
 * 剥掉 JSONC 注释。
 *
 * 必须剥：绑定模板就写在注释里（`// "kv_namespaces": [...]`），直接搜关键字
 * 会把「文档示例」误判成「已声明绑定」，从而给出错误的「一切就绪」结论。
 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
}

/** 会被 wrangler 注入为 c.env 绑定的配置键。 */
const STORAGE_BINDING_KEYS = [
  "d1_databases",
  "kv_namespaces",
  "durable_objects",
  "r2_buckets",
]

/**
 * 检查 wrangler.jsonc 里是否有**生效**（未被注释）的存储绑定。
 *
 * @returns {{ readable: boolean, found: string[] }}
 */
function detectStorageBindings() {
  let src = ""
  try {
    src = readFileSync(CONFIG_PATH, "utf8")
  } catch {
    return { readable: false, found: [] }
  }
  const active = stripComments(src)
  const found = STORAGE_BINDING_KEYS.filter((key) =>
    new RegExp(`"${key}"\\s*:`).test(active),
  )
  return { readable: true, found }
}

/** 未检测到生效绑定时打印「会发生什么 + 怎么修」。 */
function warnNoStorageBinding() {
  console.warn(
    "\n⚠️  [存储绑定] wrangler.jsonc 里没有检测到生效的存储绑定" +
      "（d1_databases / kv_namespaces / durable_objects / r2_buckets 都存在" +
      "于注释里）。",
  )
  console.warn(
    "    仓库默认配置是【无绑定】模板，此时 DB_DRIVER=auto 会探测失败并报 " +
      "NO_STORAGE —— 部署后页面能打开，但除 /api/public/env_check 等诊断接口外" +
      "的所有 API 都会返回 503 STORAGE_CONFIG_ERROR。",
  )
  console.warn(
    "    修复：先建库，再把 id / database_id 填进 wrangler.jsonc 对应绑定后重新部署，例如：",
  )
  console.warn("      npx wrangler d1 create openlist")
  console.warn(
    '      "d1_databases": [{ "binding": "DB", "database_name": "openlist", ' +
      '"database_id": "<你的 database_id>" }]',
  )
  console.warn(
    "    （不要写 \"database_id\": \"\"，wrangler 校验会失败；建库步骤见 README「生产部署」。）",
  )
  console.warn(
    "    本次部署继续执行（也可 --skip-build 前先补绑定）。\n",
  )
}

function main() {
  const bindings = detectStorageBindings()
  if (!bindings.readable) {
    console.warn(
      `\n⚠️  [存储绑定] 读不到 ${CONFIG_PATH}，无法确认是否有存储绑定。` +
        "若 wrangler deploy 使用其它配置文件，请自行确认其中已声明 d1_databases / kv_namespaces。",
    )
  } else if (bindings.found.length === 0) {
    warnNoStorageBinding()
  } else {
    console.log(
      `\n[存储绑定] 检测到生效绑定：${bindings.found.join(", ")}`,
    )
  }

  // 获取前端产物（可选）：从官方前端 OpenList-Frontend 获取构建产物
  if (!skipBuild) {
    console.log("\n[构建] 正在获取官方前端构建产物 ...")
    run("node scripts/fetch-frontend.mjs")
  } else {
    console.log("\n[构建] 跳过前端构建（--skip-build）")
  }

  // 部署：本脚本不创建任何存储资源，绑定必须已写在 wrangler.jsonc 里
  console.log("\n[部署] 正在部署到 Cloudflare Workers ...")
  run("npx wrangler deploy")

  console.log("\n✅ 部署完成！")
  console.log("   验证：访问 https://<你的域名>/api/health 应返回 OpenList")
  console.log("   存储自检：访问 https://<你的域名>/api/public/env_check")
  console.log("             data.storage.driver 不应是 none；issues 应为空")
  console.log("")
  console.log(
    "   注意：存储绑定不会由本脚本或 wrangler 自动创建 —— 若 env_check 显示",
  )
  console.log(
    '   storage.driver = "none"，请在 wrangler.jsonc 里启用 d1_databases（填你自己的',
  )
  console.log(
    "   database_id）或 kv_namespaces 后重新部署。",
  )
}

main()

/* =============================================================================
 * 【已废弃】手动创建 KV namespace 的逻辑（保留备查，请勿启用）
 * =============================================================================
 * 废弃原因见文件头注释：wrangler 预配无法按 title 复用已有命名空间，
 * 手动创建会导致孤儿资源与重复创建冲突（Issue #34）。
 *
 * 另需注意：即便手动建好了 namespace，也必须在 wrangler.jsonc 里**取消注释**
 * kv_namespaces 并填入该 namespace 的 id，否则绑定不会注入到 Worker。
 *
 * import { existsSync } from "node:fs"
 *
 * const KV_TITLE = "KV"
 *
 * // 解析 `wrangler kv namespace list` 的表格输出，返回 { title: id } 映射
 * // 注意：wrangler 4.x 在 Windows 输出 Unicode 竖线 │，其他平台为 |
 * function parseNamespaceList(stdout) {
 *   const map = {}
 *   const re = /[|│]\s*([0-9a-fA-F]{32})\s*[|│]\s*([^|│\n]+?)\s*[|│]/g
 *   let m
 *   while ((m = re.exec(stdout)) !== null) {
 *     map[m[2].trim()] = m[1].trim()
 *   }
 *   return map
 * }
 *
 * // 从 `wrangler kv namespace create` 输出提取 id（剥离 ANSI 颜色码）
 * function parseCreatedId(stdout) {
 *   const clean = String(stdout).replace(/\x1b\[[0-9;]*m/g, "")
 *   const m = clean.match(/id\s*=\s*"([0-9a-fA-F]{32})"/)
 *   return m ? m[1] : null
 * }
 *
 * // 确保 KV namespace 存在（不存在则创建）
 * function ensureKvNamespace() {
 *   let listOut = ""
 *   try {
 *     listOut = run("npx wrangler kv namespace list", { silent: true })
 *   } catch (e) {
 *     console.error(
 *       "\n[错误] 无法查询 KV namespace。请先登录 wrangler：\n" +
 *         "  npx wrangler login\n" +
 *         "或在环境变量中设置 CLOUDFLARE_API_TOKEN（需要 Workers KV 权限）。",
 *     )
 *     process.exit(1)
 *   }
 *   const namespaces = parseNamespaceList(listOut)
 *   const matchedTitle = Object.keys(namespaces).find(
 *     (t) => t === KV_TITLE || t.includes(KV_TITLE),
 *   )
 *   if (matchedTitle) {
 *     console.log(
 *       `[KV] 找到 namespace "${matchedTitle}" (id=${namespaces[matchedTitle]})，` +
 *         `部署时由 wrangler Automatic provisioning 自动绑定`,
 *     )
 *     return
 *   }
 *   console.log(`[KV] 未找到名为 ${KV_TITLE} 的 namespace，正在创建 ...`)
 *   const createOut = run(`npx wrangler kv namespace create ${KV_TITLE}`, {
 *     silent: true,
 *   })
 *   console.log(createOut.trim())
 *   const id = parseCreatedId(createOut)
 *   if (!id) {
 *     console.error("[错误] 无法从创建结果中解析 KV namespace id")
 *     process.exit(1)
 *   }
 *   console.log(
 *     `[KV] 已创建 namespace ${KV_TITLE} (id=${id})。` +
 *       `请在 Cloudflare 控制台把该 namespace 绑定到本 Worker（变量名填 KV）。`,
 *   )
 * }
 * ========================================================================== */
