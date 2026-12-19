import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  auditBase, checkCargo, checkDdl, checkE2e, checkVitest, cleanBuildEnv, coldStartState,
  evaluateVerdict, inspectBuild, parseManifest, parseSpike, readBuildEnv, runAcceptance, validateManifest, verifyDevice, WL_BASE,
} from './v12-m2-acceptance.mjs';

const at = (root, file) => path.join(root, file);
const ROOT = path.resolve('/fixture/repo');
const TMP = path.resolve('/fixture/temp');
const RELAY_BIN = `debug/kordox-relay${process.platform === 'win32' ? '.exe' : ''}`;
const MEDIA = path.resolve('/fixture/media');
const BENCH_MEDIA = path.resolve('/fixture/bench');
const HEAD = '1'.repeat(40);
const FREEZE = '2'.repeat(40);
const COMMIT_B = '3'.repeat(40);
const HASH = (bytes) => createHash('sha256').update(bytes).digest('hex');
const NOW = Date.UTC(2026, 11, 15, 12);
const CLOCK = () => NOW;
const OS = { win32: 'windows', linux: 'linux', darwin: 'macos' }[process.platform];
const ISO = '2026-12-09T13:15:05.826Z';
const OUTPUT = 'target/v12-m2-acceptance.json';
const LOG = 'target/v12-m2-acceptance/logs/';
const CCP_LIST = ['test', '--locked', '-p', 'arr-ccp', '--', '--ignored', '--list'];
const CCP_TEST = ['test', '--locked', '-p', 'arr-ccp', '--', '--exact', '--skip', 'noise::tests::regenerate_vectors', '--skip', 'regenerate_vectors'];
const ALLOW = 'scripts/oss-hygiene.allowlist.json';
const SECRET_SCAN = 'scripts/secret-scan.mjs';
const FE = 'scripts/fe-bundle-baseline.m1.json';
const MANIFEST = 'docs/V1.2/m2/device-matrix/manifest.json';
const REPORT = 'docs/V1.2/m2/acceptance-report.md';
const SPIKE = 'docs/V1.2/m2/spike-report.md';
const DDL = 'crates/arr-kernel/migrations/0012_v12_m2_companion.sql';
const BENCH = 'companion/bench/hello-shell';
const RESULTS = `${BENCH}/results.json`;
const P02 = 'target/companion-e2e/metrics';
const STALE = 'src/modules/companion/DecisionCompanionSection.stale.test.tsx';
const BUILD_DIST = 'target/companion-dist';
const CHECKOUTS = at(ROOT, '.git/worktrees');

