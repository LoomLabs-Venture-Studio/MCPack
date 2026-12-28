# @llvs/mcpack-embeddings

Local MiniLM embedding adapter for [`@llvs/mcpack`](https://github.com/LoomLabs-Venture-Studio/MCPack).

`@llvs/mcpack-embeddings` provides a single factory — `createMiniLMProvider()` — that returns an `EmbeddingProvider` backed by the locally-cached `Xenova/all-MiniLM-L6-v2` ONNX model via `@huggingface/transformers ^4.0.0`. Pair it with `@llvs/mcpack` to enable hybrid semantic + keyword ranking on `search_tools`.

## Install

```bash
npm install @llvs/mcpack @llvs/mcpack-embeddings
```

`@llvs/mcpack` is declared as a peer dependency at `^1.1.0 || ^2.0.0` (from adapter 1.2.0; 1.1.0 accepts only 1.x). Install both packages together; the adapter is opt-in and is NOT a runtime dependency of core.

The adapter itself needs Node.js 18 or later. MCPack 2.0 needs Node.js 22.13 or later, so with 2.0 that is the floor.

## Usage

Both examples are ES modules (`"type": "module"`) and serve one tool over stdio. The call to MCPack differs between 1.1.x and 2.0.

### With MCPack 1.1.x (what npm installs today)

MCPack 1.1.x works with MCP SDK 1.x: `npm install @modelcontextprotocol/sdk@1`.

```ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { mcpack } from '@llvs/mcpack';
import { createMiniLMProvider } from '@llvs/mcpack-embeddings';

const server = new McpServer({ name: 'deals', version: '1.0.0' });
server.registerTool('get_deals', { description: 'List open deals' }, async () => ({
  content: [{ type: 'text', text: 'no open deals' }],
}));

// Pass the McpServer's inner Server, after every tool is registered.
await mcpack(server.server, {
  roles: { advisor: ['get_deals'] },
  defaultRole: 'advisor',
  embeddings: { provider: await createMiniLMProvider() },
});
await server.connect(new StdioServerTransport());
```

### With MCPack 2.0 (not released yet)

MCPack 2.0 works with MCP SDK 2.x: `npm install @modelcontextprotocol/server @modelcontextprotocol/client` (the client is needed to wrap a server).

```ts
import { McpServer } from '@modelcontextprotocol/server';
import { mcpack } from '@llvs/mcpack';
import { createMiniLMProvider } from '@llvs/mcpack-embeddings';

const server = new McpServer({ name: 'deals', version: '1.0.0' });
server.registerTool('get_deals', { description: 'List open deals' }, async () => ({
  content: [{ type: 'text', text: 'no open deals' }],
}));

const { serveStdio } = await mcpack(server, {
  roles: { advisor: { tools: ['get_deals'] } },
  defaultRole: 'advisor', // the stdio caller's role
  embeddings: { provider: await createMiniLMProvider() },
});
// Serve through MCPack, not server.connect().
await serveStdio();
```

That's the full surface. `createMiniLMProvider()` returns a function typed as `EmbeddingProvider`: `(texts: string[]) => Promise<number[][]>`. Pass it to `MCPackConfig.embeddings.provider` and `@llvs/mcpack` handles the rest — startup index build, hybrid scoring, build-pending fallback, error handling.

## Performance characteristics

- **Model:** `Xenova/all-MiniLM-L6-v2` (default; configurable via `createMiniLMProvider({ model })`).
- **Library:** `@huggingface/transformers ^4.0.0`. The `@xenova/transformers` package was renamed and is no longer maintained — DEC-v11-03 locks `@huggingface/transformers` as the canonical replacement.
- **Embedding dimension:** 384 (float32). Each tool vector is 1,536 bytes (`Float32Array(384)`); a 50-tool engine occupies ~75 KB of vector store memory.
- **First-run cost:** one-time ~25–90 MB ONNX model download to `node_modules/@huggingface/transformers/.cache/`. Approximately 30 seconds on cold cache; instant on subsequent loads.
- **Warm-cache embedding:** sub-second per batch on commodity hardware. Plan 10-01's perf bench measured a 50-tool batched index build at 216.6 ms.
- **Output:** mean-pooled and L2-normalized. Cosine similarity reduces to dot product, and MCPack's hybrid scorer uses min-max normalization across the candidate set per query.

## Notes

- **Pipeline singleton scoped inside the factory return.** The cached extractor is closure-scoped — re-calling `createMiniLMProvider()` returns a new closure (and a new singleton), so module-scope leaks across vitest test files are avoided.
- **Type re-export policy.** The `EmbeddingProvider` type is exported from `@llvs/mcpack` only. Do NOT import the type from this adapter package — keeping the type's source-of-truth in the core package preserves the locked v1.1 contract.
- **Adapter is opt-in.** Without configuring `embeddings`, `@llvs/mcpack` runs the v1.0 keyword-only path unchanged. The MiniLM model is downloaded only when the operator opts in.
- **Optional `cacheDir` override:** `createMiniLMProvider({ cacheDir: '/path/to/cache' })` forwards the path to `@huggingface/transformers`'s global `env.cacheDir`. Useful for containerized deployments that want a writable, predictable cache location.
- **No persistent vector cache yet** — vectors are recomputed on every process start. v1.2 candidate per the project roadmap.

## License

MIT (same license as `@llvs/mcpack`).
