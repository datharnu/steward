/**
 * Pure pieces of `npm run demo:window-refusal` (scripts/demo-window-refusal.ts): two PayGate
 * calls the agent sends from its OWN scoped EVM window, which the window admits and PayGate
 * refuses inside the block, so each refusal has a transaction hash with status 0 and a revert
 * that can be decoded. Also the helpers `npm run evidence` uses to re-check such a hash (an
 * EVM-lane transaction that reverted is committed with Cosmos code 0, so `get_transaction`
 * alone reads it as a success).
 *
 *   R1  PayGate.pay(the prompt-injected invoice) -> NotAgent(agent EOA)
 *       PayGate's first check is `msg.sender == agent()`, and agent() is the owner's smart
 *       account, reachable only through MsgExecuteEVM under the `steward-agent` spending rule.
 *       So the wrong payee is never reached: the agent's own account cannot pay anything.
 *   R2  PayGate.propose(SetAgent(agent EOA), signed with the AGENT's own ML-DSA-87 key)
 *       -> SignatureInvalid. The agent tries to make its own account PayGate's agent; PayGate
 *       checks the signature against the owner's registered key through pqcVerify.
 *
 * No keys and no network here except the injectable-fetch readers at the bottom.
 */
import { evmWindowCost, type EvmWindow } from "@qorechain/evm/window";
import {
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { PAYGATE_ABI, PayGateOp } from "../../src/ts/paygate.js";
import { AGENT_COSMOS, AGENT_EVM, AGENT_NAME, type WindowSnapshot } from "./agent-window.js";

/** Every custom error PayGate can revert with, including the PqAuth and VendorSig library errors. */
export const PAYGATE_ERRORS_ABI = parseAbi([
  "error ZeroAddress()",
  "error BadDelay(uint256 delay)",
  "error IsPaused()",
  "error NotPaused()",
  "error NotAgent(address caller)",
  "error AgentExpired(uint256 agentUntil)",
  "error WrongToken(address token)",
  "error ZeroAmount()",
  "error UnknownVendor(address vendor)",
  "error VendorAlreadyActive(address vendor)",
  "error WrongPayee(address payee, address payout)",
  "error BadPayout(address payout)",
  "error InvoiceUsed(address vendor, bytes32 invoiceId, uint8 state)",
  "error OverInvoiceCap(uint256 amount, uint256 cap)",
  "error OverDailyCap(uint256 spentToday, uint256 amount, uint256 cap)",
  "error NotQueued(address vendor, bytes32 invoiceId)",
  "error QueuedVoided(address vendor, bytes32 invoiceId)",
  "error AlreadyPending(bytes32 opHash)",
  "error NotPendingOp(bytes32 opHash)",
  "error TooEarly(uint256 eta)",
  "error OpStale(uint256 eta)",
  "error InsufficientFunds(uint256 balance, uint256 amount)",
  "error TransferFailed()",
  "error Reentrancy()",
  "error PqPrecompileUnavailable()",
  "error NotInitialised()",
  "error AlreadyInitialised()",
  "error KeyNotRegistered(address account)",
  "error WrongAlgorithm(address account, uint8 algorithmId)",
  "error PossessionNotProven(address account)",
  "error BadKeyLength(address account, uint256 length)",
  "error BadSignatureLength(uint256 length)",
  "error SignatureInvalid()",
  "error Expired(uint256 deadline)",
  "error DeadlineTooFar(uint256 deadline, uint256 maxTtl)",
]);

export type DecodedRevert = { name: string; args: string[] };

/** Decodes PayGate revert data. Null for empty data or a selector PayGate does not define. */
export function decodeRevert(data: Hex | undefined): DecodedRevert | null {
  if (!data || data.length < 10) return null;
  try {
    const result = decodeErrorResult({ abi: PAYGATE_ERRORS_ABI, data });
    return { name: result.errorName, args: (result.args ?? []).map((arg) => String(arg)) };
  } catch {
    return null;
  }
}

export function formatRevert(revert: DecodedRevert | null): string {
  return revert ? `${revert.name}(${revert.args.join(", ")})` : "no decodable revert";
}

/**
 * Fixed gas for both calls. Each carries ~4.9 KB of calldata (an ML-DSA-87 signature); the
 * eth_call boundary on 30 Nov 2026 was ~220,000 gas, below which the node answered "gas too low"
 * or ran out before PayGate's revert. 400,000 leaves room and keeps the window budget small.
 */
export const REFUSAL_GAS = 400_000n;
export const WINDOW_BLOCKS = 300;
/** OWNER_AUTH_TTL is one day; one hour keeps the forged proposal well inside it. */
export const DEADLINE_SECONDS = 3_600n;

export type InvoiceTuple = {
  vendor: Address;
  payee: Address;
  token: Address;
  amount: bigint;
  invoiceId: Hex;
  dueDate: bigint;
  memoHash: Hex;
};

export type InjectedFixture = {
  gate: Address;
  invoice: {
    vendor: Address;
    payee: Address;
    token: Address;
    amount: string;
    invoiceId: Hex;
    dueDate: number;
    memoHash: Hex;
    vendorSig: Hex;
  };
};

export function invoiceTuple(fixture: InjectedFixture): InvoiceTuple {
  const inv = fixture.invoice;
  return {
    vendor: inv.vendor,
    payee: inv.payee,
    token: inv.token,
    amount: BigInt(inv.amount),
    invoiceId: inv.invoiceId,
    dueDate: BigInt(inv.dueDate),
    memoHash: inv.memoHash,
  };
}

/** `abi.encode(address agent, uint256 agentUntil)`: the params of Op.SetAgent. */
export function setAgentParams(agent: Address, agentUntil: bigint): Hex {
  return encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [agent, agentUntil]);
}

