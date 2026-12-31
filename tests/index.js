// Entry point so `node --test tests/` works on Node 22.x, which treats a directory
// argument as a file path. Each *.test.ts file can also be run directly.
import './frontmatter.test.ts';
import './wiki-flow.test.ts';
import './transaction.test.ts';
import './lifecycle.test.ts';
import './capture.test.ts';
import './distill.test.ts';
import './privacy.test.ts';
import './mcp.test.ts';
import './install.test.ts';
import './security.test.ts';
import './cli.test.ts';
