#!/usr/bin/env node
/**
 * dsh-ui-restore · Paper 合成素材导出
 *
 * 场景：Paper 里一个图标/卡片由多层图片叠成（底卡 + 商品 + 装饰 + 文字）。
 * 逐个导出子图层没有意义；按**父 frame** 导出会得到拍平后的单张合成图，可直接上传。
 *
 * 用法：
 *   node scripts/paper-export.mjs --fileId <fileId> --nodeId <nodeId> --scale 3x --format png --out output/paper-export/pet.png
 *   node scripts/paper-export.mjs --fileId <fileId> --name "宠物用品" --scale 2x
 *   node scripts/paper-export.mjs --fileId <fileId> --selection --scale 2x   # 导出 Paper 当前选中的 frame
 *
 * 环境变量：PAPER_MCP_URL（默认 http://127.0.0.1:29979/mcp）、PAPER_FILE_ID
 *
 * 说明：
 * - 依赖运行中的 Paper 与 Paper MCP；本脚本是可选工具，插件本体仍不连接 MCP。
 * - Paper 的 export 会先把文件写到本地（通常在 Downloads），本脚本再复制到 --out；
 *   `--out` 必须位于当前工作区内（复用 assertWorkspacePath）。
 * - 支持 image 格式：png / jpg / webp / svg（svg 仅对 SVG 节点有效）。
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readImageSize } from '../lib/image.js';
import { assertWorkspacePath } from '../lib/paths.js';

const DEFAULTS = {
  endpoint: process.env.PAPER_MCP_URL || 'http://127.0.0.1:29979/mcp',
  fileId: process.env.PAPER_FILE_ID || '',
  scale: '2x',
  format: 'png',
  out: '',
};
const FORMATS = new Set(['png', 'jpg', 'webp', 'svg']);

function parseArgs(argv) {
  const options = { ...DEFAULTS, selection: false, json: false, pageId: '', nodeId: '', name: '', contains: false };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('--')) throw new Error(`无法识别的参数：${raw}`);
    const [flag, inline] = raw.includes('=') ? raw.split('=') : [raw, undefined];
    const value = inline ?? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : '');
    switch (flag) {
      case '--help': options.help = true; break;
      case '--endpoint': options.endpoint = value; break;
      case '--fileId': options.fileId = value; break;
      case '--pageId': options.pageId = value; break;
      case '--nodeId': options.nodeId = value; break;
      case '--name': options.name = value; break;
      case '--contains': options.contains = true; break;
      case '--selection': options.selection = true; break;
      case '--scale': options.scale = value; break;
      case '--format': options.format = String(value).toLowerCase(); break;
      case '--out': options.out = value; break;
      case '--json': options.json = true; break;
      default: throw new Error(`未知参数：${flag}`);
    }
  }
  return options;
}

function usage() {
  return [
    'Paper 合成素材导出（把多层叠加的 frame 拍平为一张图）',
    '',
    '必填：--fileId <id>（或环境变量 PAPER_FILE_ID）',
    '选择节点（三选一）：',
    '  --nodeId <id>      直接指定 frame 节点',
    '  --name <name>      按节点名精确查找；--contains 做包含匹配',
    '  --selection        导出 Paper 当前选中的 frame',
    '可选：--pageId <id> --scale 2x --format png|jpg|webp|svg --out <工作区路径> --json',
    '',
    '示例：',
    '  node scripts/paper-export.mjs --fileId 01M2... --nodeId OFH-0 --scale 3x --out output/assets/pet.png',
  ].join('\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { console.log(usage()); return; }
  if (!options.fileId) throw new Error('缺少 --fileId（或设置 PAPER_FILE_ID）');
  if (!FORMATS.has(options.format)) throw new Error(`--format 只支持：${[...FORMATS].join(' / ')}`);
  if (!/^\d+(\.\d+)?(x|p|w|h)$/.test(options.scale)) throw new Error('--scale 形如 1x / 2x / 512w / 720p');
  if (!options.nodeId && !options.name && !options.selection) throw new Error('需要 --nodeId、--name 或 --selection 之一');

  const client = createClient(options.endpoint);
  await client.initialize();

  const basic = await client.tool('get_basic_info', { fileId: options.fileId, ...(options.pageId ? { pageId: options.pageId } : {}) });
  const pageId = options.pageId || basic?.pageId || '';
  const rootId = basic?.rootNodeId;
  if (!rootId) throw new Error('get_basic_info 未返回 rootNodeId，无法定位节点');

  let node;
  if (options.selection) {
    const selection = await client.tool('get_selection', { fileId: options.fileId });
    const nodes = selection?.nodes ?? selection?.selection ?? [];
    if (nodes.length !== 1) throw new Error(`当前选中 ${nodes.length} 个节点；请只选中一个图标 frame 再导出`);
    node = nodes[0];
  } else if (options.nodeId) {
    node = await client.tool('get_node_info', { nodeId: options.nodeId, fileId: options.fileId });
  } else {
    const matches = await findByName(client, rootId, options);
    if (matches.length === 0) throw new Error(`未找到名称匹配「${options.name}」的节点`);
    if (matches.length > 1) {
      const list = matches.slice(0, 10).map((m) => `${m.id}  ${m.name}  (${m.component ?? 'node'})`).join('\n  ');
      throw new Error(`名称「${options.name}」命中 ${matches.length} 个节点，请改用 --nodeId：\n  ${list}`);
    }
    node = await client.tool('get_node_info', { nodeId: matches[0].id, fileId: options.fileId });
  }

  const nodeId = node?.id;
  if (!nodeId) throw new Error('未能解析目标节点 id');
  const nodeName = node?.name || nodeId;

  const exported = await client.tool('export', {
    pageId,
    type: 'image',
    nodes: { [nodeId]: [{ format: options.format, scale: options.scale }] },
    fileId: options.fileId,
  });
  const item = Array.isArray(exported?.exports) ? exported.exports[0] : undefined;
  if (!item) throw new Error(`export 未返回结果：${JSON.stringify(exported).slice(0, 300)}`);

  const source = item.filePath || item.path || item.url || item.downloadUrl;
  if (!source) throw new Error('export 返回里没有 filePath/url');
  const ext = options.format === 'jpg' ? 'jpg' : options.format;
  const out = options.out
    ? assertWorkspacePath(process.cwd(), options.out, '导出输出路径 --out')
    : assertWorkspacePath(process.cwd(), resolve('output', 'paper-export', `${safeName(nodeName)}@${options.scale}.${ext}`), '默认输出路径');

  mkdirSync(dirname(out), { recursive: true });
  let buffer;
  if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok) throw new Error(`下载导出文件失败：HTTP ${response.status}`);
    buffer = Buffer.from(await response.arrayBuffer());
    writeFileSync(out, buffer);
  } else {
    const absoluteSource = resolve(String(source));
    copyFileSync(absoluteSource, out);
    buffer = readFileSync(out);
  }

  let size = null;
  try { size = readImageSize(buffer); } catch { /* webp/svg 不解析尺寸 */ }

  const summary = {
    nodeId,
    name: nodeName,
    pageId,
    scale: options.scale,
    format: options.format,
    source,
    out,
    bytes: buffer.length,
    ...(size ? { width: size.width, height: size.height } : {}),
  };
  if (options.json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(`已导出：${nodeName} (${nodeId})`);
    console.log(`  尺寸：${size ? `${size.width}×${size.height}` : '（未解析）'} · ${options.scale} · ${options.format} · ${(buffer.length / 1024).toFixed(1)} KB`);
    console.log(`  源文件：${source}`);
    console.log(`  输出：${out}`);
  }
}

