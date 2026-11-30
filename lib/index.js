/**
 * dsh-lk-memory — Host half.
 *
 * Owns DSH project memories under `~/.dsh/memory/projects/<slug>/memory/`,
 * injects the index into every conversation, registers model tools to
 * list/read/write/forget memories, and serves the management API.
 *
 * The plugin only reads and writes its DSH-owned directory.
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";

export const name = "dsh-lk-memory";

export const inject = ["workingDirectory", "systemPrompt", "webServer", "tools", "connection"];

/* ------------------------------------------------------------------ *
 * Constants and helpers
 * ------------------------------------------------------------------ */

/** How ordinary (non-required) memories reach the prompt. `index`: index row
 * only, read on demand; `auto`: full body while it fits the budget, newest
 * first; `full`: always the full body. Required rules and the index are
 * injected in full regardless of mode and budget. */
const INJECT_MODES = Object.freeze(["index", "auto", "full"]);

const DEFAULTS = Object.freeze({
  dshHome: "~/.dsh",
  indexName: "MEMORY.md",
  autoInject: true,
  injectMode: "auto",
  injectBytes: 6000,
  sectionOrder: 400,
  enableTools: true,
  enableUi: true,
});

const API_PREFIX = "/dsh-lk-memory/api";
const SECTION_NAME = "dsh-memory:index";
const MAX_BODY_BYTES = 512 * 1024;
/** A single required rule may not exceed this body size: required rules are
 * injected in full every turn, so one oversized rule would crowd out the
 * whole index. Such writes fall back to `advisory` (index row only). */
const MAX_REQUIRED_BODY_BYTES = 4000;
/** Memory file names: same-directory `*.md` only, no traversal. */
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.md$/;
/** Project slug: one path segment under the DSH memory projects root. */
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/;

