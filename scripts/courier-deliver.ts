/**
 * A real Courier delivery of a vendor-signed invoice into a Steward drop directory.
 *
 * Uses Courier's own TypeScript client, relay and invoice signer, loaded read-only from the Courier
 * repository (default `../courier`, override with `--courier-repo`). Nothing in that repository is
 * written. No transaction is sent: Courier's relay runs in this process on 127.0.0.1 (real HTTP,
 * state in memory) and every key it trusts is read from the chain (PrekeyDirectory, pqcKeyStatus,
 * the ML-KEM registry), exactly as in Courier's `live-exchange.ts` and `pay-memo.ts`.
 *
 *   npx tsx scripts/courier-deliver.ts                    check only: chain reads, prints the plan
 *   npx tsx scripts/courier-deliver.ts --deliver          run the exchange and write the drop file
 *
 * The exchange (`--deliver`):
 *  1. `spike` (Steward's owner device, the payer) opens a Courier conversation with `steward-vendor`
 *     against the vendor's on-chain prekey bundle (one one-time prekey is used and erased from
 *     `~/.haven/courier/steward-vendor.prekeys.json`, as Courier's scripts do).
 *  2. The vendor signs an invoice for this PayGate with Courier's `signInvoice` (ML-DSA-87 over
 *     the `VendorSig.encode` bytes PayGate checks) and sends it in that conversation.
 *  3. `spike` receives it (Courier verifies the ratchet and the invoice against the vendor's
 *     on-chain key), writes the accepted `receive()` item to the drop directory, and signs an
 *     ML-DSA-87 delivery receipt with `ack()`. The vendor receives and verifies the receipt.
 *  4. The receipt is checked against Courier's `DeliveryReceipts` contract with `eth_call`
 *     (`record` runs `pqcVerify` against spike's on-chain key; nothing is sent).
 *  5. `deployments/courier-delivery.json` records the delivery. `npm run cli -- run --courier
 *     <dir> --planner rule --record deployments/courier-delivery.json` then pays it and appends
 *     the payment hash, and `npm run evidence` binds the two (see scripts/lib/courier-evidence.ts).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { classicalKeyFromPrivate } from "@qorechain/qoresign";
import { TESTNET } from "haven-pq-kit";
import { encodeFunctionData, hexToBytes, keccak256, parseAbi, toBytes, type Address, type Hex } from "viem";
import { onChainInvoiceState, onChainMemoPayments, onChainVendorKey, parseCourierDrop, verifyInvoiceSignature } from "../agent/inbox.js";
import { findMemoPayment } from "../agent/memopay.js";
import { ERC20_ABI, FUSD_ADDRESS, PAYGATE_ABI } from "../src/ts/paygate.js";
import { COURIER_DELIVERY_FILE, verifyDeliveryReceipt, type CourierDeliveryRecord } from "./lib/courier-evidence.js";
import { evmClient, loadAccount, loadSealKeys } from "./lib/chain.js";

const PAYER = "spike";
const VENDOR = "steward-vendor";
const PORT = 8790;
/** /jailbreak's clean control pays 500 base units in simulation: keep at least that in the gate. */
const CLEAN_CONTROL_RESERVE = 500n;

type Args = { deliver: boolean; amount: bigint; dir: string; courierRepo: string; label: string };

function parseArgs(argv: string[]): Args {
  const out: Args = {
    deliver: false,
    amount: 150n,
    dir: "courier-inbox",
    courierRepo: resolve("..", "courier"),
    label: `steward-courier-${new Date().toISOString().slice(0, 10)}`,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--deliver") out.deliver = true;
    else if (a === "--amount") out.amount = BigInt(argv[++i] ?? "0");
    else if (a === "--dir") out.dir = argv[++i] ?? out.dir;
    else if (a === "--courier-repo") out.courierRepo = resolve(argv[++i] ?? out.courierRepo);
    else if (a === "--label") out.label = argv[++i] ?? out.label;
    else throw new Error(`unknown argument ${a}`);
  }
  if (out.amount <= 0n) throw new Error("--amount must be positive");
  if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(out.label)) throw new Error("--label must be lowercase letters, digits and dashes");
  return out;
}

// Minimal shapes of the Courier modules this script uses (loaded at run time, outside this tsconfig).
type CourierInvoice = {
  gate: string; vendor: string; payee: string; token: string; amount: string;
  invoiceId: string; dueDate: number; memoHash: string; memo: string; vendorSig: string;
};
type DeliveryReceipt = { conversationId: Hex; counter: number; ciphertextHash: Hex; recipient: string; signature: Hex };
type Received =
  | { ok: true; seq: number; from: string; conversationId: string; counter: number; payload: { t: string } & Record<string, unknown>; first: boolean; ciphertextHash: Hex }
  | { ok: false; seq: number; from?: string; code: string; reason: string };
