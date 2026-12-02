#!/usr/bin/env node
// ─── pico-casper-mcp ────────────────────────────────────────
// The published entry point. Two jobs the in-repo server does not
// need, and which is why this wrapper exists rather than pointing
// bin straight at src/mcp-server.js:
//
//   1. A durable key path. casper-client.js defaults the key to
//      <module dir>/keys/agent-secret.pem, which under `npx` is a
//      temp directory that gets wiped — the agent's funded wallet
//      would vanish between runs. Default it to the home directory
//      instead, without touching the shared source.
//
//   2. A real store URL. The in-repo default is localhost:3000,
//      which is right for development and useless for someone who
//      just installed this from npm.
//
// Both are env defaults, so anything the caller already set wins.

const os = require('os');
const path = require('path');

const HOME_KEY = path.join(os.homedir(), '.pico-casper', 'agent-secret.pem');
const DEFAULT_STORE = 'https://casper.picomicropay.nl';

if (!process.env.CASPER_AGENT_KEY_PATH) process.env.CASPER_AGENT_KEY_PATH = HOME_KEY;
if (!process.env.PICO_BASE_URL) process.env.PICO_BASE_URL = DEFAULT_STORE;

const cmd = process.argv[2];

if (cmd === 'keygen') {
  const { generateKeys } = require('../src/casper-client.js');
  try {
    const { publicKeyHex, path: keyFile } = generateKeys();
    console.log('✅ Agent keypair created\n');
    console.log(`   Secret key : ${keyFile}  (chmod 600 — keep it safe)`);
    console.log(`   Public key : ${publicKeyHex}\n`);
    console.log('Fund it with free testnet CSPR (one time, 1000 CSPR):');
    console.log('   https://testnet.cspr.live/tools/faucet');
    console.log(`   Paste the public key above as the target.\n`);
    console.log(`Then check it landed:`);
    console.log(`   https://testnet.cspr.live/account/${publicKeyHex}`);
  } catch (e) {
    console.error(`❌ ${e.message}`);
    process.exit(1);
  }
  return;
}

if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
  console.log(`
pico-casper-mcp — let an AI agent buy content and API calls on Casper

  pico-casper-mcp            start the MCP server on stdio
  pico-casper-mcp keygen     create the agent's Casper wallet
  pico-casper-mcp --version  print the version

Register with Claude Code:
  claude mcp add pico -- npx -y pico-casper-mcp

Environment:
  PICO_BASE_URL           store to buy from   (default ${DEFAULT_STORE})
  CASPER_AGENT_KEY_PATH   agent key location  (default ~/.pico-casper/agent-secret.pem)
  MCP_MAX_SPEND_CSPR      refuse items above this, per item (default 25)

The spend cap is enforced before anything is signed: the model reasons
freely, the wallet obeys the cap.
`);
  return;
}

if (cmd === '--version' || cmd === '-v') {
  console.log(require('../package.json').version);
  return;
}

if (cmd) {
  console.error(`Unknown command: ${cmd}\nTry \`pico-casper-mcp --help\`.`);
  process.exit(1);
}

// No subcommand: be the MCP server. Requiring it starts it — the module
// connects stdio transport at load.
require('../src/mcp-server.js');
