# OpenCode Native Hierarchical Compaction

A small OpenCode plugin that adds layered L1/L2 summaries while leaving OpenCode's native compaction available as the fallback and reset boundary.

The plugin only writes a layered checkpoint when its own compaction succeeds. If native compaction takes over, the layered chain resets and the native checkpoint becomes the new base. Disabling the plugin leaves the conversation usable by OpenCode.

## Thresholds

Edit the two constants near the top of the installed `server.ts`, then restart OpenCode:

```ts
const L1_THRESHOLD = 130_000 // Context growth before creating an L1 summary
const L2_THRESHOLD = 60_000  // Combined L1 tokens before scheduling an L2 merge
```

Use positive integer token counts, e.g. `100_000` or `100000`, not `100k`. The previous threshold environment variables no longer apply.

BASE and older L2 blocks do not count toward the L2 threshold. Once L1 summaries reach it, the plugin skips two completed steps by default and tries to merge on the third. Native compaction still takes priority.

## Test

```powershell
node --test .\_test\server.test.mjs
```
