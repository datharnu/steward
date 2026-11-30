import { describe, expect, it } from "vitest";
import type { EvmWindow } from "@qorechain/evm/window";
import { decodeFunctionData, encodeErrorResult, toFunctionSelector, type Address, type Hex } from "viem";
import { readFileSync } from "node:fs";
import {
  PAYGATE_ERRORS_ABI,
  REFUSAL_GAS,
  buildRefusalPlan,
  checkEvmRefusal,
  decodeRevert,
  emptyRefusalRecord,
  ethereumTxResult,
  formatRevert,
  refusalCalls,
  refusalCostUqor,
  refusalPreconditionFailures,
  refusalWindow,
  setAgentParams,
  type InjectedFixture,
  type RefusalCall,
} from "../scripts/lib/window-refusal.js";
import { AGENT_EVM } from "../scripts/lib/agent-window.js";
import { PAYGATE_ABI, PayGateOp } from "../src/ts/paygate.js";

const PAYGATE = "0xb0c44d0a628c4593314a5c3c113d27f2d1842a05" as Address;
const OWNER_ACCOUNT = "0xaC52f45E6787c08E3B22f45e7f35803Fc13e7396" as Address;
const FEE_CAP = 112_500_000_000n;
const FIXTURE = JSON.parse(readFileSync("fixtures/injected-invoice.json", "utf8")) as InjectedFixture;
const SIG = `0x${"ab".repeat(4627)}` as Hex;
const EVM_HASH = `0x${"12".repeat(32)}`;

function calls(): RefusalCall[] {
  return refusalCalls({
    payGate: PAYGATE,
    agentEvm: AGENT_EVM,
    fixture: FIXTURE,
    agentUntil: 1_797_682_327n,
    deadline: 1_800_000_000n,
    agentSignature: SIG,
  });
}

function window(overrides: Partial<EvmWindow> = {}): EvmWindow {
  return {
    found: true,
    live: true,
    openedHeight: 100n,
    expiryHeight: 400n,
    maxTxs: 2n,
    usedTxs: 0n,
    maxValue: 90_000n,
    usedValue: 0n,
    remainingBlocks: 300n,
    remainingTxs: 2n,
    remainingValue: 90_000n,
    nativeOnly: false,
    allowedTargets: [PAYGATE],
    ...overrides,
  };
}

