// Generates src/data/networks.json and the network facts in the docs pages
// from chain-configurations at a pinned commit, ethereum-lists at a pinned
// commit, and networks-overlay.json.
//
//   node scripts/networks.mjs          write the JSON and the generated blocks
//   node scripts/networks.mjs --check  fail if either would change, or if a
//                                      page types an address outside a block
//
// A generated block sits between `<!-- generated: networks <kind> [k=v ...] -->`
// and `<!-- /generated -->`. Kinds: addresses group=, exceptions, table,
// facts network=, exports network= [rpc=] [vars=], owners.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONFIGS = 'libid-org/chain-configurations';
// main: the public networks, as deployed.
const CONFIGS_COMMIT = 'ba955093d836df767d62b7b12bedc5464a367557';
// Release v0.27.0: the local stack, as the local-chain guide installs it.
const LOCAL_TAG = 'v0.27.0';
const LOCAL_COMMIT = '2c376cc4f5009e8cb429b4753e94c72de4c90ffa';
const CHAINS = 'ethereum-lists/chains';
const CHAINS_COMMIT = '9208aeeacc41ec990b8f156434000c4f1ddd95e6';
// anvil's second test account, funded on a fork; public, never for real networks.
const ANVIL_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

const CONTRACTS = [
  ['identity_registry', '`IdentityRegistry`'],
  ['handle_escrow', '`HandleEscrow`'],
  ['ceremony_proof_verifier', '`CeremonyProofVerifier`'],
  ['notary_service', '`NotaryService`'],
  ['github_platform_verifier', 'GitHub platform verifier'],
  ['x_platform_verifier', 'X platform verifier'],
  ['google_platform_verifier', 'Google platform verifier'],
  ['google_jwt_roots', '`GoogleJwtRoots`'],
  ['telegram_platform_verifier', 'Telegram platform verifier'],
  ['telegram_jwt_roots', '`TelegramJwtRoots`'],
  ['referral_splitter', null],
  ['factory', '`LibidFactory`'],
];
const GROUPS = { mainnet: 'Mainnet', testnet: 'Testnet' };

const here = dirname(fileURLToPath(import.meta.url));
const site = join(here, '..');
const pagesDir = join(site, '..', 'docs', 'pages');
const jsonPath = join(site, 'src', 'data', 'networks.json');
const snippetsCheck = join(site, '..', 'docs', 'snippets', 'check.mjs');
const overlay = JSON.parse(readFileSync(join(here, 'networks-overlay.json'), 'utf8'));

function checksum(address) {
  const hex = address.toLowerCase().replace(/^0x/, '');
  const hash = createHash('keccak-256').update(hex).digest('hex');
  return '0x' + [...hex].map((c, i) => (parseInt(hash[i], 16) >= 8 ? c.toUpperCase() : c)).join('');
}