// The producer results and unannotated migration are read-only inputs; each run uses a private in-memory snapshot.
// The frozen M2 script (V4-19) checks the M2 baseline d6052f3c, so the migration drops later M3 annotations and the
// P02 titles below are a static M2 snapshot of ac{1..4}.spec.ts matching the script's own P02_TITLES one-to-one:
// ac3.spec.ts (M3) and ac2.spec.ts (M4 #/race and #/memory smoke) have since evolved on disk.
const source = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const BASE_RESULTS = JSON.parse(source(RESULTS));
const MARKER = '-- shape kept verbatim';
const BASE_DDL = source(DDL).replace(/[ \t]+-- shape kept verbatim[ \t]*$/gm, '');
const SQL = BASE_DDL.replace(/^(\s*(?:note|request_id)\s+TEXT CHECK \(.*length.*,\s*)$/gm, `$1 ${MARKER}`);
const P02_TITLES = [
  [
    "relay disabled: Tailnet WSS only, zero relay traffic, unreachable hint within 10 s, Cache Storage holds only the app shell",
    "(a) controllable close: 20 rounds, P95 ≤ 3 s, 0 lost / 0 duplicated, per-round relay evidence",
    "(b) silent blackhole: 20 rounds, P95 ≤ 3 s, 0 lost / 0 duplicated, per-round relay evidence",
  ],
  [
    "@ references come only from project.files.search of an authorised project; foreign project, traversal and unsearched refs are refused with zero writes",
    "MC tiles: quick ask / plan-only are T1 slide confirms, sandbox / race are T2 biometrics; direct and advanced are hidden without direct_write_dispatch; notBefore → -32602; budget cap enforced; zero writes",
    "quick ask (run.start) and plan-only (orch.start plan_only) really dispatch after a T1 slide confirm",
    "T2 modes (sandbox delivery / race) enter the WYSIWYS screen with a registered passkey",
    "dispatch switch off on the computer greys out the whole composer and the gateway refuses dispatch; switching it back on restores both",
    "budget.warn (80 %) and budget.exceeded come from real span_usage; M4 renders the exceeded card; raise_budget is a T2 signature — over the device cap refused, within the cap committed once",
  ],
  [
    "desktop first → the phone submission hits DECISION_STALE with the complete winner detail; zero writes for the loser",
    "phone first → the desktop resolution is refused as stale; the phone is the only committed winner",
    "gap: true on the first hello → full inbox refresh; events produced while disconnected are replayed as “已补齐 N 条” after reconnecting",
    "the phone submits on M3 after the desktop already resolved → M9 shows “已在 电脑 于 HH:mm 处理” with state / rev / channel / time / choice",
  ],
  [
    "revocation reaches the phone in < 1 s per round: wipe IndexedDB keys, back to M1, first T1 afterwards refused",
    "no WebAuthn off switch anywhere; source and build never mention requireWebauthnT2 / notBefore; the gateway reports the lock",
    "without a registered passkey every T2 action is refused by the gateway (TierExceeded): no WYSIWYS prompt, no challenge, zero business writes",
    "a valid ≤ 64 B count shows only “Kordox：N 项待你处理”; every malformed payload shows no notification",
    "T2 orch.start{sandbox_write} through the real M7 screen: field-by-field view, local digests equal the gateway challenge, one business write",
    "negative matrix: nonce replay over a new outer session, TTL at 119/120/121 s, ≥ 8 concurrent same-nonce submissions, UV = 0, wrong RP ID, changed digest, missing assertion — each refused on its real branch with zero business writes",
    "partial-T3: merge.apply with > 50 out-of-scope paths (truncated summary restored from merge.preview pages, pathsDigest bound) and worktree.discard{snapshot} complete with WebAuthn + the 4-digit code",
    "merge.rollback succeeds inside the 15 min window and is refused (RollbackWindowClosed → pc_only) after it; a counter rollback auto-revokes on the same path",
  ],
];

const notFound = (name) => Object.assign(new Error(`Missing ${name}`), { code: 'ENOENT' });
const exists = (name) => Object.assign(new Error(`Exists ${name}`), { code: 'EEXIST' });

class MemoryFs {
  nodes = new Map();
  fds = new Map();
  ops = [];
  ino = 100n;
  nextFd = 0;
  nextTmp = 0;
  intercept = () => {};

  constructor() {
    this.realpathSync = { native: (file) => {
      const key = path.resolve(file);
      this.event('realpath', key);
      const item = this.get(key);
      return item.kind === 'link' ? this.realpathSync.native(item.destination) : key;
    } };
  }

  event(op, file, node) {
    this.ops.push([op, file]);
    this.intercept(op, file, node);
  }

  get(name) {
    const value = this.nodes.get(path.resolve(name));
    if (!value) throw notFound(name);
    return value;
  }

  newNode(kind, bytes = Buffer.alloc(0)) {
    return { kind, bytes, info: {
      dev: 10n, ino: ++this.ino, mode: kind === 'file' ? 0o100644n : 0o040755n,
      nlink: 1n, size: BigInt(bytes.length), ctimeNs: 1n, mtimeNs: 1n,
      isFile: () => kind === 'file', isDirectory: () => kind === 'dir', isSymbolicLink: () => kind === 'link',
    } };
  }

  mkdirSync(name, opts = {}) {
    const key = path.resolve(name);
    this.event('mkdir', key);
    if (this.nodes.has(key)) {
      if (opts.recursive && this.get(key).kind === 'dir') return;
      throw exists(key);
    }
    const parent = path.dirname(key);
    if (parent !== key && !this.nodes.has(parent)) {
      if (!opts.recursive) throw notFound(parent);
      this.mkdirSync(parent, opts);
    }
    this.nodes.set(key, this.newNode('dir'));
  }

  mkdtempSync(prefix) {
    const name = prefix + ++this.nextTmp;
    this.mkdirSync(name);
    return name;
  }

  seed(name, data) {
    this.mkdirSync(path.dirname(name), { recursive: true });
    this.writeFileSync(name, data);
  }

  json(name, data) {
    this.seed(name, JSON.stringify(data) + '\n');
  }

  lstatSync(name) {
    const key = path.resolve(name);
    this.event('lstat', key);
    return { ...this.get(key).info };
  }

  openSync(name, flags) {
    const key = path.resolve(name);
    this.event('open', key);
    if (flags === 'wx') this.writeFileSync(key, '', { flag: 'wx' });
    const node = this.get(key);
    const fd = ++this.nextFd;
    this.fds.set(fd, { key, node, offset: 0 });
    this.event('opened', key, node);
    return fd;
  }

  fstatSync(fd) {
    const entry = this.fds.get(fd);
    this.event('fstat', entry.key, entry.node);
    return { ...entry.node.info };
  }

  closeSync(fd) {
    assert.ok(this.fds.delete(fd));
  }

  readSync(fd, buffer, offset, length) {
    const entry = this.fds.get(fd);
    this.event('read', entry.key, entry.node);
    const size = entry.node.bytes.copy(buffer, offset, entry.offset, entry.offset + length);
    entry.offset += size;
    return size;
  }

  writeFileSync(name, data, opts = {}) {
    const file = typeof name === 'number' ? this.fds.get(name).key : path.resolve(name);
    this.event('write', file);
    if (opts.flag === 'wx' && this.nodes.has(file)) throw exists(file);
    assert.equal(this.get(path.dirname(file)).kind, 'dir');
    const bytes = Buffer.from(data);
    const node = typeof name === 'number' ? this.fds.get(name).node : this.nodes.get(file) ?? this.newNode('file', bytes);
    node.bytes = bytes;
    Object.assign(node.info, { size: BigInt(bytes.length), mtimeNs: node.info.mtimeNs + 1n });
    this.nodes.set(file, node);
  }

  unlinkSync(name) {
    this.event('unlink', path.resolve(name));
    if (!this.nodes.delete(path.resolve(name))) throw notFound(name);
  }

  renameSync(from, to) {
    const node = this.get(from);
    this.event('rename', path.resolve(to), node);
    this.nodes.delete(path.resolve(from));
    this.nodes.set(path.resolve(to), node);
    this.event('renamed', path.resolve(to), node);
  }

  readdirSync(name) {
    return [...this.nodes.keys()].filter((key) => key !== path.resolve(name) && path.dirname(key) === path.resolve(name)).map((key) => path.basename(key));
  }

  cpSync(from, to, opts) {
    if (!opts.filter(from, to)) return;
    const node = this.get(from);
    this.event('copy', to);
    if (node.kind === 'dir') {
      this.mkdirSync(to, { recursive: true });
      for (const name of this.readdirSync(from)) this.cpSync(at(from, name), at(to, name), opts);
    } else this.seed(to, node.bytes);
  }

  rmSync(name) {
    const key = path.resolve(name);
    this.event('remove-tree', key);
    for (const item of [...this.nodes.keys()]) {
      if (item === key || item.startsWith(key + path.sep)) this.nodes.delete(item);
    }
  }

  link(name, destination) {
    this.mkdirSync(path.dirname(name), { recursive: true });
    this.nodes.set(path.resolve(name), { ...this.newNode('link'), destination });
  }
}

function buildFixture(fs, root, { marker = 'a'.repeat(64), invalid = false } = {}) {
  const dist = at(root, BUILD_DIST);
  const files = new Map([
    ['assets/main.js', `globalThis.__KORDOX_PWA_ENTRY_ID__="${marker}";\nconsole.log(1);\n`],
    ['assets/shared.js', 'export const n = 1;\n'],
    ['index.html', '<script type="module" src="/assets/main.js"></script>\n'],
    ['sw.js', 'void 0;\n'],
  ]);
  const evidence = [...files].map(([file, text]) => ({ path: file, bytes: Buffer.byteLength(text), sha256: HASH(text) }));
  const buildHash = HASH(evidence.map(({ path, sha256 }) => `${path}\t${sha256}\n`).join(''));
  for (const [file, value] of files) fs.seed(at(dist, file), value);
  fs.json(at(dist, 'build-info.json'), {
    schema: 'kordox.companion-build-info/1', buildHash: invalid ? 'f'.repeat(64) : buildHash,
    files: evidence, precache: ['assets/main.js', 'assets/shared.js', 'index.html'],
  });
  fs.json(at(dist, '.vite/manifest.json'), {
    'index.html': { isEntry: true, file: 'assets/main.js', imports: ['_shared.js'] },
    '_shared.js': { file: 'assets/shared.js' },
  });
  return { buildHash, entryPath: 'assets/main.js', entryMarker: marker, scripts: evidence.slice(0, 2) };
}

function deviceFixture(fs, build, route = 'A-prime') {
  const classes = [
    ['ios17', 'ios17-pwa', 'iOS 17.5', 'Safari 17'],
    ['ios18', 'ios18-pwa', 'iOS 18.0', 'Safari 18'],
    ['android', 'android-chrome', 'Android 15', 'Chrome 132'],
  ];
  const measures = [
    { switchCount: 20, failoverP95Ms: 3_000, lost: 0, duplicated: 0, directOnlyPaths: route === 'A' ? ['lan', 'tailnet'] : ['tailnet'],
      relayConnsWhenOff: 0, offlineHintMs: 10_000 },
    { modesDispatched: ['plan_only', 'sandbox_write', 'race'], budgetCap: 2_000, budgetCardShown: true, unauthorizedProjectHidden: true, directHiddenWithoutGrant: true },
    { clicks: 10, bothReceiptsVisible: 10, staleWithActorAndTime: true },
    { authenticator: 'face-id', t2MergeSigned: true, t3DiscardWithSnapshotSigned: true, revokeToDropMs: 1_000 },
  ];
  const entries = measures.flatMap((measured, ac) => classes.map(([short, klass, os, browser], index) => {
    const id = `dm-ac${ac + 1}-${short}-01`;
    const file = `${id}.mp4`;
    fs.seed(at(MEDIA, file), id);
    return {
      id, ac: `AC-${ac + 1}`, scenario: 'synthetic test row', device: { class: klass, os, browser, installMode: 'home-screen' },
      gatewayOs: index === 1 ? 'macos' : 'windows-11', gatewayCommit: FREEZE, pwaBuildHash: build.buildHash,
      media: { file, sha256: HASH(id), bytes: id.length, durationSec: 1 },
      measured: { ...structuredClone(measured), ...(ac === 3 && index === 1 ? { authenticator: 'fingerprint' } : {}) },
      privacyChecked: true, verdict: 'pass', recordedAt: ISO, operatorRole: 'qa-a',
    };
  }));
  const manifest = { schema: 'kordox.v12-m2-device-matrix/1', directRoute: route, entries };
  const runtime = {
    schema: 'kordox.v12-m2-pwa-runtime/1',
    entries: entries.map(({ id }, i) => ({ id, navigationId: `nav-${i}`, entryPath: build.entryPath, entryMarker: build.entryMarker,
      m10BuildHash: build.buildHash, debugSha256: HASH(`fixture-${id}`), scripts: structuredClone(build.scripts) })),
  };
  const controlled = {
    schema: 'kordox.v12-m2-pwa-build-env/1', osFamily: OS, node: 'v24.18.0',
    env: { KORDOX_COMPANION_BASE: '/preview/', VITE_COMPANION_RP_ID: 'pwa-preview.example.com' },
  };
  fs.json(at(MEDIA, 'pwa-build-env.json'), controlled);
  fs.json(at(MEDIA, 'pwa-runtime.json'), runtime);
  return { manifest, runtime, controlled };
}

function summary(values) {
  const nums = [...values].sort((a, b) => a - b);
  const n = nums.length;
  return { n, min: nums[0], p50: nums[Math.ceil(n * 0.5) - 1], p95: nums[Math.ceil(n * 0.95) - 1], max: nums.at(-1) };
}

function p02Fixture(ac) {
  const docs = new Map();
  const spec = `ac${ac}.spec.ts`;
  const specs = P02_TITLES[ac - 1].map((title, i) => ({
    title, id: `ac${ac}t${i}`, file: spec, ok: true, tests: [{ status: 'expected', expectedStatus: 'passed', annotations: [],
      results: [{ status: 'passed', retry: 0, errors: [], attachments: [] }] }],
  }));
  const put = (name, i, doc) => {
    const file = `${P02}/${name}.json`;
    const attachments = specs[i].tests[0].results[0].attachments;
    const entry = { name: `${name}.json`, contentType: 'application/json', body: '' };
    const prior = attachments.findIndex((item) => item.name === entry.name);
    if (prior >= 0) attachments.splice(prior, 1);
    const bytes = Buffer.from(JSON.stringify(doc) + '\n');
    entry.body = bytes.toString('base64');
    attachments.push(entry);
    docs.set(file, bytes);
  };
  const get = (name) => JSON.parse(docs.get(`${P02}/${name}.json`));
  if (ac === 1) {
    put('v02', 0, { unreachableHintMs: 9, budgetMs: 10_000, relayRound: 1, relayConnections: 0, relayForwardedFrames: 0,
      shellCache: 'kordox-shell-0123456789abcdef', cachedEntries: 8, nonShellRequests: 22 });
    for (const [i, mode] of ['close', 'blackhole'].entries()) {
      const samples = Array.from({ length: 20 }, (_, i) => ({
        round: i + 1, latencyMs: i === 19 ? 3_400 : 290 + i, ackMs: 7, firstMissingSeq: 10, finalSeq: 20, resumedFrom: 8,
        replayed: 12, events: 6, eventsPerSecond: 20, relayRound: i + 2, mailboxHash: 'abcd12345678\u2026', gwFrames: 2, appFrames: 3,
      }));
      put(`v01-${mode}`, i + 1, { mode, rounds: 20, clock: 'performance.now()', p95BudgetMs: 3_000,
        summary: summary(samples.map((sample) => sample.latencyMs)), samples });
    }
  } else if (ac === 2) {
    put('v03-search', 0, {
      authorizedProjectCount: 1, ownPaths: ['src/main.ts'], foreignCode: 'GUARD_FORBIDDEN', foreignReason: 'OutsideProjectScope',
      traversalRefused: true, unsearchedRefused: true, escapingRefused: true,
      foreignRunCode: 'GUARD_FORBIDDEN', foreignRunReason: 'OutsideProjectScope', zeroWritesConfirmed: true,
    });
    put('v05-modes', 1, {
      tiles: { quickAsk: 'slide', planOnly: 'slide', sandbox: 'biometric', race: 'biometric' },
      hiddenWithoutGrant: ['direct_write_dispatch', 'advanced'], budgetCapMax: 200_000, notBeforeRpcCode: -32602,
      notBeforeData: { field: 'notBefore', reason: 'reserved' }, budgetCapCode: 'GUARD_FORBIDDEN',
      budgetCapReason: 'BudgetCapExceeded', zeroWritesConfirmed: true,
    });
    put('v05-t1-dispatch', 2, {
      rawRunStartOk: true, rawOrchPlanOnlyOk: true, uiDispatches: [
        { title: '只读快问', action: 'run.start', requestId: 'test-start', webauthnUsed: false, businessWrites: 1 },
        { title: '仅出规划卡', action: 'run.dispatch', requestId: 'test-dispatch', webauthnUsed: false, businessWrites: 1 },
      ],
    });
    put('v05-t2-entry', 3, { mode: 'sandbox_write', action: 'orch.start', wysiwysEntered: true });
    put('v05-dispatch-switch', 4, {
      disabledDeviceFlag: 0, helloAllowTaskDispatchWhenOff: false, gatewayRefusalCode: 'GUARD_FORBIDDEN',
      gatewayRefusalReason: 'TaskDispatchDisabled', zeroWritesWhenOff: true, restoredDeviceFlag: 1, uiRestoredEnabled: true,
    });
    put('v05-budget-cards', 5, {
      warn: { consumedTokens: 80_000, maxTokens: 100_000, opens: 'budget', hasDecisionId: false, spanUsageDelta: 1, decisionsDelta: 0 },
      exceeded: { consumedTokens: 100_000, maxTokens: 100_000, opens: 'budget', tier: 't2', rev: 0, raisesRaiseBudgetOption: true,
        spanUsageDelta: 2, decisionsDelta: 1 },
      overCapRaise: { requestedMaxTokens: 200_001, rpcCode: 'GUARD_FORBIDDEN', rpcReason: 'MissingCapability', businessWrites: 0 },
      withinCapRaise: { committedMaxTokens: 110_000, webauthnUsed: true, businessWrites: 1,
        state: 'resolved', actorChannel: 'companion_direct', choice: 'raise_budget' },
    });
  } else if (ac === 3) {
    put('v06-desktop-first', 0, {
      direction: 'desktop_first', rounds: [1, 2, 3].map((round) => ({ round, desktopState: 'resolved', phoneRpcCode: 'DECISION_STALE',
        detail: { state: 'resolved', actorChannel: 'desktop', choice: 'stop', currentRev: round, resolvedAt: NOW + round },
        loserBusinessWrites: 0, winnerCount: 1, winnerChannel: 'desktop' })),
    });
    put('v06-phone-first', 1, {
      direction: 'phone_first', rounds: [1, 2, 3].map((round) => ({ round, phoneOk: true, phoneBusinessWrites: 1,
        desktopStatus: 400, desktopBusinessWritesAdded: 0, winnerState: 'resolved', winnerChannel: 'companion_direct', winnerCount: 1 })),
    });
    put('v06-resume-gap', 2, { gapInitialInboxCount: 3, outboxStart: 7, outboxTotal: 11, replayedCount: 4,
      resumedFrom: 7, afterSeq: 11, listedSeqs: [8, 9, 10, 11] });
    put('v06-m9-receipt', 3, {
      pendingSummaryType: 'decision.pending', pendingRev: 0, typedOptionIds: ['stop', 'resume'], recommendedIds: ['stop'],
      optionKeys: ['id', 'recommended', 'title'], desktopResolvedAt: NOW, staleState: 'resolved', shownClock: '20:00', expectedClock: '20:00',
      staleReason: 'DECISION_STALE', staleBusinessWrites: 0, zeroWritesConfirmed: true,
    });
  } else if (ac === 4) {
    const rounds = Array.from({ length: 5 }, (_, i) => ({ round: i + 1, latencyMs: 10 + i, ackMs: 2, t1Refused: 'handshake:closed' }));
    put('v04-revocation', 0, { budgetMs: 1_000, summary: summary(rounds.map((sample) => sample.latencyMs)), rounds });
    put('v07-hard-lock', 1, { sourceHits: 0, distHits: 0, routeHits: 0, gatewayLocked: true });
    put('v07-no-passkey-refused', 2, {
      uiRefused: true, wysiwysCount: 0, zeroWritesConfirmed: true,
      transports: ['merge.apply', 'orch.start'].map((method) => ({ method, rpcCode: 'GUARD_FORBIDDEN', rpcReason: 'TierExceeded',
        challengeIssued: false, businessWrites: 0 })),
    });
    put('v07-sw-push-privacy', 3, {
      validTitles: ['Kordox\uff1a3 \u9879\u5f85\u4f60\u5904\u7406', 'Kordox\uff1a99+ \u9879\u5f85\u4f60\u5904\u7406'],
      malformedCount: 10, malformedNotificationsShown: 0,
    });
    put('v07-orch-sandbox-t2', 4, { mode: 'sandbox_write', m7Entered: true, webauthnUsed: true, outcome: 'succeeded', businessWrites: 1 });
    put('v07-negative-matrix', 5, {
      noncesTested: true, replayRefused: true, boundary119Accepted: true, boundary120Accepted: false, boundary121Expired: true,
      concurrentSameNonceCount: 8, concurrentSucceededCount: 1, uv0Refused: true, wrongRpIdRefused: true, changedDigestRefused: true,
      missingAssertionRefused: true, zeroExtraWritesConfirmed: true,
    });
    put('v07-partial-t3', 6, {
      mergeOutOfScopePathsCount: 51, mergeSucceeded: true, mergeBusinessWrites: 1,
      pathsDigestBound: true, pagesRestored: true, webauthnUsed: true, confirmCodeUsed: true,
      discardSnapshotSucceeded: true, discardBusinessWrites: 1,
    });
    put('v07-rollback-and-counter', 7, {
      inWindowSucceeded: true, inWindowBusinessWrites: 1, outOfWindowReason: 'RollbackWindowClosed', counterRegressClosed: true,
      closingReason: 'DEVICE_REVOKED', auditForbiddenReason: 'WebAuthnCounterRegressed', counterBusinessWrites: 0,
      deviceRevokeReason: 'counter_regressed',
    });
  }
  const report = { stats: { expected: specs.length, unexpected: 0, skipped: 0, flaky: 0 }, suites: [{ file: spec, specs: [], suites: [{ file: spec, specs }] }], errors: [] };
  return { docs, put, get, report, specs };
}

const cargoLine = (passed = 1, failed = 0, ignored = 0, ok = 'ok', filtered = 0) =>
  `test result: ${ok}. ${passed} passed; ${failed} failed; ${ignored} ignored; 0 measured; ${filtered} filtered out; finished in 0.00s\n`;
const cargoHeader = (name) => `     Running tests/${name}.rs (target/debug/deps/${name}-deadbeef)\n`;
const CCP_HEADERS = ('     Running unittests src/lib.rs (target/debug/deps/arr_ccp-deadbeef)\n' +
  ['crypto_vectors', 'deps_gate', 'export_bindings', 'frame_jcs_wire', 'no_io'].map(cargoHeader).join('') + '   Doc-tests arr_ccp\n')
  .replaceAll('/', '\\').replaceAll('\n', '\r\n');
const CCP_IGNORED_SECTIONS = [
  'noise::tests::regenerate_vectors: test\r\n\r\n1 test, 0 benchmarks',
  'regenerate_vectors: test\r\n\r\n1 test, 0 benchmarks',
  '0 tests, 0 benchmarks', '0 tests, 0 benchmarks',
  'regenerate_vectors: test\r\n\r\n1 test, 0 benchmarks',
  '0 tests, 0 benchmarks', '0 tests, 0 benchmarks', '',
];
const CCP_IGNORED_OUTPUT = CCP_IGNORED_SECTIONS.join('\r\n');
const ccpSummary = ({ passed = 4, ignored = 0, filtered = 1, frameFiltered = 1, noIoFiltered = 0 } = {}) => [
  cargoLine(passed, 0, ignored, 'ok', filtered), cargoLine(5, 0, 0, 'ok', 1), cargoLine(), cargoLine(),
  cargoLine(9, 0, 0, 'ok', frameFiltered), cargoLine(2, 0, 0, 'ok', noIoFiltered), cargoLine(4),
].join('');
const result = (stdout = '', stderr = '', status = 0) => ({ stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), status });
const goodOss = () => ({ summary: { violations: 0, expired: 0, stale: 0, skipped: 0 }, hits: [], skipped: [] });
const goodBudget = () => ({ schema: 'kordox.companion-bundle-budget/1', tier: 'A', pass: true });
const goodVitest = (names) => ({ success: true, numTotalTests: names.length, numPassedTests: names.length,
  numPendingTests: 0, numTodoTests: 0, numFailedTests: 0,
  testResults: names.map((name) => ({ name, status: 'passed', assertionResults: [{ status: 'passed' }] })) });