function expandHome(p) {
  if (typeof p !== "string" || p === "") return p;
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

/** Read at most `bytes` bytes of a file as UTF-8 (trailing partial sequences
 * are decoded as replacement chars, which is fine for frontmatter probing). */
function readFileSyncHead(full, bytes) {
  const fd = openSync(full, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function normalizeConfig(raw) {
  const cfg = { ...DEFAULTS };
  const src = raw && typeof raw === "object" ? raw : {};
  const rawDshHome = typeof src.dshHome === "string" && src.dshHome.trim() !== ""
    ? src.dshHome.trim()
    : DEFAULTS.dshHome;
  cfg.dshHome = expandHome(rawDshHome);
  if (typeof src.indexName === "string" && src.indexName.trim() !== "" && FILE_NAME_RE.test(src.indexName.trim())) {
    cfg.indexName = src.indexName.trim();
  }
  if (typeof src.autoInject === "boolean") cfg.autoInject = src.autoInject;
  if (INJECT_MODES.includes(src.injectMode)) cfg.injectMode = src.injectMode;
  if (Number.isFinite(src.injectBytes)) cfg.injectBytes = Math.min(60000, Math.max(500, Math.round(src.injectBytes)));
  if (Number.isFinite(src.sectionOrder)) cfg.sectionOrder = src.sectionOrder;
  if (typeof src.enableTools === "boolean") cfg.enableTools = src.enableTools;
  if (typeof src.enableUi === "boolean") cfg.enableUi = src.enableUi;
  return cfg;
}

/* ------------------------------------------------------------------ *
 * Slug resolution (FR1 + §3.4 of the requirement doc)
 * ------------------------------------------------------------------ */

/** DSH project slug: `:` → `-`, each run of `\` or `/` → one `-`. */
function dshSlug(p) {
  return String(p).replace(/:/g, "-").replace(/[\\/]+/g, "-");
}

/**
 * Loose slug: fold EVERY separator kind into one `-`, including the `-`
 * produced by DSH itself (`C--Users-pc` double dash), then lowercase.
 */
function looseSlug(s) {
  return String(s).toLowerCase().replace(/[\\/:.-]+/g, "-");
}

function normalizeCwd(cwd) {
  if (typeof cwd !== "string" || cwd.trim() === "") return "";
  return resolve(cwd.trim()).replace(/[\\/]+$/, "");
}

/**
 * Resolve the memory directory for a working directory.
 * 1. exact slug; 2. loose equality over `projects/*`; 3. longest loose
 * prefix (session cwd may sit in a subdirectory of the project root).
 * Returns `{ slug, dir }` or `null` (silent, never throws).
 */
function resolveMemoryDir(projectsRoot, cwd) {
  const normalized = normalizeCwd(cwd);
  if (normalized === "") return null;
  let entries;
  try {
    entries = readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  const exact = dshSlug(normalized);
  const needle = looseSlug(exact);
  let slug = dirs.find((d) => d === exact);
  if (!slug) slug = dirs.find((d) => looseSlug(d) === needle) ?? null;
  if (!slug) {
    let best = null;
    let bestLen = -1;
    for (const d of dirs) {
      const dl = looseSlug(d);
      if (dl.length === 0 || dl.length > needle.length) continue;
      if (!needle.startsWith(dl)) continue;
      // Boundary: the match must end at a separator inside the needle.
      if (needle.length !== dl.length && needle[dl.length] !== "-") continue;
      if (dl.length > bestLen) {
        best = d;
        bestLen = dl.length;
      }
    }
    slug = best;
  }
  if (!slug) return null;
  const dir = join(projectsRoot, slug, "memory");
  try {
    if (!statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  return { slug, dir };
}

/** Best-effort display path decoded from a slug (ambiguous for `-` in names).
 * Accepts both `C--...` and the lowercase `c--...` form DSH itself produces. */
function slugToPath(slug) {
  const m = /^([A-Za-z])--(.+)$/.exec(slug);
  if (!m) return slug;
  return `${m[1].toUpperCase()}:\\${m[2].replace(/-/g, "\\")}`;
}

/* ------------------------------------------------------------------ *
 * Frontmatter / index-row editing
 * ------------------------------------------------------------------ */

function stripQuotes(v) {
  const s = String(v ?? "").trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

/** Minimal YAML frontmatter reader: top-level keys + `metadata.*` nesting. */
function parseFrontmatter(raw) {
  const text = String(raw ?? "");
  const m = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  let section = null;
  for (const line of m[1].split(/\r?\n/)) {
    if (/^\s/.test(line)) {
      const nested = /^\s+([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
      if (nested && section) meta[`${section}.${nested[1]}`] = stripQuotes(nested[2]);
      continue;
    }
    const top = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (top) {
      section = top[1];
      meta[section] = stripQuotes(top[2]);
    }
  }
  return { meta, body: text.slice(m[0].length) };
}

/** Ensure the frontmatter carries a fresh `metadata.modified`. Creates the
 * frontmatter block when absent so every memory has a modified stamp. */
function touchFrontmatterModified(content, iso) {
  const text = String(content ?? "");
  const m = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text);
  if (!m) {
    const body = text.replace(/^\s+/, "");
    return `---\nmetadata:\n  modified: ${iso}\n---\n\n${body}`;
  }
  let block = m[1];
  if (/^\s+modified:\s*.*$/m.test(block)) {
    block = block.replace(/^\s+modified:\s*.*$/m, `  modified: ${iso}`);
  } else if (/^metadata:\s*$/m.test(block)) {
    block = block.replace(/^metadata:\s*$/m, `metadata:\n  modified: ${iso}`);
  } else {
    block += `\nmetadata:\n  modified: ${iso}`;
  }
  return `---\n${block}\n---${m[2]}${text.slice(m[0].length)}`;
}

/** Guard the injection budget: a required rule whose body exceeds
 * MAX_REQUIRED_BODY_BYTES is downgraded to `advisory` (index row only),
 * since its full text would otherwise be injected on every turn. Returns
 * the (possibly rewritten) content and whether a downgrade happened. */
function guardRequiredSize(content) {
  const parsed = parseFrontmatter(content);
  if (!isForcedMemory(parsed.meta)) return { content, downgraded: false };
  if (Buffer.byteLength(parsed.body.trim(), "utf8") <= MAX_REQUIRED_BODY_BYTES) return { content, downgraded: false };
  return { content: setEnforcement(content, "advisory"), downgraded: true };
}

/** Rewrite the `enforcement` frontmatter field, creating the block if absent. */
function setEnforcement(content, value) {
  const text = String(content ?? "");
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text);
  if (!fm) return `---\nmetadata:\n  enforcement: ${value}\n---\n\n${text}`;
  let block = fm[1];
  if (/^\s+enforcement:\s*.*$/m.test(block)) {
    block = block.replace(/^\s+enforcement:\s*.*$/m, `  enforcement: ${value}`);
  } else if (/^metadata:\s*$/m.test(block)) {
    block = block.replace(/^metadata:\s*$/m, `metadata:\n  enforcement: ${value}`);
  } else {
    block += `\nmetadata:\n  enforcement: ${value}`;
  }
  return `---\n${block}\n---${fm[2]}${text.slice(fm[0].length)}`;
}

/** Whether the frontmatter states an enforcement at all (either spelling).
 * An explicit `advisory` is a deliberate demotion and is respected; only a
 * missing field counts as "forgot to declare". */
function declaresEnforcement(meta) {
  return ["metadata.enforcement", "enforcement", "metadata.enforce", "enforce"]
    .some((key) => String(meta[key] ?? "").trim() !== "");
}

/** Prepare a memory file for writing: stamp `metadata.modified`, apply the
 * required-rule size guard, and never let a rewrite silently drop
 * `enforcement: required` — a hard rule is demoted only explicitly (the UI
 * toggle or an `advisory` field) or by exceeding the size guard. Returns
 * the content plus the warnings worth surfacing to the caller. */
function prepareWrite(dir, file, content) {
  let wasRequired = false;
  try {
    wasRequired = isForcedMemory(parseFrontmatter(readFileSync(join(dir, file), "utf8")).meta);
  } catch {
    wasRequired = false;
  }
  const guarded = guardRequiredSize(touchFrontmatterModified(content, new Date().toISOString()));
  let next = guarded.content;
  const warnings = [];
  if (guarded.downgraded) {
    warnings.push(`正文超过强制规则上限 ${MAX_REQUIRED_BODY_BYTES} 字节，已自动降为普通记忆（仅索引行注入）。如需强制，请精简正文后重新设为强制规则。`);
  } else if (wasRequired && !declaresEnforcement(parseFrontmatter(next).meta)) {
    next = setEnforcement(next, "required");
    warnings.push("原记忆是强制规则，本次内容未声明 enforcement，已自动保留 enforcement: required。");
  }
  return { content: next, warnings };
}

function indexRowRegex(file) {
  const esc = String(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^[ \\t]*[-*][ \\t]*\\[[^\\]]*\\]\\((?:\\./)?${esc}\\)[^\\n]*$`, "im");
}

function memoryTitle(file, meta) {
  const fromMeta = String(meta.name ?? "").trim();
  if (fromMeta !== "") return fromMeta;
  return String(file).replace(/\.md$/i, "");
}

/** Index-row summary: the frontmatter description, else the first body line
 * (heading marks stripped, capped at 120 characters) so every row tells the
 * model what the memory is about. */
function memorySummary(meta, body = "") {
  const fromMeta = String(meta.description ?? "").trim();
  if (fromMeta !== "") return fromMeta;
  const firstLine = String(body)
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line !== "") ?? "";
  return firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine;
}

/** A forced memory is a user-declared instruction that must be surfaced in
 * every prompt. Accept both boolean metadata.enforce and the readable
 * metadata.enforcement: required form so existing files remain easy to edit. */
function isForcedMemory(meta) {
  const enforce = String(meta["metadata.enforce"] ?? meta.enforce ?? "").trim().toLowerCase();
  const enforcement = String(meta["metadata.enforcement"] ?? meta.enforcement ?? "").trim().toLowerCase();
  return enforce === "true" || enforce === "1" || enforce === "yes" || enforcement === "required" || enforcement === "mandatory";
}

function upsertIndexRow(indexText, file, title, summary) {
  const row = `- [${title}](${file})${summary ? ` — ${summary}` : ""}`;
  const re = indexRowRegex(file);
  if (re.test(indexText)) return indexText.replace(re, () => row);
  const trimmed = indexText.replace(/\s+$/, "");
  return `${trimmed ? trimmed + "\n" : ""}${row}\n`;
}

function removeIndexRow(indexText, file) {
  const re = indexRowRegex(file);
  return indexText.split(/\r?\n/).filter((line) => !re.test(line)).join("\n");
}

/** Parse `- [title](file.md) …` index rows; tolerant of `./` prefixes. */
const INDEX_ROW_PARSE = /^[ \t]*[-*][ \t]*\[([^\]]*)\]\(([^)\s]+\.md)\)/i;

function parseIndexRows(indexText) {
  const rows = [];
  for (const line of String(indexText ?? "").split(/\r?\n/)) {
    const m = INDEX_ROW_PARSE.exec(line);
    if (m) {
      const file = m[2].replace(/^\.\//, "");
      if (FILE_NAME_RE.test(file)) rows.push({ line, file, title: stripQuotes(m[1]) });
    }
  }
  return rows;
}

/** Drop index rows whose target file no longer exists; collapse blank runs. */
function pruneOrphanRows(indexText, dir) {
  const kept = [];
  for (const line of String(indexText ?? "").split(/\r?\n/)) {
    const m = INDEX_ROW_PARSE.exec(line);
    if (m) {
      const file = m[2].replace(/^\.\//, "");
      if (FILE_NAME_RE.test(file) && !existsSync(join(dir, file))) continue;
    }
    kept.push(line);
  }
  const out = [];
  let blanks = 0;
  for (const line of kept) {
    if (line.trim() === "") {
      blanks += 1;
      if (blanks > 1) continue;
    } else {
      blanks = 0;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** Cheap directory fingerprint for cache keys: directory mtime (covers file
 * add/remove/rename) plus mtime+size of each memory file (covers in-place
 * edits). Still O(n) stats, but avoids reading any file content. */
function dirSignature(dir) {
  try {
    const sig = [`${statSync(dir).mtimeMs}`];
    for (const n of readdirSync(dir).filter((n) => FILE_NAME_RE.test(n)).sort()) {
      try {
        const st = statSync(join(dir, n));
        sig.push(`${n}:${st.mtimeMs}:${st.size}`);
      } catch {
        sig.push(`${n}:err`);
      }
    }
    return sig.join("|");
  } catch {
    return "err";
  }
}

/* ------------------------------------------------------------------ *
 * Memory directory operations (shared by tools and the HTTP API)
 * ------------------------------------------------------------------ */

function assertSafeFileName(cfg, file, { allowIndex = true } = {}) {
  if (typeof file !== "string" || !FILE_NAME_RE.test(file) || basename(file) !== file) {
    throw Object.assign(new Error(`非法的文件名：「${String(file)}」，只允许记忆目录同层级的 *.md 文件`), { code: "bad-file" });
  }
  if (!allowIndex && file === cfg.indexName) {
    throw Object.assign(new Error(`索引文件 ${cfg.indexName} 不允许删除`), { code: "index-protected" });
  }
}

function assertSafeDir(projectsRoot, slug) {
  // SLUG_RE forbids separators and `..`-style traversal, so `join` stays inside projectsRoot.
  if (typeof slug !== "string" || !SLUG_RE.test(slug) || slug.includes("..")) {
    throw Object.assign(new Error("非法的项目 slug"), { code: "bad-slug" });
  }
  const resolved = resolve(join(projectsRoot, slug, "memory"));
  try {
    if (!statSync(resolved).isDirectory()) throw new Error("not a directory");
  } catch {
    throw Object.assign(new Error(`项目「${slug}」没有记忆目录`), { code: "no-memory-dir" });
  }
  return resolved;
}

function listMemoryFiles(cfg, dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const files = [];
  for (const name of names) {
    if (!FILE_NAME_RE.test(name)) continue;
    const full = join(dir, name);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    // Only the frontmatter is needed here: read just the head, not the whole file.
    let raw = "";
    try {
      raw = stat.size <= 4096 ? readFileSync(full, "utf8") : readFileSyncHead(full, 4096);
    } catch {
      /* unreadable file: still listed with empty meta */
    }
    const { meta, body } = parseFrontmatter(raw);
    files.push({
      name,
      forced: isForcedMemory(meta),
      title: memoryTitle(name, meta),
      description: memorySummary(meta, body),
      bytes: stat.size,
      modified: stat.mtime.toISOString(),
      isIndex: name === cfg.indexName,
    });
  }
  files.sort((a, b) => (a.name === cfg.indexName ? -1 : b.name === cfg.indexName ? 1 : b.modified.localeCompare(a.modified)));
  return files;
}

function readIndexText(cfg, dir) {
  try {
    return readFileSync(join(dir, cfg.indexName), "utf8");
  } catch {
    return "";
  }
}

function syncIndexOnWrite(cfg, dir, file, content) {
  if (file === cfg.indexName) return false;
  const { meta, body } = parseFrontmatter(content);
  const indexText = readIndexText(cfg, dir);
  const next = upsertIndexRow(indexText, file, memoryTitle(file, meta), memorySummary(meta, body));
  if (next === indexText) return false;
  writeFileSync(join(dir, cfg.indexName), next, "utf8");
  return true;
}

/** Delete a memory file and drop its index row. When the row removal
 * leaves the index with no memory rows at all, the index file is removed
 * so the next injection goes through the synthesize path (and a stale
 * empty index never shadows it). Returns `{ deleted, indexUpdated }`. */
function deleteMemory(cfg, dir, file) {
  // Defense in depth: callers validate, but the shared helper must never escape `dir`.
  if (basename(file) !== file) {
    throw Object.assign(new Error("路径越界"), { code: "bad-file" });
  }
  const full = join(dir, file);
  let deleted = false;
  try {
    unlinkSync(full);
    deleted = true;
  } catch {
    deleted = false;
  }
  if (!deleted) return { deleted: false, indexUpdated: false };
  const indexText = readIndexText(cfg, dir);
  const next = removeIndexRow(indexText, file);
  if (next === indexText) return { deleted: true, indexUpdated: false };
  // No rows left: drop the index file instead of writing an empty one.
  if (parseIndexRows(next).length === 0 && listMemoryFiles(cfg, dir).filter((f) => !f.isIndex).length === 0) {
    try {
      unlinkSync(join(dir, cfg.indexName));
    } catch {
      /* index already gone */
    }
    return { deleted: true, indexUpdated: true };
  }
  writeFileSync(join(dir, cfg.indexName), next, "utf8");
  return { deleted: true, indexUpdated: true };
}

/* ------------------------------------------------------------------ *
 * Injection text (FR2 + NFR1)
 * ------------------------------------------------------------------ */

/* Injected in this priority order: protocol, required rules in full, the
 * index, then ordinary memories in full. The first three parts are never cut;
 * `injectBytes` bounds only the optional bodies, so the model always sees
 * every hard rule and the complete map of what exists. */
const INJECTION_HEADER = [
  "## DSH 项目记忆",
  "",
  "下面是 DSH 为本项目维护的记忆（按当前会话工作目录定位）。使用协议：",
  "1. 开始任务前先看一遍索引；任务涉及某条只有摘要的记忆时，先用 dsh_memory_read 读取全文，再动手（已附全文的可直接使用）。",
  "2. 「强制规则」是用户明确指定的硬约束，已全文附在下方：每轮都要执行，并在最终答复前自检，除非当前用户明确覆盖且不违反更高优先级指令。",
  "3. 本会话出现值得跨会话记住的信息（重要功能完成、重要技术决策、重要问题结论、用户重要反馈或否决、项目事实变化）时，在交付总结时主动提议写入记忆：有 ask_user_question 工具就用它展示拟写入的标题和摘要并请求确认，否则在最终答复中列出并请用户确认；未经确认不得写入。琐碎细节和一次性任务状态不提议。",
  "",
  "",
].join("\n");

const EMPTY_NOTE = "本项目暂无记忆。\n\n";

const FORCED_HEADER = [
  "## 强制规则（用户明确指定）",
  "",
  "以下规则每轮都要执行，不要当成普通偏好。",
  "",
].join("\n");

const INDEX_HEADER = "## 记忆索引\n\n";
const BODY_HEADER = "## 记忆全文（普通记忆）\n\n";

function forcedEntry(file, body) {
  return `### 强制规则：${file.title}\n\n${body}\n\n`;
}

function bodyEntry(file, body) {
  return `### ${file.title}（${file.name}）\n\n${body}\n\n`;
}

function truncationNotice(budget, omitted) {
  return `\n\n[注：以下记忆超出注入预算（${budget} 字节），仅保留索引行；需要时用 dsh_memory_read 读取：${omitted.join("、")}]\n`;
}

function synthesizeIndex(cfg, dir, files) {
  const rows = files
    .filter((f) => !f.isIndex)
    .map((f) => `- [${f.title}](${f.name})${f.description ? ` — ${f.description}` : ""}`);
  if (rows.length === 0) return "";
  return `${rows.join("\n")}\n\n[注：未找到 ${cfg.indexName}，以上索引由记忆目录内容自动生成。]\n`;
}

/* ------------------------------------------------------------------ *
 * Plugin entry
 * ------------------------------------------------------------------ */

/** Validate a client-supplied config patch; returns the whitelisted updates. */
function normalizeConfigPatch(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const updates = {};
  if (typeof src.autoInject === "boolean") updates.autoInject = src.autoInject;
  if (src.injectMode !== undefined) {
    if (!INJECT_MODES.includes(src.injectMode)) {
      throw Object.assign(new Error(`injectMode 必须是 ${INJECT_MODES.join(" / ")}`), { code: "bad-config" });
    }
    updates.injectMode = src.injectMode;
  }
  if (src.injectBytes !== undefined) {
    const n = Math.round(Number(src.injectBytes));
    if (!Number.isFinite(n)) throw Object.assign(new Error("injectBytes 必须是数字"), { code: "bad-config" });
    updates.injectBytes = Math.min(60000, Math.max(500, n));
  }
  if (src.sectionOrder !== undefined) {
    const n = Number(src.sectionOrder);
    if (!Number.isFinite(n)) throw Object.assign(new Error("sectionOrder 必须是数字"), { code: "bad-config" });
    updates.sectionOrder = n;
  }
  if (typeof src.enableTools === "boolean") updates.enableTools = src.enableTools;
  return updates;
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  const projectsRoot = join(cfg.dshHome, "memory", "projects");
  const entry = ctx.fiber?.entry;
  const configEditor = ctx.get("configEditor");
  const configWritable = Boolean(entry && configEditor && typeof configEditor.edit === "function");

  const log = (...args) => {
    try {
      if (typeof ctx?.logger?.info === "function") ctx.logger.info(`[dsh-lk-memory] ${args.join(" ")}`);
    } catch {
      /* logging must never break the plugin */
    }
  };

  /* Positive resolution cache keyed by cwd (negatives are never cached so a
   * newly created memory directory is picked up on the next assembly).
   * `create: false` only resolves; the prompt section uses it so merely
   * opening a folder in DSH does not litter the store with empty projects. */
  const dirCache = new Map();
  function memoryDirFor(cwd, { create = true } = {}) {
    const key = normalizeCwd(cwd);
    if (key === "") return null;
    const cached = dirCache.get(key);
    if (cached !== undefined) return cached;
    let found = resolveMemoryDir(projectsRoot, key);
    if (found === null && create) {
      // DSH owns the store: initialize this project on first use.
      const slug = dshSlug(key);
      if (SLUG_RE.test(slug)) {
        const dir = join(projectsRoot, slug, "memory");
        try {
          mkdirSync(dir, { recursive: true });
          found = { slug, dir };
        } catch {
          found = null;
        }
      }
    }
    if (found !== null) dirCache.set(key, found);
    return found;
  }

  /** Resolve the memory directory of the agent executing a tool / request. */
  function memoryDirOfAgent(agent, projectSlug) {
    if (typeof projectSlug === "string" && projectSlug.trim() !== "") {
      const dir = assertSafeDir(projectsRoot, projectSlug.trim());
      return { dir, slug: projectSlug.trim() };
    }
    let cwd = "";
    try {
      const session = agent?.session;
      cwd = session ? ctx.workingDirectory.get(session) : ctx.workingDirectory.defaultDirectory;
    } catch {
      cwd = "";
    }
    const found = memoryDirFor(cwd);
    if (!found) {
      throw Object.assign(
        new Error(`当前工作目录「${cwd || "(未知)"}」没有匹配到 DSH 记忆目录（~/.dsh/memory/projects/<slug>/memory）`),
        { code: "no-memory-dir" },
      );
    }
    return found;
  }

  /* ---------------- FR2: automatic injection ---------------- */

  /* Bounded cache of injection texts, keyed by directory signature plus the
   * config that shapes them, so entries stay valid until a file changes. */
  const injectionCache = new Map();

  /** Compose the injected section and its stats. `dir` is `null` for a
   * project without a memory directory: the protocol is still injected so
   * the model knows it may propose memories. `fullBytes` is the size with
   * every body included (what the user needs to size the budget);
   * `injectedBytes` is what is actually sent; `omitted` lists the ordinary
   * memories that stayed index-only. */
  function buildInjectionParts(dir) {
    const key = `${dir}|${cfg.indexName}|${cfg.injectBytes}|${cfg.injectMode}|${dir ? dirSignature(dir) : ""}`;
    const cached = injectionCache.get(key);
    if (cached) return cached;

    const files = dir ? listMemoryFiles(cfg, dir).filter((f) => !f.isIndex) : [];
    const bodyOf = (file) => {
      try {
        return parseFrontmatter(readFileSync(join(dir, file.name), "utf8")).body.trim();
      } catch {
        return ""; // A deleted or unreadable file is skipped safely.
      }
    };
    let indexText = "";
    if (dir) {
      try {
        indexText = pruneOrphanRows(readFileSync(join(dir, cfg.indexName), "utf8"), dir).trimEnd();
      } catch {
        indexText = "";
      }
      if (indexText === "" && files.length > 0) indexText = synthesizeIndex(cfg, dir, files).trimEnd();
    }
    const forcedText = files.filter((f) => f.forced).map((f) => forcedEntry(f, bodyOf(f))).join("");
    const fixed = INJECTION_HEADER
      + (files.length === 0 ? EMPTY_NOTE : "")
      + (forcedText ? FORCED_HEADER + forcedText : "")
      + (indexText ? INDEX_HEADER + indexText + "\n" : "");

    // Newest first: when bodies no longer fit, the most recent survive.
    const bodies = files
      .filter((f) => !f.forced)
      .sort((a, b) => b.modified.localeCompare(a.modified))
      .map((f) => ({ name: f.name, text: bodyEntry(f, bodyOf(f)) }));
    const fullText = fixed + (bodies.length ? BODY_HEADER + bodies.map((b) => b.text).join("") : "");

    // `auto` keeps bodies while they fit the budget; the other modes are all-or-nothing,
    // so only `auto` can leave memories index-only because of the budget.
    let kept = cfg.injectMode === "index" ? 0 : bodies.length;
    let omitted = [];
    if (cfg.injectMode === "auto") {
      let used = Buffer.byteLength(fixed + BODY_HEADER, "utf8");
      for (kept = 0; kept < bodies.length; kept += 1) {
        used += Buffer.byteLength(bodies[kept].text, "utf8");
        if (used > cfg.injectBytes) break;
      }
      omitted = bodies.slice(kept);
    }
    const text = fixed
      + (kept ? BODY_HEADER + bodies.slice(0, kept).map((b) => b.text).join("") : "")
      + (omitted.length ? truncationNotice(cfg.injectBytes, omitted.map((b) => b.name)) : "");
    const parts = {
      text,
      fullBytes: Buffer.byteLength(fullText, "utf8"),
      injectedBytes: Buffer.byteLength(text, "utf8"),
      truncated: omitted.length > 0,
      omitted: omitted.map((b) => b.name),
    };
    injectionCache.set(key, parts);
    if (injectionCache.size > 32) injectionCache.delete(injectionCache.keys().next().value);
    return parts;
  }

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: cfg.sectionOrder,
        interpolate: false,
        text: (assembly) => {
          if (!cfg.autoInject) return "";
          try {
            const session = assembly?.agent?.session;
            if (!session) return "";
            const cwd = ctx.workingDirectory.get(session);
            if (!cwd) return "";
            return buildInjectionParts(memoryDirFor(cwd, { create: false })?.dir ?? null).text;
          } catch {
            // Never fail a session because of memory injection (NFR4).
            return "";
          }
        },
      }),
    "dsh-lk-memory: prompt section",
  );

  /* ---------------- FR4: model tools ---------------- */

  const jsonOutput = (_args, value) => [{ type: "text", text: JSON.stringify(value) }];

  const listSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      ok: { type: "boolean", description: "是否成功" },
      project: { type: "string", description: "项目 slug" },
      index: { type: "string", description: "MEMORY.md 索引全文" },
      files: {
        type: "array",
        description: "记忆文件清单",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            name: { type: "string" },
            title: { type: "string" },
            bytes: { type: "integer" },
            modified: { type: "string" },
          },
        },
      },
      error: { type: "string", description: "失败原因（成功时为空字符串）" },
    },
  };

  const readSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      ok: { type: "boolean" },
      project: { type: "string" },
      file: { type: "string" },
      content: { type: "string", description: "记忆文件全文（含 frontmatter）" },
      title: { type: "string", description: "frontmatter name" },
      description: { type: "string", description: "frontmatter description" },
      bytes: { type: "integer" },
      modified: { type: "string" },
      error: { type: "string" },
    },
  };

  const writeSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      ok: { type: "boolean" },
      project: { type: "string" },
      file: { type: "string" },
      bytes: { type: "integer" },
      indexUpdated: { type: "boolean", description: "MEMORY.md 索引行是否被同步更新" },
      warning: { type: "string", description: "非致命提醒（如强制规则因正文过长被降为普通记忆）；无则为空字符串" },
      error: { type: "string" },
    },
  };

  const forgetSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      ok: { type: "boolean" },
      project: { type: "string" },
      file: { type: "string" },
      deleted: { type: "boolean" },
      indexUpdated: { type: "boolean" },
      error: { type: "string" },
    },
  };

  function toolResult(fn) {
    try {
      return fn();
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  if (cfg.enableTools) {
    ctx.effect(
      () =>
        ctx.tools.register(
          defineTool({
            name: "dsh_memory_list",
            description:
              "列出当前项目（按会话工作目录定位）的 DSH 记忆：返回 MEMORY.md 索引全文与记忆文件清单（名称/标题/字节/修改时间）。在做需要项目背景约定的任务前可调用。",
            parameters: {},
            output: { schema: listSchema, render: jsonOutput },
            async execute(_args, exec) {
              return toolResult(() => {
                const { dir, slug } = memoryDirOfAgent(exec?.agent);
                const files = listMemoryFiles(cfg, dir).map((f) => ({
                  name: f.name,
                  title: f.title,
                  bytes: f.bytes,
                  modified: f.modified,
                }));
                return { ok: true, project: slug, index: readIndexText(cfg, dir), files, error: "" };
              });
            },
          }),
        ),
      "dsh-lk-memory: tool dsh_memory_list",
    );

    ctx.effect(
      () =>
        ctx.tools.register(
          defineTool({
            name: "dsh_memory_read",
            description:
              "读取当前项目的一条 DSH 记忆的完整内容（含 YAML frontmatter）。file 为索引行括号中给出的文件名，例如 prefer-div-over-semantic-tags.md。",
            parameters: {
              file: { type: "string", required: true, description: "记忆文件名（记忆目录同层级的 *.md，如 v5-production-branch.md）" },
            },
            output: { schema: readSchema, render: jsonOutput },
            async execute(args, exec) {
              return toolResult(() => {
                assertSafeFileName(cfg, args.file);
                const { dir, slug } = memoryDirOfAgent(exec?.agent);
                const full = join(dir, args.file);
                if (!existsSync(full)) {
                  return { ok: false, project: slug, file: args.file, content: "", error: `记忆文件不存在：${args.file}` };
                }
                const stat = statSync(full);
                const content = readFileSync(full, "utf8");
                const { meta, body } = parseFrontmatter(content);
                return {
                  ok: true,
                  project: slug,
                  file: args.file,
                  content,
                  title: memoryTitle(args.file, meta),
                  description: memorySummary(meta, body),
                  bytes: stat.size,
                  modified: stat.mtime.toISOString(),
                  error: "",
                };
              });
            },
          }),
        ),
      "dsh-lk-memory: tool dsh_memory_read",
    );

    ctx.effect(
      () =>
        ctx.tools.register(
          defineTool({
            name: "dsh_memory_write",
            description:
              "写入/更新当前项目的一条 DSH 记忆（完整 Markdown 文件，含 frontmatter：name/description，可选 metadata.enforcement: required | advisory）。保存后自动同步 MEMORY.md 索引行。写入时机与确认方式见系统提示「DSH 项目记忆」第 3 条，仅在用户确认后调用。更新已有记忆前先 dsh_memory_read，合并新信息，不要丢掉仍然有效的内容。",
            parameters: {
              file: { type: "string", required: true, description: "记忆文件名（记忆目录同层级的 *.md）" },
              content: { type: "string", required: true, description: "记忆文件完整内容（Markdown；frontmatter 建议 name/description，可选 metadata.enforcement: required 或 advisory，缺省 advisory）" },
            },
            output: { schema: writeSchema, render: jsonOutput },
            async execute(args, exec) {
              return toolResult(() => {
                assertSafeFileName(cfg, args.file);
                if (typeof args.content !== "string" || args.content.trim() === "") {
                  throw Object.assign(new Error("content 不能为空"), { code: "bad-content" });
                }
                const { dir, slug } = memoryDirOfAgent(exec?.agent);
                const prepared = args.file === cfg.indexName
                  ? { content: args.content, warnings: [] }
                  : prepareWrite(dir, args.file, args.content);
                writeFileSync(join(dir, args.file), prepared.content, "utf8");
                const indexUpdated = syncIndexOnWrite(cfg, dir, args.file, prepared.content);
                log(`wrote ${args.file} (${slug}), indexUpdated=${indexUpdated}${prepared.warnings.length ? `, warnings=${prepared.warnings.length}` : ""}`);
                return {
                  ok: true,
                  project: slug,
                  file: args.file,
                  bytes: Buffer.byteLength(prepared.content, "utf8"),
                  indexUpdated,
                  // Surface downgrades and kept enforcement so the model knows the rule's standing.
                  warning: prepared.warnings.join(" "),
                  error: "",
                };
              });
            },
          }),
        ),
      "dsh-lk-memory: tool dsh_memory_write",
    );

    ctx.effect(
      () =>
        ctx.tools.register(
          defineTool({
            name: "dsh_memory_forget",
            description:
              "删除当前项目的一条 DSH 记忆文件，并同步清理 MEMORY.md 索引中的对应行。索引文件 MEMORY.md 本体不可删除。仅在用户明确要求删除某条记忆时使用；删除强制规则必须传 force: true。",
            parameters: {
              file: { type: "string", required: true, description: "要删除的记忆文件名（不能是 MEMORY.md）" },
              force: { type: "boolean", description: "要删除的是强制规则时必须为 true" },
            },
            output: { schema: forgetSchema, render: jsonOutput },
            async execute(args, exec) {
              return toolResult(() => {
                assertSafeFileName(cfg, args.file, { allowIndex: false });
                const { dir, slug } = memoryDirOfAgent(exec?.agent);
                const full = join(dir, args.file);
                const isRequired = () => {
                  try {
                    return isForcedMemory(parseFrontmatter(readFileSync(full, "utf8")).meta);
                  } catch {
                    return false;
                  }
                };
                // A hard rule is the user's explicit constraint: dropping it must be deliberate.
                if (args.force !== true && isRequired()) {
                  return {
                    ok: false,
                    project: slug,
                    file: args.file,
                    deleted: false,
                    indexUpdated: false,
                    error: `「${args.file}」是强制规则，删除会丢失用户的硬约束；确认要删请传 force: true`,
                  };
                }
                const { deleted, indexUpdated } = deleteMemory(cfg, dir, args.file);
                log(`forgot ${args.file} (${slug}), deleted=${deleted}, indexUpdated=${indexUpdated}`);
                return { ok: true, project: slug, file: args.file, deleted, indexUpdated, error: "" };
              });
            },
          }),
        ),
      "dsh-lk-memory: tool dsh_memory_forget",
    );
  }

  /* ---------------- FR3: HTTP API for the management page ---------------- */

  const readBody = async (req) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_BODY_BYTES) {
        throw Object.assign(new Error("请求体超过 512 KiB"), { code: "body-too-large" });
      }
      chunks.push(bytes);
    }
    return Buffer.concat(chunks).toString("utf8");
  };

  const send = (res, code, obj) => {
    try {
      res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(obj));
    } catch {
      /* socket already gone */
    }
  };

  function authorize(req) {
    try {
      const connection = ctx.get("connection");
      if (!connection || typeof connection.admit !== "function") {
        return { ok: false, status: 503, error: "DSH 认证服务未就绪，已拒绝请求" };
      }
      const admission = connection.admit(req);
      const peer = admission?.peer;
      if (!peer || typeof peer !== "object") {
        return { ok: false, status: 401, error: "未授权：缺少有效凭证" };
      }
      if (peer.principal?.kind !== "owner") {
        return { ok: false, status: 403, error: "禁止访问：记忆管理需要 owner 权限" };
      }
      return { ok: true };
    } catch {
      return { ok: false, status: 403, error: "认证检查失败" };
    }
  }

  function listProjects() {
    // Make the current DSH project visible even before the first model turn.
    try {
      memoryDirFor(ctx.workingDirectory.defaultDirectory);
    } catch {
      /* A missing default directory should not break the manager. */
    }
    let entries;
    try {
      entries = readdirSync(projectsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const projects = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = join(projectsRoot, entry.name, "memory");
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      const files = listMemoryFiles(cfg, dir);
      projects.push({
        slug: entry.name,
        path: slugToPath(entry.name),
        dir,
        count: files.filter((f) => !f.isIndex).length,
        indexBytes: files.find((f) => f.isIndex)?.bytes ?? 0,
        lastModified: files.reduce((m, f) => (f.modified > m ? f.modified : m), ""),
      });
    }
    projects.sort(
      (a, b) => (b.lastModified || "").localeCompare(a.lastModified || "") || a.slug.localeCompare(b.slug),
    );
    return projects;
  }

  /** Best-effort "the project the user is working on": the most specific
   * memory-dir match across live agents' working directories. */
  function currentProject() {
    let agents = [];
    try {
      const svc = ctx.get("agents");
      if (typeof svc?.list === "function") agents = svc.list();
    } catch {
      agents = [];
    }
    let best = null;
    for (const agent of agents) {
      let cwd = "";
      try {
        cwd = ctx.workingDirectory.get(agent?.session);
      } catch {
        continue;
      }
      const found = memoryDirFor(cwd);
      if (!found) continue;
      const needle = looseSlug(dshSlug(normalizeCwd(cwd)));
      const hit = looseSlug(found.slug);
      const score = needle === hit ? 2 : 1;
      // Prefer exact matches; among equals keep the first (stable, deterministic).
      if (best === null || score > best.score) best = { slug: found.slug, dir: found.dir, cwd, score };
    }
    return best;
  }

  function handleList(query) {
    const slug = String(query.get("project") ?? "").trim();
    const dir = assertSafeDir(projectsRoot, slug);
    const files = listMemoryFiles(cfg, dir);
    return { ok: true, project: slug, path: slugToPath(slug), dir, index: readIndexText(cfg, dir), files, error: "" };
  }

  function handleRead(query) {
    const slug = String(query.get("project") ?? "").trim();
    const file = String(query.get("file") ?? "").trim();
    assertSafeFileName(cfg, file);
    const dir = assertSafeDir(projectsRoot, slug);
    const full = join(dir, file);
    if (!existsSync(full)) {
      return { ok: false, project: slug, file, content: "", error: `记忆文件不存在：${file}` };
    }
    const stat = statSync(full);
    const content = readFileSync(full, "utf8");
    const { meta, body } = parseFrontmatter(content);
    return {
      ok: true,
      project: slug,
      file,
      content,
      body,
      meta,
      title: memoryTitle(file, meta),
      description: memorySummary(meta, body),
      bytes: stat.size,
      modified: stat.mtime.toISOString(),
      error: "",
    };
  }

  function handleCheck(query) {
    const slug = String(query.get("project") ?? "").trim();
    const dir = assertSafeDir(projectsRoot, slug);
    const files = listMemoryFiles(cfg, dir);
    const present = new Map(files.filter((f) => !f.isIndex).map((f) => [f.name, f]));
    const seen = new Set();
    const missingFiles = [];
    for (const row of parseIndexRows(readIndexText(cfg, dir))) {
      if (seen.has(row.file)) continue;
      seen.add(row.file);
      if (!present.has(row.file)) missingFiles.push({ file: row.file, title: row.title });
    }
    const missingRows = files
      .filter((f) => !f.isIndex && !seen.has(f.name))
      .map((f) => ({ name: f.name, title: f.title, description: f.description }));
    // Required rules are injected in full every turn; warn once they eat
    // most of the budget and start crowding out the index.
    const requiredFiles = files.filter((f) => !f.isIndex && f.forced);
    const requiredBytes = requiredFiles.reduce((sum, f) => sum + f.bytes, 0);
    const requiredPressure = requiredBytes > cfg.injectBytes * 0.6;
    return {
      ok: true,
      project: slug,
      missingFiles,
      missingRows,
      requiredPressure,
      requiredBytes,
      requiredFiles: requiredFiles.map((f) => f.name),
      error: "",
    };
  }

  function handleRepair(query) {
    const slug = String(query.get("project") ?? "").trim();
    const dir = assertSafeDir(projectsRoot, slug);
    const files = listMemoryFiles(cfg, dir);
    const present = new Set(files.filter((f) => !f.isIndex).map((f) => f.name));
    const indexText = readIndexText(cfg, dir);
    const seen = new Set();
    const kept = [];
    let removed = 0;
    for (const line of indexText.split(/\r?\n/)) {
      const m = INDEX_ROW_PARSE.exec(line);
      if (m) {
        const file = m[2].replace(/^\.\//, "");
        if (FILE_NAME_RE.test(file)) {
          if (!present.has(file)) {
            removed += 1;
            continue;
          }
          seen.add(file);
          kept.push(line);
          continue;
        }
      }
      kept.push(line);
    }
    const cleaned = [];
    let blanks = 0;
    for (const line of kept) {
      if (line.trim() === "") {
        blanks += 1;
        if (blanks > 1) continue;
      } else {
        blanks = 0;
      }
      cleaned.push(line);
    }
    let next = cleaned.join("\n").replace(/\s+$/, "");
    let added = 0;
    const addRows = files
      .filter((f) => !f.isIndex && !seen.has(f.name))
      .sort((a, b) => b.modified.localeCompare(a.modified));
    for (const f of addRows) {
      next += `\n- [${f.title}](${f.name})${f.description ? ` — ${f.description}` : ""}`;
      added += 1;
    }
    if (removed > 0 || added > 0) {
      writeFileSync(join(dir, cfg.indexName), `${next}\n`, "utf8");
      log(`repaired index (${slug}): removed=${removed}, added=${added}`);
    }
    return { ok: true, project: slug, removed, added, error: "" };
  }

  async function handleApi(req, res) {
    const auth = authorize(req);
    if (!auth.ok) return send(res, auth.status, { ok: false, error: auth.error });
    let url;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return send(res, 400, { ok: false, error: "非法 URL" });
    }
    const path = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) || "/" : "/";
    try {
      if (req.method === "GET" && path === "/projects") {
        return send(res, 200, { ok: true, projects: listProjects() });
      }
      if (req.method === "GET" && path === "/current") {
        const best = currentProject();
        return send(res, 200, { ok: true, project: best?.slug ?? null });
      }
      if (req.method === "GET" && path === "/injection") {
        const slugParam = String(url.searchParams.get("project") ?? "").trim();
        const target = slugParam !== ""
          ? { slug: slugParam, dir: assertSafeDir(projectsRoot, slugParam) }
          : currentProject();
        const parts = target ? buildInjectionParts(target.dir) : null;
        return send(res, 200, {
          ok: true,
          injection: target && parts
            ? {
                project: target.slug,
                mode: cfg.injectMode,
                budgetBytes: cfg.injectBytes,
                fullBytes: parts.fullBytes,
                injectedBytes: parts.injectedBytes,
                truncated: parts.truncated,
                omitted: parts.omitted,
              }
            : null,
          error: "",
        });
      }
      if (req.method === "GET" && path === "/list") {
        return send(res, 200, handleList(url.searchParams));
      }
      if (req.method === "GET" && path === "/check") {
        return send(res, 200, handleCheck(url.searchParams));
      }
      if (req.method === "GET" && path === "/config") {
        return send(res, 200, {
          ok: true,
          writable: configWritable,
          config: {
            autoInject: cfg.autoInject,
            injectMode: cfg.injectMode,
            injectBytes: cfg.injectBytes,
            sectionOrder: cfg.sectionOrder,
            enableTools: cfg.enableTools,
            enableUi: cfg.enableUi,
            dshHome: cfg.dshHome,
            indexName: cfg.indexName,
          },
          error: "",
        });
      }
      if (req.method === "POST" && path === "/repair") {
        return send(res, 200, handleRepair(url.searchParams));
      }
      if (req.method === "GET" && path === "/read") {
        return send(res, 200, handleRead(url.searchParams));
      }
      let body = {};
      if (req.method === "POST") {
        const raw = await readBody(req);
        if (raw.trim() !== "") {
          try {
            body = JSON.parse(raw);
          } catch {
            return send(res, 400, { ok: false, error: "请求体不是合法 JSON" });
          }
        }
      }
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return send(res, 400, { ok: false, error: "请求体必须是 JSON 对象" });
      }
      const project = String(body.project ?? "").trim();

      if (req.method === "POST" && path === "/config") {
        if (!configWritable) {
          return send(res, 503, { ok: false, error: "当前环境不支持在线保存配置（缺少 configEditor 或插件行）" });
        }
        let updates;
        try {
          updates = normalizeConfigPatch(body);
        } catch (e) {
          return send(res, 400, { ok: false, error: e?.message ?? String(e) });
        }
        if (Object.keys(updates).length === 0) {
          return send(res, 400, { ok: false, error: "没有可保存的配置项" });
        }
        await configEditor.edit(entry, (current) => ({ ...(current ?? {}), ...updates }));
        log(`config updated: ${JSON.stringify(updates)}; plugin reloads automatically`);
        return send(res, 200, { ok: true, applied: updates, error: "" });
      }

      if (req.method === "POST" && path === "/toggle-enforcement") {
        const file = String(body.file ?? "");
        assertSafeFileName(cfg, file, { allowIndex: false });
        const dir = assertSafeDir(projectsRoot, project);
        const full = join(dir, file);
        if (!existsSync(full)) return send(res, 404, { ok: false, error: `记忆文件不存在：${file}` });
        const enabled = body.enabled === true;
        if (enabled) {
          const bodyBytes = Buffer.byteLength(parseFrontmatter(readFileSync(full, "utf8")).body.trim(), "utf8");
          if (bodyBytes > MAX_REQUIRED_BODY_BYTES) {
            return send(res, 400, {
              ok: false,
              error: `正文 ${bodyBytes} 字节超过强制规则上限 ${MAX_REQUIRED_BODY_BYTES} 字节：强制规则每轮全文注入，请精简正文或保持为普通记忆`,
            });
          }
        }
        const prepared = touchFrontmatterModified(setEnforcement(readFileSync(full, "utf8"), enabled ? "required" : "advisory"), new Date().toISOString());
        writeFileSync(full, prepared, "utf8");
        const indexUpdated = syncIndexOnWrite(cfg, dir, file, prepared);
        log(`api enforcement ${file} (${project}), enabled=${enabled}`);
        return send(res, 200, { ok: true, project, file, enabled, indexUpdated, error: "" });
      }

      if (req.method === "POST" && path === "/write") {
        const file = String(body.file ?? "");
        const content = typeof body.content === "string" ? body.content : null;
        assertSafeFileName(cfg, file);
        if (content === null || content.trim() === "") {
          return send(res, 400, { ok: false, error: "content 不能为空" });
        }
        const dir = assertSafeDir(projectsRoot, project);
        const written = file === cfg.indexName ? { content, warnings: [] } : prepareWrite(dir, file, content);
        writeFileSync(join(dir, file), written.content, "utf8");
        const indexUpdated = syncIndexOnWrite(cfg, dir, file, written.content);
        log(`api write ${file} (${project}), indexUpdated=${indexUpdated}${written.warnings.length ? `, warnings=${written.warnings.length}` : ""}`);
        return send(res, 200, {
          ok: true,
          project,
          file,
          bytes: Buffer.byteLength(written.content, "utf8"),
          indexUpdated,
          warning: written.warnings.join(" "),
          error: "",
        });
      }

      if (req.method === "POST" && path === "/delete") {
        const file = String(body.file ?? "");
        assertSafeFileName(cfg, file, { allowIndex: false });
        const dir = assertSafeDir(projectsRoot, project);
        const { deleted, indexUpdated } = deleteMemory(cfg, dir, file);
        log(`api delete ${file} (${project}), deleted=${deleted}, indexUpdated=${indexUpdated}`);
        return send(res, 200, { ok: deleted, project, file, deleted, indexUpdated, error: deleted ? "" : "文件不存在或已被删除" });
      }

      if (req.method === "POST" && path === "/create") {
        const name = String(body.name ?? "").trim();
        const description = String(body.description ?? "").trim();
        const enforce = body.enforce === true;
        const content = String(body.content ?? "").replace(/\s+$/, "");
        if (!name) return send(res, 400, { ok: false, error: "name 不能为空" });
        const base = name
          .toLowerCase()
          .replace(/[\\/:*?"<>|\s]+/g, "-")
          .replace(/[^\w-]+/g, "")
          .replace(/-+/g, "-")
          .replace(/^-|-$/g, "");
        if (base === "") return send(res, 400, { ok: false, error: "name 无法转换为合法文件名" });
        const dir = assertSafeDir(projectsRoot, project);
        let file = `${base}.md`;
        for (let i = 2; existsSync(join(dir, file)); i += 1) file = `${base}-${i}.md`;
        const now = new Date().toISOString();
        const doc = [
          "---",
          `name: ${base}`,
          `description: "${description.replace(/"/g, "'")}"`,
          "metadata:",
          "  node_type: memory",
          `  enforcement: ${enforce ? "required" : "advisory"}`,
          `  modified: ${now}`,
          "---",
          "",
          content,
          "",
        ].join("\n");
        writeFileSync(join(dir, file), doc, "utf8");
        const indexUpdated = syncIndexOnWrite(cfg, dir, file, doc);
        log(`api create ${file} (${project}), indexUpdated=${indexUpdated}`);
        return send(res, 200, { ok: true, project, file, bytes: Buffer.byteLength(doc, "utf8"), indexUpdated, error: "" });
      }

      return send(res, 404, { ok: false, error: `未知接口：${req.method} ${path}` });
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : "error";
      const status = code === "bad-file" || code === "bad-slug" || code === "index-protected" ? 400 : 500;
      return send(res, status, { ok: false, error: error?.message ?? String(error) });
    }
  }

  if (cfg.enableUi) {
    ctx.effect(
      () =>
        ctx.webServer.register({
          kind: "prefix",
          path: API_PREFIX,
          handler: (req, res) => handleApi(req, res),
        }),
      "dsh-lk-memory: http api",
    );
  }

  log(
    `ready (dshHome=${cfg.dshHome}, autoInject=${cfg.autoInject}, injectMode=${cfg.injectMode}, injectBytes=${cfg.injectBytes}, tools=${cfg.enableTools}, ui=${cfg.enableUi})`,
  );
}
