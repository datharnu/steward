/**
 * The Courier → Steward record (`deployments/courier-delivery.json`) and how `npm run evidence`
 * re-checks it with no keys:
 *  - the delivered invoice's ML-DSA-87 signature verifies against the vendor's key in pqcKeyStatus,
 *  - the Courier delivery receipt's ML-DSA-87 signature verifies against the recipient's key
 *    (the bytes are Courier's `encodeReceipt` / `DeliveryReceipts.signingMessage`),
 *  - the recorded Steward payment is a `MsgExecuteEVM` calling `PayGate.pay` with exactly the
 *    delivered invoice (vendor, payee, token, amount, invoiceId, dueDate, memoHash, signature),
 *  - PayGate now marks that invoice Paid.
 * Pure functions take injected readers so the tests need no network.
 */
import { pqVerify } from "@qorechain/qoresign";
import {
  decodeFunctionData,
  encodeAbiParameters,
  hexToBytes,
  keccak256,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { PAYGATE_ABI, encodePayGateInvoiceMessage } from "../../src/ts/paygate.js";
import { type InvoiceRecord } from "../../src/ts/policy.js";

export const COURIER_DELIVERY_FILE = "deployments/courier-delivery.json";
export const RECEIPT_DOMAIN = keccak256(toBytes("courier.receipt.v1"));

export type DeliveryReceipt = { conversationId: Hex; counter: number; ciphertextHash: Hex; recipient: string; signature: Hex };

export type CourierDeliveryRecord = {
  network: "qorechain-diana";
  evmChainId: number;
  recordedAt: string;
  purpose: string;
  courier: {
    repo: string;
    relay: string;
    directory: string;
    deliveryReceipts: string;
    vendorBundleHash: string;
    vendorBundleExpiry: number;
  };
  sender: { name: string; evm: string };
  recipient: { name: string; evm: string };
  conversationId: string;
  openingCiphertextHash: string;
  invoiceMessage: { counter: number; ciphertextHash: string; dropFile: string };
  invoice: InvoiceRecord;
  invoiceLabel: string;
  deliveryReceipt: DeliveryReceipt;
  receiptMessageCiphertextHash: string;
  checks: Record<string, string | boolean>;
  /** Read by `npm run evidence`. The Steward payment is appended by `npm run cli -- run --record`. */
  transactions: { hash: string; tier: "pqc" | "enrollment" | "classical" | "refused"; note: string }[];
};

/** Courier's `encodeReceipt`: abi.encode(DOMAIN, chainId, conversationId, counter, ciphertextHash, recipient). */
export function encodeReceiptMessage(receipt: Omit<DeliveryReceipt, "signature">, chainId = 9800n): Hex {
  return encodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint256" }, { type: "bytes32" }, { type: "uint256" }, { type: "bytes32" }, { type: "address" }],
    [
      RECEIPT_DOMAIN,
      chainId,
      receipt.conversationId.toLowerCase() as Hex,
      BigInt(receipt.counter),
      receipt.ciphertextHash.toLowerCase() as Hex,
      receipt.recipient as Address,
    ],
  );
}

export function verifyDeliveryReceipt(receipt: DeliveryReceipt, recipientPubkey: Uint8Array, chainId = 9800n): boolean {
  try {
    return pqVerify(recipientPubkey, hexToBytes(encodeReceiptMessage(receipt, chainId)), hexToBytes(receipt.signature));
  } catch {
    return false;
  }
}

export function verifyCourierInvoice(invoice: InvoiceRecord, vendorPubkey: Uint8Array, gate: Address, chainId = 9800n): boolean {
  const msg = encodePayGateInvoiceMessage({
    chainId,
    gate,
    vendor: invoice.vendor,
    payee: invoice.payee,
    token: invoice.token,
    amount: BigInt(invoice.amount),
    invoiceId: invoice.invoiceId,
    dueDate: BigInt(invoice.dueDate),
    memoHash: invoice.memoHash,
  });
  try {
    return pqVerify(vendorPubkey, hexToBytes(msg), hexToBytes(invoice.vendorSig));
  } catch {
    return false;
  }
}