function fixture() {
  const fs = new MemoryFs();
  const vars = {};
  const calls = [];
  const messages = [];
  const temps = new Map();
  const registrations = new Map();
  const blobs = new Map();
  const trees = new Map();
  let head = HEAD;
  let diffFlag = false;
  let bindingFlag = false;
  let addedReport = false;
  let hooks = () => undefined;
  const tree = (ref) => {
    if (!trees.has(ref)) trees.set(ref, new Map());
    return trees.get(ref);
  };
  const put = (file, data, { ref = HEAD, mode = '100644', workspace = ref === head } = {}) => {
    const bytes = Buffer.from(data);
    const oid = HASH(bytes).slice(0, 40);
    tree(ref).set(file, { file, mode, oid });
    blobs.set(oid, bytes);
    if (workspace) fs.seed(at(ROOT, file), bytes);
  };
  const putJson = (file, data, opts) => put(file, JSON.stringify(data) + '\n', opts);
  const clone = (from, to) => trees.set(to, new Map(tree(from)));
  const treeText = (ref, requested) => [...tree(ref).values()]
    .filter(({ file }) => !requested || file === requested || file.startsWith(requested + '/'))
    .map(({ file, mode, oid }) => `${mode} blob ${oid}\t${file}\0`).join('');
  for (const folder of [ROOT, TMP, MEDIA, BENCH_MEDIA, CHECKOUTS]) fs.mkdirSync(folder, { recursive: true });
  fs.seed(at(CHECKOUTS, 'other-worker/gitdir'), '/different/tree/.git');
  fs.seed(at(ROOT, 'src/ipc/bindings/old.ts'), 'export {};\n');
  put('src/ipc/bindings/old.ts', 'export {};\n');
  put('companion/src/ccp/bindings/old.ts', 'export {};\n');
  put(ALLOW, '[{"path_glob":"docs/**","reason":"audited","expires":"never"}]\n');
  put(SECRET_SCAN, 'const permittedFixtures = [];\n');
  put(FE, '{"checks":[]}\n');
  put(DDL, SQL);
  putJson(RESULTS, { ...BASE_RESULTS, cold_start: { status: 'pending_qa_a' } });
  put('scripts/check-oss-hygiene.mjs', '/* fixture */\n');
  for (const file of ['scripts/license-boundary.mjs', 'scripts/deps-direction.mjs', 'scripts/fe-bundle-budget.mjs',
    'scripts/companion-bundle-budget.mjs', 'companion/scripts/build-info.mjs', 'companion/vite.config.ts',
    'companion/vite.sw.config.ts', 'companion/src/app/config.ts', 'companion/package.json', 'package.json', 'vite.config.ts']) {
    put(file, '/* fixture */\n');
  }
  put('scripts/deps-direction.allowlist.json', '{}\n');
  put(`${BENCH}/run.mjs`, '/* fixture */\n');
  put(`${BENCH}/compare.mjs`, '/* fixture */\n');
  put(`${BENCH}/README.md`, Array.from({ length: 147 }, () => 'fixture').join('\n') + '\n');
  put('docs/V1.2/m2/vectors/frame-v1.json', '{}\n');
  put('companion/playwright.config.ts', '/* fixture */\n');
  put('companion/tests/e2e/support/metrics.ts', '/* fixture */\n');
  for (const ac of [1, 2, 3, 4]) put(`companion/tests/e2e/ac${ac}.spec.ts`, '/* fixture */\n');
  for (const project of ['', 'companion/']) {
    const packages = {};
    for (const dep of project ? ['@playwright/test', 'vite', 'vitest'] : ['eslint', 'vite', 'vitest']) {
      const name = `node_modules/${dep}`;
      packages[name] = { version: '1.0.0' };
      fs.json(at(ROOT, `${project}${name}/package.json`), packages[name]);
    }
    const lock = { lockfileVersion: 3, packages };
    putJson(`${project}package-lock.json`, lock);
    fs.json(at(ROOT, `${project}node_modules/.package-lock.json`), lock);
  }
  const baseResults = tree(HEAD).get(RESULTS);
  tree('194f314').set(RESULTS, baseResults);
  clone(HEAD, WL_BASE);

  function useDevice(route = 'A-prime', { missingReport = true, platform = process.platform } = {}) {
    const built = buildFixture(fs, TMP);
    const device = deviceFixture(fs, built, route);
    const families = { win32: 'windows', linux: 'linux', darwin: 'macos' };
    device.controlled.osFamily = families[platform];
    fs.json(at(MEDIA, 'pwa-build-env.json'), device.controlled);
    put(SPIKE, route === 'A' ? '## Conclusion\n\n**GO**\n' : '## Conclusion\n\n**NO-GO \u2192 A\u2032**\n');
    clone(HEAD, FREEZE);
    putJson(MANIFEST, device.manifest);
    if (!missingReport) {
      clone(HEAD, COMMIT_B);
      head = COMMIT_B;
      put(REPORT, `commit_a = ${HEAD}; H5-5a SHA-256 = ${'f'.repeat(64)}\n`, { ref: head });
      addedReport = true;
    }
    return device;
  }

  function measure({ approved = false, change = () => {} } = {}) {
    vars.KORDOX_V12_M2_BENCH_EVIDENCE_DIR = BENCH_MEDIA;
    const candidate = { ...structuredClone(BASE_RESULTS), cold_start: { status: 'measured', operator: 'qa-a' } };
    for (const variant of ['a-preact', 'b-react19']) fs.json(at(BENCH_MEDIA, `${variant}.package-lock.json`), { lockfileVersion: 3 });
    if (approved) {
      candidate.build = { ...candidate.build, base_commit: FREEZE, worktree_dirty: false, node: 'v24.18.0', platform: 'win32-x64' };
      candidate.size['a-preact'].entry_js.raw_bytes += 1;
      candidate.measured_at = ISO;
      const original = { ...candidate, cold_start: { status: 'pending_qa_a' } };
      fs.json(at(BENCH_MEDIA, 'original.json'), original);
      const approvals = {
        schema: 'kordox.v12-m2-rq18-approval/1', approvalId: 'test-approval', sourceCommit: FREEZE, measuredAt: ISO,
        node: 'v24.18.0', platform: 'win32-x64', originalSha256: HASH(fs.get(at(BENCH_MEDIA, 'original.json')).bytes),
        locks: Object.fromEntries(['a-preact', 'b-react19'].map((variant) =>
          [variant, HASH(fs.get(at(BENCH_MEDIA, `${variant}.package-lock.json`)).bytes)])),
      };
      fs.json(at(BENCH_MEDIA, 'approval.json'), approvals);
      const readme = Array.from({ length: 147 }, () => 'fixture');
      readme[28] = `RQ-18 approval: test-approval; record SHA-256: ${HASH(fs.get(at(BENCH_MEDIA, 'approval.json')).bytes)}`;
      put(`${BENCH}/README.md`, readme.join('\n') + '\n', { ref: head });
      if (!trees.has(FREEZE)) clone(head, FREEZE);
    }
    change(candidate);
    putJson(RESULTS, candidate, { ref: head });
    return candidate;
  }

  function git(args, opts) {
    const [command, sub, ...rest] = args;
    if (command === 'rev-parse') {
      if (sub === '--verify') {
        const ref = rest[0].replace('^{commit}', '');
        return result(`${ref === 'HEAD' ? head : ref}\n`);
      }
      if (sub === '--absolute-git-dir') return result(`${registrations.get(opts.cwd)}\n`);
      return result(`${at(ROOT, '.git')}\n`);
    }
    if (command === 'merge-base') return result();
    if (command === 'ls-tree') {
      const sep = args.indexOf('--');
      const ref = args.slice(1, sep < 0 ? args.length : sep).find((arg) => !arg.startsWith('-'));
      return result(treeText(ref, sep < 0 ? null : args[sep + 1]));
    }
    if (command === 'cat-file') {
      if (sub === 'blob') return result(blobs.get(rest[0]));
      return result(Buffer.concat(opts.input.trim().split('\n').flatMap((oid) => {
        const bytes = blobs.get(oid);
        return [Buffer.from(`${oid} blob ${bytes.length}\n`), bytes, Buffer.from('\n')];
      })));
    }
    if (command === 'log') return result(`${args.at(-1) === REPORT ? COMMIT_B : HEAD}\n`);
    if (command === 'rev-list') return result(rest.at(-1) === COMMIT_B ? `${COMMIT_B} ${HEAD}\n` : `${HEAD} ${FREEZE}\n`);
    if (command === 'show') return result(`${Math.floor(Date.parse(ISO) / 1_000) - 10}\n`);
    if (command === 'diff' && args.includes('--name-status')) return result(`A\0${addedReport && args.at(-1) === COMMIT_B ? REPORT : MANIFEST}\0`);
    if (command === 'status') {
      if (args.includes(FE) && diffFlag) return result(` M ${FE}\n`);
      if (args.includes('src/ipc/bindings') && bindingFlag) return result(' M src/ipc/bindings/old.ts\n');
      return result();
    }
    if (command === 'worktree') {
      if (sub === 'add') {
        const [temp, ref] = args.slice(-2);
        const directory = at(CHECKOUTS, path.basename(temp));
        temps.set(temp, ref);
        registrations.set(temp, directory);
        fs.seed(at(directory, 'gitdir'), at(temp, '.git') + '\n');
      } else if (sub === 'remove') {
        const temp = args.at(-1);
        fs.rmSync(temp);
        fs.rmSync(registrations.get(temp));
      } else assert.fail(`Unexpected worktree command ${sub}`);
    }
    return result();
  }

  function run(program, args, opts) {
    calls.push({ program, args, ...opts });
    const { cwd } = opts;
    const simulated = hooks(program, args, opts);
    if (simulated) return simulated;
    if (args[0] === '--version') return result(program === 'node' ? 'v24.18.0\n' : `${program} 1.0.0\n`);
    if (program === 'git') return git(args, opts);
    if (program === 'cargo') {
      if (args[0] === 'tree') return result('arr-mod-companion v0.1.0\nserde v1.0.0\n');
      if (args[0] === 'build') {
        fs.seed(at(opts.env.CARGO_TARGET_DIR, RELAY_BIN), 'fixture relay binary');
        return result();
      }
      const targets = args.flatMap((arg, i) => arg === '--test' ? [args[i + 1]] : []);
      if (args[2] === '-p' && args[3] === 'arr-ccp') {
        if (args.includes('--list')) {
          assert.deepEqual(args, CCP_LIST);
          return result(CCP_IGNORED_OUTPUT, CCP_HEADERS);
        }
        assert.deepEqual(args, CCP_TEST);
        return result(ccpSummary(), CCP_HEADERS);
      }
      if (args.includes('--exact')) {
        if (args.includes('export_bindings') && args.includes('crates/arr-ccp/Cargo.toml')) {
          assert.ok(!fs.nodes.has(at(cwd, 'companion/src/ccp/bindings')));
          fs.seed(at(cwd, 'companion/src/ccp/bindings/old.ts'), 'export {};\n');
        }
        return result('test export_bindings ... ok\n' + cargoLine());
      }
      return result(targets.length ? targets.map(() => cargoLine()).join('') : cargoLine(), targets.map(cargoHeader).join(''));
    }
    if (program === 'npm') {
      if (args[3] === 'e2e') {
        const ac = Number(/ac(\d)\.spec/.exec(args[5])[1]);
        const { report, docs } = p02Fixture(ac);
        fs.json(opts.env.PLAYWRIGHT_JSON_OUTPUT_FILE, report);
        for (const [metric, bytes] of docs) fs.seed(at(cwd, metric), bytes);
      } else if (args[3] === 'test') {
        fs.json(at(cwd, 'target/v12-m2-input/V-11.pwa.vitest.json'), goodVitest(['tests/unit/vectors.test.ts', 'tests/unit/crypto.test.ts']));
      } else if (args[3] === 'build') buildFixture(fs, cwd);
      return result();
    }
    if (program === 'npx') {
      if (args[0] === 'vitest') fs.json(at(cwd, 'target/v12-m2-input/AC-3.2.vitest.json'), goodVitest([STALE]));
      return result();
    }
    if (program === 'node') {
      if (args[0].includes('check-oss-hygiene')) return result(JSON.stringify(goodOss()));
      if (args[0].includes('license-boundary')) return result(JSON.stringify({ rules: { 'LB-1': true, 'LB-2': true, 'LB-3': true, 'LB-4': true } }));
      if (args[0].includes('companion-bundle-budget')) return result(JSON.stringify(goodBudget()));
      if (args[0] === `${BENCH}/run.mjs`) {
        for (const variant of ['a-preact', 'b-react19']) fs.mkdirSync(at(cwd, `target/companion-hello-shell/${variant}`), { recursive: true });
      }
      if (args.includes(`${BENCH}/compare.mjs`)) {
        if (args.includes('--check')) {
          return result('', '', JSON.parse(fs.get(at(cwd, RESULTS)).bytes).cold_start.status === 'measured' ? 0 : 1);
        }
        const approvalFile = fs.nodes.get(at(BENCH_MEDIA, 'original.json'));
        const payload = approvalFile ? JSON.parse(approvalFile.bytes) : structuredClone(BASE_RESULTS);
        payload.build.base_commit = temps.get(cwd);
        payload.build.worktree_dirty = false;
        payload.measured_at = args.includes('--skip-build') ? ISO : new Date(NOW).toISOString();
        fs.json(at(cwd, RESULTS), payload);
      }
      return result();
    }
    assert.fail(`Unexpected command ${program} ${args.join(' ')}`);
  }

  fs.ops = [];
  return {
    fs, vars, calls, messages, put, putJson, useDevice, measure, run, git, tree, clone, temps, registrations,
    onRun: (fn) => { hooks = fn; },
    driftBaseline: () => { diffFlag = true; },
    driftBindings: () => { bindingFlag = true; },
    execute: (args = [], override = {}) => runAcceptance(args, {
      root: ROOT, temp: TMP, fs, run, env: vars, node: 'v24.18.0', arch: 'x64', now: CLOCK,
      emit: (message) => messages.push(message), warn: (message) => messages.push(message), ...override,
    }),
  };
}

