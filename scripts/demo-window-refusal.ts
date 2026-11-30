/**
 * PayGate refusing, inside a block, calls the agent's OWN scoped EVM window admitted.
 *
 *   npm run demo:window-refusal                     print the plan and simulate both calls (signs and sends nothing on chain)
 *   npm run demo:window-refusal -- --broadcast      run it and write deployments/agent-window-refusal.json
 *   npm run demo:window-refusal -- --funder <name>  the ~/.haven account that tops the agent up (default spike)
 *
 * deployments/agent-window.json showed the window's own limits: four refusals at broadcast, no
 * hash. This shows the next layer. steward-agent opens window W3 (hybrid ML-DSA-87), scoped to
 * PayGate only, two transactions, a budget of exactly two calls at a fixed 400,000 gas, then:
 *
 *   R1  PayGate.pay(the prompt-injected invoice)          -> in a block, status 0, NotAgent(agent EOA)
 *   R2  PayGate.propose(SetAgent(agent EOA)), signed with
 *       the agent's own ML-DSA-87 key                     -> in a block, status 0, SignatureInvalid()
 *
 * The window admits both (in target, in budget); PayGate refuses both, so each has a real hash.
 * R1 does NOT reach the payee check: PayGate's `agent()` is the owner's smart account
 * (0xaC52…7396), which the agent key can drive only through MsgExecuteEVM under the
 * `steward-agent` spending rule. The agent's own account is not PayGate's agent, so `onlyLiveAgent`
 * reverts first. That is the point: a window of its own does not let the agent key pay anything.
 *
 * Before each call: the live window must admit it, and an eth_call of the exact calldata at the
 * exact gas must already revert with the expected error (scripts/lib/window-refusal.ts). After
 * it: the receipt must show status 0 and the Cosmos transaction must carry that same revert.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { TOOLS, toolContext } from "@qorechain/mcp";
import { fetchEvmWindow, msg, openEvmWindowMsg, pqcSign, type UnifiedAccount } from "@qorechain/sdk";
import { readMlDsaKey, TESTNET } from "haven-pq-kit";
import { hexToBytes, keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ACTION_PROPOSE, PAYGATE_ABI, PayGateOp, opHashOf } from "../src/ts/paygate.js";
import { AGENT_COSMOS, AGENT_EVM, AGENT_NAME, formatUqor, snapshotWindow, submitRawTransaction } from "./lib/agent-window.js";
import { NATIVE_FEE_UQOR, broadcast, evmClient, loadAccount } from "./lib/chain.js";
import {
  DEADLINE_SECONDS,
  REFUSAL_GAS,
  buildRefusalPlan,
  checkEvmRefusal,
  decodeRevert,
  emptyRefusalRecord,
  formatRevert,
  refusalCalls,
  refusalPreconditionFailures,
  setAgentParams,
  type DecodedRevert,
  type InjectedFixture,
  type RefusalCall,
  type RefusalRecord,
} from "./lib/window-refusal.js";

const OUT = "deployments/agent-window-refusal.json";
const FIXTURE = "fixtures/injected-invoice.json";

type Args = { broadcast: boolean; funder: string };

export function parseArgs(argv: string[]): Args {
  const args: Args = { broadcast: false, funder: "spike" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--broadcast") args.broadcast = true;
    else if (a === "--funder") args.funder = argv[++i] ?? "";
    else throw new Error(`unknown argument ${a}`);
  }
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(args.funder)) throw new Error("--funder needs an account name");
  if (args.funder === AGENT_NAME) throw new Error("the agent cannot fund itself");
  return args;
}

async function uqorBalance(address: string): Promise<bigint> {
  const body = (await fetch(`${TESTNET.rest}/cosmos/bank/v1beta1/balances/${address}`).then((r) => r.json())) as {
    balances?: { denom: string; amount: string }[];
  };
  return BigInt(body.balances?.find((coin) => coin.denom === "uqor")?.amount ?? "0");
}

async function latestHeight(): Promise<bigint> {
  const body = (await fetch(`${TESTNET.rest}/cosmos/base/tendermint/v1beta1/blocks/latest`).then((r) => r.json())) as {
    block?: { header?: { height?: string } };
  };
  const height = body.block?.header?.height;
  if (!height) throw new Error("could not read the latest height");
  return BigInt(height);
}

async function nativeTxHeight(hash: string): Promise<string | undefined> {
  for (let i = 0; i < 10; i++) {
    const response = await fetch(`${TESTNET.rest}/cosmos/tx/v1beta1/txs/${hash}`);
    if (response.ok) {
      const body = (await response.json()) as { tx_response?: { height?: string } };
      if (body.tx_response?.height) return body.tx_response.height;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return undefined;
}

/** eth_call from the agent at the fixed gas; returns PayGate's decoded revert, or null if none. */
async function simulate(from: Address, call: RefusalCall, gas: bigint): Promise<DecodedRevert | null> {
  try {
    await evmClient().call({ account: from, to: call.to, data: call.data, gas });
    return null;
  } catch (error) {
    let cause: unknown = error;
    while (cause && typeof cause === "object") {
      const data = (cause as { data?: unknown }).data;
      if (typeof data === "string" && data.startsWith("0x")) return decodeRevert(data as Hex);
      cause = (cause as { cause?: unknown }).cause;
    }
    return null;
  }
}