// The network files' subset of TOML: [section] headers and `key = "string"` or numbers.
function parseToml(text) {
  const out = {};
  let section = out;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[([\w.-]+)\]$/.exec(line);
    if (header) {
      section = header[1].split('.').reduce((o, k) => (o[k] ??= {}), out);
      continue;
    }
    const kv = /^([\w-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const v = kv[2];
    section[kv[1]] = v.startsWith('"') ? JSON.parse(v) : /^-?\d+$/.test(v) ? Number(v) : v;
  }
  return out;
}

async function get(url) {
  const headers = process.env.GITHUB_TOKEN && url.startsWith('https://api.github.com')
    ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}
const raw = (repo, commit, path) => get(`https://raw.githubusercontent.com/${repo}/${commit}/${path}`);

// The splitter's generation shows only in the file's comment naming its
// canonical name, such as `libid.ReferralSplitter.2`.
function splitterName(text) {
  const n = /`libid\.ReferralSplitter\.(\d+)`/.exec(text)?.[1];
  return n && n !== '1' ? `ReferralSplitterV${n}` : 'ReferralSplitter';
}

async function load() {
  const listing = JSON.parse(await get(`https://api.github.com/repos/${CONFIGS}/contents/networks?ref=${CONFIGS_COMMIT}`));
  const names = listing.map((f) => f.name).filter((n) => n.endsWith('.toml')).map((n) => n.slice(0, -5)).filter((n) => n !== 'local-dev');
  const listed = overlay.networks.map((n) => n.name);
  const unlisted = names.filter((n) => !listed.includes(n));
  const gone = listed.filter((n) => !names.includes(n));
  if (unlisted.length || gone.length) {
    throw new Error(`networks-overlay.json is out of step with chain-configurations: add ${unlisted.join(', ') || 'none'}, remove ${gone.join(', ') || 'none'}`);
  }

  const files = await Promise.all(overlay.networks.map(async (o) => {
    const text = await raw(CONFIGS, CONFIGS_COMMIT, `networks/${o.name}.toml`);
    const toml = parseToml(text);
    // ethereum-lists may not list a chain: a 404 means no explorer, any other failure stops.
    const chain = JSON.parse(await raw(CHAINS, CHAINS_COMMIT, `_data/chains/eip155-${toml.network.chain_id}.json`)
      .catch((e) => { if (/HTTP 404$/.test(e.message)) return 'null'; throw e; }));
    return { o, text, toml, chain };
  }));

  const networks = [];
  const groups = {};
  for (const { o, text, toml, chain } of files) {
    const group = /^alias\/libid-(mainnet|testnet)-deployer$/.exec(toml.aws?.kms_deployer ?? '')?.[1];
    if (!group) throw new Error(`${o.name}: cannot tell mainnet from testnet by aws.kms_deployer`);
    const contracts = Object.fromEntries(CONTRACTS.map(([k]) => [k, toml.contracts[k] ? checksum(toml.contracts[k]) : null]));
    (groups[group] ??= { networks: [], owner: new Set(), splitter: new Set(), contracts: {} }).networks.push(o.name);
    groups[group].splitter.add(splitterName(text));
    // An empty owner is the deployer (the network file's own rule).
    groups[group].owner.add(checksum(toml.accounts.owner || toml.accounts.deployer));
    networks.push({
      name: o.name,
      title: o.title,
      group,
      chainId: toml.network.chain_id,
      rpc: o.rpc ?? toml.network.rpc_url,
      explorer: chain?.explorers?.[0]?.url?.replace(/\/$/, '') ?? null,
      fromBlock: o.fromBlock,
      platforms: o.platforms ?? overlay.platforms,
      contracts,
    });
  }

  // A contract belongs to its group when every network in the group has it at
  // one address; every other case is an exception.
  const exceptions = [];
  for (const [group, g] of Object.entries(groups)) {
    if (g.owner.size !== 1) throw new Error(`${group}: networks have different owners`);
    if (g.splitter.size !== 1) throw new Error(`${group}: networks deploy different splitters`);
    g.owner = [...g.owner][0];
    g.splitter = [...g.splitter][0];
    for (const [k] of CONTRACTS) {
      const seen = new Set(networks.filter((n) => n.group === group).map((n) => n.contracts[k]));
      if (seen.size === 1 && !seen.has(null)) g.contracts[k] = [...seen][0];
      else for (const n of networks.filter((n) => n.group === group)) {
        exceptions.push({ contract: k, network: n.name, address: n.contracts[k], note: n.contracts[k] ? 'differs from the rest of the group' : 'not deployed' });
      }
    }
  }
  for (const r of overlay.ensResolvers) {
    exceptions.push({ contract: 'handle_resolver', network: r.network, address: checksum(r.address), note: `ENS resolver of \`${r.parent}\`` });
  }
  for (const n of networks) n.contracts = Object.fromEntries(Object.entries(n.contracts).filter(([k]) => !(k in groups[n.group].contracts)));

  const localText = await raw(CONFIGS, LOCAL_COMMIT, 'networks/local-dev.toml');
  const local = parseToml(localText);
  return {
    sources: {
      networks: `https://github.com/${CONFIGS}/tree/${CONFIGS_COMMIT}/networks`,
      local: `https://github.com/${CONFIGS}/blob/${LOCAL_COMMIT}/networks/local-dev.toml`,
      localRelease: LOCAL_TAG,
      explorers: `https://github.com/${CHAINS}/tree/${CHAINS_COMMIT}/_data/chains`,
      fromBlock: overlay.fromBlockSource,
      platforms: overlay.platformsSource,
      rpc: overlay.rpcSource,
      ensResolvers: overlay.ensResolversSource,
    },
    groups: Object.fromEntries(Object.entries(groups).map(([k, g]) => [k, { networks: g.networks, owner: g.owner, splitter: g.splitter, contracts: g.contracts }])),
    local: {
      chainId: local.network.chain_id,
      owner: checksum(local.accounts.owner || local.accounts.deployer),
      splitter: splitterName(localText),
      contracts: Object.fromEntries(CONTRACTS.filter(([k]) => local.contracts[k]).map(([k]) => [k, checksum(local.contracts[k])])),
    },
    exceptions,
    networks,
  };
}

const code = (s) => `\`${s}\``;

// `source` is the group, or 'local', whose splitter generation names the splitter.
function contractName(k, data, source) {
  if (k === 'referral_splitter') return code(source === 'local' ? data.local.splitter : data.groups[source].splitter);
  if (k === 'handle_resolver') return '`HandleResolver`';
  return CONTRACTS.find(([c]) => c === k)[1];
}
const link = (n) => `[${n.title}](/docs/networks/${n.name}/)`;
const byName = (data, name) => data.networks.find((n) => n.name === name) ?? (() => { throw new Error(`unknown network ${name}`); })();

// network=local is the stack local-dev.toml deploys on a fresh anvil.
function exportsBlock(data, args) {
  const n = args.network === 'local' ? { fromBlock: 0 } : byName(data, args.network);
  const g = args.network === 'local' ? data.local.contracts : data.groups[n.group].contracts;
  const values = {
    RPC_URL: args.rpc ?? n.rpc,
    IDENTITY_REGISTRY: g.identity_registry,
    HANDLE_ESCROW: g.handle_escrow,
    FROM_BLOCK: n.fromBlock,
    PRIVATE_KEY: ANVIL_KEY,
  };
  const vars = (args.vars ?? 'RPC_URL,IDENTITY_REGISTRY,HANDLE_ESCROW,FROM_BLOCK').split(',');
  return ['```sh', ...vars.map((v) => `export ${v}=${values[v]}`), '```'].join('\n');
}

const RENDER = {
  addresses(data, { group }) {
    const contracts = group === 'local' ? data.local.contracts : data.groups[group].contracts;
    return ['| Contract | Address |', '| --- | --- |',
      ...Object.entries(contracts).map(([k, a]) => `| ${contractName(k, data, group)} | ${code(a)} |`)].join('\n');
  },
  exceptions(data) {
    return ['| Contract | Network | Address | Why |', '| --- | --- | --- | --- |',
      ...data.exceptions.map((e) => `| ${contractName(e.contract, data, byName(data, e.network).group)} | ${link(byName(data, e.network))} | ${e.address ? code(e.address) : 'none'} | ${e.note} |`)].join('\n');
  },
  // The platforms get a column only while networks differ in them.
  table(data) {
    const platforms = (n) => n.platforms.join(', ');
    const same = new Set(data.networks.map(platforms)).size === 1;
    const cols = ['Network', 'Type', 'Chain id', ...(same ? [] : ['Platforms']), '`FROM_BLOCK`', 'RPC', 'Explorer'];
    const rows = data.networks.map((n) => [link(n), GROUPS[n.group], code(n.chainId), ...(same ? [] : [platforms(n)]), code(n.fromBlock), code(n.rpc),
      n.explorer ? `[${new URL(n.explorer).host}](${n.explorer})` : 'none listed']);
    const table = [`| ${cols.join(' | ')} |`, `|${' --- |'.repeat(cols.length)}`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
    const list = data.networks[0].platforms;
    return same ? `${table}\n\nOn every network, ${list.slice(0, -1).join(', ')} and ${list.at(-1)} accept bindings.` : table;
  },
  facts(data, { network }) {
    const n = byName(data, network);
    const g = data.groups[n.group].contracts;
    const explore = (a) => (n.explorer ? `[${code(a)}](${n.explorer}/address/${a})` : code(a));
    const rows = [
      ['Type', `${GROUPS[n.group]}; its contracts are at the [${n.group} addresses](/docs/reference/addresses/#${n.group}s)`],
      ['Chain id', code(n.chainId)],
      ['Accepts bindings from', n.platforms.join(', ')],
      ['`IdentityRegistry`', explore(g.identity_registry)],
      ['`HandleEscrow`', explore(g.handle_escrow)],
      ['`FROM_BLOCK`', `${code(n.fromBlock)}, the block \`IdentityRegistry\` was deployed in`],
      ['Explorer', n.explorer ? `[${new URL(n.explorer).host}](${n.explorer})` : 'none listed in ethereum-lists'],
      ...data.exceptions.filter((e) => e.network === n.name).map((e) => [contractName(e.contract, data, n.group), e.address ? explore(e.address) : 'not deployed']),
    ];
    return ['| | |', '| --- | --- |', ...rows.map(([k, v]) => `| ${k} | ${v} |`), '',
      'To run a guide here, set:', '', exportsBlock(data, { network })].join('\n');
  },
  exports: exportsBlock,
  owners(data) {
    const nets = (group) => (group === 'mainnet' ? 'Every [mainnet](/docs/reference/addresses/#mainnets)' : data.groups[group].networks.map((n) => byName(data, n).title).join(', '));
    return ['| Network | Owner of every libID contract |', '| --- | --- |',
      ...Object.keys(GROUPS).map((g) => `| ${nets(g)} | ${code(data.groups[g].owner)} |`)].join('\n');
  },
};

const BLOCK = /(<!-- generated: networks (\w+)((?: [\w-]+=\S+)*) -->\n)((?:(?!<!-- \/?generated)[\s\S])*?)(\n?<!-- \/generated -->)/g;
function fill(text, data) {
  return text.replace(BLOCK, (_, open, kind, args, _old, close) => {
    if (!RENDER[kind]) throw new Error(`unknown generated block ${kind}`);
    const params = Object.fromEntries(args.trim().split(/\s+/).filter(Boolean).map((a) => a.split('=')));
    return open + RENDER[kind](data, params) + '\n<!-- /generated -->';
  });
}

function pageTemplate(n, order) {
  return `---
title: ${n.title}
description: libID on ${n.title}.
sidebar:
  order: ${order}
---

<!-- generated: networks facts network=${n.name} -->
<!-- /generated -->
`;
}

function markdownFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? markdownFiles(join(dir, e.name)) : /\.mdx?$/.test(e.name) ? [join(dir, e.name)] : []);
}