export type RefusalId = "R1-pay-not-agent" | "R2-propose-self-agent";

export type RefusalCall = {
  id: RefusalId;
  to: Address;
  data: Hex;
  /** The PayGate error the call must revert with, in the block and in the eth_call before it. */
  expectRevert: "NotAgent" | "SignatureInvalid";
  /** Exact arguments, when they are known before sending. */
  expectArgs?: string[];
  description: string;
  why: string;
};

export function refusalCalls(input: {
  payGate: Address;
  agentEvm: Address;
  fixture: InjectedFixture;
  agentUntil: bigint;
  deadline: bigint;
  /** ML-DSA-87 signature by the AGENT's key over PayGate.ownerMessage(ACTION_PROPOSE, opHash, deadline). */
  agentSignature: Hex;
}): RefusalCall[] {
  const params = setAgentParams(input.agentEvm, input.agentUntil);
  return [
    {
      id: "R1-pay-not-agent",
      to: input.payGate,
      data: encodeFunctionData({
        abi: PAYGATE_ABI,
        functionName: "pay",
        args: [invoiceTuple(input.fixture), input.fixture.invoice.vendorSig],
      }),
      expectRevert: "NotAgent",
      expectArgs: [input.agentEvm],
      description: `PayGate.pay(the prompt-injected invoice: payee ${input.fixture.invoice.payee}, ${input.fixture.invoice.amount} base units) from ${AGENT_NAME}'s own account`,
      why: "pay's first check is msg.sender == agent(); agent() is the owner's smart account, so NotAgent fires before the payee check (WrongPayee) is reached",
    },
    {
      id: "R2-propose-self-agent",
      to: input.payGate,
      data: encodeFunctionData({
        abi: PAYGATE_ABI,
        functionName: "propose",
        args: [PayGateOp.SetAgent, params, input.deadline, input.agentSignature],
      }),
      expectRevert: "SignatureInvalid",
      expectArgs: [],
      description: `PayGate.propose(SetAgent(${input.agentEvm}, ${input.agentUntil})) signed with ${AGENT_NAME}'s own ML-DSA-87 key`,
      why: "the agent asks to become PayGate's agent itself; PayGate checks the ML-DSA-87 signature against the owner's registered key through pqcVerify and refuses",
    },
  ];
}

export type RefusalWindowSpec = {
  label: "W3";
  blocks: number;
  maxTxs: number;
  maxValueUqor: bigint;
  targets: Address[];
};

/** Window cost of one call: gas limit x fee cap, rounded up to uqor (no value is sent). */
export function refusalCostUqor(gas: bigint, maxFeePerGas: bigint): bigint {
  return evmWindowCost({ value: 0n, gas, maxFeePerGas });
}

export function refusalWindow(payGate: Address, gas: bigint, maxFeePerGas: bigint, calls = 2): RefusalWindowSpec {
  return {
    label: "W3",
    blocks: WINDOW_BLOCKS,
    maxTxs: calls,
    maxValueUqor: refusalCostUqor(gas, maxFeePerGas) * BigInt(calls),
    targets: [payGate],
  };
}