/** The two calls with fresh inputs: R2 is signed now, over the owner message at the current nonce. */
async function buildCalls(payGate: Address, agent: UnifiedAccount): Promise<RefusalCall[]> {
  const client = evmClient();
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as InjectedFixture;
  if (fixture.gate.toLowerCase() !== payGate.toLowerCase()) throw new Error(`${FIXTURE} is for ${fixture.gate}, not ${payGate}`);
  const agentUntil = await client.readContract({ address: payGate, abi: PAYGATE_ABI, functionName: "agentUntil" });
  const deadline = BigInt(Math.floor(Date.now() / 1000)) + DEADLINE_SECONDS;
  const opHash = opHashOf(PayGateOp.SetAgent, setAgentParams(AGENT_EVM, agentUntil));
  const message = await client.readContract({
    address: payGate,
    abi: PAYGATE_ABI,
    functionName: "ownerMessage",
    args: [ACTION_PROPOSE, opHash, deadline],
  });
  // The agent's own key, not the owner's: the signature is well formed and verifies for the
  // agent, so the only reason PayGate refuses is that it is not the owner's key.
  const agentSignature = toHex(pqcSign(agent.pqc.secretKey, hexToBytes(message)));
  return refusalCalls({ payGate, agentEvm: AGENT_EVM, fixture, agentUntil, deadline, agentSignature });
}