function safeName(name) {
  return String(name).replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'export';
}

async function findByName(client, rootId, options) {
  const matches = [];
  const queue = [{ id: rootId, depth: 0 }];
  const seen = new Set();
  while (queue.length > 0 && seen.size < 5000) {
    const { id, depth } = queue.shift();
    if (!id || seen.has(id) || depth > 20) continue;
    seen.add(id);
    const children = await client.tool('get_children', { nodeId: id, fileId: options.fileId });
    for (const child of children?.children ?? []) {
      const name = String(child.name ?? '');
      const hit = options.contains ? name.includes(options.name) : name === options.name;
      if (hit) matches.push(child);
      if ((child.childCount ?? 0) > 0) queue.push({ id: child.id, depth: depth + 1 });
    }
  }
  return matches;
}

function createClient(endpoint) {
  let sessionId;
  async function rpc(payload, timeoutMs = 180_000) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (sessionId) headers['mcp-session-id'] = sessionId;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const next = response.headers.get('mcp-session-id');
    if (next) sessionId = next;
    const text = await response.text();
    if (!text) return undefined;
    const lines = text.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).filter(Boolean);
    return JSON.parse(lines.length > 0 ? lines.pop() : text);
  }
  return {
    async initialize() {
      await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'dsh-paper-export', version: '0.0.0' } } });
      await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
    },
    async tool(name, args) {
      const result = await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } });
      if (result?.error) throw new Error(`${name} 失败：${result.error.message ?? JSON.stringify(result.error)}`);
      const payload = result?.result;
      if (payload?.isError) throw new Error(`${name} 失败：${(payload.content ?? []).map((c) => c.text).join(' ')}`);
      const texts = (payload?.content ?? []).filter((c) => c.type === 'text');
      if (texts.length === 0) return undefined;
      const last = texts[texts.length - 1].text;
      try { return JSON.parse(last); } catch { return last; }
    },
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(`paper-export: ${error.message}`);
    process.exitCode = 1;
  });
}

export { findByName, parseArgs, safeName };
