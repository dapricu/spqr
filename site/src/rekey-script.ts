/**
 * The script the Censor offers to move an exposed account to Falcon. It runs on the computer of whoever holds the
 * account's key (Node.js), never in a web page: the words are typed when asked and never saved. Kept apart from the
 * page code so a test can check that it parses.
 */
export const REKEY_PACKAGES = 'algosdk@3.9.0 @algorandfoundation/falcon-wasm@1.0.1';

export function rekeyScript(account: string): string {
  return `// rekey.mjs: run it on your own computer, never in a web page.
//   npm i ${REKEY_PACKAGES}
//   node rekey.mjs
import algosdk from 'algosdk';
import { falcon1024 } from '@algorandfoundation/falcon-wasm';
import { createInterface } from 'node:readline/promises';

const ACCOUNT = '${account}';
const algod = new algosdk.Algodv2('', 'https://mainnet-api.4160.nodely.dev', '');
const ask = createInterface({ input: process.stdin, output: process.stdout });

// 1. The Falcon key the account will answer to. For an account that holds a lot or controls a token or a collection,
//    create it offline (for example with Lute Airgap) and paste its address: then the key never touches this computer.
//    Leave it empty to create a new key here instead.
let falcon = (await ask.question('Falcon address to rekey to (empty: create a new key here): ')).trim();
if (falcon) {
  if (!algosdk.isValidAddress(falcon)) throw new Error('not a valid Algorand address');
  // A Falcon address is never a point on the Ed25519 curve: an ordinary address pasted by mistake stops here.
  if (algosdk.couldBeCurvePoint(algosdk.decodeAddress(falcon).publicKey)) throw new Error('that is an ordinary Ed25519 address, not a Falcon one');
  if (falcon === ACCOUNT) throw new Error('that is the account itself');
} else {
  // Write the 25 words on paper: after the rekey they are the only key to the account.
  const falconWords = algosdk.secretKeyToMnemonic(algosdk.generateAccount().sk);
  console.log('Falcon key, 25 words:', falconWords);
  await ask.question('Written down? Press Enter ');
  const seed = algosdk.pq25WordMnemonicToSeed(falconWords, algosdk.FALCON_1024_SCHEME);
  const { publicKey } = falcon1024.generateKey(seed);
  falcon = algosdk.addressFromPQKey(algosdk.FALCON_1024_SCHEME, publicKey).address.toString();
}

// 2. The key that controls the account today signs the rekey (typed here, never saved).
const info = await algod.accountInformation(ACCOUNT).do();
const signer = info.authAddr ? info.authAddr.toString() : ACCOUNT;
const ed = algosdk.mnemonicToSecretKey(await ask.question('25 words of the key that controls it (' + signer + '): '));
ask.close();
if (ed.addr.toString() !== signer) throw new Error('those words are not the key that controls this account');

// 3. One transaction from the account to itself that hands its authority to the Falcon key.
const suggestedParams = await algod.getTransactionParams().do();
const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
  sender: ACCOUNT, receiver: ACCOUNT, amount: 0, rekeyTo: falcon, suggestedParams,
});
await algod.sendRawTransaction(txn.signTxn(ed.sk)).do();
await algosdk.waitForConfirmation(algod, txn.txID(), 10);
console.log('Done: ' + ACCOUNT + ' now answers to the Falcon key ' + falcon);
`;
}