/** Compares `PayGate.pay` calldata with the delivered invoice. Returns the mismatching fields. */
export function payCalldataMismatches(calldata: Hex, invoice: InvoiceRecord): string[] {
  let decoded: ReturnType<typeof decodeFunctionData<typeof PAYGATE_ABI>>;
  try {
    decoded = decodeFunctionData({ abi: PAYGATE_ABI, data: calldata });
  } catch {
    return ["calldata is not a PayGate call"];
  }
  if (decoded.functionName !== "pay") return [`calls ${decoded.functionName}, not pay`];
  const [inv, sig] = decoded.args as unknown as [
    { vendor: Address; payee: Address; token: Address; amount: bigint; invoiceId: Hex; dueDate: bigint; memoHash: Hex },
    Hex,
  ];
  const out: string[] = [];
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!same(inv.vendor, invoice.vendor)) out.push("vendor");
  if (!same(inv.payee, invoice.payee)) out.push("payee");
  if (!same(inv.token, invoice.token)) out.push("token");
  if (inv.amount !== BigInt(invoice.amount)) out.push("amount");
  if (!same(inv.invoiceId, invoice.invoiceId)) out.push("invoiceId");
  if (inv.dueDate !== BigInt(invoice.dueDate)) out.push("dueDate");
  if (!same(inv.memoHash, invoice.memoHash)) out.push("memoHash");
  if (!same(sig, invoice.vendorSig)) out.push("vendorSig");
  return out;
}

export type CourierEvidenceDeps = {
  gate: Address;
  mldsaKey(evm: Address): Promise<Uint8Array>;
  /** `MsgExecuteEVM` of a Cosmos tx: target and calldata (hex). Null when the tx holds none. */
  executeEvm(hash: string): Promise<{ to: string; data: Hex } | null>;
  invoiceState(vendor: Address, invoiceId: Hex): Promise<number>;
};

export type CourierEvidenceRow = { name: string; ok: boolean; detail: string };

export async function checkCourierDelivery(record: CourierDeliveryRecord, deps: CourierEvidenceDeps): Promise<CourierEvidenceRow[]> {
  const rows: CourierEvidenceRow[] = [];
  const safe = async (name: string, fn: () => Promise<{ ok: boolean; detail: string }>) => {
    try {
      rows.push({ name, ...(await fn()) });
    } catch (err) {
      rows.push({ name, ok: false, detail: err instanceof Error ? err.message.split("\n")[0] : String(err) });
    }
  };
  const inv = record.invoice;
  await safe("invoice ML-DSA-87 signature (vendor key from pqcKeyStatus)", async () => {
    const ok = verifyCourierInvoice(inv, await deps.mldsaKey(inv.vendor), deps.gate, BigInt(record.evmChainId));
    return { ok, detail: `vendor ${inv.vendor}` };
  });
  await safe("Courier delivery receipt ML-DSA-87 signature (recipient key from pqcKeyStatus)", async () => {
    const r = record.deliveryReceipt;
    const ok =
      r.ciphertextHash.toLowerCase() === record.invoiceMessage.ciphertextHash.toLowerCase() &&
      r.counter === record.invoiceMessage.counter &&
      r.conversationId.toLowerCase() === record.conversationId.toLowerCase() &&
      verifyDeliveryReceipt(r, await deps.mldsaKey(r.recipient as Address), BigInt(record.evmChainId));
    return { ok, detail: `recipient ${r.recipient}, message ${r.ciphertextHash}` };
  });
  const payments = record.transactions.filter((t) => t.tier === "pqc");
  if (payments.length === 0) {
    rows.push({ name: "Steward payment of the delivered invoice", ok: true, detail: "not recorded yet (run npm run cli -- run --courier … --record …)" });
    return rows;
  }
  for (const tx of payments) {
    await safe(`Steward payment ${tx.hash} carries exactly the delivered invoice`, async () => {
      const call = await deps.executeEvm(tx.hash);
      if (!call) return { ok: false, detail: "no MsgExecuteEVM in the transaction" };
      const problems = payCalldataMismatches(call.data, inv);
      if (call.to.toLowerCase() !== deps.gate.toLowerCase()) problems.push(`target ${call.to}`);
      return { ok: problems.length === 0, detail: problems.length === 0 ? "PayGate.pay, all fields and signature match" : `mismatch: ${problems.join(", ")}` };
    });
  }
  await safe("PayGate marks the delivered invoice Paid", async () => {
    const state = await deps.invoiceState(inv.vendor, inv.invoiceId);
    return { ok: state === 2, detail: `invoiceState=${state}` };
  });
  return rows;
}

/** Reads `MsgExecuteEVM` (to, data) from a Cosmos tx over REST. `data` there is base64. */
export async function executeEvmFromRest(rest: string, hash: string, fetchImpl: typeof fetch = fetch): Promise<{ to: string; data: Hex } | null> {
  const res = await fetchImpl(`${rest.replace(/\/+$/, "")}/cosmos/tx/v1beta1/txs/${hash}`);
  if (!res.ok) throw new Error(`cosmos tx ${hash}: HTTP ${res.status}`);
  const body = (await res.json()) as { tx?: { body?: { messages?: { "@type"?: string; to?: string; data?: string }[] } } };
  const msg = body.tx?.body?.messages?.find((m) => m["@type"] === "/qorechain.abstractaccount.v1.MsgExecuteEVM");
  if (!msg?.to || !msg.data) return null;
  return { to: msg.to, data: `0x${Buffer.from(msg.data, "base64").toString("hex")}` as Hex };
}
