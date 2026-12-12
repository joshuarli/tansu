Prefix: TNS
Next: 140

# Tansu TODO

### TNS-138 · P4 · An auth unit test failed once intermittently

- **Area:** testing · auth
- **Where:** src/auth.rs tests
- **Problem:** unproven: one run of cargo test -p tansu --lib auth:: failed a single unnamed test during the TNS-121/127 lane; 36 later runs passed.
- **Recommendation:** Loop cargo test --lib auth:: under load to capture the failing test name and seed, then fix its timing dependency.
- **Fix with:** root-cause
- **Effort:** S

