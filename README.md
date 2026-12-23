# OpenCode Native Hierarchical Compaction

A small OpenCode plugin that adds layered L1/L2 summaries while leaving OpenCode's native compaction available as the fallback and reset boundary.

The plugin only writes a layered checkpoint when its own compaction succeeds. If native compaction takes over, the layered chain resets and the native checkpoint becomes the new base. Disabling the plugin leaves the conversation usable by OpenCode.

## Test

```powershell
node --test .\_test\server.test.mjs
```
