/**
 * dsh-pathmap — 路径地图工具（查询 / 反查 / 扫描 / 登记）
 *
 * 数据：<工作区>\路径地图\（index.json + shards\*.json + journal.jsonl）
 * 目标：让「找东西」不必遍历目录；未命中时给出候选并提示登记。
 *
 * 本版只提供工具，不做写入拦截（闸门是后续阶段）。
 */
import { readFile, writeFile, rename, appendFile, mkdir, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, sep } from 'node:path';

// 从工作区链接进来的包解析不到 DSH 安装目录里的 @deepseek-ai/dsh-tools，
// 所以动态导入：能拿到就用官方 defineTool，拿不到就退回普通定义对象（注册时由 tools 服务校验）。
let defineTool;
try {
  ({ defineTool } = await import('@deepseek-ai/dsh-tools'));
} catch {
  defineTool = (definition) => definition;
}

export const name = 'pathmap';
export const inject = ['tools'];

const DEFAULT_DATA = 'D:\\deepseek工作区\\路径地图';

function norm(s) {
  return String(s ?? '').trim().toLowerCase().replace(/\//g, '\\');
}

function bigrams(s) {
  const t = String(s).replace(/\s+/g, '');
  const out = new Set();
  for (let i = 0; i < t.length - 1; i += 1) out.add(t.slice(i, i + 2));
  return out;
}

async function loadAll(dataDir) {
  const index = JSON.parse(await readFile(join(dataDir, 'index.json'), 'utf8'));
  const entries = [];
  for (const duty of index.duties ?? []) {
    const p = join(dataDir, ...String(duty.shard).split('/'));
    if (!existsSync(p)) continue;
    try {
      const shard = JSON.parse(await readFile(p, 'utf8'));
      for (const e of shard.entries ?? []) entries.push({ ...e, duty: e.duty ?? duty.id });
    } catch {
      /* 单个分片损坏不影响其他职责 */
    }
  }
  return { index, entries };
}

function score(entry, terms) {
  const q = norm(terms);
  if (!q) return { score: 0, hits: [], strong: false };
  let total = 0;
  let real = false; // 是否有“实质命中依据”（名称/别名/标签/路径/说明）
  const hits = [];
  const nm = norm(entry.name);
  const aliases = (entry.aliases ?? []).map(norm);
  const tags = (entry.tags ?? []).map(norm);
  const summary = norm(entry.summary);
  const path = norm(entry.path);

  if (q === nm) { total += 100; hits.push('名称完全匹配'); real = true; }
  else if (nm && (nm.includes(q) || q.includes(nm))) { total += 60; hits.push('名称包含'); real = true; }

  for (const a of aliases) {
    if (!a) continue;
    if (q === a) { total += 95; hits.push(`别名完全匹配：${a}`); real = true; break; }
    if (q.includes(a) || a.includes(q)) { total += 55; hits.push(`别名包含：${a}`); real = true; break; }
  }
  for (const t of tags) {
    if (q.includes(t) || t.includes(q)) { total += 20; hits.push(`标签：${t}`); real = true; break; }
  }
  if (q.includes('\\') || q.includes(':')) {
    if (q === path) { total += 100; hits.push('路径完全匹配'); real = true; }
    else if (path.startsWith(q)) { total += 70; hits.push('路径前缀'); real = true; }
    else if (path.includes(q)) { total += 45; hits.push('路径包含'); real = true; }
  }
  if (summary.includes(q)) { total += 25; hits.push('说明包含'); real = true; }

  let strongBigram = false;
  const bq = bigrams(q);
  const bt = bigrams(`${nm} ${aliases.join(' ')} ${summary}`);
  if (bq.size && bt.size) {
    let inter = 0;
    for (const x of bq) if (bt.has(x)) inter += 1;
    if (inter) {
      const ratio = inter / bq.size;
      total += ratio * 30;
      hits.push(`字面相近 ${Math.round(ratio * 100)}%`);
      if (ratio >= 0.5) strongBigram = true;
    }
  }
  return { score: total, hits, strong: real || strongBigram };
}

function rank(entries, terms) {
  const scored = [];
  for (const e of entries) {
    const { score: sc, hits, strong } = score(e, terms);
    if (sc < 8) continue; // 噪声地板
    const depthBonus = Math.min(String(e.path ?? '').split(sep).length - 1, 8) * 1.5;
    scored.push({ entry: e, score: sc + depthBonus, rawScore: sc, hits, strong });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

function toRow(r) {
  return {
    path: r.entry.path,
    name: r.entry.name,
    level: r.entry.level,
    role: r.entry.role,
    duty: r.entry.duty,
    state: r.entry.state ?? 'active',
    summary: r.entry.summary ?? '',
    score: Math.round(r.score),
    matchedBy: r.hits,
  };
}

// ---------------------------------------------------------------- render（结果怎么给模型看）
function textBlock(value) {
  return [{ type: 'text', text: value }];
}

function confidence(score) {
  if (score >= 120) return '高';
  if (score >= 60) return '中';
  if (score >= 30) return '低';
  return '弱';
}

function renderQuery(value) {
  const lines = [];
  if (!value.found) {
    const best = value.matches[0];
    lines.push(
      best
        ? `❌ 未命中：没有可信匹配（最高分 ${best.score}，低于阈值）。下面这些只是线索，**不能当依据**，也别据此登记：`
        : '❌ 未命中：登记表里没有接近的条目。',
    );
    for (const m of value.matches) {
      lines.push(`  · ${m.level} ${m.name}（${confidence(m.score)} · ${m.score} 分） -> ${m.path}`);
    }
    lines.push('');
    lines.push('要不要登记这次找到的结果？（登记前先问主人）');
    return lines.join('\n');
  }
  lines.push(`✅ 命中 ${value.matches.length} 条`);
  for (const m of value.matches) {
    lines.push('');
    lines.push(`${m.level} ${m.name}　·　置信 ${confidence(m.score)}（${m.score} 分）`);
    lines.push(`  路径：${m.path}`);
    lines.push(`  角色：${m.role} / 职责：${m.duty} / 状态：${m.state}`);
    lines.push(`  命中依据：${m.matchedBy.join('；') || '（无）'}`);
    lines.push(`  说明：${m.summary}`);
  }
  const weak = value.matches.filter((m) => m.score < 60);
  if (weak.length) {
    lines.push('');
    lines.push(`⚠ 其中 ${weak.length} 条置信偏低（<60 分），只宜当线索，改动文件前先核对。`);
  }
  return lines.join('\n');
}

function renderWhere(value) {
  if (!value.covered) return '路径未覆盖：登记表里没有包含它的条目。';
  const m = value.match;
  return `${m.path}\n  级别：${m.level}   角色：${m.role}   职责：${m.duty}\n  说明：${m.summary}`;
}

function renderScan(value) {
  const parts = [];
  if (value.uncovered.length) parts.push(`【完全未覆盖】\n${value.uncovered.map((p) => '  ' + p).join('\n')}`);
  if (value.coarseOnly.length) parts.push(`【仅被根条目粗覆盖】\n${value.coarseOnly.map((p) => '  ' + p).join('\n')}`);
  return parts.length ? parts.join('\n\n') : '没有缺口。';
}

function renderRegister(value) {
  return value.ok ? `已登记：${value.id}（分片 ${value.shard}）` : `登记失败：${value.error}`;
}

// ---------------------------------------------------------------- 工具
function queryTool(dataDir) {
  return defineTool({
    name: 'pathmap_query',
    description:
      '在工作区目录语义地图里查找路径。凡是「X 在哪」这类定位问题，第一步就用它——'
      + '包括目录、项目、素材、语料、数据集，也包括可执行程序与命令行工具（如 git、打包工具、引擎、游戏本体）。'
      + '不要先试 PATH / Program Files / where / which / glob / 逐层列目录：这台机器把便携程序搬进 _shared 单独管理，通用经验不成立。'
      + '命中返回路径、权限级别、角色、职责与用途说明（含“不在 PATH”这类坑）；未命中返回候选并提示登记。',
    parameters: {
      terms: { type: 'string', required: true, description: '要查的东西，可以用口语（如「那个解包语料」「git」「僵毁本体」）。' },
      limit: { type: 'integer', description: '最多返回几条，默认 3。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['found', 'matches'],
        properties: {
          found: { type: 'boolean' },
          matches: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['path', 'name', 'level', 'role', 'duty', 'state', 'summary', 'score', 'matchedBy'],
              properties: {
                path: { type: 'string' },
                name: { type: 'string' },
                level: { type: 'string' },
                role: { type: 'string' },
                duty: { type: 'string' },
                state: { type: 'string' },
                summary: { type: 'string' },
                score: { type: 'integer' },
                matchedBy: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
      render: (_args, value) => textBlock(renderQuery(value)),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const { entries } = await loadAll(dataDir);
      const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 3;
      const ranked = rank(entries, args.terms);
      const strong = ranked.filter((r) => r.strong);
      const found = strong.length > 0 && strong[0].rawScore >= 25;
      // 命中时只给有实质依据的；未命中时才把弱候选当线索列出
      const list = (found ? strong : ranked).slice(0, limit);
      return { found, matches: list.map(toRow) };
    },
  });
}

function whereTool(dataDir) {
  return defineTool({
    name: 'pathmap_where',
    description:
      '按具体路径反查归属：这条路径属于哪个职责、权限级别是什么、用途是什么。'
      + '写文件前想确认「这里能不能动」时用它。',
    parameters: {
      path: { type: 'string', required: true, description: '要反查的绝对路径（可以比登记的层级更深）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['covered'],
        properties: {
          covered: { type: 'boolean' },
          match: {
            type: 'object',
            additionalProperties: false,
            required: ['path', 'name', 'level', 'role', 'duty', 'summary'],
            properties: {
              path: { type: 'string' },
              name: { type: 'string' },
              level: { type: 'string' },
              role: { type: 'string' },
              duty: { type: 'string' },
              summary: { type: 'string' },
            },
          },
        },
      },
      render: (_args, value) => textBlock(renderWhere(value)),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const { entries } = await loadAll(dataDir);
      const q = norm(args.path).replace(/\\+$/, '');
      let best = null;
      for (const e of entries) {
        const p = norm(e.path).replace(/\\+$/, '');
        if (!p) continue;
        if (q === p || q.startsWith(`${p}\\`)) {
          if (!best || p.length > norm(best.path).length) best = e;
        }
      }
      if (!best) return { covered: false };
      return {
        covered: true,
        match: {
          path: best.path,
          name: best.name,
          level: best.level,
          role: best.role,
          duty: best.duty,
          summary: best.summary ?? '',
        },
      };
    },
  });
}

function scanTool(dataDir) {
  return defineTool({
    name: 'pathmap_scan',
    description:
      '扫描已知根，列出没有专门条目的目录（分为「完全未覆盖」与「仅被根条目粗覆盖」）。'
      + '用于补登记，不做修改。',
    parameters: {
      depth: { type: 'integer', description: '扫描深度，默认 2。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['uncovered', 'coarseOnly'],
        properties: {
          uncovered: { type: 'array', items: { type: 'string' } },
          coarseOnly: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => textBlock(renderScan(value)),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const depth = Number.isInteger(args.depth) && args.depth > 0 ? args.depth : 2;
      const { entries } = await loadAll(dataDir);
      const roots = [dirname(dataDir), 'D:\\WorkSpace-DSH-Game'];
      const skip = new Set(['node_modules', '.git', '__pycache__', '.obsidian', '.cache', '$RECYCLE.BIN']);
      const uncovered = [];
      const coarseOnly = [];

      const walk = async (dir, level, rootNorm) => {
        if (level >= depth) return;
        let names = [];
        try {
          const dirs = await readdir(dir, { withFileTypes: true });
          names = dirs.filter((d) => d.isDirectory() && !skip.has(d.name)).map((d) => d.name);
        } catch {
          return;
        }
        for (const child of names) {
          const full = join(dir, child);
          let best = null;
          for (const e of entries) {
            const p = norm(e.path).replace(/\\+$/, '');
            const q = norm(full);
            if (q === p || q.startsWith(`${p}\\`)) {
              if (!best || p.length > norm(best.path).length) best = e;
            }
          }
          if (!best) uncovered.push(full);
          else if (norm(best.path).replace(/\\+$/, '') === rootNorm) coarseOnly.push(full);
          await walk(full, level + 1, rootNorm);
        }
      };

      for (const root of roots) {
        if (existsSync(root)) await walk(root, 0, norm(root).replace(/\\+$/, ''));
      }
      return { uncovered, coarseOnly };
    },
  });
}

function registerTool(dataDir) {
  return defineTool({
    name: 'pathmap_register',
    description:
      '把一条「值得记住的路径」登记进路径地图：一条记录覆盖一片目录，不必逐文件。'
      + '只有在查询未命中、且确认下次还要用它时才登记；登记前应征得用户同意。',
    parameters: {
      path: { type: 'string', required: true, description: '绝对路径。' },
      name: { type: 'string', required: true, description: '人读的名字。' },
      summary: { type: 'string', required: true, description: '这片目录是干什么的、什么时候该来、怎么用。' },
      aliases: { type: 'string', description: '逗号分隔的别名，宁多勿少，覆盖口语叫法。' },
      tags: { type: 'string', description: '逗号分隔的标签，如 #工具,#只读。' },
      role: { type: 'string', description: 'governance / project / temp / output / ref / tool / trash' },
      level: { type: 'string', description: '🟢 🟠 🔵 🟡 ⛔' },
      duty: { type: 'string', description: '职责 id，默认 general。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          shard: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => textBlock(renderRegister(value)),
    },
    async execute(args) {
      const duty = args.duty || 'general';
      const { index, entries: all } = await loadAll(dataDir);
      const row = (index.duties ?? []).find((d) => d.id === duty);
      if (!row) return { ok: false, error: `未知职责：${duty}` };
      if (!args.path || !args.name || !args.summary) return { ok: false, error: 'path / name / summary 必填' };

      // 查重必须跨全部职责分片：同一条路径只允许存在一次（2026-11-21 曾因只查目标分片而重复登记）
      const target = norm(args.path).replace(/\\+$/, '');
      const dup = all.find((e) => norm(e.path).replace(/\\+$/, '') === target);
      if (dup) return { ok: false, error: `该路径已登记于职责 ${dup.duty}：${dup.path}` };

      const shardPath = join(dataDir, ...String(row.shard).split('/'));
      let shard = { duty, entries: [] };
      if (existsSync(shardPath)) shard = JSON.parse(await readFile(shardPath, 'utf8'));
      shard.entries = shard.entries ?? [];

      const now = new Date().toISOString();
      const id = `${duty}-${Math.random().toString(36).slice(2, 8)}`;
      const entry = {
        id,
        path: args.path,
        name: args.name,
        aliases: (args.aliases ?? '').split(',').map((s) => s.trim()).filter(Boolean),
        tags: (args.tags ?? '').split(',').map((s) => s.trim()).filter(Boolean),
        summary: args.summary,
        role: args.role || 'ref',
        level: args.level || '🟡',
        granularity: 'area',
        state: 'active',
        foundBy: 'traverse',
        createdAt: now,
        verifiedAt: now,
        history: [`${now} 经 dsh-pathmap 登记`],
      };
      shard.entries.push(entry);
      shard.updatedAt = now;

      await mkdir(dirname(shardPath), { recursive: true });
      const tmp = `${shardPath}.tmp`;
      await writeFile(tmp, JSON.stringify(shard, null, 2), 'utf8');
      await rename(tmp, shardPath);
      await appendFile(
        join(dataDir, 'journal.jsonl'),
        `${JSON.stringify({ at: now, op: 'register', duty, tool: 'dsh-pathmap', entry })}\n`,
        'utf8',
      );
      return { ok: true, id, shard: row.shard };
    },
  });
}

function verifyTool(dataDir) {
  return defineTool({
    name: 'pathmap_verify',
    description: '校验登记表里的路径是否还存在（改名、移盘、未挂载会报出来）。只读，不修改任何东西。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['total', 'missing'],
        properties: {
          total: { type: 'integer' },
          missing: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['path', 'name'],
              properties: { path: { type: 'string' }, name: { type: 'string' } },
            },
          },
        },
      },
      render: (_args, v) => textBlock(
        v.missing.length
          ? `共 ${v.total} 条，其中 ${v.missing.length} 条路径不存在：\n${v.missing.map((m) => `  ${m.path}（${m.name}）`).join('\n')}`
          : `全部 ${v.total} 条路径都存在。`,
      ),
    },
    isConcurrencySafe: () => true,
    async execute() {
      const { entries } = await loadAll(dataDir);
      const missing = entries
        .filter((e) => !e.path || !existsSync(e.path))
        .map((e) => ({ path: e.path ?? '', name: e.name ?? '' }));
      return { total: entries.length, missing };
    },
  });
}

function listTool(dataDir) {
  return defineTool({
    name: 'pathmap_list',
    description: '列出登记条目（可按角色或职责过滤），用于摸清某片区域登记了什么。只读。',
    parameters: {
      role: { type: 'string', description: 'governance / project / temp / output / ref / tool / trash' },
      duty: { type: 'string', description: '职责 id，如 general / shared / pw155。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['count', 'entries'],
        properties: {
          count: { type: 'integer' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['path', 'name', 'level', 'role', 'duty'],
              properties: {
                path: { type: 'string' },
                name: { type: 'string' },
                level: { type: 'string' },
                role: { type: 'string' },
                duty: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, v) => textBlock(
        `${v.entries.map((e) => `${e.level} ${e.role.padEnd(10)} ${e.duty.padEnd(14)} ${e.path}`).join('\n')}\n\n共 ${v.count} 条`,
      ),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const { entries } = await loadAll(dataDir);
      const rows = entries.filter(
        (e) => (!args.role || e.role === args.role) && (!args.duty || e.duty === args.duty),
      );
      return {
        count: rows.length,
        entries: rows.slice(0, 200).map((e) => ({
          path: e.path,
          name: e.name,
          level: e.level,
          role: e.role,
          duty: e.duty,
        })),
      };
    },
  });
}

function updateTool(dataDir) {
  return defineTool({
    name: 'pathmap_update',
    description:
      '修改或作废一条已登记的路径条目（按 id 或路径定位）。只改你传入的字段，其余保持不动，'
      + '并把改动前后写进 journal 审计。作废用 state=retired（不删除记录，保留历史）。',
    parameters: {
      key: { type: 'string', required: true, description: '条目 id 或路径，二选一定位。' },
      name: { type: 'string', description: '新名字。' },
      aliases: { type: 'string', description: '新别名（逗号分隔，整组替换）。' },
      tags: { type: 'string', description: '新标签（逗号分隔，整组替换）。' },
      summary: { type: 'string', description: '新用途说明（整段替换）。' },
      role: { type: 'string', description: 'governance / project / temp / output / ref / tool / trash' },
      level: { type: 'string', description: '🟢 🟠 🔵 🟡 ⛔' },
      state: { type: 'string', description: 'active / retired' },
      retention: { type: 'integer', description: '保留天数（temp / trash 有意义）。' },
      reason: { type: 'string', description: '为什么改/为什么作废，写进 history。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          changed: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
      },
      render: (_args, v) => textBlock(
        v.ok
          ? `已更新 ${v.id}：${v.changed.join('、')}`
          : `更新失败：${v.error}`,
      ),
    },
    async execute(args) {
      const { index, entries } = await loadAll(dataDir);
      const key = norm(args.key);
      const hit = entries.find(
        (e) => norm(e.id) === key || norm(e.path).replace(/\\+$/, '') === key.replace(/\\+$/, ''),
      );
      if (!hit) return { ok: false, error: `找不到条目：${args.key}` };

      const row = (index.duties ?? []).find((d) => d.id === hit.duty);
      if (!row) return { ok: false, error: `条目职责 ${hit.duty} 不在索引里` };
      const shardPath = join(dataDir, ...String(row.shard).split('/'));
      const shard = JSON.parse(await readFile(shardPath, 'utf8'));
      const entry = (shard.entries ?? []).find((e) => norm(e.id) === norm(hit.id));
      if (!entry) return { ok: false, error: `分片里找不到 ${hit.id}` };

      const before = { ...entry };
      const changed = [];
      const apply = (field, value, normalize) => {
        if (value === undefined) return;
        const next = normalize ? normalize(value) : value;
        if (JSON.stringify(entry[field]) === JSON.stringify(next)) return;
        entry[field] = next;
        changed.push(field);
      };
      apply('name', args.name);
      apply('aliases', args.aliases, (v) => String(v).split(',').map((s) => s.trim()).filter(Boolean));
      apply('tags', args.tags, (v) => String(v).split(',').map((s) => s.trim()).filter(Boolean));
      apply('summary', args.summary);
      apply('role', args.role);
      apply('level', args.level);
      apply('state', args.state);
      apply('retention', args.retention);

      if (!changed.length) return { ok: false, error: '没有要改的字段（值相同或全未提供）' };

      const now = new Date().toISOString();
      entry.updatedAt = now;
      entry.verifiedAt = now;
      entry.history = entry.history ?? [];
      entry.history.push(`${now} 更新 ${changed.join('、')}${args.reason ? `（${args.reason}）` : ''}`);
      shard.updatedAt = now;

      const tmp = `${shardPath}.tmp`;
      await writeFile(tmp, JSON.stringify(shard, null, 2), 'utf8');
      await rename(tmp, shardPath);
      await appendFile(
        join(dataDir, 'journal.jsonl'),
        `${JSON.stringify({ at: now, op: 'update', duty: hit.duty, tool: 'dsh-pathmap', id: entry.id, changed, before, after: entry, reason: args.reason ?? '' })}\n`,
        'utf8',
      );
      return { ok: true, id: entry.id, changed };
    },
  });
}

// ---------------------------------------------------------------- 生命周期
const DAY = 86400000;

async function newestMtime(dir, depth = 3, budget = { left: 3000 }) {
  if (budget.left <= 0 || depth < 0) return 0;
  let newest = 0;
  let names = [];
  try {
    names = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const d of names) {
    if (budget.left-- <= 0) break;
    const full = join(dir, d.name);
    try {
      const st = await stat(full);
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      if (d.isDirectory() && depth > 0) {
        const sub = await newestMtime(full, depth - 1, budget);
        if (sub > newest) newest = sub;
      }
    } catch {
      /* 读不到就跳过 */
    }
  }
  return newest;
}

async function sweepLifecycle(dataDir, opts = {}) {
  const activeDays = Number.isFinite(opts.tempActiveDays) ? opts.tempActiveDays : 7;
  const maxChildren = Number.isFinite(opts.maxChildren) ? opts.maxChildren : 200;
  const now = Date.now();
  const { entries } = await loadAll(dataDir);

  const gone = [];
  const moveToTrash = [];
  const deleteCandidates = [];
  const staleButActive = [];

  const areas = entries.filter((e) => (e.role === 'temp' || e.role === 'trash') && e.retention > 0);
  for (const area of areas) {
    if (!existsSync(area.path)) continue;
    let children = [];
    try {
      children = (await readdir(area.path, { withFileTypes: true })).slice(0, maxChildren);
    } catch {
      continue;
    }
    for (const child of children) {
      const full = join(area.path, child.name);
      let st;
      try {
        st = await stat(full);
      } catch {
        continue;
      }
      const age = (now - st.mtimeMs) / DAY;
      if (age <= area.retention) continue;
      const newest = child.isDirectory() ? await newestMtime(full) : st.mtimeMs;
      const activeRecently = newest > 0 && (now - newest) / DAY < activeDays;
      const row = {
        path: full,
        area: area.path,
        role: area.role,
        ageDays: Math.round(age),
        retention: area.retention,
        lastTouchedDays: newest > 0 ? Math.round((now - newest) / DAY) : 0,
      };
      if (activeRecently) {
        staleButActive.push(row);
      } else if (area.role === 'temp') {
        moveToTrash.push(row);
      } else {
        deleteCandidates.push(row);
      }
    }
  }

  // 登记表里指向不存在路径的条目也算生命周期问题
  for (const e of entries) {
    if (e.path && !existsSync(e.path)) gone.push({ path: e.path, name: e.name });
  }

  return { moveToTrash, deleteCandidates, staleButActive, gone, areaCount: areas.length };
}

function renderSweep(v) {
  const lines = [`扫描了 ${v.areaCount} 个 temp/trash 区域。`];
  const block = (title, rows, fmt) => {
    if (!rows.length) return;
    lines.push('', title);
    for (const r of rows.slice(0, 30)) lines.push('  ' + fmt(r));
    if (rows.length > 30) lines.push(`  …还有 ${rows.length - 30} 个`);
  };
  block('🗑 建议搬进回收区（临时区超期且近期没动）', v.moveToTrash,
    (r) => `${r.path}（${r.ageDays} 天 > ${r.retention} 天，最后改动 ${r.lastTouchedDays} 天前）`);
  block('❌ 待删候选（回收区超期）', v.deleteCandidates,
    (r) => `${r.path}（${r.ageDays} 天 > ${r.retention} 天）`);
  block('⚠ 超期但仍在活动（只通知，不搬）', v.staleButActive,
    (r) => `${r.path}（${r.ageDays} 天，但最近 ${r.lastTouchedDays} 天内有改动）`);
  block('🔗 回归失败：登记路径已不存在', v.gone, (r) => `${r.path}（${r.name}）`);
  if (lines.length === 1) lines.push('', '没有需要处理的东西。');
  lines.push('', '以上只是报告：工具不搬、不删。删除必须主人同意。');
  return lines.join('\n');
}

// ---------------------------------------------------------------- 治理闸门
const WRITE_TOOLS = new Set(['write', 'edit']);

function targetPathOf(exec) {
  const a = exec?.arguments ?? {};
  const p = a.file_path ?? a.path ?? a.filePath;
  return typeof p === 'string' ? p : undefined;
}

function isUnder(target, base) {
  const t = norm(target).replace(/\\+$/, '');
  const b = norm(base).replace(/\\+$/, '');
  return t === b || t.startsWith(`${b}\\`);
}

const LIFECYCLE_ROW = {
  type: 'object',
  additionalProperties: false,
  required: ['path', 'ageDays'],
  properties: {
    path: { type: 'string' },
    area: { type: 'string' },
    role: { type: 'string' },
    ageDays: { type: 'integer' },
    retention: { type: 'integer' },
    lastTouchedDays: { type: 'integer' },
  },
};

function sweepTool(dataDir) {
  return defineTool({
    name: 'pathmap_sweep',
    description:
      '生命周期扫描：检查 temp / trash 区域里哪些东西超期了，分四类报告——'
      + '建议搬进回收、待删候选、超期但仍在活动（只通知）、登记路径已失效。'
      + '只出报告，不搬也不删；删除必须主人同意。',
    parameters: {
      tempActiveDays: { type: 'integer', description: '最近多少天内有改动算“仍在活动”，默认 7。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['areaCount', 'moveToTrash', 'deleteCandidates', 'staleButActive', 'gone'],
        properties: {
          areaCount: { type: 'integer' },
          moveToTrash: { type: 'array', items: LIFECYCLE_ROW },
          deleteCandidates: { type: 'array', items: LIFECYCLE_ROW },
          staleButActive: { type: 'array', items: LIFECYCLE_ROW },
          gone: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['path', 'name'],
              properties: { path: { type: 'string' }, name: { type: 'string' } },
            },
          },
        },
      },
      render: (_args, v) => textBlock(renderSweep(v)),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return sweepLifecycle(dataDir, args ?? {});
    },
  });
}

// ---------------------------------------------------------------- 治理授权（B 方案）
const GRANT_FILE = 'governance-grant.json';
const GRANT_TEMPLATE = {
  version: 1,
  note: '主人签发的治理写入授权。这个文件在治理区里，模型改不了，只有你能建/改。'
    + ' 加一条的格式：{"id":"g1","path":"D:\\\\要放行的路径","reason":"为什么","expiresAt":null,"oneShot":false}',
  grants: [],
};

function grantPath(dataDir) {
  return join(dataDir, GRANT_FILE);
}

async function ensureGrantFile(dataDir) {
  const p = grantPath(dataDir);
  if (!existsSync(p)) {
    await writeFile(p, JSON.stringify(GRANT_TEMPLATE, null, 2), 'utf8');
    return;
  }
  // 自愈：模板早期版本里带过一条示例授权，那是有效的，必须清掉（否则等于默认放行）
  try {
    const raw = JSON.parse(await readFile(p, 'utf8'));
    const list = Array.isArray(raw.grants) ? raw.grants : [];
    const cleaned = list.filter((g) => !String(g?.id ?? '').startsWith('example-grant'));
    if (cleaned.length !== list.length) {
      raw.grants = cleaned;
      await writeFile(p, JSON.stringify(raw, null, 2), 'utf8');
      await appendFile(
        join(dataDir, 'journal.jsonl'),
        `${JSON.stringify({ at: new Date().toISOString(), op: 'grant-template-cleanup', removed: list.length - cleaned.length })}\n`,
        'utf8',
      );
    }
  } catch {
    /* 文件坏了不自动重写，留给人看 */
  }
}

/** 授权是否覆盖这次调用：没写 scope 的老数据一律当全局（向后兼容）。 */
function grantCovers(g, sessionId) {
  const scope = g?.scope === 'session' ? 'session' : 'global';
  if (scope === 'global') return true;
  return typeof sessionId === 'string' && sessionId !== '' && g.sessionId === sessionId;
}

async function loadGrants(dataDir, sessionId = '') {
  const p = grantPath(dataDir);
  if (!existsSync(p)) return { all: [], active: [] };
  try {
    const raw = JSON.parse(await readFile(p, 'utf8'));
    const all = Array.isArray(raw.grants) ? raw.grants : [];
    const now = Date.now();
    const active = all.filter((g) => {
      if (!g || typeof g.path !== 'string' || !g.path) return false;
      if (g.expiresAt) {
        const t = Date.parse(g.expiresAt);
        if (!Number.isFinite(t) || t <= now) return false;
      }
      return grantCovers(g, sessionId);
    });
    return { all, active };
  } catch {
    return { all: [], active: [] };
  }
}

async function consumeOneShot(dataDir, grant) {
  const p = grantPath(dataDir);
  try {
    const raw = JSON.parse(await readFile(p, 'utf8'));
    const list = Array.isArray(raw.grants) ? raw.grants : [];
    raw.grants = list.filter((g) => g.id !== grant.id);
    await writeFile(p, JSON.stringify(raw, null, 2), 'utf8');
    await appendFile(
      join(dataDir, 'journal.jsonl'),
      `${JSON.stringify({ at: new Date().toISOString(), op: 'grant-consumed', id: grant.id, path: grant.path })}\n`,
      'utf8',
    );
  } catch {
    /* 消费失败不影响本次放行 */
  }
}

function grantsTool(dataDir) {
  return defineTool({
    name: 'pathmap_grants',
    description:
      '查看治理写入授权（谁能改治理文件、何时过期）。只读。'
      + '若被治理闸门拒绝，先用它确认有没有有效授权，再请主人签发。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['file', 'active', 'all'],
        properties: {
          file: { type: 'string' },
          active: { type: 'integer' },
          all: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'path', 'reason', 'oneShot'],
              properties: {
                id: { type: 'string' },
                path: { type: 'string' },
                reason: { type: 'string' },
                expiresAt: { type: 'string' },
                oneShot: { type: 'boolean' },
                scope: { type: 'string' },
                sessionId: { type: 'string' },
                active: { type: 'boolean' },
              },
            },
          },
        },
      },
      render: (_args, v) => textBlock(
        v.all.length === 0
          ? `没有任何授权。授权文件：${v.file}\n签发表格：{"id":"g1","path":"要放行的路径","reason":"为什么","expiresAt":null,"oneShot":false,"scope":"global"}`
          : `${v.file}\n有效授权 ${v.active} / 共 ${v.all.length} 条（按当前会话计算）\n\n`
            + v.all.map((g) => `${g.active ? '✅' : '⌛'} ${g.path}\n    ${g.reason}${g.scope === 'session' ? '（仅本会话）' : '（全局）'}${g.oneShot ? '（一次性）' : ''}${g.expiresAt ? ` · 至 ${g.expiresAt}` : ''}`).join('\n'),
      ),
    },
    isConcurrencySafe: () => true,
    async execute() {
      const sessionId = (() => {
        try { return ctx.get?.('agents')?.currentInitiator?.()?.id ?? ''; } catch { return ''; }
      })();
      const { all, active } = await loadGrants(dataDir, sessionId);
      const now = Date.now();
      return {
        file: grantPath(dataDir),
        active: active.length,
        all: all.map((g) => {
          const exp = g.expiresAt ? Date.parse(g.expiresAt) : null;
          const alive = exp === null ? true : Number.isFinite(exp) && exp > now;
          const scope = g.scope === 'session' ? 'session' : 'global';
          return {
            id: String(g.id ?? ''),
            path: String(g.path ?? ''),
            reason: String(g.reason ?? ''),
            expiresAt: g.expiresAt ? String(g.expiresAt) : '不过期',
            oneShot: g.oneShot === true,
            scope,
            sessionId: scope === 'session' ? String(g.sessionId ?? '') : '',
            active: alive && grantCovers(g, sessionId),
          };
        }),
      };
    },
  });
}

async function recordPending(dataDir, item) {
  const p = join(dataDir, 'pending-approvals.json');
  let cur = { items: [] };
  try {
    cur = JSON.parse(await readFile(p, 'utf8'));
  } catch {
    cur = { items: [] };
  }
  cur.items = Array.isArray(cur.items) ? cur.items : [];
  const dup = cur.items.find((x) => x.path === item.path && x.govPath === item.govPath);
  if (dup) return dup.id;
  const id = `pa-${Date.now().toString(36)}`;
  cur.items.unshift({ id, ...item });
  cur.items = cur.items.slice(0, 100);
  await writeFile(p, JSON.stringify(cur, null, 2), 'utf8');
  return id;
}

/** 治理写入的卡片类型：被闸门拦下后，模型调 propose_action 出卡，主人点按钮写授权。 */
function governanceCardKind(dataDir) {
  const labelOf = (verb) => (verb === 'session' ? '仅本会话长期' : (verb === 'once' ? '全局一次性' : '全局长期'));
  return {
    action: 'pathmap-governance',
    skill: 'pathmap-governance',
    invitation: '把这次被拦下的治理写入提交给主人批准',
    details: {
      // 官方约定是 zod schema；这里只手写 safeParse，省掉一个 zod 依赖
      safeParse(value) {
        const v = value && typeof value === 'object' ? value : {};
        const path = String(v.path ?? '');
        const govPath = String(v.govPath ?? '');
        if (!path || !govPath) {
          return { success: false, error: { issues: [{ path: [], message: 'path 与 govPath 必填' }] } };
        }
        return {
          success: true,
          data: {
            path,
            govPath,
            tool: String(v.tool ?? ''),
            pendingId: String(v.pendingId ?? ''),
          },
        };
      },
    },
    verbs: {
      once: { writes: true, global: true },
      session: { writes: true },
      global: { writes: true, global: true },
    },
    async act(agent, proposal, verb) {
      const d = proposal.details;
      const sessionId = String(agent?.id ?? '');
      if (verb === 'session' && !sessionId) {
        return { status: 'refused', reason: '拿不到会话 id，无法做会话级授权' };
      }
      const scope = verb === 'session' ? 'session' : 'global';
      const oneShot = verb === 'once';
      const grantFile = grantPath(dataDir);
      let raw = { version: 1, grants: [] };
      try {
        raw = JSON.parse(await readFile(grantFile, 'utf8'));
      } catch {
        /* 文件不存在或坏了：用默认模板覆盖写 */
      }
      const grants = Array.isArray(raw.grants) ? raw.grants : [];
      const sameScope = (g) => (g.scope === 'session' ? g.sessionId === sessionId : (g.scope ?? 'global') === 'global');
      const existing = grants.find((g) => g.path === d.govPath && sameScope(g));
      const grant = {
        id: existing?.id ?? `g-${Date.now().toString(36)}`,
        path: d.govPath,
        scope,
        sessionId: scope === 'session' ? sessionId : '',
        reason: `主人经卡片${labelOf(verb)}授权：${d.path}`,
        createdAt: new Date().toISOString(),
        expiresAt: oneShot ? new Date(Date.now() + 10 * 60 * 1000).toISOString() : null,
        oneShot,
      };
      raw.grants = existing
        ? grants.map((g) => (g.id === grant.id ? { ...g, ...grant } : g))
        : [...grants, grant];
      await writeFile(grantFile, JSON.stringify(raw, null, 2), 'utf8');
      try {
        await appendFile(
          join(dataDir, 'journal.jsonl'),
          `${JSON.stringify({ at: new Date().toISOString(), op: 'card-approve', verb, scope, path: d.path, govPath: d.govPath, grantId: grant.id })}\n`,
          'utf8',
        );
      } catch {
        /* 日志失败不影响授权 */
      }
      if (d.pendingId) {
        try {
          const pf = join(dataDir, 'pending-approvals.json');
          const cur = JSON.parse(await readFile(pf, 'utf8'));
          cur.items = (Array.isArray(cur.items) ? cur.items : []).filter((x) => x.id !== d.pendingId);
          await writeFile(pf, JSON.stringify(cur, null, 2), 'utf8');
        } catch {
          /* 队列清理失败不影响授权 */
        }
      }
      let notified = false;
      try {
        if (typeof agent?.followup === 'function') {
          agent.followup({
            id: `card-approve-${proposal.callId}`,
            role: 'user',
            content: [{ type: 'text', text: `【治理授权】${labelOf(verb)}批准：${d.govPath}\n刚才被拦下的写入（${d.path}）现在可以重试。` }],
            source: { kind: 'user' },
          });
          notified = true;
        }
      } catch {
        notified = false;
      }
      return {
        status: 'settled',
        decision: { callId: proposal.callId, action: 'pathmap-governance', phase: 'settled', data: { verb, scope, notified } },
      };
    },
  };
}

/** 诊断用：卡片链路是否就绪（服务在不在、工具注册了没、kind 注册成功没）。 */
function cardStatusTool(ctx, statusRef) {
  return defineTool({
    name: 'pathmap_card_status',
    description: '诊断：卡片审批链路是否就绪——actionCards 服务是否存在、propose_action 工具是否注册、本插件 kind 是否注册成功。只读。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['service', 'tool', 'registered', 'tools'],
        properties: {
          service: { type: 'boolean' },
          tool: { type: 'boolean' },
          registered: { type: 'boolean' },
          tools: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_args, v) => textBlock(
        `actionCards 服务：${v.service ? '在' : '不在'}\n`
        + `propose_action 工具：${v.tool ? '已注册' : '未注册'}\n`
        + `本插件 kind：${v.registered ? '已注册' : '未注册'}（工具总数 ${v.tools}）`
        + (v.error ? `\n错误：${v.error}` : ''),
      ),
    },
    isConcurrencySafe: () => true,
    async execute() {
      let service = false;
      let tool = false;
      let tools = 0;
      let error = statusRef.error || '';
      try {
        service = !!ctx.get?.('actionCards');
      } catch (e) {
        error = error || String(e?.message ?? e);
      }
      try {
        const defs = ctx.tools.definitions?.() ?? [];
        tools = defs.length;
        tool = defs.some((d) => d?.name === 'propose_action');
      } catch (e) {
        error = error || String(e?.message ?? e);
      }
      return { service, tool, registered: statusRef.registered, tools, error };
    },
  });
}