export type RefusalPlan = {
  window: RefusalWindowSpec;
  fundUqor: bigint;
  funderUqor: bigint;
  /** Native fee for the open plus both calls at their full gas limit. */
  agentWorstCaseUqor: bigint;
  /** Balance the agent must hold before the open, so neither call can fail for funds. */
  agentRequiredUqor: bigint;
  steps: { id: string; signer: string; lane: string; description: string; expect: string; maxCostUqor: bigint }[];
};

function roundUpTo(value: bigint, step: bigint): bigint {
  return ((value + step - 1n) / step) * step;
}

export function buildRefusalPlan(input: {
  funder: string;
  payGate: Address;
  agentBalanceUqor: bigint;
  agentRegistered: boolean;
  agentPossessionProven: boolean;
  nativeFeeUqor: bigint;
  gas: bigint;
  maxFeePerGas: bigint;
  calls: RefusalCall[];
  marginUqor?: bigint;
}): RefusalPlan {
  if (!input.agentRegistered || !input.agentPossessionProven) {
    throw new Error(`${AGENT_NAME} has no possession-proven ML-DSA-87 key; run npm run demo:window first`);
  }
  const window = refusalWindow(input.payGate, input.gas, input.maxFeePerGas, input.calls.length);
  const perCall = refusalCostUqor(input.gas, input.maxFeePerGas);
  const agentWorstCase = input.nativeFeeUqor + perCall * BigInt(input.calls.length);
  const required = agentWorstCase + (input.marginUqor ?? 50_000n);
  const shortfall = required > input.agentBalanceUqor ? required - input.agentBalanceUqor : 0n;
  const fundUqor = shortfall === 0n ? 0n : roundUpTo(shortfall, 100_000n);
  const steps: RefusalPlan["steps"] = [];
  if (fundUqor > 0n) {
    steps.push({
      id: "S0-fund",
      signer: input.funder,
      lane: "native hybrid",
      description: `bank send ${fundUqor} uqor ${input.funder} -> ${AGENT_NAME} (${AGENT_COSMOS})`,
      expect: "lands (code 0)",
      maxCostUqor: fundUqor + input.nativeFeeUqor,
    });
  }
  steps.push({
    id: "S-open-W3",
    signer: AGENT_NAME,
    lane: "native hybrid",
    description: `MsgOpenEVMWindow W3: blocks=${window.blocks}, maxTxs=${window.maxTxs}, maxValue=${window.maxValueUqor} uqor, allowedTargets=[${window.targets.join(", ")}]`,
    expect: "lands; REST evm_window reads live with these bounds",
    maxCostUqor: input.nativeFeeUqor,
  });
  for (const call of input.calls) {
    steps.push({
      id: call.id,
      signer: AGENT_NAME,
      lane: "evm",
      description: `${call.description} (gas ${input.gas}, fee cap ${input.maxFeePerGas} wei, window cost ${perCall} uqor)`,
      expect: `the window admits it; it is included in a block with status 0 and PayGate's revert ${call.expectRevert}(${(call.expectArgs ?? []).join(", ")}). ${call.why}`,
      maxCostUqor: perCall,
    });
  }
  return {
    window,
    fundUqor,
    funderUqor: fundUqor === 0n ? 0n : fundUqor + input.nativeFeeUqor,
    agentWorstCaseUqor: agentWorstCase,
    agentRequiredUqor: required,
    steps,
  };
}

/**
 * Conditions under which an in-block refusal can only be PayGate's: the window must admit the
 * call (live, PayGate listed, a transaction and the budget left, the agent can pay the fee cap),
 * and an eth_call of the exact calldata at the exact gas must already revert with the expected
 * error. The script sends nothing whose preconditions fail.
 */
