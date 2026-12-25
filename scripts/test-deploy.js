// deploy.js / wrangler.jsonc 相关约束的回归测试
//
// 【历史】本文件原先测试 deploy.js 中解析 `wrangler kv namespace list` 表格
// 与 `kv namespace create` 输出的逻辑。该逻辑已废弃（见 deploy.js 末尾的注释块
// 与 Issue #34）：wrangler 的自动预配无法按 title 复用已有命名空间，脚本手动
// 创建只会产生孤儿资源并导致重复创建冲突。
//
// 现在仓库默认**不声明任何绑定**（wrangler.jsonc 只保留注释模板，见 d6ab379），
// deploy.js 也不再包含任何 KV 解析逻辑，改为「检测 wrangler.jsonc 是否有生效
// 绑定，没有就警告」。因此这里锁定三件事，防止有人又把过期的「自动预配」承诺
// 写回去：
//   1. deploy.js 的生效代码不调用 `wrangler kv namespace create`；
//   2. deploy.js 必须保留「缺绑定 → 警告 + 指引」的行为；
//   3. wrangler.jsonc 保持注释模板形态（无生效绑定、无空 database_id）。
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")

const deploySrc = readFileSync(path.join(ROOT, "scripts/deploy.js"), "utf8")
const configSrc = readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8")

// 剥掉注释：文档说明与废弃实现里都会出现这些关键字，必须先排除。
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "") // 块注释（含文件头文档与废弃块）
    .replace(/(^|[^:])\/\/.*$/gm, "$1") // 行注释（避免误伤 http:// 之类）
}

// ── 1. deploy.js 的生效代码不应再主动创建 KV namespace ───────────────
const activeSrc = stripComments(deploySrc)
assert.ok(
  !/wrangler kv namespace create/.test(activeSrc),
  "deploy.js 的生效代码不应调用 `wrangler kv namespace create`（应交给 wrangler 自动预配）",
)
assert.ok(
  !/ensureKvNamespace\s*\(/.test(activeSrc),
  "deploy.js 的生效代码不应调用 ensureKvNamespace()",
)
console.log("✅ deploy.js 未主动创建 KV namespace")

// ── 2. deploy.js 会执行 wrangler deploy ─────────────────────────────
assert.ok(
  /npx wrangler deploy/.test(deploySrc),
  "deploy.js 应调用 `npx wrangler deploy`",
)
console.log("✅ deploy.js 会执行 wrangler deploy")

// ── 3. deploy.js 不应宣称「绑定由 wrangler 自动预配」 ────────────────
// 历史文案（「wrangler.jsonc 已声明 KV 绑定，省略 id 由 wrangler 自动预配」）
// 自 d6ab379 起已失效：仓库改为「不代用户声明绑定」的注释模板。文档与脚本若还
// 这么写，用户会一路部署到「页面能打开但所有 API 503」。因此这里锁定：
// 生效代码里不得再出现「自动预配 / 自动创建/复用」这类承诺。
assert.ok(
  !/自动预配|自动创建\/复用|由 wrangler 自动/.test(activeSrc),
  "deploy.js 不应再声称绑定由 wrangler 自动预配（仓库默认没有任何绑定）",
)
console.log("✅ deploy.js 不再声称自动预配绑定")

// ── 4. deploy.js 必须在缺绑定时给出警告（含修复指引）────────────────
assert.ok(
  /STORAGE_BINDING_KEYS|detectStorageBindings/.test(activeSrc),
  "deploy.js 应检测 wrangler.jsonc 里是否有生效的存储绑定",
)
assert.ok(
  /warnNoStorageBinding/.test(activeSrc),
  "deploy.js 在检测不到绑定时必须打印警告（不阻断部署）",
)
assert.match(
  activeSrc,
  /d1_databases/,
  "警告文案要给出可抄写的 d1_databases 配置指引",
)
console.log("✅ deploy.js 会在缺绑定时给出警告与指引")

// ── 5. wrangler.jsonc 仍是「注释模板」形态（不写空 id）────────────────
// 断言方式：只匹配**行首未被注释**的声明。d6ab379 之后仓库刻意保持无绑定
// （避免用户没建库就 deploy 直接校验失败），因此这里要求未注释区域里不出现
// 任何存储绑定键，同时注释模板必须仍然保留，方便用户照抄。
for (const key of [
  "kv_namespaces",
  "d1_databases",
  "durable_objects",
  "r2_buckets",
]) {
  assert.ok(
    !new RegExp(`^\\s*"${key}"\\s*:`, "m").test(configSrc),
    `wrangler.jsonc 默认不应声明生效的 "${key}"（仓库默认无绑定，需用户自建并填 id）`,
  )
  assert.ok(
    new RegExp(`//[^\\n]*"?${key}"?\\s*:`).test(configSrc),
    `wrangler.jsonc 应保留 "${key}" 的注释模板，供用户取消注释并填 id`,
  )
}
assert.ok(
  !/"database_id"\s*:\s*""/.test(stripComments(configSrc)),
  'wrangler.jsonc 不应出现 "database_id": ""（wrangler 校验会失败）',
)
console.log("✅ wrangler.jsonc 保持注释模板（无生效绑定、无空 database_id）")

console.log("\n✅ 全部通过")