const strict = ['--strict', '--media-dir', MEDIA];
const gate = (run, id) => run.result?.gates.find((gate) => gate.id === id);
const artifact = (f, name) => f.fs.nodes.get(at(ROOT, name))?.bytes;
const hasE2e = (f) => f.calls.some(({ args }) => args.includes('e2e'));
function outcome(f, args, exitCode, verdict, override) {
  const observed = f.execute(args, override);
  const detail = observed.result?.gates.filter(({ verdict }) => verdict === 'fail').map(({ id }) =>
    `${id}: ${artifact(f, `${LOG}${id}.log`)?.toString().trim()}`).join('\n');
  assert.equal(observed.exitCode, exitCode, [f.messages.join('\n'), detail, artifact(f, `${LOG}device.log`)?.toString()].join('\n'));
  if (verdict) assert.equal(observed.result?.verdict, verdict, artifact(f, `${LOG}device.log`)?.toString());
  return observed;
}

test('T-01 invalid CLI arguments do not write artifacts', () => {
  const cases = [
    ['--unknown'], ['--ac', '5'], ['--ac'], ['--strict', '--no-pregates', '--media-dir', MEDIA],
    ['--strict'], ['--strict', '--ac', '1', '--media-dir', MEDIA], ['--media-dir', MEDIA],
    ['--strict', '--media-dir', at(MEDIA, 'missing')],
  ];
  for (const args of cases) {
    const f = fixture();
    f.fs.ops = [];
    assert.equal(outcome(f, args, 2).result, null);
    assert.ok(f.messages.some((line) => line.startsWith('Usage:')));
    assert.ok(f.fs.ops.every(([op]) => op !== 'write' && op !== 'mkdir'));
    assert.equal(f.calls.length, 0);
  }
});

test('T-02 CI flags, output and media lexical boundaries', () => {
  for (const vars of [{ CI: 'true' }, { CI: '1' }, { GITHUB_ACTIONS: 'true' }]) {
    outcome(fixture(), ['--no-pregates'], 2, null, { env: vars });
  }
  for (const out of ['report.json', 'target', 'target/../out.json', 'target/report.log',
    'target/v12-m2-input/out.json', 'target/v12-m2-acceptance/logs/out.json', 'target/companion-e2e/out.json']) {
    outcome(fixture(), ['--out', out], 2);
  }
  outcome(fixture(), ['--strict', '--media-dir', 'docs'], 2);
  const f = fixture();
  f.fs.mkdirSync(at(ROOT, 'target'));
  outcome(f, ['--strict', '--media-dir', 'target'], 2);
  f.fs.link(at(ROOT, 'target/external-media'), MEDIA);
  outcome(f, ['--strict', '--media-dir', 'target/external-media'], 2);
});

test('T-03 repeated AC values are deduplicated', () => {
  const f = fixture();
  const { result } = outcome(f, ['--ac', '1', '--ac', '1'], 0, 'pending-device');
  assert.deepEqual(result.ac.map(({ id }) => id), ['AC-1']);
  assert.equal(f.calls.filter(({ args }) => args.includes('e2e')).length, 1);
});

test('T-04 a missing tool writes a failure result with exit 2', () => {
  const f = fixture();
  f.onRun((program) => program === 'cargo' ? { error: notFound('cargo') } : undefined);
  const { result } = outcome(f, [], 2, 'fail');
  assert.deepEqual(JSON.parse(artifact(f, OUTPUT)), result);
  assert.match(artifact(f, `${LOG}env.log`).toString(), /cargo: unavailable/);
  assert.equal(hasE2e(f), false);
});

test('T-05 exit priority and strict host mismatch', () => {
  const check = ({ strict = true, failed = false, device = 'pass', environmentFailed = false }, expected) =>
    assert.deepEqual(evaluateVerdict({ strict, environmentFailed, gates: [{ verdict: failed ? 'fail' : 'pass' }],
      ac: [{ ci: { verdict: 'pass' }, device: { verdict: device } }] }), expected);
  check({ failed: true, device: 'pending' }, { exitCode: 1, verdict: 'fail' });
  check({ device: 'pending' }, { exitCode: 3, verdict: 'pending-device' });
  check({ device: 'fail' }, { exitCode: 3, verdict: 'fail' });
  check({}, { exitCode: 0, verdict: 'pass' });
  check({ strict: false }, { exitCode: 0, verdict: 'pending-device' });
  check({ failed: true, device: 'fail', environmentFailed: true }, { exitCode: 2, verdict: 'fail' });
  const f = fixture();
  const { controlled } = f.useDevice();
  f.fs.json(at(MEDIA, 'pwa-build-env.json'), { ...controlled, osFamily: OS === 'linux' ? 'windows' : 'linux' });
  outcome(f, strict, 2, 'fail');
  assert.equal(hasE2e(f), false);
});

test('T-06 fail skips ACs; a pending cold start allows AC and device stages', () => {
  const failed = fixture();
  failed.onRun((program, args) => program === 'npx' && args[0] === 'eslint' ? result('', 'lint failure', 1) : undefined);
  const { result: failure } = outcome(failed, [], 1, 'fail');
  for (const item of failure.ac) {
    assert.deepEqual(item.ci, { verdict: 'fail', metrics: { notRun: 1 } });
    assert.equal(item.device.verdict, 'pending');
  }
  assert.ok(!hasE2e(failed));
  assert.equal(gate({ result: failure }, 'V-08.shadow').verdict, 'pass');
  for (const args of [[], strict]) {
    const f = fixture();
    if (args.length) f.useDevice();
    const observed = outcome(f, args, args.length ? 3 : 0, 'pending-device');
    assert.equal(gate(observed, 'V-10.cold-start').verdict, 'pending');
    assert.ok(observed.result.ac.every(({ ci, device }) => ci.verdict === 'pass' && device.verdict === (args.length ? 'pass' : 'pending')));
    assert.ok(hasE2e(f));
    assert.ok(artifact(f, `${LOG}device.log`));
  }
});

test('T-07 fixed schema, valid enumerations and local-only skipped gates', () => {
  const f = fixture();
  const skipped = outcome(f, ['--no-pregates'], 0, 'pending-device');
  const { result } = skipped;
  assert.deepEqual(Object.keys(result).sort(), ['ac', 'commit', 'env', 'finishedAt', 'gates', 'mode', 'pwaBuildHash', 'schema', 'startedAt', 'verdict']);
  assert.equal(result.schema, 'kordox.v12-m2-acceptance/1');
  assert.equal(result.mode, 'ci');
  assert.equal(result.gates.length, 20);
  assert.ok(result.gates.every(({ verdict }) => verdict === 'skipped'));
  const normal = outcome(fixture(), [], 0, 'pending-device').result;
  for (const item of normal.gates) {
    assert.deepEqual(Object.keys(item).sort(), ['cmd', 'durationMs', 'exitCode', 'id', 'metrics', 'threshold', 'verdict']);
    assert.ok(['pass', 'pending'].includes(item.verdict));
    if (item.verdict === 'pending') assert.equal(item.id, 'V-10.cold-start');
  }
  for (const item of normal.ac) {
    assert.deepEqual(Object.keys(item).sort(), ['anchor', 'checks', 'ci', 'device', 'id', 'verdict']);
    assert.deepEqual(item.device.required, ['ios17-pwa', 'ios18-pwa', 'android-chrome']);
    assert.equal(item.verdict, 'pending-device');
  }
});

test('T-08 migration checks match complete SQL expressions and per-column exceptions', () => {
  const { pass, metrics } = checkDdl(SQL);
  assert.equal(pass, true, JSON.stringify(checkDdl(SQL).issues));
  assert.deepEqual(metrics, { lengthCalls: 20, castBlob: 18, matchedChecks: 18, verbatimExceptions: 2, verbatimNote: 1, verbatimRequestId: 1, violations: 0 });
  assert.equal(checkDdl(SQL.replaceAll('length(CAST(', '"length"(CAST(')
    .replaceAll('ADD COLUMN sign_pub_spki', 'ADD COLUMN [sign_pub_spki]')
    .replaceAll(/\bnote\b/g, '"note"')
    .replaceAll('companion_settings (', '`companion_settings` (')).pass, true);
  const negative = (text) => {
    const result = checkDdl(text);
    assert.equal(result.pass, false);
    assert.ok(result.metrics.violations > 0);
  };
  const expectedCalls = [...SQL.matchAll(/length\(CAST\((\w+) AS BLOB\)\)/g)];
  assert.equal(expectedCalls.length, 18);
  for (const call of expectedCalls) {
    negative(SQL.slice(0, call.index) + '0' + SQL.slice(call.index + call[0].length));
    negative(SQL.slice(0, call.index) + call[0].replace('BLOB', 'TEXT') + SQL.slice(call.index + call[0].length));
  }
  for (const [original, replacement] of [
    ["relay_url LIKE 'wss://%' AND", '1 AND'],
    ['sign_pub_spki IS NULL', 'sign_pub_spki IS "NULL"'],
    ['note IS NULL', 'note IS [NULL]'],
    ['length(CAST(id AS BLOB)) = 22', 'length(CAST(id AS BLOB)) = "22"'],
    ['json_valid(summary_json)', '1'],
    ['json_valid(origin_json) AND', 'json_valid(origin_json) OR'],
    ['BETWEEN 64 AND 256', 'BETWEEN 64 AND 257'],
    ['CREATE TABLE companion_settings', 'CREATE TABLE other'],
    ['ADD COLUMN sign_pub_spki', 'ADD COLUMN extra_col'],
    ['length(CAST(sign_pub_spki AS BLOB))', 'length(sign_pub_spki)'],
    ['length(CAST(id AS BLOB)) = 22', 'length(CAST(id AS BLOB)) = 32'],
    ['note IS NULL OR length(note) <= 2000', 'note IS NULL OR length(note) <= 2001'],
    ['request_id IS NULL OR length(request_id)', 'request_id IS NULL OR length(actor)'],
    ['CREATE TABLE decisions_v12', 'CREATE TABLE changed_decisions'],
    [MARKER, `\n${MARKER}`],
    [MARKER, '/* shape kept verbatim */'],
  ]) negative(SQL.replace(original, replacement));
  negative(BASE_DDL);
  negative(null);
  negative(Buffer.from([0xff]));
  negative(SQL + '/* unclosed');
  negative(SQL + "SELECT 'unclosed");
  negative(SQL + 'SELECT length(CAST(id AS BLOB));');
  const repeated = SQL.replace(/^.*\bnote\s+TEXT CHECK.*$/m, (line) => line + '\n' + line);
  negative(repeated);
  assert.equal(checkDdl(SQL + "\n-- length(x)\nSELECT 'length(''not a call'')'; /* length(y) */").pass, true);
});