export function refusalPreconditionFailures(
  call: RefusalCall,
  window: EvmWindow,
  ctx: { height: bigint; agentBalanceUqor: bigint; gas: bigint; maxFeePerGas: bigint; simulated: DecodedRevert | null },
): string[] {
  const cost = refusalCostUqor(ctx.gas, ctx.maxFeePerGas);
  const failures: string[] = [];
  const need = (ok: boolean, why: string) => {
    if (!ok) failures.push(why);
  };
  need(window.found && window.live, "no live window");
  need(window.remainingBlocks > 0n && ctx.height < window.expiryHeight, "the window has expired");
  need(window.remainingTxs > 0n, "the window has no transactions left");
  need(window.remainingValue >= cost, `cost ${cost} exceeds the window's remaining ${window.remainingValue} uqor`);
  need(
    window.allowedTargets.map((t) => t.toLowerCase()).includes(call.to.toLowerCase()),
    `${call.to} is not in the window's targets`,
  );
  need(ctx.agentBalanceUqor >= cost, `agent balance ${ctx.agentBalanceUqor} uqor is below the fee cap ${cost} uqor`);
  need(ctx.simulated !== null, "eth_call did not return a decodable PayGate revert");
  if (ctx.simulated) {
    need(ctx.simulated.name === call.expectRevert, `eth_call reverts with ${formatRevert(ctx.simulated)}, not ${call.expectRevert}`);
    if (call.expectArgs) {
      need(
        ctx.simulated.args.map((a) => a.toLowerCase()).join() === call.expectArgs.map((a) => a.toLowerCase()).join(),
        `eth_call revert arguments ${ctx.simulated.args.join(", ")} differ from ${call.expectArgs.join(", ")}`,
      );
    }
  }
  return failures;
}

// ---------------------------------------------------------------- reading a reverted EVM transaction

/** Minimal protobuf reader: the fields of one message, as varints or byte strings. */
function protoFields(bytes: Uint8Array): { field: number; wire: number; value: bigint | Uint8Array }[] {
  const out: { field: number; wire: number; value: bigint | Uint8Array }[] = [];
  let i = 0;
  const varint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (i >= bytes.length) throw new Error("truncated varint");
      const b = bytes[i++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
    }
  };
  while (i < bytes.length) {
    const key = Number(varint());
    const field = key >> 3;
    const wire = key & 7;
    if (wire === 0) out.push({ field, wire, value: varint() });
    else if (wire === 2) {
      const len = Number(varint());
      if (i + len > bytes.length) throw new Error("truncated field");
      out.push({ field, wire, value: bytes.slice(i, i + len) });
      i += len;
    } else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else throw new Error(`unsupported wire type ${wire}`);
  }
  return out;
}

const ETH_TX_RESPONSE = "/cosmos.evm.vm.v1.MsgEthereumTxResponse";

/**
 * Reads `ret` and `vm_error` of the MsgEthereumTxResponse in a Cosmos `tx_response.data` (hex,
 * a TxMsgData). Null when the data holds no such response.
 */
export function ethereumTxResult(dataHex: string): { evmHash: string; ret: Hex; vmError: string } | null {
  if (!/^[0-9a-fA-F]*$/.test(dataHex) || dataHex.length % 2 !== 0) throw new Error("tx data is not hex");
  const bytes = Uint8Array.from(dataHex.match(/../g)?.map((h) => parseInt(h, 16)) ?? []);
  const text = (b: Uint8Array) => new TextDecoder().decode(b);
  for (const response of protoFields(bytes).filter((f) => f.field === 2 && f.wire === 2)) {
    const any = protoFields(response.value as Uint8Array);
    const typeUrl = any.find((f) => f.field === 1 && f.wire === 2);
    const value = any.find((f) => f.field === 2 && f.wire === 2);
    if (!typeUrl || !value || text(typeUrl.value as Uint8Array) !== ETH_TX_RESPONSE) continue;
    const fields = protoFields(value.value as Uint8Array);
    const get = (n: number) => fields.find((f) => f.field === n && f.wire === 2)?.value as Uint8Array | undefined;
    const ret = get(3) ?? new Uint8Array();
    return {
      evmHash: text(get(1) ?? new Uint8Array()),
      ret: `0x${Array.from(ret, (b) => b.toString(16).padStart(2, "0")).join("")}` as Hex,
      vmError: text(get(4) ?? new Uint8Array()),
    };
  }
  return null;
}

