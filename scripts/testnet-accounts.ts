/**
 * Create your own Falcon account and an account rekeyed to it, on Algorand
 * TESTNET only, and save the resulting transactions as test fixtures.
 *
 *   node scripts/testnet-accounts.ts create   # new keys → .secrets/testnet-accounts.json
 *   (fund the Falcon address with ~5 Testnet ALGO from a Testnet dispenser)
 *   node scripts/testnet-accounts.ts run      # 3 transactions + fixtures
 *
 * Mnemonics are written only to .secrets/ (git-ignored, owner-only) and are
 * never printed. Run with Node 24+ (native TypeScript type stripping).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import algosdk from 'algosdk';
import { falcon1024 } from '@algorandfoundation/falcon-wasm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SECRETS = join(ROOT, '.secrets', 'testnet-accounts.json');
const FIXTURES = join(ROOT, 'test', 'fixtures');
const ALGOD = process.env.TESTNET_ALGOD ?? 'https://testnet-api.4160.nodely.dev';
const INDEXER = process.env.TESTNET_INDEXER ?? 'https://testnet-idx.4160.nodely.dev';
const TESTNET_GENESIS_ID = 'testnet-v1.0';
const FALCON_FEE = 4000n; // 0.004 ALGO: covers Falcon's 2 extra min fees with margin

interface Secrets {
  network: 'testnet';
  falconMnemonic: string;
  falconAddress: string;
  ed25519Mnemonic: string;
  ed25519Address: string;
}

function falconFromMnemonic(mnemonic: string) {
  const seed = algosdk.pq25WordMnemonicToSeed(mnemonic, algosdk.FALCON_1024_SCHEME);
  const { publicKey, privateKey } = falcon1024.generateKey(seed);
  const { address } = algosdk.addressFromPQKey(algosdk.FALCON_1024_SCHEME, publicKey);
  return { address: address.toString(), publicKey, privateKey };
}

function create(): void {
  if (existsSync(SECRETS)) throw new Error(`${SECRETS} already exists; refusing to overwrite`);
  const falconMnemonic = algosdk.secretKeyToMnemonic(algosdk.generateAccount().sk);
  const ed = algosdk.generateAccount();
  const secrets: Secrets = {
    network: 'testnet',
    falconMnemonic,
    falconAddress: falconFromMnemonic(falconMnemonic).address,
    ed25519Mnemonic: algosdk.secretKeyToMnemonic(ed.sk),
    ed25519Address: ed.addr.toString(),
  };
  mkdirSync(dirname(SECRETS), { recursive: true });
  writeFileSync(SECRETS, JSON.stringify(secrets, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(`Keys saved to ${SECRETS} (git-ignored; keep it private).`);
  console.log(`Falcon-1024 account : ${secrets.falconAddress}`);
  console.log(`Ed25519 account     : ${secrets.ed25519Address}  (will be rekeyed to the Falcon key)`);
  console.log('\nFund the FALCON address with ~5 Testnet ALGO from a Testnet dispenser, then run:');
  console.log('  node scripts/testnet-accounts.ts run');
}

async function confirm(algod: algosdk.Algodv2, txid: string): Promise<number> {
  const r = await algosdk.waitForConfirmation(algod, txid, 20);
  return Number(r.confirmedRound);
}

async function saveFixture(name: string, txid: string): Promise<void> {
  // The indexer trails algod by a few seconds.
  for (let i = 0; i < 30; i++) {
    const res = await fetch(`${INDEXER}/v2/transactions/${txid}`);
    if (res.ok) {
      writeFileSync(join(FIXTURES, `${name}.json`), (await res.text()).trim() + '\n');
      console.log(`  fixture test/fixtures/${name}.json`);
      return;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log(`  (indexer has not caught up; fetch ${txid} later)`);
}

async function run(): Promise<void> {
  const s: Secrets = JSON.parse(readFileSync(SECRETS, 'utf8'));
  if (s.network !== 'testnet') throw new Error('secrets file is not for testnet');
  const algod = new algosdk.Algodv2('', ALGOD, '');
  const sp = await algod.getTransactionParams().do();
  if (sp.genesisID !== TESTNET_GENESIS_ID) throw new Error(`${ALGOD} is ${sp.genesisID}, not Testnet; nothing signed`);

  const falcon = falconFromMnemonic(s.falconMnemonic);
  if (falcon.address !== s.falconAddress) throw new Error('Falcon key does not match its stored address');
  const ed = algosdk.mnemonicToSecretKey(s.ed25519Mnemonic);
  const falconSigner = (sender: string) =>
    algosdk.addressWithSignersFromRawFalcon1024Signer(
      { falcon1024PublicKey: falcon.publicKey, falcon1024Signer: async (b: Uint8Array) => falcon1024.signCompressed(falcon.privateKey, b) },
      algosdk.Address.fromString(sender),
    );

  const info = await algod.accountInformation(s.falconAddress).do();
  if (info.amount < 2_000_000n) throw new Error(`fund ${s.falconAddress} first (has ${info.amount} µALGO)`);

  // 1. Native Falcon transaction: the Falcon account pays 1 ALGO to the Ed25519 account.
  const pay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: s.falconAddress,
    receiver: s.ed25519Address,
    amount: 1_000_000,
    note: new TextEncoder().encode('algorand-quantum-readiness fixture: native Falcon'),
    suggestedParams: { ...sp, flatFee: true, fee: FALCON_FEE },
  });
  const [signedPay] = await falconSigner(s.falconAddress).txnSigner([pay], [0]);
  await algod.sendRawTransaction(signedPay!).do();
  console.log(`1. native Falcon payment ${pay.txID()} round ${await confirm(algod, pay.txID())}`);

  // 2. The Ed25519 account rekeys itself to the Falcon address (signed with Ed25519).
  const rekey = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: s.ed25519Address,
    receiver: s.ed25519Address,
    amount: 0,
    rekeyTo: s.falconAddress,
    suggestedParams: { ...sp, flatFee: true, fee: 1000n },
  });
  await algod.sendRawTransaction(rekey.signTxn(ed.sk)).do();
  console.log(`2. rekey to Falcon      ${rekey.txID()} round ${await confirm(algod, rekey.txID())}`);

  // 3. The rekeyed account sends a transaction authorised by the Falcon key.
  const sp2 = await algod.getTransactionParams().do();
  const self = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: s.ed25519Address,
    receiver: s.ed25519Address,
    amount: 0,
    note: new TextEncoder().encode('algorand-quantum-readiness fixture: rekeyed to Falcon'),
    suggestedParams: { ...sp2, flatFee: true, fee: FALCON_FEE },
  });
  const [signedSelf] = await falconSigner(s.ed25519Address).txnSigner([self], [0]);
  await algod.sendRawTransaction(signedSelf!).do();
  console.log(`3. rekeyed, Falcon-signed ${self.txID()} round ${await confirm(algod, self.txID())}`);

  await saveFixture('own-testnet-native', pay.txID());
  await saveFixture('own-testnet-rekey', rekey.txID());
  await saveFixture('own-testnet-rekeyed', self.txID());
  console.log('\nRun `npm test`: the own-testnet-* fixtures are checked automatically.');
}

const cmd = process.argv[2];
try {
  if (cmd === 'create') create();
  else if (cmd === 'run') await run();
  else console.log('usage: node scripts/testnet-accounts.ts create|run');
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exitCode = 1;
}