// ---- a tiny protobuf writer, to build Cosmos tx data the way the chain does
function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}
function field(num: number, bytes: number[]): number[] {
  return [...varint((num << 3) | 2), ...varint(bytes.length), ...bytes];
}
const utf8 = (s: string) => Array.from(new TextEncoder().encode(s));
const hexBytes = (h: string) => (h.slice(2).match(/../g) ?? []).map((b) => parseInt(b, 16));
function txData(evmHash: string, ret: Hex, vmError = "execution reverted"): string {
  const response = [...field(1, utf8(evmHash)), ...field(3, hexBytes(ret)), ...field(4, utf8(vmError)), 0x28, 0x90, 0x9c, 0x0d];
  const any = [...field(1, utf8("/cosmos.evm.vm.v1.MsgEthereumTxResponse")), ...field(2, response)];
  return field(2, any).map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

describe("refusal calls", () => {
  it("R1 is PayGate.pay of the injected invoice exactly as recorded, expecting NotAgent(agent EOA)", () => {
    const [r1] = calls();
    expect(r1.id).toBe("R1-pay-not-agent");
    expect(r1.to).toBe(PAYGATE);
    const decoded = decodeFunctionData({ abi: PAYGATE_ABI, data: r1.data });
    expect(decoded.functionName).toBe("pay");
    const [invoice, vendorSig] = decoded.args as unknown as [{ payee: Address; amount: bigint }, Hex];
    expect(invoice.payee).toBe(FIXTURE.invoice.payee);
    expect(invoice.amount).toBe(1000n);
    expect(vendorSig).toBe(FIXTURE.invoice.vendorSig);
    expect(r1.expectRevert).toBe("NotAgent");
    expect(r1.expectArgs).toEqual([AGENT_EVM]);
    expect(r1.why).toMatch(/before the payee check/);
  });

  it("R2 is propose(SetAgent(agent EOA, agentUntil)) carrying the agent's own signature, expecting SignatureInvalid", () => {
    const [, r2] = calls();
    const decoded = decodeFunctionData({ abi: PAYGATE_ABI, data: r2.data });
    expect(decoded.functionName).toBe("propose");
    const [kind, params, deadline, sig] = decoded.args as unknown as [number, Hex, bigint, Hex];
    expect(kind).toBe(PayGateOp.SetAgent);
    expect(params).toBe(setAgentParams(AGENT_EVM, 1_797_682_327n));
    expect(deadline).toBe(1_800_000_000n);
    expect(sig).toBe(SIG);
    expect(r2.expectRevert).toBe("SignatureInvalid");
    expect(r2.expectArgs).toEqual([]);
  });

  it("only ever calls PayGate, with pay or propose", () => {
    const selectors = calls().map((c) => c.data.slice(0, 10));
    expect(calls().every((c) => c.to === PAYGATE)).toBe(true);
    expect(selectors[0]).toBe(toFunctionSelector(PAYGATE_ABI.find((x) => x.type === "function" && x.name === "pay")!));
    expect(selectors[1]).toBe(toFunctionSelector(PAYGATE_ABI.find((x) => x.type === "function" && x.name === "propose")!));
  });
});

describe("revert decoding", () => {
  it("decodes PayGate's own errors and the PqAuth library's", () => {
    const notAgent = encodeErrorResult({ abi: PAYGATE_ERRORS_ABI, errorName: "NotAgent", args: [AGENT_EVM] });
    expect(notAgent.slice(0, 10)).toBe("0x52f49c95");
    expect(decodeRevert(notAgent)).toEqual({ name: "NotAgent", args: [AGENT_EVM] });
    const sig = encodeErrorResult({ abi: PAYGATE_ERRORS_ABI, errorName: "SignatureInvalid" });
    expect(sig).toBe("0x37e8456b");
    expect(formatRevert(decodeRevert(sig))).toBe("SignatureInvalid()");
    const wrongPayee = encodeErrorResult({ abi: PAYGATE_ERRORS_ABI, errorName: "WrongPayee", args: [FIXTURE.invoice.payee, OWNER_ACCOUNT] });
    expect(decodeRevert(wrongPayee)?.name).toBe("WrongPayee");
  });

  it("returns null for empty data and for a selector PayGate does not define", () => {
    expect(decodeRevert(undefined)).toBeNull();
    expect(decodeRevert("0x")).toBeNull();
    expect(decodeRevert("0x7fd2fae9")).toBeNull();
    expect(formatRevert(null)).toBe("no decodable revert");
  });
});

describe("plan", () => {
  const base = {
    funder: "spike",
    payGate: PAYGATE,
    agentBalanceUqor: 157_313n,
    agentRegistered: true,
    agentPossessionProven: true,
    nativeFeeUqor: 180_000n,
    gas: REFUSAL_GAS,
    maxFeePerGas: FEE_CAP,
    calls: calls(),
  };

  it("sizes W3 to exactly two calls at the fixed gas, scoped to PayGate only", () => {
    expect(refusalCostUqor(REFUSAL_GAS, FEE_CAP)).toBe(45_000n);
    expect(refusalWindow(PAYGATE, REFUSAL_GAS, FEE_CAP)).toEqual({
      label: "W3",
      blocks: 300,
      maxTxs: 2,
      maxValueUqor: 90_000n,
      targets: [PAYGATE],
    });
  });

  it("tops the agent up to open fee + both calls + margin, rounded to 0.1 QOR", () => {
    const plan = buildRefusalPlan(base);
    expect(plan.agentWorstCaseUqor).toBe(270_000n);
    expect(plan.agentRequiredUqor).toBe(320_000n);
    expect(plan.fundUqor).toBe(200_000n);
    expect(plan.funderUqor).toBe(380_000n);
    expect(plan.steps.map((s) => s.id)).toEqual(["S0-fund", "S-open-W3", "R1-pay-not-agent", "R2-propose-self-agent"]);
    expect(plan.steps[2].expect).toMatch(/status 0.*NotAgent/);
  });

  it("skips funding when the agent already holds enough", () => {
    const plan = buildRefusalPlan({ ...base, agentBalanceUqor: 400_000n });
    expect(plan.fundUqor).toBe(0n);
    expect(plan.steps[0].id).toBe("S-open-W3");
  });

  it("refuses to plan without the agent's possession-proven ML-DSA-87 key", () => {
    expect(() => buildRefusalPlan({ ...base, agentPossessionProven: false })).toThrow(/possession-proven/);
  });
});

describe("preconditions: the window admits it and PayGate already refuses it in eth_call", () => {
  const ctx = { height: 200n, agentBalanceUqor: 300_000n, gas: REFUSAL_GAS, maxFeePerGas: FEE_CAP };
  const [r1, r2] = calls();
  const notAgent = { name: "NotAgent", args: [AGENT_EVM] };

  it("passes for a live in-target window with budget and the expected simulated revert", () => {
    expect(refusalPreconditionFailures(r1, window(), { ...ctx, simulated: notAgent })).toEqual([]);
    expect(refusalPreconditionFailures(r2, window(), { ...ctx, simulated: { name: "SignatureInvalid", args: [] } })).toEqual([]);
  });

  it("blocks a call the window would refuse at broadcast (no hash)", () => {
    expect(refusalPreconditionFailures(r1, window({ live: false }), { ...ctx, simulated: notAgent })).toContain("no live window");
    expect(refusalPreconditionFailures(r1, window({ remainingTxs: 0n }), { ...ctx, simulated: notAgent })).toContain("the window has no transactions left");
    expect(refusalPreconditionFailures(r1, window({ remainingValue: 44_999n }), { ...ctx, simulated: notAgent })[0]).toMatch(/exceeds/);
    expect(refusalPreconditionFailures(r1, window({ allowedTargets: [OWNER_ACCOUNT] }), { ...ctx, simulated: notAgent })[0]).toMatch(/not in the window's targets/);
    expect(refusalPreconditionFailures(r1, window(), { ...ctx, height: 400n, simulated: notAgent })).toContain("the window has expired");
    expect(refusalPreconditionFailures(r1, window(), { ...ctx, agentBalanceUqor: 1n, simulated: notAgent })[0]).toMatch(/below the fee cap/);
  });

  it("blocks a call whose eth_call does not revert, or reverts with anything else", () => {
    expect(refusalPreconditionFailures(r1, window(), { ...ctx, simulated: null })).toContain("eth_call did not return a decodable PayGate revert");
    const wrong = refusalPreconditionFailures(r1, window(), { ...ctx, simulated: { name: "WrongPayee", args: [] } });
    expect(wrong.join()).toMatch(/not NotAgent/);
    const otherCaller = refusalPreconditionFailures(r1, window(), { ...ctx, simulated: { name: "NotAgent", args: [OWNER_ACCOUNT] } });
    expect(otherCaller.join()).toMatch(/arguments/);
  });
});

describe("reading a reverted EVM transaction", () => {
  it("reads ret and vm_error from the chain's data of a real reverted EVM tx (B2476B0A…, block 11022520)", () => {
    const data =
      "12BA010A272F636F736D6F732E65766D2E766D2E76312E4D7367457468657265756D5478526573706F6E7365128E010A423078383231303931363665353635626433633362303530393638396262663762666336396233663162663739393163643566613535313937623162616532623632351A047FD2FAE92212657865637574696F6E20726576657274656428E0A30F30E0A30F3A202C18AA8EA677A8F1DF640D5F37DA2764FD5506B8FD1C39BB640A3AA17BC6DDDB409897B5D806";
    expect(ethereumTxResult(data)).toEqual({
      evmHash: "0x82109166e565bd3c3b0509689bbf7bfc69b3f1bf7991cd5fa55197b1bae2b625",
      ret: "0x7fd2fae9",
      vmError: "execution reverted",
    });
  });

  it("returns null for data with no MsgEthereumTxResponse, and rejects non-hex", () => {
    expect(ethereumTxResult("")).toBeNull();
    expect(() => ethereumTxResult("zz")).toThrow(/not hex/);
  });

  type Call = { url: string; body?: string };
  function fakeFetch(opts: { status?: string; from?: string; to?: string; data?: string; receipt?: boolean }) {
    const seen: Call[] = [];
    const impl = async (url: string, init?: { body: string }) => {
      seen.push({ url, body: init?.body });
      if (init?.body) {
        const result = opts.receipt === false ? null : { status: opts.status ?? "0x0", from: opts.from ?? AGENT_EVM.toLowerCase(), to: opts.to ?? PAYGATE };
        return { ok: true, status: 200, json: async () => ({ result }) };
      }
      return { ok: true, status: 200, json: async () => ({ tx_response: { data: opts.data ?? "" } }) };
    };
    return { impl, seen };
  }
  const notAgentRet = encodeErrorResult({ abi: PAYGATE_ERRORS_ABI, errorName: "NotAgent", args: [AGENT_EVM] });
  const entry = { hash: EVM_HASH, expectRevert: "NotAgent", from: AGENT_EVM, to: PAYGATE };
  const opts = { evmRpc: "https://evm.example", rest: "https://rest.example/", nativeHash: "ABC" };

  it("passes a status-0 receipt whose Cosmos data carries the expected PayGate revert", async () => {
    const { impl, seen } = fakeFetch({ data: txData(EVM_HASH, notAgentRet) });
    const result = await checkEvmRefusal(entry, { ...opts, fetchImpl: impl });
    expect(result.ok).toBe(true);
    expect(result.detail).toBe(`status=0x0 revert=NotAgent(${AGENT_EVM})`);
    expect(JSON.parse(seen[0].body!).method).toBe("eth_getTransactionReceipt");
    expect(seen[1].url).toBe("https://rest.example/cosmos/tx/v1beta1/txs/ABC");
  });

  it("fails a successful receipt: a landed call is not a refusal", async () => {
    const { impl } = fakeFetch({ status: "0x1", data: txData(EVM_HASH, "0x") });
    const result = await checkEvmRefusal(entry, { ...opts, fetchImpl: impl });
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/receipt status 0x1/);
  });

  it("fails a different revert, sender, target, or a response for another hash", async () => {
    const sigRet = encodeErrorResult({ abi: PAYGATE_ERRORS_ABI, errorName: "SignatureInvalid" });
    const wrongRevert = await checkEvmRefusal(entry, { ...opts, fetchImpl: fakeFetch({ data: txData(EVM_HASH, sigRet) }).impl });
    expect(wrongRevert.detail).toMatch(/revert SignatureInvalid\(\), not NotAgent/);
    const wrongFrom = await checkEvmRefusal(entry, { ...opts, fetchImpl: fakeFetch({ from: OWNER_ACCOUNT, data: txData(EVM_HASH, notAgentRet) }).impl });
    expect(wrongFrom.ok).toBe(false);
    const wrongTo = await checkEvmRefusal(entry, { ...opts, fetchImpl: fakeFetch({ to: OWNER_ACCOUNT, data: txData(EVM_HASH, notAgentRet) }).impl });
    expect(wrongTo.ok).toBe(false);
    const otherTx = await checkEvmRefusal(entry, { ...opts, fetchImpl: fakeFetch({ data: txData(`0x${"34".repeat(32)}`, notAgentRet) }).impl });
    expect(otherTx.detail).toMatch(/no matching MsgEthereumTxResponse/);
  });

  it("throws when there is no receipt", async () => {
    await expect(checkEvmRefusal(entry, { ...opts, fetchImpl: fakeFetch({ receipt: false }).impl })).rejects.toThrow(/no receipt/);
  });
});

describe("record", () => {
  it("starts incomplete on the testnet with W3's bounds and PayGate's real agent", () => {
    const record = emptyRefusalRecord({
      payGate: PAYGATE,
      payGateAgent: OWNER_ACCOUNT,
      gas: REFUSAL_GAS,
      maxFeePerGas: FEE_CAP,
      window: refusalWindow(PAYGATE, REFUSAL_GAS, FEE_CAP),
    });
    expect(record.network).toBe("qorechain-diana");
    expect(record.status).toBe("incomplete");
    expect(record.payGateAgent).toBe(OWNER_ACCOUNT);
    expect(record.window.params).toEqual({ blocks: 300, maxTxs: 2, maxValueUqor: "90000", targets: [PAYGATE] });
    expect(record.transactions).toEqual([]);
    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
  });
});