type FetchLike = (url: string, init?: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export type EvmRefusalCheck = {
  ok: boolean;
  status: string;
  from: string;
  to: string;
  revert: DecodedRevert | null;
  vmError: string;
  detail: string;
};

/**
 * Re-checks an EVM-lane hash recorded as an in-block refusal: the receipt has status 0, the
 * Cosmos transaction carries PayGate's revert data, and sender, target and error match what was
 * recorded. `nativeHash` is the Cosmos hash of the same transaction (from get_transaction).
 */
export async function checkEvmRefusal(
  entry: { hash: string; expectRevert?: string; from?: string; to?: string },
  opts: { evmRpc: string; rest: string; nativeHash: string; fetchImpl?: FetchLike },
): Promise<EvmRefusalCheck> {
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const receiptRes = await fetchImpl(opts.evmRpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [entry.hash] }),
  });
  if (!receiptRes.ok) throw new Error(`eth_getTransactionReceipt: HTTP ${receiptRes.status}`);
  const receipt = ((await receiptRes.json()) as { result?: { status?: string; from?: string; to?: string } | null }).result;
  if (!receipt) throw new Error(`no receipt for ${entry.hash}`);
  const txRes = await fetchImpl(`${opts.rest.replace(/\/+$/, "")}/cosmos/tx/v1beta1/txs/${opts.nativeHash}`);
  if (!txRes.ok) throw new Error(`cosmos tx ${opts.nativeHash}: HTTP ${txRes.status}`);
  const data = ((await txRes.json()) as { tx_response?: { data?: string } }).tx_response?.data ?? "";
  const result = ethereumTxResult(data);
  const revert = decodeRevert(result?.ret);
  const status = receipt.status ?? "?";
  const from = (receipt.from ?? "").toLowerCase();
  const to = (receipt.to ?? "").toLowerCase();
  const problems: string[] = [];
  if (status !== "0x0") problems.push(`receipt status ${status}, not 0x0`);
  if (!result || result.evmHash.toLowerCase() !== entry.hash.toLowerCase()) problems.push("cosmos tx holds no matching MsgEthereumTxResponse");
  if (entry.expectRevert && revert?.name !== entry.expectRevert) problems.push(`revert ${formatRevert(revert)}, not ${entry.expectRevert}`);
  if (entry.from && from !== entry.from.toLowerCase()) problems.push(`from ${from}, not ${entry.from}`);
  if (entry.to && to !== entry.to.toLowerCase()) problems.push(`to ${to}, not ${entry.to}`);
  return {
    ok: problems.length === 0,
    status,
    from,
    to,
    revert,
    vmError: result?.vmError ?? "",
    detail: [`status=${status}`, `revert=${formatRevert(revert)}`, ...problems].join(" "),
  };
}

// ---------------------------------------------------------------- record

export type RefusalRecord = {
  network: "qorechain-diana";
  evmChainId: number;
  recordedAt: string;
  status: "complete" | "incomplete";
  purpose: string;
  agent: { name: string; cosmos: string; evm: string };
  payGate: Address;
  payGateAgent: Address;
  gas: { gas: string; maxFeePerGas: string };
  window: {
    label: "W3";
    params: { blocks: number; maxTxs: number; maxValueUqor: string; targets: string[] };
    openHash?: string;
    openHeight?: string;
    onChain?: WindowSnapshot;
  };
  steps: {
    id: string;
    expect: string;
    asExpected: boolean;
    height: string;
    hash?: string;
    signedHash?: string;
    simulatedRevert?: string;
    revert?: string;
    receiptStatus?: string;
    chainError?: { code: number | null; message: string };
    windowBefore?: WindowSnapshot;
    windowAfter?: WindowSnapshot;
    note: string;
  }[];
  /** Read by `npm run evidence`. EVM-lane refusals carry the revert, sender and target to re-check. */
  transactions: {
    hash: string;
    tier: "pqc" | "enrollment" | "classical" | "refused";
    note: string;
    expectRevert?: string;
    from?: string;
    to?: string;
  }[];
};

export function emptyRefusalRecord(input: {
  payGate: Address;
  payGateAgent: Address;
  gas: bigint;
  maxFeePerGas: bigint;
  window: RefusalWindowSpec;
}): RefusalRecord {
  return {
    network: "qorechain-diana",
    evmChainId: 9800,
    recordedAt: new Date().toISOString(),
    status: "incomplete",
    purpose:
      "The agent's own scoped window admits a PayGate call and PayGate refuses it inside the block: a hash with status 0 and a decoded revert.",
    agent: { name: AGENT_NAME, cosmos: AGENT_COSMOS, evm: AGENT_EVM },
    payGate: input.payGate,
    payGateAgent: input.payGateAgent,
    gas: { gas: input.gas.toString(), maxFeePerGas: input.maxFeePerGas.toString() },
    window: {
      label: input.window.label,
      params: {
        blocks: input.window.blocks,
        maxTxs: input.window.maxTxs,
        maxValueUqor: input.window.maxValueUqor.toString(),
        targets: [...input.window.targets],
      },
    },
    steps: [],
    transactions: [],
  };
}