test('T-09 Cargo binds positive summaries to every requested test target', () => {
  const check = (stdout, stderr, args, exitCode = 0) => checkCargo({ stdout, stderr, exitCode }, args);
  const headers = cargoHeader('first') + cargoHeader('second');
  const targets = ['first', 'second'];
  const checked = check(cargoLine(3) + cargoLine(2), headers, targets);
  assert.equal(checked.pass, true);
  assert.equal(checked.metrics.passed, 5);
  assert.deepEqual(checked.filteredByTarget, { 'tests/first.rs': 0, 'tests/second.rs': 0 });
  assert.equal(check(cargoLine() + cargoLine(1, 0, 1), headers, targets).pass, false);
  assert.equal(check(cargoLine() + cargoLine(0), headers, targets).pass, false);
  assert.equal(check(cargoLine() + cargoLine(0, 1, 0, 'FAILED'), headers, targets, 1).pass, false);
  assert.equal(check(cargoLine(2) + cargoLine(1), cargoHeader('first').repeat(2), targets).pass, false);
  assert.equal(check('', '', []).pass, false);
});

test('checkCargo accepts summaries with or without timings and rejects any malformed summary', () => {
  const check = (stdout, stderr = cargoHeader('first')) => checkCargo({ stdout, stderr, exitCode: 0 });
  const timed = cargoLine(3);
  const untimed = timed.replace('; finished in 0.00s\n', '\r\n');
  for (const stdout of [untimed, timed]) {
    const checked = check(stdout);
    assert.equal(checked.pass, true);
    assert.equal(checked.metrics.passed, 3);
  }
  const mixed = check(untimed + timed, cargoHeader('first') + cargoHeader('second'));
  assert.equal(mixed.pass, true);
  assert.equal(mixed.metrics.passed, 6);
  for (const malformed of ['test result: corrupt\n', timed.replace('filtered out;', 'filtered out invalid;')]) {
    for (const stdout of [timed + malformed, malformed + untimed]) {
      const checked = check(stdout);
      assert.equal(checked.pass, false);
      assert.equal(checked.filteredByTarget, null);
    }
  }
});

test('T-10 P02 metrics and Playwright / Vitest status must agree without stdout metrics', () => {
  const verify = (f, ac = 1) => checkE2e(ac, f.report, (file) => f.docs.get(file), 'this-run.e2e.json');
  function* fieldPaths(value, parent = []) {
    if (value === null || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      const field = [...parent, key];
      if (!Array.isArray(value)) yield field;
      yield* fieldPaths(child, field);
    }
  }
  for (const ac of [1, 2, 3, 4]) {
    const f = p02Fixture(ac);
    const checked = verify(f, ac);
    assert.equal(checked.counts.passed, [3, 6, 4, 8][ac - 1]);
    assert.equal(checked.p02.missing, 0);
    assert.equal(checked.p02.metrics.length, checked.counts.passed);
    assert.equal(checked.p02.statusReport, 'this-run.e2e.json');
    for (const [index, [file, bytes]] of [...f.docs].entries()) {
      const name = path.basename(file, '.json');
      const doc = f.get(name);
      assert.deepEqual(checked.p02.metrics[index], {
        file, spec: f.specs[index].file, id: f.specs[index].id, title: f.specs[index].title, scenario: name, data: doc,
      });
      assert.deepEqual(checked.archives.get(`${name}.json`), bytes);
      f.docs.delete(file);
      assert.throws(() => verify(f, ac), /file and same-attempt attachment differ/, name);
      for (const field of fieldPaths(doc)) {
        for (const missing of [true, false]) {
          const invalid = structuredClone(doc);
          const parent = field.slice(0, -1).reduce((value, key) => value[key], invalid);
          if (missing) delete parent[field.at(-1)];
          else parent[field.at(-1)] = null;
          f.put(name, index, invalid);
          assert.throws(() => verify(f, ac), `${name}: ${missing ? 'missing' : 'null'} ${field.join('.')}`);
        }
      }
      f.put(name, index, doc);
    }
  }
  const wrongValues = [
    [2, 'v03-search', (d) => { d.ownPaths = ['  ']; }],
    [2, 'v05-modes', (d) => { d.tiles.planOnly = 'biometric'; }],
    [2, 'v05-t1-dispatch', (d) => { d.uiDispatches[1].requestId = d.uiDispatches[0].requestId; }],
    [2, 'v05-t1-dispatch', (d) => { d.uiDispatches[1].action = d.uiDispatches[0].action; }],
    [2, 'v05-t1-dispatch', (d) => { delete d.uiDispatches[0].title; }],
    [2, 'v05-t1-dispatch', (d) => { d.uiDispatches[1].title = ''; }],
    [2, 'v05-t2-entry', (d) => { d.wysiwysEntered = false; }],
    [2, 'v05-dispatch-switch', (d) => { d.gatewayRefusalReason = 'TierExceeded'; }],
    [2, 'v05-budget-cards', (d) => { d.withinCapRaise.businessWrites = 2; }],
    [3, 'v06-desktop-first', (d) => { d.rounds[2].detail.resolvedAt = 0; }],
    [3, 'v06-desktop-first', (d) => { d.rounds[1].round = 1; }],
    [3, 'v06-phone-first', (d) => { d.rounds.pop(); }],
    [3, 'v06-phone-first', (d) => { d.rounds[2].desktopBusinessWritesAdded = 1; }],
    [3, 'v06-resume-gap', (d) => { d.listedSeqs.reverse(); }],
    [3, 'v06-resume-gap', (d) => { d.resumedFrom -= 1; }],
    [3, 'v06-m9-receipt', (d) => { d.expectedClock = '21:00'; }],
    [3, 'v06-m9-receipt', (d) => { d.shownClock = '99:99'; d.expectedClock = '99:99'; }],
    [3, 'v06-m9-receipt', (d) => { d.shownClock = '24:00'; d.expectedClock = '24:00'; }],
    [3, 'v06-m9-receipt', (d) => { d.shownClock = '23:60'; d.expectedClock = '23:60'; }],
    [3, 'v06-m9-receipt', (d) => { d.optionKeys.push('unregistered'); }],
    [4, 'v07-hard-lock', (d) => { d.routeHits = 1; }],
    [4, 'v07-no-passkey-refused', (d) => { d.transports[1].challengeIssued = true; }],
    [4, 'v07-no-passkey-refused', (d) => { d.transports[1].method = d.transports[0].method; }],
    [4, 'v07-sw-push-privacy', (d) => { d.malformedCount = 9; }],
    [4, 'v07-orch-sandbox-t2', (d) => { d.webauthnUsed = false; }],
    [4, 'v07-negative-matrix', (d) => { d.concurrentSameNonceCount = 7; }],
    [4, 'v07-negative-matrix', (d) => { d.boundary120Accepted = true; }],
    [4, 'v07-partial-t3', (d) => { d.mergeOutOfScopePathsCount = 50; }],
    [4, 'v07-partial-t3', (d) => { d.pathsDigestBound = false; }],
    [4, 'v07-partial-t3', (d) => { d.pagesRestored = false; }],
    [4, 'v07-partial-t3', (d) => { d.webauthnUsed = false; }],
    [4, 'v07-partial-t3', (d) => { d.confirmCodeUsed = false; }],
    [4, 'v07-rollback-and-counter', (d) => { d.deviceRevokeReason = 'manual'; }],
  ];
  for (const [ac, name, damage] of wrongValues) {
    const f = p02Fixture(ac);
    const doc = f.get(name);
    damage(doc);
    const index = f.specs.findIndex(({ tests }) => tests[0].results[0].attachments[0]?.name === `${name}.json`);
    f.put(name, index, doc);
    assert.throws(() => verify(f, ac), new RegExp(name));
  }
  for (const damage of [
    (f) => f.docs.delete(`${P02}/v02.json`),
    (f) => f.docs.set(`${P02}/v02.json`, Buffer.from('{')),
    (f) => f.docs.set(`${P02}/v02.json`, Buffer.from('{"from":"old run"}')),
    (f) => { f.specs.pop(); f.report.stats.expected -= 1; },
    (f) => { f.specs[0].tests[0].results[0].attachments = []; },
    (f) => { f.report.stats.skipped = 1; },
    (f) => { f.report.stats.flaky = 1; },
    (f) => { f.specs[0].tests[0].annotations.push({ type: 'fixme' }); },
    (f) => { f.specs[0].tests[0].results[0].retry = 1; },
    (f) => { f.specs[0].tests[0].results[0].status = 'failed'; },
    (f) => { f.specs[0].tests[0].results[0].status = 'skipped'; },
    (f) => { f.specs[0].file = 'ac2.spec.ts'; },
    (f) => { const other = f.specs[1].tests[0].results[0]; other.attachments = f.specs[0].tests[0].results[0].attachments; },
  ]) {
    const f = p02Fixture(1);
    damage(f);
    assert.throws(() => verify(f));
  }
  for (const damage of [
    (doc) => { doc.samples.pop(); },
    (doc) => { doc.samples[1].round = doc.samples[0].round; },
    (doc) => { doc.samples[0].latencyMs = null; },
    (doc) => { doc.samples[0].replayed -= 1; },
    (doc) => { doc.summary.p95 -= 1; },
    (doc) => { for (const sample of doc.samples) sample.latencyMs = 3_001; doc.summary = summary(doc.samples.map((sample) => sample.latencyMs)); },
  ]) {
    const f = p02Fixture(1);
    const data = f.get('v01-close');
    damage(data);
    f.put('v01-close', 1, data);
    assert.throws(() => verify(f));
  }
  const revoke = p02Fixture(4);
  const data = revoke.get('v04-revocation');
  data.rounds[4].latencyMs = 1000;
  data.summary = summary(data.rounds.map(({ latencyMs }) => latencyMs));
  revoke.put('v04-revocation', 0, data);
  assert.throws(() => verify(revoke, 4));
  const expected = ['tests/unit/vectors.test.ts', 'tests/unit/crypto.test.ts'];
  assert.equal(checkVitest(goodVitest(expected), expected).passed, 2);
  assert.throws(() => checkVitest(goodVitest(expected.slice(0, 1)), expected));
  assert.throws(() => checkVitest({ ...goodVitest(expected), numPendingTests: 1 }, expected));
  const bad = goodVitest(expected);
  bad.testResults[0].assertionResults[0].status = 'skipped';
  assert.throws(() => checkVitest(bad, expected));

  const old = fixture();
  old.onRun((program, args) => program === 'npm' && args[3] === 'e2e' ? result('V12M2-METRIC unverified stdout') : undefined);
  const observed = outcome(old, ['--ac', '1'], 1, 'fail');
  assert.equal(observed.result.ac[0].ci.verdict, 'fail');
  assert.equal(observed.result.ac[0].ci.metrics.p02.missing, 1);

  for (const [stats, exit] of [
    [{ expected: 1, unexpected: 1, skipped: 1, flaky: 0 }, 1],
    [{ expected: 1, unexpected: 0, skipped: 2, flaky: 0 }, 0],
    [{ expected: 3, unexpected: 0, skipped: 0, flaky: 0 }, 0],
  ]) {
    const f = fixture();
    f.onRun((program, args, { env }) => {
      if (program !== 'npm' || args[3] !== 'e2e') return undefined;
      const { report } = p02Fixture(1);
      f.fs.json(env.PLAYWRIGHT_JSON_OUTPUT_FILE, { ...report, stats });
      return result('', '', exit);
    });
    const { result: doc } = outcome(f, ['--ac', '1'], 1, 'fail');
    assert.deepEqual(doc.ac[0].ci, { verdict: 'fail', metrics: { passed: 2 + stats.expected, failed: stats.unexpected,
      ignored: 0, skipped: stats.skipped, flaky: stats.flaky, p02: { missing: 1, skipped: stats.skipped, failed: stats.unexpected } } });
  }
  for (const scenario of ['missing file', 'invalid JSON', 'invalid metric']) {
    const f = fixture();
    f.onRun((program, args, { cwd, env }) => {
      if (program !== 'npm' || args[3] !== 'e2e') return undefined;
      const { report, docs, specs, put, get } = p02Fixture(1);
      const name = 'v01-blackhole';
      const file = `${P02}/${name}.json`;
      if (scenario === 'missing file') docs.delete(file);
      if (scenario === 'invalid JSON') {
        const bytes = Buffer.from('{');
        docs.set(file, bytes);
        specs[2].tests[0].results[0].attachments[0].body = bytes.toString('base64');
      }
      if (scenario === 'invalid metric') put(name, 2, { ...get(name), rounds: 19 });
      f.fs.json(env.PLAYWRIGHT_JSON_OUTPUT_FILE, report);
      for (const [metric, bytes] of docs) f.fs.seed(at(cwd, metric), bytes);
      return result();
    });
    const { result: doc } = outcome(f, ['--ac', '1'], 1, 'fail');
    assert.deepEqual(doc.ac[0].ci.metrics, { passed: 5, failed: 0, ignored: 0, skipped: 0, flaky: 0,
      p02: { missing: 1, skipped: 0, failed: 0 } }, scenario);
  }
  const unreadable = fixture();
  unreadable.onRun((program, args, { env }) => {
    if (program !== 'npm' || args[3] !== 'e2e') return undefined;
    unreadable.fs.seed(env.PLAYWRIGHT_JSON_OUTPUT_FILE, '{');
    return result();
  });
  assert.equal(outcome(unreadable, ['--ac', '1'], 1, 'fail').result.ac[0].ci.metrics.p02.missing, 1);
});