async function nativeHashOf(evmHash: string): Promise<string> {
  const tool = TOOLS.find((t) => t.name === "get_transaction");
  if (!tool) throw new Error("@qorechain/mcp has no get_transaction tool");
  for (let i = 0; i < 10; i++) {
    try {
      const tx = (await tool.handler({ network: "testnet", hash: evmHash }, toolContext({ defaultNetwork: "testnet" }))) as { hash: string };
      return tx.hash;
    } catch {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw new Error(`could not find the Cosmos transaction of ${evmHash}`);
}

function save(record: RefusalRecord): void {
  writeFileSync(OUT, `${JSON.stringify(record, null, 2)}\n`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.broadcast && existsSync(OUT)) throw new Error(`${OUT} exists; move it away before recording again`);
  const payGate = (JSON.parse(readFileSync("deployments/paygate.json", "utf8")) as { payGate: Address }).payGate;
  const agent = await loadAccount(AGENT_NAME);
  if (agent.evm.toLowerCase() !== AGENT_EVM.toLowerCase() || agent.cosmos !== AGENT_COSMOS) {
    throw new Error(`~/.haven/${AGENT_NAME}.env derives ${agent.evm}, not ${AGENT_EVM}`);
  }
  const funder = await loadAccount(args.funder);
  const client = evmClient();
  const [agentBalance, funderBalance, key, window, maxFeePerGas, height, payGateAgent] = await Promise.all([
    uqorBalance(agent.cosmos),
    uqorBalance(funder.cosmos),
    readMlDsaKey(client, agent.evm as Address),
    fetchEvmWindow({ rest: TESTNET.rest, address: agent.cosmos }),
    client.getGasPrice(),
    latestHeight(),
    client.readContract({ address: payGate, abi: PAYGATE_ABI, functionName: "agent" }),
  ]);
  if (payGateAgent.toLowerCase() === AGENT_EVM.toLowerCase()) {
    throw new Error("PayGate's agent is the agent's own account now; R1 would not show NotAgent");
  }
  const calls = await buildCalls(payGate, agent);
  const plan = buildRefusalPlan({
    funder: args.funder,
    payGate,
    agentBalanceUqor: agentBalance,
    agentRegistered: key.registered,
    agentPossessionProven: key.possessionProven,
    nativeFeeUqor: NATIVE_FEE_UQOR,
    gas: REFUSAL_GAS,
    maxFeePerGas,
    calls,
  });

  console.log("STATE (read-only)");
  console.log(`  agent: ${AGENT_NAME} ${agent.cosmos} ${agent.evm}, ${formatUqor(agentBalance)}`);
  console.log(`  agent ML-DSA-87 key: registered=${key.registered} algorithm=${key.algorithmId} possessionProven=${key.possessionProven}`);
  console.log(`  agent window now: ${window.found ? JSON.stringify(snapshotWindow(window)) : "none"}`);
  console.log(`  funder: ${args.funder} ${funder.cosmos}, ${formatUqor(funderBalance)}`);
  console.log(`  PayGate: ${payGate}; agent() = ${payGateAgent} (the owner's smart account, not ${AGENT_EVM})`);
  console.log(`  gas price: ${maxFeePerGas} wei; height ${height}`);
  console.log("\nSIMULATION (eth_call from the agent at the fixed gas; no window applies to eth_call)");
  for (const call of calls) {
    const simulated = await simulate(agent.evm as Address, call, REFUSAL_GAS);
    const ok = simulated?.name === call.expectRevert;
    console.log(`  ${call.id}: ${formatRevert(simulated)} ${ok ? "(as expected)" : `(EXPECTED ${call.expectRevert})`}`);
    if (!ok) throw new Error(`${call.id} does not simulate to ${call.expectRevert}; nothing to record`);
  }
  console.log("\nPLAN");
  plan.steps.forEach((step, i) => {
    console.log(`  ${String(i + 1).padStart(2)}. [${step.id}] ${step.signer} / ${step.lane}`);
    console.log(`      ${step.description}`);
    console.log(`      expect: ${step.expect}`);
    console.log(`      max cost: ${formatUqor(step.maxCostUqor)}`);
  });
  console.log("\nCOST");
  if (plan.fundUqor > 0n) console.log(`  funder pays: ${formatUqor(plan.funderUqor)} (transfer + fee)`);
  console.log(`  agent worst case: ${formatUqor(plan.agentWorstCaseUqor)} (open fee + both calls at full gas; a revert refunds unused gas)`);
  if (plan.fundUqor > 0n && funderBalance < plan.funderUqor) {
    throw new Error(`${args.funder} holds ${funderBalance} uqor, needs ${plan.funderUqor}`);
  }
  if (!args.broadcast) {
    console.log("\nDry run: nothing was sent. Add --broadcast to run it.");
    return;
  }
  await run({ payGate, payGateAgent, agent, funder, funderName: args.funder, maxFeePerGas, plan });
}

async function run(ctx: {
  payGate: Address;
  payGateAgent: Address;
  agent: UnifiedAccount;
  funder: UnifiedAccount;
  funderName: string;
  maxFeePerGas: bigint;
  plan: ReturnType<typeof buildRefusalPlan>;
}): Promise<void> {
  const { agent, plan, maxFeePerGas } = ctx;
  const client = evmClient();
  const signer = privateKeyToAccount(agent.privateKey as Hex);
  const record = emptyRefusalRecord({
    payGate: ctx.payGate,
    payGateAgent: ctx.payGateAgent,
    gas: REFUSAL_GAS,
    maxFeePerGas,
    window: plan.window,
  });
  save(record);
  const fail = (id: string, why: string): never => {
    save(record);
    throw new Error(`stopped at ${id}: ${why}. Partial record in ${OUT}.`);
  };

  if (plan.fundUqor > 0n) {
    console.log(`\n== S0-fund`);
    const hash = await broadcast(ctx.funder, [
      msg.bank.send({
        fromAddress: ctx.funder.cosmos,
        toAddress: agent.cosmos,
        amount: [{ denom: "uqor", amount: plan.fundUqor.toString() }],
      }),
    ]);
    const height = (await nativeTxHeight(hash)) ?? "?";
    record.transactions.push({ hash, tier: "pqc", note: `fund ${AGENT_NAME} with ${plan.fundUqor} uqor from ${ctx.funderName}` });
    record.steps.push({ id: "S0-fund", expect: "lands", asExpected: true, height, hash, note: `${plan.fundUqor} uqor` });
    save(record);
    console.log(`funded: ${hash} (height ${height})`);
  }

  console.log(`\n== S-open-W3`);
  const w = plan.window;
  const openHash = await broadcast(
    agent,
    [openEvmWindowMsg({ sender: agent.cosmos, blocks: w.blocks, maxTxs: w.maxTxs, maxValue: w.maxValueUqor.toString(), allowedTargets: w.targets })],
    "hybrid",
  );
  const openHeight = (await nativeTxHeight(openHash)) ?? "?";
  const opened = await fetchEvmWindow({ rest: TESTNET.rest, address: agent.cosmos });
  Object.assign(record.window, { openHash, openHeight, onChain: snapshotWindow(opened) });
  record.transactions.push({
    hash: openHash,
    tier: "pqc",
    note: `${AGENT_NAME} opens its own EVM window W3 (hybrid ML-DSA-87): ${w.maxTxs} tx, ${w.maxValueUqor} uqor, ${w.blocks} blocks, targets PayGate`,
  });
  const openOk =
    opened.found &&
    opened.live &&
    opened.maxTxs === BigInt(w.maxTxs) &&
    opened.maxValue === w.maxValueUqor &&
    opened.allowedTargets.map((t) => t.toLowerCase()).join() === w.targets.map((t) => t.toLowerCase()).join();
  record.steps.push({ id: "S-open-W3", expect: "lands; window live with these bounds", asExpected: openOk, height: openHeight, hash: openHash, note: "MsgOpenEVMWindow" });
  save(record);
  console.log(`opened W3: ${openHash} (height ${openHeight}), expiry ${opened.expiryHeight}`);
  if (!openOk) fail("S-open-W3", `window on chain does not match: ${JSON.stringify(snapshotWindow(opened))}`);

  // Rebuilt after the open: R2's signature binds PayGate's current owner nonce and a fresh deadline.
  const calls = await buildCalls(ctx.payGate, agent);
  for (const call of calls) {
    console.log(`\n== ${call.id}: ${call.description}`);
    const [window, height, balance, simulated] = await Promise.all([
      fetchEvmWindow({ rest: TESTNET.rest, address: agent.cosmos }),
      latestHeight(),
      uqorBalance(agent.cosmos),
      simulate(agent.evm as Address, call, REFUSAL_GAS),
    ]);
    const failures = refusalPreconditionFailures(call, window, {
      height,
      agentBalanceUqor: balance,
      gas: REFUSAL_GAS,
      maxFeePerGas,
      simulated,
    });
    if (failures.length > 0) fail(call.id, `preconditions failed, not sent: ${failures.join("; ")}`);
    const nonce = await client.getTransactionCount({ address: signer.address, blockTag: "pending" });
    const serialized = await signer.signTransaction({
      chainId: 9800,
      type: "eip1559",
      nonce,
      to: call.to,
      data: call.data,
      value: 0n,
      gas: REFUSAL_GAS,
      maxFeePerGas,
      maxPriorityFeePerGas: maxFeePerGas,
    });
    const signedHash = keccak256(serialized);
    const base = {
      id: call.id,
      expect: `included with status 0, revert ${call.expectRevert}`,
      signedHash,
      simulatedRevert: formatRevert(simulated),
      windowBefore: snapshotWindow(window),
      note: `${call.description}. ${call.why}`,
    };
    const submission = await submitRawTransaction(TESTNET.evmRpc, serialized);
    if (submission.kind !== "accepted") {
      record.steps.push({ ...base, asExpected: false, height: height.toString(), chainError: { code: submission.code, message: submission.message } });
      fail(call.id, `refused at broadcast, not in a block: [${submission.code}] ${submission.message}`);
      return;
    }
    const receipt = await client.waitForTransactionReceipt({ hash: submission.hash, timeout: 90_000 });
    const nativeHash = await nativeHashOf(submission.hash);
    const checked = await checkEvmRefusal(
      { hash: submission.hash, expectRevert: call.expectRevert, from: AGENT_EVM, to: call.to },
      { evmRpc: TESTNET.evmRpc, rest: TESTNET.rest, nativeHash },
    );
    const after = await fetchEvmWindow({ rest: TESTNET.rest, address: agent.cosmos });
    record.steps.push({
      ...base,
      asExpected: checked.ok,
      height: receipt.blockNumber.toString(),
      hash: submission.hash,
      revert: formatRevert(checked.revert),
      receiptStatus: checked.status,
      windowAfter: snapshotWindow(after),
    });
    record.transactions.push({
      hash: submission.hash,
      tier: "refused",
      note: `${AGENT_NAME} inside its own window W3: ${call.description}; the window admitted it and PayGate reverted ${formatRevert(checked.revert)} in block ${receipt.blockNumber} (Cosmos tx ${nativeHash})`,
      expectRevert: call.expectRevert,
      from: AGENT_EVM,
      to: call.to,
    });
    save(record);
    console.log(`${checked.ok ? "refused in block as expected" : "UNEXPECTED"}: ${submission.hash} (block ${receipt.blockNumber}) ${checked.detail}`);
    if (!checked.ok) fail(call.id, checked.detail);
  }
  record.status = "complete";
  record.recordedAt = new Date().toISOString();
  save(record);
  console.log(`\nAll steps as expected. Recorded in ${OUT}; re-check with npm run evidence.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