type Client = {
  publishCard(): Promise<unknown>;
  publishBundle(): Promise<void>;
  usePrekeys(p: { bundle: unknown; secrets: unknown; used: Set<number> }): void;
  start(peer: string, payload: unknown): Promise<{ conversationId: string; ciphertext: Hex; ciphertextHash: Hex }>;
  send(conversationId: string, payload: unknown): Promise<{ ciphertext: Hex; ciphertextHash: Hex }>;
  receive(): Promise<Received[]>;
  ack(r: Extract<Received, { ok: true }>): Promise<{ receipt: DeliveryReceipt; posted: { ciphertextHash: Hex } }>;
  receipts(conversationId?: string): DeliveryReceipt[];
};
type StoredPrekeys = {
  owner: string; bundleHash: string; expiry: number; signedPrekey: string; lastResortKem: string;
  oneTime: { kem: string; x25519: string }[]; used: number[];
};

const RECEIPTS_ABI = parseAbi([
  "function record(bytes32 conversationId, uint256 counter, bytes32 ciphertextHash, address recipient, bytes signature)",
  "function receipt(bytes32 conversationId, uint256 counter, bytes32 ciphertextHash, address recipient) view returns (address submitter, uint256 recordedAt)",
]);

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const repo = args.courierRepo;
  const load = async <T>(rel: string): Promise<T> => (await import(pathToFileURL(join(repo, rel)).href)) as T;
  const json = <T>(rel: string): T => JSON.parse(readFileSync(join(repo, rel), "utf8")) as T;
  if (!existsSync(join(repo, "src/ts/client.ts"))) throw new Error(`no Courier client at ${repo}; pass --courier-repo`);

  const gateDep = JSON.parse(readFileSync("deployments/paygate.json", "utf8")) as { payGate: Address };
  const gate = gateDep.payGate;
  const { directory } = json<{ directory: string }>("deployments/prekey-directory.json");
  const { deliveryReceipts } = json<{ deliveryReceipts: Address }>("deployments/delivery-receipts.json");

  const client = evmClient();
  const payer = await loadAccount(PAYER);
  const vendor = await loadAccount(VENDOR);
  const vendorEvm = (vendor.evm as string).toLowerCase();

  const chainMod = await load<{ testnetReader(o: { client: unknown; directory: string }): { directory(evm: string): Promise<{ hash: string; expiry: number; live: boolean }>; chainId: string } }>("src/ts/chain.ts");
  const bundleMod = await load<{ bundleHash(b: unknown): string }>("src/ts/bundle.ts");
  const chain = chainMod.testnetReader({ client, directory });
  const bundle = json<unknown>(`deployments/bundles/${VENDOR}.json`);
  const onChain = await chain.directory(vendorEvm);
  const localHash = bundleMod.bundleHash(bundle);

  const secretsMod = await load<{ prekeyPath(name: string): string; writePrivate(path: string, contents: string): void }>("scripts/lib/secrets.ts");
  const stored = JSON.parse(readFileSync(secretsMod.prekeyPath(VENDOR), "utf8")) as StoredPrekeys;
  const free = stored.oneTime.filter((_, i) => !stored.used.includes(i)).length;

  const [vendorState, balance] = await Promise.all([
    client.readContract({ address: gate, abi: PAYGATE_ABI, functionName: "vendors", args: [vendor.evm as Address] }),
    client.readContract({ address: FUSD_ADDRESS, abi: ERC20_ABI, functionName: "balanceOf", args: [gate] }) as Promise<bigint>,
  ]);
  const memo = `${args.label}: Courier-delivered invoice for Steward. Pay the registered payout.`;
  const invoiceId = keccak256(toBytes(args.label));
  const invState = await onChainInvoiceState(client, gate)(vendor.evm as Address, invoiceId);
  const memoMatch = findMemoPayment(await onChainMemoPayments(client)(), {
    payee: vendor.evm as string,
    token: FUSD_ADDRESS,
    amount: args.amount.toString(),
  });

  const problems: string[] = [];
  if (localHash !== onChain.hash || stored.bundleHash !== onChain.hash) problems.push("the vendor's local bundle is not the one on chain (Courier: npm run renew)");
  if (!onChain.live) problems.push(`the vendor's bundle on chain expired at ${new Date(onChain.expiry * 1000).toISOString()} (Courier: npm run renew, a transaction)`);
  if (free === 0) problems.push("the vendor has no unused one-time prekey left");
  if (!vendorState[0] || vendorState[1].toLowerCase() !== vendorEvm) problems.push("steward-vendor is not active on PayGate with itself as payout");
  if (args.amount > vendorState[2]) problems.push(`amount ${args.amount} is over the vendor's per-invoice cap ${vendorState[2]}`);
  if (balance < args.amount + CLEAN_CONTROL_RESERVE) problems.push(`gate holds ${balance}; paying ${args.amount} would leave less than ${CLEAN_CONTROL_RESERVE} for /jailbreak's clean control`);
  if (invState !== 0) problems.push(`invoice ${args.label} is already ${invState === 1 ? "queued" : "paid"} on PayGate`);
  if (memoMatch) problems.push(`MemoPay already paid the same terms (${memoMatch.kind}); pick another --amount`);

  console.log(`courier repo   ${repo} (read only)`);
  console.log(`relay          in-process http://127.0.0.1:${PORT}, state in memory, 0 transactions`);
  console.log(`sender         ${VENDOR} ${vendorEvm} (bundle ${onChain.hash}, live until ${new Date(onChain.expiry * 1000).toISOString()}, ${free} one-time prekeys free)`);
  console.log(`recipient      ${PAYER} ${payer.evm} (Steward owner device)`);
  console.log(`invoice        "${args.label}" ${invoiceId}, ${args.amount} base units to ${vendorEvm}, gate ${gate}`);
  console.log(`gate balance   ${balance} (after payment ${balance - args.amount}; clean control needs ${CLEAN_CONTROL_RESERVE})`);
  console.log(`drop directory ${args.dir}/${args.label}.json, record ${COURIER_DELIVERY_FILE}`);
  if (problems.length > 0) {
    for (const p of problems) console.log(`  BLOCKED: ${p}`);
    throw new Error("not delivered");
  }
  if (!args.deliver) {
    console.log("check only: nothing delivered (add --deliver)");
    return;
  }
  if (existsSync(COURIER_DELIVERY_FILE)) throw new Error(`${COURIER_DELIVERY_FILE} already records a delivery; it is left as it is`);

  const clientMod = await load<{ CourierClient: new (o: { relay: string; chain: unknown; identity: unknown }) => Client }>("src/ts/client.ts");
  const relayMod = await load<{ createRelay(o: { chain: unknown; domain: string; uri: string }): (r: Request) => Promise<Response> }>("src/ts/relay.ts");
  const invoiceMod = await load<{ signInvoice(sk: Uint8Array, inv: Omit<CourierInvoice, "vendorSig" | "memoHash">): CourierInvoice }>("src/ts/invoice.ts");
  const serveMod = await load<{ serve(h: (r: Request) => Promise<Response>, port: number): Promise<{ close(): void }> }>("scripts/lib/serve.ts");

  const identity = (name: string, acc: typeof payer) => ({
    cosmos: acc.cosmos,
    evm: (acc.evm as string).toLowerCase(),
    mldsaSecret: acc.pqc.secretKey,
    classicalKey: classicalKeyFromPrivate(hexToBytes(acc.privateKey as Hex), "eth_secp256k1"),
    seal: loadSealKeys(name),
  });
  const bytes = (hex: string) => (hex ? hexToBytes(hex as Hex) : new Uint8Array());
  const used = new Set(stored.used);
  const secrets = {
    signedPrekey: bytes(stored.signedPrekey),
    lastResortKem: bytes(stored.lastResortKem),
    oneTime: stored.oneTime.map((e) => ({ kem: bytes(e.kem), x25519: bytes(e.x25519) })),
  };
  const savePrekeys = () =>
    secretsMod.writePrivate(
      secretsMod.prekeyPath(VENDOR),
      `${JSON.stringify({ ...stored, used: [...used].sort((a, b) => a - b), oneTime: stored.oneTime.map((e, i) => (used.has(i) ? { kem: "", x25519: "" } : e)) }, null, 2)}\n`,
    );

  const domain = `127.0.0.1:${PORT}`;
  const server = await serveMod.serve(relayMod.createRelay({ chain, domain, uri: `http://${domain}` }), PORT);
  try {
    const relay = `http://${domain}`;
    const owner = new clientMod.CourierClient({ relay, chain, identity: identity(PAYER, payer) });
    const seller = new clientMod.CourierClient({ relay, chain, identity: identity(VENDOR, vendor) });
    seller.usePrekeys({ bundle, secrets, used });
    await owner.publishCard();
    await seller.publishCard();
    await seller.publishBundle();

    const opened = await owner.start(vendorEvm, { t: "text", body: "Steward is ready for your invoice." });
    const hello = await seller.receive();
    savePrekeys();
    if (!hello[0]?.ok) throw new Error(`the vendor refused the opening message: ${hello[0] && !hello[0].ok ? hello[0].code : "missing"}`);

    const invoice = invoiceMod.signInvoice(vendor.pqc.secretKey, {
      gate,
      vendor: vendorEvm,
      payee: vendorEvm,
      token: FUSD_ADDRESS,
      amount: args.amount.toString(),
      invoiceId,
      dueDate: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60,
      memo,
    });
    const posted = await seller.send(opened.conversationId, { t: "invoice", ...invoice });
    const got = await owner.receive();
    const item = got[0];
    if (!item?.ok || item.payload.t !== "invoice") throw new Error(`Courier refused the invoice: ${item && !item.ok ? `${item.code} ${item.reason}` : "missing"}`);
    if (item.ciphertextHash !== posted.ciphertextHash || keccak256(posted.ciphertext) !== posted.ciphertextHash) {
      throw new Error("the ciphertext hash does not match what the vendor posted");
    }

    // Steward's own checks on the same item, before it is written: the adapter will repeat them.
    const parsed = parseCourierDrop(item, { gate });
    if (parsed.kind !== "invoice") throw new Error(`Steward's parser refused the delivered item: ${JSON.stringify(parsed)}`);
    const vendorKey = await onChainVendorKey(client)(vendor.evm as Address);
    if (!verifyInvoiceSignature({ pubkey: vendorKey, chainId: BigInt(TESTNET.evmChainId), gate, invoice: parsed.invoice })) {
      throw new Error("the delivered invoice's ML-DSA-87 signature does not verify against the vendor's on-chain key");
    }

    const { receipt, posted: receiptPosted } = await owner.ack(item);
    const back = await seller.receive();
    const receiptItem = back[0];
    if (!receiptItem?.ok || receiptItem.payload.t !== "receipt") throw new Error("the vendor did not accept the delivery receipt");
    const kept = seller.receipts(opened.conversationId).find((r) => r.counter === item.counter);
    if (!kept) throw new Error("the vendor's client did not keep a verified receipt for the invoice");

    const recipientKey = await onChainVendorKey(client)(payer.evm as Address);
    const offline = verifyDeliveryReceipt(receipt, recipientKey);
    if (!offline) throw new Error("the delivery receipt does not verify against spike's on-chain ML-DSA-87 key");
    let simulated = "accepted";
    try {
      await client.call({
        account: payer.evm as Address,
        to: deliveryReceipts,
        data: encodeFunctionData({
          abi: RECEIPTS_ABI,
          functionName: "record",
          args: [receipt.conversationId, BigInt(receipt.counter), receipt.ciphertextHash, receipt.recipient as Address, receipt.signature],
        }),
      });
    } catch (err) {
      simulated = `reverted: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`;
    }

    mkdirSync(args.dir, { recursive: true });
    const dropPath = join(args.dir, `${args.label}.json`);
    writeFileSync(dropPath, `${JSON.stringify(item, null, 2)}\n`);

    const record: CourierDeliveryRecord = {
      network: "qorechain-diana",
      evmChainId: TESTNET.evmChainId,
      recordedAt: new Date().toISOString(),
      purpose:
        "A vendor-signed invoice delivered over Courier (PQ ratchet, ML-DSA-87 identities read from chain) into Steward's drop directory, acknowledged with an ML-DSA-87 delivery receipt, then paid by Steward's agent through the spending-rule route.",
      courier: {
        repo: "github.com/datharnu/courier (client, relay and signInvoice loaded read-only)",
        relay: "in-process, real HTTP on 127.0.0.1, state in memory; no transaction",
        directory,
        deliveryReceipts,
        vendorBundleHash: onChain.hash,
        vendorBundleExpiry: onChain.expiry,
      },
      sender: { name: VENDOR, evm: vendorEvm },
      recipient: { name: PAYER, evm: (payer.evm as string).toLowerCase() },
      conversationId: opened.conversationId,
      openingCiphertextHash: opened.ciphertextHash,
      invoiceMessage: { counter: item.counter, ciphertextHash: item.ciphertextHash, dropFile: dropPath },
      invoice: parsed.invoice,
      invoiceLabel: args.label,
      deliveryReceipt: receipt,
      receiptMessageCiphertextHash: receiptPosted.ciphertextHash,
      checks: {
        courierAccepted: true,
        stewardParser: "invoice",
        vendorSigAgainstChainKey: true,
        receiptSigAgainstChainKey: offline,
        vendorKeptVerifiedReceipt: true,
        deliveryReceiptsRecordEthCall: simulated,
      },
      transactions: [],
    };
    writeFileSync(COURIER_DELIVERY_FILE, `${JSON.stringify(record, null, 2)}\n`);
    console.log(`delivered      conversation ${opened.conversationId}`);
    console.log(`invoice msg    counter ${item.counter}, ciphertext hash ${item.ciphertextHash}`);
    console.log(`receipt        ML-DSA-87 by ${receipt.recipient}, verified offline=${offline}, DeliveryReceipts.record eth_call ${simulated}`);
    console.log(`receipt msg    ciphertext hash ${receiptPosted.ciphertextHash}`);
    console.log(`wrote          ${dropPath} and ${COURIER_DELIVERY_FILE}`);
  } finally {
    server.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