test('T-11 cold-start waiver, native check and independent RQ-18 replay', () => {
  const waived = { ...BASE_RESULTS, cold_start: { status: 'pending_qa_a' } };
  assert.equal(coldStartState(waived, BASE_RESULTS).pending, true);
  assert.throws(() => coldStartState({ ...waived, cold_start: { ...waived.cold_start, extra: 0 } }, BASE_RESULTS));
  for (const args of [[], strict]) {
    const f = fixture();
    f.measure();
    if (args.length) f.useDevice();
    f.onRun((program, args) => program === 'node' && args.includes('--check') ? result('', 'invalid samples', 1) : undefined);
    assert.equal(gate(outcome(f, args, 1, 'fail'), 'V-10.cold-start').verdict, 'fail');
  }
  const approved = fixture();
  approved.measure({ approved: true });
  const win = { platform: 'win32' };
  assert.equal(gate(outcome(approved, [], 0, 'pending-device', win), 'V-10.cold-start').verdict, 'pass');
  const compares = approved.calls.filter(({ program, args }) => program === 'node' && args.includes(`${BENCH}/compare.mjs`));
  assert.deepEqual(compares.map(({ args }) => [args.includes('--check'), args.includes('--skip-build')]), [[true, false], [false, false], [false, true]]);
  assert.equal(compares[1].cwd, compares[2].cwd);
  assert.notEqual(compares[1].cwd, ROOT);
  for (const key of ['size', 'measured_at', 'build']) {
    const f = fixture();
    f.measure({ approved: true, change: (doc) => {
      if (key === 'measured_at') doc[key] = new Date(NOW).toISOString();
      else doc[key].extra = true;
    } });
    assert.equal(gate(outcome(f, [], 1, 'fail', win), 'V-10.cold-start').verdict, 'fail');
  }
  const lockLost = fixture();
  lockLost.measure({ approved: true });
  lockLost.fs.unlinkSync(at(BENCH_MEDIA, 'a-preact.package-lock.json'));
  assert.equal(gate(outcome(lockLost, [], 1, 'fail', win), 'V-10.cold-start').verdict, 'fail');
  const cannotBuild = fixture();
  cannotBuild.measure({ approved: true });
  cannotBuild.onRun((program, args) => program === 'npm' && args[0] === 'ci' ? result('', 'installation failed', 1) : undefined);
  assert.equal(gate(outcome(cannotBuild, [], 1, 'fail', win), 'V-10.cold-start').verdict, 'fail');
});

test('T-12 manifest rejects recursive forbidden keys, including decoded duplicate keys', () => {
  const sensitive = ['pass', 'word'].join('');
  const nested = [['to', 'ken'].join(''), ['ke', 'ys'].join('')];
  for (const args of [[], strict]) {
    for (const kind of ['top', 'measured', 'array', 'duplicate']) {
      const f = fixture();
      const { manifest } = f.useDevice();
      if (kind === 'top') manifest[sensitive] = 'example';
      if (kind === 'measured') manifest.entries[0].measured[nested[0]] = true;
      if (kind === 'array') manifest.entries[0].measured.test = [{ [nested[1].toUpperCase()]: true }];
      const bytes = JSON.stringify(manifest);
      const raw = kind === 'duplicate' ? '{"\\u0073chema":1,' + bytes.slice(1) : bytes;
      f.put(MANIFEST, raw);
      assert.throws(() => parseManifest(raw), /forbidden|duplicate/);
      assert.equal(gate(outcome(f, args, 1, 'fail'), 'V-12.manifest-keys').verdict, 'fail');
    }
  }
});

function deviceCheck(route = 'A-prime') {
  const fs = new MemoryFs();
  const built = buildFixture(fs, TMP);
  const { manifest, runtime, controlled } = deviceFixture(fs, built, route);
  const host = { fs, platform: process.platform, node: 'v24.18.0' };
  const media = { path: MEDIA, chain: new Map([[MEDIA, fs.lstatSync(MEDIA)]]) };
  const buildEnv = readBuildEnv(host, media);
  const build = inspectBuild(fs, at(TMP, BUILD_DIST));
  return {
    fs, host, media, manifest, runtime, buildEnv, controlled, build,
    verify: (overrides = {}) => verifyDevice(host, {
      media, entries: validateManifest(manifest, route), route, build, buildEnv,
      proveGateway: ({ gatewayCommit, recordedAt }) => {
        assert.equal(gatewayCommit, FREEZE, 'R-1: invalid freeze commit');
        assert.equal(recordedAt, ISO, 'R-1: invalid recording time');
      }, ...overrides,
    }),
  };
}

test('T-13 strict device proof, spike branches, handle checks and BigInt inode identity', () => {
  for (const [route, text] of [['A', '## 1. \u7ed3\u8bba\n\n**GO**\n\n| Criterion | Value |'],
    ['A-prime', '## Conclusion\n\n**NO-GO \u2192 A\u2032**\n\n| Criterion | Value |']]) {
    assert.equal(parseSpike(text), route);
    const f = fixture();
    f.measure();
    f.useDevice(route);
    const run = outcome(f, strict, 0, 'pass');
    assert.ok(run.result.ac.every(({ device }) => device.verdict === 'pass' && device.evidence.length === 3));
  }
  for (const paragraph of ['good', 'NO-GO', 'NO-GO \u2192 A', 'NO-GO \u2192 A\u2032 and GO',
    'GO and GO', 'NO-GO \u2192 A\u2032 and NO-GO \u2192 A\u2032', 'AGO', 'pre-GO', '| GO |']) {
    assert.throws(() => parseSpike(`## Conclusion\n\n${paragraph}\n`));
  }
  assert.throws(() => parseSpike('# Overview\n\nGO\n'));
  assert.throws(() => parseSpike('## Conclusion\n'));
  assert.throws(() => validateManifest(deviceCheck('A').manifest, 'A-prime'), /route/);
  for (const damage of [
    (f) => { f.manifest.entries.pop(); },
    (f) => { f.manifest.entries[1] = f.manifest.entries[0]; },
    (f) => { f.manifest.entries[1].id = 'dm-ac1-ios17-02'; f.manifest.entries[1].device = structuredClone(f.manifest.entries[0].device); },
    (f) => { for (const row of f.manifest.entries) row.gatewayOs = 'macos'; },
    (f) => { f.manifest.entries[0].media.durationSec = 0; },
    (f) => { f.manifest.entries[0].measured.failoverP95Ms = '3000'; },
  ]) {
    const f = deviceCheck();
    damage(f);
    assert.throws(() => f.verify());
  }
  const first = (f) => f.manifest.entries[0];
  const filename = (f) => at(MEDIA, first(f).media.file);
  for (const damage of [
    (f) => { first(f).media.sha256 = '0'.repeat(64); },
    (f) => { first(f).media.bytes += 1; },
    (f) => { first(f).pwaBuildHash = '0'.repeat(64); },
    (f) => { first(f).gatewayCommit = HEAD; },
    (f) => { first(f).recordedAt = '2026-12-13T10:11:12Z'; },
    (f) => { first(f).privacyChecked = false; },
    (f) => { first(f).measured.directOnlyPaths = ['lan']; },
    (f) => { first(f).measured.offlineHintMs += 1; },
    (f) => { first(f).measured.switchCount -= 1; },
    (f) => { first(f).verdict = 'fail'; },
    (f) => { f.manifest.entries[10].measured.authenticator = 'face-id'; },
    (f) => { f.fs.unlinkSync(at(MEDIA, 'pwa-runtime.json')); },
    (f) => { f.fs.unlinkSync(at(MEDIA, 'pwa-build-env.json')); },
    (f) => { f.fs.link(filename(f), at(TMP, 'outside.mp4')); },
    (f) => { f.fs.seed(filename(f), ''); },
    (f) => { f.fs.unlinkSync(filename(f)); f.fs.mkdirSync(filename(f)); },
    (f) => {
      const second = f.manifest.entries[1];
      second.media = { ...second.media, sha256: first(f).media.sha256, bytes: first(f).media.bytes };
      f.fs.seed(at(MEDIA, second.media.file), f.fs.get(filename(f)).bytes);
    },
    (f) => { f.fs.intercept = (op, file, node) => { if (op === 'opened' && file === filename(f)) node.info.nlink = 2n; }; },
    (f) => {
      f.fs.intercept = (op, file) => { if (op === 'opened' && file === filename(f)) f.fs.nodes.set(file, f.fs.newNode('file', f.fs.get(file).bytes)); };
    },
    (f) => {
      f.fs.intercept = (op, file) => { if (op === 'read' && file === filename(f)) f.fs.get(MEDIA).info.ino += 10n; };
    },
  ]) {
    const f = deviceCheck();
    damage(f);
    assert.ok(f.verify().size > 0);
    assert.equal(f.fs.fds.size, 0);
  }
  const big = deviceCheck();
  for (const [i, row] of big.manifest.entries.entries()) big.fs.get(at(MEDIA, row.media.file)).info.ino = 2n ** 54n + BigInt(i);
  assert.equal(Number(2n ** 54n), Number((2n ** 54n) + 1n));
  assert.equal(big.verify().size, 0);
  const flipped = fixture();
  flipped.measure();
  const { manifest } = flipped.useDevice();
  flipped.fs.seed(at(MEDIA, manifest.entries[0].media.file), 'tampered');
  outcome(flipped, strict, 3, 'fail');
  assert.ok(hasE2e(flipped));
});

test('T-14 CI validates a present matrix without promoting device verdicts', () => {
  const f = fixture();
  const { manifest } = f.useDevice();
  const run = outcome(f, [], 0, 'pending-device');
  assert.ok(run.result.ac.every(({ device }) => device.verdict === 'pending' && device.evidence.length === 3));
  const belowThreshold = structuredClone(manifest);
  Object.assign(belowThreshold.entries[0].measured, { switchCount: 1, lost: 1, failoverP95Ms: 4_000 });
  belowThreshold.entries[3].measured.budgetCardShown = false;
  belowThreshold.entries[6].measured.bothReceiptsVisible = 0;
  belowThreshold.entries[9].measured.revokeToDropMs = 2_000;
  f.putJson(MANIFEST, belowThreshold);
  assert.ok(outcome(f, [], 0, 'pending-device').result.ac.every(({ device }) => device.verdict === 'pending'));
  for (const [index, field, value] of [
    [0, 'switchCount', null], [0, 'lost', 0.5], [0, 'offlineHintMs', -1], [0, 'directOnlyPaths', ['tailnet', 'tailnet']],
    [3, 'unauthorizedProjectHidden', 'true'], [3, 'budgetCap', '2000'], [6, 'bothReceiptsVisible', false], [9, 'authenticator', 1],
  ]) {
    const malformed = structuredClone(manifest);
    malformed.entries[index].measured[field] = value;
    assert.throws(() => validateManifest(malformed), /invalid measured fields or value types/);
    f.putJson(MANIFEST, malformed);
    assert.ok(outcome(f, [], 1, 'fail').result.ac.every(({ ci, device }) => ci.verdict === 'pass' && device.verdict === 'fail'));
  }
  manifest.entries[0].device.installMode = 'browser-tab';
  f.putJson(MANIFEST, manifest);
  assert.ok(outcome(f, [], 1, 'fail').result.ac.every(({ device }) => device.verdict === 'fail'));
});

test('T-15 binding exports use one disposable worktree and targeted cleanup', () => {
  for (const failure of ['none', 'test', 'exception', 'fallback']) {
    const f = fixture();
    f.onRun((program, args) => {
      if (program === 'git' && args[0] === 'worktree' && args[1] === 'remove' && failure === 'fallback') return result('', 'remove failed', 1);
      if (program !== 'cargo' || !args.includes('--exact') || !args.includes('crates/arr-ccp/Cargo.toml')) return undefined;
      if (failure === 'test') return result(cargoLine(0), '', 0);
      if (failure === 'exception') throw new Error('runner exception');
      return undefined;
    });
    outcome(f, [], ['test', 'exception'].includes(failure) ? 1 : 0, ['test', 'exception'].includes(failure) ? 'fail' : 'pending-device');
    const exports = f.calls.filter(({ program, args }) => program === 'cargo' && args.includes('--exact') && args.includes('export_bindings'));
    assert.equal(exports.length, 2);
    assert.equal(exports[0].cwd, exports[1].cwd);
    assert.notEqual(exports[0].cwd, ROOT);
    const removes = f.calls.filter(({ args }) => args[0] === 'worktree' && args[1] === 'remove' && args.at(-1).includes('v12m2-drift-'));
    assert.deepEqual(removes.map(({ args }) => args), [['worktree', 'remove', '--force', exports[0].cwd]]);
    assert.ok(f.calls.every(({ args }) => !(args[0] === 'worktree' && args[1] === 'prune')));
    assert.ok(f.fs.nodes.has(at(CHECKOUTS, 'other-worker/gitdir')));
    assert.ok(!f.fs.nodes.has(f.registrations.get(exports[0].cwd)));
    assert.equal(f.fs.get(at(ROOT, 'companion/src/ccp/bindings/old.ts')).bytes.toString(), 'export {};\n');
  }
  const unmatched = fixture();
  unmatched.onRun((program, args) => {
    if (program === 'git' && args[0] === 'worktree' && args[1] === 'remove') {
      const exact = unmatched.registrations.get(args.at(-1));
      unmatched.fs.seed(at(exact, 'gitdir'), at(ROOT, 'another-checkout/.git'));
      return result('', 'remove failed', 1);
    }
    return undefined;
  });
  outcome(unmatched, [], 0, 'pending-device');
  assert.ok([...unmatched.registrations.values()].every((dir) => unmatched.fs.nodes.has(dir)));
  assert.ok(unmatched.messages.some((line) => line.includes('no longer identifies')));
  const create = fixture();
  create.onRun((program, args) => program === 'git' && args[0] === 'worktree' && args[1] === 'add' ? result('', 'add failed', 1) : undefined);
  outcome(create, [], 2, 'fail');
  const changed = fixture();
  changed.onRun((program, args) => {
    if (program === 'cargo' && args.includes('ipc_contract')) changed.driftBindings();
  });
  assert.equal(gate(outcome(changed, [], 1, 'fail'), 'V-12.ipc-drift').verdict, 'fail');
});