// Every address the sources know, so a page cannot type one by hand.
function knownAddresses(data) {
  const all = new Set();
  const walk = (v) => {
    if (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v)) all.add(v.toLowerCase());
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(data);
  return all;
}

const data = await load();
const check = process.argv.includes('--check');
const problems = [];
const json = JSON.stringify(data, null, 2) + '\n';
if (!existsSync(jsonPath) || readFileSync(jsonPath, 'utf8') !== json) {
  if (check) problems.push(`${relative(site, jsonPath)} is out of date`);
  else writeFileSync(jsonPath, json);
}
data.networks.forEach((n, i) => {
  const page = join(pagesDir, 'networks', `${n.name}.md`);
  if (existsSync(page)) return;
  if (check) problems.push(`docs/pages/networks/${n.name}.md is missing`);
  else writeFileSync(page, pageTemplate(n, i + 1));
});
const known = knownAddresses(data);
for (const file of [...markdownFiles(pagesDir), snippetsCheck]) {
  const text = readFileSync(file, 'utf8');
  const next = file.endsWith('.mjs') ? text : fill(text, data);
  if (next !== text) {
    if (check) problems.push(`${relative(join(site, '..'), file)}: a generated block is out of date`);
    else writeFileSync(file, next);
  }
  const opened = next.match(/<!-- generated: networks/g)?.length ?? 0;
  const filled = [...next.matchAll(BLOCK)].length;
  if (opened !== filled) problems.push(`${relative(join(site, '..'), file)}: a generated block has no \`<!-- /generated -->\``);
  const outside = next.replace(BLOCK, '');
  for (const m of outside.matchAll(/0x[0-9a-fA-F]{40}\b/g)) {
    if (known.has(m[0].toLowerCase())) problems.push(`${relative(join(site, '..'), file)}: types ${m[0]} by hand; use a generated block`);
  }
}
if (problems.length) {
  console.error(problems.join('\n') + (check ? '\nRun `node scripts/networks.mjs` in site/ to regenerate.' : ''));
  process.exit(1);
}
console.log(check ? 'Network data is current.' : `Wrote ${relative(site, jsonPath)} and the generated blocks.`);
