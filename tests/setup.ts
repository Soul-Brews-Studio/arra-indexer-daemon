// Every test runs against a temp data dir. HOME and ORACLE_DATA_DIR point at a fresh folder and ORACLE_DB_PATH is
// dropped, so no test can open ~/.arra-oracle-v2/oracle.db (524,191 pending jobs live there: nothing may embed them).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arra-indexer-daemon-test-'));
process.env.HOME = root;
process.env.ORACLE_DATA_DIR = path.join(root, 'data');
delete process.env.ORACLE_DB_PATH;
delete process.env.DATABASE_URL;
delete process.env.ORACLE_REPO_ROOT;
delete process.env.INDEXER_PORT;
delete process.env.INDEXER_HOST;
delete process.env.ARRA_PLUGIN_PORT;
delete process.env.PORT;
fs.mkdirSync(process.env.ORACLE_DATA_DIR, { recursive: true });