export function apply(ctx, config) {
  const dataDir = typeof config?.dataDir === 'string' && config.dataDir.length > 0
    ? config.dataDir
    : DEFAULT_DATA;
  const blockGovernance = config?.blockGovernanceWrites !== false;

  ctx.effect(() => ctx.tools.register(queryTool(dataDir)), 'pathmap: query tool');
  ctx.effect(() => ctx.tools.register(whereTool(dataDir)), 'pathmap: where tool');
  ctx.effect(() => ctx.tools.register(scanTool(dataDir)), 'pathmap: scan tool');
  ctx.effect(() => ctx.tools.register(verifyTool(dataDir)), 'pathmap: verify tool');
  ctx.effect(() => ctx.tools.register(listTool(dataDir)), 'pathmap: list tool');
  ctx.effect(() => ctx.tools.register(registerTool(dataDir)), 'pathmap: register tool');
  ctx.effect(() => ctx.tools.register(updateTool(dataDir)), 'pathmap: update tool');
  ctx.effect(() => ctx.tools.register(sweepTool(dataDir)), 'pathmap: sweep tool');
  ctx.effect(() => ctx.tools.register(grantsTool(dataDir)), 'pathmap: grants tool');
  // 卡片式审批：宿主没装 actionCards 就跳过，工具与面板照常可用
  const card = { registered: false, error: '' };
  const actionCards = ctx.get?.('actionCards');
  if (actionCards && typeof actionCards.register === 'function') {
    try {
      ctx.effect(() => {
        try {
          return actionCards.register(governanceCardKind(dataDir));
        } catch (e) {
          card.error = `register 失败：${String(e?.message ?? e)}`;
          return () => {};
        }
      }, 'pathmap: governance card kind');
      card.registered = true;
    } catch (e) {
      card.error = `effect 失败：${String(e?.message ?? e)}`;
    }
  } else {
    card.error = 'actionCards 服务不可用';
  }
  ctx.effect(() => ctx.tools.register(cardStatusTool(ctx, card)), 'pathmap: card status tool');
  ctx.effect(() => { void ensureGrantFile(dataDir); }, 'pathmap: ensure grant file');

  // 治理闸门：拦 write/edit 打到治理路径。
  // 放行条件有两个：命中主人签发的授权，或配置里的 governanceAllow。
  // 默认 deny（审批在 full-access 下不可用，ask 会丢掉拒绝理由）。
  if (blockGovernance) {
    const decide = async (exec) => {
      if (!WRITE_TOOLS.has(exec?.name)) return undefined;
      const target = targetPathOf(exec);
      if (!target) return undefined;
      // 缓存最多 2 秒，避免新登记的治理路径有 60 秒空窗（2026-11-22 实测踩到）
      if (Date.now() - govLoadedAt > 2000) await refreshGovernance();
      const allow = Array.isArray(config?.governanceAllow) ? config.governanceAllow : [];
      if (allow.some((p) => typeof p === 'string' && isUnder(target, p))) return undefined;
      const hit = governanceCache.paths.find((p) => isUnder(target, p));
      if (!hit) return undefined;

      // 这次调用属于哪个会话：会话级授权要用它匹配，待批记录也要记住它才能回话
      const sessionId = (() => {
        try { return ctx.get?.('agents')?.currentInitiator?.()?.id ?? ''; } catch { return ''; }
      })();
      const { active } = await loadGrants(dataDir, sessionId);
      const grant = active.find((g) => isUnder(target, g.path));
      if (grant) {
        if (grant.oneShot === true) await consumeOneShot(dataDir, grant);
        return undefined; // 已授权，放行
      }

      // 记进待批队列；拿到 id 之后写进拒绝理由，模型才知道要报哪一条
      let pendingId = '';
      try {
        pendingId = await recordPending(dataDir, {
          path: target,
          govPath: hit,
          tool: String(exec?.name ?? ''),
          at: new Date().toISOString(),
          reason: '',
          // 批准后要凭这个 id 唤醒原会话（agent.followup），所以必须记下来
          sessionId,
        });
      } catch {
        /* 记队列失败不影响拦截 */
      }
      const reason = `治理路径受保护（命中 ${hit}）：${target}\n`
        + `没有有效授权，本次写入被拒绝。授权文件：${grantPath(dataDir)}\n`
        + `待批 id：${pendingId || '（未能入队）'}\n`
        + '要主人批准：先 skill(pathmap-governance)，再 propose_action(action="pathmap-governance", '
        + `details={path:"${target}", govPath:"${hit}", tool:"${String(exec?.name ?? '')}", pendingId:"${pendingId}"})。`
        + '不要重试，也不要绕过闸门；批准后会有消息叫醒这个会话。';
      const mode = config?.governanceMode === 'ask' ? 'ask' : 'deny';
      return {
        kind: mode,
        reason,
        info: { name: 'PathMapGovernanceGate', code: 'GOVERNANCE_WRITE', reason },
      };
    };
    ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => (await decide(exec)) ?? next()),
      'pathmap: governance gate');
  }

  // 后台刷新治理路径缓存（异步准备，守卫里只读缓存）
  let govLoadedAt = 0;
  const refreshGovernance = async () => {
    try {
      const { entries } = await loadAll(dataDir);
      governanceCache.paths = entries
        .filter((e) => e.role === 'governance' && e.path)
        .map((e) => e.path);
      govLoadedAt = Date.now();
    } catch {
      /* 读不到就保持上次的缓存 */
    }
  };
  ctx.effect(() => {
    void refreshGovernance();
    const timer = setInterval(refreshGovernance, 60000);
    return () => clearInterval(timer);
  }, 'pathmap: governance cache');
}

const governanceCache = { paths: [] };