test('T-16 desktop budget rejects a changed M1 baseline after build', () => {
  const f = fixture();
  f.onRun((program, args) => {
    if (program === 'node' && args[0] === 'scripts/fe-bundle-budget.mjs') f.driftBaseline();
  });
  assert.equal(gate(outcome(f, [], 1, 'fail'), 'V-10.fe').verdict, 'fail');
});

test('Vitest archives failed-run reports before the isolated worktree is removed', () => {
  for (const [id, suites, matches] of [
    ['V-11.pwa', ['tests/unit/vectors.test.ts', 'tests/unit/crypto.test.ts'], (p, a) => p === 'npm' && a[3] === 'test'],
    ['AC-3.2', [STALE], (p, a) => p === 'npx' && a[0] === 'vitest'],
  ]) {
    for (const scenario of ['failed tests', 'invalid JSON', 'passing report']) {
      const f = fixture();
      const fullName = 'suite > failing assertion';
      const report = goodVitest(suites);
      if (scenario === 'failed tests') {
        Object.assign(report, { success: false, numFailedTests: 1, numPassedTests: suites.length - 1 });
        Object.assign(report.testResults[0], { status: 'failed', assertionResults: [{ status: 'failed', fullName }] });
      }
      const bytes = Buffer.from(scenario === 'invalid JSON' ? '{' : JSON.stringify(report) + '\n');
      const file = `${id}.vitest.json`;
      let input;
      f.onRun((program, args, { cwd }) => {
        if (!matches(program, args)) return undefined;
        input = at(cwd, `target/v12-m2-input/${file}`);
        f.fs.seed(input, bytes);
        return result('', '', 1);
      });
      const run = outcome(f, ['--ac', '3'], 1, 'fail');
      if (id === 'V-11.pwa') assert.equal(gate(run, id).verdict, 'fail');
      else assert.equal(run.result.ac[0].ci.verdict, 'fail');
      assert.ok(input && !f.fs.nodes.has(input));
      assert.deepEqual(artifact(f, LOG + file), bytes);
      const log = artifact(f, `${LOG}${id}.log`).toString();
      assert.match(log, /Command did not exit 0/);
      if (scenario === 'failed tests') assert.ok(log.includes(`Vitest failed: ${JSON.stringify(fullName)}`));
      if (scenario === 'invalid JSON') assert.match(log, /invalid UTF-8 or JSON/);
    }
  }
});

test('T-17 gate order and V-01 through V-12 coverage include V-08.shadow', () => {
  const f = fixture();
  const { result: doc } = outcome(f, [], 0, 'pending-device');
  const prefixes = [...new Set(doc.gates.map(({ id }) => id.split('.')[0]))];
  assert.deepEqual(prefixes, ['V-12', 'V-10', 'V-11', 'V-09', 'V-08']);
  assert.deepEqual([...new Set([...prefixes, ...doc.ac.flatMap(({ checks }) => checks)])].sort(),
    Array.from({ length: 12 }, (_, i) => `V-${String(i + 1).padStart(2, '0')}`));
  const ccp = doc.gates.find(({ id }) => id === 'V-11.ccp');
  assert.equal(ccp.cmd, [CCP_LIST, CCP_TEST].map((args) => `cargo ${args.join(' ')}`).join(' -> '));
  assert.equal(ccp.verdict, 'pass');
  assert.equal(ccp.metrics.passed, 26);
  assert.equal(ccp.metrics.ignored, 0);
  assert.equal(ccp.metrics.filtered, 3);
  const [list, exact] = f.calls.filter(({ program, args }) => program === 'cargo' && args[3] === 'arr-ccp');
  assert.notEqual(list.cwd, ROOT);
  assert.equal(list.cwd, exact.cwd);
  const shadow = doc.gates.find(({ id }) => id === 'V-08.shadow');
  assert.equal(shadow.cmd, 'cargo test --locked -p arr-kernel --test v12_m2_shadow_rollback');
  assert.equal(shadow.verdict, 'pass');
  const v = (arg) => f.calls.findIndex(({ args }) => args.includes(arg));
  const ordering = ['scripts/check-oss-hygiene.mjs', 'scripts/fe-bundle-budget.mjs', 'arr-ccp', 'v12_m2_migration_multigen', 'v12_m2_shadow_rollback'].map(v);
  assert.ok(ordering.every((at, index) => at >= 0 && (!index || at > ordering[index - 1])));
  for (const [passed, ignored] of [[0, 0], [1, 1]]) {
    const f = fixture();
    f.onRun((program, args) => program === 'cargo' && args.includes('v12_m2_shadow_rollback')
      ? result(cargoLine(passed, 0, ignored), cargoHeader('v12_m2_shadow_rollback')) : undefined);
    assert.equal(gate(outcome(f, [], 1, 'fail'), 'V-08.shadow').verdict, 'fail');
  }
});

test('V-11.ccp rejects changes to the approved ignored test list before running the exact exclusions', () => {
  const [unit, crypto, deps, bindings, frames, noIo, docs] = CCP_IGNORED_SECTIONS;
  const movedToNoIo = [unit, crypto, deps, bindings, noIo, frames, docs, ''].join('\r\n');
  const testNames = (stdout) => stdout.match(/^.+: test$/gm).sort();
  assert.notEqual(movedToNoIo, CCP_IGNORED_OUTPUT);
  assert.equal(testNames(movedToNoIo).length, 3);
  assert.deepEqual(testNames(movedToNoIo), testNames(CCP_IGNORED_OUTPUT));
  for (const [stdout, status, reason] of [
    [CCP_IGNORED_OUTPUT.replace(/0 tests, 0 benchmarks\r\n$/, 'src/lib.rs - extra_doctest (line 1): test\r\n1 test, 0 benchmarks\r\n'),
      0, /Unexpected arr-ccp ignored test list/],
    [CCP_IGNORED_OUTPUT.replace('noise::tests::regenerate_vectors: test', 'noise::tests::regenerate_vectors_extra: test'),
      0, /Unexpected arr-ccp ignored test list/],
    [movedToNoIo, 0, /Unexpected arr-ccp ignored test list by target: .*got .*"tests\/no_io\.rs":\["regenerate_vectors"\]/],
    [CCP_IGNORED_OUTPUT + '0 tests, 0 benchmarks\r\n', 0, /Expected one arr-ccp ignored list section per unique Cargo target/],
    [CCP_IGNORED_OUTPUT + 'extra: test\r\n', 0, /Unterminated arr-ccp ignored test list section/],
    [CCP_IGNORED_OUTPUT, 1, /Command did not exit 0/],
  ]) {
    const f = fixture();
    f.onRun((program, args) => program === 'cargo' && args[3] === 'arr-ccp' && args.includes('--list')
      ? result(stdout, CCP_HEADERS, status) : undefined);
    const ccp = gate(outcome(f, [], 1, 'fail'), 'V-11.ccp');
    assert.equal(ccp.verdict, 'fail');
    assert.equal(ccp.cmd, `cargo ${CCP_LIST.join(' ')}`);
    assert.match(artifact(f, `${LOG}V-11.ccp.log`).toString(), reason);
  }
});

test('V-11.ccp requires the correct filtered count for every target and at least 26 passes', () => {
  for (const [stdout, reason] of [
    [ccpSummary({ filtered: 2 }), /got 4 filtered and 26 passed/],
    [ccpSummary({ filtered: 0 }), /got 2 filtered and 26 passed/],
    [ccpSummary({ ignored: 1 }), /Cargo summary does not prove positive, non-ignored test results/],
    [ccpSummary({ passed: 3 }), /got 3 filtered and 25 passed/],
    [ccpSummary({ frameFiltered: 0, noIoFiltered: 1 }), /Unexpected arr-ccp filtered counts by target: .*"tests\/no_io\.rs":1/],
    [ccpSummary() + cargoLine(0), /Cargo summaries do not correspond one-to-one/],
  ]) {
    const f = fixture();
    f.onRun((program, args) => program === 'cargo' && args[3] === 'arr-ccp' && args.includes('--exact')
      ? result(stdout, CCP_HEADERS) : undefined);
    assert.equal(gate(outcome(f, [], 1, 'fail'), 'V-11.ccp').verdict, 'fail');
    assert.match(artifact(f, `${LOG}V-11.ccp.log`).toString(), reason);
  }
});

test('T-18 strict raw scan counters, complete audit blobs and HEAD evidence binding', () => {
  for (const path of ['relay/src/lib.rs', MANIFEST, REPORT, 'scripts/v12-m2-acceptance.test.mjs']) {
    for (const field of ['hits', 'skipped']) {
      const f = fixture();
      const report = goodOss();
      report[field].push({ path, allowed: true });
      if (field === 'skipped') report.summary.skipped = 1;
      f.onRun((program, args) => {
        if (program !== 'node' || args[0] !== 'scripts/check-oss-hygiene.mjs') return undefined;
        assert.deepEqual(args.slice(1), ['--json', '--milestone', 'M2']);
        return result(JSON.stringify(report));
      });
      assert.equal(gate(outcome(f, [], 1, 'fail'), 'V-12.oss').verdict, 'fail');
    }
  }
  const allow = fixture();
  allow.put(ALLOW, allow.fs.get(at(ROOT, ALLOW)).bytes.toString().replace('audited', 'rewritten reason'));
  assert.equal(gate(outcome(allow, [], 1, 'fail'), 'V-12.oss').metrics.allowlistBlobMatch, false);
  const secret = fixture();
  secret.put(SECRET_SCAN, 'const permittedFixtures = ["additional fixture"];\n');
  assert.equal(gate(outcome(secret, [], 1, 'fail'), 'V-12.secret').verdict, 'fail');
  assert.throws(() => auditBase({}, HEAD, ''));
  assert.throws(() => auditBase({ commit: () => HEAD }, HEAD, WL_BASE));
  const missing = fixture();
  missing.onRun((program, args) => program === 'git' && args[0] === 'rev-parse' && args[2] === WL_BASE + '^{commit}'
    ? result('', 'bad commit', 1) : undefined);
  assert.equal(gate(outcome(missing, [], 1, 'fail'), 'V-12.oss').verdict, 'fail');
  const unrelated = fixture();
  unrelated.onRun((program, args) => program === 'git' && args[0] === 'merge-base' && args[2] === WL_BASE ? result('', '', 1) : undefined);
  assert.equal(gate(outcome(unrelated, [], 1, 'fail'), 'V-12.secret').verdict, 'fail');
  const nonBlob = fixture();
  nonBlob.put(ALLOW, 'elsewhere', { ref: WL_BASE, mode: '120000' });
  assert.equal(gate(outcome(nonBlob, [], 1, 'fail'), 'V-12.oss').verdict, 'fail');
  for (const file of [MANIFEST, REPORT]) {
    for (const corruption of ['mode', 'symlink', 'hardlink', 'content']) {
      const f = fixture();
      f.useDevice('A-prime', { missingReport: false });
      const current = f.fs.get(at(ROOT, file));
      if (corruption === 'mode') f.put(file, current.bytes, { ref: COMMIT_B, mode: '120000' });
      if (corruption === 'symlink') f.fs.link(at(ROOT, file), at(MEDIA, 'unrelated.json'));
      if (corruption === 'hardlink') current.info.nlink = 2n;
      if (corruption === 'content') f.fs.seed(at(ROOT, file), 'same path, different raw bytes');
      assert.equal(gate(outcome(f, [], 1, 'fail'), 'V-12.oss').verdict, 'fail');
    }
  }
  const onlyWorkspace = fixture();
  onlyWorkspace.fs.seed(at(ROOT, MANIFEST), '{}');
  assert.equal(gate(outcome(onlyWorkspace, [], 1, 'fail'), 'V-12.oss').verdict, 'fail');
  const worktreeDelta = fixture();
  worktreeDelta.fs.seed(at(ROOT, ALLOW), worktreeDelta.fs.get(at(ROOT, ALLOW)).bytes.toString().replace(/\n/g, '\r\n'));
  assert.equal(gate(outcome(worktreeDelta, [], 1, 'fail'), 'V-12.oss').verdict, 'fail');
  const after = fixture();
  after.measure();
  after.useDevice('A-prime', { missingReport: false });
  outcome(after, strict, 0, 'pass');
  after.tree(COMMIT_B).delete(REPORT);
  after.fs.unlinkSync(at(ROOT, REPORT));
  outcome(after, strict, 3, 'fail');
});

