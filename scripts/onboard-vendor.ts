/**
 * Onboard a second vendor on the deployed PayGate through the owner's timelocked AddVendor op.
 *
 *   npx tsx scripts/onboard-vendor.ts                 plan: reads the chain, prints every step and its cost
 *   npx tsx scripts/onboard-vendor.ts --broadcast     send the steps that are still missing
 *
 * Options: --name <account> (default steward-vendor-2, a new ~/.haven account, created locally if
 * missing; no transaction), --cap <base units> (default 5000), --payout <0x…> (default the vendor's
 * own address). Steps, each skipped when the chain shows it done (the script resumes):
 *  1. `spike` sends the vendor 400,000 uqor for its registration fee (only if it holds < 250,000).
 *  2. The vendor registers its ML-DSA-87 key with proof of possession (`MsgRegisterPQCKeyV2`).
 *  3. In one hybrid-signed EVM window of `spike` scoped to PayGate (2 tx, 300 blocks):
 *     `propose(AddVendor(vendor, payout, cap))` signed with the owner's ML-DSA-87 key, wait for the
 *     60 s timelock on chain time, then `execute`. PayGate re-checks the vendor's registered,
 *     possession-proven ML-DSA-87 key at both steps.
 * Changes nothing else on PayGate: owner, agent, daily cap and the first vendor stay as they are.
 * Records every hash in deployments/vendor-2.json (read by `npm run evidence`).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fetchPqcStatus, msg } from "@qorechain/sdk";
import { readMlDsaKey, requireMlDsaKey, signAuth, TESTNET } from "haven-pq-kit";
import { encodeFunctionData, type Address, type Hex } from "viem";
import { ACTION_PROPOSE, PAYGATE_ABI, PayGateOp, encodeAddVendorParams, opHashOf } from "../src/ts/paygate.js";
import {
  NATIVE_FEE_UQOR,
  broadcast,
  ensureAccount,
  evmClient,
  loadAccount,
  registerMlDsa,
  sendScopedContractTx,
  withEvmWindow,
} from "./lib/chain.js";

const OWNER = "spike";
const RECORD = "deployments/vendor-2.json";
const FUND_UQOR = 400_000n;
const FUND_BELOW_UQOR = 250_000n;
const WINDOW = { txs: 2, maxValueUqor: "4000000", blocks: 300 };

type Args = { broadcast: boolean; name: string; cap: bigint; payout?: Address };
type Tx = { hash: string; tier: "pqc" | "enrollment" | "classical"; note: string };
type VendorRecord = {
  network: "qorechain-diana";
  evmChainId: number;
  purpose: string;
  payGate: Address;
  vendor: { name: string; cosmos: string; evm: Address; payout: Address; perInvoiceCap: string };
  opHash?: Hex;
  readBack?: { active: boolean; payout: string; perInvoiceCap: string; epoch: string; pqcKey: string };
  transactions: Tx[];
};

function parseArgs(argv: string[]): Args {
  const out: Args = { broadcast: false, name: "steward-vendor-2", cap: 5_000n };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--broadcast") out.broadcast = true;
    else if (a === "--name") out.name = argv[++i] ?? out.name;
    else if (a === "--cap") out.cap = BigInt(argv[++i] ?? "0");
    else if (a === "--payout") out.payout = argv[++i] as Address;
    else throw new Error(`unknown argument ${a}`);
  }
  if (out.name === "steward-vendor" || out.name === OWNER) throw new Error("--name must be a new vendor account");
  if (out.cap <= 0n) throw new Error("--cap must be positive");
  if (out.payout && !/^0x[0-9a-fA-F]{40}$/.test(out.payout)) throw new Error("--payout must be an address");
  return out;
}

async function uqorOf(cosmos: string): Promise<bigint> {
  const body = (await fetch(`${TESTNET.rest}/cosmos/bank/v1beta1/balances/${cosmos}/by_denom?denom=uqor`).then((r) => r.json())) as {
    balance?: { amount?: string };
  };
  return BigInt(body.balance?.amount ?? "0");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const dep = JSON.parse(readFileSync("deployments/paygate.json", "utf8")) as { payGate: Address; timelockDelay: string };
  const gate = dep.payGate;
  const client = evmClient();
  const owner = await loadAccount(OWNER);
  const vendor = await ensureAccount(args.name);
  const vendorEvm = vendor.evm as Address;
  const payout = args.payout ?? vendorEvm;
  const params = encodeAddVendorParams(vendorEvm, payout, args.cap);
  const opHash = opHashOf(PayGateOp.AddVendor, params);

  const record: VendorRecord = existsSync(RECORD)
    ? (JSON.parse(readFileSync(RECORD, "utf8")) as VendorRecord)
    : {
        network: "qorechain-diana",
        evmChainId: TESTNET.evmChainId,
        purpose: "A second vendor onboarded on the deployed PayGate through the owner's timelocked, ML-DSA-87-signed AddVendor op.",
        payGate: gate,
        vendor: { name: args.name, cosmos: vendor.cosmos, evm: vendorEvm, payout, perInvoiceCap: args.cap.toString() },
        transactions: [],
      };
  if (record.vendor.evm.toLowerCase() !== vendorEvm.toLowerCase() || record.vendor.perInvoiceCap !== args.cap.toString() || record.vendor.payout.toLowerCase() !== payout.toLowerCase()) {
    throw new Error(`${RECORD} records a different vendor, cap or payout; it is left as it is`);
  }
  record.opHash = opHash;
  const save = (tx?: Tx) => {
    if (tx) record.transactions.push(tx);
    writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);
  };

  const [vendorUqor, ownerUqor, pqc, current, eta, timelock] = await Promise.all([
    uqorOf(vendor.cosmos),
    uqorOf(owner.cosmos),
    fetchPqcStatus({ rest: TESTNET.rest, address: vendor.cosmos }),
    client.readContract({ address: gate, abi: PAYGATE_ABI, functionName: "vendors", args: [vendorEvm] }),
    client.readContract({ address: gate, abi: PAYGATE_ABI, functionName: "pendingEta", args: [opHash] }),
    client.readContract({ address: gate, abi: PAYGATE_ABI, functionName: "timelockDelay" }),
  ]);
  const needFund = !pqc.registered && vendorUqor < FUND_BELOW_UQOR;
  const needRegister = !pqc.registered;
  const needAdd = !current[0];

  console.log(`PayGate   ${gate} (timelock ${timelock} s)`);
  console.log(`owner     ${OWNER} ${owner.cosmos} ${owner.evm}, ${ownerUqor} uqor`);
  console.log(`vendor    ${args.name} ${vendor.cosmos} ${vendorEvm}, ${vendorUqor} uqor, ML-DSA-87 ${pqc.registered ? "registered" : "not registered"}`);
  console.log(`AddVendor payout ${payout}, per-invoice cap ${args.cap} base units, opHash ${opHash}`);
  console.log("plan:");
  console.log(`  1. fund vendor ${FUND_UQOR} uqor from ${OWNER}: ${needFund ? `send (costs ${OWNER} ${FUND_UQOR + NATIVE_FEE_UQOR} uqor)` : "skip"}`);
  console.log(`  2. register vendor ML-DSA-87 with proof of possession: ${needRegister ? `send (vendor pays ${NATIVE_FEE_UQOR} uqor)` : "skip"}`);
  console.log(
    `  3. ${OWNER} window (PayGate only, ${WINDOW.txs} tx, ${WINDOW.maxValueUqor} uqor cap, ${WINDOW.blocks} blocks): ${
      needAdd ? `${eta === 0n ? "propose, wait the timelock, " : `proposal pending (eta ${eta}), `}execute (costs ${OWNER} ${2n * NATIVE_FEE_UQOR} uqor + EVM gas)` : "skip, vendor already active"
    }`,
  );
  if (!args.broadcast) {
    console.log("plan only: nothing sent (add --broadcast)");
    return;
  }
  save();

  if (needFund) {
    const hash = await broadcast(owner, [
      msg.bank.send({ fromAddress: owner.cosmos, toAddress: vendor.cosmos, amount: [{ denom: "uqor", amount: FUND_UQOR.toString() }] }),
    ]);
    console.log(`funded ${hash}`);
    save({ hash, tier: "pqc", note: `${OWNER} sends ${FUND_UQOR} uqor to ${args.name} for its key registration` });
    await new Promise((r) => setTimeout(r, 3000));
  }
  if (needRegister) {
    const hash = await registerMlDsa(args.name);
    if (hash) save({ hash, tier: "enrollment", note: `${args.name} ML-DSA-87 registration with proof of possession` });
  }
  let key: Awaited<ReturnType<typeof readMlDsaKey>> | undefined;
  for (let i = 0; i < 15; i++) {
    key = await readMlDsaKey(client, vendorEvm);
    try {
      requireMlDsaKey(key);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  requireMlDsaKey(key!);

  if (needAdd) {
    const pending = await client.readContract({ address: gate, abi: PAYGATE_ABI, functionName: "pendingEta", args: [opHash] });
    let proposeData: Hex | undefined;
    if (pending === 0n) {
      const nonce = await client.readContract({ address: gate, abi: PAYGATE_ABI, functionName: "ownerNonce" });
      const deadline = BigInt(Math.floor(Date.now() / 1000)) + 3600n;
      const { signature } = signAuth(owner.pqc.secretKey, {
        chainId: BigInt(TESTNET.evmChainId),
        contract: gate,
        signer: owner.evm as Address,
        action: ACTION_PROPOSE,
        nonce,
        deadline,
        argsHash: opHash,
      });
      proposeData = encodeFunctionData({ abi: PAYGATE_ABI, functionName: "propose", args: [PayGateOp.AddVendor, params, deadline, signature] });
      // Simulate before opening the window: a refusal here costs nothing.
      await client.call({ account: owner.evm as Address, to: gate, data: proposeData });
    }
    const execData = encodeFunctionData({ abi: PAYGATE_ABI, functionName: "execute", args: [PayGateOp.AddVendor, params] });
    const hashes: { propose?: Hex; execute?: Hex } = {};
    try {
      const done = await withEvmWindow(OWNER, { ...WINDOW, targets: [gate] }, async (acc, { openHash }) => {
        save({ hash: openHash, tier: "pqc", note: `open ${OWNER}'s window (PayGate only) for AddVendor ${args.name}` });
        if (proposeData) {
          hashes.propose = await sendScopedContractTx({ account: acc, to: gate, data: proposeData });
          console.log(`proposed ${hashes.propose}`);
          save({ hash: hashes.propose, tier: "classical", note: `owner ML-DSA-87 propose AddVendor(${args.name}, payout ${payout}, cap ${args.cap})` });
        }
        const etaNow = await client.readContract({ address: gate, abi: PAYGATE_ABI, functionName: "pendingEta", args: [opHash] });
        if (etaNow === 0n) throw new Error("the proposal is not pending on chain");
        for (;;) {
          const block = await client.getBlock();
          if (block.timestamp >= etaNow + 2n) break;
          await new Promise((r) => setTimeout(r, 3000));
        }
        hashes.execute = await sendScopedContractTx({ account: acc, to: gate, data: execData });
        console.log(`executed ${hashes.execute}`);
        save({ hash: hashes.execute, tier: "classical", note: `execute AddVendor(${args.name}) after the ${timelock} s timelock` });
      });
      save({ hash: done.closeHash, tier: "pqc", note: `close ${OWNER}'s AddVendor window` });
    } catch (err) {
      console.error(`window step failed; hashes so far are in ${RECORD}. Re-run with --broadcast to resume.`);
      throw err;
    }
  }

  const after = await client.readContract({ address: gate, abi: PAYGATE_ABI, functionName: "vendors", args: [vendorEvm] });
  record.readBack = {
    active: after[0],
    payout: after[1],
    perInvoiceCap: after[2].toString(),
    epoch: after[3].toString(),
    pqcKey: "registered, ML-DSA-87, possession proven (pqcKeyStatus)",
  };
  save();
  console.log(`vendor ${vendorEvm}: active=${after[0]} payout=${after[1]} cap=${after[2]} epoch=${after[3]}`);
  if (!after[0]) throw new Error("the vendor is not active");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
