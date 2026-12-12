Prefix: TNS
Next: 141

# Tansu TODO

### TNS-138 · P4 · An auth unit test failed once intermittently

- **Area:** testing · auth
- **Where:** src/auth.rs tests
- **Problem:** unproven: one run of cargo test -p tansu --lib auth:: failed a single unnamed test during the TNS-121/127 lane; 36 later runs passed.
- **Recommendation:** Loop cargo test --lib auth:: under load to capture the failing test name and seed, then fix its timing dependency.
- **Fix with:** root-cause
- **Effort:** S

### TNS-140 · P4 · An editor block-ops test fails intermittently under full-suite load

- **Area:** testing · editor
- **Where:** web/ts/editor/tests/block-ops.test.ts
- **Problem:** unproven: top-level block discovery > lists movable blocks and list items after the frontmatter failed 3 of 4 full parallel vitest runs on 2026-12-12 and passes in isolation on both base and patched trees.
- **Recommendation:** Capture the failing seed and worker order, loop the suite to reproduce, then fix its isolation or timing dependency.
- **Fix with:** root-cause
- **Effort:** S