test('AC-1.1 builds the relay before the gateway tests and passes the checked binary only to them', () => {
  const f = fixture();
  f.vars.KORDOX_RELAY_BIN = at(TMP, 'untrusted-relay');
  outcome(f, ['--ac', '1', '--no-pregates'], 0, 'pending-device');
  const build = f.calls.find(({ program, args }) => program === 'cargo' && args[0] === 'build');
  assert.deepEqual(build.args, ['build', '--locked', '--manifest-path', 'relay/Cargo.toml']);
  const gateway = f.calls.find(({ program, args }) => program === 'cargo' && args[0] === 'test' && args.includes('companion-test-gateway'));
  const e2e = f.calls.find(({ program, args }) => program === 'npm' && args.includes('e2e'));
  assert.ok(f.calls.indexOf(build) < f.calls.indexOf(gateway) && f.calls.indexOf(gateway) < f.calls.indexOf(e2e));
  assert.equal(gateway.cwd, build.cwd);
  assert.equal(gateway.env.KORDOX_RELAY_BIN, at(ROOT, `target/v12-m2-input/cargo/${RELAY_BIN}`));
  assert.equal(build.env.KORDOX_RELAY_BIN, undefined);
  assert.equal(e2e.env.KORDOX_RELAY_BIN, undefined);

  const missing = fixture();
  missing.onRun((program, args, { env }) => {
    if (program !== 'cargo' || args[0] !== 'build') return undefined;
    missing.fs.mkdirSync(at(env.CARGO_TARGET_DIR, 'debug'));
    return result();
  });
  outcome(missing, ['--ac', '1', '--no-pregates'], 1, 'fail');
  assert.match(artifact(missing, `${LOG}AC-1.1.log`).toString(), /KORDOX_RELAY_BIN must name a regular file/);
  assert.ok(!missing.calls.some(({ program, args }) => program === 'cargo' && args.includes('companion-test-gateway')));
});

test('T-19 preflight, atomic publication and parent/target substitutions', () => {
  const paths = ['target/result.json', 'target/one/two/result.json'];
  for (const output of paths) {
    const f = fixture();
    const full = at(ROOT, output);
    const cache = at(ROOT, 'target/v12-m2-input/cargo');
    const rustTemp = at(ROOT, 'target/v12-m2-input/tmp');
    Object.assign(f.vars, { TMP, TEMP: TMP, TMPDIR: TMP });
    assert.ok(!f.fs.nodes.has(at(ROOT, 'target')));
    f.onRun((program, args, { env }) => {
      if (program === 'npm' && args.includes('e2e')) {
        assert.deepEqual([env.TMP, env.TEMP, env.TMPDIR], [TMP, TMP, TMP]);
        assert.ok(!f.fs.nodes.has(at(ROOT, 'target/v12-m2-acceptance')));
        assert.ok(!f.fs.nodes.has(full));
        assert.ok(!f.fs.ops.some(([op, file]) => op === 'realpath' && !f.fs.nodes.has(file) && file.startsWith(at(ROOT, 'target'))));
      }
    });
    outcome(f, ['--out', output], 0, 'pending-device');
    const cargoRuns = f.calls.filter(({ program, args }) => program === 'cargo' && ['build', 'test'].includes(args[0]));
    assert.ok(cargoRuns.some(({ args }) => args[0] === 'test'));
    assert.ok(cargoRuns.some(({ args }) => args[0] === 'build'));
    for (const { cwd, env } of cargoRuns) {
      assert.equal(path.dirname(cwd), TMP);
      assert.equal(env.CARGO_TARGET_DIR, cache);
      assert.deepEqual([env.TMP, env.TEMP, env.TMPDIR], [rustTemp, rustTemp, rustTemp]);
    }
    assert.ok(f.fs.get(cache).info.isDirectory());
    assert.ok(f.fs.get(rustTemp).info.isDirectory());
    const published = f.fs.ops.findIndex(([op, file]) => op === 'renamed' && file === full);
    assert.ok(published > 0);
    const logs = f.fs.ops.map(([op, file], i) => ({ op, file, i }))
      .filter(({ op, file }) => op === 'renamed' && file.startsWith(at(ROOT, LOG)));
    assert.ok(logs.length > 0);
    const afterPublish = f.fs.ops.slice(published + 1);
    for (const { file, i } of logs) {
      assert.ok(i < published);
      assert.ok(f.fs.ops.slice(i + 1, published).some(([op, target]) => op === 'realpath' && target === file));
      assert.ok(afterPublish.some(([op, target]) => op === 'realpath' && target === file), file);
    }
    assert.ok(afterPublish.some(([op, file]) => op === 'lstat' && file === full));
    assert.ok(afterPublish.some(([op, file]) => op === 'realpath' && file === full));
    assert.deepEqual(f.fs.ops.filter(([op, file]) => op === 'mkdir' && file.startsWith(at(ROOT, 'target/one'))).map(([, file]) => file),
      output.includes('/one/') ? ['target/one', 'target/one/two'].map((name) => at(ROOT, name)) : []);
  }
  for (const scenario of ['target link', 'inner link', 'leaf link', 'leaf hardlink', 'log link', 'write swap', 'post-write swap']) {
    const f = fixture();
    const out = 'target/out/one.json';
    const parent = at(ROOT, 'target/out');
    const resolved = at(ROOT, out);
    if (scenario === 'target link') f.fs.link(at(ROOT, 'target'), TMP);
    if (scenario === 'inner link') {
      f.fs.mkdirSync(at(ROOT, 'target/other'), { recursive: true });
      f.fs.link(parent, at(ROOT, 'target/other'));
    }
    if (scenario === 'leaf link') f.fs.link(resolved, at(MEDIA, 'previous.json'));
    if (scenario === 'leaf hardlink') {
      f.fs.seed(resolved, '{}');
      f.fs.get(resolved).info.nlink = 2n;
    }
    if (scenario === 'log link') f.fs.link(at(ROOT, `${LOG}env.log`), at(MEDIA, 'previous.log'));
    if (scenario === 'write swap') {
      f.fs.mkdirSync(parent, { recursive: true });
      f.onRun((program, args) => {
        if (program === 'npm' && args.includes('e2e')) f.fs.get(parent).info.ino += 1n;
      });
    }
    if (scenario === 'post-write swap') f.fs.intercept = (op, file) => {
      if (op === 'renamed' && file === resolved) {
        f.fs.nodes.delete(resolved);
        f.fs.get(parent).info.ino += 1n;
      }
    };
    const failed = outcome(f, ['--out', out], 2);
    assert.equal(failed.result, null, scenario);
    if (!scenario.startsWith('leaf')) assert.ok(!f.fs.nodes.has(resolved), scenario);
    if (scenario !== 'post-write swap') {
      assert.ok(!f.fs.ops.some(([op, file]) => op === 'renamed' && file.startsWith(at(ROOT, LOG))), scenario);
    }
  }

  for (const [trigger, victim] of [[`${LOG}env.log`, 'AC-1.2.e2e.json'], [OUTPUT, 'AC-1.2.log']]) {
    const f = fixture();
    const archive = at(ROOT, `${LOG}${victim}`);
    const out = at(ROOT, OUTPUT);
    let replacement;
    f.fs.intercept = (op, file) => {
      if (op === 'renamed' && file === at(ROOT, trigger)) {
        replacement = f.fs.newNode('file', f.fs.get(archive).bytes);
        f.fs.nodes.set(archive, replacement);
      }
    };
    assert.equal(outcome(f, ['--ac', '1'], 2).result, null);
    assert.ok(f.messages.some((line) => line.includes('Published output identity changed')));
    assert.equal(f.fs.ops.some(([op, file]) => op === 'renamed' && file === out), trigger === OUTPUT);
    assert.equal(f.fs.ops.some(([op, file]) => op === 'unlink' && file === out), trigger === OUTPUT);
    assert.ok(!f.fs.nodes.has(out));
    assert.equal(f.fs.get(archive), replacement);
  }

  for (const substitution of ['plain parent', 'linked parent', 'different file', 'file during realpath', 'file during log recheck', 'result realpath']) {
    const f = fixture();
    const out = 'target/out/result.json';
    const resolved = at(ROOT, out);
    const parent = path.dirname(resolved);
    const outside = at(MEDIA, 'result.json');
    f.fs.seed(outside, 'unrelated result');
    let written;
    f.fs.intercept = (op, file, node) => {
      if (op === 'renamed' && file === resolved) {
        written = node;
        if (substitution === 'linked parent') f.fs.link(parent, MEDIA);
        if (substitution === 'plain parent' || substitution === 'different file') {
          f.fs.nodes.set(parent, f.fs.newNode('dir'));
        }
        if (substitution === 'different file') f.fs.nodes.set(resolved, f.fs.newNode('file', Buffer.from('replacement')));
      }
      if (written && substitution === 'result realpath' && op === 'realpath' && file === resolved) {
        throw new Error('Injected result realpath failure');
      }
      if (written && op === 'realpath' && ((substitution === 'file during realpath' && file === resolved) ||
        (substitution === 'file during log recheck' && file === at(ROOT, `${LOG}env.log`)))) {
        f.fs.nodes.set(resolved, f.fs.newNode('file', Buffer.from('replacement')));
      }
    };
    assert.equal(outcome(f, ['--ac', '1', '--out', out], 2).result, null);
    assert.ok(written, substitution);
    assert.ok(f.messages.some((line) => /identity changed|Not a plain directory|Injected result realpath failure/.test(line)), substitution);
    const removed = substitution === 'plain parent' || substitution === 'result realpath';
    assert.equal(f.fs.ops.some(([op, file]) => op === 'unlink' && file === resolved), removed, substitution);
    if (removed) assert.ok(!f.fs.nodes.has(resolved), substitution);
    if (substitution.includes('file')) assert.equal(f.fs.get(resolved).bytes.toString(), 'replacement');
    assert.equal(f.fs.get(outside).bytes.toString(), 'unrelated result');
  }
});

test('T-20 tier A, clean isolated inputs and true entry execution proof', () => {
  for (const doc of [{ ...goodBudget(), tier: 'B' }, { ...goodBudget(), pass: false }, null]) {
    const f = fixture();
    f.onRun((program, args) => program === 'node' && args[0] === 'scripts/companion-bundle-budget.mjs'
      ? result(doc ? JSON.stringify(doc) : '{') : undefined);
    assert.equal(gate(outcome(f, [], 1, 'fail'), 'V-10.companion').verdict, 'fail');
  }
  const badBuild = fixture();
  badBuild.onRun((program, args, opts) => {
    if (program === 'npm' && args[3] === 'build') {
      buildFixture(badBuild.fs, opts.cwd, { invalid: true });
      return result();
    }
  });
  assert.equal(gate(outcome(badBuild, [], 1, 'fail'), 'V-10.companion').verdict, 'fail');
  const f = fixture();
  f.put('companion/.env.production.local', 'VITE_DEMO=value\n');
  f.fs.seed(at(ROOT, 'companion/.env.development.local'), 'VITE_DEMO=other\n');
  f.fs.seed(at(ROOT, 'companion/local-config.txt'), 'never copied\n');
  Object.assign(f.vars, { vite_fake: 'local', KORDOX_OVERRIDE: 'local', NODE_ENV: 'test', NODE_OPTIONS: 'local', VITEST: 'true' });
  const { controlled } = f.useDevice();
  const passed = outcome(f, strict, 3, 'pending-device');
  const build = f.calls.find(({ program, args }) => program === 'npm' && args[3] === 'build');
  assert.ok(build);
  assert.equal(build.env.KORDOX_COMPANION_BASE, controlled.env.KORDOX_COMPANION_BASE);
  assert.equal(build.env.VITE_COMPANION_RP_ID, controlled.env.VITE_COMPANION_RP_ID);
  assert.deepEqual(Object.keys(cleanBuildEnv(f.vars)), []);
  assert.ok(f.fs.ops.some(([op, file]) => op === 'write' && file.includes('v12m2-drift-') && file.endsWith('.env.production.local')));
  assert.ok(f.fs.ops.every(([op, file]) => op !== 'write' || !file.includes('v12m2-pwa-') ||
    !/env\..*\.local$|local-config\.txt$/.test(file)));
  assert.ok(gate(passed, 'V-10.companion').metrics.buildEnvSha256);
  for (const damage of [
    (row) => { row.entryMarker = 'f'.repeat(64); },
    (row) => { row.entryMarker = null; },
    (row) => { row.entryPath = 'assets/old-entry.js'; },
    (row) => { row.scripts[0].sha256 = '1'.repeat(64); },
    (row) => { row.scripts[0].path = 'assets/old-entry.js'; },
    (row) => { row.scripts.pop(); },
    (row) => { row.scripts[0].bytes += 1; },
  ]) {
    const f = deviceCheck();
    damage(f.runtime.entries[0]);
    f.fs.json(at(MEDIA, 'pwa-runtime.json'), f.runtime);
    assert.match(String(f.verify().get(f.manifest.entries[0].id)), /R-1/);
  }
  const noMarker = deviceCheck();
  assert.ok(noMarker.verify({ build: { ...noMarker.build, entryMarker: null } }).size > 0);
});
